import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodingSessionTimers } from '../../cli/server/webtty/codingSessionTimers.mjs';
import { CodingTimerStore } from '../../cli/server/webtty/codingTimerStore.mjs';
import { DEFAULT_TIMER_SETTINGS } from '../../cli/utils/codingSessionTimer.mjs';

function fixture(t, { interruptPause = async () => {} } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-timers-'));
    let now = 100000;
    const sent = [], closed = [], inputs = [];
    const manager = { workspaceRoot, now: () => now, sessions: new Map(),
        retainDetachedForSupervision: session => { session.backgroundAdmitted = true; },
        input: async (session, data) => { inputs.push({ session, data }); if (data !== '\u001b') sent.push({ session, data }); },
        closeSession: async (session, reason) => {
            if (session.closed) return true;
            session.closing = true; session.closeReason = reason; manager.codingTimers.ended(session);
            manager.sessions.delete(session.id); session.closed = true;
            session.tombstone = { closure: 'proven', row: {} }; closed.push(session.id); return true;
        },
        supervisedPairs: { pairs: new Map(), stop: id => manager.supervisedPairs.pairs.delete(id) },
        homeProfiles: { callCodingSession: async () => ({ sessions: [{ id: 'native-new' }] }) },
    };
    manager.codingTimers = new CodingSessionTimers(manager, { interruptPause, observe: async (_manager, record, _prompt, current, onAnswer) => {
        record.accept = value => { if (current()) onAnswer(value); };
        return { start() {}, stop() {} };
    } });
    const base = '/base-agent-additional-server/provider/3001';
    let current = true;
    const routePlan = { snapshot: { manifests: { provider: { webtty: { homeProfiles: {}, codingSessions: { version: 1, api: `${base}/sessions` } } } } },
        lease: { isCurrent: () => current, commit: () => current } };
    const req = { user: { id: 'admin', roles: ['admin'] }, headers: { authorization: 'secret' } };
    function session(id, nativeId = id) {
        const row = { id, codingInterruptInput: '\u001b', profile: { provider: 'provider', id: `robot.default.agent.r-${nativeId}` }, cwdRelative: 'project', closePolicy: 'stop' };
        manager.sessions.set(id, row); manager.codingTimers.register(row, req, routePlan); return row;
    }
    async function advance(ms) { now += ms; t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); }
    function answer(row, value) { manager.codingTimers.records.get(row.id)?.accept?.(value); }
    t.after(() => { manager.codingTimers.close(); fs.rmSync(workspaceRoot, { recursive: true, force: true }); });
    return { manager, timers: manager.codingTimers, sent, closed, inputs, session, advance, answer, routePlan, req, stale: () => { current = false; } };
}

test('normal sessions run without viewers, reset only on user submission, and resume saved settings', async t => {
    const f = fixture(t), row = f.session('a');
    assert.equal(row.backgroundAdmitted, true); assert.equal(row.closePolicy, 'keep');
    await f.timers.configure(row, { ...DEFAULT_TIMER_SETTINGS, intervalMinutes: 2, prompt: 'Any work left?' });
    await f.advance(60000); f.timers.output(row, 'tool output'); f.timers.userInput(row, 'typing');
    await f.advance(60000); assert.equal(f.sent.length, 1);
    f.timers.userInput(row, '\r'); f.answer(row, 'YES');
    assert.equal(f.closed.length, 0); await f.advance(120000); f.answer(row, 'NO');
    assert.equal(f.sent.at(-1).data, '\u001b[200~Continue working on the current task.\u001b[201~\r');
    assert.equal(f.sent.at(-1).session, row);
    assert.equal(f.timers.snapshot(row).state, 'scheduled');
    await f.timers.configure(row, { ...DEFAULT_TIMER_SETTINGS, enabled: false, intervalMinutes: 75 });
    await f.manager.closeSession(row, 'requested');
    const resumed = f.session('b', 'a');
    assert.equal(f.timers.snapshot(resumed).enabled, false); assert.equal(f.timers.snapshot(resumed).intervalMinutes, 75);
    assert.equal(f.timers.records.get(resumed.id).identity.headers, undefined);
});

test('a supervised pair has one timer, ignores supervisor typing, and closes both roles at YES', async t => {
    const f = fixture(t), supervisor = f.session('s'), worker = f.session('w');
    const pair = { id: 'pair', supervisor, worker };
    f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
    await f.advance(29 * 60000); f.timers.userInput(supervisor, 'continue\r');
    await f.advance(60000); assert.equal(f.sent.length, 1); assert.equal(f.sent[0].session, worker);
    f.timers.sent(worker); f.answer(worker, 'YES'); assert.equal(f.closed.length, 0);
    await f.advance(30 * 60000); f.answer(worker, 'YES'); await f.advance(0);
    assert.deepEqual(f.closed.sort(), ['s', 'w']);
    assert.equal(worker.codingTimer.snapshot().state, 'closed');
    assert.equal(f.manager.supervisedPairs.pairs.size, 0);
});

test('NO sends one separate continuation to the worker without waking its supervisor', async t => {
    const f = fixture(t), supervisor = f.session('s'), worker = f.session('w');
    const pair = { id: 'pair', supervisor, worker }; f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
    await f.advance(30 * 60000);
    f.answer(worker, 'no'); f.answer(worker, 'no');
    await f.advance(0);
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[1].session, worker);
    assert.equal(f.sent[1].data, '\u001b[200~Continue working on the current task.\u001b[201~\r');
    assert.equal(f.timers.snapshot(worker).state, 'scheduled');
    assert.deepEqual(f.closed, []);
});

test('disabled pair survives messages and no output, and saved pair settings survive new role processes', async t => {
    const f = fixture(t), supervisor = f.session('s'), worker = f.session('w');
    const pair = { id: 'pair', supervisor, worker }; f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
    await f.timers.configure(worker, { ...DEFAULT_TIMER_SETTINGS, enabled: false });
    f.timers.sent(worker); await f.advance(24 * 3600000);
    assert.equal(f.sent.length, 0); assert.equal(f.closed.length, 0);
    f.timers.unpair(pair);
    assert.equal(f.timers.snapshot(supervisor).enabled, false);
    assert.equal(f.timers.snapshot(worker).enabled, false);
    const replacement = { id: 'pair', supervisor: f.session('s2'), worker: f.session('w2') };
    f.timers.pair(replacement); assert.equal(f.timers.snapshot(replacement.worker).enabled, false);
});

test('stale generation closes rather than injecting into a replaced route', async t => {
    const f = fixture(t); f.session('a'); f.stale(); await f.advance(30 * 60000);
    assert.equal(f.sent.length, 0); assert.deepEqual(f.closed, ['a']);
});

test('ordinary manual role exit detaches the pair and gives the survivor its own timer', async t => {
    const f = fixture(t), supervisor = f.session('s'), worker = f.session('w');
    const pair = { id: 'pair', supervisor, worker }; f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
    await f.manager.closeSession(supervisor, 'requested');
    assert.deepEqual(f.closed, ['s']); assert.equal(f.timers.snapshot(worker).state, 'scheduled');
    await f.advance(30 * 60000); assert.equal(f.sent[0].session, worker);
});

test('settings store refuses symlink and non-regular input instead of following workspace paths', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timer-state-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky'));
    const store = new CodingTimerStore(root);
    fs.symlinkSync('/etc/passwd', store.file); assert.throws(() => store.read());
    fs.unlinkSync(store.file); fs.mkdirSync(store.file); assert.throws(() => store.read());
});

test('agent process failure while checking closes the whole pair and exposes the error', async t => {
    const f = fixture(t), supervisor = f.session('s'), worker = f.session('w');
    const pair = { id: 'pair', supervisor, worker }; f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
    await f.advance(30 * 60000);
    worker.closing = true; f.timers.ended(worker, 'terminal_error');
    await f.advance(0);
    assert.deepEqual(f.closed.sort(), ['s', 'w']);
    assert.equal(worker.codingTimer.snapshot().reason, 'timer_agent_error');
});

test('a unique newly cataloged conversation retains settings, while concurrent launches stay unbound', async t => {
    const f = fixture(t);
    const fresh = id => {
        const row = { id, profile: { provider: 'provider', id: 'robot.default.agent' }, cwdRelative: 'project' };
        f.manager.sessions.set(id, row); f.timers.register(row, f.req, f.routePlan); return row;
    };
    const first = fresh('first');
    await f.timers.launched(first, { nativeSessionId: null, historyBefore: ['old'] });
    await f.timers.configure(first, { ...DEFAULT_TIMER_SETTINGS, enabled: false, intervalMinutes: 45 });
    assert.equal(f.timers.records.get(first.id).nativeId, 'native-new');
    await f.manager.closeSession(first, 'requested');
    const resumed = f.session('resumed', 'native-new');
    assert.equal(f.timers.snapshot(resumed).enabled, false);
    assert.equal(f.timers.snapshot(resumed).intervalMinutes, 45);
    await f.manager.closeSession(resumed, 'requested');
    const a = fresh('a'), b = fresh('b');
    for (const row of [a, b]) await f.timers.launched(row, { nativeSessionId: null, historyBefore: ['old'] });
    await f.timers.configure(a, { ...DEFAULT_TIMER_SETTINGS, intervalMinutes: 90 });
    assert.equal(f.timers.records.get(a.id).nativeId, null);
    assert.equal(f.timers.records.get(b.id).nativeId, null);
});


test('a normal check interrupts before asking and NO continues without another interrupt', async t => {
    const f = fixture(t), row = f.session('a');
    await f.timers.launched(row, { nativeSessionId: 'a', historyBefore: null, interruptInput: '\u001b' });
    await f.advance(30 * 60000);
    assert.deepEqual(f.inputs.map(entry => entry.session), [row, row]);
    assert.equal(f.inputs[0].data, '\u001b');
    assert.match(f.inputs[1].data, /Have you finished the current task/u);
    f.answer(row, 'NO'); await f.advance(0);
    assert.equal(f.inputs.length, 3);
    assert.match(f.inputs[2].data, /Continue working on the current task/u);
    await f.advance(30 * 60000);
    assert.equal(f.inputs.length, 5);
    assert.equal(f.inputs[3].data, '\u001b');
});

test('a supervised check interrupts only the worker before asking', async t => {
    const f = fixture(t), supervisor = f.session('s'), worker = f.session('w');
    const pair = { id: 'pair', supervisor, worker }; f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
    await f.advance(30 * 60000);
    assert.deepEqual(f.inputs.map(entry => entry.session), [worker, worker]);
    assert.equal(f.inputs[0].data, '\u001b');
    assert.match(f.inputs[1].data, /Have you finished the current task/u);
});

test('missing native interrupt support closes instead of injecting a question into active work', async t => {
    const f = fixture(t), row = f.session('a');
    await f.timers.launched(row, { nativeSessionId: 'a', historyBefore: null, interruptInput: null });
    await f.advance(30 * 60000);
    assert.deepEqual(f.inputs, []); assert.deepEqual(f.closed, ['a']);
    assert.equal(row.codingTimer.snapshot().reason, 'timer_delivery_error');
});

test('failed interrupt delivery closes the pair without sending the question', async t => {
    const f = fixture(t), supervisor = f.session('s'), worker = f.session('w');
    const pair = { id: 'pair', supervisor, worker }; f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
    f.manager.input = async () => { throw new Error('terminal unavailable'); };
    await f.advance(30 * 60000);
    assert.deepEqual(f.sent, []); assert.deepEqual(f.closed.sort(), ['s', 'w']);
    assert.equal(worker.codingTimer.snapshot().reason, 'timer_delivery_error');
});

for (const action of ['user message', 'supervisor message', 'disable', 'stale route']) {
    test(`${action} between interrupt and prompt prevents obsolete delivery`, async t => {
        let release;
        const f = fixture(t, { interruptPause: () => new Promise(resolve => { release = resolve; }) });
        const row = f.session('a');
        if (action === 'supervisor message') {
            const pair = { id: 'pair', supervisor: f.session('s'), worker: row };
            f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
        }
        await f.advance(30 * 60000);
        assert.equal(f.inputs.length, 1); assert.equal(f.inputs[0].data, '\u001b');
        if (action === 'user message') f.timers.userInput(row, 'new task\r');
        if (action === 'supervisor message') f.timers.sent(row);
        if (action === 'disable') await f.timers.configure(row, { ...DEFAULT_TIMER_SETTINGS, enabled: false });
        if (action === 'stale route') f.stale();
        release(); await f.advance(0);
        assert.deepEqual(f.sent, []);
        assert.deepEqual(f.closed, action === 'stale route' ? ['a'] : []);
    });
}


test('an interrupt that never completes still has the ten-minute response deadline', async t => {
    let release;
    const f = fixture(t, { interruptPause: () => new Promise(resolve => { release = resolve; }) });
    const row = f.session('a');
    await f.advance(30 * 60000);
    await f.advance(10 * 60000);
    assert.deepEqual(f.closed, ['a']);
    assert.equal(row.codingTimer.snapshot().reason, 'timer_response_timeout');
    release(); await f.advance(0);
    assert.deepEqual(f.sent, []);
});


test('interrupt redraws cannot answer the check before its question is submitted', async t => {
    let release;
    const f = fixture(t, { interruptPause: () => new Promise(resolve => { release = resolve; }) });
    const row = f.session('a');
    await f.advance(30 * 60000);
    f.answer(row, 'YES'); await f.advance(300);
    assert.deepEqual(f.closed, []);
    release(); await f.advance(0);
    assert.equal(f.sent.length, 1);
    f.answer(row, 'YES'); await f.advance(0);
    assert.deepEqual(f.closed, ['a']);
});


test('terminal YES is ignored; native answers reclaim normal and supervised session processes', async t => {
    const replay = JSON.parse(fs.readFileSync(new URL('../fixtures/coding-timer/vibe-redraw.json', import.meta.url), 'utf8'));
    const f = fixture(t), normal = f.session('normal'), supervisor = f.session('s'), worker = f.session('w');
    const pair = { id: 'pair', supervisor, worker };
    f.manager.supervisedPairs.pairs.set(pair.id, pair); f.timers.pair(pair);
    for (const session of [normal, worker]) Object.assign(session, { cols: replay.cols, rows: replay.rows });
    await f.advance(30 * 60000);
    for (const session of [normal, worker]) {
        for (const chunk of replay.chunks.slice(0, -1)) f.timers.output(session, chunk);
        assert.equal(session.codingTimer.snapshot().state, 'checking');
        f.timers.output(session, replay.chunks.at(-1));
        assert.equal(session.codingTimer.snapshot().state, 'checking');
        f.answer(session, 'YES');
    }
    await f.advance(0);
    assert.deepEqual(f.closed.sort(), ['normal', 's', 'w']);
    assert.equal(normal.codingTimer.snapshot().state, 'closed');
    assert.equal(worker.codingTimer.snapshot().state, 'closed');
});

test('empty launch timer settings survive Kill and reopening before a native ID exists', async t => {
    const f = fixture(t);
    const pending = 'pending-first-launch';
    const open = async id => {
        const row = { id, profile: { provider: 'provider', id: `robot.default.omp.p-${id}` }, cwdRelative: 'project' };
        f.manager.sessions.set(id, row);
        f.timers.register(row, f.req, f.routePlan);
        f.manager.homeProfiles.callCodingSession = async ({ operation }) => operation === 'index'
            ? { sessions: [{ id: pending, robotId: 'robot', codingAgent: 'omp', launchIds: [id] }] } : { sessions: [] };
        await f.timers.launched(row, { nativeSessionId: null, historyBefore: [] });
        return row;
    };
    const first = await open('first');
    await f.timers.configure(first, { ...DEFAULT_TIMER_SETTINGS, enabled: false, intervalMinutes: 45 });
    await f.manager.closeSession(first, 'requested');
    const second = await open('second');
    assert.equal(second.codingSessionId, pending);
    assert.equal(f.timers.records.get(second.id).nativeId, null, 'a persisted launch is not a native conversation');
    assert.equal(f.timers.snapshot(second).enabled, false);
    assert.equal(f.timers.snapshot(second).intervalMinutes, 45);
    f.timers.bind(f.timers.records.get(second.id), 'omp-native', false);
    assert.equal(f.timers.snapshot(second).intervalMinutes, 45);
});

test('native binding uses the saved launch association even with concurrent sessions of the same agent', async t => {
    const f = fixture(t);
    const rows = ['one', 'two'].map(id => {
        const row = { id, profile: { provider: 'provider', id: `robot.default.omp.p-${id}` }, cwdRelative: 'project' };
        f.manager.sessions.set(id, row); f.timers.register(row, f.req, f.routePlan);
        row.codingSessionId = `pending-${id}`;
        return row;
    });
    f.manager.homeProfiles.callCodingSession = async ({ operation }) => operation === 'index' ? { sessions: [
        { id: 'native-two', robotId: 'robot', codingAgent: 'omp', launchIds: ['two'], nativePending: false },
        { id: 'native-one', robotId: 'robot', codingAgent: 'omp', launchIds: ['one'], nativePending: false },
    ] } : { ok: true };
    for (const row of rows) {
        const record = f.timers.records.get(row.id);
        assert.equal(record.ambiguous, true);
        await f.timers.remember(record);
        assert.equal(record.nativeId, `native-${row.id}`);
    }
});
