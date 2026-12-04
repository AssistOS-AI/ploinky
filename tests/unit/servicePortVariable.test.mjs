import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { releaseServicePortVariable } from '../../cli/server/servicePortVariable.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const watchdogUrl = new URL('../../cli/server/Watchdog.js', import.meta.url).href;
const secretVarsUrl = pathToFileURL(path.join(repoRoot, 'cli/utils/security/secretVars.js')).href;

test('releaseServicePortVariable removes only PORT and returns its value', () => {
    const env = { PORT: '8080', PATH: '/bin', PLOINKY_ROUTER_HOST_PORT: '8097' };
    assert.equal(releaseServicePortVariable(env), '8080');
    assert.deepEqual(env, { PATH: '/bin', PLOINKY_ROUTER_HOST_PORT: '8097' });
    assert.equal(releaseServicePortVariable(env), undefined);
    assert.deepEqual(env, { PATH: '/bin', PLOINKY_ROUTER_HOST_PORT: '8097' });
});

test('the Watchdog keeps its validated port but drops PORT from its own environment', () => {
    const env = { ...process.env, PLOINKY_WATCHDOG_TEST_MODE: '1', PORT: '8080' };
    const probe = `const m = await import(${JSON.stringify(watchdogUrl)});`
        + 'process.stdout.write(JSON.stringify({ config: m.CONFIG.PORT, env: process.env.PORT ?? null }));';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const observed = JSON.parse(result.stdout.trim().split('\n').pop());
    assert.deepEqual(observed, { config: 8080, env: null });
});

test('the Watchdog still hands the Router child its port explicitly', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'cli/server/Watchdog.js'), 'utf8');
    const configPort = source.indexOf("PORT: parseRouterPort(process.env.PORT || '8080'");
    const release = source.indexOf('releaseServicePortVariable();');
    assert.ok(configPort >= 0 && release > configPort, 'PORT must be released after CONFIG reads it');
    assert.match(source, /PORT: String\(CONFIG\.PORT\)/);
});

test('the Router releases PORT right after validating it, before it builds any service', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'cli/server/RoutingServer.js'), 'utf8');
    const validation = source.indexOf('managed Router requires PORT to be exactly 8080');
    const release = source.indexOf('releaseServicePortVariable();');
    const services = source.indexOf('await initializeTTYFactories()');
    assert.ok(validation >= 0, 'the PORT validation must remain');
    assert.ok(release > validation, 'PORT must be released after the validation');
    assert.ok(services > release, 'PORT must be released before the Router builds its services');
});

// The QA failure: a Marketplace enable runs in a worker thread of the Router,
// which inherits the Router's PORT=8080, and the manifest default of the agent's
// PORT loses to process.env during env resolution.
test('a worker started after the release resolves a manifest PORT default, not the service port', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-service-port-'));
    const savedEnv = { ...process.env };
    const cwd = process.cwd();
    t.after(() => {
        process.chdir(cwd);
        for (const name of Object.keys(process.env)) {
            if (!Object.hasOwn(savedEnv, name)) delete process.env[name];
        }
        Object.assign(process.env, savedEnv);
        fs.rmSync(workspace, { recursive: true, force: true });
    });
    process.chdir(workspace);
    // Stop .env discovery at the fixture.
    fs.writeFileSync(path.join(workspace, '.env'), '');
    process.env.PLOINKY_WORKSPACE_ROOT = workspace;
    process.env.PLOINKY_MASTER_KEY = randomUUID();

    const workerFile = path.join(workspace, 'resolve-port.mjs');
    fs.writeFileSync(workerFile, [
        "import { parentPort } from 'node:worker_threads';",
        `const { buildEnvMap } = await import(${JSON.stringify(secretVarsUrl)});`,
        "const profileConfig = { env: { PORT: { default: '7000' } } };",
        "const manifest = { name: 'portDefault', profiles: { default: profileConfig } };",
        "const env = buildEnvMap(manifest, profileConfig, { agentName: 'portDefault', repoName: 'fixture', profileName: 'default', forRuntime: true });",
        'parentPort.postMessage(env.PORT ?? null);',
    ].join('\n'));
    // Like the Marketplace workers, the worker inherits process.env. The test
    // runner's relative --import would not resolve from the fixture directory.
    const resolveInWorker = () => new Promise((resolve, reject) => {
        const worker = new Worker(workerFile, { execArgv: [] });
        worker.once('message', resolve);
        worker.once('error', reject);
    });

    process.env.PORT = '8080';
    assert.equal(await resolveInWorker(), '8080', 'an inherited service PORT overrides the manifest default');
    releaseServicePortVariable();
    assert.equal(await resolveInWorker(), '7000');
});
