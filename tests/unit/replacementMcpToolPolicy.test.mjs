import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// A restart of a host-sandbox agent and a `ploinky reinstall` of any agent
// replace the runtime through one coordinated identity rotation. Like a
// targeted restart, they publish the default MCP policy of the tools the code
// on disk added, in the generation that publishes the replacement: additive
// (a staged reinstall), withdrawn (a sandbox restart, a fixed-port reinstall)
// or inactive (when the withdrawal cannot be proven). Without that, the new
// tools had no policy entry and failed closed ("Access denied") until the
// Router restarted or the agent was enabled again. Persisted entries keep
// winning, a peer's pending tool is not seeded and an invalid tag stays denied.

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-replacement-mcp-policy-'));
const previous = {};
for (const [name, value] of Object.entries({ PLOINKY_WORKSPACE_ROOT: workspace, PLOINKY_ROUTER_HOST_PORT: '18080', PLOINKY_MEDIA_HOST_PORT: '17891' })) {
    previous[name] = process.env[name];
    process.env[name] = value;
}

const edge = await import('../../cli/sandbox/edgeGeneration.js');
const { withNetworkLifecycleLock } = await import('../../cli/sandbox/networkLifecycle.js');
const { coordinateReplacementRuntimeIdentity } = await import('../../cli/sandbox/docker/agentServiceManager.js');
const { activatePreparedRuntimeAfterReadiness } = await import('../../cli/commands/workspaceUtil.js');
const { withEdgeSelectionObserver } = await import('../../cli/sandbox/edgeSelectionMutations.mjs');
const { McpToolPolicy } = await import('../../cli/server/policy/McpToolPolicy.js');
const { PolicyStateRepository } = await import('../../cli/server/policy/PolicyStateRepository.js');
const { FileSystemPolicyStateStore } = await import('../../cli/server/policy/FileSystemPolicyStateStore.js');

test.after(() => {
    for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
});

const ploinkyDir = path.join(workspace, '.ploinky');
const repoDir = path.join(ploinkyDir, 'repos', 'fx');
const policyFile = path.join(ploinkyDir, 'data', 'router-security', 'policy-state.json');
const HOST = 'app.example.com';
const options = { workspaceRoot: workspace };
const NAMES = ['alpha', 'beta', 'root'];
const USER = Object.freeze({ kind: 'user', isAdmin: false });
const ADMIN = Object.freeze({ kind: 'user', isAdmin: true });
const AT = '2026-12-01T00:00:00.000Z';
const container = (name) => `${name}-container`;
const agentDir = (name) => path.join(repoDir, name);
const manifests = () => ({
    alpha: { container: 'node:20' },
    beta: { container: 'node:20' },
    root: { container: 'node:20', ploinky: 'sso enable', enable: ['alpha', 'beta'] },
});
// What the Router's boot bootstrap or an earlier enable left, plus two entries
// an administrator changed: `tune` raised to admin, `off` disabled.
const entry = (agent, tool, access, extra = {}) => ({ agent, tool, access, source: 'mcp-config', enabled: true,
    createdAt: AT, createdBy: 'router:boot', updatedAt: AT, updatedBy: 'router:boot', ...extra });
const publishedEntries = () => [
    entry('alpha', 'list', 'authenticated'),
    entry('alpha', 'tune', 'admin', { source: 'admin', updatedBy: 'admin:operator' }),
    entry('alpha', 'off', 'authenticated', { enabled: false, updatedBy: 'admin:operator' }),
    entry('beta', 'peek', 'authenticated'),
];
const publishedTools = () => ({
    alpha: [{ name: 'list' }, { name: 'tune' }, { name: 'off' }],
    beta: [{ name: 'peek' }],
    root: [],
});

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeTools = (name, tools) => writeJson(path.join(agentDir(name), 'mcp-config.json'), { tools });
const record = (name) => ({ type: 'agent', repoName: 'fx', agentName: name, instanceId: `${name}-instance`, enableGeneration: `${name}-generation`,
    profile: 'default', auth: { mode: 'none' }, containerId: Buffer.from(name.padEnd(32, '.')).toString('hex').slice(0, 64), runtime: 'podman' });

function seed() {
    fs.rmSync(ploinkyDir, { recursive: true, force: true });
    const all = manifests();
    const tools = publishedTools();
    for (const name of NAMES) {
        writeJson(path.join(agentDir(name), 'manifest.json'), all[name]);
        writeTools(name, tools[name]);
    }
    writeJson(path.join(ploinkyDir, 'routing.json'), {
        routes: Object.fromEntries(NAMES.map((name, index) => [name, { repo: 'fx', agent: name, container: container(name), hostPath: agentDir(name), hostPort: 41001 + index }])),
        static: { agent: 'root', container: container('root') },
    });
    writeJson(path.join(ploinkyDir, 'agents.json'), Object.fromEntries(NAMES.map((name) => [container(name), record(name)])));
    writeJson(path.join(ploinkyDir, 'data', 'edge-routing', 'desired.json'),
        { hosts: { [HOST]: { agent: 'fx/root', routerSurfaces: ['browser-auth', 'agent-mcp', 'marketplace-ui', 'webchat'] } } });
    writeJson(policyFile, { schema: 'router-policy', httpRoutes: [], mcpTools: publishedEntries() });
    edge.applyEdgeRoutingGeneration({ ...options, reason: 'replacement-mcp-policy-fixture', publicationState: 'error' });
}

// `ploinky update repo fx`: the target gains three tools and re-tags an
// administered one; a peer gains a tool it has not been replaced for.
function updateRepository() {
    writeTools('alpha', [
        { name: 'list' }, { name: 'tune', tags: ['internal'] }, { name: 'off' },
        { name: 'edit' }, { name: 'purge', tags: ['admin'] }, { name: 'bad', tags: ['bogus'] },
    ]);
    writeTools('beta', [{ name: 'peek' }, { name: 'pending' }]);
}

const active = () => edge.loadActiveEdgeRoutingGeneration(options);
const locked = (run) => withNetworkLifecycleLock((networkLifecycleCapability) => run(networkLifecycleCapability));
const decide = (agent, tool, caller = USER) => new McpToolPolicy({
    repository: new PolicyStateRepository({ store: new FileSystemPolicyStateStore({ file: () => policyFile }) }),
}).evaluate({ agent, tool, caller });
const capture = () => edge.captureTargetedPublication({ ...options, containerName: container('alpha'), agentPath: agentDir('alpha'),
    manifest: readJson(path.join(agentDir('alpha'), 'manifest.json')), requireCurrentManifests: true });
// The withdrawal of a replacement that cannot be proven a subset falls back
// to the inactive same-name rotation.
const unprovenWithdrawal = { commitWithdrawal() { throw Object.assign(new Error('cannot be proven'), { code: 'EDGE_WITHDRAWAL_NOT_SUBSET' }); } };

// How each operation reaches coordinateReplacementRuntimeIdentity
// (ensureAgentService's container and host-sandbox branches).
const OPERATIONS = {
    'sandbox restart': { mode: 'withdrawn', rotation: { reason: 'restart command', sandboxRuntime: true } },
    'Marketplace sandbox restart': { mode: 'withdrawn', publication: true, rotation: { reason: 'restart command', sandboxRuntime: true } },
    'sandbox restart without a provable withdrawal': { mode: 'inactive', rotation: { reason: 'restart command', sandboxRuntime: true }, dependencies: unprovenWithdrawal },
    reinstall: { mode: 'additive', rotation: { reason: 'reinstall command', stageAlongsidePredecessor: true } },
    'Marketplace reinstall': { mode: 'additive', publication: true, rotation: { reason: 'reinstall command', stageAlongsidePredecessor: true } },
    'fixed-port reinstall': { mode: 'withdrawn', rotation: { reason: 'reinstall command', stageAlongsidePredecessor: true, portMappings: [{ containerPort: 7000, hostPort: 41001 }] } },
    'reinstall of a drifted workspace': { mode: 'inactive', rotation: { reason: 'reinstall command' }, dependencies: unprovenWithdrawal },
};

function rotate(operation, dependencies = {}) {
    const { rotation, publication } = OPERATIONS[operation];
    return locked((networkLifecycleCapability) => coordinateReplacementRuntimeIdentity({
        containerName: container('alpha'), existingRecord: active().generation.agents[container('alpha')], networkLifecycleCapability,
        ...rotation, ...(publication ? { targetedPublication: capture() } : {}),
    }, { ...OPERATIONS[operation].dependencies, ...dependencies }));
}
// The reinstall and restart commands publish a ready replacement this way.
function activate(rotated, dependencies = {}) {
    return locked((networkLifecycleCapability) => activatePreparedRuntimeAfterReadiness({
        result: {
            containerName: rotated.candidateContainerName, hostPort: 42002, requiresEdgeActivation: true, preparationLease: rotated.preparationLease,
            registryRecord: { ...rotated.preparedRegistryRecord, containerId: 'e'.repeat(64) },
            ...(rotated.candidateContainerName === container('alpha') ? {} : { replacementPredecessor: { containerName: container('alpha'), containerId: 'f'.repeat(64) } }),
        },
        routeKey: 'alpha', repoName: 'fx', shortAgentName: 'alpha', agentPath: agentDir('alpha'), networkLifecycleCapability,
    }, { retirePredecessor() {}, retireEntriesAfterApply: async () => {}, ...dependencies }));
}
async function replace(operation, dependencies = {}) {
    const writes = [];
    let rotated;
    await withEdgeSelectionObserver((write) => writes.push(write), async () => {
        rotated = await rotate(operation, dependencies);
        await activate(rotated);
    });
    return { rotated, writes };
}
async function quietly(run) {
    const warnings = [];
    const { warn, log } = console;
    console.warn = (...args) => warnings.push(args.join(' '));
    console.log = () => {};
    try {
        return { result: await run(), warnings };
    } finally {
        console.warn = warn;
        console.log = log;
    }
}

function assertReplacementServed(rotated, mode) {
    if (mode === 'inactive') assert.equal(edge.isActiveBoundPreparationLease(rotated.preparationLease), false, 'fixture: an inactive rotation');
    else assert.equal(rotated.preparationLease.mode, mode, 'fixture: the expected edge transaction');
    const generation = active().generation;
    assert.equal(active().selector.state, 'active');
    assert.equal(generation.routing.routes.alpha.container, rotated.candidateContainerName);
    assert.equal(generation.routing.routes.alpha.hostPort, 42002);
    assert.equal(generation.routing.routes.alpha.draining, undefined, 'the route is not left drained');
    assert.equal(generation.agents[rotated.candidateContainerName].instanceId, rotated.instanceId);
}

function assertNewToolsPublished() {
    assert.equal(decide('alpha', 'edit').allow, true, 'a new untagged tool is open to authenticated users');
    assert.equal(decide('alpha', 'purge').code, 'ADMIN_REQUIRED', 'a new admin tool keeps its tag');
    assert.equal(decide('alpha', 'purge', ADMIN).allow, true);
    assert.equal(decide('alpha', 'bad').code, 'AGENT_POLICY_DENIED', 'an invalid tag stays deny-by-default');
    assert.equal(decide('beta', 'pending').code, 'AGENT_POLICY_DENIED', 'a peer is not seeded by this replacement');
    const entries = readJson(policyFile).mcpTools;
    assert.deepEqual(entries.slice(0, publishedEntries().length), publishedEntries(), 'persisted entries are untouched');
    assert.deepEqual(entries.slice(publishedEntries().length).map(({ agent, tool, access, source, enabled }) => ({ agent, tool, access, source, enabled })), [
        { agent: 'alpha', tool: 'edit', access: 'authenticated', source: 'mcp-config', enabled: true },
        { agent: 'alpha', tool: 'purge', access: 'admin', source: 'mcp-config', enabled: true },
    ]);
    assert.equal(decide('alpha', 'tune').code, 'ADMIN_REQUIRED', 'an administered entry wins over the new tag');
    assert.equal(decide('alpha', 'off').code, 'AGENT_POLICY_DENIED', 'a disabled entry stays disabled');
    // The policy the Router reads is the published generation's source.
    assert.deepEqual(active().generation.policy, readJson(policyFile));
    edge.assertActiveEdgeRoutingSourcesCurrent(options);
}

for (const [operation, { mode }] of Object.entries(OPERATIONS)) {
    test(`a ${operation} publishes the new tools' default policy with its replacement`, async () => {
        seed();
        updateRepository();
        assert.equal(decide('alpha', 'edit').code, 'AGENT_POLICY_DENIED', 'fixture: denied before the replacement');
        const { result: { rotated, writes } } = await quietly(() => replace(operation));
        if (mode !== 'inactive') {
            assert.ok(writes.length > 0 && writes.every((write) => write.after.state === 'active'), 'the selector is never written inactive');
        }
        assertReplacementServed(rotated, mode);
        assertNewToolsPublished();
    });
}

test('a withdrawn replacement committed from supplied sources, as the Watchdog does, carries the new tools too', async () => {
    seed();
    updateRepository();
    const { result: rotated } = await quietly(() => rotate('sandbox restart'));
    assert.equal(rotated.preparationLease.mode, 'withdrawn');
    edge.withEdgeGenerationApplyLock((applyLockCapability) => {
        const generation = active().generation;
        const agents = structuredClone(generation.agents);
        agents[container('alpha')] = { ...rotated.preparedRegistryRecord, containerId: 'e'.repeat(64) };
        const routing = structuredClone(generation.routing);
        delete routing.routes.alpha.draining;
        delete routing.routes.alpha.drainOwner;
        routing.routes.alpha.hostPort = 42002;
        edge.commitAdditiveEdgeRoutingGeneration(rotated.preparationLease, { ...options, agents, routing, applyLockCapability });
    }, { ...options, preparationLease: rotated.preparationLease });
    assertReplacementServed({ ...rotated, candidateContainerName: container('alpha') }, 'withdrawn');
    assertNewToolsPublished();
});

test('a refused withdrawn commit restores the predecessor policy it carried the new tools over', async () => {
    seed();
    updateRepository();
    const before = fs.readFileSync(policyFile);
    const { result: rotated } = await quietly(() => rotate('sandbox restart'));
    // A peer's record changes after the preparation: the commit that carried
    // the prepared policy into the mutable sources must be refused.
    const agentsFile = path.join(ploinkyDir, 'agents.json');
    const agents = readJson(agentsFile);
    agents[container('beta')] = { ...agents[container('beta')], instanceId: 'beta-moved' };
    writeJson(agentsFile, agents);
    // No runtime cleanup: the commit's own refusal restores the sources.
    await assert.rejects(quietly(() => activate(rotated, { cleanupFailure() {} })), (error) => error.code === 'EDGE_PREPARATION_SOURCE_CHANGED');
    assert.deepEqual(fs.readFileSync(policyFile), before, 'the predecessor policy is restored');
    assert.equal(decide('alpha', 'edit').code, 'AGENT_POLICY_DENIED');
    assert.equal(active().selector.state, 'active');
    assert.equal(active().generation.routing.routes.alpha.draining, true, 'the route stays withdrawn until a proven commit');
    edge.abortEdgeRoutingPreparation(rotated.preparationLease, options);
    assert.deepEqual(fs.readFileSync(policyFile), before);
});

test('a replacement without new tools leaves the published policy bytes alone', async () => {
    for (const operation of Object.keys(OPERATIONS)) {
        seed();
        const before = fs.readFileSync(policyFile);
        const policyDigest = active().generation.sourceDigests.policy;
        await quietly(() => replace(operation));
        assert.deepEqual(fs.readFileSync(policyFile), before, operation);
        assert.equal(active().generation.sourceDigests.policy, policyDigest, operation);
    }
});

test('a seed that cannot be computed or is refused warns and still publishes the replacement', async () => {
    const failures = {
        // The policy source cannot be read. (A missing or unparsable
        // mcp-config has no defaults at all, as at Router start.)
        unreadable: { seedMcpToolPolicy() { throw new Error('mcp-config unreadable'); } },
        // A seed that would change a published entry is refused by the
        // prepare that guards it (the inactive rotation has no such guard:
        // it publishes its sources as a whole, like a Router start).
        refused: { seedMcpToolPolicy() {
            const document = readJson(policyFile);
            document.mcpTools[1] = { ...document.mcpTools[1], access: 'authenticated' };
            document.mcpTools.push(entry('alpha', 'edit', 'authenticated'));
            return { document, added: [document.mcpTools.at(-1)] };
        } },
    };
    const reasons = { unreadable: 'mcp-config unreadable', refused: 'may only add MCP tool defaults' };
    for (const [kind, dependencies] of Object.entries(failures)) {
        for (const [operation, { mode }] of Object.entries(OPERATIONS)) {
            if (kind === 'refused' && mode === 'inactive') continue;
            seed();
            updateRepository();
            const before = fs.readFileSync(policyFile);
            const { result: { rotated }, warnings } = await quietly(() => replace(operation, dependencies));
            assertReplacementServed(rotated, mode);
            assert.deepEqual(fs.readFileSync(policyFile), before, `${kind} ${operation}: the published policy is unchanged`);
            assert.equal(decide('alpha', 'edit').code, 'AGENT_POLICY_DENIED', `${kind} ${operation}`);
            assert.ok(warnings.some((line) => line.includes(container('alpha')) && line.includes(reasons[kind])), `${kind} ${operation}: ${warnings.join('\n')}`);
        }
    }
});

test('an additive replacement refuses any policy change beyond its own new tool defaults', () => {
    const attempts = {
        'an existing entry': (policy) => { policy.mcpTools[1] = { ...policy.mcpTools[1], access: 'authenticated' }; },
        'a removed entry': (policy) => { policy.mcpTools.splice(2, 1); },
        'a peer tool': (policy) => { policy.mcpTools.push(entry('beta', 'pending', 'authenticated')); },
        'a duplicate tool': (policy) => { policy.mcpTools.push(entry('alpha', 'list', 'authenticated')); },
        'a disabled default': (policy) => { policy.mcpTools.push(entry('alpha', 'edit', 'authenticated', { enabled: false })); },
        'a route policy': (policy) => { policy.httpRoutes.push({ path: '/alpha/open/*', access: 'public' }); },
    };
    for (const [label, change] of Object.entries(attempts)) {
        seed();
        const policy = readJson(policyFile);
        change(policy);
        const selector = edge.readEdgeRoutingSelection(options).selector;
        const { generation } = active();
        assert.throws(() => edge.withEdgeGenerationApplyLock((applyLockCapability) => edge.prepareAdditiveEdgeRoutingGeneration({
            ...options, routing: generation.routing, agents: generation.agents, policy, policyOwner: container('alpha'), applyLockCapability,
        }), options), (error) => error.code === 'EDGE_ADDITIVE_POLICY_NOT_SUBSET', label);
        assert.deepEqual(edge.readEdgeRoutingSelection(options).selector, selector, `${label}: nothing selected`);
        assert.equal(edge.readEdgeRoutingPreparationOwner(options), null, `${label}: no preparation left`);
    }
});
