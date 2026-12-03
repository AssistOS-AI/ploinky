import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodingSessionTimer, createSubmissionDetector, timerPrompt, timerSettings,
    DEFAULT_TIMER_SETTINGS, TIMER_RESPONSE_MS, CONTINUE_TASK_PROMPT } from '../../cli/utils/codingSessionTimer.mjs';

function fixture(options = {}) {
    let now = 0;
    const jobs = new Map(), sent = [], closed = [];
    const timer = createCodingSessionTimer({ settings: DEFAULT_TIMER_SETTINGS, now: () => now,
        setTimer: (fn, delay) => { const key = Symbol(); jobs.set(key, { fn, at: now + delay }); return key; },
        clearTimer: key => jobs.delete(key),
        close: async reason => { closed.push(reason); return true; }, ...options,
        send: async (text, current, hooks) => {
            hooks.beforePrompt?.();
            if (options.send) return options.send(text, current, hooks);
            sent.push(text);
        },
    });
    timer.start();
    async function advance(ms) {
        now += ms;
        for (const [key, job] of [...jobs]) if (job.at <= now) { jobs.delete(key); job.fn(); }
        await new Promise(resolve => setImmediate(resolve));
    }
    const answer = value => `\r\n${value}\r\n`;
    return { timer, sent, closed, advance, answer, jobs };
}

test('default 30 minute timer asks directly, accepts case-insensitive NO, then YES closes', async () => {
    const f = fixture();
    await f.advance(30 * 60000 - 1); assert.equal(f.sent.length, 0);
    await f.advance(1); assert.equal(f.sent.length, 1);
    const reply = f.answer('no');
    f.timer.answer(reply);
    assert.equal(f.timer.snapshot().nextCheckAt, 60 * 60000);
    assert.deepEqual(f.sent.slice(1), [CONTINUE_TASK_PROMPT]);
    f.timer.answer(reply);
    assert.equal(f.sent.length, 2, 'replayed output cannot send another continuation');
    await f.advance(30 * 60000); assert.equal(f.sent.length, 3);
    f.timer.answer(f.answer('yes')); await f.advance(0);
    assert.deepEqual(f.closed, ['timer_no_work']); assert.equal(f.timer.snapshot().state, 'closed');
    await f.advance(10 * 3600000); assert.equal(f.sent.length, 3);
});

test('echoed instructions and unrelated output cannot end a session; answers outside a check are ignored', async () => {
    const f = fixture();
    f.timer.answer('YES\n');
    await f.advance(30 * 60000);
    f.timer.answer(f.sent[0] + '\n');
    f.timer.answer('YES means finished.\n> YES\n<answer>YES</answer>\n');
    assert.equal(f.timer.snapshot().state, 'checking');
    f.timer.reset(); f.timer.answer('YES\n');
    assert.deepEqual(f.closed, []);
    await f.advance(30 * 60000);
    f.timer.answer('no\n'); assert.equal(f.timer.snapshot().state, 'scheduled');
});

test('disable invalidates a check, stays disabled after messages, re-enable starts full interval', async () => {
    const f = fixture(); await f.advance(30 * 60000); const stale = f.answer('YES');
    f.timer.configure({ ...DEFAULT_TIMER_SETTINGS, enabled: false }); f.timer.answer(stale); f.timer.reset();
    await f.advance(20 * 3600000); assert.equal(f.sent.length, 1); assert.equal(f.closed.length, 0);
    f.timer.configure({ ...DEFAULT_TIMER_SETTINGS, intervalMinutes: 120 });
    await f.advance(119 * 60000); assert.equal(f.sent.length, 1);
    await f.advance(60000); assert.equal(f.sent.length, 2);
});

test('output and invalid responses never extend the ten minute response deadline', async () => {
    const f = fixture(); await f.advance(30 * 60000);
    f.timer.answer(f.answer('MAYBE')); f.timer.answer('Still working...');
    await f.advance(TIMER_RESPONSE_MS);
    assert.deepEqual(f.closed, ['timer_response_timeout']);
});

test('delivery errors close; a delivery error from an invalidated check is ignored', async () => {
    const f = fixture({ send: async () => { throw new Error('offline'); } });
    await f.advance(30 * 60000); assert.deepEqual(f.closed, ['timer_delivery_error']);
    let reject;
    const g = fixture({ send: () => new Promise((_resolve, fail) => { reject = fail; }) });
    await g.advance(30 * 60000); g.timer.reset(); reject(new Error('late'));
    await g.advance(0); assert.deepEqual(g.closed, []);
});

test('a hanging delivery still has a deadline and cleanup failure is visible', async () => {
    const f = fixture({ send: () => new Promise(() => {}), close: async () => false });
    await f.advance(30 * 60000); await f.advance(TIMER_RESPONSE_MS);
    assert.equal(f.timer.snapshot().state, 'cleanup_failed');
});

test('confirmed YES keeps the completion reason even if delivery subsequently rejects', async () => {
    const f = fixture({ send: async (_text, _current, hooks) => {
        hooks.onAnswer('YES');
        throw new Error('delivery settled after session closure');
    } });
    await f.advance(30 * 60000);
    assert.deepEqual(f.closed, ['timer_no_work']);
    assert.equal(f.timer.snapshot().reason, 'timer_no_work');
    assert.equal(f.timer.snapshot().state, 'closed');
});

test('settings validate boundaries and empty prompt restores the English default', () => {
    assert.equal(timerSettings({ ...DEFAULT_TIMER_SETTINGS, prompt: ' ' }).prompt, DEFAULT_TIMER_SETTINGS.prompt);
    for (const intervalMinutes of [0, -1, 1.5, 10081, Infinity]) assert.throws(() => timerSettings({ ...DEFAULT_TIMER_SETTINGS, intervalMinutes }));
    assert.throws(() => timerSettings({ ...DEFAULT_TIMER_SETTINGS, prompt: '\x1b[31m' }));
});

test('only the question is editable; required response instructions are always appended', () => {
    const custom = 'Any verification left?';
    const message = timerPrompt(custom);
    assert.doesNotMatch(message, /<answer|request=|<\/answer>/u);
    assert.match(message, /Reply with exactly YES or NO/u);
    assert.ok(message.startsWith(`${custom}\nYES means you have finished the current task. NO means you still have work to do.`));
    assert.doesNotMatch(message, /timer|deadline|ten minutes|child processes|current turn|continue working/iu);
    assert.equal(DEFAULT_TIMER_SETTINGS.prompt, 'Have you finished the current task?');
    assert.equal(timerSettings({ ...DEFAULT_TIMER_SETTINGS, prompt: 'Are you ready to end the current turn?' }).prompt, DEFAULT_TIMER_SETTINGS.prompt);
    assert.doesNotMatch(DEFAULT_TIMER_SETTINGS.prompt, /Answer YES|quotation marks/);
    const oldQuestion = 'Do you still have work to do on the current task that you can continue without further user input?';
    assert.equal(timerSettings({ ...DEFAULT_TIMER_SETTINGS, prompt: oldQuestion }).prompt, DEFAULT_TIMER_SETTINGS.prompt);
    const oldDefault = `${oldQuestion} Answer YES if you do, or NO if the task is complete or you are waiting for instructions. If you answer YES, continue working on the current task.`;
    assert.equal(timerSettings({ ...DEFAULT_TIMER_SETTINGS, prompt: oldDefault }).prompt, DEFAULT_TIMER_SETTINGS.prompt);
    assert.throws(() => timerSettings({ ...DEFAULT_TIMER_SETTINGS, responseInstructions: 'Anything' }));
});

test('submission detector ignores pasted newlines, resize and partial escape markers', () => {
    let count = 0; const input = createSubmissionDetector(() => count++);
    input('hello'); input('\x1b[20'); input('0~a\nb\r'); input('\x1b[201~'); assert.equal(count, 0);
    input('\r'); assert.equal(count, 1); input('\x1b[A'); assert.equal(count, 1);
});

test('continuation delivery failure closes the session', async () => {
    const f = fixture({ send: async text => { if (text === CONTINUE_TASK_PROMPT) throw new Error('offline'); } });
    await f.advance(30 * 60000);
    f.timer.answer(f.answer('NO')); await f.advance(0);
    assert.deepEqual(f.closed, ['timer_delivery_error']);
});

test('new work or disabling invalidates an in-flight continuation and its late delivery error', async () => {
    for (const disable of [false, true]) {
        let release, reject, current;
        const delivered = [];
        const f = fixture({ send: async (text, stillCurrent) => {
            if (text !== CONTINUE_TASK_PROMPT) { delivered.push(text); return; }
            current = stillCurrent;
            await new Promise((resolve, fail) => { release = resolve; reject = fail; });
            if (stillCurrent()) delivered.push(text);
        } });
        await f.advance(30 * 60000);
        f.timer.answer(f.answer('NO'));
        if (disable) f.timer.configure({ ...DEFAULT_TIMER_SETTINGS, enabled: false });
        else f.timer.reset();
        assert.equal(current(), false);
        if (disable) release(); else reject(new Error('late'));
        await f.advance(0);
        assert.equal(delivered.length, 1);
        assert.deepEqual(f.closed, []);
    }
});


