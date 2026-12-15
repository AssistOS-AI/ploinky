import { retireWorkspaceProcessLaunchAttestation } from '../sandbox/workspaceProcessLaunchAttestation.mjs';
import { workspaceNetworkIdentity } from '../sandbox/networkIdentity.js';
import { acknowledgeMpsRuntimeReady, verifyMpsRuntimeReady } from '../sandbox/hardwareLimits/mpsLifecycle.mjs';
import { retireRuntimeCandidate } from '../sandbox/runtimeCandidateStore.js';
// Detached helper that boots a single `no-wait` dependency in the background
// after `startWorkspace` has finished gating on its blocking dependencies.
//
// The script is invoked via `node noWaitWorker.js --container <name> ...` from
// `startWorkspace` and inherits the workspace cwd and environment. In a managed
// Box, cryptographic operations resolve the key from `.data/dpu-data/master-key`; the
// key is not inherited as an environment variable. The worker writes:
//   - one run-scoped log stream at
//     .ploinky/logs/no-wait/<container>.<runId>.log (stdout+stderr), created
//     exclusively at mode 0600 by the spawning process
//   - a run-scoped status JSON at
//     .ploinky/running/no-wait/<container>.<runId>.json, plus the canonical
//     .ploinky/running/no-wait/<container>.json summary
// The log, the status, and the `<container>.current.json` marker all carry the
// same run id, so an observer that binds to one run can prove the other two
// belong to it and can tell a superseding start apart from its own. Two runs of
// one agent therefore never share a log file.
// Failures here must never bubble up to the main start command; they are
// recorded durably so an operator can see what went wrong without losing the
// already-running blocking stack.
import fs from 'fs';
import { withDependencyRefresh } from '../utils/dependencies/dependencyRefresh.mjs';
import { admittedRuntimeDependencyProblem } from '../sandbox/docker/agentServiceManager.js';
import path from 'path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import * as dockerSvc from '../sandbox/docker/index.js';
import { RUNNING_DIR } from '../utils/config.js';
import { resolveManifestRuntimeProfile } from '../utils/runtime/profileService.js';
import {
    ensureImagePresent,
    getRuntimeForAgent,
    isSandboxRuntime,
} from '../sandbox/docker/common.js';
import {
    getExposedNames,
    getManifestEnvNames,
    resolveManifestImage,
} from '../utils/security/secretVars.js';
import {
    isLlmRuntimeManifest,
    resolveLlmRuntimeAdmissionContext,
} from '../sandbox/docker/llmRuntimeIntegration.js';
import {
    admitManifestRuntimeCapabilities,
    assertRuntimeAdmissionCurrent,
} from '../sandbox/runtimeCapabilities.js';
import { resolveRouterEndpoint } from '../sandbox/routerPort.js';
import { mergeRoutingConfig, mergeRuntimeRoute } from '../server/routingFile.js';
import { resolveAgentReadinessProtocol, resolveManifestReadinessWaitOptions } from '../utils/runtime/startupReadiness.js';
import { normalizeProbeConfig, runContainerScriptReadiness } from '../sandbox/docker/healthProbes.js';
import { loadAgents, saveAgents } from '../utils/workspace.js';
import {
    buildRelayReadinessRoute,
    waitForAgentReady,
} from '../server/utils/agentReadiness.js';
import {
    abortEdgeRoutingPreparation,
    assertActiveEdgeRoutingSourcesCurrent,
    commitAdditiveEdgeRoutingGeneration,
    prepareAdditiveEdgeRoutingGeneration,
    withEdgeGenerationApplyLock,
} from '../sandbox/edgeGeneration.js';
import {
    createNetworkLifecycleAdapter,
    withNetworkLifecycleLock,
} from '../sandbox/networkLifecycle.js';
import { networkContractHash } from '../sandbox/networkContract.js';
import { isBwrapProcessRunning } from '../sandbox/bwrap/bwrapFleet.js';
import { effectiveInstanceKey } from '../utils/workspaceDependencyGraph.js';
import { withWorkspaceMutationLease } from '../utils/runtime/maintenanceLocks.js';
import { sanitizeDiagnosticText } from '../utils/diagnosticText.js';
import {
    HardwareLimitsError,
    findHardwareOutcome,
    validateHardwareOutcome,
} from '../sandbox/hardwareLimits/errors.mjs';
import { blockedByProducerOutcome } from '../sandbox/hardwareLimits/outcomes.mjs';
import {
    assertSafeRelativeSegment,
    ensureVerifiedProducerDirectory,
} from '../utils/verifiedReadOnlyFile.js';
import {
    MAX_NO_WAIT_BARRIER_ENTRIES,
    MAX_NO_WAIT_WAVE_INDEX,
    exactEpochMs,
    exactNoWaitBarrierEntry,
    exactNoWaitCoordinationStatusPath,
    exactNoWaitImmutableIdentity,
    exactNoWaitStatusPath,
    exactRunId,
    exactWaveIndex,
    parseNoWaitStatusBarrier,
    parseNoWaitWorkerArgs,
    resolveNoWaitRunScopedArguments,
} from './noWaitWorkerArgs.js';
import {
    boundedNoWaitTimeoutInput,
    noWaitQueuedStatusDeadline,
    resolveNoWaitBarrierTimeouts,
    resolveRunScopedObservation,
} from './noWaitProtocol.js';

export {
    MAX_NO_WAIT_BARRIER_ENTRIES,
    MAX_NO_WAIT_WAVE_INDEX,
    exactNoWaitBarrierEntry,
    parseNoWaitStatusBarrier,
    resolveNoWaitRunScopedArguments,
} from './noWaitWorkerArgs.js';
export {
    noWaitQueuedStatusDeadline,
    resolveNoWaitBarrierTimeouts,
    resolveRunScopedObservation,
} from './noWaitProtocol.js';

// A failed terminal status keeps the bounded typed hardware outcome (and its
// code) beside the redacted message, so observers never parse text.
export function noWaitFailureError(failure, error, consumerIdentity = null) {
    let outcome = findHardwareOutcome(failure);
    if (!outcome && failure?.producerHardwareOutcome && consumerIdentity?.key && consumerIdentity?.ref) {
        outcome = blockedByProducerOutcome({
            key: consumerIdentity.key,
            ref: consumerIdentity.ref,
            alias: consumerIdentity.alias || null,
            producer: failure.producerHardwareOutcome,
        });
    }
    return outcome ? { ...error, code: outcome.code, hardwareOutcome: outcome } : error;
}

function statusPathFor(containerName, { runningDir = RUNNING_DIR } = {}) {
    return path.join(runningDir, 'no-wait', `${containerName}.json`);
}

const NO_WAIT_STATUS_DIRECTORY_FSYNC_IGNORED_CODES = Object.freeze(['EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF']);

// Returns `{ skipped: <code> }` when the filesystem does not support a
// directory fsync (an ignored error code): nothing was made durable, so the
// caller must not credit a durability time. Any other failure throws.
function fsyncStatusDirectory(directory, fsApi) {
    let descriptor;
    let skipped;
    try {
        descriptor = fsApi.openSync(directory, fsApi.constants.O_RDONLY);
        fsApi.fsyncSync(descriptor);
    } catch (error) {
        // Directory fsync is not supported by every host filesystem. File fsync
        // and atomic rename remain authoritative on those platforms.
        if (!NO_WAIT_STATUS_DIRECTORY_FSYNC_IGNORED_CODES.includes(error?.code)) throw error;
        skipped = error.code;
    } finally {
        if (descriptor !== undefined) {
            try { fsApi.closeSync(descriptor); } catch (_) {}
        }
    }
    return skipped === undefined ? {} : { skipped };
}

// A durable write (terminal `failed` documents) fsyncs the temp file before the
// rename and the directory after it. The rename is the visibility point; the
// directory fsync is the durability point. A directory fsync failure throws
// NO_WAIT_STATUS_DURABILITY_UNCONFIRMED with `visible: true`: the status is
// already visible and cannot be undone. Other writes keep their exact calls.
function writeStatusFile(target, payload, { runningDir = RUNNING_DIR, durable = false, fsApi = fs } = {}) {
    const statusDirectory = ensureVerifiedProducerDirectory({
        trustedRoot: runningDir,
        relativeSegments: ['no-wait'],
        mode: 0o700,
    });
    const resolvedTarget = path.resolve(String(target || ''));
    let targetDirectory;
    try { targetDirectory = fs.realpathSync(path.dirname(resolvedTarget)); } catch (_) {
        throw new Error('no-wait status publication requires the verified status directory');
    }
    if (targetDirectory !== fs.realpathSync(statusDirectory)) {
        throw new Error('no-wait status publication requires a file in the verified status directory');
    }
    assertSafeRelativeSegment(path.basename(resolvedTarget), 'no-wait status filename');
    const temporary = `${resolvedTarget}.${process.pid}.${randomUUID()}.tmp`;
    try {
        if (durable) {
            const descriptor = fsApi.openSync(
                temporary,
                fsApi.constants.O_WRONLY | fsApi.constants.O_CREAT | fsApi.constants.O_EXCL,
                0o600,
            );
            try {
                fsApi.writeFileSync(descriptor, JSON.stringify(payload, null, 2));
                fsApi.fsyncSync(descriptor);
            } finally {
                fsApi.closeSync(descriptor);
            }
        } else {
            fsApi.writeFileSync(temporary, JSON.stringify(payload, null, 2), {
                flag: 'wx',
                mode: 0o600,
            });
        }
        fsApi.renameSync(temporary, resolvedTarget);
        const visibleAtMs = Date.now();
        if (!durable) return { visibleAtMs };
        let directory;
        try {
            directory = fsyncStatusDirectory(path.dirname(resolvedTarget), fsApi);
        } catch (cause) {
            const failure = new Error(
                `no-wait status '${path.basename(resolvedTarget)}' is visible but its directory fsync failed (${cause?.code || 'error'})`,
            );
            failure.code = 'NO_WAIT_STATUS_DURABILITY_UNCONFIRMED';
            failure.fsCode = cause?.code || 'UNKNOWN';
            failure.visible = true;
            failure.durable = false;
            failure.visibleAtMs = visibleAtMs;
            failure.cause = cause;
            throw failure;
        }
        if (directory.skipped !== undefined) return { visibleAtMs, durabilitySkipped: directory.skipped };
        return { visibleAtMs, durableAtMs: Date.now() };
    } finally {
        try { fsApi.unlinkSync(temporary); } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
        }
    }
}

export function writeStatus(containerName, payload, { runningDir = RUNNING_DIR } = {}) {
    writeStatusFile(statusPathFor(containerName, { runningDir }), payload, { runningDir });
}

export function writeNoWaitWorkerStatus(containerName, payload, {
    identity,
    runId,
    runStartedAtMs,
    waveIndex,
    statusFile,
    runningDir = RUNNING_DIR,
    fsApi = fs,
} = {}) {
    const normalizedRunId = exactRunId(runId);
    if (runId !== normalizedRunId) {
        throw new Error('no-wait worker status requires one exact canonical run id');
    }
    const coordinationStatusFile = exactNoWaitCoordinationStatusPath(statusFile, {
        containerName,
        runId: normalizedRunId,
        runningDir,
    });
    const immutableIdentity = exactNoWaitImmutableIdentity(identity);
    const exactRunStartedAtMs = exactEpochMs(runStartedAtMs, 'no-wait run start');
    const exactWave = exactWaveIndex(waveIndex, 'no-wait worker wave index');
    if (immutableIdentity.containerName !== containerName
        || immutableIdentity.runId !== normalizedRunId
        || immutableIdentity.runStartedAtMs !== exactRunStartedAtMs
        || immutableIdentity.waveIndex !== exactWave
        || immutableIdentity.statusFile !== path.basename(coordinationStatusFile)) {
        throw new Error('no-wait worker status identity does not match its exact coordination binding');
    }
    const document = {
        ...payload,
        ...immutableIdentity,
    };
    const canonicalStatusFile = statusPathFor(containerName, { runningDir });
    if (coordinationStatusFile === canonicalStatusFile) {
        throw new Error('no-wait coordination status must differ from the canonical status file');
    }

    // There is no cross-file atomic transaction. Publish the public canonical
    // view first so a completed wave barrier never exposes an older canonical
    // phase to monitors, then release the run-scoped coordination file last as
    // the final barrier handoff.
    if (document.state !== 'failed') {
        writeStatusFile(canonicalStatusFile, document, { runningDir, fsApi });
        writeStatusFile(coordinationStatusFile, document, { runningDir, fsApi });
        return document;
    }

    // A terminal `failed` document is durable. The run-scoped file is the
    // authoritative artifact: a canonical write failure (temp, rename or
    // directory fsync) is logged and never suppresses it, and only a failure of
    // the run-scoped rename throws. A directory fsync failure after that rename
    // leaves the status visible and is reported, not thrown.
    try {
        writeStatusFile(canonicalStatusFile, document, { runningDir, durable: true, fsApi });
    } catch (error) {
        console.error(sanitizeDiagnosticText(
            `[no-wait] ${containerName}: the canonical failed status could not be written durably; `
            + `the run-scoped terminal status is still written: ${sanitizeDiagnosticText(error)}`,
            { singleLine: true },
        ));
    }
    let written;
    try {
        written = writeStatusFile(coordinationStatusFile, document, { runningDir, durable: true, fsApi });
    } catch (error) {
        if (error?.visible !== true) throw error;
        written = { visibleAtMs: error.visibleAtMs, durabilityError: error.fsCode };
        console.error(sanitizeDiagnosticText(
            `[no-wait] ${containerName}: the run-scoped terminal status is visible but not durable: ${sanitizeDiagnosticText(error)}`,
            { singleLine: true },
        ));
    }
    return {
        finishedAtMs: document.finishedAtMs ?? null,
        visibleAtMs: written.visibleAtMs,
        ...(written.durableAtMs !== undefined
            ? { durableAtMs: written.durableAtMs }
            : written.durabilitySkipped !== undefined
                ? { durabilitySkipped: written.durabilitySkipped }
                : { durabilityError: written.durabilityError }),
        statusFile: document.statusFile,
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

const PROBE_CONTROL_PLANE_TIMEOUT_CODE = 'PLOINKY_PROBE_CONTROL_PLANE_TIMEOUT';

function boundedNoWaitProbeRetryInput(value, fallback, maximum) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isInteger(parsed) && parsed >= 0
        ? Math.min(parsed, maximum)
        : fallback;
}

export async function runNoWaitScriptReadinessWithControlPlaneRetry(
    agentName,
    containerName,
    probe,
    {
        runReadiness = runContainerScriptReadiness,
        sleepImpl = sleep,
        maxRetries = boundedNoWaitProbeRetryInput(
            process.env.PLOINKY_NO_WAIT_PROBE_CONTROL_PLANE_RETRIES,
            3,
            10,
        ),
        retryDelayMs = boundedNoWaitProbeRetryInput(
            process.env.PLOINKY_NO_WAIT_PROBE_CONTROL_PLANE_RETRY_MS,
            1_000,
            30_000,
        ),
        maxRetryDelayMs = boundedNoWaitProbeRetryInput(
            process.env.PLOINKY_NO_WAIT_PROBE_CONTROL_PLANE_MAX_RETRY_MS,
            5_000,
            30_000,
        ),
    } = {},
) {
    let retries = 0;
    while (true) {
        try {
            return await Promise.resolve(runReadiness(agentName, containerName, probe));
        } catch (error) {
            if (error?.code !== PROBE_CONTROL_PLANE_TIMEOUT_CODE || retries >= maxRetries) {
                throw error;
            }
            retries += 1;
            const delayMs = Math.min(
                retryDelayMs * (2 ** (retries - 1)),
                Math.max(retryDelayMs, maxRetryDelayMs),
            );
            console.warn(
                `[no-wait] ${agentName}: probe control plane timed out; `
                + `retrying readiness (${retries}/${maxRetries}) in ${delayMs}ms`,
            );
            await sleepImpl(delayMs);
        }
    }
}

function readSequenceStatus(statusPath) {
    try {
        return {
            status: JSON.parse(fs.readFileSync(statusPath, 'utf8')),
        };
    } catch (error) {
        if (error?.code === 'ENOENT') return { missing: true };
        return { readFault: error };
    }
}

// A cold no-wait launch can legitimately retain the workspace mutation lease
// while it installs native dependencies or prepares a replacement runtime.
// The former 180-second edge timeout was only suitable for short selector
// transitions and caused healthy peers to fail while one cold launch was
// still inside its sanctioned active window. Keep the lease wait bounded by
// that same active window so observation and mutation use one timeout model.
export function resolveNoWaitLifecycleLeaseTimeoutMs({
    timeoutMs = process.env.PLOINKY_NO_WAIT_LIFECYCLE_LEASE_TIMEOUT_MS,
    timeouts = resolveNoWaitBarrierTimeouts(),
} = {}) {
    return boundedNoWaitTimeoutInput(timeoutMs, {
        fallback: timeouts.activeTimeoutMs,
        minimum: 1000,
        maximum: timeouts.activeTimeoutMs,
    });
}

export function isNoWaitWorkerAlive(pid, { killImpl = process.kill } = {}) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        killImpl(pid, 0);
        return true;
    } catch (error) {
        // EPERM proves that a process owns the PID even when this caller cannot
        // signal it. ESRCH is the only portable proof that the PID is absent.
        return error?.code !== 'ESRCH';
    }
}

// Polls exactly one barrier status file. It never inspects the observed
// worker's own barrier list and never opens another status path, so no worker
// can traverse a peer's coordination state.
export async function waitForRunScopedStatus(entry, {
    runningDir = RUNNING_DIR,
    expectedRunId = '',
    runStartedAtMs,
    timeouts = resolveNoWaitBarrierTimeouts(),
    pollIntervalMs = 100,
    sleepFn = sleep,
    nowFn = Date.now,
    isWorkerAlive = isNoWaitWorkerAlive,
} = {}) {
    const target = exactNoWaitBarrierEntry(entry, {
        runningDir,
        expectedRunId,
        label: 'no-wait barrier entry',
    });
    const exactRunStartedAtMs = exactEpochMs(runStartedAtMs, 'no-wait run start');
    const queuedDeadline = noWaitQueuedStatusDeadline(
        exactRunStartedAtMs,
        target.waveIndex,
        timeouts,
    );
    const statusLabel = path.basename(target.path);
    const publicationDeadline = exactRunStartedAtMs + timeouts.startupGraceMs;
    let readFaultStartedAtMs = null;
    let lastReadFault = null;
    let workerExitObservedAtMs = null;
    let lastObservation = null;

    while (true) {
        const nowMs = nowFn();
        let deadline = lastObservation?.deadline ?? publicationDeadline;
        const readResult = readSequenceStatus(target.path);
        if (readResult.readFault || (readResult.missing && lastObservation)) {
            // Once a valid status was observed, a disappearing file is a read
            // fault, not a new publication attempt. Consecutive missing and
            // malformed reads share one retry window and retain the last known
            // phase deadline. Only a fresh, validated status can settle a barrier.
            if (readFaultStartedAtMs === null) readFaultStartedAtMs = nowMs;
            lastReadFault = readResult.readFault || new Error('status file is missing after publication');
            const retryDeadline = readFaultStartedAtMs + timeouts.readRetryTimeoutMs;
            deadline = lastObservation ? Math.min(deadline, retryDeadline) : retryDeadline;
        } else if (!readResult.missing) {
            readFaultStartedAtMs = null;
            lastReadFault = null;
            let observation;
            try {
                observation = resolveRunScopedObservation(readResult.status, {
                    expectedRunId: target.runId,
                    runStartedAtMs: exactRunStartedAtMs,
                    targetWaveIndex: target.waveIndex,
                    timeouts,
                    nowMs,
                    validateTerminalOutcome: validateHardwareOutcome,
                });
            } catch (error) {
                throw new Error(
                    `no-wait barrier status '${statusLabel}' is invalid: ${error?.message || error}`,
                );
            }
            if (observation.terminal) {
                return Object.freeze(observation.hardwareOutcome
                    ? { state: observation.terminal, hardwareOutcome: observation.hardwareOutcome }
                    : { state: observation.terminal });
            }
            deadline = observation.queued ? queuedDeadline : observation.deadline;
            if (!Number.isSafeInteger(observation.workerPid) || observation.workerPid <= 0) {
                throw new Error(
                    `no-wait barrier status '${statusLabel}' is invalid: non-terminal status has no exact worker pid`,
                );
            }
            lastObservation = { deadline, workerPid: observation.workerPid };
        } else if (readFaultStartedAtMs !== null) {
            // A missing file cannot restart an earlier unreadable-file window
            // or extend the initial grace before the first valid publication.
            deadline = Math.min(deadline, readFaultStartedAtMs + timeouts.readRetryTimeoutMs);
        }
        if (lastObservation) {
            if (!isWorkerAlive(lastObservation.workerPid)) {
                if (workerExitObservedAtMs === null) workerExitObservedAtMs = nowMs;
            } else if (!readResult.missing && !readResult.readFault) {
                // An occupied PID during a read gap may be a reused PID. Only
                // a fresh valid status can clear an observed worker exit.
                workerExitObservedAtMs = null;
            }
            if (workerExitObservedAtMs !== null) {
                deadline = Math.min(deadline, workerExitObservedAtMs + timeouts.terminalPublicationGraceMs);
            }
        }
        if (nowMs >= deadline) {
            if (workerExitObservedAtMs !== null
                && nowMs >= workerExitObservedAtMs + timeouts.terminalPublicationGraceMs) {
                throw new Error(
                    `no-wait worker for barrier status '${statusLabel}' exited before publishing a terminal status`,
                );
            }
            if (lastReadFault && nowMs >= readFaultStartedAtMs + timeouts.readRetryTimeoutMs) {
                throw new Error(
                    `no-wait barrier status '${statusLabel}' remained unreadable after bounded retries: ${lastReadFault?.message || lastReadFault}`,
                );
            }
            throw new Error(`timed out waiting for no-wait barrier status '${statusLabel}'`);
        }
        await sleepFn(Math.min(pollIntervalMs, deadline - nowMs));
    }
}

export async function waitForNoWaitStatusBarrier(entries, {
    runId = '',
    runStartedAtMs,
    waveIndex,
    runningDir = RUNNING_DIR,
    waitFn = waitForRunScopedStatus,
    waitOptions = {},
    consumerIdentity = null,
} = {}) {
    const barrier = Array.isArray(entries) ? entries : [];
    if (!barrier.length) return Object.freeze([]);
    // The run identity is never inferred from the entries being validated; an
    // entry must be checked against the owner's run, not against itself.
    const expectedRunId = exactRunId(runId, 'no-wait barrier owner run id');
    const expectedRunStartedAtMs = exactEpochMs(runStartedAtMs, 'no-wait run start');
    exactWaveIndex(waveIndex, 'no-wait barrier owner wave index');
    // Settle-all, never fail-fast: an early invalid status, timeout, or
    // dependency failure must not release this worker while another explicitly
    // listed dependency is still active.
    const settled = await Promise.all(barrier.map(async (entry) => {
        try {
            return {
                entry,
                status: await waitFn(entry, {
                    // Caller overrides may tune polling and timeouts, never the
                    // identity this barrier is bound to.
                    ...waitOptions,
                    runningDir,
                    expectedRunId,
                    runStartedAtMs: expectedRunStartedAtMs,
                }),
            };
        } catch (error) {
            return { entry, error };
        }
    }));

    const statusIdentity = (entry) => path.basename(String(entry?.path || 'unknown'), '.json');
    const firstInvalid = settled.find(({ error }) => error);
    if (firstInvalid) {
        const error = new Error(
            `no-wait wave barrier member '${statusIdentity(firstInvalid.entry)}' did not settle: ${firstInvalid.error?.message || firstInvalid.error}`,
        );
        error.code = 'PLOINKY_NO_WAIT_BARRIER_STATUS_INVALID';
        error.cause = firstInvalid.error;
        throw error;
    }
    const failedDependencies = settled.filter(({ entry, status }) => (
        entry.directDependency && status?.state === 'failed'
    ));
    // A waited-on producer's terminal hardware refusal or block makes this
    // consumer blocked with the producer's root cause (plan §9.1, U14/U15).
    const hardwareFailure = failedDependencies
        .filter(({ status }) => status?.hardwareOutcome)
        .sort((left, right) => statusIdentity(left.entry).localeCompare(statusIdentity(right.entry)))[0];
    if (hardwareFailure && consumerIdentity?.key && consumerIdentity?.ref) {
        const outcome = blockedByProducerOutcome({
            key: consumerIdentity.key,
            ref: consumerIdentity.ref,
            alias: consumerIdentity.alias || null,
            producer: hardwareFailure.status.hardwareOutcome,
        });
        throw new HardwareLimitsError({
            ...outcome,
            additionalCauseCount: outcome.additionalCauseCount + failedDependencies.length - 1,
        });
    }
    const failedDependency = failedDependencies[0];
    if (failedDependency) {
        const error = new Error(
            `no-wait direct dependency '${statusIdentity(failedDependency.entry)}' failed in this run`,
        );
        error.code = 'PLOINKY_NO_WAIT_DIRECT_DEPENDENCY_FAILED';
        // The producer's own outcome is kept separately: it describes the
        // producer, and the publishing consumer converts it to its own block.
        if (failedDependency.status?.hardwareOutcome) {
            error.producerHardwareOutcome = failedDependency.status.hardwareOutcome;
        }
        throw error;
    }
    return Object.freeze(settled.map(({ entry, status }) => Object.freeze({ entry, status })));
}

export async function upsertRoute(routeKey, route, {
    containerName,
    registryRecord,
    expectedIdentity,
    expectedLifecycle,
    expectedSelector,
    preparationLease,
    networkLifecycleCapability,
} = {}, {
    abortPreparation = abortEdgeRoutingPreparation,
    assertActive = assertActiveEdgeRoutingSourcesCurrent,
    commitAdditive = commitAdditiveEdgeRoutingGeneration,
    mergeRouting = mergeRoutingConfig,
    prepareAdditive = prepareAdditiveEdgeRoutingGeneration,
    waitForActivation = waitForNoWaitRouteActivation,
    withApplyLock = withEdgeGenerationApplyLock,
} = {}) {
    if (!containerName || !registryRecord || !expectedIdentity || !expectedLifecycle
        || !expectedSelector?.generation || !expectedSelector?.activationId) {
        throw new Error('no-wait route activation requires one exact runtime registry record and active selector');
    }
    if (!preparationLease) {
        const activationLifecycle = await waitForActivation(
            expectedIdentity,
            expectedSelector,
            { expectedLifecycle },
        );
        const validatedActivationSelector = Object.freeze({
            generation: activationLifecycle.generationDigest,
            activationId: activationLifecycle.selectorActivationId,
        });
        let additiveLease = null;
        let additiveCommitted = false;
        try {
            await withApplyLock((applyLockCapability) => {
                const active = assertActive();
                if (active.selector.generation !== validatedActivationSelector.generation
                    || active.selector.activationId !== validatedActivationSelector.activationId) {
                    throw new Error(`no-wait lifecycle generation changed before route activation for '${routeKey}'`);
                }
                if (expectedLifecycle.targetState === 'ready') {
                    assertNoWaitAdoptableLifecycleSnapshot(active, expectedIdentity);
                } else {
                    assertNoWaitLifecycleSnapshot(active, expectedIdentity);
                }

                const agents = structuredClone(active.generation.agents);
                const routing = structuredClone(active.generation.routing);
                agents[containerName] = structuredClone(registryRecord);
                routing.routes = routing.routes || {};
                routing.routes[routeKey] = mergeRuntimeRoute(
                    routing.routes[routeKey],
                    route,
                    { hostPort: route.hostPort },
                );

                const prepared = prepareAdditive({
                    agents,
                    routing,
                    reason: `no-wait-runtime-ready:${routeKey}`,
                    expectedActiveGeneration: validatedActivationSelector.generation,
                    applyLockCapability,
                    networkLifecycleCapability,
                });
                additiveLease = prepared.preparationLease;
                const committed = commitAdditive(additiveLease, {
                    agents,
                    routing,
                    applyLockCapability,
                    networkLifecycleCapability,
                });
                additiveCommitted = true;
                return committed;
            });
            return;
        } catch (error) {
            if (additiveLease && !additiveCommitted) {
                try {
                    await Promise.resolve(abortPreparation(additiveLease, {
                        reason: `no-wait-runtime-ready-aborted:${routeKey}`,
                    }));
                } catch (abortError) {
                    error.message += `; additive route preparation abort failed: ${abortError?.message || abortError}`;
                }
            }
            throw error;
        }
    }
    await mergeRouting((cfg) => {
        const agents = loadAgents();
        const snapshot = {
            generation: {
                agents,
                routing: cfg,
            },
        };
        if (expectedLifecycle.targetState === 'ready') {
            assertNoWaitAdoptableLifecycleSnapshot(snapshot, expectedIdentity);
        } else {
            assertNoWaitLifecycleSnapshot(snapshot, expectedIdentity);
        }
        agents[containerName] = registryRecord;
        saveAgents(agents, { coordinate: false });
        cfg.routes = cfg.routes || {};
        cfg.routes[routeKey] = mergeRuntimeRoute(
            cfg.routes[routeKey],
            route,
            { hostPort: route.hostPort },
        );
        return cfg;
    }, {
        reason: `no-wait-runtime-ready:${routeKey}`,
        networkLifecycleCapability,
        preparationLease,
    });
}

export function assertNoWaitRegistryRecord(record, stagedRecord, {
    containerName,
    instanceId,
    enableGeneration,
    repoName,
    shortAgent,
    alias,
}) {
    const exactIdentityFields = [
        ['type', 'agent'],
        ['repoName', repoName],
        ['agentName', shortAgent],
        ['instanceId', instanceId],
        ['enableGeneration', enableGeneration],
    ];
    const stagedInvariantFields = [
        ['profile', stagedRecord?.profile],
        ['runMode', stagedRecord?.runMode],
        ['projectPath', stagedRecord?.projectPath],
        ['develRepo', stagedRecord?.develRepo],
    ];
    const mismatch = !containerName || !instanceId || !enableGeneration
        || !record || !stagedRecord
        || exactIdentityFields.some(([field, expected]) => (
            record[field] !== expected || stagedRecord[field] !== expected
        ))
        || (record.alias ?? '') !== alias
        || (stagedRecord.alias ?? '') !== alias
        || stagedInvariantFields.some(([field, expected]) => (
            String(record?.[field] || '') !== String(expected || '')
        ))
        || String(record?.auth?.mode || '') !== String(stagedRecord?.auth?.mode || '');
    if (mismatch) {
        throw new Error(`no-wait runtime returned a registry identity inconsistent with '${containerName}'`);
    }
    return record;
}

export async function cleanupNoWaitTaskOwnedCandidate(candidate, {
    cleanup = dockerSvc.cleanupExactAgentRuntimeCandidate,
    abortPreparation = abortEdgeRoutingPreparation,
} = {}) {
    if (candidate?.createdByThisLaunch !== true
        && !(candidate?.requiresEdgeActivation === true && candidate?.preparationLease)) return false;
    let cleanupFailure = null;
    try {
        await Promise.resolve(cleanup(candidate));
    } catch (error) {
        cleanupFailure = error;
    }
    try {
        if (candidate?.preparationLease) {
            await Promise.resolve(abortPreparation(candidate.preparationLease));
        }
    } catch (abortFailure) {
        if (cleanupFailure) {
            throw new AggregateError(
                [cleanupFailure, abortFailure],
                'exact no-wait runtime cleanup and preparation abort both failed',
            );
        }
        throw abortFailure;
    }
    if (cleanupFailure) throw cleanupFailure;
    return true;
}

function boundedPositiveInteger(value, fallback, maximum) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isSafeInteger(parsed) && parsed > 0
        ? Math.min(parsed, maximum)
        : fallback;
}

export function assertNoWaitRuntimeStillExact(result, {
    profileResolution,
    expectedIdentity,
} = {}, {
    createAdapter = createNetworkLifecycleAdapter,
    getRuntime = dockerSvc.getRuntime,
    isSandboxRunning = isBwrapProcessRunning,
    requireRunning = true,
} = {}) {
    const containerName = result?.containerName;
    const record = result?.registryRecord;
    if (typeof containerName !== 'string' || !containerName
        || containerName !== expectedIdentity?.containerName
        || !record || record.type !== 'agent') {
        throw new Error('no-wait runtime reinspection requires its exact returned identity');
    }
    assertNoWaitRegistryRecord(record, record, expectedIdentity);
    const runtime = String(record.runtime || '').trim();
    const runtimeIdentity = {
        instanceId: record.instanceId,
        enableGeneration: record.enableGeneration,
    };
    if (typeof runtimeIdentity.instanceId !== 'string' || !runtimeIdentity.instanceId
        || typeof runtimeIdentity.enableGeneration !== 'string' || !runtimeIdentity.enableGeneration) {
        throw new Error(`no-wait runtime '${containerName}' lost its immutable identity before publication`);
    }
    if (isSandboxRuntime(runtime)) {
        if (!isSandboxRunning(containerName, runtimeIdentity)) {
            throw new Error(`no-wait sandbox '${containerName}' changed identity before publication`);
        }
        return result;
    }
    const returnedContainerId = String(result?.containerId || '').trim().toLowerCase();
    const recordedContainerId = String(record.containerId || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(returnedContainerId)
        || !/^[a-f0-9]{64}$/.test(recordedContainerId)
        || returnedContainerId !== recordedContainerId) {
        throw new Error(`no-wait runtime '${containerName}' lacks one consistent immutable container ID`);
    }
    const network = profileResolution?.network;
    if (!network || typeof network !== 'object' || Array.isArray(network)) {
        throw new Error(`no-wait runtime '${containerName}' lacks its admitted network contract`);
    }
    const adapter = createAdapter({ runtime: getRuntime() });
    const inspection = adapter.inspectContainerContract(
        containerName,
        network,
        expectedIdentity.shortAgent,
        {
            instanceKey: effectiveInstanceKey(
                expectedIdentity.repoName,
                expectedIdentity.shortAgent,
                expectedIdentity.alias || '',
            ),
            contractHash: networkContractHash(network),
            ...runtimeIdentity,
            requireRuntimeIdentity: true,
        },
    );
    // The contract inspection already binds state to the exact immutable
    // container ID. Reusing that snapshot avoids a second, global runtime
    // inventory between inspection and publication.
    if (inspection?.state !== 'exact'
        || String(inspection.id || '').trim().toLowerCase() !== returnedContainerId
        || (requireRunning && inspection.running !== true)) {
        throw new Error(`no-wait runtime '${containerName}' changed immutable identity before publication`);
    }
    return result;
}

function appendNoWaitCleanupFailure(error, cleanupError) {
    const failure = error instanceof Error ? error : new Error(String(error));
    failure.message = `${failure.message}; exact task-owned runtime cleanup failed: ${cleanupError?.message || cleanupError}`;
    return failure;
}

function retireMonitorLaunch(result) {
    const record = result?.registryRecord;
    if (!record || !result?.containerName || !result?.containerId) return;
    retireWorkspaceProcessLaunchAttestation({ containerId: result.containerId, containerName: result.containerName,
        workspaceHash: workspaceNetworkIdentity().hash, repoName: record.repoName, agentName: record.agentName,
        alias: record.alias || null, instanceId: record.instanceId, enableGeneration: record.enableGeneration, runtime: record.runtime });
}

function noWaitLifecyclePublishesCandidate(lifecycle, candidate) {
    if (lifecycle?.targetState !== 'ready') return false;
    const activeRecord = lifecycle.record;
    const candidateRecord = candidate?.registryRecord;
    if (!activeRecord || !candidateRecord
        || typeof lifecycle.route?.container !== 'string'
        || lifecycle.route.container !== candidate?.containerName
        || activeRecord.instanceId !== candidateRecord.instanceId
        || activeRecord.enableGeneration !== candidateRecord.enableGeneration
        || typeof activeRecord.runtime !== 'string'
        || !activeRecord.runtime
        || activeRecord.runtime !== candidateRecord.runtime) {
        return false;
    }
    if (isSandboxRuntime(activeRecord.runtime)) return true;
    const activeContainerId = String(activeRecord.containerId || '').trim().toLowerCase();
    const candidateContainerId = String(
        candidate?.containerId || candidateRecord.containerId || '',
    ).trim().toLowerCase();
    return /^[a-f0-9]{64}$/.test(activeContainerId)
        && /^[a-f0-9]{64}$/.test(candidateContainerId)
        && activeContainerId === candidateContainerId;
}

export async function runNoWaitLifecycleTransaction(identity, {
    capture,
    ensure,
    readiness,
    revalidate,
    inspectRuntime,
    activate,
    cleanupCandidate = cleanupNoWaitTaskOwnedCandidate,
    withLifecycleLease = withActiveNoWaitWorkerLifecycleLease,
    withNetworkLock = withNetworkLifecycleLock,
    loadCurrentLifecycle = loadNoWaitWorkerLifecycle,
    retainLifecycleLocksThroughReadiness = false,
    lifecycleLeaseTimeoutMs = resolveNoWaitLifecycleLeaseTimeoutMs(),
    networkWaitMs = boundedPositiveInteger(
        process.env.PLOINKY_NO_WAIT_NETWORK_LOCK_TIMEOUT_MS,
        180000,
        300000,
    ),
    networkPollMs = boundedPositiveInteger(
        process.env.PLOINKY_NO_WAIT_NETWORK_LOCK_POLL_MS,
        50,
        1000,
    ),
} = {}) {
    for (const [name, callback] of Object.entries({
        capture,
        ensure,
        readiness,
        revalidate,
        inspectRuntime,
        activate,
    })) {
        if (typeof callback !== 'function') {
            throw new TypeError(`no-wait lifecycle transaction requires a ${name} callback`);
        }
    }

    let initialLifecycle = null;
    let context = null;
    let result = null;
    let cleanupRequired = false;
    let cleanupAttempted = false;
    const boundedLifecycleLeaseTimeoutMs = resolveNoWaitLifecycleLeaseTimeoutMs({
        timeoutMs: lifecycleLeaseTimeoutMs,
    });

    const runWithLifecycleLease = (callback, operation) => withLifecycleLease(
        identity,
        callback,
        {
            operation,
            timeoutMs: boundedLifecycleLeaseTimeoutMs,
        },
    );

    const runWithNetworkLock = (callback) => withNetworkLock(callback, {
        waitMs: boundedPositiveInteger(networkWaitMs, 180000, 300000),
        pollMs: boundedPositiveInteger(networkPollMs, 50, 1000),
    });
    const isTaskOwned = (candidate) => candidate?.createdByThisLaunch === true
        || (candidate?.requiresEdgeActivation === true && candidate?.preparationLease);

    const cleanupWhileWorkspaceLocked = async (
        activeLifecycle,
        existingNetworkLifecycleCapability = null,
    ) => {
        if (!cleanupRequired || cleanupAttempted || !result) return;
        cleanupAttempted = true;

        let currentLifecycle = activeLifecycle;
        try {
            // Activation can commit a new ready selector before a later step
            // throws. Re-read while the workspace lease is still held instead
            // of trusting the pre-activation callback snapshot.
            currentLifecycle = loadCurrentLifecycle(identity);
            if (currentLifecycle && typeof currentLifecycle.then === 'function') {
                throw new Error('no-wait cleanup lifecycle reinspection must be synchronous');
            }
        } catch (error) {
            if (error?.code !== 'EDGE_GENERATION_INACTIVE') throw error;
        }

        // A peer may have adopted and published this exact immutable runtime
        // while readiness ran without the workspace lease. That publication
        // transfers ownership to the active lifecycle; deleting it here would
        // tear down a valid route. Preserve it and let the original failure
        // remain fail-closed.
        if (noWaitLifecyclePublishesCandidate(currentLifecycle, result)) {
            cleanupRequired = false;
            retireMonitorLaunch(result);
            return;
        }

        const cleanupWithCapability = async (networkLifecycleCapability) => {
            // Reinspection binds a cleanup receipt to the same live immutable
            // runtime that readiness observed. Never remove by name alone.
            await inspectRuntime(result, context, initialLifecycle, networkLifecycleCapability, {
                cleanup: true,
            });
            await cleanupCandidate(result, { networkLifecycleCapability });
        };
        if (existingNetworkLifecycleCapability) {
            await cleanupWithCapability(existingNetworkLifecycleCapability);
        } else {
            await runWithNetworkLock(cleanupWithCapability);
        }
        cleanupRequired = false;
        retireMonitorLaunch(result);
    };

    const cleanupAfterWorkspaceRelease = async () => {
        if (!cleanupRequired || cleanupAttempted || !result) return;
        await runWithLifecycleLease(
            cleanupWhileWorkspaceLocked,
            `no-wait-cleanup:${String(identity?.containerName || identity?.routeKey || 'unknown')}`,
        );
    };

    try {
        const initialPhase = await runWithLifecycleLease(async (lifecycle) => {
            initialLifecycle = lifecycle;
            context = await capture(lifecycle);
            if (context?.requiresEnsure === false) {
                result = context.runtimeResult;
                cleanupRequired = isTaskOwned(result);
                return { completed: false };
            }

            return runWithNetworkLock(async (networkLifecycleCapability) => {
                result = await ensure(lifecycle, context, networkLifecycleCapability);
                cleanupRequired = isTaskOwned(result);
                try {
                    if (result?.requiresEdgeActivation === true && !result?.preparationLease) {
                        throw new Error('no-wait runtime replacement requires its exact preparation lease');
                    }
                    if (!result?.preparationLease
                        && retainLifecycleLocksThroughReadiness !== true) {
                        return { completed: false };
                    }

                    // A preparation lease selected an inactive generation, and
                    // a dependency-ordered launch may need the active Router
                    // generation to remain stable while its process bootstraps.
                    // Retain both workspace and network locks through readiness
                    // and activation for either case. Releasing either can
                    // expose the process to a peer's fail-closed generation
                    // transition before its own readiness contract settles.
                    await readiness(lifecycle, context, result);
                    await inspectRuntime(result, context, lifecycle, networkLifecycleCapability, {
                        cleanup: false,
                    });
                    const value = await activate(lifecycle, context, result, {
                        networkLifecycleCapability,
                        onCommitted() { cleanupRequired = false; retireMonitorLaunch(result); },
                    });
                    return { completed: true, value };
                } catch (error) {
                    try {
                        await cleanupWhileWorkspaceLocked(
                            lifecycle,
                            networkLifecycleCapability,
                        );
                    } catch (cleanupError) {
                        throw appendNoWaitCleanupFailure(error, cleanupError);
                    }
                    throw error;
                }
            });
        }, `no-wait-runtime:${String(identity?.containerName || identity?.routeKey || 'unknown')}`);
        if (initialPhase.completed) return initialPhase.value;

        // The expensive semantic readiness wait is intentionally outside both
        // mutation locks for ordinary fresh/adoptable runtimes.
        await readiness(initialLifecycle, context, result);

        return await runWithLifecycleLease(async (currentLifecycle) => {
            try {
                const rebasedLifecycle = await revalidate(
                    initialLifecycle,
                    currentLifecycle,
                    context,
                    result,
                );
                return await runWithNetworkLock(async (networkLifecycleCapability) => {
                    await inspectRuntime(result, context, rebasedLifecycle, networkLifecycleCapability, {
                        cleanup: false,
                    });
                    return activate(rebasedLifecycle, context, result, {
                        networkLifecycleCapability,
                        onCommitted() { cleanupRequired = false; retireMonitorLaunch(result); },
                    });
                });
            } catch (error) {
                try {
                    await cleanupWhileWorkspaceLocked(currentLifecycle);
                } catch (cleanupError) {
                    throw appendNoWaitCleanupFailure(error, cleanupError);
                }
                throw error;
            }
        }, `no-wait-activate:${String(identity?.containerName || identity?.routeKey || 'unknown')}`);
    } catch (error) {
        try {
            await cleanupAfterWorkspaceRelease();
        } catch (cleanupError) {
            throw appendNoWaitCleanupFailure(error, cleanupError);
        }
        throw error;
    }
}

function assertNoWaitLifecycleIdentity(active, {
    containerName,
    instanceId,
    enableGeneration,
    repoName,
    shortAgent,
    alias,
    routeKey,
    agentPath,
}) {
    const record = active?.generation?.agents?.[containerName];
    if (!record || record.type !== 'agent'
        || record.repoName !== repoName
        || record.agentName !== shortAgent
        || (record.alias ?? '') !== alias
        || record.instanceId !== instanceId
        || record.enableGeneration !== enableGeneration) {
        throw new Error(`no-wait lifecycle requires the exact staged registry identity for '${containerName}'`);
    }
    const route = active?.generation?.routing?.routes?.[routeKey];
    if (!route
        || route.container !== containerName
        || route.repo !== repoName
        || route.agent !== shortAgent
        || (route.alias ?? '') !== alias
        || typeof route.hostPath !== 'string'
        || typeof agentPath !== 'string'
        || !route.hostPath
        || !agentPath
        || path.resolve(route.hostPath) !== path.resolve(agentPath)) {
        throw new Error(`no-wait lifecycle requires one exact staged route identity for '${routeKey}'`);
    }
    const manifest = active?.generation?.manifests?.[routeKey];
    if (active?.selector && (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))) {
        throw new Error(`no-wait lifecycle requires the active captured manifest for '${routeKey}'`);
    }
    return Object.freeze({
        record,
        route,
        manifest,
        generationDigest: String(active?.selector?.generation || ''),
        selectorActivationId: String(active?.selector?.activationId || ''),
        routerPort: Number(active?.generation?.routing?.port || 0),
        routerHostPort: Number(active?.generation?.routerHostPort || 0),
    });
}

export function assertNoWaitLifecycleSnapshot(active, identity) {
    const lifecycle = assertNoWaitLifecycleIdentity(active, identity);
    if (Object.prototype.hasOwnProperty.call(lifecycle.route, 'hostPort')
        || Object.prototype.hasOwnProperty.call(lifecycle.route, 'serviceTargets')) {
        throw new Error(`no-wait lifecycle requires one exact target-less staged route for '${identity.routeKey}'`);
    }
    return Object.freeze({
        ...lifecycle,
        targetState: 'staged',
    });
}

export function assertNoWaitAdoptableLifecycleSnapshot(active, identity) {
    const lifecycle = assertNoWaitLifecycleIdentity(active, identity);
    const hostPort = Number(lifecycle.route.hostPort);
    const runtime = String(lifecycle.record.runtime || '').trim();
    const containerId = String(lifecycle.record.containerId || '').trim().toLowerCase();
    if (!Number.isInteger(hostPort) || hostPort <= 0 || hostPort > 65535
        || Object.prototype.hasOwnProperty.call(lifecycle.route, 'serviceTargets')
        || !['docker', 'podman'].includes(runtime)
        || !/^[a-f0-9]{64}$/.test(containerId)) {
        throw new Error(
            `no-wait lifecycle cannot adopt an existing target for '${identity.routeKey}' without one exact container runtime and private host port`,
        );
    }
    return Object.freeze({
        ...lifecycle,
        route: Object.freeze({ ...lifecycle.route }),
        targetState: 'ready',
    });
}

export function resolveNoWaitWorkerLifecycleSnapshot(active, identity) {
    const route = active?.generation?.routing?.routes?.[identity.routeKey];
    const hasPublishedTarget = Object.prototype.hasOwnProperty.call(route || {}, 'hostPort')
        || Object.prototype.hasOwnProperty.call(route || {}, 'serviceTargets');
    return hasPublishedTarget
        ? assertNoWaitAdoptableLifecycleSnapshot(active, identity)
        : assertNoWaitLifecycleSnapshot(active, identity);
}

export function assertNoWaitAdoptionStillCurrent(initialLifecycle, currentLifecycle, identity) {
    if (initialLifecycle?.targetState !== 'ready' || currentLifecycle?.targetState !== 'ready'
        || !isDeepStrictEqual(currentLifecycle.record, initialLifecycle.record)
        || !isDeepStrictEqual(currentLifecycle.route, initialLifecycle.route)
        || !isDeepStrictEqual(currentLifecycle.manifest, initialLifecycle.manifest)
        || Number(currentLifecycle.routerPort) !== Number(initialLifecycle.routerPort)
        || Number(currentLifecycle.routerHostPort) !== Number(initialLifecycle.routerHostPort)) {
        throw new Error(`no-wait adopted runtime changed before readiness completed for '${identity.routeKey}'`);
    }
    return currentLifecycle;
}

export function assertNoWaitLifecycleRebase(initialLifecycle, currentLifecycle, identity) {
    if (initialLifecycle?.targetState !== 'staged' || currentLifecycle?.targetState !== 'staged'
        || !isDeepStrictEqual(currentLifecycle.record, initialLifecycle.record)
        || !isDeepStrictEqual(currentLifecycle.route, initialLifecycle.route)
        || !isDeepStrictEqual(currentLifecycle.manifest, initialLifecycle.manifest)
        || Number(currentLifecycle.routerPort) !== Number(initialLifecycle.routerPort)
        || Number(currentLifecycle.routerHostPort) !== Number(initialLifecycle.routerHostPort)) {
        throw new Error(
            `no-wait lifecycle changed before route activation for '${identity.routeKey}'`,
        );
    }
    return currentLifecycle;
}

function loadNoWaitLifecycle(identity) {
    return assertNoWaitLifecycleSnapshot(assertActiveEdgeRoutingSourcesCurrent(), identity);
}

function loadNoWaitWorkerLifecycle(identity) {
    return resolveNoWaitWorkerLifecycleSnapshot(
        assertActiveEdgeRoutingSourcesCurrent(),
        identity,
    );
}

function isRetryableNoWaitWorkerLifecycleObservation(error) {
    return error?.code === 'EDGE_GENERATION_INACTIVE'
        || error?.code === 'EDGE_GENERATION_SOURCE_CHANGED';
}

export async function waitForNoWaitLifecycle(identity, {
    timeoutMs = Number.parseInt(
        process.env.PLOINKY_NO_WAIT_EDGE_TIMEOUT_MS || '180000',
        10,
    ),
    pollIntervalMs = 250,
    loadFn = loadNoWaitLifecycle,
    sleepFn = sleep,
} = {}) {
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    while (Date.now() < deadline) {
        try {
            return loadFn(identity);
        } catch (error) {
            if (error?.code !== 'EDGE_GENERATION_INACTIVE') throw error;
        }
        await sleepFn(pollIntervalMs);
    }
    throw new Error(`timed out waiting for the active edge generation for '${identity.routeKey}'`);
}

export async function waitForNoWaitWorkerLifecycle(identity, {
    timeoutMs = Number.parseInt(
        process.env.PLOINKY_NO_WAIT_EDGE_TIMEOUT_MS || '180000',
        10,
    ),
    pollIntervalMs = 250,
    loadFn = loadNoWaitWorkerLifecycle,
    sleepFn = sleep,
} = {}) {
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    while (Date.now() < deadline) {
        try {
            return loadFn(identity);
        } catch (error) {
            if (!isRetryableNoWaitWorkerLifecycleObservation(error)) throw error;
        }
        await sleepFn(pollIntervalMs);
    }
    throw new Error(`timed out waiting for the active edge generation for '${identity.routeKey}'`);
}

export async function withActiveNoWaitWorkerLifecycleLease(identity, callback, {
    timeoutMs = resolveNoWaitLifecycleLeaseTimeoutMs(),
    pollIntervalMs = 250,
    loadFn = loadNoWaitWorkerLifecycle,
    withLeaseFn = withWorkspaceMutationLease,
    sleepFn = sleep,
    nowFn = Date.now,
    operation = `no-wait-runtime:${String(identity?.containerName || identity?.routeKey || 'unknown')}`,
} = {}) {
    if (typeof callback !== 'function') {
        throw new TypeError('no-wait lifecycle lease requires a callback');
    }
    const boundedTimeoutMs = resolveNoWaitLifecycleLeaseTimeoutMs({ timeoutMs });
    const parsedPollIntervalMs = Number(pollIntervalMs);
    const boundedPollIntervalMs = Number.isFinite(parsedPollIntervalMs)
        ? Math.max(1, parsedPollIntervalMs)
        : 250;
    const deadline = nowFn() + boundedTimeoutMs;

    while (nowFn() < deadline) {
        let observedLifecycle;
        try {
            // Publication must be able to reacquire the shared lease while the
            // selector is inactive or while a peer's source mutation has not
            // yet been captured into a new active generation. Never wait for
            // an exact selector from inside the workspace mutation lease.
            observedLifecycle = loadFn(identity);
        } catch (error) {
            if (!isRetryableNoWaitWorkerLifecycleObservation(error)) throw error;
            const remainingMs = deadline - nowFn();
            if (remainingMs <= 0) break;
            await sleepFn(Math.min(boundedPollIntervalMs, remainingMs));
            continue;
        }

        const remainingMs = deadline - nowFn();
        if (remainingMs <= 0) break;
        const result = await withLeaseFn({
            operation,
            waitTimeoutMs: remainingMs,
            retryIntervalMs: Math.min(1000, boundedPollIntervalMs),
        }, async () => {
            let lockedLifecycle;
            try {
                lockedLifecycle = loadFn(identity);
            } catch (error) {
                if (isRetryableNoWaitWorkerLifecycleObservation(error)) {
                    return { retry: true };
                }
                throw error;
            }
            // Publication or another exact workspace mutation may have
            // changed the selector while this worker waited for the lease.
            // Release and sample again instead of adopting a mixed snapshot.
            if (!isDeepStrictEqual(lockedLifecycle, observedLifecycle)) {
                return { retry: true };
            }
            return { retry: false, value: await callback(lockedLifecycle) };
        });
        if (!result.retry) return result.value;

        const retryRemainingMs = deadline - nowFn();
        if (retryRemainingMs <= 0) break;
        // withLeaseFn has released the exact lease before this delay, leaving
        // a fair recovery window for publication to reactivate the selector.
        await sleepFn(Math.min(boundedPollIntervalMs, retryRemainingMs));
    }

    const error = new Error(
        `timed out waiting for an exact active edge generation lease for '${identity.routeKey}'`,
    );
    error.code = 'NO_WAIT_EDGE_LEASE_TIMEOUT';
    throw error;
}

export async function waitForNoWaitRouteActivation(identity, launchSelector, options = {}) {
    const lifecycle = await waitForNoWaitLifecycle(identity, options);
    if (lifecycle.generationDigest !== launchSelector?.generation) {
        if (!options.expectedLifecycle) {
            throw new Error(`no-wait lifecycle generation changed before route activation for '${identity.routeKey}'`);
        }
        assertNoWaitLifecycleRebase(options.expectedLifecycle, lifecycle, identity);
    }
    return lifecycle;
}

export async function launchNoWaitHostRuntime(identity, initialLifecycle, launch, {
    timeoutMs = Number.parseInt(
        process.env.PLOINKY_NO_WAIT_EDGE_TIMEOUT_MS || '180000',
        10,
    ),
    pollIntervalMs = 250,
    loadFn = loadNoWaitLifecycle,
    withApplyLockFn = withEdgeGenerationApplyLock,
    sleepFn = sleep,
    nowFn = Date.now,
} = {}) {
    if (typeof launch !== 'function') {
        throw new Error('no-wait host launch requires one runtime launch callback');
    }
    const launchGeneration = String(initialLifecycle?.generationDigest || '');
    const initialActivationId = String(initialLifecycle?.selectorActivationId || '');
    if (!launchGeneration || !initialActivationId) {
        throw new Error('no-wait host launch requires one exact active selector');
    }
    const parsedTimeoutMs = Number(timeoutMs);
    const boundedTimeoutMs = Number.isFinite(parsedTimeoutMs)
        ? Math.max(1000, parsedTimeoutMs)
        : 180000;
    const parsedPollIntervalMs = Number(pollIntervalMs);
    const boundedPollIntervalMs = Number.isFinite(parsedPollIntervalMs)
        ? Math.max(1, parsedPollIntervalMs)
        : 250;
    const deadline = nowFn() + boundedTimeoutMs;
    let attemptLifecycle = initialLifecycle;
    let lastInactiveError;

    while (nowFn() < deadline) {
        if (!attemptLifecycle) {
            try {
                attemptLifecycle = await Promise.resolve(loadFn(identity));
            } catch (error) {
                if (error?.code !== 'EDGE_GENERATION_INACTIVE') throw error;
                lastInactiveError = error;
            }
        }

        if (attemptLifecycle) {
            if (attemptLifecycle.generationDigest !== launchGeneration) {
                throw new Error(
                    `no-wait lifecycle generation changed before host launch for '${identity.routeKey}'`,
                );
            }
            let launchStarted = false;
            try {
                await withApplyLockFn(() => {
                    const lockedLifecycle = loadFn(identity);
                    if (lockedLifecycle && typeof lockedLifecycle.then === 'function') {
                        throw new Error('no-wait edge lifecycle inspection must be synchronous under the apply lock');
                    }
                    if (lockedLifecycle.generationDigest !== attemptLifecycle.generationDigest
                        || lockedLifecycle.selectorActivationId !== attemptLifecycle.selectorActivationId) {
                        throw new Error(
                            `no-wait lifecycle activation changed before host launch for '${identity.routeKey}'`,
                        );
                    }
                });
                // Runtime creation is serialized by the already-held network
                // lifecycle capability. The edge lock protects only the exact
                // selector revalidation above and is never held across runtime
                // mutation or readiness.
                launchStarted = true;
                return await launch();
            } catch (error) {
                // Only the lock-protected lifecycle read is retryable. Once
                // runtime creation starts, never replay it, even if the runtime
                // implementation happens to report the same error code.
                if (launchStarted || error?.code !== 'EDGE_GENERATION_INACTIVE') throw error;
                lastInactiveError = error;
                attemptLifecycle = null;
            }
        }

        const remainingMs = deadline - nowFn();
        if (remainingMs <= 0) break;
        // withApplyLockFn has unwound before this wait, so an edge apply can
        // finish and publish a selector while the worker is sleeping.
        await sleepFn(Math.min(boundedPollIntervalMs, remainingMs));
    }

    const error = new Error(
        `timed out waiting for the active edge generation before host launch for '${identity.routeKey}'`,
    );
    error.code = 'NO_WAIT_HOST_LAUNCH_TIMEOUT';
    if (lastInactiveError) error.cause = lastInactiveError;
    throw error;
}

// Warms the local image cache outside every lifecycle lock.
//
// `ensureAgentService` calls ensureImagePresent() while the worker holds the
// workspace mutation lease, so a cold multi-gigabyte pull there starves every
// peer worker until its own lease timeout expires. Doing the same idempotent
// resolution here first makes the in-lease call a cache hit.
//
// This is an optimisation, never an authority: the transaction still resolves
// the definitive image (the hardware catalog picks it for LLM runtimes) and
// still owns the local-build fallback, so every failure here is swallowed.
export function prefetchNoWaitRuntimeImage({
    manifest,
    profileConfig,
    runtime,
    runtimeKind,
    agentName,
    repoName,
    ensureImage = ensureImagePresent,
    resolveImage = resolveManifestImage,
    isLlmRuntime = isLlmRuntimeManifest,
    log = console.log,
} = {}) {
    if (runtimeKind !== 'container') {
        return Object.freeze({ prefetched: false, reason: 'sandbox-runtime' });
    }
    // An LLM runtime takes its image from the hardware-aware catalog, which
    // can differ from the manifest's. Prefetching the manifest image there
    // would download gigabytes that are never used and still leave the real
    // catalog pull inside the lease.
    if (isLlmRuntime(manifest, profileConfig)) {
        return Object.freeze({ prefetched: false, reason: 'llm-runtime-catalog-image' });
    }
    let image = '';
    try {
        image = String(resolveImage(manifest, profileConfig, { agentName, repoName }) || '').trim();
    } catch (error) {
        // A manifest placeholder that cannot resolve here is left to the
        // transaction rather than guessed at.
        return Object.freeze({ prefetched: false, reason: 'unresolved-image' });
    }
    if (!image) return Object.freeze({ prefetched: false, reason: 'unresolved-image' });
    try {
        // Pull only. Same-wave workers run this concurrently and unlocked, so
        // the local-build fallback stays with the serialized in-lease path
        // rather than racing several builds of one tag.
        const pulled = ensureImage(image, {
            ...(runtime ? { runtime } : {}),
            allowLocalBuild: false,
        });
        return Object.freeze({ prefetched: Boolean(pulled), image });
    } catch (error) {
        log(`[no-wait] ${agentName}: image prefetch for '${image}' failed (${error?.message || error}); the lifecycle transaction will resolve it.`);
        return Object.freeze({ prefetched: false, image, reason: 'prefetch-failed' });
    }
}

// Readiness runs immediately before exact task-owned cleanup removes the
// runtime, so this is the last moment its own output can be preserved. The
// tail is bounded and attached to the error, which the worker publishes into
// its terminal status.
export const NO_WAIT_FAILURE_LOG_LINES = 40;
const NO_WAIT_FAILURE_DETAIL_CHARS = 4000;

function boundedFailureText(value) {
    return sanitizeDiagnosticText(String(value || '').trim(), {
        limit: NO_WAIT_FAILURE_DETAIL_CHARS,
        fallback: '',
    });
}

// Runtime output is arbitrary and may echo an injected credential. Diagnostics
// are never allowed to move a secret into a persisted status file or a log, so
// every value this agent could have been given is masked before the text is
// kept. Bounding the length alone would not prevent disclosure.
export function redactNoWaitDiagnostics(value, {
    manifest,
    profileConfig,
    env = process.env,
    manifestEnvNames = getManifestEnvNames,
    exposedNames = getExposedNames,
} = {}) {
    let text = String(value || '');
    if (!text) return '';
    const names = new Set();
    for (const resolve of [manifestEnvNames, exposedNames]) {
        try {
            for (const name of resolve(manifest, profileConfig, { forRuntime: true }) || []) {
                names.add(String(name));
            }
        } catch (_) {
            // A manifest that cannot enumerate its names must not defeat
            // redaction; the generic sweep below still applies.
        }
    }
    for (const name of names) {
        const secret = String(env?.[name] ?? '');
        // Even a short configured value is still an injected value. Losing a
        // little diagnostic context is safer than making credential handling
        // depend on an arbitrary minimum length.
        if (!secret) continue;
        text = text.split(secret).join(`[redacted:${name}]`);
    }
    // Catch shapes that are secret regardless of which variable carried them.
    return sanitizeDiagnosticText(text
        .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted:jwt]')
        .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '[redacted:authorization]'), {
        secretNames: Array.from(names),
        limit: NO_WAIT_FAILURE_DETAIL_CHARS,
        fallback: '',
    });
}

export function captureNoWaitRuntimeLogTail(containerName, {
    runtime = null,
    runtimeKind = 'container',
    lines = NO_WAIT_FAILURE_LOG_LINES,
    getRuntime: resolveRuntime = dockerSvc.getRuntime,
    spawnSyncImpl = spawnSync,
    redact = (value) => String(value || ''),
} = {}) {
    // Only a container runtime has logs to read, and resolving an engine on a
    // host without one calls process.exit. That would kill the worker before it
    // could clean up or publish a terminal status, turning a readiness failure
    // into a silent stall for every dependent.
    if (runtimeKind !== 'container') return '';
    const container = String(containerName || '').trim();
    if (!container || path.basename(container) !== container) return '';
    try {
        const engine = runtime || resolveRuntime();
        if (!engine) return '';
        const result = spawnSyncImpl(
            engine,
            ['logs', '--tail', String(lines), container],
            { encoding: 'utf8', timeout: 15000 },
        );
        // Redact the complete captured value before retaining a suffix. If a
        // truncation boundary cuts through a secret first, exact-value masking
        // can no longer recognize it and would persist the remaining suffix.
        return boundedFailureText(redact(`${result?.stdout || ''}${result?.stderr || ''}`));
    } catch (_) {
        // Diagnostics must never replace the failure they are describing.
        return '';
    }
}

function readinessFailure(message, {
    detail,
    containerName,
    runtime,
    runtimeKind,
    manifest,
    profileConfig,
} = {}) {
    const redact = (text) => redactNoWaitDiagnostics(text, { manifest, profileConfig });
    const failure = new Error(redact(message));
    const probeDetail = boundedFailureText(redact(detail));
    if (probeDetail) failure.readinessDetail = probeDetail;
    const logTail = captureNoWaitRuntimeLogTail(containerName, {
        runtime,
        runtimeKind,
        redact,
    });
    if (logTail) failure.runtimeLogTail = logTail;
    return failure;
}

export async function waitForNoWaitReadiness({
    manifest,
    profileConfig,
    shortAgent,
    containerName,
    hostPort,
    runtimeResult,
    networkMode,
    generationDigest,
    runtime,
    runtimeKind,
}, { waitUntilReady = waitForAgentReady } = {}) {
    const protocol = resolveAgentReadinessProtocol(manifest);
    if (protocol === 'none') return;
    if (protocol === 'script') {
        const probe = normalizeProbeConfig('readiness', manifest?.health?.readiness);
        const result = await runNoWaitScriptReadinessWithControlPlaneRetry(
            shortAgent,
            containerName,
            probe,
        );
        if (result?.status !== 'success') {
            // The probe already carries the script's own output, and exact
            // cleanup removes the container moments from now. Attach both here
            // so the published failure explains itself instead of leaving only
            // an exit code and no way left to ask.
            throw readinessFailure(
                `readiness script failed (${result?.reason || 'unknown failure'})`,
                {
                    detail: result?.detail,
                    containerName,
                    runtime,
                    runtimeKind,
                    manifest,
                    profileConfig,
                },
            );
        }
        return;
    }
    const readinessRoute = buildRelayReadinessRoute({
        route: { container: containerName, hostPort: Number(hostPort || 0) },
        manifest,
        runtimeResult,
        networkMode,
        generationDigest,
    });
    if (!readinessRoute.hostPort && !readinessRoute.relay) {
        throw new Error(`readiness protocol '${protocol}' requires one resolved private target or readiness.port`);
    }
    const ready = await waitUntilReady(readinessRoute, {
        ...resolveManifestReadinessWaitOptions(manifest, 120000, {
            timeoutMs: process.env.PLOINKY_NO_WAIT_READY_TIMEOUT_MS,
            intervalMs: process.env.PLOINKY_NO_WAIT_READY_INTERVAL_MS,
            probeTimeoutMs: process.env.PLOINKY_NO_WAIT_READY_PROBE_TIMEOUT_MS,
        }),
        protocol,
    });
    if (!ready) {
        throw readinessFailure(
            `readiness protocol '${protocol}' did not succeed`,
            { containerName, runtime, runtimeKind, manifest, profileConfig },
        );
    }
}

async function main() {
    let args;
    try {
        args = parseNoWaitWorkerArgs(process.argv.slice(2));
    } catch (error) {
        console.error(sanitizeDiagnosticText(
            `[no-wait] ${sanitizeDiagnosticText(error)}; refusing to run.`,
            { singleLine: true },
        ));
        process.exit(2);
        return;
    }
    const immutableIdentity = args.identity;
    const {
        containerName,
        shortAgent,
        repoName,
        alias,
        routeKey,
    } = immutableIdentity;
    const manifestPath = args.manifestPath;
    const agentPath = args.agentPath || (manifestPath ? path.dirname(manifestPath) : '');
    const routerPort = args.routerPort || '';
    const profileName = args.profile || '';

    if (!containerName || !shortAgent || !repoName || !manifestPath || !agentPath) {
        console.error('[no-wait] missing required arguments; refusing to run.');
        console.error('[no-wait] args:', JSON.stringify(args));
        process.exit(2);
    }

    const runScoped = args.runScoped;
    const {
        runId,
        runStartedAtMs,
        waveIndex,
        statusFile: coordinationStatusFile,
        waitForStatuses,
    } = runScoped;
    const publishStatus = (payload) => writeNoWaitWorkerStatus(containerName, payload, {
        identity: immutableIdentity,
        runId,
        runStartedAtMs,
        waveIndex,
        statusFile: coordinationStatusFile,
    });

    // A failure before the first live status write must still leave a valid
    // terminal member of this wave barrier. Otherwise a dependent waits out
    // its entire cumulative queued budget for a status that never arrives,
    // exactly the stall the spawn-failure path already avoids.
    const publishPreStartFailure = (failure) => {
        const finishedAtMs = Date.now();
        const finishedAt = new Date(finishedAtMs).toISOString();
        try {
            const terminal = publishStatus({
                containerName,
                shortAgent,
                repoName,
                alias,
                routeKey,
                manifestPath,
                agentPath,
                pid: process.pid,
                state: 'failed',
                sequencePhase: 'active',
                phase: 'admission',
                startedAt: finishedAt,
                startedAtMs: finishedAtMs,
                sequencePhaseStartedAt: finishedAt,
                sequencePhaseStartedAtMs: finishedAtMs,
                finishedAt,
                finishedAtMs,
                error: noWaitFailureError(failure, { message: sanitizeDiagnosticText(failure) }),
            });
            console.log(`[no-wait] ${shortAgent}: terminal status ${JSON.stringify(terminal)}`);
        } catch (publishFailure) {
            console.error(sanitizeDiagnosticText(
                `[no-wait] ${shortAgent}: could not publish the pre-start failure status: ${sanitizeDiagnosticText(publishFailure)}`,
                { singleLine: true },
            ));
        }
    };

    // Detached workers write status immediately so predecessor workers can
    // sequence behind them. Admission therefore has to precede even that
    // first live status write, not merely the eventual physical start
    // boundary; only a terminal failure may be published before it succeeds.
    const admitRuntime = () => {
        const admittedManifestBytes = fs.readFileSync(manifestPath);
        const admittedManifest = JSON.parse(admittedManifestBytes.toString('utf8'));
        const admittedProfileResolution = resolveManifestRuntimeProfile(admittedManifest, {
            agentName: `${repoName}/${shortAgent}`,
            profileName: profileName || undefined,
            path: `manifest(${repoName}/${shortAgent})`,
        });
        const admittedRuntime = getRuntimeForAgent(admittedManifest);
        const admittedRuntimeKind = isSandboxRuntime(admittedRuntime) ? admittedRuntime : 'container';
        const llmAdmissionContext = admittedRuntimeKind === 'container'
            ? resolveLlmRuntimeAdmissionContext({
                runtime: admittedRuntime,
                manifest: admittedManifest,
                profileConfig: admittedProfileResolution.profileConfig,
                agentName: shortAgent,
                alias,
                env: process.env,
            })
            : { catalogPolicy: null, catalogIdentity: null };
        const runtimeAdmission = admitManifestRuntimeCapabilities(admittedManifest, {
            manifestBytes: admittedManifestBytes,
            manifestPath,
            agentId: `${repoName}/${shortAgent}`,
            profileName: admittedProfileResolution.resolvedProfileName,
            profileConfig: admittedProfileResolution.profileConfig,
            network: admittedProfileResolution.network,
            runtime: admittedRuntime,
            runtimeKind: admittedRuntimeKind,
            catalogPolicy: llmAdmissionContext.catalogPolicy,
            catalogIdentity: llmAdmissionContext.catalogIdentity,
            instanceKey: containerName,
            alias: alias || '',
        });
        assertRuntimeAdmissionCurrent(runtimeAdmission, {
            manifestBytes: fs.readFileSync(manifestPath),
            profileName: admittedProfileResolution.resolvedProfileName,
            runtimeKind: admittedRuntimeKind,
        });
        return Object.freeze({
            admittedManifest,
            admittedProfileResolution,
            admittedRuntime,
            admittedRuntimeKind,
            runtimeAdmission,
        });
    };

    let admission;
    try {
        admission = admitRuntime();
    } catch (error) {
        publishPreStartFailure(error);
        console.error(sanitizeDiagnosticText(
            `[no-wait] ${shortAgent}: runtime admission failed: ${sanitizeDiagnosticText(error)}`,
            { singleLine: true },
        ));
        if (error?.stack) console.error(sanitizeDiagnosticText(error.stack));
        process.exit(1);
    }
    const {
        admittedManifest,
        admittedProfileResolution,
        admittedRuntime,
        admittedRuntimeKind,
        runtimeAdmission,
    } = admission;
    const hasWaveBarrier = waitForStatuses.length > 0;
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    let baseStatus = {
        containerName,
        shortAgent,
        repoName,
        alias,
        routeKey,
        manifestPath,
        agentPath,
        pid: process.pid,
        startedAt,
        startedAtMs,
        runId,
        runStartedAtMs,
        waveIndex,
        sequencePhase: hasWaveBarrier ? 'waiting-barrier' : 'active',
        sequencePhaseStartedAt: startedAt,
        sequencePhaseStartedAtMs: startedAtMs,
        // Diagnostic only. A status reader must never follow these references.
        barrierStatuses: waitForStatuses.map((entry) => ({
            file: path.basename(entry.path),
            waveIndex: entry.waveIndex,
            directDependency: entry.directDependency,
        })),
    };
    publishStatus({ ...baseStatus, state: 'starting' });

    console.log(`[no-wait] ${shortAgent}: starting background launch (pid ${process.pid})`);

    try {
        await waitForNoWaitStatusBarrier(waitForStatuses, {
            runId,
            runStartedAtMs,
            waveIndex,
        });
        if (hasWaveBarrier) {
            const sequencePhaseStartedAtMs = Date.now();
            baseStatus = {
                ...baseStatus,
                sequencePhase: 'active',
                sequencePhaseStartedAt: new Date(sequencePhaseStartedAtMs).toISOString(),
                sequencePhaseStartedAtMs,
            };
            publishStatus({ ...baseStatus, state: 'starting' });
        }
        // Warm the image cache before any lifecycle lock is taken.
        // `ensureAgentService` resolves the same image under the workspace
        // mutation lease, so a cold pull there blocks every peer worker until
        // its lease timeout. Pulling here is idempotent and lock-free; the
        // authoritative resolution (including the catalog image for LLM
        // runtimes and the local-build fallback) still happens inside the
        // transaction, so a failure here is never fatal on its own.
        //
        // A pull is still a cache mutation, and the manifest can change while
        // this worker sits behind its wave barrier. Re-assert the admission
        // immediately before pulling so a superseded or denied launch cannot
        // fetch an image on the strength of a stale admission.
        assertRuntimeAdmissionCurrent(runtimeAdmission, {
            manifestBytes: fs.readFileSync(manifestPath),
            profileName: admittedProfileResolution.resolvedProfileName,
            runtimeKind: admittedRuntimeKind,
        });
        prefetchNoWaitRuntimeImage({
            manifest: admittedManifest,
            profileConfig: admittedProfileResolution.profileConfig,
            runtime: admittedRuntime,
            runtimeKind: admittedRuntimeKind,
            agentName: shortAgent,
            repoName,
        });

        const expectedIdentity = Object.freeze({
            ...immutableIdentity,
            agentPath,
        });
        await runNoWaitLifecycleTransaction(expectedIdentity, {
            // A consumer becomes eligible when its declared producers are
            // ready. Keep the routing generation that proved those producers
            // stable until the consumer itself passes readiness; unrelated
            // workers may continue cold preparation but cannot interrupt its
            // bootstrap with a fail-closed route publication.
            retainLifecycleLocksThroughReadiness: hasWaveBarrier,
            capture(lifecycle) {
                const manifest = lifecycle.manifest;
                const activeProfile = String(lifecycle.record.profile || '');
                if (profileName && activeProfile && profileName !== activeProfile) {
                    throw new Error(`no-wait lifecycle profile changed before launch for '${routeKey}'`);
                }
                if (routerPort && Number(routerPort) !== lifecycle.routerPort) {
                    throw new Error(`no-wait lifecycle Router port changed before launch for '${routeKey}'`);
                }
                const profileResolution = resolveManifestRuntimeProfile(manifest, {
                    agentName: `${repoName}/${shortAgent}`,
                    profileName: activeProfile || profileName || undefined,
                    path: `manifest(${repoName}/${shortAgent})`,
                });
                if (!isDeepStrictEqual(manifest, admittedManifest)
                    || profileResolution.resolvedProfileName
                        !== admittedProfileResolution.resolvedProfileName) {
                    const changed = new Error(
                        `no-wait runtime input changed before launch for '${routeKey}'`,
                    );
                    changed.code = 'PLOINKY_RUNTIME_INPUT_CHANGED';
                    changed.status = 409;
                    throw changed;
                }
                assertRuntimeAdmissionCurrent(runtimeAdmission, {
                    manifestBytes: fs.readFileSync(manifestPath),
                    profileName: profileResolution.resolvedProfileName,
                    runtimeKind: admittedRuntimeKind,
                });
                const routerEndpoint = resolveRouterEndpoint(profileResolution.network.mode, {
                    explicitPort: lifecycle.routerPort || undefined,
                });
                // A ready host/none runtime is adopted only when it already
                // uses the desired immutable dependency generation; otherwise
                // the ensure path replaces it. Undeterminable means ensure.
                let dependencyProblem;
                try {
                    dependencyProblem = admittedRuntimeDependencyProblem({
                        agentName: shortAgent,
                        manifest,
                        profileConfig: profileResolution.profileConfig,
                        record: lifecycle.record,
                        containerName,
                    });
                } catch (error) {
                    dependencyProblem = `dependency generation check failed: ${error?.message || error}`;
                }
                const adopted = lifecycle.targetState === 'ready'
                    && !dependencyProblem
                    && !manifest['link-install']?.length
                    && !['default', 'bridge'].includes(profileResolution.network.mode);
                return {
                    manifest,
                    profileResolution,
                    routerEndpoint,
                    adopted,
                    requiresEnsure: !adopted,
                    ...(adopted ? {
                        runtimeResult: {
                            containerName,
                            containerId: lifecycle.record.containerId,
                            hostPort: Number(lifecycle.route.hostPort),
                            registryRecord: lifecycle.record,
                        },
                    } : {}),
                };
            },
            async ensure(lifecycle, context, networkLifecycleCapability) {
                const ensureOptions = {
                    containerName,
                    alias: alias || undefined,
                    profileName: context.profileResolution.resolvedProfileName,
                    profileResolution: context.profileResolution,
                    routerEndpoint: context.routerEndpoint,
                    forceRecreate: args.forceRecreate === '1',
                    forceRecreateReason: 'runtime identity rotated earlier in this start',
                    preservePreparedRegistryRecord: true,
                    monitorNoWaitLaunch: true,
                    instanceId: lifecycle.record.instanceId,
                    enableGeneration: lifecycle.record.enableGeneration,
                    networkLifecycleCapability,
                };
                const launch = () => dockerSvc.ensureAgentService(
                    shortAgent,
                    context.manifest,
                    agentPath,
                    ensureOptions,
                );
                return context.profileResolution.network.mode === 'host'
                    ? launchNoWaitHostRuntime(expectedIdentity, lifecycle, launch)
                    : launch();
            },
            readiness(lifecycle, context, result) {
                return waitForNoWaitReadiness({
                    manifest: context.manifest,
                    profileConfig: context.profileResolution.profileConfig,
                    shortAgent,
                    containerName: result?.containerName || containerName,
                    hostPort: result?.hostPort,
                    runtimeResult: result,
                    networkMode: context.profileResolution.network.mode,
                    generationDigest: lifecycle.generationDigest,
                    // A sandbox runtime has no container logs, and resolving a
                    // container engine on a host without one would exit the
                    // process before cleanup or a terminal status could run.
                    runtime: admittedRuntime,
                    runtimeKind: admittedRuntimeKind,
                });
            },
            revalidate(initialLifecycle, currentLifecycle) {
                return initialLifecycle.targetState === 'ready'
                    ? assertNoWaitAdoptionStillCurrent(
                        initialLifecycle,
                        currentLifecycle,
                        expectedIdentity,
                    )
                    : assertNoWaitLifecycleRebase(
                        initialLifecycle,
                        currentLifecycle,
                        expectedIdentity,
                    );
            },
            inspectRuntime(result, context, lifecycle, _networkLifecycleCapability, {
                cleanup = false,
            } = {}) {
                const resolvedContainerName = result?.containerName || containerName;
                if (resolvedContainerName !== containerName) {
                    throw new Error(
                        `no-wait runtime resolved an unexpected container identity for '${routeKey}'`,
                    );
                }
                assertNoWaitRegistryRecord(
                    result?.registryRecord,
                    lifecycle.record,
                    expectedIdentity,
                );
                return assertNoWaitRuntimeStillExact(result, {
                    profileResolution: context.profileResolution,
                    expectedIdentity,
                }, {
                    // A failed runtime may have exited before readiness can
                    // initiate cleanup. Its immutable container contract and
                    // ID still authorize exact task-owned removal; liveness is
                    // required only on the publication path.
                    requireRunning: !cleanup,
                });
            },
            async activate(lifecycle, context, result, {
                networkLifecycleCapability,
                onCommitted,
            }) {
                const resolvedContainerName = result?.containerName || containerName;
                const hostPort = result?.hostPort;
                const routedHostPort = context.profileResolution.network.mode === 'none'
                    ? null
                    : hostPort || null;
                await verifyMpsRuntimeReady(result);
                if (!context.adopted) {
                    await upsertRoute(routeKey, {
                        container: resolvedContainerName,
                        hostPath: agentPath,
                        repo: repoName,
                        agent: shortAgent,
                        ...(alias ? { alias } : {}),
                        hostPort: routedHostPort,
                    }, {
                        containerName: resolvedContainerName,
                        registryRecord: result.registryRecord,
                        expectedIdentity,
                        expectedLifecycle: lifecycle,
                        expectedSelector: {
                            generation: lifecycle.generationDigest,
                            activationId: lifecycle.selectorActivationId,
                        },
                        preparationLease: result?.preparationLease,
                        networkLifecycleCapability,
                    });
                }
                onCommitted();
                await acknowledgeMpsRuntimeReady(result);
                if (result?.durableCandidate) {
                    try { retireRuntimeCandidate(result.durableCandidate); } catch (error) {
                        console.warn(`[no-wait] ${shortAgent}: runtime committed; candidate receipt retained: ${error.message}`);
                    }
                }
                const finishedAtMs = Date.now();
                publishStatus({
                    ...baseStatus,
                    state: 'running',
                    finishedAt: new Date(finishedAtMs).toISOString(),
                    finishedAtMs,
                    container: resolvedContainerName,
                    hostPort: routedHostPort,
                    ...(context.adopted ? { adopted: true } : {}),
                });
                console.log(context.adopted
                    ? `[no-wait] ${shortAgent}: adopted existing ready runtime (container=${containerName}, hostPort=${routedHostPort})`
                    : `[no-wait] ${shortAgent}: launch succeeded (container=${resolvedContainerName}${hostPort ? `, hostPort=${hostPort}` : ''})`);
            },
        });
    } catch (err) {
        const failure = err instanceof Error ? err : new Error(String(err));
        const finishedAtMs = Date.now();
        const finishedAt = new Date(finishedAtMs).toISOString();
        const redactFailure = (value) => boundedFailureText(redactNoWaitDiagnostics(value, {
            manifest: admittedManifest,
            profileConfig: admittedProfileResolution.profileConfig,
        }));
        // Carry the readiness probe's own output and the runtime log tail into
        // the terminal status. Cleanup has already removed the container by
        // now, so this is the only surviving explanation of the failure.
        const error = noWaitFailureError(failure, {
            message: redactFailure(failure.message),
            stack: failure.stack ? redactFailure(failure.stack) : null,
            ...(failure.readinessDetail ? { readinessDetail: failure.readinessDetail } : {}),
            ...(failure.runtimeLogTail ? { runtimeLogTail: failure.runtimeLogTail } : {}),
        }, { key: containerName, ref: `${repoName}/${shortAgent}`, alias: alias || null });
        const terminal = publishStatus({
            ...baseStatus,
            state: 'failed',
            finishedAt,
            finishedAtMs,
            error
        });
        console.log(`[no-wait] ${shortAgent}: terminal status ${JSON.stringify(terminal)}`);
        if (failure.readinessDetail) {
            console.error(`[no-wait] ${shortAgent}: readiness output:\n${failure.readinessDetail}`);
        }
        if (failure.runtimeLogTail) {
            console.error(`[no-wait] ${shortAgent}: runtime log tail:\n${failure.runtimeLogTail}`);
        }
        console.error(`[no-wait] ${shortAgent}: launch failed: ${error.message}`);
        if (error.stack) console.error(error.stack);
        process.exit(1);
    }
}

// Node gives import.meta.url the real path, while argv[1] keeps a symlinked path
// as typed, so a run through a symlinked checkout also compares the real path.
function invokedAsMain() {
    if (!process.argv[1]) return false;
    const invokedPath = path.resolve(process.argv[1]);
    const modulePath = fileURLToPath(import.meta.url);
    if (invokedPath === modulePath) return true;
    try { return fs.realpathSync(invokedPath) === modulePath; } catch { return false; }
}

if (invokedAsMain()) {
    withDependencyRefresh('start', () => main()).catch((err) => {
        console.error(sanitizeDiagnosticText(
            `[no-wait] worker crashed: ${sanitizeDiagnosticText(err)}`,
            { singleLine: true },
        ));
        if (err?.stack) console.error(sanitizeDiagnosticText(err.stack));
        process.exit(1);
    });
}
