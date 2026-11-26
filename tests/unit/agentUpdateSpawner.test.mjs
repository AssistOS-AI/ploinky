import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
let createAgentUpdateFiles, createAgentUpdateSpawner, runAgentUpdateWorker;
let AGENT_UPDATE_WORKER_ID_ENV, agentUpdateWorkerEnvironment, serializeAgentUpdateLaunchEnvironment;

test.before(async () => {
    ({ createAgentUpdateFiles } = await import('../../cli/server/agentUpdateOperationFiles.mjs'));
    ({ createAgentUpdateSpawner, runAgentUpdateWorker } = await import('../../cli/server/agentUpdateSpawner.mjs'));
    ({ AGENT_UPDATE_WORKER_ID_ENV, agentUpdateWorkerEnvironment, serializeAgentUpdateLaunchEnvironment } =
        await import('../../cli/server/agentUpdateWorkerEnvironment.mjs'));
});

const operationId = '1'.repeat(32);
const caller = '["sso","test-user"]';
const request = { repo: 'fixture', agent: 'worker', plan: false, fetch: false, noWrite: false, requestSource: 'agent' };
const lease = { id: 'generation', activationId: 'activation', commit: () => true };
const edge = { id: lease.id, activationId: lease.activationId, effectiveRevision: null };
const terminal = { ok: true, exit: 0, outcome: 'succeeded', plan: null, restartScope: 'whole',
    metadata: null, codeActivated: true, warnings: [] };
const router = { pid: 1, start: 'router', runtime: 'box' };
const worker = { pid: 2, start: 'worker', runtime: 'box' };

function fixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-update-spawner-')));
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true, mode: 0o700 });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, files: createAgentUpdateFiles(root) };
}

test('worker environment includes PID 1 and validated launch values and excludes Router-only keys', t => {
    const { root } = fixture(t);
    const init = { PLOINKY_WORKSPACE_ROOT: root, PATH: '/bin', HOME: '/home/box',
        PLOINKY_AGENTLIB_DIR: '/opt/agentlib', PLOINKY_RESERVATION_ID: operationId };
    const trusted = { PLOINKY_AGENTLIB_DIR: init.PLOINKY_AGENTLIB_DIR, PLOINKY_ROUTER_HOST_PORT: '8086',
        PLOINKY_MEDIA_HOST_PORT: '7885', PLOINKY_SKILL_SCOPE: root, PLOINKY_SKILL_SCOPE_VERSION: '1',
        PLOINKY_HOST_LAUNCH_CWD: root, UNTRUSTED_ENV_CANARY: 'sentinel' };
    const launch = JSON.parse(serializeAgentUpdateLaunchEnvironment(trusted));
    const actual = agentUpdateWorkerEnvironment({ workspaceRoot: root, operationId, init, launch });
    assert.equal(actual.PATH, init.PATH);
    assert.equal(actual.PLOINKY_AGENTLIB_DIR, init.PLOINKY_AGENTLIB_DIR);
    assert.equal(actual.PLOINKY_ROUTER_HOST_PORT, '8086');
    assert.equal(actual.PLOINKY_MEDIA_HOST_PORT, '7885');
    assert.equal(actual.PLOINKY_SKILL_SCOPE, root);
    assert.equal(actual[AGENT_UPDATE_WORKER_ID_ENV], operationId);
    assert.equal(Object.hasOwn(actual, 'PLOINKY_RESERVATION_ID'), false);
    assert.equal(Object.hasOwn(actual, 'UNTRUSTED_ENV_CANARY'), false);
    assert.throws(() => agentUpdateWorkerEnvironment({ workspaceRoot: root, operationId, init,
        launch: { ...launch, PLOINKY_AGENTLIB_DIR: '/forged' } }), /AgentLib/);
    assert.throws(() => agentUpdateWorkerEnvironment({ workspaceRoot: root, operationId, init,
        launch: { ...launch, PLOINKY_ROUTER_HOST_PORT: '99999' } }), /port/);
});

test('spawner uses a detached process, persists its authorized request, and awaits terminal output', async t => {
    const { root, files } = fixture(t);
    const child = new EventEmitter();
    child.unref = () => { child.detached = true; };
    const operations = createAgentUpdateSpawner({ workspaceRoot: root, files, insideBox: () => true,
        readIdentity: () => router, environment: options => ({ id: options.operationId }),
        spawnChild(executable, argv, options) {
            const id = argv.at(-1);
            assert.equal(executable, process.execPath);
            assert.deepEqual(argv.slice(1, -1), ['update', 'agent', '--operation']);
            assert.equal(options.detached, true);
            assert.equal(options.cwd, root);
            assert.equal(options.stdio[3], 'ipc');
            assert.equal(options.env.id, id);
            assert.equal(files.read(id, 'different-caller'), null);
            assert.equal(files.read(id, caller).result, null);
            queueMicrotask(() => {
                const taken = files.take(id, worker);
                assert.deepEqual(taken.request, request);
                assert.equal(files.take(id, worker), null);
                files.finish(id, terminal);
                child.emit('exit', terminal.exit);
            });
            return child;
        },
    });
    assert.deepEqual(await operations.run({ request, caller, lease }), terminal);
    assert.equal(child.detached, true);
    assert.equal(fs.readdirSync(path.join(root, '.ploinky/logs')).length, 1);
    const outside = createAgentUpdateSpawner({ workspaceRoot: root, insideBox: () => false,
        spawnChild() { assert.fail('outside-Box process created'); } });
    await assert.rejects(outside.run({ request, caller, lease }), { code: 'not_in_box' });
});

function parentChannel() {
    return Object.assign(new EventEmitter(), {
        connected: true,
        env: { [AGENT_UPDATE_WORKER_ID_ENV]: operationId },
        disconnect() { this.connected = false; this.emit('disconnect'); },
    });
}

test('a claimed operation reports startup failure if its Router audit line cannot be written', async t => {
    const { root, files } = fixture(t);
    fs.mkdirSync(path.join(root, '.ploinky/logs/router.log'), { recursive: true, mode: 0o700 });
    let starts = 0;
    let id;
    const operations = createAgentUpdateSpawner({ workspaceRoot: root, files, insideBox: () => true,
        readIdentity: () => router, environment: input => { id = input.operationId; return {}; },
        spawnChild() { starts++; throw new Error('unexpected spawn'); },
    });
    const agentClaim = { callerPrincipal: 'agent:fixture/worker', onBehalfOf: 'user:test-user' };
    const owner = JSON.stringify(['agent', agentClaim.callerPrincipal]);
    const result = await operations.run({ request, caller: owner, lease, agentClaim });
    assert.equal(starts, 0);
    assert.equal(result.outcome, 'agent_update_worker_unavailable');
    assert.deepEqual(files.read(id, owner).result, result);
});

test('the worker checks the edge before mutation and persists completion after Router disconnect', async t => {
    const { root, files } = fixture(t);
    const channel = parentChannel();
    files.begin(operationId, caller, request, edge, router);
    let notified = false;
    channel.send = (message, callback) => {
        assert.equal(message.operationId, operationId);
        assert.equal(message.type, 'whole');
        assert.deepEqual(message.plan, { kind: 'whole' });
        notified = true;
        callback();
        channel.disconnect();
    };
    const exit = await runAgentUpdateWorker(operationId, {
        workspaceRoot: root, channel, files, insideBox: () => true,
        readIdentity: () => worker, readEdge: () => lease,
        loadRunner: async () => ({ runAgentUpdate: async (input, { beforeMutation }) => {
            assert.deepEqual(input, { ...request, operationId });
            await beforeMutation({ kind: 'whole', boundInputs: { internal: 'not-for-browser' } });
            assert.equal(notified, true);
            assert.equal(channel.connected, false);
            return terminal;
        } }),
    });
    assert.equal(exit, 0);
    assert.deepEqual(files.read(operationId, caller), { owner: worker, result: terminal });
});

test('worker rejects absent private handoff and changed route activation before mutation', async t => {
    const { root, files } = fixture(t);
    const channel = parentChannel();
    const options = { workspaceRoot: root, files, channel, insideBox: () => true, readIdentity: () => worker };
    await assert.rejects(runAgentUpdateWorker(operationId, { ...options, channel: { connected: false } }),
        { code: 'agent_update_worker_authority_required' });
    files.begin(operationId, caller, request, edge, router);
    let observed = 0;
    const exit = await runAgentUpdateWorker(operationId, {
        ...options,
        readEdge: () => ({ ...lease, activationId: ++observed === 1 ? lease.activationId : 'stale' }),
        loadRunner: async () => ({ runAgentUpdate: async (input, { beforeMutation }) => {
            await beforeMutation({ kind: 'targeted' });
            assert.fail(`mutation reached for ${input.agent}`);
        } }),
    });
    assert.equal(exit, 1);
    assert.equal(files.read(operationId, caller).result.outcome, 'edge_generation_changed');
});
