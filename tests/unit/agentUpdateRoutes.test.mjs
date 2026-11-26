import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-update-route-')));
process.env.PLOINKY_WORKSPACE_ROOT = workspace;
process.env.PLOINKY_MASTER_KEY = '7'.repeat(64);
fs.mkdirSync(path.join(workspace, '.ploinky/data'), { recursive: true, mode: 0o700 });
test.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

let handleMarketplaceRoutes, __testables, AGENT_UPDATE_TOOL, AGENT_UPDATES_PATH;
let listAgentUpdateTargets, mayRequestAgentUpdates, createAgentUpdateFiles, SSO_AUTH_COOKIE_NAME;
let mintBrowserCsrfToken, deriveAgentRequestSecret, signAgentHttpAssertion, setSecretValue;

test.before(async () => {
    ({ handleMarketplaceRoutes, __testables } = await import('../../cli/server/authHandlers/marketplaceRoutes.js'));
    ({ AGENT_UPDATE_TOOL, AGENT_UPDATES_PATH, listAgentUpdateTargets, mayRequestAgentUpdates } =
        await import('../../cli/server/authHandlers/agentUpdateRoutes.mjs'));
    ({ createAgentUpdateFiles } = await import('../../cli/server/agentUpdateOperationFiles.mjs'));
    const { authService, SSO_AUTH_COOKIE_NAME: cookieName } = await import('../../cli/server/authHandlers/shared.js');
    SSO_AUTH_COOKIE_NAME = cookieName;
    ({ mintBrowserCsrfToken } = await import('../../cli/server/browserMutationSecurity.js'));
    ({ deriveAgentRequestSecret } = await import('../../cli/utils/security/masterKey.js'));
    ({ signAgentHttpAssertion } = await import('../../Agent/lib/agentAssertion.mjs'));
    ({ setSecretValue } = await import('../../cli/utils/security/encryptedSecretsFile.js'));
    authService.isConfigured = () => true;
    authService.validateSession = async id => {
        const roles = { admin: ['admin'], signedIn: ['user'], guest: ['guest'], another: ['user'] }[id];
        return roles ? { user: { id, roles } } : null;
    };
});

const origin = 'https://explorer.example.test';
const caller = 'agent:caller/worker';
const body = { action: 'update_agent', repo: 'edited', agent: 'beta', preview: false };
const terminal = { ok: true, exit: 0, outcome: 'succeeded', plan: null, restartScope: 'targeted',
    metadata: 'synced', codeActivated: true, warnings: [] };
const leaseId = 'generation';
const snapshot = {
    generation: leaseId,
    agents: { shell: { type: 'agent', agentName: 'shell', repoName: 'repo', auth: { mode: 'sso' } } },
    routing: { static: { agent: 'shell' }, routes: { shell: { agent: 'shell', repo: 'repo' } } },
};
const routePlan = {
    ok: true, kind: 'router-surface', surface: 'marketplace-ui', listener: 'public',
    hostSelection: { kind: 'agent-root', record: { routeKey: 'shell' } },
    forwarding: { protocol: 'https', authority: 'explorer.example.test' },
    snapshot, lease: { id: leaseId, activationId: 'activation', snapshot, commit: () => true },
};

class Response extends EventEmitter {
    constructor() {
        super();
        this.headers = new Map();
    }
    setHeader(name, value) { this.headers.set(name.toLowerCase(), value); }
    writeHead(code, headers = {}) {
        this.status = code;
        for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    }
    end(text) {
        this.body = JSON.parse(text);
        this.writableEnded = this.writableFinished = true;
        this.emit('finish');
    }
}

function bearer(raw, tool = AGENT_UPDATE_TOOL) {
    return signAgentHttpAssertion({ method: 'POST', path: AGENT_UPDATES_PATH, body: raw, targetAgent: 'ploinky-router', tool,
        env: { PLOINKY_AGENT_ID: caller, PLOINKY_AGENT_SECRET: deriveAgentRequestSecret(caller) } });
}

async function dispatch({
    payload = body, method = 'POST', who = 'signedIn', proof = true, token, requestOrigin = origin,
    pathname = AGENT_UPDATES_PATH, query = '', options = {}, plan = routePlan, onBehalfOf,
} = {}) {
    const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
    const request = Readable.from(method === 'POST' ? [raw] : []);
    request.method = method;
    request.headers = { host: new URL(origin).host, origin: requestOrigin };
    if (who) request.headers.cookie = `${SSO_AUTH_COOKIE_NAME}=${who}`;
    if (proof && who) request.headers['x-ploinky-browser-csrf-token'] = mintBrowserCsrfToken({
        req: request, routePlan, authContext: { boundHostRouteKey: 'shell' }, sessionId: who,
    });
    if (token) request.headers.authorization = `Bearer ${token}`;
    if (onBehalfOf !== undefined) request.headers['x-ploinky-on-behalf-of'] = onBehalfOf;
    const response = new Response();
    const seen = [];
    assert.equal(await handleMarketplaceRoutes(request, response, new URL(`${origin}${pathname}${query}`), {
        routePlan: plan,
        agentUpdateOptions: {
            enabled: () => true, agentAllowed: () => false, admit: () => {},
            operations: { takeRate: () => true, run: async input => { seen.push(input); return terminal; } },
            ...options,
        },
    }), true);
    return { ...response, seen };
}

test('non-admin and admin users apply with browser CSRF; anonymous and guest callers are denied', async () => {
    for (const who of ['signedIn', 'admin']) {
        const allowed = await dispatch({ who });
        assert.equal(allowed.status, 200);
        assert.deepEqual(allowed.body, terminal);
        assert.deepEqual(allowed.seen[0].request, {
            repo: 'edited', agent: 'beta', plan: false, fetch: false, noWrite: false, requestSource: 'browser',
        });
        assert.equal(allowed.headers.get('cache-control'), 'no-store');
    }
    const matrix = [
        [{ who: null }, 401, 'not_authenticated'],
        [{ who: 'guest' }, 401, 'not_authenticated'],
        [{ proof: false }, 403, 'browser_csrf_invalid'],
        [{ requestOrigin: 'https://wrong.example.test' }, 403, 'browser_origin_required'],
        [{ pathname: `${AGENT_UPDATES_PATH}/` }, 404, 'not_found'],
    ];
    for (const [input, status, code] of matrix) {
        const refused = await dispatch(input);
        assert.equal(refused.status, status, JSON.stringify(refused.body));
        assert.equal(refused.body.error, code);
        assert.equal(refused.seen.length, 0);
    }
});

test('A3 uses the stored workspace variable to enable both GET and POST', async () => {
    const options = { enabled: undefined };
    process.env.PLOINKY_AGENT_LIVE_UPDATES = 'enabled';
    fs.writeFileSync(path.join(workspace, '.env'), 'PLOINKY_AGENT_LIVE_UPDATES=enabled\n');
    const get = () => dispatch({ method: 'GET', options });
    const listDisabled = await get();
    assert.equal(listDisabled.status, 409);
    assert.equal(listDisabled.body.error, 'agent_updates_disabled');
    const disabled = await dispatch({ options });
    assert.equal(disabled.status, 409);
    assert.equal(disabled.body.error, 'agent_updates_disabled');
    setSecretValue('PLOINKY_AGENT_LIVE_UPDATES', 'enabled');
    assert.deepEqual((await get()).body, { ok: true, enabled: true, agents: [] });
    assert.equal((await dispatch({ options })).status, 200);
});

test('signed bearer requests bind the exact JSON, path and operation, and reject replay', async () => {
    const raw = Buffer.from(JSON.stringify(body));
    const allowed = { agentAllowed: principal => principal === caller };
    const input = { options: allowed, who: null };
    const token = bearer(raw);
    const first = await dispatch({ ...input, token, payload: raw });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.seen[0].request.requestSource, 'agent');
    for (const attempt of [
        { token, payload: raw },
        { token: bearer(raw), payload: { ...body, preview: true } },
        { token: bearer(raw, 'marketplace.read'), payload: raw },
    ]) assert.equal((await dispatch({ ...input, ...attempt })).status, 401);
    const denied = await dispatch({ ...input, options: {}, token: bearer(raw), payload: raw });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'agent_action_forbidden');
});

test('capability belongs to an exact managed or protected source with the top-level manifest flag', () => {
    const managedRepos = path.join(workspace, '.ploinky/repos');
    const managed = path.join(managedRepos, 'caller/worker');
    const untracked = path.join(workspace, 'elsewhere/worker');
    for (const directory of [managed, untracked]) fs.mkdirSync(directory, { recursive: true });
    const active = (directory, manifest = { agentUpdateRequests: true }) => ({
        routing: { routes: { worker: { repo: 'caller', agent: 'worker', hostPath: directory } } },
        manifests: { worker: manifest },
    });
    const options = { managedRepos, registered: () => [], editableSource: () => null };
    assert.equal(mayRequestAgentUpdates(caller, active(managed), options), true);
    assert.equal(mayRequestAgentUpdates(caller, active(untracked), options), false);
    assert.equal(mayRequestAgentUpdates(caller, active(managed), { ...options, editableSource: () => ({}) }), false);
    const protectedSnapshot = active(untracked);
    const neighbour = path.join(path.dirname(untracked), 'explorer');
    fs.mkdirSync(neighbour, { recursive: true });
    protectedSnapshot.routing.static = { agent: 'explorer' };
    protectedSnapshot.routing.routes.explorer = { repo: 'caller', agent: 'explorer', hostPath: neighbour };
    assert.equal(mayRequestAgentUpdates(caller, protectedSnapshot, options), true);
    assert.equal(mayRequestAgentUpdates(caller, protectedSnapshot, { ...options, editableSource: () => ({}) }), false);
    fs.writeFileSync(path.join(managed, 'manifest.json'), '{"agentUpdateRequests":true}');
    assert.equal(mayRequestAgentUpdates(caller, active(managed, { runtime: { agentUpdateRequests: true } }), options), false);
});

test('GET lists exact registered, enabled targets once across aliases', async () => {
    const root = path.join(workspace, 'editable-target');
    const enabled = path.join(root, 'agent');
    const outside = path.join(workspace, 'other/agent');
    for (const directory of [enabled, outside]) fs.mkdirSync(directory, { recursive: true });
    const live = { type: 'agent' };
    const active = {
        agents: { first: live, second: live, third: live },
        routing: { routes: {
            first: { repo: 'editable', agent: 'agent', hostPath: enabled, container: 'first' },
            second: { repo: 'editable', agent: 'agent', hostPath: enabled, container: 'second' },
            third: { repo: 'other', agent: 'agent', hostPath: outside, container: 'third' },
            missing: { repo: 'editable', agent: 'missing', hostPath: path.join(root, 'missing'), container: 'missing' },
        } },
    };
    const entries = [{ name: 'editable', path: root, robotEditable: true },
        { name: 'other', path: path.dirname(outside), robotEditable: false }];
    const agents = [{ repo: 'editable', agent: 'agent', updatable: true, drift: null }];
    assert.deepEqual(listAgentUpdateTargets(active, { entries }), agents);
    assert.deepEqual((await dispatch({ method: 'GET', options: {
        list: () => listAgentUpdateTargets(active, { entries }),
    } })).body, { ok: true, enabled: true, agents });
});

test('preview responses forward changed files and availability and keep only refusal reason codes', async () => {
    const { projectAgentUpdateResult } = await import('../../cli/server/agentUpdateResponse.mjs');
    const changedPaths = [{ path: 'worker/main.js', status: 'M' }];
    for (const fields of [{ changedPaths, changedPathsTruncated: true }, { changedPathsUnavailable: true }]) {
        const plan = { kind: 'refused', reasons: [{ code: 'host_required', detail: 'private detail' }] };
        const projected = projectAgentUpdateResult({ ...terminal, plan: { ...plan, ...fields } });
        const response = await dispatch({ payload: { ...body, preview: true }, options: {
            operations: { takeRate: () => true, run: async () => projected },
        } });
        assert.deepEqual(response.body.plan, { kind: 'refused', reasons: [{ code: 'host_required' }], ...fields });
    }
});

test('long JSON-escaped paths return a truncated preview within the existing worker result limit', () => {
    const files = createAgentUpdateFiles(workspace);
    const id = 'c'.repeat(32);
    files.begin(id, caller, body, {}, {});
    const prefix = ('\u0001'.repeat(200) + '/').repeat(10);
    const changedPaths = Array.from({ length: 500 }, (_, index) => ({ path: prefix + index, status: 'M' }));
    files.finish(id, { ...terminal, plan: { kind: 'targeted', changedPaths, changedPathsTruncated: false } });
    const plan = files.read(id, caller).result.plan;
    assert.equal(plan.changedPathsTruncated, true);
    assert.ok(plan.changedPaths.length > 0 && plan.changedPaths.length < 500);
    assert.deepEqual(plan.changedPaths, changedPaths.slice(0, plan.changedPaths.length));
});

test('8 KiB, request schema and admission failures apply before worker dispatch', async () => {
    const whitespace = size => Buffer.from(JSON.stringify(body).padEnd(size, ' '));
    assert.equal((await dispatch({ payload: whitespace(8192) })).status, 200);
    assert.equal((await dispatch({ payload: whitespace(8193) })).status, 413);
    assert.equal((await dispatch({ payload: { ...body, preview: 'true' } })).status, 400);
    for (const [code, status, outcome] of [
        ['PLOINKY_WORKSPACE_MUTATION_RESERVED', 409, 'operation_reserved'],
        ['PLOINKY_ADMISSION_LOCK_TIMEOUT', 503, 'admission_unavailable'],
    ]) {
        for (const method of ['GET', 'POST']) {
            const refused = await dispatch({ method, options: {
                admit() { throw Object.assign(new Error('private'), { code }); },
            } });
            assert.equal(refused.status, status);
            assert.equal(refused.body.outcome, outcome);
            assert.equal(refused.seen.length, 0);
        }
    }
});

test('100 listings and 100 owner polls leave the hourly budget available for 60 preview and apply POSTs', async () => {
    const files = createAgentUpdateFiles(workspace);
    const id = 'b'.repeat(32);
    const query = `?operation=${id}`;
    let started = 0;
    const options = { operations: {
        takeRate: key => files.takeRate(key, 1_000_000),
        run({ caller: owner, request }) {
            if (started++ === 0) {
                files.begin(id, owner, request, {}, {});
                files.finish(id, terminal);
            }
            return terminal;
        },
        read: (operation, owner) => files.read(operation, owner)?.result,
    } };
    const get = query => dispatch({ method: 'GET', query, options, proof: false });
    const post = (preview, who = 'signedIn') => dispatch({ payload: { ...body, preview }, who, options });
    assert.equal((await post(false)).status, 200);
    for (let i = 0; i < 100; i++) {
        assert.equal((await get('')).status, 200);
        const poll = await get(query);
        assert.equal(poll.status, 200);
        assert.deepEqual(poll.body, terminal);
    }
    for (let i = 1; i < 60; i++) assert.equal((await post(i % 2 === 1)).status, 200);
    const limited = await post(false);
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error, 'agent_update_rate_exceeded');
    assert.equal(started, 60);
    assert.equal((await get('')).status, 200);
    assert.equal((await get(query)).status, 200);
    assert.equal((await dispatch({ method: 'GET', who: 'another', query, options })).status, 404);
    assert.equal((await post(true, 'another')).status, 200);
});

test('a verified bearer claim is recorded with its caller in the operation and Router audit line', async () => {
    const { createAgentUpdateSpawner } = await import('../../cli/server/agentUpdateSpawner.mjs');
    const files = createAgentUpdateFiles(workspace);
    const jobs = [];
    const operations = createAgentUpdateSpawner({
        workspaceRoot: workspace, files, insideBox: () => true, readIdentity: () => ({}), environment: () => ({}),
        spawnChild(_executable, argv) {
            const id = argv.at(-1);
            jobs.push(files.take(id, {}));
            files.finish(id, terminal);
            const child = new EventEmitter();
            child.unref = () => {};
            queueMicrotask(() => child.emit('exit', 0));
            return child;
        },
    });
    const options = { agentAllowed: principal => principal === caller, operations };
    const send = (onBehalfOf, overrides = {}) => dispatch({
        who: null, token: bearer(Buffer.from(JSON.stringify(body))), options, onBehalfOf, ...overrides,
    });
    const onBehalfOf = 'user:another';
    assert.equal((await send(onBehalfOf)).status, 200);
    const [job] = jobs;
    assert.equal(job.callerPrincipal, caller);
    assert.equal(job.onBehalfOf, onBehalfOf);
    assert.equal(job.request.requestSource, 'agent');
    assert.ok(!Object.hasOwn(job.request, 'onBehalfOf'));
    assert.deepEqual(operations.read(job.operationId, JSON.stringify(['agent', caller])), terminal);
    assert.equal((await dispatch({ method: 'GET', who: 'another', query: `?operation=${job.operationId}`, options })).status, 404);
    assert.equal((await send(onBehalfOf, { options: { operations, agentAllowed: () => false } })).status, 403);
    assert.equal(jobs.length, 1);
    for (const header of [onBehalfOf, 'malformed browser header']) {
        assert.equal((await dispatch({ who: 'another', options, onBehalfOf: header })).status, 200);
        assert.ok(!Object.hasOwn(jobs.at(-1), 'onBehalfOf'));
        assert.ok(!Object.hasOwn(jobs.at(-1), 'callerPrincipal'));
    }
    const lines = fs.readFileSync(path.join(workspace, '.ploinky/logs/router.log'), 'utf8').trim().split('\n');
    const events = lines.map(line => JSON.parse(line)).filter(event => event.type === 'agent_update_requested');
    assert.equal(events.length, 1);
    assert.equal(events[0].operationId, job.operationId);
    assert.equal(events[0].callerPrincipal, caller);
    assert.equal(events[0].onBehalfOf, onBehalfOf);
});

test('only safe user principals up to 256 bytes can be submitted as a bearer claim', async () => {
    const submit = onBehalfOf => dispatch({ who: null, token: bearer(Buffer.from(JSON.stringify(body))),
        options: { agentAllowed: () => true }, onBehalfOf });
    assert.equal((await submit('user:' + 'a'.repeat(251))).status, 200);
    for (const invalid of ['user:' + 'a'.repeat(252), 'user:', 'agent:repo/agent', 'user:bad/id',
        'user:name\nextra', 'user:a,b', 'user:ä', ['user:first', 'user:second']]) {
        const response = await submit(invalid);
        assert.equal(response.status, 400);
        assert.equal(response.seen.length, 0);
    }
});

test('whole restart response can be retrieved only with the same authenticated caller', async () => {
    const operationId = 'a'.repeat(32);
    let owner;
    const pending = { ...terminal, exit: null, outcome: 'running', operationId, restartScope: 'whole' };
    const operations = {
        takeRate: () => true,
        async run({ caller: identified, onWhole }) {
            owner = identified;
            await onWhole(pending);
            return terminal;
        },
        read(id, identified) { return id === operationId && identified === owner ? terminal : null; },
    };
    const options = { operations };
    const result = await dispatch({ options });
    assert.equal(result.status, 202);
    assert.deepEqual(result.body, pending);
    const query = `?operation=${operationId}`;
    assert.deepEqual((await dispatch({ method: 'GET', query, options })).body, terminal);
    assert.equal((await dispatch({ method: 'GET', query, options, who: 'another' })).status, 404);
});

test('AgentMcpClient signs apply and whole-restart polling with the exact operation hash', async t => {
    const { requestMarketplace } = await import('../../Agent/client/AgentMcpClient.mjs');
    const { installGeneratedRouterRuntime } = await import('../helpers/generatedRouterRuntime.mjs');
    installGeneratedRouterRuntime({ origin: 'http://127.0.0.1:8080', tempDir: workspace, agentPrincipal: caller });
    process.env.PLOINKY_AGENT_ID = caller;
    process.env.PLOINKY_AGENT_SECRET = deriveAgentRequestSecret(caller);
    const operationId = 'e'.repeat(32);
    const calls = [];
    const rolledBack = { ...terminal, ok: false, exit: 3, outcome: 'rolled-back', codeActivated: false };
    t.mock.method(http, 'request', (options, receive) => {
        const outgoing = new EventEmitter();
        let rawBody = Buffer.alloc(0);
        outgoing.setTimeout = () => {};
        outgoing.write = bytes => { rawBody = bytes; };
        outgoing.end = () => {
            const url = new URL(options.path, 'http://localhost');
            const query = url.search.slice(1);
            const tool = options.method === 'GET' ? 'marketplace.read' : AGENT_UPDATE_TOOL;
            const verified = __testables.verifyMarketplaceAgentRequest({
                req: { headers: options.headers }, method: options.method, requestPath: url.pathname, tool, query, rawBody,
            });
            assert.equal(verified.callerPrincipal, caller);
            calls.push([options.method, url.pathname, query, tool, rawBody.toString('utf8')]);
            const response = Readable.from([Buffer.from(JSON.stringify(rolledBack))]);
            response.statusCode = 200;
            receive(response);
        };
        return outgoing;
    });
    assert.deepEqual(await requestMarketplace('POST', body, undefined, 'agent-updates'), rolledBack);
    assert.deepEqual(await requestMarketplace('GET', null, undefined, 'agent-updates', { operationId }), rolledBack);
    assert.deepEqual(calls, [
        ['POST', AGENT_UPDATES_PATH, '', AGENT_UPDATE_TOOL, JSON.stringify(body)],
        ['GET', AGENT_UPDATES_PATH, `operation=${operationId}`, 'marketplace.read', ''],
    ]);
});
