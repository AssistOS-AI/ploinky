import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { launchCli } from '../../cli/index.js';
import { formatUpdateRequestArgs, parseUpdateRequest } from '../../cli/commands/updateRequest.js';

const id = 'f'.repeat(32);

function workspace(t, { initialized = true } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-update-cli-'));
    if (initialized) fs.mkdirSync(path.join(root, '.ploinky'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test('update agent apply, preview and recovery parse to canonical requests', () => {
    for (const argv of [
        ['agent', 'A.repo/target-v2'],
        ['agent', 'repo/agent', '--plan', '--no-write', '--json'],
        ['agent', 'repo/agent', '--plan', '--fetch', '--json'],
        ['agent', '--recover', id, '--json'],
        ['agent', '--operation', id],
    ]) {
        const request = parseUpdateRequest(argv);
        assert.equal(request.kind, 'agent');
        const emitted = formatUpdateRequestArgs(request);
        assert.equal(emitted[0], 'update');
        assert.deepEqual(parseUpdateRequest(emitted.slice(1)), request);
    }
});

test('invalid agent update syntax never imports core or bootstraps AgentLib', async t => {
    const root = workspace(t, { initialized: false });
    const forbidden = () => assert.fail('mutable or initializing launch path was reached');
    const deps = {
        env: { PLOINKY_WORKSPACE_ROOT: root }, bootstrapAgentLibImpl: forbidden, importCoreImpl: forbidden,
    };
    for (const args of [
        ['agent'],
        ['agent', 'repo/../agent'],
        ['agent', 'repo/agent', '--accept-privileges', id],
        ['agent', 'repo/agent', '--prepared', id],
        ['agent', 'repo/agent', '--plan', '--fetch', '--no-write'],
        ['agent', 'repo/agent', '--no-write'],
        ['agent', 'repo/agent', '--json', '--json'],
        ['agent', '--recover', id, '--plan'],
        ['agent', 'repo/agent', '--operation', id],
    ]) {
        await assert.rejects(launchCli(['update', ...args], deps), { code: /^PLOINKY_UPDATE_/u });
    }
    await assert.rejects(launchCli(['update', 'agent', 'repo/agent', '--plan', '--no-write'], deps), /initialized/);
    assert.deepEqual(fs.readdirSync(root), []);
});

test('public core entry forwards exact runner statuses through read-only AgentLib bootstrap', async t => {
    const root = workspace(t);
    for (const exit of [0, 1, 3, 4, 5]) {
        const observed = [];
        const args = ['update', 'agent', 'repo/agent', '--json'];
        const result = await launchCli(args, {
            env: { PLOINKY_WORKSPACE_ROOT: root },
            bootstrapAgentLibImpl: async options => observed.push(options.readOnly),
            importCoreImpl: async () => ({ runCoreCli: async (forwarded, { agentUpdate }) => {
                assert.deepEqual(forwarded, args);
                assert.equal(agentUpdate.action, 'apply');
                return exit;
            } }),
        });
        assert.deepEqual(observed, [true]);
        assert.equal(result, exit);
        assert.deepEqual(fs.readdirSync(path.join(root, '.ploinky')), []);
    }
});

test('command publishes one structured host result and preserves every exit', async t => {
    const { runAgentUpdateCommand } = await import('../../cli/commands/agentUpdate/command.mjs');
    const root = workspace(t);
    const request = parseUpdateRequest(['agent', 'repo/agent', '--json']);
    for (const exit of [0, 1, 3, 4, 5]) {
        const expected = { ok: exit === 0, exit, outcome: 'fixture', plan: null, restartScope: null,
            metadata: null, codeActivated: false, warnings: [] };
        const output = [];
        const reports = [];
        const got = await runAgentUpdateCommand(request, {
            workspaceRoot: root,
            env: { PLOINKY_HOST_MUTATION_TOKEN: id, PLOINKY_UPDATE_OPERATION: id },
            makeOperationId: () => id,
            loadRunner: async () => ({ runAgentUpdate: async input => {
                assert.deepEqual(input, { repo: 'repo', agent: 'agent', plan: false, noWrite: false,
                    fetch: false, requestSource: 'cli', viaHost: true, operationId: id });
                return expected;
            } }),
            write: text => output.push(text),
            publishCoreResult: (kind, result, options) => reports.push([kind, result, options.nonce]),
        });
        assert.equal(got, exit);
        assert.deepEqual(JSON.parse(output.join('')), expected);
        assert.deepEqual(reports, [['agent-update', {
            exitCode: exit, restartScope: null, codeActivated: false, operationId: id, hostContinuation: null,
        }, id]]);
    }
});

test('a whole host continuation publishes its authority only through the private report', async t => {
    const { runAgentUpdateCommand } = await import('../../cli/commands/agentUpdate/command.mjs');
    const request = parseUpdateRequest(['agent', 'repo/agent', '--json']);
    const reservationId = 'a'.repeat(32);
    const hostContinuation = { reservationId, tokenFile: `.ploinky/data/reservations/${reservationId}/token`, opId: id };
    const output = [];
    const reports = [];
    const exit = await runAgentUpdateCommand(request, {
        workspaceRoot: workspace(t), env: { PLOINKY_HOST_MUTATION_TOKEN: id, PLOINKY_UPDATE_OPERATION: id },
        makeOperationId: () => id,
        loadRunner: async () => ({ runAgentUpdate: async () => ({ exit: 0, restartScope: 'whole',
            codeActivated: false, hostContinuation }) }),
        write: bytes => output.push(bytes), writeError: bytes => output.push(bytes),
        publishCoreResult: (kind, result, options) => reports.push([kind, result, options.nonce]),
    });
    assert.equal(exit, 0);
    assert.deepEqual(output, []);
    assert.deepEqual(reports, [['agent-update', {
        exitCode: 0, restartScope: 'whole', codeActivated: false, operationId: id, hostContinuation,
    }, id]]);
});

test('--json keeps import and runner diagnostics on stderr and returns a single result on stdout', async t => {
    const { runAgentUpdateCommand } = await import('../../cli/commands/agentUpdate/command.mjs');
    const request = parseUpdateRequest(['agent', 'repo/agent', '--plan', '--no-write', '--json']);
    const diagnostics = [];
    const output = [];
    t.mock.method(process.stderr, 'write', bytes => { diagnostics.push(String(bytes)); return true; });
    const result = { ok: true, exit: 0, outcome: 'preview', plan: { preparedId: null } };
    const got = await runAgentUpdateCommand(request, {
        workspaceRoot: workspace(t),
        env: {},
        write: bytes => output.push(bytes),
        publishCoreResult() { assert.fail('read-only preview tried to write a host report'); },
        async loadRunner() {
            console.log('import diagnostic');
            return { runAgentUpdate(input) {
                assert.equal(input.plan, true);
                assert.equal(input.noWrite, true);
                process.stdout.write('runner progress\n');
                return result;
            } };
        },
    });
    assert.equal(got, 0);
    assert.deepEqual(diagnostics, ['import diagnostic\n', 'runner progress\n']);
    assert.deepEqual(output, [JSON.stringify(result) + '\n']);
});

test('host preview context applies only to planning and publishes no host result', async t => {
    const { runAgentUpdateCommand } = await import('../../cli/commands/agentUpdate/command.mjs');
    const root = workspace(t);
    for (const flags of [['--plan'], ['--plan', '--no-write'], []]) {
        const request = parseUpdateRequest(['agent', 'repo/agent', '--json', ...flags]);
        let planned;
        const got = await runAgentUpdateCommand(request, {
            workspaceRoot: root,
            env: { PLOINKY_AGENT_UPDATE_HOST_PREVIEW: '1' },
            write() {},
            publishCoreResult() { assert.fail('host preview must not publish a control result'); },
            loadRunner: async () => ({ runAgentUpdate(input) {
                planned = input;
                return { ok: true, exit: 0, outcome: 'fixture' };
            } }),
        });
        assert.equal(got, 0);
        assert.equal(planned.viaHost, flags.includes('--plan'));
    }
});

test('text output sanitizes terminal controls in launch-window paths while JSON preserves the filename', async () => {
    const { printAgentUpdateResult } = await import('../../cli/commands/agentUpdate/command.mjs');
    const name = 'worker/\x1b[2J\r\ncode';
    const result = { exit: 5, outcome: 'activated-unproven', windowPaths: [name] };
    let text = '';
    printAgentUpdateResult(result, { writeError: line => { text += line; } });
    assert.match(text, /Launch window: worker\/\?\[2J\?\?code\n$/u);
    let json;
    printAgentUpdateResult(result, { json: true, write: line => { json = JSON.parse(line); } });
    assert.deepEqual(json.windowPaths, [name]);
});
