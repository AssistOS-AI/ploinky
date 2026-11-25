import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const GENERATION = 'a'.repeat(64);
const FIRST_HOST = 'b'.repeat(64);
const NEXT_HOST = 'c'.repeat(64);
const FROM = 'd'.repeat(64);
const TO = 'e'.repeat(64);
const PARTIAL = 'f'.repeat(64);
const EDITED = '1'.repeat(64);
const WRITER = 'f'.repeat(32);
const BOX_RESERVED = 'PLOINKY_BOX_MUTATION_RESERVED';

async function fixture(t) {
    const { createMutationAdmission, classifyWorkflowDrift } = await import('../../cli/utils/runtime/mutationAdmission.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-workflow-recovery-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let pid = 100;
    let role = 'full-deploy';
    const dead = new Set();
    const a = createMutationAdmission({
        dataDir: path.join(root, '.ploinky', 'data'),
        leasePath: path.join(root, '.ploinky', 'running', 'workspace-start.json'),
        identify: () => ({ scope: 'box', runtime: 'box-one', ownerScope: 'namespace-one', pid, start: String(pid) }),
        ownerIsDead: owner => dead.has(owner.pid),
        workflowRole: () => role,
    });
    a.enterHostMutation({ markerId: 'previous-host', generation: GENERATION, hostToken: FIRST_HOST });
    return { a, classifyWorkflowDrift, dead, pid: next => { pid = next; }, role: next => { role = next; } };
}

test('separate workflow steps survive PID exit and a fresh full deployment recovers journaled interruption', async t => {
    const { a, classifyWorkflowDrift, dead, pid } = await fixture(t);
    const old = await a.acquireReservation({ kind: 'workflow', runId: 'old-run', hostToken: FIRST_HOST });
    const oldHash = a.showReservation().ownerTokenHash;
    dead.add(100);
    pid(101);
    assert.equal(a.showReservation().phase, 'acquired');
    a.advanceReservation('mutating', { carrier: old });
    a.recordWorkflowDeployIntent({ repo: 'reviewed', from: FROM, to: TO, operationId: WRITER, carrier: old });
    dead.add(101);
    pid(102);
    const reservation = a.showReservation({ workflowRunId: 'new-run' });
    assert.equal(reservation.phase, 'recovery-required');
    assert.equal(reservation.recoverable, true);
    const drift = (repo, liveDigest, extra = {}) => classifyWorkflowDrift({
        status: 'content-changed', reservation, repo, liveDigest, ...extra,
    });
    assert.equal(drift('reviewed', FROM), 'deploy-interrupted');
    assert.equal(drift('reviewed', TO), 'deploy-interrupted');
    assert.equal(drift('reviewed', PARTIAL), 'content-changed');
    assert.equal(drift('reviewed', PARTIAL, { verifiedPartial: { operationId: WRITER, digest: PARTIAL } }),
        'deploy-interrupted');
    assert.equal(drift('reviewed', EDITED, { verifiedPartial: { operationId: WRITER, digest: PARTIAL } }), 'content-changed');
    assert.equal(drift('unreviewed', PARTIAL, { verifiedPartial: { operationId: WRITER, digest: PARTIAL } }),
        'content-changed');
    assert.equal(drift('reviewed', TO, { status: 'staged' }), 'staged');
    assert.equal(classifyWorkflowDrift({ status: 'content-changed', reservation: a.showReservation(),
        repo: 'reviewed', liveDigest: TO }), 'content-changed');
    assert.throws(() => a.enterHostMutation({ markerId: 'wrong', generation: GENERATION, hostToken: NEXT_HOST,
        recovery: 'workflow:old-run' }), { code: BOX_RESERVED });
    assert.equal(a.showReservation().ownerTokenHash, oldHash);
    const grant = a.enterHostMutation({ markerId: 'recovery', generation: GENERATION, hostToken: NEXT_HOST,
        recovery: 'workflow:new-run' });
    assert.equal(grant.status, 'recovery');
    assert.notEqual(a.showReservation().ownerTokenHash, oldHash);
    pid(103);
    const carrier = await a.recoverReservation({ kind: 'workflow', runId: 'new-run', hostToken: NEXT_HOST, carrier: grant });
    assert.equal(a.showReservation().runId, 'new-run');
    assert.equal(a.showReservation().phase, 'mutating');
    assert.equal(a.showReservation().journal.length, 1);
    a.advanceReservation('settled', { carrier });
    assert.equal(a.releaseReservation({ carrier }).released, true);
    assert.equal(a.showReservation(), null);
});

test('unsettled release holds the barrier and a surviving writer blocks workflow recovery', async t => {
    const { a, pid } = await fixture(t);
    const carrier = await a.acquireReservation({ kind: 'workflow', runId: 'old', hostToken: FIRST_HOST });
    a.advanceReservation('mutating', { carrier });
    let finish;
    pid(101);
    const work = a.withMutationClaim({ operation: 'store-preparation', carrier },
        () => new Promise(resolve => { finish = resolve; }));
    assert.deepEqual(a.releaseReservation({ carrier }), { released: false, phase: 'recovery-required' });
    assert.equal(a.showReservation({ workflowRunId: 'new' }).recoverable, false);
    await assert.rejects(a.recoverReservation({ kind: 'workflow', runId: 'new' }), { code: BOX_RESERVED });
    finish();
    await work;
    const recovered = await a.recoverReservation({ kind: 'workflow', runId: 'new' });
    assert.notEqual(recovered.reservationId, carrier.reservationId);
    assert.throws(() => a.advanceReservation('settled', { carrier }), { code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED' });
    assert.equal(a.showReservation().phase, 'mutating');
});

test('a product workflow cannot transfer or recover another run through either entry', async t => {
    const { a, role } = await fixture(t);
    const carrier = await a.acquireReservation({ kind: 'workflow', runId: 'prior', hostToken: FIRST_HOST });
    a.advanceReservation('mutating', { carrier });
    a.releaseReservation({ carrier });
    const before = a.showReservation();
    role('product');
    assert.throws(() => a.enterHostMutation({ markerId: 'product', generation: GENERATION,
        hostToken: NEXT_HOST, recovery: 'workflow:new' }), { code: BOX_RESERVED });
    await assert.rejects(a.recoverReservation({ kind: 'workflow', runId: 'new' }), { code: BOX_RESERVED });
    assert.deepEqual(a.showReservation(), before);
});

test('typed recovery refuses foreign operation IDs and gives full deployments the agent recovery command', async t => {
    const { a, pid, dead } = await fixture(t);
    const carrier = await a.acquireReservation({ kind: 'agent-update', opId: 'agent-op', hostToken: FIRST_HOST });
    a.advanceReservation('mutating', { carrier });
    dead.add(100);
    pid(101);
    assert.equal(a.showReservation().phase, 'recovery-required');
    await assert.rejects(a.recoverReservation({ kind: 'workflow', runId: 'another' }), /update agent --recover agent-op/);
    for (const recovery of ['workflow:another', 'agent-update:wrong-op', `recovery:${'b'.repeat(32)}`]) {
        assert.throws(() => a.enterHostMutation({ markerId: 'new', generation: GENERATION, hostToken: NEXT_HOST,
            recovery }), { code: BOX_RESERVED });
    }
    const grant = a.enterHostMutation({ markerId: 'new', generation: GENERATION, hostToken: NEXT_HOST,
        recovery: `recovery:${carrier.reservationId}` });
    assert.equal(grant.status, 'recovery');
    await assert.rejects(a.recoverReservation({ kind: 'recovery', reservationId: carrier.reservationId,
        carrier: grant, hostToken: FIRST_HOST }), { code: BOX_RESERVED });
    const recovered = await a.recoverReservation({ kind: 'recovery', reservationId: carrier.reservationId,
        carrier: grant, hostToken: NEXT_HOST });
    assert.equal(a.showReservation().kind, 'recovery');
    assert.equal(a.showReservation().opId, 'agent-op');
    a.advanceReservation('settled', { carrier: recovered });
    assert.equal(a.releaseReservation({ carrier: recovered }).released, true);
});
