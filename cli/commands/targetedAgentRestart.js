import fs from 'node:fs';
import path from 'node:path';
import { isCanaryRecord } from '../sandbox/canaryRecord.mjs';
import {
  TARGETED_DRAIN_ACKNOWLEDGEMENT,
  cleanupExactAgentRuntimeCandidate,
  normalizeAcceptedFailedDrain,
} from '../sandbox/docker/index.js';
import {
  abortEdgeRoutingPreparation,
  commitAdditiveEdgeRoutingGeneration,
  commitWithdrawalEdgeRoutingGeneration,
  edgeWithdrawalRefusalDisposition,
  loadActiveEdgeRoutingGeneration,
  prepareWithdrawnReplacementEdgeRoutingGeneration,
  resolveEdgeGenerationPaths,
  withEdgeGenerationApplyLock,
} from '../sandbox/edgeGeneration.js';
import { retireRuntimeCandidate } from '../sandbox/runtimeCandidateStore.js';
import { FileSystemPolicyStateStore } from '../server/policy/FileSystemPolicyStateStore.js';
import { seedRouteToolPolicy } from '../server/policy/routeToolPolicySeed.js';
import { TargetedLifecycleRefusal, findTargetedRefusal, withdrawnTargetFailure } from '../sandbox/targetedLifecycle.mjs';
import {
  mergeRoutingConfig,
  mergeRuntimeRoute,
  readRoutingConfig,
} from '../server/routingFile.js';
import * as workspaceSvc from '../utils/workspace.js';
import { retireSameTupleAfterApply } from './hardwareAvailabilityRetirement.js';

export const ACCEPT_FAILED_DRAIN_FLAG = '--accept-failed-drain';
const RESTART_USAGE = `Usage: restart [router | <agent> [${ACCEPT_FAILED_DRAIN_FLAG} <container-id>]]`;

function text(value) {
  return String(value || '').trim();
}

/**
 * Parse `restart` arguments. The agent is the first argument; the only
 * option is the operator's acceptance of one refused drain, which must name
 * the full immutable ID of the stopped predecessor it accepts.
 */
export function parseTargetedRestartArguments(options = []) {
  const tokens = options.map((value) => text(value));
  const target = tokens[0] || '';
  if (target.startsWith('-')) throw new Error(RESTART_USAGE);
  let acceptedFailedDrain = null;
  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index] !== ACCEPT_FAILED_DRAIN_FLAG) continue;
    if (acceptedFailedDrain) throw new Error(`${ACCEPT_FAILED_DRAIN_FLAG} was supplied more than once`);
    const containerId = tokens[index + 1] || '';
    if (!/^[a-f0-9]{64}$/.test(containerId)) {
      throw new Error(`${ACCEPT_FAILED_DRAIN_FLAG} requires the full 64-hex ID of the stopped predecessor container. ${RESTART_USAGE}`);
    }
    acceptedFailedDrain = Object.freeze({ containerId });
    index += 1;
  }
  if (acceptedFailedDrain && (!target || target.toLowerCase() === 'router')) {
    throw new Error(`${ACCEPT_FAILED_DRAIN_FLAG} applies only to a named agent. ${RESTART_USAGE}`);
  }
  return Object.freeze({ target, acceptedFailedDrain });
}

function exactRuntimeIdentity(record) {
  if (isCanaryRecord(record)) throw new Error('A canary runtime cannot be targeted for restart.');
  const instanceId = text(record?.instanceId);
  const enableGeneration = text(record?.enableGeneration);
  if (record?.type !== 'agent' || !instanceId || !enableGeneration) {
    throw new Error('targeted agent restart requires one complete registered runtime identity');
  }
  return Object.freeze({ instanceId, enableGeneration });
}

function sameRuntimeIdentity(record, expected) {
  return record?.type === 'agent' && !isCanaryRecord(record)
    && text(record.instanceId) === expected.instanceId
    && text(record.enableGeneration) === expected.enableGeneration;
}

// The transition this process prepared last for each container and has not
// yet published. A later preparation of the same container supersedes it.
// Restarts of one container in other processes are serialized by the
// maintenance lock and the workspace lease.
const LIVE_TRANSITIONS = new Map();

function releaseTransition(transition) {
  if (LIVE_TRANSITIONS.get(transition.containerName) === transition.transactionToken) {
    LIVE_TRANSITIONS.delete(transition.containerName);
  }
}

function transitionRefusal(message, code) {
  return Object.assign(new Error(message), { code });
}

// Short contention on the edge apply lock or the withdrawn preparation is
// retried by a fresh reopen against the then-active generation.
const REOPEN_RETRY_DELAYS_MS = Object.freeze([100, 250, 500, 1000, 2000]);
const REOPEN_RETRY_CODES = new Set([
  'EDGE_GENERATION_BUSY',
  'EDGE_PREPARATION_BUSY',
  'EDGE_GENERATION_RACE',
  'EDGE_PREPARATION_RACE',
  'EDGE_PREPARATION_STALE',
  'EDGE_GENERATION_SOURCE_CHANGED',
]);
const TERMINAL_TRANSITION_CODES = new Set(['TARGETED_RESTART_OWNERSHIP_LOST', 'TARGETED_RESTART_SUPERSEDED']);

function targetedWithdrawalRefusal(error) {
  return findTargetedRefusal(error) || new TargetedLifecycleRefusal('edge_targeted_publication_refused',
    'This agent cannot be drained without a routing change of the whole workspace, so nothing was changed. Run ploinky restart for this agent on the host.',
    { cause: error });
}

function assertExactRouteOwner(route, {
  containerName,
  repoName,
  shortAgentName,
  routeKey,
} = {}) {
  if (!route || typeof route !== 'object'
    || text(route.container) !== containerName
    || text(route.repo) !== repoName
    || text(route.agent) !== shortAgentName) {
    throw new Error(`targeted agent restart route '${routeKey}' no longer selects its exact registered owner`);
  }
  return route;
}

// True when the route stores a physical agent directory other than the one the
// restart resolved. Without a resolved directory the stored one is kept.
function routeHostPathMoved(route, agentPath) {
  if (!agentPath) return false;
  const stored = text(route?.hostPath);
  return !stored || path.resolve(stored) !== agentPath;
}

function affectedRouteSelectors(generation, routeKey) {
  const selectors = new Set([
    `agent-root:${routeKey}`,
    `agent-port:${routeKey}`,
  ]);
  for (const [hostname, record] of Object.entries(generation?.compiled?.hosts || {})) {
    if (text(record?.routeKey) === routeKey) selectors.add(`host:${hostname}`);
  }
  return Object.freeze([...selectors].sort());
}

// The container's routes split into draining and still served ones.
function containerRouteState(generation, containerName) {
  const owned = Object.entries(generation?.routing?.routes || {})
    .filter(([, route]) => text(route?.container) === containerName);
  const keys = (draining) => owned
    .filter(([, route]) => (route.draining === true) === draining)
    .map(([routeKey]) => routeKey)
    .sort();
  return Object.freeze({ draining: Object.freeze(keys(true)), served: Object.freeze(keys(false)) });
}

/**
 * Prove that a transition still owns its withdrawn route in the active
 * generation: it is this process's live transition for the container, the
 * route still names its exact owner and is draining, and the predecessor keeps
 * its registered identity. Unrelated commits that select a new generation do
 * not invalidate it. The drain proof also passes the drain-time affected
 * selectors and route state of the container: no draining route may reopen and
 * no served route may be added to the container.
 */
function assertTransitionCurrent(transition, loadActive, { affectedSelectors = null, drainedRoutes = null } = {}) {
  if (LIVE_TRANSITIONS.get(transition.containerName) !== transition.transactionToken) {
    throw transitionRefusal(
      `targeted agent restart transition for '${transition.containerName}' was superseded by a later restart`,
      'TARGETED_RESTART_SUPERSEDED',
    );
  }
  const active = loadActive();
  const ownershipLost = (message) => transitionRefusal(message, 'TARGETED_RESTART_OWNERSHIP_LOST');
  const route = active.generation?.routing?.routes?.[transition.routeKey];
  try {
    assertExactRouteOwner(route, transition);
  } catch (error) {
    throw ownershipLost(error.message);
  }
  if (route.draining !== true) {
    throw ownershipLost('targeted agent restart route is no longer marked draining');
  }
  const record = active.generation?.agents?.[transition.containerName];
  if (!sameRuntimeIdentity(record, transition.identity)) {
    throw ownershipLost('targeted agent restart predecessor identity changed during drain');
  }
  const currentSelectors = affectedSelectors && affectedRouteSelectors(active.generation, transition.routeKey);
  if (affectedSelectors && JSON.stringify(currentSelectors) !== JSON.stringify(affectedSelectors)) {
    throw ownershipLost('targeted agent restart affected selectors changed during drain');
  }
  if (drainedRoutes) {
    const current = containerRouteState(active.generation, transition.containerName);
    if (drainedRoutes.draining.some((routeKey) => !current.draining.includes(routeKey))
      || current.served.some((routeKey) => !drainedRoutes.served.includes(routeKey))) {
      throw ownershipLost('targeted agent restart routes of the predecessor changed during drain');
    }
  }
  return active;
}

function assertAcceptedFailedDrain({ acceptedFailedDrain, record, currentRecord, route, routeKey, containerName }) {
  if (!acceptedFailedDrain) return;
  // Acceptance answers one earlier refusal; it never starts a new drain.
  let message = '';
  if (route.draining !== true) {
    message = `targeted agent restart route '${routeKey}' has no refused targeted drain to accept`;
  } else if (text(currentRecord.containerId) !== acceptedFailedDrain.containerId
    || text(record.containerId) !== acceptedFailedDrain.containerId) {
    message = `the accepted container ${acceptedFailedDrain.containerId} is not the registered predecessor of '${containerName}'`;
  }
  if (message) {
    const error = new Error(message);
    error.code = 'TARGETED_DRAIN_INVALID';
    throw error;
  }
}

// Withdraw the route from the active generation by an operator drain (W8,
// D3): the selector stays active and every other route stays served. Returns
// the route as it was before the drain.
function withdrawTargetedRoute({ containerName, routeKey, repoName, shortAgentName, identity, record, acceptedFailedDrain, agentPath, targetedPublication }, {
  loadActive = loadActiveEdgeRoutingGeneration,
  loadAgents = workspaceSvc.loadAgents,
  withApplyLock = withEdgeGenerationApplyLock,
  commitWithdrawal = commitWithdrawalEdgeRoutingGeneration,
} = {}) {
  return withApplyLock((applyLockCapability) => {
    const active = loadActive();
    const route = assertExactRouteOwner(active.generation?.routing?.routes?.[routeKey], {
      containerName,
      repoName,
      shortAgentName,
      routeKey,
    });
    const currentRecord = loadAgents()?.[containerName];
    if (!sameRuntimeIdentity(currentRecord, identity)) {
      throw new Error('targeted agent restart registry identity changed before route withdrawal');
    }
    assertAcceptedFailedDrain({ acceptedFailedDrain, record, currentRecord, route, routeKey, containerName });
    // The stored locator no longer names the directory this restart resolved
    // (the repository moved, for example from its managed copy to a workspace
    // checkout). The edge generation hashes the manifest bytes read from that
    // locator, so no active to active withdrawal can be proven: the caller
    // refreshes the locator under the inactive drain instead.
    if (routeHostPathMoved(route, agentPath)) return null;
    const predecessorRoute = structuredClone(route);
    delete predecessorRoute.draining;
    commitWithdrawal({
      withdraw: [{ containerName, mode: 'drain' }],
      reason: `manual-targeted-restart-drain:${containerName}`,
      applyLockCapability,
      ...(targetedPublication ? { pinManifests: true } : {}),
    });
    return predecessorRoute;
  });
}

/**
 * The policy document with the MCP tool defaults of the restarted route that
 * have no entry yet (an updated repository can add tools), read from the
 * current policy source under the caller's apply lock; `null` when none is
 * missing. The restart publishes it with its successor (DS016).
 */
export function seedRestartedRouteToolPolicy({ routeKey, route }) {
  const document = JSON.parse(fs.readFileSync(resolveEdgeGenerationPaths().policyFile, 'utf8'));
  return seedRouteToolPolicy({ document, routeKey, route, actor: 'ploinky:restart' });
}

// A seed that cannot be computed or published never blocks the reopen: it is
// reported, and the new tools stay denied (fail closed) until a later seed.
function warnUnseededTools(transition, error) {
  console.warn(`[edge] '${transition.routeKey}' restarted without the default MCP policy of its new tools: ${error?.message || error}. `
    + 'Tools without a policy entry stay denied ("Access denied") until a whole ploinky restart or a new enable of the agent seeds them.');
}

function restartToolPolicy(transition, route, seed) {
  try {
    const seeded = seed({ routeKey: transition.routeKey, route, containerName: transition.containerName });
    if (!seeded) return null;
    console.log(`[edge] '${transition.routeKey}' adds the default MCP policy of its new tools to the successor's generation: ${seeded.added.map((entry) => entry.tool).join(', ')}`);
    return seeded.document;
  } catch (error) {
    warnUnseededTools(transition, error);
    return null;
  }
}

// Reopen a withdrawn route with its ready successor active to active (W8,
// D4): the successor is prepared beside the drained predecessor and committed
// through the additive checks in one apply-lock hold. The default policy of
// the successor's new MCP tools is published in the same generation.
function reopenTargetedRoute(transition, buildRoute, result, {
  readRouting = readRoutingConfig,
  loadAgents = workspaceSvc.loadAgents,
  withApplyLock = withEdgeGenerationApplyLock,
  prepareWithdrawn = prepareWithdrawnReplacementEdgeRoutingGeneration,
  commitAdditive = commitAdditiveEdgeRoutingGeneration,
  abortPreparation = abortEdgeRoutingPreparation,
  seedMcpToolPolicy = seedRestartedRouteToolPolicy,
} = {}) {
  return withApplyLock((applyLockCapability) => {
    const routing = readRouting();
    routing.routes = routing.routes || {};
    const drainingRoute = assertExactRouteOwner(routing.routes[transition.routeKey], transition);
    if (drainingRoute.draining !== true) {
      throw new Error('targeted agent restart route changed before successor commit');
    }
    const agents = loadAgents();
    if (!sameRuntimeIdentity(agents?.[transition.containerName], transition.identity)) {
      throw new Error('targeted agent restart registry identity changed before successor commit');
    }
    agents[transition.containerName] = structuredClone(result.registryRecord);
    const route = buildRoute();
    const policy = restartToolPolicy(transition, route, seedMcpToolPolicy);
    const prepare = (seeded) => prepareWithdrawn({
      containerName: transition.containerName,
      agents,
      ...(seeded ? { policy: seeded } : {}),
      reason: `manual-targeted-restart-ready:${transition.containerName}`,
      applyLockCapability,
      ...(transition.targetedPublication ? { targetedPublication: transition.targetedPublication } : {}),
    });
    let prepared;
    try {
      prepared = prepare(policy);
    } catch (error) {
      // Only a refused seed is retried without it.
      if (!policy || error?.code !== 'EDGE_WITHDRAWAL_POLICY_NOT_SUBSET') throw error;
      warnUnseededTools(transition, error);
      prepared = prepare(null);
    }
    routing.routes[transition.routeKey] = route;
    try {
      return commitAdditive(prepared.preparationLease, { routing, agents, applyLockCapability });
    } catch (error) {
      // The drained predecessor stays active; release the preparation so the
      // inactive commit can still take over.
      try { abortPreparation(prepared.preparationLease, { reason: 'manual-targeted-restart-reopen-failed', applyLockCapability }); } catch (_) {}
      throw error;
    }
  });
}

/**
 * Point a route at the agent directory a restart resolved when the stored one
 * names another (the repository moved since the agent was enabled). A restart
 * that recreates the runtime without a targeted drain, as the native sandbox
 * runtimes do, would otherwise have the edge read the vanished stored
 * manifest while it prepares the replacement. The write is the ordinary
 * coordinated routing merge, so the edge generation is recomputed from the new
 * manifest bytes. Returns whether the stored directory was replaced.
 */
export async function refreshRouteAgentPath({
  routeKey: routeKeyInput,
  containerName: containerNameInput,
  agentPath: agentPathInput,
  networkLifecycleCapability,
} = {}, {
  mergeRouting = mergeRoutingConfig,
  readRouting = readRoutingConfig,
} = {}) {
  const routeKey = text(routeKeyInput);
  const containerName = text(containerNameInput);
  const agentPath = text(agentPathInput) ? path.resolve(text(agentPathInput)) : '';
  if (!routeKey || !containerName || !agentPath) return false;
  const route = readRouting().routes?.[routeKey];
  if (!route || text(route.container) !== containerName || !routeHostPathMoved(route, agentPath)) return false;
  await mergeRouting((routing) => {
    const current = routing.routes?.[routeKey];
    if (!current || text(current.container) !== containerName) {
      throw new Error(`restart route '${routeKey}' no longer selects its exact registered owner`);
    }
    routing.routes[routeKey] = { ...current, hostPath: agentPath };
    return routing;
  }, {
    reason: `manual-restart-locator-refresh:${containerName}`,
    networkLifecycleCapability,
  });
  return true;
}

/**
 * Withdraw one agent's external selectors while retaining its exact runtime
 * identity and policy in the active generation. The predecessor can therefore
 * finish authenticated drain work, but the Router admits no new traffic to it.
 * With a `targetedPublication` the withdrawal never falls back to a routing
 * change of the whole workspace: it is refused with the route still served.
 */
export async function prepareTargetedAgentRestart({
  containerName: containerNameInput,
  routeKey: routeKeyInput,
  repoName: repoNameInput,
  shortAgentName: shortAgentNameInput,
  record,
  networkLifecycleCapability,
  acceptedFailedDrain: acceptedFailedDrainInput = null,
  agentPath: agentPathInput = '',
  targetedPublication = null,
} = {}, {
  mergeRouting = mergeRoutingConfig,
  loadActive = loadActiveEdgeRoutingGeneration,
  loadAgents = workspaceSvc.loadAgents,
  withdrawRoute = withdrawTargetedRoute,
} = {}) {
  const containerName = text(containerNameInput);
  const routeKey = text(routeKeyInput);
  const repoName = text(repoNameInput || record?.repoName);
  const shortAgentName = text(shortAgentNameInput || record?.agentName);
  if (!containerName || !routeKey || !repoName || !shortAgentName) {
    throw new Error('targeted agent restart requires its exact container, route, repository, and agent names');
  }
  const identity = exactRuntimeIdentity(record);
  const acceptedFailedDrain = normalizeAcceptedFailedDrain(acceptedFailedDrainInput);
  // The agent directory this restart resolved through the repository source
  // rules (workspace checkout in dev mode, managed copy in prod mode). The
  // route's stored locator is refreshed to it with the drain, so a repository
  // moved since the agent was enabled cannot leave the edge reading a vanished
  // manifest.
  const agentPath = text(agentPathInput) ? path.resolve(text(agentPathInput)) : '';
  let predecessorRoute = null;

  try {
    predecessorRoute = await withdrawRoute({ containerName, routeKey, repoName, shortAgentName, identity, record, acceptedFailedDrain, agentPath, targetedPublication });
  } catch (error) {
    // An invalid acceptance must never fall through to another mutation path.
    if (error?.code === 'TARGETED_DRAIN_INVALID') throw error;
    // Contention is the caller's to retry; a withdrawal that cannot be proven
    // takes the inactive drain below (D7).
    if (edgeWithdrawalRefusalDisposition(error) === 'defer') throw error;
    if (targetedPublication) throw targetedWithdrawalRefusal(error);
    predecessorRoute = null;
  }
  if (!predecessorRoute && targetedPublication) throw targetedWithdrawalRefusal();

  if (!predecessorRoute) await mergeRouting((routing) => {
    const currentRecord = loadAgents()?.[containerName];
    if (!sameRuntimeIdentity(currentRecord, identity)) {
      throw new Error('targeted agent restart registry identity changed before route withdrawal');
    }
    routing.routes = routing.routes || {};
    const route = assertExactRouteOwner(routing.routes[routeKey], {
      containerName,
      repoName,
      shortAgentName,
      routeKey,
    });
    assertAcceptedFailedDrain({ acceptedFailedDrain, record, currentRecord, route, routeKey, containerName });
    predecessorRoute = structuredClone(route);
    delete predecessorRoute.draining;
    routing.routes[routeKey] = { ...route, ...(agentPath ? { hostPath: agentPath } : {}), draining: true };
    return routing;
  }, {
    reason: `manual-targeted-restart-drain:${containerName}`,
    networkLifecycleCapability,
  });

  // This preparation supersedes any earlier transition of the container, even
  // when its own post-drain check refuses it below.
  const transactionToken = Symbol(containerName);
  LIVE_TRANSITIONS.set(containerName, transactionToken);
  let transition;
  let active;
  try {
    active = loadActive();
    transition = {
      containerName,
      routeKey,
      repoName,
      shortAgentName,
      identity,
      predecessorRecord: structuredClone(record),
      predecessorRoute,
      transactionToken,
      ...(targetedPublication ? { targetedPublication } : {}),
      // Diagnostic only: unrelated commits may select newer generations.
      selector: Object.freeze({
        state: active.selector?.state,
        generation: active.selector?.generation,
        activationId: active.selector?.activationId,
        selectorDigest: active.selector?.selectorDigest,
      }),
    };
    assertTransitionCurrent(transition, loadActive);
  } catch (error) {
    if (LIVE_TRANSITIONS.get(containerName) === transactionToken) LIVE_TRANSITIONS.delete(containerName);
    throw error;
  }
  const affectedSelectors = affectedRouteSelectors(active.generation, routeKey);
  const expectedSelectors = JSON.stringify(affectedSelectors);
  const drainedRoutes = containerRouteState(active.generation, containerName);
  const assertSelectorsInactive = (payload) => {
    try {
      if (text(payload?.containerName) !== containerName
        || JSON.stringify(payload?.affectedSelectors) !== expectedSelectors) return false;
      assertTransitionCurrent(transition, loadActive, { affectedSelectors, drainedRoutes });
      return true;
    } catch (_) {
      return false;
    }
  };

  return Object.freeze({
    ...transition,
    targetedRestart: Object.freeze({
      acknowledgement: TARGETED_DRAIN_ACKNOWLEDGEMENT,
      affectedSelectors,
      assertSelectorsInactive,
      ...(acceptedFailedDrain ? { acceptedFailedDrain } : {}),
    }),
  });
}

/** Publish the ready successor's physical locator and reopen its route. */
export async function commitTargetedAgentRestart({
  transition,
  result,
  agentPath,
  alias = '',
  networkLifecycleCapability,
} = {}, {
  mergeRouting: mergeRoutingDependency = mergeRoutingConfig,
  mergeRoute = mergeRuntimeRoute,
  loadActive = loadActiveEdgeRoutingGeneration,
  loadAgents = workspaceSvc.loadAgents,
  saveAgents = workspaceSvc.saveAgents,
  retireCandidate = retireRuntimeCandidate,
  retireEntriesAfterApply = retireSameTupleAfterApply,
  reportRetirementFailure = (error) => console.warn(`[edge] published targeted restart candidate receipt could not be retired: ${error?.message || error}`),
  reopenRoute = reopenTargetedRoute,
  inspectActive = loadActiveEdgeRoutingGeneration,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  seedMcpToolPolicy = seedRestartedRouteToolPolicy,
  // Only inside the inactive merge below, under its apply lock: the next
  // apply validates and publishes the staged source.
  stageMcpToolPolicy = (document) => new FileSystemPolicyStateStore({
    file: () => resolveEdgeGenerationPaths().policyFile,
    coordinate: false,
  }).write(document),
} = {}) {
  if (!transition || !result?.containerName || !result?.registryRecord) {
    throw new Error('targeted agent restart commit requires its transition and exact ready runtime');
  }
  if (text(result.containerName) !== transition.containerName
    || !sameRuntimeIdentity(result.registryRecord, transition.identity)) {
    throw new Error('targeted agent restart successor does not preserve the coordinated runtime identity');
  }
  assertTransitionCurrent(transition, loadActive);

  const restoredRoute = () => {
    const restored = mergeRoute({
      ...transition.predecessorRoute,
      draining: false,
    }, {
      container: transition.containerName,
      hostPath: agentPath,
      repo: transition.repoName,
      agent: transition.shortAgentName,
      ...(alias ? { alias } : {}),
    }, { hostPort: result.hostPort || 0 });
    delete restored.draining;
    delete restored.hardwareAvailability;
    return restored;
  };
  // A failed reopen attempt may still have selected the successor (a refusal
  // raised after the selector write). Read-only; an unreadable generation is
  // not a publication.
  const publishedBySelectedGeneration = () => {
    try {
      const active = inspectActive();
      const route = active?.generation?.routing?.routes?.[transition.routeKey];
      const record = active?.generation?.agents?.[transition.containerName];
      return Boolean(route) && route.draining !== true
        && text(route.container) === transition.containerName
        && text(route.repo) === transition.repoName
        && text(route.agent) === transition.shortAgentName
        && (route.hostPort || 0) === (result.hostPort || 0)
        && sameRuntimeIdentity(record, transition.identity)
        && Boolean(text(result.registryRecord.containerId))
        && text(record.containerId) === text(result.registryRecord.containerId);
    } catch (_) {
      return false;
    }
  };
  // Reopen the withdrawn route active to active, retrying short contention;
  // only a reopen that cannot be proven takes the inactive merge below (D7).
  const mergeRouting = async (mutator, options) => {
    let lastError = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await reopenRoute(transition, restoredRoute, result, { seedMcpToolPolicy });
      } catch (error) {
        if (TERMINAL_TRANSITION_CODES.has(error?.code)) throw error;
        lastError = error;
      }
      if (publishedBySelectedGeneration()) return null;
      if (!REOPEN_RETRY_CODES.has(lastError?.code) || attempt >= REOPEN_RETRY_DELAYS_MS.length) break;
      await sleep(REOPEN_RETRY_DELAYS_MS[attempt]);
    }
    if (edgeWithdrawalRefusalDisposition(lastError) === 'defer') throw lastError;
    if (transition.targetedPublication) throw withdrawnTargetFailure(lastError, transition.containerName);
    return mergeRoutingDependency(mutator, options);
  };

  await mergeRouting((routing) => {
    routing.routes = routing.routes || {};
    const drainingRoute = assertExactRouteOwner(routing.routes[transition.routeKey], transition);
    if (drainingRoute.draining !== true) {
      throw new Error('targeted agent restart route changed before successor commit');
    }
    const agents = loadAgents();
    if (!sameRuntimeIdentity(agents?.[transition.containerName], transition.identity)) {
      throw new Error('targeted agent restart registry identity changed before successor commit');
    }
    agents[transition.containerName] = structuredClone(result.registryRecord);
    saveAgents(agents, { coordinate: false });

    const restored = mergeRoute({
      ...transition.predecessorRoute,
      draining: false,
    }, {
      container: transition.containerName,
      hostPath: agentPath,
      repo: transition.repoName,
      agent: transition.shortAgentName,
      ...(alias ? { alias } : {}),
    }, { hostPort: result.hostPort || 0 });
    delete restored.draining;
    delete restored.hardwareAvailability;
    routing.routes[transition.routeKey] = restored;
    const policy = restartToolPolicy(transition, restored, seedMcpToolPolicy);
    if (policy) {
      try {
        stageMcpToolPolicy(policy);
      } catch (error) {
        warnUnseededTools(transition, error);
      }
    }
    return routing;
  }, {
    reason: `manual-targeted-restart-ready:${transition.containerName}`,
    networkLifecycleCapability,
  });

  const active = loadActive();
  const committedRoute = active.generation?.routing?.routes?.[transition.routeKey];
  assertExactRouteOwner(committedRoute, transition);
  if (committedRoute.draining === true
    || !sameRuntimeIdentity(active.generation?.agents?.[transition.containerName], transition.identity)
    || text(active.generation?.agents?.[transition.containerName]?.containerId)
      !== text(result.registryRecord.containerId)) {
    throw new Error('targeted agent restart successor was not published exactly');
  }
  // Published exactly: a replay of this transition is refused as superseded.
  releaseTransition(transition);
  // D2S.13 site T: the successor is applied and verified exactly. Retire the entries of the published tuple under a
  // fresh apply lock; failure keeps them, is logged, and does not undo the publication.
  await retireEntriesAfterApply({
    site: 'targeted-restart',
    networkLifecycleCapability,
    published: [{
      routeKey: transition.routeKey,
      key: transition.containerName,
      instanceId: text(result.registryRecord.instanceId),
      enableGeneration: text(result.registryRecord.enableGeneration),
    }],
  });
  if (result.durableCandidate) {
    try {
      retireCandidate(result.durableCandidate);
    } catch (error) {
      // Publication already succeeded; reporting must not trigger successor cleanup.
      try { reportRetirementFailure(error); } catch (_) {}
    }
  }
  return active;
}

export function cleanupFailedTargetedAgentRestart(result, error, {
  cleanupCandidate = cleanupExactAgentRuntimeCandidate,
} = {}) {
  if (!result || result.exactCleanupPerformed === true || result.createdByThisLaunch === false) return false;
  if (!result.containerName || !result.containerId || !result.registryRecord || !result.cleanupReceipt) return false;
  try {
    cleanupCandidate(result);
    result.exactCleanupPerformed = true;
    return true;
  } catch (cleanupError) {
    if (error && typeof error === 'object') {
      error.message = `${error.message || error}; exact targeted-restart cleanup: ${cleanupError?.message || cleanupError}`;
    }
    return false;
  }
}

export const _test = Object.freeze({
  affectedRouteSelectors,
  assertTransitionCurrent,
  reopenTargetedRoute,
  sameRuntimeIdentity,
});
