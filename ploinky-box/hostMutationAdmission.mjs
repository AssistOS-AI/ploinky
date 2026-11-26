import { createHash, randomBytes } from 'node:crypto';

import { boxWorkspaceExecOptions } from './contract/workspace-root.mjs';
import { PloinkyBoxError } from './errors.mjs';
import { buildEngineProcessEnvironment } from './process.mjs';

export const HOST_MUTATION_TOKEN_ENV = 'PLOINKY_HOST_MUTATION_TOKEN';
const RESERVATION_ID_ENV = 'PLOINKY_RESERVATION_ID';
const RESERVATION_TOKEN_FILE_ENV = 'PLOINKY_RESERVATION_TOKEN_FILE';
const WORKFLOW_ROLE_ENV = 'PLOINKY_WORKFLOW_ROLE';
const RESERVED = 'PLOINKY_BOX_MUTATION_RESERVED';
const ADMISSION_TIMEOUT_MS = 10_000;
const DEFAULT_RESERVATION_WAIT_MS = 10 * 60_000;
const MAX_RESERVATION_WAIT_MS = 15 * 60_000;

export function reservationCarrier(env) {
    const id = env?.[RESERVATION_ID_ENV];
    const tokenFile = env?.[RESERVATION_TOKEN_FILE_ENV];
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)
        || tokenFile !== `.ploinky/data/reservations/${id}/token`) return {};
    return { [RESERVATION_ID_ENV]: id, [RESERVATION_TOKEN_FILE_ENV]: tokenFile };
}

export function workflowReservationRole(env) {
    return env?.[WORKFLOW_ROLE_ENV] === 'full-deploy' ? { [WORKFLOW_ROLE_ENV]: 'full-deploy' } : {};
}

export function mutationExecEnvironment(admissionEnv, engineEnv = buildEngineProcessEnvironment()) {
    const token = admissionEnv?.[HOST_MUTATION_TOKEN_ENV];
    // Podman copies this named variable from its client environment. The
    // host capability never appears in process arguments or command errors.
    return token ? { ...engineEnv, [HOST_MUTATION_TOKEN_ENV]: token } : engineEnv;
}

export function mutationExecArgs(admissionEnv) {
    const args = Object.entries(reservationCarrier(admissionEnv)).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
    if (admissionEnv?.[HOST_MUTATION_TOKEN_ENV]) args.push('--env', HOST_MUTATION_TOKEN_ENV);
    if (admissionEnv?.[WORKFLOW_ROLE_ENV] === 'full-deploy') args.push('--env', `${WORKFLOW_ROLE_ENV}=full-deploy`);
    return args;
}

function runReservation(engine, id, queryReservation, workspaceRoot, argv, admissionEnv, engineEnv) {
    if (!/^[a-f0-9]{64}$/.test(id || '')) {
        throw new PloinkyBoxError(`${RESERVED}: Reservation admission requires the exact immutable Box ID`, { code: RESERVED });
    }
    const token = admissionEnv?.[HOST_MUTATION_TOKEN_ENV];
    return queryReservation(engine.name, [
        'container', 'exec',
        ...mutationExecArgs(admissionEnv),
        '--user', 'podman',
        ...boxWorkspaceExecOptions(workspaceRoot),
        id, '/opt/ploinky/bin/ploinky-local', 'reservation', ...argv,
    ], {
        timeoutMs: ADMISSION_TIMEOUT_MS,
        ...(token ? { env: mutationExecEnvironment(admissionEnv, engineEnv) } : {}),
    });
}

function parseRecord(body) {
    try { return JSON.parse(body); } catch { return null; }
}

function carrierFromReply(result) {
    return reservationCarrier({
        [RESERVATION_ID_ENV]: result?.reservationId,
        [RESERVATION_TOKEN_FILE_ENV]: result?.tokenFile,
    });
}

function parseAdmission(body, markerId) {
    const result = parseRecord(body);
    if (result?.status === 'marker' && result.markerId === markerId) return { carrier: {}, marker: true };
    if (result?.status !== 'owner' && result?.status !== 'recovery') return null;
    const carrier = carrierFromReply(result);
    return carrier[RESERVATION_ID_ENV] ? { carrier, marker: false, recovery: result.status === 'recovery' } : null;
}

function reservationRefusal(result) {
    const refused = result?.ok === false && parseRecord(result.stdout);
    if (refused?.error !== RESERVED
        || !['reserved', 'recovery-required', 'expired-carrier', 'reservation-ended'].includes(refused.reason)) return {};
    const id = refused.reservationId;
    if (typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) return { reason: refused.reason, reservationId: id };
    if (id === null && ['expired-carrier', 'reservation-ended'].includes(refused.reason)) {
        return { reason: refused.reason, reservationId: null };
    }
    return {};
}

function admissionFailure(action, refusal) {
    const error = new PloinkyBoxError(`${RESERVED}: The Box did not admit the ${action}.`, { code: RESERVED });
    return Object.assign(error, refusal);
}

function fallbackEngineEnvironment(env) {
    const configured = buildEngineProcessEnvironment(env);
    return Object.keys(configured).length ? configured : buildEngineProcessEnvironment();
}

// This state is scoped to one held host workspace lock. Only the in-Box core
// opens the carrier file or mutates the admission records.
export function createHostMutationAdmission({
    identity, lock, queryReservation, env, engineEnv = fallbackEngineEnvironment(env), stderr, initialContainerId, recovery,
}) {
    const markerId = randomBytes(16).toString('hex');
    const token = randomBytes(32).toString('hex');
    const workflowRole = recovery?.kind === 'workflow' ? workflowReservationRole(env) : {};
    let carrier = reservationCarrier(env);
    let previousId = initialContainerId;
    let admittedId = null;
    let cleanup = null;
    let admittedAsOwner = false;
    let agentUpdateOwned = false;
    let afterQuiescence = false;
    const environment = () => ({ ...carrier, ...workflowRole, [HOST_MUTATION_TOKEN_ENV]: token });
    const query = (engine, id, argv) => (
        runReservation(engine, id, queryReservation, identity.workspaceRoot, argv, environment(), engineEnv)
    );

    function enter(engine, id) {
        lock.assertHeld(identity.instance);
        if (id === admittedId && !afterQuiescence) return;
        const attestation = afterQuiescence ? ['--after-quiescence'] : [];
        if (previousId && (id !== previousId || afterQuiescence) && carrier[RESERVATION_ID_ENV]) {
            const result = query(engine, id, ['rebind', '--generation', id, ...attestation]);
            const bound = result?.ok && carrierFromReply(parseRecord(result.stdout));
            if (bound && bound[RESERVATION_ID_ENV] === carrier[RESERVATION_ID_ENV]) {
                previousId = id;
                admittedId = id;
                cleanup = agentUpdateOwned ? { engine, id } : null;
                afterQuiescence = false;
                return;
            }
            const refusal = reservationRefusal(result);
            if (!admittedAsOwner || refusal.reason !== 'reservation-ended'
                || (refusal.reservationId !== null && refusal.reservationId !== carrier[RESERVATION_ID_ENV])) {
                throw admissionFailure('reservation rebind', refusal);
            }
            // This transaction proved ownership before the Box was stopped.
            // The core now confirms that exact reservation ended.
            carrier = {};
            admittedAsOwner = false;
        }
        cleanup = { engine, id };
        const argv = ['host-enter', '--marker', markerId, '--generation', id, ...attestation];
        if (recovery) argv.push('--recover', `${recovery.kind}:${recovery.id}`);
        const result = query(engine, id, argv);
        const admission = result?.ok ? parseAdmission(result.stdout, markerId) : null;
        if (!admission || (recovery && !admission.recovery)) {
            const action = recovery ? 'reservation recovery' : 'host workspace mutation';
            throw admissionFailure(action, reservationRefusal(result));
        }
        previousId = id;
        admittedId = id;
        carrier = admission.carrier;
        recovery = null;
        admittedAsOwner = !admission.marker;
        afterQuiescence = false;
        if (!admission.marker) cleanup = null;
    }

    function attestQuiescence() {
        lock.assertHeld(identity.instance);
        afterQuiescence = true;
    }

    function adoptAgentUpdate(engine, id, continuation) {
        lock.assertHeld(identity.instance);
        const transferred = carrierFromReply(continuation);
        if (id !== admittedId || !transferred[RESERVATION_ID_ENV]) throw admissionFailure('agent update continuation');
        const result = query(engine, id, ['show', '--json']);
        const observed = result?.ok ? parseRecord(result.stdout) : null;
        const hostOwnerHash = createHash('sha256').update(token).digest('hex');
        if (observed?.id !== transferred[RESERVATION_ID_ENV] || observed.opId !== continuation.opId
            || observed.boxGeneration !== id || observed.kind !== 'agent-update' || observed.phase !== 'mutating'
            || observed.ownerType !== 'host' || observed.hostContinuation !== true || observed.hostOwnerHash !== hostOwnerHash) {
            throw admissionFailure('agent update continuation');
        }
        carrier = transferred;
        admittedAsOwner = true;
        agentUpdateOwned = true;
        cleanup = { engine, id };
    }

    function exit() {
        if (!cleanup) return;
        lock.assertHeld(identity.instance);
        let removed;
        try {
            removed = query(cleanup.engine, cleanup.id, ['host-exit', '--marker', markerId])?.ok;
        } catch {}
        if (!removed) stderr?.write?.('[ploinky] Warning: the Box could not clear the host mutation marker.\n');
    }

    return { enter, exit, environment, attestQuiescence, adoptAgentUpdate, admittedContainerId: () => admittedId };
}

export async function waitForHostReservation(attempt, { env, now, waitDelay }) {
    const requested = Number(env?.PLOINKY_WORKSPACE_MUTATION_WAIT_MS ?? DEFAULT_RESERVATION_WAIT_MS);
    const wait = Number.isFinite(requested) && requested >= 0
        ? Math.min(MAX_RESERVATION_WAIT_MS, requested) : DEFAULT_RESERVATION_WAIT_MS;
    const deadline = now() + wait;
    let backoff = 250;
    for (;;) {
        try {
            return await attempt();
        } catch (error) {
            if (!error?.initialHostAdmission || error.code !== RESERVED || error.reason !== 'reserved') throw error;
            const remaining = deadline - now();
            if (remaining <= 0) {
                throw Object.assign(new PloinkyBoxError('workspace_mutation_lock_timeout (reason: reserved)', {
                    code: 'workspace_mutation_lock_timeout',
                }), { reason: 'reserved', reservationId: error.reservationId });
            }
            await waitDelay(Math.min(backoff, remaining));
            backoff = Math.min(backoff * 2, 5_000);
        }
    }
}

export function markRecoveryBeforeHostStop(engine, id, queryReservation, { workspaceRoot, env, stderr }) {
    try {
        const result = runReservation(engine, id, queryReservation, workspaceRoot,
            ['mark-recovery', '--reason', 'host-stop'], reservationCarrier(env));
        if (result?.ok) return;
    } catch {}
    stderr?.write?.('[ploinky] Warning: the Box could not mark its reservation before stopping.\n');
}
