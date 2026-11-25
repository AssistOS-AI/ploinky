import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const GENERATION = 'a'.repeat(64);
const NEXT_GENERATION = 'b'.repeat(64);
const HOST_TOKEN = 'd'.repeat(64);
const RESERVED = 'PLOINKY_WORKSPACE_MUTATION_RESERVED';
const BOX_RESERVED = 'PLOINKY_BOX_MUTATION_RESERVED';

async function fixture(t, { box = false, drainTimeoutMs } = {}) {
    const { createMutationAdmission } = await import('../../cli/utils/runtime/mutationAdmission.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-mutation-admission-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, '.ploinky', 'data');
    const leasePath = path.join(root, '.ploinky', 'running', 'workspace-start.json');
    const dead = new Set();
    let actor = { scope: box ? 'box' : 'host', ownerScope: 'namespace-1', runtime: 'run-1', pid: 100, start: '1' };
    const admission = createMutationAdmission({
        dataDir, leasePath, drainTimeoutMs,
        identify: () => actor, ownerIsDead: owner => dead.has(owner.pid),
    });
    return {
        ...admission, root, dataDir, leasePath, dead,
        actor(overrides) { actor = { ...actor, ...overrides }; },
    };
}

test('host marker admits only its own core operations and transfers to one reservation', async t => {
    const a = await fixture(t, { box: true });
    assert.deepEqual(a.enterHostMutation({ markerId: 'first', generation: GENERATION, hostToken: HOST_TOKEN }),
        { status: 'marker', markerId: 'first' });
    assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start' }),
        { code: RESERVED, reason: 'host-mutation' });
    assert.equal(a.withMutationClaim({ operation: 'workspace-start', hostToken: HOST_TOKEN }, () => 'started'), 'started');
    await assert.rejects(a.acquireReservation({ kind: 'workflow', runId: 'another-run' }),
        { code: 'PLOINKY_HOST_MUTATION_ACTIVE' });
    const confirmed = await Promise.allSettled([
        a.acquireReservation({ kind: 'workflow', runId: 'run-one', hostToken: HOST_TOKEN }),
        a.acquireReservation({ kind: 'workflow', runId: 'run-two', hostToken: HOST_TOKEN }),
    ]);
    assert.deepEqual(confirmed.map(result => result.status), ['fulfilled', 'rejected']);
    const carrier = confirmed[0].value;
    assert.equal(confirmed[1].reason.code, RESERVED);
    const { routerMutationRefusal } = await import('../../cli/server/workspaceMutationDispatch.mjs');
    assert.equal(routerMutationRefusal(confirmed[1].reason).status, 409);
    assert.equal(a.showReservation().hostTransfer.markerId, 'first');
    assert.equal(a.showReservation().boxGeneration, GENERATION);
    assert.equal(fs.existsSync(path.join(a.dataDir, 'host-mutation.json')), false);
    assert.deepEqual(a.exitHostMutation({ markerId: 'first', hostToken: HOST_TOKEN }), { removed: false });
    assert.equal(a.releaseReservation({ carrier }).released, true);
    assert.equal(fs.existsSync(path.join(a.root, carrier.tokenFile)), false);
    assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start', carrier }), { code: RESERVED });
});

test('claim and lease drains wait for both without collapsing overlapping claims in one process', async t => {
    const a = await fixture(t);
    let finishLongClaim;
    let finishShortClaim;
    const longClaim = a.withMutationClaim({ operation: 'workspace-start' },
        () => new Promise(resolve => { finishLongClaim = resolve; }));
    const shortClaim = a.withMutationClaim({ operation: 'prepare' },
        () => new Promise(resolve => { finishShortClaim = resolve; }));
    const claims = path.join(a.dataDir, 'admission', 'claims');
    assert.deepEqual(fs.readdirSync(claims), ['100-1.json']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(claims, '100-1.json'))).receipts.length, 2);
    fs.mkdirSync(path.dirname(a.leasePath));
    fs.writeFileSync(a.leasePath, JSON.stringify({ ownerPid: 101, ownerIdentity: { scope: 'namespace-1', startIdentity: '1' } }));
    const acquire = a.acquireReservation({ kind: 'agent-update', opId: 'update-one' });
    assert.equal(a.showReservation().phase, 'reserved');
    assert.throws(() => a.withMutationClaim({ operation: 'prepare' }, () => assert.fail('foreign claim ran')),
        { code: RESERVED });
    finishShortClaim('short');
    assert.equal(await shortClaim, 'short');
    assert.equal(a.showReservation().phase, 'reserved');
    finishLongClaim('long');
    assert.equal(await longClaim, 'long');
    assert.equal(a.showReservation().phase, 'reserved');
    fs.unlinkSync(a.leasePath);
    const carrier = await acquire;
    assert.equal(a.showReservation().phase, 'acquired');
    assert.equal(a.releaseReservation({ carrier }).released, true);
});

test('timed out drain restores its host marker and removes its unacquired reservation', async t => {
    const a = await fixture(t, { box: true, drainTimeoutMs: 0 });
    a.enterHostMutation({ markerId: 'start', generation: GENERATION, hostToken: HOST_TOKEN });
    let finish;
    const worker = a.withMutationClaim({ operation: 'prepare', hostToken: HOST_TOKEN },
        () => new Promise(resolve => { finish = resolve; }));
    await assert.rejects(a.acquireReservation({ kind: 'workflow', runId: 'run', hostToken: HOST_TOKEN }),
        { code: 'reservation_drain_timeout' });
    assert.equal(a.showReservation(), null);
    assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start' }), { code: RESERVED });
    assert.doesNotThrow(() => a.assertMutationAdmitted({ operation: 'workspace-start', hostToken: HOST_TOKEN }));
    finish();
    await worker;
    assert.deepEqual(a.exitHostMutation({ markerId: 'start', hostToken: HOST_TOKEN }), { removed: true });
});

test('admitted children are scoped to their planned targets and request callers cannot borrow the carrier', async t => {
    const a = await fixture(t);
    const carrier = await a.acquireReservation({ kind: 'agent-update', opId: 'op', instanceSet: ['demo/agent'] });
    assert.doesNotThrow(() => a.assertMutationAdmitted({ operation: 'workspace-restart', carrier }));
    a.actor({ pid: 101 });
    assert.doesNotThrow(() => a.assertMutationAdmitted({ operation: 'agent-enable', instance: 'demo/agent', carrier }));
    assert.throws(() => a.assertMutationAdmitted({ operation: 'agent-enable', instance: 'demo/agent', carrier,
        callerClass: 'router-request' }), { code: RESERVED });
    assert.throws(() => a.assertMutationAdmitted({ operation: 'agent-enable', instance: 'demo/other', carrier }),
        { code: RESERVED });
    assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-restart', carrier }), { code: RESERVED });
    assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start', callerClass: 'watchdog' }),
        { code: RESERVED });
    assert.throws(() => a.assertMutationAdmitted({ operation: 'agent-enable', instance: 'demo/agent',
        carrier: { ...carrier, tokenFile: `/tmp/${carrier.tokenFile}` } }), { code: RESERVED });
});

test('authenticated owner replacement rebinds a reservation and foreign teardown fences it', async t => {
    const a = await fixture(t, { box: true });
    a.enterHostMutation({ markerId: 'owner', generation: GENERATION, hostToken: HOST_TOKEN });
    const carrier = await a.acquireReservation({ kind: 'workflow', runId: 'run', hostToken: HOST_TOKEN });
    a.actor({ runtime: 'run-2', ownerScope: 'namespace-2' });
    assert.equal(a.showReservation().recoveryReason, 'box-generation-changed');
    assert.throws(() => a.rebindReservation({ generation: NEXT_GENERATION, hostToken: HOST_TOKEN }), { code: BOX_RESERVED });
    assert.deepEqual(a.rebindReservation({ generation: NEXT_GENERATION, hostToken: HOST_TOKEN, carrier }), carrier);
    assert.equal(a.showReservation().boxGeneration, NEXT_GENERATION);
    assert.equal(a.showReservation().phase, 'acquired');
    assert.deepEqual(a.markReservationRecoveryIfForeign({ reason: 'host-stop', carrier }), { marked: false });
    assert.deepEqual(a.markReservationRecoveryIfForeign({ reason: 'host-stop' }),
        { marked: true, reservationId: carrier.reservationId });
    assert.equal(a.showReservation().recoveryReason, 'host-stop');
    assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start', carrier }),
        { code: RESERVED, reason: 'recovery-required' });
});

test('stale host marker is replaced under the host lock and an old host exit cannot remove the replacement', async t => {
    const a = await fixture(t, { box: true });
    const secondToken = 'e'.repeat(64);
    a.enterHostMutation({ markerId: 'old', generation: GENERATION, hostToken: HOST_TOKEN });
    assert.deepEqual(a.enterHostMutation({ markerId: 'new', generation: GENERATION, hostToken: secondToken }),
        { status: 'marker', markerId: 'new' });
    assert.deepEqual(a.exitHostMutation({ markerId: 'old', hostToken: HOST_TOKEN }), { removed: false });
    assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start', hostToken: HOST_TOKEN }),
        { code: RESERVED });
    assert.deepEqual(a.exitHostMutation({ markerId: 'new', hostToken: secondToken }), { removed: true });
    const journal = JSON.parse(fs.readFileSync(path.join(a.dataDir, 'admission-host-journal.json'), 'utf8'));
    assert.equal(journal.entries.at(-1).previousMarkerId, 'old');
});

test('dead acquisition never releases a reservation while an admitted worker remains', async t => {
    const a = await fixture(t);
    const carrier = await a.acquireReservation({ kind: 'agent-update', opId: 'op', instanceSet: ['demo/agent'] });
    a.actor({ pid: 101 });
    let finish;
    const child = a.withMutationClaim({ operation: 'agent-enable', instance: 'demo/agent', carrier },
        () => new Promise(resolve => { finish = resolve; }));
    a.dead.add(100);
    assert.equal(a.showReservation().recoveryReason, 'worker-still-active');
    assert.throws(() => a.assertMutationAdmitted({ operation: 'prepare' }), { code: RESERVED });
    finish();
    await child;
    assert.equal(a.showReservation().phase, 'recovery-required');
});

test('claim death permits reap only when the recorded writer cannot leave children', async t => {
    const a = await fixture(t, { box: true, drainTimeoutMs: 0 });
    a.enterHostMutation({ markerId: 'host', generation: GENERATION, hostToken: HOST_TOKEN });
    a.exitHostMutation({ markerId: 'host', hostToken: HOST_TOKEN });
    const claims = path.join(a.dataDir, 'admission', 'claims');
    const abandoned = new Promise(() => {});
    a.withMutationClaim({ operation: 'prepare' }, () => abandoned);
    a.dead.add(100);
    a.actor({ pid: 101, start: '2' });
    const carrier = await a.acquireReservation({ kind: 'workflow', runId: 'one' });
    assert.equal(a.releaseReservation({ carrier }).released, true);
    assert.deepEqual(fs.readdirSync(claims), []);
    a.withMutationClaim({ operation: 'verified-update', requireQuiescenceOnOwnerDeath: true }, () => abandoned);
    a.dead.add(101);
    a.actor({ pid: 102, start: '3' });
    await assert.rejects(a.acquireReservation({ kind: 'workflow', runId: 'two' }),
        { code: 'PLOINKY_WORKSPACE_MUTATION_RECOVERY_REQUIRED' });
    assert.equal(fs.readdirSync(claims).length, 1);
    a.actor({ runtime: 'later-run', ownerScope: 'later-namespace' });
    a.enterHostMutation({ markerId: 'later', generation: GENERATION, hostToken: HOST_TOKEN });
    const successor = await a.acquireReservation({ kind: 'workflow', runId: 'two', hostToken: HOST_TOKEN });
    assert.equal(a.releaseReservation({ carrier: successor }).released, true);
});

test('a scoped start or dependency child must name its complete admitted target set', async t => {
    const a = await fixture(t);
    const carrier = await a.acquireReservation({ kind: 'agent-update', opId: 'one', instanceSet: ['beta', 'dep'] });
    a.actor({ pid: 101 });
    for (const operation of ['workspace-start', 'dependency-preparation']) {
        assert.throws(() => a.assertMutationAdmitted({ operation, carrier }), { code: RESERVED });
        assert.throws(() => a.assertMutationAdmitted({ operation, instances: ['beta', 'outside'], carrier }), { code: RESERVED });
        assert.doesNotThrow(() => a.assertMutationAdmitted({ operation, instances: ['beta', 'dep'], carrier }));
    }
});

test('replacement requires exact workspace quiescence before retiring an earlier Box writer claim', async t => {
    const a = await fixture(t, { box: true, drainTimeoutMs: 0 });
    a.enterHostMutation({ markerId: 'old', generation: GENERATION, hostToken: HOST_TOKEN });
    a.withMutationClaim({ operation: 'verified-update', hostToken: HOST_TOKEN, requireQuiescenceOnOwnerDeath: true },
        () => new Promise(() => {}));
    a.exitHostMutation({ markerId: 'old', hostToken: HOST_TOKEN });
    a.actor({ runtime: 'new-box', ownerScope: 'new-namespace' });
    const claims = path.join(a.dataDir, 'admission', 'claims');
    assert.equal(fs.readdirSync(claims).length, 1);
    a.enterHostMutation({ generation: NEXT_GENERATION, hostToken: HOST_TOKEN, markerId: 'unattested' });
    await assert.rejects(a.acquireReservation({ kind: 'workflow', runId: 'early', hostToken: HOST_TOKEN }),
        { code: 'reservation_drain_timeout' });
    assert.equal(fs.readdirSync(claims).length, 1);
    a.actor({ runtime: 'restarted-new-box', ownerScope: 'restart-namespace' });
    a.enterHostMutation({ generation: NEXT_GENERATION, hostToken: HOST_TOKEN, markerId: 'replacement', afterQuiescence: true });
    assert.deepEqual(fs.readdirSync(claims), []);
    const carrier = await a.acquireReservation({ kind: 'workflow', runId: 'new', hostToken: HOST_TOKEN });
    a.releaseReservation({ carrier });
    assert.throws(() => a.enterHostMutation({ generation: NEXT_GENERATION, markerId: 'late', hostToken: HOST_TOKEN,
        carrier }), { code: BOX_RESERVED, reason: 'expired-carrier' });
    assert.equal(fs.existsSync(path.join(a.dataDir, 'host-mutation.json')), false);
});
