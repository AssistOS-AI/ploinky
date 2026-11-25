import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEditableRegistry, registerEditableRepo, resolveRegisteredPath } from '../../cli/utils/editableRepos/registry.mjs';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'editable-registry-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    const filename = path.join(root, '.ploinky/data/editable-repos.json');
    const entry = { name: 'sample', path: 'sample', origin: 'https://github.com/example/sample.git',
        branch: 'main', management: 'controller', robotEditable: true, state: 'active' };
    return { root, filename, entry, write: entries => fs.writeFileSync(filename, JSON.stringify({ version: 1, entries })) };
}

test('resolves registered paths through aliases and while missing', t => {
    const f = fixture(t);
    f.write([f.entry]);
    const repo = path.join(f.root, 'sample');
    assert.equal(resolveRegisteredPath(repo, { workspaceRoot: f.root }).origin, f.entry.origin);
    fs.mkdirSync(repo);
    fs.symlinkSync(repo, path.join(f.root, 'alias'));
    assert.equal(resolveRegisteredPath(path.join(f.root, 'alias'), { workspaceRoot: f.root }).name, 'sample');
    assert.equal(resolveRegisteredPath(path.join(f.root, 'other'), { workspaceRoot: f.root }), null);
});

test('registration rejects untrusted destinations and duplicate identity before writing', t => {
    const f = fixture(t);
    for (const origin of ['http://github.com/a/b', 'https://other.invalid/a/b', 'https://u:p@github.com/a/b']) {
        assert.throws(() => registerEditableRepo({ ...f.entry, origin }, { workspaceRoot: f.root }), /untrusted_origin/);
    }
    assert.equal(fs.existsSync(f.filename), false);
    registerEditableRepo(f.entry, { workspaceRoot: f.root });
    assert.equal(readEditableRegistry({ workspaceRoot: f.root })[0].name, 'sample');
    assert.throws(() => registerEditableRepo(f.entry, { workspaceRoot: f.root }), /editable_registry_conflict/);
});

test('missing registry is empty, malformed and escaping registries fail closed', t => {
    const f = fixture(t);
    assert.deepEqual(readEditableRegistry({ workspaceRoot: f.root }), []);
    for (const entry of [{ ...f.entry, path: '../outside' }, { ...f.entry, management: 'other' },
        { ...f.entry, path: '.ploinky/repos/repo' }]) {
        f.write([entry]);
        assert.throws(() => readEditableRegistry({ workspaceRoot: f.root }), /invalid_editable_registry/);
    }
    fs.writeFileSync(f.filename, '{');
    assert.throws(() => readEditableRegistry({ workspaceRoot: f.root }), /invalid_editable_registry/);
});

test('registry refuses protected paths, case aliases and symlinked protected ancestors', t => {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.root, '.data'));
    fs.symlinkSync(path.join(f.root, '.data'), path.join(f.root, 'alias'));
    fs.symlinkSync(f.root, path.join(f.root, 'root-alias'));
    fs.writeFileSync(path.join(f.root, '.env'), 'fixture');
    fs.symlinkSync(path.join(f.root, '.env'), path.join(f.root, 'env-alias'));
    fs.mkdirSync(path.join(f.root, '.ploinky-box.quarantine'));
    fs.symlinkSync(path.join(f.root, '.ploinky-box.quarantine'), path.join(f.root, 'quarantine-alias'));
    fs.writeFileSync(path.join(f.root, 'ordinary-file'), 'fixture');
    for (const value of ['.ploinky', '.PLOINKY/data', '.data', '.env', 'env-alias', 'ordinary-file',
        '.ploinky-box', '.ploinky-box.quarantine', 'quarantine-alias', '.git', 'alias/missing', 'root-alias']) {
        f.write([{ ...f.entry, path: value }]);
        assert.throws(() => resolveRegisteredPath(path.join(f.root, value), { workspaceRoot: f.root }), /invalid_editable_registry/);
    }
});

test('registry refuses the physical target of a protected symlink', t => {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.root, 'shared', 'protected'), { recursive: true });
    fs.symlinkSync(path.join(f.root, 'shared', 'protected'), path.join(f.root, '.data'));
    for (const value of ['shared', 'shared/protected', 'shared/protected/missing']) {
        f.write([{ ...f.entry, path: value }]);
        assert.throws(() => readEditableRegistry({ workspaceRoot: f.root }), /invalid_editable_registry/);
    }
});

test('registry refuses overlapping checkout aliases, including missing descendants', t => {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.root, 'sample'));
    fs.symlinkSync(path.join(f.root, 'sample'), path.join(f.root, 'alias'));
    f.write([f.entry, { ...f.entry, name: 'other', path: 'alias/missing' }]);
    assert.throws(() => readEditableRegistry({ workspaceRoot: f.root }), /invalid_editable_registry/);
});
