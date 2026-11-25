import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjection } from '../../cli/utils/editableRepos/projection.mjs';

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
