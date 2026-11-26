import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isInsideBox } from '../../ploinky-box/lib/boxMarker.mjs';
import { assertPrivateDirectoryIfPresent, ensurePrivateDirectory } from '../../ploinky-box/privateStateFiles.mjs';
import { readCurrentIdentity, recordedOwnerIsDead } from '../utils/runtime/admission/state.mjs';
import { AGENT_UPDATE_WORKER_ID_ENV, agentUpdateWorkerEnvironment } from './agentUpdateWorkerEnvironment.mjs';
import { createAgentUpdateFiles } from './agentUpdateOperationFiles.mjs';
import { projectAgentUpdatePlan, projectAgentUpdateResult } from './agentUpdateResponse.mjs';
import { parseAgentUpdateRef } from '../commands/updateRequest.js';
import { writeDurableLogRecord } from './utils/logger.js';

const core = fileURLToPath(new URL('../index.js', import.meta.url));
const logState = { subject: 'Router agent update log', stateError: message => new Error(message) };

export function agentUpdateFailure(outcome, details = {}) {
    return { ok: false, exit: 1, outcome, plan: null, restartScope: null, metadata: null,
        codeActivated: false, warnings: [], ...details };
}

function workerError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

export function edgeIdentity(lease) {
    if (!lease?.id || !lease.activationId || typeof lease.commit !== 'function' || lease.commit() !== true) {
        throw workerError('edge_generation_changed');
    }
    return { id: lease.id, activationId: lease.activationId, effectiveRevision: lease.effective?.revision ?? null };
}

function openLog(logs, operationId) {
    if (!assertPrivateDirectoryIfPresent(fs, logs, logState)) ensurePrivateDirectory(fs, logs, logState);
    return fs.openSync(path.join(logs, `agent-update-${operationId}.log`), 'wx', 0o600);
}

export function createAgentUpdateSpawner({
    workspaceRoot,
    files = createAgentUpdateFiles(workspaceRoot),
    spawnChild = spawn,
    insideBox = isInsideBox,
    readIdentity = readCurrentIdentity,
    environment = agentUpdateWorkerEnvironment,
} = {}) {
    return {
        takeRate: caller => files.takeRate(caller),
        read(operationId, caller) {
            const status = files.read(operationId, caller);
            if (!status || status.result) return status?.result ?? null;
            const current = readIdentity();
            if (status.owner?.runtime !== current.runtime || recordedOwnerIsDead(status.owner, current)) {
                return agentUpdateFailure('agent_update_worker_lost', { recoveryId: operationId });
            }
            return pendingAgentUpdate(operationId);
        },
        async run({ request, caller, lease, onWhole, agentClaim }) {
            if (!insideBox()) throw workerError('not_in_box');
            const operationId = randomBytes(16).toString('hex');
            const env = environment({ workspaceRoot, operationId });
            const edge = edgeIdentity(lease);
            files.begin(operationId, caller, request, edge, readIdentity(), agentClaim);
            let child;
            try {
                const logDir = path.join(workspaceRoot, '.ploinky', 'logs');
                const log = openLog(logDir, operationId);
                try {
                    if (agentClaim) {
                        const recorded = writeDurableLogRecord('agent_update_requested', {
                            operationId, repo: request.repo, agent: request.agent, preview: request.plan,
                            callerPrincipal: agentClaim.callerPrincipal, onBehalfOf: agentClaim.onBehalfOf,
                        }, { logDir, logPath: path.join(logDir, 'router.log') });
                        if (!recorded) throw new Error('Could not record the agent update claim in the Router log.');
                    }
                    child = spawnChild(process.execPath, [core, 'update', 'agent', '--operation', operationId], {
                        cwd: workspaceRoot, env, detached: true, stdio: ['ignore', log, log, 'ipc'],
                    });
                } finally {
                    fs.closeSync(log);
                }
            } catch {
                const result = agentUpdateFailure('agent_update_worker_unavailable');
                files.finish(operationId, result);
                return result;
            }
            // Every exit is reconciled against the result this worker wrote
            // before it disconnected. The process group is independent from
            // Router teardown and HTTP request cancellation.
            child.unref();
            return new Promise(resolve => {
                let finish = false;
                const completed = () => {
                    if (finish) return;
                    finish = true;
                    try {
                        const result = files.read(operationId, caller)?.result;
                        if (result) resolve(result);
                        else {
                            const lost = agentUpdateFailure('agent_update_worker_lost', { recoveryId: operationId });
                            files.finish(operationId, lost);
                            resolve(lost);
                        }
                    } catch { resolve(agentUpdateFailure('agent_update_worker_unavailable')); }
                };
                child.once('error', completed);
                child.once('exit', completed);
                child.on('message', message => {
                    if (message?.type !== 'whole' || message.operationId !== operationId) return;
                    void Promise.resolve()
                        .then(() => onWhole?.(pendingAgentUpdate(operationId, message.plan)))
                        .finally(() => {
                            if (child.connected) child.send({ type: 'continue', operationId }, () => {});
                        }).catch(() => {});
                });
            });
        },
    };
}

export function pendingAgentUpdate(operationId, plan = null) {
    return { ok: true, exit: null, outcome: 'running', plan, restartScope: plan?.kind ?? null,
        metadata: null, codeActivated: false, warnings: [], operationId };
}

function waitForWholeResponse(operationId, plan, channel) {
    if (!channel.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
        function finish(error) {
            clearTimeout(timeout);
            channel.removeListener('message', onMessage);
            channel.removeListener('disconnect', disconnected);
            if (error) reject(error);
            else resolve();
        }
        function onMessage(message) {
            if (message?.type === 'continue' && message.operationId === operationId) finish();
        }
        const disconnected = () => finish();
        const timeout = setTimeout(() => finish(workerError('agent_update_response_timeout')), 10_000);
        channel.on('message', onMessage);
        channel.once('disconnect', disconnected);
        channel.send({ type: 'whole', operationId, plan }, error => {
            if (error) finish();
        });
    });
}

export async function runAgentUpdateWorker(operationId, {
    workspaceRoot,
    channel = process,
    files = createAgentUpdateFiles(workspaceRoot),
    insideBox = isInsideBox,
    readIdentity = readCurrentIdentity,
    loadRunner = () => import('../commands/agentUpdate/runner.mjs'),
    readEdge = async () => (await import('../sandbox/edgeGeneration.js')).captureEdgeRoutingLease(),
} = {}) {
    if (!insideBox() || !channel.connected || channel.env?.[AGENT_UPDATE_WORKER_ID_ENV] !== operationId) {
        throw workerError('agent_update_worker_authority_required');
    }
    const job = files.take(operationId, readIdentity());
    if (!job) throw workerError('agent_update_worker_request_unavailable');
    const verifyEdge = async () => {
        const observed = edgeIdentity(await readEdge());
        if (observed.id !== job.edge.id || observed.activationId !== job.edge.activationId
            || observed.effectiveRevision !== job.edge.effectiveRevision) throw workerError('edge_generation_changed');
    };
    let result;
    try {
        await verifyEdge();
        const { runAgentUpdate } = await loadRunner();
        const { repo, agent, plan, requestSource } = job.request || {};
        if (!['agent', 'browser'].includes(requestSource) || typeof plan !== 'boolean') {
            throw new Error('Invalid Router agent update request.');
        }
        result = await runAgentUpdate({
            ...parseAgentUpdateRef(`${repo}/${agent}`), plan, fetch: false, noWrite: false, operationId, requestSource,
        }, {
            beforeMutation: async plan => {
                await verifyEdge();
                if (plan?.kind === 'whole') await waitForWholeResponse(operationId, projectAgentUpdatePlan(plan), channel);
                await verifyEdge();
            },
        });
    } catch (error) {
        const outcome = ['edge_generation_changed', 'agent_update_response_timeout'].includes(error?.code)
            ? error.code : 'agent_update_worker_failed';
        result = agentUpdateFailure(outcome);
    }
    files.finish(operationId, projectAgentUpdateResult(result));
    if (channel.connected) channel.disconnect();
    return result.exit;
}
