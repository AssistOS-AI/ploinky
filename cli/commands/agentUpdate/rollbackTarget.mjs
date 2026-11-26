const treeOid = /^[0-9a-f]{40}$/u;

export function selectRollbackTarget({ baseline, baselineValid, deployed, head }) {
    const currentBaseline = baselineValid && !baseline?.unproven
        && (baseline?.deployedGeneration ?? null) === (deployed?.deployedGeneration ?? null);
    for (const record of [currentBaseline && baseline, deployed, head]) {
        if (treeOid.test(record?.projectedTree || '')) return record;
    }
    throw new Error('no_rollback_target');
}

function byPath(entries) {
    return new Map(entries.map(entry => [entry.path.toString('hex'), entry]));
}

function blob(store, entry) {
    if (!entry) return { type: 'absent' };
    if (!treeOid.test(entry.oid)) throw new Error('invalid_rollback_material');
    const data = store.run(['cat-file', 'blob', entry.oid]);
    if (entry.mode === '120000') return { type: 'symlink', target: data };
    if (!['100644', '100755'].includes(entry.mode)) throw new Error('invalid_rollback_material');
    return { type: 'file', mode: entry.mode === '100755' ? 0o755 : 0o644, data };
}

export function treeDelta(store, before, after) {
    const old = byPath(before.entries);
    const next = byPath(after.entries);
    const changes = [];
    for (const key of new Set([...old.keys(), ...next.keys()])) {
        const a = old.get(key);
        const b = next.get(key);
        if (a?.mode === b?.mode && a?.oid === b?.oid) continue;
        changes.push({ path: (a || b).path, before: blob(store, a), after: blob(store, b) });
    }
    return changes;
}

export function readTree(store, projectedTree) {
    if (!treeOid.test(projectedTree)) throw new Error('invalid_rollback_material');
    const entries = store.listTree(projectedTree).map(({ name: path, mode, oid }) => ({ path, mode, oid }));
    return { projectedTree, entries };
}

export function verifyTreeBlobs(store, tree) {
    const entries = readTree(store, tree.projectedTree).entries;
    if (!entries.length) return;
    const oids = [...new Set(entries.map(entry => entry.oid))];
    const batch = store.run(['cat-file', '--batch-check=%(objectname) %(objecttype)'], oids.join('\n') + '\n');
    const actual = batch.toString('ascii').trimEnd().split('\n');
    if (actual.length !== oids.length || oids.some((oid, i) => actual[i] !== oid + ' blob')) {
        throw new Error('rollback_blob_missing');
    }
}
