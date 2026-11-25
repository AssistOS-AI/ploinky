import assert from 'node:assert/strict';
import fs from 'node:fs';
import { on } from 'node:events';
import { Worker } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-mutation-'));
process.env.PLOINKY_WORKSPACE_ROOT = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const locks = await import('../../cli/utils/runtime/maintenanceLocks.js');
const reserved = { code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED', reason: 'reserved' };
const request = { operation: 'agent-enable', callerClass: 'router-request' };

// The pause is reached only after publication and a real drain inspection.
// Resuming it schedules the next inspection without waiting for wall time.
async function fixture() {
    const { createMutationAdmission } = await import('../../cli/utils/runtime/mutationAdmission.mjs');
    let resume;
    const admission = createMutationAdmission({
        wait: () => new Promise(resolve => { resume = resolve; }),
    });
    const acquire = () => admission.acquireReservation({
        kind: 'workflow', runId: 'full-deploy', inspectLease: locks.inspectWorkspaceStartLock,
    });
    return { admission, acquire, resume: () => { assert.ok(resume); resume(); } };
}

test('AC1-2 reservation published after exclusive lease creation refuses and unlinks that exact lease', async () => {
    const f = await fixture();
    let acquiring;
    assert.throws(() => locks.createWorkspaceMutationLease({
        ...request,
        afterLeaseWrite() {
            assert.equal(fs.existsSync(locks.WORKSPACE_START_LOCK_PATH), true);
            acquiring = f.acquire();
            assert.equal(f.admission.showReservation().phase, 'reserved');
        },
    }), reserved);
    assert.equal(fs.existsSync(locks.WORKSPACE_START_LOCK_PATH), false);
    f.resume();
    const carrier = await acquiring;
    assert.equal(f.admission.releaseReservation({ carrier }).released, true);
});

test('AC1-3 reservation first refuses a lease and lease first drains before acquisition', async () => {
    const f = await fixture();
    const first = await f.acquire();
    assert.throws(() => locks.createWorkspaceMutationLease(request), reserved);
    assert.equal(f.admission.releaseReservation({ carrier: first }).released, true);

    const active = locks.createWorkspaceMutationLease(request);
    const waiting = f.acquire();
    assert.equal(f.admission.showReservation().phase, 'reserved');
    assert.equal(locks.inspectWorkspaceStartLock().lock.token, active.token);
    assert.equal(locks.releaseWorkspaceMutationLease(active), true);
    f.resume();
    const carrier = await waiting;
    assert.equal(f.admission.showReservation().phase, 'acquired');
    assert.equal(f.admission.releaseReservation({ carrier }).released, true);
});

test('AC1-3 1000 seeded publication schedules have zero simultaneous admitted writers', { timeout: 180_000 }, async t => {
    // These schedules exercise real exclusive creates, renames, reads and
    // unlinks. Power-loss durability is independent of their ordering.
    t.mock.method(fs, 'fsyncSync', () => {});
    const { createMutationAdmission } = await import('../../cli/utils/runtime/mutationAdmission.mjs');
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'interleaved-writers-'));
    const admission = createMutationAdmission({
        dataDir: path.join(workspace, '.ploinky', 'data'),
        leasePath: path.join(workspace, '.ploinky', 'running', 'workspace-start.json'),
        // Both writers stay alive for this test. Process-death recovery has
        // separate tests, including the case where the OS cannot prove death.
        ownerIsDead: () => false,
        wait: () => sleep(1),
    });
    const cell = () => new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const active = cell();
    const overlaps = cell();
    const gate = cell();
    const reservationBit = 2;
    const worker = new Worker(new URL('../helpers/admissionLeaseActor.mjs', import.meta.url), {
        workerData: { active, overlaps, gate }, execArgv: [],
        env: { ...process.env, PLOINKY_WORKSPACE_ROOT: workspace },
    });
    const messages = on(worker, 'message');
    t.after(async () => {
        await messages.return();
        await worker.terminate();
        fs.rmSync(workspace, { recursive: true, force: true });
    });
    const next = async () => (await messages.next()).value[0];
    assert.equal(await next(), 'ready');
    let seed = 67345;
    function draw(max) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        return (seed >>> 8) % max;
    }
    const counts = [0, 0, 0, 0];
    const unexpected = [];
    for (let i = 0; i < 1_000; i++) {
        const schedule = draw(4);
        counts[schedule]++;
        Atomics.store(gate, 0, 0);
        const pause = ['none', 'entered', 'written', 'none'][schedule];
        const args = { pause, delay: draw(4), hold: draw(4) };
        if (schedule !== 0) worker.postMessage(args);
        if (pause !== 'none') assert.equal(await next(), pause);
        if (schedule === 3) await sleep(draw(4));
        const entered = admission.acquireReservation({
            kind: 'workflow', runId: 'full-deploy',
        }).then(carrier => {
            if (Atomics.or(active, 0, reservationBit)) Atomics.add(overlaps, 0, 1);
            return carrier;
        });
        if (schedule === 0) {
            await entered;
            // Keep this admitted writer active until the other thread's actual
            // lease attempt finishes. Removing its admission check causes overlap.
            worker.postMessage(args);
        } else if (pause !== 'none') {
            await sleep(draw(4));
            Atomics.store(gate, 0, 1);
            Atomics.notify(gate, 0);
        }
        const outcome = await next();
        assert.ok(['released', 'refused'].includes(outcome));
        const carrier = await entered;
        Atomics.and(active, 0, ~reservationBit);
        assert.equal(admission.releaseReservation({ carrier }).released, true);
        assert.equal(Atomics.load(overlaps, 0), 0, `simultaneously admitted writers in seeded round ${i}`);
        if ((schedule === 0 || schedule === 2) && outcome !== 'refused') unexpected.push({ i, schedule, outcome });
        if (schedule === 1 && outcome !== 'released') unexpected.push({ i, schedule, outcome });
    }
    assert.deepEqual(unexpected, []);
    assert.ok(counts.every(count => count > 0));
});

test('AC1-11 source preparation and verified update refuse before repository work', async () => {
    const { prepareDefaultBootRepositories } = await import('../../cli/commands/ploinkyboot.js');
    const { updateCheckoutFastForward } = await import('../../cli/utils/git/verifiedUpdate.js');
    const f = await fixture();
    const carrier = await f.acquire();
    try {
        assert.throws(() => prepareDefaultBootRepositories({ bootRepos: [] }), reserved);
        assert.throws(() => updateCheckoutFastForward({
            repoPath: root, phase: 'sources', exec() { assert.fail('git reached under a foreign reservation'); },
        }), reserved);
    } finally { f.admission.releaseReservation({ carrier }); }
});

test('AC1-11 preparing a projected tree refuses before controller store initialization', async () => {
    const { createPrivateStore } = await import('../../cli/utils/editableRepos/privateStore.mjs');
    const f = await fixture();
    const carrier = await f.acquire();
    const store = createPrivateStore('liveFixture', { workspaceRoot: root });
    try {
        assert.throws(() => store.projectTree('a'.repeat(40)), reserved);
        assert.equal(fs.existsSync(store.directory), false);
    } finally { f.admission.releaseReservation({ carrier }); }
});
