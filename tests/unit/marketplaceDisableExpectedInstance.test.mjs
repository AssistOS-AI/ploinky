import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

// POST /api/marketplace/agents `disable_agent` with the optional `expectedInstanceId` and
// `expectedEnableGeneration`: the request names the instance a finding was about, and a
// different running instance answers 409 `stale_target` without being touched.

const workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'marketplace-disable-expected-'));
const previousCwd = process.cwd();
const previousKey = process.env.PLOINKY_MASTER_KEY;
const previousRoot = process.env.PLOINKY_WORKSPACE_ROOT;
process.chdir(workspace);
process.env.PLOINKY_MASTER_KEY = '5'.repeat(64);
process.env.PLOINKY_WORKSPACE_ROOT = workspace;
fs.mkdirSync('.ploinky');
const { handleMarketplaceRoutes } = await import('../../cli/server/authHandlers/marketplaceRoutes.js');
const { disableMarketplaceAgent } = await import('../../cli/utils/agents.js');
const { acquireWorkspaceMutationLease, releaseWorkspaceMutationLease, WORKSPACE_START_LOCK_PATH } = await import('../../cli/utils/runtime/maintenanceLocks.js');
const { authService, SSO_AUTH_COOKIE_NAME } = await import('../../cli/server/authHandlers/shared.js');
const { mintBrowserCsrfToken } = await import('../../cli/server/browserMutationSecurity.js');
const { createMarketplaceLifecycleRecords } = await import('../../cli/server/authHandlers/marketplaceLifecycleRecords.mjs');
const lifecycleRecords = createMarketplaceLifecycleRecords({ file: path.join(workspace, '.ploinky', 'data', 'lifecycle-records.json'), warn: () => {} });

const sessions = { 'admin-a': { sessionId: 'admin-a', user: { id: 'admin-a', roles: ['admin'] } } };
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

const record = (agentName, extra = {}) => ({
    type: 'agent', repoName: 'repo', agentName, instanceId: `i-${agentName}`, enableGeneration: `g-${agentName}`, runMode: 'isolated', ...extra,
});
const registry = () => ({
    c_alpha: record('alpha'),
    c_beta: record('beta'),
    c_beta_blue: record('beta', { alias: 'blue', instanceId: 'i-beta-blue', enableGeneration: 'g-beta-blue' }),
    c_canary: record('canary', { canaryOf: 'c_alpha' }),
    _config: { static: { agent: 'alpha' } },
});

const snapshot = { generation: 'g', agents: { shell: { type: 'agent', agentName: 'shell', repoName: 'repo', auth: { mode: 'sso' } } }, routing: { static: { agent: 'shell' }, routes: { shell: { agent: 'shell', repo: 'repo' } } }, manifests: {} };
const plan = () => ({ ok: true, kind: 'router-surface', surface: 'marketplace-ui', listener: 'public', hostSelection: { kind: 'agent-root', record: { routeKey: 'shell' } }, forwarding: { protocol: 'https', authority: 'explorer.example.test' }, snapshot, lease: { id: 'g', snapshot, commit: () => true } });

function mockResponse() {
    const res = { status: 0, headers: {}, body: undefined };
    res.setHeader = (key, value) => { res.headers[key.toLowerCase()] = value; };
    res.writeHead = (status) => { res.status = status; };
    res.end = (value) => { res.body = value === undefined ? undefined : JSON.parse(value); res.ended = true; };
    return res;
}

// The administrator's synchronous request, with the same dependencies the Marketplace suite injects:
// a fake runtime, the real workspace lock and a registry the test can change while the lock is awaited.
async function disableSend(body, { reg = registry(), routing = { routes: {} }, whileWaiting, duringReconcile } = {}) {
    const disabled = [];
    const mutations = [];
    const assertLocked = () => {
        assert.equal(JSON.parse(fs.readFileSync(WORKSPACE_START_LOCK_PATH)).ownerPid, process.pid);
    };
    const dependencies = {
        loadAgentsImpl: () => { assertLocked(); return structuredClone(reg); },
        readRoutingImpl: () => structuredClone(routing),
        reconcileCanariesImpl: ({ primaryContainer }) => { duringReconcile?.(reg, primaryContainer); return []; },
        snapshotSourcesImpl: () => ({}),
        withApplyLock: callback => callback({}),
        readPreparationOwner: () => null,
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
    const req = Readable.from([Buffer.from(JSON.stringify({ action: 'disable_agent', ...body }))]);
    req.method = 'POST';
    req.headers = { host: 'explorer.example.test', origin: 'https://explorer.example.test' };
    req.headers.cookie = `${SSO_AUTH_COOKIE_NAME}=admin-a`;
    req.session = sessions['admin-a'];
    req.headers['x-ploinky-browser-csrf-token'] = mintBrowserCsrfToken({ req, routePlan: plan(), authContext: { boundHostRouteKey: 'shell' }, sessionId: 'admin-a' });
    const res = mockResponse();
    const logged = [];
    await handleMarketplaceRoutes(req, res, new URL('https://explorer.example.test/api/marketplace/agents'), {
        routePlan: plan(),
        agentListOptions: { summaries: [], liveContainers: [], registry: reg },
        loadAgentRegistry: () => reg,
        collectContainers: async () => [],
        enableAgentAction: () => assert.fail('a disable must not enable'),
        disableAgentDependencies: dependencies,
        // A request that has to wait for the workspace lease is where an instance can be replaced.
        disableAgentAction: whileWaiting && (async admission => {
            const lease = await acquireWorkspaceMutationLease({ operation: 'fixture-registration' });
            try {
                const pending = disableMarketplaceAgent(admission, dependencies);
                whileWaiting(reg);
                return pending;
            } finally { releaseWorkspaceMutationLease(lease); }
        }),
        lifecycleRecords,
        logLifecycle: (name, fields) => logged.push([name, fields]),
    });
    return { res, disabled, reg, routing, mutations, logged };
}

const unchanged = (answer, reg = registry()) => {
    assert.deepEqual([answer.disabled, answer.mutations, answer.reg, answer.routing], [[], [], reg, { routes: {} }]);
};

test('matching expected values disable exactly that instance', async () => {
    const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' });
    assert.equal(answer.res.status, 200, JSON.stringify(answer.res.body));
    assert.deepEqual(answer.disabled, ['c_alpha']);
    assert.equal(answer.reg.c_alpha, undefined);
    const one = await disableSend({ agentRef: 'repo/beta', instance: 'c_beta_blue', expectedInstanceId: 'i-beta-blue' });
    assert.deepEqual([one.res.status, one.disabled], [200, ['c_beta_blue']]);
    const other = await disableSend({ agentRef: 'repo/beta', instance: 'c_beta_blue', expectedEnableGeneration: 'g-beta-blue' });
    assert.deepEqual([other.res.status, other.disabled], [200, ['c_beta_blue']]);
});

test('a stale instance id answers 409 stale_target and leaves the running instance alone', async () => {
    const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-earlier', expectedEnableGeneration: 'g-alpha' });
    assert.equal(answer.res.status, 409);
    assert.deepEqual(answer.res.body, {
        ok: false,
        error: 'stale_target',
        message: 'A different instance of this agent is running now. Review the current instance before disabling it.',
    });
    unchanged(answer);
    assert.equal(answer.logged.at(-1)[1].code, 'stale_target');
});

test('a stale enable generation answers the same, and either value alone is enough to refuse', async () => {
    const generation = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-earlier' });
    assert.deepEqual([generation.res.status, generation.res.body.error], [409, 'stale_target']);
    unchanged(generation);
    const only = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedEnableGeneration: 'g-earlier' });
    assert.deepEqual([only.res.status, only.res.body.error], [409, 'stale_target']);
    unchanged(only);
});

test('the values of another instance of the same agent are stale for this one', async () => {
    const answer = await disableSend({ agentRef: 'repo/beta', instance: 'c_beta', expectedInstanceId: 'i-beta-blue', expectedEnableGeneration: 'g-beta-blue' });
    assert.deepEqual([answer.res.status, answer.res.body.error], [409, 'stale_target']);
    unchanged(answer);
});

test('an instance replaced while the request waits for the lock is caught under the lock', async () => {
    for (const field of ['instanceId', 'enableGeneration']) {
        const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' }, {
            whileWaiting: current => { current.c_alpha[field] = 'replacement'; },
        });
        assert.deepEqual([answer.res.status, answer.res.body.error], [409, 'stale_target'], field);
        const expected = registry();
        expected.c_alpha[field] = 'replacement';
        unchanged(answer, expected);
    }
});

test('an instance replaced during canary reconciliation is caught on the second look', async () => {
    const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-alpha' }, {
        duringReconcile: current => { current.c_alpha.instanceId = 'replacement'; },
    });
    assert.deepEqual([answer.res.status, answer.res.body.error], [409, 'stale_target']);
    assert.deepEqual([answer.disabled, answer.mutations], [[], []]);
});

test('without expected values the request behaves as before', async () => {
    const plain = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha' });
    assert.deepEqual([plain.res.status, plain.disabled], [200, ['c_alpha']]);
    const single = await disableSend({ agentRef: 'repo/alpha' });
    assert.deepEqual([single.res.status, single.disabled], [200, ['c_alpha']]);
    const several = await disableSend({ agentRef: 'repo/beta' });
    assert.deepEqual([several.res.status, several.res.body.error, several.disabled], [409, 'agent_instance_required', []]);
    const replaced = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha' }, {
        whileWaiting: current => { current.c_alpha.instanceId = 'replacement'; },
    });
    assert.deepEqual([replaced.res.status, replaced.res.body.error, replaced.disabled], [409, 'agent_instance_not_found', []]);
});

test('expected values of a canary, an agent without an instance or a static-only target refuse without a mutation', async () => {
    for (const [agentRef, instance, reg] of [
        ['repo/canary', 'c_canary', registry()],
        ['repo/gamma', 'c_gamma', registry()],
        ['repo/alpha', undefined, { _config: { static: { agent: 'repo/alpha' } } }],
        ['repo/alpha', 'c_alpha', { _config: { static: { agent: 'repo/alpha' } } }],
    ]) {
        const answer = await disableSend({ agentRef, ...(instance === undefined ? {} : { instance }), expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' }, { reg });
        assert.deepEqual([answer.res.status, answer.res.body.error], [409, 'agent_instance_not_found'], `${agentRef} ${instance}`);
        assert.deepEqual([answer.disabled, answer.mutations], [[], []]);
    }
});

const candidateKey = 'c_alpha__candidate_437f67392dd6';
const recreated = (extra = {}) => {
    const reg = registry();
    delete reg.c_alpha;
    reg[candidateKey] = record('alpha', { instanceId: 'i-alpha-2', enableGeneration: 'g-alpha-2', ...extra });
    return reg;
};

test('a finding about the key an ordinary recreate replaced answers stale_target and the new instance keeps running', async () => {
    const reg = recreated({ alias: 'blue' });
    const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' }, { reg });
    assert.deepEqual([answer.res.status, answer.res.body.error], [409, 'stale_target']);
    assert.deepEqual([answer.disabled, answer.mutations, answer.reg], [[], [], reg]);
    const logged = answer.logged.at(-1)[1];
    assert.deepEqual([logged.code, logged.alias], ['stale_target', 'blue'], 'the audit entry names the alias of the running instance');
    assert.equal(JSON.stringify(answer.logged).includes('i-alpha'), false, 'the given values are not logged');
    // Without the values the old answer stays.
    const plain = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha' }, { reg });
    assert.deepEqual([plain.res.status, plain.res.body.error, plain.disabled], [409, 'agent_instance_not_found', []]);
    // The values of the new instance on its own key still disable it.
    const own = await disableSend({ agentRef: 'repo/alpha', instance: candidateKey, expectedInstanceId: 'i-alpha-2', expectedEnableGeneration: 'g-alpha-2' }, { reg });
    assert.deepEqual([own.res.status, own.disabled], [200, [candidateKey]]);
});

test('the admission-time stale answer logs the alias of the selected instance', async () => {
    const reg = registry();
    reg.c_alpha.alias = 'blue';
    const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-earlier' }, { reg });
    assert.deepEqual([answer.res.body.error, answer.logged.at(-1)[1].alias], ['stale_target', 'blue']);
});

test('a replacement under another key, or a rotated generation, while the request waits is a stale target', async () => {
    const replaced = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' }, {
        whileWaiting: (current) => { delete current.c_alpha; current[candidateKey] = record('alpha', { instanceId: 'i-alpha-2', enableGeneration: 'g-alpha-2' }); },
    });
    assert.deepEqual([replaced.res.status, replaced.res.body.error, replaced.disabled, replaced.mutations], [409, 'stale_target', [], []]);
    assert.ok(replaced.reg[candidateKey], 'the replacement is untouched');
    const rotated = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-alpha' }, {
        whileWaiting: (current) => { current.c_alpha.enableGeneration = 'g-rotated'; },
    });
    assert.deepEqual([rotated.res.status, rotated.res.body.error, rotated.disabled, rotated.mutations], [409, 'stale_target', [], []]);
    const gone = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', expectedInstanceId: 'i-alpha' }, {
        whileWaiting: (current) => { delete current.c_alpha; },
    });
    assert.deepEqual([gone.res.status, gone.res.body.error, gone.disabled], [409, 'agent_instance_not_found', []]);
});

test('malformed expected values are invalid input', async () => {
    for (const [field, code] of [['expectedInstanceId', 'invalid_expected_instance_id'], ['expectedEnableGeneration', 'invalid_expected_enable_generation']]) {
        for (const value of [5, null, true, {}, ['i-alpha']]) {
            const answer = await disableSend({ agentRef: 'repo/alpha', instance: 'c_alpha', [field]: value });
            assert.deepEqual([answer.res.status, answer.res.body.error, answer.disabled, answer.mutations], [400, code, [], []], `${field} ${JSON.stringify(value)}`);
        }
    }
});
