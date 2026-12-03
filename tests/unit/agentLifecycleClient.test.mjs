import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { signAgentHttpAssertion } from '../../Agent/lib/agentAssertion.mjs';
import { createMemoryReplayCache } from '../../Agent/lib/jwtVerify.mjs';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-agent-lifecycle-client-'));
const originalCwd = process.cwd();
const originalEnvironment = { ...process.env };
process.chdir(tempDir);
process.env.PLOINKY_MASTER_KEY = 'l'.repeat(64);

const suffix = `?test=${Date.now()}`;
const marketplaceModule = await import(`../../cli/server/authHandlers/marketplaceRoutes.js${suffix}`);
const { deriveAgentRequestSecret } = await import(`../../cli/utils/security/masterKey.js${suffix}`);
const { resolveGeneratedRouterOperation, loadVerifiedGeneratedRouterDescriptor } = await import('../../Agent/client/generatedRouterDescriptor.mjs');
const { installGeneratedRouterRuntime } = await import('../helpers/generatedRouterRuntime.mjs');
const { createAgentLifecycleClient } = await import('../../Agent/client/AgentLifecycleClient.mjs');
const { requestMarketplace } = await import('../../Agent/client/AgentMcpClient.mjs');

const caller = 'agent:repo/caller';
const agentEnv = {
    PLOINKY_AGENT_ID: caller,
    PLOINKY_AGENT_SECRET: deriveAgentRequestSecret(caller),
};
const AGENTS_PATH = '/api/marketplace/agents';
const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const NON_ASCII_FOLDER = 'proiecte/țară & 日本 #1';

test.after(() => {
    process.chdir(originalCwd);
    for (const key of Object.keys(process.env)) {
        if (!Object.hasOwn(originalEnvironment, key)) delete process.env[key];
    }
    Object.assign(process.env, originalEnvironment);
    fs.rmSync(tempDir, { recursive: true, force: true });
});

function signedClaims(authorization) {
    const token = String(authorization || '').replace(/^Bearer /, '');
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

// The test verifier derives the expected tool from the method and body itself,
// never from the token, so a mis-signed request is rejected like the Router does.
function expectedTool(method, body) {
    if (method === 'POST' && body?.action === 'restart_agent') return 'marketplace.restart_agent';
    if (method === 'POST' && body?.action === 'reinstall_agent') return 'marketplace.reinstall_agent';
    return 'marketplace.read';
}

async function withRouter(t, respond) {
    const requests = [];
    const replayCache = createMemoryReplayCache();
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const rawBody = Buffer.concat(chunks);
        const body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : null;
        const parsedUrl = new URL(req.url, 'http://router.invalid');
        const entry = {
            method: req.method,
            url: req.url,
            pathname: parsedUrl.pathname,
            query: parsedUrl.search ? parsedUrl.search.slice(1) : '',
            searchParams: parsedUrl.searchParams,
            body,
            claims: signedClaims(req.headers.authorization),
            verified: false,
        };
        requests.push(entry);
        try {
            marketplaceModule.__testables.verifyMarketplaceAgentRequest({
                req,
                method: req.method,
                query: entry.query,
                tool: expectedTool(req.method, body),
                requestPath: parsedUrl.pathname,
                rawBody,
                replayCache,
            });
            entry.verified = true;
        } catch {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'agent_assertion_rejected' }));
            return;
        }
        const answer = respond(entry);
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer.body));
    });
    t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    installGeneratedRouterRuntime({ origin: `http://127.0.0.1:${server.address().port}`, tempDir, agentPrincipal: caller });
    Object.assign(process.env, agentEnv);
    return requests;
}

const okAnswer = () => ({ status: 200, body: { ok: true } });

test('scope, start and read sign the lifecycle tools and return status with the parsed body', async (t) => {
    const requests = await withRouter(t, (entry) => ({ status: entry.method === 'POST' ? 202 : 200, body: { ok: true, echoed: entry.body } }));
    const client = createAgentLifecycleClient();
    const base = { agentRef: 'repo/worker', alias: 'blue', workingFolder: 'apps/one', session: SESSION, actor: { id: 'r1', label: 'Builder' } };

    const scope = await client.scope({ workingFolder: 'apps/one' });
    const restart = await client.start({ action: 'restart_agent', ...base });
    const reinstall = await client.start({ action: 'reinstall_agent', ...base });
    const read = await client.read({ operation: 'abc', session: SESSION });

    assert.deepEqual([scope.status, restart.status, reinstall.status, read.status], [200, 202, 202, 200]);
    assert.deepEqual(restart.body.echoed, { action: 'restart_agent', ...base });
    assert.deepEqual(requests.map(({ method, claims, verified }) => [method, claims.tool, verified]), [
        ['GET', 'marketplace.read', true],
        ['POST', 'marketplace.restart_agent', true],
        ['POST', 'marketplace.reinstall_agent', true],
        ['GET', 'marketplace.read', true],
    ]);
    assert.deepEqual(requests.map(({ claims }) => claims.targetAgent), Array(4).fill('ploinky-router'));
    assert.equal(requests[0].query, 'workingFolder=apps%2Fone');
    assert.equal(requests[3].query, `operation=abc&session=${SESSION}`);
});

test('the operation path has no query; the query is signed and appended to the request only', async (t) => {
    const descriptorRuntime = installGeneratedRouterRuntime({ origin: 'http://127.0.0.1:9', tempDir, agentPrincipal: caller });
    Object.assign(process.env, agentEnv);
    const descriptor = loadVerifiedGeneratedRouterDescriptor();
    assert.ok(descriptorRuntime.descriptorFile);
    assert.equal(resolveGeneratedRouterOperation(descriptor, AGENTS_PATH).pathname, AGENTS_PATH);
    assert.throws(
        () => resolveGeneratedRouterOperation(descriptor, `${AGENTS_PATH}?operation=x`),
        (error) => error.code === 'PLOINKY_ROUTER_OPERATION_INVALID',
    );

    const requests = await withRouter(t, okAnswer);
    const client = createAgentLifecycleClient();
    const result = await client.read({ operation: 'op-1', session: SESSION });

    assert.equal(result.status, 200);
    const [entry] = requests;
    assert.equal(entry.pathname, AGENTS_PATH);
    assert.equal(entry.claims.path, AGENTS_PATH);
    assert.ok(!entry.claims.path.includes('?'));
    assert.equal(entry.url, `${AGENTS_PATH}?${new URLSearchParams({ operation: 'op-1', session: SESSION }).toString()}`);
    assert.equal(entry.verified, true);
});

test('a non-ASCII workingFolder verifies in the query and in the body', async (t) => {
    const requests = await withRouter(t, okAnswer);
    const client = createAgentLifecycleClient();

    const scope = await client.scope({ workingFolder: NON_ASCII_FOLDER });
    const start = await client.start({
        action: 'restart_agent',
        agentRef: 'repo/worker',
        workingFolder: NON_ASCII_FOLDER,
        session: SESSION,
    });

    assert.equal(scope.status, 200);
    assert.equal(start.status, 200);
    assert.deepEqual(requests.map(({ verified }) => verified), [true, true]);
    assert.equal(requests[0].query, new URLSearchParams({ workingFolder: NON_ASCII_FOLDER }).toString());
    assert.equal(requests[0].searchParams.get('workingFolder'), NON_ASCII_FOLDER);
    assert.equal(requests[1].body.workingFolder, NON_ASCII_FOLDER);
    assert.equal(requests[1].query, '');
});

test('an HTTP error body is returned whole and never thrown', async (t) => {
    const conflict = {
        ok: false,
        error: 'agent_operation_in_progress',
        message: 'A restart of this agent is already in progress.',
        recoveryRequired: true,
        cause: { code: 'PLOINKY_AGENT_DRAINING' },
    };
    const requests = await withRouter(t, (entry) => (entry.method === 'POST'
        ? { status: 409, body: conflict }
        : { status: 404, body: { ok: false, error: 'operation_not_found' } }));
    const client = createAgentLifecycleClient();

    const start = await client.start({ action: 'restart_agent', agentRef: 'repo/worker', workingFolder: 'apps/one', session: SESSION });
    const read = await client.read({ operation: 'gone', session: SESSION });

    assert.equal(start.status, 409);
    assert.deepEqual(start.body, conflict);
    assert.equal(start.body.recoveryRequired, true);
    assert.deepEqual(read, { status: 404, body: { ok: false, error: 'operation_not_found' } });
    assert.equal(requests.length, 2);
});

test('negative control: a POST signed with marketplace.read is rejected by the verifier', async (t) => {
    const requests = await withRouter(t, okAnswer);
    const body = { action: 'restart_agent', agentRef: 'repo/worker', workingFolder: 'apps/one', session: SESSION };

    const misSigned = await requestMarketplace('POST', body, undefined, 'agents', {
        tool: 'marketplace.read',
        rawResponse: true,
    });
    assert.equal(misSigned.status, 401);
    assert.equal(misSigned.body.error, 'agent_assertion_rejected');
    assert.equal(requests[0].claims.tool, 'marketplace.read');
    assert.equal(requests[0].verified, false);

    const rawBody = Buffer.from(JSON.stringify(body));
    const token = signAgentHttpAssertion({
        method: 'POST',
        path: AGENTS_PATH,
        body: rawBody,
        targetAgent: marketplaceModule.MARKETPLACE_AGENT_TARGET,
        tool: 'marketplace.read',
        env: agentEnv,
    });
    assert.throws(() => marketplaceModule.__testables.verifyMarketplaceAgentRequest({
        req: { headers: { authorization: `Bearer ${token}` } },
        method: 'POST',
        tool: 'marketplace.restart_agent',
        requestPath: AGENTS_PATH,
        rawBody,
        replayCache: createMemoryReplayCache(),
    }), /tool/i);

    const client = createAgentLifecycleClient();
    assert.equal((await client.start({ action: 'restart_agent', ...body })).status, 200);
    assert.equal(requests[1].verified, true);
});

test('an unknown action is a rejected promise, before any request is signed or sent', async (t) => {
    const requests = await withRouter(t, okAnswer);
    const client = createAgentLifecycleClient();
    for (const action of [undefined, '', 'enable_agent', 'restart', 'marketplace.read', 'constructor', '__proto__']) {
        let pending;
        assert.doesNotThrow(() => { pending = client.start({ action, agentRef: 'repo/worker', workingFolder: 'a', session: SESSION }); }, String(action));
        await assert.rejects(pending, /action must be/, String(action));
    }
    assert.equal(requests.length, 0);
});

test('scope and read without their required query are rejected before anything is signed or sent', async (t) => {
    const requests = await withRouter(t, okAnswer);
    const signed = [];
    const client = createAgentLifecycleClient({ request: (...args) => { signed.push(args); return Promise.resolve({ status: 200, body: {} }); } });
    for (const input of [undefined, {}, { workingFolder: '' }, { workingFolder: null }, { workingFolder: 5 }, { workingFolder: ['a'] }]) {
        let pending;
        assert.doesNotThrow(() => { pending = client.scope(input); }, JSON.stringify(input));
        await assert.rejects(pending, /scope needs a non-empty workingFolder/, JSON.stringify(input));
    }
    for (const input of [undefined, {}, { operation: 'op-1' }, { session: SESSION }, { operation: '', session: SESSION }, { operation: 'op-1', session: '' }, { operation: 1, session: SESSION }]) {
        let pending;
        assert.doesNotThrow(() => { pending = client.read(input); }, JSON.stringify(input));
        await assert.rejects(pending, /read needs a non-empty operation and session/, JSON.stringify(input));
    }
    assert.deepEqual(signed, [], 'nothing reached the request function');
    assert.equal(requests.length, 0, 'nothing reached the Router');
    // Control: the same client with the required query sends exactly one request each.
    await client.scope({ workingFolder: 'apps/one' });
    await client.read({ operation: 'op-1', session: SESSION });
    assert.deepEqual(signed.map(([method, , , resource, options]) => [method, resource, options.query]), [
        ['GET', 'agents', { workingFolder: 'apps/one' }],
        ['GET', 'agents', { operation: 'op-1', session: SESSION }],
    ]);
});

test('caller headers cannot replace the signed authorization or the host', async (t) => {
    const requests = await withRouter(t, okAnswer);
    const result = await requestMarketplace('GET', null, undefined, 'agents', {
        headers: { authorization: 'Bearer forged', host: 'evil.invalid', 'x-extra': '1' },
        tool: 'marketplace.read',
        rawResponse: true,
    });
    assert.equal(result.status, 200);
    assert.equal(requests[0].verified, true);
});

test('the request timeout option rejects a request that never answers', async (t) => {
    const server = http.createServer(() => {});
    t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    installGeneratedRouterRuntime({ origin: `http://127.0.0.1:${server.address().port}`, tempDir, agentPrincipal: caller });
    Object.assign(process.env, agentEnv);
    const startedAt = Date.now();
    await assert.rejects(
        () => requestMarketplace('GET', null, undefined, 'agents', { timeoutMs: 50, rawResponse: true }),
        /timed out/,
    );
    assert.ok(Date.now() - startedAt < 10000);
});

test('a response that is not JSON is returned with a null body', async (t) => {
    const server = http.createServer((req, res) => {
        req.resume();
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('bad gateway');
    });
    t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    installGeneratedRouterRuntime({ origin: `http://127.0.0.1:${server.address().port}`, tempDir, agentPrincipal: caller });
    Object.assign(process.env, agentEnv);
    const client = createAgentLifecycleClient();
    assert.deepEqual(await client.scope({ workingFolder: 'apps/one' }), { status: 502, body: null });
});

test('without the new options the request still signs an empty query and the read tool', async (t) => {
    const requests = await withRouter(t, () => ({ status: 200, body: { ok: true, marketplace: { agents: [] } } }));
    const agents = await requestMarketplace('GET', null, undefined, 'agents');
    assert.deepEqual(agents, { agents: [] });
    assert.equal(requests[0].url, AGENTS_PATH);
    assert.equal(requests[0].query, '');
    assert.equal(requests[0].claims.tool, 'marketplace.read');
    await assert.rejects(
        () => requestMarketplace('POST', { action: 'restart_agent' }, undefined, 'agents'),
        (error) => error.status === 401 && error.code === 'agent_assertion_rejected',
    );
});
