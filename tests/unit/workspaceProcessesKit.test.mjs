// Shared fixtures for the workspaceProcesses tests: a fake process table, a fake reader, a manual clock and timers, and a
// rig that wires an inventory to them. This file holds no tests of its own.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { encodeAnswer } from '../../cli/server/workspaceProcesses/commandLineFrames.mjs';
import { readerLabel } from '../../cli/server/workspaceProcesses/programState.mjs';
import { createProcessInventory } from '../../cli/server/workspaceProcesses/inventory.mjs';

export function sha256Of(content) {
    return crypto.createHash('sha256').update(content).digest('hex');
}

function enoent(path) {
    return Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
}

export function createClock(start = 1_000_000) {
    let value = start;
    return { now: () => value, advance(ms) { value += ms; }, set(next) { value = next; } };
}

// Timers that only run when the test says so.
export function createScheduler(clock) {
    const tasks = [];
    let counter = 0;
    return {
        setTimeout(callback, delay) {
            counter += 1;
            const task = { id: counter, due: clock.now() + delay, callback };
            tasks.push(task);
            return { id: task.id, unref() {} };
        },
        clearTimeout(handle) {
            const index = tasks.findIndex((task) => task.id === handle?.id);
            if (index >= 0) tasks.splice(index, 1);
        },
        pending: () => tasks.length,
        // `wait: false` does not wait for the callbacks a timer starts (a poll timer waits for the poll in flight).
        async advance(ms, { wait = true } = {}) {
            clock.advance(ms);
            for (;;) {
                tasks.sort((a, b) => a.due - b.due);
                const task = tasks[0];
                if (!task || task.due > clock.now()) break;
                tasks.shift();
                const result = task.callback();
                if (wait) await result;
                else Promise.resolve(result).catch(() => {});
            }
        },
    };
}

export function createFakeProc(root = '/proc') {
    const procs = new Map();
    const set = (fields, number, value) => { fields[number] = String(value); };
    function statText(pid, proc) {
        if (typeof proc.onStat === 'function') proc.onStat(proc);
        const fields = Array(52).fill('0');
        set(fields, 3, 'S');
        set(fields, 4, proc.ppid);
        set(fields, 14, proc.utime);
        set(fields, 15, proc.stime);
        set(fields, 22, proc.start);
        set(fields, 24, proc.rssPages);
        set(fields, 28, proc.startStack);
        return `${pid} (${proc.comm}) ${fields.slice(3).join(' ')}\n`;
    }
    const failures = new Map();
    function locate(path) {
        const match = new RegExp(`^${root}/(\\d+)/(.+)$`).exec(path);
        if (!match) throw enoent(path);
        const proc = procs.get(Number(match[1]));
        if (!proc) throw enoent(path);
        const failure = failures.get(`${match[1]}:${match[2]}`);
        if (failure) throw Object.assign(new Error(`${failure} ${path}`), { code: failure });
        return { pid: Number(match[1]), proc, name: match[2] };
    }
    // Counts what the sampler asks of the file system, separately for the synchronous calls and for the asynchronous ones.
    const ops = { sync: 0, async: 0, syncBy: {}, asyncBy: {} };
    const count = (kind, name) => {
        ops[kind] += 1;
        const by = kind === 'sync' ? ops.syncBy : ops.asyncBy;
        by[name] = (by[name] || 0) + 1;
    };
    const fs = {
        readdirSync(path) {
            count('sync', 'list');
            if (path !== root) throw enoent(path);
            return ['self', 'cpuinfo', ...[...procs.keys()].map(String)];
        },
        // Reads the status line into the caller's buffer, like the real adapter.
        readInto(path, buffer) {
            const { pid, proc, name } = locate(path);
            count('sync', name);
            if (name !== 'stat') throw enoent(path);
            return buffer.write(statText(pid, proc), 0, 'utf8');
        },
        // The owner of a process directory, like the real one.
        statSync(path) {
            const match = new RegExp(`^${root}/(\\d+)$`).exec(path);
            if (!match || !procs.has(Number(match[1]))) throw enoent(path);
            const failure = failures.get(`${match[1]}:owner`);
            if (failure) throw Object.assign(new Error(`${failure} ${path}`), { code: failure });
            count('sync', 'owner');
            return { uid: procs.get(Number(match[1])).boxUid };
        },
        readFileSync(path) {
            const { pid, proc, name } = locate(path);
            count('sync', name);
            if (name === 'stat') return statText(pid, proc);
            if (name === 'status') {
                if (proc.statusText !== undefined) return proc.statusText;
                const nsLine = Array.isArray(proc.nsPids) ? `NSpid:\t${proc.nsPids.join('\t')}\n` : '';
                return `Name:\t${proc.comm}\nUid:\t${proc.boxUid}\t${proc.boxUid}\t${proc.boxUid}\t${proc.boxUid}\n${nsLine}`;
            }
            if (name === 'uid_map') {
                if (proc.uidMap === null) throw enoent(path);
                return proc.uidMap;
            }
            throw enoent(path);
        },
        readlinkSync(path) {
            const { proc, name } = locate(path);
            count('sync', name);
            if (name === 'ns/pid') return proc.ns;
            if (name === 'exe') {
                if (proc.exe === null) throw enoent(path);
                return proc.exe;
            }
            // The text of the root link: the same for every process unless a test gives `rootLink` (a chroot).
            if (name === 'root') return proc.rootLink ?? '/';
            // The mount namespace link: the same for every process unless a test gives `mntNs` (a program that unshared its mounts).
            if (name === 'ns/mnt') return proc.mntNs ?? 'mnt:[4026531841]';
            throw enoent(path);
        },
        async readPrefix(path, max) {
            const { proc, name } = locate(path);
            count('async', name);
            if (name !== 'cmdline') throw enoent(path);
            if (hangs.has(path)) await hangs.get(path).promise;
            const bytes = Buffer.isBuffer(proc.cmdline) ? proc.cmdline : Buffer.from(proc.args.length ? `${proc.args.join('\0')}\0` : '');
            return bytes.subarray(0, max);
        },
    };
    const hangs = new Map();
    return {
        root,
        fs,
        ops,
        resetOps() { ops.sync = 0; ops.async = 0; ops.syncBy = {}; ops.asyncBy = {}; },
        // Makes the command line read of one process never answer (until `release` is called on the returned handle).
        hangCommandLine(pid) {
            let release;
            const promise = new Promise((resolve) => { release = resolve; });
            hangs.set(`${root}/${pid}/cmdline`, { promise });
            return { release() { hangs.delete(`${root}/${pid}/cmdline`); release(); } };
        },
        pids: () => [...procs.keys()],
        add(pid, options = {}) {
            const proc = {
                ppid: 1, comm: 'prog', start: pid * 10, startStack: '281474000000000', args: [], exe: '/usr/bin/prog',
                ns: 'pid:[4026531836]', utime: 0, stime: 0, rssPages: 0, boxUid: 100000, uidMap: '0 1000 1\n1000 100000 1000\n',
                cmdline: null, ...options,
            };
            procs.set(pid, proc);
            return proc;
        },
        update(pid, patch) { Object.assign(procs.get(pid), patch); },
        // Makes one file of one process fail with an error code, for example EACCES.
        failRead(pid, name, code = 'EACCES') { failures.set(`${pid}:${name}`, code); },
        clearFailure(pid, name) { failures.delete(`${pid}:${name}`); },
        remove(pid) { procs.delete(pid); },
        has: (pid) => procs.has(pid),
        get: (pid) => procs.get(pid),
    };
}

export function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

const fixtureStamp = { generation: 1, ownTableHash: sha256Of('fixture mount table') };

function fixtureIdentity(owner, point) {
    const bytes = sha256Of(JSON.stringify([owner, point])).slice(0, 12);
    const ino = String(parseInt(bytes, 16));
    const fsType = point === '/' ? 'fuse.fuse-overlayfs' : 'tmpfs';
    return {
        deviceId: point === '/' ? '0:2' : '0:3',
        rootB64: Buffer.from(point === '/' ? '/' : `/fixtures/${ino}`).toString('base64'),
        fsTypeB64: Buffer.from(fsType).toString('base64'), bindIdentity: { dev: '1', ino },
    };
}

let inodeCounter = 100;

// A reader that answers from the fake process table. Executables and scripts are described with `setExecutable` and `setScript`.
// With `proofStamp: true` the reader also has `getProofStamp`, like the real one: it answers `state.proofStamp`, the stamp of the
// mount table the reader last saw (the stamp of every opened mount by default); a test makes it newer to stand for a table change.
export function createFakeReader(proc, { proofStamp = false } = {}) {
    const calls = [];
    const released = [];
    const retiredOwners = [];
    const handles = new Map();
    const executables = new Map();
    const scripts = new Map();
    const marks = [];
    const ownerOfHandle = new Map();
    let counter = 0;
    const state = { gate: null, deleted: true, started: 0, stopped: 0, hold: null };
    function fileInfo(spec, kind, owner) {
        counter += 1;
        const handle = `h${counter}`;
        const content = Buffer.from(spec.content ?? kind);
        handles.set(handle, { spec, content });
        const mount = spec.mount ?? { id: 1, point: '/', fstype: 'fuse.fuse-overlayfs', readOnly: false };
        return {
            handle, size: spec.size ?? content.length, inode: spec.inode, device: spec.device ?? 1, mtimeNs: spec.mtimeNs ?? '1', ctimeNs: spec.ctimeNs ?? '1',
            mount: { ...fixtureStamp, ...fixtureIdentity(owner, mount.point), pointB64: Buffer.from(mount.point || '').toString('base64'), ...mount }, dirWorldWritable: 'dirWorldWritable' in spec ? spec.dirWorldWritable : false,
        };
    }
    // Like the helper: the start time and the start-of-stack mark must still be the ones the sampler read.
    function alive(pid, start, mark, op, owner) {
        marks.push({ op, pid, start, mark, owner });
        if (typeof owner !== 'string' || owner === '' || Buffer.byteLength(owner) > 256) throw Object.assign(new TypeError('owner must be a non-empty string of at most 256 bytes'), { code: 'invalid-argument' });
        if (typeof mark !== 'string' || !/^\d+$/.test(mark)) throw Object.assign(new TypeError('mark must be a digit string'), { code: 'invalid-argument' });
        const current = proc.get(pid);
        if (!current) throw Object.assign(new Error('gone'), { code: 'exited' });
        if (current.start !== start || current.startStack !== mark) throw Object.assign(new Error('replaced'), { code: 'identity-changed' });
        return current;
    }
    const api = {
        calls, released, retiredOwners, handles, state, marks, dispatched: [], pending: { now: 0, peak: 0 },
        setExecutable(pid, spec) { executables.set(pid, { inode: ++inodeCounter, ...spec }); },
        setScript(pid, path, spec) { scripts.set(`${pid}:${path}`, { inode: ++inodeCounter, ...spec }); },
        start() { state.started += 1; return state.startGate ? state.startGate.promise : undefined; },
        stop() { state.stopped += 1; },
        retireOwner(owner) { retiredOwners.push(owner); return Promise.resolve({ retired: 1 }); },
        stats() { return Promise.resolve({ workerSpawns: 0, workerReuses: 0, workerRetirements: retiredOwners.length }); },
        async openExecutable({ pid, start, mark, owner }) {
            calls.push(`openExecutable:${pid}`);
            alive(pid, start, mark, 'openExecutable', owner);
            const spec = executables.get(pid) || { inode: ++inodeCounter, content: `exe-${pid}` };
            if (spec.openFailWith) throw Object.assign(new Error(spec.openFailWith), { code: spec.openFailWith });
            return fileInfo(spec, `exe-${pid}`, owner);
        },
        async openScript({ pid, start, mark, path, owner }) {
            calls.push(`openScript:${pid}:${path}`);
            alive(pid, start, mark, 'openScript', owner);
            const spec = scripts.get(`${pid}:${path}`);
            if (!spec) throw Object.assign(new Error('no such file'), { code: 'permission' });
            if (spec.openFailWith) throw Object.assign(new Error(spec.openFailWith), { code: spec.openFailWith });
            return fileInfo(spec, path, owner);
        },
        async confirmDeleted(handle, linkText) { calls.push(`confirmDeleted:${linkText}`); return state.deleted; },
        async fingerprint(handle) {
            calls.push(`fingerprint:${handle}`);
            if (state.gate) await state.gate.promise;
            const held = handles.get(handle);
            if (!held || released.includes(handle)) throw Object.assign(new Error('released'), { code: 'identity-changed' });
            if (held.spec.failWith) throw Object.assign(new Error(held.spec.failWith), { code: held.spec.failWith });
            return { sha256: sha256Of(held.content), bytes: held.content.length };
        },
        async read(handle) {
            calls.push(`read:${handle}`);
            return Readable.from([handles.get(handle).content]);
        },
        async release(handle) { released.push(handle); },
    };
    // Like the helper: only so many requests may be pending at once, the rest are refused as busy; `latency` makes each
    // request take a turn of the event loop, so that requests overlap.
    for (const name of ['openExecutable', 'openScript', 'confirmDeleted', 'fingerprint']) {
        const inner = api[name];
        api[name] = async (...args) => {
            const { pending } = api;
            pending.now += 1;
            pending.peak = Math.max(pending.peak, pending.now);
            try {
                if (state.maxPending && pending.now > state.maxPending) throw Object.assign(new Error('busy'), { code: 'reader-unavailable' });
                if (state.latency) await new Promise((resolve) => { setImmediate(resolve); });
                // `state.hold` maps an owner to a promise its requests wait for before they are answered (a helper that is slow for
                // one owner only, keyed by agent reference; `state.holdOps` limits it to some operations); `dispatched` records what left the door, in order.
                const owner = typeof args[0] === 'object' ? args[0].owner : ownerOfHandle.get(args[0]);
                api.dispatched.push(`${name}:${owner ?? ''}`);
                const heldFor = state.hold && typeof owner === 'string' ? state.hold.get(owner.split('#')[0]) : null;
                if (heldFor && (!state.holdOps || state.holdOps.has(name))) await heldFor;
                const answer = await inner(...args);
                if ((name === 'openExecutable' || name === 'openScript') && answer?.handle) ownerOfHandle.set(answer.handle, owner);
                return answer;
            } finally {
                pending.now -= 1;
            }
        };
    }
    if (proofStamp) {
        state.proofStamp = fixtureStamp;
        api.getProofStamp = () => state.proofStamp;
    }
    return api;
}

export function agentContainer(agent, firstPid, overrides = {}) {
    const name = overrides.name || `ploinky_${agent.replace('/', '_')}`;
    const container = {
        name, agent, instance: `i-${name}`, enableGeneration: 1, imageRef: `image/${agent}`, imageId: `sha256:${agent}`, firstPid, canary: false,
        mounts: [
            { source: `/ws/code/${agent}`, target: '/code', readOnly: true, runtimeBind: true },
            { source: `/ws/home/${agent}`, target: '/root', readOnly: false, runtimeBind: true },
        ],
        ...overrides,
    };
    const owner = readerLabel(agent, firstPid, firstPid * 10);
    container.mounts = container.mounts.map((bind) => {
        const origin = fixtureIdentity(owner, bind.target);
        return { origin, bindIdentity: origin.bindIdentity, ...bind };
    });
    const root = fixtureIdentity(owner, '/');
    container.mountProof ??= { ...fixtureStamp, complete: true, root, rootIdentity: root.bindIdentity, protectedOrigins: [fixtureIdentity(owner, '/fixture-secret')] };
    return container;
}

// Wires an inventory to the fakes. `addAgent` creates a container's namespace, its monitor process and its first process.
export function createRig(options = {}) {
    const clock = createClock();
    const scheduler = createScheduler(clock);
    const proc = createFakeProc();
    const reader = createFakeReader(proc, { proofStamp: options.proofStamp === true });
    // With `batch: true` command lines are read by a fake batch reader (`rig.batch`) instead of through the fake file system.
    const batch = options.batch ? createFakeBatchReader(proc) : null;
    const reads = [];
    const records = [];
    const containers = [];
    const boxNs = 'pid:[1]';
    proc.add(1, { comm: 'init', ns: boxNs, ppid: 0, exe: '/usr/bin/init', args: ['init'] });
    proc.add(5, { comm: 'node', ns: boxNs, ppid: 1, exe: '/usr/bin/node', args: ['node', 'router.js'] });
    let nextNs = 4026540000;
    const inventory = createProcessInventory({
        fs: proc.fs,
        onProcRead: (kind, pid) => reads.push(`${kind}:${pid}`),
        reader,
        now: clock.now,
        scheduler,
        listContainers: async () => {
            rig.listCalls += 1;
            if (rig.listFailure) throw new Error(rig.listFailure);
            return containers.map((container) => ({ ...container }));
        },
        containersStamp: () => rig.stamp,
        ...(batch ? { commandLineReader: batch } : {}),
        grantHolders: () => ['AchillesIDE/securityMonitorAgent'],
        lastReinstall: async () => null,
        options: { detailsDeadlineMs: 800, ...(options.samplerOptions || {}) },
        ...(options.deps || {}),
    });
    const rig = {
        listCalls: 0, listFailure: null, stamp: '',
        clock, scheduler, proc, reader, batch, reads, records, containers, inventory, boxNs,
        addAgent(agent, { firstPid, conmonPid = firstPid + 1000, listed = true, container = {} } = {}) {
            nextNs += 1;
            const ns = `pid:[${nextNs}]`;
            const name = container.name || `ploinky_${agent.replace('/', '_')}`;
            proc.add(conmonPid, { comm: 'conmon', ns: boxNs, ppid: 1, exe: '/usr/bin/conmon', args: ['conmon', '--api-version', '1', '-n', name, '-c', 'abc'] });
            proc.add(firstPid, { comm: 'start', ns, ppid: conmonPid, exe: '/usr/bin/sh', args: ['sh', '/code/start.sh'] });
            const entry = agentContainer(agent, firstPid, { name, ...container });
            if (listed) containers.push(entry);
            return {
                agent, ns, firstPid, conmonPid, container: entry,
                spawn(pid, spawnOptions = {}) { return proc.add(pid, { ns, ppid: firstPid, ...spawnOptions }); },
            };
        },
        subscribe(subscribeOptions = {}) {
            const sink = [];
            const subscription = inventory.subscribe({ ...subscribeOptions, onRecord: (record) => { records.push(record); sink.push(record); } });
            return { subscription, sink };
        },
        async open(subscribeOptions = {}) {
            const handle = rig.subscribe(subscribeOptions);
            await inventory.poll();
            await settle();
            return handle;
        },
        async tick(ms = 1000) {
            clock.advance(ms);
            await inventory.poll();
            await settle();
        },
        // Advances time in one-second polls, as the timer would.
        async run(ms) {
            for (let elapsed = 0; elapsed < ms; elapsed += 1000) await rig.tick(1000);
        },
        types: (list = records) => list.map((record) => record.t),
        of: (type, list = records) => list.filter((record) => record.t === type),
    };
    return rig;
}

// Lets promise chains started by a poll (hashing, details) run to completion.
export async function settle() {
    for (let round = 0; round < 25; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

// A command-line reader that answers from the fake process table, in batches like the real one: every read requested in one
// turn of the event loop goes into one batch. `stall` lists the pids whose read does not return (their request fails `stalled`,
// as the real reader reports its culprit); `bound` makes every read fail `stalled` at once, as past the bound of abandoned threads.
export function createFakeBatchReader(proc) {
    const queue = [];
    let scheduled = false;
    const api = {
        batches: [],
        requests: [],
        hold: new Map(),
        stall: new Set(),
        bound: false,
        started: 0,
        stopped: 0,
        start() { api.started += 1; },
        stop() { api.stopped += 1; },
        read(pid, _max, options = {}) {
            return new Promise((resolve, reject) => {
                queue.push({ pid, options, resolve, reject });
                if (scheduled) return;
                scheduled = true;
                queueMicrotask(() => {
                    scheduled = false;
                    const batch = queue.splice(0);
                    api.batches.push(batch.map((request) => request.pid));
                    api.requests.push(...batch.map((request) => ({ pid: request.pid, digestOnly: Boolean(request.options.digestOnly), cap: request.options.cap })));
                    for (const request of batch) {
                        const process = proc.get(request.pid);
                        // `hold` maps a pid to a promise its answer waits for (a read that is slow); what it answers is read now.
                        if (api.hold.has(request.pid)) {
                            const answer = process ? Buffer.from(process.args.length ? `${process.args.join('\0')}\0` : '') : null;
                            const waiting = api.hold.get(request.pid);
                            void waiting.then(() => (answer ? request.resolve(request.options.digestOnly ? { digest: sha256Of(answer), overLimit: false } : { bytes: answer, overLimit: false }) : request.resolve(null)));
                            continue;
                        }
                        if (api.bound) request.reject(Object.assign(new Error('bound'), { code: 'stalled', scope: 'bound' }));
                        else if (api.stall.has(request.pid)) request.reject(Object.assign(new Error('stalled'), { code: 'stalled', pid: request.pid, culprit: true }));
                        else if (!process) request.resolve(null);
                        else {
                            const bytes = Buffer.isBuffer(process.cmdline) ? process.cmdline : Buffer.from(process.args.length ? `${process.args.join('\0')}\0` : '');
                            if (request.options.digestOnly) request.resolve({ digest: sha256Of(bytes), overLimit: false });
                            else if (bytes.length > (request.options.cap ?? Infinity)) request.resolve({ tooBig: true, length: bytes.length });
                            else request.resolve({ bytes, overLimit: false });
                        }
                    }
                });
            });
        },
    };
    return api;
}

// A stand-in for child_process.spawn, to test the reader's handling of children that cannot start or die. `behavior.mode` is
// 'fail' (the child errors and exits a turn after it was created), 'work' (it answers every batch), or 'throw' (spawn throws).
// `behavior.starts` collects [command, arguments, options] of every start; `behavior.kills` counts the signals sent.
export function createFakeSpawn(behavior) {
    return function fakeSpawn(command, args, options) {
        behavior.starts.push({ command, args, options });
        if (behavior.mode === 'throw') throw Object.assign(new Error('spawn failed'), { code: 'EAGAIN' });
        const child = new EventEmitter();
        child.stdout = Object.assign(new EventEmitter(), { unref() {}, destroy() {} });
        child.stdin = Object.assign(new EventEmitter(), {
            unref() {},
            destroy() {},
            write(line) {
                if (behavior.mode !== 'work') return true;
                const [id, ...words] = String(line).trim().split(' ');
                const pids = words.map((word) => Number(word.split(':')[0]));
                setImmediate(() => child.stdout.emit('data', encodeAnswer(Number(id), pids.map((_, index) => ({ status: 'ok', offset: index * 2, length: 2, overLimit: false })), Buffer.alloc(pids.length * 2, 'x'), pids.length * 2)));
                return true;
            },
        });
        child.unref = () => {};
        child.kill = (signal) => { behavior.kills = (behavior.kills || 0) + 1; behavior.lastSignal = signal; setImmediate(() => child.emit('exit', null, signal)); return true; };
        if (behavior.mode === 'fail') setImmediate(() => { child.emit('error', Object.assign(new Error('child failed'), { code: 'ENOENT' })); child.emit('exit', 1); });
        return child;
    };
}
