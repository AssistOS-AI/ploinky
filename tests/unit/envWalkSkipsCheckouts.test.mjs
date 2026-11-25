import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const url = (relative) => pathToFileURL(path.join(repositoryRoot, relative)).href;

// <ws>/robo is a registered editable checkout a robot can write.
function fixture(t) {
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-env-walk-')));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    const robo = path.join(ws, 'robo');
    const sub = path.join(robo, 'sub');
    fs.mkdirSync(path.join(ws, '.ploinky', 'data'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(ws, '.ploinky', 'data', 'editable-repos.json'),
        JSON.stringify({ version: 1, entries: [{ name: 'robo', path: 'robo', origin: 'https://github.com/example/robo',
            branch: 'main', management: 'controller', robotEditable: true, state: 'active' }] }));
    return { ws, robo, sub };
}

function runIn(cwd, script) {
    const env = { ...process.env };
    delete env.PLOINKY_MASTER_KEY;
    delete env.PLOINKY_WORKSPACE_ROOT;
    delete env.ROBOT_ONLY_VAR;
    delete env.OPERATOR_VAR;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

test('populateProcessEnvFromEnvFile from inside a checkout keeps the workspace master key', (t) => {
    const { ws, robo, sub } = fixture(t);
    fs.writeFileSync(path.join(ws, '.env'), 'PLOINKY_MASTER_KEY=operator-key\nOPERATOR_VAR=from-workspace\n');
    fs.writeFileSync(path.join(robo, '.env'), 'PLOINKY_MASTER_KEY=robot-key\nROBOT_ONLY_VAR=planted\n');
    fs.writeFileSync(path.join(sub, '.env'), 'PLOINKY_MASTER_KEY=robot-key\nROBOT_ONLY_VAR=planted\n');
    const out = runIn(sub, `
        import path from 'node:path';
        const mk = await import(${JSON.stringify(url('cli/utils/security/masterKey.js'))});
        const llm = await import(${JSON.stringify(url('cli/commands/llmProviderUtils.js'))});
        const before = mk.resolveMasterKeySeed({ managedBox: false });
        const viaDir = llm.resolveEnvFilePath(process.cwd());
        const viaFile = llm.resolveEnvFilePath(path.resolve(process.cwd(), '.env'));
        const viaNone = llm.resolveEnvFilePath();
        const upwards = llm.findEnvFileUpwards(process.cwd());
        llm.populateProcessEnvFromEnvFile(viaDir);
        process.stdout.write(JSON.stringify({ before, viaDir, viaFile, viaNone, upwards,
            after: mk.resolveMasterKeySeed({ managedBox: false }),
            envKey: process.env.PLOINKY_MASTER_KEY ?? null,
            robot: process.env.ROBOT_ONLY_VAR ?? null,
            operator: process.env.OPERATOR_VAR ?? null }));
    `);
    const trusted = path.join(ws, '.env');
    assert.equal(out.before, 'operator-key');
    assert.deepEqual([out.viaDir, out.viaFile, out.viaNone, out.upwards], [trusted, trusted, trusted, trusted]);
    assert.equal(out.after, 'operator-key');
    assert.equal(out.envKey, null, 'the master key is never copied into process.env');
    assert.equal(out.robot, null);
    assert.equal(out.operator, 'from-workspace');
});

test('populateProcessEnvFromEnvFile never copies the master key, even from the workspace .env', (t) => {
    const { ws } = fixture(t);
    fs.writeFileSync(path.join(ws, '.env'), 'PLOINKY_MASTER_KEY=operator-key\nOPERATOR_VAR=from-workspace\n');
    const out = runIn(ws, `
        const llm = await import(${JSON.stringify(url('cli/commands/llmProviderUtils.js'))});
        llm.populateProcessEnvFromEnvFile(llm.resolveEnvFilePath(process.cwd()));
        process.stdout.write(JSON.stringify({ envKey: process.env.PLOINKY_MASTER_KEY ?? null, operator: process.env.OPERATOR_VAR ?? null }));
    `);
    assert.equal(out.envKey, null);
    assert.equal(out.operator, 'from-workspace');
});

test('the missing-secrets message names the workspace .env, not one inside a checkout', (t) => {
    const { ws, sub } = fixture(t);
    const out = runIn(sub, `
        const injector = await import(${JSON.stringify(url('cli/utils/security/secretInjector.js'))});
        process.stdout.write(JSON.stringify({ message: injector.formatMissingSecretsError(['API_TOKEN'], 'demo') }));
    `);
    assert.ok(out.message.includes(`3. Add them to ${path.join(ws, '.env')}`), out.message);
    assert.ok(!out.message.includes(path.join(sub, '.env')), out.message);
});
