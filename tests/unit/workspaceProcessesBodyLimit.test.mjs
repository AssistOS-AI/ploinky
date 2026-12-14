import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { planForCapturedLease } from '../../cli/server/edgeRoutePlan.js';
import { readPrivateRequestBody, sendPrivateError } from '../../cli/server/privateRouter.js';
import { WORKSPACE_PROCESSES_BODY_MAX_BYTES as limit } from '../../cli/server/workspaceProcesses/route.mjs';

const plan = { kind: 'private-operation', operation: 'workspace-processes' };

test('the first private body read refuses an over-limit chunk before the request ends', async () => {
    const req = new PassThrough();
    const outcome = readPrivateRequestBody(req, { plan }).then(
        () => 'accepted',
        (error) => [error.status, error.code],
    );
    req.write(Buffer.alloc(limit / 2));
    req.write(Buffer.alloc(limit / 2));
    req.write(Buffer.from('x'));
    try {
        const settled = await Promise.race([outcome, new Promise((resolve) => setImmediate(resolve, 'still reading'))]);
        assert.deepEqual(settled, [413, 'PRIVATE_BODY_TOO_LARGE']);
    } finally {
        req.end();
    }
});

test('the private body reader accepts the exact operation limit and retains other routes’ limit', async () => {
    for (const [operation, size] of [[plan, limit], [{ kind: 'agent-port' }, limit + 1]]) {
        const req = new PassThrough();
        const body = readPrivateRequestBody(req, { plan: operation });
        req.write(Buffer.alloc(size - 1));
        req.end(Buffer.from('x'));
        assert.equal((await body).length, size);
    }
});

test('the planned private POST returns 413 to a chunked HTTP client before the final chunk', { timeout: 5000 }, async (t) => {
    const server = http.createServer(async (req, res) => {
        req.ploinkyListenerClass = 'private';
        const lease = { snapshot: { routing: { routes: {} }, compiled: { security: {} } }, effective: true };
        const route = planForCapturedLease({ req, listener: 'private', transport: 'http', lease });
        if (!route.ok) { res.writeHead(500).end(); return; }
        try {
            await readPrivateRequestBody(req, { plan: route });
            res.writeHead(200).end();
        } catch (error) {
            sendPrivateError(res, error);
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
    const answer = Promise.withResolvers();
    const client = http.request({
        host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/edge/workspace-processes',
        agent: false, headers: { Host: 'host.containers.internal', 'Transfer-Encoding': 'chunked' },
    }, (response) => { response.resume(); answer.resolve(response.statusCode); });
    client.once('error', answer.reject);
    try {
        client.write(Buffer.alloc(limit));
        client.write('x');
        assert.equal(await answer.promise, 413);
    } finally { client.destroy(); }
});
