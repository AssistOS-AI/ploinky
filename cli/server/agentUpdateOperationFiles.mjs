import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
    assertPrivateDirectoryIfPresent, currentUid, fsyncDirectory,
    readPrivateFile, writePrivateFileAtomically,
} from '../../ploinky-box/privateStateFiles.mjs';
import { AGENT_UPDATE_ID } from '../commands/updateRequest.js';

const state = {
    subject: 'Router agent update',
    stateError: message => new Error(message),
};
const resultBytes = 4 * 1024 * 1024;
const callerDigest = caller => createHash('sha256').update(caller).digest('hex');
const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const directories = ['.ploinky', 'data', 'agent-updates', 'router-operations'];

// Even fewer than 500 long, JSON-escaped paths can fill the worker's result
// record. Keep the largest prefix that fits alongside the rest of the plan.
function resultRecord(operationId, result) {
    const paths = result.plan?.changedPaths;
    const record = { operationId, result };
    if (!paths?.length) return record;
    const plan = { ...result.plan, changedPaths: [] };
    const limited = { operationId, result: { ...result, plan } };
    let available = resultBytes - Buffer.byteLength(JSON.stringify(limited));
    for (const entry of paths) {
        const bytes = Buffer.byteLength(JSON.stringify(entry)) + (plan.changedPaths.length ? 1 : 0);
        if (bytes > available) {
            plan.changedPathsTruncated = true;
            return limited;
        }
        plan.changedPaths.push(entry);
        available -= bytes;
    }
    return record;
}

export function createAgentUpdateFiles(workspaceRoot) {
    function withDirectory(create, run) {
        const descriptors = [];
        let current = workspaceRoot;
        const uid = currentUid();
        const useProc = process.platform === 'linux';
        try {
            if (useProc) {
                const root = fs.openSync(workspaceRoot, directoryFlags);
                descriptors.push(root);
                current = `/proc/self/fd/${root}`;
            }
            for (const [index, name] of directories.entries()) {
                const location = path.join(current, name);
                if (create && index >= 2) {
                    try { fs.mkdirSync(location, { mode: 0o700 }); }
                    catch (error) { if (error.code !== 'EEXIST') throw error; }
                }
                if (!useProc) {
                    if (!assertPrivateDirectoryIfPresent(fs, location, state)) return null;
                    current = location;
                    continue;
                }
                let fd;
                try { fd = fs.openSync(location, directoryFlags); }
                catch (error) {
                    if (error.code === 'ENOENT') return null;
                    throw error;
                }
                descriptors.push(fd);
                const stat = fs.fstatSync(fd);
                if ((uid !== null && stat.uid !== uid) || (stat.mode & 0o022) !== 0) {
                    throw new Error('Router agent update controller directory is writable by another user.');
                }
                current = `/proc/self/fd/${fd}`;
            }
            return run(current);
        } finally {
            for (const descriptor of descriptors.reverse()) fs.closeSync(descriptor);
        }
    }
    function file(directory, id, name) {
        if (!AGENT_UPDATE_ID.test(id || '')) throw new Error('Invalid Router agent update operation ID.');
        return path.join(directory, `${id}.${name}.json`);
    }
    function read(filename, limit) {
        const bytes = readPrivateFile(fs, filename, limit, 'Router agent update record', state);
        return bytes === null ? null : JSON.parse(bytes.toString('utf8'));
    }
    function write(filename, record, limit) {
        const bytes = JSON.stringify(record);
        if (Buffer.byteLength(bytes) > limit) throw new Error('Router agent update record is too large.');
        const directory = path.dirname(filename);
        writePrivateFileAtomically(fs, directory, filename, bytes, () => {}, state);
        fsyncDirectory(fs, directory);
    }
    return {
        begin(operationId, caller, request, edge, owner, agentClaim) {
            const written = withDirectory(true, directory => {
                write(file(directory, operationId, 'request'), {
                    operationId, caller: callerDigest(caller), request, edge, owner,
                    ...(agentClaim && { callerPrincipal: agentClaim.callerPrincipal, onBehalfOf: agentClaim.onBehalfOf }),
                }, 8192);
                return true;
            });
            if (!written) throw new Error('Router agent updates require initialized controller state.');
        },
        take(operationId, owner) {
            return withDirectory(false, directory => {
                const current = file(directory, operationId, 'request');
                const work = file(directory, operationId, 'worker');
                // One worker is allowed to consume the request. Keep its
                // caller binding available while the Router is replaced.
                try { fs.renameSync(current, work); }
                catch (error) {
                    if (error.code === 'ENOENT') return null;
                    throw error;
                }
                const record = read(work, 8192);
                if (record?.operationId !== operationId) throw new Error('Router agent update request identity changed.');
                write(work, { ...record, owner }, 8192);
                return record;
            });
        },
        finish(operationId, result) {
            const written = withDirectory(false, directory => {
                write(file(directory, operationId, 'result'), resultRecord(operationId, result), resultBytes);
                return true;
            });
            if (!written) throw new Error('Router agent update controller state is unavailable.');
        },
        read(operationId, caller) {
            return withDirectory(false, directory => {
                const record = read(file(directory, operationId, 'worker'), 8192)
                    ?? read(file(directory, operationId, 'request'), 8192);
                if (record?.operationId !== operationId || record.caller !== callerDigest(caller)) return null;
                const terminal = read(file(directory, operationId, 'result'), resultBytes);
                return { owner: record.owner, result: terminal?.operationId === operationId ? terminal.result : null };
            });
        },
        takeRate(caller, now = Date.now()) {
            const admitted = withDirectory(true, directory => {
                const filename = path.join(directory, `rate-${callerDigest(caller)}.json`);
                const previous = read(filename, 8192) ?? { requests: [] };
                if (!Array.isArray(previous.requests) || previous.requests.length > 60
                    || !previous.requests.every(Number.isSafeInteger)) {
                    throw new Error('Router agent update rate record is invalid.');
                }
                const window = previous.requests.filter(time => time > now - 3_600_000);
                if (window.length >= 60) return false;
                window.push(now);
                write(filename, { requests: window }, 8192);
                return true;
            });
            if (admitted === null) throw new Error('Router agent updates require initialized controller state.');
            return admitted;
        },
    };
}
