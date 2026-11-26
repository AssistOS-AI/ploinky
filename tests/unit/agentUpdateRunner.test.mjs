import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMutationAdmission } from '../../cli/utils/runtime/mutationAdmission.mjs';

async function fixture(t, options = {}) {
    const { runAgentUpdate, finishHostAgentUpdate } = await import('../../cli/commands/agentUpdate/runner.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, '.ploinky/data');
    const dead = new Set();
    let pid = 12;
    const authority = createMutationAdmission({ dataDir, leasePath: path.join(root, 'unused-lease'),
        identify: () => ({ scope: options.host ? 'box' : 'host', ownerScope: 'namespace',
            runtime: 'fixture-runtime', pid, start: String(pid) }), ownerIsDead: owner => dead.has(owner.pid) });
    if (options.host) {
        const prior = process.env.PLOINKY_HOST_MUTATION_TOKEN;
        process.env.PLOINKY_HOST_MUTATION_TOKEN = 'f'.repeat(64);
        t.after(() => {
            if (prior === undefined) delete process.env.PLOINKY_HOST_MUTATION_TOKEN;
            else process.env.PLOINKY_HOST_MUTATION_TOKEN = prior;
        });
        authority.enterHostMutation({ markerId: 'host', generation: 'e'.repeat(64) });
    }
    const identity = (instanceId, containerId, imageId = 'old-image') => ({ instanceId, enableGeneration: '1', containerId, imageId });
    const original = { alpha: identity('alpha', 'old'), beta: identity('beta', 'unrelated') };
    const observed = structuredClone(original);
    const images = { running: { alpha: 'old-image', beta: 'old-image' }, selected: { alpha: 'new-image', beta: 'old-image' } };
    const plan = { kind: options.whole ? 'whole' : 'targeted', instances: options.whole ? ['alpha', 'beta'] : ['alpha'], missingDependencies: [],
        boundInputs: { runtimeIdentities: original, images } };
    if (options.dependency) {
        plan.missingDependencies.push({ key: 'dep', ref: 'some/dep' });
        plan.boundInputs.dependencyImages = { ['some/dep' + '\0']: 'dep-image' };
    }
    const tree = oid => ({ projectedTree: oid.repeat(40), entries: [{
        path: Buffer.from('alpha/main.js'), dev: '1', ino: '2', ctimeNs: '3', oid: oid.repeat(40), mode: '100644',
    }] });
    const before = tree('a');
    const proposed = tree('b');
    const order = [];
    let active = proposed;
    const peer = { ...tree('c'), entry: { name: 'other' }, snapshotRef: 'refs/ploinky/peer' };
    let peerLive = peer;
    let attempts = 0;
    let metadataCalls = 0;
    let prep;
    const newTool = { agent: 'alpha', tool: 'new', source: 'mcp-config', createdBy: 'router:boot' };
    const originalTools = [{ agent: 'alpha', tool: 'old', source: 'admin' }];
    let policy = [...originalTools];
    function interruptBeforeMutation() {
        assert.equal(authority.markReservationRecoveryIfForeign({ reason: 'host-stop', carrier: null }).marked, true);
        throw new Error('interrupted');
    }
    const api = {
        plan(request) {
            order.push('plan');
            if (options.interrupt === 'before-journal') interruptBeforeMutation();
            prep = { repo: 'fixture', entry: { name: 'fixture', path: root }, workspaceRoot: root, plan,
                request, candidate: proposed, live: proposed, rollback: before, instanceRepos: { alpha: 'fixture', beta: 'other' },
                otherSourceSnapshots: options.whole ? { other: peer } : {} };
            if (!request.plan) assert.equal(authority.showReservation().phase, 'acquired');
            return prep;
        },
        verify() {
            order.push('verify');
            if (options.change) throw new Error('content_changed');
        },
        display: () => ({ kind: plan.kind, instances: plan.instances }), verifyConsumer: () => {},
        verifyMaterial() { order.push('material'); },
        applyCandidate() {
            order.push('apply');
            assert.equal(authority.showReservation().phase, 'mutating');
            assert.deepEqual(authority.showReservation().instanceSet, [...plan.instances, ...plan.missingDependencies.map(d => d.key)]);
            assert.equal(authority.showReservation().id, process.env.PLOINKY_RESERVATION_ID);
            return [];
        },
        resumePreparation: () => prep, readLive: source => source.entry.name === 'other' ? peerLive : active, observe: () => structuredClone(observed), readPolicy: () => [...policy],
        recoverPendingWriter() {}, restoreMaterial() { order.push('restore'); active = before; return before; },
        restorePolicy(added) {
            assert.deepEqual(added, policy.includes(newTool) ? [newTool] : []);
            policy = originalTools;
        },
        planDependency: dep => ({ key: dep.key, repo: 'some' }),
        async enable(dep, beforeStart, expectedImage) {
            assert.equal(expectedImage, 'dep-image');
            await beforeStart({ instanceId: 'first', enableGeneration: '1' });
            observed[dep.key] = identity('first', 'dep-first', expectedImage);
        },
        async disable(key) {
            order.push('disable:' + key);
            delete observed[key];
        },
        async restart({ beforeStart, beforeDowntime, onPreparedIdentity, images: expected }) {
            attempts++;
            order.push('restart');
            await beforeDowntime();
            if (options.restoreMismatch && attempts === 2) active = proposed;
            if (options.dependency && attempts === 1) {
                assert.equal(expected.dep, 'dep-image');
                const replacement = identity('second', 'dep-second', 'dep-image');
                onPreparedIdentity({ key: 'dep', record: replacement });
                observed.dep = replacement;
                throw new Error('configuration_provider_failed');
            }
            if (options.whole) {
                await beforeStart({ key: 'beta' });
                observed.beta.containerId = 'new-beta-' + attempts;
            }
            await beforeStart({ key: 'alpha' });
            observed.alpha.containerId = 'new-' + attempts;
            observed.alpha.imageId = expected.alpha;
            if (attempts === 1) {
                policy.push(newTool);
                if (options.fail) throw new Error('readiness_failed');
                if (options.wrongImage) observed.alpha.imageId = 'wrong';
                if (options.peerWindow) peerLive = { ...peer, entries: peer.entries.map(e => ({ ...e, ctimeNs: '5' })) };
                if (options.window) active = { ...proposed, entries: proposed.entries.map(e => ({ ...e, ctimeNs: '4' })) };
            }
        },
    };
    if (options.noEffectWriter) {
        const { recoverPendingWriter } = await import('../../cli/commands/agentUpdate/material.mjs');
        api.resumePreparation = () => { throw new Error('no_effect_recovery_consulted_checkout'); };
        api.applyCandidate = ctx => {
            const writerId = '7'.repeat(32);
            ctx.save({ pendingWriter: { operationId: writerId, role: 'apply', guarded: options.noEffectWriter !== 'legacy' } });
            if (!['absent', 'legacy'].includes(options.noEffectWriter)) {
                const directory = path.join(ctx.journal.writers, writerId);
                fs.mkdirSync(directory, { mode: 0o700 });
                const first = options.noEffectWriter !== 'settled-empty' ? { event: 'prepared', paths: ['YQ=='] }
                    : { event: 'recovery_complete', reason: 'no_effects' };
                const events = [first];
                if (options.noEffectWriter === 'staged') {
                    events.push({ event: 'created', step: 'temp', index: 0, staged: 'stage-0-0123456789ab' });
                }
                fs.writeFileSync(path.join(directory, 'journal.jsonl'), events.map(e => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
            }
            throw new Error('interrupted');
        };
        api.recoverPendingWriter = recoverPendingWriter;
        api.recoverOperation = () => options.noEffectWriter === 'absent' ? { exit: 1, code: 'unknown_operation' }
            : { exit: 0, code: 'recovered' };
    }
    if (options.spyMetadata) api.syncMetadata = () => { metadataCalls++; return { status: 'staged' }; };
    const opId = '8'.repeat(32);
    const request = { viaHost: options.host, repo: 'fixture', agent: 'alpha', operationId: opId, requestSource: 'cli' };
    const services = { admission: authority, api, workspaceRoot: root, inspectLease: () => null,
        beforeMutation: options.interrupt === 'after-journal' ? interruptBeforeMutation : options.beforeMutation };
    return { run: () => runAgentUpdate(request, services), authority, order, liveTree: () => active.projectedTree,
        recover: async overrides => {
            dead.add(pid++);
            return runAgentUpdate({ recover: opId, requestSource: 'cli', ...overrides }, services);
        },
        finish: (carrier, graph) => finishHostAgentUpdate(opId, graph, { ...services, carrier }), metadataCalls: () => metadataCalls,
        journalFile: path.join(dataDir, 'agent-updates/operations', opId, 'journal.json'),
        baseline: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'agent-updates/baselines/fixture.json'), 'utf8')),
        journal: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'agent-updates/operations', opId, 'journal.json'), 'utf8')) };
}

test('one call verifies its own plan under one reservation and reports the unsynced metadata seam', async t => {
    const f = await fixture(t);
    const result = await f.run();
    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.equal(result.metadata, 'unsynced');
    assert.equal(result.codeActivated, true);
    assert.ok(result.warnings.includes('metadata_publication_pending'));
    assert.deepEqual(f.order, ['plan', 'verify', 'material', 'verify', 'apply', 'restart']);
    assert.equal(f.baseline().instances.alpha.containerId, 'new-1');
    assert.equal(f.authority.showReservation(), null);
});

test('a same-reservation input mismatch exits 1 before writing live sources or restarting', async t => {
    const f = await fixture(t, { change: true });
    assert.equal((await f.run()).outcome, 'content_changed');
    assert.deepEqual(f.order, ['plan', 'verify']);
    assert.equal(f.authority.showReservation(), null);
});

test('a failed launch restores operation-added policy, predecessor image and proves the recovery before exit 3', async t => {
    const f = await fixture(t, { fail: true, spyMetadata: true });
    assert.equal((await f.run()).exit, 3);
    assert.equal(f.baseline().instances.alpha.imageId, 'old-image');
    assert.equal(f.baseline().instances.alpha.containerId, 'new-2');
    assert.equal(f.metadataCalls(), 0);
    assert.equal(f.authority.showReservation(), null);
    assert.deepEqual(f.journal().events.find(event => event.type === 'policy-added').entries.map(e => e.tool), ['new']);
});

test('a ready successor on a different image triggers rollback', async t => {
    const f = await fixture(t, { wrongImage: true, spyMetadata: true });
    const result = await f.run();
    assert.equal(result.exit, 3);
    assert.ok(result.warnings.includes('successor_image_mismatch'));
    assert.equal(f.metadataCalls(), 0);
});

test('a rollback missing its pre-start content proof retains recovery ownership and exits 4', async t => {
    const f = await fixture(t, { fail: true, restoreMismatch: true, spyMetadata: true });
    const result = await f.run();
    assert.equal(result.exit, 4);
    assert.equal(result.recoveryId, '8'.repeat(32));
    assert.equal(f.metadataCalls(), 0);
    assert.equal(f.authority.showReservation().phase, 'recovery-required');
});

test('an edit-and-revert before readiness leaves the successor serving with exit 5 and an unproven baseline', async t => {
    const f = await fixture(t, { window: true, spyMetadata: true });
    const result = await f.run();
    assert.equal(result.exit, 5);
    assert.deepEqual(result.windowPaths, ['alpha/main.js']);
    assert.equal(f.baseline().unproven, true);
    assert.equal(f.baseline().instances.alpha.containerId, 'new-1');
    assert.equal(f.metadataCalls(), 0);
    assert.equal(f.authority.showReservation(), null);
    assert.ok(!f.order.includes('restore'));
});

test('a reverted edit in another whole-restart consumer yields exit 5 without metadata', async t => {
    const f = await fixture(t, { whole: true, peerWindow: true, spyMetadata: true });
    const actual = await f.run();
    assert.equal(actual.exit, 5, JSON.stringify(actual));
    assert.deepEqual(actual.windowPaths, ['other/alpha/main.js']);
    assert.equal(f.metadataCalls(), 0);
    assert.equal(f.authority.showReservation(), null);
});

test('typed recovery rejects a mismatched target, retries undo for the exact operation and verifies launch', async t => {
    const f = await fixture(t, { fail: true, restoreMismatch: true, spyMetadata: true });
    assert.equal((await f.run()).exit, 4);
    assert.equal((await f.recover({ repo: 'other', agent: 'alpha' })).outcome, 'update_operation_mismatch');
    const id = f.authority.showReservation().id;
    // The operation retained its policy journal across the interrupted attempt.
    const actual = await f.recover();
    assert.equal(actual.exit, 3, JSON.stringify(actual));
    assert.equal(actual.outcome, 'rolled-back');
    assert.equal(f.authority.showReservation(), null);
    assert.ok(id);
    assert.equal(f.metadataCalls(), 0);
});

test('a host whole update holds the exact carrier and defers publication until graph verification', async t => {
    const f = await fixture(t, { whole: true, host: true, spyMetadata: true });
    const staged = await f.run();
    assert.equal(staged.exit, 0, JSON.stringify(staged));
    assert.equal(f.authority.showReservation().ownerType, 'host');
    assert.equal(f.metadataCalls(), 0);
    const final = await f.finish(staged.hostContinuation, 'ready');
    assert.equal(final.exit, 0, JSON.stringify(final));
    assert.equal(final.metadata, 'staged');
    assert.equal(f.metadataCalls(), 1);
    assert.equal(f.authority.showReservation(), null);
});

test('a ready replacement Box has an unproven baseline and never publishes the provisional result', async t => {
    const f = await fixture(t, { whole: true, host: true, spyMetadata: true });
    const staged = await f.run();
    const final = await f.finish(staged.hostContinuation, 'unproven');
    assert.equal(final.exit, 5, JSON.stringify(final));
    assert.equal(f.baseline().unproven, true);
    assert.equal(f.metadataCalls(), 0);
    assert.equal(f.authority.showReservation(), null);
});

test('whole rollback disables the exact operation-owned dependency rotated before its launch', async t => {
    const f = await fixture(t, { whole: true, dependency: true, spyMetadata: true });
    const actual = await f.run();
    assert.equal(actual.exit, 3, JSON.stringify(actual));
    assert.ok(f.order.includes('disable:dep'));
    assert.deepEqual(f.journal().ownedDeps[0].successors, [{ instanceId: 'second', enableGeneration: '1' }]);
    assert.equal(f.metadataCalls(), 0);
});

test('directory ctime detects a transient source file that no longer exists at readiness', async () => {
    const { changedDuringLaunch } = await import('../../cli/commands/agentUpdate/launchProof.mjs');
    const key = Buffer.from('alpha').toString('hex');
    const before = { entries: [], directories: { [key]: '1:2:3' } };
    assert.deepEqual(changedDuringLaunch(before, { entries: [], directories: { [key]: '1:2:4' } }), ['alpha']);
});

for (const [scenario, options] of [
    ['before creating its journal', { interrupt: 'before-journal' }],
    ['after recording verified rollback material', { interrupt: 'after-journal' }],
    ['after an apply intent whose writer never started', { noEffectWriter: 'absent' }],
    ['after writer preparation and before its first live intent', { noEffectWriter: 'prepared' }],
    ['after private inode staging and before its first live placement', { noEffectWriter: 'staged' }],
    ['after a durable no-effects writer recovery and before clearing intent', { noEffectWriter: 'settled-empty' }],
]) {
    test(`typed recovery releases an operation interrupted ${scenario} without undoing live edits`, async t => {
        const f = await fixture(t, options);
        const robotEdit = f.liveTree();
        assert.equal((await f.run()).exit, 4);
        assert.equal(f.authority.showReservation().phase, 'recovery-required');
        const recovered = await f.recover({ repo: 'fixture', agent: 'alpha' });
        assert.equal(recovered.exit, 0, JSON.stringify(recovered));
        assert.equal(recovered.outcome, 'released');
        assert.equal(recovered.codeActivated, false);
        assert.equal(f.liveTree(), robotEdit);
        assert.ok(!f.order.includes('restore') && !f.order.includes('restart'));
        assert.equal(f.authority.showReservation(), null);
    });
}

test('pre-mutation verification failure leaves a settled refusal receipt for retention', async t => {
    const f = await fixture(t, { beforeMutation() { throw new Error('edge_generation_changed'); } });
    const outcome = await f.run();
    assert.equal(outcome.exit, 1);
    assert.equal(f.authority.showReservation(), null);
    assert.deepEqual(f.journal().terminal, outcome);
});

test('typed recovery distinguishes a never-started journal from a lost post-mutation journal', async t => {
    const absent = await fixture(t, { interrupt: 'before-journal' });
    assert.equal((await absent.run()).exit, 4);
    assert.equal((await absent.recover()).outcome, 'released');
    assert.equal(absent.journal().terminal.outcome, 'released');
    const lost = await fixture(t, { fail: true, restoreMismatch: true });
    assert.equal((await lost.run()).exit, 4);
    fs.unlinkSync(lost.journalFile);
    const outcome = await lost.recover();
    assert.equal(outcome.exit, 4);
    assert.deepEqual(outcome.warnings, ['update_journal_missing']);
    assert.equal(lost.authority.showReservation().phase, 'recovery-required');
});

test('legacy pending writer with no proven terminal or ended Box cannot be released on missing writer state', async t => {
    const f = await fixture(t, { noEffectWriter: 'legacy' });
    assert.equal((await f.run()).exit, 4);
    const outcome = await f.recover();
    assert.equal(outcome.exit, 4);
    assert.deepEqual(outcome.warnings, ['writer_quiescence_required']);
    assert.ok(!f.order.includes('restore'));
    assert.equal(f.authority.showReservation().phase, 'recovery-required');
});
