import assert from 'node:assert/strict';
import test from 'node:test';
import { createReaderGate } from '../../cli/server/workspaceProcesses/readerGate.mjs';

test('disk batches obey global and owner limits and discard guarded queued work', async () => {
    const pending = [];
    const dispatched = [];
    const gate = createReaderGate({ reader: { sampleDisk: (request) => new Promise((resolve) => pending.push({ request, resolve })) } });
    const call = (owner, guard = () => true) => gate.sampleDisk({ owner }, guard, { onDispatch: () => dispatched.push(owner) });
    const first = call('a');
    const second = call('a');
    const third = call('b');
    const cancelled = call('c', () => false).catch((error) => error.code);
    assert.deepEqual(dispatched, ['a', 'b']);
    pending[0].resolve(['first']);
    assert.deepEqual(await first, ['first']);
    assert.deepEqual(dispatched, ['a', 'b', 'a']);
    pending[1].resolve(['third']);
    assert.equal(await cancelled, 'cancelled');
    pending[2].resolve(['second']);
    assert.deepEqual(await Promise.all([second, third]), [['second'], ['third']]);
});
