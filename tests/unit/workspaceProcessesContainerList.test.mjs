import assert from 'node:assert/strict';
import test from 'node:test';

import { createRig } from './workspaceProcessesKit.test.mjs';

async function opened(options) {
    const rig = createRig(options);
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(101, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    await rig.open();
    return { rig, alpha };
}

const programOf = (rig, pid) => rig.of('snapshot').flatMap((part) => part.programs).concat(rig.of('started').map((record) => record.program)).find((program) => program.pid === pid);

test('the container list is asked for on the first poll, and not again while nothing changed', async () => {
    const { rig, alpha } = await opened();
    assert.equal(rig.listCalls, 1);
    for (let second = 0; second < 5; second += 1) {
        alpha.spawn(300 + second, { comm: 'job', exe: '/tmp/job', args: ['/tmp/job'] });
        await rig.tick(1000);
        rig.proc.remove(300 + second);
        await rig.tick(1000);
    }
    assert.equal(rig.listCalls, 1, 'programs starting and stopping do not change what the list says');
});

test('negative control: many polls without a change leave the count of calls where it was; a stamp that changes every poll asks every poll', async () => {
    const quiet = await opened();
    await quiet.rig.run(40_000);
    assert.equal(quiet.rig.listCalls, 1);
    const stirring = await opened();
    const before = stirring.rig.listCalls;
    for (let poll = 1; poll <= 6; poll += 1) {
        stirring.rig.stamp = `changed-${poll}`;
        await stirring.rig.tick(1000);
    }
    assert.equal(stirring.rig.listCalls, before + 6, 'the counter does count, and the stamp is what is asked on every poll');
});

test('a new container monitor makes the list requested on that very poll and the new container is attributed in the same poll', async () => {
    const { rig } = await opened();
    const before = rig.listCalls;
    const beta = rig.addAgent('repo/beta', { firstPid: 300 });
    beta.spawn(301, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    await rig.tick(1000);
    assert.equal(rig.listCalls, before + 1);
    const program = programOf(rig, 301);
    assert.equal(program.owner.agent, 'repo/beta', 'attributed in the poll that saw the monitor, never pending');
    assert.equal(rig.of('gap').some((record) => record.scope === 'pending'), false);
    await rig.run(5000);
    assert.equal(rig.listCalls, before + 1, 'and then not again');
});

test('a monitor that disappeared makes the list requested on that very poll', async () => {
    const { rig, alpha } = await opened();
    const second = rig.addAgent('repo/beta', { firstPid: 300 });
    await rig.tick(1000);
    const before = rig.listCalls;
    rig.proc.remove(second.conmonPid);
    rig.proc.remove(300);
    rig.containers.splice(1, 1);
    await rig.tick(1000);
    assert.equal(rig.listCalls, before + 1);
    assert.equal(alpha.agent, 'repo/alpha');
    await rig.tick(1000);
    assert.equal(rig.listCalls, before + 1);
});

test('a changed registry stamp with an unchanged monitor set makes the list requested, and the change is visible on the very next poll', async () => {
    const { rig } = await opened();
    const before = rig.listCalls;
    rig.containers[0] = { ...rig.containers[0], agent: 'repo/renamed' };
    await rig.tick(1000);
    assert.equal(rig.listCalls, before, 'without the stamp the kept list is reused');
    assert.equal(programOf(rig, 101).owner.agent, 'repo/alpha');
    rig.stamp = 'registry-2';
    await rig.tick(1000);
    assert.equal(rig.listCalls, before + 1);
    const moved = rig.of('started').filter((record) => record.program.pid === 101).at(-1);
    assert.equal(moved.program.owner.agent, 'repo/renamed', 'the source change shows in the poll right after the stamp changed');
});

test('a pending namespace keeps the list being requested until it is resolved or has aged out', async () => {
    const { rig } = await opened();
    const before = rig.listCalls;
    const fresh = rig.addAgent('repo/fresh', { firstPid: 500, listed: false });
    fresh.spawn(501, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    for (let poll = 1; poll <= 4; poll += 1) {
        await rig.tick(1000);
        assert.equal(rig.listCalls, before + poll, `asked on pending poll ${poll}`);
    }
    rig.containers.push({ name: fresh.container.name, agent: 'repo/fresh', instance: 'i', enableGeneration: 1, imageRef: 'r', imageId: 'x', firstPid: 500, canary: false, mounts: [] });
    await rig.tick(1000);
    assert.equal(programOf(rig, 501).owner.agent, 'repo/fresh', 'listed: visible on the very next poll');
    const resolved = rig.listCalls;
    await rig.run(4000);
    assert.equal(rig.listCalls, resolved, 'resolved: asking stops');
    const stray = rig.addAgent('repo/stray', { firstPid: 700, listed: false });
    stray.spawn(701, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    await rig.run(12_000);
    const afterAging = rig.listCalls;
    await rig.run(5000);
    assert.equal(rig.listCalls, afterAging, 'a namespace that never appears in the list becomes unknown after 10 s and no longer keeps the engine busy');
});

test('a failed read is not remembered as a good list: it is retried on the next poll and reported as degraded', async () => {
    const { rig } = await opened();
    const before = rig.listCalls;
    rig.listFailure = 'engine unavailable';
    rig.stamp = 'registry-3';
    await rig.tick(1000);
    assert.equal(rig.listCalls, before + 1);
    const degraded = rig.of('gap').filter((record) => record.reason === 'degraded' && record.scope === 'all');
    assert.equal(degraded.length, 1);
    await rig.tick(1000);
    assert.equal(rig.listCalls, before + 2, 'retried although nothing else changed');
    rig.listFailure = null;
    await rig.tick(1000);
    assert.equal(rig.listCalls, before + 3);
    await rig.run(5000);
    assert.equal(rig.listCalls, before + 3, 'a good read is remembered again');
    assert.equal(programOf(rig, 101).owner.agent, 'repo/alpha', 'the kept list was used while the read failed');
});

test('a failed first read leaves no kept list: the next poll asks again', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    rig.addAgent('repo/alpha', { firstPid: 100 }).spawn(101, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    rig.listFailure = 'down';
    await rig.open();
    assert.equal(rig.listCalls, 1);
    await rig.tick(1000);
    assert.equal(rig.listCalls, 2);
    rig.listFailure = null;
    await rig.tick(1000);
    assert.equal(rig.listCalls, 3);
    assert.equal(programOf(rig, 101).owner.agent, 'repo/alpha');
    await rig.run(3000);
    assert.equal(rig.listCalls, 3);
});

test('with no policy the monitors are not read and a quiet process table does not ask again', async () => {
    const rig = createRig();
    rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    await rig.run(5000);
    assert.equal(rig.listCalls, 1);
    assert.ok(!rig.reads.some((read) => read.startsWith('cmdline:')), 'no command line is read before a policy exists');
});

test('only trusted monitors count: one planted inside an agent namespace does not change the signature', async () => {
    const { rig, alpha } = await opened();
    const before = rig.listCalls;
    alpha.spawn(150, { comm: 'conmon', exe: '/usr/bin/conmon', args: ['conmon', '-n', 'ploinky_forged'] });
    await rig.tick(1000);
    await rig.tick(1000);
    assert.equal(rig.listCalls, before, 'an agent cannot make the engine be queried by naming a monitor');
});

function replaceAlpha(rig, { firstPid, imageId, instance }) {
    const old = rig.containers[0];
    for (const pid of [100, 101, 1100]) if (rig.proc.has(pid)) rig.proc.remove(pid);
    rig.containers.splice(0, 1);
    const replacement = rig.addAgent('repo/alpha', { firstPid, container: { name: old.name, imageId, instance } });
    replacement.spawn(firstPid + 1, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    return replacement;
}

test('a container replaced under the same name between two polls, with an unchanged stamp, is listed again on the first poll that sees its monitor and carries the new identity at once', async () => {
    const { rig } = await opened();
    const before = rig.listCalls;
    const mark = rig.records.length;
    replaceAlpha(rig, { firstPid: 200, imageId: 'sha256:replaced-image', instance: 'i-replaced' });
    await rig.tick(1000);
    assert.equal(rig.listCalls, before + 1, 'the new monitor process is a change although its name is the same');
    const fresh = rig.records.slice(mark);
    const program = fresh.filter((record) => record.t === 'started').map((record) => record.program).find((entry) => entry.pid === 201);
    assert.ok(program, 'the program of the new container is reported in that poll');
    assert.deepEqual([program.owner.imageId, program.owner.instance, program.owner.agent], ['sha256:replaced-image', 'i-replaced', 'repo/alpha']);
    assert.ok(!fresh.some((record) => record.t === 'started' && record.program.pid === 201 && record.program.owner.imageId === 'sha256:repo/alpha'), 'nothing of the new container carries the old identity');
    await rig.run(4000);
    assert.equal(rig.listCalls, before + 1, 'and then not again');
});

test('negative control: the same monitor processes across many polls leave the call count unchanged, whatever happens to the programs', async () => {
    const { rig, alpha } = await opened();
    const before = rig.listCalls;
    for (let poll = 0; poll < 25; poll += 1) {
        alpha.spawn(400 + poll, { comm: 'job', exe: '/tmp/job', args: ['/tmp/job', String(poll)] });
        await rig.tick(1000);
    }
    assert.equal(rig.listCalls, before);
});

test('a registry that still shows the replaced container keeps being asked for a bounded time, and the correction is visible on the next poll', async () => {
    const { rig } = await opened();
    const before = rig.listCalls;
    const old = { ...rig.containers[0] };
    for (const pid of [100, 101, 1100]) rig.proc.remove(pid);
    const replacement = rig.addAgent('repo/alpha', { firstPid: 200, listed: false, container: { name: old.name } });
    replacement.spawn(201, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    for (let poll = 1; poll <= 3; poll += 1) {
        await rig.tick(1000);
        assert.equal(rig.listCalls, before + poll, `the stale entry is not trusted on poll ${poll}`);
    }
    rig.containers.splice(0, 1, { ...old, firstPid: 200, imageId: 'sha256:fixed', instance: 'i-fixed' });
    await rig.tick(1000);
    assert.equal(rig.inventory.sampler.findProgram(201, 2010).ownerPublic.imageId, 'sha256:fixed', 'the corrected entry is in use on the very next poll');
    await rig.run(60_000);
    const snapshot = rig.of('snapshot').flatMap((part) => part.programs).filter((entry) => entry.pid === 201).at(-1);
    assert.deepEqual([snapshot.owner.imageId, snapshot.owner.instance], ['sha256:fixed', 'i-fixed'], 'and the next snapshot reports it');
    const settled = rig.listCalls;
    await rig.run(3000);
    assert.equal(rig.listCalls, settled);
});
