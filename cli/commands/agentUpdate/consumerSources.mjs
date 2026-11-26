import { captureReceipt } from './hostSettlement.mjs';
import { changedDuringLaunch } from './launchProof.mjs';

// For a whole restart the other repositories supply live code too. Keep the
// original projection for recovery, and begin a fresh ctime window at restore.
export async function capturePeers(ctx, { restartBaseline = false } = {}) {
    const versions = new Map();
    for (const [repo, snapshot] of Object.entries(ctx.prep.otherSourceSnapshots || {})) {
        const observed = await ctx.api.readLive({ entry: snapshot.entry, workspaceRoot: ctx.workspaceRoot });
        if (observed.projectedTree !== snapshot.projectedTree) throw new Error('peer_source_changed');
        const initial = restartBaseline || !snapshot.entries ? observed : { ...snapshot, directories: observed.directories };
        versions.set(repo, { entry: snapshot.entry, initial });
    }
    return versions;
}

export async function checkPeers(ctx, peers, receipts) {
    const windows = [];
    for (const [repo, { entry, initial }] of peers) {
        const current = await ctx.api.readLive({ entry, workspaceRoot: ctx.workspaceRoot });
        if (current.projectedTree !== initial.projectedTree) throw new Error('peer_source_changed');
        receipts?.push([repo, captureReceipt(current)]);
        for (const file of changedDuringLaunch(initial, current)) windows.push(repo + '/' + file);
    }
    return windows;
}
