import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hasLiveRuntime } from './launchProof.mjs';

export function captureReceipt(capture) {
    const digest = createHash('sha256');
    for (const entry of capture.entries) {
        digest.update(JSON.stringify([entry.path.toString('base64'), entry.oid, entry.mode, entry.dev, entry.ino, entry.ctimeNs]));
    }
    for (const name of Object.keys(capture.directories || {}).sort()) digest.update(JSON.stringify([name, capture.directories[name]]));
    return digest.digest('hex');
}

export async function hostSourceReceipts(ctx, expected) {
    const target = await ctx.api.readLive(ctx.prep);
    if (target.projectedTree !== expected.projectedTree) throw new Error('host_source_changed');
    const receipts = [[ctx.prep.entry.name, captureReceipt(target)]];
    for (const [repo, snapshot] of Object.entries(ctx.prep.otherSourceSnapshots || {})) {
        const live = await ctx.api.readLive({ entry: snapshot.entry, workspaceRoot: ctx.workspaceRoot });
        if (live.projectedTree !== snapshot.projectedTree) throw new Error('host_source_changed');
        receipts.push([repo, captureReceipt(live)]);
    }
    return receipts;
}

export function verifyHostReadyInstances(previous, current, { stopped = [] } = {}) {
    if (!isDeepStrictEqual(Object.keys(previous).sort(), Object.keys(current).sort())) throw new Error('host_instance_set_changed');
    for (const [key, before] of Object.entries(previous)) {
        const now = current[key];
        if (!now.instanceId || !now.enableGeneration || before.imageId !== now.imageId
            || hasLiveRuntime(now) === stopped.includes(key)) throw new Error('host_instance_unproven');
    }
}
