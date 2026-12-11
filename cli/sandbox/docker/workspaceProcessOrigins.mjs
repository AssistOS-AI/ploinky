import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

import { parseStatLine } from '../../server/workspaceProcesses/procfs.mjs';
import { READER_HELPER_COMMAND } from '../../server/workspaceProcesses/readerClient.mjs';
import { projectedCanonicalPath } from '../../utils/runtime/agentDataPathPolicy.js';
import { resolveGitCredentialsDir } from '../../utils/git/gitCredentials.js';

export function monitorProvenanceFor(started) {
    const record = started?.registryRecord;
    if (typeof started?.containerId !== 'string' || !started.containerId
        || record?.containerId !== started.containerId || !record.config || typeof record.config !== 'object') return {};
    const result = {};
    for (const key of ['workspaceProcessOrigins', 'workspaceProcessCredentialMount']) {
        if (Object.hasOwn(record.config, key)) result[key] = structuredClone(record.config[key]);
    }
    return result;
}

// An adopted runtime keeps only its own launch evidence. An unidentified record needs a
// modern, unverified marker so it cannot enter the legacy path for known pre-upgrade launches.
export function adoptedMonitorProvenance(containerId, record) {
    if (!containerId || record?.containerId !== containerId || !record.config || typeof record.config !== 'object'
        || Array.isArray(record.config)) {
        return { workspaceProcessOrigins: null, workspaceProcessCredentialMount: null };
    }
    return monitorProvenanceFor({ containerId, registryRecord: record });
}

export function credentialBind(plan, runtime) {
    plan.hostPath = fs.realpathSync(plan.hostPath);
    return `${plan.hostPath}:${plan.containerPath}${runtime === 'podman' ? ':z' : ''}`;
}

export function captureWorkspaceProcessOrigins(workspaceRoot, mounts, { readMountTable = () => fs.readFileSync('/proc/self/mountinfo') } = {}) {
    try {
        const protectedSource = projectedCanonicalPath(resolveGitCredentialsDir(workspaceRoot));
        const binds = mounts.map((bind) => {
            const physicalSource = fs.realpathSync(bind.source);
            const stat = fs.statSync(physicalSource, { bigint: true });
            return { source: bind.source, target: bind.destination, readOnly: !bind.rw, physicalSource,
                bindIdentity: { dev: String(stat.dev), ino: String(stat.ino) } };
        });
        const table = readMountTable();
        const protectedOrigin = mountOriginFromTable(table, protectedSource);
        const withOrigins = binds.map((bind) => ({ ...bind, origin: mountOriginFromTable(table, bind.physicalSource) }));
        if (!protectedOrigin || withOrigins.some((bind) => !bind.origin)) return null;
        return { version: 1, protectedSource, protectedOrigin, binds: withOrigins };
    } catch (_) { return null; }
}

// The root directory of a container's process as the reader will see it: `{ dev, ino }` of `/proc/<pid>/root`. A rootless
// Podman container lives in the engine's user namespace, where only a process inside that namespace may follow the root link
// (outside it the kernel answers EACCES). There the identity is taken through the same `podman unshare` entry and interpreter
// the reader helper uses, so both sides read the same object in the same namespace. Any other answer is no identity.
const ROOT_STAT_SCRIPT = "import os, sys\ns = os.stat(sys.argv[1])\nsys.stdout.write('%d %d\\n' % (s.st_dev, s.st_ino))\n";

function rootIdentityOf(runtime, pid, { spawn, files }) {
    const link = `/proc/${pid}/root`;
    try {
        const stat = files.statSync(link, { bigint: true });
        return { dev: String(stat.dev), ino: String(stat.ino) };
    } catch (error) {
        if (!/(?:^|\/)podman$/.test(String(runtime)) || !['EACCES', 'EPERM'].includes(error?.code)) throw error;
    }
    const [podman, unshare, python] = READER_HELPER_COMMAND;
    const result = spawn(podman, [unshare, python, '-I', '-S', '-c', ROOT_STAT_SCRIPT, link],
        { encoding: 'utf8', timeout: 10000, env: {}, cwd: '/' });
    const match = result?.status === 0 ? /^(\d{1,20}) (\d{1,20})\n$/.exec(String(result.stdout ?? '')) : null;
    return match ? { dev: match[1], ino: match[2] } : null;
}

export function captureWorkspaceProcessRoot(runtime, containerId, { spawn = spawnSync, files = fs } = {}) {
    try {
        const inspect = () => {
            const result = spawn(runtime, ['inspect', containerId], { encoding: 'utf8', timeout: 10000 });
            if (result.status !== 0) return null;
            const values = JSON.parse(result.stdout);
            const value = Array.isArray(values) && values.length === 1 ? values[0] : null;
            return value?.Id === containerId && value?.State?.Running && Number.isSafeInteger(value.State.Pid)
                && value.State.Pid > 0 ? value.State.Pid : null;
        };
        const pid = inspect();
        if (!pid) return null;
        const readStart = () => parseStatLine(files.readFileSync(`/proc/${pid}/stat`, 'utf8'))?.start;
        const before = readStart();
        const identity = rootIdentityOf(runtime, pid, { spawn, files });
        if (!identity || !Number.isSafeInteger(before) || readStart() !== before || inspect() !== pid || readStart() !== before) return null;
        return identity;
    } catch (_) { return null; }
}

// Translate a physical path using mountinfo bytes, never by opening the path in the Router.
export function mountOriginFromTable(table, source) {
    if (!pathIsAbsolute(source)) return null;
    const pathBytes = Buffer.from(source);
    let best = null;
    for (const line of Buffer.from(table).toString('latin1').split('\n')) {
        const parts = line.split(' ');
        const separator = parts.indexOf('-');
        if (separator < 6 || parts.length <= separator + 1 || !/^\d+:\d+$/.test(parts[2])) continue;
        const decode = (text) => Buffer.from(text.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))), 'latin1');
        const point = decode(parts[4]);
        if (!point.length || point[0] !== 47 || !(pathBytes.equals(point)
            || (point.length === 1 && point[0] === 47)
            || (pathBytes.length > point.length && pathBytes.subarray(0, point.length).equals(point) && pathBytes[point.length] === 47))) continue;
        const suffix = pathBytes.subarray(point.length === 1 ? 1 : point.length);
        const root = decode(parts[3]);
        const translated = suffix.length ? Buffer.concat([root.length === 1 ? Buffer.alloc(0) : root,
            suffix[0] === 47 ? suffix : Buffer.concat([Buffer.from('/'), suffix])]) : root;
        const candidate = { deviceId: parts[2], rootB64: translated.toString('base64'), fsTypeB64: decode(parts[separator + 1]).toString('base64') };
        if (!best || point.length > best.length) best = { length: point.length, candidate, ambiguous: false };
        else if (point.length === best.length) best.ambiguous = true;
    }
    return best && !best.ambiguous ? best.candidate : null;
}

function pathIsAbsolute(value) {
    return typeof value === 'string' && value.startsWith('/');
}
