import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { hardwareStorePaths, initializeStore } from '../../cli/sandbox/hardwareLimits/store.mjs';
import { createMutationAdmission } from '../../cli/utils/runtime/mutationAdmission.mjs';
import { runOuterCli } from '../../ploinky-box/bin/ploinky-box.mjs';
import {
    BOX_DATA_MOUNTS,
    BOX_HARDWARE_MARKER_PATH,
    BOX_HARDWARE_STORE_PATH,
    BOX_IMAGE_REFERENCE,
    BOX_READY_LINE,
} from '../../ploinky-box/constants.mjs';
import { createHardwareGateStore, hardwareGenerationDirectory } from '../../ploinky-box/hardwareLimitsGate.mjs';
import { HOST_MUTATION_TOKEN_ENV } from '../../ploinky-box/hostMutationAdmission.mjs';
import { buildWorkspaceIdentity } from '../../ploinky-box/identity.mjs';
import { containerCreateArgs } from '../../ploinky-box/lifecycle/container.mjs';
import { createBoxSupervisor } from '../../ploinky-box/supervisor.mjs';
import { ensureWorkspaceDataPaths } from '../../ploinky-box/workspace-data.mjs';
import { agentLibFixture, OUTER_IMAGE_ID_FIXTURE } from '../helpers/agentlibFixture.mjs';
import { handleFromCreateArgs } from '../helpers/hostStateFixture.mjs';

const CONTAINER_ID = 'a'.repeat(64);
const engine = { name: 'podman', identity: 'engine-fingerprint' };
const quiet = { write() {} };

function fixture(t, {
    initialStatus = 'exited', onValidateImage, afterStart, startError, imageError, hardwareWired = false,
} = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stopped-box-teardown-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky'));
    const identity = buildWorkspaceIdentity(root, { markerFound: true });
    const repositoryRoot = path.resolve(import.meta.dirname, '../..');
    const { fingerprints } = ensureWorkspaceDataPaths({ identity, lock: { assertHeld() {} } });
    const agentLib = agentLibFixture(root);
    const hardwareFingerprint = 'e'.repeat(64);
    const hardware = hardwareWired ? {
        fingerprint: hardwareFingerprint,
        mounts: [
            { source: path.join(hardwareGenerationDirectory(identity, hardwareFingerprint), 'marker.json'),
                destination: BOX_HARDWARE_MARKER_PATH, rw: false },
            { source: hardwareStorePaths({ identity }).storeRoot, destination: BOX_HARDWARE_STORE_PATH, rw: true },
        ],
    } : null;
    const container = handleFromCreateArgs(containerCreateArgs({
        identity, repositoryRoot, dataFingerprints: fingerprints, agentLib,
        imageRef: BOX_IMAGE_REFERENCE, imageId: OUTER_IMAGE_ID_FIXTURE, hostPort: 8080, cidfile: '/unused',
        hardware,
    }), CONTAINER_ID);
    container.runtime.status = initialStatus;
    container.runtime.running = initialStatus === 'running';
    const events = [];
    let held = false;
    let started = false;
    const assertHeld = instance => {
        assert.equal(instance, identity.instance);
        assert.equal(held, true, 'workspace lock is held');
    };
    const observed = { state: 'owned', engine, handles: { container } };
    const runner = {
        query(command, argv) {
            assertHeld(identity.instance);
            assert.equal(command, engine.name);
            if (argv[1] === 'logs') {
                assert.deepEqual(argv, ['container', 'logs', '--timestamps', CONTAINER_ID]);
                const stdout = started ? `2026-11-26T00:00:00.000000000Z ${BOX_READY_LINE}\n` : '';
                return { ok: true, stdout, stderr: '' };
            }
            assert.deepEqual(argv, ['container', 'inspect', '--format', '{{.State.Status}}', CONTAINER_ID]);
            return { ok: true, stdout: 'running\n', stderr: '' };
        },
        run(command, argv) {
            assertHeld(identity.instance);
            assert.equal(command, engine.name);
            assert.deepEqual(argv, ['container', 'start', CONTAINER_ID]);
            events.push('start');
            if (startError) throw startError;
            started = true;
            container.runtime.status = 'running';
            container.runtime.running = true;
            afterStart?.(observed);
        },
    };
    const supervisor = createBoxSupervisor({
        runner, repositoryRoot, env: {}, stdout: quiet, stderr: quiet,
        resolveIdentity: () => identity,
        discover() {
            assertHeld(identity.instance);
            return initialStatus === 'absent' ? { state: 'absent', engine } : observed;
        },
        lockManager: {
            async acquire(instance) {
                held = true;
                assertHeld(instance);
                events.push('lock');
                return {
                    assertHeld,
                    release() { held = false; events.push('release'); },
                };
            },
        },
        hostStateGuard: {
            underLock(_identity, _lock, _ownership, { policy }) { assert.equal(policy, 'restrict'); },
            quiescence() {
                assertHeld(identity.instance);
                events.push('quiescence');
                return [];
            },
        },
        validateExistingImage(name, id, ref) {
            assertHeld(identity.instance);
            assert.deepEqual([name, id, ref], [engine.name, OUTER_IMAGE_ID_FIXTURE, BOX_IMAGE_REFERENCE]);
            if (imageError) throw imageError;
            onValidateImage?.(observed);
            return { immutableId: id };
        },
        queryReservation() { assert.fail('teardown must not request host reservation admission'); },
    });
    return {
        root, events, agentLib, identity, container,
        invoke(verb, onExecute = () => 0) {
            return runOuterCli([verb], {
                supervisor, env: {}, cwd: () => root, detectInsideBox: () => false,
                input: { isTTY: false }, output: quiet, errorOutput: quiet,
                execute(command, argv, { env }) {
                    assertHeld(identity.instance);
                    assert.equal(command, engine.name);
                    assert.deepEqual(argv.slice(-3), [CONTAINER_ID, '/opt/ploinky/bin/ploinky-local', verb]);
                    assert.equal(argv.includes(HOST_MUTATION_TOKEN_ENV), false);
                    assert.equal(Object.hasOwn(env, HOST_MUTATION_TOKEN_ENV), false);
                    assert.equal(container.runtime.running, true);
                    events.push(verb);
                    return onExecute();
                },
            });
        },
    };
}

for (const [verb, phase] of [['clean', 'acquired'], ['shutdown', 'recovery-required']]) {
    test(`stopped Box ${verb} forwards teardown with a foreign ${phase} reservation`, async t => {
        const state = fixture(t);
        const owner = {
            scope: 'box', runtime: 'fixture-boot', boxGeneration: CONTAINER_ID,
            ownerScope: 'fixture-namespace', pid: 100, start: 'owner-start',
        };
        let actor = owner;
        const admission = createMutationAdmission({
            dataDir: path.join(state.root, '.ploinky', 'data'),
            leasePath: path.join(state.root, '.ploinky', 'running', 'workspace-start.json'),
            identify: () => actor,
            ownerIsDead: () => false,
        });
        const carrier = await admission.acquireReservation({ kind: 'workflow', runId: 'fixture-deploy' });
        actor = { ...owner, pid: 101, start: 'foreign-start' };
        if (phase === 'recovery-required') admission.markReservationRecoveryIfForeign({ reason: 'fixture-stop' });
        assert.equal(admission.showReservation().phase, phase);
        assert.throws(() => admission.assertMutationAdmitted({ operation: 'workspace-start' }), {
            code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED',
        });
        assert.equal(await state.invoke(verb, () => {
            // Model the existing in-Box teardown's reservation marking in the fake exec.
            admission.markReservationRecoveryIfForeign({ reason: verb });
            return 0;
        }), 0);
        assert.deepEqual(state.events, ['lock', 'quiescence', 'start', verb, 'release']);
        assert.equal(admission.showReservation().phase, 'recovery-required');
        assert.equal(admission.showReservation().id, carrier.reservationId);
    });
}

test('running Box teardown preserves the in-Box exit status and absent Box teardown does not create one', async t => {
    const running = fixture(t, { initialStatus: 'running' });
    assert.equal(await running.invoke('shutdown', () => 17), 17);
    assert.deepEqual(running.events, ['lock', 'shutdown', 'release']);
    const absent = fixture(t, { initialStatus: 'absent' });
    assert.equal(await absent.invoke('clean'), 0);
    assert.deepEqual(absent.events, ['lock', 'release']);
});

test('stopped Box teardown with no reservation preserves the in-Box exit status', async t => {
    const state = fixture(t);
    assert.equal(await state.invoke('clean', () => 17), 17);
    assert.deepEqual(state.events, ['lock', 'quiescence', 'start', 'clean', 'release']);
});

test('a paused Box is not started for teardown', async t => {
    const state = fixture(t, { initialStatus: 'paused' });
    await assert.rejects(state.invoke('clean'), /stopped/i);
    assert.deepEqual(state.events, ['lock', 'release']);
});

for (const [stateName, setup, reason, hardwareWired] of [
    ['saved-on hardware gate', ({ identity }) => {
        createHardwareGateStore().write(identity, true, { assertHeld() {} });
    }, /saved gate is on/],
    ['initialized hardware store', ({ identity }) => {
        initializeStore({ paths: hardwareStorePaths({ identity }), identity });
    }, /store is initialized/],
    ['unreadable hardware gate', ({ identity }) => {
        const store = createHardwareGateStore();
        fs.mkdirSync(store.rootFor(identity), { recursive: true, mode: 0o700 });
        fs.writeFileSync(store.recordPath(identity), '{corrupt', { mode: 0o600 });
    }, /saved gate is unreadable/],
    ['observed gate-on wiring without state', () => {}, /Box has hardware-limit wiring/, true],
]) {
    test(`stopped Box with ${stateName} is inspect-only for teardown`, async t => {
        const state = fixture(t, { hardwareWired });
        setup(state);
        await assert.rejects(state.invoke('clean'), error => {
            assert.equal(error.code, 'PLOINKY_BOX_HARDWARE_INSPECT_ONLY');
            assert.match(error.message, reason);
            return true;
        });
        assert.deepEqual(state.events, ['lock', 'release']);
    });
}

test('a stopped Box changing before start is not started for teardown', async t => {
    const state = fixture(t, { onValidateImage(observed) {
        observed.handles = { container: { ...observed.handles.container, id: 'b'.repeat(64) } };
    } });
    await assert.rejects(state.invoke('shutdown'), /changed/i);
    assert.deepEqual(state.events, ['lock', 'quiescence', 'release']);
});

test('stopped Box teardown refuses a changed local AgentLib mount source', async t => {
    const state = fixture(t);
    fs.appendFileSync(path.join(state.agentLib.sourceDir, 'index.mjs'), 'export const changed = true;\n');
    await assert.rejects(state.invoke('clean'), /mounted achillesAgentLib source.+changed/i);
    assert.deepEqual(state.events, ['lock', 'quiescence', 'release']);
});

test('stopped Box teardown refuses a different dependency bind with otherwise valid directory fingerprints', async t => {
    const state = fixture(t);
    const alternate = fs.mkdtempSync(path.join(state.root, 'alternate-dependencies-'));
    const mount = state.container.runtime.mounts.find(({ destination }) => destination === BOX_DATA_MOUNTS.dependencies);
    mount.source = alternate;
    await assert.rejects(state.invoke('shutdown'), /mount.*incompatible/i);
    assert.deepEqual(state.events, ['lock', 'quiescence', 'release']);
});

test('a started Box changing before teardown is not dispatched to', async t => {
    const state = fixture(t, { afterStart(observed) { observed.engine = { ...engine, identity: 'other-engine' }; } });
    await assert.rejects(state.invoke('clean'), /changed/i);
    assert.deepEqual(state.events, ['lock', 'quiescence', 'start', 'release']);
});

test('stopped Box image and start failures propagate before dispatch', async t => {
    const failure = new Error('fixture failure');
    const image = fixture(t, { imageError: failure });
    await assert.rejects(image.invoke('clean'), error => error === failure);
    assert.deepEqual(image.events, ['lock', 'quiescence', 'release']);
    const start = fixture(t, { startError: failure });
    await assert.rejects(start.invoke('shutdown'), error => error === failure);
    assert.deepEqual(start.events, ['lock', 'quiescence', 'start', 'release']);
});
