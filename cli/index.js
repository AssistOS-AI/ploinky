#!/usr/bin/env node

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { showHelp } from './commands/help.js';
import { parseStatusOptions } from './statusOptions.js';
import { bootstrapAgentLibRuntime } from '../agentlib/bootstrap.mjs';
import { parseBranchPolicy, stripBranchPolicyArgs } from '../agentlib/branchPolicy.mjs';
import { agentLibIdentityEquals } from '../agentlib/contract.mjs';
import { fingerprintSource, sourceIdEquals } from '../agentlib/fingerprint.mjs';
import {
    clearTransactionDescriptor,
    readActiveDescriptor,
    readTransactionDescriptor,
    resolveDescriptorSource,
    resolveWorkspaceRoot,
    writeActiveDescriptor,
    writeTransactionDescriptor,
} from '../agentlib/source.mjs';

const AGENTLIB_ACTIVATE_TRANSACTION = '--agentlib-activate-transaction';

// `runCoreCli()` accepts one global debug flag in any position. The read-only
// log dispatch has to recognize the same placement before it can decide whether
// `logs` is the command, but it must not take the initializing core path to do
// it.
function extractGlobalDebugFlag(args) {
    const index = args.findIndex(arg => arg === '--debug' || arg === '-d');
    if (index === -1) return { commandArgs: args, debug: false };
    const commandArgs = [...args];
    commandArgs.splice(index, 1);
    return { commandArgs, debug: true };
}

// Branch policy only narrows the AgentLib selection; a malformed value is
// reported by the command that owns it, so bootstrap treats it as absent rather
// than failing before the command can produce its own message.
function safeBranchPolicy(args) {
    try {
        return parseBranchPolicy(args);
    } catch (_) {
        return null;
    }
}

// Native `ploinky-local` owns only local selections: it has no Box image to
// supply a source, so revalidation is the local checkout's content fingerprint.
function revalidateSelection(selection) {
    const observed = fingerprintSource(selection.sourceDir);
    if (!sourceIdEquals(observed.sourceId, selection.sourceId)
        || observed.fingerprint !== selection.contentFingerprint) {
        const error = new Error(
            `The achillesAgentLib source at ${selection.sourceDir} changed during deployment; active.json was not updated.`,
        );
        error.code = 'PLOINKY_AGENTLIB_SOURCE_CHANGED';
        throw error;
    }
    return selection;
}

function transactionSelection(workspaceRoot) {
    const descriptor = readTransactionDescriptor(workspaceRoot);
    if (!descriptor) throw new Error('No staged achillesAgentLib transaction exists for this workspace.');
    const { sourceDir } = resolveDescriptorSource(descriptor, workspaceRoot);
    const selection = { ...descriptor, sourceDir, workspaceRoot };
    revalidateSelection(selection);
    return selection;
}

function commandFailed(code) {
    return Number.isInteger(code) && code !== 0;
}

function selectionsDiffer(first, second) {
    return !first || !second || !agentLibIdentityEquals(first, second);
}

export async function launchCli(args = process.argv.slice(2), {
    showHelpImpl = showHelp,
    // The runtime shell reaches the Router security path, which resolves
    // achillesAgentLib at module load. Importing it lazily keeps `help` and
    // `logs` loadable without any AgentLib runtime contract at all.
    runOuterRuntimeShellImpl = null,
    statusWorkspaceImpl,
    importCoreImpl = () => import('./main.js'),
    importLogCommandsImpl = () => import('./commands/logCommands.js'),
    importConfigImpl = () => import('./utils/config.js'),
    importForegroundImpl = () => import('./commands/foregroundCommand.js'),
    bootstrapAgentLibImpl = bootstrapAgentLibRuntime,
    spawnActivationImpl = spawnSync,
    writeActiveImpl = writeActiveDescriptor,
    writeTransactionImpl = writeTransactionDescriptor,
    clearTransactionImpl = clearTransactionDescriptor,
    readActiveImpl = readActiveDescriptor,
    input = process.stdin,
    env = process.env,
    errorOutput = process.stderr,
} = {}) {
    const workspaceRoot = resolveWorkspaceRoot({ cwd: process.cwd(), env });
    const restorePreviousDeployment = (error, previous, candidate, action = 'restart') => {
        if (!previous || !selectionsDiffer(previous, candidate)) return false;
        try {
            const { sourceDir, descriptor } = resolveDescriptorSource(previous, workspaceRoot);
            const prior = {
                ...descriptor,
                sourceDir,
                workspaceRoot,
            };
            revalidateSelection(prior);
            writeTransactionImpl(workspaceRoot, prior);
            const rollback = spawnActivationImpl(process.execPath, [
                fileURLToPath(import.meta.url),
                AGENTLIB_ACTIVATE_TRANSACTION,
                action,
            ], { stdio: 'inherit', env: { ...env, PLOINKY_WORKSPACE_ROOT: workspaceRoot } });
            if (rollback?.status !== 0) {
                error.message += `; prior AgentLib rollback failed with status ${String(rollback?.status)}`;
                return false;
            }
            return true;
        } catch (rollbackError) {
            error.message += `; prior AgentLib rollback was unsafe: ${rollbackError.message}`;
            return false;
        }
    };

    if (args[0] === AGENTLIB_ACTIVATE_TRANSACTION) {
        const action = String(args[1] || 'restart');
        if (!['restart', 'commit'].includes(action)) {
            throw new Error(`Unsupported AgentLib transaction activation '${action}'.`);
        }
        const selection = transactionSelection(workspaceRoot);
        await bootstrapAgentLibImpl({
            env,
            cwd: workspaceRoot,
            force: true,
            select: async () => ({ selection, mode: selection.mode }),
        });
        let runCoreCli;
        try {
            if (action === 'restart') {
                ({ runCoreCli } = await importCoreImpl());
                const code = await runCoreCli(['restart']);
                if (commandFailed(code)) throw new Error(`restart failed with status ${code}`);
            }
            revalidateSelection(selection);
            writeActiveImpl(workspaceRoot, selection);
            clearTransactionImpl(workspaceRoot);
            return 0;
        } catch (error) {
            if (runCoreCli) {
                try { await runCoreCli(['stop']); } catch (_) {}
            }
            throw error;
        }
    }

    if (args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
        showHelpImpl(args[0] === 'help' ? args.slice(1) : [], { surface: 'core' });
        return 0;
    }
    const { commandArgs, debug } = extractGlobalDebugFlag(args);
    if (commandArgs[0] === 'reservation') {
        if (commandArgs[1] === 'show') {
            const { requireInitializedWorkspace } = await import('./commands/bootstrapPolicy.mjs');
            requireInitializedWorkspace(workspaceRoot);
        }
        // Host-enter must precede any bootstrap capable of preparing sources.
        const { runReservationCommand } = await import('./commands/reservationCommand.js');
        return runReservationCommand(commandArgs.slice(1));
    }
    if (commandArgs[0] === 'status') {
        const statusOptions = parseStatusOptions(commandArgs.slice(1), { debug });
        // Status reports the selected AgentLib source, so it needs the runtime
        // contract — but in read-only mode, which never clones, fetches, or
        // creates workspace state.
        await bootstrapAgentLibImpl({ env, readOnly: true });
        const renderStatus = statusWorkspaceImpl
            || (await import('./utils/status.js')).statusWorkspace;
        await renderStatus(statusOptions);
        return 0;
    }
    if (args.length === 1 && args[0] === 'cli') {
        // Keep this boundary lighter than the core command graph. Outside the
        // managed Box, runtimeShell owns the precise "requires the managed
        // runtime" failure; inside it, the Box entrypoint already established
        // and validated the AgentLib contract before this process starts.
        const runShell = runOuterRuntimeShellImpl
            || (await import('./sandbox/runtimeShell.js')).runOuterRuntimeShell;
        return runShell();
    }
    // Logs are observational, so they bypass dependency assertion, environment
    // initialization, and repository bootstrap. Stdout carries only log bytes;
    // every informational message goes to stderr.
    if (commandArgs[0] === 'logs') {
        if (debug) {
            const { setDebugMode } = await importConfigImpl();
            setDebugMode(true);
            errorOutput.write('[INFO] Debug mode enabled.\n');
        }
        const { runLogCommand } = await importLogCommandsImpl();
        // A follower runs until the operator interrupts it, so the coordinator
        // owns SIGINT/SIGTERM for the whole command and maps them to 130/143
        // only after the follower has released its child and descriptors.
        const { getForegroundCommandCoordinator } = await importForegroundImpl();
        const coordinator = getForegroundCommandCoordinator();
        const running = coordinator.run(({ signal }) => runLogCommand(commandArgs, { signal }));
        if (env.PLOINKY_BOX_LOG_STREAM !== '1') return (await running).code;

        const onEof = () => coordinator.cancel();
        input.once?.('end', onEof);
        input.once?.('close', onEof);
        input.resume?.();
        try {
            return (await running).code;
        } finally {
            input.removeListener?.('end', onEof);
            input.removeListener?.('close', onEof);
        }
    }
    const { commandIsReadOnlyInspection, commandPreservesSources, requireInitializedWorkspace } =
        await import('./commands/bootstrapPolicy.mjs');
    let agentUpdate = null;
    if (commandArgs[0]?.toLowerCase() === 'update') {
        const { isAgentUpdateCommand, parseUpdateRequest } = await import('./commands/updateRequest.js');
        if (isAgentUpdateCommand(commandArgs)) agentUpdate = parseUpdateRequest(commandArgs.slice(1));
    }
    if (agentUpdate || commandIsReadOnlyInspection(commandArgs) || commandPreservesSources(commandArgs)) {
        requireInitializedWorkspace(workspaceRoot);
        await bootstrapAgentLibImpl({ env, readOnly: true });
        const { runCoreCli } = await importCoreImpl();
        return runCoreCli(args, { agentUpdate });
    }
    // Establish the achillesAgentLib runtime contract before importing any core
    // module. Outside the Box this selects the one local workspace source;
    // inside the Box it only validates the source the host supervisor selected. Help, logs, and single-word status returned
    // above, so they stay free of any clone or fetch side effect.
    const branchPolicy = ['restart', 'update'].includes(commandArgs[0])
        ? parseBranchPolicy(args)
        : safeBranchPolicy(args);
    const bootstrap = (await bootstrapAgentLibImpl({ env, branchPolicy }))
        || { owned: false, selection: null };
    const { runCoreCli } = await importCoreImpl();
    const effectiveArgs = ['restart', 'update'].includes(commandArgs[0])
        ? stripBranchPolicyArgs(args)
        : args;
    const previous = bootstrap.owned ? readActiveImpl(workspaceRoot) : null;

    // Direct-core update: the exit status comes from the records, and the
    // AgentLib activation child runs only when every required input is
    // verified. A blocked activation leaves active.json and the staged
    // transaction untouched and is reported with its blocking records.
    const finishUpdateCommand = async (updateResult) => {
        const transition = bootstrap.owned ? updateResult.agentLib : null;
        if (!transition?.selection) return updateResult.exitCode;
        if (!updateResult.activationAllowed) {
            const blocking = updateResult.blockedBy
                .map(entry => `${entry.phase} ${entry.id} (${entry.outcome}${entry.code ? `, ${entry.code}` : ''})`)
                .join('; ');
            errorOutput.write(`achillesAgentLib activation is pending: blocked by ${blocking}.\n`);
            return updateResult.exitCode || 1;
        }
        writeTransactionImpl(workspaceRoot, transition.selection);
        const registryModule = await import('./utils/agentRegistrySnapshot.js');
        const registry = registryModule.readAgentRegistrySnapshot({ workspaceRoot });
        const configured = Boolean(registry?._config?.static?.agent && registry?._config?.static?.port);
        const action = configured ? 'restart' : 'commit';
        const activation = spawnActivationImpl(process.execPath, [
            fileURLToPath(import.meta.url),
            AGENTLIB_ACTIVATE_TRANSACTION,
            action,
        ], {
            stdio: 'inherit',
            env: { ...env, PLOINKY_WORKSPACE_ROOT: workspaceRoot },
        });
        const succeeded = activation?.status === 0;
        const { createOperationRecord } = await import('./commands/updateOutcome.js');
        const { appendUpdateRecords } = await import('./commands/updateRecords.js');
        const finalResult = appendUpdateRecords(updateResult, [createOperationRecord({
            phase: 'activation',
            id: 'achillesAgentLib',
            outcome: succeeded ? 'changed' : 'failed',
            attempted: true,
            required: true,
            code: succeeded ? action : 'activation-failed',
            reason: succeeded
                ? `achillesAgentLib activation ${action} completed`
                : `achillesAgentLib activation failed with status ${String(activation?.status)}`,
        })]);
        const summary = `achillesAgentLib activation: ${succeeded ? `${action} completed` : 'failed'}; `
            + `final update status: ${finalResult.status} (exit ${finalResult.exitCode}).\n`;
        if (succeeded) {
            if (finalResult.exitCode) errorOutput.write(summary);
            else process.stdout.write(summary);
            return finalResult.exitCode;
        }
        errorOutput.write(summary);
        const activationError = new Error(
            `achillesAgentLib activation failed with status ${String(activation?.status)}; active.json was not advanced.`,
        );
        activationError.result = finalResult;
        restorePreviousDeployment(
            activationError,
            transition.previous || previous,
            transition.selection,
            action,
        );
        throw activationError;
    };
    let result;
    try {
        result = await runCoreCli(effectiveArgs, { agentLibBranchPolicy: branchPolicy });
        if (commandFailed(result)) {
            throw new Error(`${commandArgs[0] || 'command'} failed with status ${result}`);
        }
    } catch (error) {
        // A graph/readiness failure deliberately leaves the diagnostic Router
        // running with its edge generation inactive. Tear it down here only
        // when this command displaced a different committed AgentLib source
        // that must be restored.
        if (bootstrap.owned
            && ['start', 'restart'].includes(commandArgs[0])
            && previous
            && selectionsDiffer(previous, bootstrap.selection)) {
            try { await runCoreCli(['stop']); } catch (_) {}
            restorePreviousDeployment(error, previous, bootstrap.selection);
        }
        throw error;
    }

    if (commandArgs[0] === 'update') {
        // Loaded lazily: help, logs and bare `cli` must not load core modules.
        const { isUpdateResult } = await import('./commands/updateOutcome.js');
        if (isUpdateResult(result)) return finishUpdateCommand(result);
    }

    if (!bootstrap.owned) return result;

    if (['start', 'restart'].includes(commandArgs[0])) {
        try {
            revalidateSelection(bootstrap.selection);
            writeActiveImpl(workspaceRoot, bootstrap.selection);
            return result;
        } catch (error) {
            try { await runCoreCli(['stop']); } catch (_) {}
            // A different prior source can be restored only when its exact old
            // identity and content still exist.
            restorePreviousDeployment(error, previous, bootstrap.selection);
            throw error;
        }
    }

    // Results without the structured update schema keep the previous
    // activation behavior.
    const updateTransition = commandArgs[0] === 'update' ? result?.agentLib : null;
    if (!updateTransition?.selection) return result;

    writeTransactionImpl(workspaceRoot, updateTransition.selection);
    const registryModule = await import('./utils/agentRegistrySnapshot.js');
    const registry = registryModule.readAgentRegistrySnapshot({ workspaceRoot });
    const configured = Boolean(registry?._config?.static?.agent && registry?._config?.static?.port);
    const activationArgs = [
        fileURLToPath(import.meta.url),
        AGENTLIB_ACTIVATE_TRANSACTION,
        configured ? 'restart' : 'commit',
    ];
    const activation = spawnActivationImpl(process.execPath, activationArgs, {
        stdio: 'inherit',
        env: { ...env, PLOINKY_WORKSPACE_ROOT: workspaceRoot },
    });
    if (activation?.status === 0) return result;

    const activationError = new Error(
        `achillesAgentLib activation failed with status ${String(activation?.status)}; active.json was not advanced.`,
    );
    const priorDescriptor = updateTransition.previous || previous;
    restorePreviousDeployment(
        activationError,
        priorDescriptor,
        updateTransition.selection,
        configured ? 'restart' : 'commit',
    );
    throw activationError;
}

const entryPoint = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (entryPoint === fileURLToPath(import.meta.url)) {
    launchCli().then(code => {
        if (Number.isInteger(code)) process.exitCode = code;
    }).catch(error => {
        console.error('❌ Error: ' + error.message);
        process.exitCode = 1;
    });
}
