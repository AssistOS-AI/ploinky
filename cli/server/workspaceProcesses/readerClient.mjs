import { spawn as spawnDefault } from 'node:child_process';
import fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

// Client of readerHelper.py, the long-lived file reader that runs inside podman's user
// namespace. Requests are JSON lines; answers are frames: a 4-byte big-endian payload length
// (the type byte is not counted), one type byte, then the payload. 'J' is a JSON answer with
// its id (id 0 is the ready frame, which carries the helper's own pid and start time), 'D' a
// data chunk whose payload starts with the 4-byte request id, 'E' the end of a data answer
// (exactly the 4-byte request id).

const HELPER = fileURLToPath(new URL('./readerHelper.py', import.meta.url));
export const READER_HELPER_COMMAND = Object.freeze([
    '/usr/bin/podman', 'unshare', '/usr/bin/python3', '-I', '-S', HELPER,
]);
export const READER_ERROR_CODES = Object.freeze([
    'identity-changed', 'permission', 'not-regular', 'pseudo-fs', 'untrusted-fs', 'outside-root',
    'too-large', 'timeout', 'reader-restarted', 'reader-unavailable', 'exited', 'agent-stalled',
]);
export const READER_MAX_BYTES = 256 * 1024 * 1024;
const MAX_PATH_BYTES = 4096;
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_JSON_FRAME = 65536;
const MAX_DATA_FRAME = 4 + 1024 * 1024;
const MAX_PID = 4194304;
const MAX_REQUEST_ID = 0xffffffff;
const STABLE_RUN_MS = 5_000;
const EXIT_GRACE_MS = 200;
const LIVENESS_MS = 2_000;
const STDERR_TAIL = 2048;
const PROTOCOL = 2;
const MAX_OWNER_BYTES = 256;
const LATE_OPENS = 1024;
const OPEN_OPS = new Set(['openExecutable', 'openScript']);
const FRAME_TYPES = Object.freeze({ 0x4a: 'J', 0x44: 'D', 0x45: 'E' });
const DIGITS = /^(?:0|[1-9][0-9]{0,19})$/;
const SHA256 = /^[0-9a-f]{64}$/;

function readerError(code, reason) {
    const error = new Error(`workspace process reader: ${code}${reason ? ` (${reason})` : ''}`);
    error.code = code;
    if (reason) error.reason = reason;
    return error;
}
function invalidArgument(message) {
    const error = new TypeError(`workspace process reader: ${message}`);
    error.code = 'invalid-argument';
    return error;
}
function protocolError(reason) {
    return Object.assign(readerError('reader-unavailable', reason), { protocol: true });
}
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createFrameDecoder(onFrame) {
    let pending = Buffer.alloc(0);
    function decode(type, payload) {
        if (type === 'D') return { type, id: payload.readUInt32BE(0), data: payload.subarray(4) };
        if (type === 'E') return { type, id: payload.readUInt32BE(0) };
        let message;
        try { message = JSON.parse(payload.toString('utf8')); } catch { throw protocolError('malformed-json-frame'); }
        if (!isPlainObject(message) || !Number.isSafeInteger(message.id)
            || message.id < 0 || message.id > MAX_REQUEST_ID) {
            throw protocolError('invalid-json-frame');
        }
        return { type, id: message.id, message };
    }
    return {
        push(chunk) {
            pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
            while (pending.length >= 5) {
                const length = pending.readUInt32BE(0);
                const type = FRAME_TYPES[pending[4]];
                if (!type || (type === 'J' && length > MAX_JSON_FRAME) || (type === 'E' && length !== 4)
                    || (type === 'D' && (length < 4 || length > MAX_DATA_FRAME))) throw protocolError('invalid-frame');
                if (pending.length < 5 + length) return;
                const payload = pending.subarray(5, 5 + length);
                pending = pending.subarray(5 + length);
                onFrame(decode(type, payload));
            }
        },
    };
}

function pathBytes(value, name) {
    if (typeof value === 'string') return Buffer.from(value, 'utf8');
    if (value instanceof Uint8Array) return Buffer.from(value);
    throw invalidArgument(`${name} must be a string or bytes`);
}
function validPathBytes(bytes) {
    return bytes.length > 0 && bytes.length <= MAX_PATH_BYTES && !bytes.includes(0);
}
function digitText(value, name) {
    const text = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
    if (typeof text !== 'string' || !DIGITS.test(text)) throw invalidArgument(`${name} must be a decimal integer`);
    return text;
}
// The program the sampler saw: pid, start time (field 22) and start-of-stack mark (field 28).
function checkIdentity(pid, start, mark, owner) {
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID) throw invalidArgument('pid must be a process id');
    // The owner (agent and container instance, or "ploinky") shares one stall budget in the
    // helper across all of that agent's PID namespaces. It is opaque here.
    if (typeof owner !== 'string' || !owner || Buffer.byteLength(owner, 'utf8') > MAX_OWNER_BYTES) {
        throw invalidArgument(`owner must be a non-empty string of at most ${MAX_OWNER_BYTES} bytes`);
    }
    return { pid, start: digitText(start, 'start'), mark: digitText(mark, 'mark'), owner };
}
function sameArgv(observed, expected) {
    return Array.isArray(observed) && observed.length === expected.length
        && observed.every((value, index) => value === expected[index]);
}
// Identity of a process as the Router's /proc shows it; null when it is gone.
export async function readLinuxProcessIdentity(pid, { procRoot = '/proc' } = {}) {
    try {
        const [stat, status, cmdline] = await Promise.all([
            fsp.readFile(`${procRoot}/${pid}/stat`, 'latin1'),
            fsp.readFile(`${procRoot}/${pid}/status`, 'latin1'),
            fsp.readFile(`${procRoot}/${pid}/cmdline`),
        ]);
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]);
        if (!/^\d+$/.test(fields[19] || '') || !Number.isSafeInteger(uid)) return null;
        return {
            pid, state: fields[0], startToken: `linux-proc:${fields[19]}`, uid,
            cmdline: cmdline.toString('utf8').split('\0').filter(Boolean),
        };
    } catch (error) {
        if (['ENOENT', 'ESRCH', 'ENOTDIR'].includes(error?.code)) return null;
        throw error;
    }
}
function checkMaxBytes(options) {
    const maxBytes = options?.maxBytes;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > READER_MAX_BYTES) {
        throw invalidArgument(`maxBytes must be an integer from 0 to ${READER_MAX_BYTES}`);
    }
    return maxBytes;
}
function parseMountIdentity(value, point = false) {
    if (value === null) return null;
    const b64 = (text, max) => typeof text === 'string' && text.length <= Math.ceil(max / 3) * 4
        && Buffer.from(text, 'base64').toString('base64') === text && Buffer.from(text, 'base64').length <= max;
    const absolute = (text) => {
        const bytes = Buffer.from(text, 'base64');
        return validPathBytes(bytes) && bytes[0] === 47 && !bytes.includes(Buffer.from('//'))
            && !bytes.toString('latin1').split('/').some((part) => part === '.' || part === '..')
            && (bytes.length === 1 || bytes[bytes.length - 1] !== 47);
    };
    if (!isPlainObject(value) || typeof value.deviceId !== 'string' || !/^\d+:\d+$/.test(value.deviceId)
        || !b64(value.rootB64, MAX_PATH_BYTES) || !absolute(value.rootB64)
        || !b64(value.fsTypeB64, 255) || !value.fsTypeB64
        || (point && (!b64(value.pointB64, MAX_PATH_BYTES) || !absolute(value.pointB64)))) throw protocolError('invalid-mount-identity');
    return Object.freeze({ deviceId: value.deviceId, rootB64: value.rootB64, fsTypeB64: value.fsTypeB64,
        ...(point ? { pointB64: value.pointB64 } : {}) });
}
function parseOpened(message) {
    const { handle, size, inode, device, mtimeNs, ctimeNs, mount, dirWorldWritable } = message;
    const nullable = (value, type) => value === null || typeof value === type;
    if (!Number.isSafeInteger(handle) || handle < 1 || !Number.isSafeInteger(size) || size < 0
        || ![inode, device, mtimeNs, ctimeNs].every((value) => typeof value === 'string' && DIGITS.test(value))
        || !isPlainObject(mount) || !Number.isSafeInteger(mount.id) || !nullable(mount.point, 'string')
        || !nullable(mount.fstype, 'string') || !nullable(mount.readOnly, 'boolean')
        || !nullable(dirWorldWritable, 'boolean')) throw protocolError('invalid-open-answer');
    const identity = mount.deviceId === undefined ? null : parseMountIdentity(mount, true);
    const bind = mount.bindIdentity;
    if (bind !== undefined && bind !== null && (!isPlainObject(bind)
        || ![bind.dev, bind.ino].every((value) => typeof value === 'string' && DIGITS.test(value)))) {
        throw protocolError('invalid-bind-identity');
    }
    if (mount.ownTableHash !== undefined && (typeof mount.ownTableHash !== 'string' || !SHA256.test(mount.ownTableHash))) {
        throw protocolError('invalid-mount-hash');
    }
    return {
        size, inode, device, mtimeNs, ctimeNs, dirWorldWritable,
        mount: { id: mount.id, point: mount.point, fstype: mount.fstype, readOnly: mount.readOnly,
            ...(identity || {}), bindIdentity: bind ? Object.freeze({ dev: bind.dev, ino: bind.ino }) : null,
            ownTableHash: mount.ownTableHash || null },
    };
}

function privateRootRequest(value) {
    if (value === undefined) return null;
    if (!isPlainObject(value) || Object.keys(value).length !== 2
        || !['containerId', 'layerId'].every((key) => typeof value[key] === 'string' && /^[0-9a-f]{64}$/.test(value[key]))) {
        throw invalidArgument('privateRoot must contain full lowercase containerId and layerId');
    }
    return Object.freeze({ containerId: value.containerId, layerId: value.layerId });
}

export function createReader({
    spawn = spawnDefault,
    command = READER_HELPER_COMMAND,
    timeoutMs = 10_000,
    restartDelayMs = 250,
    maxRestartDelayMs = 30_000,
    // The argv of the helper process itself (podman runs it as a child): only a process with
    // exactly this argv, the reported start time and our uid is ever signalled.
    helperArgv = command === READER_HELPER_COMMAND ? READER_HELPER_COMMAND.slice(2) : command,
    readIdentity = readLinuxProcessIdentity,
    signal = (pid, name) => process.kill(pid, name),
    uid = process.getuid?.(),
} = {}) {
    const strings = (value) => Array.isArray(value) && value.length
        && value.every((part) => typeof part === 'string' && part);
    if (!strings(command) || !strings(helperArgv)) {
        throw invalidArgument('command and helperArgv must be non-empty arrays of strings');
    }
    const argv = Object.freeze([...command]);
    const helperProcessArgv = Object.freeze([...helperArgv]);
    const handles = new WeakMap();
    // Owners the helper reported as stalled, for this reader's whole lifetime: a restarted
    // helper would otherwise hand a hostile owner a fresh budget.
    const stalledOwnerSet = new Set();
    let active = false;
    let helper = null;
    let generation = 0;
    let latestProof = null;
    let waiting = [];
    let starters = [];
    let restartTimer = null;
    let restartDelay = 0;
    let run = 0;

    function settle(op, error, value) {
        if (op.settled) return;
        op.settled = true;
        clearTimeout(op.timer);
        if (error) op.reject(error); else op.resolve(value);
    }
    function finishStarters(error) {
        const list = starters;
        starters = [];
        for (const starter of list) {
            clearTimeout(starter.timer);
            if (error) starter.reject(error); else starter.resolve();
        }
    }
    function write(record, message) {
        try { record.child.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* the exit handler reports it */ }
    }
    function send(record, op) {
        if (record.nextId > MAX_REQUEST_ID) {
            settle(op, readerError('reader-restarted', 'request-ids-exhausted'));
            abandon(record, 'request-ids-exhausted');
            return;
        }
        op.id = record.nextId++;
        op.record = record;
        record.pending.set(op.id, op);
        write(record, { id: op.id, ...op.message });
    }
    function cancelRemote(record, id) {
        if (record.gone || record.nextId > MAX_REQUEST_ID) return;
        write(record, { id: record.nextId++, op: 'cancel', target: id });
    }
    // A timed-out operation is cancelled in the helper. Only if the helper then also fails a
    // short liveness ping is it presumed stuck and replaced.
    function probe(record) {
        if (record.gone || record.probing) return;
        record.probing = true;
        const limit = Math.min(timeoutMs, LIVENESS_MS);
        const op = makeOp({ op: 'ping' }, null, null, limit, () => abandon(record, 'unresponsive'));
        op.promise.then(() => { record.probing = false; }, () => { record.probing = false; });
        if (!record.gone) send(record, op);
    }
    function expire(op) {
        if (op.settled) return;
        if (op.onTimeout) { settle(op, readerError('timeout')); op.onTimeout(); return; }
        if (!op.record) {
            waiting = waiting.filter((entry) => entry !== op);
            settle(op, readerError('reader-unavailable', 'helper-not-ready'));
            return;
        }
        op.record.pending.delete(op.id);
        settle(op, readerError('timeout'));
        if (OPEN_OPS.has(op.message.op)) {
            // An answer that still arrives would hold a handle nobody knows: release it then.
            op.record.lateOpens.add(op.id);
            const late = op.record.lateOpens;
            if (late.size > LATE_OPENS) late.delete(late.values().next().value);
        }
        cancelRemote(op.record, op.id);
        probe(op.record);
    }
    function makeOp(message, parse, data, limitMs = timeoutMs, onTimeout = null) {
        const op = { message, parse, data, onTimeout, settled: false, record: null, id: 0 };
        op.promise = new Promise((resolve, reject) => { op.resolve = resolve; op.reject = reject; });
        op.timer = setTimeout(() => expire(op), limitMs);
        return op;
    }
    function submit(message, { generation: bound = null, parse = null, data = null } = {}) {
        const op = makeOp(message, parse, data);
        if (!active) settle(op, readerError('reader-unavailable', 'not-started'));
        else if (bound !== null && (!helper?.ready || helper.generation !== bound)) {
            settle(op, readerError('reader-restarted'));
        }
        else if (helper?.ready) send(helper, op);
        else waiting.push(op);
        op.cancel = () => {
            if (op.settled) return;
            settle(op, readerError('reader-unavailable', 'cancelled'));
            if (op.record) {
                op.record.pending.delete(op.id);
                cancelRemote(op.record, op.id);
            } else waiting = waiting.filter((entry) => entry !== op);
        };
        return op;
    }

    function onFrame(record, frame) {
        if (record.gone || record.run !== run || helper !== record || !active) return;
        if (!record.ready) {
            const message = frame.message;
            if (frame.type !== 'J' || frame.id !== 0 || message.ready !== true || message.protocol !== PROTOCOL
                || !Number.isSafeInteger(message.pid) || message.pid <= 1
                || !(message.start === null || (typeof message.start === 'string' && DIGITS.test(message.start)))) {
                abandon(record, 'invalid-ready-frame');
                return;
            }
            record.helperPid = message.pid;
            record.helperStart = message.start;
            record.ready = true;
            clearTimeout(record.readyTimer);
            finishStarters(null);
            const queued = waiting;
            waiting = [];
            for (const op of queued) if (!op.settled) send(record, op);
            return;
        }
        if (frame.id === 0) { abandon(record, 'unexpected-ready-frame'); return; }
        const op = record.pending.get(frame.id);
        if (!op) {
            // Cancelled, timed out, or an internal cancel's answer. A late successful open
            // registered a handle in the helper: release it.
            if (frame.type === 'J' && record.lateOpens.delete(frame.id) && frame.message.ok === true
                && frame.message.reusedHandle !== true
                && Number.isSafeInteger(frame.message.handle) && frame.message.handle > 0 && !record.gone
                && record.nextId <= MAX_REQUEST_ID) {
                write(record, { id: record.nextId++, op: 'release', handle: frame.message.handle });
            }
            return;
        }
        if (frame.type === 'D') {
            if (!op.data) { abandon(record, 'unexpected-data-frame'); return; }
            const problem = op.data(frame.data);
            if (!problem) return;
            record.pending.delete(op.id);
            settle(op, problem);
            if (problem.protocol) abandon(record, problem.reason); else cancelRemote(record, op.id);
            return;
        }
        record.pending.delete(op.id);
        if (frame.type === 'E') {
            if (!op.data) {
                settle(op, protocolError('unexpected-end-frame'));
                abandon(record, 'unexpected-end-frame');
                return;
            }
            settle(op, null);
            return;
        }
        const message = frame.message;
        if (message.ok !== true) {
            const known = READER_ERROR_CODES.includes(message.code);
            const reason = typeof message.reason === 'string' ? message.reason.slice(0, 128) : undefined;
            settle(op, known
                ? readerError(message.code, reason)
                : readerError('reader-unavailable', String(message.code).slice(0, 64)));
            return;
        }
        if (op.data) {
            settle(op, protocolError('unexpected-json-answer'));
            abandon(record, 'unexpected-json-answer');
            return;
        }
        let value = message;
        try { if (op.parse) value = op.parse(message, record); } catch (error) {
            settle(op, error);
            if (error.protocol) abandon(record, error.reason);
            return;
        }
        settle(op, null, value);
    }

    function spawnHelper(initial) {
        const record = {
            run, generation: ++generation, ready: false, gone: false, initial, probing: false, lateOpens: new Set(),
            handlesById: new Map(), helperPid: null, helperStart: null, closeSeen: false, ending: null,
            pending: new Map(), nextId: 1, spawnedAt: Date.now(), stderrTail: '',
            child: null, readyTimer: null, exitTimer: null,
        };
        helper = record;
        record.readyTimer = setTimeout(() => abandon(record, 'not-ready'), timeoutMs);
        try {
            record.child = spawn(argv[0], argv.slice(1), { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
        } catch {
            gone(record, 'spawn-failed');
            return;
        }
        const child = record.child;
        const decoder = createFrameDecoder((frame) => onFrame(record, frame));
        record.closed = new Promise((resolve) => child.once('close', resolve));
        child.stdout.on('data', (chunk) => {
            if (record.gone) return;
            try { decoder.push(chunk); } catch (error) { abandon(record, error.reason || 'protocol-error'); }
        });
        child.stderr.on('data', (chunk) => {
            record.stderrTail = (record.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL);
        });
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {});
        child.once('error', () => gone(record, 'spawn-failed'));
        // Late frames may still be in the pipe when 'exit' fires; 'close' follows once they are read.
        child.once('exit', () => { record.exitTimer = setTimeout(() => gone(record, 'exited'), EXIT_GRACE_MS); });
        child.once('close', () => { record.closeSeen = true; gone(record, 'exited'); });
    }
    function abandon(record, reason) {
        const child = record.child;
        if (child && child.exitCode === null && child.signalCode === null) {
            // Our own unreaped child: its pid cannot have been reused. Closing its pipes as well
            // ends the Python helper, which exits on end of input or a broken output pipe.
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
        gone(record, reason);
    }
    // Ends the helper process itself, which podman runs as its child: killing podman alone can
    // leave it running with its descriptors. Only the exact process is signalled, after its
    // start time, argv and uid are checked again (the pid could have been reused).
    async function endHelper(record) {
        const pid = record.helperPid;
        if (!Number.isSafeInteger(pid) || pid <= 1 || typeof record.helperStart !== 'string') return false;
        let observed;
        try { observed = await readIdentity(pid); } catch { return false; }
        if (!observed || observed.pid !== pid || observed.state === 'Z'
            || observed.startToken !== `linux-proc:${record.helperStart}`
            || (uid !== undefined && observed.uid !== uid)
            || !sameArgv(observed.cmdline, helperProcessArgv)) return false;
        try { signal(pid, 'SIGKILL'); return true; } catch { return false; }
    }
    function gone(record, reason) {
        if (record.gone) return;
        record.gone = true;
        // Without the close event the helper may still hold its pipes, so it may still run.
        record.ending = record.closeSeen ? Promise.resolve(false) : endHelper(record);
        clearTimeout(record.readyTimer);
        clearTimeout(record.exitTimer);
        for (const stream of [record.child?.stdin, record.child?.stdout, record.child?.stderr]) stream?.destroy();
        const ownsRun = active && record.run === run && helper === record;
        if (helper === record) helper = null;
        const failure = record.ready
            ? readerError(active ? 'reader-restarted' : 'reader-unavailable', reason)
            : Object.assign(readerError('reader-unavailable', reason), { stderr: record.stderrTail });
        for (const op of record.pending.values()) settle(op, failure);
        record.pending.clear();
        if (!ownsRun) return;
        if (!record.ready && record.initial) {
            active = false;
            finishStarters(failure);
            const queued = waiting;
            waiting = [];
            for (const op of queued) settle(op, failure);
            return;
        }
        const stable = record.ready && Date.now() - record.spawnedAt >= STABLE_RUN_MS;
        restartDelay = stable ? 0 : Math.min(maxRestartDelayMs, Math.max(restartDelayMs, restartDelay * 2));
        restartTimer = setTimeout(() => {
            restartTimer = null;
            // The older helper is ended before a new one starts.
            record.ending.then(() => { if (active && record.run === run && !helper && !restartTimer) spawnHelper(false); });
        }, restartDelay);
    }

    function handleRecord(handle) {
        const entry = handles.get(handle);
        if (!entry || entry.released) throw invalidArgument('unknown or released handle');
        if (!active) throw readerError('reader-unavailable', 'not-started');
        if (!helper?.ready || helper.generation !== entry.generation) throw readerError('reader-restarted');
        return entry;
    }
    function openedBy(owner, requestedPrivateRoot = null) {
        return (message, record) => {
            const result = parseOpened(message);
            const proven = message.mount.privateRoot;
            if (proven !== undefined && proven !== null) {
                if (!requestedPrivateRoot || !isPlainObject(proven) || Object.keys(proven).length !== 2
                    || proven.containerId !== requestedPrivateRoot.containerId || proven.layerId !== requestedPrivateRoot.layerId
                    || !result.mount.ownTableHash || !result.mount.bindIdentity
                    || result.mount.pointB64 !== 'Lw==' || result.mount.rootB64 !== 'Lw=='
                    || !['b3ZlcmxheQ==', 'ZnVzZS5mdXNlLW92ZXJsYXlmcw=='].includes(result.mount.fsTypeB64)) {
                    throw protocolError('invalid-private-root-proof');
                }
                result.mount.privateRoot = requestedPrivateRoot;
            }
            result.mount = Object.freeze({ ...result.mount, generation: record.generation });
            if (result.mount.ownTableHash) latestProof = Object.freeze({ generation: record.generation, ownTableHash: result.mount.ownTableHash });
            if (message.reusedHandle === true) {
                const reused = record.handlesById.get(message.handle);
                const reusedEntry = reused ? handles.get(reused) : null;
                if (reused && reusedEntry && !reusedEntry.released) {
                    return Object.freeze({ handle: reused, reusedHandle: true, ...result });
                }
                return Object.freeze({ handle: null, reusedHandle: true, ...result });
            }
            const handle = Object.freeze({ generation: record.generation, id: message.handle });
            handles.set(handle, { generation: record.generation, id: message.handle, released: false, owner, record });
            record.handlesById.set(message.handle, handle);
            return Object.freeze({ handle, ...result });
        };
    }
    function refuseStalled(owner) {
        if (stalledOwnerSet.has(owner)) throw readerError('agent-stalled', 'owner-stalled');
    }
    async function noteStalled(owner, pending) {
        try { return await pending; } catch (error) {
            if (error?.code === 'agent-stalled') stalledOwnerSet.add(owner);
            throw error;
        }
    }
    // Read-only view of the owners this reader refuses for script work (for tests and health).
    function stalledOwners() {
        return Object.freeze([...stalledOwnerSet].sort());
    }

    function start() {
        if (active && helper?.ready) return Promise.resolve();
        const ready = new Promise((resolve, reject) => {
            const starter = { resolve, reject };
            starter.timer = setTimeout(() => {
                starters = starters.filter((entry) => entry !== starter);
                reject(readerError('reader-unavailable', 'helper-not-ready'));
            }, timeoutMs);
            starters.push(starter);
        });
        if (!active) {
            active = true;
            run += 1;
            restartDelay = 0;
            spawnHelper(true);
        }
        return ready;
    }
    async function stop() {
        active = false;
        run += 1;
        clearTimeout(restartTimer);
        restartTimer = null;
        const failure = readerError('reader-unavailable', 'stopped');
        finishStarters(failure);
        const queued = waiting;
        waiting = [];
        for (const op of queued) settle(op, failure);
        const record = helper;
        helper = null;
        if (!record) return;
        for (const op of record.pending.values()) settle(op, failure);
        record.pending.clear();
        if (!record.child) { gone(record, 'stopped'); return; }
        try { record.child.stdin.end(); } catch { /* already closed */ }
        let timer;
        const closed = await Promise.race([
            record.closed.then(() => true),
            new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
        ]);
        clearTimeout(timer);
        if (closed) record.closeSeen = true;
        if (closed) gone(record, 'stopped'); else abandon(record, 'stopped');
        await record.ending;
    }
    async function sampleDisk({ owner, processes, io, openFiles } = {}) {
        if (!Array.isArray(processes) || !processes.length || processes.length > 16
            || typeof io !== 'boolean' || typeof openFiles !== 'boolean' || !(io || openFiles)) throw invalidArgument('invalid disk batch');
        const checked = processes.map(({ pid, start, startStack }) => {
            const identity = checkIdentity(pid, start, startStack, owner);
            return { pid: identity.pid, start: identity.start, mark: identity.mark };
        });
        refuseStalled(owner);
        return noteStalled(owner, submit({ op: 'sampleDisk', owner, processes: checked, io, openFiles }, { parse: (message) => {
            if (!Array.isArray(message.results) || message.results.length !== checked.length) throw protocolError('invalid-disk-results');
            return message.results.map((entry) => {
                if (!isPlainObject(entry) || Object.keys(entry).length !== Number(io) + Number(openFiles)) throw protocolError('invalid-disk-result');
                for (const [key, enabled] of [['io', io], ['openFiles', openFiles]]) {
                    if (!enabled) continue;
                    const value = entry[key];
                    if (!isPlainObject(value) || !['ok', 'unavailable', ...(key === 'openFiles' ? ['partial'] : [])].includes(value.status)) throw protocolError('invalid-disk-status');
                    if (value.status === 'unavailable') {
                        if (Object.keys(value).length !== 1) throw protocolError('invalid-disk-value');
                    } else if (key === 'io') {
                        if (Object.keys(value).length !== 3 || ![value.readBytes, value.writeBytes].every((v) => typeof v === 'string' && DIGITS.test(v))) throw protocolError('invalid-disk-value');
                    } else if (Object.keys(value).length !== 4 || typeof value.allocatedBytes !== 'string' || !DIGITS.test(value.allocatedBytes)
                        || !Number.isSafeInteger(value.examinedFds) || value.examinedFds < 0 || value.examinedFds > 256
                        || !Number.isSafeInteger(value.uniqueFiles) || value.uniqueFiles < 0 || value.uniqueFiles > value.examinedFds) throw protocolError('invalid-disk-value');
                }
                return entry;
            });
        } }).promise);
    }
    async function openExecutable({ pid, start: startTime, mark, owner, privateRoot, reuseHeld = false } = {}) {
        const program = checkIdentity(pid, startTime, mark, owner);
        const requested = privateRootRequest(privateRoot);
        if (typeof reuseHeld !== 'boolean') throw invalidArgument('reuseHeld must be a boolean');
        return submit({
            op: 'openExecutable', ...program,
            ...(requested ? { privateRoot: requested } : {}),
            ...(reuseHeld && !requested ? { reuseHeld: true } : {}),
        }, { parse: openedBy(owner, requested) }).promise;
    }
    async function openScript({ pid, start: startTime, mark, path, owner, trustedBoxScript = false, privateRoot } = {}) {
        const program = checkIdentity(pid, startTime, mark, owner);
        const requested = privateRootRequest(privateRoot);
        const bytes = pathBytes(path, 'path');
        // The path comes from an agent's command line: an impossible one is a refusal.
        if (!validPathBytes(bytes)) throw readerError('not-regular', 'invalid-path');
        if (typeof trustedBoxScript !== 'boolean') throw invalidArgument('trustedBoxScript must be a boolean');
        refuseStalled(owner);
        const message = { op: 'openScript', ...program, path: bytes.toString('base64') };
        if (trustedBoxScript) message.trustedBoxScript = true;
        if (requested) message.privateRoot = requested;
        return noteStalled(owner, submit(message, { parse: openedBy(owner, requested) }).promise);
    }
    function proofPaths(paths, max, name) {
        if (!Array.isArray(paths) || paths.length > max) throw invalidArgument(`${name} must be an array of at most ${max} paths`);
        return paths.map((path) => {
            const bytes = pathBytes(path, name);
            if (!validPathBytes(bytes) || bytes[0] !== 47 || bytes.includes(Buffer.from('//'))
                || bytes.toString('latin1').split('/').some((part) => part === '.' || part === '..')
                || (bytes.length > 1 && bytes[bytes.length - 1] === 47)) throw invalidArgument(`${name} contains an invalid absolute path`);
            return bytes.toString('base64');
        });
    }
    function proofAnswer(message, record, count, withPoint) {
        if (typeof message.ownTableHash !== 'string' || !SHA256.test(message.ownTableHash)
            || !Array.isArray(message.entries) || message.entries.length !== count) throw protocolError('invalid-mount-proof');
        const entries = Object.freeze(message.entries.map((entry) => parseMountIdentity(entry, withPoint)));
        const stamp = Object.freeze({ generation: record.generation, ownTableHash: message.ownTableHash });
        latestProof = stamp;
        return { ...stamp, entries };
    }
    async function resolveMountSources(paths) {
        const encoded = proofPaths(paths, 8, 'paths');
        return submit({ op: 'resolveMountSources', paths: encoded }, {
            parse: (message, record) => Object.freeze(proofAnswer(message, record, encoded.length, false)),
        }).promise;
    }
    async function describeProcessMounts({ pid, start: startTime, targets } = {}) {
        if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID || typeof startTime !== 'string' || !DIGITS.test(startTime)) {
            throw invalidArgument('pid and start must identify a process');
        }
        const encoded = proofPaths(targets, 4, 'targets');
        return submit({ op: 'describeProcessMounts', pid, start: startTime, targets: encoded }, {
            parse: (message, record) => {
                if (!isPlainObject(message.identity) || message.identity.pid !== pid || message.identity.start !== startTime) {
                    throw protocolError('invalid-process-mount-identity');
                }
                return Object.freeze({ ...proofAnswer(message, record, encoded.length, true),
                    identity: Object.freeze({ pid, start: startTime }), root: parseMountIdentity(message.root, true) });
            },
        }).promise;
    }
    function getProofStamp() {
        return active && helper?.ready && latestProof?.generation === helper.generation ? latestProof : null;
    }
    async function retireOwner(owner) {
        if (typeof owner !== 'string' || !owner || Buffer.byteLength(owner, 'utf8') > MAX_OWNER_BYTES) {
            throw invalidArgument(`owner must be a non-empty string of at most ${MAX_OWNER_BYTES} bytes`);
        }
        if (!active || !helper?.ready) return { retired: 0 };
        const message = await submit({ op: 'retireOwner', owner }, { generation: helper.generation }).promise;
        return { retired: Number.isSafeInteger(message.retired) ? message.retired : 0 };
    }
    async function stats() {
        if (!active || !helper?.ready) return null;
        const message = await submit({ op: 'stats' }, { generation: helper.generation }).promise;
        const rest = { ...message };
        delete rest.id;
        delete rest.ok;
        return Object.freeze(rest);
    }
    async function confirmDeleted(handle, linkText) {
        const bytes = pathBytes(linkText, 'linkText');
        if (!validPathBytes(bytes)) throw invalidArgument('linkText must be 1 to 4096 bytes without NUL');
        const entry = handleRecord(handle);
        refuseStalled(entry.owner);
        const parse = (message) => {
            if (typeof message.deleted !== 'boolean') throw protocolError('invalid-confirm-answer');
            return message.deleted;
        };
        const message = { op: 'confirmDeleted', handle: entry.id, linkText: bytes.toString('base64') };
        return noteStalled(entry.owner, submit(message, { generation: entry.generation, parse }).promise);
    }
    async function fingerprint(handle, options) {
        const maxBytes = checkMaxBytes(options);
        const entry = handleRecord(handle);
        const parse = (message) => {
            if (typeof message.sha256 !== 'string' || !SHA256.test(message.sha256)
                || !Number.isSafeInteger(message.bytes) || message.bytes < 0) {
                throw protocolError('invalid-fingerprint-answer');
            }
            if (message.bytes > maxBytes) throw readerError('too-large', 'limit');
            return Object.freeze({ sha256: message.sha256, bytes: message.bytes });
        };
        const message = { op: 'fingerprint', handle: entry.id, maxBytes };
        return submit(message, { generation: entry.generation, parse }).promise;
    }
    async function release(handle) {
        const entry = handles.get(handle);
        if (!entry || entry.released) throw invalidArgument('unknown or released handle');
        entry.released = true;
        if (entry.record?.handlesById?.get(entry.id) === handle) entry.record.handlesById.delete(entry.id);
        if (!active) throw readerError('reader-unavailable', 'not-started');
        if (!helper?.ready || helper.generation !== entry.generation) throw readerError('reader-restarted');
        await submit({ op: 'release', handle: entry.id }, { generation: entry.generation }).promise;
    }
    async function releaseMany(list) {
        if (!Array.isArray(list)) throw invalidArgument('handles must be an array');
        if (!list.length) return;
        const byGeneration = new Map();
        const seen = new Set();
        let invalidError = null;
        for (const handle of list) {
            if (seen.has(handle)) continue;
            seen.add(handle);
            const entry = handles.get(handle);
            if (!entry || entry.released) {
                invalidError ||= invalidArgument('unknown or released handle');
                continue;
            }
            if (!byGeneration.has(entry.generation)) byGeneration.set(entry.generation, []);
            byGeneration.get(entry.generation).push({ handle, entry });
        }
        const failedHandles = [];
        let firstError = null;
        const markReleased = (items) => {
            for (const { handle, entry } of items) {
                entry.released = true;
                if (entry.record?.handlesById?.get(entry.id) === handle) entry.record.handlesById.delete(entry.id);
            }
        };
        const unmarkReleased = (items) => {
            for (const { handle, entry } of items) {
                entry.released = false;
                if (!entry.record?.gone && entry.record?.handlesById) entry.record.handlesById.set(entry.id, handle);
            }
        };
        const isDeadGeneration = (gen, sampleEntry) => Boolean(sampleEntry.record?.gone) || gen < generation;
        const CHUNK = 128;
        for (const [gen, items] of byGeneration) {
            if (isDeadGeneration(gen, items[0].entry)) {
                // Dead or replaced helper: its OS fds no longer exist, so drop locally without throwing.
                markReleased(items);
                continue;
            }
            for (let i = 0; i < items.length; i += CHUNK) {
                const chunk = items.slice(i, i + CHUNK);
                if (isDeadGeneration(gen, chunk[0].entry)) {
                    markReleased(chunk);
                    continue;
                }
                if (!active || !helper?.ready || helper.generation !== gen) {
                    for (const { handle } of chunk) failedHandles.push(handle);
                    firstError ||= active ? readerError('reader-restarted') : readerError('reader-unavailable', 'not-started');
                    continue;
                }
                const op = submit({ op: 'releaseMany', handles: chunk.map(({ entry }) => entry.id) }, { generation: gen });
                const sent = Boolean(op.record);
                if (sent) markReleased(chunk);
                try {
                    await op.promise;
                } catch (error) {
                    if (isDeadGeneration(gen, chunk[0].entry)) {
                        markReleased(chunk);
                    } else {
                        if (sent) unmarkReleased(chunk);
                        for (const { handle } of chunk) failedHandles.push(handle);
                        firstError ||= error;
                    }
                }
            }
        }
        const err = firstError || invalidError;
        if (err) {
            if (failedHandles.length) err.failedHandles = failedHandles;
            throw err;
        }
    }
    // Resolves to a readable stream, or rejects when the handle or limit is unusable; later
    // failures destroy the stream with a coded error. Each chunk is a separate pull, so a slow
    // consumer holds back the helper, and the 10-second limit applies to each pull.
    async function read(handle, options) {
        const maxBytes = checkMaxBytes(options);
        const entry = handleRecord(handle);
        let offset = 0;
        let inFlight = null;
        let wanted = false;
        let finished = false;
        const stream = new Readable({
            highWaterMark: READ_CHUNK_BYTES,
            read() { wanted = true; pump(); },
            destroy(error, callback) {
                finished = true;
                inFlight?.cancel();
                inFlight = null;
                callback(error);
            },
        });
        function pump() {
            if (!wanted || inFlight || finished) return;
            wanted = false;
            const length = Math.min(READ_CHUNK_BYTES, maxBytes + 1 - offset);
            let received = 0;
            const data = (bytes) => {
                received += bytes.length;
                if (received > length) return protocolError('read-overrun');
                if (offset + received > maxBytes) return readerError('too-large', 'limit');
                if (!finished) stream.push(bytes);
                return null;
            };
            const message = { op: 'read', handle: entry.id, offset, length, maxBytes };
            const op = submit(message, { generation: entry.generation, data });
            inFlight = op;
            op.promise.then(() => {
                if (inFlight === op) inFlight = null;
                if (finished) return;
                if (received === 0) { finished = true; stream.push(null); return; }
                offset += received;
                pump();
            }, (error) => {
                if (inFlight === op) inFlight = null;
                if (!finished) stream.destroy(error);
            });
        }
        return stream;
    }

    return Object.freeze({
        start, stop, sampleDisk, openExecutable, openScript, confirmDeleted, fingerprint, read, release, releaseMany, stalledOwners,
        resolveMountSources, describeProcessMounts, getProofStamp, retireOwner, stats,
    });
}
