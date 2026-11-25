import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { prepareLinkedRepositories } from '../../cli/utils/linkInstall.mjs';

test('common origin readers consult registry before creating a Git process', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-discovery-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    const repo = path.join(root, 'registered');
    const other = path.join(root, 'other');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [{
        name: 'registered', path: 'registered', origin: 'https://github.com/example/registered.git', branch: 'main',
        management: 'controller', robotEditable: true, state: 'active'
    }] }));
    const moduleUrl = pathToFileURL(path.resolve('cli/utils/repositoryOriginConfig.mjs')).href;
    const script = `
        import child from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        let sync = 0, async = 0;
        const originalSpawn = child.spawn;
        child.execFileSync = () => { sync++; return 'unregistered\\n'; };
        child.spawn = (...args) => { async++; return originalSpawn(...args); };
        syncBuiltinESMExports();
        const readers = await import(${JSON.stringify(moduleUrl)});
        const a = readers.readOriginFromGitConfig(process.argv[1]);
        const b = await readers.readOriginFromGitConfigAsync(process.argv[1]);
        const c = readers.readOriginFromGitConfig(process.argv[2]);
        await readers.readOriginFromGitConfigAsync(process.argv[2]);
        process.stdout.write(JSON.stringify({a,b,c,sync,async}));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, repo, other], {
        env: { ...process.env, PLOINKY_WORKSPACE_ROOT: root }, encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { a: 'https://github.com/example/registered.git',
        b: 'https://github.com/example/registered.git', c: 'unregistered', sync: 1, async: 1 });
});

test('registered link identity is data-only and the link keeps today\'s mount mode (D32)', t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'controller-link-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    fs.mkdirSync(path.join(root, 'Library', '.git'), { recursive: true });
    const origin = 'https://github.com/example/Library.git';
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [{
        name: 'Library', path: 'Library', origin, branch: 'main', management: 'controller',
        robotEditable: false, state: 'active'
    }] }));
    const options = { workspaceRoot: root, create: false, execFile() { throw new Error('unexpected git'); } };
    const mounts = prepareLinkedRepositories({ 'link-install': [origin] }, { ...options, writable: true });
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].readOnly, false);
    assert.equal(mounts[0].source, path.join(root, 'Library'));
    assert.equal(prepareLinkedRepositories({ 'link-install': [origin] }, { ...options, writable: false })[0].readOnly, true);
});

test('workspace discovery skips Git for registered paths and still probes unregistered paths', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-workspace-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    for (const name of ['registered', 'other']) fs.mkdirSync(path.join(root, name, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [{
        name: 'registered', path: 'registered', origin: 'https://github.com/example/registered.git', branch: 'main',
        management: 'controller', robotEditable: true, state: 'active'
    }] }));
    const moduleUrl = pathToFileURL(path.resolve('cli/utils/repos.js')).href;
    const script = `
        import child from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        const calls = [];
        const original = child.execFileSync;
        child.execFileSync = (...args) => { calls.push(args[1][1]); return original(...args); };
        syncBuiltinESMExports();
        const { findWorkspaceGitRepos } = await import(${JSON.stringify(moduleUrl)});
        const entries = findWorkspaceGitRepos(process.argv[1]);
        process.stdout.write(JSON.stringify({ entries, calls }));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, root], {
        env: { ...process.env, PLOINKY_WORKSPACE_ROOT: root }, encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(parsed.entries, [{ name: 'registered', path: path.join(root, 'registered'), management: 'controller' }]);
    assert.deepEqual(parsed.calls, [path.join(root, 'other')]);
});

test('origin aliases cannot map another name to an editable checkout', t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'controller-alias-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    fs.mkdirSync(path.join(root, 'editable', '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'editable', 'agent'));
    fs.writeFileSync(path.join(root, 'editable', 'agent', 'manifest.json'), '{}');
    const origin = 'https://github.com/example/repo.git';
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [{
        name: 'editable', path: 'editable', origin, branch: 'main', management: 'controller',
        robotEditable: true, state: 'active'
    }] }));
    const moduleUrl = pathToFileURL(path.resolve('cli/utils/repositorySource.mjs')).href;
    const agentModuleUrl = pathToFileURL(path.resolve('cli/utils/agentRepositorySource.mjs')).href;
    const script = `
        const { workspaceRepositoryPath } = await import(${JSON.stringify(moduleUrl)});
        const { sourceClass } = await import(${JSON.stringify(agentModuleUrl)});
        const options = { workspaceRoot: process.argv[1], url: process.argv[2] };
        process.stdout.write(JSON.stringify([workspaceRepositoryPath('editable', options), workspaceRepositoryPath('protected', options), sourceClass({repo:'editable'})]));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, root, origin], {
        env: { ...process.env, PLOINKY_WORKSPACE_ROOT: root }, encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [path.join(root, 'editable'), null, 'registered']);
});

test('generic update refuses registered checkout before its Git and lock hooks', t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'controller-update-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    const repo = path.join(root, 'editable');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [{
        name: 'editable', path: 'editable', origin: 'https://github.com/example/repo.git', branch: 'main',
        management: 'controller', robotEditable: true, state: 'active'
    }] }));
    const moduleUrl = pathToFileURL(path.resolve('cli/utils/git/verifiedUpdate.js')).href;
    const script = `
        const { updateCheckoutFastForward } = await import(${JSON.stringify(moduleUrl)});
        const result = updateCheckoutFastForward({ repoPath: process.argv[1], phase: 'workspace-repository',
            exec() { throw new Error('unexpected git'); }, acquireLock() { throw new Error('unexpected lock'); } });
        process.stdout.write(JSON.stringify(result));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, repo], {
        env: { ...process.env, PLOINKY_WORKSPACE_ROOT: root }, encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(result.stdout);
    assert.equal(record.outcome, 'skipped');
    assert.equal(record.code, 'editable-checkout-controller-path');
    assert.equal(record.attempted, false);
});

test('remote probes skip a registered path before Git and never consult the registry for a URL', t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'controller-probe-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    for (const name of ['registered', 'other']) fs.mkdirSync(path.join(root, name, '.git'), { recursive: true });
    const registry = path.join(root, '.ploinky/data/editable-repos.json');
    fs.writeFileSync(registry, JSON.stringify({ version: 1, entries: [{
        name: 'registered', path: 'registered', origin: 'https://github.com/example/registered.git', branch: 'main',
        management: 'controller', robotEditable: true, state: 'active' }] }));
    const moduleUrl = pathToFileURL(path.resolve('cli/utils/repos.js')).href;
    const script = `
        import child from 'node:child_process';
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const calls = [];
        child.execFileSync = (command, args) => { calls.push(args.join(' ')); throw new Error('git unavailable'); };
        syncBuiltinESMExports();
        const repos = await import(${JSON.stringify(moduleUrl)});
        const [registered, other] = process.argv.slice(1);
        const out = {
            remoteRegistered: repos.remoteBranchExists(registered, 'main'),
            reachRegistered: repos.checkGitRemoteReachable(registered),
            callsAfterRegistered: calls.length,
            remoteOther: repos.remoteBranchExists(other, 'main'),
            callsAfterOther: calls.length,
        };
        // A URL is never a registered path: a broken registry must not turn the probe into a throw.
        fs.writeFileSync(process.env.REGISTRY, '{');
        out.remoteUrl = repos.remoteBranchExists('https://github.com/example/x.git', 'main');
        console.log(JSON.stringify(out));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, path.join(root, 'registered'), path.join(root, 'other')], {
        env: { ...process.env, PLOINKY_WORKSPACE_ROOT: root, REGISTRY: registry }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), {
        remoteRegistered: false,
        reachRegistered: { reachable: false, skipped: true, reason: 'editable-checkout-controller-path', remote: 'origin' },
        callsAfterRegistered: 0, remoteOther: false, callsAfterOther: 1, remoteUrl: false });
});
