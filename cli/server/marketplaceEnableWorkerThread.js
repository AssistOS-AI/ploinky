import { parentPort, workerData } from 'node:worker_threads';

import { enableAgent } from '../utils/agents.js';
import { findEnabledDirectiveRecord } from '../utils/runtime/bootstrapManifest.js';
import { findHardwareOutcome } from '../sandbox/hardwareLimits/errors.mjs';
import { findTargetedRefusal } from '../sandbox/targetedLifecycle.mjs';
import { withHeldOrAcquiredWorkspaceMutationLease } from '../utils/runtime/maintenanceLocks.js';
import { withDependencyRefresh } from '../utils/dependencies/dependencyRefresh.mjs';
import { readAgentRegistrySnapshot } from '../utils/agentRegistrySnapshot.js';
import { lifecycleFailureCause, resolveLifecycleInstance } from './authHandlers/marketplaceAgentLifecycle.mjs';
import { delegatedTargetAgentDir, normalizeDelegatedLifecycleOption, recheckDelegatedSources } from '../sandbox/delegatedLifecycle.mjs';
import { loadActiveEdgeRoutingGeneration } from '../sandbox/edgeGeneration.js';
import { PLOINKY_WORKSPACE_ROOT } from '../utils/config.js';

function boundedString(value, fallback = '') {
    const text = String(value || '').trim();
    return (text || fallback).slice(0, 512);
}

export function serializeError(error, depth = 0) {
    const serialized = {
        message: boundedString(error?.message, 'Marketplace agent activation failed.'),
    };
    if (typeof error?.code === 'string' && error.code) serialized.code = error.code;
    if (Number.isInteger(error?.status)) serialized.status = error.status;
    // The typed hardware outcome travels as validated bounded fields, never
    // as text to be parsed back (plan §9.2).
    const hardwareOutcome = depth === 0 ? findHardwareOutcome(error) : null;
    if (hardwareOutcome) serialized.hardwareOutcome = hardwareOutcome;
    if (depth < 4 && error?.cause) serialized.cause = serializeError(error.cause, depth + 1);
    return serialized;
}

// One enable request, run under the workspace lease its caller holds. A
// dependency request (`ifMissing`) looks for its record here, under the lease,
// so two concurrent enables can never create the same instance twice.
export async function runMarketplaceEnableRequest(data, {
    enableAgent: enable = enableAgent,
    findEnabledRecord = findEnabledDirectiveRecord,
} = {}) {
    const agentRef = boundedString(data?.agentRef);
    const mode = boundedString(data?.mode);
    const alias = boundedString(data?.alias);
    const profile = boundedString(data?.profile);
    const repoName = agentRef.split('/')[0] || '';
    if (data?.ifMissing === true && findEnabledRecord({ spec: agentRef, alias })) {
        return { status: 'already-enabled' };
    }
    const args = [
        agentRef,
        mode || undefined,
        mode === 'devel' ? repoName : undefined,
    ];
    if (alias || profile) args.push(alias || undefined, undefined, { profile: profile || undefined });
    return enable(...args);
}

// The CLI runs a reinstall in this scope too: its dependency rebuild request is
// only seen inside it. The Router that runs this worker is up.
export function reinstallFromRouter(reinstall) {
    return (key, options) => withDependencyRefresh('reinstall', () => reinstall(key, { routerRunning: true, ...options }));
}

// A refusal of the one-instance boundary is a refusal of the request: the caller
// reads its own code, message and status, not those of the routine around it.
export function serializeLifecycleError(error) {
    const refusal = findTargetedRefusal(error);
    if (!refusal) return { ...serializeError(error), ...(error?.marketplaceRefusal === true ? { marketplaceRefusal: true } : {}) };
    return { ...serializeError(refusal), marketplaceRefusal: true };
}

// The current verified generation, or null when none is active.
function activeGenerationSnapshot() {
    try { return loadActiveEdgeRoutingGeneration().generation; } catch (_) { return null; }
}

// One restart or reinstall, under the workspace lease its caller holds. The
// instance is resolved here, under that lease, so a change that finished while
// this request waited is seen; the routine itself gets the exact registry key.
// A delegated request (an agent acting for a working folder) is checked again
// here: the scope rule on the current generation's route of that instance, with
// sources identical to the ones admitted when the request arrived.
export async function runMarketplaceLifecycleRequest(data, {
    loadRegistry = readAgentRegistrySnapshot,
    loadRestart = async () => (await import('../commands/agentRestart.js')).restartEnabledAgent,
    loadReinstall = async () => {
        const { reinstallAgent } = await import('../commands/workspaceUtil.js');
        return reinstallFromRouter(reinstallAgent);
    },
    loadSnapshot = activeGenerationSnapshot,
    workspaceRoot = PLOINKY_WORKSPACE_ROOT,
} = {}) {
    const delegatedLifecycle = data?.delegatedLifecycle === undefined ? null : normalizeDelegatedLifecycleOption(data.delegatedLifecycle);
    const target = { agentRef: boundedString(data?.agentRef), alias: boundedString(data?.alias) };
    const { containerName, record } = resolveLifecycleInstance(loadRegistry(), target);
    if (delegatedLifecycle) {
        recheckDelegatedSources({
            workingFolder: delegatedLifecycle.workingFolder, workspaceRoot,
            agentDir: delegatedTargetAgentDir(loadSnapshot(), containerName),
            agentRef: `${record.repoName}/${record.agentName}`,
            callerPrincipal: delegatedLifecycle.callerPrincipal, admitted: delegatedLifecycle.admitted,
        });
    }
    const run = data.action === 'restart' ? await loadRestart() : await loadReinstall();
    await run(containerName, delegatedLifecycle ? { targetedOnly: true, delegatedLifecycle } : { targetedOnly: true });
    return { ...target, containerName: resolveLifecycleInstance(loadRegistry(), target).containerName };
}

function runUnderLease(run) {
    return (lease) => {
        parentPort?.postMessage({ type: 'workspace-lease', token: lease.token });
        return run();
    };
}

if (parentPort) try {
    const operationId = boundedString(workerData?.operationId);
    if (!/^[0-9a-f-]{36}$/.test(operationId)) throw new Error('Marketplace worker operation identity is missing.');
    // An abnormal thread end cannot prove its subprocesses or installer
    // containers stopped. Such a lease survives owner death until Box recovery.
    let result;
    if (workerData.action === 'restart') {
        result = await withHeldOrAcquiredWorkspaceMutationLease({
            operation: `marketplace-restart:${operationId}`, requireQuiescenceOnOwnerDeath: true,
        }, runUnderLease(() => runMarketplaceLifecycleRequest(workerData)));
    } else if (workerData.action === 'reinstall') {
        result = await withHeldOrAcquiredWorkspaceMutationLease({
            operation: `marketplace-reinstall:${operationId}`, requireQuiescenceOnOwnerDeath: true,
        }, runUnderLease(() => runMarketplaceLifecycleRequest(workerData)));
    } else {
        result = await withHeldOrAcquiredWorkspaceMutationLease({
            operation: `marketplace-enable:${operationId}`, requireQuiescenceOnOwnerDeath: true,
        }, runUnderLease(() => runMarketplaceEnableRequest(workerData)));
    }
    parentPort?.postMessage({ ok: true, result });
} catch (error) {
    const kind = workerData?.action;
    parentPort?.postMessage({ ok: false, error: {
        ...serializeLifecycleError(error),
        ...(kind === 'restart' || kind === 'reinstall' ? { lifecycleCause: lifecycleFailureCause(error, kind) } : {}),
    } });
}
