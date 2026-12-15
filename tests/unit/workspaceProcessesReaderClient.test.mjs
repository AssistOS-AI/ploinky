import assert from 'node:assert/strict';
import { spawn as spawnReal } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    READER_ERROR_CODES,
    READER_HELPER_COMMAND,
    createFrameDecoder,
    createReader,
} from '../../cli/server/workspaceProcesses/readerClient.mjs';
import {
    FAKE_HELPER_START, FAKE_MARK, FAKE_OWNER, FAKE_PID, FAKE_SCRIPT, FAKE_START, STALLED_OWNER, fakeExecutable,
} from './workspaceProcessesReaderFakeHelper.mjs';

const FAKE = fileURLToPath(new URL('./workspaceProcessesReaderFakeHelper.mjs', import.meta.url));
const WRAPPER = fileURLToPath(new URL('./workspaceProcessesReaderWrapper.mjs', import.meta.url));
const HELPER = fileURLToPath(new URL('../../cli/server/workspaceProcesses/readerHelper.py', import.meta.url));
const EXE = fakeExecutable();
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const identity = { pid: FAKE_PID, start: Number(FAKE_START), mark: FAKE_MARK, owner: FAKE_OWNER };

async function waitFor(predicate, ms = 3000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (await predicate()) return true;
        await sleep(10);
    }
    return false;
}
async function collect(pending) {
    const stream = await pending;
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}
async function streamError(pending) {
    try { await collect(pending); } catch (error) { return error; }
    return null;
}

function fakeReader(t, scenario, { timeoutMs = 400, restartDelayMs = 20, command, ...extra } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-reader-unit-'));
    const log = path.join(dir, 'requests.log');
    const spawns = [];
    const reader = createReader({
        command: command || [process.execPath, FAKE, scenario, log],
        timeoutMs,
        restartDelayMs,
        ...extra,
        spawn(binary, args, options) {
            spawns.push({ binary, args, options });
            const child = command ? spawnReal(process.execPath, [FAKE, scenario, log], options) : spawnReal(binary, args, options);
            spawns.at(-1).child = child;
            return child;
        },
    });
    t.after(async () => {
        await reader.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const entries = () => (fs.existsSync(log)
        ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
        : []);
    const requests = () => entries().filter((entry) => entry.op);
    const helperPids = () => entries().filter((entry) => entry.helperPid).map((entry) => entry.helperPid);
    return { reader, spawns, requests, helperPids, log };
}

function frame(type, payload) {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(payload.length, 0);
    header[4] = type.charCodeAt(0);
    return Buffer.concat([header, payload]);
}
const id4 = (id) => { const buffer = Buffer.alloc(4); buffer.writeUInt32BE(id, 0); return buffer; };

test('the default command starts the helper through podman unshare with an empty environment', async (t) => {
    assert.deepEqual([...READER_HELPER_COMMAND], ['/usr/bin/podman', 'unshare', '/usr/bin/python3', '-I', '-S', HELPER]);
    assert.ok(fs.existsSync(HELPER));
    const { reader, spawns } = fakeReader(t, 'normal', { command: READER_HELPER_COMMAND });
    await reader.start();
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].binary, '/usr/bin/podman');
    assert.deepEqual(spawns[0].args, ['unshare', '/usr/bin/python3', '-I', '-S', HELPER]);
    assert.deepEqual(spawns[0].options.env, {});
    assert.equal(spawns[0].options.cwd, '/');
    assert.deepEqual(spawns[0].options.stdio, ['pipe', 'pipe', 'pipe']);
});

test('opens, fingerprints, reads, confirms and releases through the wire format', async (t) => {
    const { reader, requests } = fakeReader(t, 'normal');
    await reader.start();
    const exe = await reader.openExecutable(identity);
    assert.deepEqual(Object.keys(exe).sort(),
        ['ctimeNs', 'device', 'dirWorldWritable', 'handle', 'inode', 'mount', 'mtimeNs', 'size']);
    assert.equal(exe.size, EXE.length);
    assert.equal(exe.inode, '18446744073709551557', 'inode numbers keep full precision as strings');
    assert.deepEqual(exe.mount, { id: 41, point: '/', fstype: 'tmpfs', readOnly: false, deviceId: '0:41', rootB64: 'Lw==',
        pointB64: 'Lw==', fsTypeB64: 'dG1wZnM=', ownTableHash: 'a'.repeat(64), bindIdentity: null, generation: 1 });
    assert.equal(exe.dirWorldWritable, true);
    assert.ok(Object.isFrozen(exe) && Object.isFrozen(exe.handle));
    assert.deepEqual(await reader.fingerprint(exe.handle, { maxBytes: EXE.length }), { sha256: sha256(EXE), bytes: EXE.length });
    const bytes = await collect(reader.read(exe.handle, { maxBytes: EXE.length }));
    assert.equal(sha256(bytes), sha256(EXE));

    const script = await reader.openScript({ ...identity, path: 'tool.js' });
    assert.deepEqual(script.mount, { id: 41, point: '/code', fstype: 'tmpfs', readOnly: true, deviceId: '0:41', rootB64: 'Lw==',
        pointB64: 'L2NvZGU=', fsTypeB64: 'dG1wZnM=', ownTableHash: 'a'.repeat(64), bindIdentity: { dev: '67', ino: '42' }, generation: 1 });
    assert.equal(sha256(await collect(reader.read(script.handle, { maxBytes: 4096 }))), sha256(FAKE_SCRIPT));
    assert.equal(await reader.confirmDeleted(exe.handle, '/tmp/prog (deleted)'), true);
    assert.equal(await reader.confirmDeleted(exe.handle, '/tmp/named (deleted)'), false);

    await reader.release(script.handle);
    await assert.rejects(reader.fingerprint(script.handle, { maxBytes: 10 }), { code: 'invalid-argument' });
    const sent = requests();
    const openScript = sent.find((request) => request.op === 'openScript');
    assert.deepEqual(openScript, { id: openScript.id, op: 'openScript', pid: FAKE_PID, start: FAKE_START,
        mark: FAKE_MARK, owner: FAKE_OWNER, path: Buffer.from('tool.js').toString('base64') });
    const reads = sent.filter((request) => request.op === 'read' && request.handle === exe.handle.id);
    assert.ok(reads.length > 1 && reads.every((request) => request.length <= 256 * 1024), 'reads are bounded pulls');
});

test('interleaved data frames from two reads are reassembled per request', async (t) => {
    const { reader, requests } = fakeReader(t, 'interleave', { timeoutMs: 2000 });
    await reader.start();
    const first = await reader.openExecutable(identity);
    const second = await reader.openExecutable(identity);
    const [a, b] = await Promise.all([
        collect(reader.read(first.handle, { maxBytes: EXE.length })),
        collect(reader.read(second.handle, { maxBytes: EXE.length })),
    ]);
    assert.equal(sha256(a), sha256(EXE));
    assert.equal(sha256(b), sha256(EXE));
    const handlesRead = new Set(requests().filter((request) => request.op === 'read').map((request) => request.handle));
    assert.equal(handlesRead.size, 2);
});

test('the frame decoder re-assembles frames split at every byte and rejects malformed frames', () => {
    const frames = [];
    const decoder = createFrameDecoder((value) => frames.push(value));
    const bytes = Buffer.concat([
        frame('J', Buffer.from('{"id":7,"ok":true}')),
        frame('D', Buffer.concat([id4(7), Buffer.from('abc')])),
        frame('D', id4(9)),
        frame('E', id4(7)),
    ]);
    for (const byte of bytes) decoder.push(Buffer.from([byte]));
    assert.deepEqual(frames.map((value) => [value.type, value.id]), [['J', 7], ['D', 7], ['D', 9], ['E', 7]]);
    assert.equal(frames[1].data.toString(), 'abc');
    assert.equal(frames[2].data.length, 0);
    const bad = [
        frame('X', Buffer.from('x')),
        frame('E', Buffer.alloc(5)),
        frame('D', Buffer.alloc(3)),
        frame('J', Buffer.from('[1]')),
        frame('J', Buffer.from('{"id":-1}')),
        frame('J', Buffer.from('not json')),
        Buffer.from([0, 1, 0, 1, 0x4a]),
        Buffer.from([0, 0x10, 0, 5, 0x44]),
    ];
    for (const value of bad) {
        assert.throws(() => createFrameDecoder(() => {}).push(value), { code: 'reader-unavailable' });
    }
});

test('an operation over its limit fails with timeout and is cancelled in a responsive helper', async (t) => {
    const { reader, spawns, requests } = fakeReader(t, 'slow-fingerprint', { timeoutMs: 300 });
    await reader.start();
    const exe = await reader.openExecutable(identity);
    await assert.rejects(reader.fingerprint(exe.handle, { maxBytes: EXE.length }), { code: 'timeout' });
    assert.ok(await waitFor(() => requests().some((request) => request.op === 'ping')));
    await sleep(400);
    const sent = requests();
    const hashed = sent.find((request) => request.op === 'fingerprint');
    assert.ok(sent.some((request) => request.op === 'cancel' && request.target === hashed.id), 'the helper is told to drop it');
    assert.equal(spawns.length, 1, 'a helper that still answers is not replaced');
    assert.equal(sha256(await collect(reader.read(exe.handle, { maxBytes: EXE.length }))), sha256(EXE));
});

test('a silent helper is replaced after a timeout and its handles fail with reader-restarted', async (t) => {
    const { reader, spawns } = fakeReader(t, 'silent-after-open', { timeoutMs: 300 });
    await reader.start();
    const exe = await reader.openExecutable(identity);
    await assert.rejects(reader.fingerprint(exe.handle, { maxBytes: EXE.length }), { code: 'timeout' });
    assert.ok(await waitFor(() => spawns.length === 2), 'the unresponsive helper is replaced');
    assert.ok(spawns[0].child.signalCode === 'SIGKILL' || await waitFor(() => spawns[0].child.signalCode === 'SIGKILL'));
    await assert.rejects(reader.fingerprint(exe.handle, { maxBytes: EXE.length }), { code: 'reader-restarted' });
    assert.ok((await reader.openExecutable(identity)).handle);
});

test('helper death fails in-flight work and older handles with reader-restarted, then restarts', async (t) => {
    const { reader, spawns } = fakeReader(t, 'die-on-fingerprint');
    await reader.start();
    const exe = await reader.openExecutable(identity);
    await assert.rejects(reader.fingerprint(exe.handle, { maxBytes: EXE.length }), { code: 'reader-restarted' });
    assert.ok(await waitFor(() => spawns.length === 2));
    const fresh = await reader.openExecutable(identity);
    assert.notEqual(fresh.handle.generation, exe.handle.generation);
    await assert.rejects(reader.confirmDeleted(exe.handle, '/x'), { code: 'reader-restarted' });
    await assert.rejects(reader.read(exe.handle, { maxBytes: 10 }), { code: 'reader-restarted' });
    await assert.rejects(reader.release(exe.handle), { code: 'reader-restarted' });
    assert.equal(sha256(await collect(reader.read(fresh.handle, { maxBytes: EXE.length }))), sha256(EXE));
});

test('helper error codes map to the contract codes and anything else to reader-unavailable', async (t) => {
    const { reader } = fakeReader(t, 'normal');
    await reader.start();
    // One owner per code: an agent-stalled answer makes the client refuse that owner from then on.
    for (const code of READER_ERROR_CODES) {
        await assert.rejects(reader.openScript({ ...identity, owner: `owner-${code}`, path: `/err/${code}` }), { code });
    }
    assert.deepEqual(reader.stalledOwners(), ['owner-agent-stalled']);
    for (const code of ['invalid-request', 'weird']) {
        await assert.rejects(reader.openScript({ ...identity, path: `/err/${code}` }), { code: 'reader-unavailable' });
    }
    await assert.rejects(reader.openExecutable({ ...identity, start: 1 }), { code: 'identity-changed' });
    await assert.rejects(reader.openExecutable({ ...identity, mark: '1' }), { code: 'identity-changed' });
    await assert.rejects(reader.openScript({ ...identity, mark: '1', path: '/x' }), { code: 'identity-changed' });
    await assert.rejects(reader.openExecutable({ ...identity, pid: 4242 }), { code: 'exited' });
});

test('read applies back-pressure: a paused consumer stops the pulls', async (t) => {
    const { reader, requests } = fakeReader(t, 'normal', { timeoutMs: 2000 });
    await reader.start();
    const exe = await reader.openExecutable(identity);
    const stream = await reader.read(exe.handle, { maxBytes: EXE.length });
    stream.read(0);
    await sleep(300);
    const pulled = () => requests().filter((request) => request.op === 'read').length;
    assert.ok(pulled() >= 1 && pulled() <= 2, `paused consumer pulled ${pulled()} chunks`);
    assert.equal(sha256(await collect(stream)), sha256(EXE));
    assert.equal(pulled(), Math.ceil(EXE.length / (256 * 1024)) + 1, 'one pull per chunk plus the end');
});

test('destroying a read stream early cancels its pull and leaves the reader usable', async (t) => {
    const { reader, requests, spawns } = fakeReader(t, 'normal', { timeoutMs: 2000 });
    await reader.start();
    const exe = await reader.openExecutable(identity);
    const stream = await reader.read(exe.handle, { maxBytes: EXE.length });
    await new Promise((resolve) => stream.once('data', resolve));
    stream.destroy();
    await sleep(200);
    const before = requests().filter((request) => request.op === 'read').length;
    await sleep(200);
    assert.equal(requests().filter((request) => request.op === 'read').length, before, 'no pulls after destroy');
    assert.ok(before < Math.ceil(EXE.length / (256 * 1024)));
    assert.equal((await reader.fingerprint(exe.handle, { maxBytes: EXE.length })).sha256, sha256(EXE));
    assert.equal(spawns.length, 1);
});

test('maxBytes is enforced while reading, also when the helper ignores it', async (t) => {
    const honest = fakeReader(t, 'normal');
    await honest.reader.start();
    const exe = await honest.reader.openExecutable(identity);
    await assert.rejects(honest.reader.fingerprint(exe.handle, { maxBytes: 1000 }), { code: 'too-large' });
    assert.equal((await streamError(honest.reader.read(exe.handle, { maxBytes: 1000 })))?.code, 'too-large');
    const lying = fakeReader(t, 'lie-read');
    await lying.reader.start();
    const lied = await lying.reader.openExecutable(identity);
    assert.equal((await streamError(lying.reader.read(lied.handle, { maxBytes: 1000 })))?.code, 'too-large');
    assert.equal(lying.spawns.length, 1);
    const overrun = fakeReader(t, 'overrun');
    await overrun.reader.start();
    const over = await overrun.reader.openExecutable(identity);
    assert.equal((await streamError(overrun.reader.read(over.handle, { maxBytes: EXE.length })))?.code, 'reader-unavailable');
    assert.ok(await waitFor(() => overrun.spawns.length === 2), 'a helper that sends more than asked is replaced');
});

test('calls before start and after stop are refused; stop ends the helper', async (t) => {
    const { reader, spawns } = fakeReader(t, 'normal');
    await assert.rejects(reader.openExecutable(identity), { code: 'reader-unavailable' });
    await reader.start();
    await reader.start();
    assert.equal(spawns.length, 1);
    const exe = await reader.openExecutable(identity);
    await reader.stop();
    assert.equal(spawns[0].child.exitCode, 0, 'the helper exits on end of input');
    await assert.rejects(reader.openExecutable(identity), { code: 'reader-unavailable' });
    await assert.rejects(reader.fingerprint(exe.handle, { maxBytes: 10 }), { code: 'reader-unavailable' });
    await reader.start();
    await assert.rejects(reader.fingerprint(exe.handle, { maxBytes: 10 }), { code: 'reader-restarted' });
    assert.equal(spawns.length, 2);
});

test('invalid arguments are refused without contacting the helper', async (t) => {
    const { reader, requests } = fakeReader(t, 'normal');
    await reader.start();
    const exe = await reader.openExecutable(identity);
    const o = FAKE_OWNER;
    for (const value of [{ pid: 0, start: 1, mark: 1, owner: o }, { pid: 1.5, start: 1, mark: 1, owner: o },
        { pid: 1, start: '01', mark: 1, owner: o }, { pid: 1, start: -1, mark: 1, owner: o }, { pid: 1, start: 1, owner: o },
        { pid: 1, start: 1, mark: '', owner: o }, { pid: 1, start: 1, mark: 'x', owner: o }, { pid: 1, start: 1, mark: 1 },
        { pid: 1, start: 1, mark: 1, owner: '' }, { pid: 1, start: 1, mark: 1, owner: 42 },
        { pid: 1, start: 1, mark: 1, owner: 'é'.repeat(129) }]) {
        await assert.rejects(reader.openExecutable(value), { code: 'invalid-argument' });
    }
    await assert.rejects(reader.openScript({ ...identity, path: 42 }), { code: 'invalid-argument' });
    for (const bad of ['', 'a\0b', 'x'.repeat(4097), Buffer.alloc(4097, 0x61)]) {
        await assert.rejects(reader.openScript({ ...identity, path: bad }), { code: 'not-regular', reason: 'invalid-path' });
    }
    await assert.rejects(reader.fingerprint(exe.handle, { maxBytes: 256 * 1024 * 1024 + 1 }), { code: 'invalid-argument' });
    await assert.rejects(reader.fingerprint({ generation: exe.handle.generation, id: exe.handle.id }, { maxBytes: 1 }),
        { code: 'invalid-argument' }, 'a look-alike handle is not accepted');
    await assert.rejects(reader.confirmDeleted(exe.handle, 'a\0b'), { code: 'invalid-argument' });
    await assert.rejects(reader.read(exe.handle, { maxBytes: -1 }), { code: 'invalid-argument' });
    await reader.release(exe.handle);
    await assert.rejects(reader.read(exe.handle, { maxBytes: 10 }), { code: 'invalid-argument' });
    assert.deepEqual(requests().map((request) => request.op), ['openExecutable', 'release']);
    await reader.openScript({ ...identity, path: Buffer.alloc(4096, 0x61) });
    assert.equal(Buffer.from(requests().at(-1).path, 'base64').length, 4096);
    await reader.openExecutable({ ...identity, owner: 'o'.repeat(256) });
    assert.equal(requests().at(-1).owner, 'o'.repeat(256), 'an owner of 256 bytes is accepted');
});

test('a helper that never becomes ready fails start without a restart loop', async (t) => {
    const { reader, spawns } = fakeReader(t, 'no-ready', { timeoutMs: 200 });
    await assert.rejects(reader.start(), { code: 'reader-unavailable' });
    await sleep(300);
    assert.equal(spawns.length, 1);
    await assert.rejects(reader.openExecutable(identity), { code: 'reader-unavailable' });
});

test('a malformed frame replaces the helper', async (t) => {
    const { reader, spawns } = fakeReader(t, 'bad-frame');
    await reader.start();
    await assert.rejects(reader.openExecutable(identity), { code: 'reader-restarted' });
    assert.ok(await waitFor(() => spawns.length === 2));
});

test('an open answered after its timeout releases the handle it created', async (t) => {
    const { reader, requests } = fakeReader(t, 'slow-open', { timeoutMs: 300 });
    await reader.start();
    await assert.rejects(reader.openScript({ ...identity, path: '/code/tool.js' }), { code: 'timeout' });
    assert.ok(await waitFor(() => requests().some((request) => request.op === 'release')), 'the late handle is released');
    const open = requests().find((request) => request.op === 'openScript');
    const release = requests().find((request) => request.op === 'release');
    assert.equal(release.handle, 1);
    assert.ok(requests().some((request) => request.op === 'cancel' && request.target === open.id));
    assert.equal((await reader.openExecutable(identity)).handle.id, 2, 'the reader stays usable');
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function wrappedReader(t, scenario, events, options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-reader-unit-'));
    const log = path.join(dir, 'requests.log');
    const helperArgv = [process.execPath, FAKE, scenario, log];
    const spawned = [];
    const reader = createReader({
        command: [process.execPath, WRAPPER, FAKE, scenario, log],
        helperArgv,
        // macOS has no /proc: the identity is the reported start time and the argv the test
        // launched, for a pid that exists; `cmdline` simulates a pid now running another program.
        async readIdentity(pid) {
            events.push(['identity', pid]);
            if (!alive(pid)) return null;
            return { pid, state: 'S', startToken: `linux-proc:${FAKE_HELPER_START}`, uid: process.getuid(),
                cmdline: options.cmdline || helperArgv };
        },
        signal(pid, name) {
            events.push(['signal', pid, name]);
            process.kill(pid, name);
        },
        timeoutMs: 300,
        restartDelayMs: 20,
        spawn(binary, args, spawnOptions) {
            events.push(['spawn']);
            const child = spawnReal(binary, args, spawnOptions);
            spawned.push(child);
            return child;
        },
    });
    const helperPids = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
        .map((line) => JSON.parse(line)).filter((entry) => entry.helperPid).map((entry) => entry.helperPid) : []);
    t.after(async () => {
        await reader.stop();
        for (const pid of helperPids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { reader, helperPids, spawned };
}

test('stop ends the helper process itself, not only its launcher', async (t) => {
    const events = [];
    const { reader, helperPids, spawned } = wrappedReader(t, 'normal+stubborn', events);
    await reader.start();
    const [pid] = helperPids();
    assert.ok(pid && pid !== spawned[0].pid, 'the helper runs under a separate launcher process');
    await reader.stop();
    assert.ok(events.some(([kind, target, name]) => kind === 'signal' && target === pid && name === 'SIGKILL'));
    assert.ok(await waitFor(() => !alive(pid)), 'the exact helper process is gone');
});

test('a restart ends the older helper process before the new one starts', async (t) => {
    const events = [];
    const { reader, helperPids } = wrappedReader(t, 'bad-frame+stubborn', events);
    await reader.start();
    const [first] = helperPids();
    await assert.rejects(reader.openExecutable(identity), { code: 'reader-restarted' });
    assert.ok(await waitFor(() => helperPids().length === 2));
    const killed = events.findIndex(([kind, target]) => kind === 'signal' && target === first);
    const respawned = events.findIndex(([kind], index) => kind === 'spawn' && index > 0);
    assert.ok(killed >= 0 && killed < respawned, `events: ${JSON.stringify(events)}`);
    assert.ok(await waitFor(() => !alive(first)));
});

test('a process whose identity does not match is never signalled', async (t) => {
    const events = [];
    const { reader, helperPids } = wrappedReader(t, 'normal+stubborn', events, { cmdline: ['/bin/other'] });
    await reader.start();
    const [pid] = helperPids();
    await reader.stop();
    assert.ok(events.some(([kind, target]) => kind === 'identity' && target === pid));
    assert.ok(!events.some(([kind]) => kind === 'signal'), 'no signal without an exact identity match');
    assert.ok(alive(pid), 'left for the test cleanup');
});

test('disk and script work share the owner stall limit across helper restarts', async (t) => {
    const { reader, requests } = fakeReader(t, 'normal');
    await reader.start();
    const processes = [{ pid: identity.pid, start: identity.start, startStack: identity.mark }];
    const sample = owner => reader.sampleDisk({ owner, processes, io: true, openFiles: false });
    await assert.rejects(sample(STALLED_OWNER), { code: 'agent-stalled' });
    assert.deepEqual(reader.stalledOwners(), [STALLED_OWNER]);
    await reader.stop();
    await reader.start();
    await assert.rejects(sample(STALLED_OWNER), { code: 'agent-stalled' });
    await assert.rejects(reader.openScript({ ...identity, owner: STALLED_OWNER, path: '/x.js' }), { code: 'agent-stalled' });
    assert.deepEqual(await sample(FAKE_OWNER), [{ io: { status: 'ok', readBytes: '1', writeBytes: '2' } }]);
    assert.equal(requests().filter(req => req.owner === STALLED_OWNER).length, 1);
});

test('an owner reported as agent-stalled is refused by the client for its whole lifetime', async (t) => {
    const { reader, requests, spawns } = fakeReader(t, 'die-on-fingerprint');
    await reader.start();
    const hostile = { ...identity, owner: STALLED_OWNER };
    assert.deepEqual(reader.stalledOwners(), []);
    await assert.rejects(reader.openScript({ ...hostile, path: '/x.js' }), { code: 'agent-stalled' });
    assert.deepEqual(reader.stalledOwners(), [STALLED_OWNER]);
    assert.ok(Object.isFrozen(reader.stalledOwners()));
    await assert.rejects(reader.openScript({ ...hostile, path: '/y.js' }), { code: 'agent-stalled' });
    const exe = await reader.openExecutable(hostile);
    assert.ok(exe.handle, 'program files of a stalled owner are still opened');
    await assert.rejects(reader.confirmDeleted(exe.handle, '/x (deleted)'), { code: 'agent-stalled' });
    assert.ok((await reader.openScript({ ...identity, path: '/code/tool.js' })).handle, 'other owners are served');
    const scriptsFor = (owner) => requests().filter((request) => ['openScript', 'confirmDeleted'].includes(request.op)
        && (request.owner === owner || (request.op === 'confirmDeleted' && request.handle === exe.handle.id)));
    assert.equal(scriptsFor(STALLED_OWNER).length, 1, 'answered by the client itself after the first refusal');
    // A helper restart must not hand the stalled owner a fresh budget.
    await assert.rejects(reader.fingerprint(exe.handle, { maxBytes: 10 }), { code: 'reader-restarted' });
    assert.ok(await waitFor(() => spawns.length === 2));
    await reader.openExecutable(identity);
    await assert.rejects(reader.openScript({ ...hostile, path: '/z.js' }), { code: 'agent-stalled' });
    assert.equal(scriptsFor(STALLED_OWNER).length, 1);
    assert.equal(READER_ERROR_CODES.includes('agent-stalled'), true);
});

test('an old initial helper stopping cannot cancel a newly started helper', async (t) => {
    const children = [];
    const reader = createReader({
        command: [process.execPath, FAKE, 'normal'], timeoutMs: 200, restartDelayMs: 10,
        spawn(binary, args, options) {
            const scenario = children.length ? 'normal' : 'no-ready+stubborn';
            const child = spawnReal(binary, [FAKE, scenario], options);
            children.push(child);
            return child;
        },
    });
    t.after(() => reader.stop());
    const first = reader.start().catch((error) => error);
    const stopping = reader.stop();
    const second = reader.start();
    assert.equal((await first).code, 'reader-unavailable');
    await second;
    await stopping;
    assert.equal(children.length, 2);
    const opened = await reader.openExecutable(identity);
    assert.ok(opened.handle);
    await reader.release(opened.handle);
});

test('mount proof calls preserve byte identity and the active helper stamp', async (t) => {
    const { reader, requests } = fakeReader(t, 'normal');
    assert.equal(reader.getProofStamp(), null);
    await reader.start();
    const sources = await reader.resolveMountSources(['/ws/code']);
    assert.deepEqual(sources, { generation: 1, ownTableHash: 'a'.repeat(64),
        entries: [{ deviceId: '0:41', rootB64: 'Lw==', fsTypeB64: 'dG1wZnM=' }] });
    assert.deepEqual(reader.getProofStamp(), { generation: 1, ownTableHash: 'a'.repeat(64) });
    const described = await reader.describeProcessMounts({ pid: FAKE_PID, start: FAKE_START, targets: ['/code'] });
    assert.deepEqual(described.identity, { pid: FAKE_PID, start: FAKE_START });
    assert.equal(described.entries[0].pointB64, Buffer.from('/code').toString('base64'));
    assert.equal(described.root.pointB64, 'Lw==');
    const script = await reader.openScript({ ...identity, path: '/code/tool.js' });
    assert.deepEqual(reader.getProofStamp(), { generation: script.mount.generation, ownTableHash: script.mount.ownTableHash });
    await assert.rejects(reader.resolveMountSources(Array(9).fill('/x')), { code: 'invalid-argument' });
    await assert.rejects(reader.resolveMountSources(['/x/../y']), { code: 'invalid-argument' });
    await assert.rejects(reader.describeProcessMounts({ pid: FAKE_PID, start: FAKE_START, targets: Array(5).fill('/x') }), { code: 'invalid-argument' });
    assert.equal(requests().filter((entry) => entry.op === 'resolveMountSources').length, 1);
    await reader.stop();
    assert.equal(reader.getProofStamp(), null);
});

test('malformed mount proofs cannot become a trusted stamp', async (t) => {
    const { reader } = fakeReader(t, 'bad-proof');
    await reader.start();
    await assert.rejects(reader.resolveMountSources(['/x']), { code: 'reader-unavailable' });
    assert.equal(reader.getProofStamp(), null);
});

test('private root witness is optional, request-bound and generation-bound', async (t) => {
    const { reader, requests } = fakeReader(t, 'private-proof');
    const privateRoot = { containerId: 'a'.repeat(64), layerId: 'c'.repeat(64) };
    await reader.start();
    const ordinary = await reader.openExecutable(identity);
    assert.equal(ordinary.mount.privateRoot, undefined);
    const exe = await reader.openExecutable({ ...identity, privateRoot });
    const script = await reader.openScript({ ...identity, path: '/usr/test.js', privateRoot });
    assert.deepEqual(exe.mount.privateRoot, privateRoot);
    assert.deepEqual(script.mount.privateRoot, privateRoot);
    assert.equal(exe.mount.generation, script.mount.generation);
    assert.equal(requests().find((entry) => entry.op === 'openExecutable').privateRoot, undefined);
    assert.deepEqual(requests().find((entry) => entry.op === 'openScript').privateRoot, privateRoot);
    await assert.rejects(reader.openScript({ ...identity, path: '/x', privateRoot: { ...privateRoot, layerId: 'abc' } }), { code: 'invalid-argument' });
    await assert.rejects(reader.openExecutable({ ...identity, privateRoot: { ...privateRoot, extra: true } }), { code: 'invalid-argument' });
});

test('a helper witness for a different root cannot be adopted', async (t) => {
    const { reader } = fakeReader(t, 'private-wrong');
    await reader.start();
    await assert.rejects(reader.openExecutable({ ...identity, privateRoot: { containerId: 'a'.repeat(64), layerId: 'c'.repeat(64) } }), { code: 'reader-unavailable' });
});

test('Slice 1: reader.retireOwner and reader.stats round-trip over the wire format and handle inactive reader safely', async (t) => {
    const { reader, requests } = fakeReader(t, 'normal');
    assert.deepEqual(await reader.retireOwner('repo/agent#1'), { retired: 0 });
    assert.equal(await reader.stats(), null);
    await reader.start();
    assert.deepEqual(await reader.retireOwner('repo/agent#1'), { retired: 1 });
    const stats = await reader.stats();
    assert.equal(stats.workerSpawns, 1);
    assert.equal(stats.workerReuses, 2);
    assert.equal(requests().some((r) => r.op === 'retireOwner' && r.owner === 'repo/agent#1'), true);
    assert.equal(requests().some((r) => r.op === 'stats'), true);
    await assert.rejects(reader.retireOwner(''), { code: 'invalid-argument' });
});
