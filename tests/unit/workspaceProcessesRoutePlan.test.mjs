import assert from 'node:assert/strict';
import test from 'node:test';

import { signPrivateRouterAssertion } from '../../Agent/lib/agentAssertion.mjs';
import { createMemoryReplayCache } from '../../Agent/lib/jwtVerify.mjs';
import { planForCapturedLease } from '../../cli/server/edgeRoutePlan.js';
import { authorizePrivateRoutePlan, sendPrivateError } from '../../cli/server/privateRouter.js';
import { workspaceProcessConsumersOf } from '../../cli/sandbox/edgeGeneration.js';
import { derivePrivateAgentRequestSecret } from '../../cli/utils/security/masterKey.js';

// The planner and the caller ACL of /api/edge/workspace-processes (plan acceptance check A5, component part): which
// method and query combinations are planned, who is admitted, and that a replayed assertion is refused with 401.

const previousMasterKey = process.env.PLOINKY_MASTER_KEY;
process.env.PLOINKY_MASTER_KEY = '5'.repeat(64);
test.after(() => {
    if (previousMasterKey === undefined) delete process.env.PLOINKY_MASTER_KEY;
    else process.env.PLOINKY_MASTER_KEY = previousMasterKey;
});

const PATH = '/api/edge/workspace-processes';
const MONITOR = Object.freeze({ agentId: 'agent:fixtures/monitor', instanceId: 'monitor-instance', enableGeneration: 'monitor-generation' });
const OTHER = Object.freeze({ agentId: 'agent:fixtures/other', instanceId: 'other-instance', enableGeneration: 'other-generation' });

// A verified generation with two agents; `grants` names the manifests that declare routerAccess.workspaceProcesses.
function snapshot(grants = { monitor: true }) {
    return {
        routing: { routes: {
            monitor: { repo: 'fixtures', agent: 'monitor', container: 'monitor-container' },
            other: { repo: 'fixtures', agent: 'other', container: 'other-container' },
        } },
        manifests: Object.fromEntries(['monitor', 'other'].map((name) => [name, Object.hasOwn(grants, name) ? { routerAccess: { workspaceProcesses: grants[name] } } : {}])),
        agents: {
            'monitor-container': { type: 'agent', repoName: 'fixtures', agentName: 'monitor', instanceId: MONITOR.instanceId, enableGeneration: MONITOR.enableGeneration },
            'other-container': { type: 'agent', repoName: 'fixtures', agentName: 'other', instanceId: OTHER.instanceId, enableGeneration: OTHER.enableGeneration },
        },
        compiled: { security: {} },
    };
}

function planned(method, target, { generation = snapshot() } = {}) {
    const req = { method, url: target, headers: { host: 'host.containers.internal' }, ploinkyListenerClass: 'private', socket: {} };
    const lease = { snapshot: generation, effective: true, commit: () => true, isCurrent: () => true };
    return { req, plan: planForCapturedLease({ req, listener: 'private', transport: 'http', lease }) };
}

function signed(plan, method, body, caller) {
    const token = signPrivateRouterAssertion({
        method,
        path: plan.pathname,
        query: plan.parsedUrl.search,
        body,
        env: {
            PLOINKY_AGENT_ID: caller.agentId,
            PLOINKY_AGENT_INSTANCE_ID: caller.instanceId,
            PLOINKY_AGENT_ENABLE_GENERATION: caller.enableGeneration,
            PLOINKY_AGENT_PRIVATE_SECRET: derivePrivateAgentRequestSecret(caller.agentId, caller.instanceId, caller.enableGeneration),
        },
    });
    return { method, headers: { 'ploinky-agent-assertion': token } };
}

test('GET with ?follow=1, optionally &after=<epoch>.<sequence>, and POST with no query are planned', () => {
    for (const [method, target, workspaceProcesses] of [
        ['GET', `${PATH}?follow=1`, { action: 'stream', cursor: null }],
        ['GET', `${PATH}?follow=1&after=0123456789abcdef.42`, { action: 'stream', cursor: '0123456789abcdef.42' }],
        ['GET', `${PATH}?follow=1&after=a.0`, { action: 'stream', cursor: 'a.0' }],
        ['POST', PATH, { action: 'request' }],
    ]) {
        const { plan } = planned(method, target);
        assert.equal(plan.ok, true, `${method} ${target}`);
        assert.equal(plan.kind, 'private-operation');
        assert.equal(plan.operation, 'workspace-processes');
        assert.equal(plan.pathname, PATH);
        assert.deepEqual(plan.workspaceProcesses, workspaceProcesses);
    }
});

test('every other method and query combination is a 400 denial', () => {
    for (const [method, target] of [
        ['GET', PATH],
        ['GET', `${PATH}?`],
        ['GET', `${PATH}?follow=0`],
        ['GET', `${PATH}?follow=1&`],
        ['GET', `${PATH}?follow=1&after=`],
        ['GET', `${PATH}?follow=1&after=ab`],
        ['GET', `${PATH}?follow=1&after=AB.1`],
        ['GET', `${PATH}?follow=1&after=ab.-1`],
        ['GET', `${PATH}?follow=1&after=ab.1234567890123456`],
        ['GET', `${PATH}?follow=1&after=${'a'.repeat(65)}.1`],
        ['GET', `${PATH}?after=ab.1&follow=1`],
        ['GET', `${PATH}?follow=1&after=ab.1&x=1`],
        ['GET', `${PATH}?follow=%31`],
        ['GET', '/api/edge/./workspace-processes?follow=1'],
        ['GET', '/api/edge/x/../workspace-processes?follow=1'],
        ['POST', `${PATH}?`],
        ['POST', `${PATH}?follow=1`],
        ['POST', `${PATH}?action=policy`],
        ['PUT', PATH],
        ['DELETE', PATH],
        ['HEAD', `${PATH}?follow=1`],
        ['OPTIONS', PATH],
        ['PATCH', PATH],
    ]) {
        const { plan } = planned(method, target);
        assert.equal(plan.ok, false, `${method} ${target}`);
        assert.equal(plan.status, 400, `${method} ${target}`);
        assert.equal(plan.code, 'WORKSPACE_PROCESSES_REQUEST_INVALID', `${method} ${target}`);
    }
    // A fragment never reaches this branch: the request target is refused earlier, also with 400.
    const fragment = planned('GET', `${PATH}?follow=1#x`).plan;
    assert.equal(fragment.ok, false);
    assert.equal(fragment.status, 400);
    // A spelling that does not normalise to the path is not this operation.
    for (const target of [`${PATH}/`, `${PATH}/file`, `${PATH}x`, '/api/edge/workspace%2Dprocesses?follow=1', '/api/edge/workspace%2dprocesses']) {
        const { plan } = planned('POST', target);
        assert.equal(plan.status, 404, target);
        assert.equal(plan.code, 'PRIVATE_ROUTE_SURFACE_DENIED', target);
    }
});

test('the operation is planned only on the private listener', () => {
    const req = { method: 'GET', url: `${PATH}?follow=1`, headers: { host: 'host.containers.internal' }, socket: {} };
    const lease = { snapshot: snapshot(), effective: true, commit: () => true };
    const plan = planForCapturedLease({ req, listener: 'private', transport: 'http', lease });
    assert.equal(plan.ok, false, 'a request without the private listener class');
    assert.equal(plan.code, 'PRIVATE_INTERFACE_DENIED');
});

test('A5: a caller that holds the grant is admitted for GET and POST; one without it is refused with 403', () => {
    const body = Buffer.from('{"action":"policy","revision":1,"off":[]}');
    for (const [method, target, payload] of [['GET', `${PATH}?follow=1&after=ab.3`, Buffer.alloc(0)], ['POST', PATH, body]]) {
        const admitted = planned(method, target);
        assert.equal(authorizePrivateRoutePlan({
            req: signed(admitted.plan, method, payload, MONITOR), plan: admitted.plan, body: payload, assertionCache: createMemoryReplayCache(),
        }).agentId, MONITOR.agentId, method);

        const refused = planned(method, target);
        assert.throws(() => authorizePrivateRoutePlan({
            req: signed(refused.plan, method, payload, OTHER), plan: refused.plan, body: payload, assertionCache: createMemoryReplayCache(),
        }), (error) => error.code === 'PRIVATE_CALLER_DENIED' && error.status === 403, method);
    }
});

test('A5: nobody is admitted when no manifest declares the grant, or when it is explicitly false', () => {
    for (const grants of [{}, { monitor: false }]) {
        assert.deepEqual(workspaceProcessConsumersOf(snapshot(grants)), []);
        for (const caller of [MONITOR, OTHER]) {
            const { plan } = planned('GET', `${PATH}?follow=1`, { generation: snapshot(grants) });
            assert.throws(() => authorizePrivateRoutePlan({
                req: signed(plan, 'GET', Buffer.alloc(0), caller), plan, body: Buffer.alloc(0), assertionCache: createMemoryReplayCache(),
            }), (error) => error.code === 'PRIVATE_CALLER_DENIED' && error.status === 403, `${JSON.stringify(grants)} ${caller.agentId}`);
        }
    }
    // A non-boolean value in a stored generation grants nothing at request time.
    const { plan } = planned('GET', `${PATH}?follow=1`, { generation: snapshot({ monitor: 'yes' }) });
    assert.throws(() => authorizePrivateRoutePlan({
        req: signed(plan, 'GET', Buffer.alloc(0), MONITOR), plan, body: Buffer.alloc(0), assertionCache: createMemoryReplayCache(),
    }), (error) => error.code === 'PRIVATE_CALLER_DENIED');
});

test('A5: a replayed assertion is refused with 401, for the stream and for the file request', () => {
    const fileBody = Buffer.from(JSON.stringify({ action: 'file', id: { pid: 1, start: 2, gen: 1 }, which: 'exe', sha256: 'a'.repeat(64) }));
    for (const [method, target, payload] of [['GET', `${PATH}?follow=1`, Buffer.alloc(0)], ['POST', PATH, fileBody]]) {
        const cache = createMemoryReplayCache();
        const first = planned(method, target);
        const request = signed(first.plan, method, payload, MONITOR);
        const token = request.headers['ploinky-agent-assertion'];
        assert.equal(authorizePrivateRoutePlan({ req: request, plan: first.plan, body: payload, assertionCache: cache }).agentId, MONITOR.agentId);
        const again = planned(method, target);
        let refusal = null;
        assert.throws(() => authorizePrivateRoutePlan({
            req: { method, headers: { 'ploinky-agent-assertion': token } }, plan: again.plan, body: payload, assertionCache: cache,
        }), (error) => { refusal = error; return /already been consumed/i.test(error.message); }, method);
        // The Router answers a refused authorization with sendPrivateError (RoutingServer.js, processPrivateRequest).
        const answer = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(bytes) { this.body = JSON.parse(String(bytes)); } };
        sendPrivateError(answer, refusal);
        assert.equal(answer.status, 401, method);
        assert.equal(answer.body.ok, false);
    }
});

test('the assertion binds the query: a cursor other than the signed one is refused', () => {
    const signedFor = planned('GET', `${PATH}?follow=1&after=ab.3`);
    const sent = planned('GET', `${PATH}?follow=1&after=ab.4`);
    assert.throws(() => authorizePrivateRoutePlan({
        req: signed(signedFor.plan, 'GET', Buffer.alloc(0), MONITOR), plan: sent.plan, body: Buffer.alloc(0), assertionCache: createMemoryReplayCache(),
    }), (error) => error.status === 401);
});

test('a lease without effective availability refuses even a holder of the grant', () => {
    const { plan } = planned('GET', `${PATH}?follow=1`);
    plan.lease = { ...plan.lease, effective: null };
    assert.throws(() => authorizePrivateRoutePlan({
        req: signed(plan, 'GET', Buffer.alloc(0), MONITOR), plan, body: Buffer.alloc(0), assertionCache: createMemoryReplayCache(),
    }), (error) => error.code === 'PRIVATE_CALLER_HARDWARE_UNAVAILABLE');
});
