import fs from 'node:fs';
import crypto from 'node:crypto';
import { supervisedPaths } from './supervisionWorkspace.mjs';

// Only results-file changes notify the supervisor. Session lifetime belongs to CodingSessionTimers.
export function createSupervisionCourier({ folder, pairId = '', notifySupervisor,
    readResults = folder => {
        try { return fs.readFileSync(supervisedPaths(folder).results, 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
    }, onStatus = () => {}, onSent = () => {}, onSending = () => {}, intervalMs = 2000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    let stopped = true;
    let timer;
    let generation = 0;
    let monitoring = false;
    let resultHash = null;
    let inFlight;
    let status = '';
    const publish = text => { status = text; onStatus(text); };
    const hash = text => crypto.createHash('sha256').update(text).digest('hex');
    async function sent() {
        monitoring = true;
        const expected = ++generation;
        onSent();
        try { const next = hash(await readResults(folder)); if (expected === generation) resultHash = next; }
        catch { if (expected === generation) resultHash = null; }
        publish('instructions delivered by supervisor through MCP');
    }
    async function pass() {
        if (!monitoring || !notifySupervisor) return;
        const expected = generation;
        try {
            const next = hash(await readResults(folder));
            if (expected !== generation) return;
            if (resultHash !== null && next !== resultHash) {
                await notifySupervisor('[worker results] results.md history changed. Read the new entries, report progress to the user, and inspect the actual code and tests. Historical entries do not establish the current task state. Send corrective instructions through worker_send and append them to tasks.md.');
            }
            if (expected === generation) resultHash = next;
        } catch { publish('results notification failed'); }
    }
    function once() { if (!inFlight) inFlight = pass().finally(() => { inFlight = null; }); return inFlight; }
    async function tick() {
        if (stopped) return;
        await once();
        if (!stopped) { timer = setTimer(tick, intervalMs); timer?.unref?.(); }
    }
    return { pairId, sent, sending: onSending, once, tick, status: () => status,
        start() { if (!stopped) return; stopped = false; void tick(); },
        stop() { stopped = true; monitoring = false; generation++; clearTimer(timer); },
        get stopped() { return stopped; },
    };
}
