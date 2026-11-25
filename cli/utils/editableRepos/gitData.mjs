import { createHash } from 'node:crypto';
import fs from 'node:fs';

function uninspectable() {
    const error = new Error('metadata-uninspectable');
    error.code = 'metadata-uninspectable';
    return error;
}

function validRef(ref) {
    return /^refs\/heads\/[A-Za-z0-9_./-]+$/u.test(ref) && !ref.includes('..')
        && !ref.includes('//') && !ref.endsWith('/') && !ref.endsWith('.')
        && !ref.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'));
}

export function parseHead(data) {
    const text = Buffer.from(data).toString('latin1');
    const symbolic = /^ref: (refs\/heads\/[^\n]+)\n?$/u.exec(text);
    if (symbolic && validRef(symbolic[1])) return { symbolicRef: symbolic[1], commit: null };
    const detached = /^([0-9a-f]{40})\n?$/u.exec(text);
    if (detached) return { symbolicRef: null, commit: detached[1] };
    throw uninspectable();
}

// Every final-component open is non-blocking: a robot that replaces a metadata file with a FIFO
// must get `metadata-uninspectable` (the `isFile()` check after the open), never a blocked caller.
const FILE_OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

// A directory descriptor pins each component; never resolve a checkout's
// metadata through a symlink. Refuse platforms without the fd-relative path.
export function readCheckoutHead(directory) {
    if (process.platform !== 'linux' || !fs.existsSync('/proc/self/fd')) throw uninspectable();
    const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
    let rootFd;
    let gitFd;
    let headFd;
    try {
        rootFd = fs.openSync(directory, flags);
        gitFd = fs.openSync(`/proc/self/fd/${rootFd}/.git`, flags);
        headFd = fs.openSync(`/proc/self/fd/${gitFd}/HEAD`, FILE_OPEN_FLAGS);
        const stat = fs.fstatSync(headFd);
        if (!stat.isFile() || stat.size > 1024) throw uninspectable();
        return parseHead(readBounded(headFd, 1024));
    } catch { throw uninspectable(); }
    finally {
        if (headFd !== undefined) fs.closeSync(headFd);
        if (gitFd !== undefined) fs.closeSync(gitFd);
        if (rootFd !== undefined) fs.closeSync(rootFd);
    }
}

function readBounded(fd, limit) {
    const chunks = [];
    let total = 0;
    while (true) {
        const buffer = Buffer.allocUnsafe(Math.min(65536, limit + 1 - total));
        const count = fs.readSync(fd, buffer, 0, buffer.length, null);
        if (!count) return Buffer.concat(chunks, total);
        total += count;
        if (total > limit) throw uninspectable();
        chunks.push(buffer.subarray(0, count));
    }
}

function readRelative(dirFd, name, { optional = false, limit = 128 * 1024 * 1024 } = {}) {
    const parts = name.split('/');
    const opened = [];
    let current = dirFd;
    try {
        for (let index = 0; index < parts.length; index++) {
            const flags = index < parts.length - 1
                ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY
                : FILE_OPEN_FLAGS;
            current = fs.openSync(`/proc/self/fd/${current}/${parts[index]}`, flags);
            opened.push(current);
        }
        const stat = fs.fstatSync(current);
        if (!stat.isFile() || stat.size > limit) throw uninspectable();
        return readBounded(current, limit);
    } catch (error) {
        if (optional && error.code === 'ENOENT') return null;
        throw uninspectable();
    } finally {
        for (const fd of opened.reverse()) fs.closeSync(fd);
    }
}

// True when `name` exists directly under `.git` as anything (no-follow); any
// error other than ENOENT counts as present, so the reader fails closed.
function existsRelative(dirFd, name) {
    try { fs.closeSync(fs.openSync(`/proc/self/fd/${dirFd}/${name}`, FILE_OPEN_FLAGS)); }
    catch (error) { return error.code !== 'ENOENT'; }
    return true;
}

export function readCheckoutMetadata(directory) {
    if (process.platform !== 'linux' || !fs.existsSync('/proc/self/fd')) throw uninspectable();
    const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
    let rootFd;
    let gitFd;
    try {
        rootFd = fs.openSync(directory, flags);
        gitFd = fs.openSync(`/proc/self/fd/${rootFd}/.git`, flags);
        // Linked worktrees (`commondir`), alternate object stores and the reftable
        // ref backend keep their data outside what these parsers read.
        if (readRelative(gitFd, 'commondir', { optional: true }) !== null
            || readRelative(gitFd, 'objects/info/alternates', { optional: true }) !== null
            || existsRelative(gitFd, 'reftable')) throw uninspectable();
        const head = parseHead(readRelative(gitFd, 'HEAD', { limit: 1024 }));
        const origin = parseOriginConfig(readRelative(gitFd, 'config', { limit: 1024 * 1024 }));
        const index = parseIndex(readRelative(gitFd, 'index'));
        let commit = head.commit;
        if (head.symbolicRef) {
            const loose = readRelative(gitFd, head.symbolicRef, { optional: true, limit: 1024 });
            if (loose) {
                const match = /^([0-9a-f]{40})\n?$/u.exec(loose.toString('latin1'));
                if (!match) throw uninspectable();
                commit = match[1];
            } else {
                const packed = readRelative(gitFd, 'packed-refs', { optional: true });
                commit = packed ? parsePackedRefs(packed).get(head.symbolicRef) || null : null;
            }
        }
        return { ...head, commit, origin, index };
    } catch { throw uninspectable(); }
    finally {
        if (gitFd !== undefined) fs.closeSync(gitFd);
        if (rootFd !== undefined) fs.closeSync(rootFd);
    }
}

export function parsePackedRefs(data) {
    const result = new Map();
    const text = Buffer.from(data).toString('latin1');
    if (text && !text.endsWith('\n')) throw uninspectable();
    for (const line of text.split('\n')) {
        if (!line || line.startsWith('#')) continue;
        if (/^\^[0-9a-f]{40}$/u.test(line)) continue;
        const match = /^([0-9a-f]{40}) (refs\/[^\s]+)$/u.exec(line);
        if (!match || result.has(match[2])) throw uninspectable();
        result.set(match[2], match[1]);
    }
    return result;
}

// This reader deliberately accepts a strict subset of Git config. Unknown
// syntax is refused; it is never handed back to Git for interpretation.
export function parseOriginConfig(data) {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { throw uninspectable(); }
    let section = '';
    let subsection = null;
    let origin = null;
    for (const raw of text.split(/\r?\n/u)) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) continue;
        if (line.startsWith('[')) {
            const match = /^\[([A-Za-z][A-Za-z0-9-]*)(?:\s+"([^"\\]*)")?\]$/u.exec(line);
            if (!match) throw uninspectable();
            section = match[1].toLowerCase();
            subsection = match[2] ?? null;
            if (section === 'include' || section === 'includeif' || section === 'extensions') throw uninspectable();
            continue;
        }
        const match = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*?)\s*$/u.exec(line);
        if (!section || !match || /[\\"#;]/u.test(match[2])) throw uninspectable();
        if (section === 'remote' && subsection === 'origin' && match[1].toLowerCase() === 'url') {
            if (origin !== null || !match[2]) throw uninspectable();
            origin = match[2];
        }
        if (section === 'core' && match[1].toLowerCase() === 'repositoryformatversion'
            && match[2] !== '0') throw uninspectable();
    }
    return origin;
}

const INDEX_MODES = new Set([0o100644, 0o100755, 0o120000, 0o160000]);

// Index names remain Buffers, including names that are not valid UTF-8.
export function parseIndex(data) {
    const bytes = Buffer.from(data);
    if (bytes.length < 32 || bytes.toString('ascii', 0, 4) !== 'DIRC') throw uninspectable();
    const version = bytes.readUInt32BE(4);
    if (version !== 2 && version !== 3) throw uninspectable();
    const bodyEnd = bytes.length - 20;
    if (!createHash('sha1').update(bytes.subarray(0, bodyEnd)).digest().equals(bytes.subarray(bodyEnd))) throw uninspectable();
    const count = bytes.readUInt32BE(8);
    if (count > Math.floor((bodyEnd - 12) / 64)) throw uninspectable();
    let offset = 12;
    const entries = [];
    for (let i = 0; i < count; i++) {
        const start = offset;
        if (offset + 62 > bodyEnd) throw uninspectable();
        const mode = bytes.readUInt32BE(offset + 24);
        const oid = bytes.subarray(offset + 40, offset + 60).toString('hex');
        const flags = bytes.readUInt16BE(offset + 60);
        offset += 62;
        let extendedFlags = 0;
        if (flags & 0x4000) {
            if (version !== 3 || offset + 2 > bodyEnd) throw uninspectable();
            extendedFlags = bytes.readUInt16BE(offset);
            if (extendedFlags & ~0x6000) throw uninspectable();
            offset += 2;
        }
        const end = bytes.indexOf(0, offset);
        if (end < offset || end >= bodyEnd) throw uninspectable();
        const name = Buffer.from(bytes.subarray(offset, end));
        const length = flags & 0x0fff;
        if (!name.length || (length !== 0x0fff && length !== name.length)
            || name[0] === 47 || name.at(-1) === 47 || name.includes(Buffer.from('//'))
            || name.toString('binary').split('/').some(part => part === '.' || part === '..')) throw uninspectable();
        if (!INDEX_MODES.has(mode)) throw uninspectable();
        const previous = entries.at(-1);
        const order = previous ? Buffer.compare(previous.name, name) : -1;
        if (order > 0 || (order === 0 && previous.stage >= ((flags >> 12) & 3))) throw uninspectable();
        offset = start + Math.ceil((end + 1 - start) / 8) * 8;
        if (offset > bodyEnd || bytes.subarray(end, offset).some(byte => byte !== 0)) throw uninspectable();
        entries.push({ name, oid, mode, stage: (flags >> 12) & 3, assumeValid: Boolean(flags & 0x8000),
            extendedFlags, skipWorktree: Boolean(extendedFlags & 0x4000), intentToAdd: Boolean(extendedFlags & 0x2000) });
    }
    while (offset < bodyEnd) {
        if (offset + 8 > bodyEnd) throw uninspectable();
        const signature = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32BE(offset + 4);
        offset += 8;
        if (size > bodyEnd - offset || signature === 'link' || signature === 'sdir'
            || !/^[A-Z][A-Za-z0-9]{3}$/u.test(signature)) throw uninspectable();
        offset += size;
    }
    return { version, entries, checksum: bytes.subarray(bodyEnd).toString('hex') };
}
