// Test fixture: a stand-in for readerHelper.py that speaks the same wire format, run as a
// real child process by workspaceProcessesReaderClient.test.mjs.
// Usage: node workspaceProcessesReaderFakeHelper.mjs <scenario>[+stubborn] [request-log-path]
// "+stubborn" makes it ignore the end of its input and SIGTERM, so only a SIGKILL ends it.
import crypto from 'node:crypto';
import fs from 'node:fs';

export const FAKE_PID = 100;
export const FAKE_START = '500';
export const FAKE_MARK = '281474464152160';
export const FAKE_HELPER_START = '777';
export const FAKE_OWNER = 'repo/agent#1';
export const STALLED_OWNER = 'repo/robot#1'; // the fake reports it as stalled for script work
export const FAKE_SCRIPT = Buffer.from('console.log("fake tool");\n');

export function fakeExecutable() {
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 123);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 31 + 7) & 0xff;
    return bytes;
}

function frame(type, payload) {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(payload.length, 0);
    header[4] = type.charCodeAt(0);
    return Buffer.concat([header, payload]);
}
function idPrefix(id) {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(id, 0);
    return prefix;
}

function runFake(scenarioText, logPath) {
    const [scenario, ...flags] = scenarioText.split('+');
    const stubborn = flags.includes('stubborn');
    const files = { exe: fakeExecutable(), script: FAKE_SCRIPT };
    const handles = new Map();
    let nextHandle = 1;
    let heldReads = [];
    let silent = false;
    const out = (buffer) => process.stdout.write(buffer);
    const json = (message) => out(frame('J', Buffer.from(JSON.stringify(message))));
    const ok = (id, fields = {}) => json({ id, ok: true, ...fields });
    const refuse = (id, code, reason = 'fake') => json({ id, ok: false, code, reason });
    const dataFrames = (id, bytes, size = 7000) => {
        const frames = [];
        for (let offset = 0; offset < bytes.length; offset += size) {
            frames.push(frame('D', Buffer.concat([idPrefix(id), bytes.subarray(offset, offset + size)])));
        }
        return frames;
    };
    const owners = new Map();
    const encoded = (text) => Buffer.from(text).toString('base64');
    const mountTuple = (point = '/') => ({ deviceId: '0:41', rootB64: encoded('/'), fsTypeB64: encoded('tmpfs'), pointB64: encoded(point) });
    const ownTableHash = 'a'.repeat(64);
    const opened = (id, kind, owner, privateRoot) => {
        const handle = nextHandle;
        nextHandle += 1;
        handles.set(handle, kind);
        owners.set(handle, owner);
        const proof = privateRoot && (scenario === 'private-proof' || scenario === 'private-wrong');
        const point = proof ? '/' : (kind === 'exe' ? '/' : '/code');
        ok(id, {
            handle, size: files[kind].length, inode: '18446744073709551557', device: '67',
            mtimeNs: '1796907772227000001', ctimeNs: '1796907772227000002',
            mount: { id: 41, point, fstype: 'tmpfs', readOnly: kind !== 'exe',
                ...mountTuple(point), ...(proof ? { fstype: 'overlay', fsTypeB64: encoded('overlay') } : {}), ownTableHash,
                bindIdentity: proof || kind === 'script' ? { dev: '67', ino: '42' } : null,
                ...(proof ? { privateRoot: scenario === 'private-wrong' ? { ...privateRoot, layerId: 'b'.repeat(64) } : privateRoot } : {}) },
            dirWorldWritable: kind === 'exe',
        });
    };
    const readAnswer = (request) => {
        const bytes = files[handles.get(request.handle)];
        const limit = scenario === 'lie-read' ? request.length : Math.min(request.length, request.maxBytes + 1 - request.offset);
        const extra = scenario === 'overrun' ? 10 : 0;
        const chunk = bytes.subarray(request.offset, request.offset + limit + extra);
        if (scenario !== 'lie-read' && request.offset + chunk.length > request.maxBytes) return { error: 'too-large' };
        return { frames: [...dataFrames(request.id, chunk), frame('E', idPrefix(request.id))] };
    };

    function handle(request) {
        if (logPath) fs.appendFileSync(logPath, `${JSON.stringify(request)}\n`);
        const { id, op } = request;
        if (silent) return;
        if (op === 'ping' || op === 'cancel') { ok(id); return; }
        if (op === 'retireOwner') { ok(id, { retired: 1 }); return; }
        if (op === 'sampleDisk') {
            if (request.owner === STALLED_OWNER) { refuse(id, 'agent-stalled', 'owner-stalled'); return; }
            ok(id, { results: request.processes.map(() => ({ io: { status: 'ok', readBytes: '1', writeBytes: '2' } })) });
            return;
        }
        if (op === 'stats') {
            ok(id, {
                workerSpawns: 1, workerReuses: 2, workerRetirements: 0, workerEvictions: 0,
                workerIdleKills: 0, workerDeaths: 0, forkPrivateRoot: 0, forkTrustedBoxScript: 0,
                forkConfirmDeleted: 0, forkFallback: 0, pooledWorkers: 1, runningJobs: 0, unreapedChildren: 0,
            });
            return;
        }
        if (op === 'resolveMountSources') {
            if (scenario === 'bad-proof') { ok(id, { ownTableHash, entries: [{ deviceId: '0:41', rootB64: '', fsTypeB64: encoded('tmpfs') }] }); return; }
            ok(id, { ownTableHash, entries: request.paths.map(() => {
                const { pointB64, ...identity } = mountTuple();
                return identity;
            }) });
            return;
        }
        if (op === 'describeProcessMounts') {
            ok(id, { ownTableHash, identity: { pid: request.pid, start: request.start }, root: mountTuple(),
                entries: request.targets.map((target) => mountTuple(Buffer.from(target, 'base64').toString())) });
            return;
        }
        if ((op === 'openExecutable' || op === 'openScript')
            && (typeof request.owner !== 'string' || !request.owner)) { refuse(id, 'invalid-request', 'owner'); return; }
        if (op === 'openExecutable') {
            if (scenario === 'bad-frame') { out(frame('X', Buffer.from('nope'))); return; }
            if (request.pid !== FAKE_PID) { refuse(id, 'exited'); return; }
            if (request.start !== FAKE_START || request.mark !== FAKE_MARK) { refuse(id, 'identity-changed'); return; }
            opened(id, 'exe', request.owner, request.privateRoot);
            if (scenario === 'silent-after-open') silent = true;
            return;
        }
        if (op === 'openScript') {
            const target = Buffer.from(request.path, 'base64').toString('utf8');
            if (target.startsWith('/err/')) { refuse(id, target.slice(5)); return; }
            if (request.owner === STALLED_OWNER) { refuse(id, 'agent-stalled', 'owner-stalled'); return; }
            if (request.mark !== FAKE_MARK) { refuse(id, 'identity-changed'); return; }
            if (scenario === 'slow-open') { setTimeout(() => opened(id, 'script', request.owner), 600); return; }
            opened(id, 'script', request.owner, request.privateRoot);
            return;
        }
        if (!handles.has(request.handle)) { refuse(id, 'invalid-request', 'unknown-handle'); return; }
        if (op === 'release') { handles.delete(request.handle); ok(id); return; }
        if (op === 'confirmDeleted' && owners.get(request.handle) === STALLED_OWNER) {
            refuse(id, 'agent-stalled', 'owner-stalled');
            return;
        }
        if (op === 'confirmDeleted') {
            const link = Buffer.from(request.linkText, 'base64').toString('utf8');
            ok(id, { deleted: link.endsWith(' (deleted)') && !link.includes('named') });
            return;
        }
        if (op === 'fingerprint') {
            if (scenario === 'die-on-fingerprint') process.exit(3);
            if (scenario === 'slow-fingerprint') return;
            const bytes = files[handles.get(request.handle)];
            if (bytes.length > request.maxBytes) { refuse(id, 'too-large'); return; }
            ok(id, { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
            return;
        }
        if (op === 'read') {
            const answer = readAnswer(request);
            if (answer.error) { refuse(id, answer.error); return; }
            if (scenario !== 'interleave') { for (const part of answer.frames) out(part); return; }
            // Hold reads until two are outstanding, then interleave their frames and split
            // every frame across several writes.
            heldReads.push(answer.frames);
            if (heldReads.length < 2) return;
            const [first, second] = heldReads;
            heldReads = [];
            const mixed = [];
            for (let index = 0; index < Math.max(first.length, second.length); index += 1) {
                if (first[index]) mixed.push(first[index]);
                if (second[index]) mixed.push(second[index]);
            }
            const bytes = Buffer.concat(mixed);
            for (let offset = 0; offset < bytes.length; offset += 4099) out(bytes.subarray(offset, offset + 4099));
            return;
        }
        refuse(id, 'invalid-request', 'shape');
    }

    if (logPath) fs.appendFileSync(logPath, `${JSON.stringify({ helperPid: process.pid })}\n`);
    if (stubborn) {
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
    }
    if (scenario !== 'no-ready') {
        json({ id: 0, ok: true, ready: true, protocol: 2, platform: 'fake', pid: process.pid,
            start: FAKE_HELPER_START, pgid: process.pid, sid: process.pid });
    }
    let buffered = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
        buffered += chunk;
        let index;
        while ((index = buffered.indexOf('\n')) >= 0) {
            const line = buffered.slice(0, index);
            buffered = buffered.slice(index + 1);
            handle(JSON.parse(line));
        }
    });
    process.stdin.on('end', () => { if (!stubborn) process.exit(0); });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
    runFake(process.argv[2] || 'normal', process.argv[3]);
}
