import assert from 'node:assert/strict';
import fs from 'node:fs';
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

test('AC1-3 1000 seeded publication schedules have zero simultaneous admitted writers', async t => {
    // These schedules exercise real exclusive creates, renames, reads and
    // unlinks. Power-loss durability is independent of their ordering.
    t.mock.method(fs, 'fsyncSync', () => {});
    const f = await fixture();
    const admitted = new Set();
    let overlaps = 0;
    let seed = 67345;
    const counts = [0, 0, 0];
    const enter = (name) => {
        if (admitted.size) overlaps++;
        admitted.add(name);
    };
    for (let i = 0; i < 1_000; i++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const schedule = seed % 3;
        counts[schedule]++;
        let acquiring;
        let lease;
        function publish() {
            acquiring = f.acquire().then(carrier => { enter('reservation'); return carrier; });
        }
        if (schedule === 0) {
            lease = locks.createWorkspaceMutationLease(request);
            enter('lease');
            publish();
            assert.equal(f.admission.showReservation().phase, 'reserved');
            assert.equal(locks.releaseWorkspaceMutationLease(lease), true);
            admitted.delete('lease');
            f.resume();
        } else if (schedule === 1) {
            assert.throws(() => locks.createWorkspaceMutationLease({ ...request, afterLeaseWrite: publish }), reserved);
            assert.equal(fs.existsSync(locks.WORKSPACE_START_LOCK_PATH), false);
            f.resume();
        } else {
            publish();
        }
        const carrier = await acquiring;
        assert.throws(() => locks.createWorkspaceMutationLease(request), reserved);
        assert.equal(f.admission.releaseReservation({ carrier }).released, true);
        admitted.delete('reservation');
    }
    assert.ok(counts.every(count => count > 0));
    assert.equal(overlaps, 0);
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
