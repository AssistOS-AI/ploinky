import fs from 'node:fs';
import path from 'node:path';

export function commandIsReadOnlyInspection([command, subcommand] = [], agentUpdate = null) {
    if (agentUpdate) return agentUpdate.plan && agentUpdate.noWrite;
    if (command === 'editable-repo') return ['list', 'status', 'digest', 'verify-protected'].includes(subcommand);
    return (command === 'sources' && subcommand === 'digest') || (command === 'reservation' && subcommand === 'show');
}

export function commandPreservesSources(args) {
    return ['start', 'restart'].includes(args[0]) && args.includes('--preserve-sources');
}

export function requireInitializedWorkspace(workspaceRoot) {
    let workspace;
    try { workspace = fs.lstatSync(path.join(workspaceRoot, '.ploinky')); } catch {}
    if (!workspace?.isDirectory()) {
        throw new Error('This command requires an initialized Ploinky workspace.');
    }
}
