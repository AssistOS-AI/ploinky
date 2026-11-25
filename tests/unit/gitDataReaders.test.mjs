import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseHead, parseIndex, parseOriginConfig, parsePackedRefs, readCheckoutMetadata } from '../../cli/utils/editableRepos/gitData.mjs';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-data-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { env, stdio: 'pipe' });
    git('init', '-q');
    return { root, git };
}

function extension(index, signature) {
    const header = Buffer.alloc(8);
    header.write(signature);
    const content = Buffer.concat([index.subarray(0, -20), header]);
    return Buffer.concat([content, createHash('sha1').update(content).digest()]);
}

test('parses symbolic and detached HEAD and packed refs without Git', () => {
    const oid = 'a'.repeat(40);
    assert.deepEqual(parseHead(Buffer.from('ref: refs/heads/main\n')), { symbolicRef: 'refs/heads/main', commit: null });
    assert.deepEqual(parseHead(Buffer.from(`${oid}\n`)), { symbolicRef: null, commit: oid });
    assert.equal(parsePackedRefs(Buffer.from(`# pack-refs\n${oid} refs/heads/main\n`)).get('refs/heads/main'), oid);
    for (const head of ['ref: refs/heads/../bad\n', 'ref: refs/tags/v1\n', 'bad']) {
        assert.throws(() => parseHead(head), /metadata-uninspectable/);
    }
    assert.throws(() => parsePackedRefs(`${oid} refs/heads/a\n${oid} refs/heads/a\n`), /metadata-uninspectable/);
});

test('reads a simple origin and refuses includes, extensions and ambiguous config', () => {
    const config = '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nurl = https://github.com/a/b.git\n';
    assert.equal(parseOriginConfig(Buffer.from(config)), 'https://github.com/a/b.git');
    for (const suffix of ['[include]\npath = other\n', '[extensions]\nrefStorage = reftable\n',
        '[remote "origin"]\nurl = https://github.com/a/c.git\n']) {
        assert.throws(() => parseOriginConfig(Buffer.from(config + suffix)), /metadata-uninspectable/);
    }
});

test('reads Git-generated v2 and v3 index entries, preserving raw names and skip-worktree', t => {
    const { root, git } = fixture(t);
    fs.writeFileSync(path.join(root, 'x.bin'), 'bytes');
    fs.writeFileSync(path.join(root, 'sparse'), 'content');
    git('add', '--all');
    let index = fs.readFileSync(path.join(root, '.git/index'));
    let parsed = parseIndex(index);
    assert.equal(parsed.version, 2);
    const synthetic = Buffer.from(index);
    const position = synthetic.indexOf(Buffer.from('x.bin'));
    assert.ok(position > 0);
    synthetic[position] = 0xff;
    createHash('sha1').update(synthetic.subarray(0, -20)).digest().copy(synthetic, synthetic.length - 20);
    assert.ok(parseIndex(synthetic).entries.some(entry => entry.name.equals(Buffer.from([0xff, 46, 98, 105, 110]))));
    git('update-index', '--skip-worktree', 'sparse');
    index = fs.readFileSync(path.join(root, '.git/index'));
    parsed = parseIndex(index);
    assert.equal(parsed.version, 3);
    assert.equal(parsed.entries.find(entry => entry.name.toString() === 'sparse').skipWorktree, true);
    for (const name of ['link', 'sdir']) assert.throws(() => parseIndex(extension(index, name)), /metadata-uninspectable/);
    index[20] ^= 1;
    assert.throws(() => parseIndex(index), /metadata-uninspectable/);
});

test('checkout metadata reader fails closed without Linux fd-relative paths', t => {
    const { root, git } = fixture(t);
    fs.writeFileSync(path.join(root, 'file'), 'content');
    git('add', 'file');
    if (process.platform !== 'linux') assert.throws(() => readCheckoutMetadata(root), /metadata-uninspectable/);
    else assert.equal(readCheckoutMetadata(root).index.entries[0].name.toString(), 'file');
});
