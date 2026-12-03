import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerControlRelay } from '../../cli/utils/workerControlRelay.mjs';

test('MCP relay uses only the bound worker, monitors successful sends and does not replay operations', async () => {
    const inputs = [], sent = [], acknowledged = [];
    const requests = [
        { requestId: '1', operation: 'worker_status', arguments: {}, deadline: 100 },
        { requestId: '2', operation: 'worker_interrupt', arguments: {}, deadline: 100 },
        { requestId: '3', operation: 'worker_send', arguments: { message: 'Read tasks.md\nDo the work' }, deadline: 100 },
        { requestId: '4', operation: 'worker_send', arguments: { message: 'expired' }, deadline: 1 },
    ];
    const relay = createWorkerControlRelay({ now: () => 10,
        session: { supervisor: { controlId: 'control-1' }, worker: { terminalId: 'worker-1', interruptInput: '\u001b' } },
        monitor: { sent: () => sent.push(true), start() {}, stop() {} },
        api: async (route, body) => { assert.equal(route, 'control-poll'); assert.equal(body.id, 'control-1');
            acknowledged.push(...body.results); return { requests: requests.splice(0) }; },
        client: { json: async (method, url, body) => { inputs.push([method, url, body]); return { running: true, recentOutput: 'progress' }; } },
    });
    await relay.once(); await relay.once(); await relay.once();
    assert.equal(inputs.length, 4);
    assert.ok(inputs.every(([, url]) => url.startsWith('/webtty/sessions/worker-1/')));
    assert.equal(inputs[1][2].data, '\u001b');
    assert.equal(inputs[2][2].data, '\u001b');
    assert.equal(inputs[3][2].data, '\u001b[200~Read tasks.md\nDo the work\u001b[201~\r');
    assert.deepEqual(sent, [true]);
    assert.equal(acknowledged.length, 4);
    assert.match(acknowledged[3].result.error, /expired/u);
});

test('failed sends never arm monitoring', async () => {
    const relay = createWorkerControlRelay({ now: () => 1,
        session: { supervisor: { controlId: 'c' }, worker: { terminalId: 'w' } },
        monitor: { sent() { assert.fail('failed delivery was monitored'); } },
        api: async () => ({ requests: [{ requestId: 'a', deadline: 10, operation: 'worker_send', arguments: { message: 'go' } }] }),
        client: { json: async () => { throw new Error('gone'); } },
    });
    await relay.once();
});

test('monitor configuration uses the pair monitor and does not send terminal input', async () => {
    const settings = [], answers = [];
    let requests = [{ requestId: 'timer', deadline: 100, operation: 'worker_monitor', arguments: { interval_minutes: 30 } }];
    const relay = createWorkerControlRelay({ now: () => 1,
        session: { supervisor: { controlId: 'c' }, worker: { terminalId: 'w' } },
        monitor: { configure: args => { settings.push(args); return { active: false }; } },
        api: async (_route, body) => { answers.push(...body.results); const result = { requests }; requests = []; return result; },
        client: { json() { assert.fail('configuration must not write input'); } },
    });
    await relay.once(); await relay.once();
    assert.deepEqual(settings, [{ interval_minutes: 30 }]);
    assert.equal(answers[0].result.active, false);
});

test('a send that expires during interrupt never delivers the prompt or starts a timer', async () => {
    let clock = 1; const inputs = [];
    const relay = createWorkerControlRelay({ now: () => clock, interruptPause: async () => { clock = 11; },
        session: { supervisor: { controlId: 'c' }, worker: { terminalId: 'w', interruptInput: '\x1b' } },
        monitor: { sent() { assert.fail('not delivered'); } },
        api: async () => ({ requests: [{ requestId: 'send', deadline: 10, operation: 'worker_send', arguments: { message: 'go' } }] }),
        client: { json: async (_method, _url, body) => inputs.push(body.data) },
    });
    await relay.once(); assert.deepEqual(inputs, ['\x1b']);
});
