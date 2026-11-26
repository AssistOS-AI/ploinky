import { isDeepStrictEqual } from 'node:util';
import { changedDuringLaunch, rollbackRuntimeKeys, verifyRuntimeSet } from './launchProof.mjs';
import { captureReceipt } from './hostSettlement.mjs';
import { capturePeers, checkPeers } from './consumerSources.mjs';
import { addedPolicyEntries } from './runtimeEffects.mjs';

import { updateFailureCode as message } from './failure.mjs';

export function result(exit, outcome, plan = null, details = {}) {
    return { ok: exit === 0, exit, outcome, plan, restartScope: plan?.kind ?? null,
        metadata: null, codeActivated: false, warnings: [], ...details };
}

async function checkContent(ctx, expected, verifyInputs) {
    if (verifyInputs) await ctx.api.verifyConsumer(ctx.prep);
    const live = await ctx.api.readLive(ctx.prep);
    if (live.projectedTree !== expected.projectedTree) throw new Error('content_changed');
    return live;
}

async function restartAndObserve(ctx, { expected, initial, images, original, rollbackKeys, inodes = [] }) {
    const { prep, record, api } = ctx;
    const recovering = Boolean(rollbackKeys);
    // Writer renames legitimately update parent directories. Begin directory
    // monitoring after those writes and before the first consumer can launch.
    initial = { ...initial, directories: (recovering ? initial : ctx.launchAnchor).directories };
    const observed = new Set();
    const windows = new Set();
    const peers = recovering ? await capturePeers(ctx, { restartBaseline: true }) : ctx.peers;
    const deps = recovering ? [] : record.ownedDeps.map(dep => dep.key);
    const before = await api.observe(prep);
    const inspect = async () => {
        try {
            for (const file of await checkPeers(ctx, peers)) windows.add(file);
            return await checkContent(ctx, expected, !recovering);
        }
        catch (error) {
            if (record.downtime || record.ownedDeps.length || record.liveChanged) error.recoveryRequired = true;
            throw error;
        }
    };
    await inspect();
    ctx.event('restarting', { instances: record.plan.instances, predecessors: before, images, recovering });
    const restarted = rollbackKeys?.running ?? record.plan.instances;
    const stopped = rollbackKeys?.stopped ?? [];
    const launchKeys = record.plan.kind === 'whole' ? [...restarted, ...deps] : restarted;
    const originallyStopped = recovering ? [] : rollbackRuntimeKeys(record.plan.instances, original).stopped;
    const onRuntimeLaunch = ({ key, containerName, runtime, record: successor }) => {
        if (!originallyStopped.includes(key)) return;
        if (key !== containerName || !successor?.instanceId || !successor.enableGeneration) {
            throw new Error('stopped_runtime_ownership_unproven');
        }
        const launch = { key, containerName, runtime, instanceId: successor.instanceId, enableGeneration: successor.enableGeneration };
        const prior = record.stoppedLaunches || [];
        if (!prior.some(entry => isDeepStrictEqual(entry, launch))) ctx.save({ stoppedLaunches: [...prior, launch] });
    };
    const onPreparedIdentity = ({ key, record: successor }) => {
        if (!deps.includes(key)) return;
        if (!successor?.instanceId || !successor.enableGeneration) throw new Error('dependency_identity_unproven');
        const tuple = { instanceId: successor.instanceId, enableGeneration: successor.enableGeneration };
        const owned = record.ownedDeps.find(dep => dep.key === key);
        if (owned.successors?.some(prior => isDeepStrictEqual(prior, tuple))) return;
        ctx.save({ ownedDeps: record.ownedDeps.map(dep => dep === owned
            ? { ...dep, successors: [...(dep.successors || []), tuple] } : dep) });
    };
    await api.restart({ plan: record.plan, launchKeys, images, onPreparedIdentity, onRuntimeLaunch, originallyStopped, stopped,
        beforeDowntime: async () => {
            await inspect();
            ctx.save({ downtime: true });
        },
        beforeStart: async ({ key, record: successor }) => {
            onPreparedIdentity({ key, record: successor });
            const live = await inspect();
            observed.add(key);
            for (const file of changedDuringLaunch(initial, live, inodes)) windows.add(file);
        },
    });
    const current = await api.observe(prep);
    for (const dep of recovering ? [] : record.ownedDeps) {
        if (current[dep.key]?.imageId !== dep.identity.imageId) throw new Error('dependency_image_mismatch');
    }
    verifyRuntimeSet({ previous: original, current, restarted, expectedImages: images, dependencies: deps, stopped });
    if (recovering) {
        // A previously launched candidate also has a different id from the original
        // predecessor. Prove that it too was replaced after restore-applied.
        verifyRuntimeSet({ previous: before, current, restarted, expectedImages: images, stopped });
    }
    ctx.event('ready', { recovering, instances: current });
    const missing = launchKeys.filter(key => !observed.has(key));
    for (const key of missing) windows.add(key);
    const receipts = [];
    try {
        for (const file of await checkPeers(ctx, peers, receipts)) windows.add(file);
        const after = await checkContent(ctx, expected, !recovering);
        receipts.unshift([prep.entry.name, captureReceipt(after)]);
        for (const file of changedDuringLaunch(initial, after, inodes)) windows.add(file);
    } catch (error) { windows.add(message(error)); }
    return { identities: current, windows: [...windows], receipts };
}

export function writeBaseline(ctx, { identities, unproven, tree }) {
    const { prep, record } = ctx;
    const write = (repo, snapshot, generation, ref) => {
        const instances = Object.fromEntries(Object.entries(identities).filter(([key]) =>
            record.instanceRepos[key] === repo || record.ownedDeps.some(dep => dep.key === key && dep.repo === repo)));
        ctx.journal.baseline(repo, { projectedTree: snapshot, snapshotRef: ref, deployedGeneration: generation ?? null,
            instances, unproven, recordedAt: new Date().toISOString(), opId: ctx.opId });
    };
    write(prep.entry.name, tree.projectedTree, record.deployedGeneration,
        'refs/ploinky/operations/' + ctx.opId + (tree.projectedTree === record.candidateTree ? '/candidate' : '/target'));
    if (record.plan.kind === 'whole') {
        for (const [repo, snapshot] of Object.entries(prep.otherSourceSnapshots || {})) {
            if (snapshot.snapshotRef) write(repo, snapshot.projectedTree, snapshot.deployedGeneration, snapshot.snapshotRef);
        }
    }
}

export async function activate(ctx, dependencies) {
    const { api, prep, record } = ctx;
    const { stopped } = rollbackRuntimeKeys(record.plan.instances, record.original);
    if (stopped.length) await api.assertStoppedRuntimeKeys(stopped, { workspaceRoot: ctx.workspaceRoot });
    const inodes = await api.applyCandidate(ctx);
    ctx.save({ liveChanged: prep.live.projectedTree !== prep.candidate.projectedTree });
    ctx.launchAnchor = await checkContent(ctx, prep.candidate, true);
    ctx.peers = await capturePeers(ctx);
    for (const dep of dependencies) {
        await checkContent(ctx, prep.candidate, true);
        const resolved = await api.planDependency(dep);
        if (resolved.key !== dep.key) throw new Error('dependency_identity_changed');
        ctx.save({ pendingDependency: dep.key });
        const expectedImage = prep.plan.boundInputs.dependencyImages[dep.ref + '\0' + (dep.alias || '')];
        const beforeStart = async ({ instanceId, enableGeneration }) => {
            await checkContent(ctx, prep.candidate, true);
            await checkPeers(ctx, ctx.peers);
            ctx.save({ pendingIdentity: { instanceId, enableGeneration } });
        };
        await api.enable(resolved, beforeStart, expectedImage);
        const identity = (await api.observe(prep))[dep.key];
        if (!identity?.instanceId || !identity.enableGeneration) throw new Error('dependency_start_unproven');
        ctx.save({ ownedDeps: [...record.ownedDeps, { key: dep.key, repo: resolved.repo, identity }], pendingDependency: null, pendingIdentity: null });
        ctx.event('deps-enabled', { key: dep.key, instanceId: identity.instanceId });
        if ((identity.imageId ?? null) !== expectedImage) throw new Error('dependency_image_mismatch');
    }
    const images = { ...record.images.selected };
    for (const dep of record.ownedDeps) images[dep.key] = dep.identity.imageId;
    const { identities, windows, receipts } = await restartAndObserve(ctx, {
        expected: prep.candidate, initial: prep.live, images, original: record.original, inodes,
    });
    if (ctx.viaHost && record.plan.kind === 'whole') {
        ctx.save({ hostEvidence: { identities, receipts, windows, rollback: false } });
        return result(windows.length ? 5 : 0, windows.length ? 'activated-unproven' : 'succeeded', record.display,
            { codeActivated: true });
    }
    writeBaseline(ctx, { identities, unproven: windows.length > 0, tree: prep.candidate });
    if (windows.length) {
        return result(5, 'activated-unproven', record.display, { codeActivated: true, windowPaths: windows,
            warnings: ['activated-unproven: the running code is not proven equal to the reviewed plan'] });
    }
    return publishMetadata(ctx);
}

export async function publishMetadata({ api, prep, record }) {
    let metadata;
    try { metadata = await api.syncMetadata(prep); }
    catch { metadata = { status: 'unsynced', reason: 'metadata_publication_failed' }; }
    const warnings = metadata.status === 'synced' ? [] : [metadata.reason || 'metadata_' + metadata.status];
    return result(0, 'succeeded', record.display, { codeActivated: true, metadata: metadata.status, warnings });
}

export async function undo(ctx, cause) {
    const { api, prep, record } = ctx;
    const rollbackKeys = rollbackRuntimeKeys(record.plan.instances, record.original);
    await api.recoverPendingWriter(ctx);
    const restored = await api.restoreMaterial(ctx);
    if (rollbackKeys.stopped.length) {
        await api.restoreStoppedRuntimeKeys(rollbackKeys.stopped, record.stoppedLaunches || [], {
            workspaceRoot: ctx.workspaceRoot, withdrawRoutes: record.plan.kind !== 'whole',
        });
    }
    const current = await api.observe(prep);
    if (record.pendingDependency && current[record.pendingDependency]) {
        const identity = current[record.pendingDependency];
        const owned = record.pendingIdentity;
        if (!owned?.instanceId || !owned.enableGeneration || owned.instanceId !== identity.instanceId
            || owned.enableGeneration !== identity.enableGeneration) throw new Error('dependency_ownership_unproven');
        await api.disable(record.pendingDependency);
    }
    for (const dep of [...record.ownedDeps].reverse()) {
        const identity = current[dep.key];
        if (!identity) continue;
        if (![dep.identity, ...(dep.successors || [])].some(owned => owned?.instanceId === identity.instanceId
            && owned.enableGeneration === identity.enableGeneration)) {
            throw new Error('dependency_ownership_changed');
        }
        await api.disable(dep.key);
    }
    const added = addedPolicyEntries(record.policyBefore, await api.readPolicy());
    ctx.event('policy-added', { entries: added });
    await api.restorePolicy(added);
    const { identities, windows, receipts } = await restartAndObserve(ctx, {
        expected: prep.rollback, initial: restored, images: record.images.running, original: record.original, rollbackKeys,
    });
    if (windows.length) throw new Error('restore_launch_unproven');
    if (!isDeepStrictEqual(await api.readPolicy(), record.policyBefore)) throw new Error('restore_policy_unproven');
    if (rollbackKeys.stopped.length) await api.assertStoppedRuntimeKeys(rollbackKeys.stopped, {
        workspaceRoot: ctx.workspaceRoot, launches: record.stoppedLaunches,
    });
    if (ctx.viaHost && record.plan.kind === 'whole') {
        ctx.save({ hostEvidence: { identities, receipts, windows, rollback: true, stopped: rollbackKeys.stopped } });
    } else writeBaseline(ctx, { identities, unproven: false, tree: prep.rollback });
    if (record.pendingDependency || record.pendingIdentity) ctx.save({ pendingDependency: null, pendingIdentity: null });
    return result(3, 'rolled-back', record.display, { warnings: [message(cause)] });
}
