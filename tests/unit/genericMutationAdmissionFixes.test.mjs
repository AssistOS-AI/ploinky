import '../helpers/isolatedWorkspaceRoot.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { register } from 'node:module';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';

import { runCacheCommand } from '../../cli/commands/cacheCommands.js';
import { registerInterface } from '../../cli/commands/inputState.js';
import { handleProfileCommand } from '../../cli/commands/profileCommands.js';
import { runSettingsMenu } from '../../cli/commands/settingsMenu.js';
import { handleSsoCommand } from '../../cli/commands/ssoCommands.js';
import { CONTROLLER_STATE_DIR, PROFILE_FILE, PLOINKY_WORKSPACE_ROOT, REPOS_DIR, ROUTING_FILE } from '../../cli/utils/config.js';
import { parseSecrets } from '../../cli/utils/security/secretVars.js';
import { getSsoConfig } from '../../cli/utils/security/sso.js';

const RESERVED = { code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED' };
const ADMISSION_URL = new URL('../../cli/utils/runtime/mutationAdmission.mjs', import.meta.url).href;
const host = 'published.example.test';
const agent = 'fixture/application';
const purgeConfig = ['purge-config', '--host', host, '--zone', 'a'.repeat(32), '--secret', 'publication/purge'];
const remoteCommands = [['clear', '--host', host], ['hold', '--agent', agent], ['release', '--agent', agent]];

process.env.PLOINKY_MASTER_KEY = '5'.repeat(64);
process.env.SOUL_GATEWAY_API_KEY = '';
for (const key of ['PLOINKY_RESERVATION_ID', 'PLOINKY_RESERVATION_TOKEN_FILE', 'PLOINKY_HOST_MUTATION_TOKEN']) {
    delete process.env[key];
}

async function reserveFromAnotherProcess(t) {
    const actor = spawn(process.execPath, ['--input-type=module', '-e', `
        const { acquireReservation, releaseReservation } = await import(${JSON.stringify(ADMISSION_URL)});
        const carrier = await acquireReservation({ kind: 'workflow', runId: 'generic-mutation' });
        process.once('message', () => {
            if (!releaseReservation({ carrier }).released) process.exitCode = 1;
            process.disconnect();
        });
        process.send('acquired');
    `], { cwd: PLOINKY_WORKSPACE_ROOT, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exit = once(actor, 'exit');
    t.after(async () => {
        if (actor.connected) actor.send('release');
        assert.deepEqual(await exit, [0, null]);
    });
    const [ready] = await Promise.race([once(actor, 'message'), exit]);
    assert.equal(ready, 'acquired');
}

function readClaims() {
    const directory = path.join(CONTROLLER_STATE_DIR, 'admission', 'claims');
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory).filter(name => name.endsWith('.json')).map(name =>
        JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')));
}

test('SSO binding and profile changes are refused under a foreign reservation while reads still work', async t => {
    const provider = path.join(REPOS_DIR, 'fixture', 'auth');
    fs.mkdirSync(path.join(provider, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(provider, 'manifest.json'), JSON.stringify({ ssoProvider: true }));
    fs.writeFileSync(path.join(provider, 'runtime', 'index.mjs'), 'export function createProvider() { return {}; }');
    fs.writeFileSync(ROUTING_FILE, JSON.stringify({ port: 8080, routes: {} }));
    await handleSsoCommand(['enable', 'fixture/auth']);
    assert.equal(getSsoConfig().providerAgent, 'fixture/auth');

    await reserveFromAnotherProcess(t);
    await handleSsoCommand(['status']);
    await handleProfileCommand(['show']);
    await assert.rejects(handleSsoCommand(['disable']), RESERVED);
    assert.equal(getSsoConfig().enabled, true);
    await assert.rejects(handleSsoCommand(['enable', 'fixture/auth']), RESERVED);
    await assert.rejects(handleProfileCommand(['default']), RESERVED);
    assert.equal(fs.existsSync(PROFILE_FILE), false);
});

test('an idle settings prompt does not hold a claim, and refusal cleans up the key handler', async t => {
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = value => { stdin.isRaw = value; };
    stdin.isRaw = false;
    const original = Object.getOwnPropertyDescriptor(process, 'stdin');
    Object.defineProperty(process, 'stdin', { configurable: true, value: stdin });
    registerInterface({ input: stdin });
    t.after(() => {
        registerInterface(null);
        Object.defineProperty(process, 'stdin', original);
        stdin.destroy();
    });
    let notifications = 0;
    const menu = runSettingsMenu({ onEnvChange: () => notifications++ });
    await new Promise(setImmediate);
    assert.equal(stdin.listenerCount('keypress'), 1);
    assert.deepEqual(readClaims(), []);
    await reserveFromAnotherProcess(t);

    const done = menu.then(value => ({ value }), error => ({ code: error.code }));
    try {
        for (const name of ['down', 'down', 'return', 'down', 'return']) stdin.emit('keypress', '', { name });
    } finally {
        // The old menu remains open after writing, so close it even on the baseline.
        stdin.emit('keypress', '', { name: 'escape' });
    }
    assert.deepEqual(await done, RESERVED);
    assert.equal(stdin.listenerCount('keypress'), 0);
    assert.equal(stdin.isRaw, false);
    assert.equal(parseSecrets().ACHILLES_DEBUG, undefined);
    assert.equal(notifications, 0);
});

test('network prune is refused under a foreign reservation while status still runs', async t => {
    // Substitute only the dispatcher's engine adapter and leave admission intact.
    const dockerURL = new URL('../../cli/sandbox/docker/index.js', import.meta.url).href;
    const networkURL = new URL('../../cli/sandbox/networkLifecycle.js', import.meta.url).href;
    const stubs = {
        '../sandbox/docker/index.js': `export * from ${JSON.stringify(dockerURL)}; export const getRuntime = () => 'fixture';`,
        '../sandbox/networkLifecycle.js': `
            export * from ${JSON.stringify(networkURL)};
            export const createNetworkLifecycleAdapter = () => ({
                status: () => ({ networks: [] }),
                prune() {
                    process.emit('generic-mutation-test-prune');
                    return { removed: [], preserved: [] };
                },
            });
        `,
    };
    register('data:text/javascript,' + encodeURIComponent(`
        const stubs = ${JSON.stringify(stubs)};
        export function resolve(specifier, context, next) {
            const stub = context.parentURL?.endsWith('/cli/commands/cli.js') && stubs[specifier];
            return stub ? { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true }
                : next(specifier, context);
        }
    `));
    const { handleCommand } = await import('../../cli/commands/cli.js');
    const pruneClaims = [];
    const observePrune = () => pruneClaims.push(readClaims().map(claim =>
        [claim.operation, claim.requireQuiescenceOnOwnerDeath]));
    process.on('generic-mutation-test-prune', observePrune);
    t.after(() => process.off('generic-mutation-test-prune', observePrune));
    await handleCommand(['network', 'prune']);
    await reserveFromAnotherProcess(t);
    await handleCommand(['network', 'status', '--json']);
    await assert.rejects(handleCommand(['network', 'prune']), RESERVED);
    assert.deepEqual(pruneClaims, [[['network-prune', true]]]);
});

test('cache configuration and operator requests are refused before dispatch under a foreign reservation', async t => {
    await reserveFromAnotherProcess(t);
    for (const args of [purgeConfig, ...remoteCommands]) {
        await assert.rejects(runCacheCommand(args, {
            configure: assert.fail, captureLease: assert.fail, request: assert.fail, report: assert.fail,
        }), RESERVED);
    }
});

test('cache claims cover asynchronous configuration and the private Router round trip', async () => {
    const generation = `sha256:${'1'.repeat(64)}`;
    const lease = { id: generation, activationId: randomUUID(), snapshot: { generation } };
    for (const args of [purgeConfig, ...remoteCommands]) {
        const [op] = args;
        let finish;
        const pending = runCacheCommand(args, {
            configure: () => new Promise(resolve => { finish = resolve; }),
            captureLease: () => lease,
            request: (_options, respond) => Object.assign(new EventEmitter(), {
                end() {
                    const purge = { host, outcome: 'accepted' };
                    const body = JSON.stringify(op === 'clear' ? { purge } : { success: true, purges: [purge] });
                    finish = () => respond(Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 200 }));
                },
            }),
            report() {},
        });
        const claims = readClaims();
        finish();
        assert.equal(await pending, 0);
        assert.deepEqual(claims.map(claim => [claim.operation, claim.requireQuiescenceOnOwnerDeath]),
            [[`cache-${op}`, op !== 'purge-config']]);
        assert.deepEqual(readClaims(), []);
    }
});
