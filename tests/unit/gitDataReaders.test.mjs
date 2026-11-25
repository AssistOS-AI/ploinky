import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    parseHead, parseIndex, parseOriginConfig, parsePackedRefs, readCheckoutHead, readCheckoutMetadata
} from '../../cli/utils/editableRepos/gitData.mjs';

const isLinux = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
const gitDataSource = fileURLToPath(new URL('../../cli/utils/editableRepos/gitData.mjs', import.meta.url));

function linuxTest(name, body) {
    test(name, async t => {
        if (!isLinux) { t.skip('requires Linux /proc/self/fd'); return; }
        await body(t);
    });
}

function fixture(t, { commit = false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-data-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { env, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    if (commit) {
        fs.writeFileSync(path.join(root, 'file'), 'content');
        git('add', 'file');
        git('commit', '-qm', 'fixture');
    }
    return { root, git, gitDir: path.join(root, '.git') };
}

function reseal(content) {
    return Buffer.concat([content, createHash('sha1').update(content).digest()]);
}

function extension(index, signature) {
    const header = Buffer.alloc(8);
    header.write(signature);
    return reseal(Buffer.concat([index.subarray(0, -20), header]));
}

// Replaces the first entry's mode and re-seals the checksum (entry 0 starts at byte 12).
function withFirstMode(index, mode) {
    const copy = Buffer.from(index);
    copy.writeUInt32BE(mode, 12 + 24);
    return reseal(copy.subarray(0, -20));
}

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
    return {
        calls,
        restore() {
            Object.assign(childProcess, originals);
            syncBuiltinESMExports();
        }
    };
}

test('parses symbolic and detached HEAD and packed refs without Git', () => {
    const oid = 'a'.repeat(40);
    assert.deepEqual(parseHead(Buffer.from('ref: refs/heads/main\n')), { symbolicRef: 'refs/heads/main', commit: null });
    assert.deepEqual(parseHead(Buffer.from(`${oid}\n`)), { symbolicRef: null, commit: oid });
    assert.equal(parsePackedRefs(Buffer.from(`# pack-refs\n${oid} refs/heads/main\n`)).get('refs/heads/main'), oid);
    for (const head of ['ref: refs/heads/../bad\n', 'ref: refs/tags/v1\n', 'bad', 'ref: refs/heads/.invalid\n',
        'ref: refs/heads/a.lock\n', `${oid}\nextra\n`, 'ref: refs/heads/a b\n']) {
        assert.throws(() => parseHead(Buffer.from(head)), /metadata-uninspectable/, head);
    }
    assert.throws(() => parsePackedRefs(`${oid} refs/heads/a\n${oid} refs/heads/a\n`), /metadata-uninspectable/);
    assert.throws(() => parsePackedRefs(`${oid} refs/heads/a`), /metadata-uninspectable/);
});

test('reads a simple origin and refuses includes, extensions and ambiguous config', () => {
    const config = '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nurl = https://github.com/a/b.git\n';
    assert.equal(parseOriginConfig(Buffer.from(config)), 'https://github.com/a/b.git');
    assert.equal(parseOriginConfig(Buffer.from('[core]\nbare = false\n')), null);
    for (const suffix of ['[include]\npath = other\n', '[includeIf "gitdir:/x"]\npath = other\n',
        '[extensions]\nrefStorage = reftable\n', '[extensions]\nobjectFormat = sha256\n',
        '[remote "origin"]\nurl = https://github.com/a/c.git\n', '[remote.origin]\nurl = x\n',
        '[remote "origin"]\nurl = "quoted"\n']) {
        assert.throws(() => parseOriginConfig(Buffer.from(config + suffix)), /metadata-uninspectable/, suffix);
    }
    assert.throws(() => parseOriginConfig(Buffer.from(config.replace('= 0', '= 1'))), /metadata-uninspectable/);
    assert.throws(() => parseOriginConfig(Buffer.from([0xff, 0xfe])), /metadata-uninspectable/);
});

test('reads Git-generated v2 and v3 index entries, preserving raw names, skip-worktree and extended flags', t => {
    const { root, git } = fixture(t);
    fs.writeFileSync(path.join(root, 'x.bin'), 'bytes');
    fs.writeFileSync(path.join(root, 'sparse'), 'content');
    fs.writeFileSync(path.join(root, 'planned'), 'later');
    git('add', 'x.bin', 'sparse');
    let index = fs.readFileSync(path.join(root, '.git/index'));
    let parsed = parseIndex(index);
    assert.equal(parsed.version, 2);
    assert.equal(parsed.checksum, index.subarray(-20).toString('hex'));
    assert.deepEqual(parsed.entries.map(entry => entry.name.toString()), ['sparse', 'x.bin']);
    assert.ok(parsed.entries.every(entry => entry.extendedFlags === 0 && !entry.skipWorktree && !entry.intentToAdd));
    // Raw non-UTF-8 name through a re-sealed copy (macOS cannot create such a file; the
    // Linux test below uses real file names).
    const synthetic = Buffer.from(index);
    synthetic[synthetic.indexOf(Buffer.from('x.bin'))] = 0xff;
    const patched = parseIndex(reseal(synthetic.subarray(0, -20)));
    assert.ok(patched.entries.some(entry => entry.name.equals(Buffer.from([0xff, 46, 98, 105, 110]))));
    git('update-index', '--skip-worktree', 'sparse');
    git('add', '-N', 'planned');
    index = fs.readFileSync(path.join(root, '.git/index'));
    parsed = parseIndex(index);
    assert.equal(parsed.version, 3);
    const byName = Object.fromEntries(parsed.entries.map(entry => [entry.name.toString(), entry]));
    assert.equal(byName.sparse.skipWorktree, true);
    assert.equal(byName.sparse.extendedFlags, 0x4000);
    assert.equal(byName.planned.intentToAdd, true);
    assert.equal(byName.planned.skipWorktree, false);
    assert.equal(byName['x.bin'].extendedFlags, 0);
    assert.equal(byName['x.bin'].oid, git('rev-parse', ':x.bin').toString().trim());
    assert.equal(byName['x.bin'].mode, 0o100644);
    index[20] ^= 1;
    assert.throws(() => parseIndex(index), /metadata-uninspectable/);
});

test('refuses link and sdir index extensions, other required extensions and malformed indexes', t => {
    const { root, git } = fixture(t);
    fs.writeFileSync(path.join(root, 'a'), 'a');
    fs.writeFileSync(path.join(root, 'b'), 'b');
    git('add', 'a', 'b');
    const index = fs.readFileSync(path.join(root, '.git/index'));
    assert.equal(parseIndex(index).entries.length, 2);
    // Optional (upper-case) extensions are skipped; link, sdir and any lower-case one are refused.
    assert.equal(parseIndex(extension(index, 'TREE')).entries.length, 2);
    for (const name of ['link', 'sdir', 'zzzz']) {
        assert.throws(() => parseIndex(extension(index, name)), /metadata-uninspectable/, name);
    }
    const version4 = Buffer.from(index);
    version4.writeUInt32BE(4, 4);
    assert.throws(() => parseIndex(reseal(version4.subarray(0, -20))), /metadata-uninspectable/);
    const unordered = Buffer.from(index);
    unordered[12 + 62] = 0x63;
    assert.throws(() => parseIndex(reseal(unordered.subarray(0, -20))), /metadata-uninspectable/);
    assert.throws(() => parseIndex(withFirstMode(index, 0o040000)), /metadata-uninspectable/);
    assert.throws(() => parseIndex(index.subarray(0, 40)), /metadata-uninspectable/);
    assert.throws(() => parseIndex(Buffer.concat([Buffer.from('DIRX'), index.subarray(4)])), /metadata-uninspectable/);
    // A real split index (`link` extension) written by Git.
    git('update-index', '--split-index');
    assert.throws(() => parseIndex(fs.readFileSync(path.join(root, '.git/index'))), /metadata-uninspectable/);
});

test('refuses the sparse-index (sdir) layout written by Git when this Git can write one', t => {
    const { root, git } = fixture(t, { commit: true });
    fs.mkdirSync(path.join(root, 'in'));
    fs.mkdirSync(path.join(root, 'out'));
    fs.writeFileSync(path.join(root, 'in/f'), 'f');
    fs.writeFileSync(path.join(root, 'out/g'), 'g');
    git('add', '--all');
    git('commit', '-qm', 'dirs');
    try { git('sparse-checkout', 'set', '--cone', '--sparse-index', 'in'); }
    catch { t.diagnostic('git cannot write a sparse index here; the synthetic sdir case above covers it'); return; }
    const index = fs.readFileSync(path.join(root, '.git/index'));
    if (!index.includes(Buffer.from('sdir'))) { t.diagnostic('git wrote no sdir extension'); return; }
    assert.throws(() => parseIndex(index), /metadata-uninspectable/);
});

linuxTest('reads HEAD, loose refs, packed refs, origin and the index from a real checkout without spawning Git', t => {
    const { root, git, gitDir } = fixture(t, { commit: true });
    git('remote', 'add', 'origin', 'https://github.com/example/repo.git');
    git('update-index', '--skip-worktree', 'file');
    const commit = git('rev-parse', 'HEAD').toString().trim();
    const spy = spySpawns();
    let loose;
    let head;
    try {
        loose = readCheckoutMetadata(root);
        head = readCheckoutHead(root);
    } finally { spy.restore(); }
    assert.deepEqual(spy.calls, [], 'readers must not spawn any process');
    assert.deepEqual({ symbolicRef: loose.symbolicRef, commit: loose.commit, origin: loose.origin },
        { symbolicRef: 'refs/heads/main', commit, origin: 'https://github.com/example/repo.git' });
    assert.deepEqual(head, { symbolicRef: 'refs/heads/main', commit: null });
    assert.equal(loose.index.entries[0].skipWorktree, true);
    assert.equal(loose.index.version, 3);
    // Negative control: the spy does see a Git process.
    const control = spySpawns();
    try { git('--version'); } finally { control.restore(); }
    assert.ok(control.calls.length >= 1);

    git('pack-refs', '--all');
    assert.equal(fs.existsSync(path.join(gitDir, 'refs/heads/main')), false);
    assert.equal(readCheckoutMetadata(root).commit, commit);

    git('checkout', '-q', '--detach');
    const detached = readCheckoutMetadata(root);
    assert.deepEqual({ symbolicRef: detached.symbolicRef, commit: detached.commit }, { symbolicRef: null, commit });
    assert.deepEqual(readCheckoutHead(root), { symbolicRef: null, commit });
});

linuxTest('keeps real non-UTF-8 file names as raw bytes', t => {
    const { root, git } = fixture(t);
    const name = Buffer.from([0x61, 0xff, 0xfe, 0x2e, 0x62, 0x69, 0x6e]);
    fs.writeFileSync(Buffer.concat([Buffer.from(`${root}/`), name]), 'raw');
    git('add', '--all');
    const entries = readCheckoutMetadata(root).index.entries;
    assert.equal(entries.length, 1);
    assert.ok(entries[0].name.equals(name));
});

linuxTest('every unsupported repository layout is metadata-uninspectable after a readable control', t => {
    const plants = {
        commondir: gitDir => fs.writeFileSync(path.join(gitDir, 'commondir'), '../other\n'),
        alternates: gitDir => {
            fs.mkdirSync(path.join(gitDir, 'objects/info'), { recursive: true });
            fs.writeFileSync(path.join(gitDir, 'objects/info/alternates'), '/somewhere/else/objects\n');
        },
        'reftable config': gitDir => fs.appendFileSync(path.join(gitDir, 'config'), '[extensions]\n\trefStorage = reftable\n'),
        'reftable directory': gitDir => {
            fs.mkdirSync(path.join(gitDir, 'reftable'));
            fs.writeFileSync(path.join(gitDir, 'reftable/tables.list'), '');
        },
        'reftable file': gitDir => fs.writeFileSync(path.join(gitDir, 'reftable'), ''),
        'object format': gitDir => fs.appendFileSync(path.join(gitDir, 'config'), '[extensions]\n\tobjectFormat = sha256\n'),
        'include config': gitDir => fs.appendFileSync(path.join(gitDir, 'config'), '[include]\n\tpath = /etc/evil\n'),
        'split index': (gitDir, git) => git('update-index', '--split-index'),
        'sdir extension': gitDir => {
            const file = path.join(gitDir, 'index');
            fs.writeFileSync(file, extension(fs.readFileSync(file), 'sdir'));
        },
        'link extension': gitDir => {
            const file = path.join(gitDir, 'index');
            fs.writeFileSync(file, extension(fs.readFileSync(file), 'link'));
        },
        'HEAD to non-branch': gitDir => fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/tags/v1\n'),
        'symbolic loose ref': gitDir => fs.writeFileSync(path.join(gitDir, 'refs/heads/main'), 'ref: refs/heads/other\n'),
        'missing index': gitDir => fs.rmSync(path.join(gitDir, 'index'))
    };
    for (const [name, plant] of Object.entries(plants)) {
        const { root, git, gitDir } = fixture(t, { commit: true });
        assert.equal(readCheckoutMetadata(root).symbolicRef, 'refs/heads/main', `${name}: control`);
        plant(gitDir, git);
        assert.throws(() => readCheckoutMetadata(root), /metadata-uninspectable/, name);
    }
    // A reftable repository written by Git itself, when this Git can create one.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-data-reftable-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    try { execFileSync('git', ['init', '-q', '--ref-format=reftable', root], { stdio: 'pipe', env: { PATH: process.env.PATH, HOME: root } }); }
    catch { t.diagnostic('this git has no --ref-format=reftable; the planted reftable cases above cover it'); return; }
    assert.throws(() => readCheckoutMetadata(root), /metadata-uninspectable/);
});

linuxTest('never follows a symlinked .git, HEAD or metadata directory', t => {
    const outside = fixture(t, { commit: true });
    for (const plant of ['.git', 'HEAD', 'refs']) {
        const { root, gitDir } = fixture(t, { commit: true });
        if (plant === '.git') {
            fs.renameSync(gitDir, path.join(root, 'real-git'));
            fs.symlinkSync('real-git', gitDir);
        } else if (plant === 'HEAD') {
            fs.rmSync(path.join(gitDir, 'HEAD'));
            fs.symlinkSync(path.join(outside.gitDir, 'HEAD'), path.join(gitDir, 'HEAD'));
        } else {
            fs.renameSync(path.join(gitDir, 'refs'), path.join(root, 'moved-refs'));
            fs.symlinkSync(path.join(root, 'moved-refs'), path.join(gitDir, 'refs'));
        }
        assert.throws(() => readCheckoutMetadata(root), /metadata-uninspectable/, plant);
    }
    const gitfile = fixture(t, { commit: true });
    fs.renameSync(gitfile.gitDir, path.join(gitfile.root, 'real-git'));
    fs.writeFileSync(gitfile.gitDir, 'gitdir: real-git\n');
    assert.throws(() => readCheckoutMetadata(gitfile.root), /metadata-uninspectable/);
    assert.throws(() => readCheckoutHead(gitfile.root), /metadata-uninspectable/);
});

// The readers run synchronously, so a blocked open cannot be timed out from inside the test:
// each probe runs in a child process with a hard timeout.
linuxTest('a FIFO planted in place of any metadata file is refused at once, never opened blocking', t => {
    const script = `import { readCheckoutMetadata, readCheckoutHead } from ${JSON.stringify(pathToFileURL(gitDataSource).href)};
        const outcome = [];
        for (const read of [readCheckoutMetadata, readCheckoutHead]) {
            try { read(process.env.GIT_DATA_ROOT); outcome.push('read'); } catch (error) { outcome.push(error.code); }
        }
        console.log(outcome.join());`;
    const probe = root => {
        const result = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            env: { PATH: process.env.PATH, GIT_DATA_ROOT: root }, timeout: 15000, encoding: 'utf8' });
        assert.equal(result.error, undefined, `the reader must return (killed after the timeout: ${result.error?.code})`);
        return result.stdout.trim();
    };
    const fifo = file => { fs.rmSync(file, { force: true }); execFileSync('mkfifo', [file]); };
    const plants = {
        HEAD: gitDir => fifo(path.join(gitDir, 'HEAD')),
        commondir: gitDir => fifo(path.join(gitDir, 'commondir')),
        config: gitDir => fifo(path.join(gitDir, 'config')),
        index: gitDir => fifo(path.join(gitDir, 'index')),
        alternates: gitDir => fifo(path.join(gitDir, 'objects/info/alternates')),
        'loose ref': gitDir => fifo(path.join(gitDir, 'refs/heads/main')),
        'packed-refs': (gitDir, git) => { git('pack-refs', '--all'); fifo(path.join(gitDir, 'packed-refs')); },
        reftable: gitDir => fifo(path.join(gitDir, 'reftable'))
    };
    for (const [name, plant] of Object.entries(plants)) {
        const { root, git, gitDir } = fixture(t, { commit: true });
        assert.equal(probe(root), 'read,read', `${name}: control before the plant`);
        plant(gitDir, git);
        // readCheckoutHead reads only HEAD.
        assert.equal(probe(root), `metadata-uninspectable,${name === 'HEAD' ? 'metadata-uninspectable' : 'read'}`, name);
    }
});

test('the readers fail closed without Linux fd-relative paths and read real checkouts with them', t => {
    const { root } = fixture(t, { commit: true });
    if (isLinux) {
        assert.equal(readCheckoutMetadata(root).symbolicRef, 'refs/heads/main');
        assert.equal(readCheckoutHead(root).symbolicRef, 'refs/heads/main');
        return;
    }
    assert.throws(() => readCheckoutMetadata(root), /metadata-uninspectable/);
    assert.throws(() => readCheckoutHead(root), /metadata-uninspectable/);
});

test('the parsers and readers spawn no process and the module imports no process API', t => {
    const source = fs.readFileSync(gitDataSource, 'utf8');
    assert.doesNotMatch(source, /child_process|\b(?:spawn|fork|execFile|execSync|execFileSync)\b/u);
    const { root, git } = fixture(t, { commit: true });
    const config = fs.readFileSync(path.join(root, '.git/config'));
    const index = fs.readFileSync(path.join(root, '.git/index'));
    const head = fs.readFileSync(path.join(root, '.git/HEAD'));
    const spy = spySpawns();
    try {
        parseHead(head);
        parseOriginConfig(config);
        parseIndex(index);
        parsePackedRefs(Buffer.from(`${'a'.repeat(40)} refs/heads/x\n`));
        if (isLinux) { readCheckoutMetadata(root); readCheckoutHead(root); }
        else assert.throws(() => readCheckoutMetadata(root), /metadata-uninspectable/);
    } finally { spy.restore(); }
    assert.deepEqual(spy.calls, []);
    const control = spySpawns();
    try { git('--version'); } finally { control.restore(); }
    assert.ok(control.calls.length >= 1, 'the spy records a Git process');
});
