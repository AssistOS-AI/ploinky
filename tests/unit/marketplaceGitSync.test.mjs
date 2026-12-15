import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync as requireSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncMarketplaceCheckout } from '../../cli/utils/git/marketplaceSync.js';

test('dirty confirmation preserves changes and existing stash while advancing', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-sync-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const remote = path.join(root, 'remote.git');
    git(root, 'init', '--bare', remote);
    git(root, 'clone', remote, 'source');
    const source = path.join(root, 'source');
    git(source, 'config', 'user.email', 'test@example.invalid');
    git(source, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(source, 'base'), 'base');
    git(source, 'add', '.'); git(source, 'commit', '-m', 'base'); git(source, 'push', '-u', 'origin', 'HEAD');
    git(root, 'clone', remote, 'checkout');
    const checkout = path.join(root, 'checkout');
    git(checkout, 'config', 'user.email', 'test@example.invalid'); git(checkout, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(checkout, 'old'), 'old'); git(checkout, 'add', '.'); git(checkout, 'stash', 'push', '-m', 'existing');
    const old = git(checkout, 'rev-parse', 'refs/stash');
    fs.writeFileSync(path.join(checkout, 'base'), 'local');
    fs.writeFileSync(path.join(checkout, 'new'), 'untracked');
    fs.writeFileSync(path.join(source, 'incoming'), 'remote'); git(source, 'add', '.'); git(source, 'commit', '-m', 'incoming'); git(source, 'push');
    const sync = extra => syncMarketplaceCheckout({ repoPath: checkout, managed: true, assertSource() {}, ...extra });
    const preview = sync(); assert.equal(preview.status, 'stash_required');
    fs.writeFileSync(path.join(checkout, 'new'), 'changed');
    assert.equal(sync({ expectedFingerprint: preview.fingerprint }).code, 'STALE_CONFIRMATION');
    const confirmed = sync();
    const result = sync({ expectedFingerprint: confirmed.fingerprint });
    assert.equal(result.status, 'updated'); assert.equal(result.restored, true); assert.equal(result.stashKept, true);
    assert.equal(fs.readFileSync(path.join(checkout, 'base'), 'utf8'), 'local');
    assert.equal(fs.readFileSync(path.join(checkout, 'new'), 'utf8'), 'changed');
    assert.ok(git(checkout, 'stash', 'list', '--format=%H').split('\n').includes(old));
    assert.equal(sync().status, 'current');
    fs.writeFileSync(path.join(source, 'base'), 'remote conflict');
    git(source, 'add', '.'); git(source, 'commit', '-m', 'conflict'); git(source, 'push');
    const conflictPreview = sync();
    const conflict = sync({ expectedFingerprint: conflictPreview.fingerprint });
    assert.equal(conflict.code, 'RESTORE_CONFLICT');
    assert.equal(conflict.advanced, true); assert.ok(conflict.stashId);
    assert.equal(sync().code, 'RECOVERY_REQUIRED');
});

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-cases-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git(root, 'init', '--bare', 'remote.git');
    git(root, 'clone', path.join(root, 'remote.git'), 'source');
    const source = path.join(root, 'source');
    const setup = dir => { git(dir, 'config', 'user.email', 'test@example.invalid'); git(dir, 'config', 'user.name', 'Test'); };
    setup(source);
    fs.writeFileSync(path.join(source, 'base'), 'base');
    git(source, 'add', '.'); git(source, 'commit', '-m', 'base'); git(source, 'push', '-u', 'origin', 'HEAD');
    git(root, 'clone', path.join(root, 'remote.git'), 'checkout');
    const checkout = path.join(root, 'checkout'); setup(checkout);
    const commit = (dir, file, data) => { fs.writeFileSync(path.join(dir, file), data); git(dir, 'add', file); git(dir, 'commit', '-m', file); };
    const sync = extra => syncMarketplaceCheckout({ repoPath: checkout, managed: true, assertSource() {}, ...extra });
    return { root, git, source, checkout, commit, sync };
}

test('clean fast-forward advances exactly to the fetched commit', t => {
    const { git, source, checkout, commit, sync } = fixture(t);
    commit(source, 'incoming', 'remote'); git(source, 'push');
    const target = git(source, 'rev-parse', 'HEAD');
    const result = sync();
    assert.equal(result.status, 'updated'); assert.equal(result.incoming, 1);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), target);
    assert.equal(git(checkout, 'status', '--porcelain'), '');
});

test('diverged history is refused without changing HEAD or local content', t => {
    const { git, source, checkout, commit, sync } = fixture(t);
    commit(checkout, 'local', 'local'); const head = git(checkout, 'rev-parse', 'HEAD');
    commit(source, 'incoming', 'remote'); git(source, 'push');
    assert.equal(sync().code, 'DIVERGED');
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(fs.readFileSync(path.join(checkout, 'local'), 'utf8'), 'local');
});

test('ignored incoming collision is refused without overwriting bytes', t => {
    const { git, source, checkout, commit, sync } = fixture(t);
    fs.appendFileSync(path.join(checkout, '.git', 'info', 'exclude'), '\ncollision\n');
    fs.writeFileSync(path.join(checkout, 'collision'), 'private');
    const head = git(checkout, 'rev-parse', 'HEAD');
    commit(source, 'collision', 'remote'); git(source, 'push');
    assert.equal(sync().status, 'failed');
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(fs.readFileSync(path.join(checkout, 'collision'), 'utf8'), 'private');
});

test('consent expires when upstream advances', t => {
    const { git, source, checkout, commit, sync } = fixture(t);
    fs.writeFileSync(path.join(checkout, 'base'), 'local');
    commit(source, 'one', 'one'); git(source, 'push');
    const preview = sync(); assert.equal(preview.status, 'stash_required');
    commit(source, 'two', 'two'); git(source, 'push');
    const head = git(checkout, 'rev-parse', 'HEAD');
    assert.equal(sync({ expectedFingerprint: preview.fingerprint }).code, 'STALE_CONFIRMATION');
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(fs.readFileSync(path.join(checkout, 'base'), 'utf8'), 'local');
});

test('consent expires when local HEAD changes', t => {
    const { git, source, checkout, commit, sync } = fixture(t);
    fs.writeFileSync(path.join(checkout, 'base'), 'local');
    commit(source, 'one', 'one'); git(source, 'push');
    const preview = sync(); assert.equal(preview.status, 'stash_required');
    git(checkout, 'commit', '--allow-empty', '-m', 'local history');
    const head = git(checkout, 'rev-parse', 'HEAD');
    const result = sync({ expectedFingerprint: preview.fingerprint });
    assert.ok(['STALE_CONFIRMATION', 'DIVERGED'].includes(result.code));
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(fs.readFileSync(path.join(checkout, 'base'), 'utf8'), 'local');
});

test('an interrupted transaction journal blocks retry and preserves checkout', t => {
    const { git, source, checkout, commit, sync } = fixture(t);
    commit(source, 'incoming', 'remote'); git(source, 'push');
    const head = git(checkout, 'rev-parse', 'HEAD');
    const journal = path.join(checkout, '.git', 'ploinky-marketplace-sync.json');
    fs.writeFileSync(journal, '{"version":1,"token":"interrupted"}');
    assert.equal(sync().code, 'RECOVERY_REQUIRED');
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
    assert.ok(fs.existsSync(journal));
});

test('process interruption after stash preserves a journal and recoverable stash', t => {
    const { git, source, checkout, commit, sync, root } = fixture(t);
    fs.writeFileSync(path.join(checkout, 'base'), 'local');
    commit(source, 'incoming', 'remote'); git(source, 'push');
    const preview = sync(); assert.equal(preview.status, 'stash_required');
    const head = git(checkout, 'rev-parse', 'HEAD');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = merge ]; then kill -KILL "$PPID"; exit 1; fi\ndone\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    const program = `import { syncMarketplaceCheckout } from ${JSON.stringify(new URL('../../cli/utils/git/marketplaceSync.js', import.meta.url).href)};\nsyncMarketplaceCheckout({repoPath: process.argv[1], managed: true, expectedFingerprint: process.argv[2], assertSource() {}});`;
    const child = requireSpawn(process.execPath, ['--input-type=module', '-e', program, checkout, preview.fingerprint], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(child.signal, 'SIGKILL');
    const journal = JSON.parse(fs.readFileSync(path.join(checkout, '.git', 'ploinky-marketplace-sync.json'), 'utf8'));
    assert.match(journal.stashId, /^[0-9a-f]{40,64}$/);
    assert.ok(git(checkout, 'stash', 'list', '--format=%H').split('\n').includes(journal.stashId));
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(sync().code, 'RECOVERY_REQUIRED');
});

test('dirty with no incoming changes does not stash and successful sync preserves the index and binary files', t => {
    const { git, source, checkout, commit, sync } = fixture(t);
    const tracked = path.join(checkout, 'base');
    fs.writeFileSync(tracked, 'staged\n');
    git(checkout, 'add', 'base');
    fs.appendFileSync(tracked, 'unstaged\n');
    const data = Buffer.from([0, 7, 42, 255]);
    const file = path.join(checkout, 'data file\n一');
    fs.writeFileSync(file, data);
    assert.equal(sync().status, 'current');
    assert.equal(git(checkout, 'stash', 'list'), '');
    commit(source, 'incoming', 'new');
    git(source, 'push');
    const challenge = sync();
    assert.equal(challenge.status, 'stash_required');
    assert.equal(sync({ expectedFingerprint: challenge.fingerprint, expiresAt: 1 }).code, 'STALE_CONFIRMATION');
    assert.equal(git(checkout, 'stash', 'list'), '');
    assert.equal(sync({ expectedFingerprint: challenge.fingerprint }).status, 'updated');
    assert.equal(git(checkout, 'show', ':base'), 'staged');
    assert.equal(fs.readFileSync(tracked, 'utf8'), 'staged\nunstaged\n');
    assert.deepEqual(fs.readFileSync(file), data);
});

test('refused fast-forward after stashing restores staged and untracked work and preserves the ignored file', t => {
    const { git, source, checkout, commit, sync } = fixture(t);
    fs.appendFileSync(path.join(checkout, '.git', 'info', 'exclude'), '\ncollision\n');
    fs.writeFileSync(path.join(checkout, 'collision'), 'private');
    fs.writeFileSync(path.join(checkout, 'base'), 'local');
    git(checkout, 'add', 'base');
    fs.writeFileSync(path.join(checkout, 'untracked'), 'mine');
    const head = git(checkout, 'rev-parse', 'HEAD');
    commit(source, 'collision', 'remote');
    git(source, 'push');
    const preview = sync();
    assert.equal(preview.status, 'stash_required');
    const result = sync({ expectedFingerprint: preview.fingerprint });
    assert.equal(result.status, 'failed');
    assert.equal(result.restored, true);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(git(checkout, 'show', ':base'), 'local');
    assert.equal(fs.readFileSync(path.join(checkout, 'untracked'), 'utf8'), 'mine');
    assert.equal(fs.readFileSync(path.join(checkout, 'collision'), 'utf8'), 'private');
});
