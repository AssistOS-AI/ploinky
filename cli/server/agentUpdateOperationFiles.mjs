import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
    assertPrivateDirectoryIfPresent, currentUid, fsyncDirectory,
    readPrivateFile, writePrivateFileAtomically,
} from '../../ploinky-box/privateStateFiles.mjs';
import { inspectAgentUpdateRetentionOperation } from '../commands/agentUpdate/retention.mjs';
import { AGENT_UPDATE_ID } from '../commands/updateRequest.js';
import { createMutationAdmission } from '../utils/runtime/mutationAdmission.mjs';

const state = {
    subject: 'Router agent update',
    stateError: message => new Error(message),
};
const resultBytes = 4 * 1024 * 1024;
const recordBytes = 8192;
const resultRetentionMs = 7 * 24 * 60 * 60 * 1000;
const rateWindowMs = 60 * 60 * 1000;
const resultName = /^([a-f0-9]{32})\.result\.json$/u;
const bucketName = /^rate-[a-f0-9]{64}\.json$/u;
const callerHash = /^[a-f0-9]{64}$/u;
const exitCodes = new Set([0, 1, 3, 4, 5]);
const callerDigest = caller => createHash('sha256').update(caller).digest('hex');
const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const directories = ['.ploinky', 'data', 'agent-updates', 'router-operations'];
const statOptions = { bigint: true, throwIfNoEntry: false };

function sameRecord(before, after) {
    return after?.isFile() && before.dev === after.dev && before.ino === after.ino
        && before.mode === after.mode && before.nlink === after.nlink && before.size === after.size
        && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function rateRequests(record) {
    const requests = record?.requests;
    if (!Array.isArray(requests) || requests.length > 60 || !requests.every(Number.isSafeInteger)) {
        throw new Error('Router agent update rate record is invalid.');
    }
    return requests;
}

function isTerminalResult(record, id) {
    const result = record?.result;
    return record?.operationId === id && exitCodes.has(result?.exit) && result.ok === (result.exit === 0)
        && typeof result.outcome === 'string' && result.outcome !== '' && result.outcome !== 'running'
        && (!Object.hasOwn(result, 'operationId') || result.operationId === id)
        && (!Object.hasOwn(result, 'recoveryId') || result.recoveryId === id);
}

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

export function createAgentUpdateFiles(workspaceRoot, {
    withAuthority = createMutationAdmission({ dataDir: path.join(workspaceRoot, '.ploinky', 'data') }),
    now = Date.now,
} = {}) {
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
    function encode(record, limit) {
        const bytes = JSON.stringify(record);
        if (Buffer.byteLength(bytes) > limit) throw new Error('Router agent update record is too large.');
        return bytes;
    }
    function write(filename, bytes) {
        const directory = path.dirname(filename);
        writePrivateFileAtomically(fs, directory, filename, bytes, () => {}, state);
        fsyncDirectory(fs, directory);
    }
    function snapshot(filename, limit) {
        const before = fs.lstatSync(filename, statOptions);
        if (!before) return null;
        if (!before.isFile()) throw new Error('Invalid Router agent update record.');
        const record = read(filename, limit);
        if (!record || !sameRecord(before, fs.lstatSync(filename, statOptions))) {
            throw new Error('Router agent update record changed during retention.');
        }
        return { filename, record, before };
    }
    function unchanged({ filename, before }) {
        const stat = fs.lstatSync(filename, statOptions);
        return before ? sameRecord(before, stat) : !stat;
    }
    function unlink(entry) {
        if (!unchanged(entry)) throw new Error('Router agent update record changed during retention.');
        fs.unlinkSync(entry.filename);
    }
    function sweep(candidates, prepare, remove) {
        for (const candidate of candidates) {
            let observed;
            try { observed = prepare(candidate); } catch { continue; }
            if (!observed) continue;
            withAuthority.withAgentUpdateRetentionLock(activeId => {
                // Uninspectable records are left in place for recovery.
                try { remove(observed, activeId); } catch {}
            }, { failFast: true });
        }
    }
    function sweepResults() {
        try {
            const cutoff = BigInt(now() - resultRetentionMs) * 1_000_000n;
            withDirectory(false, directory => {
                const expired = target => {
                    const stat = fs.lstatSync(target, statOptions);
                    return stat?.isFile() && stat.mtimeNs < cutoff;
                };
                const candidates = fs.readdirSync(directory).filter(name =>
                    resultName.test(name) && expired(path.join(directory, name)));
                sweep(candidates, name => {
                    const [, id] = resultName.exec(name);
                    const result = snapshot(path.join(directory, name), resultBytes);
                    if (!result || result.before.mtimeNs >= cutoff || !isTerminalResult(result.record, id)) return;
                    const engine = inspectAgentUpdateRetentionOperation(workspaceRoot, id, { snapshot: true });
                    const projected = result.record.result;
                    if (engine.status === 'unfinished'
                        || ((projected.exit === 4 || projected.recoveryId) && engine.status !== 'terminal')) return;
                    const bindings = ['request', 'worker'].map(kind => {
                        const filename = file(directory, id, kind);
                        return snapshot(filename, recordBytes) ?? { filename };
                    });
                    const present = bindings.filter(binding => binding.before);
                    if (present.some(({ record }) => record.operationId !== id || !callerHash.test(record.caller || ''))
                        || new Set(present.map(({ record }) => record.caller)).size > 1) return;
                    return { id, result, bindings, present, engine };
                }, ({ id, result, bindings, present, engine }, activeId) => {
                    if (activeId === id || !engine.revalidate() || ![...bindings, result].every(unchanged)) return;
                    // Preserve the terminal receipt until all its bindings are
                    // durably removed. A later sweep can finish a partial cleanup.
                    for (const binding of present) unlink(binding);
                    if (present.length) fsyncDirectory(fs, directory);
                    unlink(result);
                    fsyncDirectory(fs, directory);
                });
            });
        } catch {
            // Cleanup is opportunistic. A busy lock or unavailable directory
            // must leave operation and quota admission available.
        }
    }
    function sweepRates(directory, except, cutoff) {
        try {
            const candidates = fs.readdirSync(directory).filter(name => name !== except && bucketName.test(name));
            sweep(candidates, name => {
                const entry = snapshot(path.join(directory, name), recordBytes);
                if (entry && rateRequests(entry.record).every(time => time <= cutoff)) return entry;
            }, entry => {
                unlink(entry);
                fsyncDirectory(fs, directory);
            });
        } catch {}
    }
    function withWrite(create, run, options) {
        return withDirectory(create, directory => withAuthority.withAgentUpdateRetentionLock(() => run(directory), options));
    }
    return {
        sweep: sweepResults,
        begin(operationId, caller, request, edge, owner, agentClaim) {
            sweepResults();
            const record = encode({
                operationId, caller: callerDigest(caller), request, edge, owner,
                ...(agentClaim && { callerPrincipal: agentClaim.callerPrincipal, onBehalfOf: agentClaim.onBehalfOf }),
            }, recordBytes);
            const written = withWrite(true, directory => {
                write(file(directory, operationId, 'request'), record);
                return true;
            }, { failFast: true });
            if (!written) throw new Error('Router agent updates require initialized controller state.');
        },
        take(operationId, owner) {
            return withWrite(false, directory => {
                const current = file(directory, operationId, 'request');
                const work = file(directory, operationId, 'worker');
                // One worker is allowed to consume the request. Keep its
                // caller binding available while the Router is replaced.
                try { fs.renameSync(current, work); }
                catch (error) {
                    if (error.code === 'ENOENT') return null;
                    throw error;
                }
                const record = read(work, recordBytes);
                if (record?.operationId !== operationId) throw new Error('Router agent update request identity changed.');
                write(work, encode({ ...record, owner }, recordBytes));
                return record;
            });
        },
        finish(operationId, result) {
            const record = encode(resultRecord(operationId, result), resultBytes);
            const written = withWrite(false, directory => {
                write(file(directory, operationId, 'result'), record);
                return true;
            });
            if (!written) throw new Error('Router agent update controller state is unavailable.');
        },
        read(operationId, caller) {
            return withDirectory(false, directory => {
                const record = read(file(directory, operationId, 'worker'), recordBytes)
                    ?? read(file(directory, operationId, 'request'), recordBytes);
                if (record?.operationId !== operationId || record.caller !== callerDigest(caller)) return null;
                const terminal = read(file(directory, operationId, 'result'), resultBytes);
                return { owner: record.owner, result: terminal?.operationId === operationId ? terminal.result : null };
            });
        },
        takeRate(caller, time = now()) {
            const admitted = withDirectory(true, directory => {
                const name = `rate-${callerDigest(caller)}.json`;
                const filename = path.join(directory, name);
                const cutoff = time - rateWindowMs;
                const allowed = withAuthority.withAgentUpdateRetentionLock(() => {
                    const previous = read(filename, recordBytes) ?? { requests: [] };
                    const window = rateRequests(previous).filter(prior => prior > cutoff);
                    if (window.length >= 60) return false;
                    window.push(time);
                    write(filename, encode({ requests: window }, recordBytes));
                    return true;
                }, { failFast: true });
                sweepRates(directory, name, cutoff);
                return allowed;
            });
            if (admitted === null) throw new Error('Router agent updates require initialized controller state.');
            return admitted;
        },
    };
}

export function sweepRouterAgentUpdateFiles(workspaceRoot, options) {
    createAgentUpdateFiles(workspaceRoot, options).sweep();
}
