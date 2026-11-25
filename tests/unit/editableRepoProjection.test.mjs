import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjection, splitProjectionPath } from '../../cli/utils/editableRepos/projection.mjs';

test('projects byte paths identically for live and tree entries', () => {
    const project = createProjection({ sparse: ['agents/alpha'], excludes: ['private'], agentFolders: ['agents/alpha'] });
    const paths = [
        [Buffer.from('root.bin'), 'file', 'include'],
        [Buffer.from('agents/shared.js'), 'file', 'include'],
        [Buffer.from('agents/alpha/source.js'), 'file', 'include'],
        [Buffer.from('agents/beta/source.js'), 'file', 'exclude'],
        [Buffer.from('agents/alpha/node_modules/lib.js'), 'file', 'exclude'],
        [Buffer.from('agents/alpha/.roboteam/state'), 'file', 'exclude'],
        [Buffer.from('.roboteam/state'), 'file', 'exclude'],
        [Buffer.from('private/secrets'), 'file', 'exclude'],
        [Buffer.from('.git/config'), 'file', 'exclude'],
        [Buffer.concat([Buffer.from('agents/alpha/'), Buffer.from([0xff, 0xfe])]), 'file', 'include'],
        [Buffer.from('agents/alpha/link'), 'symlink', 'include'],
        [Buffer.from('agents'), 'directory', 'include'],
        [Buffer.from('agents/beta'), 'directory', 'exclude']
    ];
    for (const [name, type, expected] of paths) {
        assert.equal(project(name, type), expected);
        assert.equal(project(Buffer.from(name), type), expected);
    }
});

test('rejects nested repositories, special entries and ambiguous paths', () => {
    const project = createProjection();
    assert.throws(() => project('a/.git', 'directory'), /nested_repository/);
    assert.throws(() => project('a/fifo', 'fifo'), /unsupported_entry/);
    for (const name of ['', '/a', 'a/', 'a//b', 'a/../b']) {
        assert.throws(() => project(name, 'file'), /invalid_projection_path/);
    }
});

test('an empty cone includes only root files', () => {
    const project = createProjection({ sparse: [] });
    assert.equal(project('root', 'file'), 'include');
    assert.equal(project('dir', 'directory'), 'exclude');
});

test('excludes .roboteam at depth 1 and 3 and anywhere below, for files and directories', () => {
    const project = createProjection();
    for (const name of ['.roboteam', '.roboteam/state', 'a/b/.roboteam', 'a/b/.roboteam/state', 'a/b/.roboteam/c/d']) {
        for (const type of ['file', 'directory', 'symlink']) assert.equal(project(name, type), 'exclude', `${name} ${type}`);
    }
    assert.equal(project('a/b/roboteam', 'file'), 'include');
    assert.equal(project('a/.roboteam2', 'file'), 'include');
});

test('refuses nested repositories and special entries only where they are projected', () => {
    const project = createProjection({ sparse: ['agents/alpha'], excludes: ['skip'], agentFolders: ['agents/alpha'] });
    assert.throws(() => project('agents/alpha/vendor/.git', 'directory'), /nested_repository/);
    assert.throws(() => project('agents/alpha/vendor/.git', 'file'), /nested_repository/);
    assert.throws(() => project('agents/alpha/pipe', 'fifo'), /unsupported_entry/);
    assert.throws(() => project('agents/alpha/sock', 'socket'), /unsupported_entry/);
    assert.throws(() => project('agents/alpha/dev', 'device'), /unsupported_entry/);
    assert.throws(() => project('agents/alpha/sub', 'gitlink'), /unsupported_entry/);
    // Out of the cone, excluded by the registry, in agent node_modules or under .roboteam: never refused.
    for (const name of ['agents/beta/vendor/.git', 'skip/.git', 'agents/alpha/node_modules/x/.git',
        'agents/alpha/.roboteam/.git', '.git']) {
        assert.equal(project(name, 'directory'), 'exclude', name);
    }
    assert.equal(project('agents/beta/pipe', 'fifo'), 'exclude');
    assert.equal(project('skip/pipe', 'socket'), 'exclude');
    assert.equal(project('agents/alpha/node_modules/pipe', 'fifo'), 'exclude');
});

test('splitProjectionPath splits byte paths and rejects ambiguous ones', () => {
    assert.deepEqual(splitProjectionPath(Buffer.from([0x61, 0x2f, 0xff])).map(part => [...part]), [[0x61], [0xff]]);
    for (const name of ['', '/a', 'a/', 'a//b', './a', 'a/..', Buffer.from([0x61, 0, 0x62])]) {
        assert.throws(() => splitProjectionPath(name), /invalid_projection_path/);
    }
});

// A live walk prunes directories before it sees their files; a tree walk judges every file
// by itself. The two agree only if a directory verdict of exclude never hides a file the file
// verdict would include. Checked exhaustively over a small path universe and cone sets.
test('a pruned directory never hides an included file, for every cone and exclude combination', () => {
    const names = ['a', 'b', '.roboteam', 'node_modules'];
    const universe = [];
    const extend = (prefix, depth) => {
        for (const name of names) {
            const next = [...prefix, name];
            universe.push(next.join('/'));
            if (depth < 3) extend(next, depth + 1);
        }
    };
    extend([], 1);
    const cones = [null, [], ['a'], ['a/b'], ['b', 'a/a'], ['a/b/a'], ['a', 'a/b']];
    const excludesSets = [[], ['b'], ['a/b'], ['a/a/a']];
    const folders = [[], ['a'], ['a/b']];
    let included = 0;
    for (const sparse of cones) {
        for (const excludes of excludesSets) {
            for (const agentFolders of folders) {
                const project = createProjection({ sparse, excludes, agentFolders });
                for (const name of universe) {
                    if (project(name, 'file') !== 'include') continue;
                    included++;
                    const parts = name.split('/');
                    for (let depth = 1; depth < parts.length; depth++) {
                        const directory = parts.slice(0, depth).join('/');
                        assert.equal(project(directory, 'directory'), 'include',
                            `${directory} hides ${name} (sparse ${JSON.stringify(sparse)} excludes ${JSON.stringify(excludes)} folders ${JSON.stringify(agentFolders)})`);
                    }
                }
            }
        }
    }
    assert.ok(included > 1000, `expected a non-trivial universe, saw ${included} included files`);
});
