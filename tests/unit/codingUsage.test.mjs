import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodingUsage, headerUsage, renderHeaderUsage, resetDescription } from '../../cli/server/webchat/codingUsage.js';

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

test('header hides short, expired, stale, ambiguous and missing limits', () => {
    assert.equal(headerUsage(ready, now).remainingPercent, 52);
    for (const change of [{ period: 'other' }, { headerEligible: false }, { remainingPercent: null }, { resetsAt: now - 1 }]) {
        assert.equal(headerUsage({ ...ready, limits: [{ ...row, ...change }] }, now), null);
    }
    assert.equal(headerUsage({ ...ready, fetchedAt: now - 120001 }, now), null);
    assert.equal(headerUsage(null, now), null);
    assert.match(resetDescription(null, now), /unavailable/);
});

test('header prefers weekly limits and falls back to explicitly labeled monthly limits', () => {
    const monthly = { ...row, label: 'Monthly Vibe allowance', period: 'monthly', remainingPercent: 23.8 };
    assert.equal(headerUsage({ ...ready, limits: [monthly, row] }, now).period, 'weekly');
    const result = { ...ready, limits: [monthly, { ...row, period: 'other', remainingPercent: 1 }] };
    assert.equal(headerUsage(result, now).period, 'monthly');
    const element = { setAttribute(name, value) { this[name] = value; } };
    renderHeaderUsage(element, { ...result, fetchedAt: Date.now(), limits: [{ ...monthly, resetsAt: Date.now() + 86400000 }] });
    assert.equal(element.hidden, false);
    assert.match(element.textContent, /^Monthly: 23.8% left/);
    assert.match(element.title, /Monthly Vibe allowance/);
    assert.equal(headerUsage({ ...ready, limits: [monthly, { ...row, remainingPercent: null }] }, now), null);
});

test('stale requests cannot restore the previous model limits, and native failures stay in the contextual menu', async () => {
    let resolve;
    const states = [];
    const usage = createCodingUsage({ now: () => now, onState: state => states.push(state), api: () => new Promise(r => { resolve = r; }) });
    const pending = usage.refresh();
    usage.invalidate(); resolve(ready); await pending;
    assert.deepEqual(states, [{ usageState: 'loading', limits: [], fetchedAt: now }, null]);
    const failed = createCodingUsage({ api: async () => { throw new Error('private provider response'); } });
    await failed.provider.requestSuggestions('/status');
    assert.match(failed.provider.getSuggestions('/status')[0].label, /temporarily unavailable/);
    assert.ok(!JSON.stringify(failed.provider.getSuggestions('/status')).includes('private'));
});
