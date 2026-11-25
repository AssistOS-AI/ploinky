import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

import { createAdmissionState, recordedOwnerIsDead } from '../../cli/utils/runtime/admission/state.mjs';
import { readProcessScope } from '../../cli/utils/git/checkoutLock.js';
import { createMutationAdmission } from '../../cli/utils/runtime/mutationAdmission.mjs';

const GENERATION = 'a'.repeat(64);
const PREVIOUS_GENERATION = 'b'.repeat(64);
const HOST_TOKEN = 'd'.repeat(64);
const LOCK_TIMEOUT = 'PLOINKY_ADMISSION_LOCK_TIMEOUT';
const INVALID_STATE = 'PLOINKY_ADMISSION_STATE_INVALID';
const CURRENT = { scope: 'box', runtime: 'new-run', ownerScope: 'new-namespace', pid: 100, start: '9' };
const PREVIOUS = { scope: 'box', runtime: 'old-run', ownerScope: 'old-namespace', pid: 100, start: '8' };

function fixture(t, { actor = CURRENT, ownerIsDead = () => false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-admission-state-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, '.ploinky');
    const dataDir = path.join(stateDir, 'data');
    const lockPath = path.join(dataDir, 'admission.lock');
    const bindingPath = path.join(dataDir, 'admission-generation.json');
    const options = { dataDir, identify: () => actor, ownerIsDead };
    const state = createAdmissionState(dataDir, options);
    return {
        root, stateDir, dataDir, lockPath, bindingPath, state,
        admission: createMutationAdmission({ ...options, leasePath: path.join(root, 'lease') }),
        setActor(next) { actor = next; },
        writeLock(holder, target = lockPath) {
            const record = { ...holder, nonce: '1'.repeat(32) };
            fs.writeFileSync(target, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
            return record;
        },
        bind(generation, boundActor = actor) {
            state.ready(true);
            state.write(bindingPath, { runtime: boundActor.runtime, boxGeneration: generation });
        },
    };
}

const mode = target => fs.lstatSync(target).mode & 0o7777;
const read = target => JSON.parse(fs.readFileSync(target, 'utf8'));

test('ordinary admission reclaims an earlier Box run and its stale reclaim guard', t => {
    const deadPid = 250;
    const f = fixture(t, { ownerIsDead(owner, actor) {
        assert.equal(owner.runtime, actor.runtime, 'do not probe a PID in another namespace');
        return owner.pid === deadPid;
    } });
    f.bind(GENERATION);
    f.writeLock({ ...CURRENT, pid: deadPid, start: '3', boxGeneration: GENERATION });
    assert.doesNotThrow(() => f.admission.assertMutationAdmitted({ operation: 'workspace-start' }));
    assert.equal(fs.existsSync(f.lockPath), false);

    const old = { ...PREVIOUS, boxGeneration: GENERATION };
    f.writeLock(old);
    const guardPath = `${f.lockPath}.reclaim`;
    f.writeLock(old, guardPath);

    assert.equal(f.admission.withMutationClaim({ operation: 'prepare' }, () => 'finished'), 'finished');
    assert.equal(fs.existsSync(f.lockPath), false);
    assert.equal(fs.existsSync(guardPath), false);
    assert.deepEqual(read(f.bindingPath), { runtime: CURRENT.runtime, boxGeneration: GENERATION });
});

test('ordinary admission retains foreign, live, and unproven holders', t => {
    const f = fixture(t);
    f.bind(GENERATION);
    for (const holder of [
        { ...CURRENT, boxGeneration: GENERATION },
        { ...PREVIOUS, scope: 'host', boxGeneration: GENERATION },
        { ...PREVIOUS, boxGeneration: PREVIOUS_GENERATION },
        { ...PREVIOUS, boxGeneration: null },
        { ...PREVIOUS, ownerScope: '', boxGeneration: GENERATION },
    ]) {
        const lock = f.writeLock(holder);
        assert.throws(() => f.admission.assertMutationAdmitted({ callerClass: 'router-request' }),
            { code: LOCK_TIMEOUT });
        assert.deepEqual(read(f.lockPath), lock);
        fs.unlinkSync(f.lockPath);
    }
});

test('a local start nonce cannot disprove a live owner, but ESRCH establishes death', t => {
    if (process.platform === 'darwin') {
        // The unit runner's sandbox may refuse the Darwin process probes.
        const execFile = childProcess.execFileSync;
        const mock = t.mock.method(childProcess, 'execFileSync', (command, ...args) => {
            if (command === '/usr/sbin/sysctl') return 'boot-timestamp';
            if (command === '/bin/ps') return 'observed-start';
            return execFile(command, ...args);
        });
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    }
    const actor = { ...CURRENT, scope: 'host', pid: process.pid, ownerScope: readProcessScope()?.scope };
    assert.ok(actor.ownerScope, 'an observable process scope is required');
    const f = fixture(t, { actor, ownerIsDead: recordedOwnerIsDead });
    f.state.ready(true);
    const owner = { ...actor, boxGeneration: null, start: 'local:fixture' };
    const deadPid = process.pid + 1;
    const kill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
        if (pid === deadPid) {
            assert.equal(signal, 0);
            throw Object.assign(new Error('missing fixture process'), { code: 'ESRCH' });
        }
        return kill(pid, signal);
    });
    f.writeLock({ ...owner, pid: deadPid });
    assert.doesNotThrow(() => f.state.locked(() => {}, { failFast: true }));
    const live = f.writeLock(owner);
    assert.throws(() => f.state.locked(() => assert.fail('live process was displaced'), { failFast: true }),
        { code: LOCK_TIMEOUT });
    assert.deepEqual(read(f.lockPath), live);
});

test('first host entry can use the exact requested generation and a prior binding for a legacy lock', t => {
    const conflict = fixture(t);
    conflict.bind(PREVIOUS_GENERATION, PREVIOUS);
    const holder = conflict.writeLock({ ...PREVIOUS, boxGeneration: GENERATION });
    assert.throws(() => conflict.admission.enterHostMutation({
        markerId: 'host-entry', generation: GENERATION, hostToken: HOST_TOKEN, afterQuiescence: true,
    }), { code: LOCK_TIMEOUT });
    assert.deepEqual(read(conflict.lockPath), holder);
    assert.deepEqual(read(conflict.bindingPath), { runtime: PREVIOUS.runtime, boxGeneration: PREVIOUS_GENERATION });

    for (const legacy of [true, false]) {
        const f = fixture(t);
        if (legacy) f.bind(GENERATION, PREVIOUS);
        else f.state.ready(true);
        f.writeLock({ ...PREVIOUS, boxGeneration: legacy ? null : GENERATION });
        const args = { markerId: 'host-entry', generation: GENERATION, hostToken: HOST_TOKEN };

        assert.deepEqual(f.admission.enterHostMutation(args), { status: 'marker', markerId: 'host-entry' });
        assert.deepEqual(f.admission.exitHostMutation(args), { removed: true });
        assert.equal(fs.existsSync(f.lockPath), false);
        assert.equal(read(f.bindingPath).runtime, CURRENT.runtime);
    }
});

test('new lock records carry the validated generation before generation binding', t => {
    const f = fixture(t, { actor: { ...CURRENT, containerHint: GENERATION.slice(0, 12) } });
    assert.throws(() => f.state.locked(() => assert.fail('invalid generation entered the lock'), {
        generation: PREVIOUS_GENERATION,
    }), { code: 'PLOINKY_BOX_MUTATION_RESERVED' });
    assert.equal(fs.existsSync(f.lockPath), false);
    f.state.locked(actor => {
        assert.equal(fs.existsSync(f.bindingPath), false);
        assert.equal(read(f.lockPath).boxGeneration, GENERATION);
        assert.equal(actor.boxGeneration, GENERATION);
    }, { generation: GENERATION });
});

test('rebind across containers requires both host quiescence and a matching prior binding', async t => {
    const f = fixture(t, { actor: PREVIOUS });
    f.admission.enterHostMutation({ markerId: 'original', generation: PREVIOUS_GENERATION, hostToken: HOST_TOKEN });
    const carrier = await f.admission.acquireReservation({ kind: 'workflow', runId: 'fixture', hostToken: HOST_TOKEN });
    f.setActor(CURRENT);
    const args = { generation: GENERATION, hostToken: HOST_TOKEN, carrier };

    const foreign = f.writeLock({ ...PREVIOUS, boxGeneration: 'c'.repeat(64) });
    assert.throws(() => f.admission.rebindReservation({ ...args, afterQuiescence: true }), { code: LOCK_TIMEOUT });
    assert.deepEqual(read(f.lockPath), foreign);
    fs.unlinkSync(f.lockPath);

    const old = f.writeLock({ ...PREVIOUS, boxGeneration: PREVIOUS_GENERATION });
    assert.throws(() => f.admission.rebindReservation(args), { code: LOCK_TIMEOUT });
    assert.deepEqual(read(f.lockPath), old);
    assert.deepEqual(f.admission.rebindReservation({ ...args, afterQuiescence: true }), carrier);
    assert.equal(f.admission.showReservation().boxGeneration, GENERATION);
    assert.equal(fs.existsSync(f.lockPath), false);
});

test('fail-fast admission retries while a separate worker holds the lock', async t => {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const f = fixture(t, { ownerIsDead() { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); return false; } });
    f.bind(GENERATION);
    f.writeLock({ ...CURRENT, boxGeneration: GENERATION });
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const fs = require('node:fs');
        parentPort.postMessage('ready');
        const signal = new Int32Array(workerData.buffer);
        Atomics.wait(signal, 0, 0);
        setTimeout(() => fs.unlinkSync(workerData.target), 20);
    `, { eval: true, workerData: { buffer: signal.buffer, target: f.lockPath } });
    t.after(() => worker.terminate());
    const exit = once(worker, 'exit');
    assert.deepEqual(await once(worker, 'message'), ['ready']);
    assert.equal(f.state.locked(() => 'admitted', { failFast: true }), 'admitted');
    assert.deepEqual(await exit, [0]);
    assert.equal(fs.existsSync(f.lockPath), false);
});

test('fail-fast lock contention lasts about 100 ms and preserves the holder', t => {
    const f = fixture(t);
    f.bind(GENERATION);
    const lock = f.writeLock({ ...CURRENT, boxGeneration: GENERATION });
    const started = performance.now();
    assert.throws(() => f.state.locked(() => assert.fail('lock holder was displaced'), { failFast: true }),
        { code: LOCK_TIMEOUT });
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 90 && elapsed < 500, `timeout observed after ${elapsed} ms`);
    assert.deepEqual(read(f.lockPath), lock);
});

test('admission creates both directories explicitly under umask 0002 and strips only foreign write bits', t => {
    assertSymlinkRejection(t);
    assertForeignOwnerRejection(t);
    const f = fixture(t);
    const umask = process.umask(0o002);
    try {
        f.admission.assertMutationAdmitted({ operation: 'workspace-start' });
    } finally {
        process.umask(umask);
    }
    assert.equal(mode(f.stateDir), 0o755);
    assert.equal(mode(f.dataDir), 0o700);

    fs.chmodSync(f.stateDir, 0o775);
    fs.chmodSync(f.dataDir, 0o773);
    const sibling = path.join(f.stateDir, 'running');
    fs.mkdirSync(sibling);
    fs.chmodSync(sibling, 0o777);
    assert.throws(() => f.admission.showReservation(), { code: INVALID_STATE });
    assert.equal(mode(f.stateDir), 0o775);
    assert.equal(mode(f.dataDir), 0o773);
    f.admission.assertMutationAdmitted({ operation: 'workspace-start' });
    assert.equal(mode(f.stateDir), 0o755);
    assert.equal(mode(f.dataDir), 0o751);
    assert.equal(mode(sibling), 0o777);
});

function assertSymlinkRejection(t) {
    for (const targetName of ['stateDir', 'dataDir']) {
        const f = fixture(t);
        const target = path.join(f.root, 'external');
        fs.mkdirSync(target);
        fs.chmodSync(target, 0o777);
        if (targetName === 'dataDir') fs.mkdirSync(f.stateDir, { mode: 0o755 });
        fs.symlinkSync(target, f[targetName]);
        assert.throws(() => f.admission.assertMutationAdmitted({ operation: 'workspace-start' }), { code: INVALID_STATE });
        assert.equal(mode(target), 0o777);
        assert.deepEqual(fs.readdirSync(target), []);
    }
}

function assertForeignOwnerRejection(t) {
    const f = fixture(t);
    fs.mkdirSync(f.stateDir);
    fs.chmodSync(f.stateDir, 0o775);
    const lstat = fs.lstatSync;
    const mock = t.mock.method(fs, 'lstatSync', (target, ...args) => {
        const stat = lstat(target, ...args);
        if (target === f.stateDir) stat.uid += 1;
        return stat;
    });
    try {
        assert.throws(() => f.admission.assertMutationAdmitted({ operation: 'workspace-start' }), { code: INVALID_STATE });
    } finally {
        mock.mock.restore();
    }
    assert.equal(mode(f.stateDir), 0o775);
    assert.equal(fs.existsSync(f.dataDir), false);
}

test('a directory replacement during chmod cannot redirect mode changes', t => {
    const f = fixture(t);
    fs.mkdirSync(f.stateDir);
    fs.chmodSync(f.stateDir, 0o775);
    const replacement = path.join(f.root, 'replacement');
    const original = path.join(f.root, 'original');
    fs.mkdirSync(replacement);
    fs.chmodSync(replacement, 0o777);
    const fchmod = fs.fchmodSync;
    t.mock.method(fs, 'fchmodSync', (fd, newMode) => {
        fs.renameSync(f.stateDir, original);
        fs.renameSync(replacement, f.stateDir);
        return fchmod(fd, newMode);
    });
    assert.throws(() => f.admission.assertMutationAdmitted({ operation: 'workspace-start' }), { code: INVALID_STATE });
    assert.equal(mode(f.stateDir), 0o777);
    assert.equal(mode(original), 0o755);
    assert.equal(fs.existsSync(f.dataDir), false);
});

test('a parent replacement while opening data cannot redirect its mode change', t => {
    const f = fixture(t);
    f.state.ready(true);
    const replacement = path.join(f.root, 'replacement');
    const replacementData = path.join(replacement, 'data');
    const original = path.join(f.root, 'original');
    fs.mkdirSync(replacement);
    fs.mkdirSync(replacementData);
    fs.chmodSync(f.dataDir, 0o773);
    fs.chmodSync(replacementData, 0o773);
    const open = fs.openSync;
    let replaced = false;
    t.mock.method(fs, 'openSync', (target, ...args) => {
        if (target.endsWith('/data')) {
            fs.renameSync(f.stateDir, original);
            fs.symlinkSync(replacement, f.stateDir);
            replaced = true;
        }
        return open(target, ...args);
    });
    assert.throws(() => f.admission.assertMutationAdmitted({ operation: 'workspace-start' }), { code: INVALID_STATE });
    assert.equal(replaced, true, 'the parent was replaced after opening began');
    assert.equal(mode(replacementData), 0o773);
    assert.equal(mode(path.join(original, 'data')), 0o773);
});
