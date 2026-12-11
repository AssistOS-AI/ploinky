import { readdir, readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';

function validUnits({ ticks, pageSize }) {
  if (!Number.isSafeInteger(ticks) || ticks <= 0 || !Number.isSafeInteger(pageSize) || pageSize <= 0) {
    throw new Error('invalid process accounting units');
  }
}

export function parseUptime(text) {
  const uptime = Number(text.trim().split(/\s+/, 1)[0]);
  if (!Number.isFinite(uptime) || uptime <= 0) throw new Error('invalid process uptime');
  return uptime;
}

export function processDisappeared(error) {
  return ['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error?.code);
}

export function formatProcessMetrics(stat, statm, uptime, ticks, pageSize) {
  const end = stat.lastIndexOf(')');
  const pid = Number(stat.slice(0, stat.indexOf(' ')));
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  const cpuTicks = Number(fields[11]) + Number(fields[12]);
  const started = Number(fields[19]);
  const rss = Number(statm.trim().split(/\s+/)[1]);
  if (end < 0 || !Number.isInteger(pid) || ![ppid, cpuTicks, started, rss].every(Number.isFinite)) {
    throw new Error('invalid process accounting');
  }
  const elapsed = uptime - started / ticks;
  const cpu = elapsed > 0 ? Math.floor((cpuTicks / ticks / elapsed) * 1000) / 10 : 0;
  return `${pid} ${ppid} ${cpu} ${rss * pageSize / 1024}`;
}

// An injected filesystem stays in its caller's process. Production reads run off the Router event loop.
async function snapshotWithAdapter({ ticks, pageSize, procRoot = '/proc', read = readFile, list = readdir }) {
  const [names, text] = await Promise.all([list(procRoot), read(`${procRoot}/uptime`, 'utf8')]);
  const uptime = parseUptime(text);
  const rows = [];
  for (const pid of names) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const [stat, statm] = await Promise.all(['stat', 'statm'].map(name => read(`${procRoot}/${pid}/${name}`, 'utf8')));
      rows.push(formatProcessMetrics(stat, statm, uptime, ticks, pageSize));
    } catch (error) {
      if (!processDisappeared(error)) throw error;
    }
  }
  return rows.join('\n');
}

function startWorker() {
  return new Worker(new URL('./workspaceLinuxProcessMetricsWorker.mjs', import.meta.url), {
    execArgv: [],
    env: {},
  });
}

export function createLinuxProcessMetricsReader({ spawn = startWorker, timeoutMs = 1000 } = {}) {
  let channel = null;
  let active = null;
  let waiting = null;
  let closed = false;

  function rejectJobs(error) {
    if (active) {
      clearTimeout(active.timer);
      active.reject(error);
      active = null;
    }
    if (waiting) {
      waiting.reject(error);
      waiting = null;
    }
  }

  function retire(state, error) {
    if (channel !== state || state.retiring) return;
    state.retiring = true;
    rejectJobs(error);
    // A replacement may start only after the worker's exit event.
    state.worker.terminate().catch(() => {});
  }

  function connect() {
    const worker = spawn();
    const state = { worker, retiring: false, seq: 0 };
    state.exit = new Promise(resolve => {
      worker.once('exit', () => {
        if (channel === state) {
          channel = null;
          rejectJobs(new Error('process metrics worker exited'));
        }
        resolve();
      });
    });
    worker.on('error', error => retire(state, error));
    worker.on('message', reply => {
      if (channel !== state || state.retiring) return;
      if (!active || reply?.id !== active.id || (typeof reply.rows !== 'string' && reply.failed !== true)) {
        retire(state, new Error('invalid process metrics worker reply'));
        return;
      }
      const job = active;
      clearTimeout(job.timer);
      active = null;
      if (reply.failed) job.reject(new Error('process metrics snapshot failed'));
      else job.resolve(reply.rows);
      if (waiting) {
        const next = waiting;
        waiting = null;
        send(next);
      } else {
        worker.unref();
      }
    });
    channel = state;
    return state;
  }

  function send(job) {
    let state;
    try {
      state = channel || connect();
      active = job;
      job.id = ++state.seq;
      state.worker.ref();
      job.timer = setTimeout(() => retire(state, new Error('process metrics snapshot timed out')), timeoutMs);
      state.worker.postMessage({ id: job.id, ...job.options });
    } catch (error) {
      if (state) retire(state, error);
      else job.reject(error);
    }
  }

  return {
    async snapshot(options) {
      validUnits(options);
      if (closed || channel?.retiring) throw new Error('process metrics reader unavailable');
      if (waiting) throw new Error('process metrics reader busy');
      const { ticks, pageSize, procRoot = '/proc' } = options;
      return new Promise((resolve, reject) => {
        const job = { options: { ticks, pageSize, procRoot }, resolve, reject };
        if (active) waiting = job;
        else send(job);
      });
    },
    async close() {
      closed = true;
      if (channel) {
        const state = channel;
        retire(state, new Error('process metrics reader closed'));
        await state.exit;
      }
    },
  };
}

const systemReader = createLinuxProcessMetricsReader();

export async function linuxProcessSnapshot(options) {
  if (!options.read && !options.list) return systemReader.snapshot(options);
  validUnits(options);
  return snapshotWithAdapter(options);
}
