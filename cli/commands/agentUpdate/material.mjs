import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { captureContent } from '../../utils/editableRepos/capture.mjs';
import { createPrivateStore } from '../../utils/editableRepos/privateStore.mjs';
import { readEditableRegistry } from '../../utils/editableRepos/registry.mjs';
import { applyDelta, recoverOperation } from '../../utils/editableRepos/writer.mjs';
import { resolvePlanningSource } from './planningSources.mjs';
import { directoryVersions } from './directoryWindow.mjs';
import { readTree, treeDelta, verifyTreeBlobs } from './rollbackTarget.mjs';

const id = () => randomBytes(16).toString('hex');
const failure = (message, recoveryRequired = false) => Object.assign(new Error(message), { recoveryRequired });

export async function readLive(prep, options = {}) {
    const directories = directoryVersions(prep.entry, prep.captureOptions);
    const capture = await captureContent(prep.entry, { ...prep.captureOptions, mode: 'hash-only', store: prep.store, ...options });
    const after = directoryVersions(prep.entry, prep.captureOptions);
    if (!isDeepStrictEqual(directories, after)) throw new Error('content_changed');
    return { ...capture, directories };
}

function writerArgs(ctx, operationId) {
    return { workspace: ctx.prep.workspaceRoot, checkout: ctx.prep.entry.path, operationStore: ctx.journal.writers, operationId };
}

async function write(ctx, role, changes) {
    if (!changes.length) return [];
    const operationId = id();
    ctx.save({ pendingWriter: { operationId, role } });
    const result = await (ctx.api.applyDelta || applyDelta)({ ...writerArgs(ctx, operationId), changes });
    if (result.exit === 4) throw failure(result.code, true);
    ctx.save({ pendingWriter: null, ...(role === 'apply' && result.exit === 0 ? { liveChanged: true } : {}) });
    if (result.exit !== 0) throw failure(result.code);
    return result.inodes || [];
}

export async function verifyMaterial(ctx) {
    const { prep } = ctx;
    if (!prep.rollback) throw new Error('no_rollback_target');
    for (const tree of [prep.rollback, prep.candidate]) verifyTreeBlobs(prep.store, tree);
    for (const target of [prep.rollback, prep.candidate]) {
        const changes = treeDelta(prep.store, prep.live, target);
        if (!changes.length) continue;
        const result = await (ctx.api.applyDelta || applyDelta)({ ...writerArgs(ctx, id()), changes, dryRun: true });
        if (result.exit !== 0) throw new Error(result.code);
    }
    // Pin immutable material independently of the mutable capture and upstream refs.
    for (const [name, tree] of [['target', prep.rollback], ['candidate', prep.candidate]]) {
        prep.store.run(['update-ref', 'refs/ploinky/operations/' + ctx.opId + '/' + name, tree.projectedTree]);
    }
}

export async function applyCandidate(ctx) {
    const { prep } = ctx;
    const changes = treeDelta(prep.store, prep.live, prep.candidate);
    const inodes = await write(ctx, 'apply', changes);
    ctx.event('live-applied', { paths: changes.map(c => c.path.toString('base64')), inodes });
    return inodes;
}

export function resumePreparation(ctx) {
    const { record } = ctx;
    const entry = resolvePlanningSource(record.repo, readEditableRegistry({ workspaceRoot: ctx.workspaceRoot }), { workspaceRoot: ctx.workspaceRoot });
    // Agent folders are derived from the candidate and can differ mid-restore.
    for (const key of ['name', 'path', 'origin', 'branch', 'sparse', 'excludes', 'registered']) {
        if (!isDeepStrictEqual(entry[key], record.entry[key])) throw new Error('repository_identity_changed');
    }
    const store = createPrivateStore(entry.name, { workspaceRoot: ctx.workspaceRoot });
    return { workspaceRoot: ctx.workspaceRoot, entry, store, repo: record.repo, plan: record.plan,
        request: record.request, captureOptions: record.captureOptions,
        rollback: readTree(store, record.rollbackTree), candidate: readTree(store, record.candidateTree),
        instanceRepos: record.instanceRepos, otherSourceSnapshots: record.otherSources };
}

export async function recoverPendingWriter(ctx) {
    const pending = ctx.record.pendingWriter;
    if (!pending) return;
    const result = await (ctx.api.recoverOperation || recoverOperation)(writerArgs(ctx, pending.operationId));
    // The intent is durable before the helper makes its own operation directory.
    if (result.exit !== 0 && result.code !== 'unknown_operation') throw failure(result.code, true);
    ctx.save({ pendingWriter: null });
}

export async function restoreMaterial(ctx) {
    const { prep, record, opId } = ctx;
    const prefix = 'refs/ploinky/failed/' + opId;
    prep.store.run(['update-ref', prefix + '/candidate', prep.candidate.projectedTree]);
    const live = await ctx.api.readLive(prep, { mode: 'write', ref: prefix + '/observed' });
    if (!record.failedTree) {
        prep.store.run(['update-ref', prefix + '/live', live.projectedTree]);
        ctx.save({ failedTree: live.projectedTree });
    }
    if (live.projectedTree !== record.failedTree && live.projectedTree !== prep.rollback.projectedTree) {
        throw failure('recovery_live_content_changed', true);
    }
    const patch = prep.store.run(['diff', '--binary', '--no-ext-diff', '--no-textconv',
        prep.rollback.projectedTree, record.failedTree, '--']);
    if (prep.entry.state === 'legacy-copy') {
        ctx.journal.saveLegacyPatch(patch);
    } else {
        const path = '.git/ploinky-failed/' + opId + '.patch';
        const after = { type: 'file', data: patch, mode: 0o644 };
        const already = await (ctx.api.applyDelta || applyDelta)({ ...writerArgs(ctx, id()),
            changes: [{ path, before: after, after }], dryRun: true });
        if (already.exit !== 0) await write(ctx, 'patch', [{ path, before: { type: 'absent' }, after }]);
    }
    await write(ctx, 'restore', treeDelta(prep.store, live, prep.rollback));
    const restored = await ctx.api.readLive(prep);
    if (restored.projectedTree !== prep.rollback.projectedTree) throw failure('restore_tree_mismatch', true);
    ctx.event('restore-applied', { projectedTree: restored.projectedTree });
    return restored;
}
