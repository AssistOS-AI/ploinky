import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CONTROLLER_STATE_DIR, RUNNING_DIR } from '../config.js';
import {
    ADMISSION_RESERVED, BOX_MUTATION_RESERVED, CONTAINER_ID, OPERATION_ID, RESERVATION_ID,
    admissionError, carrierFor, carrierFromEnvironment, createAdmissionState, hash, newId, sameProcess,
    sameRuntime, sleep, time,
} from './admission/state.mjs';
import { addClaim, releaseClaim } from './admission/claims.mjs';
import { appendWorkflowIntent } from './admission/workflowJournal.mjs';

export { ADMISSION_RESERVED, BOX_MUTATION_RESERVED, carrierFromEnvironment };
export { classifyWorkflowDrift } from './admission/workflowJournal.mjs';

const KINDS = new Set(['agent-update', 'workflow', 'recovery']);
const PHASES = new Set(['reserved', 'acquired', 'mutating', 'settled', 'recovery-required']);
const CHILD_OPERATIONS = new Set(['workspace-start', 'agent-enable', 'dependency-preparation', 'policy-bootstrap']);
const HASH = /^[a-f0-9]{64}$/u;
const HOST_SECRET = /^[a-f0-9]{64}$/u;
const DRAIN_TIMEOUT_MS = 120_000;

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
    return { ...reservation, phase: 'recovery-required', recoveryReason: reason };
}

export function createMutationAdmission({
    dataDir = CONTROLLER_STATE_DIR,
    leasePath = path.join(RUNNING_DIR, 'workspace-start.json'),
    identify,
    ownerIsDead,
    drainTimeoutMs = DRAIN_TIMEOUT_MS,
    wait = sleep,
    workflowRole = () => process.env.PLOINKY_WORKFLOW_ROLE,
} = {}) {
    const state = createAdmissionState(dataDir, { identify, ownerIsDead });
    const { hostPath, reservationPath } = state;

    function readReservation() {
        const r = state.read(reservationPath);
        if (r && (!RESERVATION_ID.test(r.id) || !KINDS.has(r.kind) || !PHASES.has(r.phase)
            || !HASH.test(r.ownerTokenHash) || typeof r.runtime !== 'string' || !['box', 'host'].includes(r.scope)
            || (r.boxGeneration !== null && !CONTAINER_ID.test(r.boxGeneration))
            || !Array.isArray(r.instanceSet) || !Array.isArray(r.journal)
            || !['process', 'workflow', 'host'].includes(r.ownerType))) {
            throw state.invalid('The workspace mutation reservation is malformed');
        }
        return r;
    }

    function readHostMarker(r = null) {
        const m = state.read(hostPath);
        if (m && (!OPERATION_ID.test(m.markerId) || !HASH.test(m.hostTokenHash)
            || !CONTAINER_ID.test(m.boxGeneration))) throw state.invalid('The host mutation marker is malformed');
        // Reservation publication is the transfer commit point. A process
        // killed before unlinking the marker may leave both records on disk.
        return m?.markerId && m.markerId === r?.hostTransfer?.markerId ? null : m;
    }

    function removeReservation(r) {
        const marker = readHostMarker();
        if (marker?.markerId && marker.markerId === r.hostTransfer?.markerId) state.remove(hostPath);
        state.remove(reservationPath);
        state.removeToken(r.id);
    }

    function activeClaims(actor, { reap = false, currentOnly = false } = {}) {
        if (!state.hasClaims()) return [];
        const result = [];
        for (const name of fs.readdirSync(state.claimsDir)) {
            if (!name.endsWith('.json')) continue; // Exclusive staging files are never claims.
            const target = path.join(state.claimsDir, name);
            const claim = state.read(target);
            if (!claim || (currentOnly && !sameGeneration(claim, actor))) continue;
            // A different PID namespace of the same immutable container is
            // conclusive stop/start evidence for all descendants of that run.
            const endedRun = actor.scope === 'box' && actor.boxGeneration
                && claim.boxGeneration === actor.boxGeneration && claim.runtime !== actor.runtime;
            if (endedRun || (!claim.requireQuiescenceOnOwnerDeath
                && sameGeneration(claim, actor) && state.ownerIsDead(claim, actor))) {
                if (reap) state.remove(target);
            } else {
                result.push(claim);
            }
        }
        return result;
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

    function workersPresent(actor, { leaseToken, currentOnly = false } = {}) {
        const lease = activeLease(actor);
        return Boolean(lease && (!leaseToken || lease.token !== leaseToken))
            || activeClaims(actor, { currentOnly }).length > 0;
    }

    function observedReservation(actor, { mutate = false, leaseToken } = {}) {
        const r = readReservation();
        if (!r || r.phase === 'recovery-required') return r;
        let observed = r;
        if (!sameGeneration(r, actor)) {
            observed = recoveryState(r, 'box-generation-changed');
        } else if (r.ownerType === 'process' && state.ownerIsDead(reservationOwner(r), actor)) {
            const effects = r.phase === 'mutating' || r.journal.length > 0 || r.recoveryGrant;
            if (!effects && !workersPresent(actor, { leaseToken })) {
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
        return Boolean(marker && marker.boxGeneration === actor.boxGeneration && marker.hostTokenHash === hostHash(hostToken));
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
        const marker = readHostMarker(r);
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
        try {
            return state.locked(actor => assertAdmitted(actor, options), { failFast });
        } catch (error) {
            if (failFast && error.code === 'PLOINKY_ADMISSION_LOCK_TIMEOUT') {
                throw admissionError(ADMISSION_RESERVED, 'Workspace mutation admission is temporarily busy', {
                    reason: 'reserved', reservationId: null,
                });
            }
            throw error;
        }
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
        const release = () => state.locked(actor => releaseClaim(state, actor, claim));
        let result;
        try {
            result = fn();
            if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release);
        } catch (error) {
            release();
            throw error;
        }
        release();
        return result;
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

    function showReservation({ readOnly = true, workflowRunId } = {}) {
        const observe = actor => {
            const r = observedReservation(actor, { mutate: !readOnly });
            if (!r) return null;
            if (r.kind === 'workflow' && OPERATION_ID.test(workflowRunId || '')) {
                const recoverable = recoveryAllowed(r, actor, 'workflow', workflowRunId);
                return { ...(recoverable ? recoveryState(r, r.recoveryReason || 'previous-workflow-run') : r), recoverable };
            }
            return r;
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

    async function drain(r, { inspectLease, transferredMarker, recovering = false } = {}) {
        const deadline = performance.now() + drainTimeoutMs;
        let delay = 50;
        while (true) {
            // A post-publication writer must check admission before it mutates.
            // Existing writers may finish without retaining the admission lock.
            const inspected = inspectLease?.();
            const acquired = state.locked(actor => {
                const current = readReservation();
                if (current?.id !== r.id || current.ownerTokenHash !== r.ownerTokenHash
                    || !sameGeneration(current, actor) || current.phase !== 'reserved') {
                    throw admissionError(ADMISSION_RESERVED, 'Reservation changed while draining');
                }
                const lease = inspectLease ? (inspected?.active ? inspected.lock || {} : null) : activeLease(actor);
                const claims = activeClaims(actor, { reap: true, currentOnly: recovering });
                if (!lease && claims.length === 0) {
                    const ownerType = current.kind === 'workflow' ? 'workflow' : 'process';
                    const phase = recovering ? 'mutating' : 'acquired';
                    const { recoveryGrant, hostOwnerHash, ...remaining } = current;
                    state.write(reservationPath, withOwner({ ...remaining, phase, recoveryReason: null }, actor, ownerType));
                    return true;
                }
                if (performance.now() >= deadline) {
                    if (recovering) state.write(reservationPath, recoveryState(current, 'reservation-drain-timeout'));
                    else {
                        if (transferredMarker && !readHostMarker()) state.write(hostPath, transferredMarker);
                        // Preserve the marker for the still-held outer transaction on failure.
                        state.remove(reservationPath);
                        state.removeToken(current.id);
                    }
                    throw admissionError('reservation_drain_timeout', 'Timed out draining workspace mutations');
                }
                return false;
            });
            if (acquired) return carrierFor(r.id);
            await wait(Math.min(delay, Math.max(0, deadline - performance.now())));
            delay = Math.min(delay * 2, 1_000);
        }
    }

    async function acquireReservation({ kind, runId, opId, instanceSet = [], inspectLease,
        carrier = carrierFromEnvironment(),
        hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN,
    } = {}) {
        const qualifier = kind === 'workflow' ? runId : opId;
        if (!KINDS.has(kind) || !OPERATION_ID.test(qualifier || '') || !Array.isArray(instanceSet)
            || instanceSet.length > 4096 || instanceSet.some(id => typeof id !== 'string' || !id || id.length > 256)) {
            throw admissionError('PLOINKY_RESERVATION_INVALID', 'Invalid workspace mutation reservation request');
        }
        const { r, transferredMarker } = state.locked(actor => {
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
                ownerTokenHash: hash(token), phase: 'reserved', recoveryReason: null,
                instanceSet: [...new Set(instanceSet)], hostTransfer: marker ? { markerId: marker.markerId } : null,
                journal: [], createdAt: time(),
            }, actor);
            state.writeToken(next.id, token);
            state.write(reservationPath, next);
            if (marker) state.remove(hostPath);
            return { r: next, transferredMarker: marker };
        });
        return drain(r, { inspectLease, transferredMarker });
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

    function advanceReservation(phase, options = {}) {
        return ownerAction(options, r => {
            if (!(r.phase === 'acquired' && phase === 'mutating') && !(r.phase === 'mutating' && phase === 'settled')) {
                throw admissionError('PLOINKY_RESERVATION_PHASE_INVALID', `Cannot move reservation from ${r.phase} to ${phase}`);
            }
            const next = { ...r, phase };
            state.write(reservationPath, next);
            return next;
        });
    }

    function releaseReservation(options = {}) {
        return ownerAction(options, (r, actor) => {
            if (r.phase === 'mutating' || (['acquired', 'settled'].includes(r.phase) && workersPresent(actor, options))) {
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
            const r = observedReservation(actor, { mutate: false });
            if (recovery !== undefined) {
                if (!requested || !recoveryAllowed(r, actor, requested.kind, requested.id)) {
                    if (r) throw blocked(r, null, BOX_MUTATION_RESERVED);
                    throw admissionError(BOX_MUTATION_RESERVED, 'The named reservation is not recoverable');
                }
                bindHostGeneration(actor, afterQuiescence);
                const next = withOwner({
                    ...r, phase: 'recovery-required',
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
            observedReservation(actor, { mutate: true });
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
        }, { generation });
    }

    function exitHostMutation({ markerId, hostToken = process.env.PLOINKY_HOST_MUTATION_TOKEN } = {}) {
        return state.locked(actor => {
            const marker = readHostMarker(readReservation());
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
        }, { generation });
    }

    function canRecoverReservation({ kind, id, leaseToken } = {}) {
        if (!state.ready() || !parseRecovery(`${kind}:${id}`)) return false;
        const actor = state.actorFor();
        return recoveryAllowed(observedReservation(actor), actor, kind, id, leaseToken);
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
            if (!transferred && (grant?.hostTokenHash || !recoveryAllowed(r, actor, kind, id, leaseToken))) {
                if (r?.kind === 'agent-update' && kind === 'workflow') {
                    throw admissionError(BOX_MUTATION_RESERVED, `Agent update ${r.opId} requires update agent --recover ${r.opId}`);
                }
                throw admissionError(BOX_MUTATION_RESERVED, 'The named reservation is not recoverable');
            }
            const recovering = withOwner({
                ...r, kind, ...(kind === 'workflow' ? { runId } : {}),
                phase: 'reserved', recoveryGrant: { kind, id },
            }, actor);
            if (!transferred) return publishRecovery(r, recovering);
            state.write(reservationPath, recovering);
            return recovering;
        });
        return drain(next, { inspectLease, recovering: true });
    }

    return {
        assertMutationAdmitted, withMutationClaim, showReservation, requiresStartTargets, acquireReservation, advanceReservation,
        releaseReservation, markReservationRecoveryIfForeign, recordWorkflowDeployIntent,
        enterHostMutation, exitHostMutation, rebindReservation, recoverReservation, canRecoverReservation,
    };
}

export const {
    assertMutationAdmitted, withMutationClaim, showReservation, requiresStartTargets, acquireReservation, advanceReservation,
    releaseReservation, markReservationRecoveryIfForeign, recordWorkflowDeployIntent,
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
