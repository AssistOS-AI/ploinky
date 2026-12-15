import { isCanaryRecord } from '../../sandbox/canaryRecord.mjs';
import fs from 'fs';
import path from 'path';
import { AsyncResource } from 'node:async_hooks';
import { withWorkspaceMutationLease } from '../../utils/runtime/maintenanceLocks.js';
import { uninstallRepositoryUnderLease } from '../../utils/repositoryUninstall.mjs';
import { installRepositoryLinks, removeRepositoryLinks } from '../../utils/repositoryInstall.mjs';

import * as reposSvc from '../../utils/repos.js';
import { resolveSkillRepositorySource } from '../../utils/skillRepositorySource.js';
import { listAgentRepositoryNames, workspaceAgentRepositoryPath, runWithRepositoryResolutionScope } from '../../utils/agentRepositorySource.mjs';
import { prefetchWorkspaceRepositoryOrigins } from '../../utils/repositorySource.mjs';
import { PLOINKY_WORKSPACE_ROOT, REPOS_DIR } from '../../utils/config.js';
import * as agentsSvc from '../../utils/agents.js';
import * as workspaceSvc from '../../utils/workspace.js';
import { collectAgentRuntimeStates } from '../../sandbox/agentRuntimeState.js';
import { collectLiveAgentContainersAsync } from '../../sandbox/docker/containerRegistry.js';
import { debugLog, findAgent } from '../../utils/utils.js';
import { readAgentRegistrySnapshot } from '../../utils/agentRegistrySnapshot.js';
import {
    createNoWaitRunBinding,
    observeBoundNoWaitRun,
    readNoWaitRunMarker,
    summarizeNoWaitFailure,
} from '../../commands/noWaitLogObserver.js';
import {
    mapNoWaitObservationForMarketplace,
    observeNoWaitAgentRecord,
} from '../noWaitAgentStartupState.js';
import { collectAgentsSummary } from '../../utils/status.js';
import { isAdminUser } from '../auth/localService.js';
import { publishAuthenticatedRequestDecision } from '../auth/authenticatedRequestEvents.mjs';
import { projectMarketplaceAgent, projectMarketplaceRepository, projectRepositorySource, withoutLastLifecycle } from './marketplaceProjection.js';
import { canonicalControlOrigin, verifyAdminMutationRequest } from '../adminControlSecurity.js';
import { canonicalBrowserMutationOrigin, verifyBrowserMutationRequest } from '../browserMutationSecurity.js';
import { createMarketplaceActivationOperations, isMarketplaceOperationId } from './marketplaceActivationOperations.mjs';
import {
    MARKETPLACE_LIFECYCLE_ACTIONS,
    admitLifecycleTarget,
    createMarketplaceLifecycleFlights,
    isMarketplaceLifecycleAction,
    lifecycleCatalogFields,
    lifecycleRefusal,
    normalizeLifecycleAlias,
    resolveLifecycleInstance,
} from './marketplaceAgentLifecycle.mjs';
import {
    admitDelegatedTarget,
    agentReceiptScope,
    asMarketplaceRefusal,
    assertDelegatedLifecycleCaller,
    assertDelegatedTargetProfile,
    buildDelegatedLifecycleScope,
    delegatedLifecycleTool,
    isDelegatedLifecycleSession,
    lifecycleLogFields,
    parseDelegatedLifecycleBody,
    routePlanSnapshot,
} from './marketplaceDelegatedLifecycle.mjs';
import { createMarketplaceLifecycleRecords } from './marketplaceLifecycleRecords.mjs';
import { appendLog } from '../utils/logger.js';
import { formatApplyCause } from '../../sandbox/hardwareLimits/applyCause.mjs';
import { resolveAuthContextForRouteKey } from './authContext.js';
import {
    AUTHENTICATION_UNAVAILABLE_MESSAGE,
    authenticationUnavailableHeaders,
    isSsoProviderUnavailable,
} from '../auth/ssoAdmission.js';
import { computeRchHttp, sha256RawBodyHash } from '../../../Agent/lib/requestHash.mjs';
import { verifyAgentAssertion } from '../mcp-proxy/invocationMinter.js';
import { createTokenReplayCache } from '../security/tokens/JwsCodec.js';
import { replayRefusalStatus } from '../../../Agent/lib/replayCache.mjs';
import {
    MARKETPLACE_ENABLE_RECOVERY_INSTRUCTION,
    runMarketplaceEnableWorker,
    runMarketplaceReinstallWorker,
    runMarketplaceRestartWorker,
} from '../marketplaceEnableWorker.js';
import { repositoryWorkerEligible, runMarketplaceRepositoryWorker } from '../marketplaceRepositoryWorker.mjs';
import { diagnosticIdentity } from '../marketplaceRepositoryDiagnostics.mjs';
import { marketplaceSyncSource } from '../../utils/repositorySync.mjs';
import { runNativeMarketplaceSync } from '../marketplaceSyncWorker.mjs';
import { createSyncConsent } from './marketplaceSyncConsent.mjs';
import { resolveSessionBindingId } from '../sessionBinding.js';
import { authService, LOCAL_AUTH_COOKIE_NAME, parseCookies, renewPersistentSsoCookie, sendJson, sessionTokenService, SSO_AUTH_COOKIE_NAME } from './shared.js';
import { localSessionAllowedForRoutePlan } from './authContext.js';
import { findHardwareOutcome, formatHardwareOutcome } from '../../sandbox/hardwareLimits/errors.mjs';
import { handleHardwareLimitsRoutes } from './hardwareLimitsRoutes.mjs';
import { handleCacheRoutes } from './cacheRoutes.mjs';
import { isProdAllowedAction, isProdAllowedResource, marketplaceActions } from './marketplaceMutations.mjs';
import { capturedProdOrClosed } from '../../utils/runtime/mcpProdGates.mjs';
import { readEdgeRoutingSelection } from '../../sandbox/edgeGeneration.js';
import { assertAgentServiceNotDraining } from '../../sandbox/docker/agentServiceManager.js';
import { readRoutingConfig } from '../routingFile.js';
import { planManifestDependencyEnables } from '../../utils/workspaceDependencyGraph.js';

export const MARKETPLACE_PATH = '/api/marketplace';
export const MARKETPLACE_AGENT_TARGET = 'ploinky-router';
export const MARKETPLACE_READ_TOOL = 'marketplace.read';
export const MARKETPLACE_ENABLE_TOOL = 'marketplace.enable_agent';
const marketplaceAssertionReplayCache = createTokenReplayCache();
const marketplaceActivationOperations = createMarketplaceActivationOperations();
const syncConsent = createSyncConsent();
const syncingRepositories = new Set();
const marketplaceLifecycleFlights = createMarketplaceLifecycleFlights();
// The last Restart or Reinstall of each instance; loaded on first use.
const marketplaceLifecycleRecords = createMarketplaceLifecycleRecords();

const SAFE_LIFECYCLE_ERRORS = new Map([
    ['PLOINKY_MARKETPLACE_REPOSITORY_RECOVERY_REQUIRED', { status: 503, message: 'Repository operation requires workspace recovery. Stop the exact Box from its host workspace, then start it again.' }],
    ['PLOINKY_MARKETPLACE_REPOSITORY_RETRY', { status: 503, message: 'Repository process census was incomplete; no change was made. Retry.' }],
    ['EDGE_GENERATION_CHANGED', { status: 503, message: 'The routing generation changed. Refresh Marketplace before retrying.' }],
    ['PLOINKY_BOX_RUNTIME_CAPABILITY_UNSUPPORTED', { status: 422, message: 'The requested runtime capability is unavailable in Ploinky Box.' }],
    ['PLOINKY_MANIFEST_SECURITY_INVALID', { status: 422, message: 'The agent manifest contains invalid runtime security settings.' }],
    ['PLOINKY_MANIFEST_SECURITY_PROFILE_UNSUPPORTED', { status: 422, message: 'Runtime security settings are only supported at the manifest root.' }],
    ['PLOINKY_BOX_MARKER_INVALID', { status: 409, message: 'The Ploinky Box identity marker is invalid.' }],
    ['PLOINKY_RUNTIME_INPUT_CHANGED', { status: 409, message: 'The admitted runtime input changed before launch.' }],
    ['PLOINKY_BWRAP_CAPABILITY_UNAVAILABLE', { status: 422, message: 'The required Bubblewrap capability is unavailable.' }],
    ['PLOINKY_OPEN_INTERPRETER_BOX_UNAVAILABLE', { status: 422, message: 'Open Interpreter is unavailable in this Ploinky Box.' }],
    ['PLOINKY_MARKETPLACE_ENABLE_TIMEOUT', { status: 504, message: 'Agent activation timed out.' }],
    ['PLOINKY_WORKSPACE_MUTATION_RECOVERY_REQUIRED', { status: 503, message: 'A previous workspace change did not finish cleanly, so workspace recovery is required. Stop the exact Box from its host workspace, then start it again.' }],
    ['PLOINKY_AGENT_ENABLE_MODE_UNSUPPORTED', { status: 422, message: 'The agent does not support the selected run mode.' }],
    ['PLOINKY_MANIFEST_ENABLE_MODES_INVALID', { status: 422, message: 'The agent manifest declares invalid enable modes.' }],
    ['MARKETPLACE_DEPENDENCY_UNAVAILABLE', { status: 422, message: 'A required manifest dependency of the agent is unavailable.' }],
]);
// Additional static, secret-free failure codes surfaced for agent enable/activation
// without altering restart/reinstall LIFECYCLE_RUNTIME_ERRORS formatting.
const SAFE_ACTIVATION_ERRORS = new Map([
    ['PLOINKY_READINESS_FAILED', { status: 502, message: 'Agent started but failed its readiness check.' }],
    ['EDGE_GENERATION_SOURCE_CHANGED', { status: 409, message: 'A manifest or routing source changed since the active generation. Refresh before retrying.' }],
    ['PLOINKY_AGENT_SOURCE_MISSING', { status: 404, message: 'The agent source or manifest could not be found.' }],
    ['PLOINKY_PROD_GATES_DIRTY', { status: 409, message: 'Production gate capture refused uncommitted or untracked agent configuration.' }],
    ['PLOINKY_PROD_POLICY_UNAVAILABLE', { status: 503, message: 'Captured production policy is unavailable.' }],
]);
// The agent listing reads the container engine (two child processes). At most this many inventories run at once; every other request waits for
// a slot and then collects for itself, so no inventory result is ever shared between requests.
const MARKETPLACE_INVENTORY_MAX_IN_FLIGHT = 2;
const MARKETPLACE_INVENTORY_SKIPPED = Symbol('marketplace.inventory.skipped');
const MARKETPLACE_REQUEST_CLOSED = Symbol('marketplace.request.closed');

// Runs `job` with at most `maxInFlight` jobs active. A job resolves to its own result, or to MARKETPLACE_INVENTORY_SKIPPED when
// `isCancelled()` was true at the moment its turn came (it never starts). The job runs in the async context of the caller that enqueued it,
// not in the context of whichever job released the slot.
function createInventoryLimiter(maxInFlight = MARKETPLACE_INVENTORY_MAX_IN_FLIGHT) {
    let inFlight = 0;
    const queue = [];
    const drain = () => {
        while (inFlight < maxInFlight && queue.length) {
            const entry = queue.shift();
            if (entry.isCancelled()) {
                entry.resolve(MARKETPLACE_INVENTORY_SKIPPED);
                continue;
            }
            inFlight += 1;
            let running;
            try {
                running = Promise.resolve(entry.job());
            } catch (error) {
                running = Promise.reject(error);
            }
            running.then(entry.resolve, entry.reject).finally(() => {
                inFlight -= 1;
                drain();
            });
        }
    };
    return (job, { isCancelled = () => false } = {}) => new Promise((resolve, reject) => {
        queue.push({ job: AsyncResource.bind(job), isCancelled, resolve, reject });
        drain();
    });
}
const inventoryLimiter = createInventoryLimiter();

// "Closed" is the response's own close without a completed end: the request's close event can also fire once its body has been consumed.
function watchResponseClose(res) {
    let closed = false;
    const onClose = () => { if (!res.writableEnded) closed = true; };
    if (typeof res?.once === 'function') res.once('close', onClose);
    return {
        isClosed: () => closed || (!res?.writableEnded && (res?.closed === true || res?.destroyed === true)),
        stop: () => { if (typeof res?.removeListener === 'function') res.removeListener('close', onClose); },
    };
}

async function runPreparedRepositoryRead(res, build, { catalog = false } = {}) {
    const watch = watchResponseClose(res);
    const controller = new AbortController();
    const onClose = () => { if (watch.isClosed()) controller.abort(); };
    res.once?.('close', onClose);
    try {
        if (watch.isClosed()) return MARKETPLACE_REQUEST_CLOSED;
        return await runWithRepositoryResolutionScope(async () => {
            const roots = [PLOINKY_WORKSPACE_ROOT];
            // Skill catalog resolution uses the canonical spelling. Query both
            // exact spellings in one pool; neither identity substitutes for the other.
            if (catalog) roots.push(fs.realpathSync(PLOINKY_WORKSPACE_ROOT));
            await prefetchWorkspaceRepositoryOrigins(roots, { signal: controller.signal });
            if (watch.isClosed()) return MARKETPLACE_REQUEST_CLOSED;
            const result = await build();
            return watch.isClosed() ? MARKETPLACE_REQUEST_CLOSED : result;
        }, { signal: controller.signal });
    } catch (error) {
        if (watch.isClosed()) return MARKETPLACE_REQUEST_CLOSED;
        throw error;
    } finally {
        watch.stop();
        res.removeListener?.('close', onClose);
    }
}

const marketplaceEnableFlights = new Map();
let marketplaceEnableQueue = Promise.resolve();

function parseMarketplacePath(pathname = '') {
    const parts = String(pathname || '').split('/').filter(Boolean);
    if (parts.length < 2 || parts[0] !== 'api' || parts[1] !== 'marketplace') {
        return null;
    }
    if (parts.length > 3) return null;
    return {
        resource: parts[2] || ''
    };
}

function sendMarketplaceError(res, status, code, message = '', details = {}) {
    sendJson(res, status, {
        ok: false,
        error: code,
        ...(message ? { message } : {}),
        ...(details.hardwareOutcome ? { hardwareOutcome: details.hardwareOutcome } : {}),
        ...(details.recoveryRequired ? { recoveryRequired: true } : {}),
        ...(details.cause ? { cause: details.cause } : {}),
        ...(details.dependencies ? { dependencies: details.dependencies } : {}),
    });
}

function safeLifecycleCause(error) {
    const code = String(error?.cause?.code || '');
    return SAFE_LIFECYCLE_ERRORS.has(code) ? { code } : null;
}

// A timed-out or abnormally ended worker may leave child processes behind and
// retains the mutation lease, so the recovery instruction outlives any safe message.
function requiresWorkspaceRecovery(error) {
    let current = error;
    for (let depth = 0; current && depth < 8; depth += 1) {
        if (current.recoveryRequired === true) return true;
        current = current.cause;
    }
    return false;
}

function withRecoveryInstruction(message, error) {
    return requiresWorkspaceRecovery(error) ? `${message} ${MARKETPLACE_ENABLE_RECOVERY_INSTRUCTION}` : message;
}

function activationScope(req, routePlan) {
    const userId = String(req.user?.id || req.user?.userId || req.user?.principalId || '').trim();
    const context = publicMarketplaceAuthContext(routePlan);
    const origin = context ? canonicalBrowserMutationOrigin(req, routePlan) : canonicalControlOrigin(req);
    if (!userId || !origin) return null;
    return JSON.stringify([req.authMode, userId, origin, context?.boundHostRouteKey || 'control']);
}

function activationFailure(error) {
    const code = String(error?.code || '');
    const contract = SAFE_LIFECYCLE_ERRORS.get(code) || SAFE_ACTIVATION_ERRORS.get(code);
    const dependencies = (Array.isArray(error?.dependencies) ? error.dependencies : []).slice(0, 64)
        .filter(item => /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(item?.ref || ''))
        .map(item => ({ ref: item.ref.slice(0, 256),
            phase: item.phase === 'after' ? 'after' : 'before',
            status: ['enabled', 'already-enabled', 'failed', 'queued', 'unavailable'].includes(item.status) ? item.status : 'failed' }));
    const hardwareOutcome = findHardwareOutcome(error);
    if (hardwareOutcome) {
        return { code: hardwareOutcome.code, message: formatHardwareOutcome(hardwareOutcome), hardwareOutcome,
            ...(dependencies.length ? { dependencies } : {}) };
    }
    const recoveryRequired = requiresWorkspaceRecovery(error);
    const workerFailed = recoveryRequired && code === 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED';
    return { code: contract || workerFailed ? code : 'marketplace_action_failed',
        message: withRecoveryInstruction(contract?.message || 'Agent activation failed.', error),
        ...(recoveryRequired ? { recoveryRequired } : {}),
        ...(safeLifecycleCause(error) ? { cause: safeLifecycleCause(error) } : {}),
        ...(dependencies.length ? { dependencies } : {}) };
}

// Established codes of the restart and reinstall routines, which wrap them. A
// message of null is the bounded step and cause the operation stopped at: a
// contention can be met before the target is drained or while it is reopened.
const LIFECYCLE_RUNTIME_ERRORS = new Map([
    ...['EDGE_PREPARATION_BUSY', 'EDGE_GENERATION_BUSY', 'hardware_limits_transition'].map(code => [code,
        { status: 409, message: null }]),
    ...['identity_changed', 'revision_conflict'].map(code => [code,
        { status: 409, message: 'stopped because the agent or its hardware policy changed meanwhile. Refresh Marketplace and retry.' }]),
    ['PLOINKY_AGENT_DRAINING', { status: 409, message: 'is blocked: the route of this agent is still drained. Accept the drain on the host with ploinky restart AGENT --accept-failed-drain CONTAINER_ID.' }],
    ['TARGETED_DRAIN_FAILED', { status: 409, message: null }],
    ['TARGETED_DRAIN_TIMEOUT', { status: 504, message: null }],
    ['PLOINKY_READINESS_FAILED', { status: 502, message: null }],
    ['TARGETED_RESTART_PUBLICATION_FAILED', { status: 503, message: null }],
    ['PLOINKY_DEPS_REBUILD_RECOVERY_REQUIRED', { status: 503, message: 'activated the agent, but its dependency rebuild could not be recorded. Reinstall it again.' }],
    ['apply_timeout', { status: 504, message: 'reached its deadline.' }],
]);

function lifecycleRuntimeError(error) {
    let current = error;
    for (let depth = 0; current && depth < 6; depth += 1) {
        const contract = LIFECYCLE_RUNTIME_ERRORS.get(current.code);
        if (contract) return { code: current.code, ...contract };
        current = current.cause;
    }
    return null;
}

// What a restart or reinstall failure says, and the HTTP status of the synchronous
// answer. The receipt and that answer carry the same fields. A receipt is read
// only in the scope that started it: the administrator's session and origin, or
// the verified calling agent together with the conversation session it named.
// The cause is bounded and secret-free.
function lifecycleFailureDecision(label, error) {
    const recoveryRequired = requiresWorkspaceRecovery(error);
    const cause = safeLifecycleCause(error);
    const extra = { ...(recoveryRequired ? { recoveryRequired } : {}), ...(cause ? { cause } : {}) };
    const hardwareOutcome = findHardwareOutcome(error);
    if (hardwareOutcome) {
        return { status: hardwareOutcome.state === 'blocked' ? 424 : 422,
            failure: { code: hardwareOutcome.code, message: withRecoveryInstruction(formatHardwareOutcome(hardwareOutcome), error), hardwareOutcome, ...extra } };
    }
    const code = String(error?.code || '');
    if (error?.marketplaceRefusal === true) {
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 409;
        return { status, failure: { code, message: String(error.message).slice(0, 512), ...extra } };
    }
    const contract = SAFE_LIFECYCLE_ERRORS.get(code);
    const stopped = error?.lifecycleCause ? `${label} stopped at ${formatApplyCause(error.lifecycleCause)}` : `${label} failed.`;
    if (contract) {
        const message = code === 'PLOINKY_MARKETPLACE_ENABLE_TIMEOUT' ? `${label} timed out.` : contract.message;
        return { status: contract.status, failure: { code, message: withRecoveryInstruction(message, error), ...extra } };
    }
    if (recoveryRequired) {
        return { status: 503, failure: { code: code === 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED' ? code : 'marketplace_action_failed',
            message: withRecoveryInstruction(stopped, error), ...extra } };
    }
    const runtimeError = lifecycleRuntimeError(error);
    if (runtimeError) {
        return { status: runtimeError.status, failure: { code: runtimeError.code, ...extra,
            message: runtimeError.message ? `${label} ${runtimeError.message}` : stopped } };
    }
    return { status: 500, failure: { code: 'marketplace_action_failed', message: stopped, ...extra } };
}

function lifecycleFailure(label) {
    return error => lifecycleFailureDecision(label, error).failure;
}

// The dependencies a failed enable had already enabled, as bounded entries.
function dependencyDetail(error) {
    return Array.isArray(error?.dependencies) && error.dependencies.length ? { dependencies: error.dependencies } : {};
}

function sendLifecycleError(res, error) {
    // A hardware refusal (422) or dependency block (424) carries its bounded
    // typed outcome; no stack, body or environment is returned.
    const hardwareOutcome = findHardwareOutcome(error);
    if (hardwareOutcome) {
        sendJson(res, hardwareOutcome.state === 'blocked' ? 424 : 422, {
            ok: false,
            error: hardwareOutcome.code,
            message: formatHardwareOutcome(hardwareOutcome),
            hardwareOutcome,
            ...dependencyDetail(error),
        });
        return true;
    }
    const code = String(error?.code || '');
    const contract = SAFE_LIFECYCLE_ERRORS.get(code) || SAFE_ACTIVATION_ERRORS.get(code);
    if (!contract) return false;
    const message = code === 'PLOINKY_MARKETPLACE_ENABLE_TIMEOUT' ? withRecoveryInstruction(contract.message, error) : contract.message;
    sendMarketplaceError(res, contract.status, code, message, {
        cause: safeLifecycleCause(error),
        ...dependencyDetail(error),
    });
    return true;
}

function readAuthorizationBearer(req) {
    const raw = req?.headers?.authorization ?? req?.headers?.Authorization;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string' || !value.toLowerCase().startsWith('bearer ')) return '';
    return value.slice(7).trim();
}

function readMarketplaceBody(req, { maxBytes = 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let bytes = 0;
        let tooLarge = false;
        req.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > maxBytes) {
                tooLarge = true;
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                if (tooLarge) {
                    reject(new Error('request_body_too_large'));
                    return;
                }
                const rawBody = Buffer.concat(chunks);
                const text = rawBody.toString('utf8');
                resolve({ rawBody, body: text ? JSON.parse(text) : {} });
            } catch (error) {
                reject(error);
            }
        });
        req.on('error', reject);
    });
}

function verifyMarketplaceAgentRequest({ req, method, query = '', tool, requestPath = MARKETPLACE_PATH, rawBody = Buffer.alloc(0), replayCache = marketplaceAssertionReplayCache }) {
    const token = readAuthorizationBearer(req);
    if (!token) throw new Error('missing_agent_assertion');
    const rch = computeRchHttp({
        method,
        path: requestPath,
        query,
        bodyHash: sha256RawBodyHash(rawBody),
    });
    return verifyAgentAssertion({
        token,
        method,
        path: requestPath,
        tool,
        rch,
        targetAgentId: MARKETPLACE_AGENT_TARGET,
        replayCache,
    });
}

// Set only by a successful assertion verification; a Bearer header alone never qualifies.
function verifiedAgentCaller(req) {
    return Boolean(req?.marketplaceAgent);
}

function hasUserDelegation(req) {
    const raw = req?.headers?.['x-ploinky-user-delegation'];
    return (Array.isArray(raw) ? raw : [raw]).some(value => value !== undefined && value !== null && String(value).trim() !== '');
}

function ensureMarketplaceAgentRequest(req, res, details) {
    let verified;
    try {
        verified = verifyMarketplaceAgentRequest({ req, ...details });
    } catch (error) {
        // A replay quota or capacity refusal is reached only after the signature
        // verified, so it reveals only the caller's own quota or server load.
        const status = replayRefusalStatus(error);
        if (status === 429) {
            sendMarketplaceError(res, status, 'replay_quota_exhausted', 'Agent request rate exceeded.');
        } else if (status) {
            sendMarketplaceError(res, status, 'replay_capacity_exhausted', 'Service temporarily unavailable.');
        } else {
            sendMarketplaceError(res, 401, 'agent_assertion_rejected', 'Agent authentication failed.');
        }
        return false;
    }
    // Marketplace defines no delegated-user projection: an explicitly delegated
    // request is refused rather than served as a machine request, and its
    // unverified delegation data is never read as roles.
    if (hasUserDelegation(req)) {
        sendMarketplaceError(res, 403, 'user_delegation_unsupported', 'Delegated user context is not supported for Marketplace requests.');
        return false;
    }
    req.marketplaceAgent = verified;
    return true;
}

function normalizeMarketplaceRepoName(value) {
    const name = String(value || '').trim();
    if (!name || !/^[a-zA-Z0-9_.-]+$/.test(name)) {
        throw new Error('invalid_repository_name');
    }
    return name;
}

function normalizeOptionalMarketplaceRepoName(value) {
    const name = String(value || '').trim();
    return name ? normalizeMarketplaceRepoName(name) : null;
}

function normalizeMarketplaceUrl(value) {
    const url = String(value || '').trim();
    if (!url) throw new Error('missing_repository_url');
    if (/[\r\n]/.test(url)) throw new Error('invalid_repository_url');
    return url;
}

function normalizeMarketplaceAgentRef(value) {
    const ref = String(value || '').trim();
    const parts = ref.split('/').filter(Boolean);
    if (parts.length !== 2 || parts.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part))) {
        throw new Error('invalid_agent_ref');
    }
    return `${parts[0]}/${parts[1]}`;
}

// An empty mode lets enableAgent apply the manifest's default enable mode.
function normalizeMarketplaceEnableMode(value) {
    const mode = String(value || '').trim().toLowerCase();
    if (!mode || mode === 'default') return '';
    if (!agentsSvc.isEnableAgentMode(mode)) {
        throw new Error('invalid_enable_mode');
    }
    return mode;
}

function enqueueMarketplaceEnable(agentRef, mode, job) {
    const key = `${agentRef}\u0000${mode}`;
    const existing = marketplaceEnableFlights.get(key);
    if (existing) return existing;

    const scheduled = marketplaceEnableQueue.then(job);
    marketplaceEnableQueue = scheduled.catch(() => {});
    const tracked = scheduled.finally(() => {
        if (marketplaceEnableFlights.get(key) === tracked) marketplaceEnableFlights.delete(key);
    });
    marketplaceEnableFlights.set(key, tracked);
    return tracked;
}

// What the inventory shows for a dependency whose background enable has not
// succeeded: a bounded code only, never an error message, which can embed paths.
const MARKETPLACE_DEPENDENCY_STATUS_LIMIT = 64;
const marketplaceDependencyStatus = new Map();

function recordMarketplaceDependencyStatus(ref, status, code = '') {
    marketplaceDependencyStatus.delete(ref);
    if (status === 'queued' || status === 'failed') {
        marketplaceDependencyStatus.set(ref, { status, ...(code ? { code } : {}) });
    }
    while (marketplaceDependencyStatus.size > MARKETPLACE_DEPENDENCY_STATUS_LIMIT) {
        marketplaceDependencyStatus.delete(marketplaceDependencyStatus.keys().next().value);
    }
}

function dependencyErrorCode(error) {
    return String(error?.code || 'PLOINKY_MARKETPLACE_DEPENDENCY_FAILED').slice(0, 128);
}

function dependencyWork(item) {
    return {
        agentRef: item.agentRef,
        mode: '',
        ifMissing: true,
        ...(item.alias ? { alias: item.alias } : {}),
        ...(item.profile ? { profile: item.profile } : {}),
    };
}

const dependencyStatusOf = (outcome) => (outcome?.status === 'already-enabled' ? 'already-enabled' : 'enabled');

// No-wait dependencies run after the request returned, in order, on their own
// chain. They must not share marketplaceEnableQueue: each enable commits the
// route lease against the exact active generation, and a task queued ahead of
// the next enable publishes a newer generation first, so that enable would fail
// EDGE_GENERATION_CHANGED. The worker's workspace mutation lease serializes
// them against every other mutation instead; a later enable's worker waits for
// it up to the lease wait (ten minutes by default) and then fails with
// workspace_mutation_lock_timeout, which is the price of not blocking the
// request. They never take the route lease and no outcome can fail the root;
// every outcome is logged and recorded.
let marketplaceAfterQueue = Promise.resolve();

function queueAfterDependencies(rootRef, items, runEnableWorker) {
    for (const item of items) recordMarketplaceDependencyStatus(item.ref, 'queued');
    marketplaceAfterQueue = marketplaceAfterQueue.then(async () => {
        const failed = new Set();
        for (const item of items) {
            if ((item.dependsOn || []).some((ref) => failed.has(ref))) {
                failed.add(item.ref);
                recordMarketplaceDependencyStatus(item.ref, 'failed', 'PLOINKY_MARKETPLACE_DEPENDENCY_SKIPPED');
                console.warn(`[marketplace] ${rootRef}: dependency ${item.ref} skipped because one of its own dependencies failed`);
                continue;
            }
            try {
                const status = dependencyStatusOf(await runEnableWorker(dependencyWork(item)));
                recordMarketplaceDependencyStatus(item.ref, status);
                console.log(`[marketplace] ${rootRef}: dependency ${item.ref} ${status}`);
            } catch (error) {
                failed.add(item.ref);
                recordMarketplaceDependencyStatus(item.ref, 'failed', dependencyErrorCode(error));
                console.warn(`[marketplace] ${rootRef}: dependency ${item.ref} failed: ${String(error?.message || error).slice(0, 512)}`);
            }
        }
    }).catch(() => {});
}

// The whole enable is one queue slot: the route-lease check once, the blocking
// dependencies deepest first, the root, then the queuing of the no-wait ones.
// Each enable publishes its own generation, so the lease is never committed
// again after the first worker. A failed blocking dependency stops the request
// before the root runs; the dependencies enabled so far stay enabled and ride
// on the error.
async function enableWithDependencies(ref, mode, { runEnableWorker, beforeEnable, planDependencies }) {
    beforeEnable();
    const plan = await planDependencies(ref);
    const dependencies = [];
    try {
        for (const item of plan.before) {
            try {
                dependencies.push({ ref: item.ref, phase: 'before', status: dependencyStatusOf(await runEnableWorker(dependencyWork(item))) });
            } catch (error) {
                dependencies.push({ ref: item.ref, phase: 'before', status: 'failed', error: dependencyErrorCode(error) });
                throw error;
            }
        }
        const result = await runEnableWorker({ agentRef: ref, mode });
        for (const entry of plan.unavailable) {
            console.warn(`[marketplace] ${ref}: no-wait dependency ${entry.ref} is unavailable and was not enabled`);
            dependencies.push({ ref: entry.ref, phase: 'after', status: 'unavailable', error: 'MARKETPLACE_DEPENDENCY_UNAVAILABLE' });
        }
        if (plan.after.length) {
            for (const item of plan.after) dependencies.push({ ref: item.ref, phase: 'after', status: 'queued' });
            queueAfterDependencies(ref, plan.after, runEnableWorker);
        }
        return { result, dependencies };
    } catch (error) {
        if (dependencies.length && error && typeof error === 'object') error.dependencies = dependencies;
        throw error;
    }
}

export async function enableMarketplaceAgent(body, {
    enable,
    runEnableWorker = runMarketplaceEnableWorker,
    beforeEnable = () => {},
    planDependencies = (ref) => planManifestDependencyEnables(ref, { loadRegistry: () => workspaceSvc.loadAgents() }),
} = {}) {
    const ref = normalizeMarketplaceAgentRef(body?.agentRef);
    const mode = normalizeMarketplaceEnableMode(body?.mode || body?.enableMode);
    const repoName = ref.split('/')[0];
    if (typeof enable === 'function') {
        const result = await enable(ref, mode || undefined, mode === 'devel' ? repoName : undefined);
        return { ref, mode, result, dependencies: [] };
    }
    const { result, dependencies } = await enqueueMarketplaceEnable(ref, mode, () => (
        enableWithDependencies(ref, mode, { runEnableWorker, beforeEnable, planDependencies })
    ));
    return { ref, mode, result, dependencies };
}

// A repository uninstall is one workspace mutation under a lease this request
// acquires itself; see uninstallRepositoryUnderLease for the ordering.
export async function uninstallMarketplaceRepository(body, {
    workspaceLeaseWaitMs,
    agentDisableDependencies = {},
} = {}) {
    const target = String(body?.target || body?.name || '').trim();
    return uninstallRepositoryUnderLease(target, {
        withLease: withWorkspaceMutationLease,
        workspaceLeaseWaitMs,
        agentDisableDependencies,
        stdio: 'pipe',
    });
}

function normalizeMarketplaceContainerSegment(value) {
    return String(value || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function marketplaceContainerMatchesAgent(containerName, repoName, agentName) {
    const prefix = `ploinky_${normalizeMarketplaceContainerSegment(repoName)}_${normalizeMarketplaceContainerSegment(agentName)}_`;
    return String(containerName || '').startsWith(prefix);
}

function collectMarketplaceNoWaitStates(registry, {
    readRunMarker = readNoWaitRunMarker,
    createRunBinding = createNoWaitRunBinding,
    observeRun = observeBoundNoWaitRun,
    summarizeFailure = summarizeNoWaitFailure,
    readRegistrySnapshot = readAgentRegistrySnapshot,
    observeRecord = observeNoWaitAgentRecord,
    mapObservation = mapNoWaitObservationForMarketplace,
} = {}) {
    const states = new Map();
    for (const [containerName, record] of Object.entries(registry || {})) {
        if (!record || record.type !== 'agent' || isCanaryRecord(record)) continue;
        try {
            const observation = observeRecord(containerName, record, {
                readRunMarker,
                createRunBinding,
                observeRun,
                readRegistrySnapshot,
            });
            const mapped = mapObservation(observation, { summarizeFailure });
            if (mapped) states.set(containerName, mapped);
        } catch (error) {
            if (error?.code === 'NO_WAIT_RUN_SUPERSEDED') continue;
            if (error?.code === 'NO_WAIT_OBSERVATION_STALE') {
                states.set(containerName, {
                    status: 'failed',
                    detail: 'Background startup expired before reaching a terminal state.',
                });
                continue;
            }
            states.set(containerName, {
                status: 'unknown',
                detail: 'Background startup state could not be verified.',
            });
        }
    }
    return states;
}

function normalizeMarketplaceAgentStatus({ active, runtimeState, noWaitState } = {}) {
    if (!active) return { status: 'disabled', detail: '' };
    if (runtimeState?.running === true) return { status: 'running', detail: '' };

    const noWaitStatus = String(noWaitState?.status || '').trim().toLowerCase();
    if (['starting', 'failed', 'unknown'].includes(noWaitStatus)) {
        return {
            status: noWaitStatus,
            detail: String(noWaitState?.detail || '').trim(),
        };
    }

    const runtimeStatus = String(runtimeState?.status || '').trim().toLowerCase();
    if (['created', 'configured', 'restarting', 'starting'].includes(runtimeStatus)) {
        return { status: 'starting', detail: '' };
    }
    if (runtimeStatus === 'dead' || runtimeStatus === 'failed') {
        return { status: 'failed', detail: '' };
    }
    if (runtimeStatus === 'paused') {
        return { status: 'paused', detail: '' };
    }
    if (!runtimeStatus || ['exited', 'removing', 'stopped'].includes(runtimeStatus)) {
        return { status: 'stopped', detail: '' };
    }
    return { status: 'unknown', detail: '' };
}

// Listing stays available when a manifest is unreadable or declares invalid
// modes; enabling that agent reports the manifest error instead.
function defaultMarketplaceEnableModes() {
    return { modes: [...agentsSvc.ENABLE_AGENT_MODES], defaultMode: agentsSvc.DEFAULT_ENABLE_AGENT_MODE };
}

// A summary entry from collectAgentsSummary carries the manifest it already
// parsed (null when unreadable); an entry without it falls back to one read.
function readMarketplaceEnableModes(agent) {
    try {
        if (Object.hasOwn(agent, 'manifest')) {
            return agent.manifest
                ? agentsSvc.resolveManifestEnableModes(agent.manifest)
                : defaultMarketplaceEnableModes();
        }
        return agentsSvc.resolveManifestEnableModes(JSON.parse(fs.readFileSync(agent.manifestPath, 'utf8')));
    } catch {
        return defaultMarketplaceEnableModes();
    }
}

function enabledMarketplaceAgents(agentsRegistry) {
    return Object.entries(agentsRegistry)
        .filter(([, record]) => record && record.type === 'agent' && !isCanaryRecord(record))
        .map(([containerName, record]) => ({
            repoName: String(record.repoName || ''),
            agentName: String(record.agentName || ''),
            containerName: String(containerName || ''),
            alias: String(record.alias || ''),
            runMode: String(record.runMode || agentsSvc.DEFAULT_ENABLE_AGENT_MODE),
            runtime: String(record.runtime || 'container')
        }));
}

// Local filesystem locations are visible to genuine administrators (Ploinky's
// role-based, guest-rejecting predicate) and to bound agent-assertion callers,
// which are machine principals with no user session. Every other caller,
// including a missing user, receives the path-free projection.
function mayViewLocalPaths({ user = null, machine = false } = {}) {
    return machine === true || isAdminUser(user);
}

function buildMarketplaceRepositories({ registry, user = null, machine = false } = {}) {
    const predefined = reposSvc.getPredefinedRepos();
    const sources = reposSvc.getRepoSources();
    const installed = new Set(listAgentRepositoryNames());
    const agentsRegistry = registry || workspaceSvc.loadAgents();
    const activeAgentsByRepo = new Map();
    for (const record of enabledMarketplaceAgents(agentsRegistry)) {
        const repoName = record.repoName;
        if (!repoName) continue;
        activeAgentsByRepo.set(repoName, (activeAgentsByRepo.get(repoName) || 0) + 1);
    }
    const skillRepos = new Map(reposSvc.getSkillRepositoryRecommendations().map(repo => [repo.name, repo]));
    const bootRepos = new Set(reposSvc.getDefaultBootRepos().map(repo => repo.name));
    const commonRepositories = new Map(reposSvc.listRepositorySources().map(repo => [repo.name, repo]));
    const repoNames = new Set([...commonRepositories.keys(), ...Object.keys(predefined), ...Object.keys(sources), ...installed, ...listAgentRepositoryNames(), ...skillRepos.keys()]);
    const repositories = [...repoNames].sort((left, right) => left.localeCompare(right)).map((name) => {
        const predefinedEntry = predefined[name] || {};
        const sourceEntry = sources[name] || {};
        const kind = skillRepos.get(name)?.kind || reposSvc.resolveRepoKind(name);
        const url = predefinedEntry.url || sourceEntry.url || skillRepos.get(name)?.url || '';
        const localPath = workspaceAgentRepositoryPath(name);
        // Expose a workspace-relative label for the checkout, never an assumed
        // runtime mount prefix or the physical host path.
        const workspacePath = localPath ? `./${path.basename(localPath)}` : '';
        return {
            name,
            displayName: workspacePath || name,
            workspacePath,
            ...(isAdminUser(user) && !machine ? { syncSource: installed.has(name) ? marketplaceSyncSource(name, localPath) : '' } : {}),
            repositorySource: commonRepositories.get(name) || null,
            url,
            description: predefinedEntry.description || '',
            kind,
            ...(['skills', 'mixed'].includes(kind) ? { skillSource: resolveSkillRepositorySource(name, url), warnings: skillRepos.get(name)?.warnings || [] } : {}),
            installed: installed.has(name),
            default: bootRepos.has(name),
            branch: sourceEntry.branch || '',
            activeAgentsCount: activeAgentsByRepo.get(name) || 0
        };
    });
    return { repositories: mayViewLocalPaths({ user, machine }) ? repositories : repositories.map(projectMarketplaceRepository) };
}

// The runtime state of one enabled instance, read the same way as its agent's row.
function marketplaceInstanceState(containerName, record, { runtimeEntries, noWaitStates }) {
    const entry = runtimeEntries.find(candidate => String(candidate?.containerName || '') === containerName);
    const runtimeState = entry ? {
        status: String(entry?.state?.status || '').trim().toLowerCase() || 'unknown',
        running: Boolean(entry?.state?.running),
    } : null;
    const noWaitState = noWaitStates instanceof Map ? noWaitStates.get(containerName) : noWaitStates[containerName];
    const lifecycle = normalizeMarketplaceAgentStatus({ active: true, runtimeState, noWaitState });
    return {
        runMode: String(record.runMode || agentsSvc.DEFAULT_ENABLE_AGENT_MODE),
        runtime: String(entry?.runtime || record.runtime || 'container').trim().toLowerCase(),
        status: lifecycle.status,
        ...(lifecycle.detail ? { statusDetail: lifecycle.detail } : {}),
        running: runtimeState?.running || false,
        pid: entry?.state?.pid || null,
    };
}

const MARKETPLACE_STATUS_PRECEDENCE = ['running', 'starting', 'failed', 'paused', 'stopped', 'unknown'];

// The parent status of an active agent: the fields of one representative
// instance, the first with the highest-precedence status.
function summarizeMarketplaceInstances(instances) {
    const rank = (instance) => {
        const index = MARKETPLACE_STATUS_PRECEDENCE.indexOf(instance.running ? 'running' : instance.status);
        return index === -1 ? MARKETPLACE_STATUS_PRECEDENCE.length : index;
    };
    const representative = instances.reduce((best, instance) => (rank(instance) < rank(best) ? instance : best));
    const running = instances.filter(instance => instance.running).length;
    const mixed = instances.some(instance => instance.status !== representative.status);
    const statusDetail = mixed ? `${running} of ${instances.length} instances running` : representative.statusDetail;
    return {
        enableMode: representative.runMode,
        runtime: representative.runtime,
        status: representative.status,
        ...(statusDetail ? { statusDetail } : {}),
        running: running > 0,
        pid: representative.pid,
        containerName: representative.containerName,
    };
}

function buildMarketplaceAgents(user = null, options = {}) {
    const agentsRegistry = options.registry || workspaceSvc.loadAgents();
    const enabledAgents = enabledMarketplaceAgents(agentsRegistry);
    const enabledKeys = new Set(enabledAgents.map(record => `${record.repoName}/${record.agentName}`));
    const enabledByContainer = new Map(enabledAgents.map(record => [record.containerName, record]));
    const runtimeEntries = Object.hasOwn(options, 'runtimeEntries')
        ? (options.runtimeEntries || [])
        : collectAgentRuntimeStates({ registry: agentsRegistry, ...(Object.hasOwn(options, 'liveContainers') ? { liveContainers: options.liveContainers } : {}) });
    const noWaitStates = Object.hasOwn(options, 'noWaitStates')
        ? (options.noWaitStates || new Map())
        : collectMarketplaceNoWaitStates(agentsRegistry);
    const summaries = Object.hasOwn(options, 'summaries')
        ? (options.summaries || [])
        : collectAgentsSummary({ includeInactive: true });
    const agents = [];
    const routing = Object.hasOwn(options, 'routing') ? options.routing : readMarketplaceRouting();
    for (const repo of summaries) {
        for (const agent of repo.agents || []) {
            const ref = `${agent.repo}/${agent.name}`;
            const runtimeEntry = runtimeEntries.find((entry) => {
                const containerName = String(entry?.containerName || '');
                const registryRecord = enabledByContainer.get(containerName);
                if (registryRecord && `${registryRecord.repoName}/${registryRecord.agentName}` === ref) return true;
                if (`${entry?.repoName || ''}/${entry?.agentName || ''}` === ref) return true;
                return marketplaceContainerMatchesAgent(containerName, agent.repo, agent.name);
            });
            const runtimeState = runtimeEntry ? {
                backend: String(runtimeEntry?.runtime || '').trim().toLowerCase() || 'container',
                status: String(runtimeEntry?.state?.status || '').trim().toLowerCase() || 'unknown',
                running: Boolean(runtimeEntry?.state?.running),
                pid: runtimeEntry?.state?.pid || null,
                containerName: String(runtimeEntry?.containerName || '')
            } : null;
            const active = enabledKeys.has(ref);
            const described = new Map();
            const catalog = lifecycleCatalogFields({
                agentRef: ref,
                active,
                // A summary entry without a parsed manifest is checked again when the action is asked for.
                sourceReadable: !Object.hasOwn(agent, 'manifest') || Boolean(agent.manifest),
                registry: agentsRegistry,
                describe: (containerName, record) => {
                    const { pid, ...state } = marketplaceInstanceState(containerName, record, { runtimeEntries, noWaitStates });
                    described.set(containerName, { ...state, pid, containerName });
                    return state;
                },
                isDraining: containerName => agentRuntimeIsDraining(containerName, routing),
                pendingAction: target => marketplaceLifecycleFlights.pendingAction(target),
                // Who last restarted or reinstalled an instance is shown to administrators only.
                ...(isAdminUser(user) && typeof options.lastLifecycle === 'function' ? { lastAction: options.lastLifecycle } : {}),
            });
            const enableModes = readMarketplaceEnableModes(agent);
            const view = catalog.instances.length
                ? summarizeMarketplaceInstances(catalog.instances.map(instance => described.get(instance.containerName)))
                : {
                    enableMode: enableModes.defaultMode,
                    runtime: runtimeState?.backend || '',
                    status: 'disabled',
                    running: runtimeState?.running || false,
                    pid: runtimeState?.pid || null,
                    containerName: runtimeState?.containerName || '',
                };
            agents.push({
                ref,
                repo: agent.repo,
                name: agent.name,
                about: agent.about === '-' ? '' : (agent.about || ''),
                active,
                enableMode: view.enableMode,
                enableModes: enableModes.modes,
                runtime: view.runtime,
                status: view.status,
                ...(view.statusDetail ? { statusDetail: view.statusDetail } : {}),
                running: view.running,
                pid: view.pid,
                containerName: view.containerName,
                manifestPath: agent.manifestPath || '',
                ...catalog,
                ...(marketplaceDependencyStatus.has(ref) ? { dependencyStatus: { ...marketplaceDependencyStatus.get(ref) } } : {})
            });
        }
    }
    return {
        user: user ? {
            id: String(user.id || ''),
            username: String(user.username || user.name || ''),
            roles: Array.isArray(user.roles) ? [...user.roles] : []
        } : null,
        permissions: {
            canManage: isAdminUser(user)
        },
        agents: agents.sort((left, right) => left.ref.localeCompare(right.ref))
            .map(agent => (isAdminUser(user) ? agent
                : mayViewLocalPaths({ user, machine: options.machine }) ? withoutLastLifecycle(agent) : projectMarketplaceAgent(agent))),
        enabledAgents
    };
}

// Combined view retained for internal tests; no HTTP route exposes it.
function buildMarketplaceState(user = null, options = {}) {
    const registry = options.registry || workspaceSvc.loadAgents();
    return { ...buildMarketplaceAgents(user, { ...options, registry }), ...buildMarketplaceRepositories({ registry, user, machine: options.machine }) };
}

function publicMarketplaceAuthContext(routePlan) {
    const routeKey = String(routePlan?.hostSelection?.record?.routeKey || '').trim();
    const snapshot = routePlan?.snapshot || routePlan?.lease?.snapshot;
    if (routePlan?.ok !== true || routePlan.kind !== 'router-surface'
        || routePlan.surface !== 'marketplace-ui' || routePlan.listener !== 'public'
        || routePlan.hostSelection?.kind !== 'agent-root' || !routeKey
        || !snapshot || typeof routePlan.lease?.commit !== 'function') return null;
    const context = resolveAuthContextForRouteKey(routeKey, { snapshot });
    if (context.mode !== 'sso') return null;
    return { ...context, boundHostRouteKey: routeKey, mutationRouteKey: `marketplace:${routeKey}` };
}

async function ensureMarketplaceAdmin(req, res, parsedUrl, { routePlan = null } = {}) {
    const authResult = await ensureMarketplaceUser(req, res, { routePlan });
    if (!authResult.ok) return false;
    if (!isAdminUser(req.user)) {
        sendMarketplaceError(res, 403, 'admin_required', 'Administrator access is required.');
        return false;
    }
    return true;
}

// An undecided provider admission keeps the browser session: the client retries.
async function admitMarketplaceSsoSession(res, ssoSessionId) {
    try {
        return { ok: true, session: await authService.validateSession(ssoSessionId, { reportUnavailable: true }) };
    } catch (error) {
        if (!isSsoProviderUnavailable(error)) throw error;
        for (const [name, value] of Object.entries(authenticationUnavailableHeaders())) res.setHeader(name, value);
        sendMarketplaceError(res, 503, 'authentication_unavailable', AUTHENTICATION_UNAVAILABLE_MESSAGE);
        return { ok: false };
    }
}

async function ensureMarketplaceUser(req, res, { routePlan = null } = {}) {
    const cookies = parseCookies(req);
    const localSessionId = cookies.get(LOCAL_AUTH_COOKIE_NAME);
    if (routePlan?.hostSelection?.kind === 'agent-root') {
        const context = publicMarketplaceAuthContext(routePlan);
        const ssoSessionId = cookies.get(SSO_AUTH_COOKIE_NAME);
        let session = null;
        if (context && ssoSessionId && authService.isConfigured()) {
            const admission = await admitMarketplaceSsoSession(res, ssoSessionId);
            if (!admission.ok) return { ok: false };
            session = admission.session;
        }
        if (!session?.user || (session.expiresAt && Date.now() > session.expiresAt)) {
            sendMarketplaceError(res, 401, 'not_authenticated', 'Authentication is required for this workspace.');
            return { ok: false };
        }
        if (routePlan?.lease?.commit && routePlan.lease.commit() !== true) {
            sendMarketplaceError(res, 503, 'edge_generation_changed');
            return { ok: false };
        }
        renewPersistentSsoCookie(req, res, ssoSessionId, session);
        req.user = session.user;
        req.session = session;
        req.sessionId = ssoSessionId;
        req.authMode = 'sso';
        publishAuthenticatedRequestDecision(req);
        return { ok: true, session };
    }
    if (localSessionId) {
        const session = await sessionTokenService.getUserSession(localSessionId);
        if (session?.user && localSessionAllowedForRoutePlan(session, routePlan)) {
            req.user = session.user;
            req.session = session;
            req.sessionId = localSessionId;
            req.authMode = 'local';
            publishAuthenticatedRequestDecision(req);
            return { ok: true, session };
        }
    }

    const ssoSessionId = cookies.get(SSO_AUTH_COOKIE_NAME);
    if (ssoSessionId && authService.isConfigured()) {
        const admission = await admitMarketplaceSsoSession(res, ssoSessionId);
        if (!admission.ok) return { ok: false };
        const { session } = admission;
        if (session?.user && (!session.expiresAt || Date.now() <= session.expiresAt)) {
            if (routePlan?.lease?.commit && routePlan.lease.commit() !== true) {
                sendMarketplaceError(res, 503, 'edge_generation_changed');
                return { ok: false };
            }
            renewPersistentSsoCookie(req, res, ssoSessionId, session);
            req.user = session.user;
            req.session = session;
            req.sessionId = ssoSessionId;
            req.authMode = 'sso';
            publishAuthenticatedRequestDecision(req);
            return { ok: true, session };
        }
    }

    sendMarketplaceError(res, 401, 'not_authenticated', 'Authentication is required.');
    return { ok: false };
}

// Background activation must retain only the admitted lease, never the HTTP
// handler's parameter environment containing its request and response.
function createMarketplaceEnableAction(lease) {
    return (body) => enableMarketplaceAgent(body, {
        beforeEnable: () => {
            if (lease?.commit && lease.commit() !== true) {
                const error = new Error('The routing generation changed before agent activation.');
                error.code = 'EDGE_GENERATION_CHANGED';
                throw error;
            }
        },
    });
}

// The admitted route lease is committed once more right before the worker
// starts. The worker then waits for the workspace lease like any other
// mutation, so it shares no queue with enables: a queued job ahead of it would
// publish a generation and fail that commit.
function createMarketplaceLifecycleAction(lease, {
    restart = runMarketplaceRestartWorker,
    reinstall = runMarketplaceReinstallWorker,
} = {}) {
    // `delegatedLifecycle` is set by the handler for an agent caller only, as
    // plain data: { workingFolder, callerPrincipal, admitted }.
    return async ({ action, agentRef, alias, delegatedLifecycle }) => {
        if (lease?.commit && lease.commit() !== true) {
            const error = new Error('The routing generation changed before the agent operation.');
            error.code = 'EDGE_GENERATION_CHANGED';
            throw error;
        }
        const data = { agentRef, alias, ...(delegatedLifecycle ? { delegatedLifecycle } : {}) };
        return action === 'restart_agent' ? restart(data) : reinstall(data);
    };
}

// Background work must not retain the request: see createMarketplaceEnableAction.
// `onSettle(error)` runs once when the work settles and can never change its outcome.
function createMarketplaceLifecycleJob(lifecycleAction, target, release, onSettle = null) {
    const settled = (error) => {
        try { onSettle?.(error); } catch (_) { /* a record or log failure never fails the operation */ }
    };
    return () => Promise.resolve().then(() => lifecycleAction(target)).then(
        (result) => { settled(null); return result; },
        (error) => { settled(error); throw error; },
    ).finally(release);
}

// Records the outcome of one started Restart or Reinstall and writes its log
// line. Built from plain values only, so the running job retains no request.
// `operationRef.id` is filled in once the receipt exists.
function createLifecycleSettleRecorder({ records, log, action, agentRef, alias, label, actor, logActor, operationRef }) {
    return (error) => {
        const result = error ? 'failed' : 'succeeded';
        const code = error ? lifecycleFailureDecision(label, error).failure.code : null;
        records.record({ agentRef, alias }, {
            ...(operationRef?.id ? { operation: operationRef.id } : {}),
            action, result, ...(code ? { code } : {}), at: new Date().toISOString(), actor,
        });
        log('marketplace_lifecycle', lifecycleLogFields({ ...logActor, agentRef, alias, action, result, code }));
    };
}

const IN_PROGRESS_MESSAGE = 'An operation of this agent is already in progress.';

// Reserve the instance and create the receipt of an agent caller's operation,
// synchronously and without ever joining one that runs. The job releases its
// reservation a few microtasks before its receipt settles; a request arriving
// in that window would otherwise be joined to the old receipt, its own job
// would never run and its reservation would never be released. So a pending
// receipt of the same scope and target refuses before `reserve`, and a receipt
// this call did not create releases the reservation and refuses.
// `makeJob(release)` returns the job; it must not retain the request.
function startUnjoinedLifecycleOperation({ operations, flights, scope, target, makeJob, failure }) {
    const inProgress = () => lifecycleRefusal('agent_operation_in_progress', IN_PROGRESS_MESSAGE);
    if (operations.pending({ scope, ...target })) throw inProgress();
    const release = flights.reserve(target);
    let started;
    try {
        started = operations.create({ scope, ...target, run: makeJob(release), failure });
    } catch (error) {
        release();
        throw error;
    }
    if (!started) {
        release();
        throw lifecycleRefusal('marketplace_activation_busy', 'The agent operation queue is full. Retry later.', 429);
    }
    if (started.created !== true) {
        release();
        throw inProgress();
    }
    return started.operation;
}

// The job factory of one agent caller's operation, built from plain values.
function delegatedLifecycleJobFactory(lifecycleAction, jobTarget, onSettle) {
    return release => createMarketplaceLifecycleJob(lifecycleAction, jobTarget, release, onSettle);
}

// The answer to an agent caller's request that failed after the caller rule,
// with one log line. A refusal is logged as `marketplace_lifecycle_refused`; any
// other failure is answered as a bounded lifecycle failure, never with its own
// message, and logged as `marketplace_lifecycle` with result `error`.
function refuseDelegatedLifecycle(res, error, { log, label, callerPrincipal, body, delegated, target, action }) {
    const refusal = asMarketplaceRefusal(error);
    const decision = refusal
        ? { status: refusal.status, failure: { code: refusal.code, message: refusal.message } }
        : lifecycleFailureDecision(label, error);
    const raw = (value) => (typeof value === 'string' ? value : null);
    try {
        log(refusal ? 'marketplace_lifecycle_refused' : 'marketplace_lifecycle', lifecycleLogFields({
            actorKind: 'agent', callerAgentId: callerPrincipal, actor: delegated?.actor,
            workingFolder: delegated?.workingFolder ?? raw(body?.workingFolder),
            session: delegated?.session ?? (isDelegatedLifecycleSession(body?.session) ? body.session : null),
            agentRef: target?.agentRef ?? raw(body?.agentRef), alias: target?.alias ?? (raw(body?.alias) || ''),
            action, result: refusal ? 'refused' : 'error', code: decision.failure.code,
        }));
    } catch (_) { /* logging never changes the answer */ }
    sendMarketplaceError(res, decision.status, decision.failure.code, decision.failure.message, decision.failure);
    return true;
}

// Restart or Reinstall for an agent caller that passed the caller rule. Always
// asynchronous; a running operation of the instance is never joined.
async function startDelegatedLifecycle({ req, res, body, action, snapshot, deps }) {
    const { loadAgentRegistry, admitLifecycle, lifecycleAction, lifecycleRecords, logLifecycle, workspaceRoot, checkDelegatedProfile } = deps;
    const callerPrincipal = String(req.marketplaceAgent.callerPrincipal);
    const { label } = MARKETPLACE_LIFECYCLE_ACTIONS[action];
    res.setHeader('Cache-Control', 'no-store');
    let delegated = null;
    let target = null;
    const refuse = error => refuseDelegatedLifecycle(res, error, { log: logLifecycle, label, callerPrincipal, body, delegated, target, action });
    try {
        delegated = parseDelegatedLifecycleBody(body, { workspaceRoot });
        let agentRef;
        try {
            agentRef = normalizeMarketplaceAgentRef(body?.agentRef);
        } catch (_) {
            throw lifecycleRefusal('invalid_agent_ref', 'The agent reference is invalid.', 400);
        }
        target = { action, agentRef, alias: normalizeLifecycleAlias(body?.alias) };
        const { containerName, record } = resolveLifecycleInstance(loadAgentRegistry(), target);
        const admitted = admitDelegatedTarget({
            snapshot, containerName, record, workingFolder: delegated.workingFolder,
            agentRef: target.agentRef, callerPrincipal, workspaceRoot,
        });
        checkDelegatedProfile({ admitted, record, agentRef: target.agentRef });
        marketplaceLifecycleFlights.assertFree(target);
        const instance = await runPreparedRepositoryRead(res, () => admitLifecycle(target));
        if (instance === MARKETPLACE_REQUEST_CLOSED) return true;
        // From here to the receipt nothing awaits. The reservation refuses an
        // operation that began meanwhile, from any caller.
        const operationRef = {};
        const onSettle = createLifecycleSettleRecorder({
            records: lifecycleRecords, log: logLifecycle, action, agentRef: target.agentRef, alias: target.alias, label,
            actor: { kind: 'agent', via: callerPrincipal, ...delegated.actor },
            logActor: { actorKind: 'agent', callerAgentId: callerPrincipal, actor: delegated.actor, workingFolder: delegated.workingFolder, session: delegated.session },
            operationRef,
        });
        const delegatedLifecycle = { workingFolder: delegated.workingFolder, callerPrincipal, admitted };
        const operation = startUnjoinedLifecycleOperation({
            operations: marketplaceActivationOperations, flights: marketplaceLifecycleFlights,
            scope: agentReceiptScope(callerPrincipal, delegated.session), target,
            makeJob: delegatedLifecycleJobFactory(lifecycleAction, { ...target, delegatedLifecycle }, onSettle),
            failure: lifecycleFailure(label),
        });
        operationRef.id = operation.id;
        res.setHeader('Retry-After', '2');
        sendJson(res, 202, { ok: true, action, operation });
        return true;
    } catch (error) {
        return refuse(error);
    }
}

// The rule reinstall itself applies before any removal (assertAgentServiceNotDraining).
function agentRuntimeIsDraining(containerName, routing = readRoutingConfig()) {
    try {
        assertAgentServiceNotDraining(containerName, { loadRouting: () => routing });
        return false;
    } catch (error) {
        if (error?.code !== 'PLOINKY_AGENT_DRAINING') throw error;
        return true;
    }
}

// The listing stays available without a readable routing document.
function readMarketplaceRouting() {
    try {
        return readRoutingConfig() || {};
    } catch (_) {
        return {};
    }
}

function readMarketplaceManifest(agentRef) {
    return JSON.parse(fs.readFileSync(findAgent(agentRef).manifestPath, 'utf8'));
}

// The permission fields a Marketplace client reads. Restart and Reinstall are
// production-gated: under the captured PROD they are off for everyone, and
// `production` says why.
function marketplacePermissions({ canManage, prod }) {
    return {
        canManage,
        canRestart: canManage && !prod,
        canReinstall: canManage && !prod,
        production: prod,
    };
}

function marketplaceActionActor(req, agentRequest) {
    if (agentRequest) return { actorKind: 'agent', callerAgentId: req.marketplaceAgent.callerPrincipal };
    const id = String(req.user?.id || req.user?.userId || req.user?.principalId || '');
    return { actorKind: 'admin', actor: { id, label: String(req.user?.username || req.user?.name || id) } };
}

function recordMarketplaceActionLog(log, fields, code = null) {
    try {
        log('marketplace_lifecycle', lifecycleLogFields({ ...fields, result: code ? 'failed' : 'succeeded', code }));
    } catch (_) {
        /* a log failure never fails the operation */
    }
}

function createMarketplaceActivationJob(action, body, log, fields) {
    return async () => {
        try {
            const result = await action(body);
            recordMarketplaceActionLog(log, fields);
            return result;
        } catch (error) {
            recordMarketplaceActionLog(log, fields, activationFailure(error).code);
            throw error;
        }
    };
}

export async function handleMarketplaceRoutes(req, res, parsedUrl, {
    routePlan = null,
    ensureAdmin = ensureMarketplaceAdmin,
    enableAgentAction = createMarketplaceEnableAction(routePlan?.lease),
    disableAgentDependencies = {},
    disableAgentAction = admission => agentsSvc.disableMarketplaceAgent(admission, disableAgentDependencies),
    loadAgentRegistry = () => workspaceSvc.loadAgents(),
    lifecycleAction = createMarketplaceLifecycleAction(routePlan?.lease),
    admitLifecycle = (target) => admitLifecycleTarget(target, {
        loadRegistry: () => workspaceSvc.loadAgents(), readManifest: readMarketplaceManifest, isDraining: agentRuntimeIsDraining,
    }),
    agentListOptions = {}, // a test's listing observes its own live containers
    collectContainers = collectLiveAgentContainersAsync,
    uninstallRepositoryAction = (body) => uninstallMarketplaceRepository(body),
    repositoryWorker = runMarketplaceRepositoryWorker,
    repositoryWorkerEligibility = repositoryWorkerEligible,
    // The production state captured by the start or whole restart that is
    // running now; unavailable counts as PROD true.
    readProd = () => capturedProdOrClosed(),
    // The last Restart or Reinstall per instance, and the log of every outcome.
    lifecycleRecords = marketplaceLifecycleRecords,
    logLifecycle = appendLog,
    // An agent caller's lifecycle request: the managed repositories directory of
    // the caller rule, the workspace its working folder is relative to, and the
    // early profile refusals of the target.
    reposDir = REPOS_DIR,
    workspaceRoot = PLOINKY_WORKSPACE_ROOT,
    checkDelegatedProfile = assertDelegatedTargetProfile,
} = {}) {
    const route = parseMarketplacePath(parsedUrl.pathname || '/');
    if (!route) return false;
    const receivedAt = Date.now();
    const routerElapsedMs = Math.floor(process.uptime() * 1_000);

    if (routePlan?.lease?.commit && routePlan.lease.commit() !== true) {
        sendMarketplaceError(res, 503, 'edge_generation_changed');
        return true;
    }

    const method = (req.method || 'GET').toUpperCase();
    // Read once: the handler top, the action check and the permission fields of
    // this request all see the same captured value.
    const prod = readProd() === true;
    // Under PROD a mutating request to a resource the table does not list is
    // refused here, by method and resource only. `repos` and `agents` are
    // listed; their action is checked after the single body parse below, and
    // `cache` and `hardware-limits` keep their own body handling.
    if (prod && method !== 'GET' && method !== 'HEAD' && !isProdAllowedResource(route.resource)) {
        sendJson(res, 403, { ok: false, error: 'disabled_in_production', resource: route.resource });
        return true;
    }

    if (route.resource === 'hardware-limits' || route.resource === 'cache') {
        const guards = {
            ensureAdmin: (request, response, url) => ensureAdmin(request, response, url, { routePlan }),
            verifyMutation: (request) => {
                const publicContext = publicMarketplaceAuthContext(routePlan);
                return publicContext
                    ? verifyBrowserMutationRequest(request, { routePlan, authContext: publicContext, sessionId: request.sessionId })
                    : verifyAdminMutationRequest(request, request.sessionId);
            },
        };
        if (route.resource === 'cache') {
            return handleCacheRoutes(req, res, parsedUrl, {
                ...guards, routePlan,
                readBody: async request => (await readMarketplaceBody(request, { maxBytes: 16 * 1024 })).body,
            });
        }
        return handleHardwareLimitsRoutes(req, res, parsedUrl, {
            ...guards, verifyLease: () => !routePlan?.lease?.commit || routePlan.lease.commit() === true,
            readSelection: readEdgeRoutingSelection,
            runReadScope: build => runPreparedRepositoryRead(res, build),
        });
    }

    const authorizeRead = async () => {
        if (readAuthorizationBearer(req)) {
            return ensureMarketplaceAgentRequest(req, res, {
                method: 'GET',
                query: parsedUrl.search ? parsedUrl.search.slice(1) : '',
                tool: MARKETPLACE_READ_TOOL,
                requestPath: parsedUrl.pathname,
            });
        }
        const authResult = await ensureMarketplaceUser(req, res, { routePlan });
        return authResult.ok;
    };
    // Resolves to MARKETPLACE_REQUEST_CLOSED when the client went away while the inventory waited for a slot: nothing is built or sent then.
    const agentsMarketplace = async () => {
        let options = agentListOptions;
        if (!Object.hasOwn(agentListOptions, 'runtimeEntries') && !Object.hasOwn(agentListOptions, 'liveContainers')) {
            const watch = watchResponseClose(res);
            let liveContainers;
            try {
                liveContainers = await inventoryLimiter(async () => {
                    try {
                        return (await collectContainers()) || [];
                    } catch (error) {
                        debugLog(`marketplace agent inventory: ${error?.message || error}`);
                        return [];
                    }
                }, { isCancelled: watch.isClosed });
            } finally {
                watch.stop();
            }
            if (liveContainers === MARKETPLACE_INVENTORY_SKIPPED || watch.isClosed()) return MARKETPLACE_REQUEST_CLOSED;
            options = { ...agentListOptions, liveContainers };
        }
        // Agent-assertion callers are machine principals; every session caller is judged by role.
        options = { ...options, machine: verifiedAgentCaller(req),
            ...(isAdminUser(req.user) ? { lastLifecycle: target => lifecycleRecords.get(target) } : {}) };
        return {
            ...buildMarketplaceAgents(req.user, options),
            permissions: marketplacePermissions({
                canManage: isAdminUser(req.user)
                    && Boolean(publicMarketplaceAuthContext(routePlan) || canonicalControlOrigin(req)),
                prod,
            }),
        };
    };

    // Raw repository source listing for the repository client.
    if (route.resource === 'list-repos') {
        if (method !== 'GET') {
            res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET' });
            res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
            return true;
        }
        if (!await authorizeRead()) return true;
        const repositories = await runPreparedRepositoryRead(res, () => reposSvc.listRepositorySources(), { catalog: true });
        if (repositories === MARKETPLACE_REQUEST_CLOSED) return true;
        const visible = mayViewLocalPaths({ user: req.user, machine: verifiedAgentCaller(req) })
            ? repositories : repositories.map(projectRepositorySource);
        sendJson(res, 200, { ok: true, repositories: visible });
        return true;
    }

    if (route.resource !== 'repos' && route.resource !== 'agents') {
        sendMarketplaceError(res, 404, 'not_found', 'Marketplace resource not found.');
        return true;
    }

    const isRepos = route.resource === 'repos';
    const marketplacePayload = async () => runPreparedRepositoryRead(res, () => (isRepos ? buildMarketplaceRepositories({ user: req.user, machine: verifiedAgentCaller(req) }) : agentsMarketplace()), { catalog: isRepos });

    if (method === 'GET') {
        // A verified agent reads only receipts of its own conversation session.
        if (!isRepos && parsedUrl.searchParams.has('operation') && readAuthorizationBearer(req)) {
            res.setHeader('Cache-Control', 'no-store');
            if (!await authorizeRead()) return true;
            const id = parsedUrl.searchParams.get('operation');
            if (parsedUrl.searchParams.getAll('operation').length !== 1 || !isMarketplaceOperationId(id)) {
                sendMarketplaceError(res, 400, 'invalid_operation');
                return true;
            }
            const session = parsedUrl.searchParams.get('session');
            if (parsedUrl.searchParams.getAll('session').length !== 1 || !isDelegatedLifecycleSession(session)) {
                sendMarketplaceError(res, 400, 'session_required', 'A conversation session id is required.');
                return true;
            }
            const operation = marketplaceActivationOperations.read(id, agentReceiptScope(req.marketplaceAgent.callerPrincipal, session));
            if (!operation) sendMarketplaceError(res, 404, 'operation_not_found');
            else sendJson(res, 200, { ok: true, action: operation.action, operation });
            return true;
        }
        // The scope-only read of a verified agent: no listing, container
        // inventory or repository prefetch, and no record of earlier actions.
        if (!isRepos && parsedUrl.searchParams.has('workingFolder') && readAuthorizationBearer(req)) {
            res.setHeader('Cache-Control', 'no-store');
            if (!await authorizeRead()) return true;
            const folders = parsedUrl.searchParams.getAll('workingFolder');
            const routing = readMarketplaceRouting();
            const lifecycleScope = buildDelegatedLifecycleScope({
                prod, snapshot: routePlanSnapshot(routePlan), callerPrincipal: req.marketplaceAgent.callerPrincipal, reposDir,
                workingFolder: folders.length === 1 ? folders[0] : undefined, workspaceRoot, registry: loadAgentRegistry(),
                isDraining: containerName => agentRuntimeIsDraining(containerName, routing),
                pendingAction: target => marketplaceLifecycleFlights.pendingAction(target),
                checkProfile: checkDelegatedProfile,
            });
            sendJson(res, 200, { ok: true, lifecycleScope });
            return true;
        }
        if (!isRepos && parsedUrl.searchParams.has('operation')) {
            res.setHeader('Cache-Control', 'no-store');
            if (!await ensureAdmin(req, res, parsedUrl, { routePlan })) return true;
            const id = parsedUrl.searchParams.get('operation');
            if (parsedUrl.searchParams.getAll('operation').length !== 1 || !isMarketplaceOperationId(id)) {
                sendMarketplaceError(res, 400, 'invalid_operation');
                return true;
            }
            const scope = activationScope(req, routePlan);
            const operation = scope ? marketplaceActivationOperations.read(id, scope) : null;
            if (!operation) sendMarketplaceError(res, 404, 'operation_not_found');
            else sendJson(res, 200, { ok: true, action: operation.action, operation });
            return true;
        }
        if (!await authorizeRead()) return true;
        const marketplace = await marketplacePayload();
        if (marketplace === MARKETPLACE_REQUEST_CLOSED) return true;
        sendJson(res, 200, { ok: true, marketplace });
        return true;
    }

    if (method === 'POST') {
        const agentRequest = Boolean(readAuthorizationBearer(req));
        if (!agentRequest) {
            if (!(await ensureAdmin(req, res, parsedUrl, { routePlan }))) {
                return true;
            }
            const publicContext = publicMarketplaceAuthContext(routePlan);
            const mutationDecision = publicContext
                ? verifyBrowserMutationRequest(req, { routePlan, authContext: publicContext, sessionId: req.sessionId })
                : verifyAdminMutationRequest(req, req.sessionId);
            if (!mutationDecision.ok) {
                sendMarketplaceError(res, 403, mutationDecision.code.toLowerCase(), 'Exact control Origin and CSRF proof are required.');
                return true;
            }
        }

        let rawBody;
        let body;
        try {
            ({ rawBody, body } = await readMarketplaceBody(req));
        } catch (_) {
            sendMarketplaceError(res, 400, 'invalid_json', 'Request body must be valid JSON.');
            return true;
        }
        if (routePlan?.lease?.commit && routePlan.lease.commit() !== true) {
            sendMarketplaceError(res, 503, 'edge_generation_changed');
            return true;
        }

        const action = String(body?.action || '').trim();
        // Under PROD an action the table does not allow is refused before the
        // dispatch and before the unknown-action answer, so a Restart or
        // Reinstall request is 403 rather than 400.
        if (prod && !isProdAllowedAction(route.resource, action)) {
            sendJson(res, 403, { ok: false, error: 'disabled_in_production', resource: route.resource, action });
            return true;
        }
        const allowedActions = marketplaceActions(route.resource);
        if (!allowedActions.includes(action)) {
            sendMarketplaceError(res, 400, 'unknown_action', 'Unsupported marketplace action.');
            return true;
        }
        // Captured once: the caller rule and the target's source read the same generation.
        const snapshot = routePlanSnapshot(routePlan);
        const lifecycleTool = !isRepos ? delegatedLifecycleTool(action) : '';
        if (agentRequest && lifecycleTool) {
            // Restart and Reinstall: the assertion is verified for its own tool
            // first, then the caller must hold the lifecycle capability in the
            // verified generation from a managed source. Every refusal of that
            // rule is the same 403.
            if (!ensureMarketplaceAgentRequest(req, res, {
                method: 'POST',
                query: parsedUrl.search ? parsedUrl.search.slice(1) : '',
                tool: lifecycleTool,
                requestPath: parsedUrl.pathname,
                rawBody,
            })) return true;
            try {
                assertDelegatedLifecycleCaller(snapshot, req.marketplaceAgent.callerPrincipal, { reposDir });
            } catch (_) {
                sendMarketplaceError(res, 403, 'agent_action_forbidden', 'This agent may not restart or reinstall other agents.');
                return true;
            }
        } else if (agentRequest) {
            const agentAllowed = isRepos ? ['install', 'remove', 'install_repo'] : ['enable_agent'];
            if (!agentAllowed.includes(action)) {
                sendMarketplaceError(res, 403, 'agent_action_forbidden', 'Unsupported agent repository action.');
                return true;
            }
            if (!ensureMarketplaceAgentRequest(req, res, {
                method: 'POST',
                query: parsedUrl.search ? parsedUrl.search.slice(1) : '',
                tool: action === 'enable_agent' ? MARKETPLACE_ENABLE_TOOL : action === 'install_repo' ? 'repositories.prepare' : `repositories.${action}`,
                requestPath: parsedUrl.pathname,
                rawBody,
            })) return true;
        }

        const prefersAsync = String(req.headers?.prefer || '').split(',').some(value => value.trim().toLowerCase() === 'respond-async');
        let mutationWatch;
        let admissionRefused = false;
        const runRepositoryWorker = (operation, authorize) => {
            const rawBodyBytes = rawBody.byteLength;
            rawBody = undefined;
            body = undefined;
            return repositoryWorker({ operation, rawBodyBytes, cwd: process.cwd(),
                workspaceRoot: PLOINKY_WORKSPACE_ROOT, response: res,
                diagnosticContext: {
                    caller: agentRequest ? 'agent-assertion' : publicMarketplaceAuthContext(routePlan) ? 'browser-public' : 'browser-control',
                    routeLease: Boolean(routePlan?.lease), receivedAt, routerElapsedMs,
                    graphReadiness: 'unavailable',
                    ...(diagnosticIdentity(routePlan?.lease?.id) ? { generation: diagnosticIdentity(routePlan.lease.id) } : {}),
                },
                authorize });
        };
        try {
            let result;
            let dependencies;
            if (action === 'install') {
                result = await withWorkspaceMutationLease({ operation: 'repositories-install' }, () => {
                    const repositories = new Map(reposSvc.listRepositorySources().filter(repo => repo.origin !== 'remote').map(repo => [repo.name, repo]));
                    return installRepositoryLinks(body, { resolveRepository: name => repositories.get(name) });
                });
            } else if (action === 'remove') {
                result = await withWorkspaceMutationLease({ operation: 'repositories-remove' }, () => removeRepositoryLinks(body?.paths));
            } else if (action === 'sync_code') {
                // Both the initial inspection and any confirmed stash need a
                // fresh browser-admin proof. No agent assertion may sync.
                if (req.headers?.authorization || req.headers?.Authorization) {
                    throw lifecycleRefusal('agent_action_forbidden', 'Sync Code requires an administrator session.', 403);
                }
                const currentScope = () => {
                    const caller = activationScope(req, routePlan);
                    return caller && req.sessionId ? diagnosticIdentity(JSON.stringify([
                        caller, resolveSessionBindingId(req, req.sessionId), routePlan?.lease?.id, snapshot?.generation, PLOINKY_WORKSPACE_ROOT,
                    ])) : null;
                };
                const scope = currentScope();
                const operation = syncConsent.prepare(body, scope);
                if (syncingRepositories.has(operation.name)) throw lifecycleRefusal('sync_busy', 'This repository is already syncing.');
                syncingRepositories.add(operation.name);
                mutationWatch = watchResponseClose(res);
                const authorize = async () => {
                    if (mutationWatch.isClosed() || readProd() === true) return false;
                    if (!(await ensureAdmin(req, res, parsedUrl, { routePlan }))) {
                        admissionRefused = true;
                        return false;
                    }
                    return !mutationWatch.isClosed() && currentScope() === scope &&
                        (!operation.expiresAt || operation.expiresAt > Date.now()) &&
                        (!routePlan?.lease?.commit || routePlan.lease.commit() === true);
                };
                try {
                    const outcome = repositoryWorkerEligibility()
                        ? await runRepositoryWorker(operation, authorize)
                        : await runNativeMarketplaceSync(operation, authorize);
                    if (admissionRefused || mutationWatch.isClosed()) return true;
                    result = syncConsent.finish(operation, scope, outcome);
                    // A catalog read cannot change a completed Git outcome.
                    res.setHeader('Cache-Control', 'no-store');
                    sendJson(res, 200, { ok: true, action, result });
                    return true;
                } finally {
                    syncingRepositories.delete(operation.name);
                }
            } else if (action === 'install_repo' || action === 'uninstall_repo') {
                const operation = action === 'install_repo'
                    ? { action, url: normalizeMarketplaceUrl(body?.url), name: normalizeOptionalMarketplaceRepoName(body?.name),
                        branch: String(body?.branch || '').trim() || null }
                    : { action, target: String(body?.target || body?.name || '').trim() };
                if (repositoryWorkerEligibility()) {
                    mutationWatch = watchResponseClose(res);
                    if (mutationWatch.isClosed()) return true;
                    const originalLease = routePlan?.lease;
                    result = await runRepositoryWorker(operation, () => !originalLease?.commit || originalLease.commit() === true);
                } else if (action === 'install_repo') {
                    result = await withWorkspaceMutationLease({ operation: 'repositories-prepare' }, () => (
                        reposSvc.installRepo(operation.url, operation.name, operation.branch, { stdio: 'pipe' })
                    ));
                } else result = await uninstallRepositoryAction(body);
            } else if (action === 'enable_agent') {
                const audit = { ...marketplaceActionActor(req, agentRequest), action, agentRef: null };
                if (!agentRequest && prefersAsync) {
                    res.setHeader('Cache-Control', 'no-store');
                    const scope = activationScope(req, routePlan);
                    if (!scope) {
                        sendMarketplaceError(res, 403, 'stable_identity_required');
                        return true;
                    }
                    const agentRef = normalizeMarketplaceAgentRef(body?.agentRef);
                    const mode = normalizeMarketplaceEnableMode(body?.mode || body?.enableMode);
                    const activationBody = { action, agentRef, mode };
                    const operation = marketplaceActivationOperations.start({ scope, agentRef, mode,
                        run: createMarketplaceActivationJob(enableAgentAction, activationBody, logLifecycle, { ...audit, agentRef }),
                        failure: activationFailure });
                    if (!operation) {
                        sendMarketplaceError(res, 429, 'marketplace_activation_busy', 'Agent activation queue is full. Retry later.');
                        return true;
                    }
                    res.setHeader('Preference-Applied', 'respond-async');
                    res.setHeader('Retry-After', '2');
                    sendJson(res, 202, { ok: true, action, operation });
                    return true;
                }
                try {
                    audit.agentRef = normalizeMarketplaceAgentRef(body?.agentRef);
                    ({ result, dependencies } = await enableAgentAction({ ...body, agentRef: audit.agentRef }));
                    recordMarketplaceActionLog(logLifecycle, audit);
                } catch (error) {
                    recordMarketplaceActionLog(logLifecycle, audit, activationFailure(error).code);
                    throw error;
                }
            } else if (action === 'disable_agent') {
                const ref = normalizeMarketplaceAgentRef(body?.agentRef);
                const audit = { ...marketplaceActionActor(req, false), action, agentRef: ref, alias: null };
                const instance = body?.instance;
                if (instance !== undefined && typeof instance !== 'string') {
                    recordMarketplaceActionLog(logLifecycle, audit, 'invalid_agent_instance');
                    throw lifecycleRefusal('invalid_agent_instance', 'The agent instance is invalid.', 400);
                }
                // Optional: the instance a finding was about. The Marketplace's own dialog sends neither.
                const { expectedInstanceId, expectedEnableGeneration } = body || {};
                if (expectedInstanceId !== undefined && typeof expectedInstanceId !== 'string') {
                    recordMarketplaceActionLog(logLifecycle, audit, 'invalid_expected_instance_id');
                    throw lifecycleRefusal('invalid_expected_instance_id', 'The expected agent instance id is invalid.', 400);
                }
                if (expectedEnableGeneration !== undefined && typeof expectedEnableGeneration !== 'string') {
                    recordMarketplaceActionLog(logLifecycle, audit, 'invalid_expected_enable_generation');
                    throw lifecycleRefusal('invalid_expected_enable_generation', 'The expected agent enable generation is invalid.', 400);
                }
                let outcome;
                try {
                    const admission = agentsSvc.admitMarketplaceDisable(loadAgentRegistry(), {
                        agentRef: ref, instance, expectedInstanceId, expectedEnableGeneration,
                    });
                    audit.alias = admission.identity?.alias ?? null;
                    outcome = admission.status ? admission : await disableAgentAction(admission);
                } catch (error) {
                    recordMarketplaceActionLog(logLifecycle, audit, activationFailure(error).code);
                    throw error;
                }
                if (outcome.status === 'agent_instance_not_found') {
                    recordMarketplaceActionLog(logLifecycle, audit, 'agent_instance_not_found');
                    throw lifecycleRefusal('agent_instance_not_found', 'This agent instance is not enabled. Refresh Marketplace and choose an enabled instance.');
                }
                if (outcome.status === 'stale_target') {
                    recordMarketplaceActionLog(logLifecycle, audit, 'stale_target');
                    throw lifecycleRefusal('stale_target', 'A different instance of this agent is running now. Review the current instance before disabling it.');
                }
                if (outcome.status === 'agent_instance_required') {
                    recordMarketplaceActionLog(logLifecycle, audit, 'agent_instance_required');
                    throw lifecycleRefusal('agent_instance_required', 'This agent has several enabled instances. Choose one.');
                }
                if (outcome.status !== 'removed' && outcome.status !== 'static-removed') {
                    recordMarketplaceActionLog(logLifecycle, audit, 'agent_disable_blocked');
                    sendMarketplaceError(res, 409, 'agent_disable_blocked', outcome.status);
                    return true;
                }
                recordMarketplaceActionLog(logLifecycle, audit);
                const { remainingInstances, ...removed } = outcome;
                result = removed;
                if (remainingInstances === 0) marketplaceDependencyStatus.delete(ref);
            } else if (isMarketplaceLifecycleAction(action)) {
                if (agentRequest) {
                    return await startDelegatedLifecycle({ req, res, body, action, snapshot, deps: {
                        loadAgentRegistry, admitLifecycle, lifecycleAction, lifecycleRecords, logLifecycle, workspaceRoot, checkDelegatedProfile,
                    } });
                }
                // An administrator's request: `workingFolder`, `session` and `actor` in its body are not read.
                const target = { action, agentRef: normalizeMarketplaceAgentRef(body?.agentRef), alias: normalizeLifecycleAlias(body?.alias) };
                const { label } = MARKETPLACE_LIFECYCLE_ACTIONS[action];
                const scope = prefersAsync ? activationScope(req, routePlan) : null;
                if (prefersAsync) {
                    res.setHeader('Cache-Control', 'no-store');
                    if (!scope) {
                        sendMarketplaceError(res, 403, 'stable_identity_required');
                        return true;
                    }
                }
                const sendAccepted = (operation) => {
                    res.setHeader('Retry-After', '2');
                    res.setHeader('Preference-Applied', 'respond-async');
                    sendJson(res, 202, { ok: true, action, operation });
                    return true;
                };
                // A repeated request of the same caller observes the one that is running.
                const running = prefersAsync ? marketplaceActivationOperations.pending({ scope, ...target }) : null;
                if (running) return sendAccepted(running);
                marketplaceLifecycleFlights.assertFree(target);
                let admitted;
                try {
                    admitted = await runPreparedRepositoryRead(res, () => admitLifecycle(target));
                } catch (error) {
                    if (error?.marketplaceRefusal === true) throw error;
                    const { status, failure } = lifecycleFailureDecision(label, error);
                    sendMarketplaceError(res, status, failure.code, failure.message, failure);
                    return true;
                }
                if (admitted === MARKETPLACE_REQUEST_CLOSED) return true;
                // The same request may have started while this one was admitted. From
                // here to `start` nothing awaits, so `start` cannot find it instead.
                const started = prefersAsync ? marketplaceActivationOperations.pending({ scope, ...target }) : null;
                if (started) return sendAccepted(started);
                const release = marketplaceLifecycleFlights.reserve(target);
                const operationRef = {};
                const adminId = String(req.user?.id || req.user?.userId || req.user?.principalId || '');
                const adminName = String(req.user?.username || req.user?.name || adminId);
                const onSettle = createLifecycleSettleRecorder({
                    records: lifecycleRecords, log: logLifecycle, action, agentRef: target.agentRef, alias: target.alias, label,
                    actor: { kind: 'admin', user: adminName },
                    logActor: { actorKind: 'admin', actor: { id: adminId, label: adminName } },
                    operationRef,
                });
                const job = createMarketplaceLifecycleJob(lifecycleAction, target, release, onSettle);
                if (prefersAsync) {
                    const operation = marketplaceActivationOperations.start({ scope, ...target, run: job, failure: lifecycleFailure(label) });
                    if (!operation) {
                        release();
                        sendMarketplaceError(res, 429, 'marketplace_activation_busy', 'The agent operation queue is full. Retry later.');
                        return true;
                    }
                    operationRef.id = operation.id;
                    return sendAccepted(operation);
                }
                try {
                    result = await job();
                } catch (error) {
                    const { status, failure } = lifecycleFailureDecision(label, error);
                    sendMarketplaceError(res, status, failure.code, failure.message, failure);
                    return true;
                }
            }
            if (mutationWatch?.isClosed()) return true;
            const marketplace = await marketplacePayload();
            if (marketplace === MARKETPLACE_REQUEST_CLOSED) return true;
            sendJson(res, 200, { ok: true, action, result, ...(Array.isArray(dependencies) ? { dependencies } : {}), marketplace });
            return true;
        } catch (error) {
            if (admissionRefused || mutationWatch?.isClosed()) return true;
            if (error?.marketplaceRefusal === true) {
                sendMarketplaceError(res, error.status, error.code, error.message);
                return true;
            }
            if (error?.code === 'marketplace_repository_busy') {
                sendMarketplaceError(res, 429, 'marketplace_repository_busy', 'Repository operation queue is full. Retry later.');
                return true;
            }
            if (sendLifecycleError(res, error)) return true;
            if (action === 'sync_code') {
                sendMarketplaceError(res, 503, 'sync_failed', 'Could not confirm the repository sync. Check its state before retrying.');
                return true;
            }
            sendMarketplaceError(res, 400, 'marketplace_action_failed', error?.message || 'Marketplace action failed.', dependencyDetail(error));
            return true;
        } finally {
            mutationWatch?.stop();
        }
    }

    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET, POST' });
    res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
    return true;
}
export const __testables = {
    createInventoryLimiter,
    createMarketplaceLifecycleAction,
    createMarketplaceLifecycleJob,
    startUnjoinedLifecycleOperation,
    lifecycleFailure,
    marketplaceLifecycleFlights,
    marketplaceDependencyStatus,
    // Resolves once every enable queued so far, including background dependencies, has finished.
    marketplaceEnableQueueIdle: async () => {
        let enableTail;
        let afterTail;
        do {
            enableTail = marketplaceEnableQueue;
            afterTail = marketplaceAfterQueue;
            await Promise.all([enableTail, afterTail]);
        } while (enableTail !== marketplaceEnableQueue || afterTail !== marketplaceAfterQueue);
    },
    MARKETPLACE_INVENTORY_SKIPPED,
    marketplaceLifecycleRecords,
    buildMarketplaceState,
    collectMarketplaceNoWaitStates,
    normalizeMarketplaceAgentStatus,
    readAuthorizationBearer,
    sendLifecycleError,
    verifyMarketplaceAgentRequest,
};
