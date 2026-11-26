import { isDeepStrictEqual } from 'node:util';

function fileVersions(capture) {
    return new Map(capture.entries.map(entry => [entry.path.toString('hex'), entry]));
}

// An edit followed by a byte-for-byte revert still changes the inode or ctime.
// Only the precise post-write observation reported by the writer is exempt.
export function changedDuringLaunch(initial, current, ownWrites = []) {
    const before = fileVersions(initial);
    const owned = new Map(ownWrites.map(entry => [Buffer.from(entry.path).toString('hex'), entry]));
    const changed = [];
    for (const entry of current.entries) {
        const key = entry.path.toString('hex');
        const previous = before.get(key);
        const expected = owned.get(key);
        if (expected && String(expected.ino) === entry.ino && expected.ctimeNs === entry.ctimeNs) continue;
        if (previous && previous.dev === entry.dev && previous.ino === entry.ino
            && previous.ctimeNs === entry.ctimeNs) continue;
        changed.push(entry.path.toString());
    }
    for (const [key, stamp] of Object.entries(initial.directories || {})) {
        if (current.directories?.[key] !== stamp) changed.push(Buffer.from(key, 'hex').toString() || '.');
    }
    return changed;
}

function successor(before, after) {
    if (!after?.instanceId || !after.enableGeneration) return false;
    if (after.containerId) return after.containerId !== before?.containerId;
    return Boolean(after.pid && after.start && (after.pid !== before?.pid || after.start !== before?.start));
}

export function hasLiveRuntime(identity) {
    return Boolean(identity?.containerId || (identity?.pid && identity?.start));
}

export function rollbackRuntimeKeys(instances, original) {
    const running = [];
    const stopped = [];
    for (const key of instances) {
        if (!original[key]?.instanceId || !original[key]?.enableGeneration) throw new Error('original_runtime_unproven');
        (hasLiveRuntime(original[key]) ? running : stopped).push(key);
    }
    return { running, stopped };
}

export function verifyRuntimeSet({ previous, current, restarted, expectedImages, dependencies = [], stopped = [] }) {
    const expected = [...new Set([...Object.keys(previous), ...dependencies])].sort();
    if (!isDeepStrictEqual(Object.keys(current).sort(), expected)) throw new Error('instance_set_changed');
    for (const key of Object.keys(previous)) {
        if (stopped.includes(key)) {
            const identity = current[key];
            if (!identity.instanceId || !identity.enableGeneration || hasLiveRuntime(identity)) {
                throw new Error('restore_stopped_runtime_unproven');
            }
        } else if (!restarted.includes(key)) {
            if (!isDeepStrictEqual(previous[key], current[key])) throw new Error('unrelated_instance_changed');
        } else {
            if (!successor(previous[key], current[key])) throw new Error('successor_identity_unproven');
            if (current[key].imageId !== (expectedImages[key] ?? null)) throw new Error('successor_image_mismatch');
        }
    }
}
