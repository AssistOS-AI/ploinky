import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { parsePackedRefs } from '../editableRepos/gitData.mjs';

const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const maxRefs = 100_000;
const maxPackedBytes = 16 * 1024 * 1024;
const validName = /^[A-Za-z0-9_+.-]+$/u;

function readFile(directory, name, limit) {
    const fd = fs.openSync(`/proc/self/fd/${directory}/${name}`, fileFlags);
    try {
        if (!fs.fstatSync(fd).isFile()) throw new Error('Invalid source ref file');
        const result = Buffer.alloc(limit + 1);
        let count = 0;
        while (count < result.length) {
            const read = fs.readSync(fd, result, count, result.length - count, null);
            if (!read) return result.subarray(0, count);
            count += read;
        }
        throw new Error('Source ref file exceeds its size limit');
    } finally {
        fs.closeSync(fd);
    }
}

function addLooseRefs(directory, prefix, refs, depth = 0) {
    if (depth > 32) throw new Error('Source ref path exceeds its depth limit');
    for (const item of fs.readdirSync(`/proc/self/fd/${directory}`, { withFileTypes: true })) {
        if (!validName.test(item.name) || item.name.startsWith('.') || item.name.endsWith('.lock')) {
            throw new Error('Invalid or changing source ref');
        }
        const ref = `${prefix}/${item.name}`;
        if (item.isDirectory()) {
            const fd = fs.openSync(`/proc/self/fd/${directory}/${item.name}`, directoryFlags);
            try { addLooseRefs(fd, ref, refs, depth + 1); }
            finally { fs.closeSync(fd); }
            continue;
        }
        const value = readFile(directory, item.name, 1024).toString('latin1').trimEnd();
        if (!/^(?:[0-9a-f]{40}|ref: refs\/[A-Za-z0-9_+./-]+)$/u.test(value)) {
            throw new Error('Invalid source ref');
        }
        refs.set(ref, value);
        if (refs.size > maxRefs) throw new Error('Source ref count exceeds its limit');
    }
}

export function readSourceRefs(checkout) {
    const root = fs.openSync(checkout, directoryFlags);
    let git;
    let loose;
    try {
        git = fs.openSync(`/proc/self/fd/${root}/.git`, directoryFlags);
        let refs;
        try { refs = parsePackedRefs(readFile(git, 'packed-refs', maxPackedBytes)); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            refs = new Map();
        }
        if (refs.size > maxRefs) throw new Error('Source ref count exceeds its limit');
        loose = fs.openSync(`/proc/self/fd/${git}/refs`, directoryFlags);
        addLooseRefs(loose, 'refs', refs);
        return createHash('sha256').update(JSON.stringify([...refs].sort())).digest('hex');
    } finally {
        if (loose !== undefined) fs.closeSync(loose);
        if (git !== undefined) fs.closeSync(git);
        fs.closeSync(root);
    }
}
