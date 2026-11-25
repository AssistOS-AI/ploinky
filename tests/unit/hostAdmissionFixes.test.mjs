import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runOuterCli } from '../../ploinky-box/bin/ploinky-box.mjs';
import { BOX_LABELS } from '../../ploinky-box/constants.mjs';
import { buildWorkspaceIdentity } from '../../ploinky-box/identity.mjs';
import { createProcessRunner } from '../../ploinky-box/process.mjs';
import { createBoxSupervisor } from '../../ploinky-box/supervisor.mjs';
import { createMemoryUpdateHostState } from '../../ploinky-box/update/hostState.mjs';
import { agentLibFixture, agentLibFixtureLabels, agentLibFixtureMounts } from '../helpers/agentlibFixture.mjs';
import { PERMISSIVE_HOST_STATE_GUARD } from '../helpers/hostStateFixture.mjs';

const BOX_ID = 'a'.repeat(64);
const RESERVATION_ID = 'b'.repeat(32);
const TOKEN_FILE = `.ploinky/data/reservations/${RESERVATION_ID}/token`;
const sink = { write() {} };
const option = (argv, name) => argv[argv.indexOf(name) + 1];
const reply = (record, ok = true) => ({ ok, stdout: JSON.stringify(record) });

function workspace(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-host-admission-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky'));
    fs.mkdirSync(path.join(root, '.data'));
    fs.writeFileSync(path.join(root, '.data', '.layout.json'), '{"version":4}');
    return root;
}

function fixture(root, { admission = 'marker', notify = () => {}, core = {}, discover, mounts } = {}) {
    const identity = buildWorkspaceIdentity(root, { markerFound: true });
    const repositoryRoot = path.join(root, 'checkout');
    const selection = agentLibFixture(root);
    const ownership = {
        state: 'owned', engine: { name: 'fake-engine', identity: 'test-engine' },
        handles: { container: {
            id: BOX_ID,
            labels: {
                [BOX_LABELS.routerHostPort]: '8080', [BOX_LABELS.mediaHostPort]: '7882',
                ...agentLibFixtureLabels(selection),
            },
            runtime: { running: true, mounts: [
                ...agentLibFixtureMounts(selection, root),
                ...(mounts ? mounts(repositoryRoot) : [
                    { type: 'bind', source: repositoryRoot, destination: '/opt/ploinky', rw: false },
                ]),
            ] },
        } },
    };
    const events = [];
    let held = false;
    let marker;
    function record(event) {
        events.push(event);
        notify(event);
    }
    const store = createMemoryUpdateHostState();
    const env = admission === 'owner' ? {
        PLOINKY_RESERVATION_ID: RESERVATION_ID, PLOINKY_RESERVATION_TOKEN_FILE: TOKEN_FILE,
    } : {};
    const supervisor = createBoxSupervisor({
        env, repositoryRoot, launchCwd: root, updateHostState: store,
        resolveIdentity: () => identity,
        discover: () => discover ? discover(ownership) : ownership,
        hostStateGuard: PERMISSIVE_HOST_STATE_GUARD,
        validateExistingImage: () => ({ immutableId: 'test-image' }),
        validateContainer: () => {},
        lockManager: { acquire: async () => {
            assert.equal(held, false, 'another host transaction already holds the workspace lock');
            held = true;
            record('lock');
            return {
                assertHeld(instance) { assert.ok(held); assert.equal(instance, identity.instance); },
                release() { held = false; record('release'); },
            };
        } },
        queryReservation(_engine, argv) {
            const command = option(argv, 'reservation');
            assert.ok(argv.includes(BOX_ID));
            assert.ok(held);
            record(command);
            if (command === 'mark-recovery') return reply({ marked: true });
            if (command === 'host-exit') {
                assert.equal(option(argv, '--marker'), marker);
                marker = undefined;
                return reply({ removed: true });
            }
            assert.equal(command, 'host-enter');
            if (admission === 'owner') {
                return reply({ status: 'owner', reservationId: RESERVATION_ID, tokenFile: TOKEN_FILE });
            }
            if (admission !== 'marker') {
                marker = option(argv, '--marker');
                return reply({ error: 'PLOINKY_BOX_MUTATION_RESERVED', reason: admission }, false);
            }
            marker = option(argv, '--marker');
            return reply({ status: 'marker', markerId: marker });
        },
        runner: {
            run(_engine, argv) {
                if (argv[0] === 'container' && argv[1] === 'stop') record('outer-stop');
                else record('core-stop');
            },
            query: () => reply({ initialized: true }),
            stream: async () => ({ ok: true }),
            ...core,
        },
        selectAgentLib: async () => ({ selection }),
        reconcile: async () => ({ ownership, hostPort: 8080, mediaHostPort: 7882, action: 'reused' }),
        resolveHostReachableIpv4: async () => '',
        readEdgeDesired: () => null,
        scanGpuAgents: () => [],
        stdout: sink, stderr: sink,
    });
    return {
        events,
        held: () => held,
        hasMarker: () => marker !== undefined,
        recovery: () => store.read('update-recovery', identity.instance),
        dispatch(argv, hooks = {}) {
            return runOuterCli(argv, {
                env, repositoryRoot, updateHostState: store, supervisor,
                detectInsideBox: () => false, cwd: () => root, output: sink, errorOutput: sink,
                ...hooks,
            });
        },
    };
}

async function runInterruptProbe(mode, root) {
    const record = event => process.stdout.write(`${event}\n`);
    const terminated = path.join(root, 'core-terminated');
    const script = `
        const fs = require('node:fs');
        process.on('SIGTERM', () => { fs.writeFileSync(process.argv[1], 'SIGTERM'); process.exit(0); });
        process.stdout.write('core-start\\n');
        setTimeout(() => process.exit(98), 2_000);
    `;
    const runner = createProcessRunner();
    const startArgs = ['-e', script, terminated];
    const f = fixture(root, { notify(event) {
        record(event);
        if (mode === 'exit' && event === 'host-exit') {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
            record('host-exit-ack');
        }
    }, core: {
        stream(_engine, argv, options) {
            if (!argv.includes('start')) return { ok: true };
            return runner.stream(process.execPath, startArgs, { ...options, stdout: process.stdout });
        },
        runCoreExec(_engine, argv, options) {
            assert.ok(argv.some(arg => /^PLOINKY_UPDATE_OPERATION=[a-f0-9]{32}$/.test(arg)));
            return runner.runCoreExec(process.execPath, startArgs, { ...options, stdout: process.stdout });
        },
        query(_engine, argv) {
            if (argv[1] === 'inspect') return { ok: true, stdout: 'true' };
            assert.equal(fs.readFileSync(terminated, 'utf8'), 'SIGTERM');
            record('writer-probed-after-client-exit');
            if (mode === 'start-uncertain') return { ok: false, stderr: 'writer listing unavailable' };
            return reply([]);
        },
    } });
    try {
        await f.dispatch(mode.startsWith('start') ? ['start', 'fixture'] : ['list', 'agents'], {
            execute() {
                record('core-exec');
                return mode === 'exit' ? 0 : new Promise(() => { setInterval(() => {}, 100); });
            },
        });
    } catch (error) {
        if (mode === 'start-uncertain' && error.code === 'PLOINKY_BOX_UPDATE_QUIESCENCE_UNCERTAIN') {
            const recovery = f.recovery();
            assert.equal(recovery?.containerId, BOX_ID);
            assert.equal(recovery?.cause, 'signal:SIGTERM');
            assert.match(recovery.marker, /^PLOINKY_UPDATE_OPERATION=[a-f0-9]{32}$/);
            record('writer-recovery-barrier');
            await assert.rejects(f.dispatch(['list', 'agents'], {
                execute() { assert.fail('forwarded while a prior writer could still be active'); },
            }), { code: 'PLOINKY_BOX_UPDATE_RECOVERY_REQUIRED' });
            record('configure-blocked');
            await assert.rejects(f.dispatch(['update'], {
                updateHostSource() { assert.fail('host checkout updated while a prior writer could still be active'); },
            }), { code: 'PLOINKY_BOX_UPDATE_RECOVERY_REQUIRED' });
            record('host-source-update-blocked');
        }
        record(error.code || error.message);
        process.exitCode = 1;
    }
}

async function interruptProbe(t, mode, trigger, signal) {
    const child = spawn(process.execPath, [import.meta.filename, '--interrupt-probe', mode, workspace(t)], {
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    let stdout = '';
    let stderr = '';
    let interrupted = false;
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout += chunk;
        if (!interrupted && stdout.split('\n').includes(trigger)) {
            interrupted = true;
            child.kill(signal);
        }
    });
    const [code, receivedSignal] = await once(child, 'close');
    assert.ok(interrupted, stderr || stdout);
    return { code, signal: receivedSignal, events: stdout.trim().split('\n') };
}

if (process.argv[2] === '--interrupt-probe') {
    await runInterruptProbe(process.argv[3], process.argv[4]);
} else {
    test('interrupting a forwarded generic command leaves no host admission marker or lock', { timeout: 5_000 }, async t => {
        const run = await interruptProbe(t, 'generic', 'core-exec', 'SIGTERM');
        assert.deepEqual(run, {
            code: null, signal: 'SIGTERM', events: ['lock', 'host-enter', 'host-exit', 'release', 'core-exec'],
        });
    });

    test('a signal queued during host-exit releases the lock and cancels generic forwarding', { timeout: 5_000 }, async t => {
        const run = await interruptProbe(t, 'exit', 'host-exit', 'SIGTERM');
        assert.deepEqual(run, {
            code: 1, signal: null, events: [
                'lock', 'host-enter', 'host-exit', 'host-exit-ack', 'release', 'PLOINKY_BOX_TRANSACTION_INTERRUPTED',
            ],
        });
    });

    test('a start interrupted by SIGHUP clears its marker under the lock after rollback', { timeout: 5_000 }, async t => {
        const run = await interruptProbe(t, 'start', 'core-start', 'SIGHUP');
        assert.equal(run.code, 1);
        assert.equal(run.signal, null);
        const exit = run.events.indexOf('host-exit');
        assert.ok(run.events.indexOf('core-start') < exit && exit < run.events.indexOf('release'), run.events.join(', '));
        assert.ok(run.events.indexOf('writer-probed-after-client-exit') > run.events.indexOf('core-start'),
            run.events.join(', '));
        assert.ok(run.events.indexOf('core-stop') > run.events.indexOf('writer-probed-after-client-exit'),
            run.events.join(', '));
        assert.ok(run.events.indexOf('core-stop') < exit, run.events.join(', '));
        assert.equal(run.events.at(-1), 'PLOINKY_BOX_TRANSACTION_INTERRUPTED');
    });

    test('an interrupted start with uncertain writer proof skips rollback and clears the marker', { timeout: 5_000 }, async t => {
        const run = await interruptProbe(t, 'start-uncertain', 'core-start', 'SIGTERM');
        assert.deepEqual(run, {
            code: 1, signal: null, events: [
                'lock', 'host-enter', 'core-start', 'writer-probed-after-client-exit',
                'host-exit', 'release', 'writer-recovery-barrier',
                'lock', 'host-enter', 'writer-probed-after-client-exit', 'host-exit', 'release', 'configure-blocked',
                'lock', 'host-enter', 'writer-probed-after-client-exit', 'host-exit', 'release', 'host-source-update-blocked',
                'PLOINKY_BOX_UPDATE_QUIESCENCE_UNCERTAIN',
            ],
        });
    });

    test('the host can stop the Box while a generic command is still executing', async t => {
        const f = fixture(workspace(t));
        assert.equal(await f.dispatch(['add', 'repo', 'demo'], {
            async execute(_engine, argv, { env }) {
                assert.deepEqual(argv.slice(-3), ['add', 'repo', 'demo']);
                assert.ok(argv.includes(BOX_ID));
                assert.equal(f.held(), false);
                assert.equal(f.hasMarker(), false);
                assert.equal(Object.hasOwn(env, 'PLOINKY_HOST_MUTATION_TOKEN'), false);
                assert.equal(await f.dispatch(['stop']), 0);
                return 0;
            },
        }), 0);
        assert.deepEqual(f.events, [
            'lock', 'host-enter', 'host-exit', 'release', 'lock', 'mark-recovery', 'core-stop', 'outer-stop', 'release',
        ]);
    });

    test('generic forwarding keeps its admitted carrier without forwarding the host marker capability', async t => {
        const f = fixture(workspace(t), { admission: 'owner' });
        assert.equal(await f.dispatch(['list', 'agents'], {
            execute(_engine, argv, { env }) {
                assert.equal(f.held(), false);
                assert.ok(argv.includes(`PLOINKY_RESERVATION_ID=${RESERVATION_ID}`));
                assert.ok(argv.includes(`PLOINKY_RESERVATION_TOKEN_FILE=${TOKEN_FILE}`));
                assert.ok(!argv.includes('PLOINKY_HOST_MUTATION_TOKEN'));
                assert.equal(Object.hasOwn(env, 'PLOINKY_HOST_MUTATION_TOKEN'), false);
                return 0;
            },
        }), 0);
        assert.deepEqual(f.events, ['lock', 'host-enter', 'release']);
    });

    for (const args of [['advance', 'mutating'], ['release']]) {
        test(`reservation ${args[0]} runs with its carrier after the host lock is released`, async t => {
            const f = fixture(workspace(t), { admission: 'owner' });
            assert.equal(await f.dispatch(['reservation', ...args], { execute(_engine, argv, { env }) {
                assert.equal(f.held(), false);
                assert.ok(argv.includes(`PLOINKY_RESERVATION_ID=${RESERVATION_ID}`));
                assert.ok(argv.includes(`PLOINKY_RESERVATION_TOKEN_FILE=${TOKEN_FILE}`));
                assert.equal(Object.hasOwn(env, 'PLOINKY_HOST_MUTATION_TOKEN'), false);
                return 0;
            } }), 0);
            assert.deepEqual(f.events, ['lock', 'host-enter', 'release']);
        });
    }

    for (const [shape, mounts] of [
        ['missing', () => []],
        ['writable', source => [{ type: 'bind', source, destination: '/opt/ploinky', rw: true }]],
        ['duplicate', source => Array.from({ length: 2 }, () => ({
            type: 'bind', source, destination: '/opt/ploinky', rw: false,
        }))],
    ]) {
        test(`host self-update refuses an owned Box with a ${shape} source mount`, async t => {
            const f = fixture(workspace(t), { mounts });
            await assert.rejects(f.dispatch(['update'], {
                updateHostSource() { assert.fail('unsafe source could be updated'); },
            }), { code: 'PLOINKY_BOX_SOURCE_MISMATCH' });
            assert.deepEqual(f.events, []);
        });
    }

    for (const [state, discover] of [
        ['absent', () => ({ state: 'absent', handles: {} })],
        ['foreign', () => ({ state: 'foreign', handles: {} })],
        ['undiscoverable', () => { throw new Error('engine unavailable'); }],
    ]) {
        test(`host self-update runs unlocked when the Box is ${state}`, async t => {
            const f = fixture(workspace(t), { discover });
            // Stop after the self-update callback, before the separate Box update can take its own lock.
            const observedSelfUpdate = new Error('host checkout update callback');
            await assert.rejects(f.dispatch(['update'], { updateHostSource() {
                assert.equal(f.held(), false);
                throw observedSelfUpdate;
            } }), error => error === observedSelfUpdate);
            assert.deepEqual(f.events, []);
        });
    }

    test('host self-update refuses if the owned container changes after admission', async t => {
        let replaced = false;
        const f = fixture(workspace(t), {
            notify(event) { if (event === 'host-enter') replaced = true; },
            discover(ownership) {
                if (!replaced) return ownership;
                return { ...ownership, handles: { container: { ...ownership.handles.container, id: 'c'.repeat(64) } } };
            },
        });
        await assert.rejects(f.dispatch(['update'], {
            updateHostSource() { assert.fail('source update ran after container replacement'); },
        }), /The Box source changed before the host source update/);
        assert.deepEqual(f.events, ['lock', 'host-enter', 'host-exit', 'release']);
    });

    for (const [verb, reason] of [['shutdown', 'reserved'], ['clean', 'recovery-required']]) {
        test(`host ${verb} forwards through restrict under a ${reason} reservation`, async t => {
            const f = fixture(workspace(t), { admission: reason });
            let executed = false;
            assert.equal(await f.dispatch([verb], { execute(_engine, argv, { env }) {
                assert.equal(f.held(), true);
                assert.ok(argv.includes(BOX_ID));
                assert.equal(argv.at(-1), verb);
                assert.equal(Object.hasOwn(env, 'PLOINKY_HOST_MUTATION_TOKEN'), false);
                executed = true;
                return 0;
            } }), 0);
            assert.equal(executed, true);
            assert.deepEqual(f.events, ['lock', 'release']);
        });
    }
}
