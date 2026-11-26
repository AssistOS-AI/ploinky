const planFields = [
    'kind', 'instances', 'missingDependencies', 'otherRepos', 'unreviewedDigest',
    'privilegeDelta', 'surfaces', 'imageChanges', 'revision', 'preparedId',
    'repo', 'agent', 'projectedTree', 'rollbackAvailable', 'referenceUnavailable', 'images',
    'changedPaths', 'changedPathsTruncated', 'changedPathsUnavailable',
];
const code = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/u;
const launchWarning = 'activated-unproven: the running code is not proven equal to the reviewed plan';

export function projectAgentUpdatePlan(plan) {
    if (!plan) return null;
    const projected = Object.fromEntries(planFields.filter(key => Object.hasOwn(plan, key)).map(key => [key, plan[key]]));
    if (Array.isArray(plan.reasons)) projected.reasons = plan.reasons.map(({ code }) => ({ code }));
    if (Array.isArray(plan.unreviewedSources)) {
        projected.unreviewedSources = plan.unreviewedSources.map(({ repo, projectedTree }) => ({ repo, projectedTree }));
    }
    return projected;
}

export function agentUpdateHttpStatus(result) {
    if (result.outcome === 'running') return 202;
    if (['PLOINKY_WORKSPACE_MUTATION_RESERVED', 'PLOINKY_HOST_MUTATION_ACTIVE', 'operation_reserved']
        .includes(result.outcome)) return 409;
    if ([
        'PLOINKY_ADMISSION_LOCK_TIMEOUT', 'PLOINKY_ADMISSION_STATE_INVALID', 'admission_unavailable',
        'edge_generation_changed', 'EDGE_GENERATION_CHANGED', 'not_in_box',
        'agent_update_worker_lost', 'agent_update_worker_failed', 'agent_update_worker_unavailable',
        'agent_update_response_timeout',
    ].includes(result.outcome)) return 503;
    return 200;
}

export function projectAgentUpdateResult(result) {
    const { ok, exit, outcome, plan, restartScope, metadata, codeActivated, warnings, recoveryId, operationId } = result;
    return {
        ok, exit, outcome: code.test(outcome || '') ? outcome : 'agent_update_failed',
        plan: projectAgentUpdatePlan(plan), restartScope, metadata, codeActivated,
        warnings: Array.isArray(warnings) ? warnings.map(warning => typeof warning === 'string'
            && (code.test(warning) || warning === launchWarning) ? warning : 'agent_update_warning') : [],
        ...(recoveryId ? { recoveryId } : {}),
        ...(operationId ? { operationId } : {}),
    };
}
