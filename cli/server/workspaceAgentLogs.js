// Read-only agent output for the private `workspace-logs` operation.
//
// The Router already owns the proofs that tie one log source to one exact agent
// instance, so it stays the only reader. Every response is a bounded tail that
// is never retained: OCI output comes from the engine by immutable container
// id, sandbox output from the process-specific file, and output of a pending or
// failed no-wait start from its run-scoped startup log.
//
// This runs inside the long-lived Router process. Engine calls are asynchronous,
// bounded by a deadline, and limited to a small number of concurrent reads; a
// leaked slot would leave every later read answering `busy`. No engine stderr,
// file path, or internal error message ever reaches a response or a thrown
// message.

import fsDefault from 'node:fs';
import pathDefault from 'node:path';
import { execFile as execFileDefault } from 'node:child_process';

import {
    IMMUTABLE_CONTAINER_ID,
    SUPPORTED_LOG_RUNTIMES,
    openVerifiedLogFile,
    runRuntimeLogs as runRuntimeLogsDefault,
} from '../commands/logUtils.js';
import { NO_WAIT_DIR_NAME, noWaitRunScopedLogName } from '../commands/noWaitPaths.js';
import {
    createNoWaitRunBinding as createNoWaitRunBindingDefault,
    observeBoundNoWaitRun as observeBoundNoWaitRunDefault,
    readNoWaitRunMarker as readNoWaitRunMarkerDefault,
} from '../commands/noWaitLogObserver.js';
import { isCanaryRecord } from '../sandbox/canaryRecord.mjs';
import { proveExactOciLogSource } from '../sandbox/docker/containerOwnership.js';
import { workspaceNetworkIdentity } from '../sandbox/networkIdentity.js';
import {
    SANDBOX_LOG_RUNTIMES,
    assertSafeContainerName,
    proveSandboxLogSource,
    sandboxLogIdentityDigest,
} from '../sandbox/sandboxLogFiles.js';
import { readAgentRegistrySnapshot } from '../utils/agentRegistrySnapshot.js';
import { RESERVED_AGENT_REGISTRY_KEYS } from '../utils/agentRegistryResolver.js';
import { LOGS_DIR, RUNNING_DIR } from '../utils/config.js';
import {
    AGENT_LOG_LINE_LIMIT,
    AGENT_LOG_MASK_INPUT_LIMIT,
    boundAgentLogLines,
    createAgentLogCollector,
    cutText,
    maskAgentLogLine,
    mergeAgentLogRecords,
    parseAgentLogRecord,
    readLastLinesAsync,
    withVerifiedDescriptor,
} from './workspaceAgentLogLines.js';

export {
    AGENT_LOG_LINE_LIMIT,
    AGENT_LOG_MASK_INPUT_LIMIT,
    boundAgentLogLines,
    createAgentLogCollector,
    maskAgentLogLine,
    mergeAgentLogRecords,
    parseAgentLogRecord,
    readLastLinesAsync,
};

export const AGENT_LOG_DEFAULT_LINES = 500;
export const AGENT_LOG_MAX_LINES = 5000;
export const AGENT_LOG_DEFAULT_MAX_BYTES = 1024 * 1024;
export const AGENT_LOG_MIN_MAX_BYTES = 64 * 1024;
export const AGENT_LOG_MAX_MAX_BYTES = 2 * 1024 * 1024;
export const AGENT_LOG_ID_MAX_LENGTH = 255;
export const AGENT_LOG_SUMMARY_LIMIT = 2000;
export const AGENT_LOG_CONCURRENCY = 2;
export const AGENT_LOG_DEADLINE_MS = 10_000;
export const AGENT_LOG_INSPECT_TIMEOUT_MS = 5_000;
export const AGENT_LOG_INSPECT_MAX_BUFFER = 4 * 1024 * 1024;
// How long a SIGKILLed inspect child may take to close before the read stops
// waiting for it; the same bound the runtime log supervisor uses.
export const AGENT_LOG_INSPECT_KILL_GRACE_MS = 1_000;

export const AGENT_LOG_MESSAGES = Object.freeze({
    unsupportedAction: 'Unsupported workspace log action for agent source.',
    invalidRequest: 'Invalid agent log request.',
    registryUnreadable: 'Agents registry is unreadable.',
    failed: 'Agent log operation failed.',
});

const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const NO_CAPABILITIES = Object.freeze({ streams: false, timestamps: false });
const UNAVAILABLE_REASONS = new Set([
    'agent_not_found',
    'no_runtime_instance',
    'container_missing',
    'ownership_unproven',
    'log_not_recorded',
    'unsupported_runtime',
]);
const RETRYABLE_REASONS = Object.freeze({
    agent_not_found: false,
    no_runtime_instance: true,
    container_missing: true,
    ownership_unproven: true,
    log_not_recorded: false,
    unsupported_runtime: false,
    changed: true,
    busy: true,
    timeout: true,
    engine_error: true,
    output_too_large: false,
    registry_unreadable: true,
});

class AgentLogRequestError extends Error {}

function requestError(message) {
    return new AgentLogRequestError(message);
}

export function createAgentLogState() {
    return { active: 0, inFlight: new Map() };
}

const defaultState = createAgentLogState();


// ---------------------------------------------------------------------------
// Response shapes
// ---------------------------------------------------------------------------

function baseItem(fields) {
    return {
        state: 'error',
        reason: null,
        retryable: true,
        kind: null,
        sourceId: null,
        lines: [],
        truncated: false,
        running: null,
        capabilities: { ...NO_CAPABILITIES },
        masking: 'basic',
        ...fields,
    };
}

function reasonItem(reason) {
    return baseItem({
        state: UNAVAILABLE_REASONS.has(reason) ? 'unavailable' : 'error',
        reason,
        retryable: RETRYABLE_REASONS[reason],
    });
}

function availableItem({ sourceId, lines, truncated, running, timestamps }) {
    return baseItem({
        state: 'available',
        retryable: false,
        kind: 'runtime',
        sourceId,
        lines,
        truncated,
        running: running === true,
        capabilities: { streams: timestamps, timestamps },
    });
}

function startupItem(observation, sourceId, bounded) {
    const failed = observation.state === 'failed';
    const item = baseItem({
        state: failed ? 'failed' : 'starting',
        retryable: !failed,
        kind: 'startup',
        sourceId,
        lines: bounded.lines,
        truncated: bounded.truncated,
    });
    if (failed) item.summary = startupFailureSummary(observation.status);
    return item;
}

// The worker's failure message is a redacted but arbitrary exception message
// that can name paths or carry engine text, so only its allowlisted phase
// selects one fixed sentence. The startup lines carry the detail.
const STARTUP_FAILURE_SUMMARIES = Object.freeze({
    admission: 'The agent was not admitted to start.',
    spawn: 'The agent process could not be started.',
    launch: 'The agent failed while it was launching.',
    readiness: 'The agent did not become ready.',
});

function startupFailureSummary(status) {
    const phase = typeof status?.phase === 'string' ? status.phase.trim() : '';
    const summary = Object.hasOwn(STARTUP_FAILURE_SUMMARIES, phase)
        ? STARTUP_FAILURE_SUMMARIES[phase]
        : 'The agent did not start.';
    return cutText(summary, AGENT_LOG_SUMMARY_LIMIT);
}

function response(agent, item) {
    return { ok: true, source: 'agent', agent, item };
}

function text(value) {
    return typeof value === 'string' ? value : '';
}

function statusIndex(snapshot) {
    const index = new Map();
    const runtimes = Array.isArray(snapshot?.runtimes) ? snapshot.runtimes : [];
    for (const entry of runtimes) {
        const state = entry?.state;
        if (typeof entry?.containerName !== 'string' || !state || typeof state.status !== 'string'
            || typeof state.running !== 'boolean' || typeof state.ready !== 'boolean') continue;
        index.set(entry.containerName, { status: state.status, running: state.running, ready: state.ready });
    }
    return index;
}

function projectAgent(id, record, statuses) {
    const alias = typeof record.alias === 'string' && record.alias ? record.alias : null;
    return {
        id,
        agentName: text(record.agentName),
        repoName: text(record.repoName),
        alias,
        runtime: text(record.runtime),
        canaryOf: typeof record.canaryOf === 'string' ? record.canaryOf : null,
        // The metrics projection skips canaries, so a canary never borrows the
        // status of a same-named primary.
        status: isCanaryRecord(record) ? null : (statuses.get(id) || null),
    };
}

function compareText(left, right) {
    if (left < right) return -1;
    return left > right ? 1 : 0;
}

function compareAgents(left, right) {
    return compareText(left.repoName, right.repoName)
        || compareText(left.alias || left.agentName, right.alias || right.agentName)
        || compareText(left.id, right.id);
}

function isAgentRecord(record) {
    return Boolean(record) && typeof record === 'object' && !Array.isArray(record) && record.type === 'agent';
}

function agentEntries(registry) {
    return Object.keys(registry)
        .filter((key) => !RESERVED_AGENT_REGISTRY_KEYS.has(key) && isAgentRecord(registry[key]))
        .map((key) => [key, registry[key]]);
}

function ownAgentRecord(registry, id) {
    if (RESERVED_AGENT_REGISTRY_KEYS.has(id) || !Object.hasOwn(registry, id)) return null;
    return isAgentRecord(registry[id]) ? registry[id] : null;
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

async function defaultMetricsSnapshot() {
    // Only the latest published snapshot is read; subscribing would start the
    // metrics loop.
    const { workspaceMetricsMonitor } = await import('./workspaceMetrics.js');
    return workspaceMetricsMonitor.latest;
}

async function defaultIsSandboxRunning(containerName, record) {
    const fleet = await import('../sandbox/bwrap/bwrapFleet.js');
    return fleet.isBwrapProcessRunning(containerName, fleet.registeredRuntimeTuple(record) || undefined);
}

function resolveDependencies(deps = {}) {
    const workspaceRoot = typeof deps.workspaceRoot === 'string' && deps.workspaceRoot.trim()
        ? pathDefault.resolve(deps.workspaceRoot)
        : '';
    const ploinkyDir = workspaceRoot ? pathDefault.join(workspaceRoot, '.ploinky') : '';
    return {
        state: deps.state || defaultState,
        readRegistry: deps.readRegistrySnapshot
            || (() => readAgentRegistrySnapshot(workspaceRoot ? { workspaceRoot } : {})),
        logsDir: deps.logsDir || (ploinkyDir ? pathDefault.join(ploinkyDir, 'logs') : LOGS_DIR),
        runningDir: deps.runningDir || (ploinkyDir ? pathDefault.join(ploinkyDir, 'running') : RUNNING_DIR),
        workspaceIdentity: deps.workspaceIdentity
            || (workspaceRoot ? () => workspaceNetworkIdentity(workspaceRoot) : workspaceNetworkIdentity),
        fsApi: deps.fsApi || fsDefault,
        execFileImpl: deps.execFileImpl || execFileDefault,
        runRuntimeLogs: deps.runRuntimeLogs || runRuntimeLogsDefault,
        spawnImpl: deps.spawnImpl,
        childSetTimeoutImpl: deps.childSetTimeoutImpl,
        childClearTimeoutImpl: deps.childClearTimeoutImpl,
        nowMs: deps.nowMs || Date.now,
        setTimeoutImpl: deps.setTimeoutImpl || setTimeout,
        clearTimeoutImpl: deps.clearTimeoutImpl || clearTimeout,
        deadlineMs: Number.isSafeInteger(deps.deadlineMs) && deps.deadlineMs > 0
            ? deps.deadlineMs
            : AGENT_LOG_DEADLINE_MS,
        metricsSnapshot: deps.metricsSnapshot || defaultMetricsSnapshot,
        isSandboxRunning: deps.isSandboxRunning || defaultIsSandboxRunning,
        readNoWaitRunMarker: deps.readNoWaitRunMarker || readNoWaitRunMarkerDefault,
        createNoWaitRunBinding: deps.createNoWaitRunBinding || createNoWaitRunBindingDefault,
        observeBoundNoWaitRun: deps.observeBoundNoWaitRun || observeBoundNoWaitRunDefault,
        inspectTimeoutMs: Number.isSafeInteger(deps.inspectTimeoutMs) && deps.inspectTimeoutMs > 0
            ? deps.inspectTimeoutMs
            : AGENT_LOG_INSPECT_TIMEOUT_MS,
        inspectKillGraceMs: AGENT_LOG_INSPECT_KILL_GRACE_MS,
        maskClock: deps.maskClock,
        maskYield: deps.maskYield,
        maskBudgetMs: Number.isSafeInteger(deps.maskBudgetMs) && deps.maskBudgetMs > 0 ? deps.maskBudgetMs : undefined,
        proveWorkerProcess: deps.proveWorkerProcess,
        noWaitTimeouts: deps.noWaitTimeouts,
    };
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

function requestInteger(value, fallback, minimum, maximum) {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw requestError(AGENT_LOG_MESSAGES.invalidRequest);
    }
    return value;
}

function validateGetRequest(input) {
    const agent = input.agent;
    if (typeof agent !== 'string' || agent.length < 1 || agent.length > AGENT_LOG_ID_MAX_LENGTH
        || !AGENT_ID_PATTERN.test(agent)) {
        throw requestError(AGENT_LOG_MESSAGES.invalidRequest);
    }
    try {
        assertSafeContainerName(agent);
    } catch (_) {
        throw requestError(AGENT_LOG_MESSAGES.invalidRequest);
    }
    return {
        agent,
        lines: requestInteger(input.lines, AGENT_LOG_DEFAULT_LINES, 1, AGENT_LOG_MAX_LINES),
        maxBytes: requestInteger(
            input.maxBytes,
            AGENT_LOG_DEFAULT_MAX_BYTES,
            AGENT_LOG_MIN_MAX_BYTES,
            AGENT_LOG_MAX_MAX_BYTES,
        ),
    };
}

function readRegistryChecked(d) {
    const registry = d.readRegistry();
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
        throw new Error('agents registry is not one object');
    }
    return registry;
}

async function readStatuses(d) {
    try {
        return statusIndex(await d.metricsSnapshot());
    } catch (_) {
        return new Map();
    }
}

async function listAgentLogs(d) {
    let registry;
    try {
        registry = readRegistryChecked(d);
    } catch (_) {
        throw requestError(AGENT_LOG_MESSAGES.registryUnreadable);
    }
    const statuses = await readStatuses(d);
    const agents = agentEntries(registry).map(([id, record]) => projectAgent(id, record, statuses));
    agents.sort(compareAgents);
    return { ok: true, source: 'agent', agents };
}

function runtimeTupleOf(record) {
    const exact = (value) => (typeof value === 'string' && value === value.trim() ? value : '');
    return { instanceId: exact(record?.instanceId), enableGeneration: exact(record?.enableGeneration) };
}

// Step 5: the record must still name the proved source. Anything else, an
// unreadable registry included, is a change during the read.
function recheckRecord(id, record, source, d) {
    let current;
    try {
        current = ownAgentRecord(readRegistryChecked(d), id);
    } catch (_) {
        return reasonItem('changed');
    }
    if (!current || text(current.runtime).trim() !== source.runtime) return reasonItem('changed');
    const before = runtimeTupleOf(record);
    const after = runtimeTupleOf(current);
    if (before.instanceId !== after.instanceId || before.enableGeneration !== after.enableGeneration) {
        return reasonItem('changed');
    }
    if (source.kind === 'oci' && current.containerId !== source.containerId) return reasonItem('changed');
    if (source.kind === 'sandbox' && current.pid !== source.pid) return reasonItem('changed');
    return null;
}

// Masking yields to the event loop, so the read's deadline can end it; null
// means the deadline fired while lines were being masked.
async function boundLines(entries, ctx) {
    const bounded = await boundAgentLogLines(entries, ctx.request.maxBytes, {
        signal: ctx.signal,
        ...(ctx.maskClock ? { nowMs: ctx.maskClock } : {}),
        ...(ctx.maskYield ? { yieldImpl: ctx.maskYield } : {}),
        ...(ctx.maskBudgetMs ? { budgetMs: ctx.maskBudgetMs } : {}),
    });
    return bounded.aborted || ctx.deadline.hit ? null : bounded;
}

function absent(value) {
    return value === undefined || value === null || value === '';
}

function notProved(item) {
    return { proved: false, item };
}

function classifyInspect(error, stdout) {
    if (error) {
        return !error.killed && !error.signal && typeof error.code === 'number' && error.code !== 0
            ? { status: 'missing' }
            : { status: 'error' };
    }
    let parsed;
    try {
        parsed = JSON.parse(String(stdout ?? ''));
    } catch (_) {
        return { status: 'error' };
    }
    const value = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : null) : parsed;
    return value && typeof value === 'object' && !Array.isArray(value)
        ? { status: 'found', value }
        : { status: 'error' };
}

// The inspect child is killed here, not through execFile's own `signal` or
// `timeout`: an abort through `signal` sends SIGTERM regardless of
// `killSignal` and never escalates, so a child that ignores SIGTERM would
// outlive the read after its slot was released. The result settles only once
// the child has closed, or after a bounded grace if even SIGKILL does not
// close it.
function inspectContainer(runtime, containerId, ctx) {
    return new Promise((resolve) => {
        let child = null;
        let settled = false;
        let ending = null;
        let timeoutTimer = null;
        let graceTimer = null;
        const settle = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutTimer);
            clearTimeout(graceTimer);
            ctx.signal?.removeEventListener?.('abort', onAbort);
            resolve(value);
        };
        const end = (reason) => {
            if (settled || ending) return;
            ending = reason;
            try { child?.kill?.('SIGKILL'); } catch (_) {}
            graceTimer = setTimeout(() => settle({ status: reason === 'abort' ? 'aborted' : 'error' }), ctx.inspectKillGraceMs);
            graceTimer.unref?.();
        };
        const onAbort = () => end('abort');
        const finish = (error, stdout) => {
            if (ending === 'abort') settle({ status: 'aborted' });
            else if (ending) settle({ status: 'error' });
            else settle(classifyInspect(error, stdout));
        };
        try {
            child = ctx.execFileImpl(runtime, ['container', 'inspect', containerId], {
                encoding: 'utf8',
                maxBuffer: AGENT_LOG_INSPECT_MAX_BUFFER,
                // Also used by execFile itself when output exceeds maxBuffer.
                killSignal: 'SIGKILL',
                windowsHide: true,
            }, finish);
        } catch (_) {
            settle({ status: 'error' });
            return;
        }
        if (settled) return;
        timeoutTimer = setTimeout(() => end('timeout'), ctx.inspectTimeoutMs);
        timeoutTimer.unref?.();
        if (ctx.signal?.aborted) onAbort();
        else ctx.signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

async function readOciLogs(id, source, ctx) {
    const lineLimit = ctx.request.lines;
    const stdout = createAgentLogCollector({ runtime: source.runtime, stream: 'stdout', lineLimit });
    const stderr = createAgentLogCollector({ runtime: source.runtime, stream: 'stderr', lineLimit });
    let exitCode = null;
    let failure = null;
    try {
        exitCode = await ctx.runRuntimeLogs({
            runtime: source.runtime,
            containerId: source.containerId,
            lineCount: lineLimit,
            timestamps: true,
            signal: ctx.signal,
            output: stdout,
            errorOutput: stderr,
            ...(ctx.spawnImpl ? { spawnImpl: ctx.spawnImpl } : {}),
            ...(ctx.childSetTimeoutImpl ? { setTimeoutImpl: ctx.childSetTimeoutImpl } : {}),
            ...(ctx.childClearTimeoutImpl ? { clearTimeoutImpl: ctx.childClearTimeoutImpl } : {}),
        });
    } catch (error) {
        failure = error;
    }
    // runRuntimeLogs resolves 0 when aborted, so only the deadline flag can
    // tell a cut read from a complete one.
    if (ctx.deadline.hit) return reasonItem('timeout');
    if (failure) return reasonItem(failure?.code === 'LOG_OUTPUT_LIMIT' ? 'output_too_large' : 'engine_error');
    stdout.end();
    stderr.end();
    // Podman reports reader failures as unprefixed lines even with exit 0.
    if (exitCode !== 0 || stdout.fatal || stderr.fatal) return reasonItem('engine_error');
    const merged = mergeAgentLogRecords(stdout.records(), stderr.records()).slice(-lineLimit);
    const bounded = await boundLines(merged, ctx);
    if (!bounded) return reasonItem('timeout');
    return availableItem({
        sourceId: `oci:${source.containerId.slice(0, 12)}`,
        lines: bounded.lines,
        truncated: bounded.truncated,
        running: source.running,
        timestamps: true,
    });
}

async function readOciSource(id, record, runtime, ctx) {
    if (absent(record.containerId)) return notProved(reasonItem('no_runtime_instance'));
    const containerId = record.containerId;
    if (typeof containerId !== 'string' || !IMMUTABLE_CONTAINER_ID.test(containerId)
        || !SUPPORTED_LOG_RUNTIMES.includes(runtime)) {
        return notProved(reasonItem('ownership_unproven'));
    }
    const inspected = await inspectContainer(runtime, containerId, ctx);
    if (inspected.status === 'aborted') return notProved(reasonItem('timeout'));
    if (inspected.status === 'missing') return notProved(reasonItem('container_missing'));
    if (inspected.status !== 'found') return notProved(reasonItem('engine_error'));
    let proved;
    try {
        proved = proveExactOciLogSource(id, record, {
            inspect: () => inspected.value,
            workspaceIdentity: ctx.workspaceIdentity,
        });
    } catch (error) {
        if (error?.code === 'CONTAINER_OWNERSHIP_UNPROVEN') return notProved(reasonItem('ownership_unproven'));
        throw error;
    }
    const source = { kind: 'oci', runtime: proved.runtime, containerId: proved.containerId, running: proved.running };
    const changed = recheckRecord(id, record, source, ctx);
    if (changed) return { proved: true, item: changed };
    return { proved: true, item: await readOciLogs(id, source, ctx) };
}

async function readSandboxSource(id, record, runtime, ctx) {
    if (absent(record.pid)) return notProved(reasonItem('no_runtime_instance'));
    let proved;
    try {
        proved = proveSandboxLogSource(id, record, { logsDir: ctx.logsDir, fsApi: ctx.fsApi });
    } catch (error) {
        if (error?.code === 'SANDBOX_LOG_RESTART_REQUIRED') return notProved(reasonItem('log_not_recorded'));
        // A malformed pid or tuple, an unreadable path or a non-regular file:
        // the source is not proved, so fail closed and let the startup
        // fallback run, as the OCI path does.
        if (error?.code === 'SANDBOX_LOG_UNAVAILABLE') return notProved(reasonItem('ownership_unproven'));
        throw error;
    }
    const digest = sandboxLogIdentityDigest({ ...runtimeTupleOf(record), pid: proved.pid });
    const opened = openVerifiedLogFile({ ...proved.fileSpec, fsApi: ctx.fsApi });
    if (!opened) return notProved(reasonItem('log_not_recorded'));
    const source = { kind: 'sandbox', runtime: proved.runtime, pid: proved.pid };
    const item = await withVerifiedDescriptor(opened, ctx.fsApi, async (descriptor) => {
        const changed = recheckRecord(id, record, source, ctx);
        if (changed) return changed;
        // The file proves which process wrote it, not whether it still runs.
        const running = (await ctx.isSandboxRunning(id, record)) === true;
        let tail;
        try {
            tail = await readLastLinesAsync(descriptor, { lineCount: ctx.request.lines, fsApi: ctx.fsApi });
        } catch (error) {
            if (error?.code === 'AGENT_LOG_SOURCE_CHANGED') return reasonItem('changed');
            throw error;
        }
        if (tail.tooLarge) return reasonItem('output_too_large');
        const bounded = await boundLines(tail.lines.map((line) => ({ text: line })), ctx);
        if (!bounded) return reasonItem('timeout');
        return availableItem({
            sourceId: `sandbox:${digest.slice(0, 12)}`,
            lines: bounded.lines,
            truncated: bounded.truncated,
            running,
            timestamps: false,
        });
    });
    return { proved: true, item };
}

async function readRuntimeSource(id, record, ctx) {
    const runtime = text(record.runtime).trim();
    if (SUPPORTED_LOG_RUNTIMES.includes(runtime)) return readOciSource(id, record, runtime, ctx);
    if (SANDBOX_LOG_RUNTIMES.includes(runtime)) return readSandboxSource(id, record, runtime, ctx);
    if (absent(record.containerId) && absent(record.pid)) return notProved(reasonItem('no_runtime_instance'));
    return notProved(reasonItem('unsupported_runtime'));
}

// Step 10. Runs only when no runtime source was proved. Every failure to bind
// or first observe the run keeps the runtime result, as the Router's own
// startup-state reader does.
async function readStartupFallback(id, record, ctx, runtimeItem) {
    const observe = (binding) => ctx.observeBoundNoWaitRun(binding, {
        runningDir: ctx.runningDir,
        fsApi: ctx.fsApi,
        nowMs: Math.floor(ctx.nowMs()),
        readRegistrySnapshot: ctx.readRegistry,
        ...(ctx.proveWorkerProcess ? { proveWorkerProcess: ctx.proveWorkerProcess } : {}),
        ...(ctx.noWaitTimeouts ? { timeouts: ctx.noWaitTimeouts } : {}),
    });
    let binding;
    let first;
    try {
        const marker = ctx.readNoWaitRunMarker(id, { runningDir: ctx.runningDir, fsApi: ctx.fsApi });
        if (!marker) return runtimeItem;
        binding = ctx.createNoWaitRunBinding(id, record, marker);
        first = observe(binding);
    } catch (_) {
        return runtimeItem;
    }
    if (!['pending', 'starting', 'failed'].includes(first?.state)) return runtimeItem;

    const runId = binding.marker.runId;
    const sourceId = `startup:${runId}`;
    let opened;
    try {
        opened = openVerifiedLogFile({
            trustedRoot: ctx.logsDir,
            relativeSegments: [NO_WAIT_DIR_NAME, noWaitRunScopedLogName(id, runId)],
            fsApi: ctx.fsApi,
        });
    } catch (_) {
        return runtimeItem;
    }
    const fence = () => {
        let next;
        try { next = observe(binding); } catch (_) { return null; }
        return next?.state === first.state ? next : null;
    };
    if (!opened) {
        // The marker is published before the startup log exists.
        const fenced = fence();
        return fenced ? startupItem(fenced, sourceId, { lines: [], truncated: false }) : reasonItem('changed');
    }
    return withVerifiedDescriptor(opened, ctx.fsApi, async (descriptor) => {
        const fenced = fence();
        if (!fenced) return reasonItem('changed');
        let tail;
        try {
            tail = await readLastLinesAsync(descriptor, { lineCount: ctx.request.lines, fsApi: ctx.fsApi });
        } catch (error) {
            if (error?.code === 'AGENT_LOG_SOURCE_CHANGED') return reasonItem('changed');
            throw error;
        }
        if (tail.tooLarge) return reasonItem('output_too_large');
        const bounded = await boundLines(tail.lines.map((line) => ({ text: line })), ctx);
        if (!bounded) return reasonItem('timeout');
        return startupItem(fenced, sourceId, bounded);
    });
}

async function readAgentLogItem(request, record, d) {
    const controller = new AbortController();
    const deadline = { hit: false };
    const timer = d.setTimeoutImpl(() => {
        deadline.hit = true;
        controller.abort();
    }, d.deadlineMs);
    try {
        const ctx = { ...d, request, signal: controller.signal, deadline };
        const outcome = await readRuntimeSource(request.agent, record, ctx);
        if (deadline.hit) return reasonItem('timeout');
        if (outcome.proved) return outcome.item;
        const item = await readStartupFallback(request.agent, record, ctx, outcome.item);
        return deadline.hit ? reasonItem('timeout') : item;
    } finally {
        d.clearTimeoutImpl(timer);
    }
}

async function getAgentLog(request, d) {
    let registry;
    try {
        registry = readRegistryChecked(d);
    } catch (_) {
        return response(null, reasonItem('registry_unreadable'));
    }
    const record = ownAgentRecord(registry, request.agent);
    if (!record) return response(null, reasonItem('agent_not_found'));
    const agent = projectAgent(request.agent, record, await readStatuses(d));

    // Lookup, slot acquisition and registration stay in one synchronous block,
    // so identical concurrent requests can never both miss the in-flight map.
    const { state } = d;
    const key = `${request.agent}\u0000${request.lines}\u0000${request.maxBytes}`;
    const shared = state.inFlight.get(key);
    if (shared) return shared;
    if (state.active >= AGENT_LOG_CONCURRENCY) return response(agent, reasonItem('busy'));
    state.active += 1;
    const read = (async () => {
        try {
            return response(agent, await readAgentLogItem(request, record, d));
        } finally {
            state.active -= 1;
            state.inFlight.delete(key);
        }
    })();
    state.inFlight.set(key, read);
    return read;
}

// Reads only `action`, `source`, `agent`, `lines` and `maxBytes` from the
// request body. Every other key, `workspaceRoot` included, is ignored; `deps`
// comes from the server side only.
export async function executeAgentLogOperation(input = {}, deps = {}) {
    try {
        const d = resolveDependencies(deps);
        const action = input?.action;
        if (action === 'list') return await listAgentLogs(d);
        if (action === 'get') return await getAgentLog(validateGetRequest(input), d);
        throw requestError(AGENT_LOG_MESSAGES.unsupportedAction);
    } catch (error) {
        if (error instanceof AgentLogRequestError) throw new Error(error.message);
        throw new Error(AGENT_LOG_MESSAGES.failed);
    }
}
