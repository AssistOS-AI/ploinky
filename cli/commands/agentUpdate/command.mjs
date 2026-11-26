import { randomBytes } from 'node:crypto';
import { AGENT_UPDATE_HOST_PREVIEW_ENV, parseAgentUpdateRef } from '../updateRequest.js';
import { writeCoreResult } from '../coreResult.js';
import { PLOINKY_WORKSPACE_ROOT } from '../../utils/config.js';
import { requireInitializedWorkspace } from '../bootstrapPolicy.mjs';
import { sanitizeControlDiagnosticText } from '../../utils/diagnosticText.js';

const UPDATE_EXITS = new Set([0, 1, 3, 4, 5]);

export function printAgentUpdateResult(result, {
    json = false,
    write = text => process.stdout.write(text),
    writeError = text => process.stderr.write(text),
} = {}) {
    if (json) {
        const publicResult = { ...result };
        delete publicResult.hostContinuation;
        write(`${JSON.stringify(publicResult)}\n`);
        return;
    }
    const output = result.exit ? writeError : write;
    output(`Agent update ${result.outcome}${result.restartScope ? ` (${result.restartScope})` : ''}.\n`);
    if (result.plan) write(`${JSON.stringify(result.plan, null, 2)}\n`);
    if (result.recoveryId) writeError(`Recover with: ploinky update agent --recover ${result.recoveryId}\n`);
    for (const warning of result.warnings || []) writeError(`${warning}\n`);
    if (result.windowPaths?.length) writeError(`Launch window: ${sanitizeControlDiagnosticText(result.windowPaths.join(', '))}\n`);
}

export async function runAgentUpdateCommand(request, {
    env = process.env,
    workspaceRoot = PLOINKY_WORKSPACE_ROOT,
    write = text => process.stdout.write(text),
    writeError = text => process.stderr.write(text),
    loadRunner = () => import('./runner.mjs'),
    publishCoreResult = writeCoreResult,
    makeOperationId = () => randomBytes(16).toString('hex'),
} = {}) {
    requireInitializedWorkspace(workspaceRoot);
    if (request.action === 'operation') {
        const { runAgentUpdateWorker } = await import('../../server/agentUpdateSpawner.mjs');
        return runAgentUpdateWorker(request.operationId, { workspaceRoot, loadRunner });
    }
    const forHost = (request.action === 'apply' || request.action === 'recover')
        && Boolean(env.PLOINKY_HOST_MUTATION_TOKEN);
    const hostPreview = request.action === 'plan' && env[AGENT_UPDATE_HOST_PREVIEW_ENV] === '1';
    const operationId = request.recoveryId || (forHost ? makeOperationId() : null);
    const stdout = process.stdout.write;
    if (request.json) process.stdout.write = process.stderr.write.bind(process.stderr);
    let result;
    try {
        const { runAgentUpdate } = await loadRunner();
        result = await runAgentUpdate({
            ...(request.agentRef ? parseAgentUpdateRef(request.agentRef) : {}),
            plan: request.plan, noWrite: request.noWrite, fetch: request.fetch,
            ...(request.recoveryId ? { recover: request.recoveryId } : {}),
            ...(operationId ? { operationId } : {}),
            requestSource: 'cli',
            viaHost: forHost || hostPreview,
        });
    } finally {
        if (request.json) process.stdout.write = stdout;
    }
    if (!UPDATE_EXITS.has(result?.exit)) throw new Error('Agent update returned an invalid exit status.');
    const { hostContinuation } = result;
    if (hostContinuation && (!forHost || !env.PLOINKY_UPDATE_OPERATION)) {
        throw new Error('Agent update returned a host continuation outside its private transport.');
    }
    if (forHost) {
        publishCoreResult('agent-update', {
            exitCode: result.exit,
            restartScope: result.restartScope ?? null,
            codeActivated: result.codeActivated === true,
            operationId,
            hostContinuation: hostContinuation ?? null,
        }, { workspaceRoot, nonce: env.PLOINKY_UPDATE_OPERATION });
    }
    // The exact host continuation must attest the final Box and graph before
    // the user sees a terminal outcome.
    if (hostContinuation) return result.exit;
    printAgentUpdateResult(result, { json: request.json, write, writeError });
    return result.exit;
}
