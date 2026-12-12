import assert from 'node:assert/strict';
import test from 'node:test';

import { createRig, deferred, settle } from './workspaceProcessesKit.test.mjs';

const DETAIL_KINDS = new Set(['cmdline', 'exe', 'uid', 'root', 'mntns']);

function detailReads(reads) {
    return reads.filter((entry) => DETAIL_KINDS.has(entry.split(':')[0]));
}

function twoAgents(rig) {
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    const beta = rig.addAgent('repo/beta', { firstPid: 200 });
    alpha.spawn(101, { comm: 'worker', exe: '/tmp/sleep', args: ['/tmp/sleep', '300'] });
    beta.spawn(201, { comm: 'worker', exe: '/tmp/other', args: ['/tmp/other'] });
    return { alpha, beta };
}

test('A4: while no policy has been received nothing beyond the owner minimum is read, queued or buffered', async () => {
    const rig = createRig();
    twoAgents(rig);
    rig.addAgent('repo/fresh', { firstPid: 300, listed: false }).spawn(301, { comm: 'w', exe: '/usr/bin/w', args: ['w'] });
    await rig.open();
    const kinds = new Set(rig.reads.map((entry) => entry.split(':')[0]));
    assert.deepEqual([...kinds].sort(), ['list', 'ns', 'stat'], 'only the pid list, the status line and the PID namespace link are read');
    assert.deepEqual(rig.reader.calls, [], 'the reader is never asked anything');
    const sampler = rig.inventory.sampler;
    assert.deepEqual(sampler.fingerprints.stats(), { queued: 0, running: 0, held: 0, cached: 0, jobs: 0 });
    assert.deepEqual([...new Set(rig.types())], ['hello', 'gap'], 'the stream holds only a hello and gaps');
    assert.deepEqual(rig.of('gap').map((record) => record.scope).sort(), ['all', 'pending']);
    const gap = rig.of('gap').find((record) => record.scope === 'all');
    assert.equal(gap.reason, 'monitoring-off');
    assert.equal(gap.scope, 'all');
    assert.equal(rig.records[0].policy, null);
    assert.equal(sampler.log.records().filter((record) => record.t !== 'gap').length, 0, 'nothing but the gap is buffered');
    const refused = await rig.inventory.resolveFile({ id: { pid: 101, start: 1010, gen: 1 }, which: 'exe', sha256: 'a'.repeat(64) });
    assert.equal(refused.code, 'monitoring_off');
});

test('A4: an agent in the off list is read only for its owner minimum, and its stream holds only a gap', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: ['repo/alpha'] }, { setBy: 'admin' });
    twoAgents(rig);
    await rig.open();
    const alphaPids = new Set(['100', '101']);
    const alphaDetails = detailReads(rig.reads).filter((entry) => alphaPids.has(entry.split(':')[1]));
    assert.deepEqual(alphaDetails, [], 'no command line, executable link or user id of the off agent was read');
    assert.ok(rig.reads.includes('stat:101') && rig.reads.includes('ns:101'));
    assert.ok(detailReads(rig.reads).some((entry) => entry === 'cmdline:201'), 'the other agent is read normally');
    assert.ok(rig.reader.calls.every((call) => !call.endsWith(':100') && !call.endsWith(':101')), 'the reader is never asked about the off agent');
    const gap = rig.of('gap').find((record) => record.scope === 'repo/alpha');
    assert.equal(gap.reason, 'monitoring-off');
    const mentioning = JSON.stringify(rig.records.filter((record) => record.t !== 'gap' && record.t !== 'hello'));
    assert.ok(!mentioning.includes('repo/alpha'), 'no program, usage or fingerprint record names the off agent');
    assert.deepEqual(rig.inventory.sampler.fingerprints.queuedOwners().filter((owner) => owner === 'repo/alpha'), []);
    assert.deepEqual(rig.inventory.sampler.fingerprints.heldOwners().filter((owner) => owner === 'repo/alpha'), []);
    const refused = await rig.inventory.resolveFile({ id: { pid: 101, start: 1010, gen: 1 }, which: 'exe', sha256: 'a'.repeat(64) });
    assert.equal(refused.code, 'monitoring_off');
    await rig.tick(10_000);
    assert.equal(rig.of('usage').filter((record) => record.samples.some((sample) => sample[0] === 101)).length, 0);
});

test('A4: a pending owner is read only for its owner minimum, apart from the monitor that names its container', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const fresh = rig.addAgent('repo/fresh', { firstPid: 300, listed: false });
    fresh.spawn(301, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    await rig.open();
    const freshDetails = detailReads(rig.reads).filter((entry) => ['300', '301'].includes(entry.split(':')[1]));
    assert.deepEqual(freshDetails, [], 'nothing of the pending namespace is read');
    assert.ok(rig.reads.includes(`cmdline:${fresh.conmonPid}`), 'the monitor process of a new container is read to learn its name');
    assert.equal(rig.of('gap').some((record) => record.scope === 'pending' && record.reason === 'monitoring-off'), true);
    const freshPrograms = rig.of('started').map((record) => record.program).concat(rig.of('snapshot').flatMap((part) => part.programs));
    assert.equal(freshPrograms.filter((program) => program.pid === 300 || program.pid === 301).length, 0);
});

test('A4: a policy change applies at the next poll; switching off drops queued work, buffered records and handles', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const { alpha } = twoAgents(rig);
    await rig.open();
    const sampler = rig.inventory.sampler;
    assert.ok(rig.of('snapshot').flatMap((part) => part.programs).some((program) => program.owner.agent === 'repo/alpha'));
    const gate = deferred();
    rig.reader.state.gate = gate;
    alpha.spawn(150, { comm: 'late', exe: '/tmp/late', args: ['/tmp/late'] });
    rig.reader.setExecutable(150, { content: 'late' });
    await rig.tick(1000);
    await settle();
    assert.ok(sampler.fingerprints.heldOwners().includes('repo/alpha'));
    const releasedBefore = rig.reader.released.length;
    rig.inventory.setPolicy({ revision: 2, off: ['repo/alpha'] }, { setBy: 'admin' });
    assert.deepEqual(rig.records.at(-1).policy, { revision: 2, off: ['repo/alpha'], scanPrivateHome: [] }, 'the new list is echoed in the stream');
    await rig.tick(1000);
    const buffered = JSON.stringify(sampler.log.entries().filter((entry) => entry.record.t !== 'gap' && entry.record.t !== 'hello').map((entry) => entry.record));
    assert.ok(!buffered.includes('repo/alpha'), 'nothing of the agent stays in the replay buffer');
    assert.ok(!sampler.log.records().some((record) => record.t === 'fingerprint' && [100, 101, 150].includes(record.id.pid)));
    assert.deepEqual(sampler.fingerprints.queuedOwners().filter((owner) => owner === 'repo/alpha'), []);
    assert.ok(!sampler.fingerprints.heldOwners().includes('repo/alpha'), 'its held handles are released');
    assert.ok(rig.reader.released.length > releasedBefore);
    const countBefore = rig.records.length;
    gate.resolve();
    await settle();
    const late = rig.records.slice(countBefore).filter((record) => record.t === 'fingerprint' && record.id.pid >= 100 && record.id.pid < 200);
    assert.deepEqual(late, [], 'a fingerprint that finishes after the switch-off is not published');
    const offGap = rig.of('gap').filter((record) => record.scope === 'repo/alpha');
    assert.equal(offGap.length, 1);
});

test('A4: switching on emits a gap for the off interval, then a snapshot of that agent and no replay of the off interval', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: ['repo/alpha'] }, { setBy: 'admin' });
    twoAgents(rig);
    await rig.open();
    const offAt = rig.clock.now();
    await rig.tick(5000);
    rig.inventory.setPolicy({ revision: 2, off: [] }, { setBy: 'admin' });
    const countBefore = rig.records.length;
    await rig.tick(1000);
    const fresh = rig.records.slice(countBefore);
    const gapIndex = fresh.findIndex((record) => record.t === 'gap' && record.scope === 'repo/alpha');
    const snapshotIndex = fresh.findIndex((record) => record.t === 'snapshot' && record.scope === 'repo/alpha');
    assert.ok(gapIndex >= 0 && snapshotIndex > gapIndex, 'gap comes first, then the agent snapshot');
    assert.equal(fresh[gapIndex].from, offAt);
    assert.equal(fresh[gapIndex].to, rig.clock.now());
    assert.ok(fresh[snapshotIndex].programs.some((program) => program.pid === 101));
    assert.equal(fresh.filter((record) => record.t === 'started' && record.program.owner.agent === 'repo/alpha').length, 0);
    const log = rig.inventory.sampler.log.records();
    const offGapSeq = log.find((record) => record.t === 'gap' && record.scope === 'repo/alpha').s;
    const onGapSeq = fresh[gapIndex].s;
    const between = log.filter((record) => record.s > offGapSeq && record.s < onGapSeq && record.t !== 'hello');
    assert.ok(!JSON.stringify(between.filter((record) => record.t !== 'gap')).includes('repo/alpha'), 'nothing from the off interval exists to be replayed');
});

test('policy requests are validated: revision, entries and qualified references', async () => {
    const rig = createRig();
    const inventory = rig.inventory;
    assert.equal(inventory.getPolicy(), null);
    for (const bad of [null, {}, { revision: 0, off: [] }, { revision: 1.5, off: [] }, { revision: 1, off: 'x' }, { revision: 1, off: ['noslash'] },
        { revision: 1, off: ['a/b/c'] }, { revision: 1, off: [5] }, { revision: 1, off: Array(513).fill('r/a').map((entry, index) => `${entry}${index}`) }]) {
        const result = inventory.setPolicy(bad);
        assert.deepEqual([result.ok, result.status, result.code], [false, 400, 'invalid_policy'], JSON.stringify(bad)?.slice(0, 40));
    }
    assert.equal(inventory.setPolicy({ revision: 3, off: Array.from({ length: 512 }, (_, index) => `r/a${index}`) }, { setBy: 'admin' }).ok, true);
    const stale = inventory.setPolicy({ revision: 3, off: [] });
    assert.deepEqual([stale.ok, stale.status, stale.code, stale.policy.revision], [false, 409, 'stale_policy_revision', 3]);
    assert.equal(inventory.setPolicy({ revision: 2, off: [] }).code, 'stale_policy_revision');
    const accepted = inventory.setPolicy({ revision: 4, off: ['r/b', 'r/a', 'r/a'] }, { setBy: 'admin' });
    assert.deepEqual(accepted.policy.off, ['r/a', 'r/b']);
    assert.equal(accepted.policy.setBy, 'admin');
});

test('A4: a reader answer that arrives after the agent was switched off is released and never published or held', async () => {
    const rig = createRig({ samplerOptions: { detailsDeadlineMs: 0 } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const { alpha } = twoAgents(rig);
    await rig.open();
    const gate = deferred();
    const original = rig.reader.openExecutable.bind(rig.reader);
    rig.reader.openExecutable = async (request) => { if (request.pid === 160) await gate.promise; return original(request); };
    alpha.spawn(160, { comm: 'slow', exe: '/tmp/slow', args: ['/tmp/slow'] });
    await rig.tick(1000);
    rig.inventory.setPolicy({ revision: 2, off: ['repo/alpha'] }, { setBy: 'admin' });
    await rig.tick(1000);
    const releasedBefore = rig.reader.released.length;
    const countBefore = rig.records.length;
    gate.resolve();
    await settle();
    assert.ok(rig.reader.released.length > releasedBefore, 'the late handle is closed');
    assert.deepEqual(rig.records.slice(countBefore), [], 'nothing about the agent reaches the stream');
    assert.ok(!rig.inventory.sampler.fingerprints.heldOwners().includes('repo/alpha'));
});

test('D18: a gap record naming a switched-off agent carries only the agent ref and reason, with no pid, command or path', async () => {
    const rig = createRig();
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(101, { comm: 'worker', exe: '/tmp/secret-sleep-bin', args: ['/tmp/secret-sleep-bin', '--flag', '300'] });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    await rig.open();

    // Switch off while alpha has a running process, then switch back on so both opening and closing gaps are inspected.
    rig.inventory.setPolicy({ revision: 2, off: ['repo/alpha'] }, { setBy: 'admin' });
    await rig.tick(1000);
    await rig.tick(3000);
    rig.inventory.setPolicy({ revision: 3, off: [] }, { setBy: 'admin' });
    await rig.tick(1000);

    const gaps = rig.of('gap').filter((record) => record.scope === 'repo/alpha');
    assert.equal(gaps.length, 2, 'opening and closing monitoring-off gaps');
    const forbidden = ['pid', 'ppid', 'program', 'programs', 'cmd', 'exe', 'path', 'script', 'comm', 'name', 'uid', 'detail', 'sha256', 'owner'];
    for (const gap of gaps) {
        assert.deepEqual(Object.keys(gap).sort(), ['at', 'e', 'from', 'reason', 's', 'scope', 't', 'to']);
        assert.equal(gap.reason, 'monitoring-off');
        assert.equal(gap.scope, 'repo/alpha');
        for (const key of forbidden) assert.equal(key in gap, false, `gap must not carry ${key}`);
        const text = JSON.stringify(gap);
        for (const leaked of ['secret-sleep-bin', '--flag', 'worker', '101', '300']) {
            assert.equal(text.includes(leaked), false, `gap must not leak ${leaked}`);
        }
    }
});
