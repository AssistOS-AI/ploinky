import test from 'node:test';
import assert from 'node:assert/strict';

import { aggregateProcessTreeMetrics } from '../../cli/server/workspaceProcessMetrics.js';

test('process-tree metrics aggregate the entrypoint and every descendant', () => {
  const metrics = aggregateProcessTreeMetrics(`
    10 1 1.5 100
    11 10 2.0 200
    12 11 3.5 300
    20 1 9.0 900
  `, [10]);

  assert.deepEqual(metrics.get(10), {
    available: true,
    cpuPercent: 7,
    memoryBytes: 600 * 1024,
  });
  assert.equal(metrics.has(20), false);
});

test('process-tree metrics omit a root PID that is not visible to ps', () => {
  const metrics = aggregateProcessTreeMetrics('10 1 1.5 100', [99]);
  assert.equal(metrics.has(99), false);
});

test('fallback collection includes only running host runtimes and containers without stats', async () => {
  const { hostMetricsFallbackPids } = await import('../../cli/server/workspaceProcessMetrics.js');
  const running = (pid) => ({ running: true, pid });
  const states = [
    { runtime: 'container', containerName: 'with-stats', state: running(10) },
    { runtime: 'container', containerName: 'without-stats', state: running(20) },
    { runtime: 'bwrap', containerName: 'host', state: running(30) },
    { runtime: 'seatbelt', containerName: 'stopped', state: { running: false, pid: 40 } },
  ];
  const stats = new Map([['with-stats', { available: true }], ['host', { available: true }]]);
  assert.deepEqual(hostMetricsFallbackPids(states, stats), [20, 30]);
  assert.deepEqual(hostMetricsFallbackPids(states, new Map()), [10, 20, 30]);
});
