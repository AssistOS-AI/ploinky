import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'supervision-'));
process.env.PLOINKY_WORKSPACE_ROOT = root;
process.env.PLOINKY_WATCHDOG_TEST_MODE = '1';
const data = path.join(root, '.ploinky', 'data');
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { withActiveNoWaitWorkerLifecycleLease } = await import('../../cli/commands/noWaitWorker.js');
const { monitorTick } = await import('../../cli/server/containerMonitor.js');
const watchdog = await import('../../cli/server/Watchdog.js');
const { createWorkspaceMutationLease, releaseWorkspaceMutationLease } = await import('../../cli/utils/runtime/maintenanceLocks.js');
const marker = path.join(data, 'host-mutation.json');
function publishMarker(t) {
    fs.writeFileSync(marker, JSON.stringify({
        markerId: 'later-host', hostTokenHash: 'c'.repeat(64), boxGeneration: 'd'.repeat(64),
        createdAt: new Date().toISOString(),
    }), { mode: 0o600, flag: 'wx' });
    t.after(() => fs.rmSync(marker, { force: true }));
}

test('I1 a detached activation waits out a foreign marker and rechecks the selected lifecycle', async t => {
    const identity = { containerName: 'background', routeKey: 'worker' };
    let generation = 'before';
    let delays = 0;
    let callbacks = 0;
    let now = 0;
    const result = await withActiveNoWaitWorkerLifecycleLease(identity, lifecycle => {
        callbacks++;
        assert.equal(lifecycle.generation, 'after');
        return 'activated';
    }, {
        timeoutMs: 1000, pollIntervalMs: 25, nowFn: () => now,
        loadFn() {
            if (generation === 'before' && !fs.existsSync(marker)) publishMarker(t);
            return { generation };
        },
        sleepFn(ms) {
            assert.ok(ms > 0 && ms <= 25);
            assert.equal(fs.existsSync(path.join(root, '.ploinky/running/workspace-start.json')), false);
            delays++;
            now += ms;
            generation = 'after';
            fs.unlinkSync(marker);
        },
    });
    assert.equal(result, 'activated');
    assert.equal(delays, 1);
    assert.equal(callbacks, 1);
    // A callback may already have written. A nested refusal must never replay it.
    await assert.rejects(withActiveNoWaitWorkerLifecycleLease(identity, () => {
        callbacks++;
        throw Object.assign(new Error('nested mutation'), { code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED', reason: 'host-mutation' });
    }, { loadFn: () => ({ generation }), sleepFn: () => assert.fail('replayed admitted callback') }), /nested mutation/);
    assert.equal(callbacks, 2);
});

test('I1 a persistent host marker consumes only the no-wait lifecycle deadline', async t => {
    publishMarker(t);
    let now = 0;
    await assert.rejects(withActiveNoWaitWorkerLifecycleLease({ containerName: 'worker', routeKey: 'worker' },
        () => assert.fail('foreign marker admitted a mutation'), {
            loadFn: () => ({ generation: 'selected' }), timeoutMs: 1000, pollIntervalMs: 220,
            nowFn: () => now, sleepFn: ms => { now += ms; },
        }), { code: 'NO_WAIT_EDGE_LEASE_TIMEOUT' });
    assert.equal(now, 1000);
});

test('I2 a dead host marker permits a Watchdog tick, its lease and Router health restart', async t => {
    publishMarker(t);
    let syncs = 0;
    monitorTick({
        targets: new Map(), isShuttingDown: () => false,
        inspectWorkspaceStartLock: () => ({ active: false }),
        syncManagedContainers: () => { syncs++; }, readRoutingConfig: () => ({}), log() {},
    });
    assert.equal(syncs, 1);
    const lease = createWorkspaceMutationLease({ operation: 'watchdog-restart:background', callerClass: 'watchdog' });
    assert.equal(releaseWorkspaceMutationLease(lease), true);

    watchdog.resetManagerState();
    t.after(watchdog.resetManagerState);
    let signals = 0;
    watchdog.state.childProcess = { pid: 4242, kill(signal) { assert.equal(signal, 'SIGTERM'); signals++; } };
    watchdog.state.healthCheckFailures = watchdog.CONFIG.HEALTH_CHECK_FAILURES_THRESHOLD - 1;
    await watchdog.runHealthCheckTick({ performHealthCheckImpl: async () => false, appendLogImpl() {} });
    assert.equal(signals, 1);
    assert.equal(watchdog.state.pendingHealthCheckRestart, true);
    assert.ok(fs.existsSync(marker));
});

test('I5 a short critical section admits a Router retry, persistent lock contention returns 503', async t => {
    const { assertRouterMutationAdmitted, routerMutationRefusal } = await import('../../cli/server/workspaceMutationDispatch.mjs');
    const lock = path.join(data, 'admission.lock');
    function hold() {
        fs.writeFileSync(lock, JSON.stringify({ scope: 'host', runtime: 'fixture', pid: process.pid,
            start: 'fixture', nonce: 'a'.repeat(32) }), { flag: 'wx', mode: 0o600 });
    }
    hold();
    t.after(() => fs.rmSync(lock, { force: true }));
    const started = performance.now();
    assert.throws(() => assertRouterMutationAdmitted('agent-enable'), error => {
        const response = routerMutationRefusal(error);
        assert.equal(response?.status, 503);
        assert.equal(response?.code, 'admission_unavailable');
        return error.code === 'PLOINKY_ADMISSION_LOCK_TIMEOUT';
    });
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 80 && elapsed < 500, `unexpected Router wait: ${elapsed} ms`);

    // Release immediately after one real contested publication, before the
    // next attempt. This avoids depending on scheduling a timer in the Router.
    const link = fs.linkSync;
    let released = false;
    t.mock.method(fs, 'linkSync', function (from, to) {
        try { return link.call(this, from, to); }
        catch (error) {
            if (to === lock && error.code === 'EEXIST' && !released) {
                released = true;
                fs.unlinkSync(lock);
            }
            throw error;
        }
    });
    assert.doesNotThrow(() => assertRouterMutationAdmitted('agent-enable'));
    assert.equal(released, true);
    assert.equal(fs.existsSync(path.join(data, 'mutation-reservation.json')), false);
});

test('I3 a reservation published after host forwarding still fences variable and expose writes', async () => {
    const { acquireReservation, releaseReservation } = await import('../../cli/utils/runtime/mutationAdmission.mjs');
    const { handleCommand } = await import('../../cli/commands/cli.js');
    const { handleVarStdinCommand } = await import('../../cli/commands/envVarCommands.js');
    const { Readable } = await import('node:stream');
    const carrier = await acquireReservation({ kind: 'workflow', runId: 'in-box' });
    const secrets = path.join(data, '.secrets');
    try {
        for (const argv of [['var', 'M1_FIXTURE', 'one'], ['expose', 'M1_FIXTURE', '$M1_FIXTURE', 'example']]) {
            await assert.rejects(handleCommand(argv), { code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED', reason: 'reserved' });
        }
        await assert.rejects(handleVarStdinCommand('M1_FIXTURE', Readable.from(['value'])), {
            code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED',
        });
        await handleCommand(['vars']);
        assert.equal(fs.existsSync(secrets), false);
    } finally { releaseReservation({ carrier }); }
});
