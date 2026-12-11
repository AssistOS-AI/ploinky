import { readdirSync, readFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { formatProcessMetrics, parseUptime, processDisappeared } from './workspaceLinuxProcessMetrics.js';

parentPort.on('message', ({ id, procRoot, ticks, pageSize }) => {
  try {
    const uptime = parseUptime(readFileSync(`${procRoot}/uptime`, 'utf8'));
    const rows = [];
    for (const pid of readdirSync(procRoot)) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const stat = readFileSync(`${procRoot}/${pid}/stat`, 'utf8');
        const statm = readFileSync(`${procRoot}/${pid}/statm`, 'utf8');
        rows.push(formatProcessMetrics(stat, statm, uptime, ticks, pageSize));
      } catch (error) {
        if (!processDisappeared(error)) throw error;
      }
    }
    parentPort.postMessage({ id, rows: rows.join('\n') });
  } catch {
    parentPort.postMessage({ id, failed: true });
  }
});
