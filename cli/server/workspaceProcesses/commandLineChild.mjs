import crypto from 'node:crypto';
import fs from 'node:fs';

import { ANSWER_CAP, encodeAnswer, encodeMark } from './commandLineFrames.mjs';

// The command-line reader process. /proc/<pid>/cmdline reads the target's own memory, which a hostile process can back with
// something that never answers. A thread blocked in such a read keeps its whole process from exiting, so the reads are done by
// a child process the Router never waits for. It reads a batch of command lines with synchronous calls into ONE reused buffer
// (the limit plus one byte, to tell a line over the limit) and answers the whole batch at once. A request is for a digest (32
// bytes whatever the size) or for the bytes; the bytes of one answer never pass ANSWER_CAP, and a line longer than the cap the
// request names is not copied at all. Before each file it writes a few bytes naming the index it is about to read, and a last
// mark when the reading is done, so that a stall names its culprit and a slow transfer never does.

const [root, limitText] = process.argv.slice(2);
const limit = Number(limitText);
const scratch = Buffer.allocUnsafe(limit + 1);
const GONE = new Set(['ENOENT', 'ESRCH', 'ENOTDIR']);

function writeAll(buffer) {
    let written = 0;
    while (written < buffer.length) {
        try {
            written += fs.writeSync(1, buffer, written);
        } catch (error) {
            if (error.code === 'EAGAIN') continue;
            process.exit(0); // the reader is gone
        }
    }
}

function readOne(pid) {
    let fd;
    try {
        fd = fs.openSync(`${root}/${pid}/cmdline`, 'r');
    } catch (error) {
        return { status: GONE.has(error.code) ? 'gone' : 'unreadable', code: String(error.code || 'EIO') };
    }
    try {
        let used = 0;
        while (used < scratch.length) {
            const count = fs.readSync(fd, scratch, used, scratch.length - used, null);
            if (!count) break;
            used += count;
        }
        return { status: 'ok', used };
    } catch (error) {
        return { status: GONE.has(error.code) ? 'gone' : 'unreadable', code: String(error.code || 'EIO') };
    } finally {
        try { fs.closeSync(fd); } catch { /* nothing left to close */ }
    }
}

function runBatch(batchId, requests) {
    const results = new Array(requests.length);
    const markBuffer = Buffer.allocUnsafe(13);
    let capacity = Math.min(ANSWER_CAP, Math.max(1024, requests.length * 256));
    let out = Buffer.allocUnsafe(capacity);
    let total = 0;
    for (let index = 0; index < requests.length; index += 1) {
        const { pid, mode, cap } = requests[index];
        writeAll(encodeMark(batchId, index, markBuffer));
        const read = readOne(pid);
        if (read.status !== 'ok') { results[index] = read; continue; }
        const overLimit = read.used > limit;
        const length = overLimit ? limit : read.used;
        if (mode === 'd') {
            results[index] = { status: 'digest', digest: crypto.createHash('sha256').update(scratch.subarray(0, length)).digest('hex'), length, overLimit };
        } else if (length > cap) {
            results[index] = { status: 'big', length };
        } else if (total + length > ANSWER_CAP) {
            results[index] = { status: 'later' };
        } else {
            if (total + length > capacity) {
                capacity = Math.min(ANSWER_CAP, Math.max(capacity * 2, total + length));
                const grown = Buffer.allocUnsafe(capacity);
                out.copy(grown, 0, 0, total);
                out = grown;
            }
            scratch.copy(out, total, 0, length);
            results[index] = { status: 'ok', offset: total, length, overLimit };
            total += length;
        }
    }
    writeAll(encodeMark(batchId, requests.length, markBuffer));
    writeAll(encodeAnswer(batchId, results, out, total));
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
    pending += chunk;
    for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        const [id, ...words] = line.split(' ');
        const batchId = Number(id);
        if (!Number.isInteger(batchId)) continue;
        runBatch(batchId, words.map((word) => {
            const [pid, mode, cap] = word.split(':');
            return { pid: Number(pid), mode, cap: cap === undefined ? limit : Number(cap) };
        }));
    }
});
process.stdin.on('end', () => process.exit(0));
