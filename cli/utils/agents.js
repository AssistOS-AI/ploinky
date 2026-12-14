import { reconcileCanaries } from '../sandbox/canary/teardown.mjs';
import { isCanaryRecord } from '../sandbox/canaryRecord.mjs';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'url';
import { loadAgents, saveAgents } from './workspace.js';
import { readAgentRegistrySnapshot } from './agentRegistrySnapshot.js';
import {
    getAgentContainerName,
    parseManifestPorts,
    containerExists,
    isContainerRunning,
    waitForContainerRunning,
    stopAndRemove,
    stopAndRemoveMany,
    cleanupExactAgentRuntimeCandidate,
    ensureAgentService,
    assertAgentServiceNotDraining,
} from '../sandbox/docker/index.js';
import { findAgent } from './utils.js';
import { getRuntimeForAgent, isSandboxRuntime } from '../sandbox/docker/common.js';
import { resolveLlmRuntimeAdmissionContext } from '../sandbox/docker/llmRuntimeIntegration.js';
import {
    isBwrapProcessRunning,
    classifyRecordRuntime,
    observeSandboxRuntime,
    registeredRuntimeTuple,
    stopBwrapProcess,
} from '../sandbox/bwrap/bwrapFleet.js';
import { REPOS_DIR, PLOINKY_WORKSPACE_ROOT } from './config.js';
import { resolveAgentRepositoryPath } from './agentRepositorySource.mjs';
import { getActiveProfile, resolveManifestRuntimeProfile } from './runtime/profileService.js';
import { followWorkspaceProfile, isEnvironmentProfile } from './runtime/profileFollow.mjs';
import { capturedProdIfCaptured, dryCaptureProdGates, mergeEnabledRouteGates, readCapturedProdGates, stageProdGates } from './runtime/mcpProdGates.mjs';
import { resolveRouterEndpoint } from '../sandbox/routerPort.js';
import { resolveAgentExecutionMode, resolveAgentReadinessProtocol, resolveManifestReadinessWaitOptions } from './runtime/startupReadiness.js';
import { normalizeProbeConfig, runContainerScriptReadiness } from '../sandbox/docker/healthProbes.js';
import {
    buildRelayReadinessRoute,
    waitForAgentReady,
} from '../server/utils/agentReadiness.js';
import { InMemoryPolicyStateStore } from '../server/policy/InMemoryPolicyStateStore.js';
import { FileSystemPolicyStateStore } from '../server/policy/FileSystemPolicyStateStore.js';
import { McpToolPolicy } from '../server/policy/McpToolPolicy.js';
import { PolicyStateRepository } from '../server/policy/PolicyStateRepository.js';
import {
    mergeRuntimeRoute,
    readRoutingConfig,
    writeRoutingConfig,
} from '../server/routingFile.js';
import {
    initializeFreshEdgeRoutingSources,
    abortEdgeRoutingPreparation,
    commitAdditiveEdgeRoutingGeneration,
    commitWithdrawalEdgeRoutingGeneration,
    edgePreparationOwnerStopped,
    edgeWithdrawalRefusalDisposition,
    inactivateEdgeRoutingGeneration,
    loadActiveEdgeRoutingGeneration,
    prepareAdditiveEdgeRoutingGeneration,
    prepareEdgeRoutingGeneration,
    prepareHostModeCapabilityForInactiveGeneration,
    prepareWithdrawnReplacementEdgeRoutingGeneration,
    readEdgeRoutingPreparationOwner,
    readEdgeRoutingSelection,
    resolveEdgeGenerationPaths,
    withEdgeGenerationApplyLock,
} from '../sandbox/edgeGeneration.js';
import { applyEdgeRoutingGeneration } from '../sandbox/coordinatedEdgeApply.js';
import { resolveManifestStartup } from './runtime/manifestStartup.js';
import {
    NETWORK_LOCK_WAIT_MS,
    withNetworkLifecycleLock,
    withNetworkLifecycleLockAsync,
} from '../sandbox/networkLifecycle.js';
import { withHeldOrAcquiredWorkspaceMutationLease } from './runtime/maintenanceLocks.js';
import {
    admitManifestRuntimeCapabilities,
    assertRuntimeAdmissionCurrent,
} from '../sandbox/runtimeCapabilities.js';
import {
    createAgentSymlinks,
    getAgentCodePath,
    getAgentSkillsPath,
    createAgentWorkDir,
    removeAgentWorkDir,
    getAgentDataDir
} from './workspaceStructure.js';
import {
    AGENT_ALIAS_PATTERN,
    RESERVED_AGENT_REGISTRY_KEYS,
    assertAgentInstanceName,
    parseQualifiedAgentReference,
    resolveEnabledAgentRecordFromMap,
} from './agentRegistryResolver.js';
import { retireNoWaitRunMarkers } from '../commands/noWaitMarkerLifecycle.js';
import { resolveManifestAuthMode } from './manifestAuth.js';
import { retireRuntimeCandidate } from '../sandbox/runtimeCandidateStore.js';
import {
    hasCompleteRuntimeTuple,
    readRuntimePredecessor,
    retireRuntimePredecessor,
    writeRuntimePredecessor,
} from '../sandbox/runtimePredecessorStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const AGENT_LIB_PATH = path.resolve(__dirname, '../../Agent');
const RESERVED_AGENT_KEYS = RESERVED_AGENT_REGISTRY_KEYS;
const ALIAS_PATTERN = AGENT_ALIAS_PATTERN;
const AUTH_MODES = new Set(['none', 'sso', 'guest']);
export const DEFAULT_ENABLE_AGENT_MODE = 'isolated';
export const ENABLE_AGENT_MODES = Object.freeze(['isolated', 'global', 'devel']);
const ENABLE_AGENT_MODE_SET = new Set(ENABLE_AGENT_MODES);

function wrapLifecycleError(message, cause) {
    const error = new Error(message, cause === undefined ? undefined : { cause });
    for (const field of ['code', 'status', 'context', 'cleanupReceipt']) {
        if (cause?.[field] !== undefined) error[field] = cause[field];
    }
    return error;
}

export function preferredHostPortForNetworkMode(existingRoute, networkMode) {
    if (String(networkMode || '').trim().toLowerCase() === 'none') return undefined;
    return Number(existingRoute?.hostPort || 0) || undefined;
}

export function isEnableAgentMode(value) {
    return ENABLE_AGENT_MODE_SET.has(String(value || '').trim().toLowerCase());
}

function formatEnableAgentModes(modes = ENABLE_AGENT_MODES) {
    return modes.join(' | ');
}

// A manifest may narrow the enable modes it supports with `enableModes`; the
// first entry is the default used when no mode is requested.
export function resolveManifestEnableModes(manifest) {
    if (!manifest || !Object.hasOwn(manifest, 'enableModes')) {
        return { modes: [...ENABLE_AGENT_MODES], defaultMode: DEFAULT_ENABLE_AGENT_MODE };
    }
    const declared = manifest.enableModes;
    const modes = Array.isArray(declared)
        ? declared.map((value) => String(value || '').trim().toLowerCase())
        : [];
    if (!modes.length || modes.some((value) => !ENABLE_AGENT_MODE_SET.has(value)) || new Set(modes).size !== modes.length) {
        const error = new Error(`Manifest enableModes must be a nonempty list of distinct modes from: ${formatEnableAgentModes()}`);
        error.code = 'PLOINKY_MANIFEST_ENABLE_MODES_INVALID';
        throw error;
    }
    return { modes, defaultMode: modes[0] };
}

// Returns the manifest default for an empty request and rejects a known mode
// the manifest does not support. Unknown modes pass through so the caller
// reports them against the full mode list.
export function resolveRequestedEnableMode(manifest, requestedMode, agentId) {
    const { modes, defaultMode } = resolveManifestEnableModes(manifest);
    const requested = String(requestedMode || '').trim().toLowerCase();
    const mode = !requested || requested === 'default' ? defaultMode : requested;
    if (isEnableAgentMode(mode) && !modes.includes(mode)) {
        const error = new Error(`Agent '${agentId}' does not support mode '${mode}'. Allowed: ${formatEnableAgentModes(modes)}`);
        error.code = 'PLOINKY_AGENT_ENABLE_MODE_UNSUPPORTED';
        throw error;
    }
    return mode;
}

function normalizeAlias(aliasInput) {
    if (aliasInput === undefined || aliasInput === null) {
        return '';
    }
    if (typeof aliasInput === 'string' && !aliasInput.trim()) {
        return '';
    }
    const alias = String(aliasInput).trim();
    if (!alias) return '';
    if (!ALIAS_PATTERN.test(alias)) {
        throw new Error("Alias must start with a letter or number and may contain only letters, numbers, '.', '_' or '-'.");
    }
    if (RESERVED_AGENT_KEYS.has(alias)) {
        throw new Error(`Alias '${alias}' is reserved. Choose a different alias.`);
    }
    assertAgentInstanceName(alias);
    return alias;
}

function normalizeAuthMode(authMode) {
    const normalized = String(authMode || 'none').trim().toLowerCase();
    if (normalized === 'local' || normalized === 'pwd') {
        throw new Error('Local password authentication is no longer supported; use --auth sso.');
    }
    if (!AUTH_MODES.has(normalized)) {
        throw new Error(`Unknown auth mode '${authMode}'. Allowed: none | guest | sso`);
    }
    return normalized;
}

export function verifyEnabledAgentStarted(shortAgentName, runtimeInstanceName, {
    runtime = 'container',
    isRunning = isContainerRunning,
    waitRunning = waitForContainerRunning,
    isSandboxRunning = isBwrapProcessRunning,
    log = console.log
} = {}) {
    if (!runtimeInstanceName) {
        throw new Error(`enable agent: failed to start '${shortAgentName}': no runtime instance was returned.`);
    }
    const sandboxRuntime = runtime === 'bwrap' || runtime === 'seatbelt';
    const running = sandboxRuntime
        ? isSandboxRunning(runtimeInstanceName)
        : isRunning(runtimeInstanceName) || waitRunning(runtimeInstanceName, 40, 250);
    if (!running) {
        const details = sandboxRuntime
            ? `${runtime} process '${shortAgentName}' exited during startup. Check sandbox logs for details.`
            : `container '${runtimeInstanceName}' exited during startup. Check container logs for details.`;
        throw new Error(`enable agent: failed to start '${shortAgentName}': ${details}`);
    }
    log(`Agent '${shortAgentName}' started successfully with ${runtime} runtime '${runtimeInstanceName}'.`);
}

export async function waitForEnabledAgentReadiness(shortAgentName, manifest, started, {
    networkMode = '',
    generationDigest = '',
    waitUntilReady = waitForAgentReady,
    containerWaitRunning = waitForContainerRunning,
    sandboxIsRunning = isBwrapProcessRunning,
} = {}) {
    const protocol = resolveAgentReadinessProtocol(manifest);
    if (protocol === 'none') return;
    if (protocol === 'script') {
        const probe = normalizeProbeConfig('readiness', manifest?.health?.readiness);
        const result = await Promise.resolve(runContainerScriptReadiness(
            shortAgentName,
            started?.containerName,
            probe,
        ));
        if (result?.status !== 'success') {
            const detail = result?.detail ? `, output='${result.detail}'` : '';
            throw Object.assign(
                new Error(`readiness script failed (${result?.reason || 'unknown failure'}${detail})`),
                { code: 'PLOINKY_READINESS_FAILED' },
            );
        }
        return;
    }
    const readinessRoute = buildRelayReadinessRoute({
        route: {
            container: started?.containerName,
            hostPort: Number(started?.hostPort || 0),
        },
        manifest,
        runtimeResult: started,
        networkMode,
        generationDigest,
    });
    if (!readinessRoute.hostPort && !readinessRoute.relay) {
        throw new Error(`readiness protocol '${protocol}' requires one resolved private target or readiness.port`);
    }
    const runtime = String(started?.runtime || started?.registryRecord?.runtime || 'container').trim().toLowerCase();
    const runtimeInstanceName = String(started?.containerName || '').trim();
    const runtimeIdentity = {
        instanceId: String(started?.registryRecord?.instanceId || '').trim(),
        enableGeneration: String(started?.registryRecord?.enableGeneration || '').trim(),
    };
    let runtimeExited = false;
    let livenessCheckWarning = null;
    const beforeProbe = () => {
        try {
            const running = runtime === 'bwrap' || runtime === 'seatbelt'
                ? sandboxIsRunning(runtimeInstanceName, runtimeIdentity)
                : containerWaitRunning(
                    String(started?.containerId || started?.registryRecord?.containerId || runtimeInstanceName),
                    1,
                    1,
                    {
                        runtime: ['docker', 'podman'].includes(runtime) ? runtime : undefined,
                        totalTimeoutMs: 5000,
                        throwOnControlPlaneTimeout: true,
                    },
                );
            runtimeExited = !running;
            return running;
        } catch (error) {
            // A transient runtime control-plane timeout is not proof that the
            // exact process exited. Preserve readiness retries and retain the
            // warning in case the semantic probe eventually times out.
            livenessCheckWarning = error;
            return true;
        }
    };
    const ready = await waitUntilReady(readinessRoute, {
        ...resolveManifestReadinessWaitOptions(manifest, 120000, {
            timeoutMs: process.env.PLOINKY_ENABLE_AGENT_READY_TIMEOUT_MS,
            intervalMs: process.env.PLOINKY_ENABLE_AGENT_READY_INTERVAL_MS,
            probeTimeoutMs: process.env.PLOINKY_ENABLE_AGENT_READY_PROBE_TIMEOUT_MS,
        }),
        protocol,
        beforeProbe,
    });
    if (!ready && runtimeExited) {
        throw Object.assign(
            new Error(
                `${runtime} runtime '${runtimeInstanceName || shortAgentName}' exited before readiness protocol '${protocol}' succeeded`,
            ),
            { code: 'PLOINKY_READINESS_FAILED' },
        );
    }
    if (!ready) {
        const warning = livenessCheckWarning?.message
            ? `; runtime liveness check warning: ${livenessCheckWarning.message}`
            : '';
        throw Object.assign(
            new Error(`readiness protocol '${protocol}' did not succeed${warning}`),
            { code: 'PLOINKY_READINESS_FAILED' },
        );
    }
}

export function normalizeEnableArgs(agentName, mode, repoNameParam) {
    if (typeof agentName !== 'string') {
        return { agentName, mode, repoNameParam };
    }
    const trimmed = agentName.trim();
    if (!trimmed) {
        return { agentName: trimmed, mode, repoNameParam };
    }
    if (mode) {
        return { agentName: trimmed, mode, repoNameParam };
    }

    let parsedAgent = trimmed;
    let parsedMode = mode;
    let parsedRepo = repoNameParam;

    const spaceTokens = trimmed.split(/\s+/).filter(Boolean);
    if (spaceTokens.length > 1) {
        const candidateMode = spaceTokens[1].toLowerCase();
        if (isEnableAgentMode(candidateMode)) {
            parsedAgent = spaceTokens[0];
            parsedMode = candidateMode;
            if (candidateMode === 'devel' && parsedRepo === undefined) {
                const remainder = spaceTokens.slice(2).join(' ').trim();
                if (remainder) parsedRepo = remainder;
            }
        }
    }

    if (parsedMode) {
        return { agentName: parsedAgent, mode: parsedMode, repoNameParam: parsedRepo };
    }

    const colonIndex = trimmed.indexOf(':');
    if (colonIndex === -1) {
        return { agentName: parsedAgent, mode: parsedMode, repoNameParam: parsedRepo };
    }

    const target = trimmed.slice(0, colonIndex).trim();
    const remainder = trimmed.slice(colonIndex + 1).trim();
    if (!target || !remainder) {
        return { agentName: parsedAgent, mode: parsedMode, repoNameParam: parsedRepo };
    }

    const tokens = remainder.split(/\s+/).filter(Boolean);
    if (!tokens.length) {
        return { agentName: parsedAgent, mode: parsedMode, repoNameParam: parsedRepo };
    }

    const inferredMode = tokens[0].toLowerCase();
    if (!isEnableAgentMode(inferredMode)) {
        return { agentName: parsedAgent, mode: parsedMode, repoNameParam: parsedRepo };
    }

    const repoFromDirective = tokens.slice(1).join(' ');
    return {
        agentName: target,
        mode: inferredMode,
        repoNameParam: inferredMode === 'devel'
            ? (repoNameParam !== undefined ? repoNameParam : repoFromDirective)
            : (repoNameParam !== undefined ? repoNameParam : undefined)
    };
}

function loadRoutingConfig() {
    return readRoutingConfig();
}

function resolveAgentEnableInput({
    agentName,
    mode,
    repoNameParam,
    aliasParam,
    authOptions = {},
}, {
    hardwareAdmission = 'strict',
    hardwareContext,
    boxMarkerOptions,
} = {}) {
    const normalized = normalizeEnableArgs(agentName, mode, repoNameParam);
    const { manifestPath, repo: repoName, shortAgentName } = findAgent(normalized.agentName);
    const manifestBytes = fs.readFileSync(manifestPath);
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    resolveManifestStartup(manifest);
    const agentPath = path.dirname(manifestPath);
    const profile = typeof authOptions?.profile === 'string' && authOptions.profile.trim()
        ? authOptions.profile.trim().toLowerCase()
        : '';
    const profileResolution = resolveManifestRuntimeProfile(manifest, {
        agentName: `${repoName}/${shortAgentName}`,
        profileName: profile || undefined,
        path: `manifest(${repoName}/${shortAgentName})`,
    });
    // Graph staging admits hardware eligibility as metadata so a refused
    // agent is recorded rather than aborting unrelated staging (plan §9.1).
    const instanceAlias = normalizeAlias(aliasParam);
    assertAgentInstanceName(instanceAlias || shortAgentName);
    const admissionOptions = {
        manifestBytes,
        manifestPath,
        agentId: `${repoName}/${shortAgentName}`,
        profileName: profileResolution.resolvedProfileName,
        profileConfig: profileResolution.profileConfig,
        network: profileResolution.network,
        hardwareAdmission,
        ...(hardwareContext !== undefined ? { hardwareContext } : {}),
        ...(boxMarkerOptions !== undefined ? { boxMarkerOptions } : {}),
        instanceKey: getAgentContainerName(instanceAlias || shortAgentName, repoName),
        alias: instanceAlias || '',
    };
    admitManifestRuntimeCapabilities(manifest, admissionOptions);
    const selectedRuntime = getRuntimeForAgent(manifest);
    const runtimeKind = isSandboxRuntime(selectedRuntime) ? selectedRuntime : 'container';
    const llmAdmissionContext = runtimeKind === 'container'
        ? resolveLlmRuntimeAdmissionContext({
            runtime: selectedRuntime,
            manifest,
            profileConfig: profileResolution.profileConfig,
            agentName: shortAgentName,
            env: process.env,
        })
        : { catalogPolicy: null, catalogIdentity: null };
    const runtimeAdmission = admitManifestRuntimeCapabilities(manifest, {
        ...admissionOptions,
        runtime: selectedRuntime,
        runtimeKind,
        catalogPolicy: llmAdmissionContext.catalogPolicy,
        catalogIdentity: llmAdmissionContext.catalogIdentity,
    });
    const routerEndpoint = resolveRouterEndpoint(profileResolution.network.mode);
    return {
        agentPath,
        manifest,
        manifestBytes,
        manifestPath,
        normalized,
        profile,
        profileResolution,
        repoName,
        routerEndpoint,
        runtimeAdmission,
        runtimeKind,
        selectedRuntime,
        shortAgentName,
    };
}

// The container name a (re-)enable uses: the canonical name, unless the registry holds this agent under
// a staged replacement name of it (NAME__candidate_<12 hex>), which is then the runtime it replaces.
export function registeredEnableContainerName(map, { canonicalName, alias = '', shortAgentName, repoName }) {
    if (alias) return canonicalName;
    const staged = Object.keys(map || {}).find((key) => {
        const value = map[key];
        return value?.type === 'agent' && !isCanaryRecord(value) && !value.alias && value.agentName === shortAgentName && value.repoName === repoName
            && key !== canonicalName && key.replace(/__candidate_[a-f0-9]{12}$/i, '') === canonicalName;
    });
    return staged || canonicalName;
}

function planAgentEnable({
    agentName,
    mode,
    repoNameParam,
    aliasParam,
    authModeParam,
    authOptions = {},
}, map, routing, resolvedInput = undefined) {
    const {
        agentPath,
        manifest,
        manifestBytes,
        manifestPath,
        normalized,
        profile,
        profileResolution,
        repoName,
        routerEndpoint,
        runtimeAdmission,
        runtimeKind,
        shortAgentName,
    } = resolvedInput || resolveAgentEnableInput({ agentName, mode, repoNameParam, aliasParam, authOptions });
    const alias = normalizeAlias(aliasParam);
    if (alias) {
        const aliasExists = Object.entries(map || {}).some(([key, value]) => {
            if (key === alias) return true;
            return value && value.type === 'agent' && !isCanaryRecord(value) && value.alias === alias;
        });
        if (aliasExists) {
            throw new Error('alias already exists');
        }
    }
    const containerBaseName = alias || shortAgentName;
    // A staged runtime replacement keeps running under NAME__candidate_<12 hex> (see
    // replacementCandidateContainerName), and the registry keeps that key. Re-enabling the agent,
    // for example in another mode, must name that registered runtime as its predecessor: a fresh
    // canonical name would leave it running on the route's host port and the new container could
    // not bind it.
    const containerName = registeredEnableContainerName(map, {
        canonicalName: getAgentContainerName(containerBaseName, repoName), alias, shortAgentName, repoName,
    });
    const routeKey = alias || shortAgentName;
    const instanceName = alias || shortAgentName;
    const manifestAuthMode = resolveManifestAuthMode(manifest);
    const authMode = authModeParam === undefined || authModeParam === null || String(authModeParam).trim() === ''
        ? manifestAuthMode
        : normalizeAuthMode(authModeParam);
    if (manifestAuthMode === 'sso' && authMode !== 'sso') {
        throw new Error('Manifest requires SSO authentication; --auth cannot override it.');
    }
    if (Object.hasOwn(authOptions, 'username') || Object.hasOwn(authOptions, 'password')) {
        throw new Error('Local password authentication options are no longer supported.');
    }

    const normalizedMode = resolveRequestedEnableMode(manifest, normalized.mode, `${repoName}/${shortAgentName}`);
    let runMode = DEFAULT_ENABLE_AGENT_MODE;
    let projectPath = '';

    if (!normalizedMode || normalizedMode === 'default' || normalizedMode === DEFAULT_ENABLE_AGENT_MODE) {
        runMode = DEFAULT_ENABLE_AGENT_MODE;
        projectPath = getAgentDataDir(instanceName);
    } else if (normalizedMode === 'global') {
        runMode = 'global';
        projectPath = PLOINKY_WORKSPACE_ROOT;
    } else if (normalizedMode === 'devel') {
        const repoCandidate = String(normalized.repoNameParam || '').trim();
        if (!repoCandidate) {
            throw new Error("enable agent devel: missing repoName. Usage: enable agent <name> devel <repoName>");
        }
        const repoPath = resolveAgentRepositoryPath(repoCandidate);
        if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
            throw new Error(`Repository '${repoCandidate}' not found in ${path.join(REPOS_DIR)}`);
        }
        runMode = 'devel';
        projectPath = repoPath;
    } else {
        const errorMode = normalized.mode || mode || '';
        throw new Error(`Unknown mode '${errorMode}'. Allowed: ${formatEnableAgentModes()}`);
    }

    const configuredStaticAgent = String(map?._config?.static?.agent || '').trim();
    const isConfiguredStaticAgent = configuredStaticAgent === shortAgentName
        || configuredStaticAgent === `${repoName}/${shortAgentName}`
        || Boolean(alias && configuredStaticAgent === alias);
    if (isConfiguredStaticAgent) {
        projectPath = PLOINKY_WORKSPACE_ROOT;
    }

    // Capture only ports the selected execution/network contract can own. The
    // runtime will later replace dynamic host-port zeros in one coordinated
    // final generation after every prepared process has launched.
    const { portMappings } = parseManifestPorts(manifest);
    const networkMode = profileResolution.network.mode;
    const ports = networkMode === 'host' || networkMode === 'none'
        ? []
        : (portMappings.length > 0
            ? portMappings
            : (resolveAgentExecutionMode(manifest).usesImplicitAgentServer ? [{ containerPort: 7000 }] : []));
    const projectMountTarget = runMode === DEFAULT_ENABLE_AGENT_MODE ? '/root' : projectPath;
    const homePath = getAgentDataDir(instanceName);
    const instanceId = randomUUID();
    const enableGeneration = randomUUID();
    
    const record = {
        agentName: shortAgentName,
        repoName,
        containerImage: manifest.container || manifest.image || 'node:18-alpine',
        createdAt: new Date().toISOString(),
        projectPath,
        runMode,
        develRepo: runMode === 'devel' ? String(normalized.repoNameParam || '') : undefined,
        type: 'agent',
        // A native backend is recorded as soon as it is selected, so a record
        // is never runtime-less once a native process can exist for it. The
        // container engine is not resolved here; it is recorded at launch.
        ...(runtimeKind === 'seatbelt' || runtimeKind === 'bwrap' ? { runtime: runtimeKind } : {}),
        instanceId,
        enableGeneration,
        config: {
            binds: [
                { source: projectPath, target: projectMountTarget },
                ...(runMode === DEFAULT_ENABLE_AGENT_MODE ? [] : [{ source: homePath, target: '/root' }]),
                { source: AGENT_LIB_PATH, target: '/Agent' },
                { source: agentPath, target: '/code' }
            ],
            env: [],
            ports
        }
    };
    record.auth = { mode: authMode };
    if (alias) {
        record.alias = alias;
    }
    // Persist the exact resolved launch profile in the inactive candidate.
    // Runtime finalization must not introduce a default-profile value that was
    // absent from the preparation digest.
    record.profile = profileResolution.resolvedProfileName;

    routing.routes = routing.routes || {};
    const existingRoute = routing.routes[routeKey] || {};
    const preferredHostPort = preferredHostPortForNetworkMode(
        existingRoute,
        profileResolution.network.mode,
    );

    for (const key of Object.keys(map)) {
        if (RESERVED_AGENT_KEYS.has(key)) continue;
        if (!map[key] || typeof map[key] !== 'object') continue;
        if (alias && key === containerName) continue;
        const r = map[key];
        if (!r || r.type !== 'agent' || isCanaryRecord(r)) continue;
        const sameAgent = r.agentName === shortAgentName && r.repoName === repoName;
        if (!sameAgent) continue;
        if (alias || r.alias) continue;
        if (key === containerName) continue;
        try { delete map[key]; } catch (_) {}
    }
    map[containerName] = record;
    routing.routes[routeKey] = mergeRuntimeRoute(existingRoute, {
        container: containerName,
        hostPath: agentPath,
        repo: repoName,
        agent: shortAgentName,
        ...(alias ? { alias } : {}),
    }, { hostPort: null });

    return {
        agentPath,
        alias,
        containerName,
        enableGeneration,
        existingRoute,
        instanceId,
        instanceName,
        manifest,
        manifestBytes,
        manifestPath,
        preferredHostPort,
        profileResolution,
        record,
        repoName,
        routeKey,
        routerEndpoint,
        runtimeAdmission,
        runMode,
        shortAgentName,
    };
}

function createPreparedWorkspaceStructure(plan) {
    try {
        createAgentWorkDir(plan.instanceName);
        createAgentSymlinks(plan.shortAgentName, plan.repoName, plan.agentPath);
    } catch (error) {
        console.error(`Warning: Failed to create workspace structure for ${plan.shortAgentName}: ${error.message}`);
    }
}

function bootstrapPreparedMcpToolPolicy(routes) {
    const policyFile = path.join(
        PLOINKY_WORKSPACE_ROOT,
        '.ploinky',
        'data',
        'router-security',
        'policy-state.json',
    );
    const document = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
    const store = new InMemoryPolicyStateStore({ document });
    const repository = new PolicyStateRepository({ store });
    new McpToolPolicy({ repository }).bootstrap(routes);
    return store.read().document;
}

function withoutRuntimeLocator(route) {
    const next = { ...(route || {}) };
    for (const field of ['hostPort', 'serviceTargets', 'draining', 'drainOwner']) delete next[field];
    return next;
}

// A same-name re-enable that changes nothing but the runtime identity of one
// registered agent can replace it beside its drained active predecessor
// instead of inactivating the whole edge (D4, W2). Any other difference (its
// manifest bytes, policy, routing or another agent) takes the inactive
// replacement staging.
function withdrawnReplacementEligible(plans, previousAgents, routing, policy) {
    if (plans.length !== 1) return null;
    const [plan] = plans;
    const predecessor = previousAgents?.[plan.containerName];
    if (predecessor?.type !== 'agent' || !predecessor.instanceId || !predecessor.enableGeneration) return null;
    let active;
    try { active = loadActiveEdgeRoutingGeneration(); } catch (_) { return null; }
    const activeRouting = active.generation.routing || {};
    if (!isDeepStrictEqual(active.generation.agents?.[plan.containerName], predecessor)
        || !isDeepStrictEqual(JSON.parse(JSON.stringify(active.generation.policy)), JSON.parse(JSON.stringify(policy)))) return null;
    const activeManifest = active.generation.sourceDigests?.manifests?.[plan.routeKey];
    const routeKeys = new Set([...Object.keys(activeRouting.routes || {}), ...Object.keys(routing.routes || {})]);
    for (const routeKey of routeKeys) {
        const before = activeRouting.routes?.[routeKey];
        const after = routing.routes?.[routeKey];
        if (routeKey === plan.routeKey) {
            if (!before || before.container !== plan.containerName
                || !isDeepStrictEqual(withoutRuntimeLocator(before), withoutRuntimeLocator(after))) return null;
        } else if (!isDeepStrictEqual(before, after)) {
            return null;
        }
    }
    const { routes: _activeRoutes, ...activeRest } = activeRouting;
    const { routes: _routes, ...rest } = routing;
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(activeRest)), JSON.parse(JSON.stringify(rest)))) return null;
    const manifestDigest = `sha256:${createHash('sha256').update(plan.manifestBytes).digest('hex')}`;
    if (!activeManifest || activeManifest !== manifestDigest) return null;
    return { plan, predecessor };
}

// Only a successor that launches as a host or none container can remove its
// same-name predecessor through the exact receipt consumer (the unmanaged
// branch of startAgentContainer). A managed (default/bridge) or native
// successor never reaches it, so it is given no receipt it could not consume.
// The selected profile's network decides, never the top-level manifest.
// Eligibility only preserves proof for that potential removal; it does not
// promise the launch reaches it. A present predecessor of another network
// contract is still refused as foreign first, and its proof stays bound.
function preparedPredecessorReceiptEligible(input) {
    const mode = input?.profileResolution?.network?.mode;
    return input?.runtimeKind === 'container'
        && (input.selectedRuntime === 'podman' || input.selectedRuntime === 'docker')
        && (mode === 'host' || mode === 'none');
}

function predecessorOwnershipError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

// Read-only. The exact predecessor an inactive replacement of this plan must
// prove before it rotates the registered tuple, or null when the plan has no
// such predecessor or its successor cannot consume the proof. A receipt left
// bound to the current record (a replacement stopped before it removed its
// predecessor) is the only proof of the tuple that predecessor still carries:
// it is carried forward, and a successor that could not consume it is refused
// before anything is published.
function resolvePreparedPredecessorOwnership(plan, input, previousAgents) {
    const previous = previousAgents?.[plan.containerName];
    if (previous?.type !== 'agent' || !hasCompleteRuntimeTuple(previous)) return null;
    const bound = readRuntimePredecessor(plan.containerName, previous);
    const predecessor = bound
        ? { ...structuredClone(previous), ...structuredClone(bound.predecessor) }
        : structuredClone(previous);
    if (!preparedPredecessorReceiptEligible(input) || isSandboxRuntime(predecessor.runtime)) {
        if (bound) {
            throw predecessorOwnershipError(
                'PLOINKY_RUNTIME_PREDECESSOR_PENDING',
                `runtime '${plan.containerName}' still has a pending predecessor receipt that only a host or none container replacement can consume; replace it on that path or run a workspace start first`,
            );
        }
        return null;
    }
    const recordedEngine = String(predecessor.runtime || '');
    if (recordedEngine && recordedEngine !== input.selectedRuntime) {
        throw predecessorOwnershipError(
            'PLOINKY_RUNTIME_OWNERSHIP_AMBIGUOUS',
            `runtime '${plan.containerName}' was recorded on the '${recordedEngine}' engine but its successor resolves to '${input.selectedRuntime}'; an enable does not migrate container engines`,
        );
    }
    return { predecessor, priorReceipt: bound };
}

/**
 * Stage exact identities and target-less routes for a set of agents, then
 * compile one immutable generation before any of their processes start.
 * Requests are ordinary enable-agent argument objects; no request can grant a
 * capability. The already-staged desired state remains the sole authority.
 */
export function prepareAgentEnableBatch(requests, {
    reason = 'agent-enable-batch-prelaunch',
    availabilityMode = 'additive',
    retireNoWaitMarkers = retireNoWaitRunMarkers,
    hardwareAdmission = 'strict',
    hardwareContext,
    boxMarkerOptions,
} = {}) {
    if (!Array.isArray(requests)) {
        throw new Error('prepare agent enable batch: requests must be an array');
    }

    const resolvedRequests = requests.map((request) => {
        if (!request || typeof request !== 'object' || Array.isArray(request)) {
            throw new Error('prepare agent enable batch: each enable batch request must be an object');
        }
        return { request, input: resolveAgentEnableInput(request, { hardwareAdmission, hardwareContext, boxMarkerOptions }) };
    });

    for (const { input } of resolvedRequests) {
        const currentBytes = fs.readFileSync(input.manifestPath);
        assertRuntimeAdmissionCurrent(input.runtimeAdmission, {
            manifestBytes: currentBytes,
            profileName: input.profileResolution.resolvedProfileName,
            ...(hardwareContext !== undefined ? { hardwareContext } : {}),
            ...(boxMarkerOptions !== undefined ? { boxMarkerOptions } : {}),
        });
    }
    const initialized = initializeFreshEdgeRoutingSources({ workspaceRoot: PLOINKY_WORKSPACE_ROOT });
    const generationFiles = (() => {
        try { return fs.readdirSync(initialized.paths.generationsDir); } catch (error) {
            if (error?.code === 'ENOENT') return [];
            throw error;
        }
    })();
    const needsEmptyBaseline = !fs.existsSync(initialized.paths.activeSelectorFile)
        && !fs.existsSync(initialized.paths.topologyCurrentFile)
        && generationFiles.length === 0;
    if (needsEmptyBaseline) {
        applyEdgeRoutingGeneration({ reason: 'fresh-edge-empty-baseline' });
    }
    const map = loadAgents();
    const routing = loadRoutingConfig();
    routing.routes = routing.routes || {};
    const previousAgents = structuredClone(map);
    const previousRouting = structuredClone(routing);
    const plans = [];
    let preparedGeneration = null;

    try {
        for (const { request, input } of resolvedRequests) {
            plans.push(planAgentEnable(request, map, routing, input));
        }
        const effectiveAvailabilityMode = availabilityMode === 'additive'
            && plans.some((plan) => previousAgents?.[plan.containerName]?.type === 'agent')
            ? 'replacement'
            : availabilityMode;
        // A fixed current-marker may outlive a prior disable/remove, so a
        // genuinely new registry key has no predecessor record with which to
        // discover it. Retire every requested container: constrain an existing
        // marker to its exact predecessor tuple, or retire a secure orphan by
        // name before the new tuple can be persisted.
        const supersededNoWaitRecords = plans.map(({ containerName }) => {
            const predecessor = previousAgents?.[containerName];
            return predecessor?.type === 'agent'
                ? { containerName, record: predecessor }
                : containerName;
        });
        withEdgeGenerationApplyLock((applyLockCapability) => {
            for (const { input } of resolvedRequests) {
                const currentBytes = fs.readFileSync(input.manifestPath);
                assertRuntimeAdmissionCurrent(input.runtimeAdmission, {
                    manifestBytes: currentBytes,
                    profileName: input.profileResolution.resolvedProfileName,
                    ...(hardwareContext !== undefined ? { hardwareContext } : {}),
                    ...(boxMarkerOptions !== undefined ? { boxMarkerOptions } : {}),
                });
            }
            // Every predecessor proof is resolved, and every refusal raised,
            // before anything below is withdrawn, retired, inactivated or written.
            const predecessorOwnership = effectiveAvailabilityMode === 'replacement'
                ? plans.map((plan, index) => resolvePreparedPredecessorOwnership(
                    plan, resolvedRequests[index].input, previousAgents,
                ))
                : [];
            const policy = bootstrapPreparedMcpToolPolicy(routing.routes);
            const manifestBytes = Object.fromEntries(
                plans.map((plan) => [plan.routeKey, plan.manifestBytes]),
            );
            // A pending receipt is consumed only by the inactive replacement
            // below, never beside a drained predecessor.
            const withdrawn = effectiveAvailabilityMode === 'replacement'
                && !predecessorOwnership.some((ownership) => ownership?.priorReceipt)
                ? withdrawnReplacementEligible(plans, previousAgents, routing, policy)
                : null;
            let markersRetired = false;
            if (withdrawn) {
                retireNoWaitMarkers(supersededNoWaitRecords);
                markersRetired = true;
                try {
                    commitWithdrawalEdgeRoutingGeneration({
                        withdraw: [{
                            containerName: withdrawn.plan.containerName,
                            mode: 'drain',
                            drainOwner: {
                                containerName: withdrawn.plan.containerName,
                                instanceId: String(withdrawn.predecessor.instanceId),
                                enableGeneration: String(withdrawn.predecessor.enableGeneration),
                                reason: 'replacement',
                            },
                        }],
                        reason: `${reason}:withdraw`,
                        applyLockCapability,
                    });
                    preparedGeneration = prepareWithdrawnReplacementEdgeRoutingGeneration({
                        containerName: withdrawn.plan.containerName,
                        agents: map,
                        reason,
                        applyLockCapability,
                    });
                } catch (error) {
                    // A drain that succeeded leaves the route drained; the
                    // inactive replacement below stages the plan's undrained
                    // route, so it may still take over.
                    const disposition = edgeWithdrawalRefusalDisposition(error);
                    // An operator drain that appeared after enable's preflight.
                    if (disposition === 'held') {
                        throw Object.assign(new Error(
                            `agent '${withdrawn.plan.containerName}' still requires an acknowledged targeted drain; enable is blocked`,
                        ), { code: 'PLOINKY_AGENT_DRAINING', cause: error });
                    }
                    if (preparedGeneration || disposition === 'defer') throw error;
                }
            }
            if (preparedGeneration) {
                // Prepared beside the drained active predecessor.
            } else if (effectiveAvailabilityMode === 'replacement') {
                // The rotated record names the predecessor's container ID and
                // engine (never its tuple), so the launch can remove that
                // container only by a receipt keyed by the rotated tuple. Make
                // each receipt durable before anything is inactivated or the
                // registry rotates; a failed write leaves both untouched.
                const carriedReceipts = [];
                for (const [index, plan] of plans.entries()) {
                    const ownership = predecessorOwnership[index];
                    if (!ownership) continue;
                    writeRuntimePredecessor({
                        containerName: plan.containerName,
                        successor: plan.record,
                        predecessor: ownership.predecessor,
                    });
                    if (ownership.predecessor.containerId) plan.record.containerId = ownership.predecessor.containerId;
                    if (ownership.predecessor.runtime) plan.record.runtime = ownership.predecessor.runtime;
                    if (ownership.priorReceipt) carriedReceipts.push(ownership.priorReceipt);
                }
                inactivateEdgeRoutingGeneration(`${reason}:source-stage`, { applyLockCapability });
                if (!markersRetired) retireNoWaitMarkers(supersededNoWaitRecords);
                saveAgents(map, { coordinate: false, applyLockCapability });
                // The receipts just written now carry every earlier receipt's
                // predecessor; the earlier ones bind no record any more.
                for (const receipt of carriedReceipts) {
                    try { retireRuntimePredecessor(receipt); } catch (_) {}
                }
                writeRoutingConfig(routing, { coordinate: false });
                const policyFile = path.join(
                    PLOINKY_WORKSPACE_ROOT,
                    '.ploinky',
                    'data',
                    'router-security',
                    'policy-state.json',
                );
                new FileSystemPolicyStateStore({ file: () => policyFile, coordinate: false }).write(policy);
                preparedGeneration = prepareEdgeRoutingGeneration({ reason, applyLockCapability });
            } else if (effectiveAvailabilityMode === 'additive') {
                retireNoWaitMarkers(supersededNoWaitRecords);
                preparedGeneration = prepareAdditiveEdgeRoutingGeneration({
                    reason,
                    routing,
                    agents: map,
                    policy,
                    manifestBytes,
                    applyLockCapability,
                });
            } else {
                throw new Error(`unsupported agent enable availability mode '${effectiveAvailabilityMode}'`);
            }
            for (const plan of plans) {
                if (plan.profileResolution.network.mode !== 'host') continue;
                plan.preparedHostModeCapability = prepareHostModeCapabilityForInactiveGeneration({
                    agentId: `agent:${plan.repoName}/${plan.shortAgentName}`,
                    instanceId: plan.instanceId,
                    enableGeneration: plan.enableGeneration,
                    routeKey: plan.routeKey,
                    containerName: plan.containerName,
                }, {
                    preparationLease: preparedGeneration.preparationLease,
                });
            }
        });
    } catch (error) {
        try {
            if (preparedGeneration?.preparationLease) {
                abortEdgeRoutingPreparation(preparedGeneration.preparationLease, {
                    reason: 'agent-enable-batch-prepare-failed',
                });
            }
        } catch (_) {}
        throw wrapLifecycleError(
            `prepare agent enable batch: candidate generation rejected: ${error?.message || error}`,
            error,
        );
    }

    for (const plan of plans) createPreparedWorkspaceStructure(plan);
    return {
        plans,
        previousAgents,
        previousRouting,
        preparedGeneration,
        availabilityMode: preparedGeneration?.preparationLease?.mode || availabilityMode,
    };
}

/** Validate enable arguments on detached desired state before cohort changes.
 * No prepared generation, workspace structure, or registry write is produced. */
export function previewAgentEnable(request, {
    readRegistry = readAgentRegistrySnapshot, readRouting = loadRoutingConfig,
    resolveInput = resolveAgentEnableInput,
} = {}) {
    const registry = readRegistry();
    const plan = planAgentEnable(request, structuredClone(registry), structuredClone(readRouting()), resolveInput(request));
    return { plan, predecessor: registry[plan.containerName] || null };
}

/** Coordinate existing GPU peers before enable captures its additive lease. */
export async function withMpsEnablePreparation(request, stage, {
    network = withNetworkLifecycleLock, preview = previewAgentEnable,
    loadMps = () => import('../sandbox/hardwareLimits/mpsLifecycle.mjs'),
    assertNotDraining = assertAgentServiceNotDraining,
} = {}) {
    return network(async (networkLifecycleCapability) => {
        const { plan, predecessor } = preview(request);
        // The launch would refuse an operator drain anyway. Refuse before anything
        // is retired or inactivated, so the other routes stay served.
        assertNotDraining(plan.containerName, { expectedPredecessor: registeredRuntimeTuple(predecessor) });
        const mps = await loadMps();
        const mpsLaunch = await mps.prepareMpsClientLaunch({ key: plan.containerName, record: predecessor || plan.record }, {
            desiredRecord: plan.record, networkLifecycleCapability,
        });
        return stage({ mps, mpsLaunch, preview: plan }, networkLifecycleCapability);
    });
}

// Profile rules for an operator-driven enable, applied before anything is
// prepared. Graph staging reaches `prepareAgentEnableBatch` directly with the
// profile the graph resolved, so this check never refuses a graph node.
//  - Under the captured PROD an agent without a `prod` profile refuses.
//  - A per-agent environment name that differs from the workspace profile
//    refuses: profiles are single-select, so an agent never runs another
//    environment's profile than the workspace. A role name stays allowed.
export function assertEnableProfileRules({ agentName, mode, repoNameParam, authOptions = {} }, {
    workspaceProfile = getActiveProfile(),
    prod = capturedProdIfCaptured(),
} = {}) {
    let manifestPath;
    let agentRef;
    try {
        const normalized = normalizeEnableArgs(agentName, mode, repoNameParam);
        const found = findAgent(normalized.agentName);
        manifestPath = found.manifestPath;
        agentRef = `${found.repo}/${found.shortAgentName}`;
    } catch (error) {
        if (prod) throw error;
        // The candidate preparation reports an unresolvable agent itself.
        return;
    }
    const requested = typeof authOptions?.profile === 'string' ? authOptions.profile.trim().toLowerCase() : '';
    if (requested && isEnvironmentProfile(requested) && requested !== workspaceProfile) {
        const error = new Error(
            `[profile] ${agentRef}: environment profile '${requested}' differs from the workspace profile '${workspaceProfile}'. `
            + `Select the workspace profile with 'ploinky profile ${requested}' instead of a per-agent choice.`,
        );
        error.code = 'PLOINKY_PROFILE_ENVIRONMENT_SCOPE';
        throw error;
    }
    if (prod) {
        let manifest;
        try {
            manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        } catch (error) {
            throw error;
        }
        followWorkspaceProfile(manifest, requested, workspaceProfile, { prod, agentRef });
    }
}

// An enable captures and merges only its own route into the existing production
// capture, before anything is prepared. Under the captured PROD that route's
// mcp-config must be tracked and identical to git HEAD, or the enable refuses;
// it never changes the captured `prod` value.
export function mergeEnableRouteGates({ agentName, mode, repoNameParam, aliasParam }, { merge = mergeEnabledRouteGates } = {}) {
    let routeKey;
    let agentDir;
    try {
        const normalized = normalizeEnableArgs(agentName, mode, repoNameParam);
        const found = findAgent(normalized.agentName);
        routeKey = normalizeAlias(aliasParam) || found.shortAgentName;
        agentDir = path.dirname(found.manifestPath);
    } catch (_) {
        // The candidate preparation reports an unresolvable agent itself.
        return { merged: false };
    }
    return merge(routeKey, { agentDir });
}

function captureEnableRouteGates(request) {
    const existing = readCapturedProdGates();
    if (existing.unavailable) {
        if (existing.reason === 'absent') return null;
        throw Object.assign(new Error('Captured production policy is unavailable'), { code: 'PLOINKY_PROD_POLICY_UNAVAILABLE' });
    }
    const normalized = normalizeEnableArgs(request.agentName, request.mode, request.repoNameParam);
    const found = findAgent(normalized.agentName);
    const routeKey = normalizeAlias(request.aliasParam) || found.shortAgentName;
    const route = dryCaptureProdGates({ prod: existing.prod, routes: [{ routeKey, agentDir: path.dirname(found.manifestPath) }] });
    return { ...existing, routes: { ...existing.routes, ...route.routes } };
}

export async function enableAgent(agentName, mode, repoNameParam, aliasParam, authModeParam, authOptions = {}) {
    // Enabling mutates the registry and admits a runtime: hold the workspace
    // mutation lease (reusing one this process already holds) for the whole
    // operation, before any runtime lock. The GPU peers are coordinated (under
    // the network lifecycle lock) only after the lease is held.
    return withHeldOrAcquiredWorkspaceMutationLease({ operation: 'agent-enable' }, async () => {
    const request = { agentName, mode, repoNameParam, aliasParam, authModeParam, authOptions };
    assertEnableProfileRules(request);
    captureEnableRouteGates(request);
    return withMpsEnablePreparation(request, async ({ mps, mpsLaunch }) => {
    let prepared;
    try {
        prepared = prepareAgentEnableBatch([{
            agentName,
            mode,
            repoNameParam,
            aliasParam,
            authModeParam,
            authOptions,
        }], { reason: 'agent-enable-prelaunch' });
    } catch (error) {
        throw wrapLifecycleError(
            `enable agent: candidate generation rejected: ${error?.message || error}`,
            error,
        );
    }
    const [plan] = prepared.plans;
    const {
        agentPath,
        alias,
        containerName,
        enableGeneration,
        instanceId,
        manifest,
        preferredHostPort,
        profileResolution,
        record,
        repoName,
        routeKey,
        routerEndpoint,
        runtimeAdmission,
        runMode,
        shortAgentName,
    } = plan;

    let started = null;
    let activated = false;
    try {
        return await withNetworkLifecycleLock(async (networkLifecycleCapability) => {
            console.log(`Starting agent '${shortAgentName}' from repo '${repoName}'...`);
            started = await ensureAgentService(shortAgentName, manifest, agentPath, {
                containerName,
                alias: alias || undefined,
                preferredHostPort,
                profileName: profileResolution.resolvedProfileName,
                profileResolution,
                routerEndpoint,
                instanceId,
                enableGeneration,
                forceRecreate: true,
                forceRecreateReason: 'agent enable',
                // The record this enable replaces, captured before the batch
                // rotated the registry, is the only runtime it may stop.
                expectedPredecessor: registeredRuntimeTuple(prepared.previousAgents?.[containerName]),
                preservePreparedRegistryRecord: true,
                preparedRegistryRecord: record,
                preparationLease: prepared.preparedGeneration?.preparationLease,
                preparedHostModeCapability: plan.preparedHostModeCapability,
                networkLifecycleCapability,
                runtimeAdmission,
                ...(mpsLaunch ? { mpsLaunch } : {}),
            });
            mps.trackMpsRuntimePending(started, { mpsLaunch, key: containerName });
            verifyEnabledAgentStarted(shortAgentName, started?.containerName || containerName, {
                runtime: started?.runtime || started?.registryRecord?.runtime || 'container',
            });
            await waitForEnabledAgentReadiness(shortAgentName, manifest, started, {
                networkMode: profileResolution.network.mode,
                generationDigest: prepared.preparedGeneration?.preparationLease?.preparedGeneration || '',
            });

            const hostPort = profileResolution.network.mode === 'none'
                ? undefined
                : started?.hostPort || preferredHostPort;
            if (!started?.registryRecord) {
                throw new Error(`runtime '${containerName}' returned no exact registry record`);
            }
            const finalAgents = structuredClone(prepared.preparedGeneration.generation.agents);
            finalAgents[started.containerName || containerName] = started.registryRecord;
            const finalRouting = structuredClone(prepared.preparedGeneration.generation.routing);
            finalRouting.routes = finalRouting.routes || {};
            finalRouting.routes[routeKey] = mergeRuntimeRoute(finalRouting.routes[routeKey], {
                container: started?.containerName || containerName,
                hostPath: agentPath,
                repo: repoName,
                agent: shortAgentName,
                ...(alias ? { alias } : {}),
            }, { hostPort });
            const finalLease = started?.preparationLease
                || prepared.preparedGeneration?.preparationLease;
            await mps.verifyMpsRuntimeReady(started);
            const capture = captureEnableRouteGates(request);
            let stagedPolicy;
            const policyOptions = capture ? {
                beforeSelectorCommit() {
                    stagedPolicy = stageProdGates(capture);
                    return () => stagedPolicy.rollback();
                },
                afterSelectorCommit() {
                    activated = true;
                    stagedPolicy.finalize();
                },
            } : { afterSelectorCommit() { activated = true; } };
            withEdgeGenerationApplyLock((applyLockCapability) => {
                // Additive and withdrawn leases keep their active predecessor
                // selected until this commit publishes the ready runtime.
                if (finalLease?.mode === 'additive' || finalLease?.mode === 'withdrawn') {
                    commitAdditiveEdgeRoutingGeneration(finalLease, {
                        routing: finalRouting,
                        agents: finalAgents,
                        applyLockCapability,
                        ...policyOptions,
                    });
                    return;
                }
                // Same-name re-enable cannot shadow its predecessor. Its earlier
                // replacement preparation already made routing inactive; publish
                // the ready locator, then activate only the exact
                // replacement lease. No stale predecessor selector is restored.
                saveAgents(finalAgents, { coordinate: false, applyLockCapability });
                writeRoutingConfig(finalRouting, { coordinate: false });
                applyEdgeRoutingGeneration({
                    reason: 'agent-enable-replacement-ready',
                    preparationLease: finalLease,
                    applyLockCapability,
                    networkLifecycleCapability,
                    ...policyOptions,
                });
            }, { preparationLease: finalLease });

            await mps.acknowledgeMpsRuntimeReady(started);
            if (started?.durableCandidate) {
                try { retireRuntimeCandidate(started.durableCandidate); } catch (error) {
                    console.warn(`[enable] ${shortAgentName}: runtime committed; candidate receipt retained: ${error.message}`);
                }
            }

            return { containerName: started?.containerName || containerName, repoName, shortAgentName, alias: alias || undefined, auth: record.auth, runMode, hostPort };
        });
    } catch (error) {
        if (activated || error.edgeSelectorCommitted || error.edgeSelectorIndeterminate) {
            const state = error.edgeSelectorIndeterminate ? 'selector publication is indeterminate' : 'activated';
            throw wrapLifecycleError(`enable agent: '${shortAgentName}' ${state}; settlement requires recovery: ${error?.message || error}`, error);
        }
        const failedCandidate = started || error?.ploinkyRestartCandidate || null;
        if (failedCandidate?.containerName
            && failedCandidate?.cleanupReceipt
            && failedCandidate.exactCleanupPerformed !== true) {
            try {
                cleanupExactAgentRuntimeCandidate(failedCandidate);
            } catch (cleanupError) {
                error.message = `${error.message}; exact candidate cleanup failed: ${cleanupError?.message || cleanupError}`;
            }
        }
        try {
            const failedLease = started?.preparationLease
                || prepared?.preparedGeneration?.preparationLease;
            if (failedLease) {
                abortEdgeRoutingPreparation(failedLease, {
                    reason: 'agent-enable-start-failed',
                });
            }
        } catch (_) {}
        throw wrapLifecycleError(
            `enable agent: failed to start '${shortAgentName}': ${error?.message || error}`,
            error,
        );
    }
    });
    });
}

function routeKeyForEnabledRecord(record) {
    return String(record?.alias || record?.agentName || '').trim();
}

function removeDisabledRoutes(routing, disabledRecords, exactRemaining) {
    const next = routing && typeof routing === 'object' ? routing : { routes: {} };
    next.routes = next.routes && typeof next.routes === 'object' ? next.routes : {};
    for (const { containerName, record } of disabledRecords) {
        const routeKey = routeKeyForEnabledRecord(record);
        const route = next.routes[routeKey];
        const exactOwner = route
            && String(route.repo || '') === String(record?.repoName || '')
            && String(route.agent || '') === String(record?.agentName || '')
            && String(route.alias || '') === String(record?.alias || '');
        const ownsUnboundRoute = exactOwner && (!exactRemaining || (!route.container
            && !Object.values(exactRemaining).some(other => other?.type === 'agent'
                && !isCanaryRecord(other) && routeKeyForEnabledRecord(other) === routeKey)));
        if (route && (String(route.container || '') === containerName || ownsUnboundRoute)) {
            delete next.routes[routeKey];
        }
        if (String(next.static?.container || '') === containerName) {
            delete next.static;
        }
    }
    return next;
}

// Disabling rewrites the registry, routing sources and edge selector, then
// removes a runtime. Serialize it like every other lifecycle transaction: the
// workspace mutation lease first (no-wait workers take the network lock only
// inside it), then a bounded wait for the network lifecycle lock. Both stay
// held across registry resolution, staging, physical removal and the selector
// commit, so a disable that waited never writes back a stale registry and its
// removal and commit inherit the network capability instead of failing fast.
function withAgentDisableLocks(operation, dependencies, callback) {
    const withWorkspaceLease = dependencies.withWorkspaceLeaseImpl || withHeldOrAcquiredWorkspaceMutationLease;
    const withNetworkLock = dependencies.withNetworkLockImpl || withNetworkLifecycleLockAsync;
    const leaseOptions = dependencies.workspaceLeaseWaitMs === undefined
        ? { operation }
        : { operation, waitTimeoutMs: dependencies.workspaceLeaseWaitMs };
    return withWorkspaceLease(leaseOptions, () => withNetworkLock(
        () => callback(),
        { waitMs: dependencies.networkLockWaitMs ?? NETWORK_LOCK_WAIT_MS },
    ));
}

const DISABLE_BUSY_WAIT_MS = 10 * 60 * 1000;
const DISABLE_BUSY_RETRY_MS = 250;

// A disable withdraws its routes only while no lifecycle preparation is
// outstanding and the edge lock is free. Both refusals happen before any
// mutation, so the disable releases its locks (the preparation owner needs
// them to finish) and retries until the workspace mutation lease wait elapses.
// A preparation whose owner process stopped can never finish, so the disable
// refuses at once instead of waiting (a caller reusing a held workspace lease
// would otherwise hold it for the whole wait).
async function withAgentDisableRetry(operation, dependencies, callback) {
    const waitMs = Math.max(0, Number(dependencies.workspaceLeaseWaitMs ?? DISABLE_BUSY_WAIT_MS) || 0);
    const retryMs = Math.max(1, Number(dependencies.disableBusyRetryMs ?? DISABLE_BUSY_RETRY_MS) || DISABLE_BUSY_RETRY_MS);
    const ownerStopped = dependencies.preparationOwnerStopped || edgePreparationOwnerStopped;
    const deadline = Date.now() + waitMs;
    for (;;) {
        try {
            return await withAgentDisableLocks(operation, dependencies, callback);
        } catch (error) {
            if (edgeWithdrawalRefusalDisposition(error) !== 'defer' || Date.now() + retryMs > deadline) throw error;
            if (error?.code === 'EDGE_PREPARATION_BUSY') {
                const owner = error.preparationOwner;
                if (owner && ownerStopped(owner)) {
                    error.message += `; its owner pid ${owner.pid} stopped, so waiting cannot clear it`;
                    error.preparationOwnerStopped = true;
                    throw error;
                }
            }
        }
        await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
}

// The edge generation digest covers the raw registry and routing bytes, so a
// rollback restores exactly what was read; re-serialized objects could select
// a different generation than the one this disable inactivated.
function snapshotDisableSources() {
    const paths = resolveEdgeGenerationPaths();
    const capture = (file) => {
        try {
            return { bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 };
        } catch (error) {
            if (error?.code === 'ENOENT') return null;
            throw error;
        }
    };
    let selector = null;
    try { selector = readEdgeRoutingSelection().selector; } catch (_) {}
    return {
        selector,
        files: [paths.agentsFile, paths.routingFile].map((file) => [file, capture(file)]),
    };
}

function restoreDisableSources(snapshot) {
    for (const [file, saved] of snapshot?.files || []) {
        if (!saved) {
            fs.rmSync(file, { force: true });
            continue;
        }
        const temporary = `${file}.${process.pid}.${Date.now()}.restore.tmp`;
        fs.writeFileSync(temporary, saved.bytes, { mode: saved.mode });
        fs.renameSync(temporary, file);
    }
}

// Runtime removal was refused before any runtime was signalled or removed, so
// the disable did not happen. Restore the exact registry and routing bytes and,
// when this disable inactivated an active generation, reactivate exactly that
// generation. Anything that cannot be proven identical stays inactive.
function rollBackRefusedAgentDisable(prepared, snapshot, refusal, {
    message,
    reason,
    withApplyLock = withEdgeGenerationApplyLock,
    abortPreparation = abortEdgeRoutingPreparation,
    applyGeneration = applyEdgeRoutingGeneration,
    inactivateGeneration = inactivateEdgeRoutingGeneration,
    restoreSourcesImpl = restoreDisableSources,
} = {}) {
    let restored = false;
    let outcome;
    try {
        withApplyLock((applyLockCapability) => {
            if (prepared?.preparationLease) {
                abortPreparation(prepared.preparationLease, { reason, applyLockCapability });
            }
            restoreSourcesImpl(snapshot);
            restored = true;
        }, { preparationLease: prepared?.preparationLease });
        const prior = snapshot?.selector;
        if (prior?.state === 'active' && prior.generation) {
            // A withdrawal left its own active generation selected; the prior
            // one publishes the same semantics and keeps its readiness.
            let publicationPredecessor;
            if (!prepared?.preparationLease) {
                try {
                    const { selector } = readEdgeRoutingSelection();
                    if (selector?.state === 'active') publicationPredecessor = selector;
                } catch (_) {}
            }
            applyGeneration({
                reason,
                expectedGeneration: prior.generation,
                ...(publicationPredecessor ? { publicationPredecessor } : {}),
            });
            outcome = 'its registration and routing were restored';
        } else {
            outcome = 'its registration and routing were restored; the routing generation was not active before this disable and stays inactive';
        }
    } catch (restoreError) {
        try { inactivateGeneration(`${reason}-failed`, { preserveSelectedGeneration: true }); } catch (_) {}
        if (prepared?.preparationLease) {
            try { abortPreparation(prepared.preparationLease, { reason: `${reason}-failed` }); } catch (_) {}
        }
        outcome = restored
            ? `its registration and routing were restored, but the prior routing generation could not be reactivated (${restoreError?.message || restoreError}); routing stays inactive`
            : `restoring its prior registration failed (${restoreError?.message || restoreError}); routing stays inactive`;
    }
    const error = new Error(`${message}: runtime removal was refused before the runtime was touched (${refusal?.message || refusal}); ${outcome}`);
    error.code = 'PLOINKY_AGENT_DISABLE_REFUSED';
    error.cause = refusal;
    return error;
}

// Withdraw the disabled runtimes' routes and registry records from the active
// generation before any runtime is touched (D3). Only a withdrawal that cannot
// be proven a strict subset falls back to the inactive route-removal staging
// committed after physical removal; contention is left to the caller's retry.
function stageAgentDisableGeneration(map, disabledRecords, {
    reason,
    exactMarketplaceSelection = false,
    inactivateGeneration = inactivateEdgeRoutingGeneration,
    saveAgentsImpl = saveAgents,
    readRoutingImpl = loadRoutingConfig,
    writeRoutingImpl = (routing) => writeRoutingConfig(routing, { coordinate: false }),
    prepareGeneration = prepareEdgeRoutingGeneration,
    withApplyLock = withEdgeGenerationApplyLock,
    retireNoWaitMarkersImpl = retireNoWaitRunMarkers,
    commitWithdrawal = commitWithdrawalEdgeRoutingGeneration,
    readPreparationOwner = readEdgeRoutingPreparationOwner,
} = {}) {
    return withApplyLock((applyLockCapability) => {
        const preparationOwner = readPreparationOwner();
        if (preparationOwner) {
            const busy = new Error('disable agent: an edge lifecycle preparation is outstanding');
            busy.code = 'EDGE_PREPARATION_BUSY';
            busy.preparationOwner = preparationOwner;
            throw busy;
        }
        retireNoWaitMarkersImpl(disabledRecords.map(({ containerName, record }) => (
            record?.type === 'agent'
                ? { containerName, record }
                : containerName
        )));
        const routing = removeDisabledRoutes(readRoutingImpl(), disabledRecords, exactMarketplaceSelection ? map : null);
        try {
            const withdrawn = commitWithdrawal({
                withdraw: disabledRecords.map(({ containerName }) => ({ containerName, mode: 'remove' })),
                routing,
                agents: map,
                reason: `${reason}:withdraw`,
                applyLockCapability,
            });
            if (withdrawn?.selector?.state !== 'active') {
                throw new Error('disable agent: route withdrawal did not keep an active generation');
            }
            return { withdrawn };
        } catch (error) {
            if (edgeWithdrawalRefusalDisposition(error) === 'defer') throw error;
        }
        inactivateGeneration(reason, { applyLockCapability });
        saveAgentsImpl(map, { coordinate: false, applyLockCapability });
        writeRoutingImpl(routing, { coordinate: false, applyLockCapability });
        const prepared = prepareGeneration({ reason, applyLockCapability });
        if (prepared?.selector?.state !== 'inactive') {
            throw new Error('disable agent: prepared route-removal generation did not remain inactive');
        }
        return prepared;
    });
}

function commitAgentDisableGeneration(prepared, {
    reason,
    applyGeneration = applyEdgeRoutingGeneration,
    inactivateGeneration = inactivateEdgeRoutingGeneration,
    abortPreparation = abortEdgeRoutingPreparation,
} = {}) {
    try {
        return applyGeneration({
            reason,
            preparationLease: prepared?.preparationLease,
        });
    } catch (error) {
        try {
            inactivateGeneration(`${reason}-failed`, {
                preserveSelectedGeneration: true,
            });
        } catch (_) {}
        try {
            if (prepared?.preparationLease) {
                abortPreparation(prepared.preparationLease, { reason: `${reason}-failed` });
            }
        } catch (_) {}
        throw error;
    }
}

// The routes were already withdrawn from an active generation, so nothing can
// reach the runtime any more. It may still exist; report it for cleanup.
function orphanedDisableRuntimeError(message, disabledRecords, cause) {
    const error = new Error(`${message}: ${cause?.message || cause}; its routes and registration stay withdrawn and the runtime may still exist`);
    error.code = 'PLOINKY_AGENT_DISABLE_RUNTIME_ORPHANED';
    error.cause = cause;
    error.cleanupReceipt = Object.freeze({
        reason: 'agent-disable-runtime-removal-failed',
        runtimes: Object.freeze(disabledRecords.map(({ containerName, record }) => Object.freeze({
            containerName,
            ...(record?.containerId ? { containerId: String(record.containerId) } : {}),
            ...(record?.instanceId ? { instanceId: String(record.instanceId) } : {}),
            ...(record?.enableGeneration ? { enableGeneration: String(record.enableGeneration) } : {}),
        }))),
    });
    return error;
}

function removeDisabledRuntimes(disabledRecords, {
    stopAndRemoveImpl = stopAndRemove,
    stopAndRemoveManyImpl = stopAndRemoveMany,
    isSandboxRuntimeImpl = isSandboxRuntime,
    stopSandboxImpl = stopBwrapProcess,
    sandboxRunningImpl = isBwrapProcessRunning,
    sandboxObserveImpl = observeSandboxRuntime,
    classifyRecordRuntimeImpl = classifyRecordRuntime,
    containerExistsImpl = containerExists,
} = {}) {
    const containerTargets = [];
    const containerRecords = {};
    let sandboxSignalled = false;
    // Classify and observe every native target before the first signal: a
    // runtime whose owner cannot be verified refuses the whole removal while
    // nothing has been touched, so the caller restores the registration.
    const nativeTargets = new Set();
    for (const { containerName, record } of disabledRecords) {
        if (isSandboxRuntimeImpl(record?.runtime)) {
            nativeTargets.add(containerName);
        } else if (!record?.runtime) {
            const classified = classifyRecordRuntimeImpl(containerName, record);
            if (classified.kind === 'native') nativeTargets.add(containerName);
            else if (classified.kind === 'unknown') {
                const error = new Error(`sandbox runtime '${containerName}' could not be verified (${classified.observation?.reason}); nothing was stopped`);
                error.runtimeUntouched = true;
                throw error;
            }
        }
        if (nativeTargets.has(containerName)) {
            const observed = sandboxObserveImpl(containerName);
            if (observed?.state === 'unknown') {
                const error = new Error(`sandbox runtime '${containerName}' could not be verified (${observed.reason}); nothing was stopped`);
                error.runtimeUntouched = true;
                throw error;
            }
        }
    }
    for (const { containerName, record } of disabledRecords) {
        if (nativeTargets.has(containerName)) {
            sandboxSignalled = true;
            stopSandboxImpl(containerName);
            if (sandboxRunningImpl(containerName)) {
                throw new Error(`sandbox runtime '${containerName}' is still running`);
            }
            // A stop is complete only when the exact process is observed gone;
            // an unverifiable slot is never reported as removed.
            const remaining = sandboxObserveImpl(containerName);
            if (remaining?.state !== 'absent') {
                throw new Error(`sandbox runtime '${containerName}' is still running or its stop could not be verified (${remaining?.state}: ${remaining?.reason})`);
            }
        } else {
            containerTargets.push(containerName);
            containerRecords[containerName] = record;
        }
    }
    const preserved = new Map();
    const onPreserved = (entry) => { preserved.set(entry.name, entry); };
    let removed = [];
    if (containerTargets.length === 1) {
        removed = stopAndRemoveImpl(containerTargets[0], { records: containerRecords, onPreserved }) || [];
    } else if (containerTargets.length > 1) {
        removed = stopAndRemoveManyImpl(containerTargets, { records: containerRecords, onPreserved }) || [];
    }
    const retained = containerTargets.filter((containerName) => containerExistsImpl(containerName));
    if (retained.length) {
        const reasons = retained
            .filter((containerName) => preserved.has(containerName))
            .map((containerName) => `${containerName}: ${preserved.get(containerName).error?.message || 'preserved'}`);
        const error = new Error(`runtime removal left existing container(s): ${retained.join(', ')}`
            + (reasons.length ? ` (${reasons.join('; ')})` : ''));
        // Untouched only on positive evidence: nothing was signalled or
        // removed, and every retained runtime was refused before its first
        // signal. Anything else leaves uncertain runtime state and fails closed.
        if (!sandboxSignalled && removed.length === 0
            && [...preserved.values()].every((entry) => entry.runtimeTouched === false)
            && retained.every((containerName) => preserved.get(containerName)?.runtimeTouched === false)) {
            error.runtimeUntouched = true;
        }
        throw error;
    }
}

function configuredStaticRegistration(map, config, readRoutingImpl = loadRoutingConfig) {
    const container = String(config?.static?.container || '').trim();
    if (container) return container;
    const reference = String(config?.static?.agent || '').trim();
    if (!reference) return null;
    try {
        const selected = resolveEnabledAgentRecordFromMap(reference, map);
        if (selected && (!selected.record.alias || selected.record.alias === reference || selected.containerName === reference)) {
            return selected.containerName;
        }
    } catch (_) {}
    const routedAlias = configuredRoutedStaticAlias(map, reference, readRoutingImpl);
    if (routedAlias) return routedAlias;
    // A configured bare/qualified primary can acquire additional aliases later.
    // Without an exact routed alias, they do not replace the primary selection.
    const primaryRecords = Object.fromEntries(Object.entries(map || {}).filter(([, record]) =>
        record?.type === 'agent' && !isCanaryRecord(record) && !String(record.alias || '').trim()));
    try {
        const primary = resolveEnabledAgentRecordFromMap(reference, primaryRecords);
        if (primary) return primary.containerName;
    } catch (_) {}
    return null;
}

function configuredRoutedStaticAlias(map, reference, readRoutingImpl) {
    // Workspace start normalizes an alias selection to its qualified source.
    // Only the matching exact routed alias can distinguish that selection from
    // a configured primary which is currently stopped and unregistered.
    const source = parseQualifiedAgentReference(reference);
    if (!source.qualified || source.malformed) return null;
    let routing;
    try { routing = readRoutingImpl(); } catch (_) { return null; }
    const routedContainer = String(routing?.static?.container || '').trim();
    const routedSource = parseQualifiedAgentReference(String(routing?.static?.agent || '').trim());
    const record = map?.[routedContainer];
    if (!record || record.type !== 'agent' || isCanaryRecord(record) || !record.alias
        || record.repoName !== source.repoName || record.agentName !== source.agentName
        || routedSource.malformed || routedSource.repoName !== source.repoName
        || routedSource.agentName !== source.agentName) return null;
    const route = routing?.routes?.[record.alias];
    if (!route || route.container !== routedContainer || route.repo !== record.repoName
        || route.agent !== record.agentName || route.alias !== record.alias) return null;
    return routedContainer;
}

function sourceDirectoryIdentity(target) {
    const realpath = fs.realpathSync(target);
    const stat = fs.statSync(realpath, { bigint: true });
    if (!stat.isDirectory()) throw new Error(`Agent source is not a directory: ${target}`);
    return { realpath, device: stat.dev, inode: stat.ino };
}

function agentSourceDirectories(record) {
    const root = path.join(resolveAgentRepositoryPath(record.repoName), record.agentName);
    const code = path.join(root, 'code');
    const skills = path.join(root, 'skills');
    return {
        code: sourceDirectoryIdentity(fs.existsSync(code) ? code : root),
        skills: fs.existsSync(skills) ? sourceDirectoryIdentity(skills) : null,
    };
}

function sameSourceDirectory(left, right) {
    return Boolean(left && right && (left.realpath === right.realpath
        || left.device === right.device && left.inode === right.inode));
}

// These two lookups are shared by source name, not owned by an individual
// alias. Remove only a link into the retired source when no surviving exact
// principal or physical-source consumer can still need it.
function removeUnusedAgentSourceLinks(record, remaining) {
    if (!record?.repoName || !record.agentName) return;
    const survivors = Object.values(remaining || {}).filter(candidate =>
        candidate?.type === 'agent' && !isCanaryRecord(candidate) && candidate.agentName === record.agentName);
    if (survivors.some(candidate => candidate.repoName === record.repoName)) return;
    let retired;
    try { retired = agentSourceDirectories(record); } catch (_) { return; }
    for (const [kind, link] of [['code', getAgentCodePath(record.agentName)], ['skills', getAgentSkillsPath(record.agentName)]]) {
        const before = fs.lstatSync(link, { bigint: true, throwIfNoEntry: false });
        if (!before?.isSymbolicLink() || !retired[kind]) continue;
        const text = fs.readlinkSync(link);
        let actual;
        try { actual = sourceDirectoryIdentity(link); } catch (_) { continue; }
        if (!sameSourceDirectory(actual, retired[kind])) continue; // Another source or user replacement.
        const needed = survivors.some(candidate => {
            try { return sameSourceDirectory(actual, agentSourceDirectories(candidate)[kind]); }
            catch (_) { return true; } // Unknown surviving source: preserve the shared lookup.
        });
        if (needed) continue;
        const current = fs.lstatSync(link, { bigint: true, throwIfNoEntry: false });
        if (current?.isSymbolicLink() && current.dev === before.dev && current.ino === before.ino
            && fs.readlinkSync(link) === text) fs.unlinkSync(link);
    }
}

export async function disableAgent(agentRef, dependencies = {}) {
    const input = typeof agentRef === 'string' ? agentRef.trim() : '';
    if (!input) {
        throw new Error("disable agent: missing agent name. Usage: disable <agentName>");
    }

    const hasNamespace = /[:/]/.test(input);
    let targetRepo = null;
    let targetAgent = input;

    if (hasNamespace) {
        const parts = input.split(/[:/]/).filter(Boolean);
        if (parts.length !== 2) {
            throw new Error(`disable agent: invalid identifier '${input}'. Use <repo>/<agent>.`);
        }
        [targetRepo, targetAgent] = parts;
    }

    return withAgentDisableRetry('agent-disable', dependencies, () => disableAgentLocked(
        { input, hasNamespace, targetRepo, targetAgent },
        dependencies,
    ));
}

function marketplaceSourceRecords(map, repoName, agentName) {
    return Object.entries(map || {}).filter(([key, record]) => key !== '_config'
        && record?.type === 'agent' && !isCanaryRecord(record)
        && record.repoName === repoName && record.agentName === agentName);
}

const marketplaceIdentity = ([containerName, { repoName, agentName, alias, instanceId, enableGeneration, containerId, launchId }]) => (
    { containerName, repoName, agentName, alias: alias || '', instanceId, enableGeneration, containerId, launchId }
);

// Marketplace identifies a source and optionally a registry key. Snapshot just
// the registered identity so an intervening replacement cannot inherit admission.
// A request may also name the instance a finding was about (`expectedInstanceId`,
// `expectedEnableGeneration`, the values the workspace-process stream publishes as
// `owner.instance` and `owner.enableGeneration`). Each given value must equal the
// registered one exactly: a record without it never matches. The values never
// select a target. When they are given and the named key is no longer registered
// for this agent (a recreate re-keys the runtime as NAME__candidate_<12 hex>) but
// another instance of the agent is, the finding is about an earlier instance:
// `stale_target`. A target with no instance at all has nothing the values could
// describe. The stale answer carries the identity of the running instance only so
// the caller can log its alias; it never echoes the given values. The admission
// keeps the values, so every later resolve under the mutation lock repeats this.
export function admitMarketplaceDisable(map, { agentRef, instance, expectedInstanceId, expectedEnableGeneration }) {
    const source = parseQualifiedAgentReference(agentRef);
    if (!source.qualified || source.malformed) return { status: 'not-found' };
    const records = marketplaceSourceRecords(map, source.repoName, source.agentName);
    if (instance === undefined && records.length > 1) return { status: 'agent_instance_required' };
    const selected = instance === undefined ? records[0] : records.find(([key]) => key === instance);
    const expected = {
        ...(expectedInstanceId === undefined ? {} : { expectedInstanceId }),
        ...(expectedEnableGeneration === undefined ? {} : { expectedEnableGeneration }),
    };
    const given = Object.keys(expected).length > 0;
    if (!selected && instance !== undefined) {
        if (given && records.length) {
            return { status: 'stale_target', identity: records.length === 1 ? marketplaceIdentity(records[0]) : null };
        }
        return { status: 'agent_instance_not_found' };
    }
    let identity = null;
    if (selected) {
        identity = marketplaceIdentity(selected);
        if ((expectedInstanceId !== undefined && expectedInstanceId !== identity.instanceId)
            || (expectedEnableGeneration !== undefined && expectedEnableGeneration !== identity.enableGeneration)) {
            return { status: 'stale_target', identity };
        }
    } else if (given) {
        return { status: 'agent_instance_not_found' };
    }
    return { agentRef, ...(instance === undefined ? {} : { instance }), ...expected, identity };
}

export async function disableMarketplaceAgent(admission, dependencies = {}) {
    const { repoName: targetRepo, agentName: targetAgent, qualified, malformed } = parseQualifiedAgentReference(admission.agentRef);
    if (!qualified || malformed) return { status: 'not-found' };
    return withAgentDisableRetry('agent-disable', dependencies, () => disableAgentLocked({
        input: admission.agentRef, hasNamespace: true, targetRepo, targetAgent, admission,
    }, dependencies));
}

function resolveMarketplaceDisableMatches(map, { admission }) {
    const current = admitMarketplaceDisable(map, admission);
    if (current.status) return current;
    if (!isDeepStrictEqual(admission.identity, current.identity)) {
        // With expected values the request named an instance: one that changed under the lock is a stale target.
        if ((admission.expectedInstanceId !== undefined || admission.expectedEnableGeneration !== undefined) && current.identity) {
            return { status: 'stale_target', identity: current.identity };
        }
        return { status: admission.identity ? 'agent_instance_not_found' : 'not-found' };
    }
    const key = current.identity?.containerName;
    return { matches: key ? [[key, map[key]]] : [] };
}

function staticReferenceNames(reference, containerName, record) {
    if (typeof reference !== 'string' || !reference) return false;
    const source = parseQualifiedAgentReference(reference);
    if (source.qualified) return source.repoName === record.repoName && source.agentName === record.agentName;
    return reference === record.agentName || reference === record.alias || reference === containerName;
}

// A configured bare name can be both a primary source and another
// registration's alias. Prefer the persisted static container and route.
function marketplaceRegisteredStaticOwner(map, [key, record], readRouting) {
    const configured = map._config?.static;
    if (!configured) return {};
    const routing = readRouting();
    const routed = routing?.static;
    const containers = [configured.container, routed?.container].filter(Boolean);
    const claimed = containers.includes(key);
    const conflict = claimed ? { status: 'not-found' } : {};
    if (containers.some(name => name !== key)
        || !staticReferenceNames(configured.agent, key, record)
        || (routed?.agent && !staticReferenceNames(routed.agent, key, record))) return conflict;
    const route = routing?.routes?.[routeKeyForEnabledRecord(record)];
    if (route && ((route.container && route.container !== key) || (route.repo && route.repo !== record.repoName)
        || (route.agent && route.agent !== record.agentName) || (route.alias && route.alias !== record.alias))) return conflict;
    if (claimed) return { containerName: key };
    // A qualified source selects its primary unless the static container
    // identifies an alias. A bare alias needs its matching route or exact key.
    if (record.alias && configured.agent !== record.alias && configured.agent !== key) return {};
    if (route?.container === key && route.repo === record.repoName && route.agent === record.agentName) {
        return { containerName: key };
    }
    if (record.alias && configured.agent !== key) return {};
    const candidates = Object.entries(map).filter(([name, other]) => other?.type === 'agent' && !isCanaryRecord(other)
        && staticReferenceNames(configured.agent, name, other)
        && (!routed?.agent || staticReferenceNames(routed.agent, name, other))
        && (!other.alias || configured.agent === other.alias || configured.agent === name));
    return candidates.length === 1 && candidates[0][0] === key ? { containerName: key } : {};
}

// Without a registry record a bare configured name could belong to any repo.
// Only its qualified source or a corroborating route can authorize this path.
function ownsMarketplaceStatic(map, { targetRepo, targetAgent }, readRouting) {
    const configured = map?._config?.static;
    const isSource = (ref) => {
        const source = parseQualifiedAgentReference(String(ref || ''));
        return source.repoName === targetRepo && source.agentName === targetAgent;
    };
    if (!isSource(configured?.agent) && configured?.agent !== targetAgent) return false;
    const routing = readRouting();
    const routed = routing?.static;
    if (routed?.agent && !isSource(routed.agent) && routed.agent !== targetAgent) return false;
    if (configured.container && routed?.container && configured.container !== routed.container) return false;
    const container = configured.container || routed?.container;
    if (container && Object.hasOwn(map, container)) return false;
    let corroborated = isSource(routed?.agent);
    for (const [key, route] of Object.entries(routing?.routes || {})) {
        if (key !== targetAgent && !(container && route?.container === container)) continue;
        if (route?.repo !== targetRepo || route.agent !== targetAgent
            || (container && route.container && route.container !== container)
            || (route.container && Object.hasOwn(map, route.container))) return false;
        corroborated = true;
    }
    return isSource(configured.agent) || corroborated;
}

function resolveDisableMatches(map, { input, hasNamespace, targetRepo, targetAgent }) {
    const directRecord = (map && map[input] && map[input].type === 'agent' && !isCanaryRecord(map[input])) ? map[input] : null;
    const entries = Object.entries(map || {})
        .filter(([key, value]) => key !== '_config' && value && typeof value === 'object')
        .filter(([, value]) => value.type === 'agent' && !isCanaryRecord(value));

    const aliasEntry = (!directRecord)
        ? entries.find(([, value]) => {
            if (!value || !value.alias) return false;
            if (value.alias === input) return true;
            if (hasNamespace) {
                return value.repoName === targetRepo && value.alias === targetAgent;
            }
            return false;
        })
        : null;

    let matches;
    if (directRecord) {
        matches = [[input, directRecord]];
    } else if (aliasEntry) {
        matches = [[aliasEntry[0], aliasEntry[1]]];
    } else {
        matches = entries.filter(([, value]) => {
            const repoName = String(value.repoName || '').trim();
            const agentName = String(value.agentName || '').trim();
            if (!agentName) return false;
            if (hasNamespace) {
                return agentName === targetAgent && repoName === targetRepo;
            }
            return agentName === targetAgent;
        });
    }

    return { matches, directRecord };
}

async function reconcileDisableTargets(map, targets, dependencies, reload = false) {
    const reconcile = dependencies.reconcileCanariesImpl || reconcileCanaries;
    let changed = false;
    for (const primaryContainer of targets) {
        const record = map[primaryContainer];
        if (record?.type !== 'agent' || isCanaryRecord(record)) continue;
        const ended = await reconcile({
            reason: 'disable',
            workspaceRoot: PLOINKY_WORKSPACE_ROOT,
            routeKey: routeKeyForEnabledRecord(record),
            primaryContainer,
        });
        if (ended.length) changed = true;
    }
    // Teardown published a registry without the secondaries. Stage disable
    // from that publication, or its write would restore their old records.
    return changed || (reload && targets.length) ? (dependencies.loadAgentsImpl || loadAgents)() : map;
}

async function disableAgentLocked(selection, dependencies) {
    const { input, hasNamespace, targetRepo, targetAgent } = selection;
    const loadAgentsImpl = dependencies.loadAgentsImpl || loadAgents;
    const applyGeneration = dependencies.applyGeneration || applyEdgeRoutingGeneration;
    const inactivateGeneration = dependencies.inactivateGeneration || inactivateEdgeRoutingGeneration;
    const abortPreparation = dependencies.abortPreparation || abortEdgeRoutingPreparation;
    const snapshotSources = dependencies.snapshotSourcesImpl || snapshotDisableSources;
    const initial = loadAgentsImpl();
    const exact = Boolean(selection.admission);
    const resolve = exact ? resolveMarketplaceDisableMatches : resolveDisableMatches;
    let resolved = resolve(initial, selection);
    if (resolved.status) return resolved;
    const targets = resolved.matches.length === 1 ? [resolved.matches[0][0]] : [];
    const map = await reconcileDisableTargets(initial, targets, dependencies, exact);
    if (exact || map !== initial) resolved = resolve(map, selection);
    if (resolved.status) return resolved;
    const { matches, directRecord } = resolved;
    const config = (map && typeof map._config === 'object') ? map._config : null;
    if (exact && !matches.length && !ownsMarketplaceStatic(map, selection, dependencies.readRoutingImpl || loadRoutingConfig)) {
        return { status: 'not-found', requested: input };
    }
    let staticRegistration = null;
    if (matches.length && exact) {
        const owner = marketplaceRegisteredStaticOwner(map, matches[0], dependencies.readRoutingImpl || loadRoutingConfig);
        if (owner.status) return owner;
        staticRegistration = owner.containerName;
    } else if (matches.length) {
        staticRegistration = configuredStaticRegistration(map, config, dependencies.readRoutingImpl);
    }

    const clearStaticConfig = ({ repoName, shortName, containerName, rawInput }) => {
        if (!config || !config.static) return false;
        if (containerName && containerName !== staticRegistration) return false;
        const comparisons = new Set();
        if (shortName) comparisons.add(String(shortName).trim().toLowerCase());
        if (repoName && shortName) {
            const repo = String(repoName).trim().toLowerCase();
            const short = String(shortName).trim().toLowerCase();
            comparisons.add(`${repo}/${short}`);
            comparisons.add(`${repo}:${short}`);
        }
        if (rawInput) comparisons.add(String(rawInput).trim().toLowerCase());

        const staticAgent = String(config.static.agent || '').trim().toLowerCase();
        const staticContainer = String(config.static.container || '').trim();

        const matchesAgent = staticAgent && (comparisons.has(staticAgent));
        const matchesContainer = containerName && (staticContainer === containerName || staticRegistration === containerName);

        if (!matchesAgent && !matchesContainer) return false;

        delete config.static;
        if (Object.keys(config).length === 0) {
            delete map._config;
        } else {
            map._config = config;
        }
        return true;
    };

    if (!matches.length) {
        const staticContainer = String(config?.static?.container || '').trim();
        const staticCleared = clearStaticConfig({ repoName: targetRepo, shortName: targetAgent, rawInput: input, containerName: null });
        if (staticCleared) {
            const disabledStaticRecords = staticContainer ? [{
                containerName: staticContainer,
                record: {
                    agentName: targetAgent,
                    repoName: targetRepo || '',
                },
            }] : [];
            const sourceSnapshot = snapshotSources();
            const prepared = stageAgentDisableGeneration(map, disabledStaticRecords, {
                ...dependencies,
                exactMarketplaceSelection: exact,
                inactivateGeneration,
                reason: 'agent-disable-static-prepare',
            });
            try {
                removeDisabledRuntimes(disabledStaticRecords, dependencies);
            } catch (error) {
                if (error?.runtimeUntouched === true) {
                    throw rollBackRefusedAgentDisable(prepared, sourceSnapshot, error, {
                        ...dependencies,
                        applyGeneration,
                        inactivateGeneration,
                        abortPreparation,
                        message: `disable agent: static runtime '${staticContainer}' was not disabled`,
                        reason: 'agent-disable-static-runtime-removal-refused',
                    });
                }
                if (prepared.withdrawn) {
                    throw orphanedDisableRuntimeError(
                        `disable agent: failed to stop and remove static runtime '${staticContainer}'`,
                        disabledStaticRecords,
                        error,
                    );
                }
                try {
                    inactivateGeneration('agent-disable-static-runtime-removal-failed', {
                        preserveSelectedGeneration: true,
                    });
                } catch (_) {}
                try {
                    abortPreparation(prepared.preparationLease, {
                        reason: 'agent-disable-static-runtime-removal-failed',
                    });
                } catch (_) {}
                throw new Error(`disable agent: failed to stop and remove static runtime '${staticContainer}': ${error?.message || error}`);
            }
            if (!prepared.withdrawn) {
                commitAgentDisableGeneration(prepared, {
                    reason: 'agent-disable-static-commit',
                    applyGeneration,
                    inactivateGeneration,
                    abortPreparation,
                });
            }
            return {
                status: 'static-removed',
                ...(exact ? { remainingInstances: 0 } : {}),
                requested: input
            };
        }
        return {
            status: 'not-found',
            requested: input
        };
    }

    if (!hasNamespace && !directRecord && matches.length > 1) {
        return {
            status: 'ambiguous',
            requested: input,
            matches: matches.map(([, value]) => `${value.repoName}/${value.agentName}`)
        };
    }

    const [containerName, record] = matches[0];

    delete map[containerName];

    clearStaticConfig({
        repoName: record.repoName,
        shortName: record.agentName,
        containerName,
        rawInput: input
    });

    const disabledRecords = [{ containerName, record }];
    const sourceSnapshot = snapshotSources();
    const prepared = stageAgentDisableGeneration(map, disabledRecords, {
        ...dependencies,
        exactMarketplaceSelection: exact,
        inactivateGeneration,
        reason: 'agent-disable-prepare',
    });
    try {
        removeDisabledRuntimes(disabledRecords, dependencies);
    } catch (error) {
        if (error?.runtimeUntouched === true) {
            throw rollBackRefusedAgentDisable(prepared, sourceSnapshot, error, {
                ...dependencies,
                applyGeneration,
                inactivateGeneration,
                abortPreparation,
                message: `disable agent: '${containerName}' was not disabled`,
                reason: 'agent-disable-runtime-removal-refused',
            });
        }
        if (prepared.withdrawn) {
            throw orphanedDisableRuntimeError(
                `disable agent: failed to stop and remove container '${containerName}'`,
                disabledRecords,
                error,
            );
        }
        try {
            inactivateGeneration('agent-disable-runtime-removal-failed', {
                preserveSelectedGeneration: true,
            });
        } catch (_) {}
        try { abortPreparation(prepared.preparationLease, { reason: 'agent-disable-runtime-removal-failed' }); } catch (_) {}
        throw new Error(`disable agent: failed to stop and remove container '${containerName}': ${error?.message || error}`);
    }
    if (!prepared.withdrawn) {
        commitAgentDisableGeneration(prepared, {
            reason: 'agent-disable-commit',
            applyGeneration,
            inactivateGeneration,
            abortPreparation,
        });
    }

    // Remove workspace structure for the agent
    try {
        // Remove symlinks: $CWD/code/<agentName> and $CWD/skills/<agentName>
        removeUnusedAgentSourceLinks(record, loadAgentsImpl());

        // Note: We don't remove the agent work directory by default to preserve data
        // Use removeAgentWorkDir(record.agentName, true) to force removal if needed
    } catch (err) {
        console.error(`Warning: Failed to remove workspace structure for ${record.agentName}: ${err.message}`);
    }

    return {
        status: 'removed',
        ...(exact ? { remainingInstances: marketplaceSourceRecords(map, targetRepo, targetAgent).length } : {}),
        containerName,
        shortAgentName: record.agentName,
        repoName: record.repoName
    };
}

export async function disableAgentContainers(containerNames = [], dependencies = {}) {
    const targets = Array.from(new Set((containerNames || [])
        .map(name => String(name || '').trim())
        .filter(Boolean)));
    if (!targets.length) return [];

    return withAgentDisableRetry('agent-disable-batch', dependencies, () => disableAgentContainersLocked(
        targets,
        dependencies,
    ));
}

async function disableAgentContainersLocked(targets, dependencies) {
    const loadAgentsImpl = dependencies.loadAgentsImpl || loadAgents;
    const applyGeneration = dependencies.applyGeneration || applyEdgeRoutingGeneration;
    const inactivateGeneration = dependencies.inactivateGeneration || inactivateEdgeRoutingGeneration;
    const abortPreparation = dependencies.abortPreparation || abortEdgeRoutingPreparation;
    const map = await reconcileDisableTargets(loadAgentsImpl(), targets, dependencies);
    const config = (map && typeof map._config === 'object') ? map._config : null;
    const staticRegistration = configuredStaticRegistration(map, config, dependencies.readRoutingImpl);
    const disabled = [];
    const disabledRuntimeRecords = [];

    const clearStaticConfig = ({ repoName, shortName, containerName }) => {
        if (!config || !config.static) return false;
        if (containerName && containerName !== staticRegistration) return false;
        const comparisons = new Set();
        if (shortName) comparisons.add(String(shortName).trim().toLowerCase());
        if (repoName && shortName) {
            const repo = String(repoName).trim().toLowerCase();
            const short = String(shortName).trim().toLowerCase();
            comparisons.add(`${repo}/${short}`);
            comparisons.add(`${repo}:${short}`);
        }

        const staticAgent = String(config.static.agent || '').trim().toLowerCase();
        const staticContainer = String(config.static.container || '').trim();
        const matchesAgent = staticAgent && comparisons.has(staticAgent);
        const matchesContainer = containerName && (staticContainer === containerName || staticRegistration === containerName);

        if (!matchesAgent && !matchesContainer) return false;

        delete config.static;
        if (Object.keys(config).length === 0) {
            delete map._config;
        } else {
            map._config = config;
        }
        return true;
    };

    for (const containerName of targets) {
        const record = map?.[containerName];
        if (!record || record.type !== 'agent' || isCanaryRecord(record)) {
            disabled.push({
                status: 'not-found',
                containerName
            });
            continue;
        }

        delete map[containerName];
        clearStaticConfig({
            repoName: record.repoName,
            shortName: record.agentName,
            containerName
        });

        disabled.push({
            status: 'removed',
            containerName,
            shortAgentName: record.agentName,
            repoName: record.repoName
        });
        disabledRuntimeRecords.push({ containerName, record });
    }

    if (!disabledRuntimeRecords.length) return disabled;
    const disabledRecords = disabledRuntimeRecords;
    const sourceSnapshot = (dependencies.snapshotSourcesImpl || snapshotDisableSources)();
    const prepared = stageAgentDisableGeneration(map, disabledRecords, {
        ...dependencies,
        inactivateGeneration,
        reason: 'agent-disable-batch-prepare',
    });
    try {
        removeDisabledRuntimes(disabledRecords, dependencies);
    } catch (error) {
        if (error?.runtimeUntouched === true) {
            throw rollBackRefusedAgentDisable(prepared, sourceSnapshot, error, {
                ...dependencies,
                applyGeneration,
                inactivateGeneration,
                abortPreparation,
                message: 'disable agents: no container was disabled',
                reason: 'agent-disable-batch-runtime-removal-refused',
            });
        }
        if (prepared.withdrawn) {
            throw orphanedDisableRuntimeError('disable agents: failed to stop and remove containers', disabledRecords, error);
        }
        try {
            inactivateGeneration('agent-disable-batch-runtime-removal-failed', {
                preserveSelectedGeneration: true,
            });
        } catch (_) {}
        try { abortPreparation(prepared.preparationLease, { reason: 'agent-disable-batch-runtime-removal-failed' }); } catch (_) {}
        throw new Error(`disable agents: failed to stop and remove containers: ${error?.message || error}`);
    }
    if (!prepared.withdrawn) {
        commitAgentDisableGeneration(prepared, {
            reason: 'agent-disable-batch-commit',
            applyGeneration,
            inactivateGeneration,
            abortPreparation,
        });
    }

    for (const item of disabledRuntimeRecords) {
        try {
            removeUnusedAgentSourceLinks(item.record, loadAgentsImpl());
        } catch (err) {
            console.error(`Warning: Failed to remove workspace structure for ${item.record.agentName}: ${err.message}`);
        }
    }

    return disabled;
}

// Loading wrapper around the one pure resolver. Every precedence, ambiguity,
// and malformed-reference rule lives in `agentRegistryResolver.js` so the
// read-only log command and the loading command handlers cannot drift apart.
export function resolveEnabledAgentRecord(agentRef, { forRestart = false } = {}) {
    const input = typeof agentRef === 'string' ? agentRef.trim() : '';
    if (!input) return null;
    const registry = loadAgents();
    if (forRestart && isCanaryRecord(registry[input])) {
        throw new Error('A canary runtime cannot be targeted for restart.');
    }
    return resolveEnabledAgentRecordFromMap(input, registry);
}
