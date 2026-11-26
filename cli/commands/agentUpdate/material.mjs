import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const statOptions = { bigint: true, throwIfNoEntry: false };

function samePatchEntry(before, after) {
    return after && before.dev === after.dev && before.ino === after.ino && before.mode === after.mode
        && before.size === after.size && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
}

function readPatchFile(fd, stat) {
    // Match the writer's upper bound for a before-image.
    if (stat.nlink !== 1n || stat.size > 128n * 1024n * 1024n || (stat.mode & 0o7000n)) {
        throw failure('recovery_patch_changed', true);
    }
    const data = Buffer.allocUnsafe(Number(stat.size));
    for (let offset = 0; offset < data.length;) {
        const count = fs.readSync(fd, data, offset, data.length - offset, offset);
        if (!count) throw failure('recovery_patch_changed', true);
        offset += count;
    }
    return { type: 'file', data, mode: stat.mode & 0o111n ? 0o755 : 0o644, actualMode: Number(stat.mode & 0o777n) };
}

// Read through pinned workspace-relative directories and recheck their names.
// A missing patch or patch directory is left for the writer's absent precondition.
function readFailedPatch({ workspaceRoot, entry }, filename) {
    const changed = () => failure('recovery_patch_changed', true);
    const checkout = path.relative(workspaceRoot, entry.path);
    if (!checkout || path.isAbsolute(checkout) || checkout.split(path.sep)[0] === '..') throw changed();
    const parts = [...checkout.split(path.sep), '.git', 'ploinky-failed', filename];
    const opened = [];
    let mount;
    let content = { type: 'absent' };
    function inspect(target, isFile, optional = false) {
        const before = fs.lstatSync(target, statOptions);
        if (!before && optional) return false;
        if (!(isFile ? before?.isFile() : before?.isDirectory())) throw changed();
        const fd = fs.openSync(target, isFile ? fileFlags : directoryFlags);
        opened.push({ fd, target, before });
        const mountId = /^mnt_id:\s+(\d+)$/mu.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
        mount ??= mountId;
        if (!mountId || mountId !== mount || !samePatchEntry(before, fs.fstatSync(fd, statOptions))) throw changed();
        if (isFile) content = readPatchFile(fd, before);
        return true;
    }
    try {
        inspect(path.resolve(workspaceRoot), false);
        let missing;
        for (const [index, part] of parts.entries()) {
            const target = `/proc/self/fd/${opened.at(-1).fd}/${part}`;
            if (!inspect(target, index === parts.length - 1, index >= parts.length - 2)) {
                missing = target;
                break;
            }
        }
        if (missing && fs.lstatSync(missing, statOptions)) throw changed();
        for (const { target, before } of opened.toReversed()) {
            if (!samePatchEntry(before, fs.lstatSync(target, statOptions))) throw changed();
        }
        return content;
    } catch {
        throw changed();
    } finally {
        for (const { fd } of opened.reverse()) fs.closeSync(fd);
    }
}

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
    ctx.save({ pendingWriter: { operationId, role, guarded: Boolean(ctx.withWriterClaim) } });
    const apply = () => (ctx.api.applyDelta || applyDelta)({ ...writerArgs(ctx, operationId), changes });
    const result = await (ctx.withWriterClaim ? ctx.withWriterClaim(apply) : apply());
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
    const disposition = ctx.journal.writerDisposition(pending.operationId);
    // Old helpers had no quiescence claim. A dead parent does not prove its
    // helper has exited, even if that helper has not yet created a journal.
    if (!pending.guarded && !ctx.legacyWriterRunEnded && disposition !== 'finished') {
        throw failure('writer_quiescence_required', true);
    }
    if (pending.role === 'apply' && (disposition === 'private' || disposition === 'absent')) {
        ctx.save({ pendingWriter: null });
        return;
    }
    ctx.prep ??= ctx.api.resumePreparation(ctx);
    const recover = () => (ctx.api.recoverOperation || recoverOperation)(writerArgs(ctx, pending.operationId));
    const result = await (ctx.withWriterClaim ? ctx.withWriterClaim(recover) : recover());
    // The intent is durable before the helper makes its own operation directory.
    if (result.exit !== 0 && result.code !== 'unknown_operation') throw failure(result.code, true);
    const noEffect = result.code === 'unknown_operation' || ['refused', 'no_effects'].includes(result.terminal);
    ctx.save({ pendingWriter: null, ...(pending.role === 'apply' && !noEffect ? { liveChanged: true } : {}) });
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
        const filename = opId + '.patch';
        const after = { type: 'file', data: patch, mode: 0o644 };
        const before = readFailedPatch(prep, filename);
        if (before.type === 'absent' || !before.data.equals(patch)) {
            await write(ctx, 'patch', [{ path: '.git/ploinky-failed/' + filename, before, after }]);
        }
    }
    await write(ctx, 'restore', treeDelta(prep.store, live, prep.rollback));
    const restored = await ctx.api.readLive(prep);
    if (restored.projectedTree !== prep.rollback.projectedTree) throw failure('restore_tree_mismatch', true);
    ctx.event('restore-applied', { projectedTree: restored.projectedTree });
    return restored;
}
