export const DEFAULT_TIMER_PROMPT = 'Have you finished the current task?';
export const CONTINUE_TASK_PROMPT = 'Continue working on the current task.';
const previousTurnPrompt = 'Are you ready to end the current turn?';
const previousDefaultQuestion = 'Do you still have work to do on the current task that you can continue without further user input?';
const previousDefaultPrompt = `${previousDefaultQuestion} Answer YES if you do, or NO if the task is complete or you are waiting for instructions. If you answer YES, continue working on the current task.`;
export const DEFAULT_TIMER_SETTINGS = Object.freeze({ enabled: true, intervalMinutes: 30, prompt: DEFAULT_TIMER_PROMPT });
export const TIMER_RESPONSE_MS = 10 * 60_000;

export function timerSettings(value = DEFAULT_TIMER_SETTINGS) {
    if (!value || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'enabled,intervalMinutes,prompt'
        || typeof value.enabled !== 'boolean' || !Number.isInteger(value.intervalMinutes)
        || value.intervalMinutes < 1 || value.intervalMinutes > 10080
        || typeof value.prompt !== 'string' || value.prompt.length > 8000
        || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value.prompt)) throw new Error('Invalid timer settings: use 1–10080 minutes and a prompt of at most 8000 characters.');
    const prompt = value.prompt.trim();
    return { enabled: value.enabled, intervalMinutes: value.intervalMinutes, prompt: !prompt || [previousDefaultPrompt, previousDefaultQuestion, previousTurnPrompt].includes(prompt) ? DEFAULT_TIMER_PROMPT : prompt };
}

export function timerPrompt(prompt) {
    return `${prompt}\nYES means you have finished the current task. NO means you still have work to do. Reply with exactly YES or NO on a line by itself, without quotes, tags, punctuation or any other text. Do not print the answer through a tool.`;
}

export function createCodingSessionTimer({ settings, send, close, now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout, onChange = () => {} }) {
    let config = timerSettings(settings);
    let generation = 0;
    let handle;
    let pending = null;
    let state = 'disabled';
    let nextCheckAt = null;
    let reason = '';
    let stopped = false;
    const snapshot = () => ({ ...config, state, nextCheckAt, responseDeadline: pending?.deadline ?? null, reason });
    const publish = () => onChange(snapshot());
    const invalidate = () => { generation++; clearTimer(handle); handle = null; pending = null; nextCheckAt = null; };
    function schedule(callback, ms) { handle = setTimer(callback, ms); handle?.unref?.(); }
    function reset() {
        if (stopped) return;
        invalidate();
        reason = '';
        state = config.enabled ? 'scheduled' : 'disabled';
        if (config.enabled) {
            nextCheckAt = now() + config.intervalMinutes * 60_000;
            const expected = generation;
            schedule(() => { if (expected === generation) void check(); }, nextCheckAt - now());
        }
        publish();
    }
    async function finish(expected, why) {
        if (expected !== generation || stopped) return;
        invalidate();
        stopped = true;
        state = 'closing'; reason = why; publish();
        try {
            const proven = await close(why);
            state = proven === false ? 'cleanup_failed' : 'closed';
        } catch { state = 'cleanup_failed'; }
        publish();
    }
    async function check() {
        if (stopped || !config.enabled) return;
        clearTimer(handle);
        const expected = generation;
        nextCheckAt = null;
        pending = { accepting: false, deadline: now() + TIMER_RESPONSE_MS };
        state = 'checking'; publish();
        schedule(() => { void finish(expected, 'timer_response_timeout'); }, TIMER_RESPONSE_MS);
        try {
            await send(timerPrompt(config.prompt), () => expected === generation && !stopped, {
                interrupt: true,
                beforePrompt: () => { if (expected === generation && pending && !stopped) pending.accepting = true; },
                onAnswer: answer => { if (expected === generation) receive(answer); },
                onError: () => { void finish(expected, 'timer_agent_error'); },
            });
        }
        catch { await finish(expected, 'timer_delivery_error'); }
    }
    async function continueTask() {
        reset();
        const expected = generation;
        try { await send(CONTINUE_TASK_PROMPT, () => expected === generation && !stopped, { interrupt: false }); }
        catch { await finish(expected, 'timer_delivery_error'); }
    }
    function receive(value) {
        if (!pending?.accepting || stopped) return;
        if (now() >= pending.deadline) { void finish(generation, 'timer_response_timeout'); return; }
        const answer = typeof value === 'string' ? value.trim().toUpperCase() : null;
        if (answer === 'NO') void continueTask();
        else if (answer === 'YES') void finish(generation, 'timer_no_work');
    }
    return {
        snapshot,
        fail(reason = 'timer_agent_error') { if (pending) void finish(generation, reason); },
        start: reset,
        reset,
        configure(value) { config = timerSettings(value); reset(); return snapshot(); },
        answer: receive,
        stop() { invalidate(); stopped = true; state = 'stopped'; publish(); },
    };
}

// Only submitted lines reset the timer. Newlines in a bracketed paste are not submissions.
export function createSubmissionDetector(submitted) {
    let tail = '';
    let pasting = false;
    return data => {
        let pending = tail + data; tail = '';
        while (pending) {
            if (pending.startsWith('\u001b[200~')) { pasting = true; pending = pending.slice(6); continue; }
            if (pending.startsWith('\u001b[201~')) { pasting = false; pending = pending.slice(6); continue; }
            if ('\u001b[200~'.startsWith(pending) || '\u001b[201~'.startsWith(pending)) { tail = pending; break; }
            if (!pasting && (pending[0] === '\r' || pending[0] === '\n')) submitted();
            pending = pending.slice(1);
        }
    };
}
