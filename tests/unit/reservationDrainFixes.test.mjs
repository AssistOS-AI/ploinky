import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'reservation-lease-context-'));
after(() => fs.rmSync(workspace, { recursive: true, force: true }));
process.env.PLOINKY_WORKSPACE_ROOT = workspace;
const { createMutationAdmission } = await import('../../cli/utils/runtime/mutationAdmission.mjs');

const GENERATION = 'a'.repeat(64);
const HOST_TOKEN = 'b'.repeat(64);
const RECOVERY_REQUIRED = 'PLOINKY_WORKSPACE_MUTATION_RECOVERY_REQUIRED';

function fixture(t, { box = false, drainTimeoutMs = 0, wait } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reservation-drain-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, '.ploinky', 'data');
    const reservationPath = path.join(dataDir, 'mutation-reservation.json');
    const markerPath = path.join(dataDir, 'host-mutation.json');
    const claimsDir = path.join(dataDir, 'admission', 'claims');
    const leasePath = path.join(root, '.ploinky', 'running', 'workspace-start.json');
    const owner = { scope: box ? 'box' : 'host', ownerScope: 'namespace', runtime: 'run-one', pid: 100, start: 'one' };
    let actor = owner;
    const dead = new Set();
    const admission = createMutationAdmission({
        dataDir, leasePath, wait, drainTimeoutMs,
        identify: () => actor, ownerIsDead: ({ pid }) => dead.has(pid),
    });
    return {
        ...admission, root, dataDir, reservationPath, markerPath, claimsDir, leasePath,
        asOwner() { actor = owner; },
        asForeign() { actor = { ...owner, pid: 101, start: 'two' }; },
        asNewBoxRun() { actor = { ...owner, runtime: 'run-two', ownerScope: 'new-namespace' }; },
        killOwner() { dead.add(owner.pid); },
        writeLease(overrides = {}) {
            fs.mkdirSync(path.dirname(leasePath), { recursive: true });
            fs.writeFileSync(leasePath, JSON.stringify({
                token: 'lease-token', ownerPid: owner.pid,
                ownerIdentity: { scope: owner.ownerScope, startIdentity: owner.start }, ...overrides,
            }), { mode: 0o600 });
        },
    };
}

test('dead reserved host acquirer is discarded while its foreign lease still exists', async t => {
    let continueDrain;
    const a = fixture(t, { drainTimeoutMs: 120_000, wait: () => new Promise(resolve => { continueDrain = resolve; }) });
    a.writeLease({ ownerPid: 101, ownerIdentity: { scope: 'namespace', startIdentity: 'two' } });
    const invalidated = a.acquireReservation({ kind: 'agent-update', opId: 'dead-host' });
    const { id } = a.showReservation();
    const tokenPath = path.join(a.dataDir, 'reservations', id, 'token');
    assert.equal(a.showReservation().phase, 'reserved');
    assert.equal(fs.existsSync(tokenPath), true);
    a.killOwner();
    a.asForeign();

    assert.equal(a.showReservation(), null);
    assert.equal(fs.existsSync(a.reservationPath), true, 'read-only inspection leaves files alone');
    assert.equal(a.assertMutationAdmitted({ operation: 'workspace-start' }), null);
    assert.equal(fs.existsSync(a.reservationPath), false);
    assert.equal(fs.existsSync(tokenPath), false);
    assert.equal(fs.existsSync(a.leasePath), true);
    continueDrain();
    await assert.rejects(invalidated, /Reservation changed while draining/u);
});

for (const transfer of ['complete', 'before-unlink', 'exited', 'legacy-before-unlink', 'legacy-unlinked']) {
    test(`dead reserved Box acquirer restores only the still-held host marker (${transfer})`, async t => {
        let continueDrain;
        const a = fixture(t, { box: true, drainTimeoutMs: 120_000,
            wait: () => new Promise(resolve => { continueDrain = resolve; }) });
        const marker = { markerId: 'host-start', generation: GENERATION, hostToken: HOST_TOKEN };
        a.enterHostMutation(marker);
        const original = fs.readFileSync(a.markerPath);
        a.writeLease({ ownerPid: 101, ownerIdentity: { scope: 'namespace', startIdentity: 'two' } });
        const invalidated = a.acquireReservation({ kind: 'workflow', runId: 'dead-box', hostToken: HOST_TOKEN });
        const { id } = a.showReservation();
        assert.equal(fs.existsSync(a.markerPath), false);
        if (transfer.startsWith('legacy-')) {
            const { hostTransferMarker, ...legacy } = JSON.parse(fs.readFileSync(a.reservationPath, 'utf8'));
            fs.writeFileSync(a.reservationPath, JSON.stringify(legacy));
        }
        if (transfer.endsWith('before-unlink')) fs.writeFileSync(a.markerPath, original, { mode: 0o600 });
        if (transfer === 'exited') assert.equal(a.exitHostMutation(marker).removed, false);
        a.killOwner();
        a.asForeign();

        if (transfer === 'legacy-unlinked') {
            assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start', hostToken: HOST_TOKEN }), { reason: 'host-mutation' });
            assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start' }), { reason: 'host-mutation' });
            assert.equal(JSON.parse(fs.readFileSync(a.markerPath)).markerId, marker.markerId);
            a.enterHostMutation({ ...marker, markerId: 'next-host', hostToken: 'b'.repeat(64) });
            assert.equal(a.assertMutationAdmitted({ operation: 'workspace-start', hostToken: 'b'.repeat(64) }), null);
        } else if (transfer === 'exited') {
            assert.equal(a.assertMutationAdmitted({ operation: 'workspace-start', hostToken: HOST_TOKEN }), null);
            assert.equal(fs.existsSync(a.markerPath), false);
            assert.equal(a.assertMutationAdmitted({ operation: 'workspace-start' }), null);
        } else {
            assert.equal(a.assertMutationAdmitted({ operation: 'workspace-start', hostToken: HOST_TOKEN }), null);
            assert.deepEqual(fs.readFileSync(a.markerPath), original);
            assert.throws(() => a.assertMutationAdmitted({ operation: 'workspace-start' }), { reason: 'host-mutation' });
            assert.deepEqual(a.exitHostMutation(marker), { removed: true });
        }
        assert.equal(fs.existsSync(path.join(a.dataDir, 'reservations', id)), false);
        assert.equal(fs.existsSync(a.leasePath), true);
        continueDrain();
        await assert.rejects(invalidated, /Reservation changed while draining/u);
    });
}

for (const { sameId, afterQuiescence, retired } of [
    { sameId: true, afterQuiescence: false, retired: true },
    { sameId: false, afterQuiescence: true, retired: true },
    { sameId: false, afterQuiescence: false, retired: false },
]) {
    test(`replacement retires pristine reservations only with exact Box proof (${sameId}:${afterQuiescence})`, async t => {
        let continueDrain;
        const a = fixture(t, { box: true, drainTimeoutMs: 120_000,
            wait: () => new Promise(resolve => { continueDrain = resolve; }) });
        a.enterHostMutation({ markerId: 'old', generation: GENERATION, hostToken: HOST_TOKEN });
        a.writeLease({ ownerPid: 101, ownerIdentity: { scope: 'namespace', startIdentity: 'two' } });
        const invalidated = a.acquireReservation({ kind: 'workflow', runId: 'dead-box', hostToken: HOST_TOKEN });
        const { id } = a.showReservation();
        a.asNewBoxRun();
        assert.throws(() => a.assertMutationAdmitted({ operation: 'watchdog-monitor', callerClass: 'watchdog' }),
            { code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED', reason: 'reserved' });
        assert.equal(JSON.parse(fs.readFileSync(a.reservationPath, 'utf8')).phase, 'reserved');
        const marker = { markerId: 'new', generation: sameId ? GENERATION : 'c'.repeat(64), hostToken: HOST_TOKEN };
        if (retired) {
            assert.deepEqual(a.enterHostMutation({ ...marker, afterQuiescence }), { status: 'marker', markerId: 'new' });
            assert.equal(a.showReservation(), null);
            assert.equal(fs.existsSync(path.join(a.dataDir, 'reservations', id)), false);
            assert.equal(JSON.parse(fs.readFileSync(a.markerPath, 'utf8')).markerId, 'new');
        } else {
            assert.throws(() => a.enterHostMutation(marker), { code: 'PLOINKY_BOX_MUTATION_RESERVED' });
            assert.equal(fs.existsSync(a.reservationPath), true);
        }
        continueDrain();
        await assert.rejects(invalidated, /Reservation changed while draining/u);
    });
}

test('a lost descendant-producing claim fails the drain immediately and lists all of its operations', async t => {
    const a = fixture(t, { box: true, drainTimeoutMs: 120_000, wait: () => assert.fail('a dead claim must not be polled') });
    const marker = { markerId: 'host-start', generation: GENERATION, hostToken: HOST_TOKEN };
    a.enterHostMutation(marker);
    const pending = new Promise(() => {});
    a.withMutationClaim({ hostToken: HOST_TOKEN, operation: 'source-preparation', requireQuiescenceOnOwnerDeath: true },
        () => pending);
    a.withMutationClaim({ hostToken: HOST_TOKEN, operation: 'store-preparation' }, () => pending);
    a.killOwner();
    a.asForeign();
    const pathToClaim = path.join(a.claimsDir, '100-one.json');

    await assert.rejects(a.acquireReservation({ kind: 'workflow', runId: 'blocked', hostToken: HOST_TOKEN }), error => {
        assert.equal(error.code, RECOVERY_REQUIRED);
        assert.ok(error.message.includes(pathToClaim));
        assert.match(error.message, /source-preparation.*store-preparation/u);
        assert.match(error.message, /--after-quiescence/u);
        return true;
    });
    assert.equal(a.showReservation(), null);
    assert.deepEqual(a.showReservation({ includeClaims: true }).claims, [{
        filePath: pathToClaim, operations: ['source-preparation', 'store-preparation'], recoveryRequired: true,
    }]);
    assert.deepEqual(a.exitHostMutation(marker), { removed: true });
    assert.equal(fs.existsSync(pathToClaim), true, 'the claim survives until its Box is quiescent');
});

test('drain skips only its exact claim receipts and matching live lease identity', async t => {
    const a = fixture(t);
    a.writeLease();
    await a.withMutationClaim({ operation: 'parent' }, () =>
        a.withMutationClaim({ operation: 'child' }, async () => {
            const options = { kind: 'agent-update', opId: 'nested', leaseToken: 'lease-token' };
            const carrier = await a.acquireReservation(options);
            assert.equal(a.showReservation().phase, 'acquired');
            assert.equal(a.releaseReservation({ carrier, leaseToken: options.leaseToken }).released, true);

            a.writeLease({ ownerIdentity: { scope: 'foreign-namespace', startIdentity: 'one' } });
            await assert.rejects(a.acquireReservation(options), { code: 'reservation_drain_timeout' });
            a.writeLease({ recoveryRequired: true });
            await assert.rejects(a.acquireReservation(options), { code: 'reservation_drain_timeout' });
            fs.unlinkSync(a.leasePath);

            let finish;
            const sibling = a.withMutationClaim({ operation: 'parallel' },
                () => new Promise(resolve => { finish = resolve; }));
            await assert.rejects(a.acquireReservation(options), { code: 'reservation_drain_timeout' });
            finish();
            await sibling;
        }));
});

test('ordinary lease context supplies its branded lease without an explicit token', async () => {
    const { createWorkspaceMutationLease, inspectWorkspaceStartLock, releaseWorkspaceMutationLease,
        runWithWorkspaceMutationLease } = await import('../../cli/utils/runtime/maintenanceLocks.js');
    const a = createMutationAdmission({ drainTimeoutMs: 0 });
    const lease = createWorkspaceMutationLease();
    const options = { kind: 'agent-update', opId: 'branded-lease', inspectLease: inspectWorkspaceStartLock };
    try {
        await assert.rejects(a.acquireReservation(options), { code: 'reservation_drain_timeout' });
        await runWithWorkspaceMutationLease(lease, async () => {
            const carrier = await a.acquireReservation(options);
            assert.equal(a.showReservation().phase, 'acquired');
            assert.equal(a.releaseReservation({ carrier }).released, true);
        });
    } finally {
        assert.equal(releaseWorkspaceMutationLease(lease), true);
    }
});

test('a surviving worker observing a dead acquired owner cannot exclude its own lease as recovery evidence', async () => {
    const { createWorkspaceMutationLease, releaseWorkspaceMutationLease, runWithWorkspaceMutationLease }
        = await import('../../cli/utils/runtime/maintenanceLocks.js');
    const a = createMutationAdmission({ drainTimeoutMs: 0, ownerIsDead: ({ pid }) => pid === Number.MAX_SAFE_INTEGER });
    const lease = createWorkspaceMutationLease();
    try {
        await runWithWorkspaceMutationLease(lease, async () => {
            await a.acquireReservation({ kind: 'agent-update', opId: 'lost-owner' });
            const target = path.join(workspace, '.ploinky', 'data', 'mutation-reservation.json');
            const acquired = JSON.parse(fs.readFileSync(target, 'utf8'));
            fs.writeFileSync(target, JSON.stringify({ ...acquired, ownerPid: Number.MAX_SAFE_INTEGER }));
            assert.equal(a.showReservation().recoveryReason, 'worker-still-active');
            assert.equal(a.showReservation({ readOnly: false }).phase, 'recovery-required');
        });
    } finally {
        assert.equal(releaseWorkspaceMutationLease(lease), true);
    }
});

test('a drain inspector exception removes the unacquired reservation and restores the host marker', async t => {
    const a = fixture(t, { box: true });
    const marker = { markerId: 'host-start', generation: GENERATION, hostToken: HOST_TOKEN };
    a.enterHostMutation(marker);
    const original = new Error('lease inspection failed');
    await assert.rejects(a.acquireReservation({ kind: 'workflow', runId: 'inspection-error', hostToken: HOST_TOKEN,
        inspectLease() { throw original; } }), error => error === original);
    assert.equal(a.showReservation(), null);
    assert.deepEqual(fs.readdirSync(path.join(a.dataDir, 'reservations')), []);
    assert.deepEqual(a.exitHostMutation(marker), { removed: true });
});

test('claim release retries a contended admission lock and preserves synchronous and asynchronous callback errors', async t => {
    const a = fixture(t);
    const linkSync = fs.linkSync;
    let contended = false;
    let attempts = 0;
    t.mock.method(fs, 'linkSync', (source, target) => {
        if (contended && target === path.join(a.dataDir, 'admission.lock')) {
            attempts++;
            throw Object.assign(new Error('busy test lock'), { code: 'EEXIST' });
        }
        return linkSync(source, target);
    });
    const original = new Error('callback failure');
    function fail() {
        contended = true;
        setImmediate(() => { contended = false; });
        throw original;
    }

    assert.throws(() => a.withMutationClaim({ operation: 'synchronous' }, fail), error => error === original);
    const untilReleased = async () => {
        for (let count = 0; count < 100; count++) {
            if (fs.readdirSync(a.claimsDir).length === 0) return;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail('claim release did not complete after the lock became available');
    };
    await untilReleased();
    const before = attempts;
    await assert.rejects(a.withMutationClaim({ operation: 'asynchronous' }, async () => fail()), error => error === original);
    assert.ok(attempts > before);
    assert.deepEqual(fs.readdirSync(a.claimsDir), []);
});

test('claim release completes after directory sync fails following a rename or unlink', async t => {
    const a = fixture(t);
    const claimPath = path.join(a.claimsDir, '100-one.json');
    const fsync = fs.fsyncSync;
    let failWithCount = null;
    let failures = 0;
    t.mock.method(fs, 'fsyncSync', descriptor => {
        if (failWithCount !== null && fs.fstatSync(descriptor).isDirectory()) {
            const count = fs.existsSync(claimPath) ? JSON.parse(fs.readFileSync(claimPath, 'utf8')).receipts.length : 0;
            if (count === failWithCount) {
                failWithCount = null;
                failures++;
                throw Object.assign(new Error('test directory sync failure'), { code: 'EIO' });
            }
        }
        return fsync(descriptor);
    });
    const final = await a.withMutationClaim({ operation: 'parent' }, async () => {
        const nested = await a.withMutationClaim({ operation: 'nested' }, async () => {
            failWithCount = 1;
            return 'nested-result';
        });
        assert.equal(nested, 'nested-result');
        assert.deepEqual(a.showReservation({ includeClaims: true }).claims[0].operations, ['parent']);
        failWithCount = 0;
        return 'result';
    });
    assert.equal(final, 'result');
    assert.equal(failures, 2);
    assert.deepEqual(fs.readdirSync(a.claimsDir), []);
});

test('a pre-publication I/O failure retries just the exact claim release', async t => {
    const a = fixture(t);
    const file = path.join(a.claimsDir, '100-one.json');
    let failRename = false;
    let failUnlink = false;
    const rename = fs.renameSync;
    const unlink = fs.unlinkSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (failRename && to === file) {
            failRename = false;
            throw Object.assign(new Error('temporarily unavailable'), { code: 'EIO' });
        }
        return rename(from, to);
    });
    t.mock.method(fs, 'unlinkSync', target => {
        if (failUnlink && target === file) {
            failUnlink = false;
            throw Object.assign(new Error('temporarily busy'), { code: 'EBUSY' });
        }
        return unlink(target);
    });
    const original = new Error('callback failed');
    let invocations = 0;
    await assert.rejects(a.withMutationClaim({ operation: 'parent' }, async () => {
        await a.withMutationClaim({ operation: 'nested' }, async () => {
            invocations++;
            failRename = true;
        });
        assert.deepEqual(JSON.parse(fs.readFileSync(file)).receipts.map(row => row.operation), ['parent']);
        failUnlink = true;
        throw original;
    }), error => error === original);
    assert.equal(invocations, 1);
    assert.equal(failUnlink, false);
    assert.equal(fs.existsSync(file), false);
});

test('reservation acquisition keeps unreadable owner identity and primitive lease records fenced', async t => {
    const a = fixture(t);
    a.killOwner();
    a.asForeign();
    a.writeLease({ ownerIdentity: { scope: 'namespace' } });
    const options = { kind: 'workflow', runId: 'malformed-lease' };
    for (const bytes of [fs.readFileSync(a.leasePath, 'utf8'), 'false', '0', 'null']) {
        fs.writeFileSync(a.leasePath, bytes);
        await assert.rejects(a.acquireReservation(options), { code: 'reservation_drain_timeout' });
        assert.equal(fs.readFileSync(a.leasePath, 'utf8'), bytes);
        assert.equal(a.showReservation(), null);
    }
});

test('a transient unlink error cannot strand a published admission lock during claim cleanup', async t => {
    const a = fixture(t);
    const lock = path.join(a.dataDir, 'admission.lock');
    const unlink = fs.unlinkSync;
    for (const pathKind of ['staging', 'holder']) {
        let failures = 0;
        const intercept = t.mock.method(fs, 'unlinkSync', target => {
            const match = pathKind === 'holder' ? target === lock : target.startsWith(lock + '.') && target.endsWith('.tmp');
            if (failures && match) {
                failures--;
                throw Object.assign(new Error('fixture I/O failure'), { code: 'EBUSY' });
            }
            return unlink(target);
        });
        assert.equal(await a.withMutationClaim({ operation: 'write' }, async () => {
            failures = 2;
            return 'finished';
        }), 'finished');
        for (let i = 0; i < 100 && fs.readdirSync(a.dataDir).some(name => name.startsWith('admission.lock')); i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(failures, 0);
        assert.deepEqual(fs.readdirSync(a.dataDir).filter(name => name.startsWith('admission.lock')), []);
        assert.deepEqual(fs.readdirSync(a.claimsDir), []);
        intercept.mock.restore();
    }
});
