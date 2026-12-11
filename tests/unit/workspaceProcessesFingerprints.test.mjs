import assert from 'node:assert/strict';
import test from 'node:test';

import { createFingerprintService, fileKey, referenceKey } from '../../cli/server/workspaceProcesses/fingerprints.mjs';
import { createReaderGate } from '../../cli/server/workspaceProcesses/readerGate.mjs';
import { createClock, createFakeProc, createFakeReader, deferred, settle, sha256Of } from './workspaceProcessesKit.test.mjs';

let counter = 0;

function setup(limits = {}) {
    const clock = createClock();
    const proc = createFakeProc();
    const reader = createFakeReader(proc);
    const degraded = [];
    // The door of the real reader tells the service when a request leaves it; here every request leaves at once.
    const door = Object.create(reader);
    door.fingerprint = (handle, options, guard, extra) => { extra?.onDispatch?.(); return reader.fingerprint(handle, options, guard); };
    const service = createFingerprintService({ reader: door, now: clock.now, limits, onDegraded: (entry) => degraded.push(entry) });
    return { clock, reader, service, degraded };
}

function file({ inode = ++counter, size = 10, content = `content-${inode}`, mtimeNs = '1', ctimeNs = '1', failWith } = {}) {
    return { handle: `h-${inode}-${++counter}`, size, inode, device: 7, mtimeNs, ctimeNs, content, failWith };
}

function track(setupResult, owner, info, which = 'exe', current = () => true) {
    const results = [];
    setupResult.reader.handles.set(info.handle, { spec: { failWith: info.failWith }, content: Buffer.from(info.content ?? 'x') });
    const tracked = setupResult.service.track({ info, which, waiter: { owner, isCurrent: current, deliver: (result) => results.push(result) } });
    return { results, tracked };
}

test('A24: a file version is hashed once: the cache is keyed by device, inode, size, mtime and ctime', async () => {
    const s = setup();
    const first = file({ inode: 1, content: 'abc' });
    const a = track(s, 'r/a', first);
    await settle();
    assert.deepEqual(a.results, [{ sha256: sha256Of('abc'), bytes: 3 }]);
    const again = track(s, 'r/b', { ...first, handle: 'second-open' });
    assert.deepEqual(again.results, [{ sha256: sha256Of('abc'), bytes: 3 }], 'answered from the cache, with no second hashing');
    assert.equal(s.reader.calls.filter((call) => call.startsWith('fingerprint:')).length, 1);
    assert.ok(!s.reader.released.includes('second-open'), 'each process keeps its own descriptor even when the digest is cached');
    assert.notEqual(a.tracked.handleKey, again.tracked.handleKey);
    const changedCtime = track(s, 'r/a', { ...first, handle: 'third-open', ctimeNs: '2' });
    await settle();
    assert.equal(s.reader.calls.filter((call) => call.startsWith('fingerprint:')).length, 2, 'a restored mtime with a new ctime is a new version');
    assert.notEqual(fileKey(first), fileKey({ ...first, ctimeNs: '2' }));
    assert.equal(changedCtime.results.length, 1);
});

test('A30: at most eight files are hashed at once, one per agent, and the queue holds 256 entries; past that the file is unavailable and coverage is degraded', async () => {
    const s = setup({ bytesPerMinute: Number.MAX_SAFE_INTEGER, maxHeld: 1000, maxHeldPerOwner: 1000 });
    const gate = deferred();
    s.reader.state.gate = gate;
    const outcomes = [];
    for (let index = 0; index < 270; index += 1) outcomes.push(track(s, `r/${index % 12}`, file({ inode: 1000 + index })));
    await settle();
    const stats = s.service.stats();
    assert.equal(stats.running, 8, 'never more than eight hashes at once');
    assert.equal(stats.queued, 248, 'the queue holds at most 256 entries, counting the eight that already run');
    const full = outcomes.filter((outcome) => outcome.results[0]?.unavailable === 'queue-full');
    assert.equal(full.length, 270 - 256);
    assert.ok(full.every((outcome) => outcome.results[0].reason.length > 0));
    assert.ok(s.degraded.some((entry) => entry.reason === 'queue-full'));
    gate.resolve();
    await settle();
    assert.equal(outcomes.filter((outcome) => outcome.results[0]?.sha256).length, 256);
    assert.equal(s.service.stats().running, 0);
});

test('A24: the per-agent byte budget per minute is enforced, other agents are unaffected, and the budget renews', async () => {
    const MIB = 1024 * 1024;
    const s = setup({ bytesPerMinute: 500 * MIB });
    const heavy = [1, 2, 3].map((n) => track(s, 'r/heavy', file({ inode: 50 + n, size: 200 * MIB, content: 'big' })));
    await settle();
    assert.equal(heavy[0].results[0].sha256 !== undefined, true);
    assert.equal(heavy[1].results[0].sha256 !== undefined, true);
    assert.equal(heavy[2].results[0].unavailable, 'budget');
    assert.deepEqual(s.degraded.at(-1), { reason: 'budget', owner: 'r/heavy' });
    const other = track(s, 'r/other', file({ inode: 90, size: 200 * MIB, content: 'big' }));
    await settle();
    assert.ok(other.results[0].sha256, 'another agent still gets its fingerprints');
    s.clock.advance(61_000);
    const later = track(s, 'r/heavy', file({ inode: 91, size: 200 * MIB, content: 'big' }));
    await settle();
    assert.ok(later.results[0].sha256, 'the minute passed');
});

test('a file past the size limit is reported as too large, for executables and scripts differently', async () => {
    const s = setup();
    const MIB = 1024 * 1024;
    assert.equal(track(s, 'r/a', file({ size: 17 * MIB }), 'script').results[0].unavailable, 'too-large');
    assert.equal(track(s, 'r/a', file({ size: 17 * MIB, content: 'ok' }), 'exe').results[0]?.unavailable, undefined);
    assert.equal(track(s, 'r/a', file({ size: 257 * MIB }), 'exe').results[0].unavailable, 'too-large');
});

test('A30: handles are bounded in total and per agent, oldest released first', async () => {
    const s = setup({ maxHeld: 6, maxHeldPerOwner: 3, bytesPerMinute: Number.MAX_SAFE_INTEGER });
    const infos = [];
    for (let index = 0; index < 4; index += 1) {
        s.clock.advance(10);
        infos.push(file({ inode: 200 + index }));
        track(s, 'r/a', infos[index]);
        await settle();
    }
    assert.ok(s.reader.released.includes(infos[0].handle), 'the oldest of the agent is released when its share is exceeded');
    assert.equal(s.service.heldOwners().filter((owner) => owner === 'r/a').length, 3);
    for (let index = 0; index < 4; index += 1) {
        s.clock.advance(10);
        track(s, 'r/b', file({ inode: 300 + index }));
        await settle();
    }
    assert.equal(s.service.stats().held, 6, 'never more than the total limit');
    assert.ok(s.service.heldOwners().filter((owner) => owner === 'r/b').length <= 3);
});

test('a handle is released 60 seconds after it was taken, unless a read still uses it', async () => {
    const s = setup();
    const info = file({ inode: 400 });
    const { tracked } = track(s, 'r/a', info);
    await settle();
    const key = tracked.handleKey;
    const unpin = s.service.pin(key);
    s.clock.advance(61_000);
    s.service.sweep();
    assert.ok(s.service.heldEntry(key), 'a pinned handle stays');
    unpin();
    assert.equal(s.service.heldEntry(key), null, 'released as soon as the read ends');
    assert.ok(s.reader.released.includes(info.handle));
});

test('switching an owner off drops its waiters, queued work, handles and budget; running work is discarded when it ends', async () => {
    const s = setup({ bytesPerMinute: Number.MAX_SAFE_INTEGER });
    const gate = deferred();
    s.reader.state.gate = gate;
    const mine = [1, 2, 3, 4].map((n) => track(s, 'r/off', file({ inode: 500 + n })));
    const theirs = track(s, 'r/on', file({ inode: 600 }));
    await settle();
    assert.equal(s.service.stats().running, 2, 'one hash per agent');
    s.service.dropOwner('r/off');
    assert.deepEqual(s.service.queuedOwners().filter((owner) => owner === 'r/off'), []);
    assert.deepEqual(s.service.heldOwners().filter((owner) => owner === 'r/off'), []);
    gate.resolve();
    await settle();
    assert.deepEqual(mine.flatMap((entry) => entry.results), [], 'nothing is delivered for the dropped owner');
    assert.ok(theirs.results[0].sha256, 'the other owner is unaffected');
    assert.equal(s.service.stats().cached, 1, 'a result computed only for a dropped owner is not cached');
});

test('a waiter that is no longer current is not served', async () => {
    const s = setup();
    let current = true;
    const outcome = track(s, 'r/a', file({ inode: 700 }), 'exe', () => current);
    current = false;
    await settle();
    assert.deepEqual(outcome.results, []);
});

test('a reader failure becomes an unavailable result with its reason; transient failures are not cached', async () => {
    const s = setup();
    const outcome = track(s, 'r/a', file({ inode: 800, failWith: 'permission' }));
    await settle();
    assert.equal(outcome.results[0].unavailable, 'refused');
    assert.match(outcome.results[0].reason, /permission/);
    const slow = file({ inode: 801, failWith: 'timeout' });
    const timed = track(s, 'r/a', slow);
    await settle();
    assert.equal(timed.results[0].unavailable, 'refused');
    assert.equal(s.service.cached(fileKey(slow)), null);
});

async function openThroughDoor(door, reader, proc, owner, pid, content) {
    proc.add(pid, { start: pid * 10 });
    reader.setExecutable(pid, { content });
    return door.openExecutable({ pid, start: pid * 10, mark: '281474000000000', owner });
}

test('fairness 7: two slow owners with many files waiting at the door cannot keep an honest owner\'s file from being hashed', async () => {
    const clock = createClock();
    const proc = createFakeProc();
    const reader = createFakeReader(proc);
    const door = createReaderGate({ reader, now: clock.now });
    const service = createFingerprintService({ reader: door, now: clock.now, limits: { bytesPerMinute: Number.MAX_SAFE_INTEGER, maxHeld: 1000, maxHeldPerOwner: 1000 }, onDegraded: () => {} });
    const results = new Map();
    const track = (owner, info, label) => service.track({ info, which: 'exe', waiter: { owner, isCurrent: () => true, deliver: (result) => results.set(label, result) } });
    let pid = 1000;
    const infos = [];
    for (const owner of ['repo/slow1', 'repo/slow2']) {
        for (let index = 0; index < 6; index += 1) { pid += 1; infos.push([owner, await openThroughDoor(door, reader, proc, owner, pid, `${owner}-${index}`), `${owner}#${index}`]); }
    }
    pid += 1;
    const honestInfo = await openThroughDoor(door, reader, proc, 'repo/honest', pid, 'honest-binary');
    // From now on the helper does not answer a hash of the slow owners.
    const hold = deferred();
    reader.state.hold = new Map([['repo/slow1', hold.promise], ['repo/slow2', hold.promise]]);
    reader.state.holdOps = new Set(['fingerprint']);
    for (const [owner, info, label] of infos) track(owner, info, label);
    track('repo/honest', honestInfo, 'honest');
    await settle();
    assert.deepEqual(results.get('honest'), { sha256: sha256Of('honest-binary'), bytes: 'honest-binary'.length }, 'the honest owner\'s file is hashed at once');
    assert.equal(results.size, 1, 'and nothing of the slow owners has been answered');
    assert.ok(service.stats().running <= 8);
    hold.resolve();
    reader.state.hold = null;
    await settle();
    assert.equal(results.size, 13, 'the slow owners\' files are hashed when their helper answers');
});

test('cached executable digest cannot bypass the smaller script limit', async () => {
    const s = setup({ maxExecutableBytes: 100, maxScriptBytes: 5 });
    const info = file({ size: 10, content: '0123456789' });
    const exe = track(s, 'r/a', info, 'exe');
    await settle();
    assert.ok(exe.results[0].sha256);
    const script = track(s, 'r/b', { ...info, handle: 'other-process' }, 'script');
    assert.equal(script.results[0].unavailable, 'too-large');
    assert.notEqual(exe.tracked.handleKey, script.tracked.handleKey);
});


test('process reference includes owner and process mark while retaining the same byte version', () => {
    const info = file();
    const prog = { pid: 7, start: 9, gen: 1, startStack: '11', readerLabel: 'owner#1' };
    assert.notEqual(referenceKey(prog, 'exe', info), referenceKey({ ...prog, readerLabel: 'owner#2' }, 'exe', info));
    assert.notEqual(referenceKey(prog, 'exe', info), referenceKey({ ...prog, startStack: '12' }, 'exe', info));
    assert.equal(fileKey(info), fileKey({ ...info, handle: 'other' }));
});

test('a failed shared-version hash is retried using each remaining process handle', async () => {
    const s = setup();
    const gate = deferred();
    s.reader.state.gate = gate;
    const info = file({ content: 'shared', failWith: 'permission' });
    const first = track(s, 'r/a', info);
    const second = track(s, 'r/a', { ...info, handle: 'good-handle', failWith: undefined });
    gate.resolve();
    await settle();
    assert.equal(first.results[0].unavailable, 'refused');
    assert.equal(second.results[0].sha256, sha256Of('shared'));
    assert.notEqual(first.tracked.handleKey, second.tracked.handleKey);
});
