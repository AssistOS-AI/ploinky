import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { reinstallAgent } from '../../cli/commands/workspaceUtil.js';

// Execute the command body with runtime boundaries replaced, so recovery can
// be tested without installing agents or mutating a real workspace.
function fixture({ runtime = 'docker', running = false, active = true, failure, enabled = true, changedRegistration = false,
    routerRunning = true, routerFailure = null, ambiguous = false, settlementFailure = false, applied = true, draining = false,
    sourcesCurrent = true, missingSource = false, unreadableManifest = false, probeFails = false } = {}) {
    let resolutions = 0;
    let routerReady = routerRunning;
    const calls = [];
    const errors = [];
    const rebuild = [];
    const record = {
        containerName: 'workspace-example',
        record: { repoName: 'repo', agentName: 'example', alias: 'chosen-name', profile: 'local',
            instanceId: 'old-instance', enableGeneration: 'old-generation' },
    };
    const manifest = { runtime };
    const result = { containerName: 'replacement-example', hostPort: 0 };
    const endpoint = { mode: 'bridge' };
    const capability = {};
    const routerChild = { pid: 123, unref() { calls.push(['router-unref']); } };
    const context = {
        path,
        __dirname: '/ploinky/cli/commands',
        RUNNING_DIR: '/workspace/.ploinky/running',
        console: { log() {}, warn() {}, error(message) { errors.push(message); } },
        resolvePersistedRouterPort: () => 8080,
        agentsSvc: { resolveEnabledAgentRecord: () => {
            resolutions += 1;
            if (ambiguous) throw new Error("agent reference 'chosen-name' is ambiguous");
            if (!enabled) return null;
            return changedRegistration && resolutions > 1
                ? { ...record, record: { ...record.record, enableGeneration: 'concurrent-generation' } }
                : record;
        } },
        utils: { findAgent(name) {
            assert.equal(enabled, true, 'unregistered targets must not reach runtime lookup');
            assert.equal(name, 'repo/example');
            if (missingSource) throw new Error("Agent 'repo/example' not found.");
            return { repo: 'repo', shortAgentName: 'example', manifestPath: '/repos/repo/example/manifest.json' };
        } },
        resolveAgentRepositoryName(agentPath) {
            assert.equal(agentPath, '/repos/repo/example');
            return 'repo';
        },
        fs: {
            readFileSync: () => { if (unreadableManifest) throw new Error('EACCES: manifest'); return JSON.stringify(manifest); },
            mkdirSync(directory, options) {
                assert.equal(directory, '/workspace/.ploinky/running');
                assert.equal(options.recursive, true);
            },
            writeFileSync(file, content) {
                assert.equal(file, '/workspace/.ploinky/running/router.pid');
                assert.equal(content, '123');
            },
        },
        spawnWatchdog(script, port, pidFile) {
            calls.push(['router-spawn']);
            assert.equal(script, '/ploinky/cli/server/Watchdog.js');
            assert.equal(port, 8080);
            assert.equal(pidFile, '/workspace/.ploinky/running/router.pid');
            if (routerFailure === 'spawn') throw new Error('Router spawn failed');
            return routerChild;
        },
        async waitForRouterReady(port, child) {
            calls.push(['router-readiness']);
            assert.equal(port, 8080);
            assert.equal(child, routerChild);
            if (routerFailure === 'readiness') throw new Error('Router readiness failed');
            routerReady = true;
        },
        resolveManifestRouterEndpoint: () => endpoint,
        admitDirectAgentRuntimeManifest: () => ({ runtimeAdmission: 'admitted' }),
        getRuntimeForAgent: () => runtime,
        isSandboxRuntime: value => ['bwrap', 'seatbelt'].includes(value),
        isBwrapProcessRunning: () => running,
        dockerSvc: {
            assertAgentServiceNotDraining(name) {
                assert.equal(name, record.containerName);
                if (!draining) return;
                throw Object.assign(new Error(`agent '${name}' still requires an acknowledged targeted drain; automatic replacement is blocked`), {
                    code: 'PLOINKY_AGENT_DRAINING',
                });
            },
            getAgentContainerName: () => assert.fail('must preserve registered target'),
            isContainerRunning: () => running,
            removeAgentContainerForRecreate(name) { calls.push(['remove', name]); },
            async ensureAgentService(name, suppliedManifest, agentPath, options) {
                calls.push(['prepare', name]);
                assert.equal(routerReady, true, 'Router attestation must be available before runtime preparation');
                assert.equal(options.containerName, record.containerName);
                assert.equal(options.alias, 'chosen-name');
                assert.equal(options.forceRecreate, true);
                assert.equal(options.routerEndpoint, endpoint);
                assert.equal(options.runtimeAdmission, 'admitted');
                assert.equal(options.networkLifecycleCapability, capability);
                assert.equal(options.stageAlongsidePredecessor, active && sourcesCurrent);
                if (failure === 'install') throw new Error('install failed');
                return result;
            },
        },
        withHeldOrAcquiredWorkspaceMutationLease: async (options, callback) => {
            assert.equal(options.operation, 'reinstall');
            return callback('workspace-lease');
        },
        retireAbandonedAgentPreparation(name, options) {
            assert.equal(name, record.containerName);
            assert.equal(options.workspaceMutationLease, 'workspace-lease');
            assert.equal(options.networkLifecycleCapability, capability);
        },
        withMaintenanceLock: async (name, options, callback) => {
            assert.equal(name, record.containerName);
            assert.equal(options.operation, 'reinstall');
            return callback();
        },
        withNetworkLifecycleLock: async callback => callback(capability),
        readEdgeRoutingSelection: () => ({ selector: { state: active ? 'active' : 'inactive' } }),
        assertActiveEdgeRoutingSourcesCurrent() {
            if (sourcesCurrent) return {};
            throw Object.assign(new Error('edge routing sources changed since the active generation was selected'), {
                code: 'EDGE_GENERATION_SOURCE_CHANGED',
            });
        },
        buildRelayReadinessRoute: ({ route }) => route,
        waitForManifestReadiness: async ({ route }) => {
            calls.push(['readiness', route.container]);
            if (failure === 'readiness') throw new Error('readiness failed');
        },
        activatePreparedRuntimeAfterReadiness: async options => {
            assert.equal(options.result, result);
            assert.equal(options.routeKey, 'chosen-name');
            calls.push(['activate', options.result.containerName]);
        },
        cleanupFailedPreparedRuntime: (value, error) => calls.push(['cleanup', value, error.message]),
        execSync: () => {
            if (!routerRunning || probeFails) throw new Error('Router is stopped');
            return Buffer.from('123');
        },
        issueDependencyRebuildRequest(name, options) {
            assert.equal(name, record.containerName);
            assert.equal(options.lease, 'workspace-lease');
            rebuild.push(['request', name]);
            return { registration: name, token: 'rebuild-token', reused: false };
        },
        settleDependencyRebuildRequest(name, token, options) {
            assert.equal(name, record.containerName);
            assert.equal(token, 'rebuild-token');
            rebuild.push([options.outcome, options.error?.message || null]);
            if (settlementFailure && options.outcome === 'admitted') throw new Error('rebuild state write failed');
        },
        runtimeCarriesRebuildToken: () => applied,
        reportDependencyCollection: (value) => value,
        collectDependencyObjectsAfterAdmission(options) {
            assert.equal(options.lease, 'workspace-lease');
            rebuild.push(['collect', options.reason]);
        },
    };
    return { run: vm.runInNewContext(`(${reinstallAgent.toString()})`, context), calls, errors, result, rebuild };
}

for (const runtime of ['docker', 'bwrap', 'seatbelt']) {
    for (const active of [false, true]) {
        test(`reinstall recovers an enabled ${runtime} agent with no running runtime; routing active=${active}`, async () => {
            const { run, calls, errors } = fixture({ runtime, active });
            await run('chosen-name');
            assert.deepEqual(calls.filter(([step]) => step !== 'remove'), [
                ['prepare', 'example'], ['readiness', 'replacement-example'], ['activate', 'replacement-example'],
            ]);
            assert.deepEqual(calls.filter(([step]) => step === 'remove'),
                runtime === 'docker' && !active ? [['remove', 'workspace-example']] : []);
            assert.deepEqual(errors, []);
        });
    }
}

test('reinstall after a routed manifest edit replaces the runtime instead of staging it beside the active generation', async () => {
    const { run, calls, errors } = fixture({ active: true, sourcesCurrent: false });
    await run('chosen-name');
    assert.deepEqual(calls, [
        ['remove', 'workspace-example'], ['prepare', 'example'], ['readiness', 'replacement-example'], ['activate', 'replacement-example'],
    ]);
    assert.deepEqual(errors, []);
});

test('reinstall fails, rather than returning, when its source or manifest is gone', async () => {
    for (const [options, expected] of [[{ missingSource: true }, /not found/], [{ unreadableManifest: true }, /EACCES/]]) {
        const { run, calls, errors, rebuild } = fixture(options);
        await assert.rejects(run('chosen-name'), expected);
        assert.deepEqual(calls, []);
        assert.deepEqual(rebuild, []);
        assert.equal(errors.length, 1);
    }
});

test('a reinstall asked for by the Router neither probes for nor starts a Router', async () => {
    const { run, calls } = fixture({ probeFails: true });
    await run('chosen-name', { routerRunning: true });
    assert.deepEqual(calls.map(([step]) => step), ['prepare', 'readiness', 'activate']);
});

test('reinstall still recreates an already running agent', async () => {
    const { run, calls } = fixture({ running: true });
    await run('chosen-name');
    assert.deepEqual(calls.map(([step]) => step), ['prepare', 'readiness', 'activate']);
});

for (const runtime of ['podman', 'docker', 'bwrap', 'seatbelt']) {
    for (const active of [false, true]) {
        test(`reinstall starts a stopped Router before replacing a ${runtime} runtime; routing active=${active}`, async () => {
            const { run, calls } = fixture({ runtime, active, routerRunning: false });
            await run('chosen-name');
            assert.deepEqual(calls.filter(([step]) => step !== 'remove').map(([step]) => step), [
                'router-spawn', 'router-unref', 'router-readiness', 'prepare', 'readiness', 'activate',
            ]);
            const removal = calls.findIndex(([step]) => step === 'remove');
            if (removal !== -1) assert.ok(removal > calls.findIndex(([step]) => step === 'router-readiness'));
        });
    }
}

for (const routerFailure of ['spawn', 'readiness']) {
    test(`Router ${routerFailure} failure preserves the old runtime and prevents replacement`, async () => {
        const { run, calls } = fixture({ active: false, routerRunning: false, routerFailure });
        await assert.rejects(run('chosen-name'), { message: `Router ${routerFailure} failed` });
        assert.equal(calls.some(([step]) => ['remove', 'prepare', 'readiness', 'activate'].includes(step)), false);
        assert.deepEqual(calls.at(-1), ['cleanup', null, `Router ${routerFailure} failed`]);
    });
}

for (const failure of ['install', 'readiness']) {
    test(`failed recovery propagates ${failure} failure and never activates`, async () => {
        const { run, calls, result } = fixture({ failure });
        await assert.rejects(run('chosen-name'), { message: `${failure} failed` });
        assert.equal(calls.some(([step]) => step === 'activate'), false);
        assert.deepEqual(calls.at(-1), ['cleanup', failure === 'install' ? null : result, `${failure} failed`]);
    });
}

test('reinstall rejects an empty target before attempting recovery', async () => {
    const { run, calls } = fixture();
    await assert.rejects(run(''), /Usage: reinstall/);
    assert.deepEqual(calls, []);
});

test('reinstall rejects an unregistered target instead of creating a new installation', async () => {
    const { run, calls } = fixture({ enabled: false });
    await assert.rejects(run('chosen-name'), /is not enabled/);
    assert.deepEqual(calls, []);
});


test('reinstall revalidates the enabled identity after waiting for the workspace lease', async () => {
    const { run, calls } = fixture({ changedRegistration: true });
    await assert.rejects(run('chosen-name'), /changed while waiting for reinstall/);
    assert.deepEqual(calls.map(([step]) => step), ['cleanup']);
});

test('reinstall issues one desired rebuild request after revalidation and admits it only after activation', async () => {
    const { run, calls, rebuild } = fixture();
    await run('chosen-name');
    assert.deepEqual(calls.map(([step]) => step), ['prepare', 'readiness', 'activate']);
    assert.deepEqual(rebuild, [['request', 'workspace-example'], ['admitted', null], ['collect', 'reinstall']]);
});

for (const failure of ['install', 'readiness']) {
    test(`a failed ${failure} keeps the admitted generation and records the desired request failure`, async () => {
        const { run, rebuild } = fixture({ failure });
        await assert.rejects(run('chosen-name'), { message: `${failure} failed` });
        assert.deepEqual(rebuild, [['request', 'workspace-example'], ['failed', `${failure} failed`]], 'no admission, no collection');
    });
}

test('reinstall of an ambiguous reference fails before any state change', async () => {
    const { run, calls, rebuild } = fixture({ ambiguous: true });
    await assert.rejects(run('chosen-name'), /ambiguous/);
    assert.deepEqual(calls, []);
    assert.deepEqual(rebuild, []);
});

test('a registration that changed while waiting never receives a rebuild request', async () => {
    const { run, rebuild } = fixture({ changedRegistration: true });
    await assert.rejects(run('chosen-name'), /changed while waiting for reinstall/);
    assert.deepEqual(rebuild, []);
});

// Removing the stopped predecessor of a refused targeted drain would leave no
// runtime and let a later restart replace it without any acknowledgement.
for (const active of [false, true]) {
    test(`reinstall refuses a draining predecessor before any rebuild request or removal; routing active=${active}`, async () => {
        const { run, calls, rebuild } = fixture({ draining: true, active });
        await assert.rejects(run('chosen-name'), { code: 'PLOINKY_AGENT_DRAINING' });
        assert.deepEqual(calls.map(([step]) => step), ['cleanup']);
        assert.deepEqual(rebuild, []);
    });
}

for (const options of [{ settlementFailure: true }, { applied: false }]) {
    test(`an activated reinstall reports settlement failure without destroying the admitted runtime (${JSON.stringify(options)})`, async () => {
        const { run, calls, rebuild } = fixture(options);
        await assert.rejects(run('chosen-name'), { code: 'PLOINKY_DEPS_REBUILD_RECOVERY_REQUIRED' });
        assert.equal(calls.some(([step]) => step === 'activate'), true);
        assert.equal(calls.some(([step]) => step === 'cleanup'), false);
        assert.equal(rebuild.some(([step]) => step === 'collect'), false);
    });
}
