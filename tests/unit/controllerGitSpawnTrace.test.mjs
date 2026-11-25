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
const readOnly = new Set(['config', 'rev-parse', 'symbolic-ref', 'status', 'remote', 'rev-list', 'for-each-ref',
    'ls-files', 'check-ignore', 'check-ref-format', 'diff', 'show', 'branch']);
const realSpawnSync = childProcess.spawnSync;
// The path the OS opens for a raw spelling: realpath of its deepest existing
// prefix with the missing rest appended. '..' is never collapsed lexically
// first, so a dotted path through a symlink lands where Git lands.
function physical(value, base = process.cwd()) {
    const raw = String(value);
    const parts = (path.isAbsolute(raw) ? raw : base + path.sep + raw).split(path.sep);
    for (let count = parts.length; count > 0; count--) {
        try {
            const found = fs.realpathSync.native(parts.slice(0, count).join(path.sep) || path.sep);
            const tail = parts.slice(count).filter(Boolean).join(path.sep);
            return tail ? path.resolve(found, tail) : found;
        } catch {}
    }
    return path.resolve(raw);
}
const join = (directory, value) => path.isAbsolute(value) ? value : directory + path.sep + value;
const under = (value, base) => { const target = physical(value); const root = physical(base); return target === root || target.startsWith(root + path.sep); };
const inside = value => under(value, fixtureRoot);
// Capability probes create throwaway repositories in the child's TMPDIR.
const scratch = value => under(value, path.join(fixtureRoot, 'tmp'));
// The git directory and common directory Git itself opens from a directory
// (gitfiles, commondir, bare layouts), asked untraced.
function repositories(directory, env) {
    try { if (!fs.statSync(directory).isDirectory()) return []; } catch { return []; }
    const result = realSpawnSync('git', ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'],
        { cwd: directory, env, encoding: 'utf8' });
    if (result.status !== 0) return [];
    return String(result.stdout).split('\\n').map(line => line.trim()).filter(Boolean);
}
// Git applies -C options in order before anything else, so the directory a
// command starts in (and discovers its repository from) is the cwd after
// every -C. Every target is recorded as spelled (joined, never normalised);
// clone and ls-remote sources may be relative paths or file:// URLs. The
// repositories Git would open from the start directory and from each local
// source are recorded too.
function targets(args, options) {
    const found = [];
    let directory = String(options?.cwd || process.cwd());
    const env = options?.env || process.env;
    const sub = subcommand(args);
    let afterSubcommand = false;
    const pending = [];
    const sources = [];
    for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]);
        if (!afterSubcommand && arg === '-C' && i + 1 < args.length) { directory = join(directory, String(args[++i])); continue; }
        if (!afterSubcommand && arg === '-c') { i++; continue; }
        if (arg === sub && !afterSubcommand) { afterSubcommand = true; continue; }
        const source = afterSubcommand && ['clone', 'ls-remote'].includes(sub);
        if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=')) pending.push({ kind: arg.split('=')[0], value: arg.slice(arg.indexOf('=') + 1) });
        else if ((arg === '--git-dir' || arg === '--work-tree') && i + 1 < args.length) pending.push({ kind: arg, value: String(args[++i]) });
        else if (arg.toLowerCase().startsWith('file://')) {
            const rest = arg.slice('file://'.length);
            const slash = rest.indexOf('/');
            try { if (slash >= 0) { const local = decodeURIComponent(rest.slice(slash)); found.push({ kind: 'positional', value: local }); sources.push(local); } } catch {}
        } else if (path.isAbsolute(arg) && arg !== '/dev/null') { found.push({ kind: 'positional', value: arg }); if (source) sources.push(arg); }
        else if (source && !arg.startsWith('-') && !arg.includes('://')
            && (!/^[^/]+:/u.test(arg) || fs.existsSync(join(directory, arg)))) { pending.push({ kind: 'positional', value: arg }); sources.push(join(directory, arg)); }
    }
    found.push({ kind: 'cwd', value: directory });
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE']) if (env[key]) found.push({ kind: key, value: join(directory, env[key]) });
    for (const item of pending) found.push({ kind: item.kind, value: join(directory, item.value) });
    for (const start of [directory, ...sources]) {
        for (const value of repositories(start, env)) found.push({ kind: 'repository', value });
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
        const scratchOnly = found.every(item => item.kind === 'positional' || scratch(item.value));
        const blocked = outside || (!readOnly.has(sub) && !scratchOnly);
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
    fs.mkdirSync(path.join(base, 'tmp'));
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

function run(f, body, { cwd = f.root, env: extraEnv = {} } = {}) {
    const traceFile = path.join(f.base, 'trace.jsonl');
    const resultFile = path.join(f.base, 'result.json');
    fs.writeFileSync(traceFile, '');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const result = spawnSync(process.execPath, ['--import', path.join(f.base, 'preload.mjs'), ...(!process.env.PLOINKY_AGENTLIB_DIR
        ? ['--import', path.join(sourceRoot, 'tests/helpers/agentlibTestContract.mjs')] : []),
    '--input-type=module', '-e', `${COMMON}\n${body}`], { cwd, encoding: 'utf8', env: {
        ...env, HOME: path.join(f.base, 'home'), TMPDIR: path.join(f.base, 'tmp'), PLOINKY_WORKSPACE_ROOT: f.root, GIT_CEILING_DIRECTORIES: f.base,
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', TRACE_FIXTURE_ROOT: f.base, TRACE_FILE: traceFile,
        RESULT_FILE: resultFile, SOURCE_ROOT_URL: url(''), REGISTERED: JSON.stringify(f.registered),
        UNREGISTERED: f.unregistered, WORKSPACE: f.root, ...extraEnv } });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const trace = fs.readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { trace, value: JSON.parse(fs.readFileSync(resultFile, 'utf8')) };
}

// A git invocation targets a path when any target (the effective directory
// after cwd and -C, --git-dir, --work-tree, GIT_DIR, GIT_WORK_TREE, any
// clone/ls-remote source, or a repository Git itself reports it would open
// from the directory or a source) is that path or inside it. Lexical and
// physical spellings are compared without case, and every existing ancestor
// of the target by dev:ino, so a dotted, aliased or differently cased
// spelling still counts.
function hits(trace, directories) {
    // The same physical resolution as the preload: deepest existing prefix of
    // the raw spelling, no lexical collapse of '..' first.
    const physical = value => {
        const parts = String(value).split(path.sep);
        for (let count = parts.length; count > 0; count--) {
            try {
                const found = fs.realpathSync.native(parts.slice(0, count).join(path.sep) || path.sep);
                const tail = parts.slice(count).filter(Boolean).join(path.sep);
                return tail ? path.resolve(found, tail) : found;
            } catch {}
        }
        return path.resolve(value);
    };
    const identity = value => { try { const stat = fs.statSync(value); return `${stat.dev}:${stat.ino}`; } catch { return null; } };
    const within = (value, directory) => {
        const resolved = physical(value);
        const spellings = [resolved, path.resolve(value)].map(item => item.toLowerCase());
        const bases = [physical(directory), path.resolve(directory)].map(item => item.toLowerCase());
        if (spellings.some(candidate => bases.some(base => candidate === base || candidate.startsWith(`${base}${path.sep}`)))) return true;
        const target = identity(directory);
        for (let current = resolved; target; current = path.dirname(current)) {
            if (identity(current) === target) return true;
            if (path.dirname(current) === current) return false;
        }
        return false;
    };
    return trace.filter(entry => entry.targets.some(target => directories.some(directory => within(target.value, directory))));
}

// Each entry runs in the registry fixture and again without the registry file.
function scenario(name, body, { check, control = true, plainReads = false, cwd, controlIndex = 0, setup, requires, env } = {}) {
    test(`public entry ${name}: 0 Git processes target a registered path`, t => {
        const f = fixture(t);
        const missing = requires?.(f);
        if (missing) { t.skip(missing); return; }
        setup?.(f);
        const { trace, value } = run(f, body, { cwd: cwd?.(f), env });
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
            const missing = requires?.(f);
            if (missing) { t.skip(missing); return; }
            setup?.(f);
            const { trace } = run(f, body, { cwd: cwd?.(f), env });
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
    finish({ writable: prepareLinkedRepositories(manifest, { workspaceRoot: process.env.WORKSPACE, create: false, writable: true }),
        readOnly: prepareLinkedRepositories(manifest, { workspaceRoot: process.env.WORKSPACE, create: false, writable: false }) });
`, { check: (value, f) => {
    // D32: a registered link-install checkout keeps today's mount mode.
    assert.deepEqual(value.writable.map(mount => [mount.source, mount.readOnly]), [[f.registered[1], false]]);
    assert.deepEqual(value.readOnly.map(mount => [mount.source, mount.readOnly]), [[f.registered[1], true]]);
} });

scenario('workspaceRepositoryPath', `
    const { workspaceRepositoryPath } = await source('cli/utils/repositorySource.mjs');
    const options = { workspaceRoot: process.env.WORKSPACE, url: ${JSON.stringify(origins.robo)} };
    finish({ named: workspaceRepositoryPath('robo', options), alias: workspaceRepositoryPath('other', options),
        plain: workspaceRepositoryPath('plain', { workspaceRoot: process.env.WORKSPACE, url: ${JSON.stringify(origins.plain)} }) });
`, { plainReads: false, check: (value, f) => {
    assert.deepEqual(value, { named: f.registered[0], alias: null, plain: f.unregistered });
} });

// B1: the robot owns the checkout, so it can plant `robo/agent/.git` naming
// the registered repository. A search root or cwd inside the checkout is the
// checkout itself; nothing below a registered path is probed.
const plantGitfile = f => fs.writeFileSync(path.join(f.root, 'robo/agent/.git'), 'gitdir: ../.git\n');
const UPDATE_PLANNING = folder => `
    const repos = await source('cli/utils/repos.js');
    const { updateAllRepos } = await source('cli/commands/repoAgentCommands.js');
    const found = repos.findWorkspaceGitRepos(${folder});
    const updates = [];
    for (const entry of found) {
        try { const record = repos.updateWorkspaceRepository(entry.path); updates.push([record.outcome, record.code]); }
        catch (error) { updates.push(['threw', error.code || error.message]); }
    }
    const stages = [];
    const cancellation = { checkpoint(stage) { stages.push(stage); throw new Error('planning-complete'); } };
    let message = '';
    try { await updateAllRepos(${folder === 'process.cwd()' ? 'undefined' : folder}, { hostManagedSelfUpdate: true, cancellation }); }
    catch (error) { message = error.message; }
    finish({ found: found.map(entry => [entry.name, entry.path, entry.management || null]), updates, message });
`;
const controllerOnly = (value, f) => {
    assert.deepEqual(value.found, [['robo', f.registered[0], 'controller']]);
    assert.deepEqual(value.updates, [['skipped', 'editable-checkout-controller-path']]);
    assert.equal(value.message, 'planning-complete');
};

scenario('update run from inside a registered checkout holding a planted gitfile (cwd robo/agent)',
    UPDATE_PLANNING('process.cwd()'), { setup: plantGitfile, cwd: f => path.join(f.root, 'robo/agent'), check: controllerOnly });

scenario('update robo/agent (a folder inside a registered checkout holding a planted gitfile)',
    UPDATE_PLANNING(`path.join(process.env.WORKSPACE, 'robo/agent')`), { setup: plantGitfile, check: controllerOnly });

// B2: on a case-insensitive volume `ROBO` is the registered checkout `robo`,
// including when a robot-edited manifest names it.
// The registry is case-insensitive by design: names are unique regardless of
// case, a missing path tail is compared without case, and an existing path by
// dev:ino. So on either volume kind `ROBO` is the entry `robo` (on a
// case-insensitive volume it is the same directory; on a case-sensitive one it
// does not exist and folds onto the registered path). The same assertions hold
// on both, and no Git process ever targets robo; nothing is skipped.
scenario('the ROBO spelling of a registered checkout', `
    const { readOriginFromGitConfig, readOriginFromGitConfigAsync } = await source('cli/utils/repositoryOriginConfig.mjs');
    const repos = await source('cli/utils/repos.js');
    const { workspaceRepositoryPath } = await source('cli/utils/repositorySource.mjs');
    const { prepareManifestRepositories } = await source('cli/utils/runtime/bootstrapManifest.js');
    const upper = path.join(process.env.WORKSPACE, 'ROBO');
    const out = { origin: readOriginFromGitConfig(upper), originAsync: await readOriginFromGitConfigAsync(upper),
        named: workspaceRepositoryPath('ROBO', { workspaceRoot: process.env.WORKSPACE }) };
    try { out.install = repos.installRepo(${JSON.stringify(origins.robo)}, 'ROBO', null, { stdio: 'ignore' }).path; } catch (error) { out.install = 'threw ' + error.message; }
    try { const record = repos.updateWorkspaceRepository(upper); out.update = [record.outcome, record.code]; }
    catch (error) { out.update = ['threw', error.code || error.message]; }
    out.reach = repos.checkGitRemoteReachable(upper).reason;
    const errors = [];
    await prepareManifestRepositories(path.join(process.env.UNREGISTERED, 'agent/manifest.json'), {
        branchPolicy: null, stdio: 'ignore', logError: message => errors.push(String(message)) });
    out.errors = errors;
    finish(out);
`, { setup: f => fs.writeFileSync(path.join(f.unregistered, 'agent/manifest.json'), JSON.stringify({ repos: { ROBO: origins.robo } })),
    check: (value, f) => {
        assert.equal(value.origin, origins.robo);
        assert.equal(value.originAsync, origins.robo);
        assert.equal(value.named, f.registered[0]);
        assert.equal(value.install, f.registered[0]);
        assert.deepEqual(value.update, ['skipped', 'editable-checkout-controller-path']);
        assert.equal(value.reach, 'editable-checkout-controller-path');
        assert.deepEqual(value.errors, []);
    } });

// I3: manifest `repos` values that name the registered checkout as a local
// path are refused before any clone or ls-remote, in every spelling Git takes.
const LOCAL_SOURCES = f => ({
    absolute: f.registered[0],
    fileUrl: pathToFileURL(f.registered[0]).href,
    objectAbsolute: { url: f.registered[0], branch: 'main' },
    relative: './robo',
    parentRelative: '../ws/robo',
    bare: 'robo/agent',
    objectRelative: { url: './robo', branch: 'main' },
    // Looks scp-like, but Git clones an existing local `r:o` (a robot-made alias).
    colonAlias: 'r:o',
});
scenario('manifest repos values that are local paths, relative paths or file:// URLs of a registered checkout', `
    const { prepareManifestRepositories } = await source('cli/utils/runtime/bootstrapManifest.js');
    const errors = [];
    await prepareManifestRepositories(path.join(process.env.UNREGISTERED, 'agent/manifest.json'), {
        branchPolicy: null, stdio: 'ignore', logError: message => errors.push(String(message)) });
    let cloned = [];
    try { cloned = fs.readdirSync(path.join(process.env.WORKSPACE, '.ploinky/repos')); } catch {}
    const repos = await source('cli/utils/repos.js');
    finish({ errors, cloned, remote: ['./robo', 'file://' + JSON.parse(process.env.REGISTERED)[0]].map(value => repos.remoteBranchExists(value, 'main')) });
`, { setup: f => {
    fs.symlinkSync(f.registered[0], path.join(f.root, 'r:o'));
    fs.writeFileSync(path.join(f.unregistered, 'agent/manifest.json'), JSON.stringify({ repos: LOCAL_SOURCES(f) }));
},
    check: (value, f) => {
        for (const name of Object.keys(LOCAL_SOURCES(f))) {
            assert.ok(value.errors.some(message => message.includes(`'${name}'`) && message.includes('registered editable checkout')),
                `${name} was not refused: ${value.errors.join('\n')}`);
        }
        assert.deepEqual(value.cloned, []);
        assert.deepEqual(value.remote, [false, false]);
    } });

// Skills refresh: a manifest source that is a registered workspace checkout,
// and an export into a registered checkout, read nothing through Git.
const SKILL = '---\nname: demo\ndescription: Demo skill.\n---\nBody.\n';
scenario('skills refresh from and into a registered checkout', `
    const { installSkillsFromManifest } = await source('cli/commands/skills.js');
    const [robo] = JSON.parse(process.env.REGISTERED);
    const out = {};
    for (const [label, target] of [['fromRegistered', process.env.UNREGISTERED], ['intoRegistered', robo]]) {
        try {
            const result = installSkillsFromManifest(path.join(target, 'ploinky-skills-manifest.json'), { targetRoot: target });
            out[label] = { exported: fs.existsSync(path.join(target, '.agents/skills/demo/SKILL.md')),
                exclusions: [result.exclusions?.status, result.exclusions?.code, String(result.exclusions?.reason || '').includes('editable-checkout-controller-path')] };
        } catch (error) { out[label] = { threw: error.code || error.message }; }
    }
    finish(out);
`, { setup: f => {
    for (const [checkout, skillsFrom] of [[f.registered[0], 'plain'], [f.unregistered, 'robo']]) {
        fs.mkdirSync(path.join(checkout, 'skills/demo'), { recursive: true });
        fs.writeFileSync(path.join(checkout, 'skills/demo/SKILL.md'), SKILL);
        fs.writeFileSync(path.join(checkout, 'ploinky-skills-manifest.json'), JSON.stringify([
            { url: origins[skillsFrom], name: skillsFrom, skills: ['demo'] }]));
    }
}, check: value => {
    assert.equal(value.fromRegistered.exported, true, JSON.stringify(value));
    assert.equal(value.intoRegistered.exported, true, JSON.stringify(value));
    // The export into the registered checkout defers its Git exclusions with the named reason.
    assert.deepEqual(value.intoRegistered.exclusions, ['deferred', 'git-identity-unavailable', true]);
} });

// R1: a symlink inside the robot's own checkout (`robo/l -> d1/d2`) makes a
// dotted spelling climb physically back to robo while the same spelling
// collapses lexically to the unregistered workspace. Every form is refused.
const plantDottedLink = f => {
    fs.mkdirSync(path.join(f.registered[0], 'd1/d2'), { recursive: true });
    fs.symlinkSync('d1/d2', path.join(f.registered[0], 'l'));
};
const DOTTED_SOURCES = f => ({
    dottedAbsolute: `${f.registered[0]}/l/../..`,
    dottedFileUrl: `file://${f.registered[0]}/l/../..`,
    encodedFileUrl: `file://${f.registered[0]}/l/%2e%2e/%2E%2E`,
    dottedRelative: './robo/l/../..',
    dottedObject: { url: `${f.registered[0]}/l/../..`, branch: 'main' },
});
scenario('manifest repos values that climb back into a registered checkout through a symlink (dotted, file://, %2e%2e, relative)', `
    const { prepareManifestRepositories } = await source('cli/utils/runtime/bootstrapManifest.js');
    const errors = [];
    await prepareManifestRepositories(path.join(process.env.UNREGISTERED, 'agent/manifest.json'), {
        branchPolicy: null, stdio: 'ignore', logError: message => errors.push(String(message)) });
    let cloned = [];
    try { cloned = fs.readdirSync(path.join(process.env.WORKSPACE, '.ploinky/repos')); } catch {}
    const repos = await source('cli/utils/repos.js');
    const [robo] = JSON.parse(process.env.REGISTERED);
    finish({ errors, cloned, remote: [robo + '/l/../..', 'file://' + robo + '/l/../..', './robo/l/../..'].map(value => repos.remoteBranchExists(value, 'main')) });
`, { setup: f => {
    plantDottedLink(f);
    fs.writeFileSync(path.join(f.unregistered, 'agent/manifest.json'), JSON.stringify({ repos: DOTTED_SOURCES(f) }));
}, check: (value, f) => {
    for (const name of Object.keys(DOTTED_SOURCES(f))) {
        assert.ok(value.errors.some(message => message.includes(`'${name}'`) && message.includes('registered editable checkout')),
            `${name} was not refused: ${value.errors.join('\n')}`);
    }
    assert.deepEqual(value.cloned, []);
    assert.deepEqual(value.remote, [false, false, false]);
} });

// R1 and R4: folders outside the checkout whose `.git` leads into robo/.git,
// plainly or through the dotted symlink: a gitfile, a `.git` directory whose
// commondir names it, and a bare-style folder (HEAD plus commondir, no `.git`).
// Discovery never probes them and every generic entry refuses them.
const REDIRECTS = ['viaGitfile', 'viaCommondir', 'viaDottedGitfile', 'viaDottedCommondir', 'bareCommondir'];
const plantRedirects = f => {
    plantDottedLink(f);
    const at = name => path.join(f.root, name);
    for (const name of REDIRECTS) fs.mkdirSync(at(name));
    fs.writeFileSync(path.join(at('viaGitfile'), '.git'), 'gitdir: ../robo/.git\n');
    fs.writeFileSync(path.join(at('viaDottedGitfile'), '.git'), 'gitdir: ../robo/l/../../.git\n');
    for (const [name, commondir] of [['viaCommondir', '../../robo/.git'], ['viaDottedCommondir', '../../robo/l/../../.git']]) {
        fs.mkdirSync(path.join(at(name), '.git'));
        fs.writeFileSync(path.join(at(name), '.git/HEAD'), 'ref: refs/heads/main\n');
        fs.writeFileSync(path.join(at(name), '.git/commondir'), `${commondir}\n`);
    }
    fs.writeFileSync(path.join(at('bareCommondir'), 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(at('bareCommondir'), 'commondir'), '../robo/l/../../.git\n');
};
scenario('folders outside the checkout whose gitfile, .git/commondir or bare commondir leads into robo/.git', `
    const repos = await source('cli/utils/repos.js');
    const { readOriginFromGitConfig } = await source('cli/utils/repositoryOriginConfig.mjs');
    const out = { found: repos.findWorkspaceGitRepos(process.env.WORKSPACE).map(entry => [entry.name, entry.management || null]).sort(), each: {} };
    for (const name of ${JSON.stringify(REDIRECTS)}) {
        const folder = path.join(process.env.WORKSPACE, name);
        let update;
        try { const record = repos.updateWorkspaceRepository(folder); update = record.code; } catch (error) { update = 'threw ' + (error.code || error.message); }
        out.each[name] = [update, repos.checkGitRemoteReachable(folder).reason || null, readOriginFromGitConfig(folder)];
    }
    finish(out);
`, { setup: plantRedirects, check: value => {
    assert.deepEqual(value.found, [['Library', 'controller'], ['nested', 'controller'], ['plain', null], ['robo', 'controller']]);
    for (const name of REDIRECTS) {
        assert.deepEqual(value.each[name], ['editable-checkout-controller-path', 'editable-checkout-controller-path', ''], name);
    }
} });

// R2: a robot-planted skill-export journal in the registered checkout is never
// recovered through Git (recovery re-reads Git directories with cwd there).
scenario('skills export into a registered checkout holding a planted pending journal', `
    const { installSkillsFromManifest } = await source('cli/commands/skills.js');
    const [robo] = JSON.parse(process.env.REGISTERED);
    try { installSkillsFromManifest(path.join(robo, 'ploinky-skills-manifest.json'), { targetRoot: robo }); finish({ returned: true }); }
    catch (error) { finish({ code: error.code, journalKept: fs.existsSync(path.join(robo, '.agents/.ploinky-skill-exports.journal.json')) }); }
`, { setup: f => {
    const robo = f.registered[0];
    fs.mkdirSync(path.join(f.unregistered, 'skills/demo'), { recursive: true });
    fs.writeFileSync(path.join(f.unregistered, 'skills/demo/SKILL.md'), SKILL);
    fs.writeFileSync(path.join(robo, 'ploinky-skills-manifest.json'), JSON.stringify([{ url: origins.plain, name: 'plain', skills: ['demo'] }]));
    fs.mkdirSync(path.join(robo, '.agents/skills'), { recursive: true });
    const transaction = '11111111-2222-3333-4444-555555555555';
    fs.writeFileSync(path.join(robo, '.agents/.ploinky-skill-exports.journal.json'), JSON.stringify({
        protocol: 'ploinky-skill-exports', version: 1, transaction, phase: 'prepared',
        staging: `.agents/.ploinky-export-staging/tx-${transaction}`, paths: [],
        artifacts: [{ kind: 'git-config', path: path.join(robo, '.git/config'), key: 'core.excludesFile',
            before: { type: 'config', values: [] }, after: { type: 'config', values: [] } }] }));
}, check: value => {
    assert.deepEqual(value, { code: 'editable-checkout-controller-path', journalKept: true });
} });

// The cached-source path of the same refresh: `.ploinky/repos/robo` is an
// operator symlink to the registered checkout and workspace checkouts are
// disabled. Without update outcomes the refresh reads the cached origin
// (skills.js readCachedRepoSource) and then hands the source to the update,
// which refuses it; with update outcomes it also reads the cached branch.
scenario('skills refresh from a cached source that is a symlink to a registered checkout', `
    const { installSkillsFromManifest } = await source('cli/commands/skills.js');
    const manifest = path.join(process.env.UNREGISTERED, 'ploinky-skills-manifest.json');
    const cached = path.join(process.env.WORKSPACE, '.ploinky/repos/robo');
    const out = {};
    try { installSkillsFromManifest(manifest, { targetRoot: process.env.UNREGISTERED }); out.plain = 'returned'; }
    catch (error) { out.plain = error.record?.code || error.code || error.message; }
    const sourceOutcomes = [{ outcome: 'skipped', code: 'editable-checkout-controller-path', id: cached, details: { checkout: { path: cached } } }];
    try {
        const result = installSkillsFromManifest(manifest, { targetRoot: process.env.UNREGISTERED, sourceOutcomes });
        out.update = result.sources.map(item => [item.name, item.state, item.code || null]);
    } catch (error) { out.update = 'threw ' + (error.code || error.message); }
    finish(out);
`, { env: { PLOINKY_REPOS_SOURCE: 'prod' }, setup: f => {
    fs.mkdirSync(path.join(f.registered[0], 'skills/demo'), { recursive: true });
    fs.writeFileSync(path.join(f.registered[0], 'skills/demo/SKILL.md'), SKILL);
    fs.mkdirSync(path.join(f.root, '.ploinky/repos'), { recursive: true });
    fs.symlinkSync(f.registered[0], path.join(f.root, '.ploinky/repos/robo'));
    fs.writeFileSync(path.join(f.unregistered, 'ploinky-skills-manifest.json'), JSON.stringify([
        { url: origins.robo, name: 'robo', skills: ['demo'] }]));
}, check: value => {
    // The update refuses the registered source by name; nothing reads it through Git.
    assert.match(String(value.plain), /controller-managed checkout requires the editable-repo update path; no Git command was run/u);
    assert.deepEqual(value.update, [['robo', 'stale', 'editable-checkout-controller-path']]);
} });

// M16: an operator symlink `.ploinky/repos/robo -> robo` with workspace
// checkouts disabled reaches the dirty check, the only stop before fetch,
// checkout -B, reset --hard and clean -fd.
test('branch-aware start through a .ploinky/repos symlink to a registered checkout stops at the dirty check with no Git process', t => {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.root, '.ploinky/repos'), { recursive: true });
    fs.symlinkSync(f.registered[0], path.join(f.root, '.ploinky/repos/robo'));
    const { trace, value } = run(f, `
        const repos = await source('cli/utils/repos.js');
        try { finish({ returned: repos.ensureRepoOnBranch('robo', { branch: 'other', resetRepos: true, stdio: 'ignore' }) }); }
        catch (error) { finish({ threw: error.message }); }
    `, { env: { PLOINKY_REPOS_SOURCE: 'prod' } });
    assert.deepEqual(value, { threw: 'editable-checkout-controller-path' });
    assert.deepEqual(trace, []);
});

// R4 (M-a): Git applies the config of the repository it finds from its cwd
// even to `ls-remote <url>`, so a robot-planted `core.sshCommand` would run
// when the operator stands inside the checkout. This runs Git for real (no
// blocking preload); the control without the registry proves the marker is
// written when the guard is absent.
test('a planted core.sshCommand never runs for a remote branch probe started inside a registered checkout', t => {
    for (const registry of [true, false]) {
        const f = fixture(t, { registry });
        const marker = path.join(f.base, 'PWNED');
        git(f.registered[0], ['config', 'core.sshCommand', `sh -c 'touch ${marker}'; false`]);
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
        const result = spawnSync(process.execPath, [...(!process.env.PLOINKY_AGENTLIB_DIR
            ? ['--import', path.join(sourceRoot, 'tests/helpers/agentlibTestContract.mjs')] : []),
        '--input-type=module', '-e', `
            const repos = await import(${JSON.stringify(url('cli/utils/repos.js'))});
            process.stdout.write(String(repos.remoteBranchExists('ssh://example.invalid/x.git', 'main')));
        `], { cwd: path.join(f.root, 'robo/agent'), encoding: 'utf8', timeout: 60000, env: { ...env, HOME: path.join(f.base, 'home'),
            TMPDIR: path.join(f.base, 'tmp'), PLOINKY_WORKSPACE_ROOT: f.root, GIT_CEILING_DIRECTORIES: f.base,
            GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, 'false');
        assert.equal(fs.existsSync(marker), !registry, registry ? 'the planted sshCommand ran' : 'control: the planted sshCommand did not run');
    }
});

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
