import { randomUUID } from 'node:crypto';
import { validSyncName } from '../../utils/repositorySync.mjs';
import { lifecycleRefusal } from './marketplaceAgentLifecycle.mjs';
import { isMarketplaceOperationId } from './marketplaceActivationOperations.mjs';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const failures = new Map([
    ['SOURCE_CHANGED', 'The repository checkout changed or is no longer available. Refresh Marketplace and try again.'],
    ['CHECKOUT_BUSY', 'Another update owns this repository. Wait for it to finish before trying again.'],
    ['INVALID_CHECKOUT', 'This source must be a Git checkout on a named branch.'],
    ['OPERATION_IN_PROGRESS', 'Resolve any conflicts and finish the current Git operation before syncing.'],
    ['NO_UPSTREAM', 'Check the upstream branch. Managed checkouts must track the same branch on origin.'],
    ['DIVERGED', 'The local and upstream branches have diverged. Reconcile them manually before syncing.'],
    ['FETCH_FAILED', 'Could not fetch the upstream branch. Check the repository and workspace Git credentials.'],
    ['STALE_CONFIRMATION', 'The confirmation expired or the repository changed. Sync again to review the current changes.'],
    ['STASH_FAILED', 'Could not safely stash local changes. Inspect the working tree and stash list before retrying.'],
    ['UPDATE_FAILED', 'Could not verify a fast-forward update. Check the repository before trying again.'],
    ['RECOVERY_REQUIRED', 'Sync needs manual recovery. Check Git status, the stash list and ploinky-marketplace-sync.json in the Git directory before retrying.'],
    ['RESTORE_CONFLICT', 'Restoring local changes failed. The stash was kept. Resolve the conflicts and check the sync recovery record before retrying.'],
]);

function refuse(code, result = {}) {
    const known = failures.has(code) ? code : 'UPDATE_FAILED';
    const details = [];
    if (result.advanced === true) details.push('The branch advanced.');
    details.push(failures.get(known));
    if (result.restored === true) details.push('Local changes were restored.');
    if (typeof result.stashId === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.stashId)) {
        details.push(`Recovery stash ${result.stashId.slice(0, 12)}.`);
    }
    throw lifecycleRefusal(`sync_${known.toLowerCase()}`, details.join(' '));
}

// Only the Router holds the ticket. No session identifier, proof or token
// is forwarded to Git, and no workspace lease is held while a user decides.
export function createSyncConsent({ now = Date.now, ttlMs = 300_000, limit = 128 } = {}) {
    const tickets = new Map();
    function prepare(body, scope) {
        if (!scope) throw lifecycleRefusal('stable_identity_required', 'Sign in again before syncing code.', 403);
        if (body?.action !== 'sync_code' || !validSyncName(body.name) || !digest(body.sourceId)
            || Object.keys(body).some(key => !['action', 'name', 'sourceId', 'confirmation'].includes(key))) {
            throw lifecycleRefusal('invalid_sync_request', 'Select an installed repository in Marketplace.', 400);
        }
        const { name, sourceId } = body;
        const operation = { action: 'sync_code', name, sourceId };
        if (Object.hasOwn(body, 'confirmation')) {
            const ticket = isMarketplaceOperationId(body.confirmation) && tickets.get(body.confirmation);
            if (!ticket || ticket.scope !== scope || ticket.name !== name || ticket.sourceId !== sourceId
                || ticket.expiresAt <= now()) refuse('STALE_CONFIRMATION');
            tickets.delete(body.confirmation);
            operation.expectedFingerprint = ticket.fingerprint;
            operation.expiresAt = ticket.expiresAt;
        }
        return operation;
    }
    function finish(operation, scope, result) {
        const { name, sourceId } = operation;
        if (result?.status === 'failed') refuse(result.code, result);
        if (result?.status === 'current') return { name, status: 'current' };
        if (result?.status === 'updated') {
            return { name, status: 'updated', restored: result.restored === true, stashKept: result.stashKept === true };
        }
        if (result?.status !== 'stash_required' || operation.expectedFingerprint || !digest(result.fingerprint)
            || !Number.isSafeInteger(result.incoming) || result.incoming < 1
            || typeof result.branch !== 'string' || !result.branch || result.branch.length > 255 || /[\p{Cc}\p{Cf}]/u.test(result.branch)) {
            refuse('UPDATE_FAILED');
        }
        for (const [key, ticket] of tickets) if (ticket.expiresAt <= now()) tickets.delete(key);
        while (tickets.size >= limit) tickets.delete(tickets.keys().next().value);
        const confirmation = randomUUID();
        tickets.set(confirmation, { name, sourceId, scope, fingerprint: result.fingerprint, expiresAt: now() + ttlMs });
        return { name, status: 'stash_required', branch: result.branch, incoming: result.incoming, confirmation };
    }
    return { prepare, finish };
}
