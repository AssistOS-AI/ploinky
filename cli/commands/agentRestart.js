import fs from 'node:fs';
import path from 'node:path';

import { findAgent } from '../utils/utils.js';
import * as agentsSvc from '../utils/agents.js';
import * as workspaceSvc from '../utils/workspace.js';
import { resolveManifestRuntimeProfile } from '../utils/runtime/profileService.js';
import { resolvePersistedRouterPort, resolveRouterEndpoint } from '../sandbox/routerPort.js';
import { withNetworkLifecycleLock } from '../sandbox/networkLifecycle.js';
import { inactivateEdgeRoutingGeneration } from '../sandbox/edgeGeneration.js';
import {
    getAgentContainerName, getRuntime, containerExists, isContainerRunning, stopConfiguredAgents, ensureAgentService,
} from '../sandbox/docker/index.js';
import { getRuntimeForAgent, isSandboxRuntime } from '../sandbox/docker/common.js';
import { isBwrapProcessRunning, registeredRuntimeTuple } from '../sandbox/bwrap/bwrapFleet.js';
import { reconcileExactHardwareInstance } from '../sandbox/hardwareLimits/reconcile.mjs';
import { validateHardwareOutcome, wrapPreservingHardwareCause } from '../sandbox/hardwareLimits/errors.mjs';
import { withHeldOrAcquiredWorkspaceMutationLease, withMaintenanceLock, inspectWorkspaceStartLock }
    from '../utils/runtime/maintenanceLocks.js';
import { advanceReservation, recoverReservation, releaseReservation } from '../utils/runtime/mutationAdmission.mjs';
import {
    startWorkspace, settleWorkspaceBeforeRestart, waitForManifestReadiness, activatePreparedRuntimeAfterReadiness,
    cleanupFailedPreparedRuntime, admitDirectAgentRuntimeManifest,
    assertRollbackStartGraph, preflightWorkspaceStartRuntimeCapabilities,
} from './workspaceUtil.js';
import {
    ACCEPT_FAILED_DRAIN_FLAG, refreshRouteAgentPath,
} from './targetedAgentRestart.js';
import { verifyWorkspaceSourcesPresent } from './sourcesDigestCommand.js';
import { SOURCE_MOVEMENT_REFUSED } from '../utils/runtime/preserveSources.js';
import { waitForNoWaitRunsToSettle } from './noWaitRunSettlement.js';
import { observeMarkedWorker } from './noWaitWorkerLiveness.js';
import { sameNoWaitImmutableIdentity } from './noWaitWorkerArgs.js';
import { writeCoreResult } from './coreResult.js';
import { killRouterIfRunning } from './sessionControl.js';

// Keep the same lock order as reinstall. Dependency preparation can reuse
// the workspace lease without holding a maintenance lock while it waits.
function withRestartLocks(containerName, lockOptions, fn) {
    return withHeldOrAcquiredWorkspaceMutationLease(
        { operation: `${lockOptions.operation}:${containerName}` },
        () => withMaintenanceLock(containerName, lockOptions, fn),
    );
}

export function restartEnabledAgent(key, options = {}) {
    const record = workspaceSvc.readAgentsSnapshot()[key];
    if (record?.type !== 'agent' || !record.instanceId || !record.enableGeneration) {
        throw new Error(`Restart requires one exact enabled agent: ${key}`);
    }
    return restartAgent(key, { ...options, exactRecord: { containerName: key, record } });
}

export async function restartAgent(agentName, {
    acceptedFailedDrain, exactRecord = null, beforeStart, beforeDowntime, expectedImageId, preserveSources = false, onRuntimeLaunch,
} = {}) {
    const registryRecord = exactRecord || agentsSvc.resolveEnabledAgentRecord(agentName);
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
    const containerName = registryRecord?.containerName || getAgentContainerName(resolved.shortAgentName, resolved.repo);

    if (acceptedFailedDrain && isSandboxRuntime(agentRuntime)) {
        throw new Error(`${ACCEPT_FAILED_DRAIN_FLAG} applies only to a managed container; ${agentRuntime} runtimes have no targeted drain.`);
    }
    const launchInput = { key: containerName, record: registryRecord?.record, manifest, agentPath: path.dirname(resolved.manifestPath) };
    const recordLaunch = onRuntimeLaunch ? launch => onRuntimeLaunch({ key: containerName, ...launch }) : undefined;
    if (expectedImageId && isSandboxRuntime(agentRuntime)) {
        throw new Error(`Agent '${agentName}' does not launch a container image.`);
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
                    await beforeDowntime?.(launchInput);
                    await refreshRouteAgentPath({
                        routeKey: registryRecord?.record?.alias || resolved.shortAgentName,
                        containerName,
                        agentPath: path.dirname(resolved.manifestPath),
                        networkLifecycleCapability,
                    });
                    await beforeStart?.(launchInput);
                    const result = await ensureAgentService(resolved.shortAgentName, manifest, path.dirname(resolved.manifestPath), {
                        containerName,
                        alias: registryRecord?.record?.alias,
                        profileName: profileResolution.resolvedProfileName,
                        profileResolution,
                        routerEndpoint,
                        runtimeAdmission: directAdmission.runtimeAdmission,
                        networkLifecycleCapability,
                        expectedPredecessor: registeredRuntimeTuple(registryRecord?.record),
                        preserveSources,
                        onRuntimeLaunch: recordLaunch,
                    });
                    try {
                        await waitForManifestReadiness({
                            key: `start:${resolved.shortAgentName}`,
                            label: resolved.shortAgentName,
                            kind: 'reinstall',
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
                await beforeDowntime?.(launchInput);
                await refreshRouteAgentPath({
                    routeKey: registryRecord?.record?.alias || resolved.shortAgentName,
                    containerName,
                    agentPath,
                    networkLifecycleCapability,
                });
                await beforeStart?.(launchInput);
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
                    preserveSources,
                    onRuntimeLaunch: recordLaunch,
                });
                const {
                    containerName: newContainerName,
                    hostPort,
                } = restartResult;
                try {
                    await waitForManifestReadiness({
                        key: `restart:${resolved.shortAgentName}`,
                        label: resolved.shortAgentName,
                        kind: 'reinstall',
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
            const result = await withHeldOrAcquiredWorkspaceMutationLease({
                operation: 'exact-agent-restart', instances: [containerName],
            }, () => reconcileExactHardwareInstance({
                key: registryRecord.containerName,
                record: structuredClone(registryRecord.record),
            }, { origin: 'cli', acceptedFailedDrain, beforeStart, beforeDowntime, expectedImageId, preserveSources,
                onRuntimeLaunch: recordLaunch }));
            console.log('✓ Agent restarted.');
            return result;
        } catch (e) {
            throw wrapPreservingHardwareCause(
                `Failed to ${runtimeAction} container ${containerName}: ${e.message}`,
                e,
            );
        }
    }
}

export async function restartWorkspace({
    beforeStart, beforeDowntime, onPreparedIdentity, expectedImages, expectedConsumerKeys, recoverReservation: recoveryId,
    preserveSources = true, rollbackStoppedKeys, onRuntimeLaunch, originallyStopped,
} = {}, {
    readConfig = workspaceSvc.getConfigSnapshot, verifySources = verifyWorkspaceSourcesPresent,
    readStartGraph = preflightWorkspaceStartRuntimeCapabilities,
    settle = settleWorkspaceBeforeRestart, inactivate = inactivateEdgeRoutingGeneration,
    publishResult = writeCoreResult,
    resolvePort = resolvePersistedRouterPort, recover = recoverReservation,
    advance = advanceReservation, release = releaseReservation, stopRouter = killRouterIfRunning,
    stopAgents = stopConfiguredAgents, start = startWorkspace, waitForNoWait = waitForNoWaitRunsToSettle,
    readWorker = key => observeMarkedWorker(key, { validateTerminalOutcome: validateHardwareOutcome }),
} = {}) {
    const cfg = readConfig();
    if (!cfg.static?.agent || !cfg.static?.port) {
        throw new Error('restart: start is not configured. Run: start <staticAgent> <port>');
    }
    if (preserveSources) {
        try { await verifySources({ recoverReservation: recoveryId }); }
        catch (error) {
            if ([SOURCE_MOVEMENT_REFUSED, 'reservation_not_recoverable'].includes(error?.code)) {
                publishResult('restart', { code: error.code });
            }
            throw error;
        }
    }
    if (rollbackStoppedKeys?.length) {
        assertRollbackStartGraph(readStartGraph(cfg.static.agent), new Set(expectedConsumerKeys), new Set(rollbackStoppedKeys));
    }
    resolvePort();
    const carrier = recoveryId ? await recover({
        kind: 'recovery', reservationId: recoveryId, inspectLease: inspectWorkspaceStartLock,
    }) : null;
    const carrierEnv = carrier ? {
        PLOINKY_RESERVATION_ID: carrier.reservationId,
        PLOINKY_RESERVATION_TOKEN_FILE: carrier.tokenFile,
    } : {};
    const oldEnv = Object.keys(carrierEnv).map(key => [key, process.env[key]]);
    Object.assign(process.env, carrierEnv);
    const noWaitLaunches = preserveSources || beforeStart || expectedImages ? [] : null;
    let settled = false;
    try {
        await settle();
        await beforeDowntime?.();
        inactivate('cli-workspace-restart');
        console.log('[restart] Stopping Router and configured agents...');
        stopRouter();
        const stopped = rollbackStoppedKeys ? stopAgents({ excludedKeys: rollbackStoppedKeys }) : stopAgents();
        if (stopped.length) {
            console.log('[restart] Stopped containers:');
            for (const name of stopped) console.log(` - ${name}`);
        } else {
            console.log('[restart] No containers to stop.');
        }
        const result = await start(undefined, undefined, {
            restarting: true, killRouterIfRunning: stopRouter, preserveSources, beforeStart, expectedImages,
            expectedConsumerKeys, noWaitLaunches, onPreparedIdentity, rollbackStoppedKeys, onRuntimeLaunch, originallyStopped,
        });
        if (noWaitLaunches) {
            await waitForNoWait({ operation: 'workspace-restart' });
            if (result.state === 'degraded' && (carrier || beforeStart || expectedImages)) {
                throw new Error('Workspace restart left required runtimes unavailable');
            }
            await assertNoWaitRestartCompleted(noWaitLaunches, readWorker);
        }
        if (carrier) advance('settled');
        settled = true;
        console.log('[restart] Done.');
        return result;
    } finally {
        for (const launch of noWaitLaunches || []) launch.proof?.close();
        try {
            if (carrier) {
                const outcome = release();
                if (settled && outcome?.released === false) {
                    throw new Error('The source-preserving recovery reservation could not be released');
                }
            }
        } finally {
            for (const [key, value] of oldEnv) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    }
}

async function assertNoWaitRestartCompleted(launches, readWorker) {
    if (!launches.length) return;
    let timer;
    try {
        await Promise.race([
            Promise.all(launches.map(launch => launch.exited)),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('No-wait workers did not release their runtime leases')), 10_000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
    for (const { key, proof, identity, expectedImageId } of launches) {
        proof?.assertVerified();
        const observed = readWorker(key);
        const terminal = proof || expectedImageId ? ['running'] : ['running', 'failed'];
        if (!terminal.includes(observed?.reason) || !sameNoWaitImmutableIdentity(observed.marker, identity)) {
            throw new Error(`No-wait agent '${key}' did not publish its required readiness result`);
        }
    }
}

export async function startPreservingWorkspace(staticAgent, port, { requireReady = false, ...options } = {}) {
    const noWaitLaunches = [];
    try {
        const result = await startWorkspace(staticAgent, port, { ...options, preserveSources: true, noWaitLaunches });
        await waitForNoWaitRunsToSettle({ operation: 'workspace-start' });
        await assertNoWaitRestartCompleted(noWaitLaunches,
            key => observeMarkedWorker(key, { validateTerminalOutcome: validateHardwareOutcome }));
        if (requireReady && result.state === 'degraded') {
            throw new Error('Source-preserving start left required runtimes unavailable');
        }
        return result;
    } finally {
        for (const launch of noWaitLaunches) launch.proof?.close();
    }
}
