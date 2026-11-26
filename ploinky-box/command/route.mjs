import path from 'node:path';
import { parseArgs } from 'node:util';

import { PloinkyBoxError } from '../errors.mjs';
import { stripBranchPolicyArgs } from '../../agentlib/branchPolicy.mjs';
import { parseUpdateRequest, UpdateRequestError } from '../../cli/commands/updateRequest.js';

function routeError(message) {
    return new PloinkyBoxError(message, { code: 'PLOINKY_BOX_ARGUMENT_INVALID' });
}

function requireNoArgs(parsed, command) {
    if (parsed.commandArgs.length > 0) {
        throw routeError(`${command}: unexpected trailing argument '${parsed.commandArgs[0]}'`);
    }
    if (parsed.explicitPort !== null) {
        throw routeError(`${command}: --port is not supported`);
    }
    if (parsed.explicitMediaPort !== null) {
        throw routeError(`${command}: --udp-port is not supported`);
    }
}

const DESTROY_DELETE_DATA_USAGE = 'Usage: ploinky destroy --delete-data --confirm-workspace ABSOLUTE_WORKSPACE_PATH';

// Irreversible, so the form is exact. The path is the confirmation; the
// supervisor compares it with the selected workspace.
function routeDestroyDeleteData(parsed) {
    if (parsed.allowHostProcesses?.length) {
        throw routeError('destroy: --allow-host-process is not supported with --delete-data');
    }
    if (parsed.commandArgs.includes('--delete-cache')) {
        throw routeError('destroy: --delete-data already deletes the cache; do not combine it with --delete-cache');
    }
    const args = [...parsed.commandArgs];
    args.splice(args.indexOf('--delete-data'), 1);
    if (args.length !== 2 || args[0] !== '--confirm-workspace' || !path.isAbsolute(args[1])) {
        throw routeError(DESTROY_DELETE_DATA_USAGE);
    }
    return Object.freeze({ kind: 'destroy', deleteCache: false, deleteData: true, confirmWorkspace: args[1] });
}

function routeDestroy(parsed) {
    if (parsed.dryRun) {
        throw routeError('destroy: --dry-run is not supported');
    }
    if (parsed.explicitPort !== null) {
        throw routeError('destroy: --port is not supported');
    }
    if (parsed.explicitMediaPort !== null) {
        throw routeError('destroy: --udp-port is not supported');
    }
    if (parsed.commandArgs.length === 0) {
        return Object.freeze({ kind: 'destroy', deleteCache: false });
    }
    if (parsed.commandArgs.includes('--delete-data')) {
        return routeDestroyDeleteData(parsed);
    }
    if (parsed.commandArgs[0] !== '--delete-cache') {
        throw routeError(`destroy: unexpected trailing argument '${parsed.commandArgs[0]}'`);
    }
    if (parsed.commandArgs.length > 1) {
        const message = parsed.commandArgs[1] === '--delete-cache'
            ? 'destroy: --delete-cache was supplied more than once'
            : `destroy: unexpected trailing argument '${parsed.commandArgs[1]}'`;
        throw routeError(message);
    }
    return Object.freeze({ kind: 'destroy', deleteCache: true });
}

// Saving the host-owned edge input is host work: no Box is needed and no
// routing generation is activated until the next start.
function routeEdge(parsed) {
    if (parsed.dryRun) {
        throw routeError('edge: --dry-run is not supported');
    }
    if (parsed.explicitPort !== null) {
        throw routeError('edge: --port is not supported');
    }
    if (parsed.explicitMediaPort !== null) {
        throw routeError('edge: --udp-port is not supported');
    }
    const [action, source, extra] = parsed.commandArgs;
    if (action !== 'set' || !source) {
        throw routeError('Usage: ploinky edge set FILE|-');
    }
    if (extra !== undefined) {
        throw routeError(`edge set: unexpected trailing argument '${extra}'`);
    }
    return Object.freeze({ kind: 'edge-set', source });
}

const DEBUG_TOKENS = new Set(['--debug', '-d']);
const RECOVERY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function recoveryArgsError(usage) {
    const code = 'PLOINKY_RECOVERY_ARGS_INVALID';
    return new PloinkyBoxError(`${code}: ${usage}`, { code });
}

export function parseWholeRecoveryRequest(commandArgs) {
    const args = commandArgs.filter(arg => !DEBUG_TOKENS.has(arg));
    if (!args.some(arg => /^--(?:preserve-sources|recover-reservation)(?:=|$)/.test(arg))) return null;
    const valid = args[0] === '--preserve-sources'
        && (args.length === 1 || (args.length === 3 && args[1] === '--recover-reservation' && RECOVERY_ID.test(args[2])));
    if (!valid) {
        throw recoveryArgsError('Usage: ploinky restart --preserve-sources [--recover-reservation ID]');
    }
    return Object.freeze({ preserveSources: true, recoverReservation: args[2] ?? null });
}

function routeReservation(parsed) {
    const [action, ...args] = parsed.commandArgs.filter(arg => !DEBUG_TOKENS.has(arg));
    if (parsed.dryRun) throw routeError('reservation: --dry-run is not supported');
    if (action === 'show') {
        const usage = 'Usage: ploinky reservation show [--json] [--run-id RUN]';
        let runId;
        try {
            const { values } = parseArgs({
                args, options: { json: { type: 'boolean' }, 'run-id': { type: 'string' } },
            });
            runId = values['run-id'];
        } catch {
            throw routeError(usage);
        }
        if (runId !== undefined && !RECOVERY_ID.test(runId)) throw routeError(usage);
        return Object.freeze({ kind: 'reservation-show', coreArgv: parsed.forwardingArgv, workflowInspection: Boolean(runId) });
    }
    if (['acquire', 'advance', 'release'].includes(action)) {
        return Object.freeze({
            kind: 'reservation', coreArgv: parsed.forwardingArgv,
            requireRunning: action !== 'acquire', transferReservation: action === 'acquire',
        });
    }
    if (action === 'recover') {
        const flags = new Map([[args[0], args[1]], [args[2], args[3]]]);
        const id = flags.get('--run-id');
        if (args.length !== 4 || flags.get('--kind') !== 'workflow' || !id || !RECOVERY_ID.test(id)) {
            throw recoveryArgsError('Usage: ploinky reservation recover --kind workflow --run-id RUN');
        }
        return Object.freeze({
            kind: 'reservation',
            coreArgv: parsed.forwardingArgv,
            requireRunning: true,
            transferReservation: true,
            recovery: Object.freeze({ kind: 'workflow', id }),
        });
    }
    throw routeError('Usage: ploinky reservation show|acquire|advance|release|recover');
}

// Branch-policy options in their original spelling. Targeted forms forward
// them unchanged to the in-Box core, as the generic route did before.
function branchPolicyArgs(args) {
    const kept = [];
    const list = (args || []).map(String);
    for (let index = 0; index < list.length; index += 1) {
        const arg = list[index];
        if (arg === '--branch' || arg === '--repo-branch' || arg === '--branch-fallback') {
            kept.push(arg, ...(index + 1 < list.length ? [list[index + 1]] : []));
            index += 1;
        } else if (arg.startsWith('--branch=') || arg.startsWith('--repo-branch=')
            || arg.startsWith('--branch-fallback=') || arg === '--reset-repos') {
            kept.push(arg);
        }
    }
    return kept;
}

/**
 * Every non-dry-run update form becomes one typed request, parsed once before
 * any host self-update, Box creation or source mutation. Folder scope
 * containment and its Box spelling are resolved later against the exact
 * workspace identity; only syntax is decided here.
 */
function routeUpdate(parsed, { cwd = process.cwd() } = {}) {
    const agentArgs = parsed.commandArgs.filter(arg => !DEBUG_TOKENS.has(arg));
    if (agentArgs[0]?.toLowerCase() === 'agent') {
        const recovery = agentArgs.some(arg => /^--recover(?:=|$)/.test(arg));
        let request;
        try { request = parseUpdateRequest(agentArgs, { cwd }); }
        catch (error) {
            if (recovery) throw recoveryArgsError('Usage: ploinky update agent --recover OPERATION');
            if (error instanceof UpdateRequestError) {
                throw new PloinkyBoxError(error.message, { code: error.code, cause: error });
            }
            throw error;
        }
        if (request.action === 'operation' || parsed.dryRun) {
            throw routeError('Usage: ploinky update agent REPO/AGENT [--plan [--no-write]] [--fetch] [--json]');
        }
        return Object.freeze({
            kind: request.action === 'plan' ? (request.noWrite ? 'read-only' : 'prepare') : 'agent-update',
            coreArgv: parsed.forwardingArgv,
            ...(request.action === 'plan' ? { agentUpdateHostPreview: true } : {}),
            ...(recovery ? { recovery: Object.freeze({ kind: 'agent-update', id: request.recoveryId }) } : {}),
        });
    }
    if (parsed.dryRun) {
        return Object.freeze({ kind: 'dry-run' });
    }
    const commandArgs = stripBranchPolicyArgs(parsed.commandArgs);
    const extraDebug = commandArgs.some(argument => DEBUG_TOKENS.has(argument));
    const updateArgs = commandArgs.filter(argument => !DEBUG_TOKENS.has(argument));
    const option = updateArgs.find(argument => argument.startsWith('-'));
    if (option) {
        throw routeError(`update: unsupported option '${option}'`);
    }
    let request;
    try {
        request = parseUpdateRequest(updateArgs, { cwd });
    } catch (error) {
        if (error instanceof UpdateRequestError) {
            throw new PloinkyBoxError(error.message, { code: 'PLOINKY_BOX_ARGUMENT_INVALID', cause: error });
        }
        throw error;
    }
    return Object.freeze({
        kind: 'update',
        request,
        debug: parsed.debug.enabled || extraDebug,
        branchPolicyArgs: Object.freeze(branchPolicyArgs(parsed.commandArgs)),
        coreArgv: parsed.forwardingArgv,
    });
}

function routeStatus(parsed) {
    if (parsed.explicitPort !== null) {
        throw routeError('status: --port is not supported');
    }
    if (parsed.explicitMediaPort !== null) {
        throw routeError('status: --udp-port is not supported');
    }
    if (parsed.commandArgs.length > 1
        || (parsed.commandArgs.length === 1 && parsed.commandArgs[0] !== '--verbose')) {
        throw routeError('Usage: status [--verbose]');
    }
    return Object.freeze({
        kind: 'status',
        coreArgv: parsed.forwardingArgv,
    });
}

function routeDiagnose(parsed) {
    if (parsed.dryRun) {
        throw routeError('diagnose: --dry-run is not supported; diagnose runs temporary probes and cleans them up');
    }
    if (parsed.commandArgs.length > 1
        || (parsed.commandArgs.length === 1 && parsed.commandArgs[0] !== '--json')) {
        throw routeError('Usage: ploinky diagnose [--json]');
    }
    return Object.freeze({ kind: 'diagnose', json: parsed.commandArgs[0] === '--json' });
}

function routeRepair(parsed) {
    let dryRun = parsed.dryRun;
    let json = false;
    for (const argument of parsed.commandArgs) {
        if (argument === '--dry-run') {
            if (dryRun) throw routeError('repair: --dry-run was supplied more than once');
            dryRun = true;
        } else if (argument === '--json') {
            if (json) throw routeError('repair: --json was supplied more than once');
            json = true;
        } else {
            throw routeError('Usage: ploinky repair [--dry-run] [--json]');
        }
    }
    return Object.freeze({ kind: 'repair', dryRun, json });
}

export function routeOuterCommand(parsed, options = {}) {
    if (parsed.help || parsed.command === 'help') {
        return Object.freeze({ kind: 'help', topic: parsed.commandArgs });
    }
    if (parsed.command === 'diagnose') {
        return routeDiagnose(parsed);
    }
    if (parsed.command === 'repair') {
        return routeRepair(parsed);
    }
    if (parsed.command === 'status') {
        return routeStatus(parsed);
    }
    if (parsed.command === 'stop') {
        requireNoArgs(parsed, 'stop');
        return Object.freeze({ kind: 'stop' });
    }
    if (['shutdown', 'clean'].includes(parsed.command) && !parsed.dryRun) {
        return Object.freeze({ kind: 'restrict', coreArgv: parsed.forwardingArgv });
    }
    if (parsed.command === 'destroy') {
        return routeDestroy(parsed);
    }
    if (parsed.command === 'edge') {
        return routeEdge(parsed);
    }
    if (parsed.command === 'update') {
        return routeUpdate(parsed, options);
    }
    if (parsed.command === 'reservation') {
        return routeReservation(parsed);
    }
    if (parsed.command === 'sources') {
        if (parsed.dryRun || parsed.commandArgs[0] !== 'digest') {
            throw routeError('Usage: ploinky sources digest --json');
        }
        return Object.freeze({ kind: 'read-only', coreArgv: parsed.forwardingArgv });
    }
    if (parsed.command === 'editable-repo'
        && ['status', 'list', 'digest', 'verify-protected'].includes(parsed.commandArgs[0])) {
        if (parsed.dryRun) throw routeError('Repository inspections do not use --dry-run');
        return Object.freeze({ kind: 'read-only', coreArgv: parsed.forwardingArgv });
    }
    if (parsed.command === 'start') {
        return Object.freeze({
            kind: parsed.dryRun ? 'dry-run' : 'start',
            hostPort: parsed.start.hostPort,
            mediaHostPort: parsed.start.mediaHostPort,
            coreArgv: parsed.start.coreArgv,
        });
    }
    if (parsed.command === 'restart') {
        const recovery = parseWholeRecoveryRequest(parsed.commandArgs);
        return Object.freeze({
            kind: parsed.dryRun ? 'dry-run' : 'restart',
            coreArgv: parsed.forwardingArgv,
            ...(recovery ? { recovery } : {}),
        });
    }
    // Bind changes the host-owned outer publication; it is never forwarded to
    // the in-Box core and its dry run is a read-only host plan.
    if (parsed.command === 'bind') {
        return Object.freeze({
            kind: parsed.dryRun ? 'bind-dry-run' : 'bind',
            mapping: parsed.bind?.mapping ?? null,
        });
    }
    // GPU grants change host-owned Box wiring; like bind they are handled by
    // the host supervisor and never forwarded into the Box. `gpu status` is
    // already read-only, so there is no separate dry run.
    if (parsed.command === 'gpu') {
        if (parsed.dryRun) {
            throw routeError('gpu has no --dry-run; use `ploinky gpu status` to inspect without changes');
        }
        return Object.freeze({
            kind: `gpu-${parsed.gpu.action}`,
            vendor: parsed.gpu.vendor,
            agents: parsed.gpu.agents,
        });
    }
    // Hardware-limits status and clear are host-owned recovery paths; status
    // is read-only and clear needs no router. Neither prepares a Box.
    if (parsed.command === 'limits') {
        if (parsed.dryRun) {
            throw routeError('limits has no --dry-run; use `ploinky limits status` to inspect without changes');
        }
        return Object.freeze({
            kind: `limits-${parsed.limits.action}`,
            agentRef: parsed.limits.agentRef,
            all: parsed.limits.all,
        });
    }
    // Lock recovery is host-only: it inspects and removes host state locks and
    // never prepares a Box. There is nothing to preview without removing.
    if (parsed.command === 'unlock') {
        if (parsed.unlock?.help) return Object.freeze({ kind: 'help', topic: ['unlock'] });
        if (parsed.dryRun) {
            throw routeError('unlock has no --dry-run; it removes only locks whose holder is proven gone or named '
                + 'with --force-holder, and lists everything else');
        }
        if (parsed.allowHostProcesses.length) throw routeError('unlock: --allow-host-process is not supported');
        return Object.freeze({ kind: 'unlock', forceHolder: parsed.unlock.forceHolder });
    }
    if (!parsed.command) {
        return Object.freeze({ kind: parsed.dryRun ? 'dry-run' : 'repl', coreArgv: parsed.forwardingArgv });
    }
    if (['bash', 'shell'].includes(parsed.command)
        || (parsed.command === 'cli' && parsed.commandArgs.length === 0)) {
        return Object.freeze({ kind: parsed.dryRun ? 'dry-run' : 'bash' });
    }
    if (parsed.command === 'cli') {
        return Object.freeze({ kind: parsed.dryRun ? 'dry-run' : 'agent-cli', coreArgv: parsed.forwardingArgv });
    }
    // Logs are observational, so they get their own route instead of the
    // generic one: generic forwarding prepares the Box, which can create,
    // reconcile, or repair it before the command runs.
    if (parsed.command === 'logs') {
        return Object.freeze({
            kind: parsed.dryRun ? 'dry-run' : 'logs',
            coreArgv: parsed.forwardingArgv,
        });
    }
    // The coding sessions menu and the terminals it opens are interactive, so
    // they are forwarded with a TTY like the REPL.
    if (['cs', 'code', 'coding', 'coding-sessions'].includes(parsed.command)) {
        return Object.freeze({
            kind: parsed.dryRun ? 'dry-run' : 'coding-sessions',
            coreArgv: parsed.forwardingArgv,
        });
    }
    // The secret travels on stdin so it never reaches a process argument list.
    const stdinValue = parsed.command === 'var'
        && parsed.commandArgs.length === 2
        && parsed.commandArgs[1] === '--stdin'
        && !parsed.dryRun;
    return Object.freeze({
        kind: parsed.dryRun ? 'dry-run' : 'generic',
        coreArgv: parsed.forwardingArgv,
        ...(stdinValue ? { stdinValue: true } : {}),
    });
}
