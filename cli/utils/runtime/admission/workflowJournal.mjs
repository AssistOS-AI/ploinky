import { admissionError, OPERATION_ID, time } from './state.mjs';

const DIGEST = /^[a-f0-9]{64}$/u;
const WRITER_OPERATION = /^[a-f0-9]{32}$/u;
const JOURNAL_MAX = 256;

export function appendWorkflowIntent(journal, { repo, from, to, operationId = null, runId }) {
    if (!OPERATION_ID.test(repo || '') || !DIGEST.test(from || '') || !DIGEST.test(to || '')
        || (operationId !== null && !WRITER_OPERATION.test(operationId)) || journal.length >= JOURNAL_MAX) {
        throw admissionError('PLOINKY_WORKFLOW_INTENT_INVALID', 'Invalid or excessive deploy intent');
    }
    return [...journal, { kind: 'deploy-intent', repo, from, to, operationId, runId, at: time() }];
}

// The caller first verifies metadata and computes a complete projected live
// digest. A partial digest is evidence only when the controller writer journal
// verified the whole live tree and the exact writer operation is in this intent.
export function classifyWorkflowDrift({ status, reservation, repo, liveDigest, verifiedPartial }) {
    if (!['content-changed', 'clean', 'legacy-copy-clean', 'legacy-copy-changed', 'unrecorded'].includes(status)
        || reservation?.kind !== 'workflow' || reservation.phase !== 'recovery-required'
        || reservation.recoverable !== true || !DIGEST.test(liveDigest || '')
        || !Array.isArray(reservation.journal)) return status;

    const intent = reservation.journal.findLast(entry => entry?.kind === 'deploy-intent' && entry.repo === repo);
    if (!intent) return status;
    const verifiedWrite = intent.operationId && intent.operationId === verifiedPartial?.operationId
        && liveDigest === verifiedPartial.digest;
    return [intent.from, intent.to].includes(liveDigest) || verifiedWrite ? 'deploy-interrupted' : status;
}
