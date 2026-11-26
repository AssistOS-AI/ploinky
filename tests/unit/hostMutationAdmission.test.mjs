import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CURRENT = 'a'.repeat(64);
const NEXT = 'b'.repeat(64);
const RESERVATION = 'c'.repeat(32);
const TOKEN_FILE = `.ploinky/data/reservations/${RESERVATION}/token`;
const WORKSPACE = '/test/fixture';
const CARRIER = {
    PLOINKY_RESERVATION_ID: RESERVATION,
    PLOINKY_RESERVATION_TOKEN_FILE: TOKEN_FILE,
};

function result(value) {
    return { ok: true, stdout: JSON.stringify(value) };
}

function option(args, name) {
    return args[args.indexOf(name) + 1];
}

test('a host marker is entered first and removed while the exact workspace lock is held', async () => {
    const { createHostMutationAdmission } = await import('../../ploinky-box/hostMutationAdmission.mjs');
    const { buildContainerExecArgs } = await import('../../ploinky-box/command/execute.mjs');
    const calls = [];
    const runner = {
        query(engine, args, options) {
            calls.push({ engine, args, options });
            return args.includes('host-enter')
                ? result({ status: 'marker', markerId: option(args, '--marker') })
                : result({ removed: true });
        },
    };
    const admission = createHostMutationAdmission({
        identity: { workspaceRoot: WORKSPACE, instance: 'fixture' },
        lock: { assertHeld: instance => assert.equal(instance, 'fixture') },
        queryReservation: runner.query,
        env: { PATH: '/fixture/direct-bin', UNRELATED_SETTING: 'host-only', PLOINKY_HOST_MUTATION_TOKEN: 'ignored' },
    });
    assert.deepEqual(calls, [], 'a stopped or absent Box gets no admission exec before it runs');
    admission.enter({ name: 'podman' }, CURRENT);
    admission.enter({ name: 'podman' }, CURRENT);
    const admissionEnv = admission.environment();
    const args = buildContainerExecArgs(CURRENT, ['start'], {
        workspaceRoot: WORKSPACE, hostPort: 8080, mediaHostPort: 7882, admissionEnv,
    });
    admission.exit();
    assert.equal(calls.length, 2);
    assert.equal(option(calls[0].args, '--generation'), CURRENT);
    assert.equal(option(calls[0].args, '--marker'), option(calls[1].args, '--marker'));
    assert.equal(option(calls[0].args, '--workdir'), WORKSPACE);
    const token = admissionEnv.PLOINKY_HOST_MUTATION_TOKEN;
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.ok(args.includes('PLOINKY_HOST_MUTATION_TOKEN'));
    for (const call of calls) {
        assert.equal(call.options.env.PLOINKY_HOST_MUTATION_TOKEN, token);
        assert.equal(call.options.env.PATH, '/fixture/direct-bin');
        assert.equal(call.options.env.UNRELATED_SETTING, undefined);
        assert.ok(!call.args.some(arg => arg.includes(token)));
    }
    assert.ok(!args.some(arg => arg.includes(token)));
});

test('a supervisor with env: {} keeps the injected engine environment for host-enter and host-exit', async t => {
    const { createBoxSupervisor } = await import('../../ploinky-box/supervisor.mjs');
    const { createProcessRunner } = await import('../../ploinky-box/process.mjs');
    const { buildWorkspaceIdentity } = await import('../../ploinky-box/identity.mjs');
    const { PERMISSIVE_HOST_STATE_GUARD } = await import('../helpers/hostStateFixture.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-admission-path-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const identity = buildWorkspaceIdentity(root, { markerFound: false });
    const engine = { name: 'fixture-engine' };
    const engineEnv = { PATH: '/fixture/proxy-bin:/usr/bin', HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') };
    const runner = createProcessRunner({ env: { ...engineEnv, UNRELATED_SETTING: 'host-only' } });
    const calls = [];
    runner.query = (command, args, options) => {
        const verb = option(args, 'reservation');
        const { PLOINKY_HOST_MUTATION_TOKEN: token, ...clientEnv } = options.env;
        assert.equal(command, engine.name);
        assert.deepEqual(clientEnv, engineEnv);
        assert.ok(/^[a-f0-9]{64}$/.test(token) && !args.some(arg => arg.includes(token)));
        calls.push(verb);
        if (verb === 'host-enter') return result({ status: 'marker', markerId: option(args, '--marker') });
        return result({ removed: true });
    };
    runner.stream = async () => ({ ok: true });
    const supervisor = createBoxSupervisor({
        env: {}, runner, resolveIdentity: () => identity, hostStateGuard: PERMISSIVE_HOST_STATE_GUARD,
        lockManager: { acquire: async () => ({ assertHeld() {}, release() {} }) },
        discover: () => ({ state: 'absent', engine, handles: {} }),
        scanGpuAgents: () => [], selectAgentLib: async () => ({ selection: {} }),
        reconcile: async () => ({
            ownership: { handles: { container: { id: CURRENT } } }, hostPort: 8080, mediaHostPort: 7882,
        }),
        stderr: { write() {} },
    });
    await supervisor.prepareBoxForCommand();
    assert.deepEqual(calls, ['host-enter', 'host-exit']);
});

test('typed recovery forwards the rotated carrier to rollback stop and rebinds before admission in a replacement', async () => {
    const { createHostMutationAdmission } = await import('../../ploinky-box/hostMutationAdmission.mjs');
    const { stopPloinkyLocalByContainerId } = await import('../../ploinky-box/lifecycle/container.mjs');
    const third = 'd'.repeat(64);
    const calls = [];
    const engineEnv = { PATH: '/fixture/recovery-bin', XDG_RUNTIME_DIR: '/fixture/runtime' };
    const runner = {
        query(engine, args, options) {
            const { PLOINKY_HOST_MUTATION_TOKEN: token, ...clientEnv } = options.env;
            assert.ok(/^[a-f0-9]{64}$/.test(token));
            assert.deepEqual(clientEnv, engineEnv);
            const verb = option(args, 'reservation');
            calls.push(verb);
            if (verb === 'rebind') {
                const first = calls.length === 3;
                assert.ok(args.includes(first ? NEXT : third));
                assert.ok(args.includes(`PLOINKY_RESERVATION_TOKEN_FILE=${TOKEN_FILE}`));
                assert.equal(args.includes('--after-quiescence'), first);
                return result({ reservationId: RESERVATION, tokenFile: TOKEN_FILE });
            }
            assert.equal(option(args, '--recover'), 'workflow:9001');
            assert.ok(args.includes('PLOINKY_WORKFLOW_ROLE=full-deploy'));
            return result({
                status: 'recovery',
                reservationId: RESERVATION,
                tokenFile: TOKEN_FILE,
            });
        },
        run(engine, args) {
            calls.push('stop');
            assert.equal(args.at(-1), 'stop');
            assert.ok(args.includes(CURRENT));
            assert.ok(args.includes(`PLOINKY_RESERVATION_ID=${RESERVATION}`));
            assert.ok(args.includes(`PLOINKY_RESERVATION_TOKEN_FILE=${TOKEN_FILE}`));
            assert.ok(!args.some(arg => arg.includes('PLOINKY_HOST_MUTATION_TOKEN')));
        },
    };
    const engine = { name: 'podman' };
    const admission = createHostMutationAdmission({
        identity: { workspaceRoot: WORKSPACE, instance: 'fixture' },
        lock: { assertHeld() {} },
        queryReservation: runner.query,
        initialContainerId: CURRENT,
        recovery: { kind: 'workflow', id: '9001' },
        env: { PLOINKY_WORKFLOW_ROLE: 'full-deploy' },
        engineEnv,
    });
    admission.enter(engine, CURRENT);
    stopPloinkyLocalByContainerId(engine, CURRENT, runner, {
        workspaceRoot: WORKSPACE, admissionEnv: admission.environment(),
    });
    admission.attestQuiescence();
    admission.enter(engine, NEXT);
    admission.enter(engine, third);
    admission.exit();
    assert.deepEqual(calls, ['host-enter', 'stop', 'rebind', 'rebind']);
});

test('only an owner already admitted by this transaction can abandon a carrier confirmed ended during rebind', async () => {
    const { createHostMutationAdmission } = await import('../../ploinky-box/hostMutationAdmission.mjs');
    const engine = { name: 'podman' };
    const expired = { error: 'PLOINKY_BOX_MUTATION_RESERVED', reason: 'expired-carrier', reservationId: null };
    const ended = { error: expired.error, reason: 'reservation-ended', reservationId: RESERVATION };
    const tests = [
        { eligible: true, reply: ended, fresh: true },
        { eligible: true, reply: { ...ended, reservationId: 'd'.repeat(32) }, fresh: false },
        { eligible: true, reply: { ...ended, reason: 'recovery-required' }, fresh: false },
        { eligible: false, reply: ended, fresh: false },
    ];
    for (const { eligible, reply, fresh } of tests) {
        const calls = [];
        const admission = createHostMutationAdmission({
            identity: { workspaceRoot: WORKSPACE, instance: 'fixture' },
            lock: { assertHeld() {} },
            queryReservation(_engine, args) {
                const verb = option(args, 'reservation');
                calls.push([verb, option(args, '--generation'), args.includes(`PLOINKY_RESERVATION_ID=${RESERVATION}`)]);
                if (verb === 'rebind') return { ...result(reply), ok: false };
                if (args.includes(CURRENT)) return result({ status: 'owner', reservationId: RESERVATION, tokenFile: TOKEN_FILE });
                return result({ status: 'marker', markerId: option(args, '--marker') });
            },
            env: CARRIER, initialContainerId: CURRENT,
        });
        if (eligible) admission.enter(engine, CURRENT);
        if (fresh) admission.enter(engine, NEXT);
        else assert.throws(() => admission.enter(engine, NEXT), { code: expired.error });
        assert.deepEqual(calls, [
            ...(eligible ? [['host-enter', CURRENT, true]] : []),
            ['rebind', NEXT, true],
            ...(fresh ? [['host-enter', NEXT, false]] : []),
        ]);
    }
    const stale = createHostMutationAdmission({
        identity: { workspaceRoot: WORKSPACE, instance: 'fixture' },
        lock: { assertHeld() {} },
        queryReservation: () => ({ ...result(expired), ok: false }),
        env: CARRIER,
    });
    assert.throws(() => stale.enter(engine, CURRENT), { code: expired.error, reason: 'expired-carrier' });
});

test('a foreign or malformed admission reply fails closed without forwarding a carrier', async () => {
    const { createHostMutationAdmission, reservationCarrier } = await import('../../ploinky-box/hostMutationAdmission.mjs');
    const calls = [];
    const admission = createHostMutationAdmission({
        identity: { workspaceRoot: WORKSPACE, instance: 'fixture' },
        lock: { assertHeld() {} },
        queryReservation(engine, args) {
            calls.push(option(args, 'reservation'));
            return result({ status: 'owner', reservationId: RESERVATION, tokenFile: '../token' });
        },
    });
    assert.deepEqual(reservationCarrier({ ...CARRIER, PLOINKY_RESERVATION_TOKEN_FILE: `./${TOKEN_FILE}` }), {});
    assert.throws(() => admission.enter({ name: 'podman' }, CURRENT), { code: 'PLOINKY_BOX_MUTATION_RESERVED' });
    admission.exit();
    assert.deepEqual(calls, ['host-enter', 'host-exit']);
    assert.deepEqual(reservationCarrier(admission.environment()), {});
});

test('reservation show forwards the full-deploy role only for a valid run-filtered inspection', async () => {
    const { runOuterCli } = await import('../../ploinky-box/bin/ploinky-box.mjs');
    const { BOX_LABELS } = await import('../../ploinky-box/constants.mjs');
    const status = {
        state: 'running-initialized',
        identity: { workspaceRoot: WORKSPACE },
        ownership: {
            engine: { name: 'podman' },
            handles: { container: { id: CURRENT, labels: {
                [BOX_LABELS.routerHostPort]: '8080', [BOX_LABELS.mediaHostPort]: '7882',
            } } },
        },
    };
    for (const [role, flags, expected] of [
        ['full-deploy', ['--json', '--run-id', '9001'], true],
        ['full-deploy', ['--run-id=9001'], true],
        ['full-deploy', ['--json'], false],
        ['product', ['--run-id', '9001'], false],
        [undefined, ['--run-id', '9001'], false],
    ]) {
        const argv = ['reservation', 'show', ...flags];
        let executions = 0;
        const code = await runOuterCli(argv, {
            env: { ...CARRIER, PLOINKY_WORKFLOW_ROLE: role, PLOINKY_HOST_MUTATION_TOKEN: 'untrusted' },
            detectInsideBox: () => false,
            supervisor: { inspectBoxStatus: () => status, prepareBoxForCommand() { assert.fail('show is read-only'); } },
            execute(_engine, args, { env }) {
                executions++;
                assert.deepEqual(args.slice(-argv.length), argv);
                assert.equal(args.includes('PLOINKY_WORKFLOW_ROLE=full-deploy'), expected);
                assert.ok(!args.some(arg => arg.startsWith('PLOINKY_RESERVATION_')));
                assert.equal(env.PLOINKY_HOST_MUTATION_TOKEN, undefined);
                return 0;
            },
        });
        assert.equal(code, 0);
        assert.equal(executions, 1);
    }
    await assert.rejects(runOuterCli(['reservation', 'show', '--run-id', '../wrong'], {
        detectInsideBox: () => false,
        supervisor: { inspectBoxStatus() { assert.fail('invalid run ID must be rejected at dispatch'); } },
    }), { code: 'PLOINKY_BOX_ARGUMENT_INVALID' });
});

test('host stop tries a bounded recovery mark first and still stops the Box after the mark fails', async t => {
    const { createBoxSupervisor } = await import('../../ploinky-box/supervisor.mjs');
    const { buildWorkspaceIdentity } = await import('../../ploinky-box/identity.mjs');
    const { PERMISSIVE_HOST_STATE_GUARD } = await import('../helpers/hostStateFixture.mjs');
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-host-stop-'));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspaceRoot, '.ploinky'));
    const identity = buildWorkspaceIdentity(workspaceRoot, { markerFound: true });
    const calls = [];
    const supervisor = createBoxSupervisor({
        resolveIdentity: () => identity,
        hostStateGuard: PERMISSIVE_HOST_STATE_GUARD,
        lockManager: {
            acquire: async () => ({ assertHeld() {}, release() { calls.push('release'); } }),
        },
        discover: () => ({
            state: 'owned',
            engine: { name: 'podman' },
            handles: { container: { id: CURRENT, runtime: { running: true } } },
        }),
        runner: {
            query(engine, args, options) {
                assert.equal(options.timeoutMs, 10_000);
                assert.ok(args.includes(CURRENT));
                calls.push(args.slice(-3));
                return { ok: false };
            },
            run(engine, args) { calls.push(args.at(-1) === 'stop' ? 'local stop' : 'container stop'); },
        },
        stderr: { write() {} },
    });
    assert.equal((await supervisor.runStopTransaction()).action, 'stopped');
    assert.deepEqual(calls, [['mark-recovery', '--reason', 'host-stop'], 'local stop', 'container stop', 'release']);
});

test('the host parses typed recovery before targeted restart dispatch', async () => {
    const { runOuterCli } = await import('../../ploinky-box/bin/ploinky-box.mjs');
    const calls = [];
    const options = {
        detectInsideBox: () => false,
        supervisor: {
            runRestartTransaction(argv, options) { calls.push([argv, options]); },
            runTargetedRestartTransaction() { assert.fail('whole source-preserving recovery was routed as targeted'); },
        },
        errorOutput: { write() {} },
    };
    const args = ['restart', '--preserve-sources', '--recover-reservation', 'r1'];
    assert.equal(await runOuterCli(args, options), 0);
    assert.deepEqual(calls.map(([argv, options]) => [argv, options.recoverReservation, options.preserveSources]), [[args, 'r1', true]]);
    await assert.rejects(runOuterCli([...args, 'unrelated/agent'], options), { code: 'PLOINKY_RECOVERY_ARGS_INVALID' });
});

test('typed agent recovery denied by admission leaves the graph untouched', async t => {
    const { runOuterCli } = await import('../../ploinky-box/bin/ploinky-box.mjs');
    const { createBoxSupervisor } = await import('../../ploinky-box/supervisor.mjs');
    const { buildWorkspaceIdentity } = await import('../../ploinky-box/identity.mjs');
    const { PERMISSIVE_HOST_STATE_GUARD } = await import('../helpers/hostStateFixture.mjs');
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-host-typed-recovery-'));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspaceRoot, '.ploinky'));
    fs.mkdirSync(path.join(workspaceRoot, '.data'));
    fs.writeFileSync(path.join(workspaceRoot, '.data', '.layout.json'), '{"version":4}');
    const identity = buildWorkspaceIdentity(workspaceRoot, { markerFound: true });
    const calls = [];
    const supervisor = createBoxSupervisor({
        resolveIdentity: () => identity,
        hostStateGuard: PERMISSIVE_HOST_STATE_GUARD,
        lockManager: {
            acquire: async () => {
                calls.push('lock');
                return { assertHeld() {}, release() { calls.push('release'); } };
            },
        },
        discover: () => ({
            state: 'owned',
            engine: { name: 'podman' },
            handles: { container: { id: CURRENT, runtime: { running: true } } },
        }),
        runner: {
            query(engine, args) {
                if (args.includes('host-exit')) {
                    calls.push('host-exit');
                    return result({ removed: false });
                }
                assert.equal(option(args, 'reservation'), 'host-enter');
                calls.push(option(args, '--recover'));
                return { ok: false, stdout: JSON.stringify({
                    error: 'PLOINKY_BOX_MUTATION_RESERVED', reason: 'recovery-required', reservationId: RESERVATION,
                }) };
            },
            run() { assert.fail('typed admission must not mutate the graph'); },
        },
        selectAgentLib() { assert.fail('typed admission must not select AgentLib'); },
        reconcile() { assert.fail('typed admission must not reconcile or replace the Box'); },
    });
    const options = {
        detectInsideBox: () => false,
        cwd: () => workspaceRoot,
        supervisor,
        errorOutput: { write() {} },
    };
    const operationId = 'e'.repeat(32);
    const update = ['update', 'agent', '--recover', operationId];
    for (const argv of [update, update]) {
        await assert.rejects(runOuterCli(argv, options), { code: 'PLOINKY_BOX_MUTATION_RESERVED' });
    }
    assert.deepEqual(calls, [`agent-update:${operationId}`, `agent-update:${operationId}`]
        .flatMap(recovery => ['lock', recovery, 'host-exit', 'release']));
});

for (const [name, excludedIds] of [
    ['a finite public core command holds host admission from Box readiness through execution', null],
    ['a successful full Box quiescence gate attests the next generation entry', []],
    ['an advisory Box quiescence gate cannot attest generation entry', [CURRENT]],
]) test(name, async t => {
    const { runOuterCli } = await import('../../ploinky-box/bin/ploinky-box.mjs');
    const { createBoxSupervisor } = await import('../../ploinky-box/supervisor.mjs');
    const { buildWorkspaceIdentity } = await import('../../ploinky-box/identity.mjs');
    const { PERMISSIVE_HOST_STATE_GUARD } = await import('../helpers/hostStateFixture.mjs');
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-host-prepared-'));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    const identity = buildWorkspaceIdentity(workspaceRoot, { markerFound: false });
    const calls = [];
    const engine = { name: 'podman' };
    let hostToken;
    let held = false;
    const supervisor = createBoxSupervisor({
        resolveIdentity: () => identity,
        hostStateGuard: {
            ...PERMISSIVE_HOST_STATE_GUARD,
            async quiescence(context) {
                assert.equal(held, true);
                await Promise.resolve();
                assert.deepEqual(context.excludeContainerIds, excludedIds);
                calls.push('quiescence');
                return [];
            },
        },
        lockManager: {
            acquire: async () => {
                calls.push('lock');
                held = true;
                return { assertHeld() { assert.ok(held); }, release() { held = false; calls.push('release'); } };
            },
        },
        discover: () => ({ state: 'absent', engine, handles: {} }),
        scanGpuAgents: () => [],
        selectAgentLib: async () => ({ selection: {} }),
        reconcile: async ({ quiescence }) => {
            if (excludedIds) await quiescence({ identity, engine, excludeContainerIds: excludedIds });
            calls.push('box ready');
            return {
                ownership: { handles: { container: { id: CURRENT } } },
                hostPort: 8080,
                mediaHostPort: 7882,
            };
        },
        runner: {
            query(engine, args, options) {
                const verb = option(args, 'reservation');
                calls.push(verb);
                if (verb === 'host-enter') {
                    assert.equal(args.includes('--after-quiescence'), excludedIds?.length === 0);
                    hostToken = options.env.PLOINKY_HOST_MUTATION_TOKEN;
                    return result({ status: 'marker', markerId: option(args, '--marker') });
                }
                assert.ok(!args.includes('--after-quiescence'));
                return result({ removed: false });
            },
            stream: async () => {
                calls.push('dependencies');
                return { ok: true };
            },
        },
        stderr: { write() {} },
    });
    const args = ['reservation', 'acquire', '--kind', 'workflow', '--run-id', '9001'];
    assert.equal(await runOuterCli(args, {
        detectInsideBox: () => false,
        cwd: () => workspaceRoot,
        supervisor,
        execute(engine, argv, { env }) {
            calls.push('core acquire');
            assert.deepEqual(argv.slice(-args.length), args);
            assert.ok(argv.includes(CURRENT));
            assert.equal(env.PLOINKY_HOST_MUTATION_TOKEN, hostToken);
            return 0;
        },
    }), 0);
    assert.deepEqual(calls, [
        'lock', ...(excludedIds ? ['quiescence'] : []), 'box ready', 'host-enter',
        'dependencies', 'core acquire', 'host-exit', 'release',
    ]);
});

test('host enable and update wait only on foreign admission and release the host lock between retries', async t => {
    const { runOuterCli } = await import('../../ploinky-box/bin/ploinky-box.mjs');
    const { createBoxSupervisor } = await import('../../ploinky-box/supervisor.mjs');
    const { buildWorkspaceIdentity } = await import('../../ploinky-box/identity.mjs');
    const { PERMISSIVE_HOST_STATE_GUARD } = await import('../helpers/hostStateFixture.mjs');
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-host-wait-'));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspaceRoot, '.ploinky'));
    fs.mkdirSync(path.join(workspaceRoot, '.data'));
    fs.writeFileSync(path.join(workspaceRoot, '.data', '.layout.json'), '{"version":4}');
    const identity = buildWorkspaceIdentity(workspaceRoot, { markerFound: true });
    let held = false;
    let time = 0;
    let reason = 'reserved';
    let attempts = 0;
    const waits = [];
    const env = { PLOINKY_WORKSPACE_MUTATION_WAIT_MS: '2000' };
    const supervisor = createBoxSupervisor({
        env,
        resolveIdentity: () => identity,
        hostStateGuard: PERMISSIVE_HOST_STATE_GUARD,
        lockManager: {
            acquire: async () => {
                assert.equal(held, false);
                held = true;
                return { assertHeld() { assert.equal(held, true); }, release() { held = false; } };
            },
        },
        discover: () => ({
            state: 'owned',
            engine: { name: 'podman' },
            handles: { container: { id: CURRENT, runtime: { running: true } } },
        }),
        runner: {
            query(engine, args) {
                if (option(args, 'reservation') === 'host-exit') return result({ removed: false });
                attempts += 1;
                return { ...result({ error: 'PLOINKY_BOX_MUTATION_RESERVED', reason, reservationId: RESERVATION }), ok: false };
            },
        },
        selectAgentLib() { assert.fail('a refused command cannot select AgentLib'); },
        reconcile() { assert.fail('a refused command cannot reconcile or replace the Box'); },
        now: () => time,
        waitDelay(ms) {
            assert.equal(held, false, 'admission backoff must never hold the workspace lock');
            waits.push(ms);
            time += ms;
        },
    });
    const options = {
        env,
        detectInsideBox: () => false,
        cwd: () => workspaceRoot,
        supervisor,
        execute() { assert.fail('a refused core command cannot execute'); },
        output: { write() {} },
        errorOutput: { write() {} },
    };
    for (const argv of [['enable', 'agent', 'fixture/agent'], ['update', 'repo', 'fixture']]) {
        attempts = 0;
        time = 0;
        waits.length = 0;
        await assert.rejects(runOuterCli(argv, options), { code: 'workspace_mutation_lock_timeout', reason: 'reserved' });
        assert.equal(attempts, 5);
        assert.deepEqual(waits, [250, 500, 1_000, 250]);
    }
    reason = 'recovery-required';
    attempts = 0;
    waits.length = 0;
    await assert.rejects(runOuterCli(['enable', 'agent', 'fixture/agent'], options), { code: 'PLOINKY_BOX_MUTATION_RESERVED' });
    assert.equal(attempts, 1);
    assert.deepEqual(waits, []);
});

test('the physical host uses its exact source lock and leaves the Box admission marker untouched', t => {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-host-source-lock-')));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const source = path.join(workspace, 'checkout');
    const data = path.join(workspace, '.ploinky', 'data');
    fs.mkdirSync(path.join(source, '.git'), { recursive: true });
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    const marker = JSON.stringify({
        markerId: 'd'.repeat(32), hostTokenHash: 'e'.repeat(64), boxGeneration: CURRENT, createdAt: Date.now(),
    });
    const markerPath = path.join(data, 'host-mutation.json');
    fs.writeFileSync(markerPath, marker, { mode: 0o600 });
    const moduleUrl = JSON.stringify(new URL('../../ploinky-box/command/hostUpdate.mjs', import.meta.url));
    const script = `
        import assert from 'node:assert/strict';
        import { updateHostPloinkySource } from ${moduleUrl};
        const [repositoryRoot, updateScopeRoot] = process.argv.slice(1);
        let held = false;
        let assertions = 0;
        let gitReads = 0;
        await updateHostPloinkySource({
            repositoryRoot, updateScopeRoot,
            lockManager: {
                acquireAt(_path, expected) {
                    held = true;
                    return {
                        assertHeld(actual) { assert.equal(actual, expected); assert.equal(held, true); assertions++; },
                        release() { held = false; },
                    };
                },
            },
            updateSelf({ repoPath, phase, updateCheckout }) {
                const record = updateCheckout({
                    repoPath, phase,
                    exec(_repo, args) {
                        assert.equal(held, true);
                        assert.equal(args[0], 'rev-parse');
                        gitReads++;
                        return { ok: false };
                    },
                });
                assert.equal(record.code, 'not-a-git-checkout');
                return { updated: false };
            },
        });
        assert.ok(assertions >= 2);
        assert.equal(gitReads, 1);
        assert.equal(held, false);
    `;
    const env = { ...process.env, PLOINKY_WORKSPACE_ROOT: workspace };
    for (const key of ['PLOINKY_HOST_MUTATION_TOKEN', 'PLOINKY_RESERVATION_ID', 'PLOINKY_RESERVATION_TOKEN_FILE']) delete env[key];
    execFileSync(process.execPath, ['--input-type=module', '-e', script, source, workspace], { cwd: workspace, env });
    assert.equal(fs.readFileSync(markerPath, 'utf8'), marker);
    assert.deepEqual(fs.readdirSync(data), ['host-mutation.json']);
});

test('a checkout mount that changes before the host lock refuses the host source update', async t => {
    const { runOuterCli } = await import('../../ploinky-box/bin/ploinky-box.mjs');
    const { createBoxSupervisor } = await import('../../ploinky-box/supervisor.mjs');
    const { buildWorkspaceIdentity } = await import('../../ploinky-box/identity.mjs');
    const { PERMISSIVE_HOST_STATE_GUARD } = await import('../helpers/hostStateFixture.mjs');
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-host-source-refusal-')));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const identity = buildWorkspaceIdentity(workspace, { markerFound: false });
    const repositoryRoot = path.join(workspace, 'checkout');
    let locked = false;
    const supervisor = createBoxSupervisor({
        repositoryRoot,
        resolveIdentity: () => identity,
        hostStateGuard: PERMISSIVE_HOST_STATE_GUARD,
        discover: () => locked ? { state: 'foreign', handles: {} } : {
            state: 'owned',
            handles: { container: { runtime: { mounts: [
                { type: 'bind', source: repositoryRoot, destination: '/opt/ploinky', rw: false },
            ] } } },
        },
        lockManager: { acquire: async () => {
            locked = true;
            return { assertHeld() {}, release() { locked = false; } };
        } },
    });
    await assert.rejects(runOuterCli(['update'], {
        detectInsideBox: () => false,
        cwd: () => workspace,
        repositoryRoot,
        supervisor,
        output: { write() {} },
        errorOutput: { write() {} },
        updateHostSource() { assert.fail('the host source updater was called after ownership changed'); },
    }), /The Box source changed before the host source update/);
    assert.equal(locked, false);
});
