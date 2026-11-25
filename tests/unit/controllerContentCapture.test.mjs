import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
    captureContent, computeTreeOid, createCaptureCache, hashBlob, requireFdRelativePaths
} from '../../cli/utils/editableRepos/capture.mjs';
import { STORE_GIT_CONFIG, createPrivateStore, storeGitEnvironment } from '../../cli/utils/editableRepos/privateStore.mjs';

const isLinux = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const NON_UTF8 = Buffer.from([0x61, 0xff, 0xfe, 0x2e, 0x62, 0x69, 0x6e]);

function linuxTest(name, body, options = {}) {
    test(name, options, async t => {
        if (!isLinux) { t.skip('requires Linux /proc/self/fd'); return; }
        await body(t);
    });
}

function tempRoot(t, prefix) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

const gitEnv = root => ({ PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });

function spySpawns() {
    const calls = [];
    const originals = {};
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
        originals[name] = childProcess[name];
        childProcess[name] = function spy(...args) {
            calls.push({ name, args });
            return originals[name].apply(this, args);
        };
    }
    syncBuiltinESMExports();
    return { calls, restore() { Object.assign(childProcess, originals); syncBuiltinESMExports(); } };
}

function put(root, rel, data, mode) {
    const file = Buffer.concat([Buffer.from(`${root}/`), Buffer.isBuffer(rel) ? rel : Buffer.from(rel)]);
    fs.mkdirSync(file.subarray(0, file.lastIndexOf(0x2f)), { recursive: true });
    fs.writeFileSync(file, data);
    if (mode) fs.chmodSync(file, mode);
}

function binary(length, seed) {
    const out = [];
    let block = createHash('sha256').update(seed).digest();
    while (out.length * 32 < length) { out.push(block); block = createHash('sha256').update(block).digest(); }
    const data = Buffer.concat(out).subarray(0, length);
    data[0] = 0; data[1] = 0xff;
    return data;
}

// The checkout fixture: one working tree containing everything the projection must
// include, exclude or refuse, committed (forced) so that Git can project the same tree.
function layout(root) {
    put(root, 'README.md', 'readme\n');
    put(root, 'agents.d', 'sorts before the agents directory\n');
    put(root, 'bin/tool', '#!/bin/sh\necho tool\n', 0o755);
    put(root, 'bin/blob.bin', binary(5000, 'blob'));
    put(root, 'agents/shared.js', 'shared\n');
    put(root, 'agents/alpha/server.js', 'server v1\n');
    put(root, 'agents/alpha/run.sh', '#!/bin/sh\n', 0o755);
    put(root, 'agents/alpha/ignored-module.js', 'module.exports = "executed";\n');
    put(root, Buffer.concat([Buffer.from('agents/alpha/'), NON_UTF8]), binary(300, 'raw name'));
    put(root, 'agents/alpha/node_modules/lib/index.js', 'excluded\n');
    put(root, 'agents/alpha/.roboteam/state', 'excluded depth 3\n');
    put(root, '.roboteam/queue', 'excluded depth 1\n');
    put(root, 'agents/beta/other.js', 'beta\n');
    put(root, 'agents/beta/deep/.roboteam/x', 'excluded\n');
    put(root, 'private/secret', 'registry exclude\n');
    fs.symlinkSync('server.js', `${root}/agents/alpha/link`);
    fs.symlinkSync('../../../../missing-target', `${root}/agents/alpha/dangling`);
    fs.mkdirSync(`${root}/agents/alpha/empty-directory`);
}

const RULES = { excludes: ['private'], agentFolders: ['agents/alpha'] };

function makeCheckout(t, { commit = true } = {}) {
    const base = tempRoot(t, 'capture-');
    const checkout = path.join(base, 'checkout');
    fs.mkdirSync(checkout);
    layout(checkout);
    const env = gitEnv(base);
    const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { env, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    let commitId = null;
    if (commit) {
        git('add', '--all', '--force');
        git('commit', '-qm', 'fixture');
        commitId = git('rev-parse', 'HEAD').toString().trim();
    }
    const store = createPrivateStore('fixture', { workspaceRoot: base });
    const storeGit = (...args) => execFileSync('git', [`--git-dir=${store.directory}`, ...args], { env, stdio: 'pipe', cwd: base });
    return { base, checkout, git, store, storeGit, env, commit: commitId };
}

// Independent of the capture code: a plain fs walk with hard-coded skip rules.
function independentWalk(checkout) {
    const result = new Map();
    const skip = rel => {
        const parts = rel.split('/');
        return parts[0] === '.git' || parts.includes('.roboteam') || parts[0] === 'private'
            || rel === 'agents/alpha/node_modules' || rel.startsWith('agents/alpha/node_modules/');
    };
    const visit = (directory, rel) => {
        for (const dirent of fs.readdirSync(directory, { encoding: 'buffer', withFileTypes: true })) {
            const name = dirent.name.toString('latin1');
            const relative = rel ? `${rel}/${name}` : name;
            if (skip(relative)) continue;
            const full = Buffer.concat([Buffer.from(directory), Buffer.from('/'), dirent.name]);
            const stat = fs.lstatSync(full);
            if (stat.isDirectory()) visit(full, relative);
            else if (stat.isSymbolicLink()) result.set(relative, { kind: 'symlink', sha256: sha256(fs.readlinkSync(full, { encoding: 'buffer' })), exec: false });
            else if (stat.isFile()) result.set(relative, { kind: 'file', sha256: sha256(fs.readFileSync(full)), exec: Boolean(stat.mode & 0o100) });
            else throw new Error(`unexpected fixture entry ${relative}`);
        }
    };
    visit(checkout, '');
    return result;
}

function describeEntries(entries, readBlob) {
    return new Map(entries.map(entry => [entry.path.toString('latin1'), {
        kind: entry.mode === '120000' ? 'symlink' : 'file', sha256: sha256(readBlob(entry.oid)), exec: entry.mode === '100755'
    }]));
}

function listing(directory) {
    const out = [];
    const visit = current => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const stat = fs.lstatSync(full);
            out.push(`${path.relative(directory, full)}:${stat.isDirectory() ? 'dir' : stat.size}:${stat.mtimeMs}`);
            if (stat.isDirectory()) visit(full);
        }
    };
    visit(directory);
    return out;
}

const entryOf = (checkout, extra = {}) => ({ path: checkout, ...RULES, ...extra });

// ---------------------------------------------------------------- platform-neutral object layer

test('computes blob and tree ids exactly as Git does, for raw names and Git ordering', t => {
    const root = tempRoot(t, 'capture-oids-');
    const env = gitEnv(root);
    const git = (args, input) => execFileSync('git', ['-C', root, ...args], { env, input, stdio: ['pipe', 'pipe', 'pipe'] });
    git(['init', '-q']);
    const blobs = new Map([['a', Buffer.from('a')], ['empty', Buffer.alloc(0)], ['bytes', binary(1000, 'x')]]);
    const oids = new Map();
    for (const [name, data] of blobs) {
        const oid = git(['hash-object', '-w', '--stdin'], data).toString().trim();
        assert.equal(hashBlob(data), oid, `blob ${name}`);
        oids.set(name, oid);
    }
    // 'a.b' < 'a/...' < 'a0' in Git's order because a directory sorts as 'a/'.
    const entries = [
        { path: Buffer.from('a/x'), mode: '100644', oid: oids.get('a') },
        { path: Buffer.from('a.b'), mode: '100755', oid: oids.get('empty') },
        { path: Buffer.from('a0'), mode: '120000', oid: oids.get('bytes') },
        { path: Buffer.from('a-'), mode: '100644', oid: oids.get('a') },
        { path: Buffer.concat([Buffer.from('d/'), NON_UTF8]), mode: '100644', oid: oids.get('bytes') },
        { path: Buffer.from('d/e/f'), mode: '100644', oid: oids.get('a') },
        { path: Buffer.from('d/e.g'), mode: '100644', oid: oids.get('a') }
    ];
    const info = Buffer.concat(entries.map(entry => Buffer.concat([
        Buffer.from(`${entry.mode} ${entry.oid}\t`), entry.path, Buffer.from([0])])));
    git(['update-index', '--add', '-z', '--index-info'], info);
    assert.equal(computeTreeOid(entries), git(['write-tree']).toString().trim());
    assert.equal(computeTreeOid([]), '4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    assert.throws(() => computeTreeOid([{ path: 'a', mode: '100644', oid: 'x' }]), /invalid_capture_entry/);
    assert.throws(() => computeTreeOid([{ path: 'a', mode: '100644', oid: oids.get('a') },
        { path: 'a/b', mode: '100644', oid: oids.get('a') }]), /invalid_capture_entry/);
});

test('the walk refuses to run without Linux fd-relative paths', async () => {
    for (const platform of ['darwin', 'win32', 'freebsd']) {
        assert.throws(() => requireFdRelativePaths({ platform, procFd: true }), /capture_requires_linux/, platform);
    }
    assert.throws(() => requireFdRelativePaths({ platform: 'linux', procFd: false }), /capture_requires_linux/);
    assert.doesNotThrow(() => requireFdRelativePaths({ platform: 'linux', procFd: true }));
    if (!isLinux) await assert.rejects(captureContent({ path: os.tmpdir() }, { mode: 'hash-only' }), /capture_requires_linux/);
    else assert.doesNotThrow(() => requireFdRelativePaths());
});

// ---------------------------------------------------------------- Linux capture

linuxTest('captures byte-identical content with exec bits, symlinks and raw names into the private store', async t => {
    const { checkout, store, storeGit } = makeCheckout(t);
    const result = await captureContent(entryOf(checkout), { store });
    const expected = independentWalk(checkout);
    const actual = describeEntries(result.entries, oid => storeGit('cat-file', 'blob', oid));
    assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
    for (const [name, value] of expected) assert.deepEqual(actual.get(name), value, name);
    assert.equal(result.count, expected.size);
    // Spot values so that the maps cannot agree on the wrong thing.
    assert.equal(actual.get('bin/tool').exec, true);
    assert.equal(actual.get('bin/blob.bin').exec, false);
    assert.equal(actual.get('agents/alpha/link').kind, 'symlink');
    assert.equal(actual.get('agents/alpha/dangling').sha256, sha256(Buffer.from('../../../../missing-target')));
    assert.ok(actual.has(Buffer.concat([Buffer.from('agents/alpha/'), NON_UTF8]).toString('latin1')));
    for (const excluded of ['agents/alpha/node_modules/lib/index.js', 'agents/alpha/.roboteam/state', '.roboteam/queue',
        'agents/beta/deep/.roboteam/x', 'private/secret', 'agents/alpha/empty-directory']) {
        assert.equal(actual.has(excluded), false, excluded);
    }
    assert.ok(actual.has('agents/beta/other.js'), 'no cone: everything else is included');
    // Raw names and modes survive in the store's own tree, and the store agrees on the tree id.
    const ls = storeGit('ls-tree', '-r', '-z', result.projectedTree);
    assert.equal(ls.toString('latin1').split('\0').filter(Boolean).length, expected.size);
    assert.ok(ls.includes(Buffer.concat([Buffer.from('\tagents/alpha/'), NON_UTF8])));
    assert.equal(storeGit('rev-parse', 'refs/ploinky/capture^{tree}').toString().trim(), result.projectedTree);
    assert.equal(result.tree, result.projectedTree);
    assert.deepEqual(result.flags, []);
    // The first line of defence: a second capture of the same bytes yields the same tree.
    assert.equal((await captureContent(entryOf(checkout), { store })).projectedTree, result.projectedTree);
});

linuxTest('ignore files, info/exclude and index bits never hide edits or executed modules', async t => {
    const { checkout, git, store, storeGit } = makeCheckout(t, { commit: false });
    fs.writeFileSync(`${checkout}/.gitignore`, 'agents/alpha/ignored-module.js\n');
    fs.appendFileSync(`${checkout}/.git/info/exclude`, 'agents/alpha/excluded-by-info.js\n');
    git('add', '--all');
    git('commit', '-qm', 'tracked');
    assert.equal(git('ls-files', 'agents/alpha/ignored-module.js').toString(), '', 'the module is ignored and untracked');
    fs.writeFileSync(`${checkout}/agents/alpha/excluded-by-info.js`, 'untracked and excluded\n');
    git('update-index', '--skip-worktree', 'agents/alpha/server.js');
    git('update-index', '--assume-unchanged', 'bin/tool');
    fs.writeFileSync(`${checkout}/agents/alpha/server.js`, 'server v2 edited\n');
    fs.writeFileSync(`${checkout}/bin/tool`, '#!/bin/sh\necho edited\n');
    fs.writeFileSync(`${checkout}/agents/alpha/ignored-module.js`, 'module.exports = "edited";\n');
    assert.equal(git('status', '--porcelain').toString().includes('server.js'), false, 'Git itself hides the edit');
    const result = await captureContent(entryOf(checkout), { store });
    const byPath = new Map(result.entries.map(entry => [entry.path.toString(), entry]));
    assert.equal(byPath.get('agents/alpha/server.js').oid, hashBlob('server v2 edited\n'));
    assert.equal(byPath.get('bin/tool').oid, hashBlob('#!/bin/sh\necho edited\n'));
    assert.equal(byPath.get('bin/tool').mode, '100755');
    assert.equal(byPath.get('agents/alpha/ignored-module.js').oid, hashBlob('module.exports = "edited";\n'));
    assert.equal(byPath.get('agents/alpha/excluded-by-info.js').oid, hashBlob('untracked and excluded\n'));
    assert.equal(storeGit('cat-file', 'blob', byPath.get('agents/alpha/server.js').oid).toString(), 'server v2 edited\n');
    assert.ok(byPath.has('.gitignore'), '.gitignore itself is content');
});

linuxTest('capture and private-store tree projection agree for every cone, exclude and agent-folder setting', async t => {
    const { base, checkout, git, store, commit } = makeCheckout(t);
    const bundle = path.join(base, 'fixture.bundle');
    git('bundle', 'create', bundle, 'HEAD');
    await store.importBundle(Readable.from([fs.readFileSync(bundle)]), commit);
    const compare = async options => {
        const fromStore = store.projectTree(commit, options);
        const hashOnly = await captureContent({ path: checkout, ...options }, { mode: 'hash-only' });
        const written = await captureContent({ path: checkout, ...options }, { store });
        assert.equal(fromStore.commit, commit);
        assert.equal(written.projectedTree, hashOnly.projectedTree);
        return { fromStore: fromStore.projectedTree, captured: hashOnly.projectedTree, hashOnly };
    };
    // Phase A: only paths that every setting excludes are edited, so every setting must agree.
    fs.writeFileSync(`${checkout}/.roboteam/queue`, 'edited but excluded\n');
    fs.writeFileSync(`${checkout}/agents/beta/deep/.roboteam/x`, 'edited but excluded\n');
    const cases = [
        {},
        { sparse: [] },
        { sparse: ['agents/alpha'] },
        { sparse: ['agents/alpha', 'bin'], excludes: ['private'] },
        { sparse: ['agents/beta/deep'] },
        { excludes: ['private', 'agents/shared.js'], agentFolders: ['agents/alpha'] },
        { sparse: ['agents/alpha'], excludes: ['agents/alpha/server.js'], agentFolders: ['agents/alpha'] }
    ];
    const trees = new Set();
    for (const options of cases) {
        const result = await compare(options);
        assert.equal(result.captured, result.fromStore, JSON.stringify(options));
        trees.add(result.fromStore);
    }
    assert.equal(trees.size, cases.length, 'the settings produce distinct projections');
    // Phase B: edit what only some settings hide (agent node_modules, a registry exclude) and add
    // a new file outside every cone. Settings that hide them agree; settings that do not, differ.
    fs.writeFileSync(`${checkout}/agents/alpha/node_modules/lib/index.js`, 'edited, hidden by the agent folder\n');
    fs.writeFileSync(`${checkout}/private/secret`, 'edited, hidden by the registry exclude\n');
    fs.mkdirSync(`${checkout}/zz-out`);
    fs.writeFileSync(`${checkout}/zz-out/new.txt`, 'outside every cone\n');
    const hiding = { excludes: ['private'], agentFolders: ['agents/alpha'] };
    for (const options of [{ sparse: ['agents/alpha'], ...hiding }, { sparse: [], ...hiding }, { sparse: ['bin'], ...hiding }]) {
        const result = await compare(options);
        assert.equal(result.captured, result.fromStore, JSON.stringify(options));
    }
    for (const options of [{}, { sparse: ['agents/alpha'] }, { sparse: ['agents/alpha'], excludes: ['private'] },
        { agentFolders: ['agents/alpha'] }]) {
        const result = await compare(options);
        assert.notEqual(result.captured, result.fromStore, `${JSON.stringify(options)} must see an edit that the other side cannot`);
    }
    const alpha = await compare({ sparse: ['agents/alpha'], ...hiding });
    const names = alpha.hashOnly.entries.map(entry => entry.path.toString('latin1'));
    assert.ok(names.includes('agents/shared.js') && names.includes('README.md') && names.includes('agents/alpha/server.js'));
    assert.ok(!names.some(name => name.startsWith('agents/beta/') || name.startsWith('bin/') || name.startsWith('zz-out/')), 'out of cone');
    assert.ok(!names.some(name => name.includes('node_modules') || name.includes('.roboteam') || name.startsWith('private/')));
});

linuxTest('refuses nested repositories, FIFOs and sockets that are projected and ignores those that are not', async t => {
    const { checkout, store, storeGit } = makeCheckout(t);
    const sparse = { sparse: ['agents/alpha'] };
    const first = await captureContent(entryOf(checkout, sparse), { store });
    // Not projected: no refusal, identical tree.
    fs.mkdirSync(`${checkout}/agents/beta/vendor/.git`, { recursive: true });
    execFileSync('mkfifo', [`${checkout}/agents/beta/fifo`]);
    execFileSync('mkfifo', [`${checkout}/agents/alpha/.roboteam/fifo`]);
    execFileSync('mkfifo', [`${checkout}/agents/alpha/node_modules/fifo`]);
    fs.mkdirSync(`${checkout}/private/.git`);
    assert.equal((await captureContent(entryOf(checkout, sparse), { store })).projectedTree, first.projectedTree);
    const ref = storeGit('rev-parse', 'refs/ploinky/capture').toString();
    // Projected: refused, and a refused capture publishes nothing.
    const refused = [
        ['agents/alpha/vendor/.git', () => fs.mkdirSync(`${checkout}/agents/alpha/vendor/.git`, { recursive: true }), /nested_repository/],
        ['agents/alpha/gitfile/.git', () => { fs.mkdirSync(`${checkout}/agents/alpha/gitfile`); fs.writeFileSync(`${checkout}/agents/alpha/gitfile/.git`, 'gitdir: x\n'); }, /nested_repository/],
        ['agents/alpha/pipe', () => execFileSync('mkfifo', [`${checkout}/agents/alpha/pipe`]), /unsupported_entry/]
    ];
    for (const [name, plant, pattern] of refused) {
        plant();
        await assert.rejects(captureContent(entryOf(checkout, sparse), { store }), pattern, name);
        await assert.rejects(captureContent(entryOf(checkout, sparse), { mode: 'hash-only' }), pattern, name);
        assert.equal(storeGit('rev-parse', 'refs/ploinky/capture').toString(), ref, `${name}: ref unchanged`);
        fs.rmSync(`${checkout}/agents/alpha/${name.split('/')[2]}`, { recursive: true, force: true });
    }
    const socketPath = `${checkout}/agents/alpha/sock`;
    const server = net.createServer();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
    try {
        await assert.rejects(captureContent(entryOf(checkout, sparse), { mode: 'hash-only' }), /unsupported_entry/);
    } finally { await new Promise(resolve => server.close(resolve)); }
    assert.equal((await captureContent(entryOf(checkout, sparse), { mode: 'hash-only' })).projectedTree, first.projectedTree);
});

linuxTest('a swap during the read gives capture_unstable, a one-off swap is retried, and a swapped symlink is never followed', async t => {
    const { base, checkout, store, storeGit } = makeCheckout(t);
    const sentinelFile = path.join(base, 'sentinel.txt');
    const sentinel = 'SENTINEL-SECRET-OUTSIDE-THE-CHECKOUT\n';
    fs.writeFileSync(sentinelFile, sentinel);
    const target = `${checkout}/agents/alpha/server.js`;
    const swapTarget = ['agents/alpha/server.js'];

    // Every attempt sees a different inode: three attempts, then capture_unstable.
    let swaps = 0;
    const always = { afterOpen: ({ path: rel }) => {
        if (rel.toString() !== swapTarget[0]) return;
        fs.writeFileSync(`${target}.next`, `swap ${++swaps}\n`);
        fs.renameSync(`${target}.next`, target);
    } };
    await assert.rejects(captureContent(entryOf(checkout), { store, hooks: always }),
        error => error.code === 'capture_unstable' && error.entryPath.toString() === swapTarget[0]);
    assert.equal(swaps, 3);
    fs.writeFileSync(target, 'server v1\n');

    // One swap only: the retry reads the new file and succeeds with its content.
    let once = 0;
    const retried = await captureContent(entryOf(checkout), { store, hooks: { afterRead: ({ path: rel }) => {
        if (rel.toString() === swapTarget[0] && once++ === 0) {
            fs.writeFileSync(`${target}.next`, 'swapped once\n');
            fs.renameSync(`${target}.next`, target);
        }
    } } });
    assert.equal(retried.entries.find(entry => entry.path.toString() === swapTarget[0]).oid, hashBlob('swapped once\n'));
    fs.writeFileSync(target, 'server v1\n');

    // The file becomes a symlink to a secret: captured as a symlink, the secret is never read.
    let linked = 0;
    const symlinked = await captureContent(entryOf(checkout), { store, hooks: { afterOpen: ({ path: rel }) => {
        if (rel.toString() === swapTarget[0] && linked++ === 0) { fs.rmSync(target); fs.symlinkSync(sentinelFile, target); }
    } } });
    const swapped = symlinked.entries.find(entry => entry.path.toString() === swapTarget[0]);
    assert.equal(swapped.mode, '120000');
    assert.equal(swapped.oid, hashBlob(sentinelFile));
    for (const entry of symlinked.entries) assert.notEqual(entry.oid, hashBlob(sentinel));
    assert.throws(() => storeGit('cat-file', '-e', hashBlob(sentinel)));
    fs.rmSync(target);
    fs.writeFileSync(target, 'server v1\n');

    // The file becomes a symlink between the type check and the open: O_NOFOLLOW and the identity
    // check refuse it before a byte is read, and the retry captures the symlink itself.
    let early = 0;
    const lateSwap = await captureContent(entryOf(checkout), { store, hooks: { beforeOpen: ({ path: rel, kind }) => {
        if (kind === 'file' && rel.toString() === swapTarget[0] && early++ === 0) { fs.rmSync(target); fs.symlinkSync(sentinelFile, target); }
    } } });
    assert.equal(early, 1, 'the swap fired once, before the open of the first attempt');
    assert.equal(lateSwap.entries.find(entry => entry.path.toString() === swapTarget[0]).mode, '120000');
    for (const entry of lateSwap.entries) assert.notEqual(entry.oid, hashBlob(sentinel));
    assert.throws(() => storeGit('cat-file', '-e', hashBlob(sentinel)));
    fs.rmSync(target);
    fs.writeFileSync(target, 'server v1\n');

    // A directory replaced by a symlink after its files were read is retried as a symlink.
    fs.mkdirSync(`${checkout}/agents/alpha/sub`);
    fs.writeFileSync(`${checkout}/agents/alpha/sub/inner.txt`, 'inner\n');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'inner.txt'), sentinel);
    let moved = 0;
    const dirSwap = await captureContent(entryOf(checkout), { store, hooks: { afterOpen: ({ path: rel }) => {
        if (rel.toString() === 'agents/alpha/sub/inner.txt' && moved++ === 0) {
            fs.renameSync(`${checkout}/agents/alpha/sub`, `${checkout}/agents/alpha/sub-moved`);
            fs.symlinkSync(outside, `${checkout}/agents/alpha/sub`);
        }
    } } });
    const names = dirSwap.entries.map(entry => entry.path.toString());
    assert.ok(names.includes('agents/alpha/sub'));
    assert.equal(dirSwap.entries.find(entry => entry.path.toString() === 'agents/alpha/sub').mode, '120000');
    assert.ok(!names.includes('agents/alpha/sub/inner.txt'));
    for (const entry of dirSwap.entries) assert.notEqual(entry.oid, hashBlob(sentinel));
    assert.throws(() => storeGit('cat-file', '-e', hashBlob(sentinel)));
    fs.rmSync(`${checkout}/agents/alpha/sub`);
    fs.rmSync(`${checkout}/agents/alpha/sub-moved`, { recursive: true });
});

linuxTest('a symlink replaced by a file before readlink is retried, then capture_unstable', async t => {
    const { checkout } = makeCheckout(t);
    const link = `${checkout}/agents/alpha/link`;
    const toFile = () => { fs.rmSync(link); fs.writeFileSync(link, 'now a file\n'); };
    const toLink = () => { fs.rmSync(link); fs.symlinkSync('server.js', link); };
    let once = 0;
    const retried = await captureContent(entryOf(checkout), { mode: 'hash-only', hooks: { beforeOpen: ({ path: rel, kind }) => {
        if (kind === 'symlink' && rel.toString() === 'agents/alpha/link' && once++ === 0) toFile();
    } } });
    const swapped = retried.entries.find(entry => entry.path.toString() === 'agents/alpha/link');
    assert.equal(swapped.mode, '100644');
    assert.equal(swapped.oid, hashBlob('now a file\n'));
    toLink();
    // The entry flips between symlink and file on every attempt: three attempts, then capture_unstable.
    let attempts = 0;
    await assert.rejects(captureContent(entryOf(checkout), { mode: 'hash-only', hooks: { beforeOpen: ({ path: rel, kind }) => {
        if (rel.toString() !== 'agents/alpha/link') return;
        attempts++;
        if (kind === 'symlink') toFile(); else toLink();
    } } }), error => error.code === 'capture_unstable' && error.entryPath.toString() === 'agents/alpha/link');
    assert.equal(attempts, 3);
});

linuxTest('a file swapped for a symlink to an unreadable target is refused by O_NOFOLLOW, not opened', async t => {
    const { base, checkout } = makeCheckout(t);
    const secret = path.join(base, 'unreadable');
    fs.writeFileSync(secret, 'SENTINEL-UNREADABLE\n');
    fs.chmodSync(secret, 0o000);
    t.after(() => { try { fs.chmodSync(secret, 0o600); } catch { /* the root was already removed */ } });
    const target = `${checkout}/agents/alpha/server.js`;
    let swaps = 0;
    const result = await captureContent(entryOf(checkout), { mode: 'hash-only', hooks: { beforeOpen: ({ path: rel, kind }) => {
        if (kind === 'file' && rel.toString() === 'agents/alpha/server.js' && swaps++ === 0) {
            fs.rmSync(target);
            fs.symlinkSync(secret, target);
        }
    } } });
    const entry = result.entries.find(item => item.path.toString() === 'agents/alpha/server.js');
    assert.equal(entry.mode, '120000');
    assert.equal(entry.oid, hashBlob(secret));
    assert.equal(swaps, 1);
});

linuxTest('a file replaced by a FIFO after the type check is never opened blocking', async t => {
    const { checkout } = makeCheckout(t);
    const target = `${checkout}/agents/alpha/server.js`;
    let planted = 0;
    await assert.rejects(captureContent(entryOf(checkout), { mode: 'hash-only', hooks: { beforeOpen: ({ path: rel }) => {
        if (rel.toString() === 'agents/alpha/server.js' && planted++ === 0) {
            fs.rmSync(target);
            execFileSync('mkfifo', [target]);
        }
    } } }), /unsupported_entry/);
}, { timeout: 20000 });

linuxTest('hash-only computes the same tree as write mode, writes no object and spawns no process', async t => {
    const { base, checkout, store, storeGit } = makeCheckout(t);
    const parentOfStore = path.dirname(store.directory);
    // A store that was never created is not created by hash-only.
    let spy = spySpawns();
    let hashOnly;
    try { hashOnly = await captureContent(entryOf(checkout), { mode: 'hash-only', store }); } finally { spy.restore(); }
    assert.deepEqual(spy.calls, []);
    assert.equal(fs.existsSync(store.directory), false);
    assert.equal(fs.existsSync(parentOfStore), false);
    // An existing store is left byte-for-byte alone.
    store.init();
    await captureContent(entryOf(checkout), { store });
    const before = listing(store.directory);
    spy = spySpawns();
    let again;
    try { again = await captureContent(entryOf(checkout, { sparse: [] }), { mode: 'hash-only', store, cache: createCaptureCache() }); }
    finally { spy.restore(); }
    assert.deepEqual(spy.calls, []);
    assert.deepEqual(listing(store.directory), before);
    assert.notEqual(again.projectedTree, hashOnly.projectedTree);
    // Control: write mode of the other projection adds objects and the same tree id is reproducible.
    const written = await captureContent(entryOf(checkout, { sparse: [] }), { store });
    assert.notDeepEqual(listing(store.directory), before);
    assert.equal(written.projectedTree, again.projectedTree);
    assert.equal(storeGit('cat-file', '-t', written.projectedTree).toString().trim(), 'tree');
    assert.ok(base);
});

linuxTest('write mode runs Git only on the private store, with the store\'s own configuration and environment', async t => {
    const { checkout, store } = makeCheckout(t);
    store.init();
    const spy = spySpawns();
    try { await captureContent(entryOf(checkout), { store }); } finally { spy.restore(); }
    assert.equal(spy.calls.length, 2);
    const [importCall, verifyCall] = spy.calls;
    assert.equal(importCall.name, 'spawn', 'fast-import streams through a spawned process');
    assert.equal(verifyCall.name, 'execFileSync', 'the tree check goes through store.run');
    const home = path.join(path.dirname(store.directory), 'home');
    for (const call of spy.calls) {
        const [program, argv, options] = call.args;
        assert.equal(program, 'git');
        assert.deepEqual(argv.slice(0, STORE_GIT_CONFIG.length), [...STORE_GIT_CONFIG]);
        assert.ok(argv.includes('protocol.file.allow=never'));
        assert.equal(argv[argv.indexOf('protocol.file.allow=never') - 1], '-c');
        assert.equal(argv[STORE_GIT_CONFIG.length], `--git-dir=${store.directory}`);
        assert.equal(options.cwd, path.dirname(store.directory));
        assert.deepEqual(options.env, storeGitEnvironment(home));
        assert.equal(JSON.stringify(call.args).includes(checkout), false, 'the checkout path never reaches Git');
    }
    assert.ok(importCall.args[1].includes('fast-import') && importCall.args[1].includes('--done'));
    assert.ok(verifyCall.args[1].includes('rev-parse'));
});

linuxTest('write mode streams through store.spawn exactly once and reports a stale store lock by name', async t => {
    const { checkout, store } = makeCheckout(t);
    store.init();
    const calls = [];
    const counted = { ...store, spawn: (...args) => { calls.push(args); return store.spawn(...args); } };
    await captureContent(entryOf(checkout), { store: counted });
    assert.equal(calls.length, 1, 'fast-import goes through the store\'s verified spawn');
    assert.deepEqual(calls[0][0], ['fast-import', '--quiet', '--force', '--done', '--date-format=raw']);
    fs.writeFileSync(path.join(store.directory, 'packed-refs.lock'), '');
    const spy = spySpawns();
    try {
        await assert.rejects(captureContent(entryOf(checkout), { store: counted }),
            error => error.code === 'capture_store_failed' && error.reason === 'private_store_stale_lock'
                && error.file === 'packed-refs.lock');
    } finally { spy.restore(); }
    assert.deepEqual(spy.calls, []);
    assert.ok(fs.existsSync(path.join(store.directory, 'packed-refs.lock')), 'the lock is left for the operator');
});

linuxTest('a refused or tampered private store stops the capture before Git runs', async t => {
    const { checkout, store } = makeCheckout(t);
    store.init();
    fs.mkdirSync(path.join(store.directory, 'hooks'));
    const spy = spySpawns();
    try { await assert.rejects(captureContent(entryOf(checkout), { store }), /capture_store_failed/); } finally { spy.restore(); }
    assert.deepEqual(spy.calls, []);
});

linuxTest('a truncated fast-import stream moves no ref, even when cut between two file lines', async t => {
    const { checkout, store, storeGit } = makeCheckout(t);
    const first = await captureContent(entryOf(checkout), { store });
    const ref = storeGit('rev-parse', 'refs/ploinky/capture').toString();
    const cut = text => {
        const lines = text.toString('latin1').split('\n');
        const firstFile = lines.findIndex(line => line.startsWith('M '));
        assert.ok(firstFile > 0 && lines.filter(line => line.startsWith('M ')).length > 3);
        return Buffer.from(`${lines.slice(0, firstFile + 2).join('\n')}\n`, 'latin1');
    };
    await assert.rejects(captureContent(entryOf(checkout, { sparse: ['agents/alpha'] }), { store, hooks: { tailStream: cut } }),
        /capture_store_failed/);
    assert.equal(storeGit('rev-parse', 'refs/ploinky/capture').toString(), ref, 'the ref still names the earlier tree');
    assert.equal(storeGit('rev-parse', 'refs/ploinky/capture^{tree}').toString().trim(), first.projectedTree);
    // The store is still usable and the stream with its final `done` is accepted.
    const again = await captureContent(entryOf(checkout, { sparse: ['agents/alpha'] }), { store });
    assert.equal(storeGit('rev-parse', 'refs/ploinky/capture^{tree}').toString().trim(), again.projectedTree);
});

linuxTest('the stat cache is trusted only outside the two-second ctime window and never across stores or modes', async t => {
    const { base, checkout, store, storeGit } = makeCheckout(t);
    const regular = [...independentWalk(checkout).values()].filter(item => item.kind === 'file').length;
    const cache = createCaptureCache();
    // Every fixture file was written before this point. `now` is no later than the oldest ctime, so
    // each file is within the two-second window; `later` is far beyond it.
    const probe = await captureContent(entryOf(checkout), { mode: 'hash-only', cache: createCaptureCache() });
    const now = probe.entries.map(entry => BigInt(entry.ctimeNs)).reduce((a, b) => (a < b ? a : b));
    const later = () => BigInt(Date.now()) * 1_000_000n + 60_000_000_000n;

    // Inside the two-second window a read is neither trusted nor remembered: a rewrite of the
    // same size in the same timestamp tick would keep the key and hide behind a stale id.
    const fresh = await captureContent(entryOf(checkout), { mode: 'hash-only', cache, clockNs: () => now });
    assert.equal(fresh.stats.hashed, regular);
    assert.equal(fresh.stats.cacheHits, 0);
    assert.equal(cache.size, 0);
    const recent = await captureContent(entryOf(checkout), { mode: 'hash-only', cache, clockNs: () => now });
    assert.equal(recent.stats.cacheHits, 0);
    assert.equal(recent.stats.hashed, regular);
    assert.equal(cache.size, 0);

    // Outside the window: the first capture hashes and remembers, the next one hits.
    const settled = await captureContent(entryOf(checkout), { mode: 'hash-only', cache, clockNs: later });
    assert.equal(settled.stats.cacheHits, 0);
    assert.equal(settled.stats.hashed, regular);
    assert.equal(cache.size, regular);
    const quiet = await captureContent(entryOf(checkout), { mode: 'hash-only', cache, clockNs: later });
    assert.equal(quiet.stats.cacheHits, regular);
    assert.equal(quiet.stats.hashed, 0);
    assert.equal(quiet.projectedTree, fresh.projectedTree);

    // Proof that hits are really used and the window really rehashes: poison every cached id.
    const real = new Map(cache);
    for (const key of cache.keys()) cache.set(key, { oid: 'f'.repeat(40), store: null });
    const poisoned = await captureContent(entryOf(checkout), { mode: 'hash-only', cache, clockNs: later });
    assert.notEqual(poisoned.projectedTree, fresh.projectedTree);
    const healed = await captureContent(entryOf(checkout), { mode: 'hash-only', cache, clockNs: () => now });
    assert.equal(healed.projectedTree, fresh.projectedTree);
    for (const [key, value] of real) cache.set(key, value);

    // An edit changes the stat key even when size is kept, so the cache cannot hide it.
    fs.writeFileSync(`${checkout}/agents/alpha/server.js`, 'server v2\n');
    const edited = await captureContent(entryOf(checkout), { mode: 'hash-only', cache, clockNs: later });
    assert.equal(edited.entries.find(entry => entry.path.toString() === 'agents/alpha/server.js').oid, hashBlob('server v2\n'));
    fs.writeFileSync(`${checkout}/agents/alpha/server.js`, 'server v1\n');

    // A hash-only hit has no object in the store: write mode must read the file again.
    const written = await captureContent(entryOf(checkout), { store, cache, clockNs: later });
    assert.equal(written.stats.cacheHits, 0);
    assert.equal(written.stats.hashed, regular);
    for (const entry of written.entries) assert.doesNotThrow(() => storeGit('cat-file', '-e', entry.oid), entry.path.toString());
    // Now the objects are stored: a hit is usable and the tree is still written and verified.
    const reused = await captureContent(entryOf(checkout), { store, cache, clockNs: later });
    assert.equal(reused.stats.cacheHits, regular);
    assert.equal(reused.stats.hashed, 0);
    assert.equal(reused.projectedTree, written.projectedTree);
    assert.equal(storeGit('rev-parse', 'refs/ploinky/capture^{tree}').toString().trim(), reused.projectedTree);
    // A different store does not inherit the trust.
    const other = createPrivateStore('other', { workspaceRoot: base });
    const foreign = await captureContent(entryOf(checkout), { store: other, cache, clockNs: later });
    assert.equal(foreign.stats.cacheHits, 0);
});

linuxTest('captures only the requested paths and reports multiply linked files', async t => {
    const { checkout } = makeCheckout(t);
    fs.linkSync(`${checkout}/bin/tool`, `${checkout}/bin/tool-link`);
    const full = await captureContent(entryOf(checkout), { mode: 'hash-only' });
    assert.deepEqual(full.flags.map(flag => [flag.path.toString(), flag.flag, flag.nlink]).sort(),
        [['bin/tool', 'nlink', 2], ['bin/tool-link', 'nlink', 2]]);
    const names = result => result.entries.map(entry => entry.path.toString('latin1'));
    const subset = await captureContent(entryOf(checkout), { mode: 'hash-only', paths: [
        'agents/alpha/server.js', 'bin', 'agents/alpha/.roboteam/state', 'absent/file', 'agents/alpha/node_modules/lib/index.js'] });
    assert.deepEqual(names(subset).sort(), ['agents/alpha/server.js', 'bin/blob.bin', 'bin/tool', 'bin/tool-link']);
    const expected = full.entries.filter(entry => names(subset).includes(entry.path.toString('latin1')));
    assert.deepEqual(subset.entries.map(entry => [entry.path.toString(), entry.oid, entry.mode]),
        expected.map(entry => [entry.path.toString(), entry.oid, entry.mode]));
    assert.equal(subset.projectedTree, computeTreeOid(expected));
    assert.equal(subset.count, 4);
    assert.equal((await captureContent(entryOf(checkout), { mode: 'hash-only', paths: [] })).count, 0);
    await assert.rejects(captureContent(entryOf(checkout), { mode: 'hash-only', paths: ['a/../b'] }), /invalid_projection_path/);
});

linuxTest('rejects oversized files, runaway depth, a symlinked root and bad options', async t => {
    const { base, checkout } = makeCheckout(t);
    await assert.rejects(captureContent(entryOf(checkout), { mode: 'hash-only', maxFileBytes: 1000 }), /file_too_large/);
    await assert.rejects(captureContent(entryOf(checkout), { mode: 'sideways' }), /invalid_capture_mode/);
    await assert.rejects(captureContent({ path: 'relative' }, { mode: 'hash-only' }), /invalid_capture_entry/);
    await assert.rejects(captureContent(entryOf(checkout), { ref: 'refs/heads/main', store: createPrivateStore('x', { workspaceRoot: base }) }), /invalid_capture_ref/);
    await assert.rejects(captureContent(entryOf(checkout), { store: {} }), /invalid_capture_store/);
    const link = path.join(base, 'link-to-checkout');
    fs.symlinkSync(checkout, link);
    await assert.rejects(captureContent({ path: link }, { mode: 'hash-only' }), error => ['ELOOP', 'ENOTDIR'].includes(error.code));
    const deep = path.join(base, 'deep');
    fs.mkdirSync(deep);
    let current = deep;
    for (let i = 0; i < 260; i++) { current = path.join(current, 'd'); fs.mkdirSync(current); }
    fs.writeFileSync(path.join(current, 'leaf'), 'x');
    await assert.rejects(captureContent({ path: deep }, { mode: 'hash-only' }), /capture_too_deep/);
});
