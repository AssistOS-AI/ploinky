import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

// Marketplace Restart and Reinstall: target, permission, production and
// duplicate rules of the handler, the worker that runs them, and the catalog.

const workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'marketplace-lifecycle-'));
const previousCwd = process.cwd();
const previousKey = process.env.PLOINKY_MASTER_KEY;
const previousRoot = process.env.PLOINKY_WORKSPACE_ROOT;
process.chdir(workspace);
process.env.PLOINKY_MASTER_KEY = '5'.repeat(64);
process.env.PLOINKY_WORKSPACE_ROOT = workspace;
fs.mkdirSync('.ploinky');
const { handleMarketplaceRoutes, __testables } = await import('../../cli/server/authHandlers/marketplaceRoutes.js');
const lifecycle = await import('../../cli/server/authHandlers/marketplaceAgentLifecycle.mjs');
const { projectMarketplaceAgent } = await import('../../cli/server/authHandlers/marketplaceProjection.js');
const { authService, SSO_AUTH_COOKIE_NAME } = await import('../../cli/server/authHandlers/shared.js');
const { mintBrowserCsrfToken } = await import('../../cli/server/browserMutationSecurity.js');
const { runMarketplaceReinstallWorker, runMarketplaceRestartWorker } = await import('../../cli/server/marketplaceEnableWorker.js');
const { reinstallFromRouter, runMarketplaceLifecycleRequest } = await import('../../cli/server/marketplaceEnableWorkerThread.js');
const { dependencyRefreshOperation } = await import('../../cli/utils/dependencies/dependencyRefresh.mjs');
const { classifyLeaseOperation } = await import('../../cli/sandbox/activationRecords.mjs');

const sessions = {
    'admin-a': { sessionId: 'admin-a', user: { id: 'admin-a', roles: ['admin'] } },
    'admin-b': { sessionId: 'admin-b', user: { id: 'admin-b', roles: ['admin'] } },
    member: { sessionId: 'member', user: { id: 'member', roles: ['user'] } },
};
const originalConfigured = authService.isConfigured;
const originalValidate = authService.validateSession;
authService.isConfigured = () => true;
authService.validateSession = async (id) => sessions[id] || null;
test.after(() => {
    authService.isConfigured = originalConfigured;
    authService.validateSession = originalValidate;
    process.chdir(previousCwd);
    if (previousKey === undefined) delete process.env.PLOINKY_MASTER_KEY; else process.env.PLOINKY_MASTER_KEY = previousKey;
    if (previousRoot === undefined) delete process.env.PLOINKY_WORKSPACE_ROOT; else process.env.PLOINKY_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(workspace, { recursive: true, force: true });
});

const record = (agentName, extra = {}) => ({ type: 'agent', repoName: 'repo', agentName, instanceId: `i-${agentName}`, enableGeneration: 'g1', runMode: 'isolated', ...extra });
const registry = () => ({
    c_alpha: record('alpha'),
    c_beta: record('beta'),
    c_beta_blue: record('beta', { alias: 'blue' }),
    c_twin_1: record('twin'),
    c_twin_2: record('twin'),
    c_canary: record('canary', { canaryOf: 'c_alpha' }),
    _config: { static: { agent: 'alpha' } },
});

const snapshot = { generation: 'g', agents: { shell: { type: 'agent', agentName: 'shell', repoName: 'repo', auth: { mode: 'sso' } } }, routing: { static: { agent: 'shell' }, routes: { shell: { agent: 'shell', repo: 'repo' } } }, manifests: {} };
const plan = (commit = () => true) => ({ ok: true, kind: 'router-surface', surface: 'marketplace-ui', listener: 'public', hostSelection: { kind: 'agent-root', record: { routeKey: 'shell' } }, forwarding: { protocol: 'https', authority: 'explorer.example.test' }, snapshot, lease: { id: 'g', snapshot, commit } });

function mockResponse() {
    const res = { status: 0, headers: {}, body: undefined };
    res.setHeader = (key, value) => { res.headers[key.toLowerCase()] = value; };
    res.writeHead = (status) => { res.status = status; };
    res.end = (value) => { res.body = value === undefined ? undefined : JSON.parse(value); res.ended = true; };
    return res;
}

async function send({ method = 'POST', body, session = 'admin-a', prod = false, csrf = true, bearer = false, wait = false, query = '', action = async () => ({}), readManifest = () => ({}), isDraining = () => false, admit = null, routePlan = plan() } = {}) {
    const req = Readable.from(method === 'GET' ? [] : [Buffer.from(JSON.stringify(body ?? {}))]);
    req.method = method;
    req.headers = { host: 'explorer.example.test', origin: 'https://explorer.example.test', ...(wait ? {} : { prefer: 'respond-async' }) };
    if (bearer) req.headers.authorization = 'Bearer not-a-real-assertion';
    else {
        req.headers.cookie = `${SSO_AUTH_COOKIE_NAME}=${session}`;
        req.session = sessions[session];
        if (csrf && method === 'POST') {
            req.headers['x-ploinky-browser-csrf-token'] = mintBrowserCsrfToken({ req, routePlan: plan(), authContext: { boundHostRouteKey: 'shell' }, sessionId: session });
        }
    }
    const res = mockResponse();
    const calls = [];
    await handleMarketplaceRoutes(req, res, new URL(`https://explorer.example.test/api/marketplace/agents${query}`), {
        routePlan,
        agentListOptions: { summaries: [], liveContainers: [], registry: registry() },
        collectContainers: async () => [],
        enableAgentAction: () => assert.fail('a lifecycle action must not enable'),
        disableAgentAction: () => assert.fail('a lifecycle action must not disable'),
        lifecycleAction: (target) => { calls.push(target); return action(target); },
        admitLifecycle: async (target) => {
            await admit?.();
            return lifecycle.admitLifecycleTarget(target, { loadRegistry: registry, readManifest, isDraining });
        },
        readProd: () => prod,
    });
    return { res, calls };
}

const poll = (operation, session = 'admin-a') => send({ method: 'GET', session, query: `?operation=${operation.id}` });
const settle = async () => { for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
function deferred() {
    let resolve; let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

for (const action of ['restart_agent', 'reinstall_agent']) {
    const label = action === 'restart_agent' ? 'Restart' : 'Reinstall';

    test(`${action} is accepted, runs the exact instance once and completes on its own receipt`, async () => {
        const gate = deferred();
        const { res, calls } = await send({ body: { action, agentRef: 'repo/beta', alias: 'blue' }, action: () => gate.promise });
        assert.equal(res.status, 202, JSON.stringify(res.body));
        assert.equal(res.headers['preference-applied'], 'respond-async');
        const { operation } = res.body;
        assert.deepEqual({ ...operation, id: undefined }, { id: undefined, action, agentRef: 'repo/beta', alias: 'blue', state: 'pending' });
        await settle();
        assert.deepEqual(calls, [{ action, agentRef: 'repo/beta', alias: 'blue' }]);
        assert.equal((await poll(operation)).res.body.operation.state, 'pending', 'accepted is not completed');
        gate.resolve({});
        await settle();
        const done = await poll(operation);
        assert.equal(done.res.body.action, action);
        assert.equal(done.res.body.operation.state, 'succeeded');
        assert.equal((await poll(operation, 'admin-b')).res.status, 404, 'a receipt belongs to the administrator who asked');
    });

    test(`${action} of a target that is not exactly one enabled instance does nothing`, async () => {
        const cases = [
            [{ agentRef: 'repo/unknown' }, 409, 'agent_not_enabled'],
            [{ agentRef: 'repo/alpha', alias: 'blue' }, 409, 'agent_not_enabled'],
            [{ agentRef: 'repo/canary' }, 409, 'agent_not_enabled'],
            [{ agentRef: 'repo/twin' }, 409, 'agent_instance_ambiguous'],
            [{ agentRef: 'repo/alpha', alias: '../x' }, 400, 'invalid_agent_alias'],
        ];
        for (const wait of [true, false]) {
            for (const [target, status, code] of cases) {
                const { res, calls } = await send({ wait, body: { action, ...target } });
                assert.equal(res.status, status, JSON.stringify([target, res.body]));
                assert.equal(res.body.error, code);
                assert.deepEqual(calls, []);
            }
            for (const readManifest of [() => { throw new Error('ENOENT /secret/path'); }, () => null]) {
                const { res, calls } = await send({ wait, body: { action, agentRef: 'repo/alpha' }, readManifest });
                assert.equal(res.status, 409);
                assert.equal(res.body.error, 'agent_source_unavailable');
                assert.doesNotMatch(JSON.stringify(res.body), /secret/);
                assert.deepEqual(calls, []);
            }
        }
        const malformed = await send({ body: { action, agentRef: 'alpha' } });
        assert.equal(malformed.res.status, 400);
        assert.deepEqual(malformed.calls, []);
    });

    test(`${action} needs the administrator, the mutation proof and a browser caller`, async () => {
        const body = { action, agentRef: 'repo/alpha' };
        for (const [input, status, code] of [
            [{ session: 'member' }, 403, 'admin_required'],
            [{ session: 'absent', csrf: false }, 401, 'not_authenticated'],
            [{ csrf: false }, 403, undefined],
            [{ bearer: true }, 403, 'agent_action_forbidden'],
        ]) {
            const { res, calls } = await send({ ...input, body });
            assert.equal(res.status, status, JSON.stringify([input, res.body]));
            if (code) assert.equal(res.body.error, code);
            assert.deepEqual(calls, []);
        }
    });

    test(`${action} is refused under PROD before the target is read`, async () => {
        for (const agentRef of ['repo/alpha', 'repo/unknown']) {
            const { res, calls } = await send({ prod: true, body: { action, agentRef }, readManifest: () => assert.fail('no target is read') });
            assert.equal(res.status, 403);
            assert.deepEqual(res.body, { ok: false, error: 'disabled_in_production', resource: 'agents', action });
            assert.deepEqual(calls, []);
        }
    });

    test(`${action} reports a failure with its bounded cause, and the instance is free again`, async () => {
        const cause = { step: 'readiness', errorClass: 'Error', code: null, message: 'not ready' };
        const failed = await send({ body: { action, agentRef: 'repo/alpha' }, action: async () => { throw Object.assign(new Error('raw'), { lifecycleCause: cause }); } });
        await settle();
        const { operation } = (await poll(failed.res.body.operation)).res.body;
        assert.equal(operation.state, 'failed');
        assert.deepEqual(operation.error, { code: 'marketplace_action_failed', message: `${label} stopped at readiness: Error: not ready` });
        const sync = await send({ wait: true, body: { action, agentRef: 'repo/alpha' }, action: async () => { throw Object.assign(new Error('raw'), { lifecycleCause: cause }); } });
        assert.equal(sync.res.status, 400);
        assert.equal(sync.res.body.message, `${label} stopped at readiness: Error: not ready`);
        const again = await send({ wait: true, body: { action, agentRef: 'repo/alpha' } });
        assert.equal(again.res.status, 200);
        assert.equal(again.calls.length, 1);
    });
}

test('a repeated request observes the running operation and every other one of that instance is refused', async () => {
    const gate = deferred();
    const body = { action: 'restart_agent', agentRef: 'repo/alpha' };
    const first = await send({ body, action: () => gate.promise });
    await settle();
    const repeated = await send({ body, action: () => assert.fail('a repeated request must not run') });
    assert.equal(repeated.res.status, 202);
    assert.equal(repeated.res.body.operation.id, first.res.body.operation.id);
    for (const other of [
        { session: 'admin-b', body },
        { wait: true, body },
        { body: { ...body, action: 'reinstall_agent' } },
        { session: 'admin-b', body: { ...body, action: 'reinstall_agent' } },
    ]) {
        const { res, calls } = await send({ ...other, isDraining: () => true });
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.error, 'agent_operation_in_progress');
        assert.deepEqual(calls, []);
    }
    assert.equal(__testables.marketplaceLifecycleFlights.pendingAction({ agentRef: 'repo/alpha', alias: '' }), 'restart_agent');
    const elsewhere = await send({ session: 'admin-b', wait: true, body: { action: 'restart_agent', agentRef: 'repo/beta' } });
    assert.equal(elsewhere.res.status, 200, 'another instance is not blocked');
    gate.resolve({});
    await settle();
    assert.equal(__testables.marketplaceLifecycleFlights.pendingAction({ agentRef: 'repo/alpha', alias: '' }), '');
    const next = await send({ body, action: async () => ({}) });
    assert.notEqual(next.res.body.operation.id, first.res.body.operation.id);
    await settle();
});

test('identical requests that overlap during admission share one operation and leave no reservation', async () => {
    const admission = deferred();
    const gate = deferred();
    const body = { action: 'restart_agent', agentRef: 'repo/alpha' };
    const both = [1, 2].map(() => send({ body, admit: () => admission.promise, action: () => gate.promise }));
    await settle();
    admission.resolve();
    const [first, second] = await Promise.all(both);
    assert.deepEqual([first.res.status, second.res.status], [202, 202]);
    assert.equal(first.res.body.operation.id, second.res.body.operation.id);
    await settle();
    assert.equal(first.calls.length + second.calls.length, 1);
    gate.resolve({});
    await settle();
    assert.equal(__testables.marketplaceLifecycleFlights.pendingAction({ agentRef: 'repo/alpha', alias: '' }), '');
});

test('a drained agent can be restarted and not reinstalled', async () => {
    const isDraining = (containerName) => containerName === 'c_alpha';
    const refused = await send({ body: { action: 'reinstall_agent', agentRef: 'repo/alpha' }, isDraining });
    assert.equal(refused.res.status, 409);
    assert.equal(refused.res.body.error, 'agent_draining');
    assert.match(refused.res.body.message, /Use Restart/);
    assert.deepEqual(refused.calls, []);
    const restarted = await send({ wait: true, body: { action: 'restart_agent', agentRef: 'repo/alpha' }, isDraining });
    assert.equal(restarted.res.status, 200);
    const [instance] = lifecycle.lifecycleCatalogFields({ agentRef: 'repo/alpha', active: true, sourceReadable: true, registry: registry(), describe: () => ({}), isDraining }).instances;
    assert.equal(instance.restart.available, true);
    assert.equal(instance.reinstall.reason.code, 'agent_draining');
    const listed = __testables.buildMarketplaceState({ id: 'a', roles: ['admin'] }, {
        registry: registry(), runtimeEntries: [], noWaitStates: new Map(),
        summaries: [{ agents: [{ repo: 'repo', name: 'alpha', about: '-', manifest: {} }] }],
        routing: { routes: { alpha: { container: 'c_alpha', draining: true } } },
    }).agents[0];
    assert.equal(listed.reinstall.reason.code, 'agent_draining');
    assert.equal(listed.restart.available, true);
});

test('a real worker thread carries a refusal back and leaves no workspace lease', async () => {
    for (const run of [runMarketplaceRestartWorker, runMarketplaceReinstallWorker]) {
        await assert.rejects(run({ agentRef: 'repo/never-enabled' }), (error) => {
            assert.equal(error.marketplaceRefusal, true, error.stack);
            assert.equal(error.code, 'agent_not_enabled');
            return true;
        });
        assert.equal(fs.existsSync(path.join(workspace, '.ploinky', 'running', 'workspace-start.json')), false);
    }
});

test('the admitted route lease is committed again right before the worker starts', async () => {
    const started = [];
    const run = __testables.createMarketplaceLifecycleAction({ commit: () => false }, { restart: () => started.push('restart'), reinstall: () => started.push('reinstall') });
    await assert.rejects(run({ action: 'restart_agent', agentRef: 'repo/alpha', alias: '' }), { code: 'EDGE_GENERATION_CHANGED' });
    assert.deepEqual(started, []);
    const allowed = __testables.createMarketplaceLifecycleAction({ commit: () => true }, {
        restart: async (target) => started.push(['restart', target]), reinstall: async (target) => started.push(['reinstall', target]),
    });
    await allowed({ action: 'restart_agent', agentRef: 'repo/alpha', alias: '' });
    await allowed({ action: 'reinstall_agent', agentRef: 'repo/beta', alias: 'blue' });
    assert.deepEqual(started, [['restart', { agentRef: 'repo/alpha', alias: '' }], ['reinstall', { agentRef: 'repo/beta', alias: 'blue' }]]);
});

test('lifecycle failures keep their contract, refusal, recovery and timeout wording', () => {
    const failure = __testables.lifecycleFailure('Restart');
    assert.equal(failure(Object.assign(new Error('x'), { code: 'EDGE_GENERATION_CHANGED' })).message, 'The routing generation changed. Refresh Marketplace before retrying.');
    assert.deepEqual(failure(lifecycle.lifecycleRefusal('agent_not_enabled', 'This agent is not enabled. Enable it first.')),
        { code: 'agent_not_enabled', message: 'This agent is not enabled. Enable it first.' });
    const timeout = failure(Object.assign(new Error('x'), { code: 'PLOINKY_MARKETPLACE_ENABLE_TIMEOUT', recoveryRequired: true }));
    assert.match(timeout.message, /^Restart timed out\. Workspace recovery is required/);
    assert.equal(timeout.recoveryRequired, true);
    assert.equal(failure(new Error('/private/path secret')).message, 'Restart failed.', 'an undescribed error is not shown');
});

test('the catalog offers the actions per enabled instance, with a reason where they are unavailable', () => {
    const fields = (agentRef, options = {}) => lifecycle.lifecycleCatalogFields({
        agentRef, active: true, sourceReadable: true, registry: registry(), describe: () => ({ status: 'running', running: true }), ...options,
    });
    const single = fields('repo/alpha', { pendingAction: ({ agentRef, alias }) => (agentRef === 'repo/alpha' && alias === '' ? 'restart_agent' : '') });
    assert.deepEqual(single, {
        instances: [{ alias: '', containerName: 'c_alpha', status: 'running', running: true, pendingAction: 'restart_agent', restart: { available: true }, reinstall: { available: true } }],
        restart: { available: true }, reinstall: { available: true },
    });
    const several = fields('repo/beta');
    assert.deepEqual(several.instances.map(({ alias, containerName, restart }) => [alias, containerName, restart.available]), [['', 'c_beta', true], ['blue', 'c_beta_blue', true]]);
    assert.equal(several.restart.reason.code, 'several_instances');
    assert.ok(fields('repo/twin').instances.every(instance => instance.restart.reason.code === 'agent_instance_ambiguous'));
    const unreadable = fields('repo/alpha', { sourceReadable: false });
    assert.equal(unreadable.reinstall.reason.code, 'agent_source_unavailable');
    const disabled = fields('repo/off', { active: false });
    assert.deepEqual(disabled.instances, []);
    assert.equal(disabled.restart.reason.code, 'not_enabled');
    assert.deepEqual(fields('repo/canary').instances, [], 'a canary record is never an instance');
});

test('the agent listing carries instances, and status details only for administrators', async () => {
    const options = {
        registry: registry(),
        summaries: [{ agents: [{ repo: 'repo', name: 'beta', about: '-', manifest: {} }, { repo: 'repo', name: 'off', about: '-', manifest: {} }] }],
        runtimeEntries: [{ containerName: 'c_beta', runtime: 'podman', state: { status: 'running', running: true } }],
        noWaitStates: new Map([['c_beta_blue', { status: 'failed', detail: 'at /private/path' }]]),
    };
    const admin = __testables.buildMarketplaceState({ id: 'a', roles: ['admin'] }, options).agents;
    const beta = admin.find(agent => agent.ref === 'repo/beta');
    assert.deepEqual(beta.instances.map(({ alias, status, running, statusDetail }) => ({ alias, status, running, statusDetail })), [
        { alias: '', status: 'running', running: true, statusDetail: undefined },
        { alias: 'blue', status: 'failed', running: false, statusDetail: 'at /private/path' },
    ]);
    assert.deepEqual(admin.find(agent => agent.ref === 'repo/off').instances, []);
    const projected = projectMarketplaceAgent(beta);
    assert.doesNotMatch(JSON.stringify(projected), /private/);
    assert.equal(projected.instances.length, 2);
});

test('the workers pass the action and instance, and retain the lease the thread takes', async () => {
    for (const [run, action] of [[runMarketplaceRestartWorker, 'restart'], [runMarketplaceReinstallWorker, 'reinstall']]) {
        let worker;
        class FakeWorker extends EventEmitter {
            constructor(url, options) { super(); worker = this; this.url = url; this.data = options.workerData; }
            terminate() { return Promise.resolve(1); }
        }
        const retained = [];
        const pending = run({ agentRef: 'repo/beta', alias: 'blue' }, { WorkerClass: FakeWorker, retainLease: (lease) => retained.push(lease) });
        assert.match(worker.url.href, /marketplaceEnableWorkerThread\.js$/);
        assert.deepEqual({ ...worker.data, operationId: undefined }, { action, agentRef: 'repo/beta', alias: 'blue', operationId: undefined });
        worker.emit('message', { type: 'workspace-lease', token: 'lease-token' });
        worker.emit('error', new Error('thread died'));
        await assert.rejects(pending, (error) => error.recoveryRequired === true);
        assert.deepEqual(retained, [{ token: 'lease-token', operation: `marketplace-${action}:${worker.data.operationId}` }]);
        assert.equal(classifyLeaseOperation(`marketplace-${action}:x`), 'deny', 'an activation barrier refuses it');
    }
    const refused = runMarketplaceRestartWorker({ agentRef: 'repo/x' }, { WorkerClass: class extends EventEmitter {
        constructor() {
            super();
            queueMicrotask(() => this.emit('message', { ok: false, error: {
                message: 'm', code: 'agent_not_enabled', marketplaceRefusal: true,
                lifecycleCause: { step: 'readiness', errorClass: 'Error', code: null, message: 'x'.repeat(1000) },
            } }));
        }
    } });
    await assert.rejects(refused, (error) => error.marketplaceRefusal === true && error.lifecycleCause.message.length === 400);
});

test('the worker resolves the instance under its lease and hands the routine the exact registry key', async () => {
    const runs = [];
    const seams = {
        loadRegistry: registry,
        loadRestart: async () => async (key) => runs.push(['restart', key]),
        loadReinstall: async () => async (key) => runs.push(['reinstall', key]),
    };
    assert.deepEqual(await runMarketplaceLifecycleRequest({ action: 'restart', agentRef: 'repo/beta', alias: 'blue' }, seams),
        { agentRef: 'repo/beta', alias: 'blue', containerName: 'c_beta_blue' });
    await runMarketplaceLifecycleRequest({ action: 'reinstall', agentRef: 'repo/beta', alias: '' }, seams);
    assert.deepEqual(runs, [['restart', 'c_beta_blue'], ['reinstall', 'c_beta']]);
    for (const target of [{ agentRef: 'repo/gone' }, { agentRef: 'repo/twin' }, { agentRef: 'repo/canary' }]) {
        await assert.rejects(runMarketplaceLifecycleRequest({ action: 'restart', ...target }, seams), (error) => error.marketplaceRefusal === true);
    }
    assert.equal(runs.length, 2, 'an agent disabled while the request waited is neither restarted nor enabled');
});

test('a Router reinstall runs in the dependency refresh scope and never starts a Router', async () => {
    const seen = [];
    await reinstallFromRouter(async (key, options) => { seen.push([key, options, dependencyRefreshOperation() instanceof Map]); })('c_alpha');
    assert.deepEqual(seen, [['c_alpha', { routerRunning: true }, true]]);
    assert.equal(dependencyRefreshOperation(), undefined);
});

test('a failure cause names the innermost recorded step', () => {
    const inner = Object.assign(new Error('probe failed'), { applyStep: 'readiness' });
    const cause = lifecycle.lifecycleFailureCause(new Error('Failed to restart container', { cause: inner }), 'restart');
    assert.deepEqual([cause.step, cause.message], ['readiness', 'probe failed']);
    assert.equal(lifecycle.lifecycleFailureCause(new Error('plain'), 'reinstall').step, 'reinstall');
});
