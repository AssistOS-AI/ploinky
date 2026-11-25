import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { createPrivateStore } from '../../cli/utils/editableRepos/privateStore.mjs';

test('imports only a bundle with the expected single commit tip', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-store-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'fixture');
    fs.mkdirSync(source);
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    const git = (...args) => execFileSync('git', ['-C', source, ...args], { env, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(source, 'file'), 'fixture');
    fs.mkdirSync(path.join(source, 'agents', 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(source, 'agents', 'beta'), { recursive: true });
    fs.mkdirSync(path.join(source, 'agents', 'alpha', '.roboteam'));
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
    const data = fs.readFileSync(bundle);
    const store = createPrivateStore('fixture', { workspaceRoot: root });
    await assert.rejects(store.importBundle(Readable.from([data]), '0'.repeat(40)), /bundle_tip_mismatch/);
    git('branch', 'second');
    const multipleBundle = path.join(root, 'multiple.bundle');
    git('bundle', 'create', multipleBundle, 'HEAD', 'second');
    await assert.rejects(store.importBundle(Readable.from([fs.readFileSync(multipleBundle)]), oid), /bundle_tip_mismatch/);
    assert.deepEqual(await store.importBundle(Readable.from([data]), oid), { commit: oid });
    const projected = store.projectTree(oid, { sparse: ['agents/alpha'] });
    assert.equal(projected.commit, oid);
    const listing = execFileSync('git', [`--git-dir=${store.directory}`, 'ls-tree', '-r', '--name-only', projected.projectedTree], { env }).toString();
    assert.deepEqual(listing.trim().split('\n').sort(), ['agents/alpha/included', 'agents/alpha/link', 'file']);
    const details = execFileSync('git', [`--git-dir=${store.directory}`, 'ls-tree', '-r', projected.projectedTree], { env }).toString();
    assert.match(details, /100755 blob [0-9a-f]{40}\tagents\/alpha\/included/);
    assert.match(details, /120000 blob [0-9a-f]{40}\tagents\/alpha\/link/);
    assert.equal(execFileSync('git', [`--git-dir=${store.directory}`, 'rev-parse', 'refs/ploinky/import'],
        { env }).toString().trim(), oid);
});
