import assert from 'node:assert/strict';
import test from 'node:test';

import { createRecordLog, createTimeIndex, parseCursor } from '../../cli/server/workspaceProcesses/records.mjs';
import { createClock, createRig } from './workspaceProcessesKit.test.mjs';

test('the log numbers records within its epoch, replays after a cursor and drops records older than five minutes', () => {
    const clock = createClock();
    const log = createRecordLog({ epoch: 'abc', now: clock.now });
    const seen = [];
    log.listen((record) => seen.push(record.s));
    log.append('started', { program: {} });
    clock.advance(1000);
    log.append('exited', { id: {} });
    assert.deepEqual(log.records().map((record) => [record.e, record.s, record.t]), [['abc', 1, 'started'], ['abc', 2, 'exited']]);
    assert.deepEqual(log.since(1).map((record) => record.s), [2]);
    assert.equal(log.canReplayFrom(0), true);
    clock.advance(5 * 60_000 + 1);
    log.append('usage', { samples: [] });
    assert.deepEqual(log.records().map((record) => record.s), [3], 'the first two are older than five minutes');
    assert.equal(log.canReplayFrom(0), false);
    assert.equal(log.canReplayFrom(2), true, 'a cursor at the last dropped record has missed nothing');
    assert.equal(log.canReplayFrom(9), false, 'a cursor ahead of the log is unusable');
    assert.deepEqual(seen, [1, 2, 3]);
});

test('purging an owner removes its records and empties its snapshot parts but keeps their place', () => {
    const log = createRecordLog({ epoch: 'abc', now: createClock().now });
    log.append('snapshot', { part: 1, parts: 2, programs: [{ pid: 1 }] }, { owner: 'r/a' });
    log.append('snapshot', { part: 2, parts: 2, programs: [{ pid: 2 }] }, { owner: 'r/b' });
    log.append('started', { program: { pid: 3 } }, { owner: 'r/a' });
    log.append('gap', { scope: 'r/a' });
    assert.equal(log.purgeOwner('r/a'), 2);
    assert.deepEqual(log.records().map((record) => [record.s, record.t, record.programs?.length]), [[1, 'snapshot', 0], [2, 'snapshot', 1], [4, 'gap', undefined]]);
});

test('a throwing subscriber callback is dropped without disturbing the others', () => {
    const log = createRecordLog({ epoch: 'abc', now: createClock().now });
    const good = [];
    log.listen(() => { throw new Error('closed socket'); });
    log.listen((record) => good.push(record.s));
    log.append('usage', { samples: [] });
    log.append('usage', { samples: [] });
    assert.deepEqual(good, [1, 2]);
    assert.equal(log.listenerCount, 1);
});

test('cursors parse as epoch.sequence and nothing else', () => {
    assert.deepEqual(parseCursor('ab12.34'), { epoch: 'ab12', seq: 34 });
    assert.deepEqual(parseCursor({ epoch: 'ab12', seq: 0 }), { epoch: 'ab12', seq: 0 });
    for (const bad of ['', 'x.1', 'ab12', 'ab12.-1', 'ab12.1.2', '../1', { epoch: 'ab', seq: 'x' }]) assert.equal(parseCursor(bad), null, JSON.stringify(bad));
});

test('the time index tells when a sequence number was current', () => {
    const index = createTimeIndex();
    index.note('e1', 5, 1000);
    index.note('e1', 5, 2000);
    index.note('e1', 9, 3000);
    assert.equal(index.lookup('e1', 5), 1000);
    assert.equal(index.lookup('e1', 8), 1000);
    assert.equal(index.lookup('e1', 9), 3000);
    assert.equal(index.lookup('other', 9), null);
});

async function rigWithAgent() {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    return { rig, agent };
}

test('A29: a subscriber that reconnects with its cursor gets every later record exactly once', async () => {
    const { rig, agent } = await rigWithAgent();
    const first = await rig.open();
    const epoch = first.subscription.epoch;
    const lastSeen = first.sink.at(-1).s;
    first.subscription.close();
    for (let index = 0; index < 4; index += 1) {
        agent.spawn(500 + index, { comm: 'job', exe: '/tmp/job', args: ['/tmp/job'] });
        await rig.run(5000);
        rig.proc.remove(500 + index);
        await rig.run(5000);
    }
    const second = rig.subscribe({ cursor: `${epoch}.${lastSeen}` });
    await rig.run(1000);
    const numbered = second.sink.filter((record) => record.t !== 'hello');
    const seqs = numbered.map((record) => record.s);
    assert.equal(second.sink[0].t, 'hello');
    assert.equal(second.sink[0].s, lastSeen, 'the replay continues after the cursor');
    assert.equal(second.sink[0].e, epoch, 'the same epoch: no new sampler');
    assert.deepEqual(seqs, [...new Set(seqs)], 'no duplicates');
    assert.deepEqual(seqs, seqs.map((_, index) => lastSeen + 1 + index), 'no missing sequence numbers and none repeated');
    assert.equal(numbered.filter((record) => record.t === 'gap').length, 0);
    assert.equal(numbered.filter((record) => record.t === 'started').length, 4);
    assert.equal(numbered.filter((record) => record.t === 'exited').length, 4);
});

test('A29: the sampler keeps its epoch for 60 seconds after the last subscriber leaves, then stops, and a later cursor gets a gap and a snapshot', async () => {
    const { rig } = await rigWithAgent();
    const first = await rig.open();
    const epoch = first.subscription.epoch;
    const cursor = `${epoch}.${first.sink.at(-1).s}`;
    const stoppedFrom = rig.clock.now();
    first.subscription.close();
    assert.equal(rig.inventory.status().graceArmed, true);
    await rig.scheduler.advance(59_000);
    assert.equal(rig.inventory.status().running, true, 'still running inside the grace time');
    await rig.scheduler.advance(2000);
    assert.equal(rig.inventory.status().running, false, 'stopped after 60 seconds without a subscriber');
    assert.ok(rig.reader.state.stopped >= 1, 'the reader ends with the sampler');
    await rig.scheduler.advance(60_000);
    const second = rig.subscribe({ cursor });
    await rig.inventory.poll();
    const hello = second.sink[0];
    const gap = second.sink.find((record) => record.t === 'gap');
    const snapshot = second.sink.find((record) => record.t === 'snapshot');
    assert.equal(hello.t, 'hello');
    assert.notEqual(hello.e, epoch, 'a new epoch after a stop');
    assert.equal(gap.t, 'gap');
    assert.equal(gap.reason, 'sampler-stopped');
    assert.equal(gap.scope, 'all');
    assert.ok(gap.from >= stoppedFrom && gap.from < gap.to, `the interval is real: ${gap.from} to ${gap.to}`);
    assert.equal(gap.to, rig.clock.now());
    assert.equal(snapshot.t, 'snapshot');
    assert.ok(second.sink.indexOf(gap) < second.sink.indexOf(snapshot));
});

test('A29: a reconnect inside the grace time resumes from the cursor with no gap, also when an agent was enabled meanwhile', async () => {
    const { rig } = await rigWithAgent();
    const first = await rig.open();
    const cursor = `${first.subscription.epoch}.${first.sink.at(-1).s}`;
    first.subscription.close();
    const other = rig.addAgent('repo/gamma', { firstPid: 800 });
    other.spawn(801, { comm: 'w', exe: '/usr/bin/w', args: ['w'] });
    await rig.run(3000);
    const second = rig.subscribe({ cursor });
    assert.equal(rig.inventory.status().graceArmed, false, 'the grace timer is cancelled by the new subscriber');
    assert.equal(second.sink.some((record) => record.t === 'gap'), false);
    assert.ok(second.sink.some((record) => record.t === 'started' && record.program.owner.agent === 'repo/gamma'));
});

test('A29: a cursor older than the five-minute buffer gets a gap with the real interval, then a fresh snapshot', async () => {
    const { rig } = await rigWithAgent();
    const first = await rig.open();
    const cursor = `${first.subscription.epoch}.${first.sink.at(-1).s}`;
    const cursorTime = rig.clock.now();
    for (let index = 0; index < 8; index += 1) await rig.tick(60_000);
    await rig.tick(1000);
    const second = rig.subscribe({ cursor });
    const gap = second.sink.find((record) => record.t === 'gap');
    assert.equal(gap.reason, 'overflow');
    assert.equal(gap.from, cursorTime);
    assert.equal(gap.to, rig.clock.now());
    assert.ok(second.sink.some((record) => record.t === 'snapshot' && record.s > gap.s));
});

test('A29: a cursor from an epoch this Router never ran is a restart: a gap with an unknown start, then a snapshot', async () => {
    const { rig } = await rigWithAgent();
    const second = rig.subscribe({ cursor: 'deadbeefdeadbeef.77' });
    await rig.inventory.poll();
    const gap = second.sink.find((record) => record.t === 'gap');
    assert.equal(gap.reason, 'router-restarted');
    assert.equal(gap.from, null);
    assert.ok(second.sink.some((record) => record.t === 'snapshot'));
    const garbage = rig.subscribe({ cursor: 'not a cursor' });
    assert.equal(garbage.sink.some((record) => record.t === 'gap' && record.reason === 'router-restarted'), true);
});

test('a subscriber without a cursor gets hello then a snapshot; two subscribers see the same numbered records', async () => {
    const { rig } = await rigWithAgent();
    const one = await rig.open();
    const two = rig.subscribe();
    await rig.run(1000);
    assert.deepEqual(rig.types(one.sink).slice(0, 2), ['hello', 'snapshot']);
    assert.equal(two.sink[0].t, 'hello');
    assert.equal(two.sink[1].t, 'snapshot', 'a late joiner is brought up to date at once');
    const common = (sink) => sink.filter((record) => record.t === 'usage' || record.t === 'gap').map((record) => record.s);
    assert.deepEqual(common(two.sink), common(one.sink).filter((seq) => seq > two.sink[1].s - 1));
});

test('a snapshot is sent every 60 seconds, and after a gap from a slow poll', async () => {
    const { rig } = await rigWithAgent();
    await rig.open();
    const count = () => rig.of('snapshot').filter((record) => record.part === 1).length;
    await rig.run(30_000);
    const before = count();
    await rig.run(31_000);
    assert.equal(count(), before + 1, 'one more after 60 seconds');
    await rig.run(10_000);
    const after = count();
    const polled = rig.clock.now();
    await rig.tick(2500);
    const overrun = rig.of('gap').find((record) => record.reason === 'overrun');
    assert.ok(overrun);
    assert.equal(overrun.to - overrun.from, 2500);
    assert.equal(overrun.from < polled + 1, true);
    assert.equal(count(), after + 1, 'a snapshot follows the gap');
});

test('an unsupported deployment says so in hello and runs nothing', () => {
    const rig = createRig({ deps: { supported: false, unsupportedReason: 'host sandbox' } });
    const { sink } = rig.subscribe();
    assert.deepEqual([sink[0].t, sink[0].supported, sink[0].reason], ['hello', false, 'host sandbox']);
    assert.equal(rig.inventory.status().running, false);
    assert.deepEqual(rig.reads, []);
});

test('a subscriber whose callback throws while the hello is delivered leaves no sampler running without a grace timer', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    assert.throws(() => rig.inventory.subscribe({ onRecord() { throw new Error('socket closed'); } }), /socket closed/);
    assert.equal(rig.inventory.status().running, true);
    assert.equal(rig.inventory.status().graceArmed, true, 'the sampler stops after the grace time');
    await rig.scheduler.advance(61_000);
    assert.equal(rig.inventory.status().running, false);
    const failing = createRig({ deps: { grantHolders: () => { throw new Error('registry unavailable'); } } });
    assert.throws(() => failing.inventory.subscribe({ onRecord() {} }), /registry unavailable/);
    assert.equal(failing.inventory.status().running, false, 'nothing was started');
});
