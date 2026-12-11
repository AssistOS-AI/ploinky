import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createCommandLineAccess } from '../../cli/server/workspaceProcesses/commandLineAccess.mjs';
import { ANSWER_CAP, createFrameParser, encodeAnswer, encodeMark, FRAME_ANSWER } from '../../cli/server/workspaceProcesses/commandLineFrames.mjs';
import { CHILD_HEAP_MB, createCommandLineReader, MAX_ABANDONED_WORKERS, MAX_START_FAILURES, MAX_START_PAUSE_MS, START_PAUSE_MS, STALL_MS } from '../../cli/server/workspaceProcesses/commandLineReader.mjs';
import { createProcfs, parseStatLine, translateUid } from '../../cli/server/workspaceProcesses/procfs.mjs';
import { createProcessInventory } from '../../cli/server/workspaceProcesses/inventory.mjs';
import { createClock, createFakeProc, createFakeReader, createFakeSpawn, createRig, createScheduler, settle } from './workspaceProcessesKit.test.mjs';

test('the status line is parsed from the last parenthesis, so a command name with spaces and parentheses cannot shift the fields', () => {
    const fields = Array(52).fill('0');
    fields[4] = '77';
    fields[14] = '300';
    fields[15] = '50';
    fields[22] = '123456';
    fields[24] = '42';
    fields[28] = '281474464152160';
    const line = `4242 (my (odd) name) S ${fields.slice(4).join(' ')}\n`;
    assert.deepEqual(parseStatLine(line), {
        pid: 4242, comm: 'my (odd) name', state: 'S', ppid: 77, utime: 300, stime: 50, start: 123456, rssPages: 42, startStack: '281474464152160',
    });
});

test('a status line that is short or malformed is refused instead of guessed', () => {
    assert.equal(parseStatLine('12 (x) S 1 2 3'), null);
    assert.equal(parseStatLine('garbage'), null);
    assert.equal(parseStatLine(''), null);
});

test('a user id is translated through the process user namespace map, and is null when no entry covers it', () => {
    assert.equal(translateUid(100000, '0 1000 1\n1000 100000 1000\n'), 1000);
    assert.equal(translateUid(1000, '0 1000 1\n1000 100000 1000\n'), 0);
    assert.equal(translateUid(5, '0 1000 1\n'), null, 'an id the map does not cover is never reported as a Box-side number');
    assert.equal(translateUid(1000, ''), null);
});

test('every read is reported to the observer; a process that vanished answers null and a permission error is thrown', async () => {
    const proc = createFakeProc();
    proc.add(7, { comm: 'seven', args: ['seven', '--flag'] });
    const reads = [];
    const procfs = createProcfs({ fs: proc.fs, onRead: (kind, pid) => reads.push(`${kind}:${pid}`) });
    assert.deepEqual(procfs.listPids(), [7]);
    assert.equal((await procfs.readStat(7)).comm, 'seven');
    assert.equal(await procfs.readNamespace(7), 'pid:[4026531836]');
    assert.equal(await procfs.readExeLink(7), '/usr/bin/prog');
    assert.deepEqual((await procfs.readCmdline(7, 1024)).bytes, Buffer.from('seven\0--flag\0'));
    assert.equal(await procfs.readUid(7), 1000);
    assert.equal(await procfs.readStat(99), null);
    assert.deepEqual(reads, ['list:0', 'stat:7', 'ns:7', 'exe:7', 'cmdline:7', 'uid:7', 'stat:99']);
    const denied = createProcfs({ fs: { ...proc.fs, readlinkSync: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); } } });
    assert.throws(() => denied.readExeLink(7), { code: 'EACCES' });
});

test('the command line is read up to a limit and reports when more existed', async () => {
    const proc = createFakeProc();
    proc.add(8, { cmdline: Buffer.alloc(300, 'a') });
    const procfs = createProcfs({ fs: proc.fs });
    const read = await procfs.readCmdline(8, 256);
    assert.equal(read.bytes.length, 256);
    assert.equal(read.overLimit, true);
    const whole = await procfs.readCmdline(8, 300);
    assert.equal(whole.overLimit, false);
});

test('the default file-system adapter reads a real process-table layout: status line, links, command line prefix, user map', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-procfs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fields = Array(52).fill('0');
    fields[3] = 'S';
    fields[4] = '1';
    fields[22] = '4321';
    fields[28] = '12345';
    const make = (pid, ns, args) => {
        const dir = path.join(root, String(pid));
        fs.mkdirSync(path.join(dir, 'ns'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'stat'), `${pid} (real prog) ${fields.slice(3).join(' ')}\n`);
        fs.writeFileSync(path.join(dir, 'cmdline'), `${args.join('\0')}\0`);
        fs.writeFileSync(path.join(dir, 'status'), 'Name:\treal\nUid:\t100000\t100000\t100000\t100000\n');
        fs.writeFileSync(path.join(dir, 'uid_map'), '0 1000 1\n1000 100000 1000\n');
        fs.symlinkSync('/usr/bin/real (deleted)', path.join(dir, 'exe'));
        fs.symlinkSync(ns, path.join(dir, 'ns', 'pid'));
    };
    make(1, 'pid:[11]', ['init']);
    make(40, 'pid:[11]', ['real', '--flag', 'x'.repeat(600)]);
    fs.mkdirSync(path.join(root, 'self'));
    fs.writeFileSync(path.join(root, 'version'), 'x');
    const reads = [];
    const procfs = createProcfs({ root, onRead: (kind, pid) => reads.push(`${kind}:${pid}`) });
    assert.deepEqual((await procfs.listPids()).sort((a, b) => a - b), [1, 40]);
    assert.deepEqual([(await procfs.readStat(40)).comm, (await procfs.readStat(40)).start, (await procfs.readStat(40)).startStack], ['real prog', 4321, '12345']);
    assert.equal(await procfs.readNamespace(40), 'pid:[11]');
    assert.equal(await procfs.readExeLink(40), '/usr/bin/real (deleted)');
    const cmdline = await procfs.readCmdline(40, 100);
    assert.equal(cmdline.bytes.length, 100);
    assert.equal(cmdline.overLimit, true);
    assert.equal((await procfs.readCmdline(40, 10_000)).overLimit, false);
    assert.equal(await procfs.readUid(40), 1000);
    assert.equal(await procfs.readStat(41), null);
    // A whole inventory over the real layout, with the reader faked.
    const clock = createClock();
    const proc = createFakeProc();
    proc.add(1, { start: 4321, startStack: '12345' });
    proc.add(40, { start: 4321, startStack: '12345' });
    const inventory = createProcessInventory({
        procRoot: root, reader: createFakeReader(proc), now: clock.now, scheduler: createScheduler(clock),
        listContainers: async () => [],
    });
    inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const records = [];
    inventory.subscribe({ onRecord: (record) => records.push(record) });
    await inventory.poll();
    await settle();
    const programs = records.filter((record) => record.t === 'snapshot').flatMap((record) => record.programs);
    assert.deepEqual(programs.map((program) => program.pid).sort((a, b) => a - b), [1, 40]);
    assert.equal(programs.find((program) => program.pid === 40).exe.path, '/usr/bin/real');
    inventory.close();
});

// ----- the command-line child process, for real, over a temporary directory used as the process table -----

function table(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-cmdline-'));
    const fifos = [];
    t.after(() => {
        // Whatever is still blocked on a pipe is let go, so that no process outlives the test.
        for (const fifo of fifos) { try { fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch { /* nobody waits */ } }
        fs.rmSync(root, { recursive: true, force: true });
    });
    return {
        root,
        file(pid, content) {
            fs.mkdirSync(path.join(root, String(pid)), { recursive: true });
            fs.writeFileSync(path.join(root, String(pid), 'cmdline'), content);
        },
        fifo(pid) {
            fs.mkdirSync(path.join(root, String(pid)), { recursive: true });
            const fifo = path.join(root, String(pid), 'cmdline');
            execFileSync('mkfifo', [fifo]);
            fifos.push(fifo);
            return fifo;
        },
    };
}

async function until(check, what, ms = 5000) {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await sleep(10);
    }
}

const outcome = (promise) => promise.then((value) => value, (error) => error);

test('child 1: a batch of command lines is read by the child process, in one message, with the answers of today: bytes, over the limit, gone, unreadable', { timeout: 20_000 }, async (t) => {
    const proc = table(t);
    proc.file(11, 'first\0--flag\0');
    proc.file(12, Buffer.alloc(300, 'x'));
    proc.file(14, 'locked\0');
    fs.chmodSync(path.join(proc.root, '14', 'cmdline'), 0o000);
    const reads = [];
    const reader = createCommandLineReader({ root: proc.root, limit: 64, onRead: (kind, pid) => reads.push(pid) });
    reader.start();
    t.after(() => reader.stop());
    const answers = await Promise.all([11, 12, 13, 14].map((pid) => outcome(reader.read(pid, 64))));
    assert.equal(answers[0].bytes.toString(), 'first\0--flag\0');
    assert.equal(answers[0].overLimit, false);
    assert.deepEqual([answers[1].bytes.length, answers[1].overLimit], [64, true], 'a line over the limit is cut and said to be over');
    assert.equal(answers[2], null, 'a process that is gone answers null');
    if (process.getuid?.() !== 0) assert.equal(answers[3].code, 'EACCES', 'a file that cannot be read is an error, not gone');
    assert.deepEqual(reads, [11, 12, 13, 14], 'every read is reported to the observer');
    assert.equal(reader.stats().workers, 1);
    assert.equal(reader.stats().batches, 1, 'the four reads of one turn travelled as one batch');
});

test('child 2: the child gets no flag of ours, an empty environment and a modest heap', { timeout: 20_000 }, async () => {
    const behavior = { mode: 'work', starts: [] };
    const reader = createCommandLineReader({ spawnChild: createFakeSpawn(behavior) });
    reader.start();
    const [start] = behavior.starts;
    assert.equal(start.command, process.execPath);
    assert.equal(start.args[0], `--max-old-space-size=${CHILD_HEAP_MB}`);
    assert.ok(start.args.every((arg) => !/--input-type|--eval|--import|--require/.test(arg)));
    assert.deepEqual(start.options.env, {});
    assert.deepEqual(start.options.stdio, ['pipe', 'pipe', 'ignore']);
    reader.stop();
});

test('child 3: a command line that blocks is reported as stalled with the right culprit, the rest of its batch is answered by a fresh child, the stuck child is killed, and the owner is marked', { timeout: 30_000 }, async (t) => {
    const proc = table(t);
    proc.file(21, 'good-a\0');
    proc.fifo(22);
    proc.file(23, 'good-c\0');
    proc.file(24, 'hostile-second\0');
    proc.file(31, 'other-owner\0');
    const reader = createCommandLineReader({ root: proc.root, stallMs: 300 });
    reader.start();
    t.after(() => reader.stop());
    const owners = new Map([[21, 'repo/a#i-1'], [22, 'repo/hostile#i-7'], [23, 'repo/a#i-1'], [24, 'repo/hostile#i-7'], [31, 'repo/b#i-1']]);
    const marked = [];
    const access = createCommandLineAccess({ reader, ownerOf: (pid) => owners.get(pid), onOwnerStalled: (owner, pid) => marked.push([owner, pid]) });
    const [a, hostile, c] = await Promise.all([21, 22, 23].map((pid) => outcome(access.read(pid, 1024))));
    assert.equal(hostile.code, 'stalled');
    assert.deepEqual([hostile.pid, hostile.culprit], [22, true], 'the mark the child wrote names the process that blocks');
    assert.equal(a.bytes.toString(), 'good-a\0', 'the reads before it are asked again of a fresh child');
    assert.equal(c.bytes.toString(), 'good-c\0', 'and so are the ones after it');
    assert.deepEqual(marked, [['repo/hostile#i-7', 22]]);
    const second = await outcome(access.read(24, 1024));
    assert.equal(second.code, 'stalled', 'no further command line of the marked owner is read, though its file is fine');
    assert.equal(second.scope, 'owner');
    assert.equal((await access.read(31, 1024)).bytes.toString(), 'other-owner\0', 'another owner is still read');
    await until(() => reader.stats().abandoned === 0, 'the killed child to be gone');
});

test('child 4: a new instance of a blinded agent starts clean, and the blinding outlives the reader being stopped and started again', { timeout: 30_000 }, async (t) => {
    const proc = table(t);
    proc.fifo(41);
    proc.file(42, 'next-instance\0');
    proc.file(43, 'same-instance\0');
    const reader = createCommandLineReader({ root: proc.root, stallMs: 300 });
    reader.start();
    t.after(() => reader.stop());
    const owners = new Map([[41, 'repo/a#i-1'], [43, 'repo/a#i-1'], [42, 'repo/a#i-2']]);
    const access = createCommandLineAccess({ reader, ownerOf: (pid) => owners.get(pid) });
    assert.equal((await outcome(access.read(41, 100))).culprit, true);
    reader.stop();
    reader.start();
    assert.equal((await outcome(access.read(43, 100))).scope, 'owner', 'the same instance stays blinded across a restart of the reader');
    assert.equal((await access.read(42, 100)).bytes.toString(), 'next-instance\0', 'a new instance of the agent is read');
});

test('child 5: the stuck child never keeps the parent from exiting: the parent leaves promptly, with its code, by exit and by running dry', { timeout: 60_000 }, async (t) => {
    const proc = table(t);
    proc.fifo(51);
    const script = path.join(proc.root, 'parent.mjs');
    const reader = path.resolve('cli/server/workspaceProcesses/commandLineReader.mjs');
    for (const [name, ending] of [['process.exit', 'process.exit(7);'], ['draining', 'process.exitCode = 7;']]) {
        fs.writeFileSync(script, `
            import { createCommandLineReader } from ${JSON.stringify(reader)};
            const reader = createCommandLineReader({ root: ${JSON.stringify(proc.root)}, stallMs: 300 });
            reader.start();
            const keepAlive = setInterval(() => {}, 100); // stands for the sampler's own timers while the read is waited for
            const outcome = await reader.read(51, 100).catch((error) => error.code);
            clearInterval(keepAlive);
            if (outcome !== 'stalled') process.exit(2);
            console.log('stalled');
            ${ending}
        `);
        const started = Date.now();
        const result = await new Promise((resolve) => {
            const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
            let out = '';
            child.stdout.on('data', (chunk) => { out += chunk; });
            const limit = setTimeout(() => child.kill('SIGKILL'), 6000); // a parent that does not leave on its own is stopped, and the test fails
            child.on('exit', (code) => { clearTimeout(limit); resolve({ code, out }); });
        });
        const elapsed = Date.now() - started;
        assert.deepEqual([result.code, result.out.trim()], [7, 'stalled'], name);
        assert.ok(elapsed < 4000, `${name}: the parent needed ${elapsed} ms to leave while a child was stuck`);
    }
});

test('child 5b: a parent that never stops its reader still leaves by itself: the child and its pipes do not keep it alive', { timeout: 30_000 }, async (t) => {
    const proc = table(t);
    proc.file(52, 'fine\0');
    const script = path.join(proc.root, 'idle-parent.mjs');
    const reader = path.resolve('cli/server/workspaceProcesses/commandLineReader.mjs');
    fs.writeFileSync(script, `
        import { createCommandLineReader } from ${JSON.stringify(reader)};
        const reader = createCommandLineReader({ root: ${JSON.stringify(proc.root)} });
        reader.start();
        const keepAlive = setInterval(() => {}, 100); // stands for the sampler's own timers while the read is waited for
        const answer = await reader.read(52, 100);
        clearInterval(keepAlive);
        console.log(answer.bytes.toString().replace(/\0/g, ''));
        process.exitCode = 5;
    `);
    const started = Date.now();
    const result = await new Promise((resolve) => {
        const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        child.stdout.on('data', (chunk) => { out += chunk; });
        const limit = setTimeout(() => child.kill('SIGKILL'), 6000);
        child.on('exit', (code) => { clearTimeout(limit); resolve({ code, out }); });
    });
    assert.deepEqual([result.code, result.out.trim()], [5, 'fine']);
    assert.ok(Date.now() - started < 4000, `the parent needed ${Date.now() - started} ms to leave`);
});

test('child 6: stopping the reader lets its child go without waiting; a stopped reader refuses reads and a restarted one reads again', { timeout: 20_000 }, async (t) => {
    const proc = table(t);
    proc.file(61, 'x\0');
    const reader = createCommandLineReader({ root: proc.root });
    reader.start();
    assert.equal((await reader.read(61, 100)).bytes.toString(), 'x\0');
    const started = Date.now();
    reader.stop();
    assert.ok(Date.now() - started < 50, 'stopping does not wait');
    assert.equal((await outcome(reader.read(61, 100))).code, 'stopped');
    assert.equal(reader.stats().workers, 1, 'signalled child is counted until exit');
    reader.start();
    assert.equal((await reader.read(61, 100)).bytes.toString(), 'x\0', 'a restarted reader reads again');
    reader.stop();
});

test('child 7: the bound of two abandoned children holds when children survive their kill, and is lifted when one ends', { timeout: 20_000 }, async () => {
    assert.equal(MAX_ABANDONED_WORKERS, 2);
    assert.equal(STALL_MS, 2000);
    const children = [];
    const behavior = { mode: 'stall', starts: [] };
    const spawnChild = (command, args, options) => {
        const child = new EventEmitter();
        child.stdout = Object.assign(new EventEmitter(), { unref() {}, destroy() {} });
        child.stdin = Object.assign(new EventEmitter(), {
            unref() {}, destroy() {},
            write(line) {
                const [id] = String(line).trim().split(' ').map(Number);
                setImmediate(() => child.stdout.emit('data', encodeMark(id, 0)));
                return true;
            },
        });
        child.unref = () => {};
        child.kill = () => true; // a child that does not die: blocked where no signal reaches it
        behavior.starts.push({ command, args, options });
        children.push(child);
        return child;
    };
    const reader = createCommandLineReader({ spawnChild, stallMs: 50 });
    reader.start();
    // One culprit costs one abandoned child; two culprits of two owners are needed to reach the bound.
    assert.equal((await outcome(reader.read(1, 100, { owner: 'a' }))).culprit, true);
    assert.ok(reader.stats().abandoned <= 1, 'the child remains counted until its exit');
    assert.equal(behavior.starts.length, 1);
    assert.equal((await outcome(reader.read(2, 100, { owner: 'b' }))).culprit, true);
    assert.equal(reader.stats().abandoned, 2);
    assert.equal(behavior.starts.length, 2);
    const refused = await outcome(reader.read(3, 100));
    assert.deepEqual([refused.code, refused.scope], ['stalled', 'bound']);
    assert.equal(reader.stats().queued, 0);
    assert.equal(behavior.starts.length, 2, 'no third child was started');
    children[0].emit('exit', null, 'SIGKILL');
    assert.equal(reader.stats().abandoned, 1, 'one of them ended: the bound is lifted');
    const next = outcome(reader.read(4, 100));
    await sleep(10);
    assert.equal(behavior.starts.length, 3, 'and a fresh child is started');
    children[1].emit('exit', null, 'SIGKILL');
    children[2].emit('exit', null, 'SIGKILL');
    await next;
    reader.stop();
});

// ----- the hostile maximum: 256 command lines of 256 KiB each -----

const LINE = 256 * 1024;
const COUNT = 256;

// Lag of the event loop of this process while `work` runs: the longest time between two turns of a 5 ms timer.
async function withLoopLag(work) {
    let worst = 0;
    let last = process.hrtime.bigint();
    const timer = setInterval(() => {
        const at = process.hrtime.bigint();
        worst = Math.max(worst, Number(at - last) / 1e6);
        last = at;
    }, 5);
    try {
        const value = await work();
        return { value, worst };
    } finally {
        clearInterval(timer);
    }
}

test('max 1: 256 command lines of 256 KiB with the real child: digests come back in one small answer, the bytes in answers of at most 1 MiB, nobody is named a culprit and the main thread is not held', { timeout: 60_000 }, async (t) => {
    const proc = table(t);
    for (let pid = 1; pid <= COUNT; pid += 1) proc.file(pid, Buffer.alloc(LINE, String.fromCharCode(97 + (pid % 26))));
    const reader = createCommandLineReader({ root: proc.root });
    reader.start();
    t.after(() => reader.stop());
    const pids = Array.from({ length: COUNT }, (_, index) => index + 1);
    // The periodic check asks for digests only.
    const started = Date.now();
    const digests = await withLoopLag(() => Promise.all(pids.map((pid) => outcome(reader.read(pid, LINE, { digestOnly: true, owner: `o${pid % 4}` })))));
    const digestMs = Date.now() - started;
    assert.ok(digests.value.every((answer) => typeof answer.digest === 'string' && answer.digest.length === 64 && !answer.bytes), 'every answer is a digest');
    assert.equal(reader.stats().batches, 1, 'one batch, whatever the size of the lines');
    assert.ok(digestMs < 5000, `digests of 64 MiB took ${digestMs} ms`);
    assert.ok(digests.worst < 250, `the main thread was held ${digests.worst} ms`);
    // A program that is new or changed asks for its bytes, and the child answers at most ANSWER_CAP at a time.
    const byteStart = Date.now();
    const bytes = await withLoopLag(() => Promise.all(pids.map((pid) => outcome(reader.read(pid, LINE, { owner: `o${pid % 4}` })))));
    const byteMs = Date.now() - byteStart;
    assert.ok(bytes.value.every((answer) => answer.bytes?.length === LINE), 'every line arrived whole, none was blamed');
    assert.ok(bytes.value.every((answer, index) => answer.bytes[0] === 97 + ((index + 1) % 26)), 'and each is its own');
    assert.ok(reader.stats().batches > COUNT * LINE / ANSWER_CAP, 'the bytes travelled in answers of at most the cap');
    assert.equal(reader.stats().abandoned, 0, 'no child was abandoned');
    assert.ok(byteMs < 15_000, `64 MiB of bytes took ${byteMs} ms`);
    assert.ok(bytes.worst < 250, `the main thread was held ${bytes.worst} ms`);
    t.diagnostic(`digests of 256 x 256 KiB: ${digestMs} ms (loop lag ${digests.worst.toFixed(1)} ms); bytes: ${byteMs} ms (loop lag ${bytes.worst.toFixed(1)} ms)`);
});

test('max 2: an answer is reassembled by copying each byte once: a 1 MiB answer arriving in 16-byte pieces costs no more than one arriving whole', () => {
    const results = Array.from({ length: 4 }, (_, index) => ({ status: 'ok', offset: index * (LINE), length: LINE, overLimit: false }));
    const frame = encodeAnswer(7, results, Buffer.alloc(ANSWER_CAP, 'z'), ANSWER_CAP);
    const seen = [];
    const parser = createFrameParser((decoded) => seen.push(decoded));
    const started = process.hrtime.bigint();
    for (let at = 0; at < frame.length; at += 16) parser.push(frame.subarray(at, at + 16));
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0].type, seen[0].batchId, seen[0].data.length], [FRAME_ANSWER, 7, ANSWER_CAP]);
    assert.ok(ms < 500, `${ms} ms for 65,536 pieces`);
});

test('max 3: a slow answer is never blamed on the process read last: the child says it has finished reading, and every byte that arrives is progress', { timeout: 20_000 }, async () => {
    const clock = createClock();
    const scheduler = createScheduler(clock);
    let child;
    const spawnChild = () => {
        child = new EventEmitter();
        child.stdout = Object.assign(new EventEmitter(), { unref() {}, destroy() {} });
        child.stdin = Object.assign(new EventEmitter(), { unref() {}, destroy() {}, write() { return true; } });
        child.unref = () => {};
        child.kill = () => true;
        return child;
    };
    const reader = createCommandLineReader({ spawnChild, scheduler, stallMs: 2000, now: clock.now });
    reader.start();
    const requests = [1, 2, 3].map((pid) => outcome(reader.read(pid, 100, { owner: 'o' })));
    await settle();
    // All three were read; the child says so, and then the answer does not come within the stall limit.
    child.stdout.emit('data', encodeMark(1, 0));
    child.stdout.emit('data', encodeMark(1, 1));
    child.stdout.emit('data', encodeMark(1, 2));
    child.stdout.emit('data', encodeMark(1, 3));
    await scheduler.advance(2500, { wait: false });
    await settle();
    // The stall names nobody: the reads are asked again, and answered by the next child; nobody is a culprit.
    assert.equal(reader.stats().abandoned, 1);
    child.stdout.emit('data', encodeMark(2, 0));
    const answer = encodeAnswer(2, [1, 2, 3].map((_, index) => ({ status: 'ok', offset: index, length: 1, overLimit: false })), Buffer.from('abc'), 3);
    // The answer arrives in pieces, none later than the stall limit after the one before: a long transfer is not a stall.
    for (let at = 0; at < answer.length; at += 8) {
        child.stdout.emit('data', answer.subarray(at, at + 8));
        await scheduler.advance(1500, { wait: false });
    }
    const outcomes = await Promise.all(requests);
    assert.deepEqual(outcomes.map((answered) => answered.bytes?.toString()), ['a', 'b', 'c']);
    reader.stop();
});

test('max 4: a stall at a file blames its process only if the stuck child shows no progress for one more interval; a child that moves on again (a paused Box) blames nobody and costs no abandoned slot', { timeout: 20_000 }, async () => {
    const clock = createClock();
    const scheduler = createScheduler(clock);
    const children = [];
    const lines = [];
    const spawnChild = () => {
        const child = new EventEmitter();
        child.stdout = Object.assign(new EventEmitter(), { unref() {}, destroy() {} });
        child.stdin = Object.assign(new EventEmitter(), { unref() {}, destroy() {}, write(line) { lines.push([children.indexOf(child), String(line).trim()]); return true; } });
        child.unref = () => {};
        child.kill = () => true;
        children.push(child);
        return child;
    };
    const reader = createCommandLineReader({ spawnChild, scheduler, stallMs: 2000, now: clock.now });
    reader.start();
    const requests = [31, 32].map((pid) => outcome(reader.read(pid, 100, { owner: String(pid) })));
    await settle();
    children[0].stdout.emit('data', encodeMark(1, 0)); // the child stops at the first file (the Box is paused)
    await scheduler.advance(2100, { wait: false });
    await settle();
    assert.equal(children.length, 2, 'the whole batch went on to a fresh child at once');
    assert.equal(reader.stats().abandoned, 1, 'the stuck child is counted while it is suspected');
    // The pause ends: the child writes its next mark before the second interval is over, and the fresh child answers.
    children[0].stdout.emit('data', encodeMark(1, 1));
    children[1].stdout.emit('data', encodeAnswer(2, [{ status: 'ok', offset: 0, length: 1, overLimit: false }], Buffer.from('b'), 1));
    await scheduler.advance(2100, { wait: false });
    await settle();
    assert.equal(reader.stats().abandoned, 1, 'the signalled child counts until exit');
    children[0].emit('exit');
    assert.equal(reader.stats().abandoned, 0);
    // The process the stuck child had named is simply asked again.
    children[1].stdout.emit('data', encodeAnswer(3, [{ status: 'ok', offset: 0, length: 1, overLimit: false }], Buffer.from('a'), 1));
    const answers = await Promise.all(requests);
    assert.deepEqual(answers.map((answer) => answer.bytes?.toString()), ['a', 'b']);
    reader.stop();
});

test('max 4b: one culprit costs one abandoned child, the owner of a process that stays stuck is blinded, and the rest of its batch is answered by a fresh child', { timeout: 20_000 }, async (t) => {
    const proc = table(t);
    proc.file(31, 'fine\0');
    proc.fifo(32);
    proc.file(33, 'also-fine\0');
    const reader = createCommandLineReader({ root: proc.root, stallMs: 200 });
    reader.start();
    t.after(() => reader.stop());
    const [a, stuck, c] = await Promise.all([31, 32, 33].map((pid) => outcome(reader.read(pid, 100, { owner: String(pid) }))));
    assert.deepEqual([stuck.code, stuck.pid, stuck.culprit], ['stalled', 32, true]);
    assert.equal(a.bytes.toString(), 'fine\0');
    assert.equal(c.bytes.toString(), 'also-fine\0');
    assert.ok(reader.stats().abandoned <= 1, 'the child remains counted until its exit');
});

test('the status line is read into one buffer and a string is made only when the bytes differ', () => {
    const proc = createFakeProc();
    proc.add(7, { comm: 'seven' });
    let decoded = 0;
    const original = Buffer.prototype.toString;
    const procfs = createProcfs({ fs: proc.fs });
    const first = procfs.readStat(7);
    Buffer.prototype.toString = function patched(...args) { decoded += 1; return original.apply(this, args); };
    try {
        assert.equal(procfs.readStat(7), first, 'unchanged bytes give the same parsed object');
        assert.equal(decoded, 0, 'and no string was made');
        proc.update(7, { utime: 9 });
        assert.notEqual(procfs.readStat(7), first);
        assert.equal(decoded, 1);
    } finally {
        Buffer.prototype.toString = original;
    }
});


// ----- a child that cannot start is not started again for every read -----

test('restart 1: children that cannot start are tried three times in all; then the reads are answered at once, for a pause that doubles', { timeout: 20_000 }, async () => {
    assert.deepEqual([MAX_START_FAILURES, START_PAUSE_MS, MAX_START_PAUSE_MS], [3, 2000, 60_000]);
    for (const mode of ['fail', 'throw']) {
        const clock = createClock();
        const behavior = { mode, starts: [] };
        const reader = createCommandLineReader({ spawnChild: createFakeSpawn(behavior), now: clock.now });
        reader.start();
        const burst = await Promise.all(Array.from({ length: 300 }, (_, index) => outcome(reader.read(1000 + index, 100))));
        assert.ok(burst.every((answer) => answer instanceof Error), `${mode}: every read of the burst fails`);
        assert.ok(behavior.starts.length <= MAX_START_FAILURES, `${mode}: ${behavior.starts.length} children started for 300 reads`);
        for (let attempt = 0; attempt < 5 && !reader.stats().paused; attempt += 1) await outcome(reader.read(2000 + attempt, 100));
        assert.equal(reader.stats().paused, true, `${mode}: paused after three failures`);
        assert.equal(behavior.starts.length, MAX_START_FAILURES);
        const started = Date.now();
        const during = await Promise.all(Array.from({ length: 300 }, (_, index) => outcome(reader.read(3000 + index, 100))));
        assert.ok(during.every((answer) => answer.code === 'reader-cannot-start'), `${mode}: answered as unreadable at once`);
        assert.ok(Date.now() - started < 100);
        assert.equal(behavior.starts.length, MAX_START_FAILURES, `${mode}: no child is started during the pause`);
        clock.advance(START_PAUSE_MS + 1);
        await outcome(reader.read(4000, 100));
        assert.equal(behavior.starts.length, MAX_START_FAILURES + 1, `${mode}: after the pause one more start is tried`);
        assert.equal(reader.stats().paused, true, `${mode}: and, failing, the pause is longer`);
        clock.advance(START_PAUSE_MS + 1);
        assert.equal(reader.stats().paused, true, `${mode}: it doubled`);
        clock.advance(START_PAUSE_MS * 2);
        assert.equal(reader.stats().paused, false);
        reader.stop();
    }
});

test('restart 2: a child that works after the pause resets the count; later failures start counting again', { timeout: 20_000 }, async () => {
    const clock = createClock();
    const behavior = { mode: 'fail', starts: [] };
    const reader = createCommandLineReader({ spawnChild: createFakeSpawn(behavior), now: clock.now });
    reader.start();
    for (let attempt = 0; attempt < 6 && !reader.stats().paused; attempt += 1) await outcome(reader.read(10 + attempt, 100));
    assert.equal(reader.stats().paused, true);
    clock.advance(START_PAUSE_MS + 1);
    behavior.mode = 'work';
    const answer = await reader.read(77, 100);
    assert.equal(answer.bytes.length, 2, 'the child works');
    assert.deepEqual([reader.stats().failures, reader.stats().paused], [0, false], 'one answered batch resets the count');
    const starts = behavior.starts.length;
    for (let index = 0; index < 20; index += 1) await reader.read(100 + index, 100);
    assert.equal(behavior.starts.length, starts, 'and no child is started again');
    reader.stop();
});

test('restart 3: with a child that cannot start the sampler keeps its rhythm, finds programs with unreadable command lines and says so once', { timeout: 20_000 }, async () => {
    let rig;
    const behavior = { mode: 'fail', starts: [] };
    const reader = createCommandLineReader({ spawnChild: createFakeSpawn(behavior), now: () => rig.clock.now() });
    rig = createRig({ deps: { commandLineReader: reader } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    for (let index = 0; index < 30; index += 1) alpha.spawn(200 + index, { comm: 'job', exe: '/usr/bin/job', args: ['job', String(index)] });
    await rig.open();
    const polls = rig.inventory.status().completedPolls;
    await rig.run(12_000);
    assert.equal(rig.inventory.status().completedPolls, polls + 12, 'the one-second rhythm is kept');
    const programs = rig.of('snapshot').flatMap((part) => part.programs).concat(rig.of('started').map((record) => record.program));
    assert.ok(programs.filter((program) => program.pid >= 200 && program.pid < 230).every((program) => program.cmd.unreadable === true));
    assert.equal(programs.filter((program) => program.pid >= 200 && program.pid < 230).length >= 30, true, 'every program is still discovered');
    assert.ok(behavior.starts.length <= MAX_START_FAILURES + 7, `${behavior.starts.length} child starts in twelve seconds`);
    const gaps = rig.of('gap').filter((record) => record.reason === 'degraded' && record.scope === 'all' && /cannot start/.test(record.detail || ''));
    assert.ok(gaps.length >= 1, 'the stream says the command-line reader cannot start');
    rig.inventory.close();
});

test('max 5: a batch serves the owners in turn: an owner with 600 reads queued cannot keep another owner\'s reads out of the batch', { timeout: 20_000 }, async () => {
    const lines = [];
    const spawnChild = () => {
        const child = new EventEmitter();
        child.stdout = Object.assign(new EventEmitter(), { unref() {}, destroy() {} });
        child.stdin = Object.assign(new EventEmitter(), { unref() {}, destroy() {}, write(line) { lines.push(String(line).trim().split(' ')); return true; } });
        child.unref = () => {};
        child.kill = () => true;
        return child;
    };
    const reader = createCommandLineReader({ spawnChild });
    reader.start();
    for (let pid = 1; pid <= 600; pid += 1) void reader.read(pid, 100, { owner: 'noisy' }).catch(() => {});
    for (let pid = 1001; pid <= 1010; pid += 1) void reader.read(pid, 100, { owner: 'quiet' }).catch(() => {});
    await settle();
    assert.equal(lines.length, 1, 'one batch in flight');
    const pids = lines[0].slice(1).map((word) => Number(word.split(':')[0]));
    assert.equal(pids.length, 256);
    assert.equal(pids.filter((pid) => pid >= 1001).length, 10, 'all of the quiet owner\'s reads are in the first batch');
    reader.stop();
});

test('suspect owner is quarantined, stop settles its read, and signalled children count through restart', async () => {
    const clock = createClock();
    const scheduler = createScheduler(clock);
    const children = [];
    const lines = [];
    const spawnChild = () => {
        const child = new EventEmitter();
        child.stdout = Object.assign(new EventEmitter(), { unref() {}, destroy() {} });
        child.stdin = Object.assign(new EventEmitter(), {
            unref() {}, destroy() {}, write(line) { lines.push(String(line)); return true; },
        });
        child.unref = () => {};
        child.kill = () => true;
        children.push(child);
        return child;
    };
    const reader = createCommandLineReader({ spawnChild, scheduler, now: clock.now, stallMs: 100, maxAbandoned: 2 });
    reader.start();
    const suspect = outcome(reader.read(1, 100, { owner: 'a' }));
    const peer = outcome(reader.read(2, 100, { owner: 'a' }));
    const other = outcome(reader.read(3, 100, { owner: 'b' }));
    await settle();
    children[0].stdout.emit('data', encodeMark(1, 0));
    await scheduler.advance(101, { wait: false });
    await settle();
    assert.equal(children.length, 2);
    assert.match(lines[1], /3:b:/);
    assert.doesNotMatch(lines[1], /2:b:/);
    children[1].stdout.emit('data', encodeAnswer(2, [{ status: 'ok', offset: 0, length: 1, overLimit: false }], Buffer.from('b'), 1));
    assert.equal((await other).bytes.toString(), 'b');
    reader.stop();
    assert.equal((await suspect).code, 'stopped');
    assert.equal((await peer).code, 'stopped');
    assert.equal(reader.stats().abandoned, 2);
    reader.start();
    assert.equal((await outcome(reader.read(4, 100, { owner: 'b' }))).scope, 'bound');
    children[0].emit('exit');
    const recovered = outcome(reader.read(4, 100, { owner: 'b' }));
    await settle();
    assert.equal(children.length, 3);
    children[2].stdout.emit('data', encodeAnswer(3, [{ status: 'ok', offset: 0, length: 1, overLimit: false }], Buffer.from('c'), 1));
    assert.equal((await recovered).bytes.toString(), 'c');
    reader.stop();
});
