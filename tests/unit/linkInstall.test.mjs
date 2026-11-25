import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkInstallDeclarations, prepareLinkedRepositories } from '../../cli/utils/linkInstall.mjs';

const url = 'https://github.com/example/Library.git';
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-install-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const calls = [];
    const repo = (name, origin = url) => {
        const directory = path.join(root, name);
        fs.mkdirSync(path.join(directory, '.git'), { recursive: true });
        fs.writeFileSync(path.join(directory, '.git/origin'), origin);
        return directory;
    };
    const execFile = (command, args) => {
        assert.equal(command, 'git');
        calls.push(args);
        if (args.includes('clone')) {
            const gitDir = path.join(args.at(-1), '.git');
            fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true });
            fs.mkdirSync(path.join(gitDir, 'refs'));
            fs.writeFileSync(path.join(gitDir, 'origin'), args.at(-2));
            fs.writeFileSync(path.join(gitDir, 'config'), `[remote "origin"]\n\turl = ${args.at(-2)}\n`);
            fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
            return '';
        }
        return fs.readFileSync(path.join(args[1], '.git/origin'), 'utf8');
    };
    return { root, repo, calls, options: { workspaceRoot: root, execFile, writable: true } };
}

test('clones only missing repositories, uses stable links and preserves local edits', t => {
    const f = fixture(t);
    const manifest = { 'link-install': [url] };
    const [mount] = prepareLinkedRepositories(manifest, f.options);
    const source = path.join(fs.realpathSync(f.root), 'Library');
    assert.deepEqual(mount, { name: 'Library', source, target: source, link: 'linked/Library', readOnly: false });
    fs.writeFileSync(path.join(mount.source, 'local-edit'), 'keep');
    prepareLinkedRepositories(manifest, f.options);
    assert.equal(f.calls.filter(args => args.includes('clone')).length, 1);
    assert.equal(f.calls.some(args => args.includes('pull') || args.includes('fetch') || args.includes('reset')), false);
    assert.equal(fs.readFileSync(path.join(mount.source, 'local-edit'), 'utf8'), 'keep');
});

test('matches Git origin across directory names and HTTPS/SSH forms', t => {
    const f = fixture(t);
    const source = f.repo('checkout', 'git@github.com:example/Library.git');
    const [mount] = prepareLinkedRepositories({ 'link-install': [url] }, { ...f.options, create: false, writable: false });
    assert.equal(mount.source, source);
    // Same-path grant: the runtime destination is the workspace checkout path.
    assert.equal(mount.target, source);
    assert.equal(mount.link, 'linked/Library');
    assert.equal(mount.readOnly, true);
    assert.equal(f.calls.some(args => args.includes('clone')), false);
});

test('rejects ambiguous, colliding, escaping and invalid declarations without cloning', t => {
    const f = fixture(t);
    f.repo('Library', 'https://github.com/another/Library.git');
    assert.throws(() => prepareLinkedRepositories({ 'link-install': [url] }, f.options), /different or missing Git origin/);
    f.repo('one'); f.repo('two');
    assert.throws(() => prepareLinkedRepositories({ 'link-install': [url] }, f.options), /Multiple workspace/);
    for (const value of ['file:///tmp/repo', 'https://user:pass@github.com/example/repo', '../repo', 'https://github.com/a/repo#branch']) {
        assert.throws(() => linkInstallDeclarations({ 'link-install': [value] }));
    }
    assert.throws(() => linkInstallDeclarations({ 'link-install': url }), /array/);
    assert.throws(() => linkInstallDeclarations({ 'link-install': [url, 'https://github.com/other/Library.git'] }), /collision/);
    assert.equal(f.calls.some(args => args.includes('clone')), false);
});

test('adoption never clones and failed clone cleans only its temporary directory', t => {
    const f = fixture(t);
    const manifest = { 'link-install': [url] };
    assert.throws(() => prepareLinkedRepositories(manifest, { ...f.options, create: false }), /missing/);
    assert.throws(() => prepareLinkedRepositories(manifest, { ...f.options, execFile() { throw new Error('private diagnostic'); } }), /Could not clone/);
    assert.deepEqual(fs.readdirSync(f.root), []);
});

test('link-install mounts keep today\'s writable mode for every consumer (D32)', t => {
    const f = fixture(t);
    f.repo('Library');
    const manifest = { 'link-install': [url] };
    const options = { ...f.options, create: false, writable: true };
    assert.equal(prepareLinkedRepositories(manifest, options)[0].readOnly, false);
    // The former editable-consumer option no longer changes the mode.
    assert.equal(prepareLinkedRepositories(manifest, { ...options, editableConsumer: true })[0].readOnly, false);
    assert.equal(prepareLinkedRepositories(manifest, { ...options, writable: false })[0].readOnly, true);
});

function register(root, name, location, origin) {
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [{
        name, path: location, origin, branch: 'main', management: 'controller', robotEditable: false, state: 'active' }] }));
}

test('a registered link-install checkout is never cloned over, even while it is missing', t => {
    const f = fixture(t);
    register(f.root, 'Library', 'Library', url);
    assert.throws(() => prepareLinkedRepositories({ 'link-install': [url] }, f.options), /registered checkout/);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(fs.readdirSync(f.root).filter(name => name !== '.ploinky'), []);
});

test('a registered link-install uses the registry branch after a neutral remote probe and never reads HEAD', t => {
    const f = fixture(t);
    const directory = f.repo('Library');
    fs.writeFileSync(path.join(directory, '.git/HEAD'), 'ref: refs/heads/other\n');
    register(f.root, 'Library', 'Library', url);
    const headReads = [];
    for (const method of ['openSync', 'readFileSync']) {
        const original = fs[method];
        t.mock.method(fs, method, (file, ...args) => {
            if (typeof file === 'string' && path.basename(file) === 'HEAD') headReads.push(file);
            return original(file, ...args);
        });
    }
    const gitCalls = [];
    const selectors = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];
    const saved = new Map(selectors.map(key => [key, process.env[key]]));
    for (const key of selectors) process.env[key] = path.join(directory, '.git');
    const execFile = (command, args, opts) => {
        gitCalls.push({ command, args, cwd: opts.cwd, selectors: selectors.filter(key => key in opts.env) });
        return `abc\t${args.at(-1)}\n`;
    };
    const options = { ...f.options, execFile, writable: false };
    const run = branch => prepareLinkedRepositories({ 'link-install': [url] }, { ...options, branchPolicy: { branch } });
    const cwd = process.cwd();
    const root = fs.realpathSync(f.root);
    try {
        process.chdir(directory);
        assert.equal(run('main')[0].source, path.join(root, 'Library'));
        assert.throws(() => run('other'), /registered on 'main', not requested branch 'other'/);
    } finally {
        process.chdir(cwd);
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
    assert.deepEqual(headReads, []);
    assert.deepEqual(gitCalls, ['main', 'other'].map(branch => ({
        command: 'git', args: ['ls-remote', '--heads', url, `refs/heads/${branch}`], cwd: root, selectors: [],
    })));
});
