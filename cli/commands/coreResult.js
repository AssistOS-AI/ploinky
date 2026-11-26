import fs from 'node:fs';
import path from 'node:path';

import { ensureVerifiedProducerDirectory } from '../utils/verifiedReadOnlyFile.js';

const noncePattern = /^[a-f0-9]{32}$/u;
const maxBytes = 4096;
const updateExits = new Set([0, 1, 3, 4, 5]);
const updateScopes = new Set([null, 'none', 'targeted', 'repo', 'whole', 'refused']);

function normalizeAgentUpdate(result) {
    const { exitCode, restartScope = null, codeActivated = false, operationId = null, hostContinuation = null } = result;
    if (!updateExits.has(exitCode) || !updateScopes.has(restartScope) || typeof codeActivated !== 'boolean'
        || (operationId !== null && (typeof operationId !== 'string' || !noncePattern.test(operationId)))) return null;
    if (hostContinuation === null) return { exitCode, restartScope, codeActivated, operationId, hostContinuation };
    const { reservationId, tokenFile, opId, preserveStopped } = hostContinuation;
    if (restartScope !== 'whole' || ![0, 3, 5].includes(exitCode) || opId !== operationId || !noncePattern.test(opId)
        || typeof reservationId !== 'string' || !noncePattern.test(reservationId)
        || tokenFile !== `.ploinky/data/reservations/${reservationId}/token`
        || (preserveStopped !== undefined && (preserveStopped !== true || exitCode !== 3))) return null;
    return { exitCode, restartScope, codeActivated, operationId, hostContinuation: {
        reservationId, tokenFile, opId, ...(preserveStopped ? { preserveStopped } : {}),
    } };
}

function normalizeCoreResult(kind, result) {
    if (!result || typeof result !== 'object') return null;
    if (kind === 'agent-update') return normalizeAgentUpdate(result);
    if (kind === 'restart' && ['PLOINKY_SOURCE_MOVEMENT_REFUSED', 'reservation_not_recoverable'].includes(result.code)) {
        return { code: result.code };
    }
    return null;
}

function resultPath(workspaceRoot, nonce) {
    if (!noncePattern.test(nonce || '')) throw new Error('Invalid Box core operation ID');
    return path.join(workspaceRoot, '.ploinky', 'running', 'core-results', `${nonce}.json`);
}

function containedResultPath(workspaceRoot, filename) {
    const root = fs.realpathSync(workspaceRoot);
    const directory = fs.realpathSync(path.dirname(filename));
    if (!directory.startsWith(`${root}${path.sep}`)) throw new Error('Invalid Box core result location');
    return path.join(directory, path.basename(filename));
}

export function writeCoreResult(kind, result, {
    workspaceRoot = process.env.PLOINKY_WORKSPACE_ROOT, nonce = process.env.PLOINKY_UPDATE_OPERATION,
} = {}) {
    if (!nonce) return;
    const filename = resultPath(workspaceRoot, nonce);
    const fields = normalizeCoreResult(kind, result);
    if (!fields) throw new Error('Invalid Box core result');
    ensureVerifiedProducerDirectory({
        trustedRoot: workspaceRoot, relativeSegments: ['.ploinky', 'running', 'core-results'], mode: 0o700,
    });
    fs.writeFileSync(containedResultPath(workspaceRoot, filename), JSON.stringify({ nonce, kind, result: fields }), {
        flag: 'wx', mode: 0o600, flush: true,
    });
}

export function readCoreResult(workspaceRoot, nonce, kind) {
    const filename = resultPath(workspaceRoot, nonce);
    let fd;
    try {
        fd = fs.openSync(containedResultPath(workspaceRoot, filename),
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes) return null;
        const bytes = Buffer.alloc(maxBytes + 1);
        const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
        if (count > maxBytes) return null;
        const record = JSON.parse(bytes.subarray(0, count).toString('utf8'));
        return record?.nonce === nonce && record.kind === kind ? normalizeCoreResult(kind, record.result) : null;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

export function removeCoreResult(workspaceRoot, nonce) {
    try { fs.unlinkSync(containedResultPath(workspaceRoot, resultPath(workspaceRoot, nonce))); } catch {}
}
