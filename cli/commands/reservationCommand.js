import { parseArgs } from 'node:util';
import {
    acquireReservation, advanceReservation, enterHostMutation, exitHostMutation,
    markReservationRecoveryIfForeign, rebindReservation, recoverReservation,
    releaseReservation, showReservation,
} from '../utils/runtime/mutationAdmission.mjs';
import { inspectWorkspaceStartLock } from '../utils/runtime/maintenanceLocks.js';

const string = { type: 'string' };
const commands = {
    acquire: { kind: string, 'run-id': string, 'op-id': string, instance: { ...string, multiple: true } },
    recover: { kind: string, 'run-id': string },
    advance: {},
    release: { owner: { type: 'boolean' } },
    show: { json: { type: 'boolean' }, 'run-id': string },
    'host-enter': { marker: string, generation: string, recover: string, 'after-quiescence': { type: 'boolean' } },
    'host-exit': { marker: string },
    rebind: { generation: string, 'after-quiescence': { type: 'boolean' } },
    'mark-recovery': { reason: string },
    'finish-agent-update': { 'op-id': string, graph: string, json: { type: 'boolean' } },
};

function required(values, name) {
    if (!values[name]) throw new Error(`reservation requires --${name}`);
    return values[name];
}

async function dispatch(command, values, positionals) {
    switch (command) {
        case 'finish-agent-update': {
            const { finishHostAgentUpdate } = await import('./agentUpdate/runner.mjs');
            const opId = required(values, 'op-id');
            const result = await finishHostAgentUpdate(opId, required(values, 'graph'));
            const { writeCoreResult } = await import('./coreResult.js');
            writeCoreResult('agent-update', { exitCode: result.exit, operationId: opId,
                restartScope: result.restartScope, codeActivated: result.codeActivated });
            return result;
        }
        case 'acquire':
            return acquireReservation({
                kind: required(values, 'kind'), runId: values['run-id'], opId: values['op-id'],
                instanceSet: values.instance || [], inspectLease: inspectWorkspaceStartLock,
            });
        case 'advance':
            if (positionals.length !== 1) throw new Error('Usage: reservation advance mutating|settled');
            return advanceReservation(positionals[0]);
        case 'release':
            required(values, 'owner');
            return releaseReservation();
        case 'recover':
            if (values.kind !== 'workflow') throw new Error('reservation recover requires --kind workflow');
            return recoverReservation({ kind: 'workflow', runId: required(values, 'run-id'), inspectLease: inspectWorkspaceStartLock });
        case 'host-enter':
            return enterHostMutation({
                markerId: required(values, 'marker'), generation: required(values, 'generation'), recovery: values.recover,
                afterQuiescence: values['after-quiescence'],
            });
        case 'host-exit':
            return exitHostMutation({ markerId: required(values, 'marker') });
        case 'rebind':
            return rebindReservation({ generation: required(values, 'generation'), afterQuiescence: values['after-quiescence'] });
        case 'mark-recovery':
            return markReservationRecoveryIfForeign({ reason: required(values, 'reason') });
        case 'show':
            return showReservation({ workflowRunId: values['run-id'], includeClaims: true });
    }
}

/**
 * Workflow steps export the reservationId and tokenFile returned by acquire
 * or recover as PLOINKY_RESERVATION_ID and PLOINKY_RESERVATION_TOKEN_FILE.
 * Only the serialized full deploy supplies PLOINKY_WORKFLOW_ROLE=full-deploy
 * for show --run-id during drift admission and for recover after drift
 * admission passes, before the first mutation.
 * The host dispatcher forwards that context explicitly. The workflow owns its
 * concurrency group and must keep product jobs out of this recovery entry.
 */
export async function runReservationCommand([command, ...args], { write = text => process.stdout.write(text) } = {}) {
    if (!Object.hasOwn(commands, command)) throw new Error('Unknown reservation command');
    const { values, positionals } = parseArgs({
        args, options: commands[command], allowPositionals: command === 'advance', strict: true,
    });
    try {
        const result = await dispatch(command, values, positionals);
        if (command === 'finish-agent-update') {
            const { printAgentUpdateResult } = await import('./agentUpdate/command.mjs');
            printAgentUpdateResult(result, { json: values.json, write });
            return result.exit;
        }
        write(`${JSON.stringify(result ?? null)}\n`);
        return command === 'release' && result?.released === false ? 1 : 0;
    } catch (error) {
        if (['host-enter', 'rebind'].includes(command) && error.code === 'PLOINKY_BOX_MUTATION_RESERVED') {
            write(`${JSON.stringify({ error: error.code, reason: error.reason ?? null, reservationId: error.reservationId ?? null })}\n`);
        }
        if (error.code && !error.message.includes(error.code)) error.message = `${error.code}: ${error.message}`;
        throw error;
    }
}

// Stop remains usable with damaged admission state. A subsequent Box generation
// independently makes any unrebound reservation require recovery.
export function markBeforeTeardown(reason) {
    try {
        markReservationRecoveryIfForeign({ reason });
    } catch (error) {
        console.error(`[${reason}] Could not mark the mutation reservation: ${error.code || error.message}`);
    }
}
