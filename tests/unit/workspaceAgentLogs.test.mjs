import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    AGENT_LOG_LINE_LIMIT,
    boundAgentLogLines,
    createAgentLogCollector,
    createAgentLogState,
    executeAgentLogOperation,
    maskAgentLogLine,
    mergeAgentLogRecords,
    parseAgentLogRecord,
    readLastLinesAsync,
} from '../../cli/server/workspaceAgentLogs.js';
import { executeWorkspaceLogOperation } from '../../cli/server/workspaceLogFiles.js';
import { NETWORK_LABELS } from '../../cli/sandbox/networkLifecycle.js';
import { NETWORK_SCHEMA_VERSION } from '../../cli/sandbox/networkContract.js';
import { sandboxLogIdentityDigest } from '../../cli/sandbox/sandboxLogFiles.js';
import { sanitizeDiagnosticText } from '../../cli/utils/diagnosticText.js';

const FIXTURES = new URL('./fixtures/agent-logs/', import.meta.url);
const fixture = (name) => fs.readFileSync(new URL(name, FIXTURES));

const ID = 'ploinky_demo_shared';
const CONTAINER_ID = 'a'.repeat(64);
const OTHER_CONTAINER_ID = 'd'.repeat(64);
const CONTRACT_HASH = 'b'.repeat(64);
const WORKSPACE_HASH = 'c1d2e3f40506';
const INSTANCE_A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const GENERATION_A = '11111111-aaaa-4bbb-8ccc-dddddddddddd';
const INSTANCE_B = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const GENERATION_B = '22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const RUN_A = '11111111-2222-4333-8444-555555555555';
const SECRET_STDERR = 'Error: secret engine detail /var/lib/containers/storage';

function record(overrides = {}) {
    return {
        type: 'agent',
        runtime: 'podman',
        containerId: CONTAINER_ID,
        instanceId: INSTANCE_A,
        enableGeneration: GENERATION_A,
        agentName: 'shared',
        repoName: 'demo',
        ...overrides,
    };
}

function inspected({ labels = {}, running = true, name = ID, ...overrides } = {}) {
    return {
        Id: CONTAINER_ID,
        Name: name,
        State: { Running: running },
        HostConfig: { Init: true },
        Config: {
            Labels: {
                [NETWORK_LABELS.managed]: '1',
                [NETWORK_LABELS.resource]: 'agent',
                [NETWORK_LABELS.schema]: NETWORK_SCHEMA_VERSION,
                [NETWORK_LABELS.workspace]: WORKSPACE_HASH,
                [NETWORK_LABELS.contract]: CONTRACT_HASH,
                [NETWORK_LABELS.instanceId]: INSTANCE_A,
                [NETWORK_LABELS.enableGeneration]: GENERATION_A,
                ...labels,
            },
        },
        ...overrides,
    };
}

// Inspect fake shaped like child_process.execFile. A 'hang' answer only
// completes when the child is killed, as a real stuck child would.
function inspectExec(outcome, calls = []) {
    return (file, args, options, callback) => {
        const child = { signals: [] };
        calls.push({ file, args, options, child });
        const answer = typeof outcome === 'function' ? outcome(file, args, options) : outcome;
        if (answer === 'hang') {
            child.kill = (signal) => {
                child.signals.push(signal);
                setImmediate(() => callback(Object.assign(new Error('killed'), { killed: true, signal, code: null }), '', ''));
                return true;
            };
            return child;
        }
        child.kill = (signal) => { child.signals.push(signal); return true; };
        setImmediate(() => {
            if (answer.error) callback(answer.error, '', SECRET_STDERR);
            else callback(null, answer.stdout ?? JSON.stringify([answer.value]), '');
        });
        return child;
    };
}

function execError(fields) {
    return Object.assign(new Error(`Command failed: ${SECRET_STDERR}`), fields);
}

// Engine child fake for the real runRuntimeLogs: emits the given chunks after
// spawn returns, then closes with the given code.
function engineSpawn({ stdout = [], stderr = [], code = 0 } = {}, calls = []) {
    return (command, args, options) => {
        calls.push({ command, args, options });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
            setImmediate(() => child.emit('close', null, 'SIGTERM'));
            return true;
        };
        setImmediate(() => {
            for (const chunk of stdout) child.stdout.emit('data', Buffer.from(chunk));
            for (const chunk of stderr) child.stderr.emit('data', Buffer.from(chunk));
            child.emit('close', code, null);
        });
        return child;
    };
}

// Every I/O dependency fails loudly unless a test configures it, so a missed
// injection never reaches the real engine or the real workspace.
function harness(t, overrides = {}) {
    const unexpected = [];
    const refuse = (name) => (...args) => {
        unexpected.push(name);
        throw new Error(`${name} was not configured`);
    };
    const deps = {
        state: createAgentLogState(),
        readRegistrySnapshot: refuse('readRegistrySnapshot'),
        execFileImpl: refuse('execFileImpl'),
        spawnImpl: refuse('spawnImpl'),
        isSandboxRunning: refuse('isSandboxRunning'),
        workspaceIdentity: () => ({ hash: WORKSPACE_HASH, canonical: '/workspace' }),
        metricsSnapshot: async () => null,
        readNoWaitRunMarker: () => null,
        logsDir: '/nonexistent/agent-logs-test/logs',
        runningDir: '/nonexistent/agent-logs-test/running',
        nowMs: () => 10_500,
        ...overrides,
    };
    t.after(() => assert.deepEqual(unexpected, [], 'an unconfigured dependency was used'));
    return deps;
}

function get(deps, body = {}) {
    return executeAgentLogOperation({ action: 'get', source: 'agent', agent: ID, ...body }, deps);
}

function workspace(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-agent-logs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const logsDir = path.join(root, '.ploinky', 'logs');
    const runningDir = path.join(root, '.ploinky', 'running');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(runningDir, { recursive: true });
    return { root, logsDir, runningDir };
}

const PODMAN_LINES = [
    { text: 'out line 1', stream: 'stdout', time: '2026-12-03T11:49:43.108629000+02:00' },
    { text: 'err line 1', stream: 'stderr', time: '2026-12-03T11:49:43.210213000+02:00' },
    { text: 'out line 2 unicode: é ✓ 日本', stream: 'stdout', time: '2026-12-03T11:49:43.310973000+02:00' },
    { text: 'err line 2', stream: 'stderr', time: '2026-12-03T11:49:43.412158000+02:00' },
    { text: 'out line 3 no trailing newline', stream: 'stdout', time: '2026-12-03T11:49:43.514972000+02:00' },
];

function ociDeps(t, { inspectedValue = inspected(), engine = {}, records, ...overrides } = {}) {
    const inspectCalls = [];
    const spawnCalls = [];
    const registries = records || [{ [ID]: record() }];
    let reads = 0;
    const deps = harness(t, {
        readRegistrySnapshot: () => registries[Math.min(reads++, registries.length - 1)],
        execFileImpl: inspectExec({ value: inspectedValue }, inspectCalls),
        spawnImpl: engineSpawn({
            stdout: [fixture('podman-timestamps.stdout.txt')],
            stderr: [fixture('podman-timestamps.stderr.txt')],
            ...engine,
        }, spawnCalls),
        ...overrides,
    });
    return { deps, inspectCalls, spawnCalls };
}

// ---------------------------------------------------------------------------
// Validation (AC4, AC5)
// ---------------------------------------------------------------------------

test('malformed agent ids throw the fixed message before any registry read or spawn', async (t) => {
    const deps = harness(t);
    for (const agent of ['../x', 'a/b', '--follow', '-x', '', 'a'.repeat(256), 'a\u0000b', '_config',
        'agént', ' padded', 'name\n', ['abc'], 12, null, undefined]) {
        await assert.rejects(
            get(deps, { agent }),
            (error) => error.message === 'Invalid agent log request.',
            `expected rejection for ${JSON.stringify(agent)}`,
        );
    }
});

test('lines and maxBytes outside the contract throw; numeric strings are invalid', async (t) => {
    const deps = harness(t);
    for (const lines of [0, -1, 5001, 1.5, '500', null, Number.NaN, Infinity]) {
        await assert.rejects(get(deps, { lines }), { message: 'Invalid agent log request.' }, `lines ${lines}`);
    }
    for (const maxBytes of [65535, 2097153, '1048576', 1.5, null]) {
        await assert.rejects(get(deps, { maxBytes }), { message: 'Invalid agent log request.' }, `maxBytes ${maxBytes}`);
    }
});

test('boundary values and a 255-character id are accepted', async (t) => {
    const deps = harness(t, { readRegistrySnapshot: () => ({}) });
    for (const body of [
        { lines: 1 }, { lines: 5000 }, { maxBytes: 65536 }, { maxBytes: 2097152 }, { agent: 'a'.repeat(255) },
    ]) {
        const result = await get(deps, body);
        assert.equal(result.item.reason, 'agent_not_found', JSON.stringify(body).slice(0, 40));
    }
});

test('actions other than list and get are rejected for the agent source', async (t) => {
    const deps = harness(t);
    for (const action of ['search', 'maintenance', 'delete', undefined]) {
        await assert.rejects(
            executeAgentLogOperation({ action, source: 'agent', agent: ID }, deps),
            { message: 'Unsupported workspace log action for agent source.' },
        );
    }
});

test('constructor, a non-agent record and an unknown id are agent_not_found with a null agent', async (t) => {
    const registry = JSON.parse('{"_config":{"type":"agent"},"plain":{"type":"repo"},"ploinky_demo_shared":"x"}');
    const deps = harness(t, { readRegistrySnapshot: () => registry });
    for (const agent of ['constructor', 'toString', 'plain', 'unknown', ID]) {
        const result = await get(deps, { agent });
        assert.deepEqual(result, {
            ok: true,
            source: 'agent',
            agent: null,
            item: {
                state: 'unavailable', reason: 'agent_not_found', retryable: false, kind: null, sourceId: null,
                lines: [], truncated: false, running: null,
                capabilities: { streams: false, timestamps: false }, masking: 'basic',
            },
        }, agent);
    }
});

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

test('list enumerates every own agent key except _config, canaries included, sorted and status-joined', async (t) => {
    const registry = {
        _config: { type: 'agent', agentName: 'config' },
        zeta: { type: 'agent', agentName: 'zeta', repoName: 'alpha', runtime: 'bwrap' },
        [`${ID}__canary`]: { type: 'agent', agentName: 'shared', repoName: 'demo', runtime: 'podman', canaryOf: 'shared' },
        [ID]: record({ alias: 'main' }),
        repoEntry: { type: 'repo' },
        prepared: { type: 'agent', agentName: 'prepared', repoName: 'demo' },
    };
    const metrics = {
        runtimes: [
            { containerName: ID, state: { status: 'running', running: true, ready: true } },
            { containerName: `${ID}__canary`, state: { status: 'running', running: true, ready: true } },
            { containerName: 'zeta', state: { status: 'stopped', running: 'no', ready: false } },
        ],
    };
    const deps = harness(t, { readRegistrySnapshot: () => registry, metricsSnapshot: async () => metrics });
    const result = await executeAgentLogOperation({ action: 'list', source: 'agent', agent: '../ignored' }, deps);
    assert.deepEqual(result, {
        ok: true,
        source: 'agent',
        agents: [
            { id: 'zeta', agentName: 'zeta', repoName: 'alpha', alias: null, runtime: 'bwrap', canaryOf: null, status: null },
            { id: ID, agentName: 'shared', repoName: 'demo', alias: 'main', runtime: 'podman', canaryOf: null,
                status: { status: 'running', running: true, ready: true } },
            { id: 'prepared', agentName: 'prepared', repoName: 'demo', alias: null, runtime: '', canaryOf: null, status: null },
            { id: `${ID}__canary`, agentName: 'shared', repoName: 'demo', alias: null, runtime: 'podman', canaryOf: 'shared', status: null },
        ],
    });
});

test('list before the first metrics pass and with a failing metrics read leaves status null', async (t) => {
    for (const metricsSnapshot of [async () => null, async () => { throw new Error('/secret/metrics'); }]) {
        const deps = harness(t, { readRegistrySnapshot: () => ({ [ID]: record() }), metricsSnapshot });
        const result = await executeAgentLogOperation({ action: 'list', source: 'agent' }, deps);
        assert.equal(result.agents[0].status, null);
    }
});

test('an unreadable registry throws a fixed message for list and gives registry_unreadable for get', async (t) => {
    const failing = () => {
        const error = new Error('agents registry is invalid: /secret/.ploinky/agents.json');
        error.code = 'AGENT_REGISTRY_SNAPSHOT_INVALID';
        throw error;
    };
    for (const readRegistrySnapshot of [failing, () => null, () => []]) {
        const deps = harness(t, { readRegistrySnapshot });
        await assert.rejects(
            executeAgentLogOperation({ action: 'list', source: 'agent' }, deps),
            (error) => error.message === 'Agents registry is unreadable.',
        );
        const result = await get(deps);
        assert.equal(result.agent, null);
        assert.deepEqual(
            [result.item.state, result.item.reason, result.item.retryable],
            ['error', 'registry_unreadable', true],
        );
    }
});

// ---------------------------------------------------------------------------
// OCI reads
// ---------------------------------------------------------------------------

test('an OCI read inspects and reads only the proved immutable id with the exact argv', async (t) => {
    const { deps, inspectCalls, spawnCalls } = ociDeps(t, {
        metricsSnapshot: async () => ({ runtimes: [{ containerName: ID, state: { status: 'running', running: true, ready: true } }] }),
    });
    const result = await get(deps);
    assert.deepEqual(inspectCalls.map(({ file, args }) => [file, args]), [['podman', ['container', 'inspect', CONTAINER_ID]]]);
    // The module owns the inspect timeout and abort and kills with SIGKILL
    // itself; execFile's own `timeout` and `signal` are not used.
    assert.equal(inspectCalls[0].options.timeout, undefined);
    assert.equal(inspectCalls[0].options.signal, undefined);
    assert.equal(inspectCalls[0].options.maxBuffer, 4 * 1024 * 1024);
    assert.equal(inspectCalls[0].options.killSignal, 'SIGKILL');
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].command, 'podman');
    assert.deepEqual(spawnCalls[0].args, ['logs', '--timestamps', '--tail', '500', CONTAINER_ID]);
    assert.deepEqual(spawnCalls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.deepEqual(result, {
        ok: true,
        source: 'agent',
        agent: { id: ID, agentName: 'shared', repoName: 'demo', alias: null, runtime: 'podman', canaryOf: null,
            status: { status: 'running', running: true, ready: true } },
        item: {
            state: 'available', reason: null, retryable: false, kind: 'runtime', sourceId: 'oci:aaaaaaaaaaaa',
            lines: PODMAN_LINES, truncated: false, running: true,
            capabilities: { streams: true, timestamps: true }, masking: 'basic',
        },
    });
});

test('a stopped container keeps its output with running false; other states report running null', async (t) => {
    const stopped = await get(ociDeps(t, { inspectedValue: inspected({ running: false }) }).deps);
    assert.equal(stopped.item.state, 'available');
    assert.equal(stopped.item.running, false);
    const missing = await get(ociDeps(t, { execFileImpl: inspectExec({ error: execError({ code: 125 }) }) }).deps);
    assert.equal(missing.item.running, null);
});

test('a canary record is read through its own key', async (t) => {
    const canaryId = `${ID}__canary`;
    const canary = record({ canaryOf: 'shared' });
    const { deps, spawnCalls } = ociDeps(t, {
        records: [{ [canaryId]: canary }],
        inspectedValue: inspected({ name: canaryId }),
        metricsSnapshot: async () => ({ runtimes: [{ containerName: canaryId, state: { status: 'running', running: true, ready: true } }] }),
    });
    const result = await get(deps, { agent: canaryId });
    assert.equal(result.item.state, 'available');
    assert.equal(result.agent.canaryOf, 'shared');
    assert.equal(result.agent.status, null);
    assert.equal(spawnCalls.length, 1);
});

test('inspect failures fail closed without engine text', async (t) => {
    const cases = [
        [{ error: execError({ code: 125 }) }, 'unavailable', 'container_missing'],
        [{ error: execError({ code: 'ENOENT' }) }, 'error', 'engine_error'],
        [{ error: execError({ code: null, killed: true, signal: 'SIGKILL' }) }, 'error', 'engine_error'],
        [{ error: execError({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) }, 'error', 'engine_error'],
        [{ stdout: '{not json' }, 'error', 'engine_error'],
        [{ stdout: '[]' }, 'error', 'engine_error'],
        [{ stdout: JSON.stringify([inspected(), inspected()]) }, 'error', 'engine_error'],
        [{ value: inspected({ labels: { [NETWORK_LABELS.instanceId]: INSTANCE_B } }) }, 'unavailable', 'ownership_unproven'],
        [{ value: inspected({ Id: OTHER_CONTAINER_ID }) }, 'unavailable', 'ownership_unproven'],
        [{ value: inspected({ name: 'someone_else' }) }, 'unavailable', 'ownership_unproven'],
        [{ value: inspected({ labels: { [NETWORK_LABELS.workspace]: 'ffffffffffff' } }) }, 'unavailable', 'ownership_unproven'],
    ];
    for (const [outcome, state, reason] of cases) {
        const spawnCalls = [];
        const { deps } = ociDeps(t, { execFileImpl: inspectExec(outcome), spawnImpl: engineSpawn({}, spawnCalls) });
        const result = await get(deps);
        assert.deepEqual([result.item.state, result.item.reason], [state, reason], JSON.stringify(outcome).slice(0, 80));
        assert.equal(spawnCalls.length, 0);
        assert.doesNotMatch(JSON.stringify(result), /secret engine detail|\/var\/lib/);
    }
});

test('records without a usable OCI or sandbox instance are classified before any engine call', async (t) => {
    const cases = [
        [record({ containerId: undefined }), 'no_runtime_instance', true],
        [record({ containerId: 'ploinky_demo_shared' }), 'ownership_unproven', true],
        [record({ containerId: 'A'.repeat(64) }), 'ownership_unproven', true],
        [record({ runtime: 'host', containerId: undefined, pid: 4242 }), 'unsupported_runtime', false],
        [record({ runtime: '', containerId: undefined }), 'no_runtime_instance', true],
        [record({ runtime: 'bwrap', containerId: undefined }), 'no_runtime_instance', true],
    ];
    for (const [agentRecord, reason, retryable] of cases) {
        const deps = harness(t, { readRegistrySnapshot: () => ({ [ID]: agentRecord }) });
        const result = await get(deps);
        assert.deepEqual([result.item.state, result.item.reason, result.item.retryable],
            ['unavailable', reason, retryable], JSON.stringify(agentRecord));
    }
});

test('a tuple or container change between proof and read gives changed without reading output', async (t) => {
    for (const replacement of [
        record({ instanceId: INSTANCE_B }),
        record({ containerId: OTHER_CONTAINER_ID }),
        record({ runtime: 'docker' }),
        {},
    ]) {
        const spawnCalls = [];
        const { deps } = ociDeps(t, {
            records: [{ [ID]: record() }, { [ID]: replacement }],
            spawnImpl: engineSpawn({}, spawnCalls),
        });
        const result = await get(deps);
        assert.deepEqual([result.item.state, result.item.reason, result.item.retryable], ['error', 'changed', true]);
        assert.equal(spawnCalls.length, 0);
    }
});

test('Podman diagnostics are never returned and an exit-0 reader error is engine_error', async (t) => {
    const stdout = fixture('podman-timestamps.stdout.txt');
    const withWarning = Buffer.concat([
        Buffer.from('2026-12-03T11:49:43.210213000+02:00 err line 1\n'),
        Buffer.from('time="2026-12-03T11:49:43+02:00" level=warning msg="The cgroupv2 manager is set"\n'),
        Buffer.from('WARN[0000] log driver reported a warning\n'),
        Buffer.from('2026-12-03T11:49:43.412158000+02:00 err line 2\n'),
    ]);
    const first = await get(ociDeps(t, { engine: { stdout: [stdout], stderr: [withWarning] } }).deps);
    const second = await get(ociDeps(t).deps);
    assert.equal(first.item.state, 'available');
    assert.deepEqual(first.item.lines, PODMAN_LINES);
    assert.deepEqual(first.item.lines, second.item.lines);

    const fatal = Buffer.from(`2026-12-03T11:49:43.210213000+02:00 err line 1\n${SECRET_STDERR}\n`);
    const failed = await get(ociDeps(t, { engine: { stdout: [stdout], stderr: [fatal], code: 0 } }).deps);
    assert.deepEqual([failed.item.state, failed.item.reason, failed.item.lines], ['error', 'engine_error', []]);
    assert.doesNotMatch(JSON.stringify(failed), /secret engine detail/);

    const exited = await get(ociDeps(t, { engine: { stdout: [stdout], stderr: [SECRET_STDERR], code: 125 } }).deps);
    assert.deepEqual([exited.item.state, exited.item.reason], ['error', 'engine_error']);
    assert.doesNotMatch(JSON.stringify(exited), /secret engine detail/);
});

test('a spawn failure and an output-limit failure are mapped without their messages', async (t) => {
    const spawnFailure = await get(ociDeps(t, {
        spawnImpl: () => { throw Object.assign(new Error(`spawn podman ENOENT ${SECRET_STDERR}`), { code: 'ENOENT' }); },
    }).deps);
    assert.deepEqual([spawnFailure.item.state, spawnFailure.item.reason], ['error', 'engine_error']);
    assert.doesNotMatch(JSON.stringify(spawnFailure), /secret engine detail/);

    const tooLarge = await get(ociDeps(t, {
        runRuntimeLogs: async () => { throw Object.assign(new Error('podman logs exceeded'), { code: 'LOG_OUTPUT_LIMIT' }); },
    }).deps);
    assert.deepEqual([tooLarge.item.state, tooLarge.item.reason, tooLarge.item.retryable], ['error', 'output_too_large', false]);
});

test('empty output is available with no lines, and a missing engine binary is engine_error', async (t) => {
    const empty = await get(ociDeps(t, { engine: { stdout: [], stderr: [] } }).deps);
    assert.deepEqual([empty.item.state, empty.item.lines, empty.item.truncated, empty.item.sourceId],
        ['available', [], false, 'oci:aaaaaaaaaaaa']);
    const again = await get(ociDeps(t, { engine: { stdout: [], stderr: [] } }).deps);
    assert.deepEqual(again, empty);

    const missingBinary = await get(ociDeps(t, {
        spawnImpl: () => {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => true;
            setImmediate(() => child.emit('error', Object.assign(new Error(`spawn podman ENOENT ${SECRET_STDERR}`), { code: 'ENOENT' })));
            return child;
        },
    }).deps);
    assert.deepEqual([missingBinary.item.state, missingBinary.item.reason], ['error', 'engine_error']);
    assert.doesNotMatch(JSON.stringify(missingBinary), /secret engine detail|ENOENT/);

    const { logsDir } = workspace(t);
    writeSandboxLog(logsDir, '');
    const emptyFile = await get(harness(t, {
        logsDir, readRegistrySnapshot: () => ({ [ID]: sandboxRecord() }), isSandboxRunning: () => false,
    }));
    assert.deepEqual([emptyFile.item.state, emptyFile.item.lines, emptyFile.item.running], ['available', [], false]);
});

test('Docker whole-second and variable-fraction timestamps are records merged in true time order', async (t) => {
    const { deps, spawnCalls } = ociDeps(t, {
        records: [{ [ID]: record({ runtime: 'docker' }) }],
        engine: {
            stdout: [fixture('docker-timestamps.stdout.txt')],
            stderr: [fixture('docker-timestamps.stderr.txt')],
            code: Number(fixture('docker-timestamps.exit-code.txt').toString().trim()),
        },
    });
    const result = await get(deps);
    assert.equal(spawnCalls[0].command, 'docker');
    assert.equal(result.item.state, 'available');
    assert.deepEqual(result.item.lines, [
        { text: 'out whole second', stream: 'stdout', time: '2026-12-03T12:00:00.000000000Z' },
        { text: 'err one nanosecond', stream: 'stderr', time: '2026-12-03T12:00:00.000000001Z' },
        { text: 'out half second', stream: 'stdout', time: '2026-12-03T12:00:00.500000000Z' },
        { text: 'err after half', stream: 'stderr', time: '2026-12-03T12:00:00.505000000Z' },
        { text: 'err after 505', stream: 'stderr', time: '2026-12-03T12:00:00.510000000Z' },
        { text: 'out six tenths', stream: 'stdout', time: '2026-12-03T12:00:00.600000000Z' },
        // Compared as text, '14:00' would sort after the next stdout record.
        { text: 'err offset seven tenths', stream: 'stderr', time: '2026-12-03T14:00:00.700000000+02:00' },
        { text: 'out one nanosecond late', stream: 'stdout', time: '2026-12-03T12:00:01.000000001Z' },
    ]);
});

test('record parsing requires the Podman prefix for Podman and tolerates Docker fractions', () => {
    assert.equal(parseAgentLogRecord('podman', '2026-12-03T12:00:00Z text'), null);
    assert.equal(parseAgentLogRecord('podman', '2026-12-03T12:00:00.5Z text'), null);
    assert.deepEqual(parseAgentLogRecord('docker', '2026-12-03T12:00:00Z '), {
        time: '2026-12-03T12:00:00.000000000Z', seconds: Date.parse('2026-12-03T12:00:00Z') / 1000, nanos: 0, text: '',
    });
    assert.equal(parseAgentLogRecord('docker', '2026-12-03T12:00:00.1234567890Z x'), null);
    assert.equal(parseAgentLogRecord('docker', 'time="2026-12-03T12:00:00Z" level=warning msg=x'), null);
    // Equal times keep stdout first and each stream in its own order.
    const a = parseAgentLogRecord('docker', '2026-12-03T12:00:00.5Z a');
    const b = parseAgentLogRecord('docker', '2026-12-03T12:00:00.500000000Z b');
    assert.deepEqual(mergeAgentLogRecords([a], [b]).map((entry) => entry.text), ['a', 'b']);
    assert.deepEqual(mergeAgentLogRecords([b], [a]).map((entry) => entry.text), ['b', 'a']);
});

test('chunks split mid-prefix and mid-UTF-8 give the same records as unsplit output', () => {
    const stdout = fixture('podman-timestamps.stdout.txt');
    const collect = (chunks) => {
        const collector = createAgentLogCollector({ runtime: 'podman', stream: 'stdout', lineLimit: 500 });
        for (const chunk of chunks) collector.write(chunk);
        collector.end();
        return { records: collector.records().map(({ text, time }) => ({ text, time })), fatal: collector.fatal };
    };
    const whole = collect([stdout]);
    assert.equal(whole.fatal, false);
    assert.equal(whole.records.length, 3);
    const unicode = stdout.indexOf(Buffer.from('é'));
    assert.ok(unicode > 0);
    for (let offset = 1; offset < stdout.length; offset += 1) {
        assert.deepEqual(collect([stdout.subarray(0, offset), stdout.subarray(offset)]), whole, `split at ${offset}`);
    }
    assert.deepEqual(collect([...stdout].map((byte) => Buffer.from([byte]))), whole);
});

test('a byte-by-byte engine delivery through the full read path gives the unsplit lines', async (t) => {
    const bytes = (name) => [...fixture(name)].map((byte) => Buffer.from([byte]));
    const result = await get(ociDeps(t, {
        engine: { stdout: bytes('podman-timestamps.stdout.txt'), stderr: bytes('podman-timestamps.stderr.txt') },
    }).deps);
    assert.equal(result.item.state, 'available');
    assert.deepEqual(result.item.lines, PODMAN_LINES);
});

test('more output than maxBytes drops the oldest lines and keeps the payload within the limit', async (t) => {
    const lines = Array.from({ length: 2000 }, (_, index) => (
        `2026-12-03T11:00:00.${String(index).padStart(9, '0')}+02:00 line ${index} ${'x'.repeat(80)}\n`));
    const result = await get(ociDeps(t, { engine: { stdout: [lines.join('')], stderr: [] } }).deps, {
        lines: 5000, maxBytes: 65536,
    });
    assert.equal(result.item.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result.item.lines)) <= 65536);
    assert.ok(result.item.lines.length > 100);
    assert.match(result.item.lines.at(-1).text, /^line 1999 /);

    const fitting = await get(ociDeps(t).deps, { lines: 2 });
    assert.equal(fitting.item.truncated, false);
    assert.deepEqual(fitting.item.lines, PODMAN_LINES.slice(-2));
});

// ---------------------------------------------------------------------------
// Sandbox files
// ---------------------------------------------------------------------------

function sandboxRecord(overrides = {}) {
    return {
        type: 'agent', runtime: 'bwrap', pid: 4242, instanceId: INSTANCE_A, enableGeneration: GENERATION_A,
        agentName: 'shared', repoName: 'demo', ...overrides,
    };
}

function writeSandboxLog(logsDir, content, agentRecord = sandboxRecord()) {
    const digest = sandboxLogIdentityDigest(agentRecord);
    fs.mkdirSync(path.join(logsDir, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'agents', `${ID}.${digest}.log`), content);
    return digest;
}

function countingFs(overrides = {}) {
    const counts = { close: 0 };
    const api = Object.create(fs);
    api.close = (descriptor, callback) => {
        counts.close += 1;
        return fs.close(descriptor, callback);
    };
    Object.assign(api, overrides);
    return { api, counts };
}

test('a sandbox read returns its file tail without streams or timestamps and closes the descriptor once', async (t) => {
    const { logsDir } = workspace(t);
    const digest = writeSandboxLog(logsDir, 'listening on 7000\n\u001b[32mready\u001b[0m\r\n');
    for (const running of [true, false]) {
        const { api, counts } = countingFs();
        const deps = harness(t, {
            logsDir, fsApi: api,
            readRegistrySnapshot: () => ({ [ID]: sandboxRecord() }),
            isSandboxRunning: (containerName, agentRecord) => {
                assert.equal(containerName, ID);
                assert.equal(agentRecord.pid, 4242);
                return running;
            },
        });
        const result = await get(deps);
        assert.deepEqual(result.item, {
            state: 'available', reason: null, retryable: false, kind: 'runtime', sourceId: `sandbox:${digest.slice(0, 12)}`,
            lines: [{ text: 'listening on 7000' }, { text: 'ready' }], truncated: false, running,
            capabilities: { streams: false, timestamps: false }, masking: 'basic',
        });
        assert.equal(counts.close, 1);
    }
});

test('a sandbox file with more records than requested returns exactly the last lines', async (t) => {
    const { logsDir } = workspace(t);
    writeSandboxLog(logsDir, Array.from({ length: 300 }, (_, index) => `record ${index}`).join('\n'));
    const deps = harness(t, {
        logsDir, readRegistrySnapshot: () => ({ [ID]: sandboxRecord() }), isSandboxRunning: () => true,
    });
    const result = await get(deps, { lines: 25 });
    assert.deepEqual(result.item.lines.map((line) => line.text),
        Array.from({ length: 25 }, (_, index) => `record ${275 + index}`));
    assert.equal(result.item.truncated, false);
});

test('a 140 KiB final sandbox line is kept, cut to 16,384 characters and marked truncated', async (t) => {
    const { logsDir } = workspace(t);
    writeSandboxLog(logsDir, `short first\n${'z'.repeat(140 * 1024)}`);
    const deps = harness(t, {
        logsDir, readRegistrySnapshot: () => ({ [ID]: sandboxRecord() }), isSandboxRunning: () => true,
    });
    const result = await get(deps, { maxBytes: 65536 });
    assert.equal(result.item.state, 'available');
    assert.equal(result.item.truncated, true);
    assert.equal(result.item.lines.at(-1).text.length, AGENT_LOG_LINE_LIMIT);
    assert.ok(result.item.lines.at(-1).text.endsWith('…'));
    assert.equal(result.item.lines[0].text, 'short first');
});

test('the sandbox descriptor is closed exactly once when a read fails, and the error stays private', async (t) => {
    const { logsDir } = workspace(t);
    writeSandboxLog(logsDir, 'line\n');
    const { api, counts } = countingFs({
        read: (...args) => args.at(-1)(Object.assign(new Error(`EIO ${logsDir}`), { code: 'EIO' })),
    });
    const deps = harness(t, {
        logsDir, fsApi: api, readRegistrySnapshot: () => ({ [ID]: sandboxRecord() }), isSandboxRunning: () => true,
    });
    await assert.rejects(get(deps), (error) => error.message === 'Agent log operation failed.');
    assert.equal(counts.close, 1);

    const shrinking = countingFs({ read: (...args) => args.at(-1)(null, 0) });
    const changed = await get(harness(t, {
        logsDir, fsApi: shrinking.api, readRegistrySnapshot: () => ({ [ID]: sandboxRecord() }), isSandboxRunning: () => true,
    }));
    assert.equal(changed.item.reason, 'changed');
    assert.equal(shrinking.counts.close, 1);
});

test('a sandbox record change after the open gives changed and still closes once', async (t) => {
    const { logsDir } = workspace(t);
    writeSandboxLog(logsDir, 'line\n');
    const { api, counts } = countingFs();
    let reads = 0;
    const deps = harness(t, {
        logsDir, fsApi: api,
        readRegistrySnapshot: () => ({ [ID]: reads++ === 0 ? sandboxRecord() : sandboxRecord({ pid: 5151 }) }),
    });
    const result = await get(deps);
    assert.equal(result.item.reason, 'changed');
    assert.equal(counts.close, 1);
});

test('a sandbox instance without its process-specific file is log_not_recorded', async (t) => {
    const { logsDir } = workspace(t);
    const deps = harness(t, { logsDir, readRegistrySnapshot: () => ({ [ID]: sandboxRecord() }) });
    const result = await get(deps);
    assert.deepEqual([result.item.state, result.item.reason, result.item.retryable],
        ['unavailable', 'log_not_recorded', false]);
});

test('the async tail reader reports output beyond its byte limit as too large', async (t) => {
    const { root } = workspace(t);
    const file = path.join(root, 'big.log');
    fs.writeFileSync(file, `${'a'.repeat(5000)}\n${'b'.repeat(5000)}\n`);
    const descriptor = fs.openSync(file, 'r');
    t.after(() => fs.closeSync(descriptor));
    assert.deepEqual(await readLastLinesAsync(descriptor, { lineCount: 2, byteLimit: 4096, chunkBytes: 1024 }),
        { lines: [], tooLarge: true });
    const tail = await readLastLinesAsync(descriptor, { lineCount: 1, byteLimit: 8192, chunkBytes: 1024 });
    assert.deepEqual(tail, { lines: ['b'.repeat(5000)], tooLarge: false });
});

// ---------------------------------------------------------------------------
// Startup fallback
// ---------------------------------------------------------------------------

function runIdentity(overrides = {}) {
    return {
        containerName: ID,
        instanceId: INSTANCE_B,
        enableGeneration: GENERATION_B,
        repoName: 'demo',
        shortAgent: 'shared',
        alias: '',
        routeKey: 'shared',
        runId: RUN_A,
        runStartedAtMs: 10_000,
        waveIndex: 0,
        statusFile: `${ID}.${RUN_A}.json`,
        ...overrides,
    };
}

// A staged predecessor: the record already carries the new run's tuple while
// its containerId still names the previous container, whose labels carry the
// old tuple, so the runtime proof fails closed.
function stagedRecord() {
    return record({ instanceId: INSTANCE_B, enableGeneration: GENERATION_B });
}

function writeMarker(runningDir, identity = runIdentity()) {
    fs.mkdirSync(path.join(runningDir, 'no-wait'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(runningDir, 'no-wait', `${ID}.current.json`), JSON.stringify(identity), { mode: 0o600 });
}

function writeStatus(runningDir, state, identity = runIdentity(), overrides = {}) {
    fs.writeFileSync(path.join(runningDir, 'no-wait', identity.statusFile), JSON.stringify({
        state,
        sequencePhase: 'active',
        sequencePhaseStartedAtMs: identity.runStartedAtMs,
        pid: 4242,
        ...identity,
        ...overrides,
    }), { mode: 0o600 });
}

function writeStartupLog(logsDir, content) {
    fs.mkdirSync(path.join(logsDir, 'no-wait'), { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'no-wait', `${ID}.${RUN_A}.log`), content);
}

function startupDeps(t, dirs, overrides = {}) {
    const deps = ociDeps(t, {
        records: [{ [ID]: stagedRecord() }],
        logsDir: dirs.logsDir,
        runningDir: dirs.runningDir,
        readNoWaitRunMarker: undefined,
        noWaitTimeouts: { startupGraceMs: 1_000, activeTimeoutMs: 99_000, terminalPublicationGraceMs: 99_000 },
        proveWorkerProcess: () => {},
        ...overrides,
    });
    return deps;
}

test('a staged predecessor with a starting run shows its startup output through the real observer', async (t) => {
    const dirs = workspace(t);
    writeMarker(dirs.runningDir);
    writeStatus(dirs.runningDir, 'starting');
    writeStartupLog(dirs.logsDir, 'installing dependencies\n\u001b[1mstill working\u001b[0m\n');
    const { deps, spawnCalls } = startupDeps(t, dirs);
    const result = await get(deps);
    assert.equal(spawnCalls.length, 0);
    assert.deepEqual(result.item, {
        state: 'starting', reason: null, retryable: true, kind: 'startup', sourceId: `startup:${RUN_A}`,
        lines: [{ text: 'installing dependencies' }, { text: 'still working' }], truncated: false, running: null,
        capabilities: { streams: false, timestamps: false }, masking: 'basic',
    });
});

test('a staged predecessor with a failed run shows startup output and a bounded summary', async (t) => {
    const dirs = workspace(t);
    writeMarker(dirs.runningDir);
    writeStatus(dirs.runningDir, 'failed', runIdentity(), {
        phase: 'launch',
        error: { message: "readiness probe failed: ENOENT open '/workspace/.ploinky/agents/secret.json'" },
    });
    writeStartupLog(dirs.logsDir, 'npm ERR! missing script: start\n');
    const { deps } = startupDeps(t, dirs);
    const result = await get(deps);
    assert.equal(result.item.state, 'failed', JSON.stringify(result.item));
    assert.equal(result.item.reason, null);
    assert.equal(result.item.retryable, false);
    assert.equal(result.item.kind, 'startup');
    assert.deepEqual(result.item.lines, [{ text: 'npm ERR! missing script: start' }]);
    assert.equal(result.item.running, null);
    // The worker's exception message never reaches the response; only its
    // allowlisted phase selects a fixed sentence.
    assert.equal(result.item.summary, 'The agent failed while it was launching.');
    assert.doesNotMatch(JSON.stringify(result), /ENOENT|secret\.json|readiness probe failed/);
});

test('a pending marker without a startup log file gives starting with no lines', async (t) => {
    const dirs = workspace(t);
    writeMarker(dirs.runningDir);
    const { deps } = startupDeps(t, dirs);
    const result = await get(deps);
    assert.deepEqual([result.item.state, result.item.kind, result.item.sourceId, result.item.lines],
        ['starting', 'startup', `startup:${RUN_A}`, []]);
});

test('a marker of another generation or a stale first observation keeps the runtime result', async (t) => {
    const dirs = workspace(t);
    writeMarker(dirs.runningDir, runIdentity({ instanceId: INSTANCE_A, enableGeneration: GENERATION_A }));
    const superseded = await get(startupDeps(t, dirs).deps);
    assert.deepEqual([superseded.item.state, superseded.item.reason], ['unavailable', 'ownership_unproven']);

    writeMarker(dirs.runningDir);
    const stale = await get(startupDeps(t, dirs, { nowMs: () => 99_999_999 }).deps);
    assert.deepEqual([stale.item.state, stale.item.reason], ['unavailable', 'ownership_unproven']);
});

function fakeObservers(states, { marker = { runId: RUN_A } } = {}) {
    let index = 0;
    return {
        readNoWaitRunMarker: () => marker,
        createNoWaitRunBinding: () => ({ marker }),
        observeBoundNoWaitRun: () => {
            const next = states[Math.min(index, states.length - 1)];
            index += 1;
            if (next instanceof Error) throw next;
            return { state: next, status: next === 'failed' ? { phase: 'spawn', error: { message: 'boom' } } : null };
        },
    };
}

function coded(code) {
    return Object.assign(new Error(`observer detail /secret/${code}`), { code });
}

test('observer errors in the marker, binding or first observation keep the runtime result', async (t) => {
    const dirs = workspace(t);
    const throwing = (error) => () => { throw error; };
    for (const overrides of [
        fakeObservers([coded('PROCESS_IDENTITY_STALE')]),
        fakeObservers([coded('NO_WAIT_OBSERVATION_INVALID')]),
        fakeObservers([coded('PROCESS_IDENTITY_UNPROVEN')]),
        fakeObservers([coded('NO_WAIT_RUN_SUPERSEDED')]),
        { ...fakeObservers(['starting']), readNoWaitRunMarker: throwing(coded('NO_WAIT_OBSERVATION_INVALID')) },
        { ...fakeObservers(['starting']), createNoWaitRunBinding: throwing(coded('NO_WAIT_RUN_SUPERSEDED')) },
        fakeObservers(['running']),
    ]) {
        const result = await get(startupDeps(t, dirs, overrides).deps);
        assert.deepEqual([result.item.state, result.item.reason], ['unavailable', 'ownership_unproven']);
        assert.doesNotMatch(JSON.stringify(result), /secret/);
    }
});

test('a run that changes state across the startup-log open gives changed and closes once', async (t) => {
    const dirs = workspace(t);
    writeStartupLog(dirs.logsDir, 'starting up\n');
    for (const states of [['starting', 'failed'], ['pending', 'starting'], ['starting', coded('NO_WAIT_RUN_SUPERSEDED')],
        ['failed', coded('NO_WAIT_OBSERVATION_STALE')]]) {
        const { api, counts } = countingFs();
        const result = await get(startupDeps(t, dirs, { ...fakeObservers(states), fsApi: api }).deps);
        assert.deepEqual([result.item.state, result.item.reason, result.item.retryable], ['error', 'changed', true],
            String(states));
        assert.equal(counts.close, 1);
    }
    fs.rmSync(path.join(dirs.logsDir, 'no-wait'), { recursive: true });
    const missingLog = await get(startupDeps(t, dirs, fakeObservers(['pending', 'failed'])).deps);
    assert.equal(missingLog.item.reason, 'changed');
});

test('the startup fallback also covers missing containers and records without an instance', async (t) => {
    const dirs = workspace(t);
    writeStartupLog(dirs.logsDir, 'booting\n');
    const missing = await get(startupDeps(t, dirs, {
        ...fakeObservers(['starting']),
        execFileImpl: inspectExec({ error: execError({ code: 125 }) }),
    }).deps);
    assert.deepEqual([missing.item.state, missing.item.lines], ['starting', [{ text: 'booting' }]]);

    const fresh = await get(startupDeps(t, dirs, {
        ...fakeObservers(['failed']),
        records: [{ [ID]: record({ containerId: undefined }) }],
    }).deps);
    assert.deepEqual([fresh.item.state, fresh.item.summary], ['failed', 'The agent process could not be started.']);
    assert.doesNotMatch(JSON.stringify(fresh), /boom/);

    const phases = [['admission', 'The agent was not admitted to start.'], ['readiness', 'The agent did not become ready.'],
        ['unknown-phase', 'The agent did not start.'], [undefined, 'The agent did not start.']];
    for (const [phase, summary] of phases) {
        const observers = {
            readNoWaitRunMarker: () => ({ runId: RUN_A }),
            createNoWaitRunBinding: () => ({ marker: { runId: RUN_A } }),
            observeBoundNoWaitRun: () => ({ state: 'failed', status: { phase, error: { message: '/secret/detail' } } }),
        };
        const result = await get(startupDeps(t, dirs, observers).deps);
        assert.equal(result.item.summary, summary, String(phase));
    }
});

test('an unprovable sandbox record is ownership_unproven and still reaches the startup fallback', async (t) => {
    const dirs = workspace(t);
    writeStartupLog(dirs.logsDir, 'sandbox booting\n');
    const directoryRecord = sandboxRecord({ pid: 5151 });
    fs.mkdirSync(path.join(dirs.logsDir, 'agents', `${ID}.${sandboxLogIdentityDigest(directoryRecord)}.log`), { recursive: true });
    const unprovable = [
        ['string pid', sandboxRecord({ pid: '4242' })],
        ['missing tuple', sandboxRecord({ instanceId: undefined })],
        ['directory instead of a log file', directoryRecord],
    ];
    for (const [label, agentRecord] of unprovable) {
        const base = { logsDir: dirs.logsDir, runningDir: dirs.runningDir, readRegistrySnapshot: () => ({ [ID]: agentRecord }) };
        const withoutMarker = await get(harness(t, base));
        assert.deepEqual([withoutMarker.item.state, withoutMarker.item.reason, withoutMarker.item.retryable],
            ['unavailable', 'ownership_unproven', true], label);
        assert.doesNotMatch(JSON.stringify(withoutMarker), /\/agents\/|restart the agent/);
        const starting = await get(harness(t, { ...base, ...fakeObservers(['starting']) }));
        assert.deepEqual([starting.item.state, starting.item.kind, starting.item.lines],
            ['starting', 'startup', [{ text: 'sandbox booting' }]], label);
    }
});

// ---------------------------------------------------------------------------
// Deadline, cap, coalescing
// ---------------------------------------------------------------------------

function manualDeadline() {
    const timers = [];
    return {
        setTimeoutImpl(callback, delay) {
            const entry = { callback, delay, cleared: false };
            timers.push(entry);
            return entry;
        },
        clearTimeoutImpl(entry) { if (entry) entry.cleared = true; },
        fire() {
            const entry = timers.find((candidate) => !candidate.cleared);
            assert.ok(entry, 'expected one armed deadline');
            entry.cleared = true;
            entry.callback();
        },
        timers,
    };
}

test('the module deadline is 10 s, aborts the engine read, and reports timeout', async (t) => {
    const deadline = manualDeadline();
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const { deps } = ociDeps(t, {
        setTimeoutImpl: deadline.setTimeoutImpl,
        clearTimeoutImpl: deadline.clearTimeoutImpl,
        deadlineMs: undefined,
        runRuntimeLogs: ({ signal, output }) => new Promise((resolve) => {
            output.write(Buffer.from('2026-12-03T11:49:43.108629000+02:00 partial\n'));
            signal.addEventListener('abort', () => resolve(0), { once: true });
            started();
        }),
    });
    const pending = get(deps);
    await startedPromise;
    assert.equal(deadline.timers[0].delay, 10_000);
    deadline.fire();
    const result = await pending;
    assert.deepEqual([result.item.state, result.item.reason, result.item.retryable, result.item.lines],
        ['error', 'timeout', true, []]);
    assert.equal(deps.state.active, 0);
});

test('a hung inspect is aborted by the deadline and reports timeout', async (t) => {
    const deadline = manualDeadline();
    const calls = [];
    const { deps } = ociDeps(t, {
        setTimeoutImpl: deadline.setTimeoutImpl,
        clearTimeoutImpl: deadline.clearTimeoutImpl,
        execFileImpl: inspectExec('hang', calls),
    });
    const pending = get(deps);
    while (!calls.length) await new Promise((resolve) => setImmediate(resolve));
    deadline.fire();
    const result = await pending;
    assert.equal(result.item.reason, 'timeout');
    assert.deepEqual(calls[0].child.signals, ['SIGKILL']);
    assert.deepEqual([deps.state.active, deps.state.inFlight.size], [0, 0]);
});

// Runs the real execFile with the module's options, but on a node child that
// ignores SIGTERM and reports on stderr once its handler is installed.
function stubbornInspect() {
    const program = "process.on('SIGTERM', () => {}); process.stderr.write('ready\\n'); setInterval(() => {}, 1000);";
    const state = { child: null };
    state.ready = new Promise((resolve) => { state.markReady = resolve; });
    state.execFileImpl = (file, args, options, callback) => {
        state.args = args;
        state.options = options;
        state.child = execFile(process.execPath, ['-e', program], options, callback);
        state.child.stderr.once('data', () => state.markReady());
        return state.child;
    };
    return state;
}

function assertGone(child) {
    assert.equal(child.signalCode, 'SIGKILL');
    assert.throws(() => process.kill(child.pid, 0), (error) => error.code === 'ESRCH');
}

test('a real inspect child that ignores SIGTERM is SIGKILLed when the deadline fires, and the slot is free', async (t) => {
    const stubborn = stubbornInspect();
    t.after(() => { try { stubborn.child?.kill('SIGKILL'); } catch (_) {} });
    const state = createAgentLogState();
    const deadline = manualDeadline();
    const { deps } = ociDeps(t, {
        state,
        setTimeoutImpl: deadline.setTimeoutImpl,
        clearTimeoutImpl: deadline.clearTimeoutImpl,
        execFileImpl: stubborn.execFileImpl,
    });
    const pending = get(deps);
    await stubborn.ready;
    deadline.fire();
    const result = await pending;
    assert.deepEqual(stubborn.args, ['container', 'inspect', CONTAINER_ID]);
    assert.deepEqual([result.item.state, result.item.reason], ['error', 'timeout']);
    // The result is returned only after the child is gone.
    assertGone(stubborn.child);
    assert.deepEqual([state.active, state.inFlight.size], [0, 0]);
    const following = await get(ociDeps(t, { state }).deps);
    assert.equal(following.item.state, 'available');
});

test('a real inspect child that ignores SIGTERM is SIGKILLed at the inspect timeout', async (t) => {
    const stubborn = stubbornInspect();
    t.after(() => { try { stubborn.child?.kill('SIGKILL'); } catch (_) {} });
    const { deps } = ociDeps(t, { execFileImpl: stubborn.execFileImpl, inspectTimeoutMs: 1_000 });
    const startedAt = Date.now();
    const result = await get(deps);
    const elapsed = Date.now() - startedAt;
    assert.deepEqual([result.item.state, result.item.reason], ['error', 'engine_error']);
    assertGone(stubborn.child);
    assert.ok(elapsed < 1_000 + 1_500, `took ${elapsed} ms`);
    assert.deepEqual([deps.state.active, deps.state.inFlight.size], [0, 0]);
});

test('an inspect that outlives its own timeout is SIGKILLed and reported as engine_error', async (t) => {
    const calls = [];
    const { deps } = ociDeps(t, { execFileImpl: inspectExec('hang', calls), inspectTimeoutMs: 20 });
    const result = await get(deps);
    assert.deepEqual([result.item.state, result.item.reason], ['error', 'engine_error']);
    assert.deepEqual(calls[0].child.signals, ['SIGKILL']);
});

test('a real child that ignores SIGTERM is killed within the deadline plus 3.5 s', async (t) => {
    const program = [
        "process.on('SIGTERM', () => {});",
        "process.stdout.write('ready\\n');",
        'setInterval(() => {}, 1000);',
    ].join('');
    let child = null;
    let ready;
    const readyPromise = new Promise((resolve) => { ready = resolve; });
    const spawnCalls = [];
    t.after(() => { try { child?.kill('SIGKILL'); } catch (_) {} });
    // The module deadline is fired by hand once the child has installed its
    // SIGTERM handler, so a slow start cannot let SIGTERM end it. The child
    // supervisor keeps its real 2 s and 1 s timers.
    const deadline = manualDeadline();
    const { deps } = ociDeps(t, {
        setTimeoutImpl: deadline.setTimeoutImpl,
        clearTimeoutImpl: deadline.clearTimeoutImpl,
        spawnImpl: (command, args, options) => {
            spawnCalls.push({ command, args });
            child = spawn(process.execPath, ['-e', program], options);
            child.stdout.once('data', () => ready());
            return child;
        },
    });
    const pending = get(deps);
    await readyPromise;
    assert.equal(deadline.timers[0].delay, 10_000);
    const firedAt = Date.now();
    deadline.fire();
    const result = await pending;
    const elapsed = Date.now() - firedAt;
    assert.deepEqual(spawnCalls[0].args, ['logs', '--timestamps', '--tail', '500', CONTAINER_ID]);
    assert.equal(result.item.reason, 'timeout');
    assert.equal(child.signalCode, 'SIGKILL');
    assert.throws(() => process.kill(child.pid, 0), (error) => error.code === 'ESRCH');
    assert.ok(elapsed <= 3_500, `the child outlived the deadline by ${elapsed} ms`);
    assert.ok(elapsed >= 1_900, 'the SIGKILL escalation, not SIGTERM, ended the child');
    assert.deepEqual([deps.state.active, deps.state.inFlight.size], [0, 0]);
});

function controllableRuntime() {
    const runs = [];
    return {
        runs,
        runRuntimeLogs: ({ containerId, output }) => new Promise((resolve) => {
            runs.push({ containerId, finish: (code = 0) => {
                output.write(Buffer.from('2026-12-03T11:49:43.108629000+02:00 out\n'));
                resolve(code);
            } });
        }),
    };
}

const AGENT_CONTAINERS = Object.freeze({
    agent_a: '1'.repeat(64),
    agent_b: '2'.repeat(64),
    agent_c: '3'.repeat(64),
});

function multiAgentDeps(t, overrides = {}) {
    const names = Object.keys(AGENT_CONTAINERS);
    const byId = new Map(names.map((name) => [AGENT_CONTAINERS[name], name]));
    return harness(t, {
        readRegistrySnapshot: () => Object.fromEntries(names.map((name) => [
            name, record({ containerId: AGENT_CONTAINERS[name] }),
        ])),
        execFileImpl: inspectExec((file, args) => ({
            value: inspected({ Id: args[2], name: byId.get(args[2]) }),
        })),
        ...overrides,
    });
}

async function settle(predicate) {
    for (let index = 0; index < 100 && !predicate(); index += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(predicate(), 'condition was not reached');
}

test('a third concurrent read of a different agent is busy and identical reads share one slot', async (t) => {
    const runtime = controllableRuntime();
    const deps = multiAgentDeps(t, { runRuntimeLogs: runtime.runRuntimeLogs });
    const read = (agent) => executeAgentLogOperation({ action: 'get', source: 'agent', agent }, deps);
    const first = read('agent_a');
    const duplicate = read('agent_a');
    await settle(() => runtime.runs.length === 1);
    assert.equal(deps.state.active, 1);
    const second = read('agent_b');
    await settle(() => runtime.runs.length === 2);
    const third = await read('agent_c');
    assert.deepEqual([third.item.state, third.item.reason, third.item.retryable], ['error', 'busy', true]);
    assert.equal(third.agent.id, 'agent_c');
    for (const run of runtime.runs) run.finish();
    const [firstResult, duplicateResult, secondResult] = await Promise.all([first, duplicate, second]);
    assert.equal(firstResult, duplicateResult);
    assert.equal(firstResult.item.state, 'available');
    assert.equal(secondResult.item.state, 'available');
    assert.equal(runtime.runs.length, 2);
    assert.deepEqual([deps.state.active, deps.state.inFlight.size], [0, 0]);
});

test('no slot leaks after container_missing, timeout, starting or an unexpected throw', async (t) => {
    const state = createAgentLogState();
    const dirs = workspace(t);
    writeStartupLog(dirs.logsDir, 'booting\n');
    const twoAvailableReads = async () => {
        const reads = [1, 2].map((lines) => get(ociDeps(t, { state }).deps, { lines }));
        for (const result of await Promise.all(reads)) assert.equal(result.item.state, 'available');
        assert.deepEqual([state.active, state.inFlight.size], [0, 0]);
    };
    const outcomes = [
        ['container_missing', (lines) => get(ociDeps(t, {
            state, execFileImpl: inspectExec({ error: execError({ code: 125 }) }),
        }).deps, { lines })],
        ['timeout', (lines) => get(ociDeps(t, {
            state, deadlineMs: 5, runRuntimeLogs: ({ signal }) => new Promise((resolve) => {
                signal.addEventListener('abort', () => resolve(0), { once: true });
            }),
        }).deps, { lines })],
        ['starting', (lines) => get(startupDeps(t, dirs, { state, ...fakeObservers(['starting']) }).deps, { lines })],
        ['throw', (lines) => get(ociDeps(t, {
            state, workspaceIdentity: () => { throw new Error('/private/secret/workspace failed'); },
        }).deps, { lines }).catch((error) => ({ thrown: error.message }))],
    ];
    for (const [label, read] of outcomes) {
        const results = await Promise.all([read(1), read(2)]);
        for (const result of results) {
            if (label === 'throw') assert.deepEqual(result, { thrown: 'Agent log operation failed.' });
            else if (label === 'starting') assert.equal(result.item.state, 'starting');
            else assert.equal(result.item.reason, label);
        }
        assert.deepEqual([state.active, state.inFlight.size], [0, 0], label);
        await twoAvailableReads();
    }
});

test('an unexpected internal error surfaces only as the fixed message', async (t) => {
    const { deps } = ociDeps(t, {
        workspaceIdentity: () => { throw new Error('/Users/someone/.ploinky/secret path EACCES'); },
    });
    await assert.rejects(get(deps), (error) => {
        assert.equal(error.message, 'Agent log operation failed.');
        assert.doesNotMatch(String(error.stack), /secret path/);
        return true;
    });
});

// ---------------------------------------------------------------------------
// Masking (AC6)
// ---------------------------------------------------------------------------

test('masking matches the documented table and pins its known limitation', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlX3ZhbHVl';
    const rows = [
        ['password: hunter2', 'password=[REDACTED]'],
        [`jwt ${jwt} ok`, 'jwt [REDACTED] ok'],
        ['Authorization: Bearer abc.def.ghi', 'Authorization=[REDACTED]'],
        ['\u001b[32mgreen\u001b[0m', 'green'],
        ['\u001b]0;window title\u0007after osc', 'after osc'],
        ['\u001b]8;;https://example.test/\u001b\\link\u001b]8;;\u001b\\ end', 'link end'],
        ['carriage\r return', 'carriage return'],
        ['GITHUB_TOKEN=ghp_x', 'GITHUB_TOKEN=ghp_x'],
    ];
    for (const [input, expected] of rows) {
        assert.deepEqual(maskAgentLogLine(input), { text: expected, cut: false }, JSON.stringify(input));
    }
    assert.doesNotMatch(maskAgentLogLine('\u001b[31mred\u001b[0m').text, /\?\[/);
});

test('escape strings with spaces are removed whole, while plain text and unterminated escapes stay safe', () => {
    const rows = [
        ['\u001b]0;build step 3 of 7\u0007done', 'done'],
        ['\u001b]2;title with spaces\u001b\\next', 'next'],
        ['\u001b]8;;https://example.test/a b\u001b\\click here\u001b]8;;\u001b\\.', 'click here.'],
        ['a\u001bP1$r some data\u001b\\b', 'ab'],
        ['\u001b_app program command\u0007z', 'z'],
        ['array[0] = ] and [x] stay', 'array[0] = ] and [x] stay'],
        ['password: hunter2 \u001b]0;t i t l e\u0007 tail', 'password=[REDACTED]  tail'],
    ];
    for (const [input, expected] of rows) {
        assert.deepEqual(maskAgentLogLine(input), { text: expected, cut: false }, JSON.stringify(input));
    }
    // An unterminated OSC is not swallowed to the end of the line; its ESC is
    // still neutralised.
    const unterminated = maskAgentLogLine('before \u001b]0;never ends but visible');
    assert.doesNotMatch(unterminated.text, /\u001b/);
    assert.match(unterminated.text, /before /);
    assert.match(unterminated.text, /visible$/);
    // Single-character C1 controls are neutralised, not interpreted.
    const c1 = maskAgentLogLine('\u009d0;c1 title\u009cafter');
    assert.doesNotMatch(c1.text, /[\u0080-\u009f]/);
    assert.match(c1.text, /after$/);
});

test('masking stays linear on lines built from unterminated escape introducers', () => {
    const lines = [
        '\u009d'.repeat(20_480),
        `${'\u009d'.repeat(20_479)}\u001b`,
        '\u001b]'.repeat(10_240),
        '\u001b]\u009d'.repeat(6_826),
        '\u001b['.repeat(10_240),
        '\u009b'.repeat(20_480),
        `\u001b]0;${'a'.repeat(20_476)}`,
        `\u001bP${'b'.repeat(40_000)}`,
    ];
    for (const line of lines) {
        const started = process.hrtime.bigint();
        const masked = maskAgentLogLine(line);
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
        // About 220 ms per line when a match could start at every C1
        // introducer; well under 1 ms when linear.
        assert.ok(elapsedMs < 50, `${JSON.stringify(line.slice(0, 6))} took ${elapsedMs.toFixed(1)} ms`);
        assert.doesNotMatch(masked.text, /[\u001b\u0080-\u009f]/);
    }
});

test('a JWT straddling character 16,384 is masked before the line is cut', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlX3ZhbHVl';
    const line = `${'x'.repeat(AGENT_LOG_LINE_LIMIT - 20)} ${jwt} ${'y'.repeat(30_000)}`;
    // Cutting first would leave a recognisable token prefix that no pattern
    // matches any more.
    assert.match(sanitizeDiagnosticText(line.slice(0, AGENT_LOG_LINE_LIMIT), { limit: AGENT_LOG_LINE_LIMIT }), /eyJ/);
    const masked = maskAgentLogLine(line);
    assert.doesNotMatch(masked.text, /eyJ/);
    assert.match(masked.text, /\[REDACTED\]/);
    assert.equal(masked.text.length, AGENT_LOG_LINE_LIMIT);
    assert.ok(masked.text.endsWith('…'));
    assert.equal(masked.cut, true);
});

test('long lines are cut with an ellipsis and bounded line sets report truncation', async () => {
    const twentyKiB = maskAgentLogLine('q'.repeat(20 * 1024));
    assert.equal(twentyKiB.text.length, AGENT_LOG_LINE_LIMIT);
    assert.ok(twentyKiB.text.endsWith('…'));
    assert.equal(twentyKiB.cut, true);
    const escapes = maskAgentLogLine(`${'\u001b[0m'.repeat(6000)}tail`);
    assert.equal(escapes.cut, true);
    assert.ok(escapes.text.endsWith('…'));
    assert.deepEqual(await boundAgentLogLines([{ text: 'a' }, { text: 'b' }], 65536), {
        lines: [{ text: 'a' }, { text: 'b' }], truncated: false, aborted: false,
    });
});

// The shared JWT pattern rescans to the end of the line from every `eyJ`, so
// this line costs tens of milliseconds to mask and collapses to a few
// characters, which never exhausts the byte budget.
function hostileLine() {
    return `password=${'eyJ-'.repeat(AGENT_LOG_LINE_LIMIT / 2)}`.slice(0, AGENT_LOG_LINE_LIMIT + 4096);
}

test('a default read of 500 hostile lines finishes in bounded time while the event loop keeps turning', async (t) => {
    const line = hostileLine();
    const body = Array.from({ length: 500 }, (_, index) => (
        `2026-12-03T11:00:00.${String(index).padStart(9, '0')}+02:00 ${index === 499 ? 'newest plain line' : line}\n`
    )).join('');
    let turns = 0;
    let turning = true;
    const turn = () => { if (!turning) return; turns += 1; setImmediate(turn); };
    setImmediate(turn);
    const startedAt = Date.now();
    const result = await get(ociDeps(t, { engine: { stdout: [body], stderr: [] } }).deps);
    const elapsed = Date.now() - startedAt;
    turning = false;
    assert.ok(elapsed < 3_000, `the read took ${elapsed} ms`);
    assert.equal(result.item.state, 'available');
    assert.equal(result.item.truncated, true);
    assert.ok(result.item.lines.length >= 2 && result.item.lines.length < 500);
    assert.equal(result.item.lines.at(-1).text, 'newest plain line');
    assert.equal(result.item.lines.at(-2).text, 'password=[REDACTED]');
    // Every masked hostile line is one slice of 8 ms or more, followed by a turn.
    assert.ok(turns >= result.item.lines.length - 1, `only ${turns} event loop turns`);
});

test('masking yields after each slice and stops at its cumulative budget, measured on an injected clock', async () => {
    let now = 0;
    const nowMs = () => (now += 2);
    let yields = 0;
    const entries = Array.from({ length: 1000 }, (_, index) => ({ text: `line ${index}` }));
    const result = await boundAgentLogLines(entries, 2 * 1024 * 1024, {
        nowMs,
        yieldImpl: async () => { yields += 1; },
    });
    // Each line measures 2 ms, so a slice reaches 8 ms every second line and
    // the 500 ms budget is used up after 250 lines.
    assert.equal(result.lines.length, 250);
    assert.equal(yields, 125);
    assert.equal(result.truncated, true);
    assert.equal(result.aborted, false);
    assert.deepEqual(result.lines.at(0), { text: 'line 750' });
    assert.deepEqual(result.lines.at(-1), { text: 'line 999' });

    const controller = new AbortController();
    const aborted = await boundAgentLogLines(entries, 2 * 1024 * 1024, {
        nowMs: () => (now += 8),
        signal: controller.signal,
        yieldImpl: async () => controller.abort(),
    });
    assert.deepEqual(aborted, { lines: [], truncated: false, aborted: true });
});

test('a deadline that fires while lines are being masked gives timeout and frees the slot', async (t) => {
    const deadline = manualDeadline();
    const { deps } = ociDeps(t, {
        setTimeoutImpl: deadline.setTimeoutImpl,
        clearTimeoutImpl: deadline.clearTimeoutImpl,
        maskClock: (() => { let now = 0; return () => (now += 8); })(),
        maskYield: async () => deadline.fire(),
    });
    const result = await get(deps);
    assert.deepEqual([result.item.state, result.item.reason, result.item.lines], ['error', 'timeout', []]);
    assert.deepEqual([deps.state.active, deps.state.inFlight.size], [0, 0]);
});

// ---------------------------------------------------------------------------
// Request hygiene (M7)
// ---------------------------------------------------------------------------

test('extra body keys are ignored, including workspaceRoot, through the dispatcher', async (t) => {
    const dirs = workspace(t);
    fs.writeFileSync(path.join(dirs.root, '.ploinky', 'agents.json'), JSON.stringify({ intruder: record() }));
    const plain = await executeWorkspaceLogOperation({ action: 'get', source: 'agent', agent: ID }, ociDeps(t).deps);
    const extra = await executeWorkspaceLogOperation({
        action: 'get', source: 'agent', agent: ID,
        workspaceRoot: dirs.root, logsDir: dirs.logsDir, runningDir: dirs.runningDir, state: null,
        readRegistrySnapshot: 'x', runtime: 'docker', containerId: OTHER_CONTAINER_ID, name: 'live', query: 'x',
    }, ociDeps(t).deps);
    assert.deepEqual(extra, plain);
    assert.equal(extra.item.state, 'available');

    const listed = await executeWorkspaceLogOperation(
        { action: 'list', source: 'agent', workspaceRoot: dirs.root },
        harness(t, { readRegistrySnapshot: () => ({ [ID]: record() }) }),
    );
    assert.deepEqual(listed.agents.map((agent) => agent.id), [ID]);
});
