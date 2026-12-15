import { sendFile } from './fileResponse.mjs';

import { WORKSPACE_PROCESSES_BODY_MAX_BYTES } from './requestLimits.mjs';
import { REFUSAL_STATUS } from './fileAccess.mjs';

// The private-listener handler of /api/edge/workspace-processes. The route plan and the caller ACL
// (workspaceProcessConsumersOf: the generation's manifests with routerAccess.workspaceProcesses) are already checked
// by authorizePrivateRoutePlan. Nothing here logs a command line, file bytes or the assertion.
//
//   GET  ?follow=1[&after=<epoch>.<sequence>]  newline-delimited records of the inventory, until the caller's lease stops
//                                               being current, the client goes away or the client reads too slowly; at
//                                               most MAX_STREAMS_PER_CALLER at once per caller instance (429 otherwise)
//   POST { action: "policy", revision, off }    the list of agents whose monitoring is off, set by the verified caller
//   POST { action: "file", id, which, sha256 }  the bytes of one eligible file, checked against the requested digest

export { WORKSPACE_PROCESSES_BODY_MAX_BYTES };
// A subscriber whose unsent records pass this is disconnected; it reconnects with its cursor.
export const STREAM_BUFFER_MAX_BYTES = 8 * 1024 * 1024;
export const LEASE_CHECK_MS = 1000;
// After a stream is stopped, what was queued may still be delivered for this long; a response that has not finished by
// then (a peer that stopped reading) is destroyed, which releases its buffer and its socket.
export const STREAM_DRAIN_MS = 5000;
// Open streams per caller instance (agent, instance id and enable generation); one more is refused with 429.
export const MAX_STREAMS_PER_CALLER = 4;
// A file hand-over that makes no progress for this long (a peer that stopped reading) is destroyed with its file stream.
export const FILE_IDLE_MS = 30_000;

const DEFAULT_SCHEDULER = Object.freeze({ setInterval, clearInterval, setTimeout, clearTimeout });
// The open streams of each caller instance in this Router process.
const openStreams = new Map();
const openFiles = new Map();
export const MAX_FILES_PER_CALLER = 4;

// `scanPrivateHome` is optional; the inventory validates every field it receives.
const POLICY_KEYS = new Set(['action', 'revision', 'off', 'scanPrivateHome', 'diskMetrics']);
const FILE_KEYS = new Set(['action', 'id', 'which', 'sha256']);

let shared = null;

// One inventory per Router process, created on first use.
async function routerInventory(routePlan) {
    shared ||= import('./routerInputs.mjs').then((module) => module.createRouterInventory());
    const router = await shared;
    if (routePlan.lease?.isCurrent?.()) router.observe(routePlan.snapshot);
    return router.inventory;
}

async function routerAudit(event, value) {
    try { (await import('../utils/logger.js')).appendLog(event, value); } catch (_) { /* logging never fails a request */ }
}

function sendJson(res, status, value) {
    const body = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
}

function refuse(res, status, code, extra = {}) {
    sendJson(res, status, { ok: false, code, ...extra });
}

function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every((key) => allowed.has(key));
}

function parseBody(body) {
    try {
        const value = JSON.parse(Buffer.from(body || []).toString('utf8'));
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch (_) {
        return null;
    }
}

function callerKey(identity) {
    return [identity?.agentId, identity?.instanceId, identity?.enableGeneration].map((value) => String(value || '')).join('\u0000');
}

// Counts one open stream of a caller; returns the release function (idempotent), or null when the caller is at its cap.
function admitStream(streams, key, limit) {
    const open = streams.get(key) || 0;
    if (open >= limit) return null;
    streams.set(key, open + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const left = (streams.get(key) || 1) - 1;
        if (left > 0) streams.set(key, left);
        else streams.delete(key);
    };
}

function streamRecords({ res, routePlan, inventory, maxBufferedBytes, leaseCheckMs, drainMs, scheduler, release }) {
    const isCurrent = () => routePlan.lease?.isCurrent?.() === true;
    let subscription = null;
    let ending = false;
    let timer = null;
    let drainTimer = null;
    const cleanup = () => {
        if (timer) { scheduler.clearInterval(timer); timer = null; }
        if (drainTimer) { scheduler.clearTimeout(drainTimer); drainTimer = null; }
        subscription?.close();
        release();
    };
    // Ends the answer, letting a reading client receive what is queued; a response that is not finished within the
    // drain time is destroyed.
    const stop = () => {
        if (timer) { scheduler.clearInterval(timer); timer = null; }
        subscription?.close();
        if (res.destroyed || res.writableFinished) return;
        if (!res.writableEnded) res.end();
        if (!res.writableFinished && !drainTimer) {
            drainTimer = scheduler.setTimeout(() => { drainTimer = null; if (!res.writableFinished) res.destroy(); }, drainMs);
            drainTimer?.unref?.();
        }
    };
    // Records can arrive while subscribe() is still running; the stop is always deferred past it.
    const requestStop = () => {
        if (ending) return;
        ending = true;
        queueMicrotask(stop);
    };
    res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
    });
    res.once('close', () => { ending = true; cleanup(); });
    const onRecord = (record) => {
        if (ending || res.writableEnded || res.destroyed) return;
        if (!isCurrent()) { requestStop(); return; }
        res.write(`${JSON.stringify(record)}\n`);
        if (res.writableLength > maxBufferedBytes) requestStop();
    };
    try {
        subscription = inventory.subscribe({ cursor: routePlan.workspaceProcesses?.cursor || null, onRecord });
    } catch (_) {
        ending = true;
        res.destroy();
        cleanup();
        return;
    }
    if (ending || res.destroyed) {
        if (res.destroyed) cleanup();
        return;
    }
    // A quiet stream still ends when the lease does.
    timer = scheduler.setInterval(() => { if (!isCurrent()) requestStop(); }, leaseCheckMs);
    timer?.unref?.();
}

function disconnected(res) {
    return res.destroyed || res.writableEnded || res.socket?.destroyed === true;
}

async function handlePost({ req, res, body, getTarget, current, audit, fileIdleMs, leaseCheckMs, scheduler, files, maxFilesPerCaller }) {
    const caller = req.privateAgentIdentity;
    if (body && Buffer.byteLength(body) > WORKSPACE_PROCESSES_BODY_MAX_BYTES) return refuse(res, 413, 'request_too_large');
    const input = parseBody(body);
    if (input?.action === 'policy') {
        if (!hasOnlyKeys(input, POLICY_KEYS)) return refuse(res, 400, 'invalid_policy');
        const inventory = await getTarget();
        if (disconnected(res)) return;
        if (!current()) return refuse(res, 503, 'edge_generation_changed');
        const { action: _action, ...requested } = input;
        const result = inventory.setPolicy(requested, { setBy: caller.agentId });
        if (!result.ok) return refuse(res, result.status, result.code, result.policy ? { policy: result.policy } : {});
        audit('workspace_processes_policy_set', {
            callerAgentId: caller.agentId, revision: result.policy.revision, off: result.policy.off.length,
        });
        return sendJson(res, 200, { ok: true, policy: result.policy });
    }
    if (input?.action !== 'file' || !hasOnlyKeys(input, FILE_KEYS)) return refuse(res, 400, 'invalid_request');
    const release = admitStream(files, callerKey(caller), maxFilesPerCaller);
    if (!release) return refuse(res, 429, 'too_many_files');
    const controller = new AbortController();
    let pending = true;
    let transferring = false;
    let timer;
    const finish = () => {
        controller.abort();
        if (timer) scheduler.clearInterval(timer);
        res.removeListener('finish', finish);
        res.removeListener('close', finish);
        // Keep in-flight reader work counted until its handle or stream has been returned.
        if (!pending) release();
    };
    res.once('finish', finish);
    res.once('close', finish);
    try {
        const inventory = await getTarget();
        if (controller.signal.aborted || disconnected(res)) return;
        if (!current()) return refuse(res, 503, 'edge_generation_changed');
        let result;
        try {
            result = await inventory.resolveFile({ id: input.id, which: input.which, sha256: input.sha256 }, {
                signal: controller.signal, isCurrent: current,
                onRevoke: () => { if (transferring) res.destroy(); },
            });
        } catch {
            result = { ok: false, code: 'reader_unavailable' };
        }
        if (controller.signal.aborted || disconnected(res) || !current()) {
            result?.stream?.destroy();
            if (!controller.signal.aborted && !disconnected(res)) refuse(res, 503, 'edge_generation_changed');
            return;
        }
        const revoked = result?.refusal?.();
        if (!result?.ok || revoked) {
            result?.stream?.destroy();
            const reason = revoked || result?.code;
            const code = Object.hasOwn(REFUSAL_STATUS, String(reason)) ? reason : 'reader_unavailable';
            const which = input.which === 'exe' || input.which === 'script' ? input.which : 'other';
            audit('workspace_processes_file_refused', { callerAgentId: caller.agentId, which, code });
            return refuse(res, REFUSAL_STATUS[code], code);
        }
        const authorized = () => !controller.signal.aborted && current() && !result.refusal?.();
        audit('workspace_processes_file_sent', { callerAgentId: caller.agentId, which: input.which, bytes: result.size });
        timer = scheduler.setInterval(() => { if (!authorized()) res.destroy(); }, leaseCheckMs);
        timer?.unref?.();
        sendFile(res, result, input.sha256, { idleMs: fileIdleMs, scheduler, authorized });
        transferring = true;
    } finally {
        pending = false;
        if (!transferring || controller.signal.aborted || res.writableFinished || res.destroyed) finish();
    }
}

export async function handleWorkspaceProcessesRequest({
    req, res, routePlan, body, commitRoutePlan,
    inventory = null, getInventory = routerInventory, audit = routerAudit,
    maxBufferedBytes = STREAM_BUFFER_MAX_BYTES, leaseCheckMs = LEASE_CHECK_MS,
    drainMs = STREAM_DRAIN_MS, fileIdleMs = FILE_IDLE_MS,
    maxStreamsPerCaller = MAX_STREAMS_PER_CALLER, streams = openStreams,
    maxFilesPerCaller = MAX_FILES_PER_CALLER, files = openFiles,
    scheduler = DEFAULT_SCHEDULER,
}) {
    const action = routePlan?.workspaceProcesses?.action;
    if (!commitRoutePlan(routePlan)) return refuse(res, 503, 'edge_generation_changed');
    if (!req.privateAgentIdentity?.agentId) return refuse(res, 403, 'caller_required');
    const current = () => routePlan.lease?.isCurrent?.() === true;
    const getTarget = () => inventory || getInventory(routePlan);
    try {
        if (action === 'stream' && req.method === 'GET') {
            const release = admitStream(streams, callerKey(req.privateAgentIdentity), maxStreamsPerCaller);
            if (!release) return refuse(res, 429, 'too_many_streams');
            let closed = false;
            const onClose = () => { closed = true; release(); };
            res.once('close', onClose);
            try {
                const target = await getTarget();
                if (closed || disconnected(res)) { release(); return; }
                return streamRecords({ res, routePlan, inventory: target, maxBufferedBytes, leaseCheckMs, drainMs, scheduler, release });
            } catch (error) {
                release();
                throw error;
            } finally {
                res.removeListener('close', onClose);
            }
        }
        if (action === 'request' && req.method === 'POST') {
            return await handlePost({ req, res, body, getTarget, current, audit, fileIdleMs, leaseCheckMs, scheduler, files, maxFilesPerCaller });
        }
        return refuse(res, 400, 'invalid_request');
    } catch {
        if (disconnected(res)) return;
        if (res.headersSent) { res.destroy(); return; }
        return refuse(res, 503, 'workspace_processes_unavailable');
    }
}
