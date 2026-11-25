import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createProjection, splitProjectionPath } from './projection.mjs';
import { STORE_GIT_CONFIG, storeGitEnvironment } from './privateStore.mjs';

// Content capture of a registered checkout.
//
// The walk never runs Git on the checkout and never consults ignore files,
// `info/exclude` or index bits: it reads the live bytes the agents execute
// through descriptors pinned with O_NOFOLLOW. Git runs only on the private
// store (`--git-dir=<store>`), fed through stdin, and only in `write` mode,
// with the store's own fixed configuration and environment, after the store's
// `verify()`. Object ids are computed here in both modes; a `write` capture
// proves that the store computed the same projected tree.

const MAX_ATTEMPTS = 3;
const MAX_DEPTH = 256;
const RECENT_CTIME_NS = 2_000_000_000n;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024;
const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const FILE_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const EXEC_BIT = 0o100n;
const RACE = Symbol('capture-race');
const validOid = /^[0-9a-f]{40}$/u;

function fail(code, details = {}) {
    const error = new Error(code);
    error.code = code;
    Object.assign(error, details);
    return error;
}

/** Stat cache shared between captures: `(dev, ino, size, mtimeNs, ctimeNs, mode) -> {oid, store}`. */
export function createCaptureCache() { return new Map(); }

export function hashBlob(data) {
    const bytes = Buffer.from(data);
    return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function hashTree(content) {
    return createHash('sha1').update(`tree ${content.length}\0`).update(content).digest('hex');
}

/**
 * Computes the Git tree id of `[{path: Buffer|string, mode, oid}]` file
 * entries, with Git's ordering (names compared as bytes, directories as
 * `name/`). Directories exist only through their files, as in a Git tree.
 */
export function computeTreeOid(entries) {
    const root = new Map();
    for (const entry of entries) {
        if (!['100644', '100755', '120000'].includes(entry.mode) || !validOid.test(entry.oid)) {
            throw fail('invalid_capture_entry');
        }
        const parts = splitProjectionPath(entry.path);
        let node = root;
        for (const part of parts.slice(0, -1)) {
            const key = part.toString('hex');
            if (!node.has(key)) node.set(key, { name: part, children: new Map() });
            const child = node.get(key);
            if (!child.children) throw fail('invalid_capture_entry');
            node = child.children;
        }
        const key = parts.at(-1).toString('hex');
        if (node.has(key)) throw fail('invalid_capture_entry');
        node.set(key, { name: parts.at(-1), mode: entry.mode, oid: entry.oid });
    }
    function write(node) {
        const items = [...node.values()].map(item => ({
            item,
            sortKey: item.children ? Buffer.concat([item.name, Buffer.from('/')]) : item.name
        })).sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
        return hashTree(Buffer.concat(items.map(({ item }) => Buffer.concat([
            Buffer.from(`${item.children ? '40000' : item.mode} `), item.name, Buffer.from([0]),
            Buffer.from(item.children ? write(item.children) : item.oid, 'hex')
        ]))));
    }
    return write(root);
}

/** The walk needs Linux `/proc/self/fd`; the arguments exist so the refusal is testable on any host. */
export function requireFdRelativePaths({ platform = process.platform, procFd = fs.existsSync('/proc/self/fd') } = {}) {
    if (platform !== 'linux' || !procFd) throw fail('capture_requires_linux');
}

const fdPath = (fd, name) => Buffer.concat([Buffer.from(`/proc/self/fd/${fd}/`), name]);

function entryType(stat) {
    if (stat.isFile()) return 'file';
    if (stat.isSymbolicLink()) return 'symlink';
    if (stat.isDirectory()) return 'directory';
    if (stat.isFIFO()) return 'fifo';
    if (stat.isSocket()) return 'socket';
    return 'device';
}

const sameObject = (a, b) => a.dev === b.dev && a.ino === b.ino;
const sameState = (a, b) => sameObject(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs && a.mode === b.mode;

function isRaceError(error) {
    return error === RACE || ['ENOENT', 'ELOOP', 'ENOTDIR', 'ENXIO', 'EISDIR'].includes(error?.code);
}

function readExact(fd, size) {
    const buffer = Buffer.allocUnsafe(Number(size) + 1);
    let total = 0;
    while (total < buffer.length) {
        const count = fs.readSync(fd, buffer, total, buffer.length - total, null);
        if (!count) break;
        total += count;
    }
    if (BigInt(total) !== size) throw RACE;
    return buffer.subarray(0, total);
}

function quote(bytes) {
    let out = '"';
    for (const byte of bytes) {
        if (byte < 0x20 || byte >= 0x7f || byte === 0x22 || byte === 0x5c) out += `\\${byte.toString(8).padStart(3, '0')}`;
        else out += String.fromCharCode(byte);
    }
    return `${out}"`;
}

// `fast-import` streams blobs as files are read, so it cannot go through `store.run` (buffered
// input). It uses the store's own exported configuration and environment and `store.verify()`.
function createSink(store, hooks) {
    const directory = store?.directory;
    if (typeof directory !== 'string' || !path.isAbsolute(directory)
        || ['init', 'verify', 'run'].some(name => typeof store[name] !== 'function')) throw fail('invalid_capture_store');
    try { store.init(); } catch { throw fail('capture_store_failed'); }
    const parent = path.dirname(directory);
    const env = storeGitEnvironment(path.join(parent, 'home'));
    const args = [...STORE_GIT_CONFIG, `--git-dir=${directory}`];
    try { store.verify(); } catch { throw fail('capture_store_failed'); }
    // `--done`: a stream that ends without the final `done` (a crash, a cut pipe) is an error and
    // moves no ref, even when it ends between two file lines of the commit.
    const child = childProcess.spawn('git', [...args, 'fast-import', '--quiet', '--force', '--done', '--date-format=raw'], {
        cwd: parent, env, stdio: ['pipe', 'ignore', 'pipe'] });
    let failure = null;
    let diagnostics = '';
    child.stderr.on('data', chunk => { if (diagnostics.length < 4096) diagnostics += chunk.toString('latin1'); });
    const finished = new Promise(resolve => {
        child.on('error', error => { failure ??= error; resolve(); });
        child.on('close', code => {
            if (code !== 0) failure ??= fail('capture_store_failed', { diagnostics: diagnostics.slice(0, 4096) });
            resolve();
        });
    });
    child.stdin.on('error', error => { failure ??= error; });
    // A fatal `fast-import` leaves `fast_import_crash_<pid>` in the store, which `store.verify()`
    // would then refuse as an unexpected entry. Remove exactly the report of this process.
    const removeCrashReport = () => {
        const report = path.join(directory, `fast_import_crash_${child.pid}`);
        try { if (fs.lstatSync(report).isFile()) fs.unlinkSync(report); } catch { /* none was written */ }
    };
    const storeFailure = () => (failure.code === 'capture_store_failed' ? failure : fail('capture_store_failed'));
    let marks = 0;
    const byOid = new Map();
    async function write(chunk) {
        if (failure) throw storeFailure();
        if (!child.stdin.write(chunk)) await once(child.stdin, 'drain');
    }
    return {
        directory,
        async blob(oid, data) {
            if (byOid.has(oid)) return byOid.get(oid);
            const mark = ++marks;
            await write(Buffer.concat([Buffer.from(`blob\nmark :${mark}\ndata ${data.length}\n`), data, Buffer.from('\n')]));
            byOid.set(oid, mark);
            return mark;
        },
        async commit(ref, files) {
            const message = 'capture\n';
            // `from <40 zeros>` starts a fresh root, so the ref never accumulates a history.
            const lines = [`commit ${ref}\ncommitter Ploinky <ploinky@localhost> 0 +0000\n`,
                `data ${message.length}\n${message}from ${'0'.repeat(40)}\ndeleteall\n`];
            for (const file of files) {
                lines.push(`M ${file.mode} ${file.mark ? `:${file.mark}` : file.oid} ${quote(file.path)}\n`);
            }
            lines.push('\ndone\n');
            const text = Buffer.from(lines.join(''), 'latin1');
            await write(hooks.tailStream ? hooks.tailStream(text) : text);
        },
        async close() {
            child.stdin.end();
            await finished;
            if (failure) { removeCrashReport(); throw storeFailure(); }
        },
        // Finish the stream without a commit, so the blobs are kept as unreferenced objects.
        async abort() {
            if (!failure) child.stdin.write('done\n');
            child.stdin.end();
            await finished;
            if (failure) removeCrashReport();
        },
        async verify(ref) {
            try { return store.run(['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]).toString('ascii').trim(); }
            catch { throw fail('capture_store_failed'); }
        }
    };
}

function pathFilter(paths) {
    if (paths === undefined || paths === null) return () => ({ visit: true, whole: true });
    if (!Array.isArray(paths)) throw fail('invalid_capture_paths');
    const wanted = paths.map(splitProjectionPath);
    const prefix = (a, b) => a.length <= b.length && a.every((part, i) => part.equals(b[i]));
    return parts => {
        if (wanted.some(item => prefix(item, parts))) return { visit: true, whole: true };
        return { visit: wanted.some(item => prefix(parts, item)), whole: false };
    };
}

/**
 * `captureContent(entry, options) -> {projectedTree, count, flags, entries}`
 *
 * entry: `{path, sparse?, excludes?, agentFolders?}` (registry entry shape).
 * options: `mode` (`'write'` default, or `'hash-only'`, which writes nothing and
 * spawns nothing), `store` (private store, required for `write`), `ref` (store
 * ref that keeps the written tree reachable), `paths` (capture only these
 * repository-relative paths), `cache` (see `createCaptureCache`), `projection`
 * (a prebuilt projection function), `maxFileBytes`, `clockNs` (test clock) and
 * `hooks.beforeOpen/afterOpen/afterRead` (test seams called with `{path, attempt, kind}`) and
 * `hooks.tailStream` (test seam: transforms the final commit stream, e.g. to truncate it).
 */
export async function captureContent(entry, options = {}) {
    requireFdRelativePaths();
    const mode = options.mode ?? 'write';
    if (!['write', 'hash-only'].includes(mode)) throw fail('invalid_capture_mode');
    if (!entry || typeof entry.path !== 'string' || !path.isAbsolute(entry.path)) throw fail('invalid_capture_entry');
    const ref = options.ref ?? 'refs/ploinky/capture';
    if (!/^refs\/ploinky\/[A-Za-z0-9._/-]+$/u.test(ref) || ref.includes('..')
        || ref.endsWith('/') || ref.endsWith('.lock')) throw fail('invalid_capture_ref');
    const project = options.projection ?? createProjection({
        sparse: entry.sparse ?? null,
        excludes: entry.excludes ?? [],
        agentFolders: options.agentFolders ?? entry.agentFolders ?? []
    });
    const filter = pathFilter(options.paths);
    const cache = options.cache ?? createCaptureCache();
    const hooks = options.hooks ?? {};
    const maxFileBytes = BigInt(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    const startNs = options.clockNs ? options.clockNs() : BigInt(Date.now()) * 1_000_000n;
    const sink = mode === 'write' ? createSink(options.store, hooks) : null;
    const stats = { files: 0, hashed: 0, cacheHits: 0, bytesHashed: 0 };
    const cacheUpdates = [];
    const opened = [];

    async function captureFile(dirFd, name, rel, first, attempt) {
        const location = fdPath(dirFd, name);
        hooks.beforeOpen?.({ path: rel, attempt, kind: 'file' });
        const fd = fs.openSync(location, FILE_FLAGS);
        try {
            const stat = fs.fstatSync(fd, { bigint: true });
            if (!stat.isFile() || !sameObject(stat, first)) throw RACE;
            hooks.afterOpen?.({ path: rel, attempt, kind: 'file' });
            const key = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':');
            const hit = cache.get(key);
            // A file changed within two seconds of this capture can change again inside the same
            // timestamp tick with an identical key: such a read is neither trusted nor remembered.
            const settled = stat.ctimeNs <= startNs - RECENT_CTIME_NS;
            const usable = settled && hit && (mode === 'hash-only' || hit.store === sink.directory);
            let oid;
            let data = null;
            if (usable) {
                oid = hit.oid;
            } else {
                if (stat.size > maxFileBytes) throw fail('file_too_large', { entryPath: rel });
                data = readExact(fd, stat.size);
                oid = hashBlob(data);
            }
            hooks.afterRead?.({ path: rel, attempt, kind: 'file' });
            if (!sameState(stat, fs.fstatSync(fd, { bigint: true }))
                || !sameState(stat, fs.lstatSync(location, { bigint: true }))) throw RACE;
            if (usable) stats.cacheHits++; else { stats.hashed++; stats.bytesHashed += data.length; }
            stats.files++;
            const result = {
                path: rel, mode: stat.mode & EXEC_BIT ? '100755' : '100644', oid, size: Number(stat.size),
                nlink: Number(stat.nlink), dev: String(stat.dev), ino: String(stat.ino),
                mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs)
            };
            const mark = sink && data ? await sink.blob(oid, data) : null;
            if (settled) cacheUpdates.push({ key, oid, hit });
            return { ...result, mark };
        } finally { fs.closeSync(fd); }
    }

    async function captureSymlink(dirFd, name, rel, first, attempt) {
        const location = fdPath(dirFd, name);
        hooks.beforeOpen?.({ path: rel, attempt, kind: 'symlink' });
        let target;
        try { target = fs.readlinkSync(location, { encoding: 'buffer' }); }
        catch (error) {
            // A regular file renamed over the symlink after the type check: not a symlink any more.
            if (error.code === 'EINVAL') throw RACE;
            throw error;
        }
        hooks.afterOpen?.({ path: rel, attempt, kind: 'symlink' });
        hooks.afterRead?.({ path: rel, attempt, kind: 'symlink' });
        const after = fs.lstatSync(location, { bigint: true });
        if (!after.isSymbolicLink() || !sameState(first, after)) throw RACE;
        const oid = hashBlob(target);
        stats.files++;
        const mark = sink ? await sink.blob(oid, target) : null;
        return { path: rel, mode: '120000', oid, size: target.length, nlink: Number(first.nlink), dev: String(first.dev),
            ino: String(first.ino), mtimeNs: String(first.mtimeNs), ctimeNs: String(first.ctimeNs), mark };
    }

    async function walkDirectory(dirFd, parts, depth) {
        if (depth > MAX_DEPTH) throw fail('capture_too_deep');
        const names = fs.readdirSync(Buffer.from(`/proc/self/fd/${dirFd}`), { encoding: 'buffer' }).sort(Buffer.compare);
        const collected = [];
        for (const name of names) {
            const childParts = [...parts, name];
            const rel = Buffer.concat(childParts.flatMap((part, i) => (i ? [Buffer.from('/'), part] : [part])));
            const scope = filter(childParts);
            if (!scope.visit) continue;
            for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                let stat;
                try { stat = fs.lstatSync(fdPath(dirFd, name), { bigint: true }); }
                catch (error) { if (error.code === 'ENOENT') break; throw error; }
                const type = entryType(stat);
                if (project(rel, type) === 'exclude') break;
                if (type === 'directory' ? false : !scope.whole) break;
                try {
                    if (type === 'file') collected.push(await captureFile(dirFd, name, rel, stat, attempt));
                    else if (type === 'symlink') collected.push(await captureSymlink(dirFd, name, rel, stat, attempt));
                    else collected.push(...await captureDirectory(dirFd, name, childParts, stat, depth));
                    break;
                } catch (error) {
                    if (!isRaceError(error)) throw error;
                    if (attempt === MAX_ATTEMPTS) throw fail('capture_unstable', { entryPath: rel });
                }
            }
        }
        return collected;
    }

    async function captureDirectory(dirFd, name, childParts, first, depth) {
        const fd = fs.openSync(fdPath(dirFd, name), DIR_FLAGS);
        try {
            if (!sameObject(fs.fstatSync(fd, { bigint: true }), first)) throw RACE;
            const found = await walkDirectory(fd, childParts, depth + 1);
            const after = fs.lstatSync(fdPath(dirFd, name), { bigint: true });
            if (!after.isDirectory() || !sameObject(after, first)) throw RACE;
            return found;
        } finally { fs.closeSync(fd); }
    }

    let entries;
    try {
        const rootFd = fs.openSync(entry.path, DIR_FLAGS);
        opened.push(rootFd);
        entries = await walkDirectory(rootFd, [], 0);
        entries.sort((a, b) => Buffer.compare(a.path, b.path));
        const projectedTree = computeTreeOid(entries);
        if (sink) {
            await sink.commit(ref, entries);
            await sink.close();
            if (await sink.verify(ref) !== projectedTree) throw fail('capture_tree_mismatch');
        }
        for (const update of cacheUpdates) {
            cache.set(update.key, { oid: update.oid,
                store: sink ? sink.directory : (update.hit?.oid === update.oid ? update.hit.store : null) });
        }
        const clean = entries.map(({ mark, ...item }) => item);
        return {
            projectedTree, tree: projectedTree, count: clean.length, entries: clean, stats, mode,
            flags: clean.filter(item => item.nlink > 1).map(item => ({ path: item.path, flag: 'nlink', nlink: item.nlink }))
        };
    } catch (error) {
        if (sink) await sink.abort().catch(() => {});
        throw error;
    } finally {
        for (const fd of opened) fs.closeSync(fd);
    }
}
