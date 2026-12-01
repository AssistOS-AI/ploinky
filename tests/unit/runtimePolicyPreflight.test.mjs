import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../cli/tools/runtimePolicyPreflight.mjs', import.meta.url));
const names = { default: {}, dev: {}, qa: {}, prod: {} };

function fixture(t) {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-inventory-')));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const repo = path.join(workspace, '.ploinky/repos/example');
    fs.mkdirSync(repo, { recursive: true });
    const write = (target, value) => fs.writeFileSync(target, JSON.stringify(value));
    const manifest = (agent, data) => {
        const dir = path.join(repo, agent);
        fs.mkdirSync(dir, { recursive: true });
        write(path.join(dir, 'manifest.json'), data);
    };
    manifest('front', { agent: 'node front.js', enable: ['example/helper'], profiles: names });
    manifest('helper', { agent: 'node helper.js', profiles: names });
    manifest('manual', { agent: 'node manual.js', profiles: names });
    write(path.join(repo, 'front/mcp-config.json'), { tools: [{ name: 'write', tags: ['prod-disabled'] }] });
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { stdio: 'pipe' });
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'Fixture source');
    const registry = {
        _config: { static: { agent: 'example/front' } },
        front: { type: 'agent', repoName: 'example', agentName: 'front', profile: 'default' },
        manual: { type: 'agent', repoName: 'example', agentName: 'manual', profile: 'default' },
    };
    write(path.join(workspace, '.ploinky/agents.json'), registry);
    const run = () => spawnSync(process.execPath, [cli, '--workspace', workspace, '--profile', 'prod', '--json'], {
        cwd: workspace, encoding: 'utf8', env: { ...process.env, PLOINKY_WORKSPACE_ROOT: workspace },
    });
    return { workspace, repo, manifest, run };
}

test('candidate preflight inventories enabled and graph-only sources without writing runtime state', t => {
    const { workspace, run } = fixture(t);
    const before = fs.readdirSync(path.join(workspace, '.ploinky'), { recursive: true }).sort();
    const res = run();
    assert.equal(res.status, 0, res.stderr);
    const result = JSON.parse(res.stdout);
    assert.deepEqual(Object.keys(result).sort(), ['count', 'inventoryDigest', 'profile', 'schema']);
    assert.equal(result.count, 3);
    assert.match(result.inventoryDigest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(JSON.parse(run().stdout).inventoryDigest, result.inventoryDigest);
    assert.deepEqual(fs.readdirSync(path.join(workspace, '.ploinky'), { recursive: true }).sort(), before);
});

test('a default-only manual agent and an unresolved graph dependency refuse a production upgrade', t => {
    const { manifest, run } = fixture(t);
    manifest('manual', { profiles: { default: {} } });
    const missingProfile = run();
    assert.notEqual(missingProfile.status, 0);
    assert.match(missingProfile.stderr, /manual|prod/i);
    manifest('manual', { profiles: names });
    manifest('front', { profiles: names, enable: ['example/absent no-wait'] });
    const missingSource = run();
    assert.notEqual(missingSource.status, 0);
    assert.match(missingSource.stderr, /absent/);
});

test('an uncommitted MCP tool policy cannot authorize a runtime advance', t => {
    const { repo, run } = fixture(t);
    fs.writeFileSync(path.join(repo, 'front/mcp-config.json'), '{"tools":[]}');
    const res = run();
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /policy capture refused/);
});

test('a complete but locally edited profile manifest is not evidence for the source revision', t => {
    const { manifest, run } = fixture(t);
    manifest('manual', { agent: 'node manual.js', profiles: names, description: 'local edit' });
    const res = run();
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /manifest.json must match the committed source and index/);
});
