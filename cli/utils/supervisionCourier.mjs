import fs from 'node:fs';
import crypto from 'node:crypto';
import { supervisedPaths } from './supervisionWorkspace.mjs';

// The courier is the only part of a supervised session that writes into a
// terminal on its own: it reports results and a worker that has gone quiet.
// Task delivery belongs exclusively to the supervisor through worker_send. It never writes a
// task file, never closes a terminal and never derives task state from history files.
export const SUPERVISION_COURIER_DEFAULTS = Object.freeze({
    intervalMs: 2_000,
    activityMs: 15_000,
    stallMs: 600_000,
    reviewMs: 900_000,
});

export function createSupervisionCourier({
    folder,
    pairId = '',
    workerTerminalId,
    notifySupervisor,
    readResults = folder => {
        try { return fs.readFileSync(supervisedPaths(folder).results, 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
    },
    activity,
    onStatus = () => {},
    now = () => Date.now(),
    intervalMs = SUPERVISION_COURIER_DEFAULTS.intervalMs,
    activityMs = SUPERVISION_COURIER_DEFAULTS.activityMs,
    stallMs = SUPERVISION_COURIER_DEFAULTS.stallMs,
    setTimer = (callback, milliseconds) => setTimeout(callback, milliseconds),
    clearTimer = timer => clearTimeout(timer),
} = {}) {
    let stopped = true;
    let timer = null;
    let monitoring = false;
    let generation = 0;
    let reviewMs = SUPERVISION_COURIER_DEFAULTS.reviewMs;
    let nextReviewMs = SUPERVISION_COURIER_DEFAULTS.reviewMs;
    let reviewAt = null;
    let alertedActivity = null;
    let deliveredAt = now();
    let lastActivityCheck = 0;
    let status = '';
    let lastError = '';
    let resultHash = null;
    let inFlight = null;

    const publish = (value) => {
        if (value === status) return;
        status = value;
        try { onStatus(value); } catch (_) { /* A display failure never stops delivery. */ }
    };

    async function sent() {
        monitoring = true;
        generation++;
        reviewMs = nextReviewMs;
        nextReviewMs = SUPERVISION_COURIER_DEFAULTS.reviewMs;
        deliveredAt = now();
        reviewAt = deliveredAt + reviewMs;
        alertedActivity = null;
        // Existing history is not a report about the newly sent instructions.
        try { resultHash = crypto.createHash('sha256').update(await readResults(folder)).digest('hex'); }
        catch { resultHash = null; }
        publish('instructions delivered by supervisor through MCP');
    }

    function monitorState() {
        return { active: monitoring, interval_minutes: reviewMs / 60000,
            next_interval_minutes: nextReviewMs / 60000, next_check_at: reviewAt };
    }
    function configure({ interval_minutes = 15, enabled = true } = {}) {
        if (!Number.isInteger(interval_minutes) || interval_minutes < 1 || interval_minutes > 120 || typeof enabled !== 'boolean') {
            throw new Error('Monitor interval must be an integer from 1 to 120 minutes');
        }
        generation++;
        nextReviewMs = interval_minutes * 60000;
        reviewMs = nextReviewMs;
        if (!enabled) { monitoring = false; reviewAt = null; }
        else if (monitoring) reviewAt = now() + reviewMs;
        return monitorState();
    }
    function userMessage() { if (monitoring) { generation++; reviewAt = now() + reviewMs; } }

    async function checkActivity() {
        if (typeof activity !== 'function') return;
        const expected = generation;
        const row = await activity(workerTerminalId);
        if (expected !== generation) return;
        if (!row) { monitoring = false; reviewAt = null; publish('the worker terminal is not running'); return; }
        if (!monitoring || typeof notifySupervisor !== 'function') return;
        // Input, resize and attach activity cannot postpone an output-silence alarm.
        // An older server without this field cannot provide a reliable output clock.
        if (!Object.hasOwn(row, 'lastOutputAt')) { publish('worker output monitoring requires an updated terminal server'); return; }
        const lastOutput = Math.max(deliveredAt, Number.isFinite(row.lastOutputAt) ? row.lastOutputAt : deliveredAt);
        const silence = now() - lastOutput;
        if (silence < stallMs || alertedActivity === lastOutput) {
            if (reviewAt !== null && now() >= reviewAt) {
                await notifySupervisor('[worker review] Scheduled progress check. Use worker_status to inspect the paired worker, even if it is producing output. Check for repeated failures, loops or a wrong approach. '
                    + 'If a correction is justified, worker_send automatically requests interruption before delivering it. If the correct approach is unclear, stop the worker with worker_interrupt and ask the user; do not invent requirements or solutions. '
                    + 'If work is finished or awaiting the user, call worker_monitor with enabled:false. Otherwise use worker_monitor to adjust the interval if needed. Report findings to the user.');
                if (expected === generation) reviewAt = now() + reviewMs;
            }
            return;
        }
        const minutes = Math.max(1, Math.floor(silence / 60_000));
        await notifySupervisor(`[worker status] No worker terminal output for ${minutes} minutes after instructions were sent. `
            + 'Inspect results.md, the current code and any available worker status to determine whether it is blocked or still working. '
            + 'Silence alone is not proof of a block. If a correction is justified, append it to tasks.md and call worker_send, which requests interruption before delivery. '
            + 'If you do not know a sound correction, request interruption with worker_interrupt, disable monitoring and ask the user. If finished or awaiting the user, call worker_monitor with enabled:false. '
            + 'Report your findings and action to the user.');
        if (expected !== generation) return;
        alertedActivity = lastOutput;
        reviewAt = now() + reviewMs;
        publish(`worker silent for ${minutes}m, supervisor notified`);
    }

    // One pass over the results file and the worker's activity. A manual pass runs
    // even after `stop()`; only the scheduled loop stops.
    async function checkResults() {
        if (!notifySupervisor || !monitoring) return;
        const expected = generation;
        const text = await readResults(folder);
        if (expected !== generation || !monitoring) return;
        const hash = crypto.createHash('sha256').update(text).digest('hex');
        if (resultHash === null) { resultHash = hash; return; }
        if (hash === resultHash) return;
        await notifySupervisor('[worker results] results.md history changed. Read the new entries, report progress to the user, and inspect the actual code and tests. Historical entries do not establish the current task state. Send any corrective instructions through worker_send and append them to tasks.md.');
        if (expected === generation) { resultHash = hash; reviewAt = now() + reviewMs; }
    }

    async function pass() {
        try {
            await checkResults().catch(error => publish(`results notification failed: ${error.message}`));
            if (now() - lastActivityCheck >= activityMs) {
                lastActivityCheck = now();
                await checkActivity();
            }
            lastError = '';
        } catch (error) {
            const message = error?.message || String(error);
            if (message !== lastError) publish(`delivery failed: ${message}`);
            lastError = message;
        }
    }

    function once() {
        if (!inFlight) inFlight = pass().finally(() => { inFlight = null; });
        return inFlight;
    }

    async function tick() {
        if (stopped) return;
        await once();
        if (!stopped) timer = setTimer(() => { void tick(); }, intervalMs);
        timer?.unref?.();
    }

    return {
        pairId,
        sent, configure, userMessage, monitorState,
        start() {
            if (!stopped) return;
            stopped = false;
            void tick();
        },
        stop() {
            stopped = true;
            if (timer) clearTimer(timer);
            timer = null;
        },
        status: () => status,
        once,
        tick,
        get stopped() { return stopped; },
    };
}
