import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { operatorHttpsFixture } from '../helpers/editableRepoOperatorHttps.mjs';
import { parseIndex, parseOriginConfig } from '../../cli/utils/editableRepos/gitData.mjs';

const runFile = promisify(execFile);
const command = new URL('../../cli/commands/editableRepoCommands.js', import.meta.url).href;
const registry = new URL('../../cli/utils/editableRepos/registry.mjs', import.meta.url).href;
const linkInstall = new URL('../../cli/utils/linkInstall.mjs', import.meta.url).href;
const privateStore = new URL('../../cli/utils/editableRepos/privateStore.mjs', import.meta.url).href;
const origin = 'https://github.com/o/r.git';

function world(t) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'editable-operator-')));
    t.after(() => fs.rmSync(base, { force: true, recursive: true }));
    const workspace = fs.mkdirSync(path.join(base, 'workspace'), { recursive: true });
    const file = path.join(workspace, '.ploinky/data/editable-repos.json');
    const env = { ...process.env, PLOINKY_WORKSPACE_ROOT: workspace, GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
    const run = (args, prelude = '', options = '{}') => runFile(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import path from 'node:path';
        import cp from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        const args = JSON.parse(process.argv[1]);
        const workspace = process.env.PLOINKY_WORKSPACE_ROOT;
        ${prelude}
        const { runEditableRepoCommand } = await import(${JSON.stringify(command)});
        try { process.exitCode = await runEditableRepoCommand(args, ${options}); }
        catch (error) { console.error(error.message); process.exitCode = 1; }
    `, JSON.stringify(args)], { cwd: workspace, env });
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, stdio: 'pipe' }).toString().trim();
    const entries = () => JSON.parse(fs.readFileSync(file, 'utf8')).entries;
    return { base, workspace, file, env, run, git, entries };
}

function registerArgs(name, ...extra) {
    return ['register', name, '--origin', origin, '--branch', 'main', ...extra];
}

function seed(w) {
    const checkout = fs.mkdirSync(path.join(w.base, 'seed'), { recursive: true });
    w.git(checkout, 'init', '-q', '--initial-branch', 'main');
    for (const file of ['top', 'agents/alpha/in', 'agents/beta/out']) {
        const location = path.join(checkout, file);
        fs.mkdirSync(path.dirname(location), { recursive: true });
        fs.writeFileSync(location, file);
    }
    w.git(checkout, 'add', '--all');
    w.git(checkout, 'commit', '-qm', 'fixture');
    const commit = w.git(checkout, 'rev-parse', 'HEAD');
    const excluded = w.git(checkout, 'rev-parse', 'HEAD:agents/beta/out');
    const bundle = path.join(w.base, 'source.bundle');
    w.git(checkout, 'bundle', 'create', bundle, 'main');
    return { checkout, commit, bundle, excluded };
}

test('operator help and shell completion describe all editable-repo subcommands', async t => {
    const { getCommandRegistry } = await import('../../cli/commands/commandRegistry.js');
    const { showHelp } = await import('../../cli/commands/help.js');
    const commands = ['register', 'unregister', 'list', 'clone', 'store-import', 'verify-protected'];
    assert.deepEqual(getCommandRegistry()['editable-repo'], commands);
    const lines = [];
    t.mock.method(console, 'log', line => lines.push(line));
    showHelp(['editable-repo'], { surface: 'core' });
    const help = lines.join('\n');
    for (const subcommand of commands) assert.match(help, new RegExp(`\\b${subcommand}\\b`));
    lines.length = 0;
    showHelp(['start'], { surface: 'core' });
    const startHelp = lines.join('\n');
    assert.match(startHelp, /checked against its registry branch/);
    assert.match(startHelp, /The planned drift status command will report changes to its live HEAD/);
});

test('register refuses an origin accepted by the legacy registry parser and an untrusted host', async t => {
    const w = world(t);
    for (const url of ['https://github.com/o/r%2fgit', 'https://untrusted.invalid/o/r.git']) {
        await assert.rejects(w.run(['register', 'Repo', '--origin', url, '--branch', 'main']), /untrusted_origin/);
    }
    assert.equal(fs.existsSync(w.file), false);
});

test('register refuses a protected path', async t => {
    const w = world(t);
    await assert.rejects(w.run(registerArgs('Repo', '--path', '.ploinky/data/repo')), /invalid_editable_registry/);
    assert.equal(fs.existsSync(w.file), false);
});

test('register refuses an overlapping path and preserves the registry', async t => {
    const w = world(t);
    await w.run(registerArgs('One', '--path', 'repo'));
    const before = fs.readFileSync(w.file);
    await assert.rejects(w.run(registerArgs('Two', '--path', 'repo/child')), /editable_registry_conflict/);
    assert.deepEqual(fs.readFileSync(w.file), before);
});

test('register refuses a case alias in either the registry name or path', async t => {
    const w = world(t);
    await w.run(registerArgs('One', '--path', 'Directory'));
    await assert.rejects(w.run(registerArgs('ONE', '--path', 'other')), /editable_registry_conflict/);
    await assert.rejects(w.run(registerArgs('Two', '--path', 'directory')), /editable_registry_conflict/);
    assert.deepEqual(w.entries().map(entry => entry.name), ['One']);
});

test('register refuses a Unicode normalization alias of an existing directory', async t => {
    const w = world(t);
    const composed = 'caf\u00e9';
    const decomposed = composed.normalize('NFD');
    const directory = path.join(w.workspace, composed);
    fs.mkdirSync(directory);
    const alias = fs.statSync(path.join(w.workspace, decomposed), { bigint: true, throwIfNoEntry: false });
    const original = fs.statSync(directory, { bigint: true });
    if (alias?.dev !== original.dev || alias.ino !== original.ino) {
        return t.skip('the filesystem cannot address one existing directory by both Unicode spellings');
    }
    await w.run(registerArgs('One', '--path', composed));
    await assert.rejects(w.run(registerArgs('Two', '--path', decomposed)), /editable_registry_conflict/);
    assert.deepEqual(w.entries().map(entry => entry.name), ['One']);
});

test('register refuses a normalized remainder under the same existing ancestor', async t => {
    const w = world(t);
    fs.mkdirSync(path.join(w.workspace, 'parent'));
    const composed = 'caf\u00e9';
    await w.run(registerArgs('One', '--path', `parent/${composed}`));
    const alias = `parent/${composed.normalize('NFD').toUpperCase()}/nested`;
    await assert.rejects(w.run(registerArgs('Two', '--path', alias)), /editable_registry_conflict/);
    assert.deepEqual(w.entries().map(entry => entry.name), ['One']);
});

test('register refuses a symlinked parent even when it points inside the workspace', async t => {
    const w = world(t);
    fs.mkdirSync(path.join(w.workspace, 'real'));
    fs.symlinkSync('real', path.join(w.workspace, 'link'));
    await assert.rejects(w.run(registerArgs('Repo', '--path', 'link/missing')), /invalid_editable_checkout_path/);
    assert.equal(fs.existsSync(w.file), false);
});

test('register atomically publishes complete private registry bytes and unregister keeps the checkout', async t => {
    const w = world(t);
    const checkout = fs.mkdirSync(path.join(w.workspace, 'One'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'keep'), 'original');
    await w.run(registerArgs('One', '--sparse', 'agents/alpha', '--exclude', 'cache', '--image-baked', '*.lock'));
    const before = fs.readFileSync(w.file, 'utf8');
    await w.run(registerArgs('Two'), `
        const rename = fs.renameSync;
        let publications = 0;
        fs.renameSync = (source, target) => {
            if (target.endsWith('/editable-repos.json')) {
                publications++;
                assert.equal(fs.readFileSync(target, 'utf8'), ${JSON.stringify(before)});
                assert.equal(JSON.parse(fs.readFileSync(source, 'utf8')).entries.length, 2);
                assert.equal(fs.statSync(source).mode & 0o777, 0o600);
            }
            return rename(source, target);
        };
        syncBuiltinESMExports();
        process.on('exit', () => assert.equal(publications, 1));
    `);
    const json = JSON.parse((await w.run(['list', '--json'])).stdout);
    assert.deepEqual(json.entries[0], { ...w.entries()[0], path: checkout });
    assert.match((await w.run(['list'])).stdout, /One\t.*\tmain\tactive/);
    await w.run(['unregister', 'one']);
    await assert.rejects(w.run(['unregister', 'one']), /editable_repo_not_registered/);
    assert.deepEqual(w.entries().map(entry => entry.name), ['Two']);
    assert.equal(fs.readFileSync(path.join(checkout, 'keep'), 'utf8'), 'original');
    assert.deepEqual(fs.readdirSync(path.dirname(w.file)), ['editable-repos.json']);
});

test('concurrent registration serializes disjoint writes and admits only one case alias', async t => {
    const w = world(t);
    const results = await Promise.allSettled(['one', 'two', 'three', 'LOCKED', 'locked']
        .map(name => w.run(registerArgs(name))));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 4);
    assert.match(results.find(result => result.status === 'rejected').reason.stderr, /editable_registry_conflict/);
    assert.deepEqual(w.entries().map(entry => entry.name.toLowerCase()).sort(), ['locked', 'one', 'three', 'two']);
});

const gitTrace = `
    const { registeredRepositoryFor } = await import(${JSON.stringify(registry)});
    for (const method of ['spawn', 'execFileSync']) {
        const original = cp[method];
        cp[method] = (program, args, options) => {
            if (program === 'git') {
                const targets = [options.cwd, ...args.flatMap((arg, index) => arg === '-C' ? [args[index + 1]] :
                    /^--(?:git-dir|work-tree)=/.test(arg) ? [arg.split('=').slice(1).join('=')] : [])].filter(Boolean);
                assert.equal(targets.some(target => registeredRepositoryFor(target, { workspaceRoot: workspace })), false);
                fs.appendFileSync(path.join(workspace, 'trace'), JSON.stringify({ args, targets }) + '\\n');
            }
            return original(program, args, options);
        };
    }
    syncBuiltinESMExports();
`;

function trace(w) {
    return fs.readFileSync(path.join(w.workspace, 'trace'), 'utf8').trimEnd().split('\n').map(JSON.parse);
}

async function checkClone(w, source, prelude, testTransport) {
    await w.run(registerArgs('Existing'));
    const args = registerArgs('New', '--sparse', 'agents/alpha');
    args[0] = 'clone';
    const publicationLog = path.join(w.workspace, 'publication-hits');
    fs.writeFileSync(publicationLog, '');
    const publicationTrace = `
        const exec = cp.execFileSync;
        cp.execFileSync = (program, args, options) => {
            if (program === '/usr/bin/python3' && args.at(-5) === 'New') {
                const target = path.join(args.at(-6), args.at(-5));
                assert.equal(registeredRepositoryFor(target, { workspaceRoot: workspace })?.name, 'New');
                fs.appendFileSync(${JSON.stringify(publicationLog)}, '1');
            }
            return exec(program, args, options);
        };
        syncBuiltinESMExports();
    `;
    assert.match((await w.run(args, gitTrace + prelude + publicationTrace,
        `{ testTransport: ${testTransport} }`)).stdout,
        new RegExp(source.commit));
    assert.equal(fs.readFileSync(publicationLog, 'utf8'), '1', 'expected one native checkout publication');
    const target = path.join(w.workspace, 'New');
    assert.equal(fs.readFileSync(path.join(target, 'top'), 'utf8'), 'top');
    assert.equal(fs.readFileSync(path.join(target, 'agents/alpha/in'), 'utf8'), 'agents/alpha/in');
    assert.equal(fs.existsSync(path.join(target, 'agents/beta/out')), false);
    assert.equal(fs.readFileSync(path.join(target, '.git/refs/heads/main'), 'utf8').trim(), source.commit);
    const config = fs.readFileSync(path.join(target, '.git/config'));
    assert.match(config.toString(), /\[index\]\s+sparse = false/);
    assert.equal(parseOriginConfig(config), origin);
    parseIndex(fs.readFileSync(path.join(target, '.git/index')));
    assert.equal(fs.existsSync(path.join(target, '.git/objects/info/alternates')), false);
    const store = path.join(w.workspace, '.ploinky/data/agent-updates/store/New.git');
    assert.throws(() => w.git(store, 'cat-file', '-e', source.excluded));
    assert.deepEqual(w.entries().map(({ name, management, robotEditable }) => [name, management, robotEditable]),
        [['Existing', 'controller', true], ['New', 'controller', true]]);
    const calls = trace(w);
    assert.ok(calls.some(({ args }) => args.includes('pack-objects')));
    assert.equal(calls.some(({ targets }) => targets.some(directory => directory === target ||
        directory.startsWith(`${target}${path.sep}`))), false);
    assert.equal(calls.some(({ targets }) => targets.some(directory => directory.includes('/Existing'))), false);
    const count = calls.length;
    await assert.rejects(w.run(args, gitTrace + prelude, `{ testTransport: ${testTransport} }`),
        /editable_registry_conflict/);
    assert.equal(trace(w).length, count);
}

test('clone materializes a sparse checkout with a full index and runs zero Git processes on registered paths', async t => {
    const w = world(t);
    const source = seed(w);
    await checkClone(w, source, `
        const { createPrivateStore } = await import(${JSON.stringify(privateStore)});
        const staging = createPrivateStore('New', { workspaceRoot: workspace });
        const intercept = args => {
            if (!args.includes('fetch')) return undefined;
            assert.ok(args.includes(${JSON.stringify(`remote.upstream.url=${origin}`)}));
            assert.ok(args.includes('--filter=blob:none'));
            const seed = ${JSON.stringify(source.checkout)};
            const git = (args, input) => cp.execFileSync('git', ['-C', seed, ...args],
                { input, cwd: seed, stdio: 'pipe' });
            const objects = git(['rev-list', '--objects', '--no-object-names', 'HEAD'])
                .toString().split('\\n').filter(oid => oid !== ${JSON.stringify(source.excluded)});
            const pack = git(['pack-objects', '--stdout'], Buffer.from(objects.join('\\n')));
            staging.run(['index-pack', '--stdin', '--promisor'], pack);
            staging.run(['update-ref', 'refs/ploinky/fetching', ${JSON.stringify(source.commit)}]);
            return Buffer.alloc(0);
        };
    `, '{ intercept }');
});

test('clone end to end through fake GitHub over local HTTPS', async t => {
    const w = world(t);
    const source = seed(w);
    const fake = await operatorHttpsFixture(t, w, source.checkout);
    if (!fake) return;
    const routing = { proxy: fake.proxyUrl, caFile: fake.caFile };
    await checkClone(w, source, `
        const spawn = cp.spawn;
        cp.spawn = (program, args, options) => {
            if (program === 'git' && args.includes('fetch')) {
                assert.ok(args.includes(${JSON.stringify(`http.proxy=${routing.proxy}`)}));
            }
            return spawn(program, args, options);
        };
        syncBuiltinESMExports();
    `, JSON.stringify(routing));
    assert.ok(fake.requests.some(url => url.startsWith('/o/r.git/git-upload-pack')));
});

test('store-import refuses an invalid expected object ID', async t => {
    const w = world(t);
    await assert.rejects(w.run(['store-import', 'Repo', '--expect', 'HEAD']), /invalid_expected_commit/);
});

test('store-import refuses a wrong tip and multiple heads with the same tip', async t => {
    const w = world(t);
    const source = seed(w);
    await assert.rejects(w.run(['store-import', 'Repo', '--expect', 'f'.repeat(40), source.bundle]), /bundle_tip_mismatch/);
    w.git(source.checkout, 'branch', 'alias');
    const multiple = path.join(w.base, 'multiple.bundle');
    w.git(source.checkout, 'bundle', 'create', multiple, 'main', 'alias');
    await assert.rejects(w.run(['store-import', 'Repo', '--expect', source.commit, multiple]), /bundle_tip_mismatch/);
    assert.equal(fs.existsSync(path.join(w.workspace, '.ploinky/data/agent-updates/store/Repo.git/refs/ploinky/import')), false);
});

test('store-import refuses missing bundle prerequisites and leaves a prior import unchanged', async t => {
    const w = world(t);
    const source = seed(w);
    await w.run(['store-import', 'Repo', '--expect', source.commit, source.bundle], gitTrace);
    assert.ok(trace(w).some(({ args }) => args.includes('bundle') && args.includes('verify')));
    assert.ok(trace(w).some(({ args }) => args.includes('fsck')));
    w.git(source.checkout, 'commit', '--allow-empty', '-qm', 'prerequisite');
    const prerequisite = w.git(source.checkout, 'rev-parse', 'HEAD');
    w.git(source.checkout, 'commit', '--allow-empty', '-qm', 'tip');
    const tip = w.git(source.checkout, 'rev-parse', 'HEAD');
    const incremental = path.join(w.base, 'incremental.bundle');
    w.git(source.checkout, 'bundle', 'create', incremental, 'main', `^${prerequisite}`);
    await assert.rejects(w.run(['store-import', 'Repo', '--expect', tip, incremental]), /private_store_git_failed/);
    const ref = path.join(w.workspace, '.ploinky/data/agent-updates/store/Repo.git/refs/ploinky/import');
    assert.equal(fs.readFileSync(ref, 'utf8').trim(), source.commit);
    const base = path.join(w.base, 'prerequisite.bundle');
    w.git(source.checkout, 'branch', 'prerequisite', prerequisite);
    w.git(source.checkout, 'bundle', 'create', base, 'prerequisite');
    await w.run(['store-import', 'Repo', '--expect', prerequisite, base]);
    await w.run(['store-import', 'Repo', '--expect', tip, incremental]);
    assert.equal(fs.readFileSync(ref, 'utf8').trim(), tip);
    assert.equal(fs.existsSync(w.file), false);
});

test('store-import rejects a matching non-commit tip without adding a pack to the store', async t => {
    const w = world(t);
    const source = seed(w);
    w.git(source.checkout, 'tag', '-am', 'annotated tip', 'tag');
    const tag = w.git(source.checkout, 'rev-parse', 'refs/tags/tag');
    const bundle = path.join(w.base, 'tag.bundle');
    w.git(source.checkout, 'bundle', 'create', bundle, 'refs/tags/tag');
    await assert.rejects(w.run(['store-import', 'Repo', '--expect', tag, bundle]), /bundle_tip_not_commit/);
    const objects = path.join(w.workspace, '.ploinky/data/agent-updates/store/Repo.git/objects');
    assert.deepEqual(fs.readdirSync(path.join(objects, 'pack')), []);
});

test('store-import rejects a corrupt object at fsck and never installs its pack or ref', async t => {
    const w = world(t);
    const source = seed(w);
    const tree = w.git(source.checkout, 'rev-parse', 'HEAD^{tree}');
    const commit = execFileSync('git', ['-C', source.checkout, 'hash-object', '-t', 'commit', '--literally',
        '-w', '--stdin'], {
        env: w.env, stdio: 'pipe',
        input: `tree ${tree}\nauthor Test test@example.invalid 1 +0000\n`
            + 'committer Test <test@example.invalid> 1 +0000\n\nMalformed author\n',
    }).toString().trim();
    w.git(source.checkout, 'update-ref', 'refs/heads/malformed', commit);
    const bundle = path.join(w.base, 'malformed.bundle');
    w.git(source.checkout, 'bundle', 'create', bundle, 'malformed');
    await assert.rejects(w.run(['store-import', 'Repo', '--expect', commit, bundle], gitTrace + `
        const exec = cp.execFileSync;
        cp.execFileSync = (program, args, options) => {
            try { return exec(program, args, options); }
            catch (error) {
                if (program === 'git' && args.includes('fsck')) {
                    fs.writeFileSync(path.join(workspace, 'fsck-error'), error.stderr);
                }
                throw error;
            }
        };
        syncBuiltinESMExports();
    `), /private_store_git_failed/);
    assert.match(fs.readFileSync(path.join(w.workspace, 'fsck-error'), 'utf8'), /missingEmail/);
    assert.ok(trace(w).some(({ args }) => args.includes('fsck') && args.includes('--strict')));
    const store = path.join(w.workspace, '.ploinky/data/agent-updates/store/Repo.git');
    assert.deepEqual(fs.readdirSync(path.join(store, 'objects', 'pack')), []);
    assert.equal(fs.existsSync(path.join(store, 'refs/ploinky/import')), false);
});

test('link-install registers its new checkout before reuse and starts zero Git processes on it', async t => {
    const w = world(t);
    const source = seed(w);
    const configuration = path.join(w.base, 'gitconfig');
    fs.writeFileSync(configuration, `[url "${source.checkout}"]\n\tinsteadOf = ${origin}\n`);
    await w.run(['verify-protected'], gitTrace + `
        process.env.GIT_CONFIG_GLOBAL = ${JSON.stringify(configuration)};
        const { prepareLinkedRepositories } = await import(${JSON.stringify(linkInstall)});
        const manifest = { 'link-install': [${JSON.stringify(origin)}] };
        const options = { workspaceRoot: workspace, writable: true };
        const [initial] = prepareLinkedRepositories(manifest, options);
        assert.equal(initial.readOnly, false);
        const guard = registeredRepositoryFor(initial.source, { workspaceRoot: workspace });
        assert.equal(guard?.management, 'controller');
        assert.equal(guard?.robotEditable, true);
        const before = fs.readFileSync(path.join(workspace, 'trace'), 'utf8');
        assert.deepEqual(prepareLinkedRepositories(manifest, options), [initial]);
        assert.equal(fs.readFileSync(path.join(workspace, 'trace'), 'utf8'), before);
    `, '{ collect: () => ({}) }');
    assert.equal(w.entries()[0].branch, 'main');
});

test('link-install preserves a competing empty destination and rolls back the failed registration', async t => {
    const w = world(t);
    const { checkout } = seed(w);
    const configuration = path.join(w.base, 'gitconfig');
    fs.writeFileSync(configuration, `[url "${checkout}"]\n\tinsteadOf = ${origin}\n`);
    await w.run(['verify-protected'], gitTrace + `
        process.env.GIT_CONFIG_GLOBAL = ${JSON.stringify(configuration)};
        const target = path.join(workspace, 'r');
        let competitor;
        const exec = cp.execFileSync;
        cp.execFileSync = (program, args, options) => {
            if (program === '/usr/bin/python3' && args.at(-5) === 'r') {
                assert.equal(registeredRepositoryFor(target, { workspaceRoot: workspace })?.name, 'r');
                fs.mkdirSync(target);
                competitor = fs.lstatSync(target, { bigint: true }).ino;
            }
            return exec(program, args, options);
        };
        syncBuiltinESMExports();
        const { prepareLinkedRepositories } = await import(${JSON.stringify(linkInstall)});
        const manifest = { 'link-install': [${JSON.stringify(origin)}] };
        assert.throws(() => prepareLinkedRepositories(manifest, { workspaceRoot: workspace }), /Could not clone/);
        assert.equal(fs.lstatSync(target, { bigint: true }).ino, competitor);
        assert.deepEqual(fs.readdirSync(target), []);
        assert.equal(registeredRepositoryFor(target, { workspaceRoot: workspace }), null);
        assert.equal(fs.readdirSync(workspace).some(name => name.startsWith('.ploinky-link-install-')), false);
    `, '{ collect: () => ({}) }');
    assert.deepEqual(w.entries(), []);
});
