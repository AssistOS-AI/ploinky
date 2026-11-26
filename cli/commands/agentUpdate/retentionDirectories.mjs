import fs from 'node:fs';
import path from 'node:path';
import { assertPrivateDirectoryIfPresent, currentUid, readPrivateFile } from '../../../ploinky-box/privateStateFiles.mjs';

export const retentionOptions = {
    subject: 'agent update retention',
    stateError: (message, cause) => new Error(message, { cause }),
};

const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const useProc = process.platform === 'linux';

export function withUpdateDirectory(workspaceRoot, segments, run, { createLeaf = false } = {}) {
    const directories = ['.ploinky', 'data', 'agent-updates', ...segments];
    let current = workspaceRoot;
    const descriptors = [];
    try {
        if (useProc) {
            const root = fs.openSync(current, directoryFlags);
            descriptors.push(root);
            current = `/proc/self/fd/${root}`;
        }
        for (const [index, part] of directories.entries()) {
            const next = path.join(current, part);
            if (createLeaf && index === directories.length - 1) {
                try { fs.mkdirSync(next, { mode: 0o700 }); }
                catch (error) { if (error.code !== 'EEXIST') throw error; }
            }
            if (!useProc) {
                if (!assertPrivateDirectoryIfPresent(fs, next, retentionOptions)) return null;
                current = next;
                continue;
            }
            let fd;
            try { fd = fs.openSync(next, directoryFlags); }
            catch (error) { if (error.code === 'ENOENT') return null; throw error; }
            descriptors.push(fd);
            const stat = fs.fstatSync(fd);
            if (!owned(stat) || (stat.mode & 0o022)) throw new Error('Unsafe agent update retention directory');
            current = `/proc/self/fd/${fd}`;
        }
        return run(current);
    } finally {
        for (const fd of descriptors.reverse()) fs.closeSync(fd);
    }
}

function owned(stat) {
    const uid = currentUid();
    return uid === null || Number(stat.uid) === uid;
}

function exactPrivateFile(stat) {
    return stat.isFile() && owned(stat) && Number(stat.nlink) === 1 && (Number(stat.mode) & 0o077) === 0;
}

export function privateRecord(directory, name, limit) {
    const filename = path.join(directory, name);
    const before = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!before) return null;
    if (!exactPrivateFile(before)) throw new Error('Unsafe agent update retention file');
    const bytes = readPrivateFile(fs, filename, limit, retentionOptions.subject, retentionOptions);
    const after = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!bytes || !after || before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs) {
        throw new Error('Agent update retention file changed');
    }
    return { value: JSON.parse(bytes), mtime: before.mtimeMs, stat: before };
}

export function setPrivateFileTime(filename, mtime) {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const fd = fs.openSync(filename, flags);
    try {
        if (!exactPrivateFile(fs.fstatSync(fd))) throw new Error('Unsafe agent update timestamp file');
        fs.futimesSync(fd, mtime / 1000, mtime / 1000);
    } finally { fs.closeSync(fd); }
}

export function removeRetiredDirectory(parent, name, { allowed, verifyLeaf, depth = 0, dryRun = false } = {}) {
    // Preflight before unlinking anything. Files left by an unknown writer, a
    // mount, a link or a foreign owner may still need operator attention.
    const statOptions = { bigint: true };
    const device = fs.statSync(parent, statOptions).dev;
    const mount = useProc ? mountId(parent) : null;
    const target = path.join(parent, name);
    if (!fs.lstatSync(target, { throwIfNoEntry: false })) return;
    function scan(directory, level) {
        const children = fs.readdirSync(directory).map(name => {
            const child = path.join(directory, name);
            const stat = fs.lstatSync(child, statOptions);
            if (stat.dev !== device || (allowed && !allowed(name, stat, level))) {
                throw new Error('Unexpected retired agent update entry');
            }
            if (level < depth && stat.isDirectory()) {
                return { name, stat, children: openDirectory(child, opened => scan(opened, level + 1), stat, mount) };
            }
            const leaf = verifyLeaf?.(directory, name, stat, level);
            if (leaf === false || (leaf === undefined && !exactPrivateFile(stat))) {
                throw new Error('Unsafe retired agent update entry');
            }
            return { name, stat, staged: leaf === true };
        });
        // A subsequent pass may need the journal after an interrupted cleanup.
        return children.sort((left, right) => Number(Boolean(right.staged)) - Number(Boolean(left.staged)));
    }
    const expected = fs.lstatSync(target, statOptions);
    const children = openDirectory(target, opened => scan(opened, 0), expected, mount);
    if (dryRun) return;
    function remove(filename, stat, children) {
        const current = fs.lstatSync(filename, statOptions);
        if (!sameStat(stat, current) || (!children && (current.nlink !== stat.nlink || current.ctimeNs !== stat.ctimeNs
            || current.birthtimeNs !== stat.birthtimeNs))) {
            throw new Error('Retired agent update entry changed');
        }
        if (!children) {
            fs.unlinkSync(filename);
            return;
        }
        openDirectory(filename, directory => {
            for (const child of children) remove(path.join(directory, child.name), child.stat, child.children);
        }, stat, mount);
        if (!sameStat(stat, fs.lstatSync(filename, statOptions))) throw new Error('Retired agent update directory changed');
        fs.rmdirSync(filename);
    }
    remove(target, expected, children);
}

function mountId(descriptorPath) {
    const fd = path.basename(descriptorPath);
    const info = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
    if (!id) throw new Error('Cannot inspect agent update mount');
    return id;
}

export function sameStat(left, right) {
    return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode && left.uid === right.uid;
}

function openDirectory(filename, run, expected, mount) {
    const fd = fs.openSync(filename, directoryFlags);
    try {
        const stat = fs.fstatSync(fd, { bigint: true });
        const location = useProc ? `/proc/self/fd/${fd}` : filename;
        if (!stat.isDirectory() || !owned(stat) || (Number(stat.mode) & 0o022) || !sameStat(expected, stat)
            || (useProc && mountId(location) !== mount)) throw new Error('Unsafe retired agent update directory');
        return run(location);
    } finally { fs.closeSync(fd); }
}
