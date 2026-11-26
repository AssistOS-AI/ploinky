import fs from 'node:fs';
import { computeTreeOid, requireFdRelativePaths } from '../../utils/editableRepos/capture.mjs';
import { createProjection } from '../../utils/editableRepos/projection.mjs';
import { planningError } from './planningSnapshots.mjs';
import { decodeLooseObject, MAX_GIT_ENCODED_BYTES, parseGitPackIndex, readGitPackObject, validGitOid } from './planningHeadPack.mjs';

const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY;
const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const byteBudget = 4 * 1024 * 1024 * 1024;
const fileBudget = 250_000;
const indexBudget = 128 * 1024 * 1024;
const depthLimit = 256;
const packPattern = /^pack-[a-f0-9]{40}\.pack$/u;
const fdPath = fd => `/proc/self/fd/${fd}`;
const fail = () => planningError('checkout_objects_uninspectable');

function exactRead(fd, position, length) {
    const bytes = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
        const count = fs.readSync(fd, bytes, total, length - total, position + total);
        if (count === 0) throw fail();
        total += count;
    }
    return bytes;
}

function withFile(parent, name, limit, fn) {
    const fd = fs.openSync(`${fdPath(parent)}/${name}`, fileFlags);
    try {
        const before = fs.fstatSync(fd, { bigint: true });
        if (!before.isFile() || before.size > BigInt(limit)) throw fail();
        const size = Number(before.size);
        const result = fn({ size, read: (position, length) => {
            if (position < 0 || length < 0 || position + length > size) throw fail();
            return exactRead(fd, position, length);
        } });
        const after = fs.fstatSync(fd, { bigint: true });
        if (after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.size !== before.size) {
            throw planningError('content_changed');
        }
        return result;
    } finally { fs.closeSync(fd); }
}

function withDirectory(parent, name, fn) {
    const fd = fs.openSync(parent === null ? name : `${fdPath(parent)}/${name}`, directoryFlags);
    try { return fn(fd); }
    finally { fs.closeSync(fd); }
}

function absent(fd, name) {
    if (fs.lstatSync(`${fdPath(fd)}/${name}`, { throwIfNoEntry: false })) {
        throw planningError('checkout_metadata_uninspectable');
    }
}

function optional(fn, fallback) {
    try { return fn(); }
    catch (error) {
        if (error.code === 'ENOENT') return fallback;
        throw error;
    }
}

function checkoutObjectFiles(checkout, fn) {
    requireFdRelativePaths();
    return withDirectory(null, checkout, root => withDirectory(root, '.git', git => {
        absent(git, 'commondir');
        absent(git, 'reftable');
        return withDirectory(git, 'objects', objects => {
            optional(() => withDirectory(objects, 'info', info => {
                absent(info, 'alternates');
                absent(info, 'http-alternates');
            }), null);
            return fn({
                readLoose: oid => optional(() => withDirectory(objects, oid.slice(0, 2), prefix =>
                    withFile(prefix, oid.slice(2), MAX_GIT_ENCODED_BYTES, file => file.read(0, file.size))), null),
                listPacks: () => optional(() => withDirectory(objects, 'pack', folder => fs.readdirSync(fdPath(folder))
                    .filter(name => packPattern.test(name)).map(name => name.slice(0, -5)).sort()), []),
                readIndex: name => withDirectory(objects, 'pack', folder =>
                    withFile(folder, `${name}.idx`, indexBudget, file => file.read(0, file.size))),
                withPack: (name, read) => withDirectory(objects, 'pack', folder =>
                    withFile(folder, `${name}.pack`, byteBudget, read)),
            });
        });
    }));
}

// Keep index and decoded work bounded using the existing private-store and
// checkout-copy limits. Resolve only hashes the commit or a verified delta needs.
function objectReader(files) {
    const active = new Set();
    const indexes = new Map();
    let indexesBytes = 0;
    let decodedBytes = 0;
    let packs;
    function budget(bytes) {
        decodedBytes += bytes;
        if (decodedBytes > byteBudget) throw fail();
    }
    function read(oid, depth = 0) {
        if (!validGitOid.test(oid) || depth > depthLimit || active.has(oid)) throw fail();
        active.add(oid);
        try {
            const loose = files.readLoose(oid);
            if (loose) {
                const object = decodeLooseObject(loose, oid);
                budget(object.bytes.length);
                return object;
            }
            packs ??= files.listPacks();
            if (packs.length > fileBudget) throw fail();
            for (const name of packs) {
                if (!indexes.has(name)) {
                    const bytes = files.readIndex(name);
                    indexesBytes += bytes.length;
                    if (indexesBytes > indexBudget) throw fail();
                    indexes.set(name, parseGitPackIndex(bytes, name));
                }
                const index = indexes.get(name);
                const offset = index.findOid(oid);
                if (offset !== null) return files.withPack(name, pack =>
                    readGitPackObject(pack, index, offset, read, budget, depth));
            }
            throw fail();
        } finally { active.delete(oid); }
    }
    return read;
}

const treeTypes = { '40000': 'directory', '100644': 'file', '100755': 'file', '120000': 'symlink', '160000': 'gitlink' };
const slash = Buffer.from('/');

function readType(read, oid, type) {
    const object = read(oid);
    if (object.type !== type) throw fail();
    return object.bytes;
}

function projectedHead(read, entry, commit) {
    const project = createProjection(entry);
    const changes = [];
    let count = 0;
    const data = readType(read, commit, 'commit');
    const tree = /^tree ([a-f0-9]{40})\n/u.exec(data.toString('latin1', 0, 46))?.[1];
    if (!tree) throw fail();
    function visit(oid, prefix, depth) {
        if (depth > depthLimit) throw fail();
        const objects = readType(read, oid, 'tree');
        let last = Buffer.alloc(0);
        let lastName = last;
        for (let start = 0; start < objects.length;) {
            const space = objects.indexOf(32, start);
            const nul = objects.indexOf(0, start);
            if (space <= start || space >= nul || nul <= space + 1 || nul + 21 > objects.length || ++count > fileBudget) {
                throw fail();
            }
            const mode = objects.toString('latin1', start, space);
            const name = objects.subarray(space + 1, nul);
            const type = treeTypes[mode];
            if (!Object.hasOwn(treeTypes, mode) || name.includes(47) || /^\.git$/iu.test(name.toString('latin1'))) throw fail();
            const order = type === 'directory' ? Buffer.concat([name, slash]) : name;
            if (lastName.equals(name) || Buffer.compare(last, order) >= 0) throw fail();
            last = order;
            lastName = name;
            const path = prefix.length ? Buffer.concat([prefix, slash, name]) : Buffer.from(name);
            const child = objects.toString('hex', nul + 1, nul + 21);
            if (project(path, type) === 'include') {
                if (type === 'directory') visit(child, path, depth + 1);
                else changes.push({ path, mode, oid: child });
            }
            start = nul + 21;
        }
    }
    visit(tree, Buffer.alloc(0), 0);
    changes.sort((left, right) => Buffer.compare(left.path, right.path));
    return { commit, projectedTree: computeTreeOid(changes), entries: changes };
}

export function readCheckoutHeadSnapshot(entry, commit, withObjectFiles = checkoutObjectFiles) {
    if (!validGitOid.test(commit || '')) throw planningError('invalid_snapshot_oid');
    const snapshot = withObjectFiles(entry.path, files => projectedHead(objectReader(files), entry, commit));
    return { ...snapshot, readBlob: item => withObjectFiles(entry.path, files => readType(objectReader(files), item.oid, 'blob')) };
}
