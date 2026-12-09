import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codingChatFiles } from '../../cli/server/webtty/codingChatFiles.mjs';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'coding-files-'));
    await fs.mkdir(path.join(root, 'project'));
    await fs.writeFile(path.join(root, 'private.txt'), 'outside');
    await fs.writeFile(path.join(root, 'project', 'README.md'), 'inside');
    const session = { cwdRelative: 'project', profile: { provider: 'provider',
        id: 'robot.default.agent.p-00000000-0000-0000-0000-000000000000' } };
    const calls = [];
    const manager = { workspaceRoot: root, authorize: async (_req, _route, _id, mode) => { calls.push(mode); return session; } };
    const routePlan = { lease: { isCurrent: () => true, commit: () => true }, snapshot: { manifests: { provider: {
        webtty: { homeProfiles: {}, codingSessions: { version: 1, api: '/base-agent-additional-server/provider/7000/api/coding-sessions' } },
    } } } };
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://fixture');
        try { await codingChatFiles({ manager, req, res, routePlan, url, id: 's'.repeat(32), operation: url.pathname.slice(1) }); }
        catch (error) { res.writeHead(error.status || 500); res.end(JSON.stringify({ error: error.code })); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
    const request = (url, options) => fetch(`http://127.0.0.1:${server.address().port}${url}`, options);
    const upload = (name, body = 'uploaded', headers = {}) => request('/uploads', {
        method: 'POST', headers: { 'x-file-name': encodeURIComponent(name), 'x-relative-path': encodeURIComponent(name), ...headers }, body,
    });
    return { root, manager, routePlan, request, upload, calls, session };
}

test('coding files use the session folder for references and uploads, preserving nested file paths', async t => {
    const f = await fixture(t);
    const list = await (await f.request('/files?query=')).json();
    assert.deepEqual(list.items.map(row => row.path), ['README.md']);
    assert.equal(f.calls[0], 'watch');
    const response = await f.upload('assets/nested/example.txt');
    assert.equal(response.status, 201);
    assert.equal((await response.json()).workspacePath, 'project/assets/nested/example.txt');
    assert.equal(await fs.readFile(path.join(f.root, 'project/assets/nested/example.txt'), 'utf8'), 'uploaded');
    assert.deepEqual(f.calls.slice(2), ['input', 'input', 'input']);
    assert.equal((await f.upload('README.md')).status, 409);
    assert.equal(await fs.readFile(path.join(f.root, 'project/README.md'), 'utf8'), 'inside');
});

test('coding files reject directory overrides, traversal, reserved paths, and symlinks', async t => {
    const f = await fixture(t);
    for (const url of ['/files?query=../', '/files?workspace-dir=..', '/files?query=a&query=b']) {
        assert.equal((await f.request(url)).status, 400);
    }
    for (const name of ['../private.txt', '.ploinky/state.json', '/absolute.txt']) assert.equal((await f.upload(name)).status, 400);
    assert.equal((await f.upload('file.txt', 'wrong', { 'x-destination-path': '..' })).status, 400);
    assert.equal((await f.upload('README.md', 'wrong', { 'x-overwrite': '1' })).status, 400);
    await fs.symlink(path.join(f.root, 'private.txt'), path.join(f.root, 'project', 'link.txt'));
    assert.equal((await f.upload('link.txt')).status, 400);
    assert.equal(await fs.readFile(path.join(f.root, 'private.txt'), 'utf8'), 'outside');
});

test('revoking input authority before upload commit leaves no target or partial file', async t => {
    const f = await fixture(t);
    let reads = 0;
    f.manager.authorize = async () => ++reads < 3 ? f.session : null;
    assert.equal((await f.upload('revoked.txt')).status, 403);
    assert.deepEqual(await fs.readdir(path.join(f.root, 'project')), ['README.md']);
    assert.equal((await f.request('/files')).status, 403);
});
