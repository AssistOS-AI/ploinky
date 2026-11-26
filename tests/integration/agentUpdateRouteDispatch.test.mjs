import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('the normal Router dispatch handles former approval paths as missing routes', async t => {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-update-dispatch-')));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    process.env.PLOINKY_WORKSPACE_ROOT = workspace;
    process.env.PLOINKY_MASTER_KEY = '5'.repeat(64);
    const {
        applyEdgeRoutingGeneration, initializeFreshEdgeRoutingSources,
    } = await import('../../cli/sandbox/edgeGeneration.js');
    initializeFreshEdgeRoutingSources({ workspaceRoot: workspace });
    applyEdgeRoutingGeneration({ workspaceRoot: workspace, publicationState: 'ready' });

    const routerUrl = new URL('../../cli/server/RoutingServer.js', import.meta.url).href;
    // Keep the production request processor and dependencies. Stop evaluation
    // before listener creation so the integration test uses no host ports.
    const hook = registerHooks({ load(url, context, next) {
        const loaded = next(url, context);
        if (url !== routerUrl) return loaded;
        const source = Buffer.from(loaded.source).toString('utf8');
        const listenerStart = source.indexOf('\nconst server = http.createServer(');
        assert.ok(listenerStart > 0);
        return { ...loaded, source: source.slice(0, listenerStart) + '\nexport { processRequest };\n' };
    } });
    let processRequest;
    try { ({ processRequest } = await import(routerUrl)); }
    finally { hook.deregister(); }
    const { setSecretValue } = await import('../../cli/utils/security/encryptedSecretsFile.js');
    setSecretValue('PLOINKY_AGENT_LIVE_UPDATES', 'enabled');

    async function request(url, host = 'localhost') {
        const response = {
            setHeader() {},
            writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
            end(body) { this.body = body; },
        };
        await processRequest({ method: 'GET', headers: { host }, url, socket: { localAddress: '127.0.0.1' } }, response);
        return { status: response.status, headers: response.headers, body: response.body };
    }
    const ordinary = await request('/ordinary-missing');
    assert.equal(ordinary.status, 404);
    for (const url of ['/approve', '/approve/', '/approve/api/operations', '/approve-handoff']) {
        assert.deepEqual(await request(url), ordinary);
    }
    const unknownHost = await request('/approve/api/operations', 'unused.localhost');
    assert.equal(unknownHost.status, 421);
    assert.deepEqual(await request('/approve/api/operations', 'approve.localhost'), unknownHost);
});
