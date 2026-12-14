import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';

import { REFUSAL_STATUS } from '../../cli/server/workspaceProcesses/fileAccess.mjs';
import { createProcessInventory } from '../../cli/server/workspaceProcesses/inventory.mjs';
import {
    MAX_STREAMS_PER_CALLER,
    WORKSPACE_PROCESSES_BODY_MAX_BYTES,
    handleWorkspaceProcessesRequest,
} from '../../cli/server/workspaceProcesses/route.mjs';

// The handler of /api/edge/workspace-processes against a fake inventory (and, where noted, the real one on an
// unsupported deployment, which starts nothing). The planner, the ACL and the generation grant are tested in
// workspaceProcessesRoutePlan.test.mjs and workspaceProcessesRouteGrant.test.mjs.

const CALLER = Object.freeze({ agentId: 'agent:AchillesIDE/securityMonitorAgent', instanceId: 'i', enableGeneration: 'g', routeKey: 'securityMonitorAgent' });
const SHA = (bytes) => createHash('sha256').update(bytes).digest('hex');

function lease({ current = () => true, commit = () => true } = {}) {
    return { effective: true, isCurrent: current, commit };
}

function plan(action, { cursor = null, planLease = lease() } = {}) {
    return {
        ok: true,
        listener: 'private',
        kind: 'private-operation',
        operation: 'workspace-processes',
        pathname: '/api/edge/workspace-processes',
        workspaceProcesses: action === 'stream' ? { action, cursor } : { action },
        lease: planLease,
        snapshot: { generation: 'sha256:test' },
    };
}

function commitRoutePlan(routePlan) {
    return Boolean(routePlan?.ok && routePlan?.lease?.commit?.());
}

function fakeResponse() {
    const res = new EventEmitter();
    Object.assign(res, {
        status: null, headers: null, chunks: [], writableEnded: false, writableFinished: false, destroyed: false, writableLength: 0, headersSent: false,
        backlog: 0,
        // A stuck peer never reads: an ended response does not finish and no close follows.
        stuck: false,
        writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; return this; },
        write(chunk) { this.chunks.push(String(chunk)); this.writableLength += this.backlog; return true; },
        end(chunk) {
            if (chunk) this.chunks.push(String(chunk));
            this.writableEnded = true;
            if (this.stuck) return this;
            this.writableFinished = true;
            queueMicrotask(() => this.emit('close'));
            return this;
        },
        destroy() { if (this.destroyed) return this; this.destroyed = true; queueMicrotask(() => this.emit('close')); return this; },
    });
    return res;
}

function request(method, identity = CALLER) {
    return Object.assign(new EventEmitter(), { method, privateAgentIdentity: identity, destroyed: false });
}

function records(res) {
    return res.chunks.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function json(res) {
    return JSON.parse(res.chunks.join(''));
}

// A fake inventory that records every call and lets the test push records to its subscribers.
function fakeInventory(overrides = {}) {
    const calls = [];
    const subscriptions = [];
    return {
        calls,
        subscriptions,
        subscribe({ cursor, onRecord }) {
            calls.push(['subscribe', cursor]);
            onRecord({ t: 'hello', e: 'ab', s: 3, at: 1 });
            const subscription = { closed: false, push: (record) => onRecord(record), close() { subscription.closed = true; } };
            subscriptions.push(subscription);
            return subscription;
        },
        setPolicy(requested, options) {
            calls.push(['setPolicy', requested, options]);
            return overrides.setPolicy?.(requested, options) || { ok: true, status: 200, policy: { ...requested, setBy: options.setBy, at: 5 } };
        },
        async resolveFile(requested) {
            calls.push(['resolveFile', requested]);
            return overrides.resolveFile ? overrides.resolveFile(requested) : { ok: false, code: 'unknown_program', status: 404 };
        },
    };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function call({ method, action, body = Buffer.alloc(0), inventory, routePlan = plan(action), res = fakeResponse(), req = request(method), ...extra }) {
    const audit = [];
    await handleWorkspaceProcessesRequest({
        req, res, routePlan, body, commitRoutePlan, inventory, audit: (event, value) => audit.push([event, value]), streams: new Map(), ...extra,
    });
    await flush();
    return { res, audit, routePlan };
}

const post = (value) => Buffer.from(JSON.stringify(value));
const fileRequest = (sha256 = 'a'.repeat(64)) => ({ action: 'file', id: { pid: 10, start: 20, gen: 1 }, which: 'exe', sha256 });

// ----- the stream -----

test('the stream answers NDJSON with no-store, passes the cursor and writes every record in order', async () => {
    const inventory = fakeInventory();
    const routePlan = plan('stream', { cursor: 'ab.3' });
    const { res } = await call({ method: 'GET', action: 'stream', inventory, routePlan });
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Type'], 'application/x-ndjson');
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.deepEqual(inventory.calls, [['subscribe', 'ab.3']]);
    inventory.subscriptions[0].push({ t: 'started', e: 'ab', s: 4 });
    inventory.subscriptions[0].push({ t: 'exited', e: 'ab', s: 5 });
    assert.deepEqual(records(res).map((record) => [record.t, record.s]), [['hello', 3], ['started', 4], ['exited', 5]]);
    assert.equal(res.writableEnded, false);
    res.destroy();
    await flush();
    assert.equal(inventory.subscriptions[0].closed, true, 'closing the response closes the subscription');
});

test('without a cursor the inventory is subscribed with none', async () => {
    const inventory = fakeInventory();
    const { res } = await call({ method: 'GET', action: 'stream', inventory });
    assert.deepEqual(inventory.calls, [['subscribe', null]]);
    res.destroy();
});

test('the stream ends at the first record after the lease stops being current, without writing it', async () => {
    let current = true;
    const inventory = fakeInventory();
    const routePlan = plan('stream', { planLease: lease({ current: () => current }) });
    const { res } = await call({ method: 'GET', action: 'stream', inventory, routePlan, leaseCheckMs: 60_000 });
    current = false;
    inventory.subscriptions[0].push({ t: 'started', e: 'ab', s: 4 });
    await flush();
    assert.equal(res.writableEnded, true);
    assert.deepEqual(records(res).map((record) => record.t), ['hello']);
    assert.equal(inventory.subscriptions[0].closed, true);
});

test('a quiet stream ends when the lease stops being current', async () => {
    let current = true;
    const inventory = fakeInventory();
    const routePlan = plan('stream', { planLease: lease({ current: () => current }) });
    const { res } = await call({ method: 'GET', action: 'stream', inventory, routePlan, leaseCheckMs: 5 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(res.writableEnded, false, 'a current lease keeps the stream open');
    current = false;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(res.writableEnded, true);
    assert.equal(inventory.subscriptions[0].closed, true);
});

test('a stream whose lease is already gone at subscription ends after the hello is refused', async () => {
    let current = true;
    const inventory = fakeInventory();
    const routePlan = plan('stream', { planLease: lease({ current: () => current, commit: () => { current = false; return true; } }) });
    const { res } = await call({ method: 'GET', action: 'stream', inventory, routePlan });
    assert.equal(res.writableEnded, true);
    assert.deepEqual(records(res), []);
    assert.equal(inventory.subscriptions[0].closed, true);
});

test('a subscriber whose unsent records pass the bound is ended, then destroyed when it has not finished within the drain time', async () => {
    const inventory = fakeInventory();
    const res = fakeResponse();
    res.backlog = 600;
    res.stuck = true;
    const streams = new Map();
    const { res: answered } = await call({ method: 'GET', action: 'stream', inventory, res, maxBufferedBytes: 1000, leaseCheckMs: 60_000, drainMs: 30, streams });
    assert.equal(answered.writableEnded, false, 'one record under the bound');
    assert.equal(streams.size, 1);
    inventory.subscriptions[0].push({ t: 'usage', e: 'ab', s: 4 });
    inventory.subscriptions[0].push({ t: 'usage', e: 'ab', s: 5 });
    await flush();
    assert.equal(answered.writableEnded, true);
    assert.equal(answered.destroyed, false, 'what was queued may still drain');
    assert.deepEqual(records(answered).map((record) => record.s), [3, 4], 'nothing is written after the bound was passed');
    assert.equal(inventory.subscriptions[0].closed, true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(answered.destroyed, true, 'a response that did not finish is destroyed');
    assert.equal(streams.size, 0, 'its slot is released');
});

test('a stream stopped because the lease ended is also destroyed when it does not finish within the drain time', async () => {
    let current = true;
    const inventory = fakeInventory();
    const res = fakeResponse();
    res.stuck = true;
    const routePlan = plan('stream', { planLease: lease({ current: () => current }) });
    await call({ method: 'GET', action: 'stream', inventory, res, routePlan, leaseCheckMs: 5, drainMs: 30 });
    current = false;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(res.writableEnded, true);
    assert.equal(res.destroyed, false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(res.destroyed, true);
});

test('the slot of a stream is released however the stream ends', async () => {
    const streams = new Map();
    // Ended by the client.
    const closed = await call({ method: 'GET', action: 'stream', inventory: fakeInventory(), streams, leaseCheckMs: 60_000 });
    assert.equal(streams.size, 1);
    closed.res.destroy();
    await flush();
    assert.equal(streams.size, 0, 'client close');
    // Ended by the lease.
    let current = true;
    const routePlan = plan('stream', { planLease: lease({ current: () => current }) });
    const leased = fakeInventory();
    await call({ method: 'GET', action: 'stream', inventory: leased, routePlan, streams, leaseCheckMs: 60_000 });
    current = false;
    leased.subscriptions[0].push({ t: 'usage', e: 'ab', s: 4 });
    await flush();
    assert.equal(streams.size, 0, 'lease ended');
    // A subscription that throws.
    await call({ method: 'GET', action: 'stream', inventory: { subscribe() { throw new Error('closed'); } }, streams });
    assert.equal(streams.size, 0, 'subscribe failed');
});

test('a refused commit answers 503 edge_generation_changed before the inventory is touched', async () => {
    for (const [method, action] of [['GET', 'stream'], ['POST', 'request']]) {
        const inventory = fakeInventory();
        const routePlan = plan(action, { planLease: lease({ commit: () => false }) });
        const { res } = await call({ method, action, inventory, routePlan, body: post({ action: 'policy', revision: 1, off: [] }) });
        assert.equal(res.status, 503, method);
        assert.deepEqual(json(res), { ok: false, code: 'edge_generation_changed' });
        assert.deepEqual(inventory.calls, [], method);
    }
});

test('the real inventory on an unsupported deployment says so in its hello', async () => {
    const inventory = createProcessInventory({
        supported: false, unsupportedReason: 'the Router is not running inside a Ploinky Box', reader: {}, listContainers: () => [],
        grantHolders: () => ['AchillesIDE/securityMonitorAgent'],
    });
    const { res } = await call({ method: 'GET', action: 'stream', inventory, leaseCheckMs: 60_000 });
    const [hello] = records(res);
    assert.equal(hello.t, 'hello');
    assert.equal(hello.supported, false);
    assert.equal(hello.reason, 'the Router is not running inside a Ploinky Box');
    assert.deepEqual(hello.holders, ['AchillesIDE/securityMonitorAgent']);
    assert.equal(inventory.status().running, false, 'no sampler was started');
    res.destroy();
    inventory.close();
});

// ----- the policy -----

test('a policy is set with the verified caller as setBy and echoed', async () => {
    const inventory = createProcessInventory({ supported: false, reader: {}, listContainers: () => [], now: () => 77 });
    const { res, audit } = await call({ method: 'POST', action: 'request', inventory, body: post({ action: 'policy', revision: 2, off: ['b/x', 'a/y'] }) });
    assert.equal(res.status, 200);
    const answered = json(res);
    assert.equal(answered.ok, true);
    assert.deepEqual(answered.policy, inventory.getPolicy(), 'the answer is the policy the inventory now holds');
    assert.deepEqual([answered.policy.revision, answered.policy.off, answered.policy.setBy, answered.policy.at], [2, ['a/y', 'b/x'], CALLER.agentId, 77]);
    assert.deepEqual(audit, [['workspace_processes_policy_set', { callerAgentId: CALLER.agentId, revision: 2, off: 2 }]]);

    const stale = await call({ method: 'POST', action: 'request', inventory, body: post({ action: 'policy', revision: 2, off: [] }) });
    assert.equal(stale.res.status, 409);
    assert.deepEqual(json(stale.res), { ok: false, code: 'stale_policy_revision', policy: inventory.getPolicy() });
    assert.equal(inventory.getPolicy().revision, 2);
    inventory.close();
});

test('the optional scanPrivateHome list is passed to the inventory, which validates it', async () => {
    const inventory = createProcessInventory({ supported: false, reader: {}, listContainers: () => [], now: () => 9 });
    const { res } = await call({ method: 'POST', action: 'request', inventory, body: post({ action: 'policy', revision: 1, off: [], scanPrivateHome: ['gx/robot'] }) });
    assert.equal(res.status, 200);
    assert.deepEqual(json(res).policy.scanPrivateHome, ['gx/robot']);
    assert.deepEqual(inventory.getPolicy().scanPrivateHome, ['gx/robot']);
    const invalid = await call({ method: 'POST', action: 'request', inventory, body: post({ action: 'policy', revision: 2, off: [], scanPrivateHome: ['not-qualified'] }) });
    assert.equal(invalid.res.status, 400);
    assert.deepEqual(json(invalid.res), { ok: false, code: 'invalid_policy' });
    assert.equal(inventory.getPolicy().revision, 1);
    inventory.close();
});

test('an invalid policy is 400 invalid_policy and changes nothing', async () => {
    const inventory = createProcessInventory({ supported: false, reader: {}, listContainers: () => [] });
    for (const value of [
        { action: 'policy', revision: 0, off: [] },
        { action: 'policy', revision: 1.5, off: [] },
        { action: 'policy', revision: 1, off: 'a/b' },
        { action: 'policy', revision: 1, off: ['not-qualified'] },
        { action: 'policy', revision: 1, off: Array.from({ length: 513 }, (_, index) => `r/a${index}`) },
        { action: 'policy', revision: 1, off: [], setBy: 'someone-else' },
    ]) {
        const { res } = await call({ method: 'POST', action: 'request', inventory, body: post(value) });
        assert.equal(res.status, 400, JSON.stringify(value).slice(0, 80));
        assert.deepEqual(json(res), { ok: false, code: 'invalid_policy' });
    }
    assert.equal(inventory.getPolicy(), null);
    inventory.close();
});

test('a body that is not one known action is 400 invalid_request; one over 64 KiB is 413', async () => {
    const inventory = fakeInventory();
    for (const body of [Buffer.alloc(0), Buffer.from('not json'), post([]), post(null), post({ action: 'kill' }), post({ revision: 1, off: [] })]) {
        const { res } = await call({ method: 'POST', action: 'request', inventory, body });
        assert.equal(res.status, 400, body.toString());
        assert.deepEqual(json(res), { ok: false, code: 'invalid_request' });
    }
    const large = Buffer.from(JSON.stringify({ action: 'policy', revision: 1, off: [], pad: 'x'.repeat(WORKSPACE_PROCESSES_BODY_MAX_BYTES) }));
    const { res } = await call({ method: 'POST', action: 'request', inventory, body: large });
    assert.equal(res.status, 413);
    assert.deepEqual(json(res), { ok: false, code: 'request_too_large' });
    assert.deepEqual(inventory.calls, []);
});

test('a method that does not match the planned action is refused', async () => {
    const inventory = fakeInventory();
    const { res } = await call({ method: 'POST', action: 'stream', inventory });
    assert.equal(res.status, 400);
    assert.deepEqual(inventory.calls, []);
});

// ----- the file -----

test('every refusal of the hand-over is JSON with the status of the contract', async () => {
    assert.deepEqual(REFUSAL_STATUS, {
        invalid_request: 400, unknown_program: 404, version_changed: 409, monitoring_off: 409,
        restricted_location: 403, too_large: 413, reader_unavailable: 503, read_timeout: 504,
    });
    for (const [code, status] of Object.entries(REFUSAL_STATUS)) {
        const inventory = fakeInventory({ resolveFile: () => ({ ok: false, code, status }) });
        const { res, audit } = await call({ method: 'POST', action: 'request', inventory, body: post(fileRequest()) });
        assert.equal(res.status, status, code);
        assert.deepEqual(json(res), { ok: false, code });
        assert.deepEqual(inventory.calls, [['resolveFile', { id: { pid: 10, start: 20, gen: 1 }, which: 'exe', sha256: 'a'.repeat(64) }]]);
        assert.deepEqual(audit, [['workspace_processes_file_refused', { callerAgentId: CALLER.agentId, which: 'exe', code }]]);
    }
    // The caller's own `which` is never logged unless it is one of the two known words.
    const odd = await call({ method: 'POST', action: 'request', inventory: fakeInventory({ resolveFile: () => ({ ok: false, code: 'invalid_request', status: 400 }) }),
        body: post({ ...fileRequest(), which: 'x'.repeat(1000) }) });
    assert.deepEqual(odd.audit, [['workspace_processes_file_refused', { callerAgentId: CALLER.agentId, which: 'other', code: 'invalid_request' }]]);
    for (const resolveFile of [() => { throw new Error('boom'); }, () => ({ ok: false, code: 'something_else', status: 500 })]) {
        const { res } = await call({ method: 'POST', action: 'request', inventory: fakeInventory({ resolveFile }), body: post(fileRequest()) });
        assert.equal(res.status, 503);
        assert.deepEqual(json(res), { ok: false, code: 'reader_unavailable' });
    }
    const extra = await call({ method: 'POST', action: 'request', inventory: fakeInventory(), body: post({ ...fileRequest(), path: '/etc/passwd' }) });
    assert.equal(extra.res.status, 400);
    assert.deepEqual(json(extra.res), { ok: false, code: 'invalid_request' });
});

test('the real inventory refuses a hand-over with the contract codes', async () => {
    const inventory = createProcessInventory({ supported: false, reader: {}, listContainers: () => [] });
    const invalid = await call({ method: 'POST', action: 'request', inventory, body: post({ ...fileRequest(), sha256: 'XYZ' }) });
    assert.equal(invalid.res.status, 400);
    assert.deepEqual(json(invalid.res), { ok: false, code: 'invalid_request' });
    const off = await call({ method: 'POST', action: 'request', inventory, body: post(fileRequest()) });
    assert.equal(off.res.status, 409);
    assert.deepEqual(json(off.res), { ok: false, code: 'monitoring_off' }, 'no policy and no sampler: nothing is handed over');
    inventory.close();
});

// The hand-over runs over a real HTTP connection, so a destroyed connection is seen as the client sees it.
async function handOver(chunks, { sha256, size, afterChunk } = {}) {
    const bytes = Buffer.concat(chunks);
    const expected = sha256 || SHA(bytes);
    const source = new Readable({ read() {} });
    const inventory = fakeInventory({ resolveFile: () => ({ ok: true, status: 200, stream: source, size: size ?? bytes.length, sha256: expected }) });
    const server = http.createServer(async (req, res) => {
        req.privateAgentIdentity = CALLER;
        const body = await new Promise((resolve) => { const parts = []; req.on('data', (part) => parts.push(part)); req.on('end', () => resolve(Buffer.concat(parts))); });
        await handleWorkspaceProcessesRequest({ req, res, routePlan: plan('request'), body, commitRoutePlan, inventory, audit: () => {} });
        for (const chunk of chunks) {
            source.push(chunk);
            await new Promise((resolve) => setTimeout(resolve, 10));
            afterChunk?.(source);
        }
        source.push(null);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        return await new Promise((resolve) => {
            const client = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/edge/workspace-processes', agent: false }, (response) => {
                const received = [];
                let aborted = false;
                response.on('data', (part) => received.push(part));
                response.on('aborted', () => { aborted = true; });
                response.on('error', () => { aborted = true; });
                response.on('close', () => resolve({ status: response.statusCode, headers: response.headers, received: Buffer.concat(received), aborted: aborted || !response.complete, source }));
            });
            client.on('error', () => resolve({ status: 0, headers: {}, received: Buffer.alloc(0), aborted: true, source }));
            client.end(JSON.stringify(fileRequest(expected)));
        });
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
}

test('a file is sent with its length and digest header, and its bytes have that digest', { timeout: 10_000 }, async () => {
    const chunks = [Buffer.from('#!/bin/sh\n'), Buffer.from('echo marker\n'), Buffer.from('exit 0\n')];
    const result = await handOver(chunks);
    assert.equal(result.status, 200);
    assert.equal(result.aborted, false);
    assert.equal(result.headers['content-type'], 'application/octet-stream');
    assert.equal(Number(result.headers['content-length']), Buffer.concat(chunks).length);
    assert.equal(result.headers['ploinky-file-sha256'], SHA(Buffer.concat(chunks)));
    assert.equal(SHA(result.received), result.headers['ploinky-file-sha256']);
});

test('when the digest of what was read differs, the last chunk is withheld and the connection is destroyed', { timeout: 10_000 }, async () => {
    const chunks = [Buffer.from('first part '), Buffer.from('second part '), Buffer.from('last part')];
    const result = await handOver(chunks, { sha256: SHA(Buffer.from('something else entirely')) });
    assert.equal(result.status, 200);
    assert.equal(result.aborted, true);
    assert.ok(!result.received.includes(Buffer.from('last part')), 'the held-back chunk never leaves');
    assert.ok(result.received.length < Buffer.concat(chunks).length);
    assert.equal(result.source.destroyed, true);
});

test('a source that is closed before its end (monitoring switched off) destroys the connection', { timeout: 10_000 }, async () => {
    const chunks = [Buffer.from('aaaa'), Buffer.from('bbbb'), Buffer.from('cccc')];
    let seen = 0;
    const result = await handOver(chunks, { afterChunk: (source) => { seen += 1; if (seen === 2) source.destroy(); } });
    assert.equal(result.aborted, true);
    assert.ok(result.received.length < 12);
});

test('a source longer than the declared size destroys the connection', { timeout: 10_000 }, async () => {
    const chunks = [Buffer.from('aaaa'), Buffer.from('bbbb')];
    const result = await handOver(chunks, { size: 4 });
    assert.equal(result.aborted, true);
    assert.equal(result.source.destroyed, true);
});

test('an empty file is answered with no body and its digest', { timeout: 10_000 }, async () => {
    const result = await handOver([]);
    assert.equal(result.status, 200);
    assert.equal(result.aborted, false);
    assert.equal(result.received.length, 0);
    assert.equal(result.headers['ploinky-file-sha256'], SHA(Buffer.alloc(0)));
});

// ----- slow and absent readers over a real socket -----

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms = 3000) {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) return false;
        await wait(10);
    }
    return true;
}

// An inventory whose subscription answers a hello and then, synchronously, a burst far larger than any socket buffer.
function burstInventory(count, padBytes = 16 * 1024) {
    const subscriptions = [];
    return {
        subscriptions,
        subscribe({ onRecord }) {
            const subscription = { closed: false, close() { subscription.closed = true; } };
            subscriptions.push(subscription);
            onRecord({ t: 'hello', e: 'ab', s: 0 });
            const pad = 'x'.repeat(padBytes);
            for (let seq = 1; seq <= count; seq += 1) onRecord({ t: 'usage', e: 'ab', s: seq, pad });
            return subscription;
        },
    };
}

async function streamServer({ inventory, options = {}, streams = new Map() }) {
    const responses = [];
    const server = http.createServer(async (req, res) => {
        const instance = String(req.headers['x-test-instance'] || 'i');
        req.privateAgentIdentity = { ...CALLER, instanceId: instance };
        responses.push(res);
        await handleWorkspaceProcessesRequest({
            req, res, routePlan: plan('stream'), body: Buffer.alloc(0), commitRoutePlan, inventory, audit: () => {}, streams, ...options,
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        server, responses, streams, port: server.address().port,
        async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); },
    };
}

// Opens a stream. `read: false` pauses the response at once and never reads it.
function openStream(port, { read = true, instance = 'i' } = {}) {
    return new Promise((resolve, reject) => {
        const request = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/api/edge/workspace-processes?follow=1', agent: false, headers: { 'x-test-instance': instance } }, (response) => {
            const chunks = [];
            let aborted = false;
            // A paused response never emits close; the request's close (its socket closing) settles it then.
            const ended = new Promise((settle) => {
                const done = () => settle({ complete: response.complete && !aborted, body: Buffer.concat(chunks).toString('utf8') });
                response.on('aborted', () => { aborted = true; });
                response.on('error', () => { aborted = true; });
                response.on('close', done);
                request.on('close', done);
            });
            if (read) response.on('data', (chunk) => chunks.push(chunk));
            else response.pause();
            resolve({ request, response, status: response.statusCode, ended });
        });
        request.on('error', (error) => { if (!request.destroyed) reject(error); });
        request.end();
    });
}

test('a stream subscriber that never reads is destroyed after the drain time and its socket is closed', { timeout: 15_000 }, async () => {
    // 32 MiB of records, cut at 16 MiB queued: far more than the socket buffers of both ends can hold.
    const inventory = burstInventory(2000);
    const fixture = await streamServer({ inventory, options: { maxBufferedBytes: 16 * 1024 * 1024, drainMs: 300, leaseCheckMs: 60_000 } });
    // A paused client never notices the server closing its socket; it is destroyed here at the end.
    let clientRequest = null;
    try {
        const client = await openStream(fixture.port, { read: false });
        clientRequest = client.request;
        assert.equal(client.status, 200);
        const [res] = fixture.responses;
        assert.ok(await until(() => res.writableEnded), 'the stream was stopped by the burst');
        const stoppedAt = Date.now();
        assert.equal(res.destroyed, false, 'not destroyed at once');
        await wait(100);
        assert.ok(res.writableLength > 1024 * 1024, `megabytes are still queued for the peer (${res.writableLength})`);
        assert.ok(await until(() => res.destroyed, 5000), 'destroyed after the drain time');
        assert.ok(Date.now() - stoppedAt >= 250, 'not before the drain time');
        assert.ok(await until(() => res.socket === null || res.socket?.destroyed === true), 'the server socket is closed');
        assert.equal(inventory.subscriptions[0].closed, true);
        assert.ok(await until(() => fixture.streams.size === 0), 'the slot is released');
    } finally {
        clientRequest?.destroy();
        await fixture.close();
    }
});

test('a reading subscriber cut by a burst still receives every queued record and a clean end', { timeout: 15_000 }, async () => {
    const inventory = burstInventory(2000);
    const fixture = await streamServer({ inventory, options: { maxBufferedBytes: 64 * 1024, drainMs: 5000, leaseCheckMs: 60_000 } });
    try {
        const client = await openStream(fixture.port);
        const ended = await client.ended;
        assert.equal(ended.complete, true, 'a clean end');
        const lines = ended.body.split('\n').filter(Boolean).map((line) => JSON.parse(line));
        assert.equal(lines[0].t, 'hello');
        assert.ok(lines.length > 2 && lines.length < 2001, `cut by the bound (${lines.length} records)`);
        assert.deepEqual(lines.map((line) => line.s), lines.map((_, index) => index), 'contiguous from the hello: the cursor of the last one is exact');
        assert.equal(fixture.responses[0].writableFinished, true, 'finished, not destroyed');
    } finally {
        await fixture.close();
    }
});

test('a caller instance may hold at most the fixed number of streams; one more is 429 and an ended stream frees its slot', { timeout: 15_000 }, async () => {
    assert.equal(MAX_STREAMS_PER_CALLER, 4);
    const fixture = await streamServer({ inventory: fakeInventory(), options: { leaseCheckMs: 60_000 } });
    const clients = [];
    try {
        for (let index = 0; index < MAX_STREAMS_PER_CALLER; index += 1) {
            const client = await openStream(fixture.port);
            assert.equal(client.status, 200, `stream ${index + 1}`);
            clients.push(client);
        }
        const refused = await openStream(fixture.port);
        assert.equal(refused.status, 429);
        assert.deepEqual(JSON.parse((await refused.ended).body), { ok: false, code: 'too_many_streams' });
        const other = await openStream(fixture.port, { instance: 'another-instance' });
        assert.equal(other.status, 200, 'another caller instance has its own slots');
        clients.push(other);

        clients[0].request.destroy();
        assert.ok(await until(() => fixture.streams.get(['agent:AchillesIDE/securityMonitorAgent', 'i', 'g'].join('\u0000')) === MAX_STREAMS_PER_CALLER - 1), 'the closed stream frees its slot');
        const again = await openStream(fixture.port);
        assert.equal(again.status, 200);
        clients.push(again);
        for (const client of clients) client.request.destroy();
        assert.ok(await until(() => fixture.streams.size === 0), 'every slot is released');
    } finally {
        await fixture.close();
    }
});

// A file source that makes its chunks on demand.
function lazySource(size, chunkBytes = 64 * 1024) {
    let offset = 0;
    return new Readable({
        read() {
            if (offset >= size) { this.push(null); return; }
            const length = Math.min(chunkBytes, size - offset);
            const chunk = Buffer.alloc(length, offset % 251);
            offset += length;
            this.push(chunk);
        },
    });
}

async function fileServer({ size, sha256, options }) {
    const sources = [];
    const responses = [];
    const inventory = fakeInventory({ resolveFile: () => { const stream = lazySource(size); sources.push(stream); return { ok: true, status: 200, stream, size, sha256 }; } });
    const server = http.createServer(async (req, res) => {
        req.privateAgentIdentity = CALLER;
        responses.push(res);
        const body = await new Promise((resolve) => { const parts = []; req.on('data', (part) => parts.push(part)); req.on('end', () => resolve(Buffer.concat(parts))); });
        await handleWorkspaceProcessesRequest({ req, res, routePlan: plan('request'), body, commitRoutePlan, inventory, audit: () => {}, ...options });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        sources, responses, port: server.address().port,
        async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); },
    };
}

// Resolves with the answer; `.request` is the client request, so a test can destroy a paused one.
function requestFile(port, sha256, { read = true } = {}) {
    let request;
    const answer = new Promise((resolve) => {
        request = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/edge/workspace-processes', agent: false }, (response) => {
            const hash = createHash('sha256');
            let bytes = 0;
            let aborted = false;
            response.on('aborted', () => { aborted = true; });
            response.on('error', () => { aborted = true; });
            if (read) response.on('data', (chunk) => { hash.update(chunk); bytes += chunk.length; });
            else response.pause();
            let settled = false;
            const done = () => { if (settled) return; settled = true; resolve({ status: response.statusCode, complete: response.complete && !aborted, bytes, sha256: hash.digest('hex') }); };
            response.on('close', done);
            request.on('close', done);
        });
        request.on('error', () => resolve({ status: 0, complete: false, bytes: 0, sha256: '' }));
        request.end(JSON.stringify(fileRequest(sha256)));
    });
    answer.request = request;
    return answer;
}

function digestOf(size) {
    const hash = createHash('sha256');
    lazySourceChunks(size, (chunk) => hash.update(chunk));
    return hash.digest('hex');
}
function lazySourceChunks(size, each, chunkBytes = 64 * 1024) {
    for (let offset = 0; offset < size; offset += chunkBytes) each(Buffer.alloc(Math.min(chunkBytes, size - offset), offset % 251));
}

test('a file hand-over whose peer stops reading is destroyed after the idle time, with its file stream', { timeout: 15_000 }, async () => {
    const size = 64 * 1024 * 1024;
    const fixture = await fileServer({ size, sha256: 'a'.repeat(64), options: { fileIdleMs: 300 } });
    let paused = null;
    try {
        // The paused client never notices the server closing its socket, so its result is not awaited.
        paused = requestFile(fixture.port, 'a'.repeat(64), { read: false });
        assert.ok(await until(() => fixture.responses[0]?.headersSent), 'the hand-over started');
        const startedAt = Date.now();
        let finished = false;
        fixture.responses[0].on('finish', () => { finished = true; });
        assert.ok(await until(() => fixture.responses[0].destroyed, 5000), 'the response is destroyed');
        assert.ok(Date.now() - startedAt >= 250, 'not before the idle time');
        assert.equal(finished, false, 'the file was never sent whole');
        assert.equal(fixture.sources[0].destroyed, true, 'the file stream is closed');
        assert.ok(await until(() => fixture.responses[0].socket === null || fixture.responses[0].socket?.destroyed === true), 'the server socket is closed');
    } finally {
        paused?.request?.destroy();
        await fixture.close();
    }
});

test('a reading peer receives a large file whole although the idle time is short', { timeout: 15_000 }, async () => {
    const size = 8 * 1024 * 1024 + 123;
    const sha256 = digestOf(size);
    const fixture = await fileServer({ size, sha256, options: { fileIdleMs: 300 } });
    try {
        const answer = await requestFile(fixture.port, sha256);
        assert.equal(answer.status, 200);
        assert.equal(answer.complete, true);
        assert.equal(answer.bytes, size);
        assert.equal(answer.sha256, sha256);
        assert.equal(fixture.sources[0].destroyed, true, 'the file stream is closed after the end');
    } finally {
        await fixture.close();
    }
});

test('closing a GET during inventory initialization leaves no subscription or occupied slot', async () => {
    const res = fakeResponse();
    const inventory = fakeInventory();
    const streams = new Map();
    const init = Promise.withResolvers();
    const pending = call({ res, action: 'stream', method: 'GET', getInventory: () => init.promise, streams });
    res.destroy();
    init.resolve(inventory);
    await pending;
    assert.equal(inventory.subscriptions.length, 0);
    assert.equal(streams.size, 0);
    assert.equal(res.headersSent, false);
});

test('policy mutation rechecks the lease after inventory initialization', async () => {
    const init = Promise.withResolvers();
    let current = true;
    const inventory = fakeInventory();
    const pending = call({ method: 'POST', action: 'request', body: post({ action: 'policy', revision: 1, off: [] }),
        routePlan: plan('request', { planLease: lease({ current: () => current }) }), getInventory: () => init.promise });
    current = false;
    init.resolve(inventory);
    const { res } = await pending;
    assert.equal(res.status, 503);
    assert.deepEqual(inventory.calls, []);
});

test('a pending file occupies its place through cancellation and a late stream is destroyed', async () => {
    const opened = Promise.withResolvers();
    let calls = 0;
    const inventory = fakeInventory({ resolveFile: () => ++calls === 1 ? opened.promise : { ok: false, code: 'unknown_program' } });
    const files = new Map();
    const send = (res) => call({ method: 'POST', action: 'request', body: post(fileRequest()), inventory, res,
        files, maxFilesPerCaller: 1 });
    const first = fakeResponse();
    const pending = send(first);
    await flush();
    assert.equal((await send(fakeResponse())).res.status, 429);
    first.destroy();
    await flush();
    assert.equal((await send(fakeResponse())).res.status, 429, 'opened work still owns the slot');
    const source = new Readable({ read() {} });
    opened.resolve({ ok: true, stream: source, size: 1 });
    await pending;
    assert.equal(source.destroyed, true);
    assert.equal(files.size, 0);
    assert.equal((await send(fakeResponse())).res.status, 404, 'the next request reaches the inventory');
});

test('file lease revocation while the response waits for data aborts the transfer and frees admission', async () => {
    const source = new Readable({ read() {} });
    const inventory = fakeInventory({ resolveFile: () => ({ ok: true, stream: source, size: 1 }) });
    let current = true;
    const files = new Map();
    const { res } = await call({ method: 'POST', action: 'request', body: post(fileRequest()), inventory, files,
        routePlan: plan('request', { planLease: lease({ current: () => current }) }), leaseCheckMs: 5 });
    assert.equal(files.size, 1);
    current = false;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(res.destroyed, true);
    assert.equal(source.destroyed, true);
    assert.equal(files.size, 0);
});
