import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runOuterCli } from '../../ploinky-box/bin/ploinky-box.mjs';
import { BOX_IMAGE_REFERENCE, BOX_LABELS } from '../../ploinky-box/constants.mjs';
import { writeGraphSkillScope } from '../../ploinky-box/graphSkillScope.mjs';
import { buildWorkspaceIdentity } from '../../ploinky-box/identity.mjs';
import { buildHostSkillScope } from '../../ploinky-box/skillScope.mjs';
import { createBoxSupervisor } from '../../ploinky-box/supervisor.mjs';
import { agentLibFixture, agentLibFixtureLabels, agentLibFixtureMounts } from '../helpers/agentlibFixture.mjs';
import { PERMISSIVE_HOST_STATE_GUARD } from '../helpers/hostStateFixture.mjs';

const containerId = 'a'.repeat(64);
const reservationId = '2'.repeat(32);
const config = { static: { agent: 'sample/alpha', port: 8080 } };
const preserveArgv = ['restart', '--preserve-sources', '--recover-reservation', reservationId];
const sourceRefusal = 'PLOINKY_SOURCE_MOVEMENT_REFUSED';

function statusFixture(t, overrides = {}) {
    const workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preserve-sources-')));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspaceRoot, '.ploinky', 'running'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, '.data'));
    fs.writeFileSync(path.join(workspaceRoot, '.data', '.layout.json'), '{"version":4}');
    const identity = buildWorkspaceIdentity(workspaceRoot, { markerFound: true });
    writeGraphSkillScope(identity, buildHostSkillScope(workspaceRoot, workspaceRoot), { assertHeld() {} });
    const selection = agentLibFixture(workspaceRoot);
    const calls = [];
    const ownership = {
        state: 'owned',
        engine: { name: 'test-engine', identity: 'engine' },
        handles: { container: {
            id: containerId,
            labels: {
                ...agentLibFixtureLabels(selection),
                [BOX_LABELS.imageRef]: BOX_IMAGE_REFERENCE,
                [BOX_LABELS.routerHostPort]: '8080',
                [BOX_LABELS.mediaHostPort]: '7882',
            },
            runtime: {
                imageId: 'b'.repeat(64), running: true,
                mounts: agentLibFixtureMounts(selection, workspaceRoot),
            },
        } },
    };
    const options = {
        stdout: { write() {} }, stderr: { write() {} }, env: {},
        hostStateGuard: PERMISSIVE_HOST_STATE_GUARD,
        resolveIdentity: () => identity, launchCwd: workspaceRoot,
        lockManager: { async acquire() {
            calls.push('lock');
            return { assertHeld() {}, release() { calls.push('release'); } };
        } },
        discover: () => ownership,
        validateExistingImage: () => ({ immutableId: ownership.handles.container.runtime.imageId }),
        validateContainer() {},
        queryReservation(_name, args) {
            const action = args[args.indexOf('reservation') + 1];
            calls.push(action);
            assert.ok(args.includes(containerId));
            if (action === 'host-exit') return { ok: true, stdout: '{"removed":true}' };
            const qualifier = args[args.indexOf('--recover') + 1];
            if (args.includes('--recover')) return { ok: true, stdout: JSON.stringify({
                status: 'recovery', reservationId, tokenFile: `.ploinky/data/reservations/${reservationId}/token`,
                qualifier,
            }) };
            return { ok: true, stdout: JSON.stringify({ status: 'marker', markerId: args[args.indexOf('--marker') + 1] }) };
        },
        querySources(_name, args) {
            calls.push('preflight');
            assert.ok(args.includes(containerId));
            assert.deepEqual(args.slice(-6), ['sources', 'digest', '--json', '--verify-present', '--recover-reservation', reservationId]);
            return { ok: true, stdout: '{"present":true}' };
        },
        runner: {
            query(_name, args) {
                assert.ok(args.includes(containerId));
                assert.match(args.at(-1), /readStatus[.]mjs$/u);
                return { ok: true, stdout: '{"initialized":true,"routingConfigured":true}' };
            },
            run(_name, args) { calls.push(args.at(-1)); },
        },
        resolveHostReachableIpv4: async () => '',
        captureCoreStartArgv: () => ['start', 'sample/alpha', '8080'],
        selectAgentLib: async () => { calls.push('select'); return { selection }; },
        scanGpuAgents: () => [],
        reconcile: async () => {
            calls.push('reconcile');
            return {
                action: 'reused', ownership, hostPort: 8080, mediaHostPort: 7882, previousAgentLib: selection,
                rollback() { calls.push('rollback'); },
            };
        },
        ...overrides,
    };
    return { calls, ownership, workspaceRoot, supervisor: createBoxSupervisor(options) };
}

test('public preserve-sources is typed whole recovery and rejects a simultaneous agent target', async () => {
    const calls = [];
    const options = { detectInsideBox: () => false, env: {},
        supervisor: {
            runRestartTransaction(args, options) { calls.push([args, options]); },
            runTargetedRestartTransaction() { assert.fail('preserve-sources must dispatch a whole restart'); },
        } };
    assert.equal(await runOuterCli(preserveArgv, options), 0);
    assert.deepEqual(calls.map(([args, options]) => [args, options.preserveSources, options.recoverReservation]),
        [[preserveArgv, true, reservationId]]);
    await assert.rejects(runOuterCli([...preserveArgv, 'sample/alpha'], options), { code: 'PLOINKY_RECOVERY_ARGS_INVALID' });
});

test('host refuses a missing source before host-enter, AgentLib selection or replacement', async t => {
    let preflight = 0;
    const { calls, supervisor, ownership } = statusFixture(t, {
        querySources(_name, args) {
            preflight++;
            assert.ok(args.includes(containerId));
            return { ok: false, stdout: JSON.stringify({ error: sourceRefusal }) };
        },
        selectAgentLib() { assert.fail('the requested different AgentLib must never be selected'); },
        reconcile() { assert.fail('the Box must never be replaced'); },
    });
    await assert.rejects(supervisor.runRestartTransaction(preserveArgv, { preserveSources: true, recoverReservation: reservationId }),
        error => error.code === sourceRefusal && error.activation.graphMutated === false);
    assert.equal(preflight, 1);
    assert.equal(ownership.handles.container.id, containerId);
    assert.deepEqual(calls, ['lock', 'release']);
});

test('a preserve restart refuses to change the repository source selection before mutation', async t => {
    const { calls, supervisor } = statusFixture(t, {
        env: { PLOINKY_REPOS_SOURCE: 'prod' },
        querySources() { assert.fail('current source policy cannot verify the requested replacement policy'); },
    });
    await assert.rejects(supervisor.runRestartTransaction(['restart', '--preserve-sources'], { preserveSources: true }),
        error => error.code === sourceRefusal && error.activation.graphMutated === false);
    assert.deepEqual(calls, ['lock', 'release']);
});
test('a named core refusal skips graph stop and rollback', async t => {
    let operation;
    const { calls, supervisor, workspaceRoot } = statusFixture(t, {
        async runRestartCore(_engine, id, args, _port, _media, _runner, options) {
            assert.equal(id, containerId);
            assert.deepEqual(args, preserveArgv);
            assert.equal(options.admissionEnv.PLOINKY_RESERVATION_ID, reservationId);
            operation = options.operationId;
            const { writeCoreResult } = await import('../../cli/commands/coreResult.js');
            writeCoreResult('restart', { code: sourceRefusal }, { workspaceRoot, nonce: operation });
            return { status: 1, cause: 'exited', quiescence: { state: 'confirmed' } };
        },
    });
    await assert.rejects(supervisor.runRestartTransaction(preserveArgv, { preserveSources: true, recoverReservation: reservationId }),
        error => error.code === sourceRefusal && error.activation.graphMutated === false);
    assert.match(operation, /^[a-f0-9]{32}$/u);
    assert.deepEqual(calls.slice(0, 5), ['lock', 'preflight', 'host-enter', 'select', 'reconcile']);
    assert.ok(!calls.includes('rollback') && !calls.includes('stop'));
    assert.equal(calls.at(-1), 'release');
});

test('reconciliation failure restores the prior graph with preserve-sources', async t => {
    const starts = [];
    const { calls, supervisor, workspaceRoot } = statusFixture(t, {
        querySources: () => ({ ok: true, stdout: '{"present":true}' }),
        async reconcile({ agentLib }) {
            const failure = new Error('replacement failed');
            failure.boxRollback = {
                action: 'preserved', oldStopAttempted: true, containerId,
                hostPort: 8080, mediaHostPort: 7882, agentLib,
            };
            throw failure;
        },
        async runCoreCommand(_engine, id, argv, _port, _media, _runner, options) {
            assert.equal(id, containerId);
            assert.equal(options.workspaceRoot, workspaceRoot);
            starts.push(argv);
        },
        healthCheck: async () => {},
    });
    await assert.rejects(supervisor.runRestartTransaction(['restart', '--preserve-sources'], { preserveSources: true }),
        error => error.activation?.outcome === 'restored');
    assert.deepEqual(starts, [['start', 'sample/alpha', '8080', '--preserve-sources']]);
    assert.ok(calls.includes('stop'));
});

test('single-call update and typed recovery forward the core outcome on the held Box', async t => {
    for (const exitCode of [0, 1, 3, 4, 5]) {
        const recovery = exitCode === 3 ? { kind: 'agent-update', id: 'c'.repeat(32) } : null;
        const args = recovery ? ['update', 'agent', '--recover', recovery.id] : ['update', 'agent', 'sample/alpha'];
        const { supervisor, calls, workspaceRoot } = statusFixture(t, {
            async runRestartCore(_engine, id, argv, _port, _media, _runner, options) {
                assert.equal(id, containerId);
                assert.deepEqual(argv, args);
                assert.match(options.admissionEnv.PLOINKY_HOST_MUTATION_TOKEN, /^[a-f0-9]{64}$/u);
                if (recovery) assert.equal(options.admissionEnv.PLOINKY_RESERVATION_ID, reservationId);
                const { writeCoreResult } = await import('../../cli/commands/coreResult.js');
                writeCoreResult('agent-update', { exitCode }, { workspaceRoot, nonce: options.operationId });
                return { cause: 'exited', status: exitCode, quiescence: { state: 'confirmed' } };
            },
            selectAgentLib() { assert.fail('agent update must use the mounted selection'); },
            reconcile() { assert.fail('agent update must never replace the outer Box'); },
        });
        assert.equal(await runOuterCli(args, {
            supervisor, env: {}, cwd: () => workspaceRoot, detectInsideBox: () => false, errorOutput: { write() {} },
        }), exitCode);
        assert.deepEqual(calls, recovery ? ['lock', 'host-enter', 'release'] : ['lock', 'host-enter', 'host-exit', 'release']);
    }
});

test('host verifies whole-update continuation and accepts ctime-unproven finalization', async t => {
    const operationId = 'd'.repeat(32);
    const request = ['update', 'agent', 'sample/alpha', '--json'];
    const tokenFile = `.ploinky/data/reservations/${reservationId}/token`;
    const events = [];
    const { supervisor, workspaceRoot } = statusFixture(t, {
        queryReservation(_name, args, { env }) {
            const action = args[args.indexOf('reservation') + 1];
            events.push(action);
            if (action === 'host-enter') return { ok: true, stdout: JSON.stringify({ status: 'marker',
                markerId: args[args.indexOf('--marker') + 1] }) };
            if (action === 'host-exit') return { ok: true, stdout: '{"removed":false}' };
            assert.equal(action, 'show');
            return { ok: true, stdout: JSON.stringify({
                id: reservationId, opId: operationId, boxGeneration: containerId, kind: 'agent-update',
                phase: 'mutating', ownerType: 'host', hostContinuation: true,
                hostOwnerHash: createHash('sha256').update(env.PLOINKY_HOST_MUTATION_TOKEN).digest('hex'),
            }) };
        },
        reconcile() { assert.fail('no changed GPU wiring means no replacement'); },
        healthCheck: async (port, { routerBinding }) => {
            events.push('health');
            assert.equal(port, 8080);
            assert.equal(routerBinding.address, '127.0.0.1');
        },
        commitAgentLibSelection() { events.push('graph-admitted'); },
        readAgentLibActive: () => null,
        revalidateAgentLibSource() {},
        async runRestartCore(_engine, id, argv, _port, _media, _runner, options) {
            assert.equal(id, containerId);
            const { writeCoreResult } = await import('../../cli/commands/coreResult.js');
            const initial = argv[0] === 'update';
            events.push(initial ? 'run' : 'finish');
            if (initial) assert.deepEqual(argv, request);
            else {
                assert.deepEqual(argv, [
                    'reservation', 'finish-agent-update', '--op-id', operationId, '--graph', 'ready', '--json',
                ]);
                assert.equal(options.admissionEnv.PLOINKY_RESERVATION_ID, reservationId);
                assert.equal(options.admissionEnv.PLOINKY_RESERVATION_TOKEN_FILE, tokenFile);
            }
            const exitCode = initial ? 0 : 5;
            writeCoreResult('agent-update', {
                exitCode, operationId, restartScope: 'whole', codeActivated: true,
                ...(initial ? { hostContinuation: { reservationId, tokenFile, opId: operationId } } : {}),
            }, { workspaceRoot, nonce: options.operationId });
            return { cause: 'exited', status: exitCode, quiescence: { state: 'confirmed' } };
        },
    });
    assert.equal(await runOuterCli(request, {
        supervisor, env: {}, cwd: () => workspaceRoot, detectInsideBox: () => false, errorOutput: { write() {} },
    }), 5);
    assert.deepEqual(events, ['host-enter', 'run', 'show', 'health', 'graph-admitted', 'finish', 'host-exit']);
});

test('core verifies sources before settle, inactivation or recovery admission', async () => {
    const { restartWorkspace } = await import('../../cli/commands/agentRestart.js');
    const reports = [];
    const error = Object.assign(new Error('link-install dependency is missing'), { code: sourceRefusal });
    await assert.rejects(restartWorkspace({ preserveSources: true, recoverReservation: reservationId }, {
        readConfig: () => config,
        verifySources({ recoverReservation }) { assert.equal(recoverReservation, reservationId); throw error; },
        settle() { assert.fail('must not settle before checking sources'); },
        inactivate() { assert.fail('must not withdraw edge routes before checking sources'); },
        recover() { assert.fail('must not transfer ownership before checking sources'); },
        publishResult(kind, result) { reports.push([kind, result]); },
    }), error);
    assert.deepEqual(reports, [['restart', { code: sourceRefusal }]]);
});

test('core recovery already owns the mutating phase and releases after preserve launch settles', async () => {
    const { restartWorkspace } = await import('../../cli/commands/agentRestart.js');
    const calls = [];
    const get = name => () => { calls.push(name); };
    await restartWorkspace({ preserveSources: true, recoverReservation: reservationId }, {
        readConfig: () => config, verifySources: get('verify'), resolvePort: get('port'),
        recover(options) {
            calls.push('recover');
            assert.equal(options.kind, 'recovery');
            return { reservationId, tokenFile: `.ploinky/data/reservations/${reservationId}/token` };
        },
        settle: get('settle'), inactivate: get('inactivate'),
        stopRouter: get('stopRouter'), stopAgents() { calls.push('stopAgents'); return []; },
        start(_agent, _port, options) {
            calls.push('start');
            assert.equal(options.preserveSources, true);
            assert.equal(process.env.PLOINKY_RESERVATION_ID, reservationId);
            return { state: 'ready', asynchronousAgents: { count: 0, entries: [] } };
        },
        waitForNoWait: get('wait'), advance(phase) { calls.push(phase); assert.equal(phase, 'settled'); },
        release: get('release'),
    });
    assert.deepEqual(calls, ['verify', 'port', 'recover', 'settle', 'inactivate', 'stopRouter', 'stopAgents', 'start', 'wait', 'settled', 'release']);
});

test('preserve-sources is carried on every detached launch schedule entry', async () => {
    const { buildNoWaitLaunchSchedule } = await import('../../cli/commands/workspaceUtil.js');
    const waves = [[{ node: { id: 'alpha' }, registryName: 'alpha' }]];
    const input = { runId: '6733297c-3bf6-4be7-b730-ef51ce739d45', runStartedAtMs: 1000 };
    assert.equal(buildNoWaitLaunchSchedule(waves, { ...input, preserveSources: true })[0][0].preserveSources, true);
    assert.equal(buildNoWaitLaunchSchedule(waves, input)[0][0].preserveSources, undefined);
});

for (const expected of ['proven', 'refused']) {
    test(`whole restart waits for no-wait consumer launch proof to be ${expected}`, async () => {
        const { restartWorkspace } = await import('../../cli/commands/agentRestart.js');
        const { observeNoWaitLaunchProof } = await import('../../cli/commands/noWaitLaunchProof.js');
        const workerModule = new URL('../../cli/commands/noWaitLaunchProof.js', import.meta.url).href;
        const failure = Object.assign(new Error('content changed before worker launch'), { code: 'content_changed' });
        const calls = [];
        const key = 'sample-alpha';
        const identity = {
            containerName: key, instanceId: 'instance', enableGeneration: 'enable', repoName: 'sample',
            shortAgent: 'alpha', alias: '', routeKey: 'alpha', runId: '6733297c-3bf6-4be7-b730-ef51ce739d45',
            runStartedAtMs: 1000, waveIndex: 0, statusFile: 'status.json',
        };
        let workerOutput = '';
        const restart = restartWorkspace({
            preserveSources: true, expectedConsumerKeys: [key],
            async beforeStart(input) {
                assert.deepEqual(input, { key });
                calls.push('verified');
                if (expected === 'refused') throw failure;
            },
        }, {
            readConfig: () => config, verifySources() {}, resolvePort() {}, settle() {}, inactivate() {},
            stopRouter() {}, stopAgents: () => [],
            async start(_agent, _port, options) {
                assert.deepEqual(options.expectedConsumerKeys, [key]);
                const child = spawn(process.execPath, ['--input-type=module', '-e', [
                    `import { verifyNoWaitLaunchWithParent } from ${JSON.stringify(workerModule)};`,
                    `await verifyNoWaitLaunchWithParent(${JSON.stringify(identity)}, { timeoutMs: 5000 });`,
                    'process.stdout.write("ready", () => process.exit(0));',
                ].join('\n')], { stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
                const exited = Promise.all([
                    new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); }),
                    new Promise(resolve => child.stdout.once('end', resolve)),
                ]);
                child.stdout.setEncoding('utf8');
                child.stdout.on('data', data => { workerOutput += data; });
                const proof = observeNoWaitLaunchProof(child, identity, () => options.beforeStart({ key }));
                options.noWaitLaunches.push({ key, identity, proof, exited });
                return { state: 'starting' };
            },
            waitForNoWait() {},
            readWorker(name) {
                assert.equal(name, key);
                return { marker: identity, reason: workerOutput === 'ready' ? 'running' : 'failed' };
            },
        });
        if (expected === 'refused') {
            await assert.rejects(restart, failure);
            assert.equal(workerOutput, '');
        } else {
            await restart;
            assert.equal(workerOutput, 'ready');
        }
        assert.deepEqual(calls, ['verified']);
    });
}

test('legacy-copy sources use deployed metadata and hash live edits without consulting Git refs', async t => {
    const { digestWorkspaceSources, verifyWorkspaceSourcesPresent } = await import('../../cli/commands/sourcesDigestCommand.js');
    const workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preserve-legacy-')));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    const source = path.join(workspaceRoot, 'legacy');
    fs.mkdirSync(source);
    const entry = { name: 'legacy', path: source, branch: 'main', origin: 'https://example.invalid/fixture.git',
        state: 'legacy-copy', management: 'controller', robotEditable: true };
    const deployed = { commit: 'c'.repeat(40), projectedTree: 'd'.repeat(40) };
    let live = 'e'.repeat(40);
    const options = {
        workspaceRoot, managedRoot: path.join(workspaceRoot, 'repos'),
        verifySources: verifyWorkspaceSourcesPresent, readAgents: () => ({ _config: config }),
        readRegistry: () => [entry], prepareBoot() {}, prepareManifest() {},
        readDeployed: async (root, name) => {
            assert.equal(root, workspaceRoot);
            assert.equal(name, 'legacy');
            return deployed;
        },
        capture: async (input, options) => {
            assert.equal(input.path, source);
            assert.equal(options.mode, 'hash-only');
            return { projectedTree: live };
        },
        refs() { assert.fail('a legacy copy has no Git metadata'); },
    };
    const first = await digestWorkspaceSources(options);
    assert.equal(first.inventory[0].commit, deployed.commit);
    assert.equal(first.inventory[0].deployedTree, deployed.projectedTree);
    assert.equal(first.inventory[0].projectedTree, live);
    assert.equal(first.inventory[0].refsDigest, null);
    assert.equal((await digestWorkspaceSources(options)).digest, first.digest);
    live = 'f'.repeat(40);
    assert.notEqual((await digestWorkspaceSources(options)).digest, first.digest);
    await assert.rejects(digestWorkspaceSources({ ...options, readDeployed: () => null }), { code: sourceRefusal });
    assert.deepEqual(fs.readdirSync(source), []);
});
