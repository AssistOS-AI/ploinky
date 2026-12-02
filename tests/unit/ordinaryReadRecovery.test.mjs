import '../helpers/isolatedWorkspaceRoot.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { register } from 'node:module';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';

import * as edge from '../../cli/sandbox/edgeGeneration.js';
import { setActiveSnapshotObserver } from '../../cli/server/edgeRoutePlan.js';
import { sealEdgeSelector } from '../../cli/sandbox/edgeSelectorRecord.mjs';
import { makeWorld, containerOf } from './hardwareAvailabilityResolverFixtures.mjs';
import { generationDocumentFile } from '../helpers/routerOriginsWorkspace.mjs';

// Keep the real HTTP parser, request handler and upstream HTTP client. Replace
// only listener bootstrap, transport and the fixture's session lookup.
function socketPair(server) {
    const incoming = new PassThrough();
    const outgoing = new PassThrough();
    const socket = Duplex.from({ readable: incoming, writable: outgoing });
    Object.assign(socket, { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' });
    server.emit('connection', socket);
    return Duplex.from({ readable: outgoing, writable: incoming });
}

async function publicRouter(t) {
    const entry = new URL('../../cli/server/RoutingServer.js?ordinary-reads', import.meta.url).href;
    const bootstrap = {
        './utils/ttyFactories.js': 'export const initializeTTYFactories = () => ({}), createServiceConfig = () => ({});',
        '../../ploinky-box/lib/boxMarker.mjs': 'export const isInsideBox = () => false;',
        './utils/processLifecycle.js': 'export function setupProcessLifecycle() { throw new Error("handlers-ready"); }',
    };
    const loader = `
        let config;
        export function initialize(data) { config = data; }
        export function resolve(specifier, context, next) {
            if (context.parentURL === config.entry && Object.hasOwn(config.bootstrap, specifier)) {
                return { url: 'data:text/javascript,' + encodeURIComponent(config.bootstrap[specifier]), shortCircuit: true };
            }
            return next(specifier, context);
        }
    `;
    register('data:text/javascript,' + encodeURIComponent(loader), { data: { entry, bootstrap } });
    const { WebttySessionManager } = await import('../../cli/server/webtty/sessionManager.mjs');
    t.mock.method(WebttySessionManager.prototype, 'initialize', async () => ({ ok: true }));
    const servers = t.mock.method(http, 'createServer');
    try {
        await assert.rejects(import(entry), { message: 'handlers-ready' });
        assert.equal(servers.mock.callCount(), 3);
        return servers.mock.calls[0].result;
    } finally {
        servers.mock.restore();
    }
}

function request(server, { url = '/beta/public.html', method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            method, path: url, createConnection: () => socketPair(server),
            headers: { host: 'localhost', connection: 'close', ...headers },
        }, async res => {
            const chunks = [];
            try {
                for await (const chunk of res) chunks.push(chunk);
                resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() });
            } catch (error) { reject(error); }
        });
        req.on('error', reject);
        req.end(body);
    });
}

const portMount = '/base-agent-additional-server/beta/8787';
function fixture(t) {
    const world = makeWorld(t, { routes: { alpha: { hostPort: 43101 }, beta: { hostPort: 43102 }, gamma: { hostPort: 43103 } } });
    const site = world.readRouting().routes.beta.hostPath;
    const manifestFile = path.join(site, 'manifest.json');
    const manifest = {
        ploinky: 'sso enable', sso: { providerAgent: 'identity' },
        routerAccess: { agentPorts: true, httpRoutes: [
            { path: '/public.html', access: 'public' }, { path: '/account', access: 'authenticated' },
            { path: portMount + '/public', access: 'public' }, { path: portMount + '/account', access: 'authenticated' },
        ] },
    };
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    world.apply();
    const withdraw = (key = 'alpha') => edge.withEdgeGenerationApplyLock(applyLockCapability =>
        edge.commitWithdrawalEdgeRoutingGeneration({
            ...world.options, withdraw: [{ containerName: containerOf(key), mode: 'drain' }], applyLockCapability,
        }), world.options);
    return { world, site, manifest, manifestFile, withdraw };
}

function afterCapture(t, callback) {
    let captures = 0;
    setActiveSnapshotObserver(snapshot => callback(++captures, snapshot));
    t.after(() => setActiveSnapshotObserver(undefined));
    return () => captures;
}

function interceptMetadata(t, site, callback) {
    const stat = fs.promises.stat.bind(fs.promises);
    let triggered = false;
    t.mock.method(fs.promises, 'stat', async (file, ...args) => {
        if (!triggered && file === site) {
            triggered = true;
            callback();
        }
        return stat(file, ...args);
    });
    return () => triggered;
}

test('ordinary reads through the public Router during active publication', async t => {
    process.env.PLOINKY_MASTER_KEY = randomBytes(32).toString('hex');
    process.env.PLOINKY_SSO_SESSION_PERSISTENCE = 'off';
    const server = await publicRouter(t);
    const { authService } = await import('../../cli/server/authHandlers/shared.js');
    t.mock.method(authService, 'isConfigured', () => true);
    const authenticate = t.mock.method(authService, 'validateSession', async id =>
        id === 'fixture-session' ? { user: { id: 'fixture-user', roles: ['user'] } } : null);
    t.mock.method(authService, 'refreshSession', async () => {});
    let upstreamStatus = 200;
    const received = [];
    const upstream = http.createServer((req, res) => {
        received.push({ url: req.url, method: req.method, headers: req.headers });
        res.writeHead(upstreamStatus);
        res.end('peer response');
    });
    const dial = t.mock.method(net, 'createConnection', options => {
        assert.equal(options.port, 43102);
        return socketPair(upstream);
    });
    const { RuntimeRelayManager } = await import('../../cli/server/runtimeRelay/RuntimeRelayManager.js');
    const relayGenerations = [];
    const checkout = t.mock.method(RuntimeRelayManager.prototype, 'checkout', ({ plan, lease }) => {
        assert.equal(lease.commit(), true);
        relayGenerations.push([lease.id, plan.generationDigest]);
        return { openRequest() {
            const stream = socketPair(upstream);
            stream.abandon = () => stream.destroy();
            return stream;
        }, close() {} };
    });

    for (const [name, url, method, authenticated] of [
        ['public root GET', '/beta/public.html', 'GET', false], ['public root HEAD', '/beta/public.html', 'HEAD', false],
        ['protected root', '/beta/account', 'GET', true], ['public agent-port', portMount + '/public', 'GET', false],
        ['protected agent-port', portMount + '/account', 'GET', true],
    ]) await t.test(name + ' survives one unrelated withdrawal before authorization', async t => {
        const { world, withdraw } = fixture(t);
        const held = world.lease();
        const captures = afterCapture(t, n => { if (n === 1) withdraw(); });
        const calls = received.length;
        const authCalls = authenticate.mock.callCount();
        const result = await request(server, { url: url + '?a=one', method,
            headers: authenticated ? { cookie: 'ploinky_sso=fixture-session' } : {} });
        assert.equal(held.commit(), false, 'the original lease still refuses');
        assert.notEqual(world.selection().generation, held.id);
        assert.equal(result.status, 200, result.body);
        assert.equal(result.body, method === 'HEAD' ? '' : 'peer response');
        assert.equal(captures(), 2);
        assert.equal(received.length, calls + 1);
        assert.equal(received.at(-1).method, method);
        assert.equal(received.at(-1).url, url.slice(url.lastIndexOf('/')) + '?a=one');
        assert.equal(authenticate.mock.callCount(), authCalls + Number(authenticated));
        if (url.startsWith(portMount)) assert.deepEqual(relayGenerations.at(-1), Array(2).fill(world.selection().generation));
    });

    for (const file of [false, true]) await t.test('anonymous pre-open switch on ' + (file ? 'file' : 'TCP'), async t => {
        const { site, withdraw } = fixture(t);
        if (file) fs.writeFileSync(path.join(site, 'public.html'), 'static response');
        const switched = interceptMetadata(t, site, withdraw);
        const count = dial.mock.callCount();
        const captures = afterCapture(t, () => {});
        const result = await request(server);
        assert.equal(switched(), true);
        assert.deepEqual([result.status, result.body], [200, file ? 'static response' : 'peer response']);
        assert.equal(dial.mock.callCount(), count + Number(!file));
        assert.equal(captures(), 2);
    });

    for (const [publish, method] of [[false, 'GET'], [true, 'GET'], [true, 'HEAD']]) await t.test(`selector ENOENT before TCP open ${publish ? 'with unrelated publication' : 'with unchanged identity'} ${method}`, async t => {
        const { world, site, withdraw } = fixture(t);
        const read = fs.readFileSync;
        let armed = false;
        let refused = false;
        interceptMetadata(t, site, () => { armed = true; });
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
            if (armed && !refused && file === world.paths.activeSelectorFile) {
                refused = true;
                if (publish) withdraw();
                throw Object.assign(new Error('selector unavailable'), { code: 'ENOENT' });
            }
            return read(file, ...args);
        });
        const captures = afterCapture(t, () => {});
        const calls = received.length;
        const result = await request(server, { method });
        assert.equal(refused, true);
        assert.deepEqual([result.status, result.body], [200, method === 'HEAD' ? '' : 'peer response']);
        assert.equal(captures(), 2);
        assert.equal(received.length, calls + 1);
    });

    await t.test('selector ENOENT before authorization obtains a fresh protected plan', async t => {
        const { world, withdraw } = fixture(t);
        const read = fs.readFileSync;
        let armed = false;
        let refused = false;
        afterCapture(t, n => { if (n === 1) armed = true; });
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
            if (armed && !refused && file === world.paths.activeSelectorFile) {
                refused = true;
                withdraw();
                throw Object.assign(new Error('selector unavailable'), { code: 'ENOENT' });
            }
            return read(file, ...args);
        });
        const calls = received.length;
        const result = await request(server, { url: '/beta/account', headers: { cookie: 'ploinky_sso=fixture-session' } });
        assert.equal(refused, true);
        assert.equal(result.status, 200);
        assert.equal(received.length, calls + 1);
    });

    for (const [name, change, errorCode] of [
        ['EACCES', () => {}, 'EACCES'],
        ['same digest reactivation', f => f.world.apply(), 'ENOENT'],
        ['inactive selector', f => f.world.inactivate(), 'ENOENT'],
        ['bad seal', f => fs.writeFileSync(f.world.paths.activeSelectorFile, '{}'), 'ENOENT'],
        ['missing generation', f => fs.unlinkSync(generationDocumentFile(f.world.paths.edgeDir, f.world.selection().generation)), 'ENOENT'],
        ['hardware revision', (f, slot) => f.world.writeWorker('alpha', slot, { kind: 'hardware' }), 'ENOENT'],
    ]) await t.test(`selector observation cannot recover ${name}`, async t => {
        const f = name === 'hardware revision' ? (() => {
            const world = makeWorld(t);
            return { world, site: world.readRouting().routes.beta.hostPath };
        })() : fixture(t);
        const slot = name === 'hardware revision' ? f.world.stageSlot('alpha') : undefined;
        const read = fs.readFileSync;
        let armed = false;
        let refused = false;
        interceptMetadata(t, f.site, () => { armed = true; });
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
            if (armed && !refused && file === f.world.paths.activeSelectorFile) {
                refused = true;
                change(f, slot);
                throw Object.assign(new Error('selector unavailable'), { code: errorCode });
            }
            return read(file, ...args);
        });
        const calls = received.length;
        const result = await request(server);
        assert.equal(refused, true);
        assert.equal(result.status, 503);
        assert.equal(received.length, calls);
    });

    await t.test('selector ENOENT cannot spend an already used replan', async t => {
        const { world, site, withdraw } = fixture(t);
        const read = fs.readFileSync;
        let armed = false;
        let refused = false;
        afterCapture(t, n => { if (n === 1) withdraw(); });
        interceptMetadata(t, site, () => { armed = true; });
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
            if (armed && !refused && file === world.paths.activeSelectorFile) {
                refused = true;
                throw Object.assign(new Error('selector unavailable'), { code: 'ENOENT' });
            }
            return read(file, ...args);
        });
        const calls = received.length;
        const result = await request(server);
        assert.equal(refused, true);
        assert.equal(result.status, 503);
        assert.equal(received.length, calls);
    });

    await t.test('a one-time unreadable selector is read afresh', async t => {
        const { world } = fixture(t);
        const read = fs.readFileSync;
        let refused = false;
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
            if (file === world.paths.activeSelectorFile && !refused) {
                refused = true;
                throw new Error('injected read failure');
            }
            return read(file, ...args);
        });
        const result = await request(server);
        assert.equal(refused, true);
        assert.deepEqual([result.status, result.body], [200, 'peer response']);
    });

    for (const [name, change] of [
        ['same digest reactivation', f => f.world.apply()],
        ['draining target', f => f.withdraw('beta')],
        ['changed target', f => { const r = f.world.readRouting(); r.routes.beta.hostPort++; f.world.writeRouting(r); f.world.apply(); }],
        ['changed record', f => { const a = f.world.readAgents(); a[containerOf('beta')].instanceId += '-new';
            f.world.writeAgents(a); f.world.apply(); }],
        ['changed policy', f => { f.manifest.routerAccess.httpRoutes[0].access = 'authenticated';
            fs.writeFileSync(f.manifestFile, JSON.stringify(f.manifest)); f.world.apply(); }],
        ['inactive generation', f => f.world.inactivate()],
    ]) await t.test(name + ' cannot authorize the held request', async t => {
        const f = fixture(t);
        afterCapture(t, n => { if (n === 1) change(f); });
        const before = received.length;
        const result = await request(server);
        assert.equal(result.status, 503, result.body);
        assert.equal(received.length, before);
    });

    await t.test('two successive withdrawals share a single replan budget', async t => {
        const { withdraw } = fixture(t);
        const captures = afterCapture(t, n => { if (n <= 2) withdraw(n === 1 ? 'alpha' : 'gamma'); });
        const calls = received.length;
        const result = await request(server);
        assert.equal(result.status, 503);
        assert.equal(captures(), 2);
        assert.equal(received.length, calls);
    });

    await t.test('a remapped public hostname cannot carry an unchanged relay', async t => {
        const { world } = fixture(t);
        const host = 'peer.example.test';
        const select = agent => {
            fs.writeFileSync(world.paths.desiredFile, JSON.stringify({
                hosts: { [host]: { agent: 'fixtures/' + agent, routerSurfaces: [] } },
                cloudflare: { tunnelTokenSecret: 'publication/fixture-connector' },
            }));
            world.apply();
        };
        select('alpha');
        afterCapture(t, n => { if (n === 1) select('gamma'); });
        const calls = checkout.mock.callCount();
        const result = await request(server, { url: portMount + '/public', headers: { host } });
        assert.equal(result.status, 503);
        assert.equal(checkout.mock.callCount(), calls);
    });

    await t.test('a hardware-only revision change cannot spend the generation retry', async t => {
        const world = makeWorld(t);
        const slot = world.stageSlot('alpha');
        const held = world.lease();
        const captures = afterCapture(t, n => { if (n === 1) world.writeWorker('alpha', slot, { kind: 'hardware' }); });
        const calls = received.length;
        const result = await request(server);
        assert.equal(result.status, 503);
        assert.equal(captures(), 1);
        assert.equal(world.selection().activationId, held.activationId);
        assert.notEqual(world.lease().effective.revision, held.effective.revision);
        assert.equal(received.length, calls);
    });

    await t.test('a file opened before a generation switch gets a terminal refusal', async t => {
        const { site, withdraw } = fixture(t);
        const target = path.join(site, 'public.html');
        fs.writeFileSync(target, 'private file bytes');
        const open = fs.promises.open.bind(fs.promises);
        let opened = 0;
        t.mock.method(fs.promises, 'open', async (file, ...args) => {
            const handle = await open(file, ...args);
            if (file === target && ++opened === 1) withdraw();
            return handle;
        });
        const captures = afterCapture(t, () => {});
        const calls = received.length;
        const result = await request(server);
        assert.equal(opened, 1);
        assert.equal(captures(), 1);
        assert.equal(result.status, 503);
        assert.equal(JSON.parse(result.body).error, 'edge_generation_changed');
        assert.equal(received.length, calls);
    });

    await t.test('a pre-open refusal after a response write cannot restart dispatch', async t => {
        const { site, withdraw } = fixture(t);
        let response;
        server.prependOnceListener('request', (_req, res) => { response = res; });
        const switched = interceptMetadata(t, site, () => {
            response.writeHead(202);
            response.write('already sent');
            withdraw();
        });
        const captures = afterCapture(t, () => {});
        const calls = received.length;
        const result = await request(server);
        assert.equal(switched(), true);
        assert.deepEqual([result.status, result.body], [202, 'already sent']);
        assert.equal(captures(), 1);
        assert.equal(received.length, calls);
    });

    await t.test('an uncertain direct open cannot be replayed', async t => {
        const { withdraw } = fixture(t);
        const captures = afterCapture(t, () => {});
        const connect = t.mock.method(net, 'createConnection', () => {
            withdraw();
            throw Object.assign(new Error('uncertain transport failure'), { status: 503, code: 'EDGE_GENERATION_CHANGED' });
        });
        const result = await request(server);
        assert.equal(result.status, 503);
        assert.equal(JSON.parse(result.body).error, 'uncertain transport failure');
        assert.equal(connect.mock.callCount(), 1);
        assert.equal(captures(), 1);
    });

    for (const [name, options] of [
        ['body-bearing GET', { headers: { 'content-length': '1' }, body: 'x' }],
        ['SSE', { headers: { accept: 'text/event-stream' } }],
        ['delegated request', { headers: { authorization: 'Bearer fixture' } }],
        ['credentialed pre-open', { headers: { cookie: 'application=value' } }],
        ['protected pre-open', { url: '/beta/account', headers: { cookie: 'ploinky_sso=fixture-session' } }],
    ]) await t.test(name + ' keeps the strict open fence', async t => {
        const { site, withdraw } = fixture(t);
        const switched = interceptMetadata(t, site, withdraw);
        const captures = afterCapture(t, () => {});
        const calls = received.length;
        const result = await request(server, options);
        assert.equal(switched(), true);
        assert.equal(result.status, 503);
        assert.equal(captures(), 1);
        assert.equal(received.length, calls);
    });

    for (const [name, prepare, code, expectedReads] of [
        ['sealed inactive', f => f.world.inactivate(), 'EDGE_GENERATION_INACTIVE', 1],
        ['invalid active', f => {
            const { selectorDigest, ...fields } = f.world.selection();
            fs.writeFileSync(f.world.paths.activeSelectorFile, JSON.stringify(sealEdgeSelector({ ...fields, activationId: '' })));
        }, 'EDGE_GENERATION_INACTIVE', 1],
        ['corrupt generation', f => fs.writeFileSync(generationDocumentFile(f.world.paths.edgeDir, f.world.selection().generation), '{}'),
            'EDGE_GENERATION_CORRUPT', 1],
        ['missing selector with a warm cache', f => fs.unlinkSync(f.world.paths.activeSelectorFile), 'EDGE_GENERATION_INACTIVE', 2],
    ]) await t.test(name + ' refuses without using cached authority', async t => {
        const f = fixture(t);
        assert.equal(f.world.lease().commit(), true);
        prepare(f);
        const read = fs.readFileSync;
        let reads = 0;
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
            if (file === f.world.paths.activeSelectorFile) reads++;
            return read(file, ...args);
        });
        const calls = received.length;
        const result = await request(server);
        assert.equal(result.status, 503);
        assert.equal(JSON.parse(result.body).error, code);
        assert.equal(reads, expectedReads);
        assert.equal(received.length, calls);
    });

    await t.test('an upstream 503 is returned once after connect', async t => {
        const { withdraw } = fixture(t);
        upstreamStatus = 503;
        t.after(() => { upstreamStatus = 200; });
        upstream.prependOnceListener('request', () => withdraw());
        const count = received.length;
        const result = await request(server);
        assert.deepEqual([result.status, result.body], [503, 'peer response']);
        assert.equal(received.length, count + 1);
    });
    assert.ok(checkout.mock.callCount() > 0);
});
