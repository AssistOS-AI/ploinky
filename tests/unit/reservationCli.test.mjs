import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = new URL('../../cli/index.js', import.meta.url);
const commands = new URL('../../cli/commands/cli.js', import.meta.url);

function workspace(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reservation-cli-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { ...process.env, PLOINKY_WORKSPACE_ROOT: root };
    function reservation(...args) {
        const result = spawnSync(process.execPath, [fileURLToPath(cli), 'reservation', ...args], {
            cwd: root, env, encoding: 'utf8', timeout: 10_000,
        });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
    }
    function dispatch(script) {
        return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            cwd: root, env, encoding: 'utf8', timeout: 10_000,
        });
    }
    return { reservation, dispatch, env };
}

test('AC1-5 enable agent CLI reports reserved at the configured deadline with bounded attempts', t => {
    const { reservation, dispatch, env } = workspace(t);
    reservation('acquire', '--kind', 'workflow', '--run-id', 'deploy-a');
    env.PLOINKY_WORKSPACE_MUTATION_WAIT_MS = '2000';
    const child = dispatch(`
        import fs from 'node:fs';
        import { handleCommand } from ${JSON.stringify(commands.href)};
        let attempts = 0;
        const write = fs.writeFileSync;
        fs.writeFileSync = function (file, data, options) {
            if (typeof file === 'string' && file.endsWith('/workspace-start.json') && options?.flag === 'wx') attempts++;
            return write.call(this, file, data, options);
        };
        const start = performance.now();
        try { await handleCommand(['enable','agent','liveFixture/beta']); }
        catch (e) {
            console.log(JSON.stringify({ code:e.code, reason:e.reason, elapsed:performance.now()-start, attempts }));
            process.exitCode = 1;
        }
    `);
    assert.equal(child.status, 1, child.stderr);
    const { code, reason, elapsed, attempts } = JSON.parse(child.stdout.trim().split('\n').at(-1));
    assert.deepEqual({ code, reason }, { code: 'workspace_mutation_lock_timeout', reason: 'reserved' });
    assert.ok(elapsed >= 2_000 && elapsed < 4_000, `elapsed ${elapsed} ms`);
    assert.ok(attempts >= 3 && attempts <= 10, `${attempts} attempts`);
});

test('AC1-15 stop dispatch completes with a foreign reservation and preserves an owner stop', t => {
    const { reservation, dispatch, env } = workspace(t);
    const pair = reservation('acquire', '--kind', 'workflow', '--run-id', 'deploy-a');
    const stop = () => {
        // The empty workspace has no agents, PID file or persisted Router port.
        const child = dispatch(`import { handleCommand } from ${JSON.stringify(commands.href)}; await handleCommand(['stop']);`);
        assert.equal(child.status, 0, child.stderr);
        assert.match(child.stdout, /Stopped 0 configured agent containers/);
    };
    env.PLOINKY_RESERVATION_ID = pair.reservationId;
    env.PLOINKY_RESERVATION_TOKEN_FILE = pair.tokenFile;
    stop();
    assert.equal(reservation('show').phase, 'acquired');
    delete env.PLOINKY_RESERVATION_ID;
    delete env.PLOINKY_RESERVATION_TOKEN_FILE;
    stop();
    const result = reservation('show');
    assert.equal(result.phase, 'recovery-required');
    assert.equal(result.recoveryReason, 'stop');
});

test('agent configuration, profile secrets, hook and Git environments exclude mutation authority', async t => {
    const { env, dispatch } = workspace(t);
    for (const name of ['PLOINKY_HOST_MUTATION_TOKEN', 'PLOINKY_RESERVATION_ID', 'PLOINKY_RESERVATION_TOKEN_FILE']) {
        env[name] = 'fixture-controller-only';
    }
    const moduleUrl = relative => new URL(relative, import.meta.url).href;
    const child = dispatch(`
        import assert from 'node:assert/strict';
        import { buildEnvMap, resolveManifestImage } from ${JSON.stringify(moduleUrl('../../cli/utils/security/secretVars.js'))};
        import { getSecret, getSecrets } from ${JSON.stringify(moduleUrl('../../cli/utils/security/secretInjector.js'))};
        import { stripReservedAgentEnv } from ${JSON.stringify(moduleUrl('../../cli/utils/security/agentIdentityEnv.js'))};
        import { buildGitEnvironment } from ${JSON.stringify(moduleUrl('../../cli/utils/git/gitExec.js'))};
        for (const name of ['PLOINKY_HOST_MUTATION_TOKEN','PLOINKY_RESERVATION_ID','PLOINKY_RESERVATION_TOKEN_FILE']) {
            const manifest = { env: [{ name: 'EXPORTED', varName: name }] };
            assert.equal(buildEnvMap(manifest, null).EXPORTED, undefined);
            assert.equal(getSecret(name), undefined);
            assert.deepEqual(getSecrets([name]), {});
            assert.equal(stripReservedAgentEnv({ ...process.env })[name], undefined);
            assert.equal(buildGitEnvironment(process.env)[name], undefined);
            assert.throws(() => resolveManifestImage({ image: '$' + '{' + name + '}' }, null));
        }
    `);
    assert.equal(child.status, 0, child.stderr);
});
