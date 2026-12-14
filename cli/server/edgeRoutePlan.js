import crypto from 'node:crypto';
import net from 'node:net';
import { domainToASCII } from 'node:url';

import { isCodingChatPage } from './webtty/codingChatRoute.mjs';
import { captureEdgeRoutingLease, captureEdgeRoutingObservationLease, edgeHostServiceRoutes } from '../sandbox/edgeGeneration.js';
import { observeEdgeActivation } from './edgeActivationClock.js';
import { selectedRouterHostPort } from '../sandbox/routerPort.js';
import { isTrustedPublicRouterHost } from '../utils/publicRouterHosts.mjs';
import { deriveAgentPrincipalId } from '../utils/security/agentIdentity.js';
import {
    AGENT_PORT_ROUTE,
    AgentPortSelectorError,
    parseAgentPortSelector,
} from './agentPortConvention/parseSelector.js';
import {
    agentPortRelayDenial,
    agentPortRelayPolicyFromManifest,
} from './agentPortConvention/relayPolicy.js';
import { normalizeHttpRouteAuthDefinition } from './httpRouteAuth.js';
import { HttpRouteAccessPolicy } from './policy/HttpRouteAccessPolicy.js';
import { HttpRouteAccessPath } from './policy/HttpRouteAccessPath.js';
import { normalizeManifestHttpRouteAccess } from './policy/HttpRouteProviders.js';
import { resolveRouteCacheClass } from './policy/routeCacheMarks.js';
import { requestHasCredential } from './cdn/cdnCachePolicy.js';
import { compileProxyLimits } from './proxy/limits.js';
import { createRoutePlan } from './proxy/RoutePlan.js';
import { leaseRouteHardwareAvailability } from './hardwareAvailability.mjs';
import { routeAdmitted } from './canary/routeAdmission.mjs';
import { assertSelectionCurrent, selectRouteRuntime } from './canary/selection.mjs';
let activeSnapshotObserver;
export function setActiveSnapshotObserver(observer) {
    activeSnapshotObserver = observer;
}

// Starts the activation clock on any request that captures the active generation (memory only; never throws).
const observedActiveLease = (lease) => { try { observeEdgeActivation(lease); } catch (_) {} return lease; };
const LOCAL_CONTROL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'router.localhost']);
const MANAGED_ROUTER_HOST = 'host.containers.internal';
const AGENT_ROOT_AUTH_SUPPORT_PATHS = new Set([
    '/auth/callback',
    '/auth/logged-out',
    '/auth/login',
    '/auth/logout',
    '/auth/logout-cache',
    '/auth/account',
    '/auth/token',
]);

function deny(status, code, details = {}) {
    return { matched: false, ok: false, status, code, ...retryableDenial(status, code), ...details };
}

function normalizedHostName(value) {
    const raw = String(value || '');
    if (!raw || raw !== raw.trim() || /[\u0000-\u0020\u007f,@/\\%]/.test(raw)) return null;
    if (raw.startsWith('[')) {
        const close = raw.indexOf(']');
        if (close < 0) return null;
        const literal = raw.slice(1, close);
        const suffix = raw.slice(close + 1);
        if (net.isIP(literal) !== 6 || (suffix && !/^:\d{1,5}$/.test(suffix))) return null;
        if (suffix && (Number(suffix.slice(1)) < 1 || Number(suffix.slice(1)) > 65535)) return null;
        return literal.toLowerCase();
    }
    const colonCount = (raw.match(/:/g) || []).length;
    if (colonCount > 1) return null;
    const [name, port = ''] = raw.split(':');
    if (!name || name.endsWith('.') || (port && (!/^\d{1,5}$/.test(port) || Number(port) > 65535 || Number(port) < 1))) return null;
    if (net.isIP(name)) return name.toLowerCase();
    const ascii = domainToASCII(name.toLowerCase());
    if (!ascii || ascii.length > 253 || ascii.split('.').some((label) => (
        !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    ))) return null;
    return ascii;
}

export function normalizeExactHost(hostHeader) {
    if (Array.isArray(hostHeader) || typeof hostHeader !== 'string') return null;
    return normalizedHostName(hostHeader);
}

function exactRoute(routes, routeKey, snapshot) {
    const key = String(routeKey || '');
    const route = routes?.[key];
    return routeAdmitted(route, key, snapshot) ? { routeKey: key, route } : null;
}

function classifyHost({ host, listener, snapshot }) {
    if (listener === 'private') {
        return host === MANAGED_ROUTER_HOST || LOCAL_CONTROL_HOSTS.has(host)
            ? { kind: 'private', host }
            : null;
    }
    if (listener === 'managed') {
        return host === MANAGED_ROUTER_HOST ? { kind: 'managed-agent', host } : null;
    }
    if (LOCAL_CONTROL_HOSTS.has(host)) return { kind: 'control', host };
    if (host === MANAGED_ROUTER_HOST) return null;
    const record = snapshot.compiled?.hosts?.[host];
    if (!record) {
        // An exact outer-host alias recorded by `ploinky bind` reaches the same
        // control surface as loopback. It never selects an agent-root host and
        // is not consulted by the private or managed listener branches above.
        return isTrustedPublicRouterHost(host)
            ? { kind: 'control', host, source: 'public-router-alias' }
            : null;
    }
    const selectedRoute = snapshot.routing?.routes?.[String(record.routeKey || '')];
    const inactive = selectedRoute?.canary
        ? !routeAdmitted(selectedRoute, record.routeKey, snapshot)
        : selectedRoute?.draining === true;
    if (snapshot.publicationState !== 'ready' || inactive) {
        return { kind: 'inactive-public', host, record };
    }
    return { kind: 'agent-root', source: 'public-host', host, record };
}

function snapshotPolicy(snapshot) {
    const compiled = snapshot.compiled?.policy;
    if (!compiled || !Array.isArray(compiled.entries)
        || !compiled.routeDefaults || typeof compiled.routeDefaults !== 'object') return null;
    const repository = {
        listHttpRoutes: () => ({
            corrupt: false,
            entries: compiled.entries.filter(entry => entry.source !== 'manifest').map((entry) => ({ ...entry })),
        }),
    };
    return new HttpRouteAccessPolicy({
        repository,
        manifestRouteProvider: () => compiled.entries.filter(entry => entry.source === 'manifest'),
        routeDefaultProvider: ({ routeKey }) => compiled.routeDefaults[routeKey] || null,
    });
}

function exactAgentRuntime(snapshot, routeKey, route, containerName = route?.container) {
    const record = snapshot.agents?.[containerName];
    if (!containerName || !record || record.type !== 'agent') return null;
    if (String(record.repoName || '') !== String(route.repo || '')
        || String(record.agentName || '') !== String(route.agent || '')) return null;
    const runtime = String(record.runtime || '').trim();
    const containerId = String(record.containerId || '').trim().toLowerCase();
    const effectiveInstanceId = String(record.instanceId || '').trim();
    const enableGeneration = String(record.enableGeneration || '').trim();
    if (!['docker', 'podman'].includes(runtime)
        || !/^[a-f0-9]{64}$/.test(containerId)
        || !effectiveInstanceId
        || !enableGeneration) return null;
    let targetAgentId;
    try {
        targetAgentId = deriveAgentPrincipalId(record.repoName, record.agentName);
    } catch (_) {
        return null;
    }
    const manifest = snapshot.manifests?.[routeKey] || {};
    const profile = manifest.profiles?.[String(record.profile || '')] || {};
    const networkMode = String(
        profile?.network?.mode
        || manifest?.network?.mode
        || 'bridge',
    ).trim().toLowerCase();
    return {
        runtime,
        containerId,
        containerName,
        targetAgentId,
        effectiveInstanceId,
        enableGeneration,
        networkMode,
        routeKey,
    };
}

function manifestRouteSpecs(manifest = {}) {
    const raw = manifest?.routerAccess?.httpRoutes;
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object') {
        return Object.entries(raw).map(([pathValue, value]) => (
            value && typeof value === 'object'
                ? { path: pathValue, ...value }
                : { path: pathValue, access: String(value || '') }
        ));
    }
    return [];
}

function relayForRuntime(runtime) {
    return {
        kind: 'container-control-socket',
        runtime: runtime.runtime,
        containerId: runtime.containerId,
        containerName: runtime.containerName,
        targetAgentId: runtime.targetAgentId,
        effectiveInstanceId: runtime.effectiveInstanceId,
        enableGeneration: runtime.enableGeneration,
        networkMode: runtime.networkMode === 'host' ? 'host' : '',
    };
}

function conventionAuthDefinition({ snapshot, routeKey, route, selector, decision }) {
    const matching = manifestRouteSpecs(snapshot.manifests?.[routeKey])
        .map((spec) => ({
            spec,
            normalized: normalizeManifestHttpRouteAccess(spec, { routeKey }),
        }))
        .filter(({ normalized }) => (
            normalized.ok
            && HttpRouteAccessPath.matches(selector.policyPath, normalized.path)
        ));
    const declaration = matching.find(({ normalized }) => normalized.access === decision.access)?.spec || {};
    return normalizeHttpRouteAuthDefinition(routeKey, route, {
        port: selector.port,
        path: `/${selector.convention}/${selector.rawAgent}/${selector.canonicalPort}/`,
        access: decision.access,
        ...(Array.isArray(declaration.delegations)
            ? { delegations: declaration.delegations }
            : {}),
    });
}

function cacheResponsePolicy(req, snapshot, routeKey, requestPath, access) {
    return {
        access,
        cacheClass: resolveRouteCacheClass({ manifest: snapshot.manifests?.[routeKey], routeKey, requestPath, access }),
        // Capture header presence on ingress, before authentication and forwarding.
        requestHasCredential: req?.headers ? requestHasCredential(req) : undefined,
    };
}

export function agentPortPlan({
    req,
    host,
    listener,
    parsedUrl,
    hostSelection,
    routes,
    snapshot,
    lease,
    transport = 'http',
    requestTarget = req?.url || `${parsedUrl.pathname}${parsedUrl.search}`,
    rootMount = false,
}) {
    let selector;
    try {
        selector = parseAgentPortSelector(requestTarget);
    } catch (error) {
        if (error instanceof AgentPortSelectorError) {
            return deny(error.status, error.code, {
                matched: true,
                listener,
                lease,
                hostSelection,
            });
        }
        throw error;
    }
    if (!selector) return null;
    const selected = exactRoute(routes, selector.agent, snapshot);
    if (!selected) {
        return deny(404, 'AGENT_OWNER_INACTIVE', {
            matched: true,
            listener,
            lease,
            hostSelection,
        });
    }
    // A refused or blocked instance is unavailable on every transport,
    // including the private relay target path (plan §9.4).
    const hardwareAvailability = leaseRouteHardwareAvailability(lease, selected.routeKey);
    if (hardwareAvailability && !selected.route.canary) {
        return deny(503, 'AGENT_HARDWARE_UNAVAILABLE', {
            matched: true,
            listener,
            lease,
            hostSelection,
            hardwareAvailability,
        });
    }
    const primary = exactAgentRuntime(snapshot, selected.routeKey, selected.route);
    const secondary = selected.route.canary
        ? exactAgentRuntime(snapshot, selected.routeKey, selected.route, selected.route.canary.container) : null;
    const runtime = primary || secondary;
    if (!runtime) {
        return deny(503, 'AGENT_RUNTIME_INACTIVE', {
            matched: true,
            listener,
            lease,
            hostSelection,
        });
    }
    const deniedPorts = [primary, secondary].some(member => member?.networkMode === 'host') ? [8080, 8081] : [];
    try {
        selector = parseAgentPortSelector(requestTarget, { deniedPorts });
    } catch (error) {
        if (error instanceof AgentPortSelectorError) {
            return deny(error.status, error.code, {
                matched: true,
                listener,
                lease,
                hostSelection,
            });
        }
        throw error;
    }
    // The agent's own relay opt-out applies to every caller, before any
    // access decision: private loopback services stay private even to admins.
    let relayPolicy;
    try {
        relayPolicy = agentPortRelayPolicyFromManifest(snapshot.manifests?.[selected.routeKey]);
    } catch (_) {
        return deny(503, 'POLICY_GENERATION_INVALID', {
            matched: true,
            listener,
            lease,
            hostSelection,
        });
    }
    const relayDenial = agentPortRelayDenial(relayPolicy, selector.port);
    if (relayDenial) {
        return deny(relayDenial.status, relayDenial.code, {
            matched: true,
            listener,
            lease,
            hostSelection,
        });
    }
    const accessPolicy = snapshotPolicy(snapshot);
    if (!accessPolicy) {
        return deny(503, 'POLICY_GENERATION_INVALID', {
            matched: true,
            listener,
            lease,
            hostSelection,
        });
    }
    // A root-mounted application owns `/admin*` only through its own explicit
    // manifest policy; the Router's administration surface stays unreachable.
    if (rootMount && isRouteMount(selector.suffix, '/admin')
        && !snapshot.compiled.policy.entries.some(entry => entry.source === 'manifest'
            && entry.routeKey === selected.routeKey && HttpRouteAccessPath.matches(selector.policyPath, entry.path))) {
        return deny(404, 'ROUTE_SURFACE_DENIED', { matched: true, listener, lease, hostSelection });
    }
    const decision = accessPolicy.evaluate({
        pathname: selector.policyPath,
        method: req?.method || 'GET',
        routeKey: selected.routeKey,
    });
    if (decision?.access === 'deny') {
        return deny(decision.status || 403, decision.code || 'HTTP_ROUTE_ACCESS_DENIED', {
            matched: true,
            listener,
            lease,
            hostSelection,
            decision,
        });
    }
    if (decision.publicProtocol && transport !== 'http') {
        return deny(403, 'PUBLIC_PROTOCOL_TRANSPORT_DENIED', { matched: true, listener, lease, hostSelection });
    }
    const forwarding = canonicalForwardingMetadata({
        snapshot,
        host,
        listener,
        hostSelection,
    });
    let authDefinition;
    try {
        authDefinition = conventionAuthDefinition({
            snapshot,
            routeKey: selected.routeKey,
            route: selected.route,
            selector,
            decision,
        });
    } catch (_) {
        return deny(503, 'POLICY_GENERATION_INVALID', {
            matched: true,
            listener,
            lease,
            hostSelection,
        });
    }
    return createRoutePlan({
        matched: true,
        ok: true,
        kind: 'agent-port',
        listener,
        listenerClass: listener,
        host,
        hostSelection,
        pathname: selector.policyPath,
        canonicalPath: selector.policyPath,
        parsedUrl,
        routeKey: selected.routeKey,
        route: selected.route,
        ...(selected.route.canary ? { runtimes: { old: primary, canary: secondary } } : {}),
        forwarding,
        lease,
        snapshot,
        authDefinition,
        authority: forwarding.authority,
        surfaceKind: 'agent-port-convention',
        owner: {
            effectiveInstanceId: runtime.effectiveInstanceId,
            enableGeneration: runtime.enableGeneration,
        },
        port: selector.port,
        policyPath: selector.policyPath,
        convention: selector.convention,
        forwardedPrefix: rootMount ? '' : `/${selector.convention}/${selector.rawAgent}/${selector.canonicalPort}`,
        unmatchedSuffix: selector.suffix,
        relay: relayForRuntime(runtime),
        deniedPorts,
        allowedRouterCapabilities: [],
        access: decision,
        scheme: forwarding.protocol,
        origin: `${forwarding.protocol}://${forwarding.authority}`,
        limits: compileProxyLimits(),
        generationDigest: lease.id,
        auditId: crypto.randomUUID(),
        method: String(req?.method || 'GET').toUpperCase(),
        query: selector.query,
        transport,
        credentialPolicy: {
            allowApplicationAuthorization: true,
            allowApplicationCookies: true,
        },
        responsePolicy: {
            ...cacheResponsePolicy(req, snapshot, selected.routeKey, selector.policyPath, decision.access),
            allowApplicationCookies: true,
            allowRedirects: true,
            allowCaching: true,
            ...(decision.publicProtocol ? {
                publicProtocol: decision.publicProtocol,
                requestOrigin: String(req?.headers?.origin || ''),
            } : {}),
        },
        originPolicy: {
            allowedOrigins: [`${forwarding.protocol}://${forwarding.authority}`],
            allowMissingOrigin: true,
        },
        allowRequestStreaming: !authDefinition.issueInvocation,
    });
}

// Authorization uses the logical route above. Only this post-admission step
// binds the physical relay, owner and request-token signing record together.
export function selectAgentPortPlan(plan, req) {
    if (!plan.route?.canary) return plan;
    const selection = selectRouteRuntime({ route: plan.route, routeKey: plan.routeKey, snapshot: plan.snapshot, req });
    const runtime = plan.runtimes?.[selection.copy];
    if (!runtime || runtime.containerName !== selection.route.container
        || leaseRouteHardwareAvailability(plan.lease, plan.routeKey, runtime.containerName)) {
        throw Object.assign(new Error('Selected relay is unavailable'), { code: 'ROUTING_UNAVAILABLE', status: 503 });
    }
    const { effectiveInstanceId, enableGeneration } = runtime;
    return createRoutePlan({
        ...plan,
        selection,
        targetRecord: selection.targetRecord,
        copy: selection.copy,
        rolloutId: selection.rolloutId,
        relay: relayForRuntime(runtime),
        owner: { effectiveInstanceId, enableGeneration },
    });
}

// RuntimeRelayManager commits this lease inside OPEN, after minting the
// session-bound proof. Throw only for an exposure change so a stale
// authorization generation is never eligible for a retry.
export function leaseForSelectedPlan(lease, selection) {
    return !selection ? lease : {
        ...lease,
        commit() {
            if (lease.commit() !== true) return false;
            assertSelectionCurrent(selection);
            return true;
        },
    };
}

function canonicalForwardingMetadata({ snapshot, host, listener, hostSelection }) {
    const publicHostname = hostSelection?.source === 'public-host';
    let authority = host;
    if (!publicHostname) {
        let canonicalPort = 0;
        if (listener === 'private') canonicalPort = 8081;
        else if (listener === 'managed') canonicalPort = 8080;
        else canonicalPort = selectedRouterHostPort();
        if (Number.isSafeInteger(canonicalPort) && canonicalPort > 0 && canonicalPort <= 65535
            && canonicalPort !== 80) {
            authority = `${host === '::1' ? '[::1]' : host}:${canonicalPort}`;
        }
    }
    return Object.freeze({
        authority,
        protocol: publicHostname ? 'https' : 'http',
    });
}

function resolveAgentPath(pathname, routes, selectedRoot, snapshot) {
    if (selectedRoot) {
        const route = exactRoute(routes, selectedRoot.routeKey, snapshot);
        if (!route) return null;
        const segments = String(pathname || '').split('/').filter(Boolean);
        let explicitlySelectedRoot = false;
        if (segments.length) {
            try {
                explicitlySelectedRoot = decodeURIComponent(segments[0]) === route.routeKey;
            } catch (_) {
                return null;
            }
        }
        if (explicitlySelectedRoot) {
            const firstSlash = pathname.indexOf('/', 1);
            return {
                ...route,
                canonicalPath: pathname,
                upstreamPath: firstSlash < 0 ? '/' : pathname.slice(firstSlash) || '/',
            };
        }
        return {
            ...route,
            canonicalPath: `/${encodeURIComponent(route.routeKey)}${pathname === '/' ? '/' : pathname}`,
            upstreamPath: pathname,
        };
    }
    const segments = String(pathname || '').split('/').filter(Boolean);
    if (!segments.length) return null;
    let routeKey = '';
    try { routeKey = decodeURIComponent(segments[0]); } catch (_) { return null; }
    const selected = exactRoute(routes, routeKey, snapshot);
    if (!selected) return null;
    const firstSlash = pathname.indexOf('/', 1);
    return {
        ...selected,
        canonicalPath: pathname,
        upstreamPath: firstSlash < 0 ? '/' : pathname.slice(firstSlash) || '/',
    };
}

function isRouteMount(pathname, root) {
    return pathname === root || pathname.startsWith(`${root}/`);
}

// Classifies a path on a root-application host against the owner's explicit
// mount. The first segment is percent-decoded exactly once; an undecodable
// segment is reported as null so the caller can refuse it.
function ownerMountSelection(pathname, ownerRouteKey) {
    const segments = String(pathname || '/').split('/');
    let first;
    try {
        first = decodeURIComponent(segments[1] || '');
    } catch (_) {
        return null;
    }
    if (!first || first !== String(ownerRouteKey || '')) return 'application';
    return segments.length === 2 ? 'exact' : 'nested';
}

// The bare owner mount redirects to its directory form so relative owner URLs
// resolve under the mount. Only HTTP GET/HEAD are redirected; nothing else
// is ever answered for the bare mount.
function ownerMountRedirectPlan({
    req, host, listener, pathname, parsedUrl, hostSelection, snapshot, lease, transport,
}) {
    const method = String(req?.method || 'GET').toUpperCase();
    if (transport !== 'http' || (method !== 'GET' && method !== 'HEAD')) {
        return deny(404, 'ROUTE_NOT_FOUND', { lease, hostSelection });
    }
    return {
        matched: true,
        ok: true,
        kind: 'mount-redirect',
        listener,
        host,
        hostSelection,
        pathname,
        canonicalPath: pathname,
        parsedUrl,
        location: `/${encodeURIComponent(hostSelection.record.routeKey)}/${parsedUrl.search || ''}`,
        lease,
        snapshot,
    };
}

function selectedAgentMcpRoute(pathname, routeKeys) {
    const segments = String(pathname || '').split('/').filter(Boolean);
    if (segments.length < 2) return '';
    let routeKey = '';
    try { routeKey = decodeURIComponent(segments[0]); } catch (_) { return ''; }
    if (!new Set(routeKeys || []).has(routeKey)) return '';
    const prefix = `/${segments[0]}/mcp`;
    return isRouteMount(pathname, prefix) ? routeKey : '';
}

function selectedDependencyHttpRoute(pathname, routes, selectedRootRouteKey, routeSpecs, snapshot) {
    const candidate = resolveAgentPath(pathname, routes, null, snapshot);
    if (!candidate || candidate.routeKey === String(selectedRootRouteKey || '')) return '';
    const admitted = (routeSpecs || []).some((entry) => (
        entry
        && entry.routeKey === candidate.routeKey
        && typeof entry.path === 'string'
        && HttpRouteAccessPath.matches(candidate.canonicalPath, entry.path)
    ));
    return admitted ? candidate.routeKey : '';
}

function isSelectedRootUserAdminPath(pathname, selectedRootRouteKey) {
    const routeKey = String(selectedRootRouteKey || '');
    if (!routeKey) return false;
    const segments = String(pathname || '').split('/');
    if ((segments.length !== 5 && segments.length !== 6)
        || segments[0] !== '' || segments[1] !== 'api'
        || segments[2] !== 'agents') return false;
    let requestedRouteKey = '';
    let requestedUserId = '';
    try {
        requestedRouteKey = decodeURIComponent(segments[3]);
        if (segments.length === 6) requestedUserId = decodeURIComponent(segments[5]);
    } catch (_) {
        return false;
    }
    if (requestedRouteKey !== routeKey) return false;
    if (segments[4] === 'settings') return segments.length === 5;
    if (segments[4] !== 'users') return false;
    return segments.length === 5 || (
        Boolean(requestedUserId)
        && !requestedUserId.includes('/')
        && !requestedUserId.includes('\\')
    );
}

function surfaceForPath(
    pathname,
    selectedSurfaces,
    agentMcpRoutes = [],
    selectedRootRouteKey = '',
) {
    const available = new Set(selectedSurfaces || []);
    if (available.has('browser-auth') && (
        AGENT_ROOT_AUTH_SUPPORT_PATHS.has(pathname)
    )) return { name: 'browser-auth', routerOwned: true };
    if (available.has('user-admin') && (
        isSelectedRootUserAdminPath(pathname, selectedRootRouteKey)
    )) return { name: 'user-admin', routerOwned: true };
    if (available.has('agent-mcp')) {
        if (isRouteMount(pathname, '/mcp')) return { name: 'agent-mcp', routerOwned: false };
        const routeKey = selectedAgentMcpRoute(pathname, agentMcpRoutes);
        if (routeKey) return { name: 'agent-mcp', routerOwned: false, routeKey };
        if (pathname === '/MCPBrowserClient.js' || isRouteMount(pathname, '/web-libs')) {
            return { name: 'agent-mcp', routerOwned: true };
        }
    }
    if (available.has('workspace-assets') && isRouteMount(pathname, '/workspace-files')) {
        return { name: 'workspace-assets', routerOwned: true };
    }
    if (available.has('blob-transfer') && (pathname === '/upload' || isRouteMount(pathname, '/blobs'))) {
        return { name: 'blob-transfer', routerOwned: true };
    }
    if (available.has('marketplace-ui') && isRouteMount(pathname, '/api/marketplace')) {
        return { name: 'marketplace-ui', routerOwned: true };
    }
    if (available.has('webchat') && isRouteMount(pathname, '/webchat')) {
        return { name: 'webchat', routerOwned: true };
    }
    if (available.has('webtty') && isRouteMount(pathname, '/webtty')) {
        return { name: 'webtty', routerOwned: true };
    }
    return null;
}

export function isReservedRouterSurface(pathname) {
    return isRouteMount(pathname, '/health')
        || isRouteMount(pathname, '/metrics')
        || isRouteMount(pathname, '/agent-card')
        || isRouteMount(pathname, '/mcp')
        || pathname === '/MCPBrowserClient.js'
        || isRouteMount(pathname, '/auth')
        || isRouteMount(pathname, '/policy')
        || pathname === '/admin'
        || pathname.startsWith('/admin/')
        || pathname === '/__agent'
        || pathname.startsWith('/__agent/')
        || isRouteMount(pathname, '/api/edge')
        || isRouteMount(pathname, '/api/agents')
        || pathname === '/api/marketplace'
        || pathname.startsWith('/api/marketplace/')
        || pathname.startsWith('/api/router/')
        || isRouteMount(pathname, '/status')
        || isRouteMount(pathname, '/webchat')
        || isRouteMount(pathname, '/webtty')
        || isRouteMount(pathname, '/web-libs')
        || isRouteMount(pathname, '/workspace-files')
        || pathname === '/upload'
        || isRouteMount(pathname, '/blobs');
}

function routerSurfacePlan({ hostSelection, host, pathname, parsedUrl, lease, snapshot, surface }) {
    return {
        matched: true,
        ok: true,
        kind: 'router-surface',
        listener: 'public',
        surface,
        host,
        hostSelection,
        pathname,
        canonicalPath: pathname,
        parsedUrl,
        forwarding: canonicalForwardingMetadata({
            snapshot,
            host,
            listener: 'public',
            hostSelection,
        }),
        lease,
        snapshot,
    };
}

function agentRootPlan({
    req,
    host,
    listener,
    pathname,
    parsedUrl,
    hostSelection,
    selectedRoot,
    routes,
    snapshot,
    lease,
    transport = 'http',
}) {
    const agent = resolveAgentPath(pathname, routes, selectedRoot, snapshot) || (selectedRoot ? null : resolveDrainingAgentPath(pathname, routes));
    if (!agent) return deny(404, 'ROUTE_NOT_FOUND', { lease, hostSelection });
    const policy = snapshotPolicy(snapshot);
    if (!policy) return deny(503, 'POLICY_GENERATION_INVALID', {
        matched: true,
        lease,
        hostSelection,
    });
    const decision = policy.evaluate({
        pathname: agent.canonicalPath,
        method: req?.method || 'GET',
        routeKey: agent.routeKey,
    });
    const forwarding = canonicalForwardingMetadata({
        snapshot,
        host,
        listener,
        hostSelection,
    });
    const common = {
        matched: true,
        ok: true,
        listener,
        host,
        hostSelection,
        pathname,
        canonicalPath: agent.canonicalPath,
        parsedUrl,
        routeKey: agent.routeKey,
        route: agent.route,
        upstreamPath: `${agent.upstreamPath}${parsedUrl.search || ''}`,
        decision,
        forwarding,
        lease,
        snapshot,
        transport,
    };
    const activeRootPlan = target => ({
        ...common,
        kind: 'agent-root',
        responsePolicy: cacheResponsePolicy(req, snapshot, agent.routeKey, agent.canonicalPath, decision.access),
        target,
    });
    // Admission can survive the primary's removal during promotion. Inspect
    // the physical member serving user-less traffic for startup diagnostics.
    let admissionRoute = agent.route;
    if (agent.route.canary?.mode === 'all' && routeAdmitted(agent.route, agent.routeKey, snapshot)) {
        try {
            admissionRoute = selectRouteRuntime({ ...agent, snapshot }).route;
        } catch {
            return deny(503, 'TARGET_INACTIVE', { matched: true, lease, hostSelection, decision });
        }
    }
    const hardwareAvailability = leaseRouteHardwareAvailability(lease, agent.routeKey, admissionRoute.container);
    const draining = !routeAdmitted(agent.route, agent.routeKey, snapshot);
    const hostPort = draining ? 0 : Number(admissionRoute.hostPort || 0);
    const activePort = Number.isInteger(hostPort) && hostPort >= 1 && hostPort <= 65535;
    // In split, the actor or task owner is still unknown. A temporarily
    // unavailable primary must not hide its healthy peer. In retiring that
    // peer may still own a task. A targetless active plan can only dispatch
    // through post-auth selection. Startup probes retain their normal owner.
    if (!draining && (!activePort || hardwareAvailability) && ['split', 'retiring'].includes(agent.route.canary?.mode)) {
        const canary = snapshot.agents?.[agent.route.canary.container];
        const candidate = activeRootPlan(null);
        if (canary?.canaryOf === agent.routeKey && canary.containerId
            && Number.isInteger(canary.hostPort) && canary.hostPort > 0 && canary.hostPort <= 65535
            && !leaseRouteHardwareAvailability(lease, agent.routeKey, agent.route.canary.container)
            && classifyAgentStartupRequest(req, { routePlan: candidate }) !== 'probe') return candidate;
    }
    if (hardwareAvailability) {
        // The logical route stays resolvable; only a terminal unavailable
        // answer is possible. Non-HTTP transports are denied outright.
        if (transport !== 'http') {
            return deny(503, 'AGENT_HARDWARE_UNAVAILABLE', {
                matched: true,
                lease,
                hostSelection,
                decision,
                hardwareAvailability,
            });
        }
        return {
            ...common,
            kind: 'agent-root-pending',
            target: null,
            diagnosticCategory: 'AGENT_HARDWARE_UNAVAILABLE',
            hardwareAvailability,
        };
    }
    // A draining route is resolved only to answer it after authorization with a
    // retryable unavailable state. It never yields its predecessor's target,
    // even when an operator drain kept the predecessor's port.
    if (!activePort) {
        const pendingCode = draining ? 'AGENT_ROUTE_DRAINING' : 'TARGET_INACTIVE';
        if (transport !== 'http') {
            return deny(503, pendingCode, { matched: true, lease, hostSelection, decision });
        }
        return {
            ...common,
            kind: 'agent-root-pending',
            target: null,
            diagnosticCategory: pendingCode,
        };
    }
    return activeRootPlan({ hostname: '127.0.0.1', hostPort });
}

export function isPrivateInterfaceAllowed(req, listenerClass = 'public') {
    // The server object determines the listener/interface class. Source-address
    // provenance is not an authorization capability for bridge or host mode.
    return listenerClass === 'private' && req?.ploinkyListenerClass === 'private';
}

export function resolveEdgeRoutePlan({
    req,
    parsedUrl = null,
    listener = 'public',
    transport = 'http',
    authorityObservationGeneration = '',
} = {}) {
    let lease;
    try {
        lease = authorityObservationGeneration
            ? captureEdgeRoutingObservationLease({
                expectedGeneration: authorityObservationGeneration,
            })
            : observedActiveLease(captureEdgeRoutingLease());
    } catch (error) {
        return deny(503, error?.code || 'EDGE_GENERATION_INACTIVE',
            error?.selectorUnverified === true ? { selectorUnverified: true } : {});
    }
    if (!authorityObservationGeneration) activeSnapshotObserver?.(lease.snapshot);
    return planForCapturedLease({ req, parsedUrl, listener, transport, lease });
}

export function planForCapturedLease({ req, parsedUrl, listener, transport, lease }) {
    const snapshot = lease.snapshot;
    const host = normalizeExactHost(req?.headers?.host);
    if (!host) return deny(400, 'MALFORMED_HOST', { lease });
    if (listener === 'private' && !isPrivateInterfaceAllowed(req, listener)) {
        return deny(403, 'PRIVATE_INTERFACE_DENIED', { lease });
    }
    let url = parsedUrl;
    try {
        url ||= new URL(req?.url || '/', `http://${host === '::1' ? '[::1]' : host}`);
    } catch (_) {
        return deny(400, 'MALFORMED_URL', { lease });
    }
    const pathname = url.pathname || '/';
    const routes = snapshot.routing?.routes || {};
    const hostSelection = classifyHost({ host, listener, snapshot });
    if (!hostSelection) return deny(421, 'UNKNOWN_HOST', { lease });
    if (hostSelection.kind === 'inactive-public') {
        return deny(503, 'HOST_SELECTOR_INACTIVE', { lease, hostSelection });
    }

    const conventionPlan = agentPortPlan({
        req,
        host,
        listener,
        parsedUrl: url,
        hostSelection,
        routes,
        snapshot,
        lease,
        transport,
    });
    if (conventionPlan) return conventionPlan;

    if (listener === 'private') {
        if (transport === 'http' && req.method === 'POST' && req.url === '/api/edge/cache' && pathname === req.url) {
            return {
                matched: true,
                ok: true,
                kind: 'private-operation',
                operation: 'cache',
                listener,
                host,
                hostSelection,
                pathname,
                parsedUrl: url,
                lease,
                snapshot,
            };
        }
        if (pathname === '/api/edge/workspace-logs') {
            if (req.method !== 'POST' || url.search) {
                return deny(400, 'WORKSPACE_LOGS_REQUEST_INVALID', { lease, hostSelection });
            }
            return {
                matched: true,
                ok: true,
                kind: 'private-operation',
                operation: 'workspace-logs',
                listener,
                host,
                hostSelection,
                pathname,
                parsedUrl: url,
                lease,
                snapshot,
            };
        }
        if (pathname === '/api/edge/workspace-metrics') {
            if (url.search !== '?follow=1') {
                return deny(400, 'WORKSPACE_METRICS_QUERY_INVALID', { lease, hostSelection });
            }
            return {
                matched: true,
                ok: true,
                kind: 'private-operation',
                operation: 'workspace-metrics',
                listener,
                host,
                hostSelection,
                pathname,
                parsedUrl: url,
                lease,
                snapshot,
            };
        }
        if (pathname === '/api/edge/runtime-origins') {
            // Exact metadata read: the raw target must be the bare path, with no
            // query (not even an empty `?`), fragment, or normalized alias.
            if (String(req?.method || '').toUpperCase() !== 'GET'
                || url.search || String(req?.url || '') !== pathname) {
                return deny(400, 'RUNTIME_ORIGINS_REQUEST_INVALID', { lease, hostSelection });
            }
            return {
                matched: true,
                ok: true,
                kind: 'private-operation',
                operation: 'runtime-origins',
                listener,
                host,
                hostSelection,
                pathname,
                parsedUrl: url,
                lease,
                snapshot,
            };
        }
        if (pathname === '/api/edge/turn-credentials') {
            return {
                matched: true,
                ok: true,
                kind: 'private-operation',
                operation: 'turn-credentials',
                listener,
                host,
                hostSelection,
                pathname,
                parsedUrl: url,
                lease,
                snapshot,
            };
        }
        if (pathname === AGENT_EXEC_PATH || pathname.startsWith(`${AGENT_EXEC_PATH}/`)) {
            // POST /api/edge/agent-exec starts a process; /<id>/stream (GET ?from=<seq>), /<id>/input (POST)
            // and /<id> (DELETE) read, feed and stop it.
            const rest = pathname.slice(AGENT_EXEC_PATH.length);
            const method = String(req?.method || '').toUpperCase();
            const match = /^\/([a-f0-9]{32})(\/stream|\/input)?$/.exec(rest);
            const valid = rest === ''
                ? method === 'POST' && !url.search
                : Boolean(match) && (match[2] === '/stream'
                    ? method === 'GET' && (!url.search || /^\?from=[0-9]{1,15}$/.test(url.search))
                    : match[2] === '/input' ? method === 'POST' && !url.search : method === 'DELETE' && !url.search);
            if (!valid) return deny(400, 'AGENT_EXEC_REQUEST_INVALID', { lease, hostSelection });
            return {
                matched: true,
                ok: true,
                kind: 'private-operation',
                operation: 'agent-exec',
                agentExec: rest === '' ? { action: 'start' }
                    : { action: match[2] === '/stream' ? 'stream' : match[2] === '/input' ? 'input' : 'kill', execId: match[1],
                        from: url.search ? Number(url.search.slice('?from='.length)) : 0 },
                listener,
                host,
                hostSelection,
                pathname,
                parsedUrl: url,
                lease,
                snapshot,
            };
        }
        if (pathname === '/api/edge/workspace-processes') {
            // GET ?follow=1, optionally &after=<epoch>.<sequence>, streams the process inventory; POST, with no
            // query, sets the monitoring switch list or hands over one file. The raw target must be exactly that.
            const method = String(req?.method || '').toUpperCase();
            const follow = /^\?follow=1(?:&after=([0-9a-f]{1,64}\.[0-9]{1,15}))?$/.exec(url.search);
            const valid = String(req?.url || '') === `${pathname}${url.search}`
                && (method === 'GET' ? Boolean(follow) : method === 'POST' && !url.search);
            if (!valid) return deny(400, 'WORKSPACE_PROCESSES_REQUEST_INVALID', { lease, hostSelection });
            return {
                matched: true,
                ok: true,
                kind: 'private-operation',
                operation: 'workspace-processes',
                workspaceProcesses: method === 'GET' ? { action: 'stream', cursor: follow[1] || null } : { action: 'request' },
                listener,
                host,
                hostSelection,
                pathname,
                parsedUrl: url,
                lease,
                snapshot,
            };
        }
        return deny(404, 'PRIVATE_ROUTE_SURFACE_DENIED', { lease, hostSelection });
    }
    // Before any public surface or agent selection.
    if (isEncodedRouterSurfaceSpelling(pathname)) {
        return deny(400, 'NONCANONICAL_ROUTER_PATH', { lease, hostSelection });
    }

    if (hostSelection.kind === 'agent-root') {
        const codingChat = isCodingChatPage(url);
        if (codingChat && !snapshot.compiled.surfaces?.[host]?.includes('webtty')) {
            return deny(404, 'ROUTE_SURFACE_DENIED', { lease, hostSelection });
        }
        const surface = codingChat ? { name: 'webtty', routerOwned: true } : surfaceForPath(
            pathname,
            snapshot.compiled.surfaces?.[host] || [],
            edgeHostServiceRoutes(snapshot, host).agentMcpRoutes,
            hostSelection.record?.routeKey,
        );
        if (surface?.routerOwned) {
            return routerSurfacePlan({
                hostSelection,
                host,
                pathname,
                parsedUrl: url,
                lease,
                snapshot,
                surface: surface.name,
            });
        }
        if (surface?.name === 'agent-mcp' && surface.routeKey) {
            return agentRootPlan({
                req,
                host,
                listener,
                pathname,
                parsedUrl: url,
                hostSelection,
                selectedRoot: null,
                routes,
                snapshot,
                lease,
                transport,
            });
        }
        const dependencyHttpRoute = selectedDependencyHttpRoute(
            pathname,
            routes,
            hostSelection.record?.routeKey,
            edgeHostServiceRoutes(snapshot, host).dependencyHttpRoutes,
            snapshot,
        );
        if (dependencyHttpRoute) {
            return agentRootPlan({
                req,
                host,
                listener,
                pathname,
                parsedUrl: url,
                hostSelection,
                selectedRoot: null,
                routes,
                snapshot,
                lease,
                transport,
            });
        }
        const rootApplication = hostSelection.record?.rootApplication;
        const applicationAdmin = Boolean(rootApplication) && isRouteMount(pathname, '/admin');
        if (isReservedRouterSurface(pathname) && !surface && !applicationAdmin) {
            return deny(404, 'ROUTE_SURFACE_DENIED', { lease, hostSelection });
        }
        // A root application serves every path the owner does not claim. The
        // owner stays the host's surface and authorization context and is
        // reachable only through its explicit `/<owner>/` mount; the
        // unqualified MCP surface (still pending above) remains the owner's.
        if (rootApplication && !surface) {
            const ownerMount = ownerMountSelection(pathname, hostSelection.record.routeKey);
            if (ownerMount === null) return deny(400, 'MALFORMED_URL', { lease, hostSelection });
            if (ownerMount === 'exact') {
                return ownerMountRedirectPlan({
                    req, host, listener, pathname, parsedUrl: url, hostSelection, snapshot, lease, transport,
                });
            }
            if (ownerMount !== 'nested') {
                // The startup probe is the Router's own answer about the route
                // generation, not a page of the application. It keeps the owner's
                // authorization context, as on a host without a root application,
                // and only a plan the startup slot will consume is returned, so it
                // never dials an agent.
                if (selectedStartupProbeRoute(pathname, edgeHostServiceRoutes(snapshot, host).agentMcpRoutes)) {
                    const probePlan = agentRootPlan({
                        req, host, listener, pathname, parsedUrl: url, hostSelection, selectedRoot: hostSelection.record, routes, snapshot, lease, transport,
                    });
                    if (classifyAgentStartupRequest(req, { routePlan: probePlan }) === 'probe') return probePlan;
                }
                return agentPortPlan({
                    req, host, listener, parsedUrl: url, hostSelection, routes, snapshot, lease, transport,
                    requestTarget: `/${AGENT_PORT_ROUTE}/${encodeURIComponent(rootApplication.routeKey)}`
                        + `/${rootApplication.port}${req?.url || `${pathname}${url.search}`}`,
                    rootMount: true,
                });
            }
        }
        return agentRootPlan({
            req,
            host,
            listener,
            pathname,
            parsedUrl: url,
            hostSelection,
            selectedRoot: hostSelection.record,
            routes,
            snapshot,
            lease,
            transport,
        });
    }

    if (hostSelection.kind === 'control' && (isRouteMount(pathname, '/webtty') || isCodingChatPage(url))) {
        return routerSurfacePlan({
            hostSelection,
            host,
            pathname,
            parsedUrl: url,
            lease,
            snapshot,
            surface: 'webtty',
        });
    }

    if (hostSelection.kind === 'managed-agent' && isReservedRouterSurface(pathname)) {
        return deny(404, 'ROUTE_SURFACE_DENIED', { lease, hostSelection });
    }
    const agentPlan = agentRootPlan({
        req,
        host,
        listener,
        pathname,
        parsedUrl: url,
        hostSelection,
        selectedRoot: null,
        routes,
        snapshot,
        lease,
        transport,
    });
    if (agentPlan.ok || agentPlan.matched || hostSelection.kind !== 'control') return agentPlan;
    return deny(404, 'ROUTE_NOT_FOUND', { lease, hostSelection });
}

// A Router-owned mount has exactly one accepted spelling: its literal path.
// A path that names such a mount only after percent-decoding is rejected, so
// authorization, surface selection and dispatch can never disagree about it.
function isEncodedRouterSurfaceSpelling(pathname) {
    if (isReservedRouterSurface(pathname)) return false;
    let current = String(pathname || '/');
    for (let pass = 0; pass < 3; pass += 1) {
        let decoded;
        try {
            decoded = decodeURIComponent(current);
        } catch (_) {
            return false;
        }
        if (decoded === current) return false;
        if (isReservedRouterSurface(decoded)) return true;
        current = decoded;
    }
    return false;
}

export function commitRoutePlan(plan) {
    return Boolean(plan?.ok && plan?.lease?.commit?.());
}

export function commitRouteGeneration(plan) {
    return Boolean(plan?.lease?.commit?.());
}

export function isActiveAgentRootPlan(plan) {
    return Boolean(plan?.ok && plan?.kind === 'agent-root');
}

export function isPendingAgentRootPlan(plan) {
    return Boolean(plan?.ok && plan?.kind === 'agent-root-pending');
}

export function isAgentRootPlan(plan, { includePending = true } = {}) {
    return isActiveAgentRootPlan(plan) || (includePending && isPendingAgentRootPlan(plan));
}

export function httpAccessForEdgeRoutePlan(plan) {
    if (!plan?.ok) return null;
    return plan.kind === 'agent-port' ? (plan.access || null) : (plan.decision || null);
}

export default {
    commitRouteGeneration,
    commitRoutePlan,
    httpAccessForEdgeRoutePlan,
    isActiveAgentRootPlan,
    isAgentRootPlan,
    isPendingAgentRootPlan,
    isPrivateInterfaceAllowed,
    normalizeExactHost,
    resolveEdgeRoutePlan,
};

// Imported here, not with the others above, so the reviewed Router reference
// lines of this file keep their positions.
import { EDGE_DENIAL_RETRY_AFTER_SECONDS } from './edgeRetryAfter.js';
import { classifyAgentStartupRequest } from './agentStartupPage.js';

export const AGENT_EXEC_PATH = '/api/edge/agent-exec';

// Denials that end when the next generation activates or a drained agent's
// replacement is committed. Clients may retry them after a short delay.
const RETRYABLE_DENIAL_CODES = new Set([
    'EDGE_GENERATION_INACTIVE',
    'HOST_SELECTOR_INACTIVE',
    'AGENT_ROUTE_DRAINING',
]);

function retryableDenial(status, code) {
    return status === 503 && RETRYABLE_DENIAL_CODES.has(code)
        ? { retryAfterSeconds: EDGE_DENIAL_RETRY_AFTER_SECONDS }
        : {};
}

// The agent-root plan of a route withdrawn by a drain. Only a direct
// `/<routeKey>/...` path resolves it; selected-root hosts already deny a
// draining root, and relay, dependency and MCP selection keep excluding it.
function resolveDrainingAgentPath(pathname, routes) {
    const segments = String(pathname || '').split('/').filter(Boolean);
    if (!segments.length) return null;
    let routeKey = '';
    try { routeKey = decodeURIComponent(segments[0]); } catch (_) { return null; }
    const route = Object.hasOwn(routes || {}, routeKey) ? routes[routeKey] : null;
    if (!route || route.disabled || route.draining !== true) return null;
    const firstSlash = pathname.indexOf('/', 1);
    return {
        routeKey,
        route,
        canonicalPath: pathname,
        upstreamPath: firstSlash < 0 ? '/' : pathname.slice(firstSlash) || '/',
    };
}

// The route key of an exact `/<routeKey>/` startup probe target on a root
// application host, limited to the agents whose MCP this host already admits.
function selectedStartupProbeRoute(pathname, routeKeys) {
    const segments = String(pathname || '').split('/');
    if (segments.length !== 3 || segments[0] !== '' || !segments[1] || segments[2] !== '') return '';
    let routeKey = '';
    try { routeKey = decodeURIComponent(segments[1]); } catch (_) { return ''; }
    return new Set(routeKeys || []).has(routeKey) ? routeKey : '';
}
