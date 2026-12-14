import { spawn as spawnProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createFrameParser, FRAME_ANSWER, FRAME_MARK } from './commandLineFrames.mjs';

// Reads command lines in a child process, in batches. A thread cannot do it: a thread blocked in a read keeps its process from
// exiting, so one stalled read would keep the Router from ever shutting down. A child process is never waited for.
//
// Every read requested in the same turn of the event loop, or while a batch is in flight, goes into the next batch (owners in
// turn, so that one owner cannot fill a batch); the call sites keep awaiting one promise per process. A read asks for the digest
// only (32 bytes whatever the size) or for the bytes, with the largest line it accepts; an answer carries at most ANSWER_CAP bytes
// and what did not fit is asked again in the next batch.
//
// A batch that makes no progress for STALL_MS (no mark, no byte) is stuck: the marks the child writes before each file say on which.
// A stall after the last mark, while the answer is on its way, names nobody. The rest of a stuck batch goes to a fresh child at
// once; the stuck child is kept (and counted as abandoned) for one more STALL_MS, and the process its mark names is blamed only if
// the child has shown no progress in that time (a paused or starved Box moves on again when the pause ends, and blames nobody).
// One culprit costs one abandoned child, which is killed once with SIGKILL, its pipes destroyed and unreferenced, never waited for. At most MAX_ABANDONED_WORKERS
// abandoned children are alive at once; past that every read fails `stalled` at once (scope `bound`) until one of them ends. A
// child that cannot start, or keeps dying, is not started again for every read: after MAX_START_FAILURES failures in a row without
// one answered batch no child is started for a pause that doubles up to a cap, and the reads are answered at once as unreadable
// (code `reader-cannot-start`).

export const STALL_MS = 2000;
export const MAX_ABANDONED_WORKERS = 2;
export const MAX_BATCH = 256;
export const COMMAND_LINE_LIMIT = 256 * 1024;
export const MAX_START_FAILURES = 3;
export const START_PAUSE_MS = 2000;
export const MAX_START_PAUSE_MS = 60_000;
export const CHILD_HEAP_MB = 48;
const MAX_STALL_RETRIES = 3;

const CHILD_FILE = fileURLToPath(new URL('./commandLineChild.mjs', import.meta.url));

function stalledError(fields) {
    return Object.assign(new Error('command line read stalled'), { code: 'stalled', ...fields });
}

export function createCommandLineReader({
    root = '/proc', limit = COMMAND_LINE_LIMIT, scheduler = { setTimeout, clearTimeout }, stallMs = STALL_MS,
    maxAbandoned = MAX_ABANDONED_WORKERS, spawnChild = spawnProcess, onRead = () => {}, now = Date.now,
    maxStartFailures = MAX_START_FAILURES, startPauseMs = START_PAUSE_MS, maxStartPauseMs = MAX_START_PAUSE_MS,
} = {}) {
    let running = false;
    let current = null;
    let batchId = 0;
    let sent = 0;
    let inFlight = null;
    let flushing = false;
    let queued = [];
    const abandoned = new Set();
    const suspects = new Set();
    let failures = 0;
    let pauses = 0;
    let pausedUntil = 0;

    const paused = () => now() < pausedUntil;
    const cannotStart = () => Object.assign(new Error('command line reader cannot start'), { code: 'reader-cannot-start' });

    // A child failed (it could not start, or it died): counted once. After MAX_START_FAILURES in a row no child is started for
    // a pause that doubles each time up to a cap; one answered batch resets everything.
    function countFailure(entry) {
        if (entry) { if (entry.counted) return; entry.counted = true; }
        failures += 1;
        if (failures >= maxStartFailures) {
            pausedUntil = now() + Math.min(maxStartPauseMs, startPauseMs * 2 ** pauses);
            pauses += 1;
        }
    }

    function release(entry) {
        // Never waited for: its parser state is dropped, its pipes are destroyed and unreferenced, and a SIGKILL is sent once.
        if (entry.released) return;
        entry.released = true;
        if (!entry.dead) abandoned.add(entry);
        entry.parser = null;
        entry.child.unref?.();
        for (const pipe of [entry.child.stdin, entry.child.stdout]) { try { pipe?.unref?.(); pipe?.destroy?.(); } catch { /* already closed */ } }
        try { entry.child.kill('SIGKILL'); } catch { /* already gone */ }
    }

    function spawn() {
        let child;
        try {
            // A fresh interpreter with no flags of ours (`--input-type` and the like), an empty environment and a modest heap.
            child = spawnChild(process.execPath, [`--max-old-space-size=${CHILD_HEAP_MB}`, CHILD_FILE, root, String(limit)], {
                stdio: ['pipe', 'pipe', 'ignore'], env: {}, windowsHide: true,
            });
        } catch {
            countFailure(null);
            return null;
        }
        const entry = { child, mark: null, dead: false, counted: false, released: false, progressAt: now(), parser: null };
        entry.parser = createFrameParser((frame) => {
            if (frame.type === FRAME_MARK) entry.mark = { batchId: frame.batchId, index: frame.index };
            else if (frame.type === FRAME_ANSWER) onAnswer(entry, frame);
        });
        child.stdout?.on('data', (chunk) => {
            if (entry.released) return;
            entry.progressAt = now();
            try { entry.parser?.push(chunk); } catch { /* a corrupt frame ends with the child */ }
        });
        child.stdin?.on('error', () => {});
        child.on('error', () => { if (!entry.released) { countFailure(entry); onFailure(entry); } });
        child.on('exit', () => {
            entry.dead = true;
            abandoned.delete(entry);
            if (entry.suspect) settleSuspect(entry, false);
            if (current === entry) { countFailure(entry); current = null; onFailure(entry); }
            if (running) schedule();
        });
        child.unref?.();
        child.stdin?.unref?.();
        child.stdout?.unref?.();
        return entry;
    }

    const blocked = () => abandoned.size >= maxAbandoned;

    function failAll(error) {
        for (const request of queued.splice(0)) request.reject(error());
    }

    function schedule() {
        if (flushing || !running) return;
        flushing = true;
        queueMicrotask(() => { flushing = false; flush(); });
    }

    // The next batch: the owners in turn, up to MAX_BATCH.
    function takeBatch() {
        const quarantined = new Set([...suspects].map((entry) => entry.suspect.culprit.owner));
        const eligible = queued.filter((request) => !quarantined.has(request.owner));
        if (eligible.length <= MAX_BATCH) {
            const taken = new Set(eligible);
            queued = queued.filter((request) => !taken.has(request));
            return eligible;
        }
        const lists = new Map();
        for (const request of eligible) {
            if (!lists.has(request.owner)) lists.set(request.owner, []);
            lists.get(request.owner).push(request);
        }
        const taken = new Set();
        const order = [...lists.values()];
        for (let round = 0; taken.size < MAX_BATCH; round += 1) {
            let any = false;
            for (const list of order) {
                if (round < list.length && taken.size < MAX_BATCH) { taken.add(list[round]); any = true; }
            }
            if (!any) break;
        }
        queued = queued.filter((request) => !taken.has(request));
        return [...taken];
    }

    function armStall(batch) {
        batch.timer = scheduler.setTimeout(() => {
            // Lack of progress, not duration: every mark and every byte counts.
            const idle = now() - Math.max(batch.entry.progressAt, batch.startedAt);
            if (idle >= stallMs) onStall(batch); else armStall(batch);
        }, Math.max(1, stallMs - (now() - Math.max(batch.entry.progressAt, batch.startedAt))));
        batch.timer?.unref?.();
    }

    function flush() {
        if (!running || inFlight || !queued.length) return;
        if (blocked()) { failAll(() => stalledError({ scope: 'bound' })); return; }
        if (queued.every((request) => [...suspects].some((entry) => entry.suspect.culprit.owner === request.owner))) return;
        if (paused()) { failAll(cannotStart); return; }
        if (!current) current = spawn();
        if (!current) { for (const request of queued.splice(0, MAX_BATCH)) request.reject(cannotStart()); schedule(); return; }
        const requests = takeBatch();
        batchId += 1;
        sent += 1;
        const entry = current;
        entry.progressAt = now();
        const batch = { id: batchId, entry, requests, timer: null, startedAt: now() };
        inFlight = batch;
        for (const request of requests) onRead('cmdline', request.pid);
        armStall(batch);
        const words = requests.map((request) => `${request.pid}:${request.digestOnly ? 'd' : `b:${request.cap}`}`);
        try {
            entry.child.stdin.write(`${batch.id} ${words.join(' ')}\n`);
        } catch { /* the exit event reports a child that is gone */ }
    }

    function onAnswer(entry, frame) {
        const batch = inFlight;
        if (!batch || batch.entry !== entry || batch.id !== frame.batchId) return; // an abandoned child that ended its batch late
        scheduler.clearTimeout(batch.timer);
        inFlight = null;
        failures = 0;
        pauses = 0;
        const again = [];
        batch.requests.forEach((request, index) => {
            const result = frame.results[index];
            if (result.status === 'ok') request.resolve({ bytes: frame.data.subarray(result.offset, result.offset + result.length), overLimit: result.overLimit });
            else if (result.status === 'digest') request.resolve({ digest: result.digest, overLimit: result.overLimit });
            else if (result.status === 'big') request.resolve({ tooBig: true, length: result.length });
            else if (result.status === 'later') again.push(request);
            else if (result.status === 'gone') request.resolve(null);
            else request.reject(Object.assign(new Error(`command line unreadable (${result.code})`), { code: result.code }));
        });
        // What did not fit in this answer goes first into the next one.
        queued.unshift(...again);
        flush();
    }

    // The child died or failed: the batch it held is lost, and its reads are reported as unreadable.
    function onFailure(entry) {
        const batch = inFlight;
        if (current === entry) current = null;
        if (!batch || batch.entry !== entry) return;
        scheduler.clearTimeout(batch.timer);
        inFlight = null;
        for (const request of batch.requests) request.reject(Object.assign(new Error('command line reader failed'), { code: 'EIO' }));
        schedule();
    }

    // A child whose mark has not moved for STALL_MS is a suspect: its batch's other requests go on at once with a fresh child, and
    // after one more STALL_MS the process it named is the culprit only if the child made no progress in the meantime.
    function onStall(batch) {
        if (inFlight !== batch) return;
        inFlight = null;
        const entry = batch.entry;
        const marked = entry.mark && entry.mark.batchId === batch.id ? entry.mark.index : -1;
        // After the last mark the answer is on its way: a slow transfer names nobody.
        const culprit = marked >= 0 && marked < batch.requests.length ? batch.requests[marked] : null;
        if (current === entry) current = null;
        abandoned.add(entry);
        const rest = batch.requests.filter((request) => request !== culprit);
        if (culprit) {
            entry.suspect = { culprit, since: now(), progressAt: entry.progressAt };
            suspects.add(entry);
            entry.suspectTimer = scheduler.setTimeout(() => settleSuspect(entry, entry.progressAt === entry.suspect.progressAt), stallMs);
            entry.suspectTimer?.unref?.();
            queued.unshift(...rest);
        } else {
            release(entry);
            for (const request of rest.reverse()) retryOrFail(request);
        }
        schedule();
    }

    function retryOrFail(request) {
        request.stalls = (request.stalls || 0) + 1;
        if (request.stalls >= MAX_STALL_RETRIES) request.reject(stalledError({ scope: 'unknown' })); else queued.unshift(request);
    }

    // The suspect is stuck (`stuck`): its process is the culprit. Otherwise it only was slow or has died: nobody is blamed, the
    // request is asked again, and a child that is still there is let go.
    function settleSuspect(entry, stuck) {
        const { culprit } = entry.suspect || {};
        if (!culprit) return;
        scheduler.clearTimeout(entry.suspectTimer);
        entry.suspect = null;
        suspects.delete(entry);
        if (!entry.released) release(entry);
        if (stuck) {
            culprit.reject(stalledError({ pid: culprit.pid, culprit: true }));
            const peers = queued.filter((request) => request.owner === culprit.owner);
            queued = queued.filter((request) => request.owner !== culprit.owner);
            for (const request of peers) request.reject(stalledError({ pid: culprit.pid, culprit: true }));
        } else {
            retryOrFail(culprit);
        }
        schedule();
    }

    return {
        // The child starts with the sampler, so that the first poll does not wait for it.
        start() {
            running = true;
            if (!current && !blocked() && !paused()) current = spawn();
        },
        // Stopping never waits: the child is signalled and let go.
        stop() {
            running = false;
            const error = () => Object.assign(new Error('command line reader stopped'), { code: 'stopped' });
            failAll(error);
            if (inFlight) { scheduler.clearTimeout(inFlight.timer); for (const request of inFlight.requests) request.reject(error()); inFlight = null; }
            for (const entry of [...suspects]) {
                scheduler.clearTimeout(entry.suspectTimer);
                entry.suspect.culprit.reject(error());
                entry.suspect = null;
                release(entry);
            }
            suspects.clear();
            if (current) release(current);
            current = null;
        },
        // `bytes` are a view of the answer; `null` means the process is gone. With `digestOnly` the answer is `{ digest }`; with a
        // `cap` a longer line is not copied and the answer is `{ tooBig: true, length }`.
        read(pid, maxBytes, { digestOnly = false, cap = limit, owner = '' } = {}) {
            if (!running) return Promise.reject(Object.assign(new Error('command line reader is not running'), { code: 'stopped' }));
            return new Promise((resolve, reject) => {
                if (blocked()) { reject(stalledError({ scope: 'bound' })); return; }
                if (paused()) { reject(cannotStart()); return; }
                queued.push({ pid, digestOnly, cap: Math.min(cap, limit), owner, resolve, reject });
                schedule();
            });
        },
        stats: () => ({
            queued: queued.length, inFlight: Boolean(inFlight), abandoned: abandoned.size, workers: (current ? 1 : 0) + abandoned.size,
            batches: sent, failures, paused: paused(),
        }),
    };
}
