import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodingUsage, weeklyUsage, resetDescription } from '../../cli/server/webchat/codingUsage.js';

const now = Date.parse('2027-01-01T10:00:00Z');
const row = { label: 'Weekly', remainingPercent: 52, remaining: null, period: 'weekly', headerEligible: true, resetsAt: now + 86400000 };
const ready = { usageState: 'ready', fetchedAt: now, limits: [row] };

test('/status opens informational autocomplete rows and fetches only the read-only usage action', async () => {
    const calls = [];
    const usage = createCodingUsage({ now: () => now, api: async action => {
        calls.push(action); return { ...ready, limits: [row, { ...row, label: '5 hours', period: 'other', remainingPercent: 6 }] };
    } });
    assert.equal(usage.provider.getSuggestions('/sta')[0].insertText, '/status');
    assert.equal(usage.provider.getSuggestions('/model').length, 0);
    assert.match(usage.provider.getSuggestions('/status')[0].label, /Loading/);
    await usage.provider.requestSuggestions('/status');
    const rows = usage.provider.getSuggestions('/status ');
    assert.match(rows[0].label, /52% left/);
    assert.match(rows[1].label, /5 hours/);
    assert.ok(rows.every(value => value.disabled && !value.insertText));
    assert.match(rows[0].description, /Resets in 1d/);
    await usage.refresh();
    assert.deepEqual(calls, ['chat-usage']);
});

test('header shows weekly data only; expired, stale, ambiguous, missing and monthly limits remain hidden', () => {
    assert.equal(weeklyUsage(ready, now).remainingPercent, 52);
    for (const change of [{ period: 'other' }, { period: 'monthly' }, { headerEligible: false }, { remainingPercent: null }, { resetsAt: now - 1 }]) {
        assert.equal(weeklyUsage({ ...ready, limits: [{ ...row, ...change }] }, now), null);
    }
    assert.equal(weeklyUsage({ ...ready, fetchedAt: now - 120001 }, now), null);
    assert.equal(weeklyUsage(null, now), null);
    assert.match(resetDescription(null, now), /unavailable/);
});

test('stale requests cannot restore the previous model limits, and native failures stay in the contextual menu', async () => {
    let resolve;
    const states = [];
    const usage = createCodingUsage({ now: () => now, onState: state => states.push(state), api: () => new Promise(r => { resolve = r; }) });
    const pending = usage.refresh();
    usage.invalidate(); resolve(ready); await pending;
    assert.deepEqual(states, [null]);
    const failed = createCodingUsage({ api: async () => { throw new Error('private provider response'); } });
    await failed.provider.requestSuggestions('/status');
    assert.match(failed.provider.getSuggestions('/status')[0].label, /temporarily unavailable/);
    assert.ok(!JSON.stringify(failed.provider.getSuggestions('/status')).includes('private'));
});
