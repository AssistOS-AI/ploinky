import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { STORE_GIT_CONFIG, createPrivateStore, storeGitEnvironment } from '../../cli/utils/editableRepos/privateStore.mjs';

// AC0a-3 (private store isolation) and the store half of AC0a-4, adapted to
// r4.2. A spy records every git process the store starts, with argv, cwd and
// environment, so the tests can prove that no process takes a checkout path.

const spawned = [];
const realExecFile = childProcess.execFile;
const realExecFileSync = childProcess.execFileSync;
childProcess.execFile = function execFileSpy(file, args, options, callback) {
    spawned.push({ file, args: [...(args || [])], cwd: options?.cwd, env: { ...(options?.env || {}) } });
    return realExecFile.call(this, file, args, options, callback);
};
childProcess.execFileSync = function execFileSyncSpy(file, args, options) {
    spawned.push({ file, args: [...(args || [])], cwd: options?.cwd, env: { ...(options?.env || {}) } });
    return realExecFileSync.call(this, file, args, options);
};
const realSpawn = childProcess.spawn;
childProcess.spawn = function spawnSpy(file, args, options) {
    spawned.push({ file, args: [...(args || [])], cwd: options?.cwd, env: { ...(options?.env || {}) } });
    return realSpawn.call(this, file, args, options);
};
syncBuiltinESMExports();

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-store-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'fixture');
    fs.mkdirSync(source);
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    const git = (...args) => realExecFileSync('git', ['-C', source, ...args], { env, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(source, 'file'), 'fixture');
    fs.mkdirSync(path.join(source, 'agents', 'alpha', '.roboteam'), { recursive: true });
    fs.mkdirSync(path.join(source, 'agents', 'beta'), { recursive: true });
    fs.writeFileSync(path.join(source, 'agents', 'alpha', 'included'), 'yes');
    fs.chmodSync(path.join(source, 'agents', 'alpha', 'included'), 0o755);
    fs.symlinkSync('included', path.join(source, 'agents', 'alpha', 'link'));
    fs.writeFileSync(path.join(source, 'agents', 'alpha', '.roboteam', 'state'), 'excluded');
    fs.writeFileSync(path.join(source, 'agents', 'beta', 'excluded'), 'no');
    git('add', '--all');
    git('commit', '-qm', 'fixture');
    const oid = git('rev-parse', 'HEAD').toString().trim();
    const bundle = path.join(root, 'fixture.bundle');
    git('bundle', 'create', bundle, 'HEAD');
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace);
    const storeGit = (store, ...args) => realExecFileSync('git', [`--git-dir=${store.directory}`, ...args],
        { env, stdio: 'pipe' }).toString();
    return { root, source, env, git, oid, bundle, data: fs.readFileSync(bundle), workspace, storeGit };
}

const markers = root => fs.readdirSync(root).filter(name => name.startsWith('marker-'));

test('imports only a bundle with the expected single commit tip', async t => {
    const f = fixture(t);
    const store = createPrivateStore('fixture', { workspaceRoot: f.workspace });
    assert.equal(store.directory, path.join(f.workspace, '.ploinky/data/agent-updates/store/fixture.git'));
    await assert.rejects(store.importBundle(Readable.from([f.data]), '0'.repeat(40)), /bundle_tip_mismatch/);
    f.git('branch', 'second');
    f.git('tag', 'same', f.oid);
    f.git('commit', '-q', '--allow-empty', '-m', 'other');
    const other = f.git('rev-parse', 'HEAD').toString().trim();
    const cases = {
        'HEAD and a second branch': ['HEAD', 'second'],
        'the same tip under two names': ['second', 'same'],
        'a different tip': ['main'],
    };
    for (const [label, refs] of Object.entries(cases)) {
        const file = path.join(f.root, `${label.replaceAll(' ', '-')}.bundle`);
        f.git('bundle', 'create', file, ...refs);
        await assert.rejects(store.importBundle(Readable.from([fs.readFileSync(file)]), f.oid), /bundle_tip_mismatch/,
            label);
    }
    assert.throws(() => f.storeGit(store, 'cat-file', '-e', other), undefined, 'a refused bundle imports nothing');
    await assert.rejects(store.importBundle(Readable.from([f.data]), 'HEAD'), /invalid_expected_commit/);
    assert.deepEqual(await store.importBundle(Readable.from([f.data]), f.oid), { commit: f.oid });
    const projected = store.projectTree(f.oid, { sparse: ['agents/alpha'] });
    assert.equal(projected.commit, f.oid);
    assert.deepEqual(f.storeGit(store, 'ls-tree', '-r', '--name-only', projected.projectedTree).trim().split('\n').sort(),
        ['agents/alpha/included', 'agents/alpha/link', 'file']);
    const details = f.storeGit(store, 'ls-tree', '-r', projected.projectedTree);
    assert.match(details, /100755 blob [0-9a-f]{40}\tagents\/alpha\/included/);
    assert.match(details, /120000 blob [0-9a-f]{40}\tagents\/alpha\/link/);
    assert.equal(f.storeGit(store, 'rev-parse', 'refs/ploinky/import').trim(), f.oid);
    assert.deepEqual(fs.readdirSync(store.directory).sort(), ['HEAD', 'config', 'objects', 'refs']);
    assert.deepEqual(fs.readdirSync(path.dirname(store.directory)).sort(), ['fixture.git', 'home']);
});

test('store processes never take a checkout path and decode names byte-exact', async t => {
    const f = fixture(t);
    // A tree name that is not valid UTF-8 (0xff), built without the filesystem.
    const blob = realExecFileSync('git', ['-C', f.source, 'hash-object', '-w', '--stdin'], { env: f.env, input: 'raw' })
        .toString().trim();
    const name = Buffer.from([0x72, 0xff, 0x2e, 0x74, 0x78, 0x74]);
    const tree = realExecFileSync('git', ['-C', f.source, 'mktree', '-z'], { env: f.env,
        input: Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from([0])]) }).toString().trim();
    const commit = realExecFileSync('git', ['-C', f.source, 'commit-tree', tree, '-m', 'raw'], { env: f.env })
        .toString().trim();
    f.git('update-ref', 'refs/heads/raw', commit);
    const bundle = path.join(f.root, 'raw.bundle');
    f.git('bundle', 'create', bundle, 'refs/heads/raw');
    const store = createPrivateStore('raw', { workspaceRoot: f.workspace });
    const first = spawned.length;
    await store.importBundle(Readable.from([fs.readFileSync(bundle)]), commit);
    const entries = store.listTree(commit);
    assert.equal(entries.length, 1);
    assert.ok(entries[0].name.equals(name));
    const projected = store.projectTree(commit);
    const listing = realExecFileSync('git', [`--git-dir=${store.directory}`, 'ls-tree', '-z', '--name-only',
        projected.projectedTree], { env: f.env });
    assert.ok(listing.equals(Buffer.concat([name, Buffer.from([0])])));
    const storeSpawns = spawned.slice(first);
    assert.ok(storeSpawns.length >= 5);
    for (const item of storeSpawns) {
        assert.equal(item.file, 'git');
        assert.equal(item.cwd, path.dirname(store.directory));
        assert.equal(item.args.some(arg => arg.includes(f.source)), false, item.args.join(' '));
        assert.equal(item.args.some(arg => arg === '-C' || arg.startsWith('--work-tree')), false);
        assert.ok(item.args.includes(`--git-dir=${store.directory}`) || item.args.includes(store.directory));
        assert.deepEqual(Object.keys(item.env).sort(), ['GIT_ALLOW_PROTOCOL', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM',
            'GIT_NO_LAZY_FETCH', 'GIT_NO_REPLACE_OBJECTS', 'GIT_TERMINAL_PROMPT', 'HOME', 'LC_ALL', 'PATH']);
        assert.equal(item.env.HOME, path.join(path.dirname(store.directory), 'home'));
        for (const flag of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'protocol.file.allow=never',
            'http.followRedirects=false']) assert.ok(item.args.includes(flag), flag);
    }
});

test('planted hooks, alternates and configuration refuse every store operation', async t => {
    const f = fixture(t);
    const store = createPrivateStore('fixture', { workspaceRoot: f.workspace });
    await store.importBundle(Readable.from([f.data]), f.oid);
    const robotObjects = path.join(f.source, '.git', 'objects');
    const marker = path.join(f.root, 'marker-');
    const script = name => `#!/bin/sh\ntouch '${marker}${name}'\n`;
    const operations = {
        import: () => store.importBundle(Readable.from([f.data]), f.oid),
        project: async () => store.projectTree(f.oid),
        list: async () => store.listTree(f.oid),
        run: async () => store.run(['rev-parse', 'HEAD']),
        runAsync: () => store.runAsync(['rev-parse', 'HEAD']),
        spawn: async () => store.spawn(['fast-import', '--quiet']),
    };
    const config = path.join(store.directory, 'config');
    const originalConfig = fs.readFileSync(config);
    const plants = {
        'hooks/reference-transaction': () => {
            fs.mkdirSync(path.join(store.directory, 'hooks'));
            fs.writeFileSync(path.join(store.directory, 'hooks', 'reference-transaction'), script('hook'), { mode: 0o755 });
            return () => fs.rmSync(path.join(store.directory, 'hooks'), { recursive: true });
        },
        'objects/info/alternates': () => {
            fs.mkdirSync(path.join(store.directory, 'objects', 'info'), { recursive: true });
            fs.writeFileSync(path.join(store.directory, 'objects', 'info', 'alternates'), `${robotObjects}\n`);
            return () => fs.rmSync(path.join(store.directory, 'objects', 'info', 'alternates'));
        },
        'objects/info/http-alternates': () => {
            fs.mkdirSync(path.join(store.directory, 'objects', 'info'), { recursive: true });
            fs.writeFileSync(path.join(store.directory, 'objects', 'info', 'http-alternates'), 'https://evil.example/\n');
            return () => fs.rmSync(path.join(store.directory, 'objects', 'info', 'http-alternates'));
        },
        commondir: () => {
            fs.writeFileSync(path.join(store.directory, 'commondir'), `${path.join(f.source, '.git')}\n`);
            return () => fs.rmSync(path.join(store.directory, 'commondir'));
        },
        'info/grafts': () => {
            fs.mkdirSync(path.join(store.directory, 'info'));
            fs.writeFileSync(path.join(store.directory, 'info', 'grafts'), `${f.oid}\n`);
            return () => fs.rmSync(path.join(store.directory, 'info'), { recursive: true });
        },
        'symlinked objects': () => {
            fs.renameSync(path.join(store.directory, 'objects'), path.join(f.root, 'moved-objects'));
            fs.symlinkSync(robotObjects, path.join(store.directory, 'objects'));
            return () => {
                fs.rmSync(path.join(store.directory, 'objects'));
                fs.renameSync(path.join(f.root, 'moved-objects'), path.join(store.directory, 'objects'));
            };
        },
    };
    const configPlants = [
        `[core]\n\thooksPath = ${f.root}\n`, `[core]\n\tfsmonitor = ${marker}fsmonitor\n`,
        `[include]\n\tpath = ${path.join(f.source, '.git', 'config')}\n`, `[credential]\n\thelper = !touch ${marker}helper\n`,
        '[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n', `[filter "x"]\n\tclean = touch ${marker}clean\n`,
        `[core]\n\tworktree = ${f.source}\n`, '[extensions]\n\tworktreeConfig = true\n', `[core]\n\tsshCommand = touch ${marker}ssh\n`,
        '[http]\n\tsslVerify = false\n',
    ];
    for (const planted of configPlants) {
        plants[`config ${planted.trim().replaceAll('\n', ' ')}`] = () => {
            fs.writeFileSync(config, Buffer.concat([originalConfig, Buffer.from(planted)]));
            return () => fs.writeFileSync(config, originalConfig);
        };
    }
    for (const [label, plant] of Object.entries(plants)) {
        const undo = plant();
        for (const [operation, run] of Object.entries(operations)) {
            const before = spawned.length;
            await assert.rejects(run(), /private_store_tampered/, `${label}: ${operation}`);
            assert.equal(spawned.length, before, `${label}: ${operation} started no process`);
        }
        undo();
    }
    assert.deepEqual(markers(f.root), []);
    assert.equal((await operations.import()).commit, f.oid, 'positive control: the restored store works');
    assert.equal(store.run(['rev-parse', 'refs/ploinky/import']).toString().trim(), f.oid);
});

test('callers cannot name another repository or override the fixed settings', async t => {
    const f = fixture(t);
    const store = createPrivateStore('fixture', { workspaceRoot: f.workspace });
    await store.importBundle(Readable.from([f.data]), f.oid);
    const refused = [
        [`--git-dir=${path.join(f.source, '.git')}`, 'rev-parse', 'HEAD'], ['-C', f.source, 'status'],
        [`--work-tree=${f.source}`, 'status'], [`--exec-path=${f.root}`, 'rev-parse', 'HEAD'],
        ['--config-env=core.hooksPath=HOME', 'rev-parse', 'HEAD'], ['-c', `core.hooksPath=${f.root}`, 'rev-parse', 'HEAD'],
        ['-c', 'core.fsmonitor=true', 'rev-parse', 'HEAD'], ['-c', 'protocol.file.allow=always', 'fetch', f.source],
        ['-c', 'http.https://github.com/.followRedirects=true', 'ls-remote', 'https://github.com/o/r.git'],
        ['-c', 'url.https://evil.example/.insteadOf=https://github.com/', 'ls-remote', 'https://github.com/o/r.git'],
        ['-c', 'http.sslVerify=false', 'ls-remote', 'https://github.com/o/r.git'], ['-c', 'include.path=/tmp/x', 'rev-parse'],
        ['-c'], [], ['-c', 'http.proxy=http://127.0.0.1:9'],
    ];
    for (const args of refused) {
        const before = spawned.length;
        assert.throws(() => store.run(args), /invalid_private_store_args/, args.join(' '));
        await assert.rejects(store.runAsync(args), /invalid_private_store_args/, args.join(' '));
        assert.equal(spawned.length, before, `no process for ${args.join(' ')}`);
    }
    assert.equal(store.run(['-c', 'protocol.version=2', 'rev-parse', 'refs/ploinky/import']).toString().trim(), f.oid);
});

test('a symlinked store path into a robot-writable directory is refused', async t => {
    const f = fixture(t);
    const robot = path.join(f.root, 'robot-writable');
    fs.mkdirSync(robot);
    fs.mkdirSync(path.join(f.workspace, '.ploinky', 'data', 'agent-updates'), { recursive: true });
    fs.symlinkSync(robot, path.join(f.workspace, '.ploinky', 'data', 'agent-updates', 'store'));
    const store = createPrivateStore('fixture', { workspaceRoot: f.workspace });
    await assert.rejects(store.importBundle(Readable.from([f.data]), f.oid), /private_store_tampered/);
    assert.throws(() => store.projectTree(f.oid), /private_store_tampered/);
    assert.throws(() => store.init(), /private_store_tampered/);
    assert.deepEqual(fs.readdirSync(robot), []);
    fs.rmSync(path.join(f.workspace, '.ploinky', 'data', 'agent-updates', 'store'));
    fs.mkdirSync(path.join(f.workspace, '.ploinky', 'data', 'agent-updates', 'store'));
    fs.symlinkSync(robot, path.join(f.workspace, '.ploinky', 'data', 'agent-updates', 'store', 'fixture.git'));
    assert.throws(() => store.init(), /private_store_tampered/);
    assert.deepEqual(fs.readdirSync(robot), []);
    // A dangling symlink must not let `git init` create the store at its target.
    const target = path.join(robot, 'created-by-init.git');
    fs.rmSync(path.join(f.workspace, '.ploinky', 'data', 'agent-updates', 'store', 'fixture.git'));
    fs.symlinkSync(target, path.join(f.workspace, '.ploinky', 'data', 'agent-updates', 'store', 'fixture.git'));
    await assert.rejects(store.importBundle(Readable.from([f.data]), f.oid), /private_store_tampered/);
    assert.throws(() => store.init(), /private_store_tampered/);
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(robot), []);
});

test('a hostile HOME, XDG config or GIT_* environment does not reach store processes', async t => {
    const f = fixture(t);
    const marker = path.join(f.root, 'marker-');
    // The robot's checkout carries planted metadata; a store process that used
    // it as repository, or inherited the hostile configuration, would touch a marker.
    const robotHooks = path.join(f.root, 'robot-hooks');
    fs.mkdirSync(robotHooks);
    fs.writeFileSync(path.join(robotHooks, 'reference-transaction'), `#!/bin/sh\ntouch '${marker}hook'\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(f.source, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(f.source, '.git', 'hooks', 'reference-transaction'),
        `#!/bin/sh\ntouch '${marker}robot-repo-hook'\n`, { mode: 0o755 });
    fs.appendFileSync(path.join(f.source, '.git', 'config'), `[core]\n\tfsmonitor = touch ${marker}fsmonitor\n`);
    const hostileHome = path.join(f.root, 'hostile-home');
    fs.mkdirSync(path.join(hostileHome, 'git'), { recursive: true });
    const hostileConfig = `[core]\n\thooksPath = ${robotHooks}\n\tfsmonitor = touch ${marker}home-fsmonitor\n`
        + `[alias]\n\tbundle = !touch ${marker}alias\n[include]\n\tpath = ${path.join(f.source, '.git', 'config')}\n`;
    fs.writeFileSync(path.join(hostileHome, '.gitconfig'), hostileConfig);
    fs.writeFileSync(path.join(hostileHome, 'git', 'config'), hostileConfig);
    const traces = path.join(f.root, 'traces');
    fs.mkdirSync(traces);
    const hostile = {
        HOME: hostileHome, XDG_CONFIG_HOME: hostileHome, GIT_DIR: path.join(f.source, '.git'), GIT_WORK_TREE: f.source,
        GIT_OBJECT_DIRECTORY: path.join(f.source, '.git', 'objects'),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(f.source, '.git', 'objects'),
        GIT_CONFIG_PARAMETERS: `'core.hookspath'='${robotHooks}'`, GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: robotHooks, GIT_CONFIG_GLOBAL: path.join(hostileHome, '.gitconfig'),
        GIT_CONFIG_SYSTEM: path.join(hostileHome, '.gitconfig'), GIT_TRACE: path.join(traces, 'trace'),
        GIT_TRACE2_EVENT: path.join(traces, 'trace2'), GIT_REPLACE_REF_BASE: 'refs/robot/',
        GIT_INDEX_FILE: path.join(f.source, '.git', 'index'), GIT_COMMON_DIR: path.join(f.source, '.git'),
    };
    const saved = Object.fromEntries(Object.keys(hostile).map(key => [key, process.env[key]]));
    Object.assign(process.env, hostile);
    let store;
    let projected;
    const first = spawned.length;
    try {
        store = createPrivateStore('fixture', { workspaceRoot: f.workspace });
        await store.importBundle(Readable.from([f.data]), f.oid);
        projected = store.projectTree(f.oid, { sparse: ['agents/alpha'] });
        await store.runAsync(['update-ref', 'refs/ploinky/probe', f.oid]);
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
    assert.deepEqual(markers(f.root), []);
    assert.deepEqual(fs.readdirSync(traces), []);
    assert.match(projected.projectedTree, /^[0-9a-f]{40}$/u);
    assert.equal(f.storeGit(store, 'rev-parse', 'refs/ploinky/probe').trim(), f.oid);
    assert.throws(() => f.git('rev-parse', '--verify', 'refs/ploinky/import'), undefined, 'the robot repo is untouched');
    for (const item of spawned.slice(first)) {
        for (const key of Object.keys(hostile)) {
            if (key === 'HOME' || key === 'GIT_CONFIG_GLOBAL') continue;
            assert.equal(item.env[key], undefined, `${key} in ${item.args.join(' ')}`);
        }
        assert.equal(item.env.GIT_CONFIG_GLOBAL, '/dev/null');
        assert.equal(item.env.HOME, path.join(path.dirname(store.directory), 'home'));
    }
});

test('recovery material in the store survives removal of the source repository', async t => {
    const f = fixture(t);
    const store = createPrivateStore('fixture', { workspaceRoot: f.workspace });
    await store.importBundle(Readable.from([f.data]), f.oid);
    const before = store.projectTree(f.oid);
    const blobs = store.listTree(f.oid).map(item => item.oid);
    f.git('gc', '-q', '--prune=now');
    fs.rmSync(path.join(f.source, '.git'), { recursive: true, force: true });
    fs.rmSync(f.bundle);
    assert.deepEqual(store.projectTree(f.oid), before);
    const check = store.run(['cat-file', '--batch-check=%(objecttype)'], `${blobs.join('\n')}\n`).toString();
    assert.deepEqual(check.trim().split('\n'), blobs.map(() => 'blob'));
    assert.equal(fs.existsSync(path.join(store.directory, 'objects', 'info', 'alternates')), false);
});

test('store.spawn streams through the verified store and removes only its own crash report', async t => {
    const f = fixture(t);
    const store = createPrivateStore('fixture', { workspaceRoot: f.workspace });
    store.init();
    assert.equal(store.home, path.join(path.dirname(store.directory), 'home'));
    const garbage = 'this is not a fast-import stream\n';
    const crashReports = () => fs.readdirSync(store.directory).filter(name => name.startsWith('fast_import_crash_'));
    // Control: a fast-import that fails outside store.spawn leaves its report, and the store refuses it.
    const control = realSpawn('git', [`--git-dir=${store.directory}`, 'fast-import', '--quiet', '--done'],
        { env: f.env, stdio: ['pipe', 'ignore', 'ignore'] });
    control.stdin.end(garbage);
    assert.notEqual((await once(control, 'close'))[0], 0);
    assert.deepEqual(crashReports(), [`fast_import_crash_${control.pid}`]);
    assert.throws(() => store.verify(), /private_store_tampered/);
    fs.rmSync(path.join(store.directory, `fast_import_crash_${control.pid}`));

    const first = spawned.length;
    const child = store.spawn(['fast-import', '--quiet', '--done'], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(garbage);
    assert.notEqual((await once(child, 'close'))[0], 0);
    assert.deepEqual(crashReports(), []);
    store.verify();
    const call = spawned[first];
    assert.equal(spawned.length, first + 1);
    assert.deepEqual(call.args, [...STORE_GIT_CONFIG, `--git-dir=${store.directory}`, 'fast-import', '--quiet', '--done']);
    assert.equal(call.cwd, path.dirname(store.directory));
    assert.deepEqual(call.env, storeGitEnvironment(store.home));

    // Only this child's own report is removed; any other stays and is refused.
    fs.writeFileSync(path.join(store.directory, 'fast_import_crash_1'), 'not ours');
    assert.throws(() => store.spawn(['fast-import', '--quiet']), /private_store_tampered/);
    fs.rmSync(path.join(store.directory, 'fast_import_crash_1'));
    const valid = store.spawn(['fast-import', '--quiet', '--done'], { stdio: ['pipe', 'ignore', 'ignore'] });
    valid.stdin.end('done\n');
    assert.equal((await once(valid, 'close'))[0], 0);
    assert.throws(() => store.spawn(['-C', f.source, 'fast-import']), /invalid_private_store_args/);
    assert.throws(() => store.spawn(['ls-remote', 'https://github.com/o/r.git']), /invalid_private_store_args/);
});

test('a lock left by an interrupted git process is refused by name and never removed', async t => {
    const f = fixture(t);
    const store = createPrivateStore('fixture', { workspaceRoot: f.workspace });
    await store.importBundle(Readable.from([f.data]), f.oid);
    const operations = {
        run: async () => store.run(['rev-parse', 'HEAD']),
        runAsync: () => store.runAsync(['rev-parse', 'HEAD']),
        spawn: async () => store.spawn(['fast-import', '--quiet']),
        import: () => store.importBundle(Readable.from([f.data]), f.oid),
        project: async () => store.projectTree(f.oid),
        verify: async () => store.verify(),
    };
    for (const lock of ['packed-refs.lock', 'HEAD.lock', 'config.lock', 'shallow.lock', 'refs/ploinky/import.lock',
        'refs/heads/main.lock', 'refs/ploinky/deep/nested/ref.lock']) {
        const file = path.join(store.directory, ...lock.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
        for (const [name, operation] of Object.entries(operations)) {
            const before = spawned.length;
            await assert.rejects(operation(), error => error.code === 'private_store_stale_lock' && error.file === lock
                && error.message === `private_store_stale_lock: ${lock}`, `${lock}: ${name}`);
            assert.equal(spawned.length, before, `${lock}: ${name} started no process`);
        }
        assert.ok(fs.existsSync(file), `${lock} is kept for the operator`);
        fs.rmSync(file);
    }
    assert.equal(store.run(['rev-parse', 'refs/ploinky/import']).toString().trim(), f.oid);
});

test('records the git version the store runs with', t => {
    const version = realExecFileSync('git', ['--version'], { env: { PATH: process.env.PATH } }).toString().trim();
    t.diagnostic(`git-version: ${version}`);
    assert.match(version, /^git version \d+\.\d+/u);
});
