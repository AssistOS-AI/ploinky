import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareTimerObservation } from '../../cli/server/webtty/codingTimerObservation.mjs';

function fixture(t) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [], answers = [], failures = [], bound = [];
    let active = true, lease = true, reply = {};
    const session = { id: 'terminal', profile: { provider: 'provider',
        id: 'robot.default.agent.p-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }, cwdRelative: 'project' };
    const record = { session, identity: { user: { id: 'owner' } },
        routePlan: { lease: { isCurrent: () => lease, commit: () => lease } } };
    const manager = { sessions: new Map([[session.id, session]]), codingTimers: { bind: (...args) => bound.push(args) },
        homeProfiles: { callCodingSession: async request => {
            calls.push(request);
            return request.body.cursor === null ? { cursor: 120 } : typeof reply === 'function' ? reply() : reply;
        } } };
    const start = () => prepareTimerObservation(manager, record, 'question', () => active,
        answer => answers.push(answer), () => failures.push(true));
    const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
    return { manager, record, calls, answers, failures, bound, start, tick,
        setReply: value => { reply = value; }, invalidate: () => { active = false; }, revoke: () => { lease = false; } };
}

test('polls the provider from a pre-prompt cursor, binds the native conversation and accepts only one answer', async t => {
    const f = fixture(t);
    const observer = await f.start(); t.after(observer.stop);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].body.prompt, null);
    observer.start(); await f.tick(0);
    assert.deepEqual(f.answers, []);
    f.setReply({ answer: 'YES', nativeSessionId: 'native-conversation' });
    await f.tick(1000);
    assert.deepEqual(f.answers, ['YES']);
    assert.deepEqual(f.bound, [[f.record, 'native-conversation', false]]);
    assert.equal(f.calls.at(-1).operation, 'observe');
    assert.equal(f.calls.at(-1).body.cursor, 120);
    assert.equal(f.calls.at(-1).body.prompt, 'question');
    const count = f.calls.length; await f.tick(10000); assert.equal(f.calls.length, count);
});

test('reset or disable during a read discards its late result and error', async t => {
    const f = fixture(t);
    let reject;
    f.setReply(() => new Promise((_resolve, fail) => { reject = fail; }));
    const observer = await f.start(); t.after(observer.stop);
    observer.start(); await f.tick(0);
    f.invalidate(); observer.stop(); reject(new Error('late'));
    await f.tick(0);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.answers, []);
    assert.deepEqual(f.bound, []);
});

test('revoked route or native failure stops polling and reports failure', async t => {
    const f = fixture(t);
    const observer = await f.start(); t.after(observer.stop);
    f.revoke(); observer.start(); await f.tick(0);
    assert.deepEqual(f.failures, [true]);
    assert.equal(f.calls.length, 1);
});

test('an old process without a unique observation channel is explicitly refused', async t => {
    const f = fixture(t);
    f.record.session.profile.id = 'robot.default.agent.r-existing';
    await assert.rejects(f.start(), /Reopen this coding session/u);
    assert.deepEqual(f.calls, []);
});
