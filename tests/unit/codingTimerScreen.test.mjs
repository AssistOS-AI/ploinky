import test from 'node:test';
import assert from 'node:assert/strict';
import { editCodingTimer } from '../../cli/commands/codingTimerScreen.mjs';
import { DEFAULT_TIMER_SETTINGS } from '../../cli/utils/codingSessionTimer.mjs';

function fixture(choices, texts = []) {
    const calls = [], views = [];
    return { calls, views, menu: {
        select: async view => { views.push(view); const next = choices.shift(); assert.ok(next, 'unexpected extra menu'); return next; },
        text: async () => texts.shift(),
    }, client: { json: async (method, url, body) => {
        calls.push({ method, url, body });
        return { timer: { ...DEFAULT_TIMER_SETTINGS }, defaults: DEFAULT_TIMER_SETTINGS };
    } } };
}
const enter = index => ({ action: 'enter', index });

test('CLI edits hours and custom prompt, disables timer, and saves through the browser API', async () => {
    const f = fixture([enter(1), enter(2), enter(0), enter(4)], ['1.5h', 'Any tests left?']);
    assert.equal(await editCodingTimer({ ...f, directory: 'project', id: 'pair' }), true);
    assert.deepEqual(f.calls.at(-1), { method: 'POST', url: '/webtty/coding-sessions', body: {
        action: 'set-timer', dir: 'project', id: 'pair', timer: { enabled: false, intervalMinutes: 90, prompt: 'Any tests left?' },
    } });
});

test('CLI rejects invalid intervals, restores defaults and cancel never writes', async () => {
    const f = fixture([enter(1), enter(0), enter(3), { action: 'back' }], ['0m']);
    assert.equal(await editCodingTimer({ ...f, directory: '', id: 'session' }), false);
    assert.match(f.views[1].status, /whole number/);
    assert.equal(f.calls.length, 1);
    assert.match(f.views.at(-1).items[0].label, /yes/);
});
