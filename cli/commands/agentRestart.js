import fs from 'fs';
import path from 'path';

import * as agentsSvc from '../utils/agents.js';
import { findAgent } from '../utils/utils.js';
import { resolveManifestRuntimeProfile } from '../utils/runtime/profileService.js';
import { withHeldOrAcquiredWorkspaceMutationLease, withMaintenanceLock } from '../utils/runtime/maintenanceLocks.js';
import { resolveRouterEndpoint } from '../sandbox/routerPort.js';
import { captureTargetedPublication } from '../sandbox/edgeGeneration.js';
import { withNetworkLifecycleLock } from '../sandbox/networkLifecycle.js';
import { getRuntimeForAgent, isSandboxRuntime } from '../sandbox/docker/common.js';
import { isBwrapProcessRunning, registeredRuntimeTuple } from '../sandbox/bwrap/bwrapFleet.js';
import {
    containerExists,
    ensureAgentService,
    getAgentContainerName,
    getRuntime,
    isContainerRunning,
} from '../sandbox/docker/index.js';
import { reconcileExactHardwareInstance } from '../sandbox/hardwareLimits/reconcile.mjs';
import { DELEGATED_CONTAINER_RUNTIMES, delegatedLifecycleRefusal, normalizeDelegatedLifecycleOption } from '../sandbox/delegatedLifecycle.mjs';
import { wrapPreservingHardwareCause } from '../sandbox/hardwareLimits/errors.mjs';
import { ACCEPT_FAILED_DRAIN_FLAG, refreshRouteAgentPath } from './targetedAgentRestart.js';
import {
    activatePreparedRuntimeAfterReadiness,
    admitDirectAgentRuntimeManifest,
    cleanupFailedPreparedRuntime,
    waitForManifestReadiness,
} from './workspaceUtil.js';

// Restart acquires the workspace mutation lease before the per-runtime
// maintenance lock (the same order as reinstall), so dependency preparation
// reuses the held lease and no maintenance lock is held while waiting.
function withRestartLocks(containerName, lockOptions, fn) {
    return withHeldOrAcquiredWorkspaceMutationLease(
        { operation: `${lockOptions?.operation || 'restart'}:${containerName}` },
        () => withMaintenanceLock(containerName, lockOptions, fn),
    );
}

// The targeted restart of one enabled agent: the CLI `restart <agent>` command
// and the Marketplace Restart action. It never enables or installs anything,
// and only the CLI operator can accept a refused drain. `targetedOnly`
// (Marketplace) refuses rather than changing any other agent.
// `delegatedLifecycle` (an agent acting for a working folder) also requires the
// admitted sources and refuses host hooks, host sandboxes, privileges and GPUs.
export async function restartEnabledAgent(target, { acceptedFailedDrain = null, targetedOnly = false, delegatedLifecycle: delegatedInput } = {}) {
    const agentName = target;
    const delegatedLifecycle = delegatedInput === undefined ? null : normalizeDelegatedLifecycleOption(delegatedInput);
    if (delegatedLifecycle && (!targetedOnly || acceptedFailedDrain)) {
        throw new Error('A delegated restart must be targeted and cannot accept a refused drain.');
    }
    let registryRecord = null;
    try {
        registryRecord = agentsSvc.resolveEnabledAgentRecord(agentName, { forRestart: true });
    } catch (err) {
        throw new Error(err?.message || String(err));
    }
    let resolved;
    try {
        const lookup = registryRecord
            ? `${registryRecord.record.repoName}/${registryRecord.record.agentName}`
            : agentName;
        resolved = findAgent(lookup);
    } catch (err) {
        throw new Error(err?.message || `Agent '${agentName}' not found.`);
    }

    // Read manifest and determine runtime
    let manifest;
    let manifestBytes;
    try {
        manifestBytes = fs.readFileSync(resolved.manifestPath);
        manifest = JSON.parse(manifestBytes.toString('utf8'));
    } catch (err) {
        throw new Error(`Failed to read manifest for '${agentName}': ${err?.message || err}`);
    }

    const profileResolution = resolveManifestRuntimeProfile(manifest, {
        agentName: `${registryRecord?.record?.repoName || resolved.repo}/${resolved.shortAgentName}`,
        profileName: registryRecord?.record?.profile || undefined,
        path: `manifest(${registryRecord?.record?.repoName || resolved.repo}/${resolved.shortAgentName})`,
    });
    const directAdmission = admitDirectAgentRuntimeManifest(manifest, {
        manifestPath: resolved.manifestPath,
        manifestBytes,
        agentId: `${registryRecord?.record?.repoName || resolved.repo}/${resolved.shortAgentName}`,
        profileName: profileResolution.resolvedProfileName,
        instanceKey: registryRecord?.containerName,
        alias: registryRecord?.record?.alias || '',
    });
    const routerEndpoint = resolveRouterEndpoint(profileResolution.network.mode);

    const agentRuntime = getRuntimeForAgent(manifest);
    // A host sandbox is spawned directly, so a delegated restart refuses it before any lock.
    if (delegatedLifecycle && !DELEGATED_CONTAINER_RUNTIMES.includes(agentRuntime)) throw delegatedLifecycleRefusal('runtime_unsupported');
    // Decided under the lifecycle locks, before the runtime is touched.
    const targetedOptions = (exactContainerName) => (targetedOnly ? {
        targetedOnly,
        targetedPublication: captureTargetedPublication({
            containerName: exactContainerName, agentPath: path.dirname(resolved.manifestPath), manifest,
            requireCurrentManifests: isSandboxRuntime(agentRuntime),
        }),
    } : {});
    const containerName = registryRecord?.containerName || getAgentContainerName(resolved.shortAgentName, resolved.repo);

    if (acceptedFailedDrain && isSandboxRuntime(agentRuntime)) {
        throw new Error(`${ACCEPT_FAILED_DRAIN_FLAG} applies only to a managed container; ${agentRuntime} runtimes have no targeted drain.`);
    }
    if (isSandboxRuntime(agentRuntime)) {
        // Sandbox restart: stop process, then re-create via ensureAgentService
        const bwrapRunning = Boolean(
            registryRecord?.record?.instanceId
            && registryRecord?.record?.enableGeneration,
        ) && isBwrapProcessRunning(containerName, {
            instanceId: registryRecord.record.instanceId,
            enableGeneration: registryRecord.record.enableGeneration,
        });
        const containerAlsoRunning = isContainerRunning(containerName);
        const containerPresent = containerAlsoRunning || containerExists(containerName) || Boolean(registryRecord?.containerName);
        if (!bwrapRunning && !containerPresent) {
            throw new Error(`Agent '${agentName}' has no existing container. Run 'ploinky reinstall ${agentName}'.`);
        }

        if (!bwrapRunning && !containerAlsoRunning && containerPresent) {
            console.log(`Starting (${agentRuntime}) agent '${agentName}'...`);
            try {
                await withRestartLocks(containerName, {
                    operation: 'start',
                    metadata: {
                        agent: resolved.shortAgentName,
                        repo: resolved.repo,
                    },
                }, async () => withNetworkLifecycleLock(async (networkLifecycleCapability) => {
                    const targeted = targetedOptions(containerName);
                    await refreshRouteAgentPath({
                        routeKey: registryRecord?.record?.alias || resolved.shortAgentName,
                        containerName,
                        agentPath: path.dirname(resolved.manifestPath),
                        networkLifecycleCapability,
                    });
                    const result = await ensureAgentService(resolved.shortAgentName, manifest, path.dirname(resolved.manifestPath), {
                        containerName,
                        alias: registryRecord?.record?.alias,
                        profileName: profileResolution.resolvedProfileName,
                        profileResolution,
                        routerEndpoint,
                        runtimeAdmission: directAdmission.runtimeAdmission,
                        networkLifecycleCapability,
                        expectedPredecessor: registeredRuntimeTuple(registryRecord?.record),
                        ...targeted,
                    });
                    try {
                        await waitForManifestReadiness({
                            key: `start:${resolved.shortAgentName}`,
                            label: resolved.shortAgentName,
                            kind: 'restart',
                            manifest,
                            route: {
                                container: result?.containerName || containerName,
                                hostPort: result?.hostPort || 0,
                            },
                        });
                        await activatePreparedRuntimeAfterReadiness({
                            result,
                            routeKey: registryRecord?.record?.alias || resolved.shortAgentName,
                            repoName: registryRecord?.record?.repoName || resolved.repo,
                            shortAgentName: resolved.shortAgentName,
                            agentPath: path.dirname(resolved.manifestPath),
                            alias: registryRecord?.record?.alias || '',
                            networkLifecycleCapability,
                        });
                    } catch (error) {
                        cleanupFailedPreparedRuntime(result, error, 'manual-start-readiness-failed');
                        throw error;
                    }
                }));
                console.log('✓ Agent started.');
            } catch (e) {
                throw new Error(`Failed to start container ${containerName}: ${e.message}`, { cause: e });
            }
            return;
        }

        console.log(`Restarting (${agentRuntime}) agent '${agentName}'...`);

        try {
            await withRestartLocks(containerName, {
                operation: 'restart',
                metadata: {
                    agent: resolved.shortAgentName,
                    repo: resolved.repo,
                },
            }, async () => withNetworkLifecycleLock(async (networkLifecycleCapability) => {
                const agentPath = path.dirname(resolved.manifestPath);
                const targeted = targetedOptions(containerName);
                await refreshRouteAgentPath({
                    routeKey: registryRecord?.record?.alias || resolved.shortAgentName,
                    containerName,
                    agentPath,
                    networkLifecycleCapability,
                });
                const restartResult = await ensureAgentService(resolved.shortAgentName, manifest, agentPath, {
                    containerName,
                    alias: registryRecord?.record?.alias,
                    forceRecreate: true,
                    forceRecreateReason: 'restart command',
                    profileName: profileResolution.resolvedProfileName,
                    profileResolution,
                    routerEndpoint,
                    runtimeAdmission: directAdmission.runtimeAdmission,
                    networkLifecycleCapability,
                    expectedPredecessor: registeredRuntimeTuple(registryRecord?.record),
                    ...targeted,
                });
                const {
                    containerName: newContainerName,
                    hostPort,
                } = restartResult;
                try {
                    await waitForManifestReadiness({
                        key: `restart:${resolved.shortAgentName}`,
                        label: resolved.shortAgentName,
                        kind: 'restart',
                        manifest,
                        route: {
                            container: newContainerName,
                            hostPort: hostPort || 0,
                        },
                    });

                    await activatePreparedRuntimeAfterReadiness({
                        result: restartResult,
                        routeKey: registryRecord?.record?.alias || resolved.shortAgentName,
                        repoName: registryRecord?.record?.repoName || resolved.repo,
                        shortAgentName: resolved.shortAgentName,
                        agentPath,
                        alias: registryRecord?.record?.alias || '',
                        networkLifecycleCapability,
                    });
                } catch (error) {
                    cleanupFailedPreparedRuntime(restartResult, error, 'manual-restart-readiness-failed');
                    throw error;
                }
            }));

            console.log(`✓ Agent restarted (${agentRuntime}).`);
        } catch (e) {
            throw wrapPreservingHardwareCause(
                `Failed to restart agent '${agentName}' via ${agentRuntime}: ${e.message}`,
                e,
            );
        }
    } else {
        // Restart is the feature's exact-instance reconcile (it recreates through the managed transaction with the
        // hardware guard), under the workspace lease this operation already holds or acquires (before any maintenance lock).
        const containerRunning = isContainerRunning(containerName);
        const containerPresent = containerRunning || containerExists(containerName) || Boolean(registryRecord?.containerName);
        if (!containerPresent) {
            throw new Error(`Agent '${agentName}' has no existing container. Run 'ploinky reinstall ${agentName}'.`);
        }
        if (!registryRecord) throw new Error('Restart requires one exact registered agent.');
        // Acceptance answers an earlier refusal of a stopped predecessor;
        // it never stops, signals, or replaces a running runtime.
        if (acceptedFailedDrain && containerRunning) {
            throw new Error(`Agent '${agentName}' is running; ${ACCEPT_FAILED_DRAIN_FLAG} applies only to an already-stopped predecessor whose targeted drain was refused.`);
        }

        const runtimeAction = 'restart';
        console.log(`Restarting (${getRuntime()}) agent '${agentName}'...`);
        try {
            await withHeldOrAcquiredWorkspaceMutationLease({ operation: 'exact-agent-restart' }, () => reconcileExactHardwareInstance({
                key: registryRecord.containerName,
                record: structuredClone(registryRecord.record),
            }, { origin: 'cli', readinessKind: 'restart', ...(delegatedLifecycle ? { delegatedLifecycle } : {}), ...(acceptedFailedDrain ? { acceptedFailedDrain } : {}), ...(targetedOnly ? { targetedOnly } : {}) }));
            console.log('✓ Agent restarted.');
        } catch (e) {
            throw wrapPreservingHardwareCause(
                `Failed to ${runtimeAction} container ${containerName}: ${e.message}`,
                e,
            );
        }
    }
}
