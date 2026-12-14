import assert from 'node:assert/strict';
import test from 'node:test';

import { readDirectDetails } from '../../cli/server/workspaceProcesses/programState.mjs';
import { createRig, deferred, settle, sha256Of } from './workspaceProcessesKit.test.mjs';

const mark = '281474000000000';
const next = '281474000000001';

async function ready() {
    const rig = createRig({ samplerOptions: { detailsDeadlineMs: 0 } });
    rig.inventory.setPolicy({ revision: 1, off: [] });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    return { rig, agent };
}

test('direct reads reject an exec across an awaited command line, but accept an unchanged zero mark', async () => {
    const gate = deferred();
    const id = { pid: 7, start: 70, startStack: '0' };
    let stat = { ...id };
    const procfs = {
        readStat: () => stat,
        readCmdline: async () => { await gate.promise; return { bytes: Buffer.from('new\0') }; },
        readExeLink: async () => '/new', readOwnerId: () => 1, readUid: async () => 1,
    };
    const reading = readDirectDetails(procfs, 7, { identity: id });
    stat = { ...id, startStack: next };
    gate.resolve();
    assert.equal(await reading, null);
    stat = { ...id };
    const result = await readDirectDetails(procfs, 7, { identity: id });
    assert.equal(result.executable, '/new');
});

test('an exec during a deep command-line read is never emitted under the prior generation', async () => {
    const { rig, agent } = await ready();
    agent.spawn(150, { exe: '/tmp/first', args: ['/tmp/first'], startStack: mark });
    await rig.tick();
    const read = rig.proc.fs.readPrefix;
    let changed = false;
    rig.proc.fs.readPrefix = async (path, max) => {
        if (path.endsWith('/150/cmdline') && !changed) {
            changed = true;
            rig.proc.update(150, { startStack: next, exe: '/tmp/second', args: ['/tmp/second', 'new'] });
        }
        return read(path, max);
    };
    await rig.run(6000);
    const records = rig.of('changed').filter((record) => record.id.pid === 150);
    assert.equal(changed, true);
    assert.ok(records.some((record) => record.id.gen === 2 && record.program.exe.path === '/tmp/second'));
    assert.equal(records.some((record) => record.id.gen === 1 && JSON.stringify(record).includes('/tmp/second')), false);
});

test('a stale metadata draft is retried and the replacement is announced', async () => {
    const { rig, agent } = await ready();
    const gate = deferred();
    const original = rig.reader.openExecutable.bind(rig.reader);
    let held = false;
    rig.reader.openExecutable = async (request) => {
        const info = await original(request);
        if (request.pid === 150 && !held) { held = true; await gate.promise; }
        return info;
    };
    agent.spawn(150, { exe: '/tmp/first', args: ['/tmp/first'], startStack: mark });
    await rig.tick();
    assert.equal(held, true);
    rig.proc.update(150, { startStack: next, exe: '/tmp/second', args: ['/tmp/second'] });
    gate.resolve();
    await settle();
    assert.equal(rig.of('started').some((record) => record.program.pid === 150), false);
    await rig.tick();
    assert.ok(rig.of('started').some((record) => record.program.pid === 150 && record.program.gen === 2 && record.program.exe.path === '/tmp/second'));
});

test('discovery and replacement defer mixed reads until the next process table', async () => {
    for (const replacement of [false, true]) {
        const { rig, agent } = await ready();
        if (replacement) {
            agent.spawn(150, { exe: '/tmp/first', args: ['/tmp/first'], startStack: mark });
            await rig.tick();
            rig.proc.update(150, { startStack: next, exe: '/tmp/middle', args: ['/tmp/middle'] });
        } else {
            agent.spawn(150, { exe: '/tmp/middle', args: ['/tmp/middle'], startStack: next });
        }
        const read = rig.proc.fs.readPrefix;
        let raced = false;
        rig.proc.fs.readPrefix = async (path, max) => {
            if (path.endsWith('/150/cmdline') && !raced) {
                raced = true;
                rig.proc.update(150, { startStack: '281474000000002', exe: '/tmp/last', args: ['/tmp/last'] });
            }
            return read(path, max);
        };
        await rig.tick();
        assert.equal(raced, true);
        const relevant = rig.records.filter((record) => (record.id?.pid ?? record.program?.pid) === 150);
        assert.equal(relevant.some((record) => JSON.stringify(record).includes('/tmp/last')), false);
        assert.equal(relevant.some((record) => record.t === 'exited'), false);
        await rig.tick();
        const programs = rig.of(replacement ? 'changed' : 'started').filter((record) => (record.id?.pid ?? record.program?.pid) === 150);
        assert.ok(programs.some((record) => record.program.exe.path === '/tmp/last'));
    }
});

for (const exitFirst of [false, true]) {
    test(`a captured executable remains available when exit is observed ${exitFirst ? 'before' : 'after'} the helper returns`, async () => {
        const { rig, agent } = await ready();
        const gate = deferred();
        const original = rig.reader.openExecutable.bind(rig.reader);
        let captured = false;
        rig.reader.openExecutable = async (request) => {
            const info = await original(request);
            if (request.pid === 150) { captured = true; await gate.promise; }
            return info;
        };
        agent.spawn(150, { exe: '/tmp/first', args: ['/tmp/first'] });
        rig.reader.setExecutable(150, { content: 'captured-bytes' });
        await rig.tick();
        assert.equal(captured, true);
        rig.proc.remove(150);
        if (exitFirst) await rig.tick();
        gate.resolve();
        await settle();
        if (!exitFirst) await rig.tick();
        const id = { pid: 150, start: 1500, gen: 1 };
        const fingerprint = rig.of('fingerprint').find((record) => record.id.pid === 150 && record.which === 'exe');
        assert.ok(fingerprint?.sha256);
        const result = await rig.inventory.resolveFile({ id, which: 'exe', sha256: fingerprint.sha256 });
        assert.equal(result.ok, true);
        let text = '';
        for await (const chunk of result.stream) text += chunk;
        assert.equal(text, 'captured-bytes');
    });
}

test('an unreadable final status during a ready refresh reports a gap and retries the captured file', async () => {
    const { rig, agent } = await ready();
    agent.spawn(150, { exe: '/tmp/first', args: ['/tmp/first'] });
    rig.reader.setExecutable(150, { content: 'fresh-bytes' });
    await rig.tick();
    const read = rig.proc.fs.readInto;
    const open = rig.reader.openExecutable.bind(rig.reader);
    let fail = false;
    let injected = false;
    rig.reader.openExecutable = async (request) => {
        const info = await open(request);
        if (request.pid === 150 && !injected) { injected = true; fail = true; }
        return info;
    };
    rig.proc.fs.readInto = (path, buffer) => {
        if (path === '/proc/150/stat' && fail) { fail = false; throw Object.assign(new Error('unreadable'), { code: 'EACCES' }); }
        return read(path, buffer);
    };
    agent.container.mountRevision = 'new proof';
    rig.stamp = 'new proof';
    await rig.run(6000);
    assert.equal(injected, true);
    assert.ok(rig.of('gap').some((record) => record.reason === 'degraded' && record.scope === 'repo/alpha'));
    await rig.run(6000);
    const id = { pid: 150, start: 1500, gen: 1 };
    const hash = rig.of('fingerprint').find((record) => record.id.pid === 150 && record.which === 'exe')?.sha256;
    const result = await rig.inventory.resolveFile({ id, which: 'exe', sha256: hash });
    assert.equal(result.ok, true);
    let text = '';
    for await (const chunk of result.stream) text += chunk;
    assert.equal(text, 'fresh-bytes');
});

for (const order of ['helper-first', 'listing-first', 'proof-changed', 'generation-changed']) {
    test(`a captured file and a paused old table respect exit ordering: ${order}`, async () => {
        const listGate = deferred();
        let pauseList = false;
        let listing = false;
        let rig;
        rig = createRig({ samplerOptions: { detailsDeadlineMs: 0 }, deps: {
            listContainers: async () => {
                if (pauseList) { listing = true; await listGate.promise; }
                return rig.containers.map((container) => ({ ...container }));
            },
        } });
        rig.inventory.setPolicy({ revision: 1, off: [] });
        const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
        await rig.open();
        const helperGate = deferred();
        const open = rig.reader.openExecutable.bind(rig.reader);
        let captured = false;
        rig.reader.openExecutable = async (request) => {
            const info = await open(request);
            if (request.pid === 150 && !captured) { captured = true; await helperGate.promise; }
            return info;
        };
        agent.spawn(150, { exe: '/tmp/first', args: ['/tmp/first'] });
        rig.reader.setExecutable(150, { content: 'captured-bytes' });
        await rig.tick();
        assert.equal(captured, true);
        pauseList = true;
        rig.stamp = 'refresh';
        const poll = rig.inventory.poll();
        await settle();
        assert.equal(listing, true, 'the table has been collected before the listing pauses');
        if (order === 'generation-changed') rig.proc.update(150, { startStack: next, exe: '/tmp/second', args: ['/tmp/second'] });
        else rig.proc.remove(150);
        if (order !== 'listing-first') { helperGate.resolve(); await settle(); }
        if (order === 'proof-changed') agent.container.mountRevision = 'new proof';
        pauseList = false;
        listGate.resolve();
        await poll;
        await settle();
        if (order === 'listing-first') { helperGate.resolve(); await settle(); }
        await rig.tick();
        if (order === 'generation-changed') {
            assert.equal(rig.inventory.sampler.findProgram(150, 1500).gen, 2);
            rig.proc.remove(150);
            await rig.tick();
        }
        const id = { pid: 150, start: 1500, gen: 1 };
        const hash = rig.of('fingerprint').find((record) => record.id.pid === 150 && record.which === 'exe')?.sha256;
        if (!order.endsWith('-changed')) assert.equal(hash, sha256Of('captured-bytes'), 'the captured fingerprint was reported');
        const result = await rig.inventory.resolveFile({ id, which: 'exe', sha256: sha256Of('captured-bytes') });
        if (order.endsWith('-changed')) {
            assert.equal(result.ok, false, 'a changed proof or generation revokes the captured file');
        } else {
            assert.equal(result.ok, true);
            let text = '';
            for await (const chunk of result.stream) text += chunk;
            assert.equal(text, 'captured-bytes');
        }
    });
}
