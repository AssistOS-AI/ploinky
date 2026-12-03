import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

// Marketplace Restart and Reinstall asked for by an agent that holds the
// lifecycle capability: admission matrix (AC2), receipts, scope-only read and
// the record of the last action (AC3). The workers are stubs; every other rule
// runs for real against a temporary workspace.

const workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'marketplace-delegated-'));
const previousCwd = process.cwd();
const previousKey = process.env.PLOINKY_MASTER_KEY;
const previousRoot = process.env.PLOINKY_WORKSPACE_ROOT;
process.chdir(workspace);
process.env.PLOINKY_MASTER_KEY = '7'.repeat(64);
process.env.PLOINKY_WORKSPACE_ROOT = workspace;

const at = (...parts) => path.join(workspace, ...parts);
const mkdir = (...parts) => fs.mkdirSync(at(...parts), { recursive: true });
const writeJson = (value, ...parts) => fs.writeFileSync(at(...parts), JSON.stringify(value));
mkdir('.ploinky', 'repos', 'fx', 'caller');
mkdir('.ploinky', 'repos', 'fx', 'helper');
mkdir('fx', 'caller');
mkdir('proj', 'alpha', 'code');
mkdir('proj', 'beta');
mkdir('other', 'gamma');
writeJson({}, 'proj', 'alpha', 'manifest.json');
writeJson({ profiles: { default: { preinstall: 'echo from-the-host' } } }, 'proj', 'beta', 'manifest.json');
writeJson({}, 'other', 'gamma', 'manifest.json');
// Targets whose early profile check refuses: nested Podman, a GPU, an unparseable manifest.
for (const name of ['delta', 'eps', 'zeta']) mkdir('risky', name);
writeJson({ containerSecurity: { nestedPodman: true } }, 'risky', 'delta', 'manifest.json');
writeJson({ containerSecurity: { gpu: true } }, 'risky', 'eps', 'manifest.json');
fs.writeFileSync(at('risky', 'zeta', 'manifest.json'), '{not json');

const { handleMarketplaceRoutes, __testables } = await import('../../cli/server/authHandlers/marketplaceRoutes.js');
const lifecycle = await import('../../cli/server/authHandlers/marketplaceAgentLifecycle.mjs');
const { createMarketplaceLifecycleRecords } = await import('../../cli/server/authHandlers/marketplaceLifecycleRecords.mjs');
const rules = await import('../../cli/sandbox/delegatedLifecycle.mjs');
const { authService, SSO_AUTH_COOKIE_NAME } = await import('../../cli/server/authHandlers/shared.js');
const { mintBrowserCsrfToken } = await import('../../cli/server/browserMutationSecurity.js');
const { signAgentHttpAssertion } = await import('../../Agent/lib/agentAssertion.mjs');
const { deriveAgentRequestSecret } = await import('../../cli/utils/security/masterKey.js');

const sessions = {
    admin: { sessionId: 'admin', user: { id: 'admin-id', username: 'Ada', roles: ['admin'] } },
    member: { sessionId: 'member', user: { id: 'member-id', username: 'Mel', roles: ['user'] } },
};
const originalConfigured = authService.isConfigured;
const originalValidate = authService.validateSession;
authService.isConfigured = () => true;
authService.validateSession = async (id) => sessions[id] || null;
// Every record store of this file; their queued writes finish before the workspace is removed.
const stores = [];
const newStore = (options) => { const store = createMarketplaceLifecycleRecords(options); stores.push(store); return store; };
test.after(async () => {
    await Promise.all(stores.map(store => store.flush()));
    authService.isConfigured = originalConfigured;
    authService.validateSession = originalValidate;
    process.chdir(previousCwd);
    if (previousKey === undefined) delete process.env.PLOINKY_MASTER_KEY; else process.env.PLOINKY_MASTER_KEY = previousKey;
    if (previousRoot === undefined) delete process.env.PLOINKY_WORKSPACE_ROOT; else process.env.PLOINKY_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(workspace, { recursive: true, force: true });
});

const CAPABLE = 'agent:fx/caller';
const OTHER = 'agent:fx/helper';
const S1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const S2 = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const AGENTS_PATH = '/api/marketplace/agents';
const REPOS = at('.ploinky', 'repos');

const record = (repoName, agentName, extra = {}) => ({ type: 'agent', repoName, agentName, instanceId: `${agentName}-i`, enableGeneration: `${agentName}-g`, runMode: 'isolated', ...extra });
const ALIASES = Array.from({ length: 17 }, (_, index) => `a${index + 1}`);
const registry = () => ({
    ...Object.fromEntries(ALIASES.map(alias => [`c_alpha_${alias}`, record('proj', 'alpha', { alias })])),
    c_alpha: record('proj', 'alpha'),
    c_beta: record('proj', 'beta'),
    c_gamma: record('other', 'gamma'),
    c_delta: record('risky', 'delta'),
    c_eps: record('risky', 'eps'),
    c_zeta: record('risky', 'zeta'),
    'caller-c': record('fx', 'caller'),
    'helper-c': record('fx', 'helper'),
    shell: record('repo', 'shell', { auth: { mode: 'sso' } }),
});
function snapshotOf({ flag = true, callerHostPath = at('.ploinky', 'repos', 'fx', 'caller') } = {}) {
    const agents = registry();
    return {
        generation: 'g',
        agents,
        routing: { static: { agent: 'shell' }, routes: {
            shell: { agent: 'shell', repo: 'repo', container: 'shell' },
            alpha: { repo: 'proj', agent: 'alpha', container: 'c_alpha', hostPath: at('proj', 'alpha') },
            ...Object.fromEntries(ALIASES.map(alias => [alias, { repo: 'proj', agent: 'alpha', alias, container: `c_alpha_${alias}`, hostPath: at('proj', 'alpha') }])),
            beta: { repo: 'proj', agent: 'beta', container: 'c_beta', hostPath: at('proj', 'beta') },
            gamma: { repo: 'other', agent: 'gamma', container: 'c_gamma', hostPath: at('other', 'gamma') },
            ...Object.fromEntries(['delta', 'eps', 'zeta'].map(name => [name, { repo: 'risky', agent: name, container: `c_${name}`, hostPath: at('risky', name) }])),
            caller: { repo: 'fx', agent: 'caller', container: 'caller-c', hostPath: callerHostPath },
            helper: { repo: 'fx', agent: 'helper', container: 'helper-c', hostPath: at('.ploinky', 'repos', 'fx', 'helper') },
        } },
        manifests: {
            alpha: {}, beta: {}, gamma: {}, helper: {}, delta: {}, eps: {}, zeta: {}, ...Object.fromEntries(ALIASES.map(alias => [alias, {}])),
            caller: flag === null ? {} : { routerAccess: { agentLifecycle: flag } },
        },
    };
}
const plan = (snapshot = snapshotOf()) => ({ ok: true, kind: 'router-surface', surface: 'marketplace-ui', listener: 'public', hostSelection: { kind: 'agent-root', record: { routeKey: 'shell' } }, forwarding: { protocol: 'https', authority: 'explorer.example.test' }, snapshot, lease: { id: 'g', snapshot, commit: () => true } });

function mockResponse() {
    const res = { status: 0, headers: {}, body: undefined };
    res.setHeader = (key, value) => { res.headers[key.toLowerCase()] = value; };
    res.writeHead = (status) => { res.status = status; };
    res.end = (value) => { res.body = value === undefined ? undefined : JSON.parse(value); res.ended = true; };
    // Every repository-prefetch read and container inventory first registers a
    // close listener on the response; a read that does neither registers none.
    res.onceCalls = [];
    res.once = (event) => { res.onceCalls.push(event); return res; };
    res.removeListener = () => res;
    return res;
}

const agentEnv = principal => ({ PLOINKY_AGENT_ID: principal, PLOINKY_AGENT_SECRET: deriveAgentRequestSecret(principal) });
const postToken = (principal, bytes, action, tool = `marketplace.${action}`) => signAgentHttpAssertion({
    method: 'POST', path: AGENTS_PATH, body: bytes, targetAgent: 'ploinky-router', tool, env: agentEnv(principal),
});
const getToken = (principal, query) => signAgentHttpAssertion({
    method: 'GET', path: AGENTS_PATH, query, targetAgent: 'ploinky-router', tool: 'marketplace.read', env: agentEnv(principal),
});

// The shared fixture of one test: worker stubs, record store, log and counters.
function harness({ restart, reinstall, records, prod = false, snapshot, registryOf = registry } = {}) {
    const state = {
        worker: [],
        logs: [],
        containers: 0,
        prod,
        snapshot: snapshot || snapshotOf(),
        records: records || newStore({ file: at('.ploinky', 'data', `records-${Math.random()}.json`), warn: () => {} }),
        gate: null,
    };
    const stub = kind => async (data, ...rest) => {
        assert.equal(rest.length, 0, 'the handler passes the worker one argument');
        state.worker.push([kind, structuredClone(data)]);
        const custom = kind === 'restart' ? restart : reinstall;
        if (custom) return custom(data);
        if (state.gate) await state.gate;
        return {};
    };
    state.lifecycleAction = __testables.createMarketplaceLifecycleAction({ commit: () => true }, { restart: stub('restart'), reinstall: stub('reinstall') });
    state.options = (routePlan) => ({
        routePlan,
        agentListOptions: { summaries: [{ agents: [{ repo: 'proj', name: 'alpha', about: '-', manifest: {} }] }], registry: registryOf() },
        loadAgentRegistry: registryOf,
        collectContainers: async () => { state.containers += 1; return []; },
        enableAgentAction: () => assert.fail('a lifecycle action must not enable'),
        disableAgentAction: () => assert.fail('a lifecycle action must not disable'),
        lifecycleAction: state.lifecycleAction,
        admitLifecycle: async target => lifecycle.admitLifecycleTarget(target, { loadRegistry: registryOf, readManifest: () => ({}) }),
        readProd: () => state.prod,
        lifecycleRecords: state.records,
        logLifecycle: (type, data) => state.logs.push({ type, ...data }),
        reposDir: REPOS,
        workspaceRoot: workspace,
    });
    // POST from an agent (bearer: true for a token that does not verify) or a browser session.
    state.post = async (body, { principal = CAPABLE, bearer, session, tool, prefer = false } = {}) => {
        const bytes = Buffer.from(JSON.stringify(body));
        const req = Readable.from([bytes]);
        req.method = 'POST';
        req.headers = { host: 'explorer.example.test', origin: 'https://explorer.example.test', ...(prefer ? { prefer: 'respond-async' } : {}) };
        const routePlan = plan(state.snapshot);
        if (session !== undefined) {
            req.headers.cookie = `${SSO_AUTH_COOKIE_NAME}=${session}`;
            req.session = sessions[session];
            req.headers['x-ploinky-browser-csrf-token'] = mintBrowserCsrfToken({ req, routePlan: plan(), authContext: { boundHostRouteKey: 'shell' }, sessionId: session });
        } else if (bearer !== false) {
            const token = bearer === true ? 'not-a-real-assertion' : typeof bearer === 'string' ? bearer : postToken(principal, bytes, body.action, tool);
            req.headers.authorization = `Bearer ${token}`;
        }
        const res = mockResponse();
        await handleMarketplaceRoutes(req, res, new URL(`https://explorer.example.test${AGENTS_PATH}`), state.options(routePlan));
        return res;
    };
    // GET from an agent (query signed) or a browser session.
    state.get = async (params, { principal = CAPABLE, session, bearer } = {}) => {
        const query = new URLSearchParams(params).toString();
        const req = Readable.from([]);
        req.method = 'GET';
        req.headers = { host: 'explorer.example.test', origin: 'https://explorer.example.test' };
        if (session !== undefined) {
            req.headers.cookie = `${SSO_AUTH_COOKIE_NAME}=${session}`;
            req.session = sessions[session];
        } else {
            req.headers.authorization = `Bearer ${bearer === true ? 'not-a-real-assertion' : getToken(principal, query)}`;
        }
        const res = mockResponse();
        const options = state.options(plan(state.snapshot));
        if (params.workingFolder !== undefined && session === undefined) options.agentListOptions = {}; // a listing would collect containers
        await handleMarketplaceRoutes(req, res, new URL(`https://explorer.example.test${AGENTS_PATH}${query ? `?${query}` : ''}`), options);
        return res;
    };
    return state;
}

const settle = async () => { for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
function deferred() {
    let resolve; let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}
const alphaBody = (extra = {}) => ({ action: 'restart_agent', agentRef: 'proj/alpha', workingFolder: 'proj', session: S1, actor: { id: 'actor-1', label: 'Builder' }, ...extra });
const admittedAlpha = () => rules.admitDelegatedSources({ workingFolder: 'proj', workspaceRoot: workspace, agentDir: at('proj', 'alpha'), agentRef: 'proj/alpha', callerPrincipal: CAPABLE });

// AC2 -------------------------------------------------------------------------

for (const action of ['restart_agent', 'reinstall_agent']) {
    const kind = action === 'restart_agent' ? 'restart' : 'reinstall';

    test(`${action}: a capable managed agent in its folder is accepted and the worker receives the admitted sources`, async () => {
        const h = harness();
        const res = await h.post(alphaBody({ action }));
        assert.equal(res.status, 202, JSON.stringify(res.body));
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.deepEqual({ ...res.body.operation, id: undefined }, { id: undefined, action, agentRef: 'proj/alpha', alias: '', state: 'pending' });
        await settle();
        assert.deepEqual(h.worker, [[kind, {
            agentRef: 'proj/alpha', alias: '',
            delegatedLifecycle: { workingFolder: 'proj', callerPrincipal: CAPABLE, admitted: structuredClone(admittedAlpha()) },
        }]]);
        assert.equal(h.worker[0][1].delegatedLifecycle.admitted.codePath.path, at('proj', 'alpha', 'code'));
    });

    test(`${action}: refusals of the admission matrix never reach the worker`, async () => {
        const h = harness();
        const cases = [
            ['anonymous', { body: alphaBody({ action }), options: { bearer: false } }, 401, 'not_authenticated'],
            ['member', { body: alphaBody({ action }), options: { session: 'member' } }, 403, 'admin_required'],
            ['unverifiable bearer', { body: alphaBody({ action }), options: { bearer: true } }, 401, 'agent_assertion_rejected'],
            ['assertion signed for the read tool', { body: alphaBody({ action }), options: { tool: 'marketplace.read' } }, 401, 'agent_assertion_rejected'],
            ['assertion signed for the other lifecycle tool', { body: alphaBody({ action }), options: { tool: action === 'restart_agent' ? 'marketplace.reinstall_agent' : 'marketplace.restart_agent' } }, 401, 'agent_assertion_rejected'],
            ['other agent', { body: alphaBody({ action }), options: { principal: OTHER } }, 403, 'agent_action_forbidden'],
            ['out of folder', { body: alphaBody({ action, agentRef: 'other/gamma' }) }, 403, 'agent_outside_working_folder'],
            ['self target', { body: alphaBody({ action, agentRef: 'fx/caller' }) }, 403, 'agent_lifecycle_self_target'],
            ['missing session', { body: alphaBody({ action, session: undefined }) }, 400, 'session_required'],
            ['malformed session', { body: alphaBody({ action, session: S1.toUpperCase() }) }, 400, 'session_required'],
            ['empty folder', { body: alphaBody({ action, workingFolder: '' }) }, 400, 'invalid_working_folder'],
            ['dot folder', { body: alphaBody({ action, workingFolder: '.' }) }, 400, 'invalid_working_folder'],
            ['controller folder', { body: alphaBody({ action, workingFolder: '.ploinky/repos' }) }, 400, 'invalid_working_folder'],
            ['parent folder', { body: alphaBody({ action, workingFolder: 'proj/../..' }) }, 400, 'invalid_working_folder'],
            ['folder before an unknown agent', { body: alphaBody({ action, agentRef: 'proj/unknown', workingFolder: 'missing' }) }, 400, 'invalid_working_folder'],
            ['unknown agent', { body: alphaBody({ action, agentRef: 'proj/unknown' }) }, 409, 'agent_not_enabled'],
            ['host hook', { body: alphaBody({ action, agentRef: 'proj/beta' }) }, 409, 'host_hook_refused'],
        ];
        for (const [label, { body, options = {} }, status, code] of cases) {
            const res = await h.post(body, options);
            assert.equal(res.status, status, `${label}: ${JSON.stringify(res.body)}`);
            assert.equal(res.body.error, code, label);
        }
        await settle();
        assert.deepEqual(h.worker, []);
    });

    test(`${action}: every caller-rule refusal has the same answer and no refused log line`, async () => {
        const answers = [];
        for (const [label, snapshot, principal] of [
            ['flag removed from the snapshot', snapshotOf({ flag: null }), CAPABLE],
            ['flag false', snapshotOf({ flag: false }), CAPABLE],
            ['capable from a workspace checkout', snapshotOf({ callerHostPath: at('fx', 'caller') }), CAPABLE],
            ['no route of the caller', snapshotOf(), 'agent:fx/nobody'],
            ['no capability', snapshotOf(), OTHER],
        ]) {
            const h = harness({ snapshot });
            const res = await h.post(alphaBody({ action }), { principal });
            await settle();
            assert.equal(res.status, 403, label);
            answers.push(res.body);
            assert.deepEqual(h.worker, [], label);
            assert.deepEqual(h.logs, [], label);
        }
        assert.ok(answers.every(body => JSON.stringify(body) === JSON.stringify(answers[0])), JSON.stringify(answers));
        assert.equal(answers[0].error, 'agent_action_forbidden');
        // The control: the same request with the flag in a managed generation reaches the worker.
        const h = harness();
        assert.equal((await h.post(alphaBody({ action }))).status, 202);
        await settle();
        assert.equal(h.worker.length, 1);
    });

    test(`${action}: under PROD the administrator and every agent row are refused before any worker`, async () => {
        const h = harness({ prod: true });
        for (const [label, options] of [
            ['admin', { session: 'admin' }],
            ['capable agent', {}],
            ['other agent', { principal: OTHER }],
            ['unverifiable bearer', { bearer: true }],
        ]) {
            const res = await h.post(alphaBody({ action }), options);
            assert.equal(res.status, 403, label);
            assert.deepEqual(res.body, { ok: false, error: 'disabled_in_production', resource: 'agents', action }, label);
        }
        // A session that fails the administrator check keeps its own answer.
        assert.equal((await h.post(alphaBody({ action }), { session: 'member' })).body.error, 'admin_required');
        await settle();
        assert.deepEqual(h.worker, []);
    });
}

test('an administrator request is unchanged: no delegated option, and agent body fields are not read', async () => {
    const h = harness();
    const res = await h.post({ ...alphaBody(), workingFolder: '../outside', session: 'not-a-session', actor: { id: 'x', label: 'y' } }, { session: 'admin', prefer: true });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await settle();
    assert.deepEqual(h.worker, [['restart', { agentRef: 'proj/alpha', alias: '' }]]);
    const sync = await h.post({ action: 'reinstall_agent', agentRef: 'proj/beta', workingFolder: 'other' }, { session: 'admin' });
    assert.equal(sync.status, 200, 'an administrator may restart an agent that declares a host hook');
    assert.deepEqual(h.worker[1], ['reinstall', { agentRef: 'proj/beta', alias: '' }]);
});

test('an agent request is always asynchronous, with or without Prefer', async () => {
    const h = harness();
    const res = await h.post(alphaBody(), { prefer: false });
    assert.equal(res.status, 202);
    assert.equal(res.headers['retry-after'], '2');
    assert.equal(res.headers['preference-applied'], undefined);
    await settle();
});

// AC3 -------------------------------------------------------------------------

test('receipts: only the agent and conversation session that started an operation read it', async () => {
    const h = harness();
    const gate = deferred();
    h.gate = gate.promise;
    const started = await h.post(alphaBody());
    assert.equal(started.status, 202);
    const id = started.body.operation.id;
    await settle();
    const own = await h.get({ operation: id, session: S1 });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.headers['cache-control'], 'no-store');
    assert.equal(own.body.operation.state, 'pending');
    for (const [label, params, options] of [
        ['another session', { operation: id, session: S2 }, {}],
        ['another agent', { operation: id, session: S1 }, { principal: OTHER }],
        ['an unknown id', { operation: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', session: S1 }, {}],
        ['an administrator session', { operation: id }, { session: 'admin' }],
    ]) {
        const res = await h.get(params, options);
        assert.equal(res.status, 404, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.error, 'operation_not_found', label);
    }
    assert.equal((await h.get({ operation: id }, {})).body.error, 'session_required');
    assert.equal((await h.get({ operation: id, session: 'x' }, {})).status, 400);
    assert.equal((await h.get({ operation: id, session: S1 }, { bearer: true })).status, 401);
    gate.resolve();
    await settle();
    const done = await h.get({ operation: id, session: S1 });
    assert.equal(done.body.operation.state, 'succeeded');
});

test('a running operation is never joined: every second request of that instance is 409', async () => {
    const h = harness();
    const gate = deferred();
    h.gate = gate.promise;
    const first = await h.post(alphaBody());
    assert.equal(first.status, 202);
    await settle();
    for (const [label, body, options] of [
        ['same session', alphaBody(), {}],
        ['same session, other action', alphaBody({ action: 'reinstall_agent' }), {}],
        ['another session', alphaBody({ session: S2 }), {}],
        ['administrator, asynchronous', { action: 'restart_agent', agentRef: 'proj/alpha' }, { session: 'admin', prefer: true }],
        ['administrator, synchronous', { action: 'restart_agent', agentRef: 'proj/alpha' }, { session: 'admin' }],
    ]) {
        const res = await h.post(body, options);
        assert.equal(res.status, 409, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.error, 'agent_operation_in_progress', label);
    }
    const outside = await h.post(alphaBody({ agentRef: 'other/gamma' }));
    assert.deepEqual([outside.status, outside.body.error], [403, 'agent_outside_working_folder']);
    assert.equal(h.worker.length, 1);
    gate.resolve();
    await settle();
});

test('an agent request during an administrator operation is 409, never a join', async () => {
    const h = harness();
    const gate = deferred();
    h.gate = gate.promise;
    assert.equal((await h.post({ action: 'restart_agent', agentRef: 'proj/alpha' }, { session: 'admin', prefer: true })).status, 202);
    await settle();
    const res = await h.post(alphaBody());
    assert.deepEqual([res.status, res.body.error], [409, 'agent_operation_in_progress']);
    gate.resolve();
    await settle();
});

test('the scope-only read lists the instances in the folder without listing, inventory or record', async () => {
    const h = harness();
    // A record exists, and must not appear in the scope read.
    h.records.record({ agentRef: 'proj/alpha', alias: '' }, { action: 'restart_agent', result: 'succeeded', at: new Date().toISOString(), actor: { kind: 'admin', user: 'Ada' } });
    const res = await h.get({ workingFolder: 'proj' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers['cache-control'], 'no-store');
    const available = alias => ({ ref: 'proj/alpha', alias, restart: { available: true }, reinstall: { available: true } });
    assert.deepEqual(res.body, { ok: true, lifecycleScope: { available: true, agents: [
        available(''), ...[...ALIASES].sort().map(available),
        { ref: 'proj/beta', alias: '', restart: { available: false, reason: 'host_hook_refused' }, reinstall: { available: false, reason: 'host_hook_refused' } },
    ] } });
    assert.equal(h.containers, 0, 'no container inventory');
    assert.deepEqual(res.onceCalls, [], 'no repository prefetch and no inventory slot: nothing waited on the response');
    assert.doesNotMatch(JSON.stringify(res.body), /lastLifecycle|Ada/);
    for (const [label, params, options, prod, reason] of [
        ['production', { workingFolder: 'proj' }, {}, true, 'production'],
        ['other agent', { workingFolder: 'proj' }, { principal: OTHER }, false, 'caller_not_permitted'],
        ['controller folder', { workingFolder: '.ploinky' }, {}, false, 'invalid_working_folder'],
        ['empty folder', { workingFolder: '' }, {}, false, 'invalid_working_folder'],
    ]) {
        h.prod = prod;
        const answer = await h.get(params, options);
        assert.deepEqual(answer.body, { ok: true, lifecycleScope: { available: false, reason, agents: [] } }, label);
        assert.deepEqual(answer.onceCalls, [], label);
    }
    h.prod = false;
    assert.equal((await h.get({ workingFolder: 'proj' }, { bearer: true })).status, 401);
    assert.equal(h.containers, 0);
    // While an operation runs, its instance names it.
    const gate = deferred();
    h.gate = gate.promise;
    await h.post(alphaBody());
    await settle();
    const running = await h.get({ workingFolder: 'proj' });
    assert.equal(running.body.lifecycleScope.agents[0].pendingAction, 'restart_agent');
    gate.resolve();
    await settle();
    // A session caller's workingFolder is ignored: the ordinary listing.
    const browser = await h.get({ workingFolder: 'proj' }, { session: 'member' });
    assert.ok(browser.body.marketplace, JSON.stringify(browser.body));
    // Control: the ordinary listing does prefetch repositories and collect containers.
    assert.ok(browser.onceCalls.includes('close'), JSON.stringify(browser.onceCalls));
    assert.ok(h.containers > 0);
});

test('the last action is recorded and logged, and listed for administrators only', async () => {
    const h = harness();
    const res = await h.post(alphaBody());
    const id = res.body.operation.id;
    await settle();
    await h.records.flush();
    const admin = await h.get({}, { session: 'admin' });
    const [instance] = admin.body.marketplace.agents.find(agent => agent.ref === 'proj/alpha').instances;
    assert.deepEqual({ ...instance.lastLifecycle, at: undefined }, {
        operation: id, action: 'restart_agent', result: 'succeeded', at: undefined,
        actor: { kind: 'agent', via: CAPABLE, id: 'actor-1', label: 'Builder' },
    });
    assert.ok(Date.now() - Date.parse(instance.lastLifecycle.at) < 60_000);
    const member = await h.get({}, { session: 'member' });
    assert.doesNotMatch(JSON.stringify(member.body), /lastLifecycle/);
    const machine = await h.get({});
    assert.equal(machine.status, 200, JSON.stringify(machine.body));
    assert.doesNotMatch(JSON.stringify(machine.body), /lastLifecycle/);
    assert.deepEqual(h.logs.filter(entry => entry.type === 'marketplace_lifecycle'), [{
        type: 'marketplace_lifecycle', actorKind: 'agent', callerAgentId: CAPABLE, actorId: 'actor-1', actorLabel: 'Builder',
        workingFolder: 'proj', session: S1, agentRef: 'proj/alpha', alias: '', action: 'restart_agent', result: 'succeeded', code: null,
    }]);
    // A refusal after the caller rule is logged, and changes no record.
    await h.post(alphaBody({ agentRef: 'other/gamma' }));
    assert.deepEqual(h.logs.at(-1), {
        type: 'marketplace_lifecycle_refused', actorKind: 'agent', callerAgentId: CAPABLE, actorId: 'actor-1', actorLabel: 'Builder',
        workingFolder: 'proj', session: S1, agentRef: 'other/gamma', alias: '', action: 'restart_agent', result: 'refused', code: 'agent_outside_working_folder',
    });
    assert.equal(h.records.get({ agentRef: 'other/gamma', alias: '' }), null);
    // An administrator's failed action replaces the record and is logged too.
    const failing = harness({ records: h.records, restart: async () => { throw Object.assign(new Error('SECRET'), { code: 'PLOINKY_READINESS_FAILED' }); } });
    const sync = await failing.post({ action: 'restart_agent', agentRef: 'proj/alpha' }, { session: 'admin' });
    assert.equal(sync.status, 502);
    const after = h.records.get({ agentRef: 'proj/alpha', alias: '' });
    assert.deepEqual({ ...after, at: undefined }, { action: 'restart_agent', result: 'failed', code: 'PLOINKY_READINESS_FAILED', at: undefined, actor: { kind: 'admin', user: 'Ada' } });
    assert.deepEqual(failing.logs, [{
        type: 'marketplace_lifecycle', actorKind: 'admin', callerAgentId: null, actorId: 'admin-id', actorLabel: 'Ada',
        workingFolder: null, session: null, agentRef: 'proj/alpha', alias: '', action: 'restart_agent', result: 'failed', code: 'PLOINKY_READINESS_FAILED',
    }]);
});

test('an invalid actor field is dropped, never stored or logged', async () => {
    const h = harness();
    await h.post(alphaBody({ actor: { id: 'has space', label: `x${'y'.repeat(200)}` } }));
    await settle();
    const stored = h.records.get({ agentRef: 'proj/alpha', alias: '' });
    assert.deepEqual(stored.actor, { kind: 'agent', via: CAPABLE });
    const line = h.logs.find(entry => entry.type === 'marketplace_lifecycle');
    assert.deepEqual([line.actorId, line.actorLabel], [null, null]);
});

test('a record write failure never fails the operation; a corrupt record file loads as empty', async () => {
    const warnings = [];
    const failingFs = { ...fs, readFileSync: fs.readFileSync, promises: { ...fs.promises, writeFile: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } } };
    const records = newStore({ file: at('.ploinky', 'data', 'failing.json'), fs: failingFs, warn: message => warnings.push(message) });
    const h = harness({ records });
    const started = await h.post(alphaBody());
    await settle();
    await records.flush();
    assert.equal((await h.get({ operation: started.body.operation.id, session: S1 })).body.operation.state, 'succeeded');
    assert.equal(records.get({ agentRef: 'proj/alpha', alias: '' }).result, 'succeeded', 'kept in memory');
    assert.equal(fs.existsSync(at('.ploinky', 'data', 'failing.json')), false);
    assert.match(warnings.join('\n'), /not saved \(ENOSPC\)/);

    mkdir('.ploinky', 'data');
    fs.writeFileSync(at('.ploinky', 'data', 'corrupt.json'), '{not json');
    const corruptWarnings = [];
    const corrupt = newStore({ file: at('.ploinky', 'data', 'corrupt.json'), warn: message => corruptWarnings.push(message) });
    assert.equal(corrupt.get({ agentRef: 'proj/alpha', alias: '' }), null);
    assert.equal(corruptWarnings.length, 1);
    const missingWarnings = [];
    const missing = newStore({ file: at('.ploinky', 'data', 'absent.json'), warn: message => missingWarnings.push(message) });
    assert.equal(missing.get({ agentRef: 'proj/alpha', alias: '' }), null);
    assert.equal(missingWarnings.length, 1, 'a missing file loads as empty with a warning');
});

test('records are mirrored to the file, survive a reload and keep at most the limit', async () => {
    const file = at('.ploinky', 'data', 'mirror.json');
    const records = newStore({ file, maxEntries: 3, warn: () => {} });
    const at0 = new Date().toISOString();
    for (const name of ['a', 'b', 'c', 'd']) {
        records.record({ agentRef: `proj/${name}`, alias: '' }, { action: 'reinstall_agent', result: 'succeeded', at: at0, actor: { kind: 'admin', user: 'Ada' } });
    }
    await records.flush();
    assert.equal(records.get({ agentRef: 'proj/a', alias: '' }), null, 'the oldest entry is dropped');
    const reloaded = newStore({ file, maxEntries: 3, warn: () => assert.fail('the mirror is valid') });
    assert.deepEqual(['b', 'c', 'd'].map(name => reloaded.get({ agentRef: `proj/${name}`, alias: '' })?.action), ['reinstall_agent', 'reinstall_agent', 'reinstall_agent']);
    assert.equal((fs.statSync(file).mode & 0o777), 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left');
    // An invalid record is not stored.
    assert.equal(records.record({ agentRef: 'proj/e', alias: '' }, { action: 'enable_agent', result: 'succeeded', at: at0, actor: { kind: 'admin' } }), null);
    for (const agentRef of ['no-slash', 'a/b/c', 'with space/x']) {
        assert.equal(records.record({ agentRef, alias: '' }, { action: 'restart_agent', result: 'succeeded', at: at0, actor: { kind: 'admin' } }), null, agentRef);
    }
    assert.equal(records.record({ agentRef: 'proj/f', alias: '' }, { action: 'restart_agent', result: 'succeeded', at: 'yesterday', actor: { kind: 'admin' } }), null);
    assert.equal(records.record({ agentRef: 'proj/f', alias: '' }, { action: 'restart_agent', result: 'succeeded', at: at0, actor: { kind: 'agent', via: 'not-an-agent' } }), null);
});

test('a replayed lifecycle assertion is refused and starts nothing', async () => {
    const h = harness();
    const body = alphaBody({ agentRef: 'proj/beta' });
    const token = postToken(CAPABLE, Buffer.from(JSON.stringify(body)), body.action);
    const first = await h.post(body, { bearer: token });
    assert.equal(first.body.error, 'host_hook_refused', 'the first use is admitted to the rules');
    const replayed = await h.post(body, { bearer: token });
    assert.deepEqual([replayed.status, replayed.body.error], [401, 'agent_assertion_rejected']);
    await settle();
    assert.deepEqual(h.worker, []);
});

test('at most sixteen operations run at once; the seventeenth instance is refused with 429 and starts nothing', async () => {
    const h = harness();
    const gate = deferred();
    h.gate = gate.promise;
    for (const alias of ALIASES.slice(0, 16)) {
        const res = await h.post(alphaBody({ alias }));
        assert.equal(res.status, 202, `${alias}: ${JSON.stringify(res.body)}`);
    }
    const refused = await h.post(alphaBody({ alias: ALIASES[16] }));
    // The instance reservations (sixteen) are full before the shared receipt queue is.
    assert.deepEqual([refused.status, refused.body.error], [429, 'marketplace_lifecycle_busy'], JSON.stringify(refused.body));
    await settle();
    assert.equal(h.worker.length, 16);
    assert.equal(h.logs.at(-1).type, 'marketplace_lifecycle_refused');
    gate.resolve();
    await settle();
    assert.equal(__testables.marketplaceLifecycleFlights.pendingAction({ agentRef: 'proj/alpha', alias: ALIASES[0] }), '');
});

// Review r1 -------------------------------------------------------------------

test('target identity in the generation and early profile refusals are refused before any worker', async () => {
    const withRoute = (mutate) => () => { const snapshot = snapshotOf(); mutate(snapshot); return snapshot; };
    const cases = [
        ['canary route', { snapshot: withRoute(s => { s.routing.routes.alpha.canary = { container: 'c_alpha_canary' }; }) }, alphaBody(), 409, 'agent_source_unavailable'],
        ['disabled route', { snapshot: withRoute(s => { s.routing.routes.alpha.disabled = true; }) }, alphaBody(), 409, 'agent_source_unavailable'],
        ['route key that is not the alias', { snapshot: withRoute(s => {
            s.routing.routes['alpha-renamed'] = s.routing.routes.alpha; delete s.routing.routes.alpha;
            s.manifests['alpha-renamed'] = {}; delete s.manifests.alpha;
        }) }, alphaBody(), 409, 'agent_source_unavailable'],
        ['two routes of the container', { snapshot: withRoute(s => { s.routing.routes['alpha-two'] = { ...s.routing.routes.alpha }; s.manifests['alpha-two'] = {}; }) }, alphaBody(), 409, 'agent_source_unavailable'],
        ['generation record of another agent', { snapshot: withRoute(s => { s.agents.c_alpha = { ...s.agents.c_alpha, agentName: 'beta' }; }) }, alphaBody(), 409, 'agent_source_unavailable'],
        ['generation record with another alias', { snapshot: withRoute(s => { s.agents.c_alpha = { ...s.agents.c_alpha, alias: 'other' }; }) }, alphaBody(), 409, 'agent_source_unavailable'],
        ['no generation record', { snapshot: withRoute(s => { delete s.agents.c_alpha; }) }, alphaBody(), 409, 'agent_source_unavailable'],
        ['relative hostPath', { snapshot: withRoute(s => { s.routing.routes.alpha.hostPath = 'proj/alpha'; }) }, alphaBody(), 409, 'agent_source_unavailable'],
        ['record runtime bwrap', { registryOf: () => ({ ...registry(), c_alpha: record('proj', 'alpha', { runtime: 'bwrap' }) }) }, alphaBody(), 409, 'runtime_unsupported'],
        ['record runtime seatbelt', { registryOf: () => ({ ...registry(), c_alpha: record('proj', 'alpha', { runtime: 'seatbelt' }) }) }, alphaBody(), 409, 'runtime_unsupported'],
        ['nested Podman', {}, alphaBody({ agentRef: 'risky/delta', workingFolder: 'risky' }), 409, 'runtime_privilege_refused'],
        ['GPU', {}, alphaBody({ agentRef: 'risky/eps', workingFolder: 'risky' }), 409, 'runtime_privilege_refused'],
        ['unparseable manifest', {}, alphaBody({ agentRef: 'risky/zeta', workingFolder: 'risky' }), 409, 'agent_source_unavailable'],
    ];
    for (const action of ['restart_agent', 'reinstall_agent']) {
        for (const [label, { snapshot, registryOf }, body, status, code] of cases) {
            const h = harness({ ...(snapshot ? { snapshot: snapshot() } : {}), ...(registryOf ? { registryOf } : {}) });
            const res = await h.post({ ...body, action });
            await settle();
            assert.deepEqual([res.status, res.body.error], [status, code], `${action} ${label}: ${JSON.stringify(res.body)}`);
            assert.deepEqual(h.worker, [], `${action} ${label}`);
            assert.equal(h.logs.at(-1)?.type, 'marketplace_lifecycle_refused', `${action} ${label}`);
            assert.equal(__testables.marketplaceLifecycleFlights.pendingAction({ agentRef: body.agentRef, alias: '' }), '', `${action} ${label}: no reservation is left`);
        }
    }
    // Control: the unchanged generation, registry and manifest are admitted.
    const h = harness();
    assert.equal((await h.post(alphaBody())).status, 202);
    await settle();
    assert.equal(h.worker.length, 1);
});

test('the scope read reports the early refusals of each target in a folder', async () => {
    const h = harness();
    const res = await h.get({ workingFolder: 'risky' });
    assert.deepEqual(res.body.lifecycleScope.agents.map(agent => [agent.ref, agent.restart.reason, agent.reinstall.reason]), [
        ['risky/delta', 'runtime_privilege_refused', 'runtime_privilege_refused'],
        ['risky/eps', 'runtime_privilege_refused', 'runtime_privilege_refused'],
        ['risky/zeta', 'agent_source_unavailable', 'agent_source_unavailable'],
    ]);
});

// The reviewer's probe: a job releases its reservation a few microtasks before
// its receipt settles. A second request of the same scope and target in that
// window must be refused, never joined to the old receipt with its reservation
// left behind.
test('a request in the window between the release and the settled receipt is refused and leaves no reservation', async () => {
    const operations = (await import('../../cli/server/authHandlers/marketplaceActivationOperations.mjs')).createMarketplaceActivationOperations();
    const flights = lifecycle.createMarketplaceLifecycleFlights();
    const scope = JSON.stringify(['agent', CAPABLE, S1]);
    const target = { action: 'restart_agent', agentRef: 'proj/alpha', alias: '' };
    const job = (work) => release => __testables.createMarketplaceLifecycleJob(work, target, release, null);
    const gate = deferred();
    const first = __testables.startUnjoinedLifecycleOperation({ operations, flights, scope, target, makeJob: job(() => gate.promise), failure: () => ({}) });
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve({});
    let secondRan = false;
    const outcomes = [];
    for (let tick = 0; tick < 20; tick += 1) {
        await Promise.resolve();
        const free = flights.pendingAction(target) === '';
        const pending = operations.read(first.id, scope)?.state === 'pending';
        if (free && pending && !outcomes.length) {
            try {
                __testables.startUnjoinedLifecycleOperation({ operations, flights, scope, target, makeJob: job(() => { secondRan = true; return {}; }), failure: () => ({}) });
                outcomes.push('started');
            } catch (error) {
                outcomes.push(error.code);
            }
        }
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(outcomes, ['agent_operation_in_progress'], 'the window exists and the request in it is refused');
    assert.equal(secondRan, false);
    assert.equal(flights.pendingAction(target), '', 'no reservation is left behind');
    assert.equal(operations.read(first.id, scope).state, 'succeeded');
    // Afterwards the instance is free again.
    const next = __testables.startUnjoinedLifecycleOperation({ operations, flights, scope, target, makeJob: job(async () => ({})), failure: () => ({}) });
    assert.notEqual(next.id, first.id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(flights.pendingAction(target), '');
});

test('a receipt that was not created by the request releases its reservation and is refused', () => {
    const flights = lifecycle.createMarketplaceLifecycleFlights();
    const target = { action: 'restart_agent', agentRef: 'proj/alpha', alias: '' };
    const existing = { id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', action: 'restart_agent', agentRef: 'proj/alpha', alias: '', state: 'pending' };
    let made = 0;
    // A store whose pending check misses the operation that create then finds.
    const operations = { pending: () => null, create: () => ({ created: false, operation: existing }) };
    assert.throws(() => __testables.startUnjoinedLifecycleOperation({
        operations, flights, scope: 's', target, makeJob: () => { made += 1; return async () => ({}); }, failure: () => ({}),
    }), error => error.code === 'agent_operation_in_progress' && error.status === 409);
    assert.equal(made, 1);
    assert.equal(flights.pendingAction(target), '', 'the reservation was released');
    const full = { pending: () => null, create: () => null };
    assert.throws(() => __testables.startUnjoinedLifecycleOperation({ operations: full, flights, scope: 's', target, makeJob: () => async () => ({}), failure: () => ({}) }),
        error => error.code === 'marketplace_activation_busy' && error.status === 429);
    assert.equal(flights.pendingAction(target), '');
    const throwing = { pending: () => null, create: () => { throw new Error('store failed'); } };
    assert.throws(() => __testables.startUnjoinedLifecycleOperation({ operations: throwing, flights, scope: 's', target, makeJob: () => async () => ({}), failure: () => ({}) }), /store failed/);
    assert.equal(flights.pendingAction(target), '');
});

test('a failure after the caller rule that is not a refusal is logged as an error, not a refusal', async () => {
    const h = harness();
    const res = await h.post(alphaBody(), {});
    await settle();
    assert.equal(res.status, 202);
    const failing = harness();
    failing.options = ((options) => (routePlan) => ({ ...options(routePlan), admitLifecycle: async () => { throw new Error('/private/path SECRET'); } }))(failing.options);
    const answer = await failing.post(alphaBody({ agentRef: 'proj/alpha', alias: 'a1' }));
    assert.deepEqual([answer.status, answer.body], [500, { ok: false, error: 'marketplace_action_failed', message: 'Restart failed.' }]);
    assert.deepEqual(failing.logs, [{
        type: 'marketplace_lifecycle', actorKind: 'agent', callerAgentId: CAPABLE, actorId: 'actor-1', actorLabel: 'Builder',
        workingFolder: 'proj', session: S1, agentRef: 'proj/alpha', alias: 'a1', action: 'restart_agent', result: 'error', code: 'marketplace_action_failed',
    }]);
    assert.deepEqual(failing.worker, []);
    assert.equal(__testables.marketplaceLifecycleFlights.pendingAction({ agentRef: 'proj/alpha', alias: 'a1' }), '');
});
