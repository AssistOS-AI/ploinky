import fs from 'node:fs';
import path from 'node:path';
import { captureContent, computeTreeOid, hashBlob } from '../../utils/editableRepos/capture.mjs';
import { createProjection } from '../../utils/editableRepos/projection.mjs';

const DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY;
const FILE_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const JSON_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/(manifest|mcp-config)\.json$/u;

export function planningError(code) {
    return Object.assign(new Error(code), { code });
}

// The path is interpreted relative to pinned directories, and callers that
// already captured an entry verify its Git blob ID against these bytes.
export function readPlanningFile(root, relative, limit = MAX_JSON_BYTES) {
    const parts = relative.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\0'))) {
        throw planningError('invalid_planning_path');
    }
    const descriptors = [];
    try {
        descriptors.push(fs.openSync(root, DIRECTORY_FLAGS));
        for (const [index, part] of parts.entries()) {
            const flags = index === parts.length - 1 ? FILE_FLAGS : DIRECTORY_FLAGS;
            descriptors.push(fs.openSync(`/proc/self/fd/${descriptors.at(-1)}/${part}`, flags));
        }
        const fd = descriptors.at(-1);
        const before = fs.fstatSync(fd, { bigint: true });
        if (!before.isFile() || before.size > BigInt(limit)) throw planningError('invalid_planning_file');
        const bytes = Buffer.alloc(Number(before.size) + 1);
        let size = 0;
        while (size < bytes.length) {
            const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
            if (!count) break;
            size += count;
        }
        const after = fs.fstatSync(fd, { bigint: true });
        if (BigInt(size) !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) {
            throw planningError('content_changed');
        }
        return bytes.subarray(0, size);
    } finally {
        for (const fd of descriptors.reverse()) fs.closeSync(fd);
    }
}

export function readStoredSnapshot(store, oid, { entry, commit = false } = {}) {
    if (!/^[a-f0-9]{40}$/u.test(oid || '')) throw planningError('invalid_snapshot_oid');
    const project = commit ? createProjection(entry) : () => 'include';
    const entries = store.listTree(oid).filter(item => project(item.name, item.type) === 'include')
        .map(({ name, mode, oid: blob }) => ({ path: name, mode, oid: blob }));
    const projectedTree = computeTreeOid(entries);
    if (!commit && projectedTree !== oid) throw planningError('snapshot_tree_mismatch');
    return { projectedTree, entries, ...(commit ? { commit: oid } : {}),
        readBlob: item => store.run(['cat-file', 'blob', item.oid]) };
}

export function decodePlanningObject(bytes) {
    if (bytes.length > MAX_JSON_BYTES) throw planningError('invalid_planning_file');
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); }
    catch { throw planningError('invalid_planning_json'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw planningError('invalid_planning_json');
    return value;
}

export function loadSnapshotManifests(snapshot, { requiredAgents = null } = {}) {
    const manifests = Object.create(null);
    const manifestOids = Object.create(null);
    const mcpTools = Object.create(null);
    for (const item of snapshot.entries) {
        const match = JSON_FILE.exec(String(item.path));
        if (!match) continue;
        const [, agent, kind] = match;
        if (kind === 'manifest') {
            // Only enabled agents need parsing during classification. The name
            // of every other folder still distinguishes it from shared code.
            manifests[agent] = null;
            manifestOids[agent] = item.oid;
        }
        if (requiredAgents && !requiredAgents.has(agent)) continue;
        if (!['100644', '100755'].includes(item.mode)) throw planningError('invalid_planning_file');
        const bytes = snapshot.readBlob(item);
        if (hashBlob(bytes) !== item.oid) throw planningError('content_changed');
        const value = decodePlanningObject(bytes);
        if (kind === 'manifest') manifests[agent] = value;
        if (kind === 'mcp-config') {
            mcpTools[agent] = (Array.isArray(value.tools) ? value.tools : [])
                .map(tool => tool?.name).filter(name => typeof name === 'string' && name);
        }
    }
    return { ...snapshot, manifests, manifestOids, mcpTools };
}

export async function capturePlanningSnapshot(entry, options) {
    const capture = await captureContent(entry, options);
    return { ...capture, readBlob: item => readPlanningFile(entry.path, String(item.path)) };
}

export function pathRootFromEntry(name, sourcePath) {
    const real = fs.realpathSync(sourcePath);
    const folders = fs.readdirSync(real, { withFileTypes: true })
        .filter(directory => directory.isDirectory() && !directory.name.startsWith('.'))
        .filter(directory => fs.lstatSync(path.join(real, directory.name, 'manifest.json'), { throwIfNoEntry: false })?.isFile())
        .map(directory => directory.name);
    return { name, path: real, agentFolders: folders };
}
