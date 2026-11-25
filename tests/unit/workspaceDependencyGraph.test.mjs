import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const originalCwd = process.cwd();
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-graph-'));

function writeManifest(repoName, agentName, manifest) {
    const agentDir = path.join(tempDir, '.ploinky', 'repos', repoName, agentName);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
        path.join(agentDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2)
    );
}

function writeEnabledRepos(repoNames = []) {
    const file = path.join(tempDir, '.ploinky', 'enabled_repos.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(repoNames, null, 2));
}

function clearEnabledRepos() {
    fs.rmSync(path.join(tempDir, '.ploinky', 'enabled_repos.json'), { force: true });
}

function writePersistedRouterPort(port = 8080) {
    const file = path.join(tempDir, '.ploinky', 'routing.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ port, routes: {} }, null, 2));
}

process.chdir(tempDir);

const moduleSuffix = `?test=${Date.now()}`;
const graphModuleUrl = new URL('../../cli/utils/workspaceDependencyGraph.js', import.meta.url);
const graphModule = await import(`${graphModuleUrl.href}${moduleSuffix}`);
const bootstrapModuleUrl = new URL('../../cli/utils/runtime/bootstrapManifest.js', import.meta.url);
const bootstrapModule = await import(`${bootstrapModuleUrl.href}${moduleSuffix}`);
const {
    classifyDependencyGraphWaitMode,
    createGraphNodeId,
    parseManifestDependencyRef,
    resolveEnabledAgentRegistryRecord,
    resolveWorkspaceDependencyGraph,
    topologicallyGroupDependencyGraph
} = graphModule;
const { applyManifestDirectives, parseEnableDirective } = bootstrapModule;
const { computeEnvHash } = await import('../../cli/sandbox/docker/common.js');
const {
    buildManagedControlEnv,
    buildRuntimeNetworkPlan,
    buildRuntimeRouterEnv,
} = await import('../../cli/sandbox/docker/agentServiceManager.js');
const { resolveManifestRuntimeProfile } = await import('../../cli/utils/runtime/profileService.js');
const workspaceUtilModuleUrl = new URL('../../cli/commands/workspaceUtil.js', import.meta.url);
const {
    assertStaticPreinstallSucceeded,
    admitWorkspaceGraphRuntimeCapabilities,
    assertWorkspaceGraphAdmissionsCurrent,
    buildBlockingReadinessEntryFromNode,
    buildNoWaitLaunchSchedule,
    bindNoWaitLaunchScheduleIdentity,
    computeRetainedManagedEnvHash,
    deduplicateAgentRegistry,
    ensureGraphNodesEnabled,
    isRegistryRuntimeRunning,
    removeGraphContainerForRecreate,
    reprepareGraphAfterStartupProviders,
    reinstallAgent,
    resolveStaticRouterContainerName,
    resolveGraphNodeExecutionRecord,
    resolveRetainedGraphNodeExecutionRecord,
    resolveManifestRouterEndpoint,
    startWorkspace,
    runStaticAgentPreinstall,
    waitForReadinessEntries,
    writeNoWaitSpawnFailure,
} = await import(`${workspaceUtilModuleUrl.href}${moduleSuffix}`);
const noWaitWorkerModuleUrl = new URL('../../cli/commands/noWaitWorker.js', import.meta.url);
const {
    waitForNoWaitStatusBarrier,
    waitForRunScopedStatus,
} = await import(`${noWaitWorkerModuleUrl.href}${moduleSuffix}`);

test.after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
});

test('parseManifestDependencyRef strips mode and alias syntax down to the agent reference', () => {
    assert.equal(parseManifestDependencyRef('gitAgent global'), 'gitAgent');
    assert.equal(parseManifestDependencyRef('basic/keycloak as auth'), 'basic/keycloak');
    assert.equal(parseManifestDependencyRef('repo/agent:dev'), 'repo/agent');
});

const SCHEDULE_RUN_ID = '12345678-1234-4234-8234-123456789abc';
const SCHEDULE_RUN_STARTED_AT_MS = 1_700_000_000_000;

test('no-wait scheduling preserves concurrent waves, direct dependencies, and run-scoped barriers', () => {
    const runId = SCHEDULE_RUN_ID;
    const runStartedAtMs = SCHEDULE_RUN_STARTED_AT_MS;
    const runningDir = path.join(tempDir, '.ploinky', 'schedule-running');
    const entry = (id, registryName, dependencies = []) => ({
        registryName,
        node: { id, dependencies: new Set(dependencies) },
    });
    const schedule = buildNoWaitLaunchSchedule([
        [entry('demo/a', 'container-a'), entry('demo/b', 'container-b')],
        [entry('demo/c', 'container-c', ['demo/a']), entry('demo/d', 'container-d')],
        [entry('demo/e', 'container-e', ['demo/a'])],
    ], { runId, runStartedAtMs, runningDir });

    assert.equal(schedule.length, 3);
    assert.deepEqual(schedule[0].map(({ waitForStatuses }) => waitForStatuses), [[], []],
        'same-wave workers must not serialize behind one another');
    assert.deepEqual(
        schedule[1][0].waitForStatuses.map(({ nodeId, waveIndex, directDependency }) => (
            [nodeId, waveIndex, directDependency]
        )),
        [['demo/a', 0, true]],
        'a worker waits for its own dependency and nothing else in that wave',
    );
    assert.deepEqual(
        schedule[1][1].waitForStatuses,
        [],
        'an independent worker must not be gated behind unrelated prior-wave peers',
    );
    assert.deepEqual(
        schedule[2][0].waitForStatuses.map(({ nodeId, waveIndex, directDependency }) => (
            [nodeId, waveIndex, directDependency]
        )),
        [['demo/a', 0, true]],
        'a direct dependency from an older wave remains an explicit failure barrier',
    );
    for (const [waveIndex, wave] of schedule.entries()) {
        for (const scheduled of wave) {
            assert.match(scheduled.statusFile, new RegExp(`${scheduled.registryName}\\.${runId}\\.json$`));
            assert.equal(scheduled.runId, runId);
            assert.equal(scheduled.runStartedAtMs, runStartedAtMs);
            assert.equal(scheduled.waveIndex, waveIndex);
            for (const reference of scheduled.waitForStatuses) {
                assert.ok(
                    reference.waveIndex < waveIndex,
                    'a barrier may only reference a strictly earlier wave',
                );
                assert.equal(reference.runId, runId);
            }
        }
    }
});

test('no-wait scheduling rejects non-exact coordination identities', () => {
    const node = { id: 'demo/a', dependencies: new Set() };
    const runStartedAtMs = SCHEDULE_RUN_STARTED_AT_MS;
    assert.throws(
        () => buildNoWaitLaunchSchedule([[{ node, registryName: '../escape' }]], {
            runId: SCHEDULE_RUN_ID,
            runStartedAtMs,
            runningDir: tempDir,
        }),
        /exact container name and run id/,
    );
    assert.throws(
        () => buildNoWaitLaunchSchedule([[{ node, registryName: 'container-a' }]], {
            runId: 'stale-run',
            runStartedAtMs,
            runningDir: tempDir,
        }),
        /exact container name and run id/,
    );
    assert.throws(
        () => buildNoWaitLaunchSchedule([[
            { node, registryName: 'container-a' },
            { node: { id: 'demo/b', dependencies: new Set() }, registryName: 'container-a' },
        ]], {
            runId: SCHEDULE_RUN_ID,
            runStartedAtMs,
            runningDir: tempDir,
        }),
        /to one status file/,
    );
    for (const invalidRunStart of [undefined, -1, 1.5, Number.NaN, '2026-08-07']) {
        assert.throws(
            () => buildNoWaitLaunchSchedule([[{ node, registryName: 'container-a' }]], {
                runId: SCHEDULE_RUN_ID,
                runStartedAtMs: invalidRunStart,
                runningDir: tempDir,
            }),
            /non-negative epoch millisecond integer/,
            `a run start of '${invalidRunStart}' must be rejected`,
        );
    }
});

test('no-wait scheduling binds one complete immutable staged registry identity', () => {
    const runningDir = path.join(tempDir, '.ploinky', 'binding-running');
    const node = {
        id: 'demo/worker#alias:blue',
        dependencies: new Set(),
        repoName: 'demo',
        shortAgentName: 'worker',
        alias: 'blue',
    };
    const schedule = buildNoWaitLaunchSchedule([[
        { node, registryName: 'binding-container' },
    ]], {
        runId: SCHEDULE_RUN_ID,
        runStartedAtMs: SCHEDULE_RUN_STARTED_AT_MS,
        runningDir,
    });
    const record = {
        type: 'agent',
        instanceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        enableGeneration: 'ffffffff-1111-4222-8333-444444444444',
        repoName: 'demo',
        agentName: 'worker',
        alias: 'blue',
    };
    const [[bound]] = bindNoWaitLaunchScheduleIdentity(
        schedule,
        { 'binding-container': record },
        { runningDir },
    );
    assert.deepEqual(bound.identity, {
        containerName: 'binding-container',
        instanceId: record.instanceId,
        enableGeneration: record.enableGeneration,
        repoName: 'demo',
        shortAgent: 'worker',
        alias: 'blue',
        routeKey: 'blue',
        runId: SCHEDULE_RUN_ID,
        runStartedAtMs: SCHEDULE_RUN_STARTED_AT_MS,
        waveIndex: 0,
        statusFile: `binding-container.${SCHEDULE_RUN_ID}.json`,
    });

    for (const mutation of [
        { instanceId: '' },
        { enableGeneration: record.instanceId },
        { repoName: 'other' },
        { agentName: 'other' },
        { alias: 'other' },
    ]) {
        assert.throws(
            () => bindNoWaitLaunchScheduleIdentity(
                schedule,
                { 'binding-container': { ...record, ...mutation } },
                { runningDir },
            ),
            /cannot bind|canonical identity|must be distinct/,
            JSON.stringify(mutation),
        );
    }
});

test('a no-wait spawn failure is a valid terminal member of a wave barrier', async (t) => {
    // process.cwd() is the canonical real path on macOS (`/private/var/...`),
    // matching the production RUNNING_DIR captured after chdir.
    const runningDir = path.join(process.cwd(), '.ploinky', 'running');
    fs.mkdirSync(runningDir, { recursive: true, mode: 0o700 });
    const runId = SCHEDULE_RUN_ID;
    const runStartedAtMs = Date.now();
    const node = {
        id: 'demo/spawn-failure',
        dependencies: new Set(),
        shortAgentName: 'spawnFailure',
        repoName: 'demo',
        alias: '',
    };
    const [[scheduled]] = bindNoWaitLaunchScheduleIdentity(buildNoWaitLaunchSchedule([[{
        registryName: 'spawn-failure-container',
        node,
    }]], { runId, runStartedAtMs, runningDir }), {
        'spawn-failure-container': {
            type: 'agent',
            instanceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            enableGeneration: 'ffffffff-1111-4222-8333-444444444444',
            repoName: 'demo',
            agentName: 'spawnFailure',
        },
    }, { runningDir });

    writeNoWaitSpawnFailure(
        scheduled,
        new Error('spawn refused Authorization: Bearer spawn-secret\ntoken=other-secret'),
    );

    // A dependent must reach a deterministic decision from the spawn failure
    // alone, through the real poller against the real published files.
    const barrier = [{
        path: scheduled.statusFile,
        runId,
        waveIndex: 0,
        directDependency: true,
    }];
    assert.deepEqual(
        await waitForRunScopedStatus(barrier[0], {
            runningDir,
            expectedRunId: runId,
            runStartedAtMs,
        }),
        { state: 'failed' },
    );
    await assert.rejects(
        () => waitForNoWaitStatusBarrier(barrier, {
            runId, runStartedAtMs, waveIndex: 1, runningDir,
        }),
        (error) => error?.code === 'PLOINKY_NO_WAIT_DIRECT_DEPENDENCY_FAILED',
    );

    const canonical = JSON.parse(fs.readFileSync(
        path.join(runningDir, 'no-wait', 'spawn-failure-container.json'),
        'utf8',
    ));
    assert.equal(canonical.runStartedAtMs, runStartedAtMs);
    assert.equal(canonical.waveIndex, 0);
    assert.match(canonical.error.message, /spawn refused/);
    assert.equal(canonical.error.message.includes('spawn-secret'), false);
    assert.equal(canonical.error.message.includes('other-secret'), false);
    assert.ok(canonical.error.message.length <= 4_000);
    assert.equal(canonical.sequencePhase, 'active');
    assert.deepEqual(
        Object.fromEntries(Object.keys(scheduled.identity).map((field) => [field, canonical[field]])),
        scheduled.identity,
    );
});

test('workspace graph admission retains exact manifest bytes for under-lock revalidation', () => {
    writeManifest('demo', 'admitted', { container: 'node:20-alpine' });
    const manifestPath = path.join(tempDir, '.ploinky', 'repos', 'demo', 'admitted', 'manifest.json');
    const graph = {
        nodes: new Map([['demo/admitted', {
            id: 'demo/admitted',
            repoName: 'demo',
            shortAgentName: 'admitted',
            agentPath: path.dirname(manifestPath),
            manifestPath,
            manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
        }]]),
    };
    const admissions = admitWorkspaceGraphRuntimeCapabilities(graph);
    assert.doesNotThrow(() => assertWorkspaceGraphAdmissionsCurrent(admissions));
    fs.appendFileSync(manifestPath, '\n');
    assert.throws(
        () => assertWorkspaceGraphAdmissionsCurrent(admissions),
        { code: 'PLOINKY_RUNTIME_INPUT_CHANGED' },
    );
});

test('resolveEnabledAgentRegistryRecord matches core direct, alias, canonical, and ambiguity semantics', () => {
    const registry = {
        _config: { static: { agent: 'demo/shared' } },
        blue_container: {
            type: 'agent', repoName: 'demo', agentName: 'shared', alias: 'blue', profile: 'dev',
        },
        green_container: {
            type: 'agent', repoName: 'demo', agentName: 'shared', alias: 'green', profile: 'prod',
        },
        solo_container: {
            type: 'agent', repoName: 'demo', agentName: 'solo', profile: 'prod',
        },
    };

    assert.equal(resolveEnabledAgentRegistryRecord('blue_container', registry).containerName, 'blue_container');
    assert.equal(resolveEnabledAgentRegistryRecord('blue', registry).record.profile, 'dev');
    assert.equal(resolveEnabledAgentRegistryRecord('demo/solo', registry).containerName, 'solo_container');
    assert.throws(
        () => resolveEnabledAgentRegistryRecord('demo/shared', registry),
        (error) => error.code === 'AGENT_ALIAS_AMBIGUOUS'
            && /Use one of: blue, green/.test(error.message),
    );
});

test('workspace registry deduplication preserves an additive replacement runtime name', () => {
    const candidateName = 'ploinky_demo_solo_workspace_hash__candidate_0123456789ab';
    const conventionalName = 'ploinky_demo_solo_workspace_hash';
    const candidate = {
        type: 'agent', repoName: 'demo', agentName: 'solo',
        instanceId: 'candidate-instance', enableGeneration: 'candidate-generation',
    };
    const getAgentContainerName = () => conventionalName;

    assert.deepEqual(
        deduplicateAgentRegistry({ [candidateName]: candidate }, getAgentContainerName),
        { [candidateName]: candidate },
    );

    const conventional = {
        ...candidate,
        instanceId: 'conventional-instance',
        enableGeneration: 'conventional-generation',
    };
    assert.deepEqual(
        deduplicateAgentRegistry({
            [candidateName]: candidate,
            [conventionalName]: conventional,
        }, getAgentContainerName),
        { [conventionalName]: conventional },
    );
});

test('static Router identity uses the admitted additive replacement runtime name', () => {
    const candidateName = 'ploinky_demo_solo_workspace_hash__candidate_0123456789ab';
    const conventionalName = 'ploinky_demo_solo_workspace_hash';
    const staticNode = {
        id: 'demo/solo', repoName: 'demo', shortAgentName: 'solo', alias: '',
    };
    const getAgentContainerName = () => conventionalName;
    const candidate = {
        type: 'agent', repoName: 'demo', agentName: 'solo',
        instanceId: 'candidate-instance', enableGeneration: 'candidate-generation',
    };

    assert.equal(resolveStaticRouterContainerName({
        registry: { [candidateName]: candidate },
        staticNode,
        staticAgent: 'demo/solo',
        staticRepoName: 'demo',
        getAgentContainerName,
    }), candidateName);
    assert.equal(resolveStaticRouterContainerName({
        registry: {},
        staticNode,
        staticAgent: 'demo/solo',
        staticRepoName: 'demo',
        getAgentContainerName,
    }), conventionalName);
});

test('resolveWorkspaceDependencyGraph collects recursive dependencies and preserves aliases', () => {
    writeManifest('demo', 'leaf', { container: 'node:20-alpine' });
    writeManifest('demo', 'dep', {
        container: 'node:20-alpine',
        enable: ['leaf']
    });
    writeManifest('demo', 'sidecar', { container: 'node:20-alpine' });
    writeManifest('demo', 'app', {
        container: 'node:20-alpine',
        enable: ['dep', 'sidecar as media']
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'demo/app' });
    const waveIds = topologicallyGroupDependencyGraph(graph);

    assert.equal(graph.staticNodeId, 'demo/app');
    assert.ok(graph.nodes.has('demo/leaf'));
    assert.ok(graph.nodes.has('demo/dep'));
    assert.ok(graph.nodes.has('demo/sidecar as media'));
    assert.deepEqual(waveIds, [
        ['demo/leaf', 'demo/sidecar as media'],
        ['demo/dep'],
        ['demo/app']
    ]);
    assert.deepEqual(
        Array.from(graph.nodes.get('demo/app').dependencies).sort(),
        ['demo/dep', 'demo/sidecar as media']
    );
});

test('a failed blocking script readiness probe prevents the next dependency wave', async () => {
    const startedWaves = [];
    const waves = [
        [{
            id: 'demo/database',
            shortAgentName: 'database',
            isStatic: false,
            manifest: {
                start: 'postgres',
                health: { readiness: { script: 'healthcheck.sh', failureThreshold: 1 } },
            },
            route: { container: 'database-container', hostPort: 0 },
        }],
        [{
            id: 'demo/api',
            shortAgentName: 'api',
            isStatic: false,
            manifest: { readiness: { protocol: 'none' } },
            route: { container: 'api-container', hostPort: 0 },
        }],
    ];

    await assert.rejects(async () => {
        for (let waveIndex = 0; waveIndex < waves.length; waveIndex += 1) {
            startedWaves.push(waveIndex);
            const entries = waves[waveIndex].map((node) => (
                buildBlockingReadinessEntryFromNode(node, node.route, 'app')
            ));
            await waitForReadinessEntries(entries, {
                runContainerScriptReadinessImpl() {
                    return { status: 'failed', reason: 'exit 1', detail: 'database unavailable' };
                },
            });
        }
    }, /database unavailable/);

    assert.deepEqual(startedWaves, [0]);
});

test('start workspace clears a stale host port when start-only readiness resolves no route', () => {
    assert.match(
        startWorkspace.toString(),
        /if \(!resolvedHostPort\) delete nextRoute\.hostPort/,
    );
});

test('start workspace forwards each dependency registry profile to its synchronous service launch', () => {
    assert.match(
        startWorkspace.toString(),
        /ensureAgentService\(shortAgentName,[\s\S]*?profileName:\s*rec\.profile\s*\|\|\s*undefined/,
    );
});

test('blocking none-mode launches pass explicit null without forwarding a raw router port', () => {
    assert.equal(resolveManifestRouterEndpoint({ network: { mode: 'none' } }, {
        explicitPort: 'not-a-port',
        path: 'manifest(demo/offline)',
    }), null);

    const source = startWorkspace.toString();
    const launchStart = source.indexOf('const runtimeResult = await ensureAgentService');
    const launchEnd = source.indexOf('const executionMode = resolveAgentExecutionMode', launchStart);
    assert.ok(launchStart >= 0 && launchEnd > launchStart, 'blocking service launch must remain discoverable');
    const launch = source.slice(launchStart, launchEnd);
    assert.match(launch, /routerEndpoint/);
    assert.doesNotMatch(launch, /routerPort/);

    const reinstall = reinstallAgent.toString();
    assert.match(reinstall, /const routerPort = resolvePersistedRouterPort\(\)/);
    assert.match(reinstall, /resolveManifestRouterEndpoint\(manifest, \{\s*explicitPort: routerPort,/);
    assert.match(reinstall, /routerEndpoint,/);
    assert.match(reinstall, /activatePreparedRuntimeAfterReadiness\(\{/);
    assert.match(reinstall, /if \(!isRouterUp\(routerPort\)\)/);
    assert.doesNotMatch(reinstall, /if \(routerEndpoint && !isRouterUp/);
});

test('coordinated graph topology precedes startup preinstall and config providers', () => {
    const source = startWorkspace.toString();
    const prepareIndex = source.indexOf('prepareManifestRepositories');
    const generationIndex = source.indexOf('ensureGraphNodesEnabled(dependencyGraph, reg, {');
    const preinstallIndex = source.indexOf('runStaticAgentPreinstall(cfg0.static.agent)');
    const providerIndex = source.indexOf('applyStartupConfigProvidersForGraph');
    const finalPreparationIndex = source.indexOf('reprepareGraphAfterStartupProviders(');
    const launchIndex = source.indexOf('ensureAgentService(shortAgentName');

    assert.ok(prepareIndex >= 0, 'workspace start must prepare manifest repositories');
    assert.ok(generationIndex > prepareIndex, 'graph identities and topology must follow repository preparation');
    assert.ok(preinstallIndex > generationIndex, 'static preinstall must receive only a captured topology generation');
    assert.ok(providerIndex > preinstallIndex, 'providers must run after static preinstall has populated shared values');
    assert.ok(finalPreparationIndex > providerIndex, 'provider output must be captured by a fresh identity generation');
    assert.ok(launchIndex > finalPreparationIndex, 'no managed process may start before consumer hooks and final identity preparation finish');
    assert.match(runStaticAgentPreinstall.toString(), /buildLifecycleHookEnv\(\{/);
    assert.doesNotMatch(source, /edgeRuntimeEnvironment\(/,
        'pre-attestation hooks must not receive Router descriptors, locators, or credentials');
    assert.doesNotMatch(source, /applyManifestDirectives/, 'workspace start must not use sequential manifest enable/start');
});

test('canonical startup validates provider binding under the workspace lock before mutation and persists it before the Router', () => {
    const source = startWorkspace.toString();
    const lock = source.indexOf("await acquireSettledWorkspaceMutationLease({ operation: 'workspace-start', instances })");
    const admission = source.indexOf('assertWorkspaceGraphAdmissionsCurrent(admittedStart.admissions)');
    const resolution = source.indexOf('resolveWorkspaceGraphSsoConfig(lockedStart.graph');
    const inactivation = source.indexOf("inactivateEdgeRoutingGeneration('workspace-start-prepare'");
    const save = source.indexOf('workspaceSvc.setConfig({ ...workspaceConfigForAuth, sso: graphSsoConfig })');
    const router = source.indexOf('await ensureRouterReadyForStart({');
    assert.ok(lock >= 0 && admission > lock && resolution > admission);
    assert.ok(inactivation > resolution && save > inactivation && router > save);
});

test('initial start refreshes persisted static identity before saving its stale admitted registry', () => {
    const source = startWorkspace.toString();
    const persistIndex = source.indexOf('workspaceSvc.setConfig(cfg)');
    const refreshIndex = source.indexOf(
        'let reg = deduplicateAgentRegistry(providerRegistry, dockerSvc.getAgentContainerName)',
    );
    const saveIndex = source.indexOf('workspaceSvc.saveAgents(reg)', refreshIndex);

    assert.ok(persistIndex >= 0, 'initial start must persist the static identity');
    assert.ok(
        refreshIndex > persistIndex,
        'the pre-config admission snapshot must be refreshed after static identity persistence',
    );
    assert.ok(
        saveIndex > refreshIndex,
        'the admitted registry must only be saved after the persisted workspace config is restored',
    );
});

test('static preinstall failure is fatal before startup providers can run', () => {
    assert.throws(
        () => assertStaticPreinstallSucceeded({ success: false, message: 'fixture failure' }),
        /static preinstall hook failed: fixture failure/,
    );
    assert.doesNotThrow(() => assertStaticPreinstallSucceeded({ success: true }));

    const source = startWorkspace.toString();
    // The preinstall runs in `runStaticAgentPreinstall`; its failure is asserted there and
    // the call precedes the providers inside startWorkspace.
    assert.match(runStaticAgentPreinstall.toString(), /assertStaticPreinstallSucceeded\(result\)/);
    const assertionIndex = source.indexOf('runStaticAgentPreinstall(cfg0.static.agent)');
    const providerIndex = source.indexOf('applyStartupConfigProvidersForGraph');
    assert.ok(assertionIndex >= 0 && assertionIndex < providerIndex);
    assert.match(source, /catch \(preErr\) \{\s*throw new Error\(`start: static preinstall preflight failed:/);
    assert.doesNotMatch(source, /Preinstall failed:|Preinstall hook error:/);
});

test('workspace Router generation reader and both inactive graph preparations precede every agent startup', () => {
    const source = startWorkspace.toString();
    const routerIndex = source.indexOf('await ensureRouterReadyForStart({');
    const generationIndex = source.indexOf('ensureGraphNodesEnabled(dependencyGraph, reg, {');
    const finalPreparationIndex = source.indexOf('reprepareGraphAfterStartupProviders(');
    const launchIndex = source.indexOf('ensureAgentService(shortAgentName');
    const lockIndex = source.indexOf("await acquireSettledWorkspaceMutationLease({ operation: 'workspace-start', instances })");

    assert.ok(lockIndex >= 0 && lockIndex < routerIndex, 'workspace start must suppress watchdog container reconciliation before router startup');
    assert.ok(routerIndex >= 0, 'workspace start must establish the router listener');
    assert.ok(generationIndex > routerIndex, 'the complete graph identity generation must follow Router listener startup');
    assert.ok(finalPreparationIndex > generationIndex, 'provider-sensitive identities require a second inactive preparation');
    assert.ok(launchIndex > finalPreparationIndex, 'no managed process may start before the final graph identity generation is prepared');
    assert.match(source, /preparedGeneration\?\.selector\?\.state !== 'inactive'/);
    assert.match(source, /mergeRoutingConfig\([\s\S]*?reason: 'workspace-runtime-graph-ready',[\s\S]*?preparationLease: workspacePreparationLease/);
    assert.ok(
        source.indexOf("reason: 'workspace-runtime-graph-ready'")
            > source.indexOf('await waitForReadinessEntries(readinessEntries)'),
        'the graph selector must activate only after semantic readiness',
    );
    assert.match(source, /Existing router TCP listener is ready/);
    assert.match(source, /await ensureRouterGenerationReady\(\{/);
    assert.match(source, /readHealth: \(\) => readRouterGenerationHealth\(\{/);
    assert.match(source, /stopRouter: killRouterIfRunning/);
    assert.ok(
        source.indexOf('routerReadyForStart = true') > source.indexOf('await ensureRouterGenerationReady({'),
        'a listening daemon must not be marked ready before its loaded reader format is confirmed',
    );
    assert.match(source, /finally\s*\{\s*releaseWorkspaceStartLock\(workspaceStartLock\)/);
});

test('prepared runtime records and routes commit together before activation, including no-wait workers', async () => {
    const source = startWorkspace.toString();
    assert.match(source, /reg\[result\.containerName\] = result\.registryRecord/);
    assert.ok(
        source.lastIndexOf('workspaceSvc.saveAgents(reg,')
            > source.indexOf('await waitForReadinessEntries(readinessEntries)'),
        'runtime-only registry metadata must be persisted after all host-capability launches',
    );
    assert.match(source, /forceRecreate:\s*newlyPreparedContainers\.has\(name\)/);
    assert.match(source, /forceRecreate:\s*newlyPreparedContainers\.has\(registryName\)/);

    const noWaitSource = fs.readFileSync(
        new URL('../../cli/commands/noWaitWorker.js', import.meta.url),
        'utf8',
    );
    const noWaitArgsSource = fs.readFileSync(
        new URL('../../cli/commands/noWaitWorkerArgs.js', import.meta.url),
        'utf8',
    );
    const routingFileSource = fs.readFileSync(
        new URL('../../cli/server/routingFile.js', import.meta.url),
        'utf8',
    );
    // startWorkspace.toString() is only one function body; the legacy-protocol
    // sweep has to read the whole scheduler file.
    const workspaceUtilSource = fs.readFileSync(
        new URL('../../cli/commands/workspaceUtil.js', import.meta.url),
        'utf8',
    );
    assert.match(noWaitSource, /agents\[containerName\] = registryRecord;\s*saveAgents\(agents, \{ coordinate: false \}\)/);
    assert.match(noWaitSource, /forceRecreate:\s*args\.forceRecreate === '1'/);
    assert.match(noWaitSource, /assertActiveEdgeRoutingSourcesCurrent\(\)/);
    assert.doesNotMatch(noWaitSource, /prepareEdgeRoutingGeneration|inactivateEdgeRoutingGeneration/);
    const { upsertRoute, assertNoWaitLifecycleSnapshot } = await import(
        `${noWaitWorkerModuleUrl.href}${moduleSuffix}`
    );
    const identity = {
        containerName: 'ploinky_demo_worker', repoName: 'demo', shortAgent: 'worker',
        instanceId: 'worker-instance', enableGeneration: 'worker-enable', alias: '',
        routeKey: 'worker', agentPath: path.join(tempDir, 'worker'),
    };
    const record = {
        type: 'agent', repoName: 'demo', agentName: 'worker',
        instanceId: identity.instanceId, enableGeneration: identity.enableGeneration,
    };
    const route = {
        container: identity.containerName, repo: 'demo', agent: 'worker',
        hostPath: identity.agentPath,
    };
    const active = {
        selector: { state: 'active', generation: 'generation-1', activationId: 'activation-1' },
        generation: {
            agents: { [identity.containerName]: record },
            routing: { port: 8080, routes: { worker: route } },
            manifests: { worker: { name: 'worker' } },
        },
    };
    const lifecycle = assertNoWaitLifecycleSnapshot(active, identity);
    const finalRecord = { ...record, runtime: 'podman', containerId: 'a'.repeat(64) };
    const finalRoute = { ...route, hostPort: 45123 };
    const originalActive = structuredClone(active);
    for (const staleField of [null, 'generation', 'activationId']) {
        const calls = [];
        const applyCapability = {};
        const networkCapability = {};
        const lease = {};
        let lockHeld = false;
        let candidate;
        let ready;
        const readiness = new Promise((resolve) => { ready = resolve; });
        const publication = upsertRoute('worker', finalRoute, {
            containerName: identity.containerName, registryRecord: finalRecord,
            expectedIdentity: identity, expectedLifecycle: lifecycle,
            expectedSelector: active.selector, networkLifecycleCapability: networkCapability,
        }, {
            async waitForActivation(receivedIdentity, receivedSelector, options) {
                calls.push('wait');
                assert.equal(receivedIdentity, identity);
                assert.equal(receivedSelector, active.selector);
                assert.equal(options.expectedLifecycle, lifecycle);
                await readiness;
                return lifecycle;
            },
            async withApplyLock(callback) {
                calls.push('lock');
                lockHeld = true;
                try { return await callback(applyCapability); }
                finally { lockHeld = false; calls.push('unlock'); }
            },
            assertActive() {
                calls.push('validate');
                assert.equal(lockHeld, true, 'selector validation requires the apply lock');
                return staleField
                    ? { ...active, selector: { ...active.selector, [staleField]: 'changed' } }
                    : active;
            },
            prepareAdditive(options) {
                calls.push('prepare');
                assert.equal(lockHeld, true);
                assert.equal(options.expectedActiveGeneration, lifecycle.generationDigest);
                assert.equal(options.applyLockCapability, applyCapability);
                assert.equal(options.networkLifecycleCapability, networkCapability);
                assert.deepEqual(options.agents[identity.containerName], finalRecord);
                assert.deepEqual(options.routing.routes.worker, finalRoute);
                candidate = options;
                return { preparationLease: lease };
            },
            commitAdditive(receivedLease, options) {
                calls.push('commit');
                assert.equal(lockHeld, true);
                assert.equal(receivedLease, lease, 'commit must use the prepared lease');
                assert.deepEqual(options.agents, candidate.agents);
                assert.deepEqual(options.routing, candidate.routing);
                assert.equal(options.applyLockCapability, applyCapability);
                assert.equal(options.networkLifecycleCapability, networkCapability);
            },
            mergeRouting() { assert.fail('staged publication must use the additive transaction'); },
            abortPreparation() { assert.fail('no preparation should need aborting in these cases'); },
        });
        assert.deepEqual(calls, ['wait'], 'publication must wait for readiness');
        ready();
        if (staleField) {
            await assert.rejects(publication, /lifecycle generation changed before route activation/);
            assert.deepEqual(calls, ['wait', 'lock', 'validate', 'unlock'],
                `a stale ${staleField} must prevent candidate creation and publication`);
        } else {
            await publication;
            assert.deepEqual(calls, ['wait', 'lock', 'validate', 'prepare', 'commit', 'unlock']);
        }
        assert.equal(lockHeld, false);
        assert.deepEqual(active, originalActive, 'publication must not mutate the active predecessor');
    }
    assert.match(noWaitSource, /preparationLease: result\?\.preparationLease/);
    assert.match(noWaitSource, /waitForActivation\([\s\S]*validatedActivationSelector/);
    assert.match(noWaitSource, /const active = assertActive\(\)[\s\S]*active\.selector\.activationId !== validatedActivationSelector\.activationId/);
    assert.match(noWaitSource, /observedLifecycle = loadFn\(identity\)[\s\S]*lockedLifecycle = loadFn\(identity\)[\s\S]*isDeepStrictEqual\(lockedLifecycle, observedLifecycle\)/);
    assert.match(
        noWaitSource,
        /profileResolution\.network\.mode === 'host'[\s\S]*launchNoWaitHostRuntime\(expectedIdentity, lifecycle, launch\)/,
        'host-network process creation must remain bound to one active selector under the edge apply lock',
    );
    assert.match(
        noWaitSource,
        /launchNoWaitHostRuntime[\s\S]*withApplyLockFn\(\(\) => \{[\s\S]*lockedLifecycle\.generationDigest !== attemptLifecycle\.generationDigest[\s\S]*lockedLifecycle\.selectorActivationId !== attemptLifecycle\.selectorActivationId[\s\S]*\}\);[\s\S]*launchStarted = true;\s*return await launch\(\)/,
        'each host launch must validate one unchanged selector under the edge lock, release it, then create the runtime under the network capability',
    );
    assert.match(
        noWaitSource,
        /if \(launchStarted \|\| error\?\.code !== 'EDGE_GENERATION_INACTIVE'\) throw error;[\s\S]*await sleepFn/,
        'only a pre-launch inactive selector may be retried after the apply lock unwinds',
    );
    assert.match(
        routingFileSource,
        /await validateActiveGeneration\(\);[\s\S]*inactivateEdgeRoutingGeneration\(reason/,
        'the active-generation binding must be checked under the apply lock before fail-closed mutation begins',
    );
    assert.match(
        routingFileSource,
        /writeRoutingConfig\(next, \{ coordinate: false \}\);[\s\S]*captureExpectedGeneration\(validatedActiveGeneration\)[\s\S]*expectedGeneration/,
        'the exact post-mutation generation must be captured and bound to the coordinated apply',
    );
    assert.match(
        routingFileSource,
        /withEdgeGenerationApplyLock\(async \(applyLockCapability\)[\s\S]*await mutate\(applyLockCapability, liveNetworkLifecycleCapability\)[\s\S]*applyEdgeRoutingGeneration\([\s\S]*applyLockCapability/,
        'route mutation and publication must retain one edge apply capability through commit',
    );
    assert.match(
        noWaitSource,
        /await waitForNoWaitStatusBarrier\(waitForStatuses, \{\s*runId,\s*runStartedAtMs,\s*waveIndex,\s*\}\);/,
        'one mandatory run-scoped wave barrier is the only coordination gate a worker may use',
    );
    // The legacy singular-chain protocol must be gone from executable code.
    // The negative flag check deliberately excludes the plural flag.
    for (const [legacySymbol, pattern] of [
        ['resolveSequenceObservation', /resolveSequenceObservation/],
        ['waitForPriorWorker', /waitForPriorWorker/],
        ['waitForStatusFile', /waitForStatusFile/],
        ['waiting-predecessor', /waiting-predecessor/],
        ['retainFailedWaitingChain', /retainFailedWaitingChain/],
        ['--wait-for-status', /--wait-for-status(?!es)/],
    ]) {
        for (const [label, text] of [
            ['noWaitWorker.js', noWaitSource],
            ['noWaitWorkerArgs.js', noWaitArgsSource],
            ['workspaceUtil.js', workspaceUtilSource],
        ]) {
            assert.doesNotMatch(
                text,
                pattern,
                `${label} must not retain the legacy no-wait element '${legacySymbol}'`,
            );
        }
    }
    assert.match(
        workspaceUtilSource,
        /'--wait-for-statuses'/,
        'the plural run-scoped spawn flag must remain',
    );
    assert.match(
        noWaitArgsSource,
        /'wait-for-statuses'/,
        'the worker must keep the plural flag in its mandatory argument contract',
    );
    assert.doesNotMatch(source, /Waiting for .*background route activation/);
    assert.match(source, /buildNoWaitLaunchSchedule\(deferredNoWaitWaves/);
    assert.match(source, /waitForStatuses: entry\.waitForStatuses/);
    assert.match(
        workspaceUtilSource,
        /'--run-id', runId,\s*'--run-started-at-ms',[\s\S]*'--wave-index',[\s\S]*'--status-file',[\s\S]*'--wait-for-statuses', JSON\.stringify\(waitForStatuses \|\| \[\]\)/,
        'every run-scoped spawn argument must be unconditional',
    );
    assert.doesNotMatch(source, /previousNoWaitStatusFile/,
        'same-wave no-wait workers must not be flattened into one global predecessor chain');
    assert.ok(
        source.indexOf('spawnNoWaitWorker({')
            < source.indexOf('Watchdog will automatically restart the server'),
        'detached no-wait launch must begin before public-ready output',
    );
    assert.ok(
        noWaitSource.indexOf('await waitForNoWaitReadiness({')
            < noWaitSource.indexOf('await upsertRoute(routeKey'),
        'a detached runtime must pass readiness before route activation',
    );
});

test('resolveWorkspaceDependencyGraph preserves dependency modes while qualifying relative refs', () => {
    writeManifest('demo', 'mode-target', { container: 'node:20-alpine' });
    writeManifest('demo', 'mode-app', {
        container: 'node:20-alpine',
        enable: ['mode-target global']
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'demo/mode-app' });
    assert.equal(graph.nodes.get('demo/mode-target').enableSpec, 'demo/mode-target global');
});

test('retained graph records reconcile isolated, global, and devel execution before blocking or no-wait launch', () => {
    const reposDir = path.join(tempDir, '.ploinky', 'repos');
    const develRepo = 'mode-devel-repo';
    const develPath = path.join(reposDir, develRepo);
    const isolatedPath = path.join(tempDir, '.data', 'background-worker');
    const preservedNamedData = path.join(isolatedPath, 'preserved.txt');
    const preservedWorkspaceData = path.join(tempDir, 'workspace-preserved.txt');
    fs.mkdirSync(isolatedPath, { recursive: true });
    fs.mkdirSync(develPath, { recursive: true });
    fs.writeFileSync(preservedNamedData, 'named-data');
    fs.writeFileSync(preservedWorkspaceData, 'workspace-data');

    const nodes = new Map([
        ['demo/blocking-global', {
            id: 'demo/blocking-global', repoName: 'demo', shortAgentName: 'blocking-global',
            alias: '', agentRef: 'demo/blocking-global', enableSpec: 'demo/blocking-global global',
            profile: 'default', isStatic: false,
        }],
        ['demo/background-worker', {
            id: 'demo/background-worker', repoName: 'demo', shortAgentName: 'background-worker',
            alias: '', agentRef: 'demo/background-worker', enableSpec: 'demo/background-worker isolated',
            profile: 'embedded', isStatic: false,
        }],
        ['demo/devel-worker', {
            id: 'demo/devel-worker', repoName: 'demo', shortAgentName: 'devel-worker',
            alias: '', agentRef: 'demo/devel-worker', enableSpec: `demo/devel-worker devel ${develRepo}`,
            profile: 'default', isStatic: false,
        }],
        ['demo/implicit-worker', {
            id: 'demo/implicit-worker', repoName: 'demo', shortAgentName: 'implicit-worker',
            alias: '', agentRef: 'demo/implicit-worker', enableSpec: 'demo/implicit-worker',
            profile: 'embedded', isStatic: false,
        }],
        ['demo/root', {
            id: 'demo/root', repoName: 'demo', shortAgentName: 'root',
            alias: '', agentRef: 'demo/root', enableSpec: 'demo/root',
            profile: 'default', isStatic: true,
        }],
    ]);
    const registry = {
        blocking_container: {
            type: 'agent', repoName: 'demo', agentName: 'blocking-global',
            runMode: 'isolated', projectPath: path.join(tempDir, '.data', 'blocking-global'),
            config: { binds: [{ source: '/old', target: '/root' }] },
        },
        background_container: {
            type: 'agent', repoName: 'demo', agentName: 'background-worker',
            runMode: 'global', projectPath: tempDir, develRepo: 'stale', profile: 'default',
            config: { binds: [{ source: tempDir, target: tempDir }] },
        },
        devel_container: {
            type: 'agent', repoName: 'demo', agentName: 'devel-worker',
            runMode: 'global', projectPath: tempDir,
            config: { binds: [{ source: tempDir, target: tempDir }] },
        },
        implicit_container: {
            type: 'agent', repoName: 'demo', agentName: 'implicit-worker',
            runMode: 'global', projectPath: tempDir, profile: 'default',
            config: { binds: [{ source: tempDir, target: tempDir }] },
        },
        root_container: {
            type: 'agent', repoName: 'demo', agentName: 'root', alias: 'root-blue',
            runMode: 'global', projectPath: tempDir,
            config: { binds: [{ source: tempDir, target: tempDir }] },
        },
    };
    const events = [];
    const removed = [];
    const saved = [];
    const idValues = Array.from({ length: 12 }, (_, index) => `fresh-id-${index + 1}`);
    let idIndex = 0;
    const routing = {
        routes: Object.fromEntries(Object.entries(registry).map(([containerName, record], index) => [
            record.alias || record.agentName,
            {
                container: containerName,
                repo: record.repoName,
                agent: record.agentName,
                ...(record.alias ? { alias: record.alias } : {}),
                hostPort: 4100 + index,
                serviceTargets: { 3000: 5100 + index },
            },
        ])),
    };
    registry.blocking_container.auth = { mode: 'sso' };
    registry.blocking_container.unrelated = { retained: true };

    const prepared = ensureGraphNodesEnabled({ nodes }, registry, {
        removeAgentContainerForRecreate(containerName) {
            events.push(`remove:${containerName}`);
            removed.push(containerName);
        },
        saveAgents(nextRegistry) {
            events.push('save-agents');
            saved.push(structuredClone(nextRegistry));
        },
        prepareAgentEnableBatch(requests) {
            events.push('prepare-generation');
            assert.deepEqual(requests, []);
            return { plans: [], preparedGeneration: { selector: { state: 'inactive' } } };
        },
        inactivateGeneration() { events.push('inactivate'); },
        loadRouting() { return routing; },
        saveRouting(nextRouting) {
            events.push('save-routing');
            for (const route of Object.values(nextRouting.routes)) {
                assert.equal(Object.hasOwn(route, 'hostPort'), false);
                assert.equal(Object.hasOwn(route, 'serviceTargets'), false);
            }
        },
        runtimeReplacementReason() { return ''; },
        uuid() { return idValues[idIndex++]; },
        executionRecordOptions: {
            workspaceRoot: tempDir,
            reposDir,
            getAgentDataDirImpl(instanceName) {
                return path.join(tempDir, '.data', instanceName);
            },
        },
    });

    assert.deepEqual(removed.sort(), [
        'background_container',
        'blocking_container',
        'devel_container',
        'implicit_container',
        'root_container',
    ]);
    assert.deepEqual(prepared.changedContainers, [
        'background_container',
        'blocking_container',
        'devel_container',
        'implicit_container',
        'root_container',
    ]);
    assert.equal(saved.length, 1);
    assert.ok(events.indexOf('inactivate') < events.indexOf('save-agents'));
    assert.ok(events.indexOf('save-routing') < events.indexOf('prepare-generation'));
    assert.ok(events.indexOf('prepare-generation') < events.findIndex((entry) => entry.startsWith('remove:')));
    assert.deepEqual(
        {
            runMode: registry.blocking_container.runMode,
            projectPath: registry.blocking_container.projectPath,
            develRepo: registry.blocking_container.develRepo,
        },
        { runMode: 'global', projectPath: tempDir, develRepo: undefined },
    );
    assert.deepEqual(
        {
            runMode: registry.background_container.runMode,
            projectPath: registry.background_container.projectPath,
            develRepo: registry.background_container.develRepo,
            profile: registry.background_container.profile,
        },
        { runMode: 'isolated', projectPath: isolatedPath, develRepo: undefined, profile: 'embedded' },
    );
    assert.deepEqual(
        {
            runMode: registry.devel_container.runMode,
            projectPath: registry.devel_container.projectPath,
            develRepo: registry.devel_container.develRepo,
        },
        { runMode: 'devel', projectPath: develPath, develRepo },
    );
    assert.deepEqual(
        {
            runMode: registry.root_container.runMode,
            projectPath: registry.root_container.projectPath,
        },
        { runMode: 'global', projectPath: tempDir },
    );
    assert.deepEqual(
        {
            runMode: registry.implicit_container.runMode,
            projectPath: registry.implicit_container.projectPath,
            profile: registry.implicit_container.profile,
        },
        { runMode: 'global', projectPath: tempDir, profile: 'embedded' },
    );
    assert.deepEqual(registry.blocking_container.config.binds, [{ source: '/old', target: '/root' }]);
    assert.deepEqual(registry.blocking_container.auth, { mode: 'sso' });
    assert.deepEqual(registry.blocking_container.unrelated, { retained: true });
    for (const containerName of prepared.changedContainers) {
        assert.match(registry[containerName].instanceId, /^fresh-id-/);
        assert.match(registry[containerName].enableGeneration, /^fresh-id-/);
    }
    assert.equal(fs.readFileSync(preservedNamedData, 'utf8'), 'named-data');
    assert.equal(fs.readFileSync(preservedWorkspaceData, 'utf8'), 'workspace-data');

    const startSource = startWorkspace.toString();
    assert.ok(
        startSource.indexOf('classifyDependencyGraphWaitMode') < startSource.indexOf('ensureGraphNodesEnabled'),
        'no-wait classification must be available when the inactive graph generation is staged',
    );
});

test('execution-mode removal failure leaves the fresh target-less generation selected inactive without rollback', () => {
    const registry = {
        retained_container: {
            type: 'agent', repoName: 'demo', agentName: 'retained',
            runMode: 'isolated', projectPath: path.join(tempDir, '.data', 'retained'),
            profile: 'default',
        },
    };
    const events = [];
    const routing = { routes: { retained: {
        container: 'retained_container', repo: 'demo', agent: 'retained', hostPort: 49100,
    } } };
    let saveCount = 0;

    assert.throws(
        () => ensureGraphNodesEnabled({
            nodes: new Map([['demo/retained', {
                id: 'demo/retained', repoName: 'demo', shortAgentName: 'retained', alias: '',
                agentRef: 'demo/retained', enableSpec: 'demo/retained global', profile: 'embedded', isStatic: false,
            }]]),
        }, registry, {
            removeAgentContainerForRecreate() {
                events.push('remove');
                throw new Error('safe removal refused');
            },
            saveAgents(nextRegistry) {
                events.push('save-agents');
                saveCount += 1;
                assert.notEqual(nextRegistry.retained_container.instanceId, undefined);
            },
            inactivateGeneration() { events.push('inactivate'); },
            loadRouting() { return routing; },
            saveRouting(nextRouting) {
                events.push('save-routing');
                assert.equal(Object.hasOwn(nextRouting.routes.retained, 'hostPort'), false);
            },
            prepareAgentEnableBatch() {
                events.push('prepare-generation');
                return {
                    plans: [],
                    preparedGeneration: {
                        selector: { state: 'inactive' },
                        preparationLease: { transactionId: 'removal-lease' },
                    },
                };
            },
            abortPreparation(lease) {
                events.push('abort');
                assert.equal(lease.transactionId, 'removal-lease');
            },
            runtimeReplacementReason() { return ''; },
            uuid: (() => {
                const values = ['fresh-instance', 'fresh-enable'];
                return () => values.shift();
            })(),
            executionRecordOptions: { workspaceRoot: tempDir },
        }),
        /safe removal refused/,
    );

    assert.equal(registry.retained_container.runMode, 'global');
    assert.equal(registry.retained_container.profile, 'embedded');
    assert.equal(registry.retained_container.instanceId, 'fresh-instance');
    assert.equal(registry.retained_container.enableGeneration, 'fresh-enable');
    assert.equal(saveCount, 1);
    assert.deepEqual(events, [
        'inactivate',
        'save-agents',
        'save-routing',
        'prepare-generation',
        'remove',
        'inactivate',
        'abort',
    ]);
});

test('an empty legacy develRepo field does not force recreation of an otherwise matching mode', () => {
    const registry = {
        retained_container: {
            type: 'agent', repoName: 'demo', agentName: 'retained',
            runMode: 'global', projectPath: tempDir, develRepo: undefined, profile: 'default',
            instanceId: 'retained-instance', enableGeneration: 'retained-generation',
        },
    };
    let removals = 0;
    let saves = 0;
    let routingSaves = 0;
    let markerRetirements = 0;
    const routing = { routes: { retained: {
        container: 'retained_container',
        repo: 'demo',
        agent: 'retained',
        hostPort: 43001,
        serviceTargets: { 3000: 43002 },
    } } };
    ensureGraphNodesEnabled({
        nodes: new Map([['demo/retained', {
            id: 'demo/retained', repoName: 'demo', shortAgentName: 'retained',
            alias: '', agentRef: 'demo/retained', enableSpec: 'demo/retained global',
            profile: 'default', isStatic: false,
        }]]),
    }, registry, {
        removeAgentContainerForRecreate() { removals += 1; },
        saveAgents() { saves += 1; },
        inactivateGeneration() {},
        retireNoWaitMarkers(entries) {
            markerRetirements += 1;
            assert.equal(entries.length, 1);
            assert.equal(entries[0].containerName, 'retained_container');
            assert.equal(entries[0].record.instanceId, 'retained-instance');
            assert.equal(entries[0].record.enableGeneration, 'retained-generation');
        },
        loadRouting() { return routing; },
        saveRouting(nextRouting) {
            routingSaves += 1;
            assert.equal(Object.hasOwn(nextRouting.routes.retained, 'hostPort'), false);
            assert.equal(Object.hasOwn(nextRouting.routes.retained, 'serviceTargets'), false);
        },
        prepareAgentEnableBatch(requests) {
            assert.deepEqual(requests, []);
            return { plans: [], preparedGeneration: { selector: { state: 'inactive' } } };
        },
        runtimeReplacementReason() { return ''; },
        executionRecordOptions: { workspaceRoot: tempDir },
    });
    assert.equal(removals, 0);
    assert.equal(saves, 0);
    assert.equal(routingSaves, 1);
    assert.equal(markerRetirements, 1, 'a successful no-replacement transition retires its prior marker');
});

test('a healthy retained blocking runtime is target-less before hooks without rotating its identity', () => {
    const node = {
        id: 'demo/healthy',
        repoName: 'demo',
        shortAgentName: 'healthy',
        alias: '',
        agentRef: 'demo/healthy',
        enableSpec: 'demo/healthy global',
        profile: 'default',
        isStatic: false,
    };
    const registry = {
        healthy_container: {
            type: 'agent',
            repoName: 'demo',
            agentName: 'healthy',
            runMode: 'global',
            projectPath: tempDir,
            profile: 'default',
            instanceId: 'retained-instance',
            enableGeneration: 'retained-generation',
        },
    };
    const routing = { routes: { healthy: {
        container: 'healthy_container',
        repo: 'demo',
        agent: 'healthy',
        hostPort: 43101,
        serviceTargets: { 3000: 43102 },
    } } };
    const events = [];

    const prepared = ensureGraphNodesEnabled({ nodes: new Map([[node.id, node]]) }, registry, {
        runtimeReplacementReason() { return ''; },
        inactivateGeneration() { events.push('inactive'); },
        loadRouting() { return routing; },
        saveRouting(nextRouting) {
            events.push('targetless');
            assert.equal(Object.hasOwn(nextRouting.routes.healthy, 'hostPort'), false);
            assert.equal(Object.hasOwn(nextRouting.routes.healthy, 'serviceTargets'), false);
        },
        saveAgents() {
            assert.fail('a healthy predecessor must retain its exact identity tuple');
        },
        prepareAgentEnableBatch(requests) {
            events.push('prepared');
            assert.deepEqual(requests, []);
            return {
                plans: [],
                preparedGeneration: {
                    selector: { state: 'inactive' },
                    preparationLease: { transactionId: 'healthy-lease' },
                },
            };
        },
        removeAgentContainerForRecreate() {
            assert.fail('a healthy retained runtime must not be removed');
        },
        executionRecordOptions: { workspaceRoot: tempDir },
    });

    assert.deepEqual(events, ['inactive', 'targetless', 'prepared']);
    assert.deepEqual(prepared.changedContainers, []);
    assert.equal(registry.healthy_container.instanceId, 'retained-instance');
    assert.equal(registry.healthy_container.enableGeneration, 'retained-generation');
});

test('managed runtime hash reconstruction uses the retained signed semantic topology and identity', () => {
    const descriptorRoot = path.join(tempDir, '.ploinky', 'run', 'semantic-hash-descriptors');
    const descriptorFile = path.join(descriptorRoot, '12345678-1234-4234-8234-123456789abc.json');
    fs.mkdirSync(descriptorRoot, { recursive: true });
    fs.writeFileSync(descriptorFile, '{}', { mode: 0o600 });
    fs.chmodSync(descriptorFile, 0o600);
    const node = {
        repoName: 'demo',
        shortAgentName: 'managed',
        manifest: { container: 'node:20-alpine', network: { mode: 'default' } },
    };
    const record = {
        instanceId: 'retained-instance',
        enableGeneration: 'retained-generation',
        config: { binds: [{
            source: descriptorFile,
            target: '/run/ploinky/router-descriptor.json',
            ro: true,
            generatedRouterDescriptor: true,
        }] },
    };
    let hashInput = null;
    const result = computeRetainedManagedEnvHash(
        node,
        record,
        {},
        { hashEnv: { PLOINKY_NETWORK_MODE: 'default' } },
        {
            descriptorRoot,
            readDescriptorFileImpl() {
                return { payload: {
                    agentPrincipal: 'agent:demo/managed',
                    instanceId: 'retained-instance',
                    generationId: 'retained-generation',
                    semanticTopologyDigest: 'sha256:semantic-topology',
                    schema: 'ploinky.generated-local-router.v1',
                    transportVersion: 'node-authority-v1',
                    localStreaming: 'disabled',
                } };
            },
            computeEnvHashImpl(manifest, profile, extraEnv, identity) {
                hashInput = { manifest, profile, extraEnv, identity };
                return 'semantic-managed-hash';
            },
        },
    );

    assert.equal(result, 'semantic-managed-hash');
    assert.deepEqual(hashInput, {
        manifest: node.manifest,
        profile: {},
        extraEnv: {
            PLOINKY_NETWORK_MODE: 'default',
            // The shared construction's managed control input, which the
            // creation label carries (see hardwareLimitsEnvHashConsistency).
            ...buildManagedControlEnv(node.manifest),
            PLOINKY_HEALTH_PROBE_BROKER: '0',
            PLOINKY_ROUTER_SEMANTIC_TOPOLOGY_DIGEST: 'sha256:semantic-topology',
            PLOINKY_ROUTER_DESCRIPTOR_SCHEMA: 'ploinky.generated-local-router.v1',
            PLOINKY_ROUTER_TRANSPORT_VERSION: 'node-authority-v1',
            PLOINKY_ROUTER_LOCAL_STREAMING: 'disabled',
            PLOINKY_AGENT_PRINCIPAL: 'agent:demo/managed',
            PLOINKY_AGENT_INSTANCE_ID: 'retained-instance',
            PLOINKY_AGENT_ENABLE_GENERATION: 'retained-generation',
        },
        identity: { agentName: 'managed', repoName: 'demo' },
    });
});

function prepareRetainedBrokerRuntime({ mode, health, launchBroker, descriptorOverrides = {}, inspection = { state: 'exact' } }) {
    writePersistedRouterPort();
    const node = {
        id: 'demo/broker', repoName: 'demo', shortAgentName: 'broker', alias: '',
        agentRef: 'demo/broker', enableSpec: 'demo/broker global', profile: '', isStatic: false,
        manifest: {
            container: 'node:20-alpine',
            network: { mode, ...(mode === 'bridge' ? { attachments: [{ name: 'broker-test', primary: true }] } : {}) },
            ...(health ? { health } : {}),
        },
    };
    const descriptorRoot = path.join(tempDir, '.ploinky', 'run', 'broker-hash-descriptors');
    const descriptorFile = path.join(descriptorRoot, '12345678-1234-4234-8234-123456789abc.json');
    fs.mkdirSync(descriptorRoot, { recursive: true });
    fs.writeFileSync(descriptorFile, '{}', { mode: 0o600 });
    const predecessor = {
        type: 'agent', repoName: 'demo', agentName: 'broker', runMode: 'global', projectPath: tempDir,
        instanceId: 'retained-instance', enableGeneration: 'retained-generation',
        config: { binds: [{
            source: descriptorFile, target: '/run/ploinky/router-descriptor.json',
            ro: true, generatedRouterDescriptor: true,
        }] },
    };
    const payload = {
        agentPrincipal: 'agent:demo/broker', instanceId: predecessor.instanceId,
        generationId: predecessor.enableGeneration, semanticTopologyDigest: 'sha256:retained-topology',
        schema: 'ploinky.generated-local-router.v1', transportVersion: 'node-authority-v1',
        localStreaming: 'disabled',
    };
    const { profileConfig, network } = resolveManifestRuntimeProfile(node.manifest);
    const networkPlan = buildRuntimeNetworkPlan('podman', network);
    const routerEnv = buildRuntimeRouterEnv('podman', {
        routerEndpoint: resolveManifestRouterEndpoint(node.manifest, { explicitPort: 8080 }),
        networkMode: network.mode,
    });
    // Reconstruct the launcher's persisted label with an explicit broker value;
    // the graph must independently derive that same value from the manifest.
    const launchedHash = computeEnvHash(node.manifest, profileConfig, {
        ...(networkPlan.requiresManagedNetwork ? {
            PLOINKY_ROUTER_SEMANTIC_TOPOLOGY_DIGEST: payload.semanticTopologyDigest,
            PLOINKY_ROUTER_DESCRIPTOR_SCHEMA: payload.schema,
            PLOINKY_ROUTER_TRANSPORT_VERSION: payload.transportVersion,
            PLOINKY_ROUTER_LOCAL_STREAMING: payload.localStreaming,
            PLOINKY_AGENT_PRINCIPAL: payload.agentPrincipal,
            PLOINKY_AGENT_INSTANCE_ID: predecessor.instanceId,
            PLOINKY_AGENT_ENABLE_GENERATION: predecessor.enableGeneration,
        } : routerEnv),
        ...networkPlan.hashEnv,
        PLOINKY_HEALTH_PROBE_BROKER: launchBroker,
    }, { agentName: node.shortAgentName, repoName: node.repoName });
    assert.match(launchedHash, /^[a-f0-9]{64}$/);
    const registry = { broker_container: structuredClone(predecessor) };
    const removalReasons = [];
    const prepared = ensureGraphNodesEnabled({ nodes: new Map([[node.id, node]]) }, registry, {
        runtimeReplacementOptions: {
            containerExistsImpl() { return true; },
            isContainerRunningImpl() { return true; },
            getRuntimeForAgentImpl() { return 'podman'; },
            getRuntimeImpl() { return 'podman'; },
            getContainerLabelImpl(containerName, label) {
                assert.equal(containerName, 'broker_container');
                assert.equal(label, 'ploinky.envhash');
                return launchedHash;
            },
            retainedManagedEnvHashOptions: {
                descriptorRoot,
                readDescriptorFileImpl() { return { payload: { ...payload, ...descriptorOverrides } }; },
            },
            isLlmRuntimeManifestImpl() { return false; },
            createNetworkLifecycleAdapterImpl() {
                return { inspectContainerContract() { return inspection; } };
            },
        },
        inactivateGeneration() {},
        retireNoWaitMarkers() {},
        loadRouting() { return { routes: { broker: { container: 'broker_container', repo: 'demo', agent: 'broker' } } }; },
        saveRouting() {},
        saveAgents() {},
        prepareAgentEnableBatch(requests) {
            assert.deepEqual(requests, []);
            return { plans: [], preparedGeneration: { selector: { state: 'inactive' } } };
        },
        removeAgentContainerForRecreate(containerName, reason, observedPredecessor) {
            assert.equal(containerName, 'broker_container');
            assert.deepEqual(observedPredecessor, predecessor);
            removalReasons.push(reason);
        },
        executionRecordOptions: { workspaceRoot: tempDir },
    });
    return { prepared, registry, predecessor, removalReasons };
}

for (const mode of ['default', 'bridge', 'host', 'none']) {
    for (const [name, health, broker] of [
        ['absent', undefined, '0'],
        ['blank', { readiness: { script: '  ' }, liveness: { script: '' } }, '0'],
        ['readiness', { readiness: { script: 'healthcheck.sh' } }, '1'],
        ['liveness', { liveness: { script: 'healthcheck.sh' } }, '1'],
    ]) {
        test(`retained ${mode} runtime preserves identity with ${name} health broker scripts`, () => {
            const { prepared, registry, predecessor, removalReasons } = prepareRetainedBrokerRuntime({
                mode, health, launchBroker: broker,
            });
            assert.deepEqual(prepared.changedContainers, []);
            assert.deepEqual(registry.broker_container, predecessor);
            assert.deepEqual(removalReasons, []);
        });
    }
    test(`retained ${mode} runtime still replaces a changed health broker setting`, () => {
        const { prepared, removalReasons } = prepareRetainedBrokerRuntime({
            mode, health: { readiness: { script: 'healthcheck.sh' } }, launchBroker: '0',
        });
        assert.deepEqual(prepared.changedContainers, ['broker_container']);
        assert.match(removalReasons[0], /envHashChanged/);
    });
}

for (const field of ['agentPrincipal', 'instanceId', 'generationId']) {
    test(`retained managed runtime still rejects descriptor ${field} drift`, () => {
        const { prepared, removalReasons } = prepareRetainedBrokerRuntime({
            mode: 'default', launchBroker: '0', descriptorOverrides: { [field]: 'foreign' },
        });
        assert.deepEqual(prepared.changedContainers, ['broker_container']);
        assert.match(removalReasons[0], /managedRouterDescriptorDrift/);
    });
}

test('matching health broker hash still rejects foreign runtime ownership', () => {
    assert.throws(() => prepareRetainedBrokerRuntime({
        mode: 'default', launchBroker: '0', inspection: { state: 'foreign' },
    }), /refusing graph replacement of foreign runtime/);
});

test('a healthy managed runtime reuses its semantic env hash instead of rotating on the ordinary hash', () => {
    writePersistedRouterPort();
    const node = {
        id: 'demo/managed',
        repoName: 'demo',
        shortAgentName: 'managed',
        alias: '',
        agentRef: 'demo/managed',
        enableSpec: 'demo/managed global',
        profile: '',
        isStatic: false,
        manifest: { container: 'node:20-alpine', network: { mode: 'default' } },
    };
    const registry = {
        managed_container: {
            type: 'agent',
            repoName: 'demo',
            agentName: 'managed',
            runMode: 'global',
            projectPath: tempDir,
            instanceId: 'retained-instance',
            enableGeneration: 'retained-generation',
        },
    };
    const routing = { routes: { managed: {
        container: 'managed_container', repo: 'demo', agent: 'managed', hostPort: 43111,
    } } };
    const runtimeReplacementOptions = {
        containerExistsImpl() { return true; },
        isContainerRunningImpl() { return true; },
        getRuntimeForAgentImpl() { return 'podman'; },
        getRuntimeImpl() { return 'podman'; },
        computeEnvHashImpl() { return 'ordinary-env-hash'; },
        computeRetainedManagedEnvHashImpl() { return 'semantic-managed-hash'; },
        getContainerLabelImpl(containerName, label) {
            assert.equal(containerName, 'managed_container');
            assert.equal(label, 'ploinky.envhash');
            return 'semantic-managed-hash';
        },
        isLlmRuntimeManifestImpl() { return false; },
        createNetworkLifecycleAdapterImpl() {
            return { inspectContainerContract() { return { state: 'exact' }; } };
        },
    };

    const prepared = ensureGraphNodesEnabled({ nodes: new Map([[node.id, node]]) }, registry, {
        runtimeReplacementOptions,
        inactivateGeneration() {},
        loadRouting() { return routing; },
        saveRouting() {},
        saveAgents() { assert.fail('healthy managed reuse must not rotate the registry tuple'); },
        prepareAgentEnableBatch() {
            return { plans: [], preparedGeneration: { selector: { state: 'inactive' } } };
        },
        removeAgentContainerForRecreate() {
            assert.fail('healthy managed reuse must not remove the predecessor');
        },
        executionRecordOptions: { workspaceRoot: tempDir },
    });

    assert.deepEqual(prepared.changedContainers, []);
    assert.equal(registry.managed_container.instanceId, 'retained-instance');
    assert.equal(registry.managed_container.enableGeneration, 'retained-generation');
});

test('managed runtime change removes with the exact predecessor proof after staging a fresh candidate tuple', () => {
    writePersistedRouterPort();
    const node = {
        id: 'demo/managed-change',
        repoName: 'demo',
        shortAgentName: 'managed-change',
        alias: '',
        agentRef: 'demo/managed-change',
        enableSpec: 'demo/managed-change global',
        profile: '',
        isStatic: false,
        manifest: { container: 'node:20-alpine', network: { mode: 'default' } },
    };
    const predecessor = {
        type: 'agent',
        repoName: 'demo',
        agentName: 'managed-change',
        runMode: 'global',
        projectPath: tempDir,
        instanceId: 'predecessor-instance',
        enableGeneration: 'predecessor-generation',
        containerId: 'a'.repeat(64),
        config: { binds: [{ source: '/predecessor', target: '/code', ro: true }] },
    };
    const registry = { managed_change_container: predecessor };
    const routing = { routes: { 'managed-change': {
        container: 'managed_change_container', repo: 'demo', agent: 'managed-change', hostPort: 43121,
    } } };
    const events = [];

    const prepared = ensureGraphNodesEnabled({ nodes: new Map([[node.id, node]]) }, registry, {
        runtimeReplacementOptions: {
            containerExistsImpl() { return true; },
            isContainerRunningImpl() { return true; },
            getRuntimeForAgentImpl() { return 'podman'; },
            getRuntimeImpl() { return 'podman'; },
            computeEnvHashImpl() { return 'ordinary-env-hash'; },
            computeRetainedManagedEnvHashImpl() { return 'new-semantic-hash'; },
            getContainerLabelImpl() { return 'old-semantic-hash'; },
            isLlmRuntimeManifestImpl() { return false; },
            createNetworkLifecycleAdapterImpl() {
                return { inspectContainerContract() { return { state: 'exact' }; } };
            },
        },
        inactivateGeneration() { events.push('inactive'); },
        loadRouting() { return routing; },
        saveRouting() { events.push('routing'); },
        saveAgents() { events.push('candidate-registry'); },
        prepareAgentEnableBatch() {
            events.push('prepared');
            assert.equal(registry.managed_change_container.instanceId, 'candidate-instance');
            assert.equal(registry.managed_change_container.enableGeneration, 'candidate-generation');
            return { plans: [], preparedGeneration: { selector: { state: 'inactive' } } };
        },
        removeAgentContainerForRecreate(containerName, label, predecessorRecord) {
            events.push('removed-predecessor');
            assert.equal(containerName, 'managed_change_container');
            assert.match(label, /envHashChanged/);
            assert.notStrictEqual(predecessorRecord, predecessor);
            assert.equal(predecessorRecord.containerId, 'a'.repeat(64));
            assert.equal(predecessorRecord.instanceId, 'predecessor-instance');
            assert.equal(predecessorRecord.enableGeneration, 'predecessor-generation');
            assert.equal(registry.managed_change_container.instanceId, 'candidate-instance');
            assert.equal(registry.managed_change_container.enableGeneration, 'candidate-generation');
        },
        uuid: (() => {
            const ids = ['candidate-instance', 'candidate-generation'];
            return () => ids.shift();
        })(),
        executionRecordOptions: { workspaceRoot: tempDir },
    });

    assert.deepEqual(events, [
        'inactive',
        'candidate-registry',
        'routing',
        'prepared',
        'removed-predecessor',
    ]);
    assert.deepEqual(prepared.changedContainers, ['managed_change_container']);
});

test('post-provider preparation rotates only retained predecessor tuples and preserves early fresh tuples', () => {
    const nodes = new Map([
        ['demo/already', {
            id: 'demo/already', repoName: 'demo', shortAgentName: 'already', alias: '',
            agentRef: 'demo/already', enableSpec: 'demo/already global',
            profile: 'default', isStatic: false,
        }],
        ['demo/healthy', {
            id: 'demo/healthy', repoName: 'demo', shortAgentName: 'healthy', alias: '',
            agentRef: 'demo/healthy', enableSpec: 'demo/healthy global',
            profile: 'default', isStatic: false,
        }],
    ]);
    const registry = {
        already_container: {
            type: 'agent', repoName: 'demo', agentName: 'already',
            runMode: 'global', projectPath: tempDir, profile: 'default',
            instanceId: 'early-fresh-instance', enableGeneration: 'early-fresh-generation',
        },
        healthy_container: {
            type: 'agent', repoName: 'demo', agentName: 'healthy',
            runMode: 'global', projectPath: tempDir, profile: 'default',
            instanceId: 'predecessor-instance', enableGeneration: 'predecessor-generation',
        },
    };
    const routing = { routes: {
        already: {
            container: 'already_container', repo: 'demo', agent: 'already', hostPort: 43201,
        },
        healthy: {
            container: 'healthy_container', repo: 'demo', agent: 'healthy', hostPort: 43202,
            serviceTargets: { 3000: 43203 },
        },
    } };
    const initialPreparedGraph = {
        plans: [{ containerName: 'already_container' }],
        changedContainers: [],
        preparedGeneration: {
            selector: { state: 'inactive' },
            preparationLease: { transactionId: 'early-lease' },
        },
    };
    const events = [];

    const result = reprepareGraphAfterStartupProviders(
        { nodes },
        registry,
        initialPreparedGraph,
        {
            abortPreparation(lease, options) {
                events.push(`abort:${lease.transactionId}:${options.reason}`);
            },
            runtimeReplacementReason(plan) {
                events.push(`reason:${plan.existing.key}`);
                assert.equal(plan.existing.rec.instanceId, 'predecessor-instance');
                return 'envHashChanged';
            },
            graphEnableOptions: {
                inactivateGeneration() { events.push('inactive'); },
                loadRouting() { return routing; },
                saveRouting(nextRouting) {
                    events.push('targetless');
                    for (const route of Object.values(nextRouting.routes)) {
                        assert.equal(Object.hasOwn(route, 'hostPort'), false);
                        assert.equal(Object.hasOwn(route, 'serviceTargets'), false);
                    }
                },
                saveAgents() { events.push('save-agents'); },
                prepareAgentEnableBatch(requests) {
                    events.push('prepared');
                    assert.deepEqual(requests, []);
                    return {
                        plans: [],
                        preparedGeneration: {
                            selector: { state: 'inactive' },
                            preparationLease: { transactionId: 'final-lease' },
                        },
                    };
                },
                removeAgentContainerForRecreate(containerName) {
                    events.push(`remove:${containerName}`);
                },
                uuid: (() => {
                    const ids = ['provider-instance', 'provider-generation'];
                    return () => ids.shift();
                })(),
                executionRecordOptions: { workspaceRoot: tempDir },
            },
        },
    );

    assert.deepEqual(events, [
        'abort:early-lease:workspace-start-provider-reprepare',
        'reason:healthy_container',
        'inactive',
        'save-agents',
        'targetless',
        'prepared',
        'remove:healthy_container',
    ]);
    assert.deepEqual(result.preparedGraph.changedContainers, ['healthy_container']);
    assert.equal(result.preparedGraph.preparedGeneration.preparationLease.transactionId, 'final-lease');
    assert.deepEqual([...result.preparedContainerNames].sort(), [
        'already_container',
        'healthy_container',
    ]);
    assert.equal(registry.healthy_container.instanceId, 'provider-instance');
    assert.equal(registry.healthy_container.enableGeneration, 'provider-generation');
    assert.equal(registry.already_container.instanceId, 'early-fresh-instance');
    assert.equal(registry.already_container.enableGeneration, 'early-fresh-generation');
});

test('missing static and dependency nodes are staged in one target-less identity generation', () => {
    const calls = [];
    const nodes = new Map([
        ['demo/root', {
            id: 'demo/root', repoName: 'demo', shortAgentName: 'root',
            agentRef: 'demo/root', enableSpec: 'demo/root global', alias: '',
            profile: 'default', isStatic: true,
        }],
        ['media/livekit', {
            id: 'media/livekit', repoName: 'media', shortAgentName: 'livekit',
            agentRef: 'media/livekit', enableSpec: 'media/livekit global', alias: 'sfu',
            profile: 'embedded', isStatic: false,
        }],
    ]);

    ensureGraphNodesEnabled({ nodes }, {}, {
        prepareAgentEnableBatch(requests, options) {
            calls.push({ requests: structuredClone(requests), options: structuredClone(options) });
            return { plans: requests };
        },
        saveAgents() {
            assert.fail('an empty retained registry does not need a separate save');
        },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.reason, 'workspace-graph-enable-prelaunch');
    assert.deepEqual(calls[0].requests, [
        {
            agentName: 'demo/root global',
            aliasParam: undefined,
            authOptions: { profile: 'default' },
        },
        {
            agentName: 'media/livekit global',
            aliasParam: 'sfu',
            authOptions: { profile: 'embedded' },
        },
    ]);
});

test('an existing stopped no-wait node rotates identity and loses stale targets before removal and pre-worker activation', () => {
    const node = {
        id: 'demo/background',
        repoName: 'demo',
        shortAgentName: 'background',
        alias: '',
        agentRef: 'demo/background',
        enableSpec: 'demo/background global',
        profile: 'default',
        isStatic: false,
    };
    const registry = {
        background_container: {
            type: 'agent',
            repoName: 'demo',
            agentName: 'background',
            runMode: 'global',
            projectPath: tempDir,
            profile: 'default',
            instanceId: 'old-instance',
            enableGeneration: 'old-enable',
            auth: { mode: 'authenticated', retained: true },
        },
    };
    const routing = { routes: { background: {
        container: 'background_container',
        repo: 'demo',
        agent: 'background',
        hostPort: 43001,
        serviceTargets: { 3000: 43002 },
    } } };
    const events = [];
    const result = ensureGraphNodesEnabled({ nodes: new Map([[node.id, node]]) }, registry, {
        deferredNodeIds: new Set([node.id]),
        runtimeReplacementReason() { return 'runtimeStopped'; },
        inactivateGeneration() { events.push('inactive'); },
        loadRouting() { return routing; },
        saveRouting(next) {
            events.push('targetless');
            assert.equal(Object.hasOwn(next.routes.background, 'hostPort'), false);
            assert.equal(Object.hasOwn(next.routes.background, 'serviceTargets'), false);
        },
        retireNoWaitMarkers(entries) {
            events.push('retire-marker');
            assert.equal(entries.length, 1);
            assert.equal(entries[0].containerName, 'background_container');
            assert.equal(entries[0].record.instanceId, 'old-instance');
            assert.equal(entries[0].record.enableGeneration, 'old-enable');
            assert.equal(registry.background_container.instanceId, 'new-instance');
        },
        saveAgents() { events.push('fresh-identity'); },
        prepareAgentEnableBatch(requests) {
            events.push('prepared');
            assert.deepEqual(requests, []);
            return {
                plans: [],
                preparedGeneration: {
                    selector: { state: 'inactive' },
                    preparationLease: { transactionId: 'lease' },
                },
            };
        },
        removeAgentContainerForRecreate(containerName) {
            events.push(`removed:${containerName}`);
        },
        uuid: (() => {
            const ids = ['new-instance', 'new-enable'];
            return () => ids.shift();
        })(),
        executionRecordOptions: { workspaceRoot: tempDir },
    });

    assert.deepEqual(events, [
        'inactive',
        'retire-marker',
        'fresh-identity',
        'targetless',
        'prepared',
        'removed:background_container',
    ]);
    assert.deepEqual(result.changedContainers, ['background_container']);
    assert.equal(registry.background_container.instanceId, 'new-instance');
    assert.equal(registry.background_container.enableGeneration, 'new-enable');
    assert.deepEqual(registry.background_container.auth, { mode: 'authenticated', retained: true });
    const source = startWorkspace.toString();
    assert.match(source, /deferredNodeIds:\s*waitClassification\.noWait/);
    assert.match(source, /new Set\(postProviderPreparation\.preparedContainerNames\)/);
    assert.match(source, /preparationLease:\s*workspacePreparationLease/);
});

test('a stopped enabled runtime outside the dependency graph is staged target-less and rotated before removal', () => {
    const extraNode = {
        id: 'extra:outside_container',
        repoName: 'demo',
        shortAgentName: 'outside',
        alias: '',
        agentRef: 'demo/outside',
        profile: '',
        manifest: { container: 'node:20-alpine' },
        agentPath: path.join(tempDir, '.ploinky', 'repos', 'demo', 'outside'),
    };
    const registry = {
        outside_container: {
            type: 'agent',
            repoName: 'demo',
            agentName: 'outside',
            runMode: 'global',
            projectPath: tempDir,
            instanceId: 'outside-old-instance',
            enableGeneration: 'outside-old-generation',
            auth: { mode: 'sso', retained: true },
        },
    };
    const routing = { routes: { outside: {
        container: 'outside_container',
        repo: 'demo',
        agent: 'outside',
        hostPort: 44000,
    } } };
    const events = [];

    const result = ensureGraphNodesEnabled({ nodes: new Map() }, registry, {
        additionalNodes: [extraNode],
        runtimeReplacementReason() { return 'registeredRuntimeMissing'; },
        inactivateGeneration() { events.push('inactive'); },
        loadRouting() { return routing; },
        saveAgents() { events.push('registry'); },
        saveRouting(next) {
            events.push('route');
            assert.equal(Object.hasOwn(next.routes.outside, 'hostPort'), false);
        },
        prepareAgentEnableBatch(requests) {
            events.push('prepared');
            assert.deepEqual(requests, []);
            return {
                plans: [],
                preparedGeneration: {
                    selector: { state: 'inactive' },
                    preparationLease: { transactionId: 'extra-lease' },
                },
            };
        },
        removeAgentContainerForRecreate(containerName) {
            events.push(`removed:${containerName}`);
        },
        uuid: (() => {
            const ids = ['outside-new-instance', 'outside-new-generation'];
            return () => ids.shift();
        })(),
    });

    assert.deepEqual(events, [
        'inactive',
        'registry',
        'route',
        'prepared',
        'removed:outside_container',
    ]);
    assert.deepEqual(result.changedContainers, ['outside_container']);
    assert.equal(registry.outside_container.instanceId, 'outside-new-instance');
    assert.equal(registry.outside_container.enableGeneration, 'outside-new-generation');
    assert.deepEqual(registry.outside_container.auth, { mode: 'sso', retained: true });
    const source = startWorkspace.toString();
    assert.match(source, /const extraRuntimeNodes = lockedStart\.additionalNodes;[\s\S]*?additionalNodes:\s*extraRuntimeNodes/);
});

const NATIVE_RUNTIMES = ['seatbelt', 'bwrap'];

function nativePredecessor(runtime, overrides = {}) {
    return {
        type: 'agent',
        repoName: 'demo',
        agentName: 'background',
        runtime,
        runMode: 'global',
        projectPath: tempDir,
        instanceId: 'native-old-instance',
        enableGeneration: 'native-old-generation',
        ...overrides,
    };
}

for (const runtime of NATIVE_RUNTIMES) {
    test(`a ${runtime} predecessor is removed by its own record's backend and its proof retires only after exact absence or removal`, () => {
        for (const state of ['absent', 'removed']) {
            const events = [];
            const receipt = { containerName: 'native_container', predecessor: { process: { pid: 4242, processIdentity: 'ps-lstart:x' } } };
            const result = removeGraphContainerForRecreate('native_container', 'workspaceGraph:demo/background:test', nativePredecessor(runtime), {
                predecessorReceipt: receipt,
                removeExactSandboxPredecessorImpl(name, record, options) {
                    events.push(['sandbox', name, record.runtime, options.process]);
                    return { removed: state === 'removed', state, reason: 'fixture' };
                },
                clearLivenessStateImpl(name) { events.push(['clear', name]); },
                retireRuntimePredecessorImpl(retired) { events.push(['retire', retired === receipt]); },
                containerExistsImpl() { throw new Error('a native predecessor must not probe a container engine'); },
                removeExactRegisteredContainerImpl() { throw new Error('a native predecessor must not reach container removal'); },
            });
            assert.deepEqual(events, [
                ['sandbox', 'native_container', runtime, { pid: 4242, processIdentity: 'ps-lstart:x' }],
                ['clear', 'native_container'],
                ['retire', true],
            ], state);
            assert.deepEqual(result, { removed: state === 'removed', state: state === 'removed' ? 'removed' : 'absent' });
        }
    });

    test(`a ${runtime} predecessor whose stop is refused, failed or unverified keeps its proof and throws`, () => {
        const outcomes = [
            { removed: false, state: 'refused', reason: 'foreign-tuple' },
            { removed: false, state: 'failed', reason: 'still-alive-after-kill' },
            { removed: false, state: 'unknown', reason: 'identity-probe-failed' },
            () => { throw new Error('observation exploded'); },
        ];
        for (const outcome of outcomes) {
            const events = [];
            assert.throws(
                () => removeGraphContainerForRecreate('native_container', 'workspaceGraph:demo/background:test', nativePredecessor(runtime), {
                    predecessorReceipt: { containerName: 'native_container', predecessor: {} },
                    removeExactSandboxPredecessorImpl() {
                        events.push('sandbox');
                        return typeof outcome === 'function' ? outcome() : outcome;
                    },
                    clearLivenessStateImpl() { events.push('clear'); },
                    retireRuntimePredecessorImpl() { events.push('retire'); },
                }),
                (error) => error.code === 'PLOINKY_RUNTIME_OWNERSHIP_AMBIGUOUS',
            );
            assert.deepEqual(events, ['sandbox'], 'neither liveness state nor the proof is touched');
        }
    });
}

// removeGraphContainerForRecreate itself never infers a backend: a record that
// names no runtime reaches it only after ensureGraphNodesEnabled proved its
// backend (next test) and, when native, gave it its runtime.
test('a container predecessor, or a record that names no runtime, never reaches the native removal', () => {
    for (const record of [
        { ...nativePredecessor('podman'), runtime: 'podman', containerId: 'a'.repeat(64) },
        { ...nativePredecessor('podman'), runtime: undefined },
    ]) {
        const result = removeGraphContainerForRecreate('native_container', 'workspaceGraph:demo/background:test', record, {
            removeExactSandboxPredecessorImpl() { throw new Error('the native removal must not run'); },
            containerExistsImpl: () => false,
            inspectExactContainerImpl: () => null,
            getRuntimeImpl: () => 'podman',
        });
        assert.deepEqual(result, { removed: false, state: 'absent' });
    }
});

for (const runtime of NATIVE_RUNTIMES) {
    test(`staging a ${runtime} replacement: observe the predecessor first, revoke routing, persist its proof with the captured process, then publish the rotated state`, () => {
        const events = [];
        const registry = { native_container: nativePredecessor(runtime) };
        const routing = { routes: { background: { container: 'native_container', repo: 'demo', agent: 'background', hostPort: 45000 } } };
        const node = {
            id: 'demo/background', repoName: 'demo', shortAgentName: 'background', alias: '',
            agentRef: 'demo/background', enableSpec: 'demo/background global', profile: 'default', isStatic: false,
            manifest: { 'lite-sandbox': true, network: { mode: 'none' } },
        };
        const stage = (observation) => ensureGraphNodesEnabled({ nodes: new Map([[node.id, node]]) }, structuredClone(registry), {
            runtimeReplacementReason() { return 'sandboxRuntimeStopped'; },
            observeSandboxRuntimeImpl(name, options) {
                events.push(['observe', name, options.expectedIdentity]);
                return observation;
            },
            inactivateGeneration() { events.push('inactive'); },
            loadRouting() { return structuredClone(routing); },
            writeRuntimePredecessorImpl(receipt) {
                events.push(['receipt', receipt.predecessor.runtime, receipt.predecessor.process || null]);
                return { containerName: receipt.containerName, predecessor: receipt.predecessor };
            },
            retireNoWaitMarkers() { events.push('markers'); },
            saveAgents() { events.push('registry'); },
            saveRouting() { events.push('route'); },
            prepareAgentEnableBatch() {
                events.push('prepared');
                return { plans: [], preparedGeneration: { selector: { state: 'inactive' } } };
            },
            removeAgentContainerForRecreate(name, label, record, options) {
                events.push(['removed', name, record.runtime, Boolean(options.predecessorReceipt)]);
            },
            uuid: (() => { const ids = ['native-new-instance', 'native-new-generation']; return () => ids.shift(); })(),
        });

        const observedTuple = { instanceId: 'native-old-instance', enableGeneration: 'native-old-generation' };
        const live = { state: 'live-exact', reason: 'live', record: { pid: 777, processIdentity: 'ps-lstart:live', runtimeKey: 'native_container' } };
        const result = stage(live);
        assert.deepEqual(result.changedContainers, ['native_container']);
        assert.deepEqual(events, [
            ['observe', 'native_container', observedTuple],
            'inactive',
            'markers',
            ['receipt', runtime, { pid: 777, processIdentity: 'ps-lstart:live' }],
            'registry',
            'route',
            'prepared',
            ['removed', 'native_container', runtime, true],
        ]);

        // A predecessor that is verifiably absent carries no process evidence.
        events.length = 0;
        stage({ state: 'absent', reason: 'no-record', record: null });
        assert.deepEqual(events.find((entry) => entry[0] === 'receipt'), ['receipt', runtime, null]);

        // A slot that cannot be verified refuses before anything is revoked or written.
        events.length = 0;
        assert.throws(
            () => stage({ state: 'unknown', reason: 'identity-probe-failed', record: null }),
            (error) => error.code === 'PLOINKY_RUNTIME_OWNERSHIP_AMBIGUOUS',
        );
        assert.deepEqual(events, [['observe', 'native_container', observedTuple]]);
    });
}

test('a record that names no runtime gets a backend only from the evidence of its exact tuple', () => {
    const node = {
        id: 'demo/background', repoName: 'demo', shortAgentName: 'background', alias: '',
        agentRef: 'demo/background', enableSpec: 'demo/background global', profile: 'default', isStatic: false,
        manifest: { 'lite-sandbox': true, network: { mode: 'none' } },
    };
    const run = ({ observation, engine = true, desired = 'seatbelt' }) => {
        const events = [];
        const removed = [];
        const registry = { native_container: nativePredecessor('seatbelt') };
        delete registry.native_container.runtime;
        const seen = [];
        const stage = () => ensureGraphNodesEnabled({ nodes: new Map([[node.id, node]]) }, registry, {
            runtimeReplacementOptions: { getRuntimeForAgentImpl: () => desired },
            observeSandboxRuntimeImpl(name, options) {
                events.push('observe');
                return typeof observation === 'function' ? observation(name, options) : observation;
            },
            probeContainerRuntimeImpl: undefined,
            runtimeReplacementReason(plan) {
                seen.push(plan.predecessorBackend);
                return 'sandboxRuntimeStopped';
            },
            inactivateGeneration() { events.push('inactive'); },
            loadRouting() { return { routes: { background: { container: 'native_container', repo: 'demo', agent: 'background', hostPort: 45000 } } }; },
            writeRuntimePredecessorImpl(receipt) {
                events.push(['receipt', receipt.predecessor.runtime || null]);
                return { containerName: receipt.containerName, predecessor: receipt.predecessor };
            },
            readRuntimePredecessorImpl: () => null,
            retireNoWaitMarkers() {},
            saveAgents() {},
            saveRouting() {},
            prepareAgentEnableBatch() { return { plans: [], preparedGeneration: { selector: { state: 'inactive' } } }; },
            removeAgentContainerForRecreate(name, label, record) { removed.push(record.runtime || null); },
            uuid: (() => { const ids = ['n-i', 'n-g']; return () => ids.shift(); })(),
        });
        try { stage(); return { ok: true, events, removed, seen }; } catch (error) { return { ok: false, code: error.code, events, removed, seen }; }
    };
    const tuple = { instanceId: 'native-old-instance', enableGeneration: 'native-old-generation' };

    // A live native owner of the exact tuple, or a stale record of it: native, kind named for the removal.
    for (const observation of [
        { state: 'live-exact', reason: 'live', record: { ...tuple, pid: 9, processIdentity: 'x', runtimeKey: 'native_container' } },
        { state: 'absent', reason: 'stale-record', record: { ...tuple, pid: 9, processIdentity: 'x', runtimeKey: 'native_container' } },
    ]) {
        const out = run({ observation });
        assert.equal(out.ok, true);
        assert.deepEqual(out.removed, ['seatbelt'], 'the removal takes the native path');
        assert.ok(out.events.some((entry) => Array.isArray(entry) && entry[1] === 'seatbelt'), 'and the receipt names the kind');
    }
    // A live native owner of that tuple wins even when the successor is a container.
    const toContainer = run({ desired: 'podman', observation: { state: 'live-exact', reason: 'live', record: { ...tuple, pid: 9, processIdentity: 'x', runtimeKey: 'native_container' } } });
    assert.equal(toContainer.ok, true);
    assert.deepEqual(toContainer.removed, [process.platform === 'darwin' ? 'seatbelt' : 'bwrap']);

    // Another tuple in the slot, or nothing there: no native evidence for this record.
    for (const observation of [
        { state: 'live-foreign', reason: 'foreign-tuple', record: { instanceId: 'x', enableGeneration: 'y', pid: 9, processIdentity: 'x', runtimeKey: 'native_container' } },
        { state: 'absent', reason: 'no-record', record: null },
    ]) {
        const out = run({ observation, desired: 'podman' });
        assert.deepEqual(out.removed, [null]);
    }

    // An unverifiable slot refuses before routing is revoked.
    const unknown = run({ observation: { state: 'unknown', reason: 'identity-probe-failed', record: null } });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'PLOINKY_RUNTIME_OWNERSHIP_AMBIGUOUS');
    assert.deepEqual(unknown.events, ['observe'], 'before inactivation');
});

test('native additional startup liveness observes the exact runtime key with the record\'s tuple, never the short agent name', () => {
    const seen = [];
    const observeImpl = (name, options) => {
        seen.push([name, options.expectedIdentity]);
        return { state: name === 'ploinky_repoa_agent_ws' ? 'live-exact' : 'absent', reason: 'fixture', record: null };
    };
    const base = { type: 'agent', agentName: 'agent', runtime: 'seatbelt' };
    const repoA = { ...base, repoName: 'repoa', instanceId: 'a-i', enableGeneration: 'a-g' };
    const repoB = { ...base, repoName: 'repob', instanceId: 'b-i', enableGeneration: 'b-g' };
    assert.equal(isRegistryRuntimeRunning('ploinky_repoa_agent_ws', repoA, { observeImpl }), true);
    assert.equal(isRegistryRuntimeRunning('ploinky_repob_agent_ws', repoB, { observeImpl }), false);
    assert.equal(isRegistryRuntimeRunning('ploinky_repoa_agent_alias_ws', { ...repoA, alias: 'alias' }, { observeImpl }), false);
    assert.deepEqual(seen, [
        ['ploinky_repoa_agent_ws', { instanceId: 'a-i', enableGeneration: 'a-g' }],
        ['ploinky_repob_agent_ws', { instanceId: 'b-i', enableGeneration: 'b-g' }],
        ['ploinky_repoa_agent_alias_ws', { instanceId: 'a-i', enableGeneration: 'a-g' }],
    ]);
    assert.throws(
        () => isRegistryRuntimeRunning('ploinky_repoa_agent_ws', repoA, { observeImpl: () => ({ state: 'unknown', reason: 'identity-probe-failed' }) }),
        (error) => error.code === 'PLOINKY_RUNTIME_OWNERSHIP_AMBIGUOUS',
        'an unverifiable runtime is not "stopped"',
    );
    assert.throws(
        () => isRegistryRuntimeRunning('ploinky_repoa_agent_ws', { ...repoA, instanceId: '' }, { observeImpl }),
        (error) => error.code === 'PLOINKY_RUNTIME_OWNERSHIP_AMBIGUOUS',
    );
});

test('devel execution preflight fails before removing any retained graph container', () => {
    const registry = {
        first_container: {
            type: 'agent', repoName: 'demo', agentName: 'first',
            runMode: 'isolated', projectPath: path.join(tempDir, '.data', 'first'),
        },
        missing_devel_container: {
            type: 'agent', repoName: 'demo', agentName: 'missing-devel',
            runMode: 'global', projectPath: tempDir,
        },
    };
    const before = structuredClone(registry);
    const removed = [];

    assert.throws(
        () => ensureGraphNodesEnabled({
            nodes: new Map([
                ['demo/first', {
                    id: 'demo/first', repoName: 'demo', shortAgentName: 'first', alias: '',
                    agentRef: 'demo/first', enableSpec: 'demo/first global', profile: 'default', isStatic: false,
                }],
                ['demo/missing-devel', {
                    id: 'demo/missing-devel', repoName: 'demo', shortAgentName: 'missing-devel', alias: '',
                    agentRef: 'demo/missing-devel', enableSpec: 'demo/missing-devel devel does-not-exist', profile: 'default', isStatic: false,
                }],
            ]),
        }, registry, {
            removeAgentContainerForRecreate(containerName) {
                removed.push(containerName);
            },
            saveAgents() {
                assert.fail('invalid devel preflight must not save the registry');
            },
            executionRecordOptions: {
                workspaceRoot: tempDir,
                reposDir: path.join(tempDir, '.ploinky', 'repos'),
            },
        }),
        /does-not-exist.*was not found/,
    );

    assert.deepEqual(removed, []);
    assert.deepEqual(registry, before);
});

test('graph execution selection accepts colon mode syntax and alias-specific isolated paths', () => {
    assert.deepEqual(
        resolveGraphNodeExecutionRecord({
            id: 'demo/worker as blue', shortAgentName: 'worker', alias: 'blue',
            agentRef: 'demo/worker', enableSpec: 'demo/worker:isolated',
        }, {
            getAgentDataDirImpl(instanceName) {
                return `/data/${instanceName}`;
            },
        }),
        { runMode: 'isolated', projectPath: '/data/blue', develRepo: undefined },
    );
});

test('saved start stages static promotion and former-static isolation before generation preparation', () => {
    const dataDir = path.join(tempDir, '.data');
    const getAgentDataDirImpl = (instanceName) => path.join(dataDir, instanceName);
    assert.deepEqual(
        resolveRetainedGraphNodeExecutionRecord({
            id: 'demo/root',
            repoName: 'demo',
            shortAgentName: 'root',
            alias: '',
            isStatic: true,
        }, {
            runMode: 'isolated',
            projectPath: getAgentDataDirImpl('root'),
        }, {
            workspaceRoot: tempDir,
            getAgentDataDirImpl,
        }),
        { runMode: 'isolated', projectPath: tempDir, develRepo: undefined },
    );
    assert.deepEqual(
        resolveRetainedGraphNodeExecutionRecord({
            id: 'extra:demo',
            repoName: 'demo',
            shortAgentName: 'demo',
            alias: '',
            isStatic: false,
        }, {
            runMode: 'isolated',
            projectPath: tempDir,
        }, {
            workspaceRoot: tempDir,
            getAgentDataDirImpl,
        }),
        { runMode: 'isolated', projectPath: getAgentDataDirImpl('demo'), develRepo: undefined },
    );

    const rootNode = {
        id: 'demo/root',
        repoName: 'demo',
        shortAgentName: 'root',
        alias: '',
        agentRef: 'demo/root',
        profile: 'default',
        isStatic: true,
    };
    const formerStaticNode = {
        id: 'extra:demo_container',
        repoName: 'demo',
        shortAgentName: 'demo',
        alias: '',
        agentRef: 'demo/demo',
        profile: 'default',
        isStatic: false,
    };
    const registry = {
        root_container: {
            type: 'agent',
            repoName: 'demo',
            agentName: 'root',
            runMode: 'isolated',
            projectPath: getAgentDataDirImpl('root'),
            instanceId: 'root-old-instance',
            enableGeneration: 'root-old-generation',
        },
        demo_container: {
            type: 'agent',
            repoName: 'demo',
            agentName: 'demo',
            runMode: 'isolated',
            projectPath: tempDir,
            instanceId: 'demo-old-instance',
            enableGeneration: 'demo-old-generation',
        },
    };
    const routing = {
        routes: {
            root: { container: 'root_container', repo: 'demo', agent: 'root', hostPort: 41001 },
            demo: { container: 'demo_container', repo: 'demo', agent: 'demo', hostPort: 41002 },
        },
    };
    const events = [];
    const ids = [
        'demo-new-instance',
        'demo-new-generation',
        'root-new-instance',
        'root-new-generation',
    ];

    const result = ensureGraphNodesEnabled({
        nodes: new Map([[rootNode.id, rootNode]]),
    }, registry, {
        additionalNodes: [formerStaticNode],
        runtimeReplacementReason() { return ''; },
        inactivateGeneration() { events.push('inactive'); },
        loadRouting() { return routing; },
        saveAgents() { events.push('registry'); },
        saveRouting(next) {
            events.push('routing');
            assert.equal(Object.hasOwn(next.routes.root, 'hostPort'), false);
            assert.equal(Object.hasOwn(next.routes.demo, 'hostPort'), false);
        },
        prepareAgentEnableBatch(requests) {
            events.push('prepared');
            assert.deepEqual(requests, []);
            assert.equal(registry.root_container.projectPath, tempDir);
            assert.equal(registry.demo_container.projectPath, getAgentDataDirImpl('demo'));
            return {
                plans: [],
                preparedGeneration: {
                    selector: { state: 'inactive' },
                    preparationLease: { transactionId: 'saved-start-lease' },
                },
            };
        },
        removeAgentContainerForRecreate(containerName) {
            events.push(`removed:${containerName}`);
        },
        uuid() {
            return ids.shift();
        },
        executionRecordOptions: {
            workspaceRoot: tempDir,
            getAgentDataDirImpl,
        },
    });

    assert.deepEqual(events, [
        'inactive',
        'registry',
        'routing',
        'prepared',
        'removed:root_container',
        'removed:demo_container',
    ]);
    assert.deepEqual(result.changedContainers, ['root_container', 'demo_container']);
});

test('resolveWorkspaceDependencyGraph resolves same-repo bare dependencies when enabled repos are filtered', (t) => {
    writeEnabledRepos(['utilities']);
    t.after(clearEnabledRepos);

    writeManifest('utilities', 'shellTool', { container: 'node:20-alpine' });
    writeManifest('AchillesIDE', 'gitAgent', {
        container: 'node:20-alpine',
        profiles: { default: {}, embedded: {} },
    });
    writeManifest('AchillesIDE', 'explorer', {
        container: 'node:20-alpine',
        enable: [
            {
                agent: 'gitAgent global',
                profile: 'embedded',
            },
            'utilities/shellTool',
        ],
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'AchillesIDE/explorer' });

    assert.ok(graph.nodes.has('AchillesIDE/gitAgent'));
    assert.ok(graph.nodes.has('utilities/shellTool'));
    assert.equal(graph.nodes.get('AchillesIDE/gitAgent').enableSpec, 'AchillesIDE/gitAgent global');
    assert.equal(graph.nodes.get('AchillesIDE/gitAgent').profile, 'embedded');
    assert.ok(graph.nodes.get('AchillesIDE/explorer').dependencies.has('AchillesIDE/gitAgent'));
});

test('resolveWorkspaceDependencyGraph leaves cross-repo bare dependencies available for global lookup', (t) => {
    writeEnabledRepos(['appRepo']);
    t.after(clearEnabledRepos);

    writeManifest('toolsRepo', 'sharedTool', { container: 'node:20-alpine' });
    writeManifest('appRepo', 'app', {
        container: 'node:20-alpine',
        enable: ['sharedTool global no-wait'],
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'appRepo/app' });

    assert.ok(graph.nodes.has('toolsRepo/sharedTool'));
    assert.equal(graph.nodes.get('toolsRepo/sharedTool').enableSpec, 'sharedTool global');
    assert.ok(graph.nodes.get('appRepo/app').dependencies.has('toolsRepo/sharedTool'));
    assert.equal(graph.nodes.get('appRepo/app').dependencyEdges.get('toolsRepo/sharedTool')?.noWait, true);
});

test('applyManifestDirectives resolves same-repo bare entries when enabled repos are filtered', async (t) => {
    writeEnabledRepos(['basic']);
    t.after(() => {
        clearEnabledRepos();
        fs.rmSync(path.join(tempDir, '.ploinky', 'agents.json'), { force: true });
    });

    writeManifest('AchillesIDE', 'gitAgent', { container: 'node:20-alpine' });
    writeManifest('AchillesIDE', 'explorer-bootstrap', {
        container: 'node:20-alpine',
        enable: [
            {
                agent: 'gitAgent global',
                profile: 'embedded',
            },
        ],
    });
    fs.writeFileSync(
        path.join(tempDir, '.ploinky', 'agents.json'),
        JSON.stringify({
            existing_gitAgent: {
                type: 'agent',
                repoName: 'AchillesIDE',
                agentName: 'gitAgent',
                config: {},
            },
        }, null, 2)
    );

    await applyManifestDirectives('AchillesIDE/explorer-bootstrap');
    const agents = JSON.parse(fs.readFileSync(path.join(tempDir, '.ploinky', 'agents.json'), 'utf8'));
    const records = Object.values(agents).filter((record) => record?.type === 'agent');

    assert.equal(records.length, 1);
    assert.equal(records[0].repoName, 'AchillesIDE');
    assert.equal(records[0].agentName, 'gitAgent');
    assert.equal(records[0].profile, 'embedded');
});

test('applyManifestDirectives leaves cross-repo bare entries available for global lookup', async (t) => {
    writeEnabledRepos(['appRepo']);
    t.after(() => {
        clearEnabledRepos();
        fs.rmSync(path.join(tempDir, '.ploinky', 'agents.json'), { force: true });
    });

    writeManifest('toolsRepo', 'sharedTool', { container: 'node:20-alpine' });
    writeManifest('appRepo', 'app-bootstrap', {
        container: 'node:20-alpine',
        enable: [
            {
                agent: 'sharedTool global',
                profile: 'utility',
            },
        ],
    });
    fs.writeFileSync(
        path.join(tempDir, '.ploinky', 'agents.json'),
        JSON.stringify({
            existing_sharedTool: {
                type: 'agent',
                repoName: 'toolsRepo',
                agentName: 'sharedTool',
                config: {},
            },
        }, null, 2)
    );

    await applyManifestDirectives('appRepo/app-bootstrap');
    const agents = JSON.parse(fs.readFileSync(path.join(tempDir, '.ploinky', 'agents.json'), 'utf8'));
    const records = Object.values(agents).filter((record) => record?.type === 'agent');

    assert.equal(records.length, 1);
    assert.equal(records[0].repoName, 'toolsRepo');
    assert.equal(records[0].agentName, 'sharedTool');
    assert.equal(records[0].profile, 'utility');
});

test('manual startup does not remove an explicit dependency from the graph', () => {
    writeManifest('demo', 'manual-dependency', {
        container: 'node:20-alpine',
        startup: 'manual',
    });
    writeManifest('demo', 'manual-parent', {
        container: 'node:20-alpine',
        enable: ['demo/manual-dependency'],
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'demo/manual-parent' });
    assert.ok(graph.nodes.has('demo/manual-dependency'));
    assert.deepEqual(topologicallyGroupDependencyGraph(graph), [
        ['demo/manual-dependency'],
        ['demo/manual-parent'],
    ]);
});

test('dependency graph rejects an invalid startup policy explicitly', () => {
    writeManifest('demo', 'invalid-startup', {
        container: 'node:20-alpine',
        startup: 'sometimes',
    });

    assert.throws(
        () => resolveWorkspaceDependencyGraph({ staticAgentRef: 'demo/invalid-startup' }),
        /startup must be 'automatic' or 'manual'/
    );
});

test('resolveWorkspaceDependencyGraph respects SSO gating for provider dependencies', () => {
    // SSO provider dependencies are skipped unless the parent manifest requests SSO mode.
    writeManifest('basic', 'keycloak', {
        container: 'quay.io/keycloak/keycloak:24.0',
        ssoProvider: true,
    });
    writeManifest('demo', 'plain-app', {
        container: 'node:20-alpine',
        enable: ['basic/keycloak']
    });
    writeManifest('demo', 'sso-app', {
        container: 'node:20-alpine',
        ploinky: 'sso enable',
        enable: ['basic/keycloak']
    });

    const plainGraph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'demo/plain-app' });
    assert.equal(plainGraph.nodes.has('basic/keycloak'), false);

    const ssoGraph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'demo/sso-app' });
    assert.equal(ssoGraph.nodes.has('basic/keycloak'), true);
});

test('resolveWorkspaceDependencyGraph uses registry auth mode when available', () => {
    writeManifest('demo', 'registry-sso-app', {
        container: 'node:20-alpine',
        enable: ['basic/keycloak']
    });

    const graph = resolveWorkspaceDependencyGraph({
        staticAgentRef: 'demo/registry-sso-app',
        registry: {
            [createGraphNodeId('demo', 'registry-sso-app')]: {
                type: 'agent',
                repoName: 'demo',
                agentName: 'registry-sso-app',
                auth: { mode: 'sso' }
            }
        }
    });

    assert.equal(graph.nodes.has('basic/keycloak'), true);
});

test('resolveWorkspaceDependencyGraph skips cyclic dependency edges with a readable warning', () => {
    writeManifest('cycle', 'a', {
        container: 'node:20-alpine',
        enable: ['cycle/b']
    });
    writeManifest('cycle', 'b', {
        container: 'node:20-alpine',
        enable: ['cycle/a']
    });

    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));
    try {
        const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'cycle/a' });
        assert.deepEqual(topologicallyGroupDependencyGraph(graph), [
            ['cycle/b'],
            ['cycle/a']
        ]);
    } finally {
        console.error = originalError;
    }

    assert.equal(errors.length, 1);
    assert.match(errors[0], /Dependency cycle detected: cycle\/a -> cycle\/b -> cycle\/a/);
});

test('resolveWorkspaceDependencyGraph fails closed when a dependency entry cannot be resolved', () => {
    writeManifest('demo', 'simulator', { container: 'node:20-alpine' });
    writeManifest('demo', 'app-with-missing-dep', {
        container: 'node:20-alpine',
        enable: ['simulator', 'missing-agent']
    });

    assert.throws(
        () => resolveWorkspaceDependencyGraph({ staticAgentRef: 'demo/app-with-missing-dep' }),
        /Failed to resolve dependency 'missing-agent'/
    );

    // start and restart pass this handler: the missing dependency is reported
    // and dropped, and the parent still resolves.
    const reported = [];
    const graph = resolveWorkspaceDependencyGraph({
        staticAgentRef: 'demo/app-with-missing-dep',
        onUnresolvedDependency: (report) => reported.push(report),
    });
    assert.equal(reported.length, 1);
    assert.equal(reported[0].rawDependency, 'missing-agent');
    assert.equal(reported[0].parentRef, 'demo/app-with-missing-dep');
    assert.equal(graph.nodes.has('demo/app-with-missing-dep'), true);
    assert.equal([...graph.nodes.keys()].some((id) => id.endsWith('/missing-agent')), false);
});

test('parseEnableDirective strips no-wait modifier from any position', () => {
    assert.deepEqual(
        parseEnableDirective('worker'),
        { spec: 'worker', alias: undefined, noWait: false }
    );
    assert.deepEqual(
        parseEnableDirective('worker no-wait'),
        { spec: 'worker', alias: undefined, noWait: true }
    );
    assert.deepEqual(
        parseEnableDirective('worker global no-wait'),
        { spec: 'worker global', alias: undefined, noWait: true }
    );
    assert.deepEqual(
        parseEnableDirective('worker devel repo no-wait'),
        { spec: 'worker devel repo', alias: undefined, noWait: true }
    );
    assert.deepEqual(
        parseEnableDirective('worker global no-wait as ai'),
        { spec: 'worker global', alias: 'ai', noWait: true }
    );
    assert.deepEqual(
        parseEnableDirective('worker global as ai no-wait'),
        { spec: 'worker global', alias: 'ai', noWait: true }
    );
    assert.deepEqual(
        parseEnableDirective('worker No-Wait'),
        { spec: 'worker', alias: undefined, noWait: true }
    );
});

test('parseEnableDirective accepts object entries with profile overrides', () => {
    assert.deepEqual(
        parseEnableDirective({
            agent: 'proxies/soul-gateway',
            profile: 'Embedded',
        }),
        {
            spec: 'proxies/soul-gateway',
            alias: undefined,
            noWait: false,
            profile: 'embedded',
        }
    );
    assert.deepEqual(
        parseEnableDirective({
            agent: 'worker global no-wait as ai',
            profile: 'embedded',
        }),
        {
            spec: 'worker global',
            alias: 'ai',
            noWait: true,
            profile: 'embedded',
        }
    );
});

test('resolveWorkspaceDependencyGraph records no-wait metadata on the requesting edge only', () => {
    writeManifest('nw', 'leaf', { container: 'node:20-alpine' });
    writeManifest('nw', 'worker', {
        container: 'node:20-alpine',
        enable: ['nw/leaf']
    });
    writeManifest('nw', 'app', {
        container: 'node:20-alpine',
        enable: ['nw/worker no-wait', 'nw/leaf']
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'nw/app' });
    const appNode = graph.nodes.get('nw/app');
    const workerNode = graph.nodes.get('nw/worker');

    // The no-wait modifier rides the explicit edge from app -> worker.
    assert.equal(appNode.dependencyEdges.get('nw/worker').noWait, true);
    // The leaf edge from app stays blocking even though leaf is also reached
    // (blockingly) through the worker.
    assert.equal(appNode.dependencyEdges.get('nw/leaf').noWait, false);
    // The worker's own edge to leaf is unrelated to the app -> worker decoration.
    assert.equal(workerNode.dependencyEdges.get('nw/leaf').noWait, false);
});

test('classifyDependencyGraphWaitMode treats reachability through no-wait edges as no-wait', () => {
    writeManifest('cls', 'leaf', { container: 'node:20-alpine' });
    writeManifest('cls', 'opt', {
        container: 'node:20-alpine',
        enable: ['cls/leaf']
    });
    writeManifest('cls', 'critical', {
        container: 'node:20-alpine',
        enable: ['cls/leaf']
    });
    writeManifest('cls', 'app', {
        container: 'node:20-alpine',
        enable: ['cls/critical', 'cls/opt no-wait']
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'cls/app' });
    const { blocking, noWait } = classifyDependencyGraphWaitMode(graph);

    assert.ok(blocking.has('cls/app'));
    assert.ok(blocking.has('cls/critical'));
    // leaf has a blocking path through critical, so it stays blocking even
    // though there is also a no-wait path through opt.
    assert.ok(blocking.has('cls/leaf'));
    assert.ok(noWait.has('cls/opt'));
    assert.equal(noWait.has('cls/leaf'), false);
});

test('classifyDependencyGraphWaitMode marks pure no-wait subtrees as no-wait', () => {
    writeManifest('sub', 'innerLeaf', { container: 'node:20-alpine' });
    writeManifest('sub', 'optWorker', {
        container: 'node:20-alpine',
        enable: ['sub/innerLeaf']
    });
    writeManifest('sub', 'app', {
        container: 'node:20-alpine',
        enable: ['sub/optWorker no-wait']
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'sub/app' });
    const { blocking, noWait } = classifyDependencyGraphWaitMode(graph);

    assert.ok(blocking.has('sub/app'));
    assert.ok(noWait.has('sub/optWorker'));
    // innerLeaf is reachable only through the no-wait edge to optWorker.
    assert.ok(noWait.has('sub/innerLeaf'));
    assert.equal(blocking.has('sub/optWorker'), false);
    assert.equal(blocking.has('sub/innerLeaf'), false);
});

test('classifyDependencyGraphWaitMode prefers blocking when two parents disagree', () => {
    writeManifest('mix', 'shared', { container: 'node:20-alpine' });
    writeManifest('mix', 'parentA', {
        container: 'node:20-alpine',
        enable: ['mix/shared no-wait']
    });
    writeManifest('mix', 'parentB', {
        container: 'node:20-alpine',
        enable: ['mix/shared']
    });
    writeManifest('mix', 'app', {
        container: 'node:20-alpine',
        enable: ['mix/parentA', 'mix/parentB']
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'mix/app' });
    const { blocking } = classifyDependencyGraphWaitMode(graph);

    // shared has one blocking parent (parentB) and one no-wait parent
    // (parentA); the blocking path wins so shared stays in the blocking set.
    assert.ok(blocking.has('mix/shared'));
});

test('AssistOSExplorer-shaped wiring routes the LiveKit AI worker as no-wait while truncating its inverse edge', () => {
    // Mirrors the shipped consumer wiring: webmeetAgent declares the optional
    // LiveKit AI worker with `no-wait`, and the worker's own manifest still
    // lists webmeetAgent so it can be enabled standalone. Cycle truncation
    // drops the inverse edge cleanly so the worker stays in the no-wait set.
    writeManifest('AchillesIDE', 'liveKitServerAgent', { container: 'node:20' });
    writeManifest('AchillesIDE', 'webmeetLivekitAiAgent', {
        container: 'node:20',
        enable: ['AchillesIDE/liveKitServerAgent', 'webmeetAgent global']
    });
    writeManifest('AchillesIDE', 'webmeetAgent', {
        container: 'node:20',
        enable: ['AchillesIDE/liveKitServerAgent', 'webmeetLivekitAiAgent global no-wait']
    });
    writeManifest('AchillesIDE', 'explorer', {
        container: 'node:20',
        enable: ['webmeetAgent global']
    });

    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));
    let graph;
    try {
        graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'AchillesIDE/explorer' });
    } finally {
        console.error = originalError;
    }

    const { blocking, noWait } = classifyDependencyGraphWaitMode(graph);
    assert.deepEqual(
        Array.from(blocking).sort(),
        ['AchillesIDE/explorer', 'AchillesIDE/liveKitServerAgent', 'AchillesIDE/webmeetAgent']
    );
    assert.deepEqual(Array.from(noWait), ['AchillesIDE/webmeetLivekitAiAgent']);
    // The inverse edge from the LiveKit AI worker back to webmeetAgent must be
    // truncated by the existing cycle handling, not promoted to a hard error.
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Dependency cycle detected:/);
});

test('resolveWorkspaceDependencyGraph resolves profile-specific enable[] for semantic profiles', () => {
    const profilePath = path.join(tempDir, '.ploinky', 'profile');
    fs.mkdirSync(path.dirname(profilePath), { recursive: true });
    fs.writeFileSync(profilePath, 'embedded');

    writeManifest('proxies', 'soul-gateway', {
        container: 'node:20-slim',
        profiles: {
            default: {},
            embedded: {},
        },
    });
    writeManifest('AchillesIDE', 'explorer-semantic', {
        container: 'node:20',
        enable: ['demo/leaf'],
        profiles: {
            default: {},
            embedded: {
                enable: ['proxies/soul-gateway'],
            },
        },
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'AchillesIDE/explorer-semantic' });
    assert.ok(graph.nodes.has('proxies/soul-gateway'));
    assert.ok(graph.nodes.has('demo/leaf'));
    assert.ok(graph.nodes.get('AchillesIDE/explorer-semantic').dependencies.has('proxies/soul-gateway'));

    fs.writeFileSync(profilePath, 'dev');
});

test('resolveWorkspaceDependencyGraph uses default profile enable[] when active profile is absent', (t) => {
    const profilePath = path.join(tempDir, '.ploinky', 'profile');
    fs.mkdirSync(path.dirname(profilePath), { recursive: true });
    fs.writeFileSync(profilePath, 'embedded');
    t.after(() => fs.writeFileSync(profilePath, 'default'));

    writeManifest('basic', 'default-profile-provider', {
        container: 'node:20-slim',
        profiles: {
            default: {},
        },
    });
    writeManifest('AchillesIDE', 'explorer-default-profile-enable', {
        container: 'node:20',
        profiles: {
            default: {
                enable: ['basic/default-profile-provider global'],
            },
        },
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'AchillesIDE/explorer-default-profile-enable' });

    assert.ok(graph.nodes.has('basic/default-profile-provider'));
    assert.ok(
        graph.nodes
            .get('AchillesIDE/explorer-default-profile-enable')
            .dependencies
            .has('basic/default-profile-provider')
    );
});

test('resolveWorkspaceDependencyGraph records dependency-local profile overrides', () => {
    writeManifest('profileEdge', 'worker', {
        container: 'node:20',
        profiles: {
            default: {},
            embedded: {},
        },
    });
    writeManifest('profileEdge', 'app', {
        container: 'node:20',
        enable: [
            {
                agent: 'profileEdge/worker',
                profile: 'embedded',
            },
        ],
    });

    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'profileEdge/app' });
    assert.equal(graph.nodes.get('profileEdge/worker').profile, 'embedded');
});

test('resolveWorkspaceDependencyGraph still truncates cycles instead of throwing', () => {
    writeManifest('cycleTrunc', 'a', {
        container: 'node:20-alpine',
        enable: ['cycleTrunc/b']
    });
    writeManifest('cycleTrunc', 'b', {
        container: 'node:20-alpine',
        enable: ['cycleTrunc/a']
    });

    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));
    try {
        const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'cycleTrunc/a' });
        assert.deepEqual(
            topologicallyGroupDependencyGraph(graph),
            [['cycleTrunc/b'], ['cycleTrunc/a']]
        );
    } finally {
        console.error = originalError;
    }

    assert.equal(errors.length, 1);
    assert.match(errors[0], /Dependency cycle detected/);
});

test('no-wait scheduling rejects a graph deeper than the worker wave-index contract', () => {
    const runStartedAtMs = SCHEDULE_RUN_STARTED_AT_MS;
    const buildWaves = (count) => Array.from({ length: count }, (_, index) => [{
        registryName: `container-${index}`,
        node: {
            id: `demo/${index}`,
            dependencies: new Set(index ? [`demo/${index - 1}`] : []),
        },
    }]);
    const deepest = buildNoWaitLaunchSchedule(buildWaves(1024), {
        runId: SCHEDULE_RUN_ID,
        runStartedAtMs,
        runningDir: tempDir,
    });
    assert.equal(deepest[1023][0].waveIndex, 1023, 'the last supported wave must still schedule');

    // The parent must fail loudly instead of spawning a worker that would
    // exit before publishing any status and stall every later wave.
    assert.throws(
        () => buildNoWaitLaunchSchedule(buildWaves(1025), {
            runId: SCHEDULE_RUN_ID,
            runStartedAtMs,
            runningDir: tempDir,
        }),
        /exceeds the supported maximum of 1024/,
    );
});

test('no-wait scheduling rejects a barrier larger than the worker contract accepts', () => {
    const runStartedAtMs = SCHEDULE_RUN_STARTED_AT_MS;
    // Barriers now carry only direct dependencies, so the limit is reached by
    // one worker declaring more dependencies than the worker contract accepts.
    const wideWave = Array.from({ length: 1025 }, (_, index) => ({
        registryName: `wide-${index}`,
        node: { id: `demo/wide-${index}`, dependencies: new Set() },
    }));
    const dependentOn = (count) => [{
        registryName: 'dependent',
        node: {
            id: 'demo/dependent',
            dependencies: new Set(wideWave.slice(0, count).map(({ node }) => node.id)),
        },
    }];
    assert.throws(
        () => buildNoWaitLaunchSchedule([wideWave, dependentOn(1025)], {
            runId: SCHEDULE_RUN_ID,
            runStartedAtMs,
            runningDir: tempDir,
        }),
        /barrier entries, which exceeds the supported maximum of 1024/,
    );

    // The largest supported barrier still schedules.
    const schedule = buildNoWaitLaunchSchedule([wideWave, dependentOn(1024)], {
        runId: SCHEDULE_RUN_ID,
        runStartedAtMs,
        runningDir: tempDir,
    });
    assert.equal(schedule[1][0].waitForStatuses.length, 1024);
});

test('no-wait scheduling rejects a barrier reference that is not in an earlier wave', () => {
    // A direct dependency recorded in the same or a later wave would make the
    // worker exit during argument parsing without publishing a status.
    const waves = [
        [{ registryName: 'first', node: { id: 'demo/first', dependencies: new Set() } }],
        [
            { registryName: 'peer', node: { id: 'demo/peer', dependencies: new Set() } },
            {
                registryName: 'same-wave-dep',
                node: { id: 'demo/same-wave-dep', dependencies: new Set(['demo/peer']) },
            },
        ],
    ];
    assert.throws(
        () => buildNoWaitLaunchSchedule(waves, {
            runId: SCHEDULE_RUN_ID,
            runStartedAtMs: SCHEDULE_RUN_STARTED_AT_MS,
            runningDir: tempDir,
        }),
        /in wave 1 at 'demo\/peer' in wave 1/,
    );
});

test('a no-wait worker is never gated behind a prior-wave peer it does not depend on', () => {
    // Regression for a measured deployment stall: soul-gateway, whose only
    // dependency is default-local-llm, waited on an unrelated onlyOffice launch
    // in the same prior wave and lost minutes to it.
    const entry = (id, registryName, dependencies = []) => ({
        registryName,
        node: { id, dependencies: new Set(dependencies) },
    });
    const schedule = buildNoWaitLaunchSchedule([
        [entry('demo/llm', 'container-llm'), entry('demo/office', 'container-office')],
        [entry('demo/gateway', 'container-gateway', ['demo/llm'])],
    ], {
        runId: SCHEDULE_RUN_ID,
        runStartedAtMs: SCHEDULE_RUN_STARTED_AT_MS,
        runningDir: tempDir,
    });

    const gatewayBarrier = schedule[1][0].waitForStatuses;
    assert.deepEqual(
        gatewayBarrier.map(({ nodeId }) => nodeId),
        ['demo/llm'],
        'only the declared dependency may gate the launch',
    );
    assert.ok(
        !gatewayBarrier.some(({ nodeId }) => nodeId === 'demo/office'),
        'an unrelated prior-wave peer must never appear in the barrier',
    );
    assert.ok(
        gatewayBarrier.every(({ directDependency }) => directDependency === true),
        'every remaining barrier entry is a real dependency',
    );
});

test('latched fixture cleanup failure runs once and preserves its evidence', () => {
    const cleanupFunctions = fileURLToPath(new URL(
        '../test-functions/workspace_dependency_startup_tests.sh',
        import.meta.url,
    ));
    const probeRoot = fs.mkdtempSync(path.join(tempDir, 'latched-cleanup-'));
    const callsFile = path.join(probeRoot, 'calls');
    const evidenceFile = path.join(probeRoot, 'preserved-evidence');
    const workspace = path.join(probeRoot, 'workspace');
    fs.mkdirSync(workspace);

    const probe = spawnSync('/bin/bash', [
        '-c',
        String.raw`
set -euo pipefail
source "$1"
cleanup_calls_file="$2"
cleanup_evidence_file="$3"
cleanup_workspace="$4"
fast_graph_cleanup_latched_workspace() {
  printf 'call\n' >>"$cleanup_calls_file"
  printf 'preserved\n' >"$cleanup_evidence_file"
  return 1
}
(
  trap 'fast_graph_cleanup_latched_workspace "$cleanup_workspace"' EXIT
  if fast_graph_finish_latched_workspace "$cleanup_workspace"; then
    exit 41
  fi
)
[[ $(wc -l <"$cleanup_calls_file") -eq 1 ]]
[[ -f "$cleanup_evidence_file" ]]
[[ -d "$cleanup_workspace" ]]
`,
        'latched-cleanup-test',
        cleanupFunctions,
        callsFile,
        evidenceFile,
        workspace,
    ], {
        encoding: 'utf8',
    });

    assert.equal(probe.status, 0, probe.stderr || probe.stdout);
    assert.equal(fs.readFileSync(callsFile, 'utf8'), 'call\n');
    assert.equal(fs.readFileSync(evidenceFile, 'utf8'), 'preserved\n');
});

test('latched fixture cleanup accepts an empty prelaunch workspace under Bash nounset', () => {
    const cleanupFunctions = fileURLToPath(new URL(
        '../test-functions/workspace_dependency_startup_tests.sh',
        import.meta.url,
    ));
    const workspace = fs.mkdtempSync(path.join(tempDir, 'latched-prelaunch-'));
    const probe = spawnSync('/bin/bash', [
        '-c',
        String.raw`
set -euo pipefail
source "$1"
ploinky() { return 0; }
fast_graph_cleanup_latched_workspace "$2"
[[ ! -e "$2" ]]
`,
        'latched-prelaunch-test',
        cleanupFunctions,
        workspace,
    ], {
        encoding: 'utf8',
    });

    assert.equal(probe.status, 0, probe.stderr || probe.stdout);
    assert.equal(fs.existsSync(workspace), false);
});

// The product persists the RESOLVED profile on every agent record, which is 'default' for a manifest that declares no
// profiles, and hands it back as an explicit root profile (hardware Apply does). The graph must resolve it exactly as
// the profile service does, and keep refusing every other name it does not know.
test('resolveWorkspaceDependencyGraph resolves an explicit default profile on a manifest that declares no profiles', () => {
    writeManifest('implicitDefault', 'plain', { container: 'node:20-alpine' });
    writeManifest('implicitDefault', 'emptyProfiles', { container: 'node:20-alpine', profiles: {} });
    for (const agent of ['plain', 'emptyProfiles']) {
        const ref = `implicitDefault/${agent}`;
        for (const rootProfile of ['default', 'DEFAULT', ' default ']) {
            const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: ref, rootProfile });
            assert.equal(graph.nodes.get(ref).profile, 'default', `${agent} with '${rootProfile}'`);
        }
        assert.equal(resolveWorkspaceDependencyGraph({ staticAgentRef: ref }).nodes.get(ref).profile, 'default', `${agent}: no profile asked`);
        // Any other explicit name on such a manifest is still refused, with the same message.
        assert.throws(() => resolveWorkspaceDependencyGraph({ staticAgentRef: ref, rootProfile: 'gpu' }), new RegExp(`profile 'gpu' is not defined by ${ref}; available profiles: \\(none\\)`));
    }
});

test('resolveWorkspaceDependencyGraph keeps refusing an undeclared explicit profile of a manifest that declares profiles', () => {
    writeManifest('declaredProfiles', 'app', { container: 'node:20-alpine', profiles: { default: {}, dev: {} } });
    assert.equal(resolveWorkspaceDependencyGraph({ staticAgentRef: 'declaredProfiles/app', rootProfile: 'dev' }).nodes.get('declaredProfiles/app').profile, 'dev');
    assert.equal(resolveWorkspaceDependencyGraph({ staticAgentRef: 'declaredProfiles/app', rootProfile: 'default' }).nodes.get('declaredProfiles/app').profile, 'default');
    assert.throws(() => resolveWorkspaceDependencyGraph({ staticAgentRef: 'declaredProfiles/app', rootProfile: 'gpu' }), /profile 'gpu' is not defined by declaredProfiles\/app; available profiles: default, dev/);
    // Declared profiles without 'default' do not make 'default' implicit.
    writeManifest('declaredProfiles', 'noDefault', { container: 'node:20-alpine', profiles: { dev: {} } });
    assert.throws(() => resolveWorkspaceDependencyGraph({ staticAgentRef: 'declaredProfiles/noDefault', rootProfile: 'default' }), /profile 'default' is not defined by declaredProfiles\/noDefault; available profiles: dev/);
});

test('resolveWorkspaceDependencyGraph resolves an explicit default on a profile-less dependency and refuses another name', () => {
    writeManifest('depDefault', 'leaf', { container: 'node:20-alpine' });
    writeManifest('depDefault', 'app', { container: 'node:20-alpine', enable: [{ agent: 'depDefault/leaf', profile: 'default' }] });
    const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'depDefault/app' });
    assert.equal(graph.nodes.get('depDefault/leaf').profile, 'default');
    writeManifest('depDefault', 'strict', { container: 'node:20-alpine', enable: [{ agent: 'depDefault/leaf', profile: 'gpu' }] });
    assert.throws(() => resolveWorkspaceDependencyGraph({ staticAgentRef: 'depDefault/strict' }), /profile 'gpu' is not defined by depDefault\/leaf; available profiles: \(none\)/);
    // The same dependency reached again with an explicit default agrees with its first resolution (no profile conflict).
    writeManifest('depDefault', 'twice', { container: 'node:20-alpine', enable: ['depDefault/leaf', { agent: 'depDefault/leaf', profile: 'default' }] });
    assert.equal(resolveWorkspaceDependencyGraph({ staticAgentRef: 'depDefault/twice' }).nodes.get('depDefault/leaf').profile, 'default');
});

// The live fixture's shape: a profile-less root that enables two profile-less agents, every registry record carrying the
// resolved profile 'default' (what the product persists), the root's handed back as an explicit root profile (Apply).
test('resolveWorkspaceDependencyGraph resolves a profile-less root and the two profile-less agents it enables to default from registry records', () => {
    for (const name of ['probe', 'peer', 'cpu']) writeManifest('liveShape', name, { container: 'node:20-alpine', ...(name === 'probe' ? { enable: ['liveShape/peer', 'liveShape/cpu'] } : {}) });
    const record = (name, index) => ({ type: 'agent', repoName: 'liveShape', agentName: name, instanceId: `i-${name}`, enableGeneration: `g-${name}`, containerId: String(index + 1).repeat(64), profile: 'default' });
    const registry = Object.fromEntries(['probe', 'peer', 'cpu'].map((name, index) => [`ploinky_liveShape_${name}`, record(name, index)]));
    for (const rootProfile of ['default', '']) {
        const graph = resolveWorkspaceDependencyGraph({ staticAgentRef: 'liveShape/probe', registry, rootAlias: '', rootProfile });
        assert.deepEqual([...graph.nodes.keys()].sort(), ['liveShape/cpu', 'liveShape/peer', 'liveShape/probe'], `root profile '${rootProfile}'`);
        for (const node of graph.nodes.values()) assert.equal(node.profile, 'default', `${node.agentRef} with root profile '${rootProfile}'`);
    }
});
