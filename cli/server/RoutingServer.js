import http from 'http';
import { installCdnResponseHook, markCdnKeep } from './cdn/cdnResponseHook.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'node:child_process';

import { handleWebChat } from './handlers/webchat/index.js';
import { handleStatus, streamWorkspaceMetrics } from './handlers/status.js';
import { canaryStatus, observeCanarySnapshot } from './canary/routerSignals.js';
import { readPublicCanaryUserId } from './routerHandlers.js';
import { workspaceMetricsMonitor } from './workspaceMetrics.js';
import { hardwareAvailabilityLatcher } from './hardwareAvailabilityLatcher.mjs';
import { executeWorkspaceLogOperation } from './workspaceLogFiles.js';
import { handleBlobs, handleWorkspaceUpload } from './handlers/blobs.js';
import { handleWebtty } from './handlers/webtty.js';
import { isCodingChatPage } from './webtty/codingChatRoute.mjs';
import * as staticSrv from './static/index.js';
import { resolveBrowserEntryPath } from './browserEntryPath.js';

// Authentication and routing
import {
    ensureAuthenticated,
    ensureHttpRouteAccess,
    buildIdentityHeaders,
    handleAuthRoutes,
    handleMarketplaceRoutes,
    handleUserAdminRoutes,
    resolveRouteDefaultHttpAccess,
} from './authHandlers/index.js';
import { authService } from './authHandlers/shared.js';
import { discardPersistedSessions } from './auth/sessionPersistence.js';
import {
    buildHttpRouteAuthInfoHeader,
    buildHttpRouteRateSourceHeader,
    buildTrustedForwardingHeaders,
    loadApiRoutes,
    handleRouterMcp,
} from './routerHandlers.js';
import { createCapturingRes, handleAgentRootUpgrade } from './wsAgentRootProxy.js';
import {
    commitRouteGeneration,
    commitRoutePlan,
    setActiveSnapshotObserver,
    httpAccessForEdgeRoutePlan,
    isActiveAgentRootPlan,
    isAgentRootPlan,
    normalizeExactHost,
    resolveEdgeRoutePlan,
} from './edgeRoutePlan.js';
import { dispatchAgentStartupAfterRouterSurfaces } from './agentStartupDispatch.js';
import {
    inspectNoWaitAgentPublication,
    resolveNoWaitAgentStartupState,
} from './noWaitAgentStartupState.js';
import {
    authorizePrivateRoutePlan,
    handlePrivateCacheRequest,
    mintTurnCredentials,
    readPrivateRequestBody,
    sendPrivateError,
    sendRuntimeRouterOrigins,
} from './privateRouter.js';
import { createListenerInterfaceClassifier } from './listenerInterfaceClassifier.js';
import { ROUTER_GENERATION_SOURCE_FORMAT } from '../utils/runtime/routerGenerationReadiness.mjs';
import {
    classifyPrivateListenerRequest,
    createPrivateListenerSet,
} from './privateListenerSet.js';
import {
    AUTHORITY_ATTESTATION_HEADER,
    createRouterAuthorityAttestationRegistry,
    handleRouterAuthorityAttestationRequest,
    recordRouterAuthorityObservation,
} from './routerAuthorityAttestationRegistry.js';
import { verifyBrowserMutationRequest } from './browserMutationSecurity.js';
import { dispatchAgentRootHttp, dispatchCanaryAgentOpenAi, executeHttpPlan } from './proxy/executeHttpPlan.js';
import { executeWebSocketPlan } from './proxy/executeWebSocketPlan.js';
import { RuntimeRelayManager } from './runtimeRelay/RuntimeRelayManager.js';
import { RelayRequestMinter } from './runtimeRelay/relayRequestMinter.js';
import {
    requireAdminControlRequest,
} from './adminControlSecurity.js';

// Logging
import { appendLog, logBootEvent, logMemoryUsage } from './utils/logger.js';
import { isRouteMount } from './utils/routeMounts.js';

// New modular components
import {
    agentSessionStore,
    delegatedTaskStatusHeaders,
    handleDelegatedAgentTaskCancel,
    handleAgentMcpRequest,
    readAuthenticatedAgentTask,
    verifyDelegatedAgentTaskStatusCall,
} from './mcp-proxy/index.js';
import { initializeTTYFactories, createServiceConfig } from './utils/ttyFactories.js';
import { setupProcessLifecycle } from './utils/processLifecycle.js';
import { policy } from './policy/index.js';
import { createManifestRouteProvider } from './policy/HttpRouteProviders.js';
import { hasInternalAgentSegment } from './internalAgentPath.js';
import { serveOrdinaryRead } from './ordinaryReadRecovery.mjs';
import {
    USER_IDENTITY_KEY_PATH,
    handleUserIdentityKeyRoute,
} from './userIdentityKeyRoute.js';
import {
    OPENAI_AGENT_DISCOVERY_PATH,
    handleOpenAiAgentDiscoveryRoute,
} from './openAiAgentDiscovery.js';
import {
    isDelegatedAgentOpenAiCall,
    handleDelegatedAgentOpenAiCall,
} from './agentOpenAiDelegation.js';
import { PLOINKY_DIR, PLOINKY_WORKSPACE_ROOT } from '../utils/config.js';
import { deriveAgentRequestSecret } from '../utils/security/masterKey.js';
import { createCloudflaredRouterIntegration } from '../../ploinky-box/cloudflared/index.mjs';
import { requestAgentCard, selectAgentCardCandidates } from './agentCardFanout.js';
import { isInsideBox } from '../../ploinky-box/lib/boxMarker.mjs';
import { WebttySessionManager } from './webtty/sessionManager.mjs';
import { WebttyHomeProfileProvider } from './webtty/homeProfileProvider.mjs';
import { captureEdgeRoutingLease } from '../sandbox/edgeGeneration.js';
import { onAuthenticatedRequestDecision } from './auth/authenticatedRequestEvents.mjs';
import { buildAgentWorkerEnvironment } from './webtty/agentWorkerEnvironment.mjs';
import { releaseServicePortVariable } from './servicePortVariable.js';
import {
    probeNestedPodmanRuntime,
    resolveWebttyProviderLocality,
} from './webtty/providerLocality.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MCP_BROWSER_CLIENT_PATH = path.resolve(__dirname, '../../Agent/client/MCPBrowserClient.js');
const port = 8080;
const privatePort = 8081;
setActiveSnapshotObserver(observeCanarySnapshot);
const runtimeRelayManager = new RuntimeRelayManager({
    minter: new RelayRequestMinter({ resolveAgentSecret: deriveAgentRequestSecret }),
});
const detailedHealthSocket = process.env.PLOINKY_ROUTER_HEALTH_SOCKET
    || path.join(PLOINKY_DIR, 'run', 'router-health.sock');
const insideBox = isInsideBox();
const interfaceClassifier = createListenerInterfaceClassifier({
    managedGatewayDiscovery: !insideBox,
});
const routerAuthorityAttestationRegistry = createRouterAuthorityAttestationRegistry();

if (Object.prototype.hasOwnProperty.call(process.env, 'PORT') && process.env.PORT !== String(port)) {
    throw new Error('the managed Router requires PORT to be exactly 8080 when set; --port selects only the outer loopback host port');
}
// Validated; the Router listens on the constant above. Agent enables, restarts
// and reinstalls run in this process and its workers, so PORT must not remain.
releaseServicePortVariable();

// Initialize TTY factories
const { getWebchatFactory } = await initializeTTYFactories();

// Create service configuration
const config = createServiceConfig(getWebchatFactory);

// Safe console write that catches EPIPE/EIO errors
function safeLog(...args) {
    try {
        console.log(...args);
    } catch (_) {
        // Ignore write errors - stdout may be broken
    }
}

if (!global.processKill) {
    global.processKill = function (pid, signal) {
        if (pid === 0 || pid === process.pid || pid === (-process.pid)) {
            try { console.error("Cannot kill process 0 or self"); } catch (_) {}
            return;
        }
        safeLog(`Killing process ${pid} with signal ${signal}`);
        process.kill(pid, signal);
    }
}
// Global state for all services
const globalState = {
    webchat: { sessions: new Map(), runtimes: new Map() },
    webtty: { sessions: new Map() },
    status: { sessions: new Map() }
};
const webttyProviderLocality = resolveWebttyProviderLocality({
    boxProviderAvailable: true,
    isPloinkyBoxRuntime: insideBox,
    probeRuntime: () => probeNestedPodmanRuntime({
        execFileSync,
        environment: buildAgentWorkerEnvironment(),
    }),
});
const webttySessionManager = new WebttySessionManager({
    workspaceRoot: PLOINKY_WORKSPACE_ROOT,
    agentProviderAvailable: webttyProviderLocality.agentAvailable,
    // Optional agent-nominated HOME profiles resolve over the existing private
    // agent-port relay; no listener, port or credential is added.
    homeProfiles: new WebttyHomeProfileProvider({
        workspaceRoot: PLOINKY_WORKSPACE_ROOT,
        relayManager: runtimeRelayManager,
    }),
    capturePlan: () => {
        const lease = captureEdgeRoutingLease();
        return { snapshot: lease.snapshot, lease };
    },
    audit: (event, value) => appendLog(event, value),
});
const webttyRecovery = await webttySessionManager.initialize();
const stopObservingAuthenticatedRequests = onAuthenticatedRequestDecision(
    decision => webttySessionManager.observeAuthenticatedRequest(decision),
);
appendLog('webtty_provider_locality', {
    surfaceAvailable: webttySessionManager.availability().ok,
    agentAvailable: webttySessionManager.providerAvailability().agentAvailable,
    locality: webttyProviderLocality.agentReason,
    recovery: webttyRecovery.ok === true ? 'ready' : 'unproven',
});
globalState.webtty.sessions = webttySessionManager.sessions;

/**
 * Serve MCP Browser Client
 */
function serveMcpBrowserClient(req, res) {
    if (req.destroyed || res.destroyed) return;
    let stats;
    try {
        stats = fs.statSync(MCP_BROWSER_CLIENT_PATH);
        if (!stats.isFile()) throw new Error('not a file');
    } catch (err) {
        appendLog('mcp_client_missing', { error: err?.message || String(err) });
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
    }

    appendLog('mcp_client_request', { method: req.method });
    markCdnKeep(res);
    res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Content-Length': stats.size,
        'Cache-Control': 'public, max-age=300'
    });

    if (req.method === 'HEAD') {
        res.end();
        return;
    }

    const stream = fs.createReadStream(MCP_BROWSER_CLIENT_PATH);
    const cleanup = () => stream.destroy();
    res.once('close', cleanup);
    stream.once('close', () => res.removeListener('close', cleanup));
    stream.on('error', err => {
        stream.destroy();
        appendLog('mcp_client_stream_error', { error: err?.message || String(err) });
        if (res.destroyed) return;
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
        }
        res.end('Internal Server Error');
    });
    stream.pipe(res);
}

function sendJsonResponse(res, statusCode, body, extraHeaders = {}) {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Content-Length': data.length,
        ...extraHeaders
    });
    res.end(data);
}

function decodePathSegment(value) {
    try {
        return decodeURIComponent(value || '');
    } catch (_) {
        return '';
    }
}

function extractAgentName(pathname, routes = loadApiRoutes()) {
    const parts = String(pathname || '').split('/').filter(Boolean);
    if (!parts.length) return null;
    const agentName = decodePathSegment(parts[0]).trim();
    if (!agentName || !routes?.[agentName]) return null;
    return agentName;
}

function isRouterOwnedPath(pathname) {
    return pathname === '/agent-card'
        || pathname === '/agent-card/'
        || pathname === '/mcp'
        || pathname === '/mcp/'
        || pathname.startsWith('/auth/')
        || pathname.startsWith('/api/agents/')
        || pathname === '/api/marketplace'
        || pathname.startsWith('/api/marketplace/')
        || pathname.startsWith('/api/router/')
        // Internal, non-policy-routable router-owned routes (DS016).
        || pathname === '/policy/command'
        || pathname === '/metrics'
        || pathname === '/health/internal'
        || pathname === '/admin'
        || pathname.startsWith('/admin/')
        || pathname === '/__agent'
        || pathname.startsWith('/__agent/')
        || isRouteMount(pathname, '/webchat')
        || isRouteMount(pathname, '/webtty')
        || isRouteMount(pathname, '/status')
        || pathname === '/upload'
        || isRouteMount(pathname, '/blobs')
        || isRouteMount(pathname, '/web-libs')
        || pathname === '/workspace-files'
        || pathname.startsWith('/workspace-files/');
}

function buildAgentProxyPath(agentName, parsedUrl) {
    const pathname = parsedUrl?.pathname || '/';
    const prefix = `/${encodeURIComponent(agentName)}`;
    let upstreamPath = pathname;
    if (pathname === `/${agentName}` || pathname === prefix) {
        upstreamPath = '/';
    } else if (pathname.startsWith(`/${agentName}/`)) {
        upstreamPath = pathname.slice(agentName.length + 1) || '/';
    } else if (pathname.startsWith(`${prefix}/`)) {
        upstreamPath = pathname.slice(prefix.length) || '/';
    }
    return `${upstreamPath || '/'}${parsedUrl?.search || ''}`;
}

function hasDelegatedAgentAssertion(req) {
    // Agent-to-agent calls carry an Agent Assertion as `Authorization: Bearer`.
    // Browser callers use session cookies, so a bearer at /<agent>/mcp signals an
    // a2a attempt; the MCP proxy verifies the assertion before anything runs.
    const raw = req?.headers?.authorization ?? req?.headers?.Authorization;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' && value.toLowerCase().startsWith('bearer ');
}

function pathOnly(pathWithQuery = '') {
    const value = String(pathWithQuery || '');
    const index = value.indexOf('?');
    return index >= 0 ? value.slice(0, index) : value;
}

function isAgentTaskStatusProxyPath(agentProxyPath) {
    const value = pathOnly(agentProxyPath);
    return value === '/task' || value === '/getTaskStatus';
}

function isAgentTaskCancelProxyPath(agentProxyPath) {
    return pathOnly(agentProxyPath) === '/task/cancel';
}

function getStaticRouteName(routes, snapshot) {
    const staticAgent = typeof snapshot?.routing?.static?.agent === 'string'
        ? snapshot.routing.static.agent.trim()
        : '';
    if (!staticAgent) return null;
    const shortName = staticAgent.includes('/') ? staticAgent.split('/').pop() : staticAgent;
    if (routes[staticAgent]) return staticAgent;
    if (routes[shortName]) return shortName;
    for (const [routeName, route] of Object.entries(routes || {})) {
        const routeRef = route?.repo && route?.agent ? `${route.repo}/${route.agent}` : '';
        if (routeRef === staticAgent) return routeName;
    }
    return null;
}

async function handleRoutedAggregateAgentCard(req, res, routePlan) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET') {
        sendJsonResponse(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
        return;
    }
    if (!routePlan?.lease?.commit?.()) {
        sendJsonResponse(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
        return;
    }
    const candidates = selectAgentCardCandidates(routePlan, req);
    const results = await Promise.all(candidates.map(async ({ agentName, selection }) => {
        try {
            for (let attempt = 0; ; attempt++) {
                let changed = false;
                const result = await requestAgentCard(selection.route, agentName, req.headers, {
                    selection,
                    beforeDial: () => {
                        if (!routePlan.lease.commit()) return false;
                        changed = !selection.isCurrent();
                        return !changed;
                    },
                });
                if (!changed || attempt) return result;
                selection = selectAgentCardCandidates(routePlan, req).find(candidate => candidate.agentName === agentName)?.selection;
                if (!selection) return result;
            }
        } catch (error) {
            return { ok: false, error: { name: agentName, error: error.message } };
        }
    }));
    const agents = [];
    const errors = [];
    if (results.some((result) => result?.generationChanged)) {
        sendJsonResponse(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
        return;
    }
    for (const result of results) {
        if (result.ok) {
            agents.push(result.agent);
        } else {
            errors.push(result.error);
        }
    }
    sendJsonResponse(res, 200, { agents, errors });
}

/**
 * Main request processor
 */
async function processRequest(req, res) {
    const exactHost = normalizeExactHost(req.headers.host);
    if (!exactHost || !String(req.url || '').startsWith('/')) {
        sendJsonResponse(res, 400, { error: 'malformed_request_target_or_host' }, { 'Cache-Control': 'no-store' });
        return;
    }
    let requestedUrl;
    try {
        requestedUrl = new URL(req.url || '/', `http://${exactHost === '::1' ? '[::1]' : exactHost}`);
    } catch (_) {
        sendJsonResponse(res, 400, { error: 'malformed_request_target_or_host' }, { 'Cache-Control': 'no-store' });
        return;
    }
    const rawInterfaceClass = interfaceClassifier.classify(req.socket?.localAddress);
    const listener = rawInterfaceClass === 'managed'
        ? 'managed'
        : 'public';
    req.ploinkyListenerClass = listener;
    const authorityObservationGeneration = (req.method || 'GET').toUpperCase() === 'GET'
        && requestedUrl.pathname === '/health'
        ? routerAuthorityAttestationRegistry.registeredGeneration(
            req.headers[AUTHORITY_ATTESTATION_HEADER],
        ) || ''
        : '';
    const routePlan = resolveEdgeRoutePlan({
        req,
        parsedUrl: requestedUrl,
        listener,
        authorityObservationGeneration,
    });
    const controlMiss = !routePlan.ok
        && routePlan.code === 'ROUTE_NOT_FOUND'
        && routePlan.hostSelection?.kind === 'control';
    recordRouterAuthorityObservation(routerAuthorityAttestationRegistry, {
        req,
        normalizedHost: exactHost,
        effectiveListener: listener,
        rawInterfaceClass,
        routePlan,
        controlMiss,
    });
    const serveRead = () => serveOrdinaryRead({
        req, res, listener, requestedUrl, initial: routePlan, dispatch: dispatchPlannedRequest, deny: sendJsonResponse,
    });
    if (!routePlan.ok && !controlMiss) {
        if (routePlan.selectorUnverified && await serveRead()) return;
        const proofHeaders = routePlan.code === 'HOST_SELECTOR_INACTIVE' && routePlan.lease?.id
            ? { 'X-Ploinky-Edge-Generation': routePlan.lease.id }
            : {};
        sendJsonResponse(
            res,
            routePlan.status || 404,
            { error: routePlan.code || 'route_denied' },
            { 'Cache-Control': 'no-store', ...proofHeaders, ...(routePlan.retryAfterSeconds ? { 'Retry-After': String(routePlan.retryAfterSeconds) } : {}) },
        );
        return;
    }
    if (requestedUrl.pathname === '/api/router/canary/status' && routePlan.hostSelection?.kind === 'control') {
        res.setHeader('Cache-Control', 'no-store');
        if (!['localhost', '127.0.0.1', '::1', 'router.localhost'].includes(exactHost)) {
            sendJsonResponse(res, 403, { error: 'loopback_control_host_required' });
            return;
        }
        const auth = await ensureAuthenticated(req, res, requestedUrl, { routePlan });
        if (!auth.ok || !requireAdminControlRequest(req, res)) return;
        if (req.authMode !== 'local' || req.authChannel !== 'cli') {
            sendJsonResponse(res, 403, { error: 'local_cli_session_required' });
            return;
        }
        if (req.method !== 'GET') {
            sendJsonResponse(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
            return;
        }
        if (!commitRouteGeneration(routePlan)) {
            sendJsonResponse(res, 503, { error: 'edge_generation_changed' });
            return;
        }
        sendJsonResponse(res, 200, canaryStatus(routePlan.lease.snapshot.routing.routes));
        return;
    }
    if (routePlan.kind === 'mount-redirect') {
        if (!commitRoutePlan(routePlan)) {
            sendJsonResponse(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
            return;
        }
        res.writeHead(302, { Location: routePlan.location, 'Cache-Control': 'no-store', 'Content-Length': 0 });
        res.end();
        return;
    }
    if (['agent-root', 'agent-port'].includes(routePlan.kind) && await serveRead()) return;
    return dispatchPlannedRequest(req, res, requestedUrl, routePlan);
}

async function dispatchPlannedRequest(req, res, requestedUrl, routePlan, readGuard) {
    const parsedUrl = routePlan.ok && routePlan.parsedUrl ? routePlan.parsedUrl : requestedUrl;
    const pathname = routePlan.ok && routePlan.canonicalPath ? routePlan.canonicalPath : requestedUrl.pathname || '/';
    const routedAggregateAgentCard = pathname === '/agent-card' || pathname === '/agent-card/';
    const apiRoutes = routePlan.snapshot?.routing?.routes || routePlan.lease?.snapshot?.routing?.routes || {};
    const agentName = isAgentRootPlan(routePlan) ? routePlan.routeKey : null;
    const route = agentName ? routePlan.route : null;
    const agentProxyPath = agentName ? routePlan.upstreamPath : '';
    const isAgentMcpRoute = Boolean(agentName && (agentProxyPath === '/mcp' || agentProxyPath.startsWith('/mcp?') || agentProxyPath.startsWith('/mcp/')));
    // Path-exact delegated agent OpenAI bypass: ONLY POST /<routeKey>/v1/chat/completions
    // with an Agent Assertion. No other agent-prefixed HTTP path uses this bypass.
    const isDelegatedAgentOpenAi = isDelegatedAgentOpenAiCall({
        agentName,
        method: req.method,
        agentProxyPath,
        req,
    });
    const httpRouteAccess = routePlan.ok && (agentName && !isAgentMcpRoute
        || routePlan.kind === 'agent-port')
        ? httpAccessForEdgeRoutePlan(routePlan)
        : null;
    const isDelegatedAgentTaskStatusRoute = Boolean(
        agentName
        && !isAgentMcpRoute
        && isAgentTaskStatusProxyPath(agentProxyPath)
        && hasDelegatedAgentAssertion(req)
    );
    const isDelegatedAgentTaskCancelRoute = Boolean(
        agentName
        && req.method === 'POST'
        && !isAgentMcpRoute
        && isAgentTaskCancelProxyPath(agentProxyPath)
        && hasDelegatedAgentAssertion(req)
    );
    appendLog('http_request', { method: req.method, path: pathname });

    // MCP Browser Client
    if (pathname === '/MCPBrowserClient.js') {
        serveMcpBrowserClient(req, res);
        return;
    }

    if (isRouteMount(pathname, '/web-libs')) {
        return staticSrv.serveWebLibRequest(req, res);
    }

    // DS016: any `__agent` segment is a router-owned agent control-plane path
    // (e.g. the share authorizer). The router reaches those itself over a direct
    // loopback call carrying a minted Router Request — the PUBLIC listener never
    // serves them. Refuse here before passthrough handling can forward one to an
    // agent. Generic 404 so the reply
    // does not confirm the internal route exists.
    if (hasInternalAgentSegment(pathname)) {
        sendJsonResponse(res, 404, { error: 'not_found' });
        return;
    }

    // Authentication routes
    if (pathname.startsWith('/auth/')) {
        const handled = await handleAuthRoutes(req, res, parsedUrl, { routePlan });
        if (handled) return;
    }

    if (pathname.startsWith('/api/agents/')) {
        const handled = await handleUserAdminRoutes(req, res, parsedUrl, { routePlan });
        if (handled) return;
    }

    if (pathname === '/api/marketplace' || pathname.startsWith('/api/marketplace/')) {
        const handled = await handleMarketplaceRoutes(req, res, parsedUrl, { routePlan });
        if (handled) return;
    }

    // Single administrative endpoint for router access-control policy (DS016).
    // Authenticated + never policy-routable; handles its own authorization.
    if (pathname === '/policy/command') {
        const handled = await policy.commandInvoker.handle(req, res, { routePlan });
        if (handled) return;
    }

    // Router-owned, agent-authenticated discovery of enabled OpenAI-style chat
    // backends for an OpenAI-compatible gateway consumer. Dispatched here
    // (before the session-auth gate) because it authenticates an HTTP Agent
    // Assertion itself, not a browser session: a session is neither sufficient
    // nor required.
    if (pathname === OPENAI_AGENT_DISCOVERY_PATH) {
        const handled = handleOpenAiAgentDiscoveryRoute(req, res, parsedUrl, { snapshot: routePlan.lease?.snapshot });
        if (handled) return;
    }

    // Same-route startup handling is deliberately placed after Router-owned
    // surface precedence, but before the general agent auth/dispatch chain.
    // Its snapshot-only classifier performs no lifecycle I/O; the dispatcher
    // authorizes the captured route and commits its lease before invoking the
    // exact generation-bound observer, then commits the lease again before a
    // lifecycle-derived response is written. Active probes also commit before
    // reporting ready and never reach static-file or upstream dispatch.
    const startupHandled = await dispatchAgentStartupAfterRouterSurfaces({
        req,
        res,
        parsedUrl,
        routePlan,
        ensureRouteAccess: ensureHttpRouteAccess,
        inspectPublication: inspectNoWaitAgentPublication,
        resolveStartupState: resolveNoWaitAgentStartupState,
        commitPlan: commitRoutePlan,
    });
    if (startupHandled) return;

    let ordinaryTaskHeaders;
    if (routedAggregateAgentCard) {
        // Public aggregate route
    } else if (pathname === '/mcp' || pathname === '/mcp/') {
        const authResult = await ensureAuthenticated(req, res, parsedUrl, { routePlan });
        if (!authResult.ok) return;
    } else if (agentName && isAgentMcpRoute && hasDelegatedAgentAssertion(req)) {
        // Agent-to-agent MCP: the MCP proxy verifies the Agent Assertion.
    } else if (isDelegatedAgentTaskCancelRoute) {
        await handleDelegatedAgentTaskCancel({
            req,
            res,
            route,
            agentName,
            routePlan,
            beforeDial: () => commitRoutePlan(routePlan),
        });
        return;
    } else if (isDelegatedAgentTaskStatusRoute) {
        // Agent-to-agent async task polling: verify the source assertion, then
        // replace it with a target-scoped Router Request for AgentServer.
        const statusPath = pathOnly(agentProxyPath);
        const taskId = parsedUrl.searchParams.get('taskId');
        try {
            req.delegatedAgentVerified = verifyDelegatedAgentTaskStatusCall({
                req,
                agentName,
                taskId,
                path: statusPath,
            });
            if (!route.canary) {
                ordinaryTaskHeaders = delegatedTaskStatusHeaders({
                    req, agentName, taskId, path: statusPath, snapshot: routePlan.snapshot,
                    selection: { route, targetRecord: routePlan.snapshot.agents?.[route.container] },
                });
            }
        } catch (error) {
            sendJsonResponse(res, 401, {
                error: 'delegated_task_status_rejected',
                reason: error?.message || 'delegated task status verification failed',
            });
            return;
        }
    } else if (agentName && isAgentMcpRoute) {
        // Browser MCP keeps the existing surface auth (static fallback included).
        const authResult = await ensureAuthenticated(req, res, parsedUrl, { routePlan });
        if (!authResult.ok) return;
    } else if (isDelegatedAgentOpenAi) {
        // Agent-to-agent OpenAI call: the delegation handler verifies the HTTP
        // Agent Assertion against the buffered body and mints a router-request
        // token. Skip browser/session auth for this path-exact bypass only.
    } else if (httpRouteAccess) {
        // One authorization path for transparent agent routes and agent-port relays.
        readGuard?.beforeAuthorization();
        const accessResult = await ensureHttpRouteAccess(req, res, parsedUrl, httpRouteAccess, { routePlan });
        if (!accessResult.ok) return;
        if (routePlan.route?.canary && httpRouteAccess.access === 'public') req.canaryPublicUserId = readPublicCanaryUserId(req);
    } else {
        const authResult = await ensureAuthenticated(req, res, parsedUrl, { routePlan });
        if (!authResult.ok) return;
    }

    if (
        agentName
        && !isDelegatedAgentTaskStatusRoute
        && isAgentTaskStatusProxyPath(agentProxyPath)
    ) {
        if ((req.method || 'GET').toUpperCase() !== 'GET') {
            sendJsonResponse(res, 405, { error: 'method_not_allowed' }, {
                'Allow': 'GET',
                'Cache-Control': 'no-store',
            });
            return;
        }
        const taskId = parsedUrl.searchParams.get('taskId');
        if (!taskId) {
            sendJsonResponse(res, 400, { error: 'missing taskId' }, { 'Cache-Control': 'no-store' });
            return;
        }
        if (!commitRoutePlan(routePlan)) {
            sendJsonResponse(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
            return;
        }
        try {
            const task = await readAuthenticatedAgentTask({
                req,
                route,
                agentName,
                taskId,
                routePlan,
                beforeDial: () => commitRoutePlan(routePlan),
            });
            sendJsonResponse(res, 200, { task }, { 'Cache-Control': 'no-store' });
        } catch (error) {
            sendJsonResponse(
                res,
                Number.isInteger(error?.status) ? error.status : 502,
                { error: error?.message || 'task_status_failed' },
                { 'Cache-Control': 'no-store' },
            );
        }
        return;
    }

    // The TCP health summary is a local control surface: authenticate first and
    // require a real administrator session. Supervisors use the detailed Unix
    // socket below, so readiness never depends on an anonymous TCP exception.
    if (pathname === '/health') {
        if (!requireAdminControlRequest(req, res)) return;
        if ((req.method || 'GET').toUpperCase() !== 'GET') {
            sendJsonResponse(res, 405, { error: 'method_not_allowed' }, {
                'Allow': 'GET',
                'Cache-Control': 'no-store',
            });
            return;
        }
        sendJsonResponse(res, 200, { status: 'healthy' }, { 'Cache-Control': 'no-store' });
        return;
    }

    if (isRouteMount(pathname, '/webtty') || isCodingChatPage(parsedUrl)) {
        await handleWebtty(req, res, parsedUrl, {
            manager: webttySessionManager,
            routePlan,
        });
        return;
    }

    const method = String(req.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)
        && (req.authMode === 'local' || req.authMode === 'sso')
        && req.authChannel !== 'cli') {
        const mutationProof = verifyBrowserMutationRequest(req, {
            routePlan,
            authContext: req.edgeAuthContext,
            sessionId: req.sessionId,
        });
        if (!mutationProof.ok) {
            sendJsonResponse(res, 403, {
                error: String(mutationProof.code || 'BROWSER_MUTATION_DENIED').toLowerCase(),
            }, { 'Cache-Control': 'no-store' });
            return;
        }
        if (!commitRouteGeneration(routePlan)) {
            sendJsonResponse(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
            return;
        }
    }

    if (routePlan.ok && routePlan.kind === 'agent-port') {
        return executeHttpPlan({
            req,
            res,
            plan: routePlan,
            lease: routePlan.lease,
            relayManager: runtimeRelayManager,
            authorized: true,
            trustedHeadersFactory: ({ bodyHash, plan }) => ({
                ...(req.user?.id ? { userId: req.user.id } : {}),
                authInfo: buildHttpRouteAuthInfoHeader(
                    req,
                    routePlan.parsedUrl,
                    routePlan.authDefinition,
                    {
                        bodyHash,
                        routePath: routePlan.unmatchedSuffix,
                        targetRecord: plan.targetRecord,
                        snapshot: plan.snapshot,
                    },
                )['x-ploinky-auth-info'],
                applicationHeaders: buildHttpRouteRateSourceHeader(req, routePlan),
            }),
            auditSink: event => appendLog(event.event, event),
        });
    }

    // Router-owned: mint a router-signed user identity key. Reached only after
    // the auth gate above populated req.user (the handler enforces its own 401
    // for any unauthenticated caller and derives admin status internally).
    if (pathname === USER_IDENTITY_KEY_PATH) {
        const handled = await handleUserIdentityKeyRoute(req, res, parsedUrl);
        if (handled) return;
    }

    // Route to appropriate handler
    if (isRouteMount(pathname, '/webchat')) {
        return handleWebChat(req, res, options => config.resolveWebchatForRequest(options), globalState.webchat);
    } else if (isRouteMount(pathname, '/status')) {
        return handleStatus(req, res, config.status, globalState.status);
    } else if (pathname === '/upload') {
        return handleWorkspaceUpload(req, res);
    } else if (isRouteMount(pathname, '/blobs')) {
        return handleBlobs(req, res);
    } else if (staticSrv.isWorkspaceFileRequest(req) && await staticSrv.serveWorkspaceFileRequest(req, res)) {
        return;
    } else if (routedAggregateAgentCard) {
        return handleRoutedAggregateAgentCard(req, res, routePlan);
    } else if (agentName && isActiveAgentRootPlan(routePlan)) {
        if (!route) {
            sendJsonResponse(res, 404, { error: 'agent_not_found', agent: agentName });
            return;
        }
        if (isAgentMcpRoute) {
            return handleAgentMcpRequest(req, res, route, agentName, {
                beforeDial: () => commitRoutePlan(routePlan),
                routePlan,
            });
        }
        if (isDelegatedAgentOpenAi) {
            if (route.canary) return dispatchCanaryAgentOpenAi({ req, res, plan: routePlan });
            return handleDelegatedAgentOpenAiCall(req, res, route, agentName, agentProxyPath, {
                beforeDial: () => commitRoutePlan(routePlan),
            });
        }
        // `__agent` control-plane paths are already refused at the top of the
        // dispatch, so anything that reaches here is a normal agent request.
        const taskId = isDelegatedAgentTaskStatusRoute ? parsedUrl.searchParams.get('taskId') : undefined;
        return dispatchAgentRootHttp({
            req, res, plan: routePlan, taskId,
            beforeOpen: readGuard?.beforeOpen,
            access: isDelegatedAgentTaskStatusRoute ? 'authenticated' : httpRouteAccess?.access,
            headersForSelection: selection => {
                const headers = { ...buildIdentityHeaders(req), ...buildTrustedForwardingHeaders(routePlan) };
                if (isDelegatedAgentTaskStatusRoute) {
                    Object.assign(headers, ordinaryTaskHeaders ?? delegatedTaskStatusHeaders({
                        req, agentName, selection, snapshot: routePlan.snapshot, taskId, path: pathOnly(agentProxyPath),
                    }));
                }
                return headers;
            },
        });
    } else if (pathname === '/mcp' || pathname === '/mcp/') {
        return handleRouterMcp(req, res, routePlan);
    } else {
        if (pathname === '/' || pathname === '/index.html') {
            const staticRouteName = getStaticRouteName(apiRoutes, routePlan?.lease?.snapshot);
            if (staticRouteName) {
                let entryPath;
                try {
                    entryPath = resolveBrowserEntryPath(staticRouteName, routePlan.lease.snapshot.manifests?.[staticRouteName]);
                } catch {
                    sendJsonResponse(res, 503, { error: 'browser_entry_invalid' }, { 'Cache-Control': 'no-store' });
                    return;
                }
                res.writeHead(302, {
                    Location: entryPath,
                    'Cache-Control': 'no-store'
                });
                return res.end();
            }
        }

        res.writeHead(404);
        return res.end('Not Found');
    }
}

/**
 * Create and configure HTTP server
 */
function handleAsyncRequest(processor, eventName) {
    return (req, res) => {
        installCdnResponseHook(req, res);
        processor(req, res).catch(err => {
            appendLog(eventName, { error: err?.message || String(err) });
            if (!res.headersSent) {
                try {
                    res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                    res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
                } catch (_) {
                    try { res.end(); } catch (_) { }
                }
            } else {
                try { res.end(); } catch (_) { }
            }
        });
    };
}

async function processPrivateRequest(req, res) {
    req.ploinkyListenerClass = classifyPrivateListenerRequest(req);
    const exactHost = normalizeExactHost(req.headers.host);
    if (!exactHost || !String(req.url || '').startsWith('/')) {
        sendJsonResponse(res, 400, { error: 'malformed_request_target_or_host' }, { 'Cache-Control': 'no-store' });
        return;
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(req.url || '/', `http://${exactHost === '::1' ? '[::1]' : exactHost}`);
    } catch (_) {
        sendJsonResponse(res, 400, { error: 'malformed_request_target_or_host' }, { 'Cache-Control': 'no-store' });
        return;
    }
    const routePlan = resolveEdgeRoutePlan({ req, parsedUrl, listener: 'private' });
    if (!routePlan.ok) {
        sendJsonResponse(res, routePlan.status || 404, { error: routePlan.code || 'private_route_denied' }, { 'Cache-Control': 'no-store' });
        return;
    }
    if (routePlan.kind === 'private-operation' && routePlan.operation === 'cache') {
        return handlePrivateCacheRequest({ req, res, plan: routePlan, publicPort: port });
    }
    let body;
    try {
        body = await readPrivateRequestBody(req, { plan: routePlan });
        authorizePrivateRoutePlan({ req, plan: routePlan, body });
    } catch (error) {
        sendPrivateError(res, error);
        return;
    }
    if (routePlan.kind === 'private-operation' && routePlan.operation === 'turn-credentials') {
        if (!commitRoutePlan(routePlan)) {
            sendJsonResponse(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
            return;
        }
        try {
            const credentials = mintTurnCredentials({
                plan: routePlan,
                body,
                callerIdentity: req.privateAgentIdentity,
            });
            appendLog('turn_credentials_minted', {
                callerAgentId: req.privateAgentIdentity?.agentId,
                instanceId: req.privateAgentIdentity?.instanceId,
                enableGeneration: req.privateAgentIdentity?.enableGeneration,
                expiresAt: credentials.expiresAt,
                lanes: credentials.urls.length,
            });
            sendJsonResponse(res, 200, credentials, { 'Cache-Control': 'no-store' });
        } catch (error) {
            appendLog('turn_credentials_rejected', {
                callerAgentId: req.privateAgentIdentity?.agentId,
                code: error?.code || 'TURN_CREDENTIAL_MINT_FAILED',
            });
            sendPrivateError(res, error);
        }
        return;
    }
    if (routePlan.kind === 'private-operation' && routePlan.operation === 'runtime-origins') {
        sendRuntimeRouterOrigins(res, {
            plan: routePlan,
            body,
            callerIdentity: req.privateAgentIdentity,
            audit: (event, value) => appendLog(event, value),
        });
        return;
    }
    if (routePlan.kind === 'private-operation' && routePlan.operation === 'workspace-metrics') {
        if (!commitRoutePlan(routePlan)) {
            sendJsonResponse(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
            return;
        }
        streamWorkspaceMetrics(res, { isAuthorized: () => routePlan.lease?.isCurrent?.() === true });
        return;
    }
    if (routePlan.kind === 'private-operation' && routePlan.operation === 'workspace-logs') {
        if (!commitRoutePlan(routePlan)) {
            sendJsonResponse(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
            return;
        }
        try {
            const input = JSON.parse(body.toString('utf8') || '{}');
            const result = await executeWorkspaceLogOperation(input);
            sendJsonResponse(res, 200, result, { 'Cache-Control': 'no-store' });
        } catch (error) {
            sendJsonResponse(res, 400, { error: 'workspace_log_operation_failed', message: error?.message || String(error) }, { 'Cache-Control': 'no-store' });
        }
        return;
    }
    // Loaded lazily so the reviewed Router reference lines keep their positions.
    if (routePlan.kind === 'private-operation' && routePlan.operation === 'agent-exec') return (await import('./agentExec/agentExecRoute.js')).handleAgentExecRequest({ req, res, routePlan, body, commitRoutePlan });
    if (routePlan.kind === 'private-operation' && routePlan.operation === 'workspace-processes') return (await import('./workspaceProcesses/route.mjs')).handleWorkspaceProcessesRequest({ req, res, routePlan, body, commitRoutePlan });
    req.edgeBufferedBody = body;
    if (routePlan.kind === 'agent-port') {
        await executeHttpPlan({
            req,
            res,
            plan: routePlan,
            lease: routePlan.lease,
            relayManager: runtimeRelayManager,
            authorized: true,
            prebufferedBody: body,
            auditSink: event => appendLog(event.event, event),
        });
        return;
    }
    sendJsonResponse(res, 404, { error: 'private_route_not_found' }, { 'Cache-Control': 'no-store' });
}

function detailedHealthData() {
    const memUsage = process.memoryUsage();
    let edgePublication = null;
    try { edgePublication = cloudflaredRouterIntegration.getStatus(); } catch (_) {}
    return {
        status: 'healthy',
        generationSourceFormat: ROUTER_GENERATION_SOURCE_FORMAT,
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
        pid: process.pid,
        memory: {
            rss: memUsage.rss,
            heapUsed: memUsage.heapUsed,
            heapTotal: memUsage.heapTotal,
        },
        activeSessions: {
            webchat: globalState.webchat.sessions.size,
            status: globalState.status.sessions.size,
            agent: agentSessionStore.size,
            webtty: webttySessionManager.activeCount(),
        },
        edgePublication,
    };
}

async function processDetailedHealthRequest(req, res) {
    if (await handleRouterAuthorityAttestationRequest(req, res, {
        registry: routerAuthorityAttestationRegistry,
    })) return;
    if ((req.method || 'GET').toUpperCase() !== 'GET' || req.url !== '/health') {
        sendJsonResponse(res, 404, { error: 'not_found' }, { 'Cache-Control': 'no-store' });
        return;
    }
    sendJsonResponse(res, 200, detailedHealthData(), { 'Cache-Control': 'no-store' });
}

const server = http.createServer(handleAsyncRequest(processRequest, 'request_error'));
const privateServer = http.createServer(handleAsyncRequest(processPrivateRequest, 'private_request_error'));
const healthServer = http.createServer(handleAsyncRequest(processDetailedHealthRequest, 'health_request_error'));
healthServer.requestTimeout = 3_000;
healthServer.headersTimeout = 3_000;
healthServer.keepAliveTimeout = 1_000;
healthServer.setTimeout(3_000, (socket) => socket.destroy());
const privateListenerSet = createPrivateListenerSet({
    httpServer: privateServer,
    interfaceClassifier,
    port: privatePort,
    wildcardHost: insideBox,
    audit: (event, value) => appendLog(event, value),
});
const cloudflaredRouterIntegration = createCloudflaredRouterIntegration({
    audit: (event, value) => appendLog(event, value),
});

server.on('upgrade', async (req, socket, head) => {
    // An upgraded socket has no 'error' listener until a downstream handler
    // attaches one, so a client reset during the access check would be
    // uncaught. This only absorbs the event; teardown stays with the paths below.
    socket.on('error', () => {});
    try {
        const exactHost = normalizeExactHost(req.headers.host);
        if (!exactHost || !String(req.url || '').startsWith('/')) {
            socket.write('HTTP/1.1 400 Bad Request\r\nCloudflare-CDN-Cache-Control: no-store\r\n\r\n');
            socket.destroy();
            return;
        }
        const parsedUrl = new URL(req.url, `http://${exactHost === '::1' ? '[::1]' : exactHost}`);
        const listener = interfaceClassifier.classify(socket.localAddress) === 'managed'
            ? 'managed'
            : 'public';
        req.ploinkyListenerClass = listener;
        const routePlan = resolveEdgeRoutePlan({
            req,
            parsedUrl,
            listener,
            transport: 'websocket',
        });
        if (!routePlan.ok || !['agent-root', 'agent-port'].includes(routePlan.kind)) {
            socket.write(`HTTP/1.1 ${routePlan.status || 404} Not Found\r\nCloudflare-CDN-Cache-Control: no-store\r\n\r\n`);
            socket.destroy();
            return;
        }
        if (routePlan.kind === 'agent-port') {
            const captured = createCapturingRes();
            const access = await ensureHttpRouteAccess(
                req,
                captured,
                routePlan.parsedUrl,
                httpAccessForEdgeRoutePlan(routePlan),
                { routePlan },
            );
            if (!access?.ok) {
                socket.write(`HTTP/1.1 ${captured.statusCode || 403} Forbidden\r\nCloudflare-CDN-Cache-Control: no-store\r\n\r\n`);
                socket.destroy();
                return;
            }
            if (routePlan.route.canary && routePlan.access.access === 'public') req.canaryPublicUserId = readPublicCanaryUserId(req);
            await executeWebSocketPlan({
                req,
                socket,
                head,
                plan: routePlan,
                lease: routePlan.lease,
                relayManager: runtimeRelayManager,
                authorized: true,
                trustedHeadersFactory: ({ plan }) => ({
                    ...(req.user?.id ? { userId: req.user.id } : {}),
                    authInfo: buildHttpRouteAuthInfoHeader(
                        req,
                        routePlan.parsedUrl,
                        routePlan.authDefinition,
                        {
                            routePath: routePlan.unmatchedSuffix,
                            targetRecord: plan.targetRecord,
                            snapshot: plan.snapshot,
                        },
                    )['x-ploinky-auth-info'],
                    applicationHeaders: buildHttpRouteRateSourceHeader(req, routePlan),
                }),
                auditSink: event => appendLog(event.event, event),
            });
            return;
        }
        const handled = await handleAgentRootUpgrade({ req, socket, head, parsedUrl: routePlan.parsedUrl, routePlan });
        if (!handled) { socket.write('HTTP/1.1 404 Not Found\r\nCloudflare-CDN-Cache-Control: no-store\r\n\r\n'); socket.destroy(); }
    } catch (_) {
        try { socket.destroy(); } catch (_) {}
    }
});

privateServer.on('upgrade', async (req, socket, head) => {
    try {
        req.ploinkyListenerClass = classifyPrivateListenerRequest(req);
        const exactHost = normalizeExactHost(req.headers.host);
        if (!exactHost || !String(req.url || '').startsWith('/')) throw new Error('malformed request');
        const parsedUrl = new URL(req.url, `http://${exactHost === '::1' ? '[::1]' : exactHost}`);
        const routePlan = resolveEdgeRoutePlan({ req, parsedUrl, listener: 'private' });
        if (!routePlan.ok || routePlan.kind !== 'agent-port') throw new Error('private route denied');
        authorizePrivateRoutePlan({ req, plan: routePlan, body: Buffer.alloc(0) });
        await executeWebSocketPlan({
            req,
            socket,
            head,
            plan: routePlan,
            lease: routePlan.lease,
            relayManager: runtimeRelayManager,
            authorized: true,
            auditSink: event => appendLog(event.event, event),
        });
    } catch (_) {
        try { socket.write('HTTP/1.1 403 Forbidden\r\nCloudflare-CDN-Cache-Control: no-store\r\n\r\n'); } catch (_) {}
        try { socket.destroy(); } catch (_) {}
    }
});

function prepareHealthSocket() {
    fs.mkdirSync(path.dirname(detailedHealthSocket), { recursive: true, mode: 0o700 });
    try {
        const stat = fs.lstatSync(detailedHealthSocket);
        if (!stat.isSocket()) throw new Error(`refusing to replace non-socket detailed health path: ${detailedHealthSocket}`);
        fs.unlinkSync(detailedHealthSocket);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
}

// Durable SSO sessions are on by default; `off` is the only opt-out. Arming runs
// before any listener starts so no request can be answered from an empty map.
const ssoSessionPersistence = String(process.env.PLOINKY_SSO_SESSION_PERSISTENCE || '').trim().toLowerCase() !== 'off';
const ssoSessionDirectory = path.join(PLOINKY_DIR, 'data', 'router-security');
if (ssoSessionPersistence) {
    try {
        authService.configureSessionPersistence({ directory: ssoSessionDirectory, log: appendLog });
    } catch (error) {
        console.error('[FATAL] SSO session persistence could not be configured:', error);
        appendLog('sso_session_persistence_configure_error', { error: String(error?.message || error) });
        process.exit(2);
    }
}

prepareHealthSocket();

// Setup process lifecycle management for every listener.
const lifecycle = setupProcessLifecycle(
    [server, healthServer],
    globalState,
    agentSessionStore,
    {
        beforeClose: [async () => {
            hardwareAvailabilityLatcher.stop();
            stopObservingAuthenticatedRequests();
            await webttySessionManager.closeAll();
            runtimeRelayManager.close();
            await cloudflaredRouterIntegration.stop();
            await interfaceClassifier.close();
            await privateListenerSet.close();
        }, async () => {
            // Pooled upstream MCP sessions: best-effort DELETE, then drop the
            // keep-alive sockets. (Module already loaded; imported here so the
            // shutdown change stays one hunk.)
            const { agentUpstreamSessionPool } = await import('./mcp-proxy/index.js');
            await agentUpstreamSessionPool.closeAll();
        }],
        // Final session flush in the same tick as the listener close, so a
        // successor Router never meets a late write from this process.
        beforeListenersClose: ssoSessionPersistence ? [() => authService.closeSessionStore()] : [],
        requiredBeforeClose: [async () => {
            const { shutdownMarketplaceRepositoryWorkers } = await import('./marketplaceRepositoryWorker.mjs');
            return shutdownMarketplaceRepositoryWorkers();
        }],
    },
);

// Server error handlers
server.on('error', (error) => {
    console.error('[FATAL] Server error:', error);
    appendLog('server_error', { error: error.message, code: error.code, port });

    if (error.code === 'EADDRINUSE') {
        console.error(`[FATAL] Port ${port} is already in use`);
        process.exit(2);
    } else if (error.code === 'EACCES') {
        console.error(`[FATAL] Permission denied for port ${port}`);
        process.exit(2);
    } else {
        lifecycle.gracefulShutdown('server_error', 1);
    }
});

privateServer.on('error', (error) => {
    console.error('[FATAL] Private Router server error:', error);
    appendLog('private_server_error', { error: error.message, code: error.code, port: privatePort });
    if (error.code === 'EADDRINUSE' || error.code === 'EACCES') process.exit(2);
    lifecycle.gracefulShutdown('private_server_error', 1);
});

healthServer.on('error', (error) => {
    console.error('[FATAL] Detailed health socket error:', error);
    appendLog('health_server_error', { error: error.message, code: error.code });
    lifecycle.gracefulShutdown('health_server_error', 1);
});

server.on('clientError', (error, socket) => {
    appendLog('client_error', {
        error: error.message,
        code: error.code,
        remoteAddress: socket.remoteAddress
    });

    if (!socket.destroyed) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    }
});

privateServer.on('clientError', (_error, socket) => {
    if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

healthServer.on('clientError', (_error, socket) => {
    if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

try {
    await interfaceClassifier.start();
    const snapshot = await privateListenerSet.start();
    cloudflaredRouterIntegration.markPrivateListenerReady();
    appendLog('private_server_start', {
        port: privatePort,
        addresses: snapshot.addresses,
        classifierError: snapshot.classifierError || undefined,
    });
    logBootEvent('private_server_listening', { port: privatePort, addresses: snapshot.addresses });
} catch (error) {
    console.error('[FATAL] Private Router exact listener set failed:', error);
    appendLog('private_server_start_error', {
        code: error?.code || 'PRIVATE_LISTENER_SET_START_FAILED',
        error: String(error?.message || error),
    });
    process.exit(2);
}

healthServer.listen(detailedHealthSocket, () => {
    fs.chmodSync(detailedHealthSocket, 0o600);
    appendLog('health_server_start', { socket: detailedHealthSocket });
});

// Workspace metrics observe the engine for the Router's whole lifetime.
workspaceMetricsMonitor.start();

// Recovery only: resolves slots whose run already reached a terminal status. Never a source of activation.
hardwareAvailabilityLatcher.start();

// Start server
server.listen(port, '0.0.0.0', () => {
    // Binding the port proves the previous Router closed its listener, so the
    // session file is safe to read now. Must not throw past this block.
    try {
        if (ssoSessionPersistence) {
            const { restored, dropped, rejected } = authService.openSessionStore() || {};
            appendLog('sso_session_store_opened', { restored, dropped, rejected });
        } else {
            const { removed } = discardPersistedSessions({ directory: ssoSessionDirectory, log: appendLog }) || {};
            appendLog('sso_session_persistence_off', { removed });
        }
    } catch (error) {
        appendLog('sso_session_store_open_error', { error: String(error?.message || error) });
    }
    cloudflaredRouterIntegration.markPublicListenerReady();
    console.log(`[RoutingServer] Ploinky server running on http://127.0.0.1:${port}`);
    console.log('  WebChat:         /webchat');
    console.log('  WebTTY:          /webtty');
    console.log('  Status data:     /status/data');
    console.log('  Health:          /health');
    console.log('  Agent routes:    /<agent>/{mcp,task,agent-card,v1/models,v1/chat/completions}');
    console.log('  Agent ports:     /base-agent-additional-server/<agent>/<port>/');
    console.log('  Aggregate cards: /agent-card');
    appendLog('server_start', { port });
    logBootEvent('server_listening', { port });

    // Bootstrap MCP tool policy from each enabled agent's mcp-config tags
    // (persisted admin policy always wins). Without this, fail-closed
    // enforcement would deny every tool call because no entries exist yet.
    try {
        const { added } = policy.mcpToolPolicy.bootstrap(loadApiRoutes());
        appendLog('mcp_policy_bootstrap', { added });
    } catch (err) {
        appendLog('mcp_policy_bootstrap_error', { error: err?.message || String(err) });
    }

    try {
        policy.httpRouteAccessPolicy.bindProviders({
            manifestRouteProvider: createManifestRouteProvider(() => loadApiRoutes()),
            routeDefaultProvider: ({ routeKey }) => resolveRouteDefaultHttpAccess(routeKey),
        });
        appendLog('http_route_access_providers_bound', {});
    } catch (err) {
        appendLog('http_route_access_providers_bind_error', { error: err?.message || String(err) });
    }

    // Log initial memory usage
    logMemoryUsage();

    // Periodic memory usage logging (every 5 minutes)
    const MEMORY_LOG_INTERVAL = 5 * 60 * 1000;
    const memoryMonitor = setInterval(() => {
        if (!lifecycle.isShuttingDown()) {
            logMemoryUsage();
        }
    }, MEMORY_LOG_INTERVAL);

    // Clean up intervals on shutdown
    process.on('beforeExit', () => {
        clearInterval(memoryMonitor);
    });
});
