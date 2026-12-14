import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createProcfs, defaultProcFs, MAX_HELD_STAT_FILES } from '../../cli/server/workspaceProcesses/procfs.mjs';
import { createFakeProc, createRig, deferred, settle, sha256Of } from './workspaceProcessesKit.test.mjs';

// The status line of a process is read through a descriptor that stays open between polls. These tests give the sampler a fake
// file system that models what Linux does with such a descriptor (observed in a throwaway container, see the performance notes):
// a read at offset 0 answers the current line, and once the process is gone or has been replaced by another process with the same
// pid number, the same descriptor answers ESRCH, never the new process.

const errorOf = (code) => Object.assign(new Error(code), { code });

// `getProc` returns the fake process table. `openFailures` maps a path to an error code that opening it fails with; `readFailures`
// maps a descriptor's pid to an error code its next read fails with (once).
function withDescriptors(getProc, { limit = 1_000_000 } = {}) {
    const open = new Map();
    const stats = { opened: 0, closed: 0, reads: 0, peak: 0 };
    const openFailures = new Map();
    const readFailures = new Map();
    let next = 100;
    const fs = {
        readdirSync: (path) => getProc().fs.readdirSync(path),
        readInto: (path, buffer) => getProc().fs.readInto(path, buffer),
        readFileSync: (path) => getProc().fs.readFileSync(path),
        readlinkSync: (path) => getProc().fs.readlinkSync(path),
        statSync: (path) => getProc().fs.statSync(path),
        readPrefix: (path, max) => getProc().fs.readPrefix(path, max),
        openFile(path) {
            if (openFailures.has(path)) throw errorOf(openFailures.get(path));
            const pid = Number(/\/(\d+)\/stat$/.exec(path)[1]);
            const token = getProc().get(pid);
            if (!token) throw errorOf('ENOENT');
            next += 1;
            open.set(next, { pid, token, path });
            stats.opened += 1;
            stats.peak = Math.max(stats.peak, open.size);
            return next;
        },
        readFileAt(fd, buffer) {
            const held = open.get(fd);
            if (!held) throw errorOf('EBADF');
            if (readFailures.has(held.pid)) { const code = readFailures.get(held.pid); readFailures.delete(held.pid); throw errorOf(code); }
            // Gone, or replaced by a new process with the same pid number: the descriptor pins the old one.
            if (getProc().get(held.pid) !== held.token) throw errorOf('ESRCH');
            stats.reads += 1;
            return getProc().fs.readInto(held.path, buffer);
        },
        closeFile(fd) {
            if (open.delete(fd)) stats.closed += 1;
        },
        openFilesLimit: () => limit,
    };
    return { fs, open, stats, openFailures, readFailures };
}

function setup(options) {
    const proc = createFakeProc();
    const held = withDescriptors(() => proc, options);
    return { proc, held, procfs: createProcfs({ fs: held.fs }) };
}

test('held 1: a status line is read through one descriptor opened once; later reads open nothing and see the current line', () => {
    const { proc, held, procfs } = setup();
    proc.add(7, { comm: 'seven', utime: 1 });
    const first = procfs.readStat(7);
    assert.equal(first.utime, 1);
    assert.deepEqual([held.stats.opened, held.open.size], [1, 1]);
    assert.equal(procfs.readStat(7), first, 'unchanged bytes still give the same parsed object');
    proc.update(7, { utime: 40, stime: 3, rssPages: 99 });
    const changed = procfs.readStat(7);
    assert.deepEqual([changed.utime, changed.stime, changed.rssPages], [40, 3, 99]);
    assert.deepEqual([held.stats.opened, held.stats.reads], [1, 3], 'three reads through the one descriptor');
    assert.equal(proc.ops.syncBy.stat, 3, 'each read is still one status read of the process');
});

test('held 2: a process that exited is reported gone (null) at once and its descriptor is closed; nothing is left open', () => {
    const { proc, held, procfs } = setup();
    proc.add(7, {});
    proc.add(8, {});
    assert.ok(procfs.readStat(7) && procfs.readStat(8));
    proc.remove(7);
    assert.equal(procfs.readStat(7), null);
    assert.deepEqual([held.open.size, held.stats.closed], [1, 1]);
    assert.equal(procfs.readStat(7), null, 'asked again it is still gone, with no descriptor opened for nothing');
    assert.equal(held.stats.opened, 2);
});

test('held 3: a new process that got the pid number of an exited one is read as the new process, never as the old: another start time and start of stack', () => {
    const { proc, held, procfs } = setup();
    proc.add(7, { comm: 'old', start: 70, startStack: '281474000000111', utime: 500 });
    const old = procfs.readStat(7);
    assert.deepEqual([old.comm, old.start, old.startStack], ['old', 70, '281474000000111']);
    proc.remove(7);
    proc.add(7, { comm: 'new', start: 9000, startStack: '281474000000999', utime: 1 });
    const reused = procfs.readStat(7);
    assert.deepEqual([reused.comm, reused.start, reused.startStack, reused.utime], ['new', 9000, '281474000000999', 1]);
    assert.deepEqual([held.stats.opened, held.stats.closed, held.open.size], [2, 1, 1], 'the old descriptor was closed and a new one opened by path in the same read');
    // Whatever the pid shows, the entry of the table is keyed by pid and start time, so the old program cannot continue as the new one.
    assert.notEqual(`${old.pid}:${old.start}`, `${reused.pid}:${reused.start}`);
});

test('held 4: the number of descriptors is bounded: past the bound the line is read the old way and every process is still read, current and complete', () => {
    const { proc, held, procfs } = setup({ limit: 64 });
    for (let pid = 2; pid < 22; pid += 1) proc.add(pid, { utime: pid });
    for (let round = 0; round < 3; round += 1) {
        for (let pid = 2; pid < 22; pid += 1) proc.update(pid, { utime: pid * 10 + round });
        for (let pid = 2; pid < 22; pid += 1) assert.equal(procfs.readStat(pid).utime, pid * 10 + round, `pid ${pid} round ${round}`);
    }
    assert.equal(held.open.size, 8, 'a soft limit of 64 files holds at most 8 (an eighth)');
    assert.equal(held.stats.peak, 8);
    // A process that holds no descriptor is read by path, and a held one that exits frees its place for the next.
    proc.remove(2);
    assert.equal(procfs.readStat(2), null);
    assert.equal(held.open.size, 7);
    assert.equal(procfs.readStat(21).utime, 212);
    assert.equal(held.open.size, 8, 'the freed place is taken by a process that had none');
});

test('held 5: never more than MAX_HELD_STAT_FILES descriptors, whatever the soft limit and the size of the table', () => {
    assert.equal(MAX_HELD_STAT_FILES, 2048);
    const { proc, held, procfs } = setup({ limit: 1e9 });
    for (let pid = 2; pid < 2200; pid += 1) proc.add(pid, {});
    for (let round = 0; round < 2; round += 1) for (let pid = 2; pid < 2200; pid += 1) assert.equal(procfs.readStat(pid).pid, pid);
    assert.equal(held.open.size, MAX_HELD_STAT_FILES);
    assert.equal(held.stats.peak, MAX_HELD_STAT_FILES);
});

test('held 6: with no known soft limit, or a file system that cannot hold descriptors, every line is read by path and nothing is held', () => {
    const unknown = setup({ limit: 0 });
    unknown.proc.add(7, {});
    assert.equal(unknown.procfs.readStat(7).pid, 7);
    assert.equal(unknown.held.stats.opened, 0);
    const plain = createFakeProc();
    plain.add(7, {});
    assert.equal(createProcfs({ fs: plain.fs }).readStat(7).pid, 7, 'the plain fake has no descriptor functions');
    const tiny = setup({ limit: 7 });
    tiny.proc.add(7, {});
    assert.equal(tiny.procfs.readStat(7).pid, 7);
    assert.equal(tiny.held.stats.opened, 0, 'a limit under eight files leaves no room to hold any');
});

test('held 7: descriptors are closed when the process leaves the listing, by clearCache, and a cleared cache starts over', () => {
    const { proc, held, procfs } = setup();
    for (let pid = 2; pid < 6; pid += 1) proc.add(pid, {});
    procfs.listPids();
    for (let pid = 2; pid < 6; pid += 1) procfs.readStat(pid);
    assert.equal(held.open.size, 4);
    proc.remove(3);
    procfs.listPids();
    assert.deepEqual([held.open.size, held.stats.closed], [3, 1], 'the process that left the listing no longer holds a file');
    procfs.clearCache();
    assert.deepEqual([held.open.size, held.stats.closed], [0, 4]);
    assert.equal(procfs.readStat(4).pid, 4, 'reading goes on after the cache was cleared');
    assert.equal(held.open.size, 1);
});

test('held 8: a descriptor that cannot be opened (too many files, a permission error) never makes a process gone: the line is read by path, and a permission error is still thrown', () => {
    const { proc, held, procfs } = setup();
    proc.add(7, { utime: 4 });
    held.openFailures.set('/proc/7/stat', 'EMFILE');
    assert.equal(procfs.readStat(7).utime, 4, 'EMFILE: read the old way, process still there');
    assert.equal(held.open.size, 0);
    held.openFailures.delete('/proc/7/stat');
    proc.add(8, {});
    proc.failRead(8, 'stat', 'EACCES');
    assert.throws(() => procfs.readStat(8), { code: 'EACCES' });
    assert.equal(held.open.size, 0, 'nothing is held for a process that cannot be read');
    proc.clearFailure(8, 'stat');
    held.openFailures.set('/proc/8/stat', 'ENOENT');
    assert.equal(procfs.readStat(8), null, 'a process that is gone when it is opened answers null');
});

test('held 9: a held descriptor that fails in any other way is closed and the line is read by path in the same call', () => {
    const { proc, held, procfs } = setup();
    proc.add(7, { utime: 4 });
    assert.equal(procfs.readStat(7).utime, 4);
    held.readFailures.set(7, 'EIO');
    proc.update(7, { utime: 6 });
    assert.equal(procfs.readStat(7).utime, 6, 'the failed descriptor was replaced within the call');
    assert.deepEqual([held.stats.opened, held.stats.closed, held.open.size], [2, 1, 1]);
});

test('held 10: a whole inventory over held descriptors: an exited program, a replaced program and a reused pid are reported as without them, and everything is closed at the end', async () => {
    let rig = null;
    const held = withDescriptors(() => rig.proc);
    rig = createRig({ deps: { fs: held.fs } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    agent.spawn(150, { comm: 'sh', exe: '/bin/sh', args: ['sh'], startStack: '281474000000300' });
    agent.spawn(151, { comm: 'tool', exe: '/tmp/tool', args: ['/tmp/tool'] });
    rig.reader.setExecutable(150, { content: 'first-program' });
    rig.reader.setExecutable(151, { content: 'tool-bytes' });
    await rig.tick(1000);
    assert.equal(rig.of('started').filter((record) => [150, 151].includes(record.program.pid)).length, 2);
    assert.equal(held.open.size, rig.proc.pids().length, 'every process of the table is read through its own descriptor');

    // The program replaces itself in place: pid and start time stay, the start of stack changes.
    rig.reader.setExecutable(150, { content: 'second-program' });
    rig.proc.update(150, { startStack: '281474402784608', exe: '/tmp/second', args: ['/tmp/second', '331'] });
    await rig.tick(1000);
    const changed = rig.of('changed').filter((record) => record.id.pid === 150);
    assert.deepEqual(changed.map((record) => [record.what, record.id.gen, record.program.exe.path]), [['executable', 2, '/tmp/second']]);

    // The tool exits; a new process takes its pid number between two polls.
    rig.proc.remove(151);
    rig.proc.add(151, { ppid: agent.firstPid, ns: agent.ns, comm: 'other', start: 99_999, exe: '/tmp/other', args: ['/tmp/other'] });
    rig.reader.setExecutable(151, { content: 'other-bytes' });
    await rig.tick(1000);
    const exited = rig.of('exited').filter((record) => record.id.pid === 151);
    assert.deepEqual(exited.map((record) => [record.id.start, record.id.gen]), [[1510, 1]], 'the old program is reported as exited');
    const startedAgain = rig.of('started').filter((record) => record.program.pid === 151);
    assert.deepEqual(startedAgain.map((record) => [record.program.start, record.program.name]), [[1510, 'tool'], [99_999, 'other']], 'and the new one starts, under its own start time');
    assert.equal(rig.of('fingerprint').filter((record) => record.id.pid === 151 && record.id.start === 99_999 && record.which === 'exe')[0]?.sha256, sha256Of('other-bytes'));

    // A program that exits for good.
    rig.proc.remove(150);
    await rig.tick(1000);
    assert.equal(rig.of('exited').filter((record) => record.id.pid === 150).length, 1);
    assert.equal(held.open.size, rig.proc.pids().length, 'a descriptor per live process, none for the ones that left');
    rig.inventory.close();
    assert.equal(held.open.size, 0, 'closing the inventory closes every descriptor');
});

test('held 11: the real file-system adapter reads a held descriptor from offset 0: the current line each time, a shorter one included, and one open in all', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-procfs-held-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '40'));
    const statFile = path.join(root, '40', 'stat');
    const line = (comm, utime) => {
        const fields = Array(52).fill('0');
        fields[3] = 'S';
        fields[4] = '1';
        fields[14] = String(utime);
        fields[22] = '4321';
        fields[28] = '12345';
        return `40 (${comm}) ${fields.slice(3).join(' ')}\n`;
    };
    let opens = 0;
    const adapter = { ...defaultProcFs, openFilesLimit: () => 1024, openFile(filePath) { opens += 1; return defaultProcFs.openFile(filePath); } };
    const procfs = createProcfs({ root, fs: adapter });
    fs.writeFileSync(statFile, line('first', 5));
    assert.deepEqual([procfs.readStat(40).comm, procfs.readStat(40).utime], ['first', 5]);
    fs.writeFileSync(statFile, line('first', 7));
    assert.equal(procfs.readStat(40).utime, 7, 'the same descriptor, read again from the start, sees the new line');
    fs.writeFileSync(statFile, line('x', 8));
    const shorter = procfs.readStat(40);
    assert.deepEqual([shorter.comm, shorter.utime], ['x', 8], 'a shorter line is read whole, with nothing left of the longer one');
    fs.writeFileSync(statFile, line('a-much-longer-command-name', 9));
    const longer = procfs.readStat(40);
    assert.deepEqual([longer.comm, longer.utime], ['a-much-longer-command-name', 9]);
    assert.equal(opens, 1, 'one open in all: a wrong read position would have made every read reopen the file');
    procfs.clearCache();
    assert.equal(procfs.readStat(40).utime, 9);
    assert.equal(opens, 2, 'a cleared cache holds nothing, so the next read opens again');
});

for (const restartFirst of [false, true]) {
    test(`a stopped sampler cannot reopen or clear status descriptors when a pending read rejects ${restartFirst ? 'after restart' : 'before restart'}`, async () => {
        let rig = null;
        const held = withDescriptors(() => rig.proc);
        rig = createRig({ batch: true, deps: { fs: held.fs, graceMs: 0 } });
        rig.inventory.setPolicy({ revision: 1, off: [] });
        const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
        agent.spawn(150, { exe: '/tmp/first', args: ['/tmp/first'] });
        const first = await rig.open();
        const pending = deferred();
        let requested = false;
        const read = rig.batch.read;
        rig.batch.read = (pid, max, options) => {
            if (pid === 150 && options?.digestOnly) { requested = true; return pending.promise; }
            return read(pid, max, options);
        };
        await rig.tick(5000);
        assert.equal(requested, true);
        first.subscription.close();
        await rig.scheduler.advance(0);
        assert.equal(held.open.size, 0);
        let second;
        if (restartFirst) {
            rig.batch.read = read;
            second = await rig.open();
        }
        const count = held.open.size;
        const closed = held.stats.closed;
        pending.reject(new Error('stopped read'));
        await settle();
        assert.equal(held.open.size, count);
        assert.equal(held.stats.closed, closed, 'the old run cannot clear descriptors owned by a new run');
        second?.subscription.close();
        rig.inventory.close();
        assert.equal(held.open.size, 0);
    });
}

test('an old interrupted table cannot clear the restarted sampler descriptors', async () => {
    let rig = null;
    const held = withDescriptors(() => rig.proc);
    rig = createRig({ batch: true, deps: { fs: held.fs, graceMs: 0 } });
    rig.inventory.setPolicy({ revision: 1, off: [] });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    for (let pid = 200; pid < 350; pid += 1) agent.spawn(pid, { exe: '/tmp/worker', args: ['worker'] });
    const first = rig.subscribe();
    first.subscription.close();
    await rig.scheduler.advance(0);
    assert.equal(held.open.size, 0);
    const second = rig.subscribe();
    await settle();
    assert.equal(held.open.size, rig.proc.pids().length, 'all descriptors belong to the restarted sampler');
    second.subscription.close();
    rig.inventory.close();
    assert.equal(held.open.size, 0);
});
