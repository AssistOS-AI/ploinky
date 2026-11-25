import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isInsideBox } from '../../../../ploinky-box/lib/boxMarker.mjs';
import {
    assertPrivateDirectoryIfPresent,
    currentUid,
    ensurePrivateDirectory,
    fsyncDirectory,
    readPrivateFile,
    writePrivateFileAtomically,
} from '../../../../ploinky-box/privateStateFiles.mjs';
import { ownerIsProvenDead, readProcessScope, readProcessStart } from '../../git/checkoutLock.js';

export const ADMISSION_RESERVED = 'PLOINKY_WORKSPACE_MUTATION_RESERVED';
export const BOX_MUTATION_RESERVED = 'PLOINKY_BOX_MUTATION_RESERVED';
export const RESERVATION_ID = /^[a-f0-9]{32}$/u;
export const CONTAINER_ID = /^[a-f0-9]{64}$/u;
export const OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const hash = input => createHash('sha256').update(input).digest('hex');
export const newId = () => randomBytes(16).toString('hex');
export const time = () => new Date().toISOString();

const LOCK_TIMEOUT = 2_000;
const FAST_LOCK_TIMEOUT = 100;
const LOCK_RETRY = 10;
const LINUX_PROC_FDS = os.type() === 'Linux';
const MAX_RECORD_BYTES = 1_048_576;
const LOCK_BUFFER = new Int32Array(new SharedArrayBuffer(4));
let cachedIdentity;
const stateOptions = {
    subject: 'mutation admission',
    stateError: (message, cause) => admissionError('PLOINKY_ADMISSION_STATE_INVALID', message, { cause }),
};

const TRANSIENT_IO = new Set(['EBUSY', 'EIO', 'EINTR', 'EAGAIN', 'EMFILE', 'ENFILE', 'ESTALE', 'ENOSPC', 'EDQUOT']);

export function retryableAdmissionIo(error) {
    return TRANSIENT_IO.has(error?.code) || TRANSIENT_IO.has(error?.cause?.code);
}

export function admissionError(code, message, details = {}) {
    return Object.assign(new Error(message), { code, ...details });
}

export function carrierFromEnvironment(env = process.env) {
    if (!env.PLOINKY_RESERVATION_ID && !env.PLOINKY_RESERVATION_TOKEN_FILE) return null;
    return { reservationId: env.PLOINKY_RESERVATION_ID, tokenFile: env.PLOINKY_RESERVATION_TOKEN_FILE };
}

export function carrierFor(reservationId) {
    return { reservationId, tokenFile: `.ploinky/data/reservations/${reservationId}/token` };
}

export function readCurrentIdentity() {
    if (cachedIdentity) return cachedIdentity;
    const scope = isInsideBox() ? 'box' : 'host';
    const ownerScope = readProcessScope()?.scope || '';
    const processStart = readProcessStart(process.pid);
    const initStart = scope === 'box' ? readProcessStart(1) : '';
    if (scope === 'box' && (!ownerScope || !processStart || !initStart)) {
        throw stateOptions.stateError('Cannot establish the process identity for mutation admission');
    }
    // The namespace and PID 1 start identity are kernel observations. A caller
    // cannot convert a previous Box run into this run with an environment key.
    const runtime = hash(JSON.stringify([scope, ownerScope || os.hostname(), initStart]));
    const hostname = scope === 'box' ? os.hostname() : '';
    const containerHint = /^[a-f0-9]{12}(?:[a-f0-9]{52})?$/u.test(hostname) ? hostname : null;
    // Sandboxed macOS processes may be unable to invoke ps/sysctl. The
    // per-process nonce proves only local ownership, never PID death.
    cachedIdentity = Object.freeze({
        scope, ownerScope, runtime, containerHint, pid: process.pid, start: processStart || `local:${newId()}`,
    });
    return cachedIdentity;
}

export function sameRuntime(record, actor) {
    return record.scope === actor.scope && record.runtime === actor.runtime;
}

export function sameProcess(record, actor) {
    return sameRuntime(record, actor) && record.pid === actor.pid && record.start === actor.start;
}

export function endedBoxRun(record, actor) {
    return record.scope === 'box' && actor.scope === 'box'
        && typeof record.runtime === 'string' && record.runtime !== '' && record.runtime !== actor.runtime
        && typeof actor.boxGeneration === 'string' && CONTAINER_ID.test(actor.boxGeneration)
        && record.boxGeneration === actor.boxGeneration;
}

export function recordedOwnerIsDead(record, actor) {
    // A local nonce can identify a handle we made, but has no equivalent
    // in the kernel. With a valid scope, ESRCH still proves death.
    const start = typeof record.start === 'string' && !record.start.startsWith('local:') ? record.start : '';
    return sameRuntime(record, actor) && Number.isSafeInteger(record.pid) && record.pid > 0
        && ownerIsProvenDead({ pid: record.pid, processStart: start, scope: record.ownerScope });
}

function sameDirectory(before, after) {
    return after.isDirectory() && before.uid === after.uid && before.dev === after.dev && before.ino === after.ino;
}

function assertSameDirectory(directory, before, after) {
    if (!sameDirectory(before, after)) {
        throw stateOptions.stateError(`Mutation admission directory changed: ${directory}`);
    }
}

function prepareControllerDirectory(directory, mode, { target = directory, checkParent = () => {} } = {}) {
    checkParent();
    try { fs.mkdirSync(target, { mode }); } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
    }
    const seen = fs.lstatSync(target);
    const uid = currentUid();
    if (uid !== null && seen.uid === uid && seen.isDirectory() && (seen.mode & 0o022) !== 0) {
        const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        try {
            const opened = fs.fstatSync(fd);
            assertSameDirectory(directory, seen, opened);
            checkParent();
            assertSameDirectory(directory, opened, fs.lstatSync(directory));
            // Adjust the inspected inode, even if its pathname is replaced during chmod.
            if ((opened.mode & 0o022) !== 0) fs.fchmodSync(fd, opened.mode & 0o7777 & ~0o022);
        } finally {
            fs.closeSync(fd);
        }
    }
    checkParent();
    assertSameDirectory(directory, seen, fs.lstatSync(directory));
    return assertPrivateDirectoryIfPresent(fs, directory, stateOptions) ? seen : null;
}

export function createAdmissionState(dataDir, {
    identify = readCurrentIdentity,
    ownerIsDead = recordedOwnerIsDead,
} = {}) {
    const lockPath = path.join(dataDir, 'admission.lock');
    const reservationPath = path.join(dataDir, 'mutation-reservation.json');
    const hostPath = path.join(dataDir, 'host-mutation.json');
    const bindingPath = path.join(dataDir, 'admission-generation.json');
    const claimsDir = path.join(dataDir, 'admission', 'claims');
    const tokensDir = path.join(dataDir, 'reservations');

    function ready(create = false) {
        const anchor = path.dirname(dataDir);
        if (!create) return assertPrivateDirectoryIfPresent(fs, anchor, stateOptions)
            && assertPrivateDirectoryIfPresent(fs, dataDir, stateOptions);
        const anchorStat = prepareControllerDirectory(anchor, 0o755);
        if (!anchorStat) return false;
        const checkParent = () => assertSameDirectory(anchor, anchorStat, fs.lstatSync(anchor));
        if (!LINUX_PROC_FDS) return Boolean(prepareControllerDirectory(dataDir, 0o700, { checkParent }));

        // Pin the parent of data while tightening it. O_NOFOLLOW on the
        // data directory alone would still follow a replacement parent link.
        const fd = fs.openSync(anchor, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        try {
            assertSameDirectory(anchor, anchorStat, fs.fstatSync(fd));
            const target = `/proc/self/fd/${fd}/${path.basename(dataDir)}`;
            return Boolean(prepareControllerDirectory(dataDir, 0o700, { target, checkParent }));
        } finally {
            fs.closeSync(fd);
        }
    }

    function read(target) {
        const bytes = readPrivateFile(fs, target, MAX_RECORD_BYTES, 'Mutation admission record', stateOptions);
        if (bytes === null) return null;
        try {
            const record = JSON.parse(bytes);
            if (record && typeof record === 'object' && !Array.isArray(record)) return record;
        } catch (_) {}
        throw stateOptions.stateError('A mutation admission record is malformed');
    }

    function write(target, record) {
        const content = `${JSON.stringify(record)}\n`;
        if (Buffer.byteLength(content) > MAX_RECORD_BYTES) throw stateOptions.stateError('Mutation admission record is too large');
        const directory = path.dirname(target);
        writePrivateFileAtomically(fs, directory, target, content, () => {}, stateOptions);
        fsyncDirectory(fs, directory);
    }

    function remove(target) {
        try {
            fs.unlinkSync(target);
        } catch (error) {
            if (error?.code === 'ENOENT') return false;
            throw error;
        }
        fsyncDirectory(fs, path.dirname(target));
        return true;
    }

    function actorFor(generation) {
        const actor = identify();
        if (actor.scope === 'host' && generation === undefined) return { ...actor, boxGeneration: null };
        const binding = ready() ? read(bindingPath) : null;
        const bound = binding?.runtime === actor.runtime ? binding.boxGeneration : null;
        if (bound && !CONTAINER_ID.test(bound)) throw stateOptions.stateError('The Box generation binding is malformed');
        if (generation !== undefined && (actor.scope !== 'box' || !CONTAINER_ID.test(generation)
            || (bound && bound !== generation) || (actor.containerHint && !generation.startsWith(actor.containerHint)))) {
            throw admissionError(BOX_MUTATION_RESERVED, 'The requested Box generation does not match this runtime');
        }
        const boxGeneration = generation ?? bound ?? actor.boxGeneration ?? null;
        return { ...actor, boxGeneration };
    }

    function bindGeneration(actor, keepPriorClaims) {
        const current = read(bindingPath);
        const changed = current?.runtime !== actor.runtime || current.boxGeneration !== actor.boxGeneration;
        const pending = current?.pendingClaimBindings ?? [];
        if (!Array.isArray(pending) || pending.some(item => !item?.runtime || !CONTAINER_ID.test(item.boxGeneration))) {
            throw stateOptions.stateError('The prior Box claim bindings are malformed');
        }
        const prior = [...pending];
        if (changed && current?.runtime && CONTAINER_ID.test(current.boxGeneration)) {
            prior.push({ runtime: current.runtime, boxGeneration: current.boxGeneration });
        }
        const retained = prior.filter(binding => keepPriorClaims(binding));
        if (!changed && retained.length === pending.length) return;
        write(bindingPath, { runtime: actor.runtime, boxGeneration: actor.boxGeneration, pendingClaimBindings: retained });
    }

    function writeToken(id, token) {
        ensurePrivateDirectory(fs, tokensDir, stateOptions);
        const directory = path.join(tokensDir, id);
        ensurePrivateDirectory(fs, directory, stateOptions);
        writePrivateFileAtomically(fs, directory, path.join(directory, 'token'), token, () => {}, stateOptions);
        fsyncDirectory(fs, directory);
        fsyncDirectory(fs, tokensDir);
    }

    function readToken(id) {
        const directory = path.join(tokensDir, id);
        if (!assertPrivateDirectoryIfPresent(fs, tokensDir, stateOptions)
            || !assertPrivateDirectoryIfPresent(fs, directory, stateOptions)) return null;
        return readPrivateFile(fs, path.join(directory, 'token'), 32, 'Reservation token', stateOptions);
    }

    function removeToken(id) {
        const directory = path.join(tokensDir, id);
        if (!assertPrivateDirectoryIfPresent(fs, tokensDir, stateOptions)
            || !assertPrivateDirectoryIfPresent(fs, directory, stateOptions)) return;
        remove(path.join(directory, 'token'));
        fs.rmdirSync(directory);
        fsyncDirectory(fs, tokensDir);
    }

    // Publish a complete owner record exclusively. Linking an O_EXCL staging
    // file avoids stranding an empty lock if the creating process is killed.
    function exclusiveLock(target, owner) {
        const temporary = `${target}.${owner.nonce}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
        try {
            fs.linkSync(temporary, target);
            return true;
        } catch (error) {
            if (error?.code === 'EEXIST') return false;
            throw error;
        } finally {
            removeOwnedLockFile(temporary, owner.nonce, true);
        }
    }

    function readLock(target) {
        let fd;
        try {
            fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4096
                || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) return null;
            const owner = JSON.parse(fs.readFileSync(fd, 'utf8'));
            return RESERVATION_ID.test(owner?.nonce) ? owner : null;
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ELOOP' || error instanceof SyntaxError) return null;
            throw error;
        } finally {
            if (fd !== undefined) fs.closeSync(fd);
        }
    }

    function provesEndedBoxRun(record, actor, { afterQuiescence = false, requirePriorBinding = false } = {}) {
        if (record.scope !== 'box' || actor.scope !== 'box' || typeof record.runtime !== 'string'
            || !record.runtime || record.runtime === actor.runtime) return false;
        const binding = read(bindingPath);
        const current = binding?.runtime === actor.runtime ? { ...actor, boxGeneration: binding.boxGeneration } : actor;
        // Older host entry acquired the lock before stamping a generation. Use
        // the prior durable binding only when it identifies that exact run.
        const matchesRuntime = binding?.runtime === record.runtime;
        const isBound = matchesRuntime && typeof binding.boxGeneration === 'string'
            && CONTAINER_ID.test(binding.boxGeneration) && (record.boxGeneration === null
                || record.boxGeneration === binding.boxGeneration);
        if (matchesRuntime && !isBound) return false;
        const recorded = isBound ? { ...record, boxGeneration: binding.boxGeneration } : record;
        return (!requirePriorBinding || isBound) && (endedBoxRun(recorded, current)
            || (afterQuiescence && isBound && CONTAINER_ID.test(current.boxGeneration)));
    }

    function lockOwnerIsDead(held, actor, { generation, afterQuiescence }) {
        if (!held) return false;
        if (sameRuntime(held, actor)) return ownerIsDead(held, actor);
        return Number.isSafeInteger(held.pid) && held.pid > 0 && typeof held.start === 'string' && held.start !== ''
            && typeof held.ownerScope === 'string' && held.ownerScope !== ''
            && provesEndedBoxRun(held, actor, { afterQuiescence: generation !== undefined && afterQuiescence });
    }

    function takeLock(target, actor, options, depth = 0) {
        const { deadline, retry } = options;
        const owner = { ...actor, nonce: newId() };
        do {
            if (exclusiveLock(target, owner)) return owner.nonce;
            const held = readLock(target);
            if (depth < 4 && lockOwnerIsDead(held, actor, options) && performance.now() < deadline) {
                // Serialize reclaimers separately. Recheck the old nonce while
                // holding this guard so a reclaimer cannot unlink a successor.
                const guard = `${target}.reclaim`;
                const nonce = takeLock(guard, actor, options, depth + 1);
                try {
                    const current = readLock(target);
                    if (current?.nonce === held.nonce && lockOwnerIsDead(current, actor, options)) fs.unlinkSync(target);
                } finally {
                    removeOwnedLockFile(guard, nonce);
                }
                continue;
            }
            const remaining = deadline - performance.now();
            if (!retry || remaining <= 0) break;
            Atomics.wait(LOCK_BUFFER, 0, 0, Math.min(LOCK_RETRY, remaining));
        } while (performance.now() < deadline);
        throw admissionError('PLOINKY_ADMISSION_LOCK_TIMEOUT', 'Mutation admission lock is busy');
    }

    function removeOwnedLockFile(target, nonce, staging = false) {
        function unlink(retrying) {
            if ((!staging || retrying) && readLock(target)?.nonce !== nonce) {
                // An ambiguous unlink may already have succeeded. Leave any
                // successor alone; its nonce cannot be our release receipt.
                if (retrying) return;
                throw stateOptions.stateError('Mutation admission lock was replaced');
            }
            fs.unlinkSync(target);
        }
        try {
            unlink(false);
        } catch (error) {
            if (!retryableAdmissionIo(error)) throw error;
            // The callback may have committed. Retain responsibility for this
            // exact inode's nonce instead of re-running the critical section.
            const retry = delay => {
                try { unlink(true); } catch (problem) {
                    if (!retryableAdmissionIo(problem)) {
                        process.emitWarning('Could not release the mutation admission lock.', { code: 'PLOINKY_ADMISSION_LOCK_RELEASE_FAILED' });
                        return;
                    }
                    setTimeout(retry, delay, Math.min(delay * 2, 1000));
                }
            };
            retry(10);
        }
    }

    function locked(fn, { generation, afterQuiescence = false, failFast = false, retry = true } = {}) {
        ready(true);
        const actor = actorFor(generation);
        const deadline = performance.now() + (failFast ? FAST_LOCK_TIMEOUT : LOCK_TIMEOUT);
        const nonce = takeLock(lockPath, actor, { deadline, retry, generation, afterQuiescence });
        try {
            return fn(actorFor(generation));
        } finally {
            removeOwnedLockFile(lockPath, nonce);
        }
    }

    return {
        actorFor, bindGeneration, locked, ready, read, write, remove, readToken, writeToken, removeToken,
        reservationPath, hostPath, claimsDir, ownerIsDead, provesEndedBoxRun,
        invalid: stateOptions.stateError,
        ensureClaims: () => {
            ensurePrivateDirectory(fs, path.dirname(claimsDir), stateOptions);
            ensurePrivateDirectory(fs, claimsDir, stateOptions);
        },
        hasClaims: () => assertPrivateDirectoryIfPresent(fs, path.dirname(claimsDir), stateOptions)
            && assertPrivateDirectoryIfPresent(fs, claimsDir, stateOptions),
    };
}
