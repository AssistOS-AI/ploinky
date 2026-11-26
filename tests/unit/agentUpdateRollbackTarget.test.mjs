import assert from 'node:assert/strict';
import test from 'node:test';

const baseline = { projectedTree: 'a'.repeat(40), deployedGeneration: 'g1' };
const deployed = { projectedTree: 'b'.repeat(40), deployedGeneration: 'g2' };
const head = { projectedTree: 'c'.repeat(40) };

test('newer deploy with the same instances does not use an older rollback baseline', async () => {
    const { selectRollbackTarget } = await import('../../cli/commands/agentUpdate/rollbackTarget.mjs');
    assert.equal(selectRollbackTarget({ baseline, baselineValid: true, deployed, head }), deployed);
    assert.equal(selectRollbackTarget({ baseline: { ...baseline, deployedGeneration: 'g2' }, baselineValid: true,
        deployed, head }).projectedTree, baseline.projectedTree);
    assert.equal(selectRollbackTarget({ baselineValid: false, head }), head);
    assert.throws(() => selectRollbackTarget({ baselineValid: false }), /no_rollback_target/);
});

test('rollback preflight rejects a missing blob including a path unchanged by the candidate', async () => {
    const { verifyTreeBlobs } = await import('../../cli/commands/agentUpdate/rollbackTarget.mjs');
    const oid = 'd'.repeat(40);
    const store = { listTree: () => [{ name: Buffer.from('alpha/main'), mode: '100644', oid }],
        run(args, input) {
            assert.equal(args[0], 'cat-file');
            assert.equal(input, oid + '\n');
            return Buffer.from(oid + ' missing\n');
        } };
    assert.throws(() => verifyTreeBlobs(store, baseline), /rollback_blob_missing/);
});

test('a failed pull preserves its candidate, the later same-path edit and a binary patch before restoring', async () => {
    const { restoreMaterial } = await import('../../cli/commands/agentUpdate/material.mjs');
    const calls = [];
    const snapshot = (tree, oid) => ({ projectedTree: tree, entries: [{ path: Buffer.from('alpha/main'), oid, mode: '100644' }] });
    const candidate = snapshot('c'.repeat(40), '1'.repeat(40));
    const live = snapshot('b'.repeat(40), '2'.repeat(40));
    const rollback = snapshot('a'.repeat(40), '3'.repeat(40));
    const store = { run(args) {
        calls.push([...args]);
        return Buffer.from(args[0] === 'diff' ? 'binary patch contents' : args.at(-1));
    } };
    let capture = live;
    const writes = [];
    const ctx = { prep: { candidate, rollback, workspaceRoot: '/fixture', entry: { path: '/fixture/repo' }, store },
        opId: 'd'.repeat(32), journal: { writers: '/private/writers' }, record: {},
        save(fields) { Object.assign(this.record, fields); }, event(type) { calls.push([type]); },
        api: { readLive: async () => capture, applyDelta: async request => {
            if (request.dryRun) return { exit: 1, code: 'content_changed' };
            writes.push(request);
            if (writes.length === 2) capture = rollback;
            return { exit: 0, inodes: [] };
        } } };
    await restoreMaterial(ctx);
    assert.deepEqual(calls[0], ['update-ref', 'refs/ploinky/failed/' + ctx.opId + '/candidate', candidate.projectedTree]);
    assert.deepEqual(calls[1], ['update-ref', 'refs/ploinky/failed/' + ctx.opId + '/live', live.projectedTree]);
    assert.deepEqual(calls.find(([cmd]) => cmd === 'diff').slice(-3), [rollback.projectedTree, live.projectedTree, '--']);
    assert.equal(String(writes[0].changes[0].path), '.git/ploinky-failed/' + ctx.opId + '.patch');
    assert.equal(String(writes[0].changes[0].after.data), 'binary patch contents');
    assert.equal(String(writes[1].changes[0].before.data), live.entries[0].oid);
    assert.equal(String(writes[1].changes[0].after.data), rollback.entries[0].oid);
    assert.deepEqual(calls.at(-1), ['restore-applied']);
});
