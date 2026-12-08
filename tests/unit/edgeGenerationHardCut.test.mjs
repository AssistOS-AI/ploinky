import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    abortEdgeRoutingPreparation,
    applyEdgeRoutingGeneration,
    assertActiveEdgeRoutingSourcesCurrent,
    assertPreparedRuntimeIdentity,
    captureEdgeRoutingLifecycleMutationGeneration,
    captureEdgeRoutingObservationLease,
    commitAdditiveEdgeRoutingGeneration,
    createRouterAttestationGenerationLease,
    currentEnabledAgentIdentity,
    edgeWebchatTargets,
    initializeFreshEdgeRoutingSources,
    inactivateEdgeRoutingGeneration,
    loadActiveEdgeRoutingGeneration,
    prepareAdditiveEdgeRoutingGeneration,
    prepareEdgeRoutingGeneration,
    readCurrentEdgeTopology,
    withEdgeGenerationApplyLock,
} from '../../cli/sandbox/edgeGeneration.js';
import * as edgeApi from '../../cli/sandbox/edgeGeneration.js';
import { resolveAuthContextForRouteKey } from '../../cli/server/authHandlers/authContext.js';
import { buildWorkspaceIdentity } from '../../ploinky-box/identity.mjs';
import { retireQuiescentBoxEdgePreparation } from '../../ploinky-box/edgePreparationCleanup.mjs';
import {
    isActiveAgentRootPlan,
    isAgentRootPlan,
    isPendingAgentRootPlan,
    resolveEdgeRoutePlan,
} from '../../cli/server/edgeRoutePlan.js';

function stableValue(value) {
    if (Array.isArray(value)) return value.map(stableValue);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
    }
    return value;
}

function compiledDigest(compiled) {
    return `sha256:${crypto.createHash('sha256').update(JSON.stringify(stableValue(compiled))).digest('hex')}`;
}

function localDesired(overrides = {}) {
    return {
        hosts: {},
        ...overrides,
    };
}

function createFixture(t, {
    desired = localDesired(),
    alphaManifest = {
        routerAccess: {
            httpRoutes: [{
                path: '/base-agent-additional-server/alpha/7000/*',
                access: 'authenticated',
            }],
        },
    },
    policy = { schema: 'router-policy', httpRoutes: [], mcpTools: [] },
} = {}) {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-edge-generation-'));
    const ploinkyDir = path.join(workspace, '.ploinky');
    const edgeDir = path.join(ploinkyDir, 'data', 'edge-routing');
    const policyDir = path.join(ploinkyDir, 'data', 'router-security');
    const alphaDir = path.join(ploinkyDir, 'repos', 'fixtures', 'alpha');
    const betaDir = path.join(ploinkyDir, 'repos', 'fixtures', 'beta');
    fs.mkdirSync(edgeDir, { recursive: true });
    fs.mkdirSync(policyDir, { recursive: true });
    fs.mkdirSync(alphaDir, { recursive: true });
    fs.mkdirSync(betaDir, { recursive: true });
    fs.writeFileSync(path.join(alphaDir, 'manifest.json'), JSON.stringify(alphaManifest, null, 2));
    fs.writeFileSync(path.join(betaDir, 'manifest.json'), '{}');
    fs.writeFileSync(path.join(ploinkyDir, 'routing.json'), JSON.stringify({
        static: { agent: 'alpha', port: 7777 },
        routes: {
            alpha: {
                repo: 'fixtures',
                agent: 'alpha',
                container: 'alpha-container',
                hostPath: alphaDir,
                hostPort: 43101,
            },
            beta: {
                repo: 'fixtures',
                agent: 'beta',
                container: 'beta-container',
                hostPath: betaDir,
                hostPort: 43102,
            },
        },
    }, null, 2));
    fs.writeFileSync(path.join(ploinkyDir, 'agents.json'), JSON.stringify({
        'alpha-container': {
            type: 'agent',
            repoName: 'fixtures',
            agentName: 'alpha',
            instanceId: 'alpha-instance',
            enableGeneration: 'alpha-enable-generation',
            auth: { mode: 'sso' },
        },
        'beta-container': {
            type: 'agent',
            repoName: 'fixtures',
            agentName: 'beta',
            instanceId: 'beta-instance',
            enableGeneration: 'beta-enable-generation',
            auth: { mode: 'sso' },
        },
    }, null, 2));
    fs.writeFileSync(path.join(edgeDir, 'desired.json'), JSON.stringify(desired, null, 2));
    fs.writeFileSync(path.join(policyDir, 'policy-state.json'), JSON.stringify(policy, null, 2));

    const previousRoot = process.env.PLOINKY_WORKSPACE_ROOT;
    const previousRouterHostPort = process.env.PLOINKY_ROUTER_HOST_PORT;
    const previousMediaHostPort = process.env.PLOINKY_MEDIA_HOST_PORT;
    process.env.PLOINKY_WORKSPACE_ROOT = workspace;
    process.env.PLOINKY_ROUTER_HOST_PORT = '18080';
    process.env.PLOINKY_MEDIA_HOST_PORT = '17891';
    t.after(() => {
        if (previousRoot === undefined) delete process.env.PLOINKY_WORKSPACE_ROOT;
        else process.env.PLOINKY_WORKSPACE_ROOT = previousRoot;
        if (previousRouterHostPort === undefined) delete process.env.PLOINKY_ROUTER_HOST_PORT;
        else process.env.PLOINKY_ROUTER_HOST_PORT = previousRouterHostPort;
        if (previousMediaHostPort === undefined) delete process.env.PLOINKY_MEDIA_HOST_PORT;
        else process.env.PLOINKY_MEDIA_HOST_PORT = previousMediaHostPort;
        fs.rmSync(workspace, { recursive: true, force: true });
    });
    return { workspace, ploinkyDir, edgeDir, alphaDir };
}

test('fresh edge initialization creates unversioned empty desired state exactly once', (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-edge-fresh-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const initialized = initializeFreshEdgeRoutingSources({ workspaceRoot: workspace });
    assert.equal(initialized.initialized, true);
    const desired = JSON.parse(fs.readFileSync(initialized.paths.desiredFile, 'utf8'));
    assert.deepEqual(desired, localDesired());
    assert.equal(Object.hasOwn(desired, 'schemaVersion'), false);
    assert.equal(initializeFreshEdgeRoutingSources({ workspaceRoot: workspace }).initialized, false);
});

test('fresh initialization removes only an empty destroy tombstone', (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-edge-destroy-tombstone-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const edgeDir = path.join(workspace, '.ploinky', 'data', 'edge-routing');
    fs.mkdirSync(edgeDir, { recursive: true });
    const body = {
        schemaVersion: 1,
        state: 'inactive',
        previousGeneration: '',
        reason: 'cli-workspace-destroy',
        activationId: crypto.randomUUID(),
        changedAt: new Date().toISOString(),
    };
    body.selectorDigest = compiledDigest(body);
    fs.writeFileSync(path.join(edgeDir, 'active.json'), JSON.stringify(body, null, 2));
    const initialized = initializeFreshEdgeRoutingSources({ workspaceRoot: workspace });
    assert.equal(initialized.initialized, true);
    assert.equal(fs.existsSync(path.join(edgeDir, 'active.json')), false);
});

test('active topology publishes routes and readiness without service locators or protocol versions', (t) => {
    const fixture = createFixture(t);
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'unversioned-convention-generation',
    });
    assert.equal(applied.selector.state, 'active');
    assert.equal(applied.selector.publicationState, 'ready');
    assert.equal(applied.topology.state, 'ready');
    assert.equal(Object.hasOwn(applied.topology, 'schemaVersion'), false);
    assert.equal(Object.hasOwn(applied.topology, 'services'), false);
    assert.equal(Object.hasOwn(applied.generation.compiled, 'services'), false);
    assert.equal(Object.hasOwn(applied.generation.compiled, 'localAliases'), false);
    assert.equal(Object.hasOwn(applied.generation.compiled, 'mounts'), false);
    assert.deepEqual(readCurrentEdgeTopology({
        workspaceRoot: fixture.workspace,
    }), applied.topology);
});

test('media topology advertises the captured physical UDP host port', (t) => {
    const fixture = createFixture(t, {
        desired: localDesired({
            media: {
                publicIPv4: '8.8.8.8',
                addressMode: 'nat-forward',
            },
        }),
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'media-host-port-generation',
    });

    assert.equal(applied.generation.mediaHostPort, 17891);
    assert.equal(applied.topology.media.udpPort, 17891);
    const generationDocument = JSON.parse(fs.readFileSync(path.join(
        fixture.edgeDir,
        'generations',
        `${applied.selector.generation.replace(/^sha256:/, '')}.json`,
    ), 'utf8'));
    assert.equal(Buffer.from(generationDocument.sources.mediaHostPort, 'base64').toString('utf8'), '17891');
    assert.match(generationDocument.sourceDigests.mediaHostPort, /^sha256:[a-f0-9]{64}$/);
    assert.equal(loadActiveEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
    }).generation.mediaHostPort, 17891);

    process.env.PLOINKY_MEDIA_HOST_PORT = '17892';
    assert.throws(() => loadActiveEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
    }), { code: 'EDGE_GENERATION_RUNTIME_MISMATCH' });
});

test('additive preparation and failed commit preserve the exact active predecessor', (t) => {
    const fixture = createFixture(t);
    const predecessor = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'additive-predecessor',
    });
    const selectorBefore = fs.readFileSync(predecessor.paths.activeSelectorFile);
    const routingBefore = fs.readFileSync(predecessor.paths.routingFile);
    const topologyBefore = fs.readFileSync(predecessor.paths.topologyCurrentFile);
    const candidateRouting = structuredClone(predecessor.generation.routing);
    candidateRouting.routes.alpha.hostPort = 45101;
    let prepared;
    withEdgeGenerationApplyLock((applyLockCapability) => {
        prepared = prepareAdditiveEdgeRoutingGeneration({
            workspaceRoot: fixture.workspace,
            routing: candidateRouting,
            applyLockCapability,
            reason: 'additive-runtime-candidate',
        });
    }, { workspaceRoot: fixture.workspace });

    assert.deepEqual(fs.readFileSync(predecessor.paths.activeSelectorFile), selectorBefore);
    assert.deepEqual(fs.readFileSync(predecessor.paths.routingFile), routingBefore);
    assert.equal(prepared.preparationLease.predecessorGeneration, predecessor.selector.generation);

    let callbackState = 'predecessor';
    assert.throws(() => withEdgeGenerationApplyLock((applyLockCapability) => (
        commitAdditiveEdgeRoutingGeneration(prepared.preparationLease, {
            workspaceRoot: fixture.workspace,
            routing: candidateRouting,
            applyLockCapability,
            beforeSelectorCommit() {
                callbackState = 'candidate';
                return () => { callbackState = 'predecessor'; };
            },
            testHooks: {
                afterBeforeSelectorCommit() { throw new Error('readiness revoked'); },
            },
        })
    ), {
        workspaceRoot: fixture.workspace,
        preparationLease: prepared.preparationLease,
    }), /readiness revoked/);
    assert.deepEqual(fs.readFileSync(predecessor.paths.activeSelectorFile), selectorBefore);
    assert.deepEqual(fs.readFileSync(predecessor.paths.routingFile), routingBefore);
    assert.deepEqual(fs.readFileSync(predecessor.paths.topologyCurrentFile), topologyBefore);
    assert.equal(callbackState, 'predecessor');
    assert.equal(loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).selector.generation,
        predecessor.selector.generation);
    abortEdgeRoutingPreparation(prepared.preparationLease, { workspaceRoot: fixture.workspace });
});

test('inactive apply publishes before the final callback and preserves the active selector on callback failure', (t) => {
    const fixture = createFixture(t);
    let before = false;
    assert.throws(() => applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        beforeSelectorCommit() { before = true; return () => { before = false; }; },
        afterSelectorCommit({ selector }) {
            assert.equal(loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).selector.activationId, selector.activationId);
            throw new Error('settlement failed');
        },
    }), (error) => error.message === 'settlement failed' && error.edgeSelectorCommitted === true);
    assert.equal(before, true);
    assert.equal(loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).selector.state, 'active');
});

for (const mode of ['inactive', 'additive']) {
    for (const outcome of ['intended', 'previous', 'different', 'unreadable']) {
        test(`${mode} selector rename failure distinguishes ${outcome} publication`, (t) => {
            const fixture = createFixture(t);
            const predecessor = applyEdgeRoutingGeneration({ workspaceRoot: fixture.workspace });
            let policy = 'old';
            let finalized = false;
            let intended;
            const options = {
                workspaceRoot: fixture.workspace,
                beforeSelectorCommit() { policy = 'conservative'; return () => { policy = 'old'; }; },
                afterSelectorCommit() { finalized = true; },
                testHooks: {
                    afterSelectorRename({ paths, selector, before }) {
                        intended = selector;
                        if (outcome === 'previous') fs.writeFileSync(paths.activeSelectorFile, JSON.stringify(before));
                        if (outcome === 'different') {
                            const { selectorDigest: _digest, ...body } = before;
                            body.activationId = crypto.randomUUID();
                            const selectorDigest = `sha256:${crypto.createHash('sha256').update(JSON.stringify(stableValue(body))).digest('hex')}`;
                            fs.writeFileSync(paths.activeSelectorFile, JSON.stringify({ ...body, selectorDigest }));
                        }
                        if (outcome === 'unreadable') fs.writeFileSync(paths.activeSelectorFile, '{');
                        throw new Error('selector directory sync failed');
                    },
                },
            };
            let commit;
            if (mode === 'inactive') {
                commit = () => applyEdgeRoutingGeneration(options);
            } else {
                const routing = structuredClone(predecessor.generation.routing);
                routing.routes.alpha.hostPort = 45101;
                let prepared;
                withEdgeGenerationApplyLock((applyLockCapability) => {
                    prepared = prepareAdditiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace, routing, applyLockCapability });
                }, { workspaceRoot: fixture.workspace });
                commit = () => withEdgeGenerationApplyLock((applyLockCapability) => commitAdditiveEdgeRoutingGeneration(
                    prepared.preparationLease, { ...options, routing, applyLockCapability },
                ), { workspaceRoot: fixture.workspace, preparationLease: prepared.preparationLease });
            }
            assert.throws(commit, (error) => {
                if (outcome === 'intended') return error.code === 'EDGE_SELECTOR_COMMITTED_RECOVERY_REQUIRED' && error.edgeSelectorCommitted;
                if (outcome === 'unreadable' || outcome === 'different') return error.code === 'EDGE_SELECTOR_INDETERMINATE' && error.edgeSelectorIndeterminate;
                return error.message === 'selector directory sync failed';
            });
            assert.equal(policy, outcome === 'previous' ? 'old' : 'conservative');
            assert.equal(finalized, false);
            if (outcome === 'intended') {
                assert.equal(loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).selector.selectorDigest, intended.selectorDigest);
            }
            if (mode === 'additive' && outcome === 'previous') {
                assert.equal(loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).selector.selectorDigest, predecessor.selector.selectorDigest);
            }
        });
    }
}

test('additive commit rejects manifest byte drift without changing active routing', (t) => {
    const fixture = createFixture(t);
    const predecessor = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'manifest-drift-predecessor',
    });
    const selectorBefore = fs.readFileSync(predecessor.paths.activeSelectorFile);
    const routingBefore = fs.readFileSync(predecessor.paths.routingFile);
    let prepared;
    withEdgeGenerationApplyLock((applyLockCapability) => {
        prepared = prepareAdditiveEdgeRoutingGeneration({
            workspaceRoot: fixture.workspace,
            routing: predecessor.generation.routing,
            agents: predecessor.generation.agents,
            applyLockCapability,
        });
    }, { workspaceRoot: fixture.workspace });
    fs.appendFileSync(path.join(fixture.alphaDir, 'manifest.json'), '\n');

    assert.throws(() => withEdgeGenerationApplyLock((applyLockCapability) => (
        commitAdditiveEdgeRoutingGeneration(prepared.preparationLease, {
            workspaceRoot: fixture.workspace,
            applyLockCapability,
        })
    ), {
        workspaceRoot: fixture.workspace,
        preparationLease: prepared.preparationLease,
    }), { code: 'EDGE_PREPARATION_SOURCE_CHANGED' });
    assert.deepEqual(fs.readFileSync(predecessor.paths.activeSelectorFile), selectorBefore);
    assert.deepEqual(fs.readFileSync(predecessor.paths.routingFile), routingBefore);
    abortEdgeRoutingPreparation(prepared.preparationLease, { workspaceRoot: fixture.workspace });
});

test('generation compiles convention access solely from HTTP route policy', (t) => {
    const fixture = createFixture(t);
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'private-convention-generation',
    });
    const policyEntry = applied.generation.compiled.policy.entries.find((entry) => (
        entry.path === '/base-agent-additional-server/alpha/7000/*'
    ));
    assert.equal(policyEntry.access, 'authenticated');
    assert.equal(Object.hasOwn(applied.generation.compiled.security, 'privateRouteConsumers'), false);
});

test('a draining route rejects new selectors while retaining its exact identity and policy', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'alpha.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: [],
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/test-connector',
            },
        },
    });
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    routing.routes.alpha.draining = true;
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));

    const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
    const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    agents['alpha-container'].runtime = 'podman';
    agents['alpha-container'].containerId = 'a'.repeat(64);
    fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));

    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'targeted-restart-draining-route',
        publicationState: 'ready',
    });
    assert.equal(applied.generation.routing.routes.alpha.draining, true);
    assert.deepEqual(currentEnabledAgentIdentity(
        applied.generation,
        'agent:fixtures/alpha',
    ), {
        agentId: 'agent:fixtures/alpha',
        instanceId: 'alpha-instance',
        enableGeneration: 'alpha-enable-generation',
        routeKey: 'alpha',
    });
    assert.equal(applied.generation.compiled.policy.routeDefaults.alpha.access, 'authenticated');
    assert.equal(applied.generation.compiled.hosts['alpha.example.test'].routeKey, 'alpha');

    const convention = resolveEdgeRoutePlan({
        req: {
            method: 'POST',
            url: '/base-agent-additional-server/alpha/7000/callback',
            headers: { host: '127.0.0.1:18080' },
        },
        listener: 'public',
    });
    assert.equal(convention.ok, false);
    assert.equal(convention.code, 'AGENT_OWNER_INACTIVE');

    const publicHost = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/',
            headers: { host: 'alpha.example.test' },
        },
        listener: 'public',
    });
    assert.equal(publicHost.ok, false);
    assert.equal(publicHost.code, 'HOST_SELECTOR_INACTIVE');
    assert.equal(publicHost.status, 503);
});

test('inactive ordinary HTTP targets retain exact policy and lease in a non-dialable pending plan', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'alpha.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: [],
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/test-connector',
            },
        },
        alphaManifest: {
            routerAccess: {
                httpRoutes: [{ path: '/index.html', access: 'public' }],
            },
        },
    });
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    routing.routes.alpha.hostPort = null;
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));
    applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'pending-agent-http-route',
        publicationState: 'ready',
    });

    const controlPlan = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/alpha/index.html',
            headers: { host: '127.0.0.1:18080' },
        },
        listener: 'public',
    });
    assert.equal(controlPlan.ok, true);
    assert.equal(controlPlan.kind, 'agent-root-pending');
    assert.equal(controlPlan.routeKey, 'alpha');
    assert.equal(controlPlan.canonicalPath, '/alpha/index.html');
    assert.equal(controlPlan.upstreamPath, '/index.html');
    assert.equal(controlPlan.decision.access, 'public');
    assert.equal(controlPlan.target, null);
    assert.equal(controlPlan.diagnosticCategory, 'TARGET_INACTIVE');
    assert.match(controlPlan.lease.id, /^sha256:[a-f0-9]{64}$/);
    assert.equal(isPendingAgentRootPlan(controlPlan), true);
    assert.equal(isActiveAgentRootPlan(controlPlan), false);
    assert.equal(isAgentRootPlan(controlPlan), true);
    assert.equal(isAgentRootPlan(controlPlan, { includePending: false }), false);

    const dedicatedPlan = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/index.html',
            headers: { host: 'alpha.example.test' },
        },
        listener: 'public',
    });
    assert.equal(dedicatedPlan.ok, true);
    assert.equal(dedicatedPlan.kind, 'agent-root-pending');
    assert.equal(dedicatedPlan.routeKey, 'alpha');
    assert.equal(dedicatedPlan.pathname, '/index.html');
    assert.equal(dedicatedPlan.canonicalPath, '/alpha/index.html');
    assert.equal(dedicatedPlan.upstreamPath, '/index.html');
    assert.equal(dedicatedPlan.hostSelection.source, 'public-host');
    assert.equal(dedicatedPlan.decision.access, 'public');

    const deniedWrite = resolveEdgeRoutePlan({
        req: {
            method: 'POST',
            url: '/alpha/index.html',
            headers: { host: '127.0.0.1:18080' },
        },
        listener: 'public',
    });
    assert.equal(deniedWrite.kind, 'agent-root-pending');
    assert.equal(deniedWrite.decision.access, 'deny');
    assert.equal(deniedWrite.decision.code, 'PUBLIC_ROUTE_WRITE_DENIED');

    const websocketPlan = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/alpha/index.html',
            headers: { host: '127.0.0.1:18080' },
        },
        listener: 'public',
        transport: 'websocket',
    });
    assert.equal(websocketPlan.ok, false);
    assert.equal(websocketPlan.code, 'TARGET_INACTIVE');
    assert.equal(isAgentRootPlan(websocketPlan), false);

    const activePlan = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/beta/index.html',
            headers: { host: '127.0.0.1:18080' },
        },
        listener: 'public',
    });
    assert.equal(activePlan.kind, 'agent-root');
    assert.equal(isActiveAgentRootPlan(activePlan), true);
    assert.equal(isAgentRootPlan(activePlan), true);
});

test('agent-mcp exposes only the selected root manifest dependency closure', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'explorer.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: ['agent-mcp'],
                },
                'standalone.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: [],
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/test-connector',
            },
        },
        alphaManifest: {
            enable: ['beta global no-wait'],
            routerAccess: {
                httpRoutes: [{
                    path: '/shared/*',
                    access: 'public',
                }],
            },
        },
        policy: {
            schema: 'router-policy',
            httpRoutes: [{
                path: '/beta/restricted.html',
                access: 'authenticated',
            }],
            mcpTools: [],
        },
    });
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
    const betaDir = path.join(fixture.ploinkyDir, 'repos', 'fixtures', 'beta');
    const gammaDir = path.join(fixture.ploinkyDir, 'repos', 'fixtures', 'gamma');
    const unrelatedDir = path.join(fixture.ploinkyDir, 'repos', 'fixtures', 'unrelated');
    fs.mkdirSync(gammaDir, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(path.join(betaDir, 'manifest.json'), JSON.stringify({
        enable: ['gamma global'],
        routerAccess: {
            httpRoutes: [
                {
                    path: '/roomLoader.html',
                    access: 'guest',
                    guestScope: 'webmeet:room',
                    guestScopeParam: 'roomId',
                },
                { path: '/restricted.html', access: 'guest' },
                { path: '/static-files/*', access: 'public' },
                { path: '/disabled.html', access: 'authenticated', enabled: false },
            ],
        },
    }, null, 2));
    fs.writeFileSync(path.join(gammaDir, 'manifest.json'), JSON.stringify({
        routerAccess: {
            httpRoutes: [{ path: '/guest.html', access: 'guest' }],
        },
    }, null, 2));
    fs.writeFileSync(path.join(unrelatedDir, 'manifest.json'), JSON.stringify({
        routerAccess: {
            httpRoutes: [{ path: '/roomLoader.html', access: 'public' }],
        },
    }, null, 2));

    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    routing.routes.gamma = {
        repo: 'fixtures',
        agent: 'gamma',
        container: 'gamma-container',
        hostPath: gammaDir,
        hostPort: 43103,
    };
    routing.routes.unrelated = {
        repo: 'fixtures',
        agent: 'unrelated',
        container: 'unrelated-container',
        hostPath: unrelatedDir,
        hostPort: 43104,
    };
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));

    const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    agents['gamma-container'] = {
        type: 'agent',
        repoName: 'fixtures',
        agentName: 'gamma',
        instanceId: 'gamma-instance',
        enableGeneration: 'gamma-enable-generation',
        auth: { mode: 'sso' },
    };
    agents['unrelated-container'] = {
        type: 'agent',
        repoName: 'fixtures',
        agentName: 'unrelated',
        instanceId: 'unrelated-instance',
        enableGeneration: 'unrelated-enable-generation',
        auth: { mode: 'sso' },
    };
    fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));

    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'agent-mcp-dependency-closure',
        publicationState: 'ready',
    });
    assert.deepEqual(
        applied.generation.compiled.agentMcpRoutes['explorer.example.test'],
        ['alpha', 'beta', 'gamma'],
    );
    assert.deepEqual(
        applied.generation.compiled.dependencyHttpRoutes['explorer.example.test'],
        [
            { path: '/beta/restricted.html', routeKey: 'beta' },
            { path: '/beta/roomLoader.html', routeKey: 'beta' },
            { path: '/beta/static-files/*', routeKey: 'beta' },
            { path: '/gamma/guest.html', routeKey: 'gamma' },
        ],
    );
    assert.equal(
        applied.generation.compiled.policy.entries.find((entry) => (
            entry.path === '/beta/roomLoader.html'
        ))?.guestScope,
        'webmeet:room',
    );
    assert.equal(
        applied.generation.compiled.policy.entries.find((entry) => (
            entry.path === '/beta/roomLoader.html'
        ))?.guestScopeParam,
        'roomId',
    );
    assert.deepEqual(
        applied.generation.compiled.agentMcpRoutes['standalone.example.test'],
        [],
    );
    assert.deepEqual(
        applied.generation.compiled.dependencyHttpRoutes['standalone.example.test'],
        applied.generation.compiled.dependencyHttpRoutes['explorer.example.test'],
    );

    const rootMcp = resolveEdgeRoutePlan({
        req: {
            method: 'POST',
            url: '/mcp',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(rootMcp.ok, true);
    assert.equal(rootMcp.routeKey, 'alpha');
    assert.equal(rootMcp.upstreamPath, '/mcp');

    const dependencyMcp = resolveEdgeRoutePlan({
        req: {
            method: 'POST',
            url: '/beta/mcp',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(dependencyMcp.ok, true);
    assert.equal(dependencyMcp.kind, 'agent-root');
    assert.equal(dependencyMcp.routeKey, 'beta');
    assert.equal(dependencyMcp.upstreamPath, '/mcp');

    const dependencyContent = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/beta/index.html',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(dependencyContent.ok, true);
    assert.equal(dependencyContent.routeKey, 'alpha');
    assert.equal(dependencyContent.upstreamPath, '/beta/index.html');

    const explicitlyPrefixedRootContent = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/alpha/shared/app.js',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(explicitlyPrefixedRootContent.ok, true);
    assert.equal(explicitlyPrefixedRootContent.routeKey, 'alpha');
    assert.equal(explicitlyPrefixedRootContent.canonicalPath, '/alpha/shared/app.js');
    assert.equal(explicitlyPrefixedRootContent.upstreamPath, '/shared/app.js');
    assert.equal(explicitlyPrefixedRootContent.decision.access, 'public');
    assert.equal(explicitlyPrefixedRootContent.decision.source, 'manifest');

    const dependencyManifestGuestRoute = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/beta/roomLoader.html',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(dependencyManifestGuestRoute.ok, true);
    assert.equal(dependencyManifestGuestRoute.routeKey, 'beta');
    assert.equal(dependencyManifestGuestRoute.upstreamPath, '/roomLoader.html');
    assert.equal(dependencyManifestGuestRoute.decision.access, 'guest');
    assert.equal(dependencyManifestGuestRoute.decision.source, 'manifest');

    const dependencyManifestRouteWithoutMcpSurface = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/beta/roomLoader.html',
            headers: { host: 'standalone.example.test' },
        },
        listener: 'public',
    });
    assert.equal(dependencyManifestRouteWithoutMcpSurface.ok, true);
    assert.equal(dependencyManifestRouteWithoutMcpSurface.routeKey, 'beta');
    assert.equal(dependencyManifestRouteWithoutMcpSurface.upstreamPath, '/roomLoader.html');
    assert.equal(dependencyManifestRouteWithoutMcpSurface.decision.access, 'guest');

    const dependencyMcpWithoutMcpSurface = resolveEdgeRoutePlan({
        req: {
            method: 'POST',
            url: '/beta/mcp',
            headers: { host: 'standalone.example.test' },
        },
        listener: 'public',
    });
    assert.equal(dependencyMcpWithoutMcpSurface.ok, true);
    assert.equal(dependencyMcpWithoutMcpSurface.routeKey, 'alpha');
    assert.equal(dependencyMcpWithoutMcpSurface.upstreamPath, '/beta/mcp');

    const dependencyManifestAssetRoute = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/beta/static-files/roomLoader.js',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(dependencyManifestAssetRoute.ok, true);
    assert.equal(dependencyManifestAssetRoute.routeKey, 'beta');
    assert.equal(dependencyManifestAssetRoute.upstreamPath, '/static-files/roomLoader.js');
    assert.equal(dependencyManifestAssetRoute.decision.access, 'public');

    const dependencyManifestAssetWrite = resolveEdgeRoutePlan({
        req: {
            method: 'POST',
            url: '/beta/static-files/roomLoader.js',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(dependencyManifestAssetWrite.ok, true);
    assert.equal(dependencyManifestAssetWrite.routeKey, 'beta');
    assert.equal(dependencyManifestAssetWrite.decision.access, 'deny');
    assert.equal(dependencyManifestAssetWrite.decision.status, 403);
    assert.equal(dependencyManifestAssetWrite.decision.code, 'PUBLIC_ROUTE_WRITE_DENIED');

    const restrictedDependencyManifestRoute = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/beta/restricted.html',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(restrictedDependencyManifestRoute.ok, true);
    assert.equal(restrictedDependencyManifestRoute.routeKey, 'beta');
    assert.equal(restrictedDependencyManifestRoute.upstreamPath, '/restricted.html');
    assert.equal(restrictedDependencyManifestRoute.decision.access, 'authenticated');
    assert.equal(restrictedDependencyManifestRoute.decision.source, 'policy');

    const disabledDependencyManifestRoute = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/beta/disabled.html',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(disabledDependencyManifestRoute.ok, true);
    assert.equal(disabledDependencyManifestRoute.routeKey, 'alpha');
    assert.equal(disabledDependencyManifestRoute.upstreamPath, '/beta/disabled.html');

    const transitiveDependencyMcp = resolveEdgeRoutePlan({
        req: {
            method: 'POST',
            url: '/gamma/mcp',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(transitiveDependencyMcp.ok, true);
    assert.equal(transitiveDependencyMcp.routeKey, 'gamma');
    assert.equal(transitiveDependencyMcp.upstreamPath, '/mcp');

    const transitiveDependencyManifestRoute = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/gamma/guest.html',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(transitiveDependencyManifestRoute.ok, true);
    assert.equal(transitiveDependencyManifestRoute.routeKey, 'gamma');
    assert.equal(transitiveDependencyManifestRoute.upstreamPath, '/guest.html');
    assert.equal(transitiveDependencyManifestRoute.decision.access, 'guest');

    const unrelatedMcp = resolveEdgeRoutePlan({
        req: {
            method: 'POST',
            url: '/unrelated/mcp',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(unrelatedMcp.ok, true);
    assert.equal(unrelatedMcp.routeKey, 'alpha');
    assert.equal(unrelatedMcp.upstreamPath, '/unrelated/mcp');

    const unrelatedManifestRoute = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/unrelated/roomLoader.html',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(unrelatedManifestRoute.ok, true);
    assert.equal(unrelatedManifestRoute.routeKey, 'alpha');
    assert.equal(unrelatedManifestRoute.upstreamPath, '/unrelated/roomLoader.html');
});

test('user-admin exposes only the selected root administration routes', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'explorer.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: ['user-admin'],
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/test-connector',
            },
        },
    });
    applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'selected-root-user-administration',
        publicationState: 'ready',
    });

    for (const pathname of [
        '/api/agents/alpha/users',
        '/api/agents/alpha/users/local%3Auser',
        '/api/agents/alpha/settings',
    ]) {
        const plan = resolveEdgeRoutePlan({
            req: {
                method: 'GET',
                url: pathname,
                headers: { host: 'explorer.example.test' },
            },
            listener: 'public',
        });
        assert.equal(plan.ok, true, pathname);
        assert.equal(plan.kind, 'router-surface', pathname);
        assert.equal(plan.surface, 'user-admin', pathname);
    }

    for (const pathname of [
        '/api/agents/beta/users',
        '/api/agents/alpha/users/',
        '/api/agents//users',
        '/api/agents/alpha/settings/unexpected',
        '/api/agents/alpha/users/id/unexpected',
        '/api/agents/alpha/%75sers',
        '/api/agents/alpha/users/local%2Fuser',
        '/api/agents/alpha/users/%E0%A4%A',
        '/api/router/settings',
        '/policy/command',
        '/admin',
        '/__agent',
    ]) {
        const plan = resolveEdgeRoutePlan({
            req: {
                method: 'GET',
                url: pathname,
                headers: { host: 'explorer.example.test' },
            },
            listener: 'public',
        });
        assert.equal(plan.ok, false, pathname);
        assert.equal(plan.code, 'ROUTE_SURFACE_DENIED', pathname);
    }
});

test('selected root administration routes remain closed without user-admin', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'explorer.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: [],
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/test-connector',
            },
        },
    });
    applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'closed-user-administration',
        publicationState: 'ready',
    });
    const plan = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/api/agents/alpha/users',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'ROUTE_SURFACE_DENIED');
});

test('webchat exposes only the WebChat router mount for the selected root', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'explorer.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: ['webchat'],
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/test-connector',
            },
        },
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'selected-root-webchat',
        publicationState: 'ready',
    });
    assert.deepEqual(applied.generation.compiled.surfaces['explorer.example.test'], ['webchat']);

    for (const pathname of ['/webchat', '/webchat/', '/webchat/input']) {
        const plan = resolveEdgeRoutePlan({
            req: {
                method: 'GET',
                url: pathname,
                headers: { host: 'explorer.example.test' },
            },
            listener: 'public',
        });
        assert.equal(plan.ok, true, pathname);
        assert.equal(plan.kind, 'router-surface', pathname);
        assert.equal(plan.surface, 'webchat', pathname);
    }

    for (const pathname of ['/status', '/workspace-files']) {
        const plan = resolveEdgeRoutePlan({
            req: {
                method: 'GET',
                url: pathname,
                headers: { host: 'explorer.example.test' },
            },
            listener: 'public',
        });
        assert.equal(plan.ok, false, pathname);
        assert.equal(plan.code, 'ROUTE_SURFACE_DENIED', pathname);
    }
});

// The compiled generation keys produced by 7cc1991c. Generations written by
// that code must load and apply unchanged, so this candidate adds none.
const BASE_COMPILED_KEYS = ['agentMcpRoutes', 'dependencyHttpRoutes', 'hosts', 'policy', 'publication', 'security', 'surfaces'];

function webchatClosureFixture(t) {
    return createFixture(t, {
        desired: {
            hosts: {
                'chat.example.test': { agent: 'fixtures/alpha', routerSurfaces: ['webchat'] },
                'plain.example.test': { agent: 'fixtures/alpha', routerSurfaces: [] },
            },
            cloudflare: { tunnelTokenSecret: 'publication/test-connector' },
        },
        alphaManifest: { enable: ['beta global no-wait'], webchat: { auth: 'self' } },
    });
}

test('webchat targets derive from the selected root closure without changing the compiled generation', (t) => {
    const fixture = webchatClosureFixture(t);
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'webchat-target-closure',
        publicationState: 'ready',
    });
    assert.deepEqual(Object.keys(applied.generation.compiled).sort(), BASE_COMPILED_KEYS);
    const loaded = loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).generation;
    for (const generation of [applied.generation, loaded]) {
        assert.deepEqual([...edgeWebchatTargets(generation, 'chat.example.test')], ['alpha', 'beta']);
        assert.deepEqual([...edgeWebchatTargets(generation, 'plain.example.test')], []);
        assert.deepEqual([...edgeWebchatTargets(generation, 'unknown.example.test')], []);
    }
    assert.deepEqual([...edgeWebchatTargets(null, 'chat.example.test')], []);
});

test('a generation already written for unchanged sources loads and re-applies across lifecycle changes', (t) => {
    const fixture = webchatClosureFixture(t);
    const first = applyEdgeRoutingGeneration({ workspaceRoot: fixture.workspace, reason: 'upgrade-baseline', publicationState: 'ready' });
    const generationFile = path.join(
        fixture.edgeDir,
        'generations',
        `${first.selector.generation.replace(/^sha256:/, '')}.json`,
    );
    const stored = fs.readFileSync(generationFile, 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(stored).compiled).sort(), BASE_COMPILED_KEYS);
    const apply = (reason) => applyEdgeRoutingGeneration({ workspaceRoot: fixture.workspace, reason, publicationState: 'ready' });
    assert.equal(loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).selector.generation, first.selector.generation);
    // Unchanged sources reuse the immutable document byte for byte.
    assert.equal(apply('upgrade-unchanged').selector.generation, first.selector.generation);
    assert.equal(fs.readFileSync(generationFile, 'utf8'), stored);
    // Changed routing compiles a new generation after loading the previous one.
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    routing.routes.beta.hostPort = 43199;
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));
    const changed = apply('upgrade-routing-change');
    assert.notEqual(changed.selector.generation, first.selector.generation);
    // Inactivation followed by apply.
    inactivateEdgeRoutingGeneration('upgrade-inactivate', { workspaceRoot: fixture.workspace });
    assert.equal(apply('upgrade-after-inactivate').selector.generation, changed.selector.generation);
    // An empty host set.
    const desiredFile = path.join(fixture.edgeDir, 'desired.json');
    fs.writeFileSync(desiredFile, JSON.stringify({ hosts: {} }, null, 2));
    const empty = apply('upgrade-no-hosts');
    assert.deepEqual([...edgeWebchatTargets(empty.generation, 'chat.example.test')], []);
    assert.ok(loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).generation);
});

// Marketplace enables agents outside the root manifest; on an SSO Marketplace
// host those enabled agents join the closure, derived when a generation is read.
const MARKETPLACE_HOSTS = {
    'market.example.test': { agent: 'fixtures/alpha', routerSurfaces: ['agent-mcp', 'marketplace-ui'] },
    'mcp-only.example.test': { agent: 'fixtures/alpha', routerSurfaces: ['agent-mcp'] },
    'ui-only.example.test': { agent: 'fixtures/alpha', routerSurfaces: ['marketplace-ui'] },
};

function addFixtureAgent(fixture, name, { manifest = {}, record = true, disabled = false, auth = { mode: 'sso' } } = {}) {
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
    const agentDir = path.join(fixture.ploinkyDir, 'repos', 'fixtures', name);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    routing.routes[name] = {
        repo: 'fixtures',
        agent: name,
        container: `${name}-container`,
        hostPath: agentDir,
        hostPort: 43200 + Object.keys(routing.routes).length,
        ...(disabled ? { disabled: true } : {}),
    };
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));
    if (record) {
        const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
        agents[`${name}-container`] = {
            type: 'agent',
            repoName: 'fixtures',
            agentName: name,
            instanceId: `${name}-instance`,
            enableGeneration: `${name}-enable-generation`,
            auth,
        };
        fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));
    }
}

function removeFixtureAgent(fixture, name) {
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    delete routing.routes[name];
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));
    const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    delete agents[`${name}-container`];
    fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));
}

const UNRELATED_MANIFEST = {
    routerAccess: {
        httpRoutes: [
            { path: '/roomLoader.html', access: 'public' },
            { path: '/guest.html', access: 'guest' },
            { path: '/disabled.html', access: 'authenticated', enabled: false },
        ],
    },
};

function marketplaceClosureFixture(t, { alphaManifest = {}, alphaAuth = { mode: 'sso' }, unrelatedAuth = { mode: 'sso' } } = {}) {
    const fixture = createFixture(t, {
        desired: { hosts: MARKETPLACE_HOSTS, cloudflare: { tunnelTokenSecret: 'publication/test-connector' } },
        alphaManifest,
    });
    removeFixtureAgent(fixture, 'beta');
    addFixtureAgent(fixture, 'unrelated', { manifest: UNRELATED_MANIFEST, auth: unrelatedAuth });
    addFixtureAgent(fixture, 'off', { disabled: true });
    if (alphaAuth.mode !== 'sso') {
        const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
        const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
        agents['alpha-container'].auth = alphaAuth;
        fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));
    }
    return fixture;
}

const applyMarketplaceClosure = (fixture, reason) => applyEdgeRoutingGeneration({
    workspaceRoot: fixture.workspace,
    reason,
    publicationState: 'ready',
});

const plain = (value) => JSON.parse(JSON.stringify(value));

test('an SSO Marketplace host admits every enabled agent without changing the compiled generation', (t) => {
    const fixture = marketplaceClosureFixture(t);
    const applied = applyMarketplaceClosure(fixture, 'marketplace-closure');
    const { compiled } = applied.generation;
    assert.deepEqual(Object.keys(compiled).sort(), BASE_COMPILED_KEYS);
    assert.deepEqual(compiled.agentMcpRoutes['market.example.test'], ['alpha']);
    assert.deepEqual(compiled.dependencyHttpRoutes['market.example.test'], []);

    const loaded = loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).generation;
    for (const generation of [applied.generation, loaded]) {
        const market = edgeApi.edgeHostServiceRoutes(generation, 'market.example.test');
        assert.deepEqual([...market.agentMcpRoutes], ['alpha', 'unrelated']);
        assert.deepEqual(plain(market.dependencyHttpRoutes), [
            { path: '/unrelated/guest.html', routeKey: 'unrelated' },
            { path: '/unrelated/roomLoader.html', routeKey: 'unrelated' },
        ]);
        assert.deepEqual([...edgeApi.edgeHostServiceRoutes(generation, 'mcp-only.example.test').agentMcpRoutes], ['alpha']);
        assert.deepEqual(plain(edgeApi.edgeHostServiceRoutes(generation, 'mcp-only.example.test').dependencyHttpRoutes), []);
        const uiOnly = edgeApi.edgeHostServiceRoutes(generation, 'ui-only.example.test');
        assert.deepEqual([...uiOnly.agentMcpRoutes], []);
        assert.deepEqual(plain(uiOnly.dependencyHttpRoutes), plain(market.dependencyHttpRoutes));
        // Disabled routes never join; unknown hosts get nothing.
        assert.equal(market.agentMcpRoutes.includes('off'), false);
        assert.deepEqual([...edgeApi.edgeHostServiceRoutes(generation, 'unknown.example.test').agentMcpRoutes], []);
        assert.equal(Object.isFrozen(market) && Object.isFrozen(market.agentMcpRoutes), true);
    }
    // The derivation never mutates the stored compiled state.
    assert.deepEqual(applied.generation.compiled.agentMcpRoutes['market.example.test'], ['alpha']);
    assert.equal(edgeApi.edgeHostServiceRoutes(applied.generation, 'market.example.test'),
        edgeApi.edgeHostServiceRoutes(applied.generation, 'market.example.test'));
});

test('the helper never throws and never widens for degenerate input or a malformed policy', (t) => {
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(null, 'market.example.test').agentMcpRoutes], []);
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes({}, '').agentMcpRoutes], []);
    assert.deepEqual(plain(edgeApi.edgeHostServiceRoutes({ compiled: {} }, 'x').dependencyHttpRoutes), []);
    const fixture = marketplaceClosureFixture(t);
    const { generation } = applyMarketplaceClosure(fixture, 'marketplace-closure-malformed');
    const malformed = structuredClone(generation);
    malformed.compiled.policy.entries = [{ source: 'manifest', routeKey: 'unrelated', path: 7 }];
    const routes = edgeApi.edgeHostServiceRoutes(malformed, 'market.example.test');
    assert.deepEqual([...routes.agentMcpRoutes], ['alpha']);
    assert.deepEqual(plain(routes.dependencyHttpRoutes), []);
    const noPolicy = structuredClone(generation);
    delete noPolicy.compiled.policy;
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(noPolicy, 'market.example.test').agentMcpRoutes], ['alpha']);
    // A route without an agent record (compile rejects it, so synthesize one) never joins.
    const orphan = structuredClone(generation);
    orphan.routing.routes.ghost = { repo: 'fixtures', agent: 'ghost', container: 'ghost-container' };
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(orphan, 'market.example.test').agentMcpRoutes], ['alpha', 'unrelated']);
    // A generation from this workspace answers only with its own routes for any host name.
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(generation, 'other-workspace.example.test').agentMcpRoutes], []);
});

test('the extension is exactly what the root manifest closure would have compiled', (t) => {
    const enabledOnly = applyMarketplaceClosure(marketplaceClosureFixture(t), 'marketplace-parity-enabled-only').generation;
    const declared = applyMarketplaceClosure(
        marketplaceClosureFixture(t, { alphaManifest: { enable: ['unrelated global'] } }),
        'marketplace-parity-declared',
    ).generation;
    assert.deepEqual(declared.compiled.agentMcpRoutes['market.example.test'], ['alpha', 'unrelated']);
    for (const host of ['market.example.test', 'ui-only.example.test']) {
        const derived = edgeApi.edgeHostServiceRoutes(enabledOnly, host);
        assert.deepEqual([...derived.agentMcpRoutes], declared.compiled.agentMcpRoutes[host], host);
        assert.deepEqual(plain(derived.dependencyHttpRoutes), declared.compiled.dependencyHttpRoutes[host], host);
    }
});

test('disabling an agent removes it from the derived closure and publishes a new generation', (t) => {
    const fixture = marketplaceClosureFixture(t);
    const first = applyMarketplaceClosure(fixture, 'marketplace-disable-before');
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(first.generation, 'market.example.test').agentMcpRoutes], ['alpha', 'unrelated']);
    removeFixtureAgent(fixture, 'unrelated');
    const second = applyMarketplaceClosure(fixture, 'marketplace-disable-after');
    assert.notEqual(second.selector.generation, first.selector.generation);
    const market = edgeApi.edgeHostServiceRoutes(second.generation, 'market.example.test');
    assert.deepEqual([...market.agentMcpRoutes], ['alpha']);
    assert.deepEqual(plain(market.dependencyHttpRoutes), []);
});

test('only an SSO host root extends the closure, and a none-mode target there is an authenticated route', (t) => {
    const sso = applyMarketplaceClosure(
        marketplaceClosureFixture(t, { unrelatedAuth: { mode: 'none' } }),
        'marketplace-sso-root',
    ).generation;
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(sso, 'market.example.test').agentMcpRoutes], ['alpha', 'unrelated']);
    // The widened none-mode target inherits the SSO static agent's decision.
    assert.equal(sso.compiled.policy.routeDefaults.unrelated.access, 'authenticated');
    assert.equal(resolveAuthContextForRouteKey('alpha', { snapshot: sso }).mode, 'sso');

    const open = applyMarketplaceClosure(
        marketplaceClosureFixture(t, { alphaAuth: { mode: 'none' }, unrelatedAuth: { mode: 'none' } }),
        'marketplace-non-sso-root',
    ).generation;
    assert.equal(resolveAuthContextForRouteKey('alpha', { snapshot: open }).mode, 'none');
    for (const host of ['market.example.test', 'ui-only.example.test', 'mcp-only.example.test']) {
        const routes = edgeApi.edgeHostServiceRoutes(open, host);
        assert.deepEqual([...routes.agentMcpRoutes], host === 'ui-only.example.test' ? [] : ['alpha'], host);
        assert.deepEqual(plain(routes.dependencyHttpRoutes), [], host);
    }
});

function setFixtureStaticAgent(fixture, name) {
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    routing.static.agent = name;
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));
}

const GUEST_BY_DESIGN_MANIFEST = {
    guest: true,
    routerAccess: {
        httpRoutes: [{ path: '/roomLoader.html', access: 'guest', guestScope: 'room:join', guestScopeParam: 'roomId' }],
    },
};

test('a none-mode target joins the SSO Marketplace host only when its route default is authenticated; a guest-by-design agent always joins', (t) => {
    // The static agent is not the host root and is not SSO, so a none-mode
    // target's route default is guest and it must stay off the host.
    const fixture = marketplaceClosureFixture(t, { unrelatedAuth: { mode: 'none' } });
    addFixtureAgent(fixture, 'plain', { auth: { mode: 'none' } });
    addFixtureAgent(fixture, 'guestful', { manifest: GUEST_BY_DESIGN_MANIFEST, auth: { mode: 'guest' } });
    setFixtureStaticAgent(fixture, 'plain');
    const { generation } = applyMarketplaceClosure(fixture, 'marketplace-static-not-root');
    assert.equal(generation.compiled.policy.routeDefaults.unrelated.access, 'guest');
    assert.equal(generation.compiled.policy.routeDefaults.plain.access, 'guest');
    assert.equal(generation.compiled.policy.routeDefaults.guestful.access, 'guest');
    assert.equal(resolveAuthContextForRouteKey('alpha', { snapshot: generation }).mode, 'sso');

    for (const host of ['market.example.test', 'ui-only.example.test']) {
        const routes = edgeApi.edgeHostServiceRoutes(generation, host);
        assert.deepEqual(plain(routes.dependencyHttpRoutes), [
            { path: '/guestful/roomLoader.html', routeKey: 'guestful' },
        ], host);
    }
    // MCP admission is added only with the agent-mcp surface; the base is unchanged.
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(generation, 'market.example.test').agentMcpRoutes], ['alpha', 'guestful']);
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(generation, 'mcp-only.example.test').agentMcpRoutes], ['alpha']);

    // The Router agrees: the none-mode target is not routed on this host, the guest-by-design one is.
    const plan = (method, url) => resolveEdgeRoutePlan({
        req: { method, url, headers: { host: 'market.example.test' } },
        listener: 'public',
    });
    assert.equal(plan('POST', '/unrelated/mcp').routeKey, 'alpha');
    assert.equal(plan('POST', '/plain/mcp').routeKey, 'alpha');
    assert.equal(plan('POST', '/guestful/mcp').routeKey, 'guestful');
    assert.equal(plan('GET', '/guestful/roomLoader.html').routeKey, 'guestful');

    // When the static agent is the SSO root, the same none-mode target is authenticated and joins.
    const sso = marketplaceClosureFixture(t, { unrelatedAuth: { mode: 'none' } });
    addFixtureAgent(sso, 'guestful', { manifest: GUEST_BY_DESIGN_MANIFEST, auth: null });
    const ssoGeneration = applyMarketplaceClosure(sso, 'marketplace-static-is-root').generation;
    assert.equal(ssoGeneration.compiled.policy.routeDefaults.unrelated.access, 'authenticated');
    assert.deepEqual([...edgeApi.edgeHostServiceRoutes(ssoGeneration, 'market.example.test').agentMcpRoutes], ['alpha', 'guestful', 'unrelated']);
});

test('Router plans route an enabled agent on a Marketplace host and leave it with the host root elsewhere', (t) => {
    const fixture = marketplaceClosureFixture(t);
    applyMarketplaceClosure(fixture, 'marketplace-route-plan');
    const plan = (host, method, url) => resolveEdgeRoutePlan({
        req: { method, url, headers: { host } },
        listener: 'public',
    });
    const marketMcp = plan('market.example.test', 'POST', '/unrelated/mcp');
    assert.equal(marketMcp.ok, true);
    assert.equal(marketMcp.routeKey, 'unrelated');
    const marketPage = plan('market.example.test', 'GET', '/unrelated/roomLoader.html');
    assert.equal(marketPage.ok, true);
    assert.equal(marketPage.routeKey, 'unrelated');
    assert.equal(plan('ui-only.example.test', 'GET', '/unrelated/roomLoader.html').routeKey, 'unrelated');

    // Outside the closure the path is not an agent route: it falls through to the host root.
    for (const [method, url] of [['POST', '/unrelated/mcp'], ['GET', '/unrelated/roomLoader.html']]) {
        const mcpOnly = plan('mcp-only.example.test', method, url);
        assert.equal(mcpOnly.routeKey, 'alpha', url);
        assert.equal(mcpOnly.upstreamPath, url, url);
    }
    const absent = plan('market.example.test', 'POST', '/ghost/mcp');
    assert.equal(absent.routeKey === 'ghost', false);
});

test('encoded spellings of Router-owned mounts are rejected before surface or agent selection', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'explorer.example.test': { agent: 'fixtures/alpha', routerSurfaces: ['webchat'] },
                'public.example.test': { agent: 'fixtures/alpha', routerSurfaces: [] },
            },
            cloudflare: { tunnelTokenSecret: 'publication/test-connector' },
        },
    });
    applyEdgeRoutingGeneration({ workspaceRoot: fixture.workspace, reason: 'encoded-router-paths', publicationState: 'ready' });
    const plan = (host, url) => resolveEdgeRoutePlan({ req: { method: 'GET', url, headers: { host } }, listener: 'public' });
    // Literal spelling on a host without workspace-assets is a surface denial.
    assert.equal(plan('public.example.test', '/workspace-files/x').code, 'ROUTE_SURFACE_DENIED');
    for (const host of ['public.example.test', 'explorer.example.test', '127.0.0.1:18080']) {
        for (const url of [
            '/%77orkspace-files/x', '/workspace-files%2Fx', '/%2577orkspace-files/x', '/%6Dcp/', '/%6dcp',
            '/%75pload', '/%62lobs/x', '/%73tatus', '/%6Dcp', '/%77ebchat/stream', '/webchat%2Fstream', '/%61uth/login',
        ]) {
            const result = plan(host, url);
            assert.equal(result.ok, false, `${host} ${url}`);
            assert.equal(result.code, 'NONCANONICAL_ROUTER_PATH', `${host} ${url}`);
            assert.equal(result.status, 400, `${host} ${url}`);
        }
    }
    // Ordinary encoded agent paths and literal Router paths keep their plans.
    assert.equal(plan('public.example.test', '/a%20b.html').kind, 'agent-root');
    assert.equal(plan('explorer.example.test', '/webchat/stream').surface, 'webchat');
    assert.equal(plan('explorer.example.test', '/webchat/a%20b').surface, 'webchat');
});

test('WebChat router mount remains closed without the webchat surface', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'explorer.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: [],
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/test-connector',
            },
        },
    });
    applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'closed-webchat',
        publicationState: 'ready',
    });
    const plan = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/webchat?agent=alpha',
            headers: { host: 'explorer.example.test' },
        },
        listener: 'public',
    });
    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'ROUTE_SURFACE_DENIED');
});

test('WebTTY is a selected, reserved Router surface and never falls through to an agent', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'explorer.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: ['webtty'],
                },
                'closed.example.test': {
                    agent: 'fixtures/beta',
                    routerSurfaces: [],
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/test-connector',
            },
        },
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'selected-root-webtty',
        publicationState: 'ready',
    });
    assert.deepEqual(applied.generation.compiled.surfaces['explorer.example.test'], ['webtty']);

    const local = resolveEdgeRoutePlan({
        req: { method: 'GET', url: '/webtty', headers: { host: '127.0.0.1:18080' } },
        listener: 'public',
    });
    assert.equal(local.ok, true);
    assert.equal(local.kind, 'router-surface');
    assert.equal(local.surface, 'webtty');
    assert.equal(local.hostSelection.kind, 'control');

    const wrongListener = resolveEdgeRoutePlan({
        req: { method: 'GET', url: '/webtty', headers: { host: 'host.containers.internal' } },
        listener: 'managed',
    });
    assert.equal(wrongListener.ok, false);
    assert.equal(wrongListener.status, 404);
    assert.equal(wrongListener.code, 'ROUTE_SURFACE_DENIED');

    for (const pathname of ['/webtty', '/webtty/', '/webtty/assets/xterm.js', '/webtty/sessions/id/stream',
        '/webchat?mode=coding&dir=project&sessionId=native&codingAgent=agent&robot=robot']) {
        const plan = resolveEdgeRoutePlan({
            req: { method: 'GET', url: pathname, headers: { host: 'explorer.example.test' } },
            listener: 'public',
        });
        assert.equal(plan.ok, true, pathname);
        assert.equal(plan.kind, 'router-surface', pathname);
        assert.equal(plan.surface, 'webtty', pathname);

        const closed = resolveEdgeRoutePlan({
            req: { method: 'GET', url: pathname, headers: { host: 'closed.example.test' } },
            listener: 'public',
        });
        assert.equal(closed.ok, false, pathname);
        assert.equal(closed.status, 404, pathname);
        assert.equal(closed.code, 'ROUTE_SURFACE_DENIED', pathname);
    }

    const agentShadow = resolveEdgeRoutePlan({
        req: {
            method: 'GET',
            url: '/webtty?agent=beta',
            headers: { host: 'closed.example.test' },
        },
        listener: 'public',
    });
    assert.equal(agentShadow.ok, false);
    assert.equal(agentShadow.status, 404);
    assert.equal(agentShadow.code, 'ROUTE_SURFACE_DENIED');

    const captured = resolveEdgeRoutePlan({
        req: { method: 'GET', url: '/webtty', headers: { host: 'explorer.example.test' } },
        listener: 'public',
    });
    assert.equal(captured.lease.commit(), true);
    applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'replace-webtty-activation',
        publicationState: 'ready',
    });
    assert.equal(captured.lease.commit(), false);
});

test('legacy duplicate route and host-network authority is rejected', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {},
            security: {
                hostNetworkAllowedInstances: ['fixtures/alpha'],
                privateRouteConsumers: {},
            },
        },
    });
    assert.throws(() => prepareEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'reject-duplicate-authority',
    }), /unsupported field 'security'/);
});

test('legacy manifest service inventory is rejected instead of silently retained', (t) => {
    const fixture = createFixture(t, {
        alphaManifest: {
            httpServices: [{
                slug: 'legacy',
                port: 7000,
            }],
        },
    });
    assert.throws(
        () => applyEdgeRoutingGeneration({
            workspaceRoot: fixture.workspace,
            reason: 'legacy-service-rejection',
        }),
        /httpServices is unsupported.*agent-port convention/i,
    );
});

test('manifest SSO keeps compiled routes authenticated despite saved guest or disabled mode', (t) => {
    const fixture = createFixture(t, { alphaManifest: { ploinky: 'sso enable' } });
    const agentsPath = path.join(fixture.ploinkyDir, 'agents.json');
    const agents = JSON.parse(fs.readFileSync(agentsPath, 'utf8'));
    for (const mode of ['guest', 'none']) {
        agents['alpha-container'].auth = { mode };
        agents['beta-container'].auth = { mode: 'none' };
        fs.writeFileSync(agentsPath, JSON.stringify(agents));
        applyEdgeRoutingGeneration({ workspaceRoot: fixture.workspace, reason: 'manifest-sso' });
        const active = loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace });
        assert.equal(active.generation.compiled.policy.routeDefaults.alpha.access, 'authenticated');
        assert.equal(active.generation.compiled.policy.routeDefaults.beta.access, 'authenticated');
    }
});

test('retired local role compatibility is rejected during edge compilation', (t) => {
    const fixture = createFixture(t, { alphaManifest: { routerAccess: { localAuthRoles: ['admin'] } } });
    assert.throws(() => applyEdgeRoutingGeneration({ workspaceRoot: fixture.workspace, reason: 'retired-role-mapping' }),
        /localAuthRoles is unsupported/);
});

test('invalid manifest capability requirements fail edge compilation', (t) => {
    const fixture = createFixture(t, {
        alphaManifest: {
            routerAccess: {
                requiredCapability: 'invalid capability',
                httpRoutes: [{
                    path: '/base-agent-additional-server/alpha/7000/*',
                    access: 'authenticated',
                }],
            },
        },
    });
    assert.throws(
        () => applyEdgeRoutingGeneration({ workspaceRoot: fixture.workspace, reason: 'invalid-capability' }),
        /requiredCapability must be a non-empty capability identifier/i,
    );
});

test('browser entry declarations are validated before publishing a generation', (t) => {
    const entryPath = '/base-agent-additional-server/alpha/7000/';
    const valid = createFixture(t, { alphaManifest: { routerAccess: {
        entryPath, httpRoutes: [{ path: entryPath, access: 'public' }],
    } } });
    assert.doesNotThrow(() => applyEdgeRoutingGeneration({ workspaceRoot: valid.workspace, reason: 'browser-entry' }));
    for (const invalid of ['https://outside.example/', '/base-agent-additional-server/beta/7000/', entryPath + 'missing/']) {
        const fixture = createFixture(t, { alphaManifest: { routerAccess: {
            entryPath: invalid, httpRoutes: [{ path: entryPath, access: 'public' }],
        } } });
        assert.throws(() => applyEdgeRoutingGeneration({ workspaceRoot: fixture.workspace, reason: 'invalid-browser-entry' }), /entryPath/);
    }
});

test('durable preparation remains inactive until its exact lease commits', (t) => {
    const fixture = createFixture(t);
    const prepared = prepareEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'runtime-preparation',
    });
    assert.equal(prepared.selector.state, 'inactive');
    assert.throws(
        () => loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }),
        { code: 'EDGE_GENERATION_INACTIVE' },
    );
    const committed = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'runtime-commit',
        preparationLease: prepared.preparationLease,
    });
    assert.equal(committed.selector.state, 'active');
    assert.equal(committed.selector.generation, prepared.selector.generation);
});

test('prepared runtime identity returns the immutable staged registry record', (t) => {
    const fixture = createFixture(t);
    const prepared = prepareEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'runtime-record-preparation',
    });
    const staged = assertPreparedRuntimeIdentity(prepared.preparationLease, {
        workspaceRoot: fixture.workspace,
        containerName: 'alpha-container',
        instanceId: 'alpha-instance',
        enableGeneration: 'alpha-enable-generation',
    });
    assert.deepEqual(staged, prepared.generation.agents['alpha-container']);

    const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
    const live = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    live['alpha-container'].containerId = 'same-tuple-runtime-only-drift';
    fs.writeFileSync(agentsFile, JSON.stringify(live, null, 2));

    assert.deepEqual(assertPreparedRuntimeIdentity(prepared.preparationLease, {
        workspaceRoot: fixture.workspace,
        containerName: 'alpha-container',
        instanceId: 'alpha-instance',
        enableGeneration: 'alpha-enable-generation',
    }), staged);
    abortEdgeRoutingPreparation(prepared.preparationLease, { workspaceRoot: fixture.workspace });
});

test('active Router attestation binds the exact unchanged runtime owner without preparing a generation', (t) => {
    const fixture = createFixture(t);
    const active = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'active-attestation-owner',
    });
    const owner = {
        containerName: 'alpha-container',
        principal: 'agent:fixtures/alpha',
        instanceId: 'alpha-instance',
        enableGeneration: 'alpha-enable-generation',
    };
    const lease = createRouterAttestationGenerationLease({
        workspaceRoot: fixture.workspace,
        expectedOwner: owner,
    });
    assert.equal(lease.id, active.selector.generation);
    assert.deepEqual(lease.owner, owner);
    assert.equal(lease.commit(), true);
    assert.equal(lease.checkpoint('pre-credentials'), true);
    assert.equal(lease.checkpoint('pre-runtime'), true);
    assert.equal(lease.checkpoint('post-inspection'), true);
    assert.equal(lease.complete, true);
    assert.equal(loadActiveEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
    }).selector.generation, active.selector.generation);

    assert.throws(() => createRouterAttestationGenerationLease({
        workspaceRoot: fixture.workspace,
        expectedOwner: { ...owner, instanceId: 'unrelated-instance' },
    }), { code: 'EDGE_GENERATION_STALE' });
});

test('prepared Router attestation remains inactive and binds exact lease, owner, sources, and checkpoint order', (t) => {
    const fixture = createFixture(t);
    const prepared = prepareEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'prepared-attestation',
    });
    const owner = {
        containerName: 'alpha-container',
        principal: 'agent:fixtures/alpha',
        instanceId: 'alpha-instance',
        enableGeneration: 'alpha-enable-generation',
    };
    const lease = createRouterAttestationGenerationLease({
        workspaceRoot: fixture.workspace,
        preparationLease: prepared.preparationLease,
        expectedOwner: owner,
    });
    assert.equal(lease.id, prepared.selector.generation);
    assert.deepEqual(lease.owner, owner);
    assert.throws(
        () => loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }),
        { code: 'EDGE_GENERATION_INACTIVE' },
    );
    assert.throws(() => lease.checkpoint('pre-credentials'), { code: 'EDGE_GENERATION_CHECKPOINT_INVALID' });
    assert.equal(lease.commit(), true);
    assert.equal(lease.checkpoint('pre-credentials'), true);
    assert.equal(lease.checkpoint('pre-runtime'), true);
    assert.equal(lease.checkpoint('post-inspection'), true);
    assert.equal(lease.complete, true);
    assert.throws(
        () => loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }),
        { code: 'EDGE_GENERATION_INACTIVE' },
    );
});

test('additive Router attestation checkpoints use the immutable candidate bytes', (t) => {
    const fixture = createFixture(t);
    const predecessor = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'additive-attestation-predecessor',
    });
    const candidateRouting = structuredClone(predecessor.generation.routing);
    candidateRouting.routes.alpha.hostPort = 45103;
    let prepared;
    withEdgeGenerationApplyLock((applyLockCapability) => {
        prepared = prepareAdditiveEdgeRoutingGeneration({
            workspaceRoot: fixture.workspace,
            routing: candidateRouting,
            agents: predecessor.generation.agents,
            applyLockCapability,
            reason: 'additive-attestation-candidate',
        });
    }, { workspaceRoot: fixture.workspace });

    const lease = createRouterAttestationGenerationLease({
        workspaceRoot: fixture.workspace,
        preparationLease: prepared.preparationLease,
        expectedOwner: {
            containerName: 'alpha-container',
            principal: 'agent:fixtures/alpha',
            instanceId: 'alpha-instance',
            enableGeneration: 'alpha-enable-generation',
        },
    });
    assert.equal(lease.id, prepared.generation.generation);
    assert.equal(lease.commit(), true);
    assert.equal(lease.checkpoint('pre-credentials'), true);
    assert.equal(lease.checkpoint('pre-runtime'), true);
    assert.equal(lease.checkpoint('post-inspection'), true);
    assert.equal(lease.complete, true);
    assert.equal(loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).selector.generation,
        predecessor.selector.generation);
    abortEdgeRoutingPreparation(prepared.preparationLease, { workspaceRoot: fixture.workspace });
});

test('registered authority observation accepts only the exact additive preparation candidate', (t) => {
    const fixture = createFixture(t);
    const predecessor = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'additive-observation-predecessor',
    });
    const candidateRouting = structuredClone(predecessor.generation.routing);
    candidateRouting.routes.alpha.hostPort = 45104;
    let prepared;
    withEdgeGenerationApplyLock((applyLockCapability) => {
        prepared = prepareAdditiveEdgeRoutingGeneration({
            workspaceRoot: fixture.workspace,
            routing: candidateRouting,
            agents: predecessor.generation.agents,
            applyLockCapability,
            reason: 'additive-observation-candidate',
        });
    }, { workspaceRoot: fixture.workspace });

    const generation = prepared.generation.generation;
    const ordinary = resolveEdgeRoutePlan({
        req: { headers: { host: '127.0.0.1:18080' }, url: '/health' },
        listener: 'public',
    });
    assert.equal(ordinary.lease?.id, predecessor.selector.generation);

    const observed = resolveEdgeRoutePlan({
        req: { headers: { host: '127.0.0.1:18080' }, url: '/health' },
        listener: 'public',
        authorityObservationGeneration: generation,
    });
    assert.equal(observed.status, 404);
    assert.equal(observed.code, 'ROUTE_NOT_FOUND');
    assert.equal(observed.hostSelection?.kind, 'control');
    assert.equal(observed.lease?.id, generation);
    assert.equal(observed.lease?.commit(), true);
    assert.equal(
        loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }).selector.generation,
        predecessor.selector.generation,
    );

    abortEdgeRoutingPreparation(prepared.preparationLease, { workspaceRoot: fixture.workspace });
    assert.equal(observed.lease?.commit(), false);
    assert.throws(() => captureEdgeRoutingObservationLease({
        workspaceRoot: fixture.workspace,
        expectedGeneration: generation,
    }), { code: 'EDGE_GENERATION_RACE' });
});

test('later startup waves retain the prepared attestation across runtime-only locator updates', (t) => {
    const fixture = createFixture(t);
    const prepared = prepareEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'prepared-attestation-runtime-locators',
    });
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    routing.routes.beta.hostPort = 43999;
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));
    const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
    const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    agents['beta-container'].runtime = 'podman';
    agents['beta-container'].containerId = 'beta-runtime-id';
    fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));

    const lease = createRouterAttestationGenerationLease({
        workspaceRoot: fixture.workspace,
        preparationLease: prepared.preparationLease,
        expectedOwner: {
            containerName: 'alpha-container',
            principal: 'agent:fixtures/alpha',
            instanceId: 'alpha-instance',
            enableGeneration: 'alpha-enable-generation',
        },
    });
    assert.equal(lease.id, prepared.selector.generation);
    assert.equal(lease.commit(), true);
    assert.equal(lease.checkpoint('pre-credentials'), true);
    assert.equal(lease.checkpoint('pre-runtime'), true);
    assert.equal(lease.checkpoint('post-inspection'), true);
    assert.equal(lease.complete, true);
});

test('a registered authority observation classifies only its exact selected inactive generation', (t) => {
    const fixture = createFixture(t);
    const prepared = prepareEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'prepared-observation',
    });
    const generation = prepared.selector.generation;
    const lease = captureEdgeRoutingObservationLease({
        workspaceRoot: fixture.workspace,
        expectedGeneration: generation,
    });
    assert.equal(lease.id, generation);
    assert.equal(lease.commit(), true);

    const ordinary = resolveEdgeRoutePlan({
        req: { headers: { host: '127.0.0.1:18080' }, url: '/health' },
        listener: 'public',
    });
    assert.equal(ordinary.status, 503);
    assert.equal(ordinary.code, 'EDGE_GENERATION_INACTIVE');

    const observed = resolveEdgeRoutePlan({
        req: { headers: { host: '127.0.0.1:18080' }, url: '/health' },
        listener: 'public',
        authorityObservationGeneration: generation,
    });
    assert.equal(observed.status, 404);
    assert.equal(observed.code, 'ROUTE_NOT_FOUND');
    assert.equal(observed.hostSelection?.kind, 'control');
    assert.equal(observed.lease?.id, generation);
    assert.equal(observed.lease?.commit(), true);

    assert.throws(() => captureEdgeRoutingObservationLease({
        workspaceRoot: fixture.workspace,
        expectedGeneration: `sha256:${'f'.repeat(64)}`,
    }), { code: 'EDGE_GENERATION_RACE' });
});

test('prepared Router attestation fails closed when lifecycle sources change between checkpoints', (t) => {
    const fixture = createFixture(t);
    const prepared = prepareEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'prepared-attestation-race',
    });
    const lease = createRouterAttestationGenerationLease({
        workspaceRoot: fixture.workspace,
        preparationLease: prepared.preparationLease,
        expectedOwner: {
            containerName: 'alpha-container',
            principal: 'agent:fixtures/alpha',
            instanceId: 'alpha-instance',
            enableGeneration: 'alpha-enable-generation',
        },
    });
    assert.equal(lease.commit(), true);
    const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
    const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    agents['alpha-container'].enableGeneration = 'competing-generation';
    fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));
    assert.throws(() => lease.checkpoint('pre-credentials'), { code: 'EDGE_GENERATION_RACE' });
    assert.equal(lease.complete, false);
    assert.throws(
        () => loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }),
        { code: 'EDGE_GENERATION_INACTIVE' },
    );
});

test('a generation missing a derived compiled field is rejected as corrupt, not loaded', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'explorer.example.test': {
                    agent: 'fixtures/alpha',
                    routerSurfaces: [],
                },
            },
        },
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'derived-field-baseline',
    });
    const generationFile = path.join(
        fixture.edgeDir,
        'generations',
        `${applied.selector.generation.replace(/^sha256:/, '')}.json`,
    );
    const original = fs.readFileSync(generationFile, 'utf8');
    const omissions = [
        (compiled) => { delete compiled.dependencyHttpRoutes; },
        (compiled) => { delete compiled.security.workspaceLogConsumers; },
    ];
    for (const omit of omissions) {
        const document = JSON.parse(original);
        omit(document.compiled);
        // A self-consistent digest proves the omission itself is rejected.
        document.compiledDigest = compiledDigest(document.compiled);
        fs.writeFileSync(generationFile, JSON.stringify(document, null, 2));
        assert.throws(
            () => loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace }),
            { code: 'EDGE_GENERATION_CORRUPT' },
        );
    }
    fs.writeFileSync(generationFile, original);
    const restored = loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace });
    assert.equal(Object.hasOwn(restored.generation.compiled, 'dependencyHttpRoutes'), true);
    assert.deepEqual(restored.generation.compiled.security.workspaceLogConsumers, []);
});

test('live source drift is rejected without inactivating the selected generation', (t) => {
    const fixture = createFixture(t);
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'source-drift-baseline',
    });
    fs.writeFileSync(path.join(fixture.alphaDir, 'manifest.json'), JSON.stringify({
        routerAccess: { httpRoutes: [] },
    }, null, 2));

    assert.throws(
        () => assertActiveEdgeRoutingSourcesCurrent({ workspaceRoot: fixture.workspace }),
        { code: 'EDGE_GENERATION_SOURCE_CHANGED' },
    );
    const stillActive = loadActiveEdgeRoutingGeneration({ workspaceRoot: fixture.workspace });
    assert.equal(stillActive.selector.generation, applied.selector.generation);
    assert.equal(stillActive.selector.activationId, applied.selector.activationId);
});

test('runtime locator mutation remains bound to the launch generation lifecycle', (t) => {
    const fixture = createFixture(t);
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'runtime-locator-baseline',
    });
    const routingFile = path.join(fixture.ploinkyDir, 'routing.json');
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    routing.routes.alpha.hostPort = 43199;
    fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));
    const agentsFile = path.join(fixture.ploinkyDir, 'agents.json');
    const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    agents['alpha-container'].containerId = 'runtime-alpha';
    fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));

    const candidate = captureEdgeRoutingLifecycleMutationGeneration(applied, {
        workspaceRoot: fixture.workspace,
    });
    assert.match(candidate, /^sha256:[a-f0-9]{64}$/);

    fs.writeFileSync(path.join(fixture.alphaDir, 'manifest.json'), JSON.stringify({
        routerAccess: { httpRoutes: [] },
    }, null, 2));
    assert.throws(
        () => captureEdgeRoutingLifecycleMutationGeneration(applied, {
            workspaceRoot: fixture.workspace,
        }),
        { code: 'EDGE_GENERATION_SOURCE_CHANGED' },
    );
});

test('connector-only desired state compiles as Cloudflare reconciling and preserves exact hosts', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'office.example.test': {
                    agent: 'fixtures/alpha',
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/cloudflare-connector',
            },
        },
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'connector-only-generation',
    });
    assert.deepEqual(applied.generation.compiled.publication, {
        mode: 'cloudflare',
        management: 'connector-only',
        defaultState: 'reconciling',
        complete: true,
    });
    assert.equal(applied.selector.publicationState, 'reconciling');
    assert.equal(applied.topology.state, 'reconciling');
    assert.deepEqual(Object.keys(applied.generation.compiled.hosts), ['office.example.test']);
});

test('complete API-managed desired state with no hosts compiles as an explicit teardown', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {},
            cloudflare: {
                accountId: 'account_123',
                zoneId: 'zone_123',
                tunnelId: 'tunnel_123',
                tunnelTokenSecret: 'publication/cloudflare-connector',
                apiTokenSecret: 'publication/cloudflare-api',
            },
        },
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'api-managed-teardown-generation',
    });
    assert.deepEqual(applied.generation.compiled.publication, {
        mode: 'cloudflare',
        management: 'api-managed',
        defaultState: 'reconciling',
        complete: true,
    });
    assert.equal(applied.selector.publicationState, 'reconciling');
    assert.equal(applied.topology.state, 'reconciling');
    assert.deepEqual(applied.generation.compiled.hosts, {});
});

test('Ploinky-managed tunnel desired state compiles without a connector-token handle', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'office.example.test': {
                    agent: 'fixtures/alpha',
                },
            },
            cloudflare: {
                accountId: 'account_123',
                zoneId: 'zone_123',
                tunnelName: 'explorer-qa',
                apiTokenSecret: 'publication/cloudflare-api',
                deleteTunnelOnTeardown: true,
            },
        },
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'managed-tunnel-generation',
    });
    assert.deepEqual(applied.generation.compiled.publication, {
        mode: 'cloudflare',
        management: 'api-managed',
        defaultState: 'reconciling',
        complete: true,
    });
    assert.equal(applied.selector.publicationState, 'reconciling');
    assert.deepEqual(applied.generation.desired.cloudflare, {
        accountId: 'account_123',
        zoneId: 'zone_123',
        tunnelName: 'explorer-qa',
        apiTokenSecret: 'publication/cloudflare-api',
        deleteTunnelOnTeardown: true,
    });
});

test('Ploinky-managed tunnel with no hosts compiles as an explicit teardown', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {},
            cloudflare: {
                accountId: 'account_123',
                zoneId: 'zone_123',
                tunnelName: 'explorer-qa',
                apiTokenSecret: 'publication/cloudflare-api',
                deleteTunnelOnTeardown: true,
            },
        },
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'managed-tunnel-teardown-generation',
    });
    assert.deepEqual(applied.generation.compiled.publication, {
        mode: 'cloudflare',
        management: 'api-managed',
        defaultState: 'reconciling',
        complete: true,
    });
    assert.deepEqual(applied.generation.compiled.hosts, {});
});

test('partial connector/API desired state remains in fail-closed error publication', (t) => {
    const fixture = createFixture(t, {
        desired: {
            hosts: {
                'office.example.test': {
                    agent: 'fixtures/alpha',
                },
            },
            cloudflare: {
                tunnelTokenSecret: 'publication/cloudflare-connector',
                accountId: 'account_123',
            },
        },
    });
    const applied = applyEdgeRoutingGeneration({
        workspaceRoot: fixture.workspace,
        reason: 'partial-cloudflare-generation',
    });
    assert.deepEqual(applied.generation.compiled.publication, {
        mode: 'error',
        management: null,
        defaultState: 'error',
        complete: false,
    });
    assert.equal(applied.selector.publicationState, 'error');
    assert.equal(applied.topology.state, 'error');
});

for (const mode of ['replacement', 'additive']) {
    test(`quiescent Box recovery retires abandoned ${mode} preparation and permits a fresh start`, (t) => {
        const fixture = createFixture(t);
        const options = { workspaceRoot: fixture.workspace };
        applyEdgeRoutingGeneration({ ...options, reason: 'prior-deployment' });
        const prepared = mode === 'additive'
            ? withEdgeGenerationApplyLock(applyLockCapability => prepareAdditiveEdgeRoutingGeneration({
                ...options, applyLockCapability, reason: 'interrupted-addition',
            }), options)
            : prepareEdgeRoutingGeneration({ ...options, reason: 'interrupted-replacement' });
        // Stopping the old graph inactivates routing but leaves the durable
        // preparation behind when its owning process disappears with the Box.
        inactivateEdgeRoutingGeneration('cli-workspace-stop', options);
        assert.throws(() => applyEdgeRoutingGeneration(options), error => (
            error.code === 'EDGE_PREPARATION_BUSY'
            && error.message.includes('edge lifecycle preparation is outstanding; unrelated apply is denied')
        ));
        const retainedPaths = [prepared.paths.activeSelectorFile, prepared.paths.routingFile,
            prepared.paths.agentsFile, prepared.paths.desiredFile];
        const retained = retainedPaths.map(file => fs.readFileSync(file));
        const identity = buildWorkspaceIdentity(fixture.workspace, { markerFound: true });
        const lock = { assertHeld(instance) { assert.equal(instance, identity.instance); } };
        retireQuiescentBoxEdgePreparation({ identity, lock });
        assert.equal(fs.existsSync(prepared.paths.preparationLeaseFile), false);
        retainedPaths.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), retained[index]));
        // Cleanup grants no routing authority. Startup must prepare and commit
        // a fresh lease; the old capability must remain unusable.
        assert.throws(() => loadActiveEdgeRoutingGeneration(options), { code: 'EDGE_GENERATION_INACTIVE' });
        const fresh = prepareEdgeRoutingGeneration({ ...options, reason: 'restored-start' });
        assert.notEqual(fresh.preparationLease.transactionId, prepared.preparationLease.transactionId);
        assert.throws(() => applyEdgeRoutingGeneration({ ...options,
            preparationLease: prepared.preparationLease }), { code: 'EDGE_PREPARATION_BUSY' });
        const committed = applyEdgeRoutingGeneration({ ...options, preparationLease: fresh.preparationLease });
        assert.equal(committed.selector.state, 'active');
    });
}
