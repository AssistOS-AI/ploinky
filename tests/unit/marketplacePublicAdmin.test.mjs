import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { writeProdCapture } from '../helpers/prodCapture.mjs';

const workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'marketplace-public-'));
const previousCwd = process.cwd();
const previousKey = process.env.PLOINKY_MASTER_KEY;
process.chdir(workspace);
process.env.PLOINKY_MASTER_KEY = '4'.repeat(64);
fs.mkdirSync('.ploinky');
// The handler reads the captured PROD; a workspace without a capture is PROD true.
writeProdCapture(workspace);
const { handleMarketplaceRoutes } = await import('../../cli/server/authHandlers/marketplaceRoutes.js');
const { mintSessionJwt, getSession } = await import('../../cli/server/auth/localService.js');
const { authService, SSO_AUTH_COOKIE_NAME } = await import('../../cli/server/authHandlers/shared.js');
const { mintBrowserCsrfToken } = await import('../../cli/server/browserMutationSecurity.js');
const { mintAdminCsrfToken } = await import('../../cli/server/adminControlSecurity.js');
const policy = { mode: 'sso' };
const admin = { sessionId: 'admin-provider-session', user: { id: 'admin', roles: ['admin'] } };
const user = { sessionId: 'user-provider-session', user: { id: 'user', roles: ['user'] } };
const foreign = { sessionId: 'foreign-provider-session' };
const cli = { sessionId: mintSessionJwt({ id: 'local:admin', roles: ['admin'] }, 1, { channel: 'cli' }) };
const originalConfigured = authService.isConfigured;
const originalValidate = authService.validateSession;
authService.isConfigured = () => true;
authService.validateSession = async id => [admin, user].find(session => session.sessionId === id) || null;
const snapshot = { generation: 'generation-a', agents: { shell: { type: 'agent', agentName: 'shell', repoName: 'repo', auth: policy } }, routing: { static: { agent: 'shell' }, routes: { shell: { agent: 'shell', repo: 'repo' } } }, manifests: {} };
const plan = () => ({ ok: true, kind: 'router-surface', surface: 'marketplace-ui', listener: 'public', hostSelection: { kind: 'agent-root', record: { routeKey: 'shell' } }, forwarding: { protocol: 'https', authority: 'explorer.example.test' }, snapshot, lease: { id: snapshot.generation, snapshot, commit: () => true } });
let enabled = 0;
async function request({ resource = 'agents', who = admin, routePlan = plan(), origin = 'https://explorer.example.test', csrf = 'valid', method = 'POST', body = { action: 'enable_agent', agentRef: 'repo/worker', mode: 'global' }, mutate, repositoryWorker } = {}) {
    const req = Readable.from(method === 'GET' ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = { host: 'explorer.example.test', origin, cookie: `${who === cli ? 'ploinky_jwt' : SSO_AUTH_COOKIE_NAME}=${who.sessionId}` };
    req.session = who === cli ? getSession(who.sessionId) : who;
    if (csrf === 'valid') req.headers['x-ploinky-browser-csrf-token'] = mintBrowserCsrfToken({ req, routePlan: plan(), authContext: { boundHostRouteKey: 'shell' }, sessionId: who.sessionId });
    if (csrf === 'local') {
        req.headers.host = 'localhost'; req.headers.origin = 'http://localhost';
        req.headers['x-ploinky-csrf-token'] = mintAdminCsrfToken({ req, sessionId: who.sessionId });
    }
    if (mutate) mutate(req);
    const res = { status: 200, setHeader() {}, writeHead(code) { this.status = code; }, end(body) { this.body = JSON.parse(body); } };
    // No container engine in a unit test: the listing observes no live containers.
    await handleMarketplaceRoutes(req, res, new URL('https://explorer.example.test/api/marketplace' + (resource ? `/${resource}` : '')), { routePlan, enableAgentAction: async () => { enabled++; return { result: { status: 'enabled' } }; }, agentListOptions: { liveContainers: [] },
        ...(repositoryWorker ? { repositoryWorker, repositoryWorkerEligibility: () => true } : {}) });
    return res;
}
test.after(() => { authService.isConfigured = originalConfigured; authService.validateSession = originalValidate; process.chdir(previousCwd); if (previousKey === undefined) delete process.env.PLOINKY_MASTER_KEY; else process.env.PLOINKY_MASTER_KEY = previousKey; fs.rmSync(workspace, { recursive: true, force: true }); });

test('public Marketplace admits a selected-root admin using routed browser CSRF', async () => {
    const before = enabled;
    const res = await request();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(enabled, before + 1);
    assert.equal(res.body.action, 'enable_agent');
});
test('public repository diagnostics are created only after routed admin and CSRF authorization', async () => {
    const calls = [];
    const repositoryWorker = async ({ diagnosticContext }) => { calls.push(diagnosticContext); return { status: 'cloned' }; };
    const options = { resource: 'repos', body: { action: 'install_repo', url: '../SECRET_CANARY.git' }, repositoryWorker };
    assert.equal((await request({ ...options, csrf: 'missing' })).status, 403);
    assert.equal((await request({ ...options, who: user })).status, 403);
    assert.equal(calls.length, 0);
    assert.equal((await request(options)).status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].caller, 'browser-public');
    assert.equal(calls[0].routeLease, true);
    assert.match(calls[0].generation, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(calls[0]), /SECRET_CANARY|admin-provider-session|generation-a/);
});
test('public Marketplace rejects non-admin and foreign provider sessions', async () => {
    const before = enabled;
    assert.equal((await request({ who: user })).status, 403);
    assert.equal((await request({ who: foreign })).status, 401);
    assert.equal(enabled, before);
});
test('public Marketplace rejects expired, guest-admin, unconfigured, and CLI sessions', async () => {
    const before = enabled;
    const validate = authService.validateSession;
    try {
        authService.validateSession = async () => ({ ...admin, expiresAt: Date.now() - 1 });
        assert.equal((await request()).status, 401);
        authService.validateSession = async () => ({ ...admin, user: { ...admin.user, roles: ['admin', 'guest'] } });
        assert.equal((await request()).status, 403);
        authService.validateSession = validate;
        authService.isConfigured = () => false;
        assert.equal((await request()).status, 401);
        authService.isConfigured = () => true;
        assert.equal((await request({ who: cli })).status, 401);
        const noAuthSnapshot = structuredClone(snapshot);
        noAuthSnapshot.agents.shell.auth = { mode: 'none' };
        assert.equal((await request({ routePlan: { ...plan(), snapshot: noAuthSnapshot } })).status, 401);
        assert.equal(enabled, before);
    } finally {
        authService.validateSession = validate;
        authService.isConfigured = () => true;
    }
});
test('public Marketplace rejects missing proof, cross-origin, host and generation replay', async () => {
    const before = enabled;
    for (const options of [{ csrf: 'missing' }, { origin: 'https://evil.test' },
        { routePlan: { ...plan(), lease: { ...plan().lease, id: 'generation-b' } } },
        { routePlan: { ...plan(), forwarding: { protocol: 'https', authority: 'other.test' } } },
        { routePlan: { ...plan(), surface: 'user-admin' } },
        { routePlan: { ...plan(), hostSelection: { kind: 'dedicated-service', record: { routeKey: 'shell' } } } }]) {
        assert.ok([401, 403].includes((await request(options)).status), JSON.stringify(options));
    }
    assert.equal(enabled, before);
});
test('public Marketplace revalidates the lease before mutation', async () => {
    let calls = 0;
    const before = enabled;
    assert.equal((await request({ routePlan: { ...plan(), lease: { ...plan().lease, commit: () => ++calls < 2 } } })).status, 503);
    assert.equal(enabled, before);
});
test('local Marketplace still requires local control proof', async () => {
    assert.equal((await request({ who: cli, routePlan: null, csrf: 'local' })).status, 200);
    assert.equal((await request({ routePlan: null })).status, 403);
});

test('Marketplace reads advertise management only for a usable administrator origin', async () => {
    assert.equal((await request({ method: 'GET' })).body.marketplace.permissions.canManage, true);
    assert.equal((await request({ method: 'GET', who: user })).body.marketplace.permissions.canManage, false);
    assert.equal((await request({ method: 'GET', routePlan: null })).body.marketplace.permissions.canManage, false);
    assert.equal((await request({ method: 'GET', who: foreign })).status, 401);
});

test('queued activations revalidate immediately before starting the worker', async () => {
    const { enableMarketplaceAgent } = await import('../../cli/server/authHandlers/marketplaceRoutes.js');
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    let started;
    const firstStarted = new Promise(resolve => { started = resolve; });
    const first = enableMarketplaceAgent({ agentRef: 'repo/first' }, {
        runEnableWorker: async () => { started(); await blocked; return {}; },
    });
    await firstStarted;
    let checks = 0;
    const second = enableMarketplaceAgent({ agentRef: 'repo/second' }, {
        beforeEnable: () => { checks++; throw new Error('stale generation'); },
        runEnableWorker: async () => assert.fail('stale queued mutation started'),
    });
    const rejected = assert.rejects(second, /stale generation/);
    assert.equal(checks, 0);
    release();
    await first;
    await rejected;
    assert.equal(checks, 1);
});


test('Marketplace skill recommendations prefer the workspace checkout over installed copies', async () => {
    fs.mkdirSync(path.join(workspace, '.ploinky/repos/DocumentationSkills/.git'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'DocumentationSkills/.git'), { recursive: true });
    const res = await request({ method: 'GET', resource: 'repos' });
    assert.equal(res.status, 200);
    const repo = res.body.marketplace.repositories.find(item => item.name === 'DocumentationSkills');
    assert.equal(repo.kind, 'skills');
    assert.deepEqual(repo.skillSource, { source: path.join(workspace, 'DocumentationSkills'), origin: 'workspace' });
});

test('Marketplace includes valid unregistered workspace skills without a remote URL', async () => {
    const root = path.join(workspace, 'LocalOnlySkills');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'skills/local-example'), { recursive: true });
    fs.mkdirSync(path.join(root, 'skills/incomplete'));
    fs.writeFileSync(path.join(root, 'skills/local-example/SKILL.md'), '---\nname: local-example\ndescription: Local example\n---\n');
    const res = await request({ method: 'GET', resource: 'repos' });
    assert.equal(res.status, 200);
    const repo = res.body.marketplace.repositories.find(item => item.name === 'LocalOnlySkills');
    assert.equal(repo.kind, 'skills');
    assert.equal(repo.url, root);
    assert.deepEqual(repo.warnings, ['skills/incomplete: missing SKILL.md']);
    assert.deepEqual(repo.skillSource, { source: root, origin: 'workspace' });
    assert.equal(res.body.marketplace.repositories.filter(item => item.name === 'DocumentationSkills').length, 1);
});

test('repository endpoints list sources and install/remove links through authenticated routes', async () => {
    const root = path.join(workspace, 'EndpointSkills');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'skills/example'), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills/example/SKILL.md'), '---\nname: example\ndescription: Example\n---\n');
    const listed = await request({ method: 'GET', resource: 'list-repos' });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.repositories.find(repo => repo.name === 'EndpointSkills').source, root);
    const destination = path.join(workspace, 'endpoint-target');
    const installed = await request({ resource: 'repos', body: { action: 'install', skillRepos: [{ destination, repoName: 'EndpointSkills', skills: ['example'] }] } });
    assert.equal(installed.status, 200, JSON.stringify(installed.body));
    assert.deepEqual(installed.body.result.conflicts, []);
    const link = path.join(destination, '.agents/skills/example');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal((await request({ who: user, resource: 'repos', body: { action: 'remove', paths: [link] } })).status, 403);
    assert.equal((await request({ resource: 'repos', body: { action: 'remove', paths: [link] } })).status, 200);
    assert.ok(fs.existsSync(path.join(root, 'skills/example/SKILL.md')));
});

test('Marketplace labels a workspace agent checkout relative to the workspace', async () => {
    const checkout = path.join(workspace, 'LocalAgentsCheckout');
    fs.mkdirSync(path.join(checkout, 'worker'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'worker', 'manifest.json'), JSON.stringify({ container: 'node:22' }));
    const res = await request({ method: 'GET', resource: 'repos' });
    assert.equal(res.status, 200);
    const repo = res.body.marketplace.repositories.find(item => item.name === 'LocalAgentsCheckout');
    assert.equal(repo.workspacePath, './LocalAgentsCheckout');
    assert.equal(repo.displayName, './LocalAgentsCheckout');
    assert.equal(JSON.stringify(res.body.marketplace.repositories).includes('"/workspace/'), false);
});

test('Marketplace advertises each agent manifest enable modes and default', async () => {
    const checkout = path.join(workspace, 'ModeAgents');
    const manifests = {
        restricted: { container: 'node:22', enableModes: ['global'] },
        open: { container: 'node:22' },
        broken: { container: 'node:22', enableModes: ['shared'] },
    };
    for (const [name, manifest] of Object.entries(manifests)) {
        fs.mkdirSync(path.join(checkout, name), { recursive: true });
        fs.writeFileSync(path.join(checkout, name, 'manifest.json'), JSON.stringify(manifest));
    }
    const res = await request({ method: 'GET', resource: 'agents' });
    assert.equal(res.status, 200);
    const agent = name => res.body.marketplace.agents.find(item => item.ref === `ModeAgents/${name}`);
    assert.deepEqual([agent('restricted').enableModes, agent('restricted').enableMode], [['global'], 'global']);
    assert.deepEqual([agent('open').enableModes, agent('open').enableMode], [['isolated', 'global', 'devel'], 'isolated']);
    assert.deepEqual([agent('broken').enableModes, agent('broken').enableMode], [['isolated', 'global', 'devel'], 'isolated']);
});

test('R.hardware-limits-production-admin-wiring', async () => {
    const guest = { sessionId: 'guest-provider-session', user: { id: 'guest', roles: ['guest'] } };
    const guestAdmin = { sessionId: 'guest-admin-provider-session', user: { id: 'guest-admin', roles: ['admin', 'guest'] } };
    const validate = authService.validateSession;
    authService.validateSession = async id => [admin, user, guest, guestAdmin].find(session => session.sessionId === id) || null;
    try {
        const body = { action: 'clear_agent_limits', expectedToken: { epoch: 'a'.repeat(32), revision: 1 }, agentRef: 'repo/worker' };
        for (const routePlan of [plan(), null]) {
            for (const method of ['GET', 'POST']) {
                const label = `${routePlan ? 'routed' : 'local'} ${method}`;
                for (const who of [user, guest, guestAdmin]) {
                    const res = await request({ resource: 'hardware-limits', who, routePlan, method, body });
                    assert.equal(res.status, 403, `${label} ${who.user.id}: ${JSON.stringify(res.body)}`);
                    assert.equal(res.body.error, 'admin_required', `${label} ${who.user.id}`);
                }
                assert.equal((await request({ resource: 'hardware-limits', who: foreign, routePlan, method, body })).status, 401, `${label} foreign`);
            }
        }
        // Positive control: an administrator passes the same check and reaches
        // the handler, which refuses only because this process is not in a Box.
        for (const method of ['GET', 'POST']) {
            const res = await request({ resource: 'hardware-limits', method, body });
            assert.equal(res.status, 409, `admin ${method}: ${JSON.stringify(res.body)}`);
            assert.equal(res.body.error, 'not_in_box');
        }
    } finally {
        authService.validateSession = validate;
    }
});

test('public Sync Code binds stash consent to one administrator and asks for fresh authorization on both calls', async () => {
    const body = { action: 'sync_code', name: 'shared', sourceId: 'b'.repeat(64) };
    const fingerprint = 'c'.repeat(64);
    const calls = [];
    const repositoryWorker = async ({ operation, authorize }) => {
        assert.equal(await authorize(), true);
        calls.push(operation);
        return operation.expectedFingerprint
            ? { status: 'updated', restored: true, stashKept: true }
            : { status: 'stash_required', incoming: 1, branch: 'main', fingerprint };
    };
    const options = { resource: 'repos', body, repositoryWorker };
    for (const extra of [{ who: user }, { csrf: 'missing' }, { origin: 'https://other.example.test' },
        { mutate: req => { req.headers.authorization = 'Bearer machine'; } }]) {
        assert.equal((await request({ ...options, ...extra })).status, 403);
    }
    assert.equal(calls.length, 0);
    const first = await request(options);
    assert.equal(first.status, 200);
    assert.deepEqual(calls, [body]);
    assert.equal(first.body.result.status, 'stash_required');
    assert.doesNotMatch(JSON.stringify(first.body), /fingerprint|provider-session/);
    const confirm = { ...options, body: { ...body, confirmation: first.body.result.confirmation } };
    assert.equal((await request({ ...confirm, csrf: 'missing' })).status, 403);
    const other = { sessionId: 'other-admin-session', user: admin.user };
    const validate = authService.validateSession;
    try {
        authService.validateSession = async id => id === other.sessionId ? other : validate(id);
        assert.equal((await request({ ...confirm, who: other })).body.error, 'sync_stale_confirmation');
    } finally { authService.validateSession = validate; }
    assert.equal((await request(confirm)).body.result.restored, true);
    assert.equal(calls[1].expectedFingerprint, fingerprint);
    assert.equal((await request(confirm)).body.error, 'sync_stale_confirmation');
    assert.equal(calls.length, 2);
});

test('a queued sync rechecks administrator access and refuses another simultaneous request for the same repository', async () => {
    const body = { action: 'sync_code', name: 'shared', sourceId: 'b'.repeat(64) };
    let release, admitted;
    const holding = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { admitted = resolve; });
    const options = { resource: 'repos', body, repositoryWorker: async ({ authorize }) => {
        admitted();
        await holding;
        assert.equal(await authorize(), false);
        throw new Error('admission refused');
    } };
    const current = request(options);
    await entered;
    const validate = authService.validateSession;
    try {
        const busy = await request(options);
        assert.equal(busy.status, 409);
        assert.equal(busy.body.error, 'sync_busy');
        authService.validateSession = async () => user;
        release();
        const denied = await current;
        assert.equal(denied.status, 403);
        assert.equal(denied.body.error, 'admin_required');
    } finally {
        release();
        authService.validateSession = validate;
    }
});
