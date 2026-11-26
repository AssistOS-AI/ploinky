import fs from 'node:fs';
import path from 'node:path';
import { AGENTLIB_RESERVED_ENV_NAMES } from '../../agentlib/contract.mjs';
import { HOST_REACHABLE_IPV4_ENV, isUsableHostIpv4 } from '../../ploinky-box/hostNetwork.mjs';
import { SKILL_SCOPE_ENV_NAMES, buildLocalSkillScope } from '../../ploinky-box/skillScope.mjs';
import { MUTATION_AUTHORITY_ENV_NAMES } from '../utils/runtime/admission/environment.mjs';

const PORT_NAMES = ['PLOINKY_ROUTER_HOST_PORT', 'PLOINKY_MEDIA_HOST_PORT'];
const COLOR_NAME = 'PLOINKY_DIAGNOSTIC_COLOR';
export const AGENT_UPDATE_WORKER_ID_ENV = 'PLOINKY_AGENT_UPDATE_WORKER_ID';
export const AGENT_UPDATE_LAUNCH_ENV = 'PLOINKY_AGENT_UPDATE_LAUNCH_ENV';
const LAUNCH_KEYS = Object.freeze([
    ...PORT_NAMES, HOST_REACHABLE_IPV4_ENV, ...AGENTLIB_RESERVED_ENV_NAMES, ...SKILL_SCOPE_ENV_NAMES,
    COLOR_NAME,
]);

export function serializeAgentUpdateLaunchEnvironment(env) {
    return JSON.stringify(Object.fromEntries(LAUNCH_KEYS.filter(key => typeof env[key] === 'string').map(key => [key, env[key]])));
}

export function readBoxInitEnvironment() {
    const pairs = fs.readFileSync('/proc/1/environ', 'utf8').split('\0');
    return Object.fromEntries(pairs.filter(pair => pair.indexOf('=') > 0).map(pair => {
        const separator = pair.indexOf('=');
        return [pair.slice(0, separator), pair.slice(separator + 1)];
    }));
}

export function agentUpdateWorkerEnvironment({
    workspaceRoot, operationId, launch = JSON.parse(process.env[AGENT_UPDATE_LAUNCH_ENV] || '{}'), init = readBoxInitEnvironment(),
}) {
    if (!path.isAbsolute(workspaceRoot) || !path.isAbsolute(init.PLOINKY_WORKSPACE_ROOT || '')
        || fs.realpathSync(init.PLOINKY_WORKSPACE_ROOT) !== fs.realpathSync(workspaceRoot)) {
        throw new Error('The Box init workspace does not match the Router workspace.');
    }
    const env = { ...init };
    // Reservation authority belongs to the worker that acquires it. Router
    // startup may have had bootstrap authority for another reservation.
    for (const key of MUTATION_AUTHORITY_ENV_NAMES) delete env[key];
    for (const key of [
        'NODE_OPTIONS', 'NODE_PATH', 'PLOINKY_MASTER_KEY', 'PLOINKY_UPDATE_OPERATION', AGENT_UPDATE_LAUNCH_ENV,
    ]) delete env[key];
    for (const key of AGENTLIB_RESERVED_ENV_NAMES) {
        if (launch[key] !== undefined && launch[key] !== init[key]) throw new Error('The Router AgentLib contract differs from Box init.');
    }
    for (const key of PORT_NAMES) {
        const value = launch[key] ?? init[key];
        if (value === undefined) continue;
        if (!/^[1-9][0-9]{0,4}$/u.test(value) || Number(value) > 65_535) throw new Error('Invalid Box port in the worker environment.');
        env[key] = value;
    }
    const reachable = launch[HOST_REACHABLE_IPV4_ENV] ?? init[HOST_REACHABLE_IPV4_ENV];
    if (reachable !== undefined) {
        if (!isUsableHostIpv4(reachable)) throw new Error('Invalid Box host address in the worker environment.');
        env[HOST_REACHABLE_IPV4_ENV] = reachable;
    }
    const skillEnv = Object.fromEntries(SKILL_SCOPE_ENV_NAMES.map(key => [key, launch[key] ?? init[key]]));
    if (skillEnv.PLOINKY_SKILL_SCOPE_VERSION !== undefined) {
        const scope = buildLocalSkillScope(workspaceRoot, workspaceRoot, skillEnv);
        if (!fs.statSync(scope.PLOINKY_SKILL_SCOPE).isDirectory()) throw new Error('Invalid Box skill scope in the worker environment.');
        Object.assign(env, scope);
    }
    if (['0', '1'].includes(launch[COLOR_NAME])) env[COLOR_NAME] = launch[COLOR_NAME];
    return { ...env, PLOINKY_WORKSPACE_ROOT: workspaceRoot, [AGENT_UPDATE_WORKER_ID_ENV]: operationId };
}
