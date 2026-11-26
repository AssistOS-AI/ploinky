import { inspectExactContainer, removeExactRegisteredContainer } from '../../sandbox/docker/containerFleet.js';
import { IMMUTABLE_CONTAINER_ID, OCI_LOG_RUNTIMES, assertExactContainerOwnership, containerLabelsOf }
    from '../../sandbox/docker/containerOwnership.js';
import { isSandboxRuntime, probeContainerRuntime } from '../../sandbox/docker/common.js';
import { clearLivenessState } from '../../sandbox/docker/healthProbes.js';
import { observeSandboxRuntime, stopExactSandboxProcess } from '../../sandbox/bwrap/bwrapFleet.js';
import { NETWORK_LABELS, workspaceNetworkIdentity } from '../../sandbox/networkIdentity.js';
import { readRuntimeCandidate, retireRuntimeCandidate } from '../../sandbox/runtimeCandidateStore.js';
import { readRuntimePredecessor } from '../../sandbox/runtimePredecessorStore.js';
import { withNetworkLifecycleLock } from '../../sandbox/networkLifecycle.js';
import { readAgentRegistrySnapshot } from '../../utils/agentRegistrySnapshot.js';
import { withHeldOrAcquiredWorkspaceMutationLease } from '../../utils/runtime/maintenanceLocks.js';
import { mergeRoutingConfig } from '../../server/routingFile.js';
import { inspectLiveNoWaitWorkers } from '../noWaitRunSettlement.js';

const tupleMatches = (left, right) => left?.instanceId && left.enableGeneration
    && left.instanceId === right?.instanceId && left.enableGeneration === right?.enableGeneration;
const stoppedUnproven = () => new Error('restore_stopped_runtime_unproven');
const ownershipUnproven = () => new Error('stopped_runtime_ownership_unproven');

export function inspectStoppedRuntimeSlots(key, record, {
    launches = [], inspect = inspectExactContainer, probeRuntime = probeContainerRuntime, observeSandbox = observeSandboxRuntime,
} = {}) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(key) || record?.type !== 'agent') throw stoppedUnproven();
    const native = observeSandbox(key);
    if (!['absent', 'live-exact'].includes(native.state)) throw stoppedUnproven();
    const runtimes = new Set([probeRuntime(), record.runtime, ...launches.map(launch => launch.runtime)]
        .filter(runtime => OCI_LOG_RUNTIMES.includes(runtime)));
    const containers = [];
    for (const runtime of runtimes) {
        // The slot name is a read-only absence check. It never authorizes a signal.
        const observed = inspect(runtime, key);
        if (!observed) continue;
        if (String(observed.Name || '').replace(/^\//, '') !== key
            || typeof observed.State?.Running !== 'boolean' || observed.State.Restarting === true) throw stoppedUnproven();
        if (observed.State.Running) containers.push({ runtime, observed });
    }
    return { native, containers };
}

function proveStopped({ native, containers }) {
    if (native.state !== 'absent' || containers.length) throw stoppedUnproven();
}

export function assertStoppedRuntimeKeys(keys, { workspaceRoot, launches = [], readRegistry = readAgentRegistrySnapshot,
    inspectSlots = inspectStoppedRuntimeSlots, readWorkers = inspectLiveNoWaitWorkers,
} = {}) {
    if (!keys.length) return;
    if (readWorkers().some(worker => keys.includes(worker.containerName))) throw stoppedUnproven();
    const registry = readRegistry({ workspaceRoot });
    for (const key of keys) proveStopped(inspectSlots(key, registry[key], { launches: launches.filter(entry => entry.key === key) }));
}

export async function restoreStoppedRuntimeKeys(keys, owned, {
    workspaceRoot, withdrawRoutes = false, readRegistry = readAgentRegistrySnapshot, readWorkers = inspectLiveNoWaitWorkers,
    inspectSlots = inspectStoppedRuntimeSlots, stopNative = stopExactSandboxProcess, removeContainer = removeExactRegisteredContainer,
    readCandidate = readRuntimeCandidate, readPredecessor = readRuntimePredecessor,
    retireCandidate = retireRuntimeCandidate, clearLiveness = clearLivenessState,
    withWorkspaceLease = withHeldOrAcquiredWorkspaceMutationLease, withNetworkLock = withNetworkLifecycleLock,
} = {}) {
    await withWorkspaceLease({ operation: 'workspace-restart', instances: keys }, () => withNetworkLock(async () => {
        if (readWorkers().some(worker => keys.includes(worker.containerName))) throw stoppedUnproven();
        const registry = readRegistry({ workspaceRoot });
        const workspaceHash = workspaceNetworkIdentity(workspaceRoot).hash;
        for (const key of keys) {
            const launches = owned.filter(entry => entry.key === key && entry.containerName === key);
            const record = registry[key];
            const { native, containers } = inspectSlots(key, record, { launches });
            if (native.state === 'live-exact') {
                const launch = launches.find(entry => isSandboxRuntime(entry.runtime) && tupleMatches(entry, native.record));
                if (!launch) throw ownershipUnproven();
                const outcome = stopNative(key, launch);
                if (!['absent', 'stopped'].includes(outcome.state)) throw stoppedUnproven();
            }
            for (const { runtime, observed } of containers) {
                const labels = containerLabelsOf(observed);
                const launch = launches.find(entry => entry.runtime === runtime && tupleMatches(entry, {
                    instanceId: labels[NETWORK_LABELS.instanceId], enableGeneration: labels[NETWORK_LABELS.enableGeneration],
                }));
                const containerId = String(observed.Id || observed.ID || '');
                if (!launch || !IMMUTABLE_CONTAINER_ID.test(containerId)) throw ownershipUnproven();
                const recordedId = record.containerId ?? '';
                if (typeof recordedId !== 'string'
                    || (recordedId && (!IMMUTABLE_CONTAINER_ID.test(recordedId) || record.runtime !== runtime))) {
                    throw ownershipUnproven();
                }
                const ownership = { type: 'agent', repoName: record.repoName, agentName: record.agentName,
                    alias: record.alias, runtime, instanceId: launch.instanceId, enableGeneration: launch.enableGeneration };
                const candidate = readCandidate(key, ownership, { workspaceRoot });
                const registered = tupleMatches(record, launch) ? record
                    : recordedId === containerId ? readPredecessor(key, record, { workspaceRoot })?.predecessor : null;
                if (candidate) {
                    if (candidate.containerId !== containerId
                        || (!recordedId && (!tupleMatches(registered, launch) || candidate.predecessorContainerId))
                        || (recordedId === containerId && !tupleMatches(registered, launch))
                        || (recordedId && recordedId !== containerId && recordedId !== candidate.predecessorContainerId)) {
                        throw ownershipUnproven();
                    }
                } else if (!tupleMatches(registered, launch) || (registered.runtime && registered.runtime !== runtime)
                    || (recordedId && recordedId !== containerId)) {
                    throw ownershipUnproven();
                }
                const exact = candidate?.registryRecord ?? registered;
                assertExactContainerOwnership(key, exact, observed, containerId, workspaceHash);
                // An unpublished record reaches the canonical recovery path
                // without a guessed ID, so it must prove its launch identity.
                const removed = removeContainer(key, exact, { runtime, recoverIncompleteIdentity: true });
                if (!removed.removed && removed.state !== 'absent') throw stoppedUnproven();
                if (candidate) retireCandidate(candidate, { workspaceRoot });
            }
            proveStopped(inspectSlots(key, record, { launches }));
            clearLiveness(key);
        }
        if (withdrawRoutes) {
            await mergeRoutingConfig(cfg => {
                for (const route of Object.values(cfg.routes || {})) {
                    if (!keys.includes(route?.container)) continue;
                    delete route.hostPort;
                    delete route.serviceTargets;
                }
            }, { reason: 'agent-update-rollback-stop' });
        }
    }));
}
