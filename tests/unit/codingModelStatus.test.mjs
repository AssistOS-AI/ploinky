import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodingModelStatus } from '../../cli/server/webchat/codingModelStatus.js';

test('model startup is retried and an absent native name stays agent-default, without a model mutation', async () => {
    let time = 0, calls = 0, result = { modelState: 'loading', current: null };
    const states = [];
    const status = createCodingModelStatus({ now: () => time, onState: state => states.push(state),
        api: async action => { assert.equal(action, 'chat-model-state'); calls++; return { ...result }; } });
    await status.refresh(); await status.refresh(); assert.equal(calls, 1);
    time = 31000; await status.refresh(); assert.equal(states.at(-1).modelState, 'loading');
    time = 90000; await status.refresh(); assert.equal(states.at(-1).modelState, 'loading');
    result = { modelState: 'agent-default', current: null }; time += 3000;
    await status.refresh(); assert.equal(states.at(-1).modelState, 'agent-default');
    result = { modelState: 'ready', current: 'native-default' }; time += 3000;
    await status.refresh(); assert.equal(states.at(-1).current, 'native-default');
});

test('slow startup and temporary request failures keep loading until the real model arrives', async () => {
    let time = 0, attempt = 0;
    const states = [];
    const status = createCodingModelStatus({ now: () => time, onState: state => states.push(state), api: async () => {
        attempt++;
        if (attempt === 1) return { modelState: 'loading', current: null };
        if (attempt === 2) throw Object.assign(new Error('Timed out'), { name: 'TimeoutError' });
        if (attempt === 3) throw Object.assign(new Error('Starting'), { status: 503 });
        return { modelState: 'ready', current: 'actual-model' };
    } });
    for (time of [0, 31000, 62000, 93000]) await status.refresh();
    assert.ok(states.every(state => state.modelState !== 'unavailable'));
    assert.equal(states.at(-1).current, 'actual-model');
});

test('a completed invalid or explicitly unavailable reply stops loading', async () => {
    for (const result of [null, {}, { modelState: 'ready', current: null }, { modelState: 'unavailable', current: null }]) {
        const states = [];
        const status = createCodingModelStatus({ api: async () => result, onState: state => states.push(state) });
        await status.refresh();
        assert.equal(states.at(-1).modelState, 'unavailable');
        assert.equal(states.at(-1).refreshing, undefined);
    }
});

test('login refresh recovers and stale status reads cannot overwrite a confirmed model change', async () => {
    const states = []; let resolve;
    const status = createCodingModelStatus({ onState: state => states.push(state), api: () => new Promise(done => { resolve = done; }) });
    const pending = status.refresh(); status.setModel('chosen');
    resolve({ modelState: 'ready', current: 'old' }); await pending;
    assert.deepEqual(states, [{ current: null, modelState: 'loading', refreshing: true },
        { current: 'chosen', modelState: 'ready' }]);
    const login = status.refresh(true); resolve({ modelState: 'authentication-required', current: null }); await login;
    assert.equal(states.at(-1).modelState, 'authentication-required');
    const retry = status.refresh(true); resolve({ modelState: 'ready', current: 'signed-in-default' }); await retry;
    assert.equal(states.at(-1).current, 'signed-in-default');
});

test('pending model reads show loading instead of the previous failure, until the request settles', async () => {
    const states = []; let resolve, reject, calls = 0;
    const status = createCodingModelStatus({ onState: state => states.push(state), api: () => {
        calls++;
        return new Promise((done, fail) => { resolve = done; reject = fail; });
    } });
    const first = status.refresh();
    assert.deepEqual(states.at(-1), { current: null, modelState: 'loading', refreshing: true });
    reject(new Error('Unavailable')); await first;
    assert.equal(states.at(-1).modelState, 'unavailable');
    const retry = status.refresh(true);
    assert.equal(states.at(-1).modelState, 'loading');
    assert.equal(states.at(-1).refreshing, true);
    await status.refresh(true); assert.equal(calls, 2);
    resolve({ current: 'active-model', modelState: 'ready' }); await retry;
    const background = status.refresh(true);
    assert.deepEqual(states.at(-1), { current: 'active-model', modelState: 'ready', refreshing: true });
    resolve({ current: 'active-model', modelState: 'ready' }); await background;
    assert.equal(states.at(-1).refreshing, undefined);
});
