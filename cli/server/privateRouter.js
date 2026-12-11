import crypto from 'node:crypto';

import { WORKSPACE_PROCESSES_BODY_MAX_BYTES } from './workspaceProcesses/requestLimits.mjs';

import { verifyJws } from '../../Agent/lib/jwtVerify.mjs';
import {
    createPartitionedReplayCache,
    legacyMinRetentionMs,
    replayRefusalStatus,
} from '../../Agent/lib/replayCache.mjs';
import { computeRchHttp, sha256RawBodyHash } from '../../Agent/lib/requestHash.mjs';
import { parseRouterOriginList } from '../../Agent/lib/routerOrigins.mjs';
import {
    PRIVATE_ROUTER_AUDIENCE,
    agentExecConsumersOf,
    principalHasEnabledIdentity,
    resolvePrivateCallerIdentity,
    workspaceProcessConsumersOf,
} from '../sandbox/edgeGeneration.js';
import { readSecretsFile } from '../utils/security/encryptedSecretsFile.js';
import { derivePrivateAgentRequestSecret } from '../utils/security/masterKey.js';
import { commitRoutePlan } from './edgeRoutePlan.js';
import { identityHardwareUnavailable, identityLeaseHardwareUnavailable } from './hardwareAvailability.mjs';
import { CACHE_OPERATOR_HEADER, CACHE_OPERATOR_PATH, verifyCacheOperatorRequest } from '../commands/cacheOperatorAssertion.js';

const PRIVATE_ASSERTION_HEADER = 'ploinky-agent-assertion';
const PRIVATE_BODY_MAX_BYTES = 10 * 1024 * 1024;
const RUNTIME_ORIGINS_PATH = '/api/edge/runtime-origins';
const RUNTIME_ORIGINS_SCHEMA_VERSION = 1;
const ACTIVATION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
// One replay quota per enabled agent, so an agent that exhausts its own quota
// is refused with 429 while every other agent keeps working.
const replayCache = createPartitionedReplayCache({
    perCallerMaxSize: 16384,
    maxSize: 131072,
    maxPartitions: 256,
    legacyMinRetentionMs: legacyMinRetentionMs({ maxTtlSeconds: 30 }),
});

export function createTurnCredentialRateLimiter({
    maximumRequests = 20,
    windowMs = 60_000,
    maximumCallers = 2_048,
} = {}) {
    const calls = new Map();
    return Object.freeze({
        consume(callerKey, nowMs = Date.now()) {
            const key = String(callerKey || '');
            if (!key) throw forbidden('TURN credential caller identity is unavailable');
            const cutoff = nowMs - windowMs;
            const recent = (calls.get(key) || []).filter((timestamp) => timestamp > cutoff);
            if (recent.length >= maximumRequests) {
                const error = new Error('TURN credential request rate exceeded');
                error.code = 'TURN_CREDENTIAL_RATE_LIMITED';
                error.status = 429;
                throw error;
            }
            recent.push(nowMs);
            calls.set(key, recent);
            if (calls.size > maximumCallers) {
                for (const [candidate, timestamps] of calls) {
                    if (!timestamps.some((timestamp) => timestamp > cutoff)) calls.delete(candidate);
                    if (calls.size <= maximumCallers) break;
                }
            }
            if (calls.size > maximumCallers) calls.delete(calls.keys().next().value);
        },
        size: () => calls.size,
    });
}

const turnCredentialRateLimiter = createTurnCredentialRateLimiter();

function unauthorized(message, code = 'PRIVATE_ASSERTION_REJECTED') {
    const error = new Error(message);
    error.code = code;
    error.status = 401;
    return error;
}

function forbidden(message, code = 'PRIVATE_CALLER_DENIED') {
    const error = new Error(message);
    error.code = code;
    error.status = 403;
    return error;
}

function parseUntrustedPayload(token) {
    const raw = String(token || '');
    if (!raw || raw.length > 16384) throw unauthorized('private agent assertion is missing or oversized');
    const parts = raw.split('.');
    if (parts.length !== 3) throw unauthorized('private agent assertion is malformed');
    try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return payload && typeof payload === 'object' ? payload : null;
    } catch (_) {
        throw unauthorized('private agent assertion payload is malformed');
    }
}

function exactCaller(entry, identity) {
    return String(entry?.agentId || '') === identity.agentId
        && String(entry?.instanceId || '') === identity.instanceId
        && String(entry?.enableGeneration || '') === identity.enableGeneration;
}

function pathAllowed(pathname, allowed) {
    if (!Array.isArray(allowed) || !allowed.length) return false;
    return allowed.some((entry) => {
        const value = String(entry || '');
        if (value.endsWith('/*')) {
            const prefix = value.slice(0, -2);
            return pathname === prefix || pathname.startsWith(`${prefix}/`);
        }
        return value === pathname;
    });
}

function callerAclForPlan(plan) {
    const security = plan.snapshot?.compiled?.security || {};
    if (plan.kind === 'private-operation') {
        if (plan.operation === 'workspace-metrics') {
            return {
                operation: plan.operation,
                callers: [],
                anyCurrentCaller: true,
                methods: ['GET'],
                paths: ['/api/edge/workspace-metrics'],
            };
        }
        if (plan.operation === 'runtime-origins') {
            // Non-secret workspace metadata: any exact current agent may read
            // it, but still only with a fresh, replay-protected assertion.
            return {
                operation: plan.operation,
                callers: [],
                anyCurrentCaller: true,
                methods: ['GET'],
                paths: [RUNTIME_ORIGINS_PATH],
            };
        }
        if (plan.operation === 'workspace-logs') {
            return {
                operation: plan.operation,
                callers: security.workspaceLogConsumers || [],
                methods: ['POST'],
                paths: ['/api/edge/workspace-logs'],
            };
        }
        if (plan.operation === 'agent-exec') {
            let callers = [];
            try { callers = agentExecConsumersOf(plan.snapshot); } catch (_) { callers = []; }
            return {
                operation: plan.operation,
                callers,
                methods: ['POST', 'GET', 'DELETE'],
                paths: ['/api/edge/agent-exec', '/api/edge/agent-exec/*'],
            };
        }
        if (plan.operation === 'workspace-processes') {
            // Holders of routerAccess.workspaceProcesses in the request's own generation; none when no manifest declares it.
            let callers = [];
            try { callers = workspaceProcessConsumersOf(plan.snapshot); } catch (_) { callers = []; }
            return {
                operation: plan.operation,
                callers,
                methods: ['GET', 'POST'],
                paths: ['/api/edge/workspace-processes'],
            };
        }
        if (plan.operation === 'turn-credentials') {
            return {
                operation: plan.operation,
                callers: security.turnCredentialConsumers || [],
                methods: ['POST'],
                paths: ['/api/edge/turn-credentials'],
            };
        }
        return null;
    }
    if (plan.kind === 'agent-port' && plan.access?.access === 'authenticated') {
        return {
            routeKey: plan.routeKey,
            callers: [],
            anyCurrentCaller: true,
            methods: ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT'],
            paths: [String(plan.pathname || '')],
        };
    }
    return null;
}

export function authorizePrivateRoutePlan({ req, plan, body = Buffer.alloc(0), assertionCache = replayCache } = {}) {
    if (!plan?.ok || plan.listener !== 'private') {
        throw forbidden('request did not resolve on the private listener', 'PRIVATE_LISTENER_REQUIRED');
    }
    if (plan.kind === 'agent-port' && plan.access?.access !== 'authenticated') {
        throw forbidden('private route policy is not effectively authenticated', 'PRIVATE_POLICY_DENIED');
    }
    const acl = callerAclForPlan(plan);
    if (!acl) throw forbidden('private route has no active caller ACL');
    const method = String(req?.method || 'GET').toUpperCase();
    const pathname = String(plan.pathname || plan.parsedUrl?.pathname || '');
    const allowedMethods = Array.isArray(acl.methods) ? acl.methods.map((value) => String(value).toUpperCase()) : [];
    if (!allowedMethods.includes(method) || !pathAllowed(pathname, acl.paths)) {
        throw forbidden('private request method/path is outside the exact ACL');
    }
    const header = req?.headers?.[PRIVATE_ASSERTION_HEADER];
    const token = Array.isArray(header) ? header[0] : String(header || '').trim();
    const untrusted = parseUntrustedPayload(token);
    const agentId = String(untrusted?.iss || '');
    const current = resolvePrivateCallerIdentity(plan.snapshot, {
        agentId,
        instanceId: untrusted?.instanceId,
        enableGeneration: untrusted?.enableGeneration,
    });
    if (!current || !current.enableGeneration) {
        if (principalHasEnabledIdentity(plan.snapshot, agentId)) {
            throw unauthorized('private assertion instance or generation is stale');
        }
        throw unauthorized('private assertion caller is not currently enabled');
    }
    // A refused or blocked caller keeps no relay authority (plan §9.4).
    // A lease that carries no effective availability cannot prove the caller available: deny. The
    // snapshot-only check applies only to a plan that has no lease at all.
    if (plan.lease && !plan.lease.effective) {
        throw forbidden('private assertion caller cannot be proven available under hardware limits', 'PRIVATE_CALLER_HARDWARE_UNAVAILABLE');
    }
    if (plan.lease
        ? identityLeaseHardwareUnavailable(plan.lease, current)
        : identityHardwareUnavailable(plan.snapshot, current)) {
        throw forbidden('private assertion caller is unavailable under hardware limits', 'PRIVATE_CALLER_HARDWARE_UNAVAILABLE');
    }
    if (!acl.anyCurrentCaller && !(acl.callers || []).some((entry) => exactCaller(entry, current))) {
        throw forbidden('private assertion caller is not in the exact ACL');
    }
    const rch = computeRchHttp({
        method,
        path: pathname,
        query: plan.parsedUrl?.search || '',
        bodyHash: sha256RawBodyHash(body),
    });
    const secret = derivePrivateAgentRequestSecret(
        agentId,
        current.instanceId,
        current.enableGeneration,
        { encoding: 'buffer' },
    );
    // The partition key is the current enabled agent; nothing is allocated
    // until verifyJws records a jti after the signature check.
    const cache = typeof assertionCache?.forCaller === 'function'
        ? assertionCache.forCaller(current.agentId)
        : assertionCache;
    let payload;
    try {
        ({ payload } = verifyJws(token, {
            secret,
            expectedAudience: PRIVATE_ROUTER_AUDIENCE,
            replayCache: cache,
            maxTtlSeconds: 30,
        }));
    } catch (error) {
        const status = replayRefusalStatus(error);
        if (status && !error.status) error.status = status;
        throw error;
    }
    if (payload?.typ !== 'private-agent-assertion'
        || payload?.iss !== agentId
        || payload?.sub !== agentId
        || payload?.instanceId !== current.instanceId
        || payload?.enableGeneration !== current.enableGeneration
        || payload?.method !== method
        || payload?.path !== pathname
        || payload?.rch !== rch) {
        throw unauthorized('private assertion request binding mismatch');
    }
    delete req.headers[PRIVATE_ASSERTION_HEADER];
    req.privateAgentIdentity = Object.freeze({ ...current });
    return req.privateAgentIdentity;
}

export function readPrivateRequestBody(req, { plan, maxBytes = PRIVATE_BODY_MAX_BYTES } = {}) {
    const limit = plan?.kind === 'private-operation' && plan.operation === 'workspace-processes'
        ? Math.min(maxBytes, WORKSPACE_PROCESSES_BODY_MAX_BYTES) : maxBytes;
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const fail = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        req.on('data', (chunk) => {
            if (settled) return;
            total += Buffer.byteLength(chunk);
            if (total > limit) {
                chunks.length = 0;
                const error = new Error('private request body exceeds limit');
                error.code = 'PRIVATE_BODY_TOO_LARGE';
                error.status = 413;
                fail(error);
                return;
            }
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks));
        });
        req.on('error', fail);
        req.on('aborted', () => fail(new Error('private request aborted')));
    });
}

function validateTurnRequest(body) {
    let parsed;
    try { parsed = JSON.parse(Buffer.from(body).toString('utf8')); } catch (_) {
        const error = new Error('TURN credential request must be JSON');
        error.status = 400;
        error.code = 'INVALID_TURN_REQUEST';
        throw error;
    }
    const roomName = String(parsed?.roomName || '').trim();
    const participantIdentity = String(parsed?.participantIdentity || '').trim();
    if (!roomName || roomName.length > 256 || !participantIdentity || participantIdentity.length > 256) {
        const error = new Error('TURN credential request requires bounded roomName and participantIdentity');
        error.status = 400;
        error.code = 'INVALID_TURN_REQUEST';
        throw error;
    }
    return { roomName, participantIdentity };
}

export function mintTurnCredentials({
    plan,
    body,
    callerIdentity,
    env = process.env,
    secretStore = { readAll: readSecretsFile },
    nowMs = Date.now(),
    rateLimiter = turnCredentialRateLimiter,
} = {}) {
    const { participantIdentity } = validateTurnRequest(body);
    const callerKey = [
        callerIdentity?.agentId,
        callerIdentity?.instanceId,
        callerIdentity?.enableGeneration,
    ].map((value) => String(value || '')).join('\u0000');
    if (callerKey.split('\u0000').some((value) => !value)) {
        throw forbidden('TURN credential minting requires the admitted exact caller identity');
    }
    rateLimiter.consume(callerKey, nowMs);
    const secretHandle = String(plan.snapshot?.desired?.turn?.sharedSecret || '').trim();
    let secrets;
    try {
        secrets = secretStore?.readAll?.();
    } catch (error) {
        const unavailable = new Error(`TURN broker secret store is unavailable: ${error?.message || error}`);
        unavailable.status = 503;
        unavailable.code = 'TURN_SECRET_STORE_UNAVAILABLE';
        throw unavailable;
    }
    const secret = secretHandle && secrets && typeof secrets === 'object' && !Array.isArray(secrets)
        && Object.prototype.hasOwnProperty.call(secrets, secretHandle)
        ? String(secrets[secretHandle] || '').trim()
        : '';
    if (!secretHandle || !secret) {
        const error = new Error('TURN broker is not configured');
        error.status = 503;
        error.code = 'TURN_BROKER_UNAVAILABLE';
        throw error;
    }
    const urls = plan.snapshot?.desired?.turn?.urls;
    if (!Array.isArray(urls) || !urls.length) {
        const error = new Error('TURN topology is unavailable');
        error.status = 503;
        error.code = 'TURN_TOPOLOGY_UNAVAILABLE';
        throw error;
    }
    const requestedTtl = Number(env.PLOINKY_TURN_CREDENTIAL_TTL_SECONDS || 600);
    const ttlSeconds = Number.isSafeInteger(requestedTtl) ? Math.max(60, Math.min(requestedTtl, 3600)) : 600;
    const expiresEpoch = Math.floor(nowMs / 1000) + ttlSeconds;
    const username = `${expiresEpoch}:${participantIdentity}`;
    const password = crypto.createHmac('sha1', secret).update(username).digest('base64');
    return {
        urls: urls.map(String),
        username,
        password,
        expiresAt: new Date(expiresEpoch * 1000).toISOString(),
    };
}

export function sendPrivateError(res, error) {
    const status = Number(error?.status || 401);
    const body = Buffer.from(JSON.stringify({ ok: false, error: error?.code || 'PRIVATE_REQUEST_REJECTED' }));
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
    });
    res.end(body);
}

export async function handlePrivateCacheRequest({
    req, res, plan, publicPort,
    purge = async options => (await import('./cdn/cachePurge.js')).purgeCacheHost(options),
    changeHold = async options => (await import('./cdn/cacheHold.js')).changeCacheHold(options),
}) {
    if (!plan?.ok || plan.listener !== 'private' || plan.kind !== 'private-operation' || plan.operation !== 'cache'
        || req.ploinkyListenerClass !== 'private' || req.method !== 'POST'
        || plan.pathname !== CACHE_OPERATOR_PATH || req.url !== CACHE_OPERATOR_PATH
        || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket?.remoteAddress)) {
        return sendPrivateError(res, forbidden('Cache operations require the private loopback listener.'));
    }
    const assertCurrent = () => {
        if (!plan.snapshot || plan.lease?.snapshot !== plan.snapshot || !commitRoutePlan(plan)) {
            throw Object.assign(new Error('Cache operation lease expired.'), { status: 503, code: 'edge_generation_changed' });
        }
        return true;
    };
    try {
        assertCurrent();
        const body = await readPrivateRequestBody(req, { maxBytes: 2048 });
        let by;
        try {
            by = verifyCacheOperatorRequest(req.headers[CACHE_OPERATOR_HEADER], body, plan.lease);
        } catch (error) {
            return sendPrivateError(res, { status: replayRefusalStatus(error) || 401, code: 'cache_operator_denied' });
        } finally {
            delete req.headers[CACHE_OPERATOR_HEADER];
        }
        let input;
        try { input = JSON.parse(body.toString('utf8')); } catch { }
        const target = input?.op === 'clear' ? 'host' : 'agent';
        if (!['clear', 'hold', 'release'].includes(input?.op) || Object.keys(input).length !== 2
            || typeof input[target] !== 'string' || !input[target]) {
            return sendPrivateError(res, { status: 400, code: 'invalid_request' });
        }
        assertCurrent();
        const context = { by, generation: plan.snapshot, assertCurrent };
        const result = input.op === 'clear'
            ? { purge: await purge({ ...context, host: input.host }) }
            : await changeHold({ ...context, op: input.op, agent: input.agent, publicPort });
        assertCurrent();
        const payload = Buffer.from(JSON.stringify(result));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.length, 'Cache-Control': 'no-store' });
        res.end(payload);
    } catch (error) {
        const status = [400, 404, 413, 503].includes(error?.status) ? error.status : 503;
        sendPrivateError(res, { status, code: 'cache_operation_refused' });
    }
}

function runtimeOriginsError(status, code, message) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    return error;
}

/**
 * The active generation's direct Router origins, derived only from the exact
 * lease snapshot captured for this request. Mutable sources and the advisory
 * topology file are never consulted, so a prepared or failed candidate cannot
 * leak into the answer.
 */
export function buildRuntimeRouterOriginsResponse(plan) {
    if (!plan?.ok || plan.listener !== 'private' || plan.kind !== 'private-operation'
        || plan.operation !== 'runtime-origins') {
        throw runtimeOriginsError(403, 'PRIVATE_LISTENER_REQUIRED', 'runtime origins require the private operation plan');
    }
    const lease = plan.lease;
    const generation = String(lease?.id || '');
    const activationId = String(lease?.activationId || '');
    if (!/^sha256:[a-f0-9]{64}$/.test(generation) || !ACTIVATION_ID_PATTERN.test(activationId)
        || lease?.snapshot !== plan.snapshot || plan.snapshot?.generation !== generation) {
        throw runtimeOriginsError(503, 'RUNTIME_ORIGINS_LEASE_INVALID', 'runtime origins require one exact active lease');
    }
    let routerOrigins;
    try {
        routerOrigins = parseRouterOriginList(plan.snapshot.routerOrigins);
    } catch (_) {
        throw runtimeOriginsError(503, 'RUNTIME_ORIGINS_INVALID', 'active generation Router origins are invalid');
    }
    return {
        schemaVersion: RUNTIME_ORIGINS_SCHEMA_VERSION,
        authorizationGeneration: generation,
        activationId,
        routerOrigins: [...routerOrigins],
    };
}

/**
 * Reply to an already authorized runtime-origins request. The lease is
 * revalidated synchronously immediately before the response is written, so a
 * selector change after capture returns 503 rather than a retired answer.
 */
export function sendRuntimeRouterOrigins(res, {
    plan,
    body = Buffer.alloc(0),
    callerIdentity = null,
    audit = () => {},
} = {}) {
    let envelope;
    try {
        if (!Buffer.isBuffer(body) || body.length !== 0) {
            throw runtimeOriginsError(400, 'RUNTIME_ORIGINS_REQUEST_INVALID', 'runtime origins request has a body');
        }
        envelope = buildRuntimeRouterOriginsResponse(plan);
    } catch (error) {
        audit('runtime_origins_rejected', { code: error?.code || 'RUNTIME_ORIGINS_FAILED' });
        sendPrivateError(res, error);
        return false;
    }
    const payload = Buffer.from(JSON.stringify(envelope));
    if (!commitRoutePlan(plan)) {
        audit('runtime_origins_rejected', { code: 'edge_generation_changed' });
        sendPrivateError(res, runtimeOriginsError(503, 'edge_generation_changed', 'edge generation changed'));
        return false;
    }
    res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        'Cache-Control': 'no-store',
    });
    res.end(payload);
    audit('runtime_origins_served', {
        callerAgentId: String(callerIdentity?.agentId || ''),
        generation: envelope.authorizationGeneration,
        origins: envelope.routerOrigins.length,
    });
    return true;
}

export {
    PRIVATE_ASSERTION_HEADER,
    RUNTIME_ORIGINS_PATH,
    RUNTIME_ORIGINS_SCHEMA_VERSION,
    replayCache as privateAssertionReplayCache,
};

export default {
    authorizePrivateRoutePlan,
    buildRuntimeRouterOriginsResponse,
    mintTurnCredentials,
    readPrivateRequestBody,
    sendPrivateError,
    sendRuntimeRouterOrigins,
};
