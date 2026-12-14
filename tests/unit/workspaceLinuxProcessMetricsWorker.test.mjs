import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLinuxProcessMetricsReader } from '../../cli/server/workspaceLinuxProcessMetrics.js';

const units = { ticks: 100, pageSize: 4096 };

class FakeWorker extends EventEmitter {
  messages = [];
  running = true;
  referenced = false;
  ref() { this.referenced = true; }
  unref() { this.referenced = false; }
  postMessage(message) { this.messages.push(message); }
  reply(rows) { this.emit('message', { id: this.messages.at(-1).id, rows }); }
  async terminate() { this.running = false; }
}

function setup(timeoutMs = 1000) {
  const workers = [];
  const reader = createLinuxProcessMetricsReader({
    timeoutMs,
    spawn: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  return { reader, workers };
}

test('overlapping requests perform two distinct reads with a bounded queue and idle worker', async () => {
  const { reader, workers } = setup();
  const first = reader.snapshot(units);
  const next = reader.snapshot(units);
  await assert.rejects(reader.snapshot(units), /busy/);
  const [worker] = workers;
  assert.equal(worker.messages.length, 1);
  assert.equal(worker.referenced, true);
  worker.reply('first');
  assert.equal(await first, 'first');
  assert.equal(worker.messages.length, 2);
  assert.equal(worker.referenced, true);
  worker.reply('changed');
  assert.equal(await next, 'changed');
  assert.equal(worker.referenced, false);
  assert.notEqual(worker.messages[0].id, worker.messages[1].id);
  const close = reader.close();
  assert.equal(worker.running, false);
  worker.emit('exit', 0);
  await close;
});

for (const trigger of ['message', 'error', 'timeout', 'exit']) {
  test('worker recovery rejects queued reads on ' + trigger, async () => {
    const { reader, workers } = setup(trigger === 'timeout' ? 10 : 1000);
    const first = assert.rejects(reader.snapshot(units));
    const next = assert.rejects(reader.snapshot(units));
    const [worker] = workers;
    if (trigger === 'message') worker.emit('message', { id: -1, rows: '' });
    if (trigger === 'error') worker.emit('error', new Error('test failure'));
    if (trigger === 'exit') worker.emit('exit', 1);
    await Promise.all([first, next]);
    if (trigger !== 'exit') {
      assert.equal(worker.running, false);
      await assert.rejects(reader.snapshot(units), /unavailable/);
      worker.reply('late');
      assert.equal(workers.length, 1);
      worker.emit('exit', 1);
    }
    const last = reader.snapshot(units);
    assert.equal(workers.length, 2);
    worker.reply('stale worker');
    workers[1].reply('new worker');
    assert.equal(await last, 'new worker');
    const close = reader.close();
    workers[1].emit('exit', 0);
    await close;
  });
}

test('close rejects both readers and waits for worker exit', async () => {
  const { reader, workers } = setup();
  const first = assert.rejects(reader.snapshot(units), /closed/);
  const next = assert.rejects(reader.snapshot(units), /closed/);
  let stopped = false;
  const close = reader.close().then(() => { stopped = true; });
  await Promise.all([first, next]);
  await assert.rejects(reader.snapshot(units), /unavailable/);
  assert.equal(stopped, false);
  workers[0].emit('exit', 0);
  await close;
  await reader.close();
  assert.equal(stopped, true);
});

test('real worker reads fresh counters and recovers after unavailable proc data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-metrics-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reader = createLinuxProcessMetricsReader();
  t.after(() => reader.close());
  const snapshot = () => reader.snapshot({ ...units, procRoot: dir });
  await assert.rejects(snapshot(), /snapshot failed/);
  const fields = Array(22).fill('0');
  fields[0] = 'S'; fields[1] = '1'; fields[11] = '200'; fields[12] = '100'; fields[19] = '5000';
  await mkdir(join(dir, '10'));
  await mkdir(join(dir, '11'));
  await writeFile(join(dir, 'uptime'), '100.00 123.00\n');
  await writeFile(join(dir, '10/stat'), '10 (name ) with spaces) ' + fields.join(' '));
  await writeFile(join(dir, '10/statm'), '999 100 0');
  assert.equal(await snapshot(), '10 1 6 400');
  await writeFile(join(dir, '10/statm'), '999 10 0');
  assert.equal(await snapshot(), '10 1 6 40');
});
