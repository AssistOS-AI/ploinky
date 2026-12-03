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
const { disableMarketplaceAgent } = await import('../../cli/utils/agents.js');
const { acquireWorkspaceMutationLease, releaseWorkspaceMutationLease, WORKSPACE_START_LOCK_PATH } = await import('../../cli/utils/runtime/maintenanceLocks.js');
const lifecycle = await import('../../cli/server/authHandlers/marketplaceAgentLifecycle.mjs');
const { projectMarketplaceAgent } = await import('../../cli/server/authHandlers/marketplaceProjection.js');
const { authService, SSO_AUTH_COOKIE_NAME } = await import('../../cli/server/authHandlers/shared.js');
const { mintBrowserCsrfToken } = await import('../../cli/server/browserMutationSecurity.js');
const { runMarketplaceReinstallWorker, runMarketplaceRestartWorker } = await import('../../cli/server/marketplaceEnableWorker.js');
const { reinstallFromRouter, runMarketplaceLifecycleRequest, serializeLifecycleError } = await import('../../cli/server/marketplaceEnableWorkerThread.js');
const { TargetedLifecycleRefusal } = await import('../../cli/sandbox/targetedLifecycle.mjs');
const { dependencyRefreshOperation } = await import('../../cli/utils/dependencies/dependencyRefresh.mjs');
const { classifyLeaseOperation } = await import('../../cli/sandbox/activationRecords.mjs');
const { HardwareLimitsError, HARDWARE_UNENFORCEABLE, HARDWARE_DEPENDENCY_BLOCKED } = await import('../../cli/sandbox/hardwareLimits/errors.mjs');
const { signAgentHttpAssertion } = await import('../../Agent/lib/agentAssertion.mjs');
const { deriveAgentRequestSecret } = await import('../../cli/utils/security/masterKey.js');
const { createMarketplaceLifecycleRecords } = await import('../../cli/server/authHandlers/marketplaceLifecycleRecords.mjs');
// The record of each outcome stays in this workspace; its writes finish before the workspace is removed.
const lifecycleRecords = createMarketplaceLifecycleRecords({ file: path.join(workspace, '.ploinky', 'data', 'lifecycle-records.json'), warn: () => {} });

// A valid assertion of an agent that holds no lifecycle capability, over the exact body bytes.
function verifiedAssertion(body) {
    const caller = 'agent:repo/caller';
    return signAgentHttpAssertion({
        method: 'POST', path: '/api/marketplace/agents', body: Buffer.from(JSON.stringify(body ?? {})),
        targetAgent: 'ploinky-router', tool: `marketplace.${body.action}`,
        env: { PLOINKY_AGENT_ID: caller, PLOINKY_AGENT_SECRET: deriveAgentRequestSecret(caller) },
    });
}

const sessions = {
    'admin-a': { sessionId: 'admin-a', user: { id: 'admin-a', roles: ['admin'] } },
    'admin-b': { sessionId: 'admin-b', user: { id: 'admin-b', roles: ['admin'] } },
    member: { sessionId: 'member', user: { id: 'member', roles: ['user'] } },
};
const originalConfigured = authService.isConfigured;
const originalValidate = authService.validateSession;
authService.isConfigured = () => true;
authService.validateSession = async (id) => sessions[id] || null;
test.after(async () => {
    await lifecycleRecords.flush();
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

async function send({ method = 'POST', body, session = 'admin-a', prod = false, csrf = true, bearer = false, wait = false, query = '', action = async () => ({}), readManifest = () => ({}), isDraining = () => false, admit = null, routePlan = plan(), loadRegistry = registry, disable, disableAgentDependencies } = {}) {
    const req = Readable.from(method === 'GET' ? [] : [Buffer.from(JSON.stringify(body ?? {}))]);
    req.method = method;
    req.headers = { host: 'explorer.example.test', origin: 'https://explorer.example.test', ...(wait ? {} : { prefer: 'respond-async' }) };
    if (bearer) req.headers.authorization = `Bearer ${bearer === true ? 'not-a-real-assertion' : bearer}`;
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
        agentListOptions: { summaries: [], liveContainers: [], registry: loadRegistry() },
        loadAgentRegistry: loadRegistry,
        collectContainers: async () => [],
        enableAgentAction: () => assert.fail('a lifecycle action must not enable'),
        disableAgentAction: disable || (disableAgentDependencies ? undefined : () => assert.fail('a lifecycle action must not disable')),
        disableAgentDependencies,
        lifecycleAction: (target) => { calls.push(target); return action(target); },
        admitLifecycle: async (target) => {
            await admit?.();
            return lifecycle.admitLifecycleTarget(target, { loadRegistry, readManifest, isDraining });
        },
        readProd: () => prod,
        lifecycleRecords,
        logLifecycle: () => {},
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
            // An assertion that does not verify is refused first; a verified agent
            // without the lifecycle capability in the generation is refused by the caller rule.
            [{ bearer: true }, 401, 'agent_assertion_rejected'],
            [{ bearer: verifiedAssertion(body) }, 403, 'agent_action_forbidden'],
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
        assert.equal(sync.res.status, 500);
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
        loadRestart: async () => async (key, options) => runs.push(['restart', key, options]),
        loadReinstall: async () => async (key, options) => runs.push(['reinstall', key, options]),
    };
    assert.deepEqual(await runMarketplaceLifecycleRequest({ action: 'restart', agentRef: 'repo/beta', alias: 'blue' }, seams),
        { agentRef: 'repo/beta', alias: 'blue', containerName: 'c_beta_blue' });
    await runMarketplaceLifecycleRequest({ action: 'reinstall', agentRef: 'repo/beta', alias: '' }, seams);
    assert.deepEqual(runs, [['restart', 'c_beta_blue', { targetedOnly: true }], ['reinstall', 'c_beta', { targetedOnly: true }]]);
    for (const target of [{ agentRef: 'repo/gone' }, { agentRef: 'repo/twin' }, { agentRef: 'repo/canary' }]) {
        await assert.rejects(runMarketplaceLifecycleRequest({ action: 'restart', ...target }, seams), (error) => error.marketplaceRefusal === true);
    }
    assert.equal(runs.length, 2, 'an agent disabled while the request waited is neither restarted nor enabled');
});

test('a Router reinstall runs in the dependency refresh scope and never starts a Router', async () => {
    const seen = [];
    await reinstallFromRouter(async (key, options) => { seen.push([key, options, dependencyRefreshOperation() instanceof Map]); })('c_alpha', { targetedOnly: true });
    assert.deepEqual(seen, [['c_alpha', { routerRunning: true, targetedOnly: true }, true]]);
    assert.equal(dependencyRefreshOperation(), undefined);
});

test('a refusal of the one-instance boundary reaches the caller as its own refusal', () => {
    const refusal = new TargetedLifecycleRefusal('mps_peer_restart_required', 'This also restarts other agents.');
    const wrapped = new Error('Failed to restart container c', { cause: new Error('MPS', { cause: refusal }) });
    assert.deepEqual(serializeLifecycleError(wrapped),
        { message: 'This also restarts other agents.', code: 'mps_peer_restart_required', status: 409, marketplaceRefusal: true });
    assert.equal(serializeLifecycleError(new Error('crash')).marketplaceRefusal, undefined);
});

test('a failure cause names the innermost recorded step', () => {
    const inner = Object.assign(new Error('probe failed'), { applyStep: 'readiness' });
    const cause = lifecycle.lifecycleFailureCause(new Error('Failed to restart container', { cause: inner }), 'restart');
    assert.deepEqual([cause.step, cause.message], ['readiness', 'probe failed']);
    assert.equal(lifecycle.lifecycleFailureCause(new Error('plain'), 'reinstall').step, 'reinstall');
});

// Parent status of an agent with several enabled instances.
const parentRegistry = () => ({
    c_beta: record('beta', { runMode: 'isolated' }),
    c_beta_blue: record('beta', { alias: 'blue', runMode: 'shared' }),
    c_alpha: record('alpha', { runMode: 'isolated' }),
});
function parentOf(ref, { runtimeEntries = [], noWaitStates = new Map() } = {}) {
    const [repo, name] = ref.split('/');
    return __testables.buildMarketplaceState({ id: 'a', roles: ['admin'] }, {
        registry: parentRegistry(), runtimeEntries, noWaitStates, routing: {},
        summaries: [{ agents: [{ repo, name, about: '-', manifest: {} }] }],
    }).agents[0];
}
const runtimeEntry = (containerName, running, extra = {}) => ({ containerName, runtime: extra.runtime || 'podman',
    state: { status: running ? 'running' : 'exited', running, pid: running ? extra.pid : null } });

test('the parent status of several instances comes from one representative instance', () => {
    const stoppedFirst = parentOf('repo/beta', { runtimeEntries: [runtimeEntry('c_beta', false), runtimeEntry('c_beta_blue', true, { pid: 42, runtime: 'BWRAP' })] });
    assert.deepEqual([stoppedFirst.status, stoppedFirst.running, stoppedFirst.pid, stoppedFirst.containerName, stoppedFirst.runtime, stoppedFirst.enableMode, stoppedFirst.statusDetail],
        ['running', true, 42, 'c_beta_blue', 'bwrap', 'shared', '1 of 2 instances running']);
    const runningFirst = parentOf('repo/beta', { runtimeEntries: [runtimeEntry('c_beta', true, { pid: 7 }), runtimeEntry('c_beta_blue', false)] });
    assert.deepEqual([runningFirst.status, runningFirst.running, runningFirst.pid, runningFirst.containerName, runningFirst.runtime, runningFirst.enableMode, runningFirst.statusDetail],
        ['running', true, 7, 'c_beta', 'podman', 'isolated', '1 of 2 instances running']);
    for (const state of ['starting', 'failed']) {
        const withRunning = parentOf('repo/beta', {
            runtimeEntries: [runtimeEntry('c_beta', true, { pid: 7 })], noWaitStates: new Map([['c_beta_blue', { status: state, detail: 'x' }]]),
        });
        assert.deepEqual([withRunning.status, withRunning.containerName, withRunning.pid, withRunning.statusDetail], ['running', 'c_beta', 7, '1 of 2 instances running'], state);
        const withStopped = parentOf('repo/beta', {
            runtimeEntries: [runtimeEntry('c_beta', false)], noWaitStates: new Map([['c_beta_blue', { status: state, detail: 'x' }]]),
        });
        assert.deepEqual([withStopped.status, withStopped.running, withStopped.containerName, withStopped.enableMode, withStopped.statusDetail], [state, false, 'c_beta_blue', 'shared', '0 of 2 instances running'], state);
    }
    const alike = parentOf('repo/beta', { runtimeEntries: [runtimeEntry('c_beta', false), runtimeEntry('c_beta_blue', false)] });
    assert.deepEqual([alike.status, alike.running, alike.containerName, alike.statusDetail], ['stopped', false, 'c_beta', undefined]);
});

test('the parent status of one instance is that instance', () => {
    const running = parentOf('repo/alpha', { runtimeEntries: [runtimeEntry('c_alpha', true, { pid: 9 })] });
    assert.deepEqual([running.status, running.running, running.pid, running.containerName, running.runtime, running.enableMode, running.statusDetail],
        ['running', true, 9, 'c_alpha', 'podman', 'isolated', undefined]);
    const failed = parentOf('repo/alpha', { noWaitStates: new Map([['c_alpha', { status: 'failed', detail: 'boom' }]]) });
    assert.deepEqual([failed.status, failed.running, failed.pid, failed.containerName, failed.runtime, failed.statusDetail], ['failed', false, null, 'c_alpha', 'container', 'boom']);
});

// Restart and Reinstall failures: one decision for the receipt and the synchronous answer.
const hardwareFields = { reasonCode: 'controller_unavailable', key: 'ploinky_demo_agent', ref: 'demo/agent', alias: null, inputFingerprint: 'a'.repeat(64),
    reason: 'The memory controller is not delegated.', fix: 'Apply the delegation commands, then run ploinky restart.',
    causalPath: ['ploinky_demo_agent'], omittedPathCount: 0, additionalCauseCount: 0 };
const refusedOutcome = { ...hardwareFields, state: 'refused', code: HARDWARE_UNENFORCEABLE, blockedBy: null,
    requested: [{ field: 'memory', value: '512m', source: 'manifest' }],
    rootCause: { key: 'ploinky_demo_agent', ref: 'demo/agent', field: 'memory', reason: hardwareFields.reason, fix: hardwareFields.fix } };
const blockedOutcome = { ...hardwareFields, state: 'blocked', code: HARDWARE_DEPENDENCY_BLOCKED, reasonCode: 'dependency_blocked',
    blockedBy: { key: 'ploinky_dep_agent', ref: 'dep/agent' }, requested: [], causalPath: ['ploinky_demo_agent', 'ploinky_dep_agent'],
    rootCause: { key: 'ploinky_dep_agent', ref: 'dep/agent', field: 'memory', reason: hardwareFields.reason, fix: hardwareFields.fix } };
const recoverySentence = /Workspace recovery is required/;

async function failureOf(action, error) {
    const body = { action, agentRef: 'repo/alpha' };
    const throwing = typeof error === 'function' ? error : async () => { throw error; };
    const accepted = await send({ body, action: throwing });
    await settle();
    const { operation } = (await poll(accepted.res.body.operation)).res.body;
    assert.equal(operation.state, 'failed');
    const sync = await send({ wait: true, body, action: throwing });
    const { ok, error: code, ...fields } = sync.res.body;
    assert.equal(ok, false);
    assert.deepEqual({ code, ...fields }, operation.error, 'the synchronous body carries what the receipt carries');
    assert.doesNotMatch(JSON.stringify(sync.res.body), /SECRET|stack/);
    return { status: sync.res.status, failure: operation.error };
}

for (const action of ['restart_agent', 'reinstall_agent']) {
    test(`${action} failures carry their structured fields and a runtime failure status`, async () => {
        const label = action === 'restart_agent' ? 'Restart' : 'Reinstall';
        let result = await failureOf(action, new HardwareLimitsError(refusedOutcome));
        assert.equal(result.status, 422);
        assert.equal(result.failure.code, HARDWARE_UNENFORCEABLE);
        assert.equal(result.failure.hardwareOutcome.reasonCode, 'controller_unavailable');
        result = await failureOf(action, new Error('SECRET wrapper', { cause: new HardwareLimitsError(blockedOutcome) }));
        assert.equal(result.status, 424);
        assert.equal(result.failure.code, HARDWARE_DEPENDENCY_BLOCKED);
        result = await failureOf(action, Object.assign(new HardwareLimitsError(refusedOutcome), { recoveryRequired: true }));
        assert.equal(result.status, 422);
        assert.equal(result.failure.recoveryRequired, true);
        assert.match(result.failure.message, recoverySentence);
        assert.equal(result.failure.hardwareOutcome.code, HARDWARE_UNENFORCEABLE);
        result = await failureOf(action, Object.assign(new Error('Marketplace enable worker failed. SECRET'), { code: 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED', recoveryRequired: true }));
        assert.equal(result.status, 503);
        assert.equal(result.failure.code, 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED');
        assert.equal(result.failure.recoveryRequired, true);
        assert.match(result.failure.message, recoverySentence);
        result = await failureOf(action, Object.assign(new Error('SECRET'), { code: 'PLOINKY_WORKSPACE_MUTATION_RECOVERY_REQUIRED', recoveryRequired: true }));
        assert.deepEqual([result.status, result.failure.code, result.failure.recoveryRequired], [503, 'PLOINKY_WORKSPACE_MUTATION_RECOVERY_REQUIRED', true]);
        const wrapped = new Error('routine failed SECRET', { cause: new Error('inner', { cause: Object.assign(new Error('probe SECRET'), { code: 'PLOINKY_READINESS_FAILED' }) }) });
        result = await failureOf(action, wrapped);
        assert.equal(result.status, 502);
        assert.equal(result.failure.code, 'PLOINKY_READINESS_FAILED');
        assert.match(result.failure.message, new RegExp(`^${label} `));
        for (const [code, status] of [['EDGE_PREPARATION_BUSY', 409], ['EDGE_GENERATION_BUSY', 409], ['hardware_limits_transition', 409], ['identity_changed', 409],
            ['revision_conflict', 409], ['TARGETED_DRAIN_FAILED', 409], ['TARGETED_DRAIN_TIMEOUT', 504], ['apply_timeout', 504], ['TARGETED_RESTART_PUBLICATION_FAILED', 503], ['PLOINKY_DEPS_REBUILD_RECOVERY_REQUIRED', 503]]) {
            result = await failureOf(action, new Error('wrapped SECRET', { cause: Object.assign(new Error('inner SECRET'), { code }) }));
            assert.deepEqual([result.status, result.failure.code], [status, code]);
            assert.ok(!JSON.stringify(result.failure).includes('SECRET'), code);
            assert.doesNotMatch(result.failure.message, /not started/, 'a code met after the drain never says that nothing happened');
        }
        result = await failureOf(action, Object.assign(new Error('SECRET'), { code: 'PLOINKY_AGENT_DRAINING' }));
        assert.deepEqual([result.status, result.failure.code], [409, 'PLOINKY_AGENT_DRAINING']);
        result = await failureOf(action, Object.assign(new Error('SECRET'), { code: 'PLOINKY_MARKETPLACE_ENABLE_TIMEOUT', status: 504, recoveryRequired: true }));
        assert.deepEqual([result.status, result.failure.code, result.failure.recoveryRequired], [504, 'PLOINKY_MARKETPLACE_ENABLE_TIMEOUT', true]);
        assert.match(result.failure.message, new RegExp(`^${label} timed out\\.`));
        result = await failureOf(action, Object.assign(new Error('SECRET'), { code: 'EDGE_GENERATION_CHANGED', cause: { code: 'PLOINKY_RUNTIME_INPUT_CHANGED' } }));
        assert.deepEqual([result.status, result.failure.cause], [503, { code: 'PLOINKY_RUNTIME_INPUT_CHANGED' }]);
        result = await failureOf(action, new Error('/private/path SECRET'));
        assert.deepEqual([result.status, result.failure], [500, { code: 'marketplace_action_failed', message: `${label} failed.` }]);
        result = await failureOf(action, lifecycle.lifecycleRefusal('agent_not_enabled', 'This agent is not enabled. Enable it first.'));
        assert.deepEqual([result.status, result.failure.code], [409, 'agent_not_enabled']);
        result = await failureOf(action, lifecycle.lifecycleRefusal('agent_draining', 'Use Restart.', 422));
        assert.deepEqual([result.status, result.failure.code], [422, 'agent_draining']);
        result = await failureOf(action, Object.assign(new Error('Gone.'), { marketplaceRefusal: true, code: 'agent_gone', status: 99999 }));
        assert.equal(result.status, 409, 'a refusal status outside HTTP is not used');
    });
}

// Disable with several enabled instances.
async function disableSend(body, {
    reg = registry(), routing = { routes: {} }, session, whileWaiting, duringReconcile, onPreparation,
} = {}) {
    const disabled = [];
    const mutations = [];
    const assertLocked = () => {
        assert.equal(JSON.parse(fs.readFileSync(WORKSPACE_START_LOCK_PATH)).ownerPid, process.pid);
        assert.equal(JSON.parse(fs.readFileSync(path.join(workspace, '.ploinky/run/network.lock'))).pid, process.pid);
    };
    const dependencies = {
        loadAgentsImpl: () => { assertLocked(); return structuredClone(reg); },
        readRoutingImpl: () => structuredClone(routing),
        reconcileCanariesImpl: ({ primaryContainer }) => { duringReconcile?.(reg, primaryContainer); return []; },
        snapshotSourcesImpl: () => ({}),
        withApplyLock: callback => callback({}),
        readPreparationOwner: () => onPreparation?.(reg) || null,
        disableBusyRetryMs: 1,
        retireNoWaitMarkersImpl: () => { mutations.push('retire-markers'); },
        commitWithdrawal(next) {
            assertLocked();
            mutations.push('withdraw');
            reg = structuredClone(next.agents);
            routing = structuredClone(next.routing);
            return { selector: { state: 'active' } };
        },
        inactivateGeneration: () => assert.fail('unexpected fallback'),
        classifyRecordRuntimeImpl: () => ({ kind: 'container' }),
        stopAndRemoveImpl: name => { assertLocked(); disabled.push(name); return [name]; },
        containerExistsImpl: () => false,
    };
    const result = await send({
        wait: true, body: { action: 'disable_agent', ...body }, loadRegistry: () => reg, session,
        disableAgentDependencies: dependencies,
        disable: whileWaiting && (async admission => {
            const lease = await acquireWorkspaceMutationLease({ operation: 'fixture-registration' });
            try {
                const pending = disableMarketplaceAgent(admission, dependencies);
                whileWaiting(reg);
                return pending;
            } finally { releaseWorkspaceMutationLease(lease); }
        }),
    });
    return { ...result, disabled, reg, routing, mutations };
}

test('disable_agent of several instances needs the instance and disables exactly that record', async () => {
    __testables.marketplaceDependencyStatus.set('repo/beta', { status: 'failed' });
    const unnamed = await disableSend({ agentRef: 'repo/beta' });
    assert.equal(unnamed.res.status, 409);
    assert.deepEqual([unnamed.res.body.error, unnamed.res.body.message], ['agent_instance_required', 'This agent has several enabled instances. Choose one.']);
    assert.deepEqual(unnamed.disabled, []);
    assert.deepEqual(Object.keys(unnamed.reg).sort(), Object.keys(registry()).sort());
    const named = await disableSend({ agentRef: 'repo/beta', instance: 'c_beta_blue' });
    assert.equal(named.res.status, 200, JSON.stringify(named.res.body));
    assert.deepEqual(named.disabled, ['c_beta_blue']);
    assert.ok(named.reg.c_beta, 'the other instance record is untouched');
    assert.ok(__testables.marketplaceDependencyStatus.has('repo/beta'), 'an instance remains');
    const first = await disableSend({ agentRef: 'repo/beta', instance: 'c_beta' });
    assert.deepEqual(first.disabled, ['c_beta']);
    assert.ok(first.reg.c_beta_blue);
    const last = await disableSend({ agentRef: 'repo/beta', instance: 'c_beta' }, { reg: { c_beta: record('beta') } });
    assert.equal(last.res.status, 200);
    assert.equal(__testables.marketplaceDependencyStatus.has('repo/beta'), false, 'the last instance clears the dependency outcome');
});

test('disable_agent refuses an instance that is not a record of that agent, or not a string', async () => {
    for (const instance of [5, null, {}, ['c_beta']]) {
        const { res, disabled } = await disableSend({ agentRef: 'repo/beta', instance });
        assert.deepEqual([res.status, res.body.error, disabled], [400, 'invalid_agent_instance', []], JSON.stringify(instance));
    }
    for (const [agentRef, instance] of [['repo/beta', 'c_alpha'], ['repo/beta', 'repo/beta'], ['repo/beta', ''], ['repo/canary', 'c_canary'], ['repo/alpha', 'c_beta']]) {
        const { res, disabled } = await disableSend({ agentRef, instance });
        assert.deepEqual([res.status, res.body.error, disabled], [409, 'agent_instance_not_found', []], instance);
        assert.match(res.body.message, /Refresh/);
    }
});

test('disable_agent removes an exact single record and refuses an unknown source', async () => {
    const single = await disableSend({ agentRef: 'repo/alpha' });
    assert.equal(single.res.status, 200);
    assert.deepEqual(single.disabled, ['c_alpha']);
    const named = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha' });
    assert.deepEqual(named.disabled, ['c_alpha']);
    const reg = { ...registry(), c_other: record('other', { alias: 'alpha' }) };
    const alias = await disableSend({ agentRef: 'repo/alpha' }, { reg });
    assert.deepEqual(alias.disabled, ['c_alpha'], 'an alias equal to the agent name of another record is never picked');
    const none = await disableSend({ agentRef: 'repo/unknown' });
    assert.deepEqual([none.res.status, none.res.body.error, none.disabled, none.mutations], [409, 'agent_disable_blocked', [], []]);
});

test('a same-repository alias cannot substitute for an unregistered Marketplace source', async () => {
    const reg = { c_peer: record('peer', { alias: 'requested' }), c_other: record('requested', { repoName: 'other' }) };
    const routing = { routes: { requested: { agent: 'peer', repo: 'repo', alias: 'requested', container: 'c_peer' } } };
    __testables.marketplaceDependencyStatus.set('repo/requested', { status: 'failed' });
    const answer = await disableSend({ agentRef: 'repo/requested' }, { reg, routing });
    assert.deepEqual([answer.res.status, answer.res.body.error, answer.res.body.message], [409, 'agent_disable_blocked', 'not-found']);
    assert.deepEqual([answer.disabled, answer.mutations, answer.reg, answer.routing], [[], [], reg, routing]);
    assert.ok(__testables.marketplaceDependencyStatus.delete('repo/requested'));
});

test('registered Disable follows the persisted static owner when another record has its name as an alias', async () => {
    const reg = {
        static_alpha: record('alpha'), c_peer: record('peer', { alias: 'alpha' }),
        _config: { static: { agent: 'alpha' }, retained: true },
    };
    const routing = {
        static: { agent: 'repo/alpha', container: 'static_alpha' },
        routes: { alpha: { repo: 'repo', agent: 'alpha', container: 'static_alpha' } },
    };
    const peer = await disableSend({ agentRef: 'repo/peer' }, { reg, routing });
    assert.deepEqual([peer.res.status, peer.disabled], [200, ['c_peer']]);
    assert.deepEqual(peer.reg, { static_alpha: reg.static_alpha, _config: reg._config });
    assert.deepEqual(peer.routing, routing);
    const owner = await disableSend({ agentRef: 'repo/alpha' }, { reg, routing });
    assert.deepEqual([owner.res.status, owner.disabled], [200, ['static_alpha']]);
    assert.deepEqual(owner.reg, { c_peer: reg.c_peer, _config: { retained: true } });
    assert.deepEqual(owner.routing, { routes: {} });

    const aliasRoute = { repo: 'repo', agent: 'peer', alias: 'alpha', container: 'c_peer' };
    const selected = await disableSend({ agentRef: 'repo/peer' }, {
        reg: { ...reg, _config: { static: { agent: 'repo/peer' } } },
        routing: { static: { agent: 'repo/peer', container: 'c_peer' }, routes: { alpha: aliasRoute } },
    });
    assert.deepEqual([selected.res.status, selected.reg, selected.routing], [200, { static_alpha: reg.static_alpha }, { routes: {} }]);
    const conflicting = await disableSend({ agentRef: 'repo/peer' }, {
        reg, routing: { static: { agent: 'repo/alpha', container: 'c_peer' }, routes: { alpha: aliasRoute } },
    });
    assert.deepEqual([conflicting.res.status, conflicting.res.body.error, conflicting.reg, conflicting.disabled, conflicting.mutations],
        [409, 'agent_disable_blocked', reg, [], []]);
});

test('a replacement while Disable waits for the workspace lease cannot inherit a key', async () => {
    for (const field of ['repoName', 'agentName', 'alias', 'instanceId', 'enableGeneration', 'containerId', 'launchId']) {
        const reg = { c_alpha: record('alpha', { containerId: 'old-id', launchId: 'old-launch' }) };
        const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha' }, {
            reg, whileWaiting: current => { current.c_alpha[field] = 'replacement'; },
        });
        assert.deepEqual([answer.res.status, answer.res.body.error], [409, 'agent_instance_not_found'], field);
        assert.deepEqual([answer.reg.c_alpha[field], answer.disabled, answer.mutations], ['replacement', [], []], field);
    }
});

test('a registration that arrives during the wait neither upgrades static-only admission nor wins an omitted selection', async () => {
    for (const registered of [false, true]) {
        const reg = { _config: { static: { agent: 'repo/alpha' } } };
        if (registered) reg.c_alpha = record('alpha');
        const answer = await disableSend({ agentRef: 'repo/alpha' }, {
            reg, whileWaiting: current => { current.c_new = record('alpha', { alias: 'new' }); },
        });
        assert.deepEqual([answer.res.status, answer.res.body.error],
            [409, registered ? 'agent_instance_required' : 'agent_disable_blocked']);
        assert.deepEqual([answer.reg, answer.disabled, answer.mutations], [reg, [], []]);
    }
    const reg = { c_alpha: record('alpha'), _config: { static: { agent: 'repo/alpha' } } };
    const removed = await disableSend({ agentRef: 'repo/alpha' }, { reg, whileWaiting: current => { delete current.c_alpha; } });
    assert.deepEqual([removed.res.status, removed.res.body.error, removed.reg, removed.mutations],
        [409, 'agent_instance_not_found', reg, []]);
});

test('Disable rechecks the generation after canary reconciliation and on edge preparation retries', async () => {
    for (const boundary of ['duringReconcile', 'onPreparation']) {
        const reg = { c_alpha: record('alpha') };
        const answer = await disableSend({ agentRef: 'repo/alpha' }, { reg, [boundary]: current => {
            current.c_alpha.enableGeneration = 'replaced';
            return { pid: process.pid };
        } });
        assert.deepEqual([answer.res.status, answer.res.body.error, answer.reg.c_alpha.enableGeneration, answer.disabled, answer.mutations],
            [409, 'agent_instance_not_found', 'replaced', [], []], boundary);
    }
});

test('an explicitly selected instance keeps the dependency outcome when a peer arrives while waiting', async () => {
    __testables.marketplaceDependencyStatus.set('repo/alpha', { status: 'failed' });
    const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha' }, {
        reg: { c_alpha: record('alpha') },
        whileWaiting: current => { current.c_new = record('alpha', { alias: 'new' }); },
    });
    assert.deepEqual([answer.res.status, answer.disabled, Object.keys(answer.reg)], [200, ['c_alpha'], ['c_new']]);
    assert.equal('remainingInstances' in answer.res.body.result, false);
    assert.ok(__testables.marketplaceDependencyStatus.delete('repo/alpha'));
});

test('legacy static-only Disable requires exact source ownership without a conflicting container or route', async () => {
    const route = { agent: 'repo/alpha', container: 'c_static' };
    for (const [agent, routed, owner, routes, accepted] of [
        ['repo/alpha', undefined, undefined, {}, true],
        ['repo:alpha', undefined, undefined, {}, true],
        ['alpha', route, undefined, {}, true],
        ['alpha', undefined, undefined, { alpha: { repo: 'repo', agent: 'alpha', container: 'c_static' } }, true],
        ['alpha', undefined, undefined, {}, false],
        ['OTHER/alpha', route, undefined, {}, false],
        ['repo/alpha', route, record('peer', { alias: 'alpha' }), {}, false],
        ['repo/alpha', route, record('alpha', { canaryOf: 'primary' }), {}, false],
        ['repo/alpha', { ...route, container: 'other' }, undefined, {}, false],
        ['repo/alpha', { ...route, agent: 'other/alpha' }, undefined, {}, false],
        ['repo/alpha', route, undefined, { peer: { repo: 'other', agent: 'alpha', container: 'c_static' } }, false],
    ]) {
        const reg = { _config: { unrelated: true, static: { agent, container: 'c_static' } }, c_peer: record('peer') };
        if (owner) reg.c_static = owner;
        const routing = { routes, ...(routed ? { static: routed } : {}) };
        const answer = await disableSend({ agentRef: 'repo/alpha' }, { reg, routing });
        assert.deepEqual([answer.res.status, answer.disabled], [accepted ? 200 : 409, accepted ? ['c_static'] : []], JSON.stringify(reg));
        if (accepted) {
            assert.deepEqual(answer.reg, { _config: { unrelated: true }, c_peer: reg.c_peer });
            assert.equal(answer.res.body.result.status, 'static-removed');
        } else {
            assert.equal(answer.res.body.error, 'agent_disable_blocked');
            assert.deepEqual([answer.reg, answer.routing, answer.mutations], [reg, routing, []]);
        }
    }
});

test('duplicate records of one alias are disabled individually, and still refused by Restart and Reinstall', async () => {
    const unnamed = await disableSend({ agentRef: 'repo/twin' });
    assert.deepEqual([unnamed.res.status, unnamed.res.body.error, unnamed.disabled], [409, 'agent_instance_required', []]);
    const routing = { routes: { twin: { agent: 'twin', repo: 'repo', container: 'c_twin_1' } } };
    const second = await disableSend({ agentRef: 'repo/twin', instance: 'c_twin_2' }, { routing });
    assert.deepEqual([second.res.status, second.disabled], [200, ['c_twin_2']]);
    assert.ok(second.reg.c_twin_1);
    assert.deepEqual(second.routing, routing, 'the route still belongs to the surviving registry key');
    const restart = await send({ wait: true, body: { action: 'restart_agent', agentRef: 'repo/twin' } });
    assert.deepEqual([restart.res.status, restart.res.body.error, restart.calls], [409, 'agent_instance_ambiguous', []]);
});

// The same failures as the real worker wrapper delivers them.
const workerFailing = (emit) => () => runMarketplaceRestartWorker({ agentRef: 'repo/alpha' }, {
    retainLease: () => {},
    WorkerClass: class extends EventEmitter {
        constructor() { super(); queueMicrotask(() => emit(this)); }
        terminate() { return Promise.resolve(1); }
    },
});

test('failures delivered by the worker wrapper keep their code, status and typed outcome', async () => {
    const reported = (error) => (worker) => worker.emit('message', { ok: false, error });
    let result = await failureOf('restart_agent', workerFailing(worker => worker.emit('error', new Error('thread died SECRET'))));
    assert.deepEqual([result.status, result.failure.code, result.failure.recoveryRequired], [503, 'PLOINKY_MARKETPLACE_ENABLE_WORKER_FAILED', true]);
    result = await failureOf('restart_agent', workerFailing(worker => worker.emit('exit', 1)));
    assert.deepEqual([result.status, result.failure.recoveryRequired], [503, true]);
    result = await failureOf('restart_agent', workerFailing(reported({ message: 'refused', code: HARDWARE_UNENFORCEABLE, hardwareOutcome: refusedOutcome })));
    assert.deepEqual([result.status, result.failure.code, result.failure.hardwareOutcome.reasonCode], [422, HARDWARE_UNENFORCEABLE, 'controller_unavailable']);
    result = await failureOf('restart_agent', workerFailing(reported({ message: 'blocked', hardwareOutcome: blockedOutcome })));
    assert.deepEqual([result.status, result.failure.code], [424, HARDWARE_DEPENDENCY_BLOCKED]);
    result = await failureOf('restart_agent', workerFailing(reported({ message: 'Gone.', code: 'agent_gone', status: 422, marketplaceRefusal: true })));
    assert.deepEqual([result.status, result.failure.code, result.failure.message], [422, 'agent_gone', 'Gone.']);
    result = await failureOf('restart_agent', workerFailing(reported({
        message: 'routine', cause: { message: 'wrapped', cause: { message: 'probe SECRET', code: 'PLOINKY_READINESS_FAILED' } },
        lifecycleCause: { step: 'readiness', errorClass: 'Error', code: null, message: 'not ready' },
    })));
    assert.deepEqual([result.status, result.failure.code, result.failure.message], [502, 'PLOINKY_READINESS_FAILED', 'Restart stopped at readiness: Error: not ready']);
    result = await failureOf('restart_agent', workerFailing(reported({ message: 'plain SECRET' })));
    assert.deepEqual([result.status, result.failure.code], [500, 'marketplace_action_failed']);
});

test('a failure while the target is admitted is a bounded runtime failure, not a 400', async () => {
    for (const wait of [true, false]) {
        const { res, calls } = await send({ wait, body: { action: 'restart_agent', agentRef: 'repo/alpha' }, admit: () => { throw new Error('/private/path SECRET'); } });
        assert.deepEqual([res.status, res.body], [500, { ok: false, error: 'marketplace_action_failed', message: 'Restart failed.' }]);
        assert.deepEqual(calls, []);
    }
});
