import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// `ploinky update repo` can add tools to an agent's mcp-config. Its targeted
// restart publishes the default MCP policy of exactly those new tools with the
// successor, in the generation the restart commits anyway. Without that, the
// new tools had no policy entry and every call failed closed with a bare
// "Access denied" until the Router restarted or the agent was enabled again.
// Persisted entries keep winning, a peer's pending tool is not seeded, and an
// invalid tag stays denied.

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-restart-mcp-policy-'));
const previous = {};
for (const [name, value] of Object.entries({ PLOINKY_WORKSPACE_ROOT: workspace, PLOINKY_ROUTER_HOST_PORT: '18080', PLOINKY_MEDIA_HOST_PORT: '17891' })) {
    previous[name] = process.env[name];
    process.env[name] = value;
}

const edge = await import('../../cli/sandbox/edgeGeneration.js');
const { withNetworkLifecycleLock } = await import('../../cli/sandbox/networkLifecycle.js');
const { prepareTargetedAgentRestart, commitTargetedAgentRestart } = await import('../../cli/commands/targetedAgentRestart.js');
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
    edge.applyEdgeRoutingGeneration({ ...options, reason: 'restart-mcp-policy-fixture', publicationState: 'error' });
}

// `ploinky update repo fx`: the target gains three tools and re-tags an
// administered one; a peer gains a tool it has not been restarted for.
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
    manifest: readJson(path.join(agentDir('alpha'), 'manifest.json')) });

function drain(publication) {
    return locked((networkLifecycleCapability) => prepareTargetedAgentRestart({
        containerName: container('alpha'), routeKey: 'alpha', repoName: 'fx', shortAgentName: 'alpha', record: active().generation.agents[container('alpha')],
        networkLifecycleCapability, agentPath: agentDir('alpha'), ...(publication ? { targetedPublication: publication } : {}),
    }, publication ? { mergeRouting() { throw new Error('no workspace-wide fallback'); } } : {}));
}
function reopen(transition, dependencies = {}) {
    return locked((networkLifecycleCapability) => commitTargetedAgentRestart({
        transition, agentPath: agentDir('alpha'), networkLifecycleCapability,
        result: { containerName: container('alpha'), hostPort: 42001, registryRecord: { ...record('alpha'), containerId: 'd'.repeat(64) } },
    }, { retireEntriesAfterApply: async () => {}, sleep: async () => {}, ...dependencies }));
}
async function restart({ publication = null, dependencies = {} } = {}) {
    const writes = [];
    await withEdgeSelectionObserver((write) => writes.push(write), async () => {
        const transition = await drain(publication);
        await reopen(transition, dependencies);
    });
    return writes;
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

function assertNewToolsPublished() {
    assert.equal(decide('alpha', 'edit').allow, true, 'a new untagged tool is open to authenticated users');
    assert.equal(decide('alpha', 'purge').code, 'ADMIN_REQUIRED', 'a new admin tool keeps its tag');
    assert.equal(decide('alpha', 'purge', ADMIN).allow, true);
    assert.equal(decide('alpha', 'bad').code, 'AGENT_POLICY_DENIED', 'an invalid tag stays deny-by-default');
    assert.equal(decide('beta', 'pending').code, 'AGENT_POLICY_DENIED', 'a peer is not seeded by this restart');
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

for (const marketplace of [false, true]) {
    test(`${marketplace ? 'Marketplace' : 'CLI'} restart publishes the new tools' default policy with the successor`, async () => {
        seed();
        updateRepository();
        assert.equal(decide('alpha', 'edit').code, 'AGENT_POLICY_DENIED', 'fixture: denied before the restart');
        const { result: writes } = await quietly(() => restart({ publication: marketplace ? capture() : null }));
        assert.ok(writes.length > 0 && writes.every((write) => write.after.state === 'active'), 'the selector is never written inactive');
        assertNewToolsPublished();
        assert.equal(active().generation.routing.routes.alpha.hostPort, 42001);
        assert.equal(active().generation.routing.routes.alpha.draining, undefined);
    });
}

test('the inactive fallback of a restart stages the new tools with the successor', async () => {
    seed();
    updateRepository();
    const { result: writes } = await quietly(() => restart({ dependencies: {
        reopenRoute() { throw Object.assign(new Error('cannot be proven'), { code: 'EDGE_WITHDRAWAL_NOT_SUBSET' }); },
    } }));
    assert.ok(writes.some((write) => write.after.state === 'inactive'), 'the workspace-wide merge ran');
    assert.equal(active().selector.state, 'active');
    assert.equal(active().generation.routing.routes.alpha.hostPort, 42001);
    assertNewToolsPublished();
});

test('a restart without new tools leaves the published policy bytes alone', async () => {
    seed();
    const before = fs.readFileSync(policyFile);
    const policyDigest = active().generation.sourceDigests.policy;
    await quietly(() => restart());
    assert.deepEqual(fs.readFileSync(policyFile), before);
    assert.equal(active().generation.sourceDigests.policy, policyDigest);
});

test('a seed that cannot be computed or is refused warns and still reopens the route', async () => {
    const failures = {
        // The policy source cannot be read. (A missing or unparsable
        // mcp-config has no defaults at all, as at Router start.)
        unreadable: { seedMcpToolPolicy() { throw new Error('mcp-config unreadable'); } },
        // A seed that would change a published entry is refused by the prepare.
        refused: { seedMcpToolPolicy() {
            const document = readJson(policyFile);
            document.mcpTools[1] = { ...document.mcpTools[1], access: 'authenticated' };
            document.mcpTools.push(entry('alpha', 'edit', 'authenticated'));
            return { document, added: [document.mcpTools.at(-1)] };
        } },
    };
    const reasons = { unreadable: 'mcp-config unreadable', refused: 'may only add MCP tool defaults' };
    for (const [kind, dependencies] of Object.entries(failures)) {
        for (const marketplace of [false, true]) {
            seed();
            updateRepository();
            const before = fs.readFileSync(policyFile);
            const { result: writes, warnings } = await quietly(() => restart({ publication: marketplace ? capture() : null, dependencies }));
            assert.ok(writes.every((write) => write.after.state === 'active'), `${kind}: the selector is never written inactive`);
            assert.equal(active().generation.routing.routes.alpha.draining, undefined, `${kind}: the route is not left drained`);
            assert.equal(active().generation.routing.routes.alpha.hostPort, 42001);
            assert.deepEqual(fs.readFileSync(policyFile), before, `${kind}: the published policy is unchanged`);
            assert.equal(decide('alpha', 'edit').code, 'AGENT_POLICY_DENIED');
            assert.ok(warnings.some((line) => line.includes("'alpha'") && line.includes(reasons[kind])), warnings.join('\n'));
        }
    }
});

test('a withdrawn replacement refuses any policy change beyond its own new tool defaults', async () => {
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
        await drain(null);
        const policy = readJson(policyFile);
        change(policy);
        const selector = edge.readEdgeRoutingSelection(options).selector;
        assert.throws(() => edge.withEdgeGenerationApplyLock((applyLockCapability) => edge.prepareWithdrawnReplacementEdgeRoutingGeneration({
            ...options, containerName: container('alpha'), agents: active().generation.agents, policy, applyLockCapability,
        })), (error) => error.code === 'EDGE_WITHDRAWAL_POLICY_NOT_SUBSET', label);
        assert.deepEqual(edge.readEdgeRoutingSelection(options).selector, selector, `${label}: nothing selected`);
        assert.equal(edge.readEdgeRoutingPreparationOwner(options), null, `${label}: no preparation left`);
    }
});
