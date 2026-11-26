import { isDeepStrictEqual } from 'node:util';
import { PolicyStateRepository } from '../../server/policy/PolicyStateRepository.js';
export { assertStoppedRuntimeKeys, restoreStoppedRuntimeKeys } from './stoppedRuntimes.mjs';

export function readPolicyEntries() {
    const snapshot = new PolicyStateRepository().snapshot();
    if (!snapshot.ok) throw new Error('policy_state_unreadable');
    return snapshot.state.mcpTools;
}

const policyKey = entry => JSON.stringify([entry.agent, entry.tool]);

// Admission fences policy writers throughout the operation. Preserve all
// pre-existing entries and require exact values before deleting our additions.
export function addedPolicyEntries(before, current) {
    const existing = new Set(before.map(policyKey));
    return current.filter(entry => !existing.has(policyKey(entry)) && entry.source === 'mcp-config'
        && entry.createdBy === 'router:boot');
}

export function restorePolicyEntries(additions) {
    if (!additions.length) return;
    const owned = new Map(additions.map(entry => [policyKey(entry), entry]));
    new PolicyStateRepository().mutate(state => {
        state.mcpTools = state.mcpTools.filter(entry => {
            const added = owned.get(policyKey(entry));
            if (!added) return true;
            if (!isDeepStrictEqual(entry, added)) throw new Error('policy_entry_changed');
            return false;
        });
        return state;
    }, { operation: 'policy-bootstrap' });
}

export async function planDependency(dep) {
    const { previewAgentEnable } = await import('../../utils/agents.js');
    const args = { agentName: dep.agentRef, aliasParam: dep.alias || undefined, authOptions: { profile: dep.profile || undefined } };
    const { plan, predecessor } = previewAgentEnable(args);
    if (predecessor) throw new Error('dependency_already_enabled');
    return { key: plan.containerName, repo: plan.repoName, args };
}

export async function enableDependency({ key, args }, beforeStart, expectedImageId) {
    const { enableAgent } = await import('../../utils/agents.js');
    const result = await enableAgent(args.agentName, undefined, undefined, args.aliasParam, undefined, { ...args.authOptions, preserveSources: true, beforeStart, expectedImageId });
    if (result?.containerName !== key) throw new Error('dependency_identity_changed');
}

export async function disableDependency(key) {
    const { disableAgent } = await import('../../utils/agents.js');
    await disableAgent(key);
}

export async function restartConsumers({ plan, launchKeys, images, onPreparedIdentity, beforeStart, beforeDowntime,
    onRuntimeLaunch, originallyStopped, stopped,
}) {
    const { restartEnabledAgent, restartWorkspace } = await import('../agentRestart.js');
    const options = { preserveSources: true, beforeStart, beforeDowntime, onPreparedIdentity };
    if (plan.kind === 'whole') return restartWorkspace({ ...options, expectedImages: images, expectedConsumerKeys: launchKeys,
        rollbackStoppedKeys: stopped.length ? stopped : undefined, onRuntimeLaunch, originallyStopped });
    for (const key of launchKeys) {
        const recordLaunch = originallyStopped.includes(key) ? onRuntimeLaunch : undefined;
        await restartEnabledAgent(key, { ...options, expectedImageId: images[key], onRuntimeLaunch: recordLaunch });
    }
}
