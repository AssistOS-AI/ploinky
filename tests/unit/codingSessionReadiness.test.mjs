import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { waitForCodingSessionReadiness } from '../../cli/commands/codingSessionReadiness.mjs';
import { ListMenu } from '../../cli/utils/codingSessionsMenu.mjs';
import { RouterRequestError } from '../../cli/utils/webttyCliClient.mjs';

function fixture(t, responses) {
    const input = new EventEmitter(), output = new EventEmitter(), rendered = [], calls = [];
    Object.assign(input, { resume() {}, pause() {} });
    Object.assign(output, { columns: 120, rows: 20, write: text => rendered.push(text) });
    const menu = new ListMenu({ input, output });
    const watchdog = setTimeout(() => input.emit('data', Buffer.from('q')), 2000);
    t.after(() => { clearTimeout(watchdog); menu.close(); });
    const client = { json: async (method, url) => {
        calls.push([method, url]);
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return typeof next === 'function' ? next() : next;
    } };
    return { input, output, rendered, calls, run: () => waitForCodingSessionReadiness({ client, menu, folder: 'project', refreshMs: 1 }) };
}

test('startup shows service preparation, polls only readiness, and proceeds automatically', async t => {
    const f = fixture(t, [
        { ok: true, ready: false, message: 'Waiting for provider…' },
        { ok: true, ready: false, message: 'provider: preparing coding agents…' },
        { ok: true, ready: true },
    ]);
    assert.equal(await f.run(), true);
    assert.match(f.rendered.join(''), /Waiting for provider/);
    assert.match(f.rendered.join(''), /provider: preparing coding agents/);
    assert.deepEqual(f.calls, Array.from({ length: 3 }, () => ['GET', '/webtty/coding-sessions/readiness']));
    assert.equal(f.input.listenerCount('data'), 0);
    assert.equal(f.output.listenerCount('resize'), 0);
});

test('quit while waiting stops polling and never proceeds to sessions', async t => {
    const f = fixture(t, [{ ok: true, ready: false, message: 'Preparing…' }]);
    const running = f.run();
    await new Promise(resolve => setImmediate(resolve));
    f.input.emit('data', Buffer.from('q'));
    assert.equal(await running, false);
    assert.equal(f.calls.length, 1);
    assert.equal(f.input.listenerCount('data'), 0);
});

test('temporary router failure waits, but authorization failure ends the wait', async t => {
    const denied = new RouterRequestError(401, { error: 'authentication_required' });
    const f = fixture(t, [new RouterRequestError(503, { error: 'edge_generation_changed' }), denied]);
    await assert.rejects(f.run(), error => error === denied);
    assert.match(f.rendered.join(''), /Waiting for the Ploinky Router/);
    assert.equal(f.calls.length, 2);
    assert.equal(f.input.listenerCount('data'), 0);
});

test('ready startup does not open a waiting selection', async t => {
    const f = fixture(t, [{ ok: true, ready: true }]);
    assert.equal(await f.run(), true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.input.listenerCount('data'), 0);
});
