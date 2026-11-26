import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CONTROLLER_STATE_DIR, RUNNING_DIR } from '../config.js';
import { heldWorkspaceMutationLease, workspaceLeaseOwnerIsMalformed } from './maintenanceLocks.js';
import {
    ADMISSION_RESERVED, BOX_MUTATION_RESERVED, CONTAINER_ID, OPERATION_ID, RESERVATION_ID,
    admissionError, carrierFor, carrierFromEnvironment, createAdmissionState, hash, newId, sameProcess,
    sameRuntime, sleep, time,
} from './admission/state.mjs';
import { addClaim, inspectClaims, runWithClaim } from './admission/claims.mjs';
import { appendWorkflowIntent } from './admission/workflowJournal.mjs';

export { ADMISSION_RESERVED, BOX_MUTATION_RESERVED, carrierFromEnvironment };
export { classifyWorkflowDrift } from './admission/workflowJournal.mjs';

const KINDS = new Set(['agent-update', 'workflow', 'recovery']);
const PHASES = new Set(['reserved', 'acquired', 'mutating', 'settled', 'recovery-required']);
const CHILD_OPERATIONS = new Set(['workspace-start', 'agent-enable', 'dependency-preparation', 'policy-bootstrap']);
const HASH = /^[a-f0-9]{64}$/u;
const HOST_SECRET = /^[a-f0-9]{64}$/u;
const DRAIN_TIMEOUT_MS = 120_000;
const DEFAULT_LEASE_PATH = path.join(RUNNING_DIR, 'workspace-start.json');

function validInstanceSet(instances) {
    return Array.isArray(instances) && instances.length <= 4096
        && instances.every(id => typeof id === 'string' && id && id.length <= 256);
}

function reservationOwner(r) {
    return { ...r, pid: r.ownerPid, start: r.ownerStart };
}

function sameGeneration(record, actor) {
    return sameRuntime(record, actor)
        && (!record.boxGeneration || !actor.boxGeneration || record.boxGeneration === actor.boxGeneration);
}

function blocked(reservation, marker, code = ADMISSION_RESERVED) {
    const reason = reservation?.phase === 'recovery-required' ? 'recovery-required' : reservation ? 'reserved' : 'host-mutation';
    const subject = reservation ? `${reservation.kind} reservation ${reservation.id}` : `host mutation ${marker.markerId}`;
    return admissionError(code, `Workspace mutation is blocked by ${subject} (${reason})`, {
        reason, reservationId: reservation?.id ?? null,
    });
}

function withOwner(r, actor, ownerType = 'process') {
    return {
        ...r, scope: actor.scope, runtime: actor.runtime, boxGeneration: actor.boxGeneration,
        ownerScope: actor.ownerScope, ownerType,
        ownerPid: ownerType === 'process' ? actor.pid : null,
        ownerStart: ownerType === 'process' ? actor.start : null,
    };
}

function recoveryState(reservation, reason) {
    const { hostTransferMarker, ...remaining } = reservation;
    return { ...remaining, phase: 'recovery-required', recoveryReason: reason };
}

export function createMutationAdmission({
    dataDir = CONTROLLER_STATE_DIR,
    leasePath = DEFAULT_LEASE_PATH,
    identify,
    ownerIsDead,
    drainTimeoutMs = DRAIN_TIMEOUT_MS,
    wait = sleep,
    workflowRole = () => process.env.PLOINKY_WORKFLOW_ROLE,
} = {}) {
    const state = createAdmissionState(dataDir, { identify, ownerIsDead });
    const { hostPath, reservationPath } = state;
    const useHeldLease = dataDir === CONTROLLER_STATE_DIR && leasePath === DEFAULT_LEASE_PATH;

    function readReservation() {
        const r = state.read(reservationPath);
        if (r && (!RESERVATION_ID.test(r.id) || !KINDS.has(r.kind) || !PHASES.has(r.phase)
            || !HASH.test(r.ownerTokenHash) || typeof r.runtime !== 'string' || !['box', 'host'].includes(r.scope)
            || (r.boxGeneration !== null && !CONTAINER_ID.test(r.boxGeneration))
            || !Array.isArray(r.instanceSet) || !Array.isArray(r.journal)
            || !['process', 'workflow', 'host'].includes(r.ownerType)
            || (r.hostTransferMarker && (!validHostMarker(r.hostTransferMarker)
                || r.hostTransferMarker.markerId !== r.hostTransfer?.markerId
                || r.hostTransferMarker.boxGeneration !== r.boxGeneration)))) {
            throw state.invalid('The workspace mutation reservation is malformed');
        }
        return r;
    }

    function validHostMarker(marker) {
        return OPERATION_ID.test(marker.markerId) && CONTAINER_ID.test(marker.boxGeneration)
            && (HASH.test(marker.hostTokenHash) || (marker.unverifiedTransfer === true && marker.hostTokenHash === null));
    }

    function readHostMarker(r = null) {
        const m = state.read(hostPath);
        if (m && !validHostMarker(m)) throw state.invalid('The host mutation marker is malformed');
        // Reservation publication is the transfer commit point. A process
        // killed before unlinking the marker may leave both records on disk.
        return m?.markerId && m.markerId === r?.hostTransfer?.markerId ? null : m;
    }

    function removeReservation(r, { restoreHostMarker = false } = {}) {
        const marker = readHostMarker();
        if (restoreHostMarker) {
            // Publish before removing the reservation so a crash preserves the
            // barrier and another observer can finish the rollback. An older
            // reservation saved only the marker ID. Preserve the fence until
            // the next locked host entry replaces it, without granting a token.
            if (!marker && r.hostTransfer?.markerId) {
                state.write(hostPath, r.hostTransferMarker ?? {
                    markerId: r.hostTransfer.markerId, boxGeneration: r.boxGeneration,
                    createdAt: r.createdAt, hostTokenHash: null, unverifiedTransfer: true,
                });
            }
        } else if (marker?.markerId && marker.markerId === r.hostTransfer?.markerId) {
            state.remove(hostPath);
        }
        if (r.phase === 'reserved') state.removeToken(r.id);
        state.remove(reservationPath);
        if (r.phase !== 'reserved') state.removeToken(r.id);
    }

    function activeLease(actor) {
        // This read never retires even a proven-dead lease. The lease's own
        // inspector owns its stale removal and its worker quiescence rules.
        let fd;
        try {
            fd = fs.openSync(leasePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.size > 65_536) return { uncertain: true };
            const lease = JSON.parse(fs.readFileSync(fd, 'utf8'));
            if (workspaceLeaseOwnerIsMalformed(lease)) return { uncertain: true };
            const owner = {
                scope: actor.scope, runtime: actor.runtime, pid: lease.ownerPid,
                ownerScope: lease.ownerIdentity?.scope, start: lease.ownerIdentity?.startIdentity,
            };
            return !lease.recoveryRequired && !lease.requireQuiescenceOnOwnerDeath && state.ownerIsDead(owner, actor)
                ? null : lease;
        } catch (error) {
            if (error?.code === 'ENOENT') return null;
            return { uncertain: true };
        } finally {
            if (fd !== undefined) fs.closeSync(fd);
        }
    }

    function bindHostGeneration(actor, afterQuiescence) {
        state.bindGeneration(actor, prior => {
            if (!state.hasClaims()) return false;
            for (const name of fs.readdirSync(state.claimsDir)) {
                if (!name.endsWith('.json')) continue;
                const target = path.join(state.claimsDir, name);
                const claim = state.read(target);
                if (claim?.scope === 'box' && claim.boxGeneration === prior.boxGeneration && claim.runtime === prior.runtime) {
                    // A host can die after starting the new Box, before it can
                    // deliver its quiescence proof. Preserve the old binding
                    // across that unattested entry until the next full gate.
                    if (!afterQuiescence) return true;
                    state.remove(target);
                }
            }
            return false;
        });
    }

    function foreignLease(lease, actor, { leaseToken, excludeHeld = false, provisional = false } = {}) {
        if (!lease) return false;
        if (lease.recoveryRequired || lease.ownerPid !== actor.pid || !lease.token || !lease.ownerIdentity) return true;
        const { scope, startIdentity } = lease.ownerIdentity;
        if (typeof scope !== 'string' || typeof startIdentity !== 'string') return true;
        const held = useHeldLease && excludeHeld ? heldWorkspaceMutationLease() : null;
        if (held?.token === lease.token && held.ownerIdentity.scope === scope
            && held.ownerIdentity.startIdentity === startIdentity) return false;
        if (!leaseToken || lease.token !== leaseToken) return true;
        const observedStart = actor.start?.startsWith('local:') ? '' : actor.start;
        if ((actor.ownerScope && scope && actor.ownerScope !== scope)
            || (observedStart && startIdentity && observedStart !== startIdentity)) return true;
        // The lease just published by this process carries its unique token
        // even on hosts where birth identity cannot be queried.
        return !(provisional || (scope && actor.ownerScope && startIdentity && observedStart));
    }

    function workersPresent(actor, { leaseToken, currentOnly = false, excludeHeld = false, provisional = false } = {}) {
        const lease = activeLease(actor);
        return foreignLease(lease, actor, { leaseToken, excludeHeld, provisional })
            || inspectClaims(state, actor, { currentOnly, excludeHeld }).length > 0;
    }

    function observedReservation(actor, { mutate = false, leaseToken, afterQuiescence = false } = {}) {
        const r = readReservation();
        if (!r || r.phase === 'recovery-required') return r;
        const same = sameGeneration(r, actor);
        const deadOwner = same && r.ownerType === 'process' && state.ownerIsDead(reservationOwner(r), actor);
        const effects = r.phase === 'mutating' || r.journal.length > 0 || r.recoveryGrant;
        if (r.phase === 'reserved' && r.ownerType === 'process' && !effects) {
            const endedRun = !same && state.provesEndedBoxRun(r, actor, { afterQuiescence });
            if (deadOwner || endedRun) {
                const restoreHostMarker = same || r.boxGeneration === actor.boxGeneration;
                if (mutate) removeReservation(r, { restoreHostMarker });
                return null;
            }
            // Keep the unpublished work fenced until host entry proves the
            // previous run ended. An early observer cannot establish that proof.
            return r;
        }
        let observed = r;
        if (!same) {
            observed = recoveryState(r, 'box-generation-changed');
        } else if (deadOwner) {
            if (!effects && !workersPresent(actor, { leaseToken, provisional: leaseToken !== undefined })) {
                if (mutate) removeReservation(r);
                return null;
            }
            observed = recoveryState(r, effects ? 'owner-died' : 'worker-still-active');
        }
        if (mutate && observed !== r) state.write(reservationPath, observed);
        return observed;
    }

    function hasCarrier(r, carrier) {
        if (!r || carrier?.reservationId !== r.id || carrier.tokenFile !== carrierFor(r.id).tokenFile) return false;
        const token = state.readToken(r.id);
        return token?.length === 32 && hash(token) === r.ownerTokenHash;
    }

    function hostHash(hostToken) {
        return typeof hostToken === 'string' && HOST_SECRET.test(hostToken) ? hash(hostToken) : null;
    }

    function hasHostMarker(marker, actor, hostToken) {
        return Boolean(marker?.hostTokenHash && marker.boxGeneration === actor.boxGeneration && marker.hostTokenHash === hostHash(hostToken));
    }

    function hasScopedOwner(r, actor, carrier, hostToken) {
        if (!sameGeneration(r, actor)) return false;
        if (r.ownerType === 'process' && sameProcess(reservationOwner(r), actor)) {
            return carrier === null || hasCarrier(r, carrier);
        }
        if (!hasCarrier(r, carrier)) return false;
        return r.ownerType === 'workflow' || (r.ownerType === 'host' && r.hostOwnerHash === hostHash(hostToken));
    }

    function childAdmitted(r, options) {
        const { operation, instance, instances } = options;
        const childOperation = CHILD_OPERATIONS.has(operation) || operation?.startsWith('cloudflare-publication:')
            || operation?.startsWith('no-wait-');
        if (!childOperation) return false;
        if (r.kind !== 'agent-update') return true;
        const targets = instances ?? (instance ? [instance] : []);
        if (!Array.isArray(targets)) return false;
        if (!targets.length && (['agent-enable', 'workspace-start', 'dependency-preparation'].includes(operation)
            || operation?.startsWith('no-wait-'))) return false;
        return targets.every(id => r.instanceSet.includes(id));
    }

    function assertAdmitted(actor, options) {
        const {
            callerClass, carrier = carrierFromEnvironment(), hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN,
            leaseToken,
        } = options;
        const r = observedReservation(actor, { mutate: true, leaseToken });
        const marker = callerClass === 'watchdog' ? null : readHostMarker(r);
        if (!r && !marker) {
            if (carrier === null) return null;
            throw admissionError(ADMISSION_RESERVED, 'The presented workspace reservation is no longer active', {
                reason: 'reserved', reservationId: null,
            });
        }
        const eligible = callerClass !== 'router-request' && callerClass !== 'watchdog';
        if (eligible && r && ['acquired', 'mutating', 'settled'].includes(r.phase) && sameGeneration(r, actor)) {
            if (hasScopedOwner(r, actor, carrier, hostToken)
                || (hasCarrier(r, carrier) && childAdmitted(r, options))) return r.id;
        }
        if (eligible && !r && hasHostMarker(marker, actor, hostToken)) return null;
        throw blocked(r, marker);
    }

    function assertMutationAdmitted(options = {}) {
        const failFast = options.callerClass === 'router-request' || options.callerClass === 'watchdog';
        return state.locked(actor => assertAdmitted(actor, options), { failFast, retry: options.callerClass !== 'watchdog' });
    }

    /**
     * Writers without a workspace lease wrap their entire operation in a claim.
     * For example, return withMutationClaim({ operation: 'editable-repo-write' },
     * () => publishAndVerify()). Acquire before the first write and return the
     * promise covering publication, verification and any cleanup. Reservations
     * drain this claim before entering the acquired phase. Synchronous writers
     * keep their usual synchronous return value and exceptions.
     *
     * The owner may supply the { reservationId, tokenFile } returned by
     * acquireReservation as options.carrier. Separate CLI steps inherit the
     * equivalent PLOINKY_RESERVATION_ID and PLOINKY_RESERVATION_TOKEN_FILE.
     * Request handlers must pass callerClass: 'router-request' explicitly.
     */
    function withMutationClaim(options, fn) {
        if (typeof fn !== 'function') throw new TypeError('A workspace mutation claim requires a callback');
        const claim = state.locked(actor => {
            const reservationId = assertAdmitted(actor, options);
            return addClaim(state, actor, reservationId, options);
        }, { failFast: options.callerClass === 'router-request' });
        return runWithClaim(state, claim, fn);
    }

    // Keep cleanup decisions and publication under the same lock as admission.
    // The callback gets only the protected operation ID, never its capability.
    function withAgentUpdateRetentionLock(fn, { failFast = false, requireQuiescent = false } = {}) {
        return state.locked(actor => {
            const reservation = readReservation();
            if (reservation?.kind === 'agent-update' && !RESERVATION_ID.test(reservation.opId || '')) {
                throw state.invalid('Invalid agent update operation ID in reservation');
            }
            if (!requireQuiescent || !workersPresent(actor, { excludeHeld: true })) {
                return fn(reservation?.opId ?? null);
            }
        }, { failFast });
    }

    function recoveryAllowed(r, actor, kind, id, leaseToken) {
        if (!r || r.scope !== actor.scope) return false;
        const same = sameGeneration(r, actor);
        if (!same && (actor.scope !== 'box' || !actor.boxGeneration)) return false;
        if (same && r.ownerType === 'process' && !state.ownerIsDead(reservationOwner(r), actor)) return false;
        if (workersPresent(actor, { leaseToken, currentOnly: !same })) return false;
        if (kind === 'workflow') return workflowRole() === 'full-deploy' && r.kind === kind && r.runId !== id;
        if (r.phase !== 'recovery-required') return false;
        if (kind === 'agent-update') return r.kind === kind && r.opId === id;
        return kind === 'recovery' && r.kind !== 'workflow' && (r.id === id || r.recoveryOriginId === id);
    }

    function showReservation({ readOnly = true, workflowRunId, includeClaims = false } = {}) {
        const observe = actor => {
            const r = observedReservation(actor, { mutate: !readOnly });
            const claims = includeClaims ? inspectClaims(state, actor) : [];
            if (!r) return claims.length ? { claims } : null;
            const { hostTransferMarker, ...visible } = r;
            if (includeClaims) visible.claims = claims;
            if (r.kind === 'workflow' && OPERATION_ID.test(workflowRunId || '')) {
                const recoverable = recoveryAllowed(r, actor, 'workflow', workflowRunId);
                return { ...(recoverable ? recoveryState(visible, r.recoveryReason || 'previous-workflow-run') : visible), recoverable };
            }
            return visible;
        };
        if (!readOnly) return state.locked(observe);
        return state.ready() ? observe(state.actorFor()) : null;
    }

    function requiresStartTargets() {
        const carrier = carrierFromEnvironment();
        if (!carrier || !state.ready()) return false;
        const actor = state.actorFor();
        const r = readReservation();
        return r?.kind === 'agent-update' && !hasScopedOwner(r, actor, carrier, process.env.PLOINKY_HOST_MUTATION_TOKEN);
    }

    async function drain(r, { inspectLease, leaseToken, recovering = false } = {}) {
        const deadline = performance.now() + drainTimeoutMs;
        let delay = 50;
        function ownsDrain(current, actor) {
            return current?.id === r.id && current.ownerTokenHash === r.ownerTokenHash
                && current.phase === 'reserved' && sameGeneration(current, actor)
                && sameProcess(reservationOwner(current), actor);
        }
        try {
            while (true) {
                // Allow the lease's own inspector to retire stale leases, then
                // check the actual file again under admission before proceeding.
                const inspected = inspectLease?.();
                const acquired = state.locked(actor => {
                    const current = readReservation();
                    if (!ownsDrain(current, actor)) {
                        throw admissionError(ADMISSION_RESERVED, 'Reservation changed while draining');
                    }
                    const lease = activeLease(actor);
                    const retainedLease = lease && inspected?.recoveryRequired && inspected.lock?.token === lease.token;
                    const claims = inspectClaims(state, actor, { reap: true, currentOnly: recovering, excludeHeld: true });
                    const retainedClaims = claims.filter(claim => claim.recoveryRequired);
                    if (retainedClaims.length) {
                        const summary = retainedClaims.map(claim => `${claim.filePath} (${claim.operations.join(', ')})`);
                        const recovery = actor.scope === 'box'
                            ? 'Stop and start the exact Box from its host workspace to attest --after-quiescence.'
                            : 'Prove that the host workers and their descendants have stopped before retiring these claims.';
                        throw admissionError('PLOINKY_WORKSPACE_MUTATION_RECOVERY_REQUIRED',
                            `Workspace mutation claims require recovery: ${summary.join(', ')}. ${recovery}`, { claims: retainedClaims });
                    }
                    if (!retainedLease && !foreignLease(lease, actor, { leaseToken, excludeHeld: true }) && claims.length === 0) {
                        const ownerType = current.kind === 'workflow' ? 'workflow' : 'process';
                        const phase = recovering ? 'mutating' : 'acquired';
                        const { recoveryGrant, hostOwnerHash, hostTransferMarker, ...remaining } = current;
                        state.write(reservationPath, withOwner({ ...remaining, phase, recoveryReason: null }, actor, ownerType));
                        return true;
                    }
                    if (performance.now() >= deadline) {
                        throw admissionError('reservation_drain_timeout', 'Timed out draining workspace mutations');
                    }
                    return false;
                });
                if (acquired) return carrierFor(r.id);
                await wait(Math.min(delay, Math.max(0, deadline - performance.now())));
                delay = Math.min(delay * 2, 1_000);
            }
        } catch (error) {
            state.locked(actor => {
                const current = readReservation();
                if (!ownsDrain(current, actor)) return;
                if (!recovering) removeReservation(current, { restoreHostMarker: true });
                else {
                    const reason = error.code === 'reservation_drain_timeout' ? 'reservation-drain-timeout' : 'reservation-drain-failed';
                    state.write(reservationPath, recoveryState(current, reason));
                }
            });
            throw error;
        }
    }

    async function acquireReservation({ kind, runId, opId, instanceSet = [], inspectLease, leaseToken, callerClass,
        carrier = carrierFromEnvironment(),
        hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN,
    } = {}) {
        const qualifier = kind === 'workflow' ? runId : opId;
        if (!KINDS.has(kind) || !OPERATION_ID.test(qualifier || '') || !validInstanceSet(instanceSet)) {
            throw admissionError('PLOINKY_RESERVATION_INVALID', 'Invalid workspace mutation reservation request');
        }
        const r = state.locked(actor => {
            if (actor.scope === 'box' && !actor.boxGeneration) {
                throw admissionError(BOX_MUTATION_RESERVED, 'Reservation acquisition requires a bound Box generation');
            }
            const current = observedReservation(actor, { mutate: true });
            if (current) throw blocked(current);
            if (carrier !== null) {
                throw admissionError(ADMISSION_RESERVED, 'The presented workspace reservation is no longer active', {
                    reason: 'reserved', reservationId: null,
                });
            }
            const marker = readHostMarker();
            if (marker && !hasHostMarker(marker, actor, hostToken)) throw blocked(null, marker, 'PLOINKY_HOST_MUTATION_ACTIVE');
            const token = randomBytes(32);
            const next = withOwner({
                id: newId(), kind, ...(kind === 'workflow' ? { runId } : { opId }),
                ...(kind === 'agent-update' ? { agentUpdateJournalWritten: false } : {}),
                ownerTokenHash: hash(token), phase: 'reserved', recoveryReason: null,
                instanceSet: [...new Set(instanceSet)], hostTransfer: marker ? { markerId: marker.markerId } : null,
                ...(marker ? { hostTransferMarker: marker, agentUpdateHostHash: kind === 'agent-update' ? marker.hostTokenHash : undefined } : {}),
                journal: [], createdAt: time(),
            }, actor);
            state.writeToken(next.id, token);
            state.write(reservationPath, next);
            if (marker) state.remove(hostPath);
            return next;
        }, { failFast: callerClass === 'router-request' });
        return drain(r, { inspectLease, leaseToken });
    }

    function ownerAction(options, action) {
        const { carrier = carrierFromEnvironment(), hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN } = options;
        return state.locked(actor => {
            const r = observedReservation(actor, { mutate: true });
            if (!r || !hasScopedOwner(r, actor, carrier, hostToken)) {
                throw admissionError(ADMISSION_RESERVED, 'The live reservation owner is required', { reservationId: r?.id });
            }
            return action(r, actor);
        });
    }

    function agentUpdateHostAuthority({ opId, carrier = carrierFromEnvironment(), hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN,
        handoff = false, finalizing = false } = {}) {
        return ownerAction({ carrier, hostToken }, (r, actor) => {
            if (r.kind !== 'agent-update' || r.opId !== opId || !hasCarrier(r, carrier)
                || !r.agentUpdateHostHash || r.agentUpdateHostHash !== hostHash(hostToken)) {
                throw admissionError(BOX_MUTATION_RESERVED, 'Agent update host transfer does not match');
            }
            if ((handoff || finalizing) && r.phase !== 'mutating') throw blocked(r);
            if (finalizing && (!r.hostContinuation || r.ownerType !== 'host')) throw blocked(r);
            if (handoff) {
                state.write(reservationPath, withOwner({ ...r, hostContinuation: true,
                    hostOwnerHash: r.agentUpdateHostHash }, actor, 'host'));
            }
            return carrier;
        });
    }

    function advanceReservation(phase, options = {}) {
        return ownerAction(options, r => {
            if (!(r.phase === 'acquired' && phase === 'mutating') && !(r.phase === 'mutating' && phase === 'settled')) {
                throw admissionError('PLOINKY_RESERVATION_PHASE_INVALID', `Cannot move reservation from ${r.phase} to ${phase}`);
            }
            const next = { ...r, phase };
            if (options.hostSettlementRequired) {
                if (phase !== 'mutating' || r.kind !== 'agent-update' || !r.agentUpdateHostHash
                    || r.agentUpdateHostHash !== hostHash(options.hostToken ?? process.env.PLOINKY_HOST_MUTATION_TOKEN)) {
                    throw blocked(r, null, BOX_MUTATION_RESERVED);
                }
                next.hostSettlementRequired = true;
            }
            // The exact consumer set is known only after planning under the reservation.
            if (options.instanceSet !== undefined) {
                if (phase !== 'mutating' || r.kind !== 'agent-update' || !validInstanceSet(options.instanceSet)) {
                    throw admissionError('PLOINKY_RESERVATION_INVALID', 'Invalid update instance set');
                }
                next.instanceSet = [...new Set(options.instanceSet)];
                // The runner persists its journal before granting the first live mutation.
                if (options.journalWritten === true) next.agentUpdateJournalWritten = true;
            }
            state.write(reservationPath, next);
            return next;
        });
    }

    function releaseReservation(options = {}) {
        return ownerAction(options, (r, actor) => {
            if (r.phase === 'mutating' || (['acquired', 'settled'].includes(r.phase)
                && workersPresent(actor, { leaseToken: options.leaseToken, excludeHeld: true }))) {
                const next = recoveryState(r, r.phase === 'mutating' ? 'unsettled-release' : 'worker-still-active');
                state.write(reservationPath, next);
                return { released: false, phase: next.phase };
            }
            if (!['acquired', 'settled'].includes(r.phase)) return { released: false, phase: r.phase };
            removeReservation(r);
            return { released: true, phase: r.phase };
        });
    }

    function markReservationRecoveryIfForeign({ reason = 'stop', carrier = carrierFromEnvironment() } = {}) {
        return state.locked(actor => {
            const r = observedReservation(actor, { mutate: true });
            if (!r || r.phase === 'recovery-required' || (sameGeneration(r, actor) && hasCarrier(r, carrier))) {
                return { marked: false };
            }
            if (!/^[a-z][a-z0-9-]{0,63}$/u.test(reason)) throw state.invalid('Invalid reservation recovery reason');
            state.write(reservationPath, recoveryState(r, reason));
            return { marked: true, reservationId: r.id };
        });
    }

    function recordWorkflowDeployIntent({ repo, from, to, operationId, ...options } = {}) {
        return ownerAction(options, r => {
            if (r.kind !== 'workflow' || r.phase !== 'mutating') {
                throw admissionError('PLOINKY_RESERVATION_PHASE_INVALID', 'Deploy intents require a mutating workflow reservation');
            }
            const journal = appendWorkflowIntent(r.journal, { repo, from, to, operationId, runId: r.runId });
            state.write(reservationPath, { ...r, journal });
            return journal.at(-1);
        });
    }

    function parseRecovery(recovery) {
        if (typeof recovery !== 'string') return null;
        const [kind, id, extra] = recovery.split(':');
        if (extra !== undefined || !KINDS.has(kind) || !OPERATION_ID.test(id || '')
            || (kind === 'recovery' && !RESERVATION_ID.test(id))) return null;
        return { kind, id };
    }

    // The carrier names a file: replacing its bytes in place would hand the
    // successor's authority to every process still holding the old pathname.
    // Publish the new identity first, then unlink the now-inert old token.
    function publishRecovery(previous, next) {
        const token = randomBytes(32);
        const rotated = { ...next, id: newId(), ownerTokenHash: hash(token), recoveryOriginId: previous.recoveryOriginId || previous.id };
        state.writeToken(rotated.id, token);
        state.write(reservationPath, rotated);
        state.removeToken(previous.id);
        return rotated;
    }

    function enterHostMutation({ markerId, generation, recovery, afterQuiescence = false, carrier = carrierFromEnvironment(),
        hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN,
    } = {}) {
        const hostTokenHash = hostHash(hostToken);
        if (!hostTokenHash || !OPERATION_ID.test(markerId || '') || !CONTAINER_ID.test(generation || '')) {
            throw admissionError(BOX_MUTATION_RESERVED, 'Host mutation requires a marker, capability, and exact Box generation');
        }
        const requested = parseRecovery(recovery);
        return state.locked(actor => {
            let r = observedReservation(actor, { mutate: false, afterQuiescence });
            if (recovery !== undefined && r?.hostContinuation && r.ownerType === 'host' && r.phase === 'mutating'
                && r.hostOwnerHash !== hostTokenHash) {
                // A new host-enter holds the exclusive physical workspace lock. Its
                // typed recovery can take over a host that died before host-exit.
                r = recoveryState(r, 'host-finalization-interrupted');
            }
            if (recovery !== undefined) {
                if (!requested || !recoveryAllowed(r, actor, requested.kind, requested.id)) {
                    if (r) throw blocked(r, null, BOX_MUTATION_RESERVED);
                    throw admissionError(BOX_MUTATION_RESERVED, 'The named reservation is not recoverable');
                }
                const writerRunEnded = r.legacyWriterRunEnded || state.provesEndedBoxRun(r, actor, { afterQuiescence });
                bindHostGeneration(actor, afterQuiescence);
                const next = withOwner({
                    ...r, ...(writerRunEnded && r.kind === 'agent-update' ? { legacyWriterRunEnded: true } : {}),
                    phase: 'recovery-required',
                    recoveryGrant: { ...requested, hostTokenHash }, hostOwnerHash: hostTokenHash,
                }, actor, 'host');
                return { status: 'recovery', ...carrierFor(publishRecovery(r, next).id) };
            }
            if (r) {
                if (!sameGeneration(r, actor) || !['acquired', 'mutating', 'settled'].includes(r.phase)
                    || !hasCarrier(r, carrier)) throw blocked(r, null, BOX_MUTATION_RESERVED);
                bindHostGeneration(actor, afterQuiescence);
                if (r.boxGeneration !== actor.boxGeneration || r.ownerType === 'host') {
                    const bound = { ...r, boxGeneration: actor.boxGeneration };
                    if (r.ownerType === 'host') bound.hostOwnerHash = hostTokenHash;
                    state.write(reservationPath, bound);
                }
                return { status: 'owner', ...carrierFor(r.id) };
            }
            // Read-only inspection can see a pre-mutation dead owner as gone.
            // Remove its persisted record under this same lock before writing a marker.
            if (carrier !== null) {
                throw admissionError(BOX_MUTATION_RESERVED, 'The presented reservation has ended', { reason: 'expired-carrier' });
            }
            observedReservation(actor, { mutate: true, afterQuiescence });
            bindHostGeneration(actor, afterQuiescence);
            const previous = readHostMarker();
            if (previous?.markerId !== markerId || !hasHostMarker(previous, actor, hostToken)) {
                if (previous) {
                    const target = path.join(dataDir, 'admission-host-journal.json');
                    const entries = state.read(target)?.entries ?? [];
                    const event = { kind: 'host-marker-replaced', previousMarkerId: previous.markerId, markerId, at: time() };
                    if (!Array.isArray(entries)) throw state.invalid('The host mutation journal is malformed');
                    state.write(target, { entries: [...entries.slice(-255), event] });
                }
                state.write(hostPath, { markerId, hostTokenHash, boxGeneration: actor.boxGeneration, createdAt: time() });
            }
            return { status: 'marker', markerId };
        }, { generation, afterQuiescence });
    }

    function exitHostMutation({ markerId, hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN } = {}) {
        return state.locked(actor => {
            const r = readReservation();
            if (r?.hostContinuation && r.ownerType === 'host' && r.phase === 'mutating'
                && r.hostOwnerHash === hostHash(hostToken)) {
                state.write(reservationPath, recoveryState(r, 'host-finalization-interrupted'));
            }
            const transferred = r?.phase === 'reserved' ? r.hostTransferMarker : null;
            if (transferred?.markerId === markerId && hasHostMarker(transferred, actor, hostToken)) {
                const previous = readHostMarker();
                if (previous?.markerId === markerId && hasHostMarker(previous, actor, hostToken)) state.remove(hostPath);
                const { hostTransferMarker, ...remaining } = r;
                state.write(reservationPath, { ...remaining, hostTransfer: null });
                return { removed: false };
            }
            const marker = readHostMarker(r);
            if (marker?.markerId !== markerId || !hasHostMarker(marker, actor, hostToken)) return { removed: false };
            return { removed: state.remove(hostPath) };
        });
    }

    function rebindReservation({ generation, afterQuiescence = false, carrier = carrierFromEnvironment(),
        hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN,
    } = {}) {
        const hostTokenHash = hostHash(hostToken);
        if (!hostTokenHash || !CONTAINER_ID.test(generation || '')) {
            throw admissionError(BOX_MUTATION_RESERVED, 'Reservation rebind requires the host capability and exact Box generation');
        }
        return state.locked(actor => {
            const r = readReservation();
            if (!r) throw admissionError(BOX_MUTATION_RESERVED, 'No reservation to rebind', { reason: 'reservation-ended' });
            if (r.scope !== 'box' || !hasCarrier(r, carrier)) {
                throw admissionError(BOX_MUTATION_RESERVED, 'Reservation rebind requires the exact owner carrier');
            }
            const transferredRecovery = r.recoveryGrant?.hostTokenHash === hostTokenHash;
            if (!['acquired', 'mutating', 'settled'].includes(r.phase) && !transferredRecovery) {
                throw blocked(r, null, BOX_MUTATION_RESERVED);
            }
            bindHostGeneration(actor, afterQuiescence);
            if (!sameGeneration(r, actor) || r.boxGeneration !== actor.boxGeneration) {
                const ownerType = r.kind === 'workflow' && !transferredRecovery ? 'workflow' : 'host';
                state.write(reservationPath, withOwner({ ...r, hostOwnerHash: hostTokenHash }, actor, ownerType));
            }
            return carrierFor(r.id);
        }, { generation, afterQuiescence });
    }

    function canRecoverReservation({ kind, id, leaseToken } = {}) {
        if (!state.ready() || !parseRecovery(`${kind}:${id}`)) return false;
        const actor = state.actorFor();
        const r = observedReservation(actor);
        // Inspection precedes the physical host's typed transfer. Only the
        // mutating recovery call consumes that grant and acquires ownership.
        const inspected = r?.hostContinuation && r.ownerType === 'host' && r.phase === 'mutating'
            ? recoveryState(r, 'host-finalization-interrupted') : r;
        return recoveryAllowed(inspected, actor, kind, id, leaseToken);
    }

    async function recoverReservation({ kind, runId, opId, reservationId, inspectLease, leaseToken,
        carrier = carrierFromEnvironment(), hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN,
    } = {}) {
        const id = kind === 'workflow' ? runId : (kind === 'agent-update' ? opId : reservationId);
        if (!parseRecovery(`${kind}:${id}`) || !id) {
            throw admissionError(BOX_MUTATION_RESERVED, 'Workspace recovery requires the exact kind and identifier');
        }
        const next = state.locked(actor => {
            const r = observedReservation(actor);
            const grant = r?.recoveryGrant;
            if (kind === 'workflow' && workflowRole() !== 'full-deploy') {
                throw admissionError(BOX_MUTATION_RESERVED, 'Workflow recovery requires the serialized full deployment');
            }
            const transferred = grant && grant.kind === kind && grant.id === id && grant.hostTokenHash === hostHash(hostToken)
                && sameGeneration(r, actor) && hasCarrier(r, carrier);
            if (!transferred && r?.hostSettlementRequired) {
                throw admissionError(BOX_MUTATION_RESERVED, 'This whole update requires typed recovery from its host');
            }
            if (!transferred && (grant?.hostTokenHash || !recoveryAllowed(r, actor, kind, id, leaseToken))) {
                if (r?.kind === 'agent-update' && kind === 'workflow') {
                    throw admissionError(BOX_MUTATION_RESERVED, `Agent update ${r.opId} requires update agent --recover ${r.opId}`);
                }
                throw admissionError(BOX_MUTATION_RESERVED, 'The named reservation is not recoverable');
            }
            const writerRunEnded = r.legacyWriterRunEnded || state.provesEndedBoxRun(r, actor);
            const recovering = withOwner({
                ...r, ...(writerRunEnded && kind === 'agent-update' ? { legacyWriterRunEnded: true } : {}), kind, ...(kind === 'workflow' ? { runId } : {}),
                phase: 'reserved', recoveryGrant: { kind, id }, hostContinuation: false,
                agentUpdateHostHash: transferred ? hostHash(hostToken) : undefined,
            }, actor);
            if (!transferred) return publishRecovery(r, recovering);
            state.write(reservationPath, recovering);
            return recovering;
        });
        return drain(next, { inspectLease, leaseToken, recovering: true });
    }

    return {
        assertMutationAdmitted, withMutationClaim, showReservation, requiresStartTargets, acquireReservation, agentUpdateHostAuthority, advanceReservation,
        releaseReservation, markReservationRecoveryIfForeign, recordWorkflowDeployIntent, withAgentUpdateRetentionLock,
        enterHostMutation, exitHostMutation, rebindReservation, recoverReservation, canRecoverReservation,
    };
}

export const {
    assertMutationAdmitted, withMutationClaim, showReservation, requiresStartTargets, acquireReservation, agentUpdateHostAuthority, advanceReservation,
    releaseReservation, markReservationRecoveryIfForeign, recordWorkflowDeployIntent, withAgentUpdateRetentionLock,
    enterHostMutation, exitHostMutation, rebindReservation, recoverReservation, canRecoverReservation,
} = createMutationAdmission();

export function withStorePreparationClaim(store, fn) {
    if (!path.isAbsolute(store?.workspaceRoot || '')) throw new TypeError('Store preparation requires its workspace root');
    const root = store.workspaceRoot;
    const admission = createMutationAdmission({
        dataDir: path.join(root, '.ploinky', 'data'),
        leasePath: path.join(root, '.ploinky', 'running', 'workspace-start.json'),
    });
    return admission.withMutationClaim({ operation: 'store-preparation', requireQuiescenceOnOwnerDeath: true }, fn);
}
