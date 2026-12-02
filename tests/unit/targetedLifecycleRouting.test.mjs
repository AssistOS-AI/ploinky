import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Marketplace Restart and Reinstall change one instance. With a routed manifest
// synchronized for the target and another one pending for a live peer, the real
// edge transactions publish only the target's, never write the selector
// inactive and leave the peer's route, identity and captured manifest alone. A
// change that cannot be published that way is refused before anything moves.

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-targeted-lifecycle-'));
const previous = {};
for (const [name, value] of Object.entries({ PLOINKY_WORKSPACE_ROOT: workspace, PLOINKY_ROUTER_HOST_PORT: '18080', PLOINKY_MEDIA_HOST_PORT: '17891' })) {
    previous[name] = process.env[name];
    process.env[name] = value;
}

const edge = await import('../../cli/sandbox/edgeGeneration.js');
const { withNetworkLifecycleLock } = await import('../../cli/sandbox/networkLifecycle.js');
const { coordinateReplacementRuntimeIdentity } = await import('../../cli/sandbox/docker/agentServiceManager.js');
const { prepareTargetedAgentRestart, commitTargetedAgentRestart } = await import('../../cli/commands/targetedAgentRestart.js');
const { activatePreparedRuntimeAfterReadiness, cleanupFailedPreparedRuntime } = await import('../../cli/commands/workspaceUtil.js');
const { withEdgeSelectionObserver } = await import('../../cli/sandbox/edgeSelectionMutations.mjs');
const { reconcileExactHardwareInstance } = await import('../../cli/sandbox/hardwareLimits/reconcile.mjs');
const { HardwareLimitsError } = await import('../../cli/sandbox/hardwareLimits/errors.mjs');
const { resolveEdgeRoutePlan } = await import('../../cli/server/edgeRoutePlan.js');
const { refusalOutcome } = await import('./hardwareAvailabilityFixtures.mjs');
const { TargetedLifecycleRefusal, findTargetedRefusal, withdrawnTargetFailure } = await import('../../cli/sandbox/targetedLifecycle.mjs');

test.after(() => {
    for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
});

const ploinkyDir = path.join(workspace, '.ploinky');
const repoDir = path.join(ploinkyDir, 'repos', 'fx');
const HOST = 'app.example.com';
const CONTROL = '127.0.0.1:18080';
const options = { workspaceRoot: workspace };
const NAMES = ['alpha', 'beta', 'omega', 'root'];
const container = (name) => `${name}-container`;
const agentDir = (name) => path.join(repoDir, name === 'blue' ? 'beta' : name);
const publicRoute = (routePath, access = 'public') => ({ path: routePath, access });
const manifests = () => ({
    alpha: { container: 'node:20', routerAccess: { httpRoutes: [publicRoute('/live/*')] } },
    beta: { container: 'node:20', routerAccess: { httpRoutes: [publicRoute('/live/*')] } },
    omega: { container: 'node:20', routerAccess: { httpRoutes: [{ path: '/base-agent-additional-server/omega/7000/oidc/*', access: 'public', publicProtocol: { methods: ['GET', 'POST'] } }] } },
    root: { container: 'node:20', ploinky: 'sso enable', enable: ['alpha', 'beta'], routerAccess: { requiredCapability: 'explorer.access' } },
});

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifestFile = (name) => path.join(agentDir(name), 'manifest.json');
const record = (name, extra = {}) => ({ type: 'agent', repoName: 'fx', agentName: name, instanceId: `${name}-instance`, enableGeneration: `${name}-generation`,
    profile: 'default', auth: { mode: 'none' }, containerId: Buffer.from(name.padEnd(32, '.')).toString('hex').slice(0, 64), runtime: 'podman', ...extra });

function seed({ edit = () => {}, hosts = true, routes = {}, agents = {} } = {}) {
    fs.rmSync(ploinkyDir, { recursive: true, force: true });
    const all = manifests();
    edit(all);
    for (const name of NAMES) writeJson(manifestFile(name), all[name]);
    writeJson(path.join(ploinkyDir, 'routing.json'), {
        routes: Object.assign(Object.fromEntries(NAMES.map((name, index) => [name, { repo: 'fx', agent: name, container: container(name), hostPath: agentDir(name), hostPort: 41001 + index }])), routes),
        static: { agent: 'root', container: container('root') },
    });
    writeJson(path.join(ploinkyDir, 'agents.json'), Object.assign(Object.fromEntries(NAMES.map((name) => [container(name), record(name)])), agents));
    writeJson(path.join(ploinkyDir, 'data', 'edge-routing', 'desired.json'), hosts
        ? { hosts: { [HOST]: { agent: 'fx/root', routerSurfaces: ['browser-auth', 'agent-mcp', 'marketplace-ui', 'webchat'] } } }
        : { hosts: {} });
    writeJson(path.join(ploinkyDir, 'data', 'router-security', 'policy-state.json'), { schema: 'router-policy', httpRoutes: [], mcpTools: [] });
    edge.applyEdgeRoutingGeneration({ ...options, reason: 'targeted-fixture', publicationState: hosts ? 'error' : 'ready' });
}

const active = () => edge.loadActiveEdgeRoutingGeneration(options);
const edit = (name, change) => { const value = readJson(manifestFile(name)); change(value); writeJson(manifestFile(name), value); return value; };
const addRoute = (routePath) => (value) => value.routerAccess.httpRoutes.push(publicRoute(routePath, 'authenticated'));
// A synchronized change of the target and one another agent has pending.
function synchronize() {
    edit('alpha', addRoute('/fresh/*'));
    edit('beta', addRoute('/pending/*'));
}
const capture = (extra = {}) => edge.captureTargetedPublication({ ...options, containerName: container('alpha'), agentPath: agentDir('alpha'), manifest: readJson(manifestFile('alpha')), ...extra });
const paths = (generation, name) => (generation.compiled.policy.entries || []).filter((entry) => entry.routeKey === name).map((entry) => entry.path);
const locked = (run) => withNetworkLifecycleLock((networkLifecycleCapability) => run(networkLifecycleCapability));
const bytes = () => ({ routing: fs.readFileSync(path.join(ploinkyDir, 'routing.json'), 'utf8'), agents: fs.readFileSync(path.join(ploinkyDir, 'agents.json'), 'utf8'), selector: JSON.stringify(edge.readEdgeRoutingSelection(options).selector) });

// Runs `operation`, requires every selector write to stay active, and the
// peers to keep their route, record and captured manifest.
async function oneInstance(operation) {
    const before = active();
    const writes = [];
    const result = await withEdgeSelectionObserver((entry) => writes.push(entry), () => operation(before));
    assert.ok(writes.every((entry) => entry.after.state === 'active'), 'the selector is never written inactive');
    const after = active();
    for (const name of ['beta', 'omega', 'root']) {
        assert.deepEqual(after.generation.routing.routes[name], before.generation.routing.routes[name], `${name} keeps its route`);
        assert.deepEqual(after.generation.agents[container(name)], before.generation.agents[container(name)], `${name} keeps its identity`);
        assert.equal(after.generation.sourceDigests.manifests[name], before.generation.sourceDigests.manifests[name], `${name} keeps its captured manifest`);
    }
    assert.ok(!paths(after.generation, 'beta').includes('/beta/pending/*'), 'the pending change of the peer is not published');
    return { before, after, result, writes };
}
async function refused(operation, message) {
    const before = bytes();
    const writes = [];
    await withEdgeSelectionObserver((entry) => writes.push(entry), () => assert.rejects(async () => operation(), (error) => {
        assert.equal(error.code, 'edge_targeted_publication_refused', error.stack);
        assert.equal(error.status, 409);
        assert.match(error.message, message);
        assert.ok(!error.message.includes(workspace), 'no path');
        return true;
    }));
    assert.deepEqual(writes, []);
    assert.deepEqual(bytes(), before, 'nothing was written');
}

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
function replace(publication, { portMappings = [] } = {}) {
    return locked((networkLifecycleCapability) => coordinateReplacementRuntimeIdentity({
        containerName: container('alpha'), existingRecord: active().generation.agents[container('alpha')], reason: 'reinstall command',
        networkLifecycleCapability, stageAlongsidePredecessor: true, portMappings, targetedPublication: publication,
    }));
}
function activate(rotated) {
    return locked((networkLifecycleCapability) => activatePreparedRuntimeAfterReadiness({
        result: {
            containerName: rotated.candidateContainerName, hostPort: 42002, requiresEdgeActivation: true, preparationLease: rotated.preparationLease,
            registryRecord: { ...rotated.preparedRegistryRecord, containerId: 'e'.repeat(64) },
            ...(rotated.candidateContainerName === container('alpha') ? {} : { replacementPredecessor: { containerName: container('alpha'), containerId: 'f'.repeat(64) } }),
        },
        routeKey: 'alpha', repoName: 'fx', shortAgentName: 'alpha', agentPath: agentDir('alpha'), networkLifecycleCapability,
    }, { retirePredecessor() {}, retireEntriesAfterApply: async () => {} }));
}

for (const name of ['a synchronized target with a pending peer', 'unchanged manifests']) {
    const prepare = () => { seed(); if (name.startsWith('a')) synchronize(); return capture(); };
    const published = name.startsWith('a') ? ['/alpha/live/*', '/alpha/fresh/*'] : ['/alpha/live/*'];

    test(`restart of ${name} drains and reopens only the target`, async () => {
        const publication = prepare();
        const { after } = await oneInstance(async () => {
            const transition = await drain(publication);
            assert.equal(active().generation.routing.routes.alpha.draining, true);
            assert.deepEqual(paths(active().generation, 'alpha'), ['/alpha/live/*'], 'the drain publishes nothing new');
            await reopen(transition, { mergeRouting() { throw new Error('no workspace-wide fallback'); } });
        });
        assert.deepEqual(paths(after.generation, 'alpha'), published);
        assert.equal(after.generation.routing.routes.alpha.hostPort, 42001);
        assert.equal(after.generation.routing.routes.alpha.draining, undefined);
    });

    test(`reinstall of ${name} stages beside the predecessor and switches only the target`, async () => {
        const publication = prepare();
        const { after } = await oneInstance(async (before) => {
            const rotated = await replace(publication);
            assert.equal(rotated.preparationLease.mode, 'additive');
            assert.equal(active().selector.activationId, before.selector.activationId, 'the predecessor keeps serving');
            await activate(rotated);
        });
        assert.deepEqual(paths(after.generation, 'alpha'), published);
        assert.notEqual(after.generation.routing.routes.alpha.container, container('alpha'));
        assert.equal(after.generation.routing.routes.alpha.hostPort, 42002);
    });

    test(`reinstall of ${name} with a fixed host port withdraws only the target`, async () => {
        const publication = prepare();
        const { after } = await oneInstance(async () => {
            const rotated = await replace(publication, { portMappings: [{ containerPort: 7000, hostPort: 3002 }] });
            assert.equal(rotated.preparationLease.mode, 'withdrawn');
            const route = active().generation.routing.routes.alpha;
            assert.equal(route.draining, true);
            assert.equal(route.drainOwner, undefined, 'no automatic restart is authorized');
            await activate(rotated);
        });
        assert.deepEqual(paths(after.generation, 'alpha'), published);
        assert.equal(after.generation.routing.routes.alpha.draining, undefined);
        assert.equal(after.generation.routing.routes.alpha.hostPort, 42002);
    });
}

test('a manifest synchronized again during the action stays pending', async () => {
    seed(); synchronize();
    const publication = capture();
    const { after } = await oneInstance(async () => {
        const transition = await drain(publication);
        edit('alpha', addRoute('/later/*'));
        await reopen(transition, { mergeRouting() { throw new Error('no workspace-wide fallback'); } });
    });
    assert.deepEqual(paths(after.generation, 'alpha'), ['/alpha/live/*', '/alpha/fresh/*']);
});

test('the Router admits the prepared successor while a peer manifest is pending', async () => {
    seed(); synchronize();
    const rotated = await replace(capture());
    const owner = { principal: 'agent:fx/alpha', instanceId: rotated.instanceId, enableGeneration: rotated.enableGeneration, containerName: rotated.candidateContainerName };
    const lease = edge.createRouterAttestationGenerationLease({ ...options, preparationLease: rotated.preparationLease, expectedOwner: owner });
    assert.equal(lease.isCurrent(), true);
    edge.abortEdgeRoutingPreparation(rotated.preparationLease, options);
    assert.equal(active().selector.state, 'active');
});

test('a failed launch leaves every other agent served and authorizes no automatic restart', async () => {
    for (const portMappings of [[], [{ containerPort: 7000, hostPort: 3002 }]]) {
        seed(); synchronize();
        const publication = capture();
        const { after } = await oneInstance(async () => {
            const rotated = await replace(publication, { portMappings });
            cleanupFailedPreparedRuntime({ preparationLease: rotated.preparationLease }, new Error('launch failed'), 'runtime-reinstall-readiness-failed');
            assert.equal(edge.readEdgeRoutingPreparationOwner(options), null);
        });
        // A staged candidate never withdrew its predecessor; a fixed port is held without an owner the Watchdog would restart.
        assert.equal(after.generation.routing.routes.alpha.draining, portMappings.length ? true : undefined);
        assert.equal(after.generation.routing.routes.alpha.drainOwner, undefined);
        assert.deepEqual(paths(after.generation, 'alpha'), ['/alpha/live/*']);
    }
});

test('a refused reopen keeps the route withdrawn instead of republishing the workspace', async () => {
    seed(); synchronize();
    const publication = capture();
    const { after } = await oneInstance(async () => {
        const transition = await drain(publication);
        await assert.rejects(reopen(transition, {
            reopenRoute() { throw Object.assign(new Error('cannot be proven'), { code: 'EDGE_WITHDRAWAL_NOT_SUBSET' }); },
            mergeRouting() { throw new Error('no workspace-wide fallback'); },
        }), /cannot be proven/);
    });
    assert.equal(after.generation.routing.routes.alpha.draining, true);
});

test('a hardware refusal of the target publishes only its own unavailability', async () => {
    for (const withdrawFails of [false, true]) {
        seed(); synchronize();
        const before = active();
        const captured = { key: container('alpha'), record: before.generation.agents[container('alpha')] };
        const outcome = refusalOutcome(container('alpha'), { ref: 'fx/alpha' });
        const retired = [];
        const writes = [];
        await withEdgeSelectionObserver((entry) => writes.push(entry), () => assert.rejects(reconcileExactHardwareInstance(captured, { targetedOnly: true }, {
            loadRegistry: () => ({ [container('alpha')]: captured.record }), policyCheck() {}, readPolicy: () => ({ token: { epoch: 'e'.repeat(32), revision: 1 } }),
            loadPlan: () => ({ hardwareOutcome: outcome, profileResolution: { network: { mode: 'default' } } }),
            maintenance: async (_key, _options, callback) => callback(), network: async (callback) => callback({}),
            capturePublication() { throw new Error('the hardware outcome comes first'); },
            publishUnavailable() { throw new Error('no workspace-wide publication'); },
            retireUnavailable: () => retired.push('retired'),
            ...(withdrawFails ? { withdrawUnavailable() { throw new Error('refused'); } } : {}),
        }), HardwareLimitsError));
        const after = active();
        assert.ok(writes.every((entry) => entry.after.state === 'active'));
        assert.equal(Boolean(after.generation.routing.routes.alpha.hardwareAvailability), !withdrawFails);
        assert.deepEqual(retired, withdrawFails ? [] : ['retired'], 'a runtime is retired only once its routes are withdrawn');
        assert.equal(after.generation.sourceDigests.manifests.beta, before.generation.sourceDigests.manifests.beta);
    }
});

test('a boundary met after the drain is a failure that says the agent is out of service, never a refusal', async () => {
    seed(); synchronize();
    const publication = capture();
    const transition = await drain(publication);
    // Meanwhile an unrelated workspace-wide apply publishes a later manifest of the target that reaches another agent.
    edit('alpha', (value) => { value.enable = ['omega']; });
    edge.applyEdgeRoutingGeneration({ ...options, reason: 'unrelated-apply' });
    await assert.rejects(reopen(transition, { mergeRouting() { throw new Error('no workspace-wide fallback'); } }), (error) => {
        assert.equal(error.code, 'TARGETED_RESTART_PUBLICATION_FAILED');
        assert.match(error.message, /out of service until it is restarted again/);
        assert.equal(findTargetedRefusal(error), null);
        return true;
    });
    assert.equal(active().generation.routing.routes.alpha.draining, true);
    await reopen(await drain(capture()));
    assert.equal(active().generation.routing.routes.alpha.draining, undefined, 'the next restart recovers it');
    const failure = new Error('wrapped', { cause: new TargetedLifecycleRefusal('edge_targeted_publication_refused', 'x') });
    assert.equal(findTargetedRefusal(withdrawnTargetFailure(failure, 'c')), null);
    const other = new Error('other');
    assert.equal(withdrawnTargetFailure(other, 'c'), other);
});

test('the preparations prove the target-only authority themselves', async () => {
    const reaching = () => {
        seed();
        const publication = capture();
        const value = readJson(manifestFile('alpha'));
        value.enable = ['omega'];
        return { ...publication, manifestBytes: { alpha: Buffer.from(JSON.stringify(value)) } };
    };
    const staged = reaching();
    await refused(() => replace(staged), /declared agent dependencies/);
    const fixed = reaching();
    await assert.rejects(async () => replace(fixed, { portMappings: [{ containerPort: 7000, hostPort: 3002 }] }), { code: 'TARGETED_RESTART_PUBLICATION_FAILED' });
    const restarted = reaching();
    await assert.rejects(reopen(await drain(restarted)), { code: 'TARGETED_RESTART_PUBLICATION_FAILED' });
});

test('a staged reinstall whose other sources change after the decision is refused with nothing written', async () => {
    seed(); synchronize();
    const publication = capture();
    const policy = path.join(ploinkyDir, 'data', 'router-security', 'policy-state.json');
    writeJson(policy, { ...readJson(policy), httpRoutes: [{ path: '/alpha/x/*', access: 'public' }] });
    await refused(() => replace(publication), /cannot be replaced without a routing change/);
    assert.throws(() => replace(null), { code: 'EDGE_GENERATION_SOURCE_CHANGED' }, 'without the boundary the error stays the edge one');
});

test('a canary, and a route under another name or owner, are refused', async () => {
    for (const changed of [{ repo: 'other' }, { agent: 'other' }]) {
        seed({ routes: { alpha: { repo: 'fx', agent: 'alpha', container: container('alpha'), hostPath: agentDir('alpha'), hostPort: 41001, ...changed } } });
        await refused(() => capture(), /exactly its own published route/);
    }
    seed({ routes: { other: { repo: 'fx', agent: 'alpha', container: container('alpha'), hostPath: agentDir('alpha'), hostPort: 41050 }, alpha: undefined } });
    await refused(() => capture(), /exactly its own published route/);
    const read = fs.readFileSync(new URL('../../cli/sandbox/edgeGeneration.js', import.meta.url), 'utf8');
    assert.match(read, /if \(Object\.hasOwn\(route, 'canary'\)\) \{\n\s+throw targetedRefusal\(/);
});

test('the managed restart captures its publication first and hands it to the drain and the launch', async () => {
    for (const refuse of [false, true]) {
        seed(); synchronize();
        const captured = { key: container('alpha'), record: active().generation.agents[container('alpha')] };
        const steps = [];
        const manifest = readJson(manifestFile('alpha'));
        const run = (extra = {}) => reconcileExactHardwareInstance(captured, { targetedOnly: true, readinessKind: 'restart', ...extra }, {
            loadRegistry: () => ({ [container('alpha')]: captured.record }), policyCheck() {}, readPolicy: () => ({ token: { epoch: 'e'.repeat(32), revision: 1 } }),
            loadPlan: () => ({ runtime: 'podman', manifest, agentPath: agentDir('alpha'), runtimeAdmission: { descriptor: {} }, profileResolution: { network: { mode: 'default' }, resolvedProfileName: 'default' }, routerEndpoint: null }),
            loadRouting: () => readJson(path.join(ploinkyDir, 'routing.json')),
            maintenance: async (_key, _options, callback) => callback(), network: async (callback) => callback({}),
            capturePublication(input) { steps.push('capture'); if (refuse) throw Object.assign(new Error('refused'), { code: 'edge_targeted_publication_refused' }); return edge.captureTargetedPublication({ ...options, ...input }); },
            prepare: async (input) => { steps.push(['prepare', input.targetedPublication?.routeKeys]); return { identity: { instanceId: 'alpha-instance', enableGeneration: 'alpha-generation' }, targetedRestart: {} }; },
            ensure: async (_name, _manifest, _path, input) => { steps.push(['ensure', input.targetedOnly, input.targetedPublication?.routeKeys]); return { containerName: container('alpha'), containerId: 'd'.repeat(64), registryRecord: captured.record }; },
            readiness: async ({ kind }) => { steps.push(['readiness', kind]); }, commit: async () => { steps.push('commit'); },
        });
        if (refuse) {
            await assert.rejects(run(), { code: 'edge_targeted_publication_refused' });
            assert.deepEqual(steps, ['capture']);
            continue;
        }
        await run();
        assert.deepEqual(steps, ['capture', ['prepare', ['alpha']], ['ensure', true, ['alpha']], ['readiness', 'restart'], 'commit']);
        // A GPU coordination re-enters with the publication it was given, and only for the manifest it names.
        steps.length = 0;
        const publication = capture();
        await run({ targetedPublication: publication });
        assert.equal(steps[0][0], 'prepare');
        edit('alpha', addRoute('/later/*'));
        await assert.rejects(reconcileExactHardwareInstance(captured, { targetedOnly: true, targetedPublication: publication }, {
            loadRegistry: () => ({ [container('alpha')]: captured.record }), policyCheck() {}, readPolicy: () => ({ token: { epoch: 'e'.repeat(32), revision: 1 } }),
            loadPlan: () => ({ runtime: 'podman', manifest: readJson(manifestFile('alpha')), agentPath: agentDir('alpha'), runtimeAdmission: { descriptor: {} }, profileResolution: {} }),
            maintenance: async (_key, _options, callback) => callback(), network: async (callback) => callback({}),
            prepare: async () => { throw new Error('a manifest other than the published one was launched'); },
        }), { code: 'edge_targeted_publication_refused' });
        steps.length = 0;
        await reconcileExactHardwareInstance(captured, {}, {
            loadRegistry: () => ({ [container('alpha')]: captured.record }), policyCheck() {}, readPolicy: () => ({ token: { epoch: 'e'.repeat(32), revision: 1 } }),
            loadPlan: () => ({ runtime: 'podman', manifest, agentPath: agentDir('alpha'), runtimeAdmission: { descriptor: {} }, profileResolution: { network: { mode: 'default' }, resolvedProfileName: 'default' }, routerEndpoint: null }),
            loadRouting: () => readJson(path.join(ploinkyDir, 'routing.json')), maintenance: async (_key, _options, callback) => callback(), network: async (callback) => callback({}),
            capturePublication() { throw new Error('the CLI restart captures nothing'); },
            prepare: async (input) => { steps.push(Object.hasOwn(input, 'targetedPublication')); return { identity: {}, targetedRestart: {} }; },
            ensure: async (_name, _manifest, _path, input) => { steps.push(Object.hasOwn(input, 'targetedPublication')); return { containerName: container('alpha'), containerId: 'd'.repeat(64), registryRecord: captured.record }; },
            readiness: async () => {}, commit: async () => {},
        });
        assert.deepEqual(steps, [false, false]);
    }
});

test('the restart command and both runtime launches carry the boundary', () => {
    const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const restart = read('cli/commands/agentRestart.js');
    assert.match(restart, /\{ origin: 'cli', readinessKind: 'restart',[^\n]*\.\.\.\(targetedOnly \? \{ targetedOnly \} : \{\}\) \}/);
    assert.equal(restart.match(/\.\.\.targeted,\n/g)?.length, 2, 'a native start and a native restart');
    assert.match(restart, /requireCurrentManifests: isSandboxRuntime\(agentRuntime\)/);
    const manager = read('cli/sandbox/docker/agentServiceManager.js');
    assert.match(manager, /targetedPublication: options\.targetedPublication \|\| null,\n\s+sandboxRuntime: true,\n\s+\}, \{ preparationLease: options\.preparationLease \}\);/, 'the native launch');
    assert.match(manager, /const replacementPolicy = \{[\s\S]{0,900}?targetedPublication: options\.targetedPublication \|\| null,\n\s+\};/, 'the container launch and its adoption retry');
    assert.equal(manager.match(/\.\.\.replacementPolicy,/g)?.length, 2);
    assert.match(read('cli/sandbox/hardwareLimits/mpsLifecycle.mjs'), /options\.targetedPublication && client\.key === target\.key \? \{ targetedPublication: options\.targetedPublication \}/, 'the drain of the GPU target itself');
});

test('a native sandbox keeps the owner of its drain', async () => {
    seed();
    const publication = capture({ requireCurrentManifests: true });
    const rotated = await locked((networkLifecycleCapability) => coordinateReplacementRuntimeIdentity({
        containerName: container('alpha'), existingRecord: active().generation.agents[container('alpha')], reason: 'restart command',
        networkLifecycleCapability, targetedPublication: publication, sandboxRuntime: true,
    }));
    assert.equal(active().generation.routing.routes.alpha.drainOwner.reason, 'replacement');
    edge.abortEdgeRoutingPreparation(rotated.preparationLease, options);
});

test('reinstall of a qualified static agent without public hosts keeps the sign-in others inherit', async () => {
    seed({ hosts: false });
    const routingPath = path.join(ploinkyDir, 'routing.json');
    const routing = readJson(routingPath);
    routing.static.agent = 'fx/root';
    writeJson(routingPath, routing);
    edge.applyEdgeRoutingGeneration({ ...options, reason: 'targeted-fixture', publicationState: 'ready' });
    const publication = capture({ containerName: container('root'), agentPath: agentDir('root'), manifest: readJson(manifestFile('root')) });
    const rotated = await locked((networkLifecycleCapability) => coordinateReplacementRuntimeIdentity({
        containerName: container('root'), existingRecord: active().generation.agents[container('root')], reason: 'reinstall command',
        networkLifecycleCapability, stageAlongsidePredecessor: true, targetedPublication: publication,
    }));
    assert.equal(rotated.preparationLease.mode, 'additive');
    edge.abortEdgeRoutingPreparation(rotated.preparationLease, options);
});

test('supported changes of the target are its own', () => {
    for (const change of [
        addRoute('/other/*'),
        (value) => { value.routerAccess.workspaceLogs = true; value.routerAccess.agentExec = true; },
        (value) => { value.guest = true; },
        (value) => { value.routerAccess.requiredCapability = 'fixture.use'; value.routerAccess.agentPorts = [7001]; },
        (value) => { value.env = { FLAG: '1' }; value.profiles = { default: { install: 'true' } }; },
        (value) => { value.enable = ['not-enabled-agent']; },
    ]) {
        seed(); edit('alpha', change); edit('beta', addRoute('/pending/*'));
        assert.deepEqual(capture().routeKeys, ['alpha']);
    }
});

test('a change that reaches beyond the target is refused before anything moves', async () => {
    const cases = [
        ['a dependency of another agent', () => edit('alpha', (value) => { value.enable = ['omega']; }), /other agents \(.*declared agent dependencies/],
        ['a dependency without any public host', () => edit('alpha', (value) => { value.enable = ['omega']; }), /declared agent dependencies/, { hosts: false }],
        ['host networking', () => edit('alpha', (value) => { value.network = { mode: 'host' }; }), /host networking/],
        ['a terminal provider', () => edit('alpha', (value) => { value.webtty = { codingSessions: { version: 1 } }; }), /terminal providers/],
        ['an invalid manifest', () => edit('alpha', (value) => { value.routerAccess.httpRoutes.push({ path: '/*', access: 'public' }); }), /cannot be published/],
    ];
    for (const [, change, message, seeding] of cases) {
        seed(seeding); change();
        await refused(() => capture(), message);
    }
    seed(); edit('root', (value) => { value.sso = { providerAgent: 'omega' }; });
    await refused(() => capture({ containerName: container('root'), agentPath: agentDir('root'), manifest: readJson(manifestFile('root')) }), /sign-in that other agents inherit/);
});

test('a change that needs the whole workspace is refused before anything moves', async () => {
    seed(); synchronize();
    await refused(() => capture({ agentPath: path.join(repoDir, 'moved') }), /moved since it was enabled/);
    await refused(() => capture({ manifest: { container: 'other' } }), /changed while the action was starting/);
    await refused(() => capture({ requireCurrentManifests: true }), /native sandbox/);
    const policy = path.join(ploinkyDir, 'data', 'router-security', 'policy-state.json');
    writeJson(policy, { ...readJson(policy), mcpTools: [], httpRoutes: [{ path: '/alpha/x/*', access: 'public' }] });
    await refused(() => capture(), /other changes that are not published/);

    seed({ routes: { second: { repo: 'fx', agent: 'alpha', container: container('alpha'), hostPath: agentDir('alpha'), hostPort: 41050 } } });
    await refused(() => capture(), /exactly its own published route/);
    seed({ agents: { [container('lone')]: record('lone') } });
    await refused(() => capture({ containerName: container('lone'), agentPath: agentDir('alpha') }), /exactly its own published route/);

    seed(); synchronize();
    edge.inactivateEdgeRoutingGeneration('fixture', options);
    await refused(() => capture(), /not active/);
});

test('an outstanding preparation is contention, not a refusal', async () => {
    seed();
    const rotated = await replace(capture());
    assert.throws(() => capture(), { code: 'EDGE_PREPARATION_BUSY' });
    assert.equal(readJson(path.join(ploinkyDir, 'data', 'edge-routing', fs.readdirSync(path.join(ploinkyDir, 'data', 'edge-routing')).find((name) => /prepar/.test(name)))).pinnedManifests, true);
    assert.throws(() => edge.withEdgeGenerationApplyLock(() => {}, options), { code: /EDGE_PREPARATION_BUSY/ });
    edge.abortEdgeRoutingPreparation(rotated.preparationLease, options);
});

test('a withdrawal refused by other source changes is a refusal with the route still served', async () => {
    seed(); synchronize();
    const publication = capture();
    const policy = path.join(ploinkyDir, 'data', 'router-security', 'policy-state.json');
    writeJson(policy, { ...readJson(policy), httpRoutes: [{ path: '/alpha/x/*', access: 'public' }] });
    await refused(() => drain(publication), /cannot be drained without a routing change/);
    await refused(() => replace(publication, { portMappings: [{ containerPort: 7000, hostPort: 3002 }] }), /cannot be replaced without a routing change/);
    assert.equal(active().generation.routing.routes.alpha.draining, undefined);
});

test('the CLI paths keep their workspace-wide fallback', async () => {
    seed(); synchronize();
    const writes = [];
    await withEdgeSelectionObserver((entry) => writes.push(entry), () => drain(null));
    assert.ok(writes.some((entry) => entry.after.state === 'inactive'), 'a drifted CLI restart still drains under an inactive selector');
    assert.ok(paths(active().generation, 'beta').includes('/beta/pending/*'));
});

test('a peer stays planned through a one-instance restart', async () => {
    seed(); synchronize();
    const publication = capture();
    const plan = () => resolveEdgeRoutePlan({ req: { method: 'GET', url: '/beta/live/x', headers: { host: CONTROL } }, listener: 'public' });
    assert.equal(plan().ok, true);
    const transition = await drain(publication);
    assert.equal(plan().ok, true);
    await reopen(transition);
    assert.equal(plan().target.hostPort, 41002);
});
