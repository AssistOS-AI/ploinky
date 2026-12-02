import { isDeepStrictEqual } from 'node:util';
import { isSelectorMissingObservation } from '../sandbox/edgeGeneration.js';
import { requestHasCredential } from './cdn/cdnCachePolicy.js';
import { httpAccessForEdgeRoutePlan, isReservedRouterSurface, resolveEdgeRoutePlan } from './edgeRoutePlan.js';
import { hasInternalAgentSegment } from './internalAgentPath.js';

// Only the two pre-effect checks below can signal a replan. In particular a
// proxy error, an upstream status, or a later failed commit cannot signal one.
class ReadLeaseRefusal extends Error {
    constructor(observed) {
        super('edge_generation_changed');
        this.status = 503;
        this.observed = observed;
    }
}

export function isReadLeaseRefusal(error) {
    return error instanceof ReadLeaseRefusal;
}

function ordinaryPath(value) {
    const path = value?.split('?')[0];
    return !!path && !isReservedRouterSurface(path) && !hasInternalAgentSegment(path)
        && !['/task', '/getTaskStatus', '/task/cancel', '/v1/models', '/v1/chat/completions'].includes(path);
}

function eligibleRequest(req, res, listener, requestedUrl) {
    const headers = req.headers;
    return listener === 'public' && ['GET', 'HEAD'].includes(req.method)
        && ordinaryPath(requestedUrl.pathname) && !req.upgrade && !req.aborted && !req.destroyed
        && !req.readableDidRead && !req.readableEnded && !req.readableLength && req.readableFlowing !== true
        && !req.edgeBufferedBody && !req.user && !req.session && !req.edgeAuthContext
        && !res.destroyed && !res.headersSent && !res.writableEnded && !res.getHeaderNames?.().length
        && (headers['content-length'] === undefined || headers['content-length'] === '0')
        && !Object.keys(headers).some(name => ['expect', 'transfer-encoding', 'upgrade', 'authorization',
            'proxy-authorization', 'ploinky-agent-assertion'].includes(name) || name.startsWith('x-ploinky-'))
        && !/\bupgrade\b/i.test(headers.connection || '') && !/text\/event-stream/i.test(headers.accept || '');
}

function eligiblePlan(plan) {
    if (!plan?.ok || !['agent-root', 'agent-port'].includes(plan.kind)
        || plan.transport !== 'http' || plan.listener !== 'public' || plan.route?.canary || plan.route?.draining
        || !ordinaryPath(plan.canonicalPath) || !ordinaryPath(plan.upstreamPath ?? plan.unmatchedSuffix)) return false;
    const decision = httpAccessForEdgeRoutePlan(plan);
    const record = plan.snapshot.agents?.[plan.route.container];
    return ['public', 'guest', 'authenticated'].includes(decision?.access) && !decision.publicProtocol
        && record?.type === 'agent' && !record.canaryOf && !!record.instanceId && !!record.enableGeneration
        && (['docker', 'podman'].includes(record.runtime) ? /^[a-f0-9]{64}$/i.test(record.containerId || '') : !!record.launchId)
        && record.repoName === plan.route.repo && record.agentName === plan.route.agent;
}

function readAuthority(plan) {
    const { snapshot, parsedUrl, lease, auditId, outcomeEpoch, generationDigest, ...dispatch } = plan;
    const decision = httpAccessForEdgeRoutePlan(plan);
    const staticOwner = decision.access === 'authenticated' && snapshot.routing.static?.agent;
    const owners = new Set([plan.routeKey, decision.routeKey, plan.hostSelection.record?.routeKey, staticOwner].filter(Boolean));
    const bindings = [];
    for (const key of owners) {
        const route = snapshot.routing.routes[key];
        const record = snapshot.agents[route?.container];
        if (!route || !record || route.canary || record.canaryOf) return null;
        bindings.push({ key, route, record, manifest: snapshot.manifests[key] });
    }
    return { dispatch, bindings, url: parsedUrl.href, staticOwner, surfaces: snapshot.compiled.surfaces?.[plan.host] };
}

// True when the normal handler has already answered this request. All new
// plans go back through that handler from its first plan-derived decision.
export async function serveOrdinaryRead({ req, res, requestedUrl, listener, initial, dispatch, deny }) {
    const url = req.url;
    const host = req.headers.host;
    const method = req.method;
    const untouched = () => req.url === url && req.headers.host === host && req.method === method
        && eligibleRequest(req, res, listener, requestedUrl);
    if (!untouched()) return false;
    let spent = false;
    let openStarted = false;
    function freshPlan() {
        if (spent || openStarted || !untouched()) return null;
        spent = true;
        const fresh = resolveEdgeRoutePlan({ req, parsedUrl: requestedUrl, listener });
        return eligiblePlan(fresh) && fresh.lease.commit() ? fresh : null;
    }
    let plan = initial.selectorUnverified ? freshPlan() : initial;
    if (!eligiblePlan(plan) || (initial.selectorUnverified && !readAuthority(plan))) return false;
    for (;;) {
        const checkLease = () => {
            const observed = plan.lease.observeCurrent();
            if (observed !== true) throw new ReadLeaseRefusal(observed);
            return true;
        };
        const beforeOpen = observed => {
            if (!openStarted && observed !== true) throw new ReadLeaseRefusal(observed);
            openStarted = true;
        };
        try {
            await dispatch(req, res, requestedUrl, plan, {
                beforeAuthorization: checkLease,
                beforeOpen: plan.kind === 'agent-root' && plan.decision.access === 'public' && !requestHasCredential(req)
                    ? beforeOpen : undefined,
            });
            return true;
        } catch (error) {
            if (!isReadLeaseRefusal(error)) throw error;
            const observed = error.observed;
            const missing = isSelectorMissingObservation(observed);
            const successor = !missing && observed && observed.id !== plan.lease.id
                && observed.activationId !== plan.lease.activationId;
            if (missing || successor) {
                const fresh = freshPlan();
                const sameIdentity = fresh && fresh.lease.id === plan.lease.id
                    && fresh.lease.activationId === plan.lease.activationId
                    && fresh.lease.effective.revision === plan.lease.effective.revision;
                const newIdentity = fresh && fresh.lease.id !== plan.lease.id
                    && fresh.lease.activationId !== plan.lease.activationId;
                const matches = missing ? sameIdentity || newIdentity
                    : fresh && fresh.lease.id === observed.id && fresh.lease.activationId === observed.activationId;
                if (matches) {
                    const authority = readAuthority(plan);
                    if (authority && isDeepStrictEqual(authority, readAuthority(fresh))) {
                        plan = fresh;
                        continue;
                    }
                }
            }
            if (!req.aborted && !res.destroyed && !res.writableEnded) {
                if (res.headersSent) res.end();
                else deny(res, 503, { error: 'edge_generation_changed' }, { 'Cache-Control': 'no-store' });
            }
            return true;
        }
    }
}
