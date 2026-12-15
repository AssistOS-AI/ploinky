import { createHash } from 'node:crypto';
import nodeFsSync from 'node:fs';
import nodeFs from 'node:fs/promises';

// Every read of the process table goes through this module, so a test can record exactly which files the sampler touched.
// The file system is injected: the default reads the real root, tests give a fake tree.
//
// The status line, the links, the user id files and the directory listing are read with the synchronous calls. They are
// answered by the kernel from its own tables without taking any lock on the target's memory, so a process cannot stall them
// however it is built, and one synchronous read costs a fraction of the thread-pool hand-offs of an asynchronous one. The
// command line is different: it reads the target's own memory, which a hostile process can back with something that never
// answers, so it is the one read that stays asynchronous (and is limited elsewhere).

const GONE_CODES = new Set(['ENOENT', 'ESRCH', 'ENOTDIR']);

// Status-line descriptors held open between polls (see `readStat`): never more than this many, and never more than an
// eighth of the soft limit on open files, so that the Router keeps what it needs for its own sockets whatever the
// process table holds.
export const MAX_HELD_STAT_FILES = 2048;

export const defaultProcFs = Object.freeze({
    readFileSync: (filePath) => nodeFsSync.readFileSync(filePath, 'utf8'),
    // Reads a small file into the caller's buffer and returns how many bytes it held: open, read, close, and no allocation.
    readInto(filePath, buffer) {
        const fd = nodeFsSync.openSync(filePath, 'r');
        try {
            return nodeFsSync.readSync(fd, buffer, 0, buffer.length, null);
        } finally {
            nodeFsSync.closeSync(fd);
        }
    },
    // A status line is read again through a descriptor that stays open: always from offset 0, so each read gives the
    // whole current line. After the process is reaped the kernel answers such a read with ESRCH, and a new process with
    // the same pid number is never reached through it (the descriptor pins the old one).
    openFile: (filePath) => nodeFsSync.openSync(filePath, 'r'),
    readFileAt: (fd, buffer) => nodeFsSync.readSync(fd, buffer, 0, buffer.length, 0),
    closeFile(fd) {
        try { nodeFsSync.closeSync(fd); } catch { /* already closed */ }
    },
    // The soft limit on open files of this process, or 0 when it cannot be read.
    openFilesLimit() {
        try {
            const match = /^Max open files\s+(\d+)/m.exec(nodeFsSync.readFileSync('/proc/self/limits', 'utf8'));
            return match ? Number(match[1]) : 0;
        } catch {
            return 0;
        }
    },
    readlinkSync: (filePath) => nodeFsSync.readlinkSync(filePath),
    readdirSync: (filePath) => nodeFsSync.readdirSync(filePath),
    statSync: (filePath) => nodeFsSync.statSync(filePath),
    // Asynchronous, for callers that have no thread of their own (the sampler reads command lines on one). It never allocates
    // the limit: the buffer starts small and doubles only as far as the file goes.
    async readPrefix(filePath, maxBytes) {
        const handle = await nodeFs.open(filePath, 'r');
        try {
            let buffer = Buffer.allocUnsafe(Math.min(maxBytes, 4096));
            let used = 0;
            while (used < maxBytes) {
                if (used === buffer.length) {
                    const grown = Buffer.allocUnsafe(Math.min(maxBytes, buffer.length * 2));
                    buffer.copy(grown, 0, 0, used);
                    buffer = grown;
                }
                const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
                if (!bytesRead) break;
                used += bytesRead;
            }
            return buffer.subarray(0, used);
        } finally {
            await handle.close();
        }
    },
});

// Parses one `/proc/<pid>/stat` line. The command name may hold spaces and parentheses, so the fields are
// counted from the last closing parenthesis. The start-of-stack value stays a string: it can exceed 2^53.
export function parseStatLine(text) {
    const source = String(text);
    const open = source.indexOf('(');
    const close = source.lastIndexOf(')');
    if (open < 1 || close < open) return null;
    const pid = Number(source.slice(0, open).trim());
    if (!Number.isSafeInteger(pid)) return null;
    let index = close + 2;
    const len = source.length;
    let fieldNum = 3;
    let state = '';
    let ppid = NaN;
    let utime = NaN;
    let stime = NaN;
    let start = NaN;
    let rssPages = NaN;
    let startStack = '';
    while (index < len && fieldNum <= 28) {
        while (index < len && source.charCodeAt(index) === 32) index += 1;
        if (index >= len) break;
        const startPos = index;
        while (index < len && source.charCodeAt(index) > 32) index += 1;
        if (startPos === index) break;
        if (fieldNum === 3) state = source.slice(startPos, index);
        else if (fieldNum === 4) ppid = Number(source.slice(startPos, index));
        else if (fieldNum === 14) utime = Number(source.slice(startPos, index));
        else if (fieldNum === 15) stime = Number(source.slice(startPos, index));
        else if (fieldNum === 22) start = Number(source.slice(startPos, index));
        else if (fieldNum === 24) rssPages = Number(source.slice(startPos, index));
        else if (fieldNum === 28) startStack = source.slice(startPos, index);
        fieldNum += 1;
    }
    if (fieldNum <= 28 || ![ppid, utime, stime, start, rssPages].every(Number.isSafeInteger) || !/^\d+$/.test(startStack)) return null;
    return {
        pid,
        comm: source.slice(open + 1, close),
        state,
        ppid,
        utime,
        stime,
        start,
        rssPages,
        startStack,
    };
}

// Parses `NSpid:` from `/proc/<pid>/status`. Returns an array of positive integer PID strings only
// when there is strictly one valid `NSpid:` line with at least one entry, otherwise null.
export function parseNsPid(statusText) {
    const matches = String(statusText || '').match(/^NSpid:[ \t]*.*$/gm);
    if (!matches || matches.length !== 1) return null;
    const body = matches[0].slice(6).trim();
    if (!body) return null;
    const tokens = body.split(/[ \t]+/);
    for (const token of tokens) {
        if (!/^[1-9]\d*$/.test(token) || !Number.isSafeInteger(Number(token))) return null;
    }
    return tokens;
}

// Translates a user id seen from the reader's namespace into the id inside the process's own user namespace, or null.
export function translateUid(value, mapText) {
    if (!Number.isSafeInteger(value)) return null;
    for (const line of String(mapText || '').split('\n')) {
        const parts = line.trim().split(/\s+/).map(Number);
        if (parts.length !== 3 || !parts.every(Number.isSafeInteger)) continue;
        const [inside, outside, count] = parts;
        if (value >= outside && value < outside + count) return inside + (value - outside);
    }
    return null;
}

function isGone(error) {
    return Boolean(error) && GONE_CODES.has(error.code);
}

export function createProcfs({ root = '/proc', fs = defaultProcFs, onRead = () => {} } = {}) {
    const at = (pid, name) => `${root}/${pid}/${name}`;
    // The last status line of each process (its bytes) and what it parsed to: a line that did not change gives the same object
    // back, and a string is made only when the bytes differ. One buffer serves every read.
    const statMemo = new Map();
    const listedPids = new Set();
    const scratch = Buffer.allocUnsafe(4096);
    function isPidDir(name) {
        const len = name.length;
        if (!len) return false;
        const first = name.charCodeAt(0);
        if (first < 49 || first > 57) return false;
        for (let i = 1; i < len; i += 1) {
            const ch = name.charCodeAt(i);
            if (ch < 48 || ch > 57) return false;
        }
        return true;
    }
    // The status line of a process is read through a descriptor that is opened once and kept, instead of open, read and
    // close at every poll. At most `heldLimit` are kept; past it, or when one cannot be opened, the line is read the
    // old way. A descriptor that fails in any way is closed and the line is read by path again at once, which says
    // whether the process is gone.
    const statFiles = new Map();
    let heldLimit = null;
    function heldLimitOf() {
        if (heldLimit === null) {
            const canHold = [fs.openFile, fs.readFileAt, fs.closeFile].every((method) => typeof method === 'function');
            heldLimit = canHold ? Math.min(MAX_HELD_STAT_FILES, Math.floor(Number(fs.openFilesLimit?.() || 0) / 8)) : 0;
        }
        return heldLimit;
    }
    function dropStatFile(pid) {
        const held = statFiles.get(pid);
        if (held === undefined) return;
        statFiles.delete(pid);
        fs.closeFile(held);
    }
    function readStatInto(pid) {
        const held = statFiles.get(pid);
        if (held !== undefined) {
            try {
                const used = fs.readFileAt(held, scratch);
                if (used > 0) return used;
            } catch { /* gone, or a failed descriptor: dropped below, and the path says which */ }
            dropStatFile(pid);
        }
        const path = at(pid, 'stat');
        if (statFiles.size >= heldLimitOf()) return fs.readInto(path, scratch);
        let fd;
        try {
            fd = fs.openFile(path);
        } catch (error) {
            if (isGone(error)) throw error;
            return fs.readInto(path, scratch);
        }
        try {
            const used = fs.readFileAt(fd, scratch);
            statFiles.set(pid, fd);
            return used;
        } catch (error) {
            fs.closeFile(fd);
            throw error;
        }
    }
    // A process that disappeared answers null. Any other failure (a permission error, for example) is thrown to the caller.
    function guardedSync(kind, pid, action) {
        onRead(kind, pid);
        try {
            return action();
        } catch (error) {
            if (isGone(error)) return null;
            throw error;
        }
    }
    return {
        root,
        readBootInfo() {
            try {
                onRead('boot', 0);
                const bootId = String(fs.readFileSync(`${root}/sys/kernel/random/boot_id`)).trim();
                const uptime = Number(String(fs.readFileSync(`${root}/uptime`)).trim().split(/\s+/)[0]);
                if (!bootId || !Number.isFinite(uptime) || uptime < 0) return null;
                return { bootId: createHash('sha256').update(bootId).digest('hex'), sampledBootMs: Math.floor(uptime * 1000) };
            } catch { return null; }
        },
        clearCache() {
            statMemo.clear();
            for (const pid of statFiles.keys()) dropStatFile(pid);
        },
        listPids() {
            onRead('list', 0);
            const pids = [];
            listedPids.clear();
            for (const name of fs.readdirSync(root)) {
                if (!isPidDir(name)) continue;
                const pid = Number(name);
                pids.push(pid);
                listedPids.add(pid);
            }
            for (const pid of statMemo.keys()) if (!listedPids.has(pid)) statMemo.delete(pid);
            for (const pid of statFiles.keys()) if (!listedPids.has(pid)) dropStatFile(pid);
            return pids;
        },
        readStat: (pid) => guardedSync('stat', pid, () => {
            const used = readStatInto(pid);
            // A line that fills the buffer may be cut: it is read again whole, the slow way.
            if (used >= scratch.length) {
                const stat = parseStatLine(String(fs.readFileSync(at(pid, 'stat'))));
                statMemo.delete(pid);
                return stat;
            }
            const known = statMemo.get(pid);
            if (known && known.length === used && known.bytes.compare(scratch, 0, used, 0, used) === 0) return known.stat;
            const stat = parseStatLine(scratch.toString('utf8', 0, used));
            if (stat) {
                if (known && used <= known.bytes.length) {
                    scratch.copy(known.bytes, 0, 0, used);
                    known.length = used;
                    known.stat = stat;
                } else {
                    statMemo.set(pid, { bytes: Buffer.from(scratch.subarray(0, used)), length: used, stat });
                }
            }
            return stat;
        }),
        readStatFresh: (pid) => guardedSync('stat', pid, () => {
            const path = at(pid, 'stat');
            const used = fs.readInto(path, scratch);
            if (used >= scratch.length) return parseStatLine(String(fs.readFileSync(path)));
            return parseStatLine(scratch.toString('utf8', 0, used));
        }),
        readStatusNsPid: (pid) => guardedSync('status', pid, () => parseNsPid(String(fs.readFileSync(at(pid, 'status'))))),
        readNamespace: (pid) => guardedSync('ns', pid, () => fs.readlinkSync(at(pid, 'ns/pid'))),
        readExeLink: (pid) => guardedSync('exe', pid, () => fs.readlinkSync(at(pid, 'exe'))),
        // The one asynchronous read: it reads the target's memory.
        async readCmdline(pid, maxBytes) {
            onRead('cmdline', pid);
            try {
                const bytes = await fs.readPrefix(at(pid, 'cmdline'), maxBytes + 1);
                const overLimit = bytes.length > maxBytes;
                return { bytes: overLimit ? bytes.subarray(0, maxBytes) : bytes, overLimit };
            } catch (error) {
                if (isGone(error)) return null;
                throw error;
            }
        },
        // The digest of the command line only (32 bytes whatever its size), for the periodic check.
        async readCmdlineDigest(pid, maxBytes) {
            onRead('cmdline', pid);
            try {
                const bytes = await fs.readPrefix(at(pid, 'cmdline'), maxBytes + 1);
                const overLimit = bytes.length > maxBytes;
                return { digest: createHash('sha256').update(overLimit ? bytes.subarray(0, maxBytes) : bytes).digest('hex'), overLimit };
            } catch (error) {
                if (isGone(error)) return null;
                throw error;
            }
        },
        // Who owns the directory of the process: it changes when the process changes its user id, and one status call tells, so the
        // user id itself is read again only then.
        readOwnerId: (pid) => guardedSync('owner', pid, () => fs.statSync(`${root}/${pid}`).uid),
        // The user id inside the process's own namespace. The reader's own view of the id says nothing about the agent, so
        // an id that cannot be translated is reported as null, never as the reader-side number.
        readUid: (pid) => guardedSync('uid', pid, () => {
            const status = String(fs.readFileSync(at(pid, 'status')));
            const match = /^Uid:\s+(\d+)/m.exec(status);
            if (!match) return null;
            const mapText = String(fs.readFileSync(at(pid, 'uid_map')));
            return translateUid(Number(match[1]), mapText);
        }),
    };
}
