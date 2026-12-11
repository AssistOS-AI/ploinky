import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { collectAgentRuntimeStatesAsync } from '../sandbox/agentRuntimeState.js';
import { collectLiveAgentContainersStrictAsync, getAgentsRegistry } from '../sandbox/docker/containerRegistry.js';
import { getRuntime } from '../sandbox/docker/common.js';
import { applyRuntimeReadinessProjection } from '../utils/noWaitReadiness.js';
import { aggregateProcessTreeMetrics, hostMetricsFallbackPids } from './workspaceProcessMetrics.js';
import { linuxProcessSnapshot } from './workspaceLinuxProcessMetrics.js';
import { AppliedLimitsCache, parseMemoryUsage, limitsUsage } from './workspaceMetricsLimits.mjs';
import { readAppliedObservation } from '../sandbox/hardwareLimits/runtimeState.mjs';
import { readBoxHardwareContext } from '../sandbox/hardwareLimits/context.mjs';
import { readRoutingConfig } from './routingFile.js';
import { availabilityForcesNotReady, metricHardwareAvailability } from './workspaceMetricsAvailability.mjs';
import { readStoreAvailabilityProjections } from './hardwareAvailabilityProjections.mjs';

const RECONCILE_INTERVAL_MS = 5_000;
// How long a successful Apply waits for a metrics reconcile that started after it: the reconcile re-inspects every running container in
// sequence, each with a 5 s limit (workspaceMetricsLimits.mjs), so a nested Box can need several seconds.
export const POST_APPLY_STATUS_WAIT_MS = 10_000;
export const RECONCILE_FAILURE_BACKOFF_MS = 250;
const SAMPLE_INTERVAL_MS = 2_000;
const execFileAsync = promisify(execFile);
let linuxAccountingUnits;

function accountingUnits() {
  if (!linuxAccountingUnits) linuxAccountingUnits = Promise.all(['CLK_TCK', 'PAGESIZE'].map(async (name) => {
    const { stdout } = await execFileAsync('getconf', [name], { encoding: 'utf8' });
    const value = Number(stdout.trim());
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('invalid process accounting units');
    return value;
  })).then(([ticks, pageSize]) => ({ ticks, pageSize })).catch(() => null);
  return linuxAccountingUnits;
}

function parsePercent(value) {
  const parsed = Number.parseFloat(String(value || '').replace('%', '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseBytes(value) {
  const raw = String(value || '').split('/')[0].trim();
  const match = raw.match(/^([\d.]+)\s*([kmgt]?i?b)?$/i);
  if (!match) return 0;
  const factors = { b: 1, kb: 1e3, kib: 1024, mb: 1e6, mib: 1024 ** 2, gb: 1e9, gib: 1024 ** 3, tb: 1e12, tib: 1024 ** 4 };
  return Number(match[1]) * (factors[String(match[2] || 'b').toLowerCase()] || 1);
}

export async function collectHostMetrics(states, containerMetrics, { platform = process.platform, units = accountingUnits, snapshot = linuxProcessSnapshot, exec = execFileAsync } = {}) {
  const pids = hostMetricsFallbackPids(states, containerMetrics);
  if (!pids.length) return new Map();
  let stdout = '';
  if (platform === 'linux') {
    try {
      const accounting = await units();
      if (accounting) return aggregateProcessTreeMetrics(await snapshot(accounting), pids);
    } catch (_) {}
  }
  try {
    ({ stdout = '' } = await exec('ps', ['-Ao', 'pid=,ppid=,%cpu=,rss='], { encoding: 'utf8' }));
  } catch (_) {
    return new Map();
  }
  return aggregateProcessTreeMetrics(stdout, pids);
}

function publicRuntimeEntry(entry, metrics) {
  const running = Boolean(entry?.state?.running);
  return {
    containerName: String(entry?.containerName || ''),
    // The container this state was read from: a reader of the snapshot can tell the current container from an earlier one of the same name.
    containerId: /^[a-f0-9]{64}$/.test(String(entry?.containerId || '')) ? String(entry.containerId) : '',
    // The engine's own running bit, whatever the readiness projection says of the state.
    engineRunning: entry?.engineRunning === true,
    agentName: String(entry?.agentName || '-'),
    repoName: String(entry?.repoName || '-'),
    runtime: String(entry?.runtime || 'container'),
    enabled: Boolean(entry?.enabled),
    state: {
      status: String(entry?.state?.status || 'unknown'),
      running,
      ready: typeof entry?.state?.ready === 'boolean' ? entry.state.ready : running,
    },
    metrics,
  };
}

export class WorkspaceMetricsMonitor extends EventEmitter {
  // The readers default to the real ones; tests inject only what the engine and the host would answer.
  constructor({ readRegistry = getAgentsRegistry, collectContainers = null, runtimeStateOptions = {}, readHardwareContext = readBoxHardwareContext, readRouting = readRoutingConfig, readStoreProjections = readStoreAvailabilityProjections, containerStats = true } = {}) {
    super();
    this.readRegistry = readRegistry;
    // Strict by default: an engine read that fails rejects, so the reconcile fails instead of publishing "no container".
    this.collectContainers = collectContainers;
    this.liveCollector = collectContainers || collectLiveAgentContainersStrictAsync;
    this.runtimeStateOptions = runtimeStateOptions;
    this.readHardwareContext = readHardwareContext;
    this.readRouting = readRouting;
    this.readStoreProjections = readStoreProjections;
    this.containerStats = containerStats;
    this.reconcilePromise = null;
    this.completedReconcileStartedAt = 0;
    this.lastReconcileOk = null;
    // When the engine read behind `states` STARTED (epoch ms; 0 before the first). A snapshot says nothing about what happened after that,
    // however late it is published.
    this.statesReadStartedAt = 0;
    this.setMaxListeners(0);
    this.states = [];
    this.containerMetrics = new Map();
    this.statsProcess = null;
    this.activeContainerKey = '';
    this.statsUnsupportedKey = '';
    this.routerCpu = null;
    this.hostMetrics = new Map();
    this.latest = null;
    this.reconcileInFlight = false;
    this.sampleInFlight = false;
    this.hardwareEnabled = false;
    this.hardwareAvailability = new Map();
    this.appliedLimits = new AppliedLimitsCache({
      inspect: async (target) => {
        const { stdout } = await execFileAsync(getRuntime(), ['container', 'inspect', target], { encoding: 'utf8', timeout: 5_000, maxBuffer: 1024 * 1024 });
        const records = JSON.parse(stdout);
        if (!Array.isArray(records) || records.length !== 1) throw new Error('ambiguous metrics identity');
        return records[0];
      },
      readVerified: readAppliedObservation,
    });
    this.sampleTimer = null;
    this.reconcileTimer = null;
  }

  // Observation starts explicitly (the Router at boot) or with the first
  // subscriber, never on import: importing a module that reads the latest
  // snapshot must not query the container engine or arm timers.
  start() {
    if (this.reconcileTimer) return this;
    void this.reconcile();
    this.sampleTimer = setInterval(() => void this.sample(), SAMPLE_INTERVAL_MS);
    this.reconcileTimer = setInterval(() => void this.reconcile(), RECONCILE_INTERVAL_MS);
    this.sampleTimer.unref?.();
    this.reconcileTimer.unref?.();
    return this;
  }

  get started() { return Boolean(this.reconcileTimer); }

  runningContainerNames() {
    return this.states
      .filter((entry) => !['bwrap', 'seatbelt'].includes(entry.runtime) && entry.state?.running)
      .map((entry) => entry.containerName)
      .filter(Boolean)
      .sort();
  }

  async reconcile() {
    if (this.reconcileInFlight) return this.reconcilePromise;
    this.reconcileInFlight = true;
    const startedAt = Date.now();
    this.reconcilePromise = this.runReconcile(startedAt);
    return this.reconcilePromise;
  }

  // Resolves once a reconcile that STARTED strictly after `since` (epoch ms) has completed and published, or `boundMs` has passed. One
  // already in flight that began earlier does not count: it may have read the engine before the change the caller made.
  //
  // It never occupies the event loop: every turn yields a macrotask (timers, I/O and the interval reconcile keep running), and after a
  // reconcile that failed the next attempt waits RECONCILE_FAILURE_BACKOFF_MS instead of starting at once (a reconcile that fails before
  // any I/O settles in microtasks, and would otherwise be repeated, and published, as fast as the CPU allows).
  async reconcileAfter(since, boundMs = POST_APPLY_STATUS_WAIT_MS) {
    const deadline = Date.now() + boundMs;
    const waitFor = (promise, ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); Promise.resolve(promise).finally(() => { clearTimeout(timer); resolve(); }); });
    // At most this many reconciles are started for one wait, so the snapshot is published a bounded number of times.
    const maxAttempts = 2 + Math.ceil(boundMs / RECONCILE_FAILURE_BACKOFF_MS); let attempts = 0;
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(ms, deadline - Date.now()))));
    while (Date.now() < deadline) {
      if (this.completedReconcileStartedAt > since) return { fresh: true };
      const failedBefore = this.lastReconcileOk === false;
      if (this.reconcileInFlight) await waitFor(this.reconcilePromise, Math.max(1, deadline - Date.now()));
      else {
        // The previous reconcile failed: let the interval or the backoff come before another attempt.
        if (failedBefore || attempts >= maxAttempts) await pause(RECONCILE_FAILURE_BACKOFF_MS);
        if (Date.now() >= deadline || this.completedReconcileStartedAt > since) continue;
        if (attempts >= maxAttempts) continue;
        attempts += 1;
        await waitFor(this.reconcile(), Math.max(1, deadline - Date.now()));
      }
      await pause(0);
    }
    return { fresh: this.completedReconcileStartedAt > since };
  }

  async runReconcile(startedAt) {
    let completed = false;
    try {
      const registry = this.readRegistry() || {};
      const states = await collectAgentRuntimeStatesAsync({ registry, ...this.runtimeStateOptions, collectContainers: this.liveCollector });
      this.states = applyRuntimeReadinessProjection(states, registry);
      this.statesReadStartedAt = startedAt;
      this.hardwareEnabled = this.readHardwareContext().gate === 'on';
      if (this.hardwareEnabled) {
        const routing = this.readRouting();
        const storeProjections = this.readStoreProjections();
        this.hardwareAvailability = new Map(this.states.map((entry) => [entry.containerName, metricHardwareAvailability(entry, registry[entry.containerName], routing, storeProjections)]));
      }
      if (this.hardwareEnabled) await this.appliedLimits.reconcile(this.states.map((entry) => ({
        ...entry,
        containerId: entry.containerId || entry.state?.containerId || '',
        registryContainerId: registry[entry.containerName]?.containerId || '',
        instanceId: registry[entry.containerName]?.instanceId,
        enableGeneration: registry[entry.containerName]?.enableGeneration,
      })));
      completed = true;
    } catch (_) {
      this.lastReconcileOk = false;
      this.publish();
      return;
    } finally {
      this.reconcileInFlight = false;
    }
    this.lastReconcileOk = true;
    const names = this.runningContainerNames();
    const key = names.join('\0');
    if (key !== this.activeContainerKey) this.statsUnsupportedKey = '';
    if (this.containerStats && this.statsUnsupportedKey !== key && (key !== this.activeContainerKey || (!this.statsProcess && names.length))) {
      this.startContainerStats(names);
    }
    this.publish();
    if (completed) this.completedReconcileStartedAt = startedAt;
  }

  async sample() {
    if (this.sampleInFlight) return;
    this.sampleInFlight = true;
    try {
      this.hostMetrics = await collectHostMetrics(this.states, this.containerMetrics);
      this.publish();
    } finally {
      this.sampleInFlight = false;
    }
  }

  startContainerStats(names) {
    if (this.statsProcess) {
      try { this.statsProcess.kill('SIGTERM'); } catch (_) {}
    }
    this.statsProcess = null;
    this.activeContainerKey = names.join('\0');
    this.containerMetrics = new Map();
    if (!names.length) {
      this.statsUnsupportedKey = '';
      return;
    }
    let runtime;
    try { runtime = getRuntime(); } catch (_) { return; }
    const child = spawn(runtime, ['stats', '--format', '{{json .}}', ...names], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.statsProcess = child;
    let buffer = '';
    let errorOutput = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const value = JSON.parse(line);
          const name = String(value.Name || value.Container || value.ID || '').trim();
          if (!name) continue;
          this.containerMetrics.set(name, {
            available: true,
            cpuPercent: parsePercent(value.CPUPerc || value.CPU),
            memoryBytes: parseBytes(value.MemUsage || value.Mem),
            ...(this.hardwareEnabled ? { memoryLimitBytes: parseMemoryUsage(value.MemUsage || value.Mem).memoryLimitBytes } : {}),
          });
        } catch (_) {}
      }
    });
    child.stderr.on('data', (chunk) => {
      errorOutput = `${errorOutput}${chunk.toString('utf8')}`.slice(-16 * 1024);
    });
    child.on('error', () => {
      if (this.statsProcess === child) {
        this.statsProcess = null;
        this.activeContainerKey = '';
      }
    });
    child.on('close', () => {
      if (this.statsProcess === child) {
        this.statsProcess = null;
        if (/did not create a cgroup|does not have a cgroup/i.test(errorOutput)) {
          this.statsUnsupportedKey = this.activeContainerKey;
        } else {
          this.activeContainerKey = '';
        }
      }
    });
  }

  routerMetrics() {
    const usage = process.cpuUsage();
    const now = process.hrtime.bigint();
    let cpuPercent = 0;
    if (this.routerCpu) {
      const elapsedMicros = Number(now - this.routerCpu.time) / 1_000;
      const usedMicros = (usage.user - this.routerCpu.usage.user) + (usage.system - this.routerCpu.usage.system);
      cpuPercent = elapsedMicros > 0 ? (usedMicros / elapsedMicros) * 100 : 0;
    }
    this.routerCpu = { usage, time: now };
    return { available: true, cpuPercent, memoryBytes: process.memoryUsage().rss };
  }

  publish() {
    const routerMetrics = this.routerMetrics();
    const unavailable = { available: false, cpuPercent: 0, memoryBytes: 0 };
    const runtimes = this.states.map((entry) => {
      let metrics = unavailable;
      if (!['bwrap', 'seatbelt'].includes(entry.runtime) && entry.state?.running) {
        metrics = this.containerMetrics.get(entry.containerName)
          || this.hostMetrics.get(Number(entry.state.pid))
          || unavailable;
      }
      if (['bwrap', 'seatbelt'].includes(entry.runtime) && entry.state?.running) metrics = this.hostMetrics.get(Number(entry.state.pid)) || unavailable;
      const projected = publicRuntimeEntry(entry, metrics);
      const limits = this.hardwareEnabled ? this.appliedLimits.values.get(entry.containerName) : null;
      if (limits) {
        projected.limits = limits;
        projected.metrics = limitsUsage(metrics, limits);
      }
      const hardware = this.hardwareEnabled ? this.hardwareAvailability.get(entry.containerName) : null;
      if (hardware) {
        Object.assign(projected, hardware);
        if (availabilityForcesNotReady(hardware.availability)) projected.state.ready = false;
      }
      return projected;
    });
    const total = runtimes.reduce((sum, entry) => ({
      cpuPercent: sum.cpuPercent + (entry.metrics.available ? entry.metrics.cpuPercent : 0),
      memoryBytes: sum.memoryBytes + (entry.metrics.available ? entry.metrics.memoryBytes : 0),
    }), { cpuPercent: routerMetrics.cpuPercent, memoryBytes: routerMetrics.memoryBytes });
    this.latest = {
      ok: true,
      sampledAt: new Date().toISOString(),
      // The last engine read failed: `runtimes` are those of the last read that succeeded, kept and not replaced by an empty set.
      readFailed: this.lastReconcileOk === false,
      readStartedAt: this.statesReadStartedAt ? new Date(this.statesReadStartedAt).toISOString() : null,
      router: { status: 'running', pid: process.pid, metrics: routerMetrics },
      runtimes,
      total,
    };
    this.emit('snapshot', this.latest);
  }

  subscribe(listener) {
    this.start();
    const safeListener = (snapshot) => {
      try { listener(snapshot); } catch (_) {}
    };
    this.on('snapshot', safeListener);
    if (this.latest) safeListener(this.latest);
    return () => this.off('snapshot', safeListener);
  }
}

export const workspaceMetricsMonitor = new WorkspaceMetricsMonitor();
