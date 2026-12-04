import nodeFs from 'node:fs';
import path from 'node:path';

import {
    DELEGATED_CONTAINER_RUNTIMES,
    DelegatedLifecycleRefusal,
    admitDelegatedSources,
    assertDelegatedProfileAllowed,
    delegatedCallerDecision,
    validateWorkingFolder,
} from '../../sandbox/delegatedLifecycle.mjs';
import { TargetedLifecycleRefusal } from '../../sandbox/targetedLifecycle.mjs';
import { resolveEffectiveRuntimeCapabilities } from '../../sandbox/runtimeCapabilities.js';
import { isCanaryRecord } from '../../sandbox/canaryRecord.mjs';
import { resolveManifestRuntimeProfile } from '../../utils/runtime/profileService.js';
import { isInsideBox } from '../../../ploinky-box/lib/boxMarker.mjs';
import { lifecycleRefusal } from './marketplaceAgentLifecycle.mjs';
import { boundedDisplayText } from './marketplaceLifecycleRecords.mjs';

// Restart and Reinstall asked for by an agent that holds the lifecycle
// capability, on behalf of a working folder it supplies. This module holds the
// handler's rules that need no request or response: the tools the assertion is
// verified for, the caller rule from the verified generation, the body, the
// target's source in that generation, the early refusals and the scope-only
// read. The binding checks run again in the worker where the code is used.

export const MARKETPLACE_RESTART_TOOL = 'marketplace.restart_agent';
export const MARKETPLACE_REINSTALL_TOOL = 'marketplace.reinstall_agent';
const LIFECYCLE_TOOLS = Object.freeze({ restart_agent: MARKETPLACE_RESTART_TOOL, reinstall_agent: MARKETPLACE_REINSTALL_TOOL });

/** The assertion tool of a lifecycle action, or '' for any other action. */
export function delegatedLifecycleTool(action) {
    return typeof action === 'string' && Object.hasOwn(LIFECYCLE_TOOLS, action) ? LIFECYCLE_TOOLS[action] : '';
}

/** The verified generation a request was admitted against, or null. */
export function routePlanSnapshot(routePlan) {
    return routePlan?.snapshot || routePlan?.lease?.snapshot || null;
}

// One answer for every caller-rule refusal: the reason is never returned.
const CALLER_FORBIDDEN = Object.freeze({ code: 'agent_action_forbidden', message: 'This agent may not restart or reinstall other agents.' });

/**
 * The caller rule: a refusal (403 `agent_action_forbidden`) unless the caller
 * holds the capability on every route it owns in `snapshot`, each from a source
 * below the managed repositories directory.
 */
export function assertDelegatedLifecycleCaller(snapshot, callerPrincipal, { reposDir, fs } = {}) {
    const decision = delegatedCallerDecision(snapshot, callerPrincipal, { reposDir, ...(fs ? { fs } : {}) });
    if (!decision.ok) throw lifecycleRefusal(CALLER_FORBIDDEN.code, CALLER_FORBIDDEN.message, 403);
    return decision;
}

/** Whether the caller rule admits `callerPrincipal`; never throws. */
export function delegatedLifecycleCallerPermitted(snapshot, callerPrincipal, options = {}) {
    try {
        assertDelegatedLifecycleCaller(snapshot, callerPrincipal, options);
        return true;
    } catch (_) {
        return false;
    }
}

// A conversation session id, as the relay sends it.
const SESSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const isDelegatedLifecycleSession = (value) => typeof value === 'string' && SESSION_ID.test(value);

const ACTOR_ID = /^[A-Za-z0-9_.-]{1,128}$/;

/** The display-only actor of a request; an invalid field is dropped. */
export function sanitizeDelegatedActor(actor) {
    if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return {};
    const id = typeof actor.id === 'string' && ACTOR_ID.test(actor.id) ? actor.id : '';
    const label = boundedDisplayText(actor.label, 64);
    return { ...(id ? { id } : {}), ...(label ? { label } : {}) };
}

/** The receipt scope of an agent caller and its conversation session. */
export function agentReceiptScope(callerPrincipal, session) {
    return JSON.stringify(['agent', String(callerPrincipal), String(session)]);
}

/**
 * A refusal of the rules module as a Marketplace refusal with its own code and
 * status, or null when `error` is not one.
 */
export function asMarketplaceRefusal(error) {
    if (error?.marketplaceRefusal === true) return error;
    if (error instanceof DelegatedLifecycleRefusal || error instanceof TargetedLifecycleRefusal) {
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 409;
        return lifecycleRefusal(String(error.code), String(error.message).slice(0, 512), status);
    }
    return null;
}

const rethrowAsRefusal = (error) => { throw asMarketplaceRefusal(error) || error; };

/**
 * The body of an agent caller's request, after `action`, `agentRef` and
 * `alias`: a session (400 `session_required`), a working folder of this
 * workspace (400 `invalid_working_folder`), and the display-only actor.
 */
export function parseDelegatedLifecycleBody(body, { workspaceRoot, fs } = {}) {
    if (!isDelegatedLifecycleSession(body?.session)) {
        throw lifecycleRefusal('session_required', 'A conversation session id is required.', 400);
    }
    try {
        validateWorkingFolder(body?.workingFolder, { workspaceRoot, ...(fs ? { fs } : {}) });
    } catch (error) {
        rethrowAsRefusal(error);
    }
    return Object.freeze({ workingFolder: body.workingFolder, session: body.session, actor: Object.freeze(sanitizeDelegatedActor(body?.actor)) });
}

const SOURCE_UNAVAILABLE = Object.freeze({ code: 'agent_source_unavailable', message: 'The agent source or its manifest cannot be read.' });

/**
 * The agent directory of one enabled instance: `hostPath` of the one route its
 * container owns in the verified generation, with the same identity conditions
 * as a targeted publication. Anything else is 409 `agent_source_unavailable`.
 */
export function delegatedTargetAgentDir(snapshot, containerName, record) {
    const routes = Object.entries(snapshot?.routing?.routes || {})
        .filter(([, route]) => String(route?.container || '') === String(containerName));
    const [routeKey, route] = routes.length === 1 ? routes[0] : [];
    const published = snapshot?.agents?.[containerName];
    const hostPath = String(route?.hostPath || '').trim();
    if (!route || route.disabled || Object.hasOwn(route, 'canary')
        || routeKey !== String(record?.alias || record?.agentName || '')
        || route.repo !== record?.repoName || route.agent !== record?.agentName
        || published?.type !== 'agent' || published.repoName !== record?.repoName || published.agentName !== record?.agentName
        || String(published.alias || '') !== String(record?.alias || '')
        || !hostPath || !path.isAbsolute(hostPath)) {
        throw lifecycleRefusal(SOURCE_UNAVAILABLE.code, SOURCE_UNAVAILABLE.message);
    }
    return hostPath;
}

/** The admitted sources of the target (refusals keep their code and status). */
export function admitDelegatedTarget({ snapshot, containerName, record, workingFolder, agentRef, callerPrincipal, workspaceRoot, fs } = {}) {
    const agentDir = delegatedTargetAgentDir(snapshot, containerName, record);
    try {
        return admitDelegatedSources({ workingFolder, workspaceRoot, agentDir, agentRef, callerPrincipal, ...(fs ? { fs } : {}) });
    } catch (error) {
        return rethrowAsRefusal(error);
    }
}

const SANDBOX_RUNTIMES = new Set(['bwrap', 'seatbelt']);

/**
 * The early profile refusals of one admitted target, from the manifest in the
 * admitted agent directory and the profile its record names: host hooks, then
 * runtime and privileges (409). An input that cannot be read or resolved is
 * 409 `agent_source_unavailable`, never a pass. The worker repeats these
 * checks on the inputs it actually launches with.
 */
export function assertDelegatedTargetProfile({ admitted, record, agentRef }, {
    fs = nodeFs,
    insideBox = () => isInsideBox(),
    resolveProfile = resolveManifestRuntimeProfile,
    resolveCapabilities = resolveEffectiveRuntimeCapabilities,
} = {}) {
    let manifest;
    let profileResolution;
    let descriptor;
    let sandboxed;
    try {
        const agentDir = String(admitted?.agentDir?.path || '');
        if (!agentDir || !path.isAbsolute(agentDir)) throw new Error('no admitted agent directory');
        manifest = JSON.parse(fs.readFileSync(path.join(agentDir, 'manifest.json'), 'utf8'));
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('invalid manifest');
        profileResolution = resolveProfile(manifest, {
            agentName: agentRef,
            persistedProfileName: record?.profile,
            path: `manifest(${agentRef})`,
        });
        // No engine is named here, so every engine-specific policy field counts.
        descriptor = resolveCapabilities(manifest, {
            agentId: agentRef,
            profileName: profileResolution.resolvedProfileName,
            profileConfig: profileResolution.profileConfig,
            network: profileResolution.network,
            runtime: '',
        });
        sandboxed = SANDBOX_RUNTIMES.has(String(record?.runtime || '')) || (manifest['lite-sandbox'] === true && insideBox() !== true);
    } catch (_) {
        throw lifecycleRefusal(SOURCE_UNAVAILABLE.code, SOURCE_UNAVAILABLE.message);
    }
    // A container record does not name its engine and both engines are allowed
    // here; the worker checks the engine it actually launches with.
    const recorded = String(record?.runtime || '');
    const runtime = sandboxed ? (SANDBOX_RUNTIMES.has(recorded) ? recorded : 'bwrap')
        : (DELEGATED_CONTAINER_RUNTIMES.includes(recorded) ? recorded : DELEGATED_CONTAINER_RUNTIMES[0]);
    try {
        assertDelegatedProfileAllowed({ profileConfig: profileResolution.profileConfig, runtime, descriptor });
    } catch (error) {
        rethrowAsRefusal(error);
    }
}

function enabledInstances(registry) {
    return Object.entries(registry || {}).filter(([key, record]) => key !== '_config'
        && record?.type === 'agent' && !isCanaryRecord(record) && record.repoName && record.agentName);
}

const eligibility = (reason) => (reason ? { available: false, reason } : { available: true });

/**
 * The scope-only read of a verified agent caller: which enabled instances in
 * `workingFolder` it may restart or reinstall. It reads the verified
 * generation, the registry and the target folders only: no listing, container
 * inventory or repository prefetch, and no record of earlier actions.
 * `reason` is `production`, `caller_not_permitted` or `invalid_working_folder`.
 */
export function buildDelegatedLifecycleScope({
    prod, snapshot, callerPrincipal, reposDir, workingFolder, workspaceRoot, registry,
    isDraining = () => false, pendingAction = () => '', checkProfile = assertDelegatedTargetProfile, fs,
} = {}) {
    const unavailable = (reason) => ({ available: false, reason, agents: [] });
    if (prod === true) return unavailable('production');
    if (!delegatedLifecycleCallerPermitted(snapshot, callerPrincipal, { reposDir, fs })) return unavailable('caller_not_permitted');
    try {
        validateWorkingFolder(workingFolder, { workspaceRoot, ...(fs ? { fs } : {}) });
    } catch (_) {
        return unavailable('invalid_working_folder');
    }
    const instances = enabledInstances(registry);
    const agents = [];
    for (const [containerName, record] of instances) {
        const agentRef = `${record.repoName}/${record.agentName}`;
        const alias = String(record.alias || '');
        let admitted;
        try {
            admitted = admitDelegatedTarget({ snapshot, containerName, record, workingFolder, agentRef, callerPrincipal, workspaceRoot, fs });
        } catch (_) {
            continue;
        }
        let reason = instances.filter(([, other]) => `${other.repoName}/${other.agentName}` === agentRef
            && String(other.alias || '') === alias).length > 1 ? 'agent_instance_ambiguous' : '';
        if (!reason) {
            try {
                checkProfile({ admitted, record, agentRef });
            } catch (error) {
                reason = String(asMarketplaceRefusal(error)?.code || SOURCE_UNAVAILABLE.code);
            }
        }
        let draining = false;
        try { draining = isDraining(containerName) === true; } catch (_) { draining = true; }
        const pending = pendingAction({ agentRef, alias });
        agents.push({
            ref: agentRef,
            alias,
            restart: eligibility(reason),
            reinstall: eligibility(reason || (draining ? 'agent_draining' : '')),
            ...(pending ? { pendingAction: pending } : {}),
        });
    }
    agents.sort((left, right) => left.ref.localeCompare(right.ref) || left.alias.localeCompare(right.alias));
    return { available: true, agents };
}

/** Bounded, request-derived fields of a lifecycle log line. */
export function lifecycleLogFields({ actorKind, callerAgentId = null, actor = {}, workingFolder = null, session = null, agentRef, alias = '', action, result, code = null }) {
    const text = (value, max) => (typeof value === 'string' && value ? value.slice(0, max) : null);
    return {
        actorKind,
        callerAgentId: text(callerAgentId, 260),
        actorId: text(actor?.id, 128),
        actorLabel: text(actor?.label, 128),
        workingFolder: text(workingFolder, 1024),
        session: text(session, 36),
        agentRef: text(agentRef, 260),
        alias: typeof alias === 'string' ? alias.slice(0, 128) : null,
        action: text(action, 32),
        result: text(result, 16),
        code: text(code, 128),
    };
}
