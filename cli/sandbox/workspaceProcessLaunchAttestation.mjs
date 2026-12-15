import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { isInsideBox } from '../../ploinky-box/lib/boxMarker.mjs';

export const MONITOR_LAUNCH_ROOT = '/tmp/ploinky-monitor-launches';
const LIMIT = 256 * 1024;
const keys = ['containerId', 'containerName', 'workspaceHash', 'repoName', 'agentName', 'alias', 'instanceId', 'enableGeneration', 'runtime'];
const nofollow = fs.constants.O_NOFOLLOW;
const overlap = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || a === '/' || b === '/';
const normal = (s) => typeof s === 'string' && path.isAbsolute(s) && path.normalize(s) === s;
function depth(value, n = 0) {
    if (n > 16) return false;
    return !value || typeof value !== 'object' || Object.values(value).every((v) => depth(v, n + 1));
}
function identity(value) {
    return value && /^[a-f0-9]{64}$/.test(value.containerId || '')
        && /^ploinky_[A-Za-z0-9._-]+$/.test(value.containerName || '')
        && /^[a-f0-9]{12}$/.test(value.workspaceHash || '') && value.runtime === 'podman'
        && ['repoName', 'agentName'].every((k) => /^[A-Za-z0-9_.-]+$/.test(value[k] || ''))
        && (value.alias === null || /^[A-Za-z0-9_.-]+$/.test(value.alias || ''))
        && ['instanceId', 'enableGeneration'].every((k) => typeof value[k] === 'string' && value[k].length > 0 && value[k].length <= 256);
}
const fields = (o, allowed) => o && typeof o === 'object' && !Array.isArray(o)
    && Object.keys(o).every((key) => allowed.includes(key));
const originTuple = (o) => fields(o, ['deviceId', 'rootB64', 'fsTypeB64'])
    && /^\d+:\d+$/.test(o.deviceId || '') && typeof o.rootB64 === 'string' && typeof o.fsTypeB64 === 'string';
const inode = (o) => fields(o, ['dev', 'ino']) && /^\d+$/.test(o.dev || '') && /^\d+$/.test(o.ino || '');
export function validateMonitorLaunchProjection(p) {
    if (!fields(p, ['version', ...keys, 'config']) || !identity(p) || p.version !== 1 || !depth(p)
        || !fields(p.config, ['workspaceProcessOrigins', 'workspaceProcessCredentialMount', 'binds'])
        || !Array.isArray(p.config.binds) || p.config.binds.length > 1024) return false;
    const o = p.config.workspaceProcessOrigins;
    if (!fields(o, ['version', 'protectedSource', 'protectedOrigin', 'binds']) || o.version !== 1
        || !normal(o.protectedSource) || !originTuple(o.protectedOrigin) || !Array.isArray(o.binds) || o.binds.length > 1024) return false;
    if (o.binds.some((b) => !fields(b, ['source', 'physicalSource', 'target', 'readOnly', 'bindIdentity', 'origin'])
        || typeof b.readOnly !== 'boolean' || !inode(b.bindIdentity) || !originTuple(b.origin)
        || !normal(b.source) || !normal(b.physicalSource) || !normal(b.target)
        || overlap(b.source, MONITOR_LAUNCH_ROOT) || overlap(b.physicalSource, MONITOR_LAUNCH_ROOT))) return false;
    const credential = p.config.workspaceProcessCredentialMount;
    if (!(credential === null || (fields(credential, ['source', 'target']) && normal(credential.source) && normal(credential.target)))) return false;
    return p.config.binds.every((b) => fields(b, ['source', 'target', 'ro', 'generatedRouterDescriptor'])
        && normal(b.source) && normal(b.target) && typeof b.ro === 'boolean'
        && (b.generatedRouterDescriptor === undefined || b.generatedRouterDescriptor === true));
}
function openStore(create) {
    if (!isInsideBox() || process.platform !== 'linux' || !nofollow) throw Error('monitor launch store unavailable');
    const parent = fs.lstatSync('/tmp');
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== 0 || (parent.mode & 0o7777) !== 0o1777
        || fs.statfsSync('/tmp').type !== 0x01021994) throw Error('monitor launch parent invalid');
    if (create) { try { fs.mkdirSync(MONITOR_LAUNCH_ROOT, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
    const fd = fs.openSync(MONITOR_LAUNCH_ROOT, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | nofollow);
    try {
        const s = fs.fstatSync(fd), l = fs.lstatSync(MONITOR_LAUNCH_ROOT);
        if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o7777) !== 0o700
            || s.dev !== parent.dev || s.dev !== l.dev || s.ino !== l.ino) throw Error('monitor launch store invalid');
        return fd;
    } catch (error) { fs.closeSync(fd); throw error; }
}
function checkStore(fd) {
    const pinned = fs.fstatSync(fd), current = fs.lstatSync(MONITOR_LAUNCH_ROOT);
    if (!current.isDirectory() || current.isSymbolicLink() || pinned.dev !== current.dev || pinned.ino !== current.ino
        || current.uid !== process.getuid() || (current.mode & 0o7777) !== 0o700) throw Error('monitor launch store replaced');
}
function fileName(fd, id) { return `/proc/self/fd/${fd}/${id}`; }
function read(fd, id) {
    checkStore(fd);
    const file = fileName(fd, id);
    const f = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | nofollow);
    try {
        const s = fs.fstatSync(f), l = fs.lstatSync(file);
        if (!s.isFile() || s.dev !== fs.fstatSync(fd).dev || s.uid !== process.getuid() || (s.mode & 0o7777) !== 0o600 || s.nlink !== 1
            || s.dev !== l.dev || s.ino !== l.ino || s.size > LIMIT) throw Error('monitor launch file invalid');
        const buffer = Buffer.alloc(LIMIT + 1);
        const length = fs.readSync(f, buffer, 0, buffer.length, 0);
        const bytes = buffer.subarray(0, length);
        const after = fs.fstatSync(f), current = fs.lstatSync(file);
        if (bytes.length > LIMIT || s.size !== after.size || s.mtimeMs !== after.mtimeMs || s.ino !== current.ino || s.dev !== current.dev) throw Error('monitor launch file changed');
        checkStore(fd);
        const p = JSON.parse(bytes.toString('utf8'));
        if (!validateMonitorLaunchProjection(p)) throw Error('monitor launch data invalid');
        return p;
    } finally { fs.closeSync(f); }
}
export function readWorkspaceProcessLaunchAttestation(expected) {
    if (!identity(expected)) return null;
    let fd;
    try {
        fd = openStore(false);
        const p = read(fd, expected.containerId);
        if (keys.some((k) => p[k] !== expected[k])) return null;
        return { type: 'agent', ...Object.fromEntries(keys.filter((k) => k !== 'workspaceHash' && k !== 'containerName').map((k) => [k, p[k]])), config: p.config };
    } catch (_) { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
export function publishWorkspaceProcessLaunchAttestation(tuple, record) {
    const origin = record?.config?.workspaceProcessOrigins;
    const tupleOrigin = (o) => o && ({ deviceId: o.deviceId, rootB64: o.rootB64, fsTypeB64: o.fsTypeB64 });
    const ident = (i) => i && ({ dev: i.dev, ino: i.ino });
    const p = { version: 1, ...Object.fromEntries(keys.map((k) => [k, tuple[k]])), config: {
        workspaceProcessOrigins: origin && { version: origin.version, protectedSource: origin.protectedSource,
            protectedOrigin: tupleOrigin(origin.protectedOrigin), binds: origin.binds?.map((b) => ({
                source: b.source, target: b.target, readOnly: b.readOnly, physicalSource: b.physicalSource,
                bindIdentity: ident(b.bindIdentity), origin: tupleOrigin(b.origin),
            })) },
        workspaceProcessCredentialMount: record?.config?.workspaceProcessCredentialMount ? {
            source: record.config.workspaceProcessCredentialMount.source, target: record.config.workspaceProcessCredentialMount.target,
        } : null,
        binds: record?.config?.binds?.map((b) => ({ source: b.source, target: b.target, ro: b.ro, generatedRouterDescriptor: b.generatedRouterDescriptor })),
    } };
    if (!validateMonitorLaunchProjection(p)) return false;
    const bytes = Buffer.from(JSON.stringify(p));
    if (bytes.length > LIMIT) return false;
    const canonical = JSON.parse(bytes.toString('utf8'));
    if (!validateMonitorLaunchProjection(canonical)) return false;
    let fd;
    try {
        fd = openStore(true);
        const file = fileName(fd, p.containerId);
        checkStore(fd);
        const temp = fileName(fd, `.tmp-${randomUUID()}`);
        let f;
        try {
            f = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow, 0o600);
            fs.writeFileSync(f, bytes);
            fs.closeSync(f); f = undefined;
            try { fs.linkSync(temp, file); }
            catch (e) { if (e.code !== 'EEXIST') throw e; }
        } finally {
            if (f !== undefined) fs.closeSync(f);
            try { fs.unlinkSync(temp); } catch (_) {}
        }
        return isDeepStrictEqual(read(fd, p.containerId), canonical);
    } catch (_) { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
export function retireWorkspaceProcessLaunchAttestation(tuple) {
    if (!identity(tuple)) return false;
    let fd;
    try {
        fd = openStore(false);
        const p = read(fd, tuple.containerId);
        if (keys.some((k) => p[k] !== tuple[k])) return false;
        checkStore(fd);
        fs.unlinkSync(fileName(fd, tuple.containerId));
        return true;
    } catch (_) { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
