import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMutationAdmission } from '../../cli/utils/runtime/mutationAdmission.mjs';
import { NETWORK_LABELS, workspaceNetworkIdentity } from '../../cli/sandbox/networkIdentity.js';
import { NETWORK_SCHEMA_VERSION } from '../../cli/sandbox/networkContract.js';
import { removeExactRegisteredContainer } from '../../cli/sandbox/docker/containerFleet.js';
import { writeRuntimePredecessor } from '../../cli/sandbox/runtimePredecessorStore.js';

test('a failed whole update returns exit 3 with the running instance replaced and the stopped instance still down', async t => {
    const { runAgentUpdate } = await import('../../cli/commands/agentUpdate/runner.mjs');
    const effects = await import('../../cli/commands/agentUpdate/runtimeEffects.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-stopped-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const admission = createMutationAdmission({ dataDir: path.join(root, '.ploinky/data'),
        identify: () => ({ scope: 'host', ownerScope: 'namespace', runtime: 'fixture', pid: 1, start: '1' }) });
    const opId = '7'.repeat(32);
    const identity = (key, id, image, generation = '1') => ({ instanceId: key, enableGeneration: generation, containerId: id, imageId: image });
    const original = { running: identity('running', 'old-container', 'old-image'), stopped: identity('stopped', null, null) };
    const observed = structuredClone(original);
    const images = { running: { running: 'old-image', stopped: null }, selected: { running: 'new-image', stopped: 'selected-image' } };
    const plan = { kind: 'whole', instances: ['running', 'stopped'], missingDependencies: [],
        boundInputs: { runtimeIdentities: original, images } };
    const candidate = { projectedTree: 'a'.repeat(40), entries: [] };
    const rollback = { projectedTree: 'b'.repeat(40), entries: [] };
    let live = candidate;
    let launches = 0;
    const order = [];
    const candidateId = 'c'.repeat(64);
    const stoppedRuntime = {
        workspaceRoot: root,
        readWorkers: () => [],
        readRegistry: () => ({ stopped: { ...observed.stopped, type: 'agent', runtime: 'podman' } }),
        inspectSlots() {
            const physical = observed.stopped;
            return { native: { state: 'absent' }, containers: physical.containerId ? [{
                runtime: 'podman', observed: { Id: physical.containerId, Name: 'stopped', HostConfig: { Init: true }, Config: { Labels: {
                    [NETWORK_LABELS.managed]: '1', [NETWORK_LABELS.resource]: 'agent', [NETWORK_LABELS.schema]: NETWORK_SCHEMA_VERSION,
                    [NETWORK_LABELS.workspace]: workspaceNetworkIdentity(root).hash, [NETWORK_LABELS.contract]: 'a'.repeat(64),
                    [NETWORK_LABELS.instanceId]: physical.instanceId, [NETWORK_LABELS.enableGeneration]: physical.enableGeneration,
                } } },
            }] : [] };
        },
        withWorkspaceLease: (_options, run) => run(), withNetworkLock: run => run(), readCandidate: () => null,
        removeContainer(key, record, options) {
            assert.equal(key, 'stopped');
            assert.equal(record.containerId, candidateId);
            assert.equal(record.enableGeneration, '2');
            assert.equal(options.runtime, 'podman');
            observed.stopped = identity('stopped', null, null, '2');
            order.push('stop:stopped');
            return { removed: true };
        },
    };
    const api = {
        plan: request => ({ workspaceRoot: root, request, repo: 'test', entry: { name: 'test', path: root }, plan,
            instanceRepos: { running: 'test', stopped: 'test' }, candidate, rollback, live }),
        display: () => ({ kind: 'whole' }), verify() {}, verifyConsumer() {}, verifyMaterial() {},
        readPolicy: () => [], restorePolicy() {}, applyCandidate: () => [], recoverPendingWriter() {},
        observe: () => structuredClone(observed), readLive: () => live,
        restoreMaterial() { live = rollback; return live; },
        async restoreStoppedRuntimeKeys(keys, owned) {
            assert.deepEqual(keys, ['stopped']);
            assert.deepEqual(owned, [{ key: 'stopped', containerName: 'stopped', runtime: 'podman',
                instanceId: 'stopped', enableGeneration: '2' }]);
            await effects.restoreStoppedRuntimeKeys(keys, owned, stoppedRuntime);
        },
        assertStoppedRuntimeKeys(keys) {
            assert.deepEqual(keys, ['stopped']);
            effects.assertStoppedRuntimeKeys(keys, stoppedRuntime);
            order.push('prove:stopped');
        },
        async restart({ launchKeys, images: expected, beforeDowntime, beforeStart, onRuntimeLaunch }) {
            launches++;
            await beforeDowntime();
            for (const key of launchKeys) {
                order.push(`launch:${key}`);
                const containerId = key === 'stopped' ? candidateId : `${key}-container-${launches}`;
                const record = identity(key, containerId, expected[key] || 'selected-image', '2');
                await beforeStart({ key, record });
                onRuntimeLaunch?.({ key, containerName: key, runtime: 'podman', record });
                observed[key] = record;
            }
            if (launches === 1) throw new Error('readiness_failed');
        },
    };
    const result = await runAgentUpdate({ repo: 'test', agent: 'running', operationId: opId, requestSource: 'cli' },
        { workspaceRoot: root, admission, api, inspectLease: () => null });

    assert.equal(result.exit, 3, JSON.stringify(result));
    assert.deepEqual(order, ['prove:stopped', 'launch:running', 'launch:stopped', 'stop:stopped', 'launch:running', 'prove:stopped']);
    assert.equal(observed.running.containerId, 'running-container-2');
    assert.equal(observed.running.imageId, 'old-image');
    assert.equal(observed.stopped.containerId, null);
    assert.equal(admission.showReservation(), null);
});

test('stopped rollback requires the recorded OCI identity or the canonical proof of an unpublished launch', async t => {
    const { inspectStoppedRuntimeSlots, restoreStoppedRuntimeKeys } = await import('../../cli/commands/agentUpdate/stoppedRuntimes.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-stopped-proof-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const key = 'alpha';
    const observedId = 'a'.repeat(64);
    const recordedId = 'b'.repeat(64);
    const launch = { key, containerName: key, runtime: 'podman', instanceId: 'instance', enableGeneration: 'generation' };
    const registered = { ...launch, type: 'agent', repoName: 'test', agentName: key, containerId: recordedId };
    const workspace = workspaceNetworkIdentity(root);
    const controls = [];
    let record = registered;
    let receipt = null;
    const running = {
        Id: observedId, Name: key, State: { Running: true }, HostConfig: { Init: true },
        Config: { Labels: {
            [NETWORK_LABELS.managed]: '1', [NETWORK_LABELS.resource]: 'agent', [NETWORK_LABELS.schema]: NETWORK_SCHEMA_VERSION,
            [NETWORK_LABELS.workspace]: workspace.hash, [NETWORK_LABELS.contract]: 'c'.repeat(64),
            [NETWORK_LABELS.instanceId]: launch.instanceId, [NETWORK_LABELS.enableGeneration]: launch.enableGeneration,
        }, Env: [] },
    };
    let physical = structuredClone(running);
    const inspect = (_runtime, locator) => locator === key || locator === observedId ? physical : null;
    const dependencies = {
        workspaceRoot: root, readWorkers: () => [], readRegistry: () => ({ [key]: record }),
        readCandidate: () => receipt, retireCandidate() {}, withWorkspaceLease: (_options, run) => run(),
        withNetworkLock: run => run(),
        inspectSlots: (target, current, options) => inspectStoppedRuntimeSlots(target, current, {
            ...options, probeRuntime: () => 'podman', observeSandbox: () => ({ state: 'absent' }), inspect,
        }),
        removeContainer: (target, current, options) => removeExactRegisteredContainer(target, current, {
            ...options, inspect, workspaceIdentity: () => workspace, withLock: run => run(), retireRelay() {},
            control(_runtime, args) {
                controls.push(args.at(-1));
                if (args[0] === 'kill') physical.State.Running = false;
                if (args[0] === 'rm') physical = null;
                return { status: 0 };
            },
        }),
    };
    const restore = () => restoreStoppedRuntimeKeys([key], [launch], dependencies);

    await assert.rejects(restore(), /stopped_runtime_ownership_unproven/);
    assert.deepEqual(controls, []);
    record = { ...registered, containerId: 0 };
    await assert.rejects(restore(), /stopped_runtime_ownership_unproven/);
    assert.deepEqual(controls, []);
    record = registered;
    receipt = { containerId: observedId, predecessorContainerId: 'd'.repeat(64),
        registryRecord: { ...registered, containerId: observedId } };
    await assert.rejects(restore(), /stopped_runtime_ownership_unproven/);
    assert.deepEqual(controls, []);

    receipt.predecessorContainerId = recordedId;
    await restore();
    assert.deepEqual(controls.splice(0), [observedId, observedId]);
    assert.equal(physical, null);

    receipt = null;
    record = { ...registered, containerId: observedId, instanceId: 'staged', enableGeneration: 'staged-gen' };
    writeRuntimePredecessor({ containerName: key, successor: record, predecessor: { ...registered, containerId: observedId } },
        { workspaceRoot: root });
    physical = structuredClone(running);
    await restore();
    assert.deepEqual(controls.splice(0), [observedId, observedId]);
    assert.equal(physical, null);

    record = { ...registered, containerId: undefined };
    physical = structuredClone(running);
    await assert.rejects(restore(), /conflicting or missing agent launch identity/);
    assert.deepEqual(controls, []);
    physical.Config.Env = ['PLOINKY_AGENT_PRINCIPAL=agent:test/alpha', 'PLOINKY_AGENT_INSTANCE_ID=instance',
        'PLOINKY_AGENT_ENABLE_GENERATION=generation'];
    await restore();
    assert.deepEqual(controls, [observedId, observedId]);
    assert.equal(physical, null);
});

test('whole rollback refuses an incompatible stopped partition before taking the surviving graph down', async () => {
    const { restartWorkspace } = await import('../../cli/commands/agentRestart.js');
    const parent = { id: 'extra:parent', dependencies: new Set(['extra:child']) };
    const child = { id: 'extra:child', dependencies: new Set() };
    const nodes = new Map([[parent.id, parent], [child.id, child]]);
    const actions = [];
    const action = name => () => { actions.push(name); };
    await assert.rejects(restartWorkspace({ rollbackStoppedKeys: ['child'], expectedConsumerKeys: ['parent'] }, {
        readConfig: () => ({ static: { agent: 'parent', port: 8080 } }), verifySources: () => {},
        readStartGraph: () => ({ graph: { nodes }, registry: {} }), resolvePort: () => 8080,
        settle: action('settle'), inactivate: action('inactivate'), stopRouter: action('stop-router'),
        stopAgents: () => { actions.push('stop-agents'); return []; }, start: action('start'),
    }), /restore_required_runtime_stopped/);
    assert.deepEqual(actions, []);
});
