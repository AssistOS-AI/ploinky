import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodingModelStatus } from '../../cli/server/webchat/codingModelStatus.js';

test('model startup is retried and an absent native name stays agent-default, without a model mutation', async () => {
    let time = 0, calls = 0, result = { modelState: 'loading', current: null };
    const states = [];
    const status = createCodingModelStatus({ now: () => time, onState: state => states.push(state),
        api: async action => { assert.equal(action, 'chat-model-state'); calls++; return { ...result }; } });
    await status.refresh(); await status.refresh(); assert.equal(calls, 1);
    time = 31000; await status.refresh(); assert.equal(states.at(-1).modelState, 'unavailable');
    result = { modelState: 'agent-default', current: null }; time += 3000;
    await status.refresh(); assert.equal(states.at(-1).modelState, 'agent-default');
    result = { modelState: 'ready', current: 'native-default' }; time += 3000;
    await status.refresh(); assert.equal(states.at(-1).current, 'native-default');
});

test('login refresh recovers and stale status reads cannot overwrite a confirmed model change', async () => {
    const states = []; let resolve;
    const status = createCodingModelStatus({ onState: state => states.push(state), api: () => new Promise(done => { resolve = done; }) });
    const pending = status.refresh(); status.setModel('chosen');
    resolve({ modelState: 'ready', current: 'old' }); await pending;
    assert.deepEqual(states, [{ current: 'chosen', modelState: 'ready' }]);
    const login = status.refresh(true); resolve({ modelState: 'authentication-required', current: null }); await login;
    assert.equal(states.at(-1).modelState, 'authentication-required');
    const retry = status.refresh(true); resolve({ modelState: 'ready', current: 'signed-in-default' }); await retry;
    assert.equal(states.at(-1).current, 'signed-in-default');
});
