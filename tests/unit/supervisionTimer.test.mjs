import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupervisionCourier } from '../../cli/utils/supervisionCourier.mjs';

test('courier only resets the service timer after delivery; supervisor cannot configure it', async () => {
    let sent = 0;
    const notices = [];
    const monitor = createSupervisionCourier({ onSent: () => sent++, readResults: () => '', notifySupervisor: text => notices.push(text) });
    assert.equal(monitor.configure, undefined); assert.equal(monitor.userMessage, undefined);
    await monitor.sent(); await monitor.once(); assert.equal(sent, 1); assert.deepEqual(notices, []);
});

test('stopping results monitoring invalidates an in-flight read', async () => {
    let read = () => ''; const notices = [];
    const monitor = createSupervisionCourier({ readResults: () => read(), notifySupervisor: text => notices.push(text) });
    await monitor.sent();
    let release; read = () => new Promise(resolve => { release = resolve; });
    const pass = monitor.once(); monitor.stop(); release('new result'); await pass;
    assert.deepEqual(notices, []);
});
