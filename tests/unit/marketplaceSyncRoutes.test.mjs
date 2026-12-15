import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { writeProdCapture } from '../helpers/prodCapture.mjs';

const previousCwd = process.cwd();
const previousRoot = process.env.PLOINKY_WORKSPACE_ROOT;
const previousKey = process.env.PLOINKY_MASTER_KEY;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-sync-routes-')));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(path.join(workspace, '.ploinky/repos'), { recursive: true });
process.env.PLOINKY_WORKSPACE_ROOT = workspace;
process.env.PLOINKY_MASTER_KEY = '5'.repeat(64);
process.chdir(workspace);
writeProdCapture(workspace);
const { handleMarketplaceRoutes } = await import('../../cli/server/authHandlers/marketplaceRoutes.js');
const { mintSessionJwt, getSession } = await import('../../cli/server/auth/localService.js');
const { mintAdminCsrfToken } = await import('../../cli/server/adminControlSecurity.js');
const admin = mintSessionJwt({ id: 'local:admin', roles: ['admin'] }, 1, { channel: 'cli' });
const other = mintSessionJwt({ id: 'local:admin', roles: ['admin'] }, 1, { channel: 'cli' });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } }).toString().trim();
function fixture(name, managed) {
    const upstream = path.join(root, `${name}-upstream`);
    fs.mkdirSync(upstream);
    git(upstream, 'init', '-b', 'main');
    git(upstream, 'config', 'user.email', 'test@example.invalid');
    git(upstream, 'config', 'user.name', 'Test');
    fs.mkdirSync(path.join(upstream, 'agent'));
    fs.writeFileSync(path.join(upstream, 'agent/manifest.json'), '{}');
    fs.writeFileSync(path.join(upstream, 'tracked'), 'initial\n');
    git(upstream, 'add', '.'); git(upstream, 'commit', '-m', 'initial');
    const checkout = path.join(managed ? path.join(workspace, '.ploinky/repos') : workspace, name);
    git(root, 'clone', upstream, checkout);
    git(checkout, 'config', 'user.email', 'test@example.invalid');
    git(checkout, 'config', 'user.name', 'Test');
    return { upstream, checkout };
}
function advance(upstream) {
    fs.writeFileSync(path.join(upstream, 'incoming'), 'upstream\n');
    git(upstream, 'add', '.'); git(upstream, 'commit', '-m', 'advance');
}
async function request(method, body, session = admin) {
    const req = Readable.from(method === 'POST' ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method; req.headers = { host: 'localhost', origin: 'http://localhost', cookie: `ploinky_jwt=${session}` };
    req.session = getSession(session);
    req.headers['x-ploinky-csrf-token'] = mintAdminCsrfToken({ req, sessionId: session });
    const res = Object.assign(new EventEmitter(), { setHeader() {}, writeHead(status) { this.status = status; }, end(value) { this.body = JSON.parse(value); this.writableEnded = true; this.emit('close'); } });
    await handleMarketplaceRoutes(req, res, new URL('http://localhost/api/marketplace/repos'), { repositoryWorkerEligibility: () => false });
    return res;
}
async function source(name) {
    const res = await request('GET');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.marketplace.repositories.find(repo => repo.name === name)?.syncSource;
}
const sync = (name, sourceId, confirmation, session) => request('POST', { action: 'sync_code', name, sourceId, ...(confirmation ? { confirmation } : {}) }, session);
test.after(() => {
    process.chdir(previousCwd);
    if (previousRoot === undefined) delete process.env.PLOINKY_WORKSPACE_ROOT; else process.env.PLOINKY_WORKSPACE_ROOT = previousRoot;
    if (previousKey === undefined) delete process.env.PLOINKY_MASTER_KEY; else process.env.PLOINKY_MASTER_KEY = previousKey;
    fs.rmSync(root, { recursive: true, force: true });
});
test('native route syncs managed checkout and restores dirty changes with scoped single-use consent', async () => {
    const f = fixture('ManagedFixture', true); const id = await source('ManagedFixture');
    assert.match(id, /^[a-f0-9]{64}$/); advance(f.upstream);
    fs.writeFileSync(path.join(f.checkout, 'tracked'), 'local change\n');
    const first = await sync('ManagedFixture', id);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.result.status, 'stash_required');
    const ticket = first.body.result.confirmation;
    const wrong = await sync('ManagedFixture', id, ticket, other);
    assert.equal(wrong.body.error, 'sync_stale_confirmation');
    const done = await sync('ManagedFixture', id, ticket);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.result.status, 'updated'); assert.equal(done.body.result.restored, true);
    assert.equal(fs.readFileSync(path.join(f.checkout, 'tracked'), 'utf8'), 'local change\n');
    assert.equal(fs.readFileSync(path.join(f.checkout, 'incoming'), 'utf8'), 'upstream\n');
    assert.equal((await sync('ManagedFixture', id, ticket)).body.error, 'sync_stale_confirmation');
    assert.doesNotMatch(JSON.stringify(done.body), new RegExp(root));
});
test('workspace checkout source replacement rejects stale catalog identity', async () => {
    const f = fixture('WorkspaceFixture', false); const id = await source('WorkspaceFixture');
    assert.match(id, /^[a-f0-9]{64}$/);
    advance(f.upstream);
    const updated = await sync('WorkspaceFixture', id);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.result.status, 'updated');
    assert.equal(fs.readFileSync(path.join(f.checkout, 'incoming'), 'utf8'), 'upstream\n');
    fs.renameSync(f.checkout, `${f.checkout}-old`);
    git(root, 'clone', f.upstream, f.checkout);
    const result = await sync('WorkspaceFixture', id);
    assert.equal(result.body.error, 'sync_source_changed', JSON.stringify(result.body));
    assert.doesNotMatch(JSON.stringify(result.body), new RegExp(root));
});
