import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// AC0a-10 and AC0a-11. Every scenario runs in its own Node process because the
// workspace root is fixed when `config.js` is first imported. A preload wraps
// spawn, spawnSync, exec, execSync, execFile and execFileSync (the wrappers in
// `gitCommand.js` and `gitExec.js` reach Git only through them) and records
// each Git invocation with its -C, --git-dir, --work-tree, cwd and GIT_DIR /
// GIT_WORK_TREE targets. Only local read subcommands run inside the fixture;
// anything else (fetch, ls-remote, clone, checkout, ...) is recorded and refused,
// as is every target outside the fixture. A control run of the same scenario
// without the registry file proves the trace sees the registered paths.

const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const url = file => pathToFileURL(path.join(sourceRoot, file)).href;
const origins = {
    robo: 'https://github.com/example/robo.git',
    Library: 'https://github.com/example/Library.git',
    nested: 'https://github.com/example/nested.git',
    plain: 'https://github.com/example/plain.git',
};

const PRELOAD = `
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const fixtureRoot = process.env.TRACE_FIXTURE_ROOT;
const traceFile = process.env.TRACE_FILE;
const readOnly = new Set(['config', 'rev-parse', 'symbolic-ref', 'status', 'remote', 'rev-list', 'for-each-ref']);
const real = value => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };
const inside = value => { const target = real(value); const root = real(fixtureRoot); return target === root || target.startsWith(root + path.sep); };
function targets(args, options) {
    const found = [];
    const cwd = path.resolve(options?.cwd || process.cwd());
    found.push({ kind: 'cwd', value: cwd });
    const env = options?.env || process.env;
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE']) if (env[key]) found.push({ kind: key, value: path.resolve(cwd, env[key]) });
    for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]);
        if (arg === '-C' && i + 1 < args.length) found.push({ kind: '-C', value: path.resolve(cwd, String(args[++i])) });
        else if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=')) found.push({ kind: arg.split('=')[0], value: path.resolve(cwd, arg.slice(arg.indexOf('=') + 1)) });
        else if ((arg === '--git-dir' || arg === '--work-tree') && i + 1 < args.length) found.push({ kind: arg, value: path.resolve(cwd, String(args[++i])) });
        else if (path.isAbsolute(arg) && arg !== '/dev/null') found.push({ kind: 'positional', value: arg });
    }
    return found;
}
function subcommand(args) {
    for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]);
        if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree') { i++; continue; }
        if (arg.startsWith('-')) continue;
        return arg;
    }
    return '';
}
function wrap(name, gitArgs) {
    const original = childProcess[name];
    childProcess[name] = function traced(first, ...rest) {
        const shell = name === 'exec' || name === 'execSync';
        let args = [];
        let options;
        if (shell) { args = String(first).split(/\\s+/u); options = rest.find(value => value && typeof value === 'object' && !Array.isArray(value)); }
        else { args = Array.isArray(rest[0]) ? rest[0] : []; options = Array.isArray(rest[0]) ? rest[1] : rest[0]; }
        const isGit = shell ? args.some(part => path.basename(part) === 'git') : path.basename(String(first)) === 'git';
        if (!isGit) return original.call(this, first, ...rest);
        if (shell) args = args.slice(args.findIndex(part => path.basename(part) === 'git') + 1);
        const found = targets(args, options);
        const outside = found.some(item => item.kind !== 'positional' && !inside(item.value));
        const sub = subcommand(args);
        const blocked = outside || !readOnly.has(sub);
        fs.appendFileSync(traceFile, JSON.stringify({ fn: name, args: args.map(String), sub, targets: found, blocked }) + '\\n');
        if (blocked) {
            const error = new Error('trace_blocked_git:' + sub);
            error.code = 'TRACE_BLOCKED';
            throw error;
        }
        return original.call(this, first, ...rest);
    };
}
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) wrap(name);
syncBuiltinESMExports();
`;

const COMMON = `
import fs from 'node:fs';
import path from 'node:path';
const source = file => import(process.env.SOURCE_ROOT_URL + file);
const finish = value => fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify(value));
`;

function git(directory, args) {
    execFileSync('git', ['-C', directory, ...args], { stdio: 'ignore', env: {
        PATH: process.env.PATH, HOME: path.join(path.dirname(directory), 'nohome'), GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
        GIT_CEILING_DIRECTORIES: path.dirname(path.dirname(directory)) } });
}

function checkout(directory, origin, { agent = true } = {}) {
    fs.mkdirSync(directory, { recursive: true });
    git(directory, ['init', '-q', '-b', 'main']);
    git(directory, ['remote', 'add', 'origin', origin]);
    if (agent) {
        fs.mkdirSync(path.join(directory, 'agent'));
        fs.writeFileSync(path.join(directory, 'agent', 'manifest.json'), '{}');
    }
    fs.writeFileSync(path.join(directory, 'file.txt'), 'x');
    git(directory, ['add', '-A']);
    git(directory, ['commit', '-q', '-m', 'init']);
}

// base/ws holds the workspace; base/home is the private HOME. The ceiling
// directory keeps Git from discovering any repository above the fixture.
function fixture(t, { registry = true } = {}) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-spawn-trace-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const root = path.join(base, 'ws');
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    fs.mkdirSync(path.join(base, 'home'));
    fs.writeFileSync(path.join(base, 'preload.mjs'), PRELOAD);
    checkout(path.join(root, 'robo'), origins.robo);
    checkout(path.join(root, 'Library'), origins.Library, { agent: false });
    checkout(path.join(root, 'group/nested'), origins.nested);
    checkout(path.join(root, 'plain'), origins.plain);
    fs.writeFileSync(path.join(root, 'plain/agent/manifest.json'), JSON.stringify({
        repos: { robo: origins.robo, nested: origins.nested } }));
    const entry = (name, location, robotEditable) => ({ name, path: location, origin: origins[name], branch: 'main',
        management: 'controller', robotEditable, state: 'active' });
    if (registry) {
        fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [
            entry('robo', 'robo', true), entry('Library', 'Library', false), entry('nested', 'group/nested', true)] }));
    }
    return { base, root,
        registered: [path.join(root, 'robo'), path.join(root, 'Library'), path.join(root, 'group/nested')],
        unregistered: path.join(root, 'plain') };
}

function run(f, body, { cwd = f.root } = {}) {
    const traceFile = path.join(f.base, 'trace.jsonl');
    const resultFile = path.join(f.base, 'result.json');
    fs.writeFileSync(traceFile, '');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const result = spawnSync(process.execPath, ['--import', path.join(f.base, 'preload.mjs'), ...(!process.env.PLOINKY_AGENTLIB_DIR
        ? ['--import', path.join(sourceRoot, 'tests/helpers/agentlibTestContract.mjs')] : []),
    '--input-type=module', '-e', `${COMMON}\n${body}`], { cwd, encoding: 'utf8', env: {
        ...env, HOME: path.join(f.base, 'home'), PLOINKY_WORKSPACE_ROOT: f.root, GIT_CEILING_DIRECTORIES: f.base,
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', TRACE_FIXTURE_ROOT: f.base, TRACE_FILE: traceFile,
        RESULT_FILE: resultFile, SOURCE_ROOT_URL: url(''), REGISTERED: JSON.stringify(f.registered),
        UNREGISTERED: f.unregistered, WORKSPACE: f.root } });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const trace = fs.readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { trace, value: JSON.parse(fs.readFileSync(resultFile, 'utf8')) };
}

// A git invocation targets a path when any target (cwd, -C, --git-dir,
// --work-tree, GIT_DIR, GIT_WORK_TREE) or any absolute positional argument is
// that path or inside it. Both lexical and physical spellings are compared.
function hits(trace, directories) {
    const physical = value => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };
    const within = (value, directory) => [physical(value), path.resolve(value)].some(candidate =>
        [physical(directory), path.resolve(directory)].some(base => candidate === base || candidate.startsWith(`${base}${path.sep}`)));
    return trace.filter(entry => entry.targets.some(target => directories.some(directory => within(target.value, directory))));
}

// Each entry runs in the registry fixture and again without the registry file.
function scenario(name, body, { check, control = true, plainReads = false, cwd, controlIndex = 0 } = {}) {
    test(`public entry ${name}: 0 Git processes target a registered path`, t => {
        const f = fixture(t);
        const { trace, value } = run(f, body, { cwd: cwd?.(f) });
        assert.deepEqual(hits(trace, f.registered).map(entry => entry.args), [], 'a registered path was targeted');
        assert.deepEqual(trace.filter(entry => entry.blocked).map(entry => entry.args), [], 'a Git invocation was blocked');
        check?.(value, f);
        if (plainReads) {
            assert.ok(hits(trace, [f.unregistered]).length >= 1, 'negative control: the unregistered checkout records its Git reads');
        }
    });
    if (control) {
        test(`control for ${name}: without the registry the same scenario targets the checkouts`, t => {
            const f = fixture(t, { registry: false });
            const { trace } = run(f, body, { cwd: cwd?.(f) });
            assert.ok(hits(trace, [f.registered[controlIndex]]).length >= 1, 'the trace did not see Git on the unregistered checkout');
        });
    }
}

scenario('Marketplace listing prefetch (readers, not the HTTP GET)', `
    const { runWithRepositoryResolutionScope } = await source('cli/utils/repositoryResolutionScope.mjs');
    const sources = await source('cli/utils/repositorySource.mjs');
    const root = process.env.WORKSPACE;
    const identities = await runWithRepositoryResolutionScope(async () => {
        await sources.prefetchWorkspaceRepositoryOrigins([root, fs.realpathSync(root)]);
        return Object.fromEntries(sources.workspaceRepositories(root).map(entry => [entry.name, sources.repositoryOrigin(entry.directory)]));
    });
    finish(identities);
`, { plainReads: true, check: value => {
    assert.equal(value.robo, 'github.com/example/robo');
    assert.equal(value.Library, 'github.com/example/library');
    assert.equal(value.plain, 'github.com/example/plain');
} });

scenario('add repo <url> <registered name>', `
    const repos = await source('cli/utils/repos.js');
    finish(repos.installRepo(${JSON.stringify(origins.robo)}, 'robo', null, { stdio: 'ignore' }));
`, { check: (value, f) => {
    assert.equal(value.status, 'exists');
    assert.equal(value.path, f.registered[0]);
    // Linux reads HEAD as data; elsewhere the branch is unknown, never a Git read.
    assert.equal(value.branch, process.platform === 'linux' ? 'main' : null);
} });

scenario('manifest repository preparation', `
    const { prepareManifestRepositories } = await source('cli/utils/runtime/bootstrapManifest.js');
    const errors = [];
    await prepareManifestRepositories(path.join(process.env.UNREGISTERED, 'agent/manifest.json'), {
        branchPolicy: null, stdio: 'ignore', logError: message => errors.push(String(message)) });
    finish({ errors, sources: JSON.parse(fs.readFileSync(path.join(process.env.WORKSPACE, '.ploinky/repo_sources.json'), 'utf8')) });
`, { check: value => {
    assert.deepEqual(value.errors, []);
    assert.equal(value.sources.robo.url, origins.robo);
    assert.equal(value.sources.nested.url, origins.nested);
} });

scenario('branch-aware start (ensureRepoOnBranch)', `
    const repos = await source('cli/utils/repos.js');
    finish(repos.ensureRepoOnBranch('robo', { branch: 'main', stdio: 'ignore' }));
`, { check: (value, f) => {
    assert.equal(value.status, 'local');
    assert.equal(value.path, f.registered[0]);
} });

scenario('findWorkspaceGitRepos', `
    const repos = await source('cli/utils/repos.js');
    finish(repos.findWorkspaceGitRepos(process.env.WORKSPACE));
`, { plainReads: true, check: (value, f) => {
    assert.deepEqual(value.map(entry => [entry.name, entry.management || null]).sort(), [
        ['Library', 'controller'], ['nested', 'controller'], ['plain', null], ['robo', 'controller']]);
} });

scenario('findWorkspaceGitRepos from a search root below the workspace', `
    const repos = await source('cli/utils/repos.js');
    finish(repos.findWorkspaceGitRepos(path.join(process.env.WORKSPACE, 'group')));
`, { check: value => {
    assert.deepEqual(value.map(entry => [entry.name, entry.management]), [['nested', 'controller']]);
}, cwd: f => path.join(f.root, 'group'), controlIndex: 2 });

scenario('updateAllRepos planning', `
    const { updateAllRepos } = await source('cli/commands/repoAgentCommands.js');
    const stages = [];
    const cancellation = { checkpoint(stage) { stages.push(stage); throw new Error('planning-complete'); } };
    let message = '';
    try { await updateAllRepos(process.env.WORKSPACE, { hostManagedSelfUpdate: true, cancellation }); }
    catch (error) { message = error.message; }
    finish({ message, stages });
`, { plainReads: true, check: value => {
    // The first checkpoint follows the whole operation plan.
    assert.deepEqual(value, { message: 'planning-complete', stages: ['the achillesAgentLib refresh'] });
} });

scenario('prepareLinkedRepositories', `
    const { prepareLinkedRepositories } = await source('cli/utils/linkInstall.mjs');
    const manifest = { 'link-install': [${JSON.stringify(origins.Library)}] };
    finish({ editable: prepareLinkedRepositories(manifest, { workspaceRoot: process.env.WORKSPACE, create: false, writable: true, editableConsumer: true }),
        plain: prepareLinkedRepositories(manifest, { workspaceRoot: process.env.WORKSPACE, create: false, writable: true }) });
`, { check: (value, f) => {
    assert.deepEqual(value.editable.map(mount => [mount.source, mount.readOnly]), [[f.registered[1], true]]);
    assert.deepEqual(value.plain.map(mount => [mount.source, mount.readOnly]), [[f.registered[1], false]]);
} });

scenario('workspaceRepositoryPath', `
    const { workspaceRepositoryPath } = await source('cli/utils/repositorySource.mjs');
    const options = { workspaceRoot: process.env.WORKSPACE, url: ${JSON.stringify(origins.robo)} };
    finish({ named: workspaceRepositoryPath('robo', options), alias: workspaceRepositoryPath('other', options),
        plain: workspaceRepositoryPath('plain', { workspaceRoot: process.env.WORKSPACE, url: ${JSON.stringify(origins.plain)} }) });
`, { plainReads: false, check: (value, f) => {
    assert.deepEqual(value, { named: f.registered[0], alias: null, plain: f.unregistered });
} });

test('registry-first readers: a registered path resolves its origin with the spawn spy at 0, an unregistered path records 1 (AC0a-11)', t => {
    const f = fixture(t);
    const { trace, value } = run(f, `
        const { readOriginFromGitConfig, readOriginFromGitConfigAsync } = await source('cli/utils/repositoryOriginConfig.mjs');
        const [robo, , ] = JSON.parse(process.env.REGISTERED);
        const marks = [];
        const mark = label => marks.push([label, fs.readFileSync(process.env.TRACE_FILE, 'utf8').split('\\n').filter(Boolean).length]);
        mark('start');
        const syncRegistered = readOriginFromGitConfig(robo);
        const asyncRegistered = await readOriginFromGitConfigAsync(robo);
        mark('registered');
        const syncPlain = readOriginFromGitConfig(process.env.UNREGISTERED);
        mark('sync-plain');
        const asyncPlain = await readOriginFromGitConfigAsync(process.env.UNREGISTERED);
        mark('async-plain');
        finish({ syncRegistered, asyncRegistered, syncPlain, asyncPlain, marks });
    `);
    assert.deepEqual(value.marks, [['start', 0], ['registered', 0], ['sync-plain', 1], ['async-plain', 2]]);
    assert.equal(value.syncRegistered, origins.robo);
    assert.equal(value.asyncRegistered, origins.robo);
    assert.equal(value.syncPlain, origins.plain);
    assert.equal(value.asyncPlain, origins.plain);
    assert.deepEqual(hits(trace, f.registered), []);
});

test('a malformed registry fails closed: the readers throw and create no Git process', t => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, '.ploinky/data/editable-repos.json'), '{not json');
    const { trace, value } = run(f, `
        const { readOriginFromGitConfig, readOriginFromGitConfigAsync } = await source('cli/utils/repositoryOriginConfig.mjs');
        const [robo] = JSON.parse(process.env.REGISTERED);
        const outcome = {};
        try { readOriginFromGitConfig(robo); outcome.sync = 'returned'; } catch (error) { outcome.sync = error.message; }
        try { await readOriginFromGitConfigAsync(robo); outcome.async = 'returned'; } catch (error) { outcome.async = error.message; }
        finish(outcome);
    `);
    assert.deepEqual(value, { sync: 'invalid_editable_registry', async: 'invalid_editable_registry' });
    assert.deepEqual(trace, []);
});
