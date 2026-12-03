// Line-level helpers for agent output: masking, engine record parsing, stream
// merge, pipe collection, bounding, and the asynchronous file tail reader.
//
// They hold no request state; workspaceAgentLogs.js owns proofs, slots and the
// deadline, and re-exports these for its callers.

import fsDefault from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

import { NON_FATAL_DIAGNOSTIC, RECORD_PREFIX } from '../../ploinky-box/lifecycle/container-logs.mjs';
import { MAX_LAST_OUTPUT_BYTES, READ_CHUNK_BYTES } from '../commands/logUtils.js';
import { sanitizeDiagnosticText } from '../utils/diagnosticText.js';

export const AGENT_LOG_LINE_LIMIT = 16384;
// Masking runs on a slightly longer slice than it returns, so a token that
// straddles the cut is still whole when the patterns see it.
export const AGENT_LOG_MASK_INPUT_LIMIT = AGENT_LOG_LINE_LIMIT + 4096;
// Cumulative masking time per read, and the longest synchronous masking slice
// before the event loop gets a turn.
export const AGENT_LOG_MASK_BUDGET_MS = 500;
export const AGENT_LOG_MASK_SLICE_MS = 8;

// Terminated ESC-introduced strings (OSC, DCS, SOS, PM, APC). Node's stripper
// only removes an OSC whose payload has no spaces, so a window title would
// survive as text. A match can start only at ESC and its payload stops at the
// next ESC, so the scan stays linear. Single-character C1 introducers are left
// to the later passes: allowing them as starts made a line of unterminated
// introducers rescan to its end from every position.
const ESCAPE_STRING = /\u001b[\]PX^_][^\u0007\u001b\u009c]*(?:\u0007|\u009c|\u001b\\)/g;
// Podman's own prefix (RECORD_PREFIX) has a fixed 9-digit fraction. Docker
// trims trailing zeros, so its fraction is variable and may be absent.
const TIMESTAMP_PREFIX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2}) /;

export function sourceChangedError() {
    const error = new Error('agent log source changed while it was read');
    error.code = 'AGENT_LOG_SOURCE_CHANGED';
    return error;
}

export function cutText(text, limit) {
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

// Narrow best-effort masking, not a safeguard: the shared patterns miss many
// secret shapes. Escapes are removed first because the shared helper would
// otherwise turn ESC into '?' and leave the rest of the sequence visible.
export function maskAgentLogLine(raw) {
    const value = typeof raw === 'string' ? raw : '';
    const sliced = value.length > AGENT_LOG_MASK_INPUT_LIMIT;
    const prepared = stripVTControlCharacters(
        value.slice(0, AGENT_LOG_MASK_INPUT_LIMIT).replace(ESCAPE_STRING, ''),
    ).replace(/\r/g, '');
    let text = sanitizeDiagnosticText(prepared, { limit: AGENT_LOG_LINE_LIMIT, fallback: '' });
    // The helper cuts with a trailing ellipsis. A line exactly at the limit that
    // already ends with one is reported as cut too; that only sets the advisory
    // `truncated` flag.
    let cut = text.length === AGENT_LOG_LINE_LIMIT && text.endsWith('…');
    if (sliced) {
        cut = true;
        if (!text.endsWith('…')) text = `${text.slice(0, AGENT_LOG_LINE_LIMIT - 1)}…`;
    }
    return { text, cut };
}

// Returns the agent record carried by one engine line, or null when the line
// is not a timestamped record (an engine diagnostic).
export function parseAgentLogRecord(runtime, line) {
    if (typeof line !== 'string') return null;
    if (runtime === 'podman' && !RECORD_PREFIX.test(line)) return null;
    const match = TIMESTAMP_PREFIX.exec(line);
    if (!match) return null;
    const [prefix, clock, fraction = '', offset] = match;
    const epochMs = Date.parse(`${clock}${offset}`);
    if (!Number.isFinite(epochMs)) return null;
    const nanos = fraction.padEnd(9, '0');
    return {
        time: `${clock}.${nanos}${offset}`,
        seconds: epochMs / 1000,
        nanos: Number(nanos),
        text: line.slice(prefix.length),
    };
}

function compareRecordTime(left, right) {
    return (left.seconds - right.seconds) || (left.nanos - right.nanos);
}

// Two ordered streams merged by true time. Each stream keeps its own order, and
// equal timestamps put stdout first.
export function mergeAgentLogRecords(stdoutRecords = [], stderrRecords = []) {
    const merged = [];
    let left = 0;
    let right = 0;
    while (left < stdoutRecords.length && right < stderrRecords.length) {
        if (compareRecordTime(stderrRecords[right], stdoutRecords[left]) < 0) {
            merged.push(stderrRecords[right]);
            right += 1;
        } else {
            merged.push(stdoutRecords[left]);
            left += 1;
        }
    }
    while (left < stdoutRecords.length) merged.push(stdoutRecords[left++]);
    while (right < stderrRecords.length) merged.push(stderrRecords[right++]);
    return merged;
}

// A writable sink for one engine pipe. Pipe chunks are not aligned to lines or
// to UTF-8 characters, so text is decoded incrementally and only complete lines
// are classified; the final partial line is classified by end().
export function createAgentLogCollector({ runtime, stream, lineLimit }) {
    const decoder = new StringDecoder('utf8');
    const limit = Math.max(1, Number(lineLimit) || 1);
    let carry = '';
    let records = [];
    let fatal = false;
    let ended = false;
    const classify = (line) => {
        const record = parseAgentLogRecord(runtime, line);
        if (!record) {
            if (!NON_FATAL_DIAGNOSTIC.test(line)) fatal = true;
            return;
        }
        records.push({ ...record, stream });
        if (records.length > limit * 2) records = records.slice(-limit);
    };
    const consume = (text) => {
        const parts = text.split('\n');
        carry = parts.pop();
        for (const line of parts) classify(line);
    };
    return {
        write(chunk) {
            if (ended) return true;
            consume(carry + decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            return true;
        },
        end() {
            if (ended) return;
            ended = true;
            const rest = carry + decoder.end();
            carry = '';
            if (rest) {
                const parts = rest.split('\n');
                const last = parts.pop();
                for (const line of parts) classify(line);
                if (last) classify(last);
            }
        },
        get fatal() { return fatal; },
        records() { return records.slice(-limit); },
    };
}

function lineObject(entry, text) {
    const line = { text };
    if (entry.stream) line.stream = entry.stream;
    if (entry.time) line.time = entry.time;
    return line;
}

function monotonicMs() {
    return performance.now();
}

function yieldToEventLoop() {
    return new Promise((resolve) => setImmediate(resolve));
}

// Masks newest first and stops at the byte budget, so dropped oldest lines are
// never masked. The budget counts each serialized line plus its separator, so
// the serialized `lines` array fits within maxBytes.
//
// The shared masking patterns are quadratic on some hostile lines (about 90 ms
// for one 20 KiB line), and a line that masks down to a few characters never
// exhausts the byte budget. So this runs inside the Router's event loop in
// slices: it yields after any slice of sliceMs or more, which lets the read's
// deadline fire, and it stops once masking has used budgetMs in total, keeping
// the newest lines already masked and reporting the older rest as truncated.
export async function boundAgentLogLines(entries, maxBytes, {
    signal,
    nowMs = monotonicMs,
    yieldImpl = yieldToEventLoop,
    budgetMs = AGENT_LOG_MASK_BUDGET_MS,
    sliceMs = AGENT_LOG_MASK_SLICE_MS,
} = {}) {
    if (signal?.aborted) return { lines: [], truncated: false, aborted: true };
    let budget = maxBytes - 2;
    let cut = false;
    let spent = 0;
    const kept = [];
    let next = entries.length - 1;
    let sliceStarted = nowMs();
    while (next >= 0 && spent < budgetMs) {
        const before = nowMs();
        const masked = maskAgentLogLine(entries[next].text);
        const after = nowMs();
        spent += after - before;
        const line = lineObject(entries[next], masked.text);
        const cost = Buffer.byteLength(JSON.stringify(line), 'utf8') + 1;
        if (cost > budget) break;
        budget -= cost;
        cut ||= masked.cut;
        kept.push(line);
        next -= 1;
        if (after - sliceStarted >= sliceMs) {
            await yieldImpl();
            if (signal?.aborted) return { lines: [], truncated: false, aborted: true };
            sliceStarted = nowMs();
        }
    }
    kept.reverse();
    return { lines: kept, truncated: cut || next >= 0, aborted: false };
}

function fsCall(fsApi, method, ...args) {
    return new Promise((resolve, reject) => {
        fsApi[method](...args, (error, value) => (error ? reject(error) : resolve(value)));
    });
}

async function readExact(fsApi, descriptor, buffer, position) {
    let copied = 0;
    while (copied < buffer.length) {
        const count = await fsCall(fsApi, 'read', descriptor, buffer, copied, buffer.length - copied, position + copied);
        if (!Number.isSafeInteger(count) || count <= 0) throw sourceChangedError();
        copied += count;
    }
}

// Asynchronous backward tail over one verified descriptor. It never closes the
// descriptor; the single owner in withVerifiedDescriptor does. One fstat pins
// the end, so bytes appended during the read are not half-included.
export async function readLastLinesAsync(descriptor, {
    lineCount,
    byteLimit = MAX_LAST_OUTPUT_BYTES,
    chunkBytes = READ_CHUNK_BYTES,
    fsApi = fsDefault,
} = {}) {
    const { size } = await fsCall(fsApi, 'fstat', descriptor);
    if (!Number.isSafeInteger(size) || size <= 0) return { lines: [], tooLarge: false };
    const chunks = [];
    let position = size;
    let start = -1;
    let newlines = 0;
    while (position > 0) {
        const length = Math.min(chunkBytes, position);
        position -= length;
        const chunk = Buffer.allocUnsafe(length);
        await readExact(fsApi, descriptor, chunk, position);
        chunks.push(chunk);
        for (let index = length - 1; index >= 0; index -= 1) {
            if (chunk[index] !== 0x0a) continue;
            // A newline at the very end terminates the final line.
            if (position + index === size - 1) continue;
            newlines += 1;
            if (newlines >= lineCount) {
                start = position + index + 1;
                break;
            }
        }
        if (start >= 0) break;
        if (size - position > byteLimit) return { lines: [], tooLarge: true };
    }
    if (start < 0) start = 0;
    if (size - start > byteLimit) return { lines: [], tooLarge: true };
    chunks.reverse();
    const text = Buffer.concat(chunks).subarray(start - position).toString('utf8');
    const lines = text.split('\n');
    if (text.endsWith('\n')) lines.pop();
    return { lines, tooLarge: false };
}

export async function withVerifiedDescriptor(opened, fsApi, use) {
    try {
        return await use(opened.descriptor);
    } finally {
        try { await fsCall(fsApi, 'close', opened.descriptor); } catch (_) {}
    }
}
