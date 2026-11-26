import assert from 'node:assert/strict';
import test from 'node:test';
import { runOuterCli } from '../../ploinky-box/bin/ploinky-box.mjs';
import { BOX_LABELS } from '../../ploinky-box/constants.mjs';

const containerId = 'a'.repeat(64);
const workspaceRoot = '/test/workspace';
const routes = [
    ['editable-repo', 'status', '--json'],
    ['editable-repo', 'list', '--json'],
    ['editable-repo', 'digest', '--json'],
    ['editable-repo', 'verify-protected', '--json'],
    ['sources', 'digest', '--json'],
    ['reservation', 'show', '--json'],
    ['update', 'agent', 'fixture/alpha', '--plan', '--no-write', '--json'],
    ['update', 'agent', 'fixture/alpha', '--plan', '--fetch', '--json'],
];

function fixture({ running = true } = {}) {
    const calls = [];
    const status = {
        state: running ? 'running-initialized' : 'stopped',
        identity: { workspaceRoot },
        ownership: {
            engine: { name: 'test-engine' },
            handles: {
                container: {
                    id: containerId,
                    labels: { [BOX_LABELS.routerHostPort]: '8080', [BOX_LABELS.mediaHostPort]: '7882' },
                },
            },
        },
    };
    const options = {
        cwd: () => workspaceRoot, detectInsideBox: () => false, env: {},
        supervisor: {
            inspectBoxStatus() { calls.push('status'); return status; },
            prepareBoxForCommand() { assert.fail('read/preview must not prepare the Box'); },
            runPreparedCommand() { assert.fail('read/preview must not take mutation admission'); },
            runAgentUpdateTransaction() { assert.fail('read/preview must not apply an update'); },
        },
        execute(command, args) { calls.push({ command, args }); return 0; },
        errorOutput: { write(message) { calls.push(message); } },
    };
    return { options, calls };
}

for (const argv of routes) {
    test(`${argv.join(' ')} forwards only to an already running Box`, async () => {
        const { options, calls } = fixture();
        assert.equal(await runOuterCli(argv, options), 0);
        const [status, exec] = calls;
        assert.equal(calls.length, 2);
        assert.equal(status, 'status');
        assert.equal(exec.command, 'test-engine');
        assert.deepEqual(exec.args.slice(-argv.length - 2), [containerId, '/opt/ploinky/bin/ploinky-local', ...argv]);
        assert.ok(!exec.args.includes('PLOINKY_HOST_MUTATION_TOKEN'));
        assert.equal(exec.args.includes('PLOINKY_AGENT_UPDATE_HOST_PREVIEW=1'), argv[0] === 'update');

        const stopped = fixture({ running: false });
        assert.equal(await runOuterCli(argv, stopped.options), 1);
        assert.equal(stopped.calls.length, 2);
        assert.equal(stopped.calls[0], 'status');
        assert.match(stopped.calls[1], /not running/u);
    });
}

test('invalid plans and the internal operation form are refused before Box discovery', async () => {
    for (const args of [
        ['fixture/alpha', '--plan', '--no-write', '--fetch'],
        ['fixture/../alpha'],
        ['--operation', 'b'.repeat(32)],
    ]) {
        const { options, calls } = fixture();
        await assert.rejects(runOuterCli(['update', 'agent', ...args], options));
        assert.deepEqual(calls, []);
    }
});
