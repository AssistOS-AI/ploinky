import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fsyncDirectory } from '../../../../ploinky-box/privateStateFiles.mjs';
import { endedBoxRun, newId, retryableAdmissionIo, sameProcess, sameRuntime, sleep } from './state.mjs';

const claimContext = new AsyncLocalStorage();
function retryableRelease(error) {
    return error?.code === 'PLOINKY_ADMISSION_LOCK_TIMEOUT' || retryableAdmissionIo(error);
}

// One durable process record can hold several concurrent callbacks (including
// nested source preparation). Each callback releases only its own receipt.
export function addClaim(state, actor, reservationId, options) {
    state.ensureClaims();
    if (!actor.start || actor.start.length > 192 || /[/\0]/u.test(actor.start)) {
        throw state.invalid('Invalid process start identity for a mutation claim');
    }
    const target = path.join(state.claimsDir, `${actor.pid}-${actor.start}.json`);
    const current = state.read(target);
    if (current && (!sameProcess(current, actor) || !Array.isArray(current.receipts))) {
        throw state.invalid('The mutation claim path belongs to another process');
    }
    const receipt = {
        id: newId(), operation: options.operation || 'workspace-mutation', reservationId,
        requireQuiescenceOnOwnerDeath: options.requireQuiescenceOnOwnerDeath === true,
    };
    writeClaims(state, target, actor, [...(current?.receipts || []), receipt]);
    return { target, id: receipt.id };
}

function writeClaims(state, target, actor, receipts) {
    state.write(target, {
        ...actor, operation: receipts[0].operation, receipts,
        requireQuiescenceOnOwnerDeath: receipts.some(receipt => receipt.requireQuiescenceOnOwnerDeath),
    });
}

export function releaseClaim(state, actor, { target, id }) {
    const current = state.read(target);
    if (!current || !sameProcess(current, actor) || !Array.isArray(current.receipts)) {
        throw state.invalid('Mutation claim ownership changed');
    }
    const remaining = current.receipts.filter(receipt => receipt.id !== id);
    if (remaining.length === current.receipts.length) throw state.invalid('Mutation claim receipt was replaced');
    try {
        if (remaining.length) writeClaims(state, target, actor, remaining);
        else state.remove(target);
    } catch (error) {
        // The unlink or rename can succeed before its directory sync fails.
        // Check the exact resulting record under the lock before syncing again.
        const published = state.read(target);
        const exact = !remaining.length ? published === null : published && sameProcess(published, actor)
            && Array.isArray(published.receipts) && published.receipts.length === remaining.length
            && remaining.every((receipt, index) => receipt.id === published.receipts[index].id);
        if (!exact) throw error;
        fsyncDirectory(fs, state.claimsDir);
    }
}

export function inspectClaims(state, actor, { reap = false, currentOnly = false, excludeHeld = false } = {}) {
    if (!state.hasClaims()) return [];
    const held = excludeHeld ? (claimContext.getStore() ?? []) : [];
    const result = [];
    for (const name of fs.readdirSync(state.claimsDir)) {
        if (!name.endsWith('.json')) continue;
        const target = path.join(state.claimsDir, name);
        const claim = state.read(target);
        if (!claim) continue;
        const sameRun = sameRuntime(claim, actor)
            && (!claim.boxGeneration || !actor.boxGeneration || claim.boxGeneration === actor.boxGeneration);
        if (currentOnly && !sameRun) continue;
        const dead = sameRun && state.ownerIsDead(claim, actor);
        if (endedBoxRun(claim, actor) || (dead && !claim.requireQuiescenceOnOwnerDeath)) {
            if (reap) state.remove(target);
            continue;
        }
        const recorded = Array.isArray(claim.receipts) && claim.receipts.length ? claim.receipts : [{ operation: claim.operation }];
        const receipts = sameProcess(claim, actor)
            ? recorded.filter(receipt => !held.some(handle => handle.target === target && handle.id === receipt.id))
            : recorded;
        if (!receipts.length) continue;
        result.push({
            filePath: target,
            operations: [...new Set(receipts.map(receipt => receipt.operation))],
            recoveryRequired: Boolean(dead && claim.requireQuiescenceOnOwnerDeath),
        });
    }
    return result;
}

function warnReleaseFailure() {
    process.emitWarning('A workspace mutation claim could not be released.', { code: 'PLOINKY_ADMISSION_CLAIM_RELEASE_FAILED' });
}

export function runWithClaim(state, claim, fn) {
    function attemptRelease() {
        return state.locked(actor => releaseClaim(state, actor, claim), { failFast: true, retry: false });
    }
    async function retryRelease() {
        // Keep the receipt published until an exact serialized release succeeds.
        // The timer keeps a synchronous caller's process alive during contention.
        let delay = 10;
        while (true) {
            await sleep(delay);
            try {
                return attemptRelease();
            } catch (error) {
                if (!retryableRelease(error)) throw error;
                delay = Math.min(delay * 2, 1000);
            }
        }
    }
    function release() {
        try {
            return attemptRelease();
        } catch (error) {
            if (!retryableRelease(error)) throw error;
            return retryRelease();
        }
    }
    function releaseSynchronously() {
        release()?.catch(warnReleaseFailure);
    }
    return claimContext.run([...(claimContext.getStore() ?? []), claim], () => {
        let result;
        try {
            result = fn();
            if (result && typeof result.then === 'function') {
                return Promise.resolve(result).then(async value => {
                    await release();
                    return value;
                }, async error => {
                    try { await release(); } catch (_) { warnReleaseFailure(); }
                    throw error;
                });
            }
        } catch (error) {
            try { releaseSynchronously(); } catch (_) { warnReleaseFailure(); }
            throw error;
        }
        releaseSynchronously();
        return result;
    });
}
