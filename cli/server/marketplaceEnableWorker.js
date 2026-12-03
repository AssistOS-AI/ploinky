import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { resolveNoWaitBarrierTimeouts } from '../commands/noWaitProtocol.js';
import { validateHardwareOutcome } from '../sandbox/hardwareLimits/errors.mjs';
import { retainWorkspaceMutationLeaseForRecovery } from '../utils/runtime/maintenanceLocks.js';
import { normalizeDelegatedLifecycleOption } from '../sandbox/delegatedLifecycle.mjs';

const MARKETPLACE_ENABLE_WORKER_URL = new URL('./marketplaceEnableWorkerThread.js', import.meta.url);
export const MARKETPLACE_ENABLE_RECOVERY_INSTRUCTION = 'Workspace recovery is required: child processes or installer runtimes may still run. '
    + 'Stop the exact Box from its host workspace, then start it again; its mutation lease is retained.';
// Marketplace performs the same cold image installation as background startup.
// Its outer watchdog must include the sanctioned image-operation budgets.
export const MARKETPLACE_ENABLE_TIMEOUT_MS = resolveNoWaitBarrierTimeouts().activeTimeoutMs;

function boundedMessage(value, fallback) {
    const message = String(value || '').trim();
    return (message || fallback).slice(0, 512);
}

export function deserializeWorkerError(payload, depth = 0) {
    const error = new Error(boundedMessage(payload?.message, 'Marketplace agent activation failed.'));
    if (typeof payload?.code === 'string' && payload.code) error.code = payload.code;
    if (Number.isInteger(payload?.status)) error.status = payload.status;
    if (depth === 0 && payload?.hardwareOutcome !== undefined) {
        // An invalid outcome is rejected rather than degraded to text.
        try {
            error.hardwareOutcome = validateHardwareOutcome(payload.hardwareOutcome);
        } catch (cause) {
            const invalid = new Error('Marketplace enable worker returned an invalid typed outcome.', { cause });
            invalid.code = 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED';
            return invalid;
        }
        error.code = error.hardwareOutcome.code;
        if (!Number.isInteger(error.status)) error.status = error.hardwareOutcome.state === 'blocked' ? 424 : 422;
    }
    if (depth < 4 && payload?.cause && typeof payload.cause === 'object') {
        error.cause = deserializeWorkerError(payload.cause, depth + 1);
    }
    if (depth === 0 && payload?.marketplaceRefusal === true) error.marketplaceRefusal = true;
    if (depth === 0 && payload?.lifecycleCause && typeof payload.lifecycleCause === 'object') {
        const { step, errorClass, code, message } = payload.lifecycleCause;
        error.lifecycleCause = Object.freeze({
            step: String(step || 'apply').slice(0, 32), errorClass: String(errorClass || 'Error').slice(0, 64),
            code: code ? String(code).slice(0, 64) : null, message: String(message || '').slice(0, 400),
        });
    }
    return error;
}

export function runMarketplaceEnableWorker({ agentRef, mode, alias, profile, ifMissing }, options = {}) {
    const operationId = randomUUID();
    return runLifecycleWorker({
        action: 'enable', operationId, agentRef: String(agentRef || ''), mode: String(mode || ''),
        alias: String(alias || ''), profile: String(profile || ''), ifMissing: ifMissing === true,
    }, `marketplace-enable:${operationId}`, options);
}

// The delegated option travels to the thread as validated plain data, and only
// when it is given: without it the worker data is exactly as before. Only an
// absent option means none; null or any other value must be a valid option.
function delegatedWorkerData(delegatedLifecycle) {
    if (delegatedLifecycle === undefined) return {};
    const { workingFolder, callerPrincipal, admitted } = normalizeDelegatedLifecycleOption(delegatedLifecycle);
    const identity = (value) => (value ? { path: value.path, dev: value.dev, ino: value.ino } : null);
    return { delegatedLifecycle: { workingFolder, callerPrincipal, admitted: {
        agentDir: identity(admitted.agentDir), codePath: identity(admitted.codePath), skillsPath: identity(admitted.skillsPath),
    } } };
}

// Restart or reinstall one enabled instance, in the same kind of worker.
export function runMarketplaceRestartWorker({ agentRef, alias, delegatedLifecycle }, options = {}) {
    let delegated;
    try { delegated = delegatedWorkerData(delegatedLifecycle); } catch (error) { return Promise.reject(error); }
    const operationId = randomUUID();
    return runLifecycleWorker({ action: 'restart', operationId, agentRef: String(agentRef || ''), alias: String(alias || ''), ...delegated },
        `marketplace-restart:${operationId}`, options);
}

export function runMarketplaceReinstallWorker({ agentRef, alias, delegatedLifecycle }, options = {}) {
    let delegated;
    try { delegated = delegatedWorkerData(delegatedLifecycle); } catch (error) { return Promise.reject(error); }
    const operationId = randomUUID();
    return runLifecycleWorker({ action: 'reinstall', operationId, agentRef: String(agentRef || ''), alias: String(alias || ''), ...delegated },
        `marketplace-reinstall:${operationId}`, options);
}

// `operation` is the lease name the thread takes: its retention needs the same name.
function runLifecycleWorker(data, operation, {
    WorkerClass = Worker,
    workerUrl = MARKETPLACE_ENABLE_WORKER_URL,
    timeoutMs = MARKETPLACE_ENABLE_TIMEOUT_MS,
    retainLease = retainWorkspaceMutationLeaseForRecovery,
} = {}) {
    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs))
        ? Math.max(1, Math.floor(Number(timeoutMs)))
        : MARKETPLACE_ENABLE_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
        let settled = false;
        let leaseToken = null;
        let abnormalEnd = false;
        const retainWorkerLease = () => {
            try { retainLease({ token: leaseToken, operation }, 'Marketplace worker ended without descendant quiescence'); } catch (_) {}
        };
        const recoveryError = (error) => {
            abnormalEnd = true;
            retainWorkerLease();
            error.recoveryRequired = true;
            error.message += ` ${MARKETPLACE_ENABLE_RECOVERY_INSTRUCTION}`;
            return error;
        };
        const worker = new WorkerClass(workerUrl, {
            workerData: data,
            stdout: true,
            stderr: true,
        });
        worker.stdout?.resume?.();
        worker.stderr?.resume?.();

        const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            callback(value);
        };

        worker.on('message', (message) => {
            if (message?.type === 'workspace-lease') {
                leaseToken = typeof message.token === 'string' ? message.token : null;
                if (abnormalEnd) retainWorkerLease();
                return;
            }
            if (settled) return;
            // Health probes publish progress on the same parent port. Only the
            // activation result may complete the Marketplace mutation.
            if (message?.type === 'log') return;
            if (message?.ok === true) {
                // The worker released its own lease before reporting.
                leaseToken = null;
                finish(resolve, message.result);
                return;
            }
            if (message?.ok === false) {
                leaseToken = null;
                finish(reject, deserializeWorkerError(message.error));
                return;
            }
            const error = new Error('Marketplace enable worker returned an invalid response.');
            error.code = 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED';
            finish(reject, recoveryError(error));
            Promise.resolve(worker.terminate?.()).catch(() => {});
        });
        worker.once('error', (cause) => {
            const error = new Error('Marketplace enable worker failed.', { cause });
            error.code = 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED';
            finish(reject, recoveryError(error));
        });
        worker.once('exit', (code) => {
            if (abnormalEnd) retainWorkerLease();
            if (settled) return;
            const error = new Error(`Marketplace enable worker exited before completion (${code}).`);
            error.code = 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED';
            finish(reject, recoveryError(error));
        });

        const timer = setTimeout(() => {
            const error = new Error(`Marketplace agent activation exceeded ${effectiveTimeoutMs}ms.`);
            error.code = 'PLOINKY_MARKETPLACE_ENABLE_TIMEOUT';
            error.status = 504;
            recoveryError(error);
            Promise.resolve(worker.terminate?.()).then(retainWorkerLease, retainWorkerLease);
            finish(reject, error);
        }, effectiveTimeoutMs);
        timer.unref?.();
    });
}

export default runMarketplaceEnableWorker;
