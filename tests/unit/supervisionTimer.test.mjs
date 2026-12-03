import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupervisionCourier } from '../../cli/utils/supervisionCourier.mjs';
import { SupervisedPairs } from '../../cli/server/webtty/supervisedPairs.mjs';

function fixture() {
    let time = 1000000, live = true, output = time;
    const notices = [];
    const monitor = createSupervisionCourier({ now: () => time, activityMs: 0, readResults: () => '',
        activity: () => live ? { lastOutputAt: output } : null, notifySupervisor: text => notices.push(text) });
    return { monitor, notices, advance(ms, emit = true) { time += ms; if (emit) output = time; }, exit() { live = false; } };
}

test('progress timer starts at send, checks even with output and can be stopped', async () => {
    const f = fixture();
    f.monitor.configure({ interval_minutes: 5 }); f.advance(60 * 60000); await f.monitor.once();
    assert.equal(f.notices.length, 0);
    await f.monitor.sent(); f.advance(5 * 60000 - 1); await f.monitor.once(); assert.equal(f.notices.length, 0);
    f.advance(1); await f.monitor.once(); assert.match(f.notices[0], /Scheduled progress check/);
    await f.monitor.once(); assert.equal(f.notices.length, 1);
    f.monitor.configure({ enabled: false }); f.advance(60 * 60000, false); await f.monitor.once(); assert.equal(f.notices.length, 1);
    await f.monitor.sent(); assert.equal(f.monitor.monitorState().interval_minutes, 15);
    f.advance(15 * 60000); await f.monitor.once(); assert.equal(f.notices.length, 2);
    f.exit(); await f.monitor.once(); assert.equal(f.monitor.monitorState().active, false);
});

test('user submission resets progress but never hides output silence; alerts do not duplicate', async () => {
    const f = fixture(); await f.monitor.sent();
    f.advance(9 * 60000, false); f.monitor.userMessage();
    f.advance(60000, false); await f.monitor.once();
    assert.equal(f.notices.length, 1); assert.match(f.notices[0], /No worker terminal output/);
    await f.monitor.once(); assert.equal(f.notices.length, 1);
    f.advance(14 * 60000); f.monitor.userMessage(); f.advance(14 * 60000); await f.monitor.once(); assert.equal(f.notices.length, 1);
    f.advance(60000); await f.monitor.once(); assert.equal(f.notices.length, 2);
});

test('new assignment consumes only the configured next interval; invalid configuration rejected', async () => {
    const f = fixture(); f.monitor.configure({ interval_minutes: 30 }); await f.monitor.sent();
    assert.equal(f.monitor.monitorState().interval_minutes, 30);
    await f.monitor.sent(); assert.equal(f.monitor.monitorState().interval_minutes, 15);
    for (const interval_minutes of [0, -1, 121, 1.5, '5']) assert.throws(() => f.monitor.configure({ interval_minutes }));
});

test('supervisor input resets only on submission outside pasted text, never on worker input', () => {
    const pairs = new SupervisedPairs({}); const supervisor = {}, worker = {}; let resets = 0;
    pairs.pairs.set('pair', { active: true, supervisor, monitor: { userMessage: () => resets++ } });
    pairs.userInput(supervisor, 'typing'); pairs.userInput(worker, '\r'); assert.equal(resets, 0);
    pairs.userInput(supervisor, '\x1b[20'); pairs.userInput(supervisor, '0~a\nb\r'); assert.equal(resets, 0);
    pairs.userInput(supervisor, '\x1b[201~\r'); assert.equal(resets, 1);
});

test('a disabled monitor cannot alert after an in-flight status read', async () => {
    let resolve; let time = 1000000; const notices = [];
    const monitor = createSupervisionCourier({ now: () => time, activityMs: 0, readResults: () => '',
        activity: () => new Promise(done => { resolve = done; }), notifySupervisor: text => notices.push(text) });
    await monitor.sent(); time += 20 * 60000;
    const pass = monitor.once(); await new Promise(done => setImmediate(done));
    monitor.configure({ enabled: false }); resolve({ lastOutputAt: time }); await pass;
    assert.deepEqual(notices, []);
});
