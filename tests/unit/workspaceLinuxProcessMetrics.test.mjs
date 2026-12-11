import test from 'node:test';
import assert from 'node:assert/strict';
import { linuxProcessSnapshot } from '../../cli/server/workspaceLinuxProcessMetrics.js';
import { aggregateProcessTreeMetrics } from '../../cli/server/workspaceProcessMetrics.js';
import { collectHostMetrics } from '../../cli/server/workspaceMetrics.js';

test('Linux process snapshot aggregates lifetime CPU and statm RSS, including descendants', async () => {
  const stat = (pid, name, ppid, user, system, start) => {
    const fields = Array(22).fill('0');
    fields[0] = 'S'; fields[1] = String(ppid); fields[11] = String(user); fields[12] = String(system); fields[19] = String(start);
    return `${pid} (${name}) ${fields.join(' ')}`;
  };
  const files = {
    '/proc/uptime': '100.00 123.00',
    '/proc/10/stat': stat(10, 'name ) with spaces', 1, 200, 100, 5000), '/proc/10/statm': '999 100 0',
    '/proc/11/stat': stat(11, 'child', 10, 100, 0, 7500), '/proc/11/statm': '999 50 0',
  };
  const read = async (path) => {
    if (files[path] !== undefined) return files[path];
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  };
  const snapshot = await linuxProcessSnapshot({ ticks: 100, pageSize: 4096, read, list: async () => ['10', '11', '12', 'self'] });
  assert.deepEqual(aggregateProcessTreeMetrics(snapshot, [10]).get(10), { available: true, cpuPercent: 10, memoryBytes: 150 * 4096 });
  await assert.rejects(linuxProcessSnapshot({ ticks: 0, pageSize: 4096, read, list: async () => [] }));
});

test('host collector uses ps on unsupported platforms or Linux snapshot failure', async () => {
  const states = [{ runtime: 'container', containerName: 'a', state: { running: true, pid: 10 } }];
  let calls = 0;
  const exec = async (cmd, args) => { calls++; assert.equal(cmd, 'ps'); assert.deepEqual(args, ['-Ao', 'pid=,ppid=,%cpu=,rss=']); return { stdout: '10 1 1.5 100\n11 10 2.0 200' }; };
  const expected = { available: true, cpuPercent: 3.5, memoryBytes: 300 * 1024 };
  const failure = { platform: 'linux', units: async () => ({ ticks: 100, pageSize: 4096 }), snapshot: async () => { throw new Error('unavailable'); }, exec };
  assert.deepEqual((await collectHostMetrics(states, new Map(), failure)).get(10), expected);
  assert.deepEqual((await collectHostMetrics(states, new Map(), { ...failure, platform: 'darwin' })).get(10), expected);
  assert.equal(calls, 2);
  await collectHostMetrics(states, new Map([['a', { available: true }]]), failure);
  assert.equal(calls, 2);
});
