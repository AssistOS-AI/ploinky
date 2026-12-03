import { isCanaryRecord } from '../../sandbox/canaryRecord.mjs';
import { describeApplyCause } from '../../sandbox/hardwareLimits/applyCause.mjs';
import { AGENT_ALIAS_PATTERN } from '../../utils/agentRegistryResolver.js';

// Marketplace Restart and Reinstall act on one enabled instance: the registry
// record of exactly one repository, agent and alias. Nothing here enables or
// installs an agent.
export const MARKETPLACE_LIFECYCLE_ACTIONS = Object.freeze({
    restart_agent: Object.freeze({ kind: 'restart', label: 'Restart' }),
    reinstall_agent: Object.freeze({ kind: 'reinstall', label: 'Reinstall' }),
});

export function isMarketplaceLifecycleAction(action) {
    return typeof action === 'string' && Object.hasOwn(MARKETPLACE_LIFECYCLE_ACTIONS, action);
}

// A refusal the caller can act on; its message names no path or runtime detail.
export function lifecycleRefusal(code, message, status = 409) {
    return Object.assign(new Error(message), { code, status, marketplaceRefusal: true });
}

const NOT_ENABLED = Object.freeze({ code: 'agent_not_enabled', message: 'This agent is not enabled. Enable it first.' });
const SOURCE_UNAVAILABLE = Object.freeze({ code: 'agent_source_unavailable', message: 'The agent source or its manifest cannot be read.' });
const AMBIGUOUS = Object.freeze({ code: 'agent_instance_ambiguous', message: 'Several enabled records match this agent instance. Disable the extra one first.' });
// After a restart that did not finish, its route stays drained: only a restart replaces that runtime.
const DRAINING = Object.freeze({ code: 'agent_draining', message: 'The last restart of this agent did not finish, so its route is still drained. Use Restart. If that reports a refused drain, accept it on the host with ploinky restart AGENT --accept-failed-drain CONTAINER_ID.' });
const refuse = ({ code, message }) => lifecycleRefusal(code, message);

export function normalizeLifecycleAlias(value) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string' || !AGENT_ALIAS_PATTERN.test(value)) throw lifecycleRefusal('invalid_agent_alias', 'The agent alias is invalid.', 400);
    return value;
}

export function lifecycleTargetKey({ agentRef, alias = '' }) {
    return `${agentRef}\u0000${alias}`;
}

function instancesOf(registry, agentRef) {
    return Object.entries(registry || {}).filter(([key, record]) => key !== '_config'
        && record?.type === 'agent' && !isCanaryRecord(record)
        && `${record.repoName || ''}/${record.agentName || ''}` === agentRef);
}

/** The one enabled record of this repository, agent and alias, or a refusal. */
export function resolveLifecycleInstance(registry, { agentRef, alias = '' }) {
    const matches = instancesOf(registry, agentRef).filter(([, record]) => String(record.alias || '') === alias);
    if (!matches.length) throw refuse(NOT_ENABLED);
    if (matches.length > 1) throw refuse(AMBIGUOUS);
    return { containerName: matches[0][0], record: matches[0][1] };
}

/** Every enabled record of this repository and agent, canaries excluded, in registry order. */
export function listLifecycleInstances(registry, agentRef) {
    return instancesOf(registry, agentRef).map(([containerName, record]) => ({ containerName, record }));
}

/** The target as admitted before any lifecycle work: its record and a readable manifest. */
export function admitLifecycleTarget(target, { loadRegistry, readManifest, isDraining = () => false }) {
    const instance = resolveLifecycleInstance(loadRegistry(), target);
    if (target.action === 'reinstall_agent' && isDraining(instance.containerName)) throw refuse(DRAINING);
    try {
        const manifest = readManifest(target.agentRef);
        if (!manifest || typeof manifest !== 'object') throw new Error('invalid manifest');
    } catch (_) {
        throw refuse(SOURCE_UNAVAILABLE);
    }
    return instance;
}

function eligibility(reason) {
    return reason ? { available: false, reason: { ...reason } } : { available: true };
}

// What one catalog row can do, independent of who asks: every enabled instance
// with a readable source and an unambiguous identity can be restarted and
// reinstalled. `describe` reads the runtime state of one instance; `lastAction`
// returns the last recorded Restart or Reinstall of one instance, or null, and
// is passed only for an administrator's listing.
export function lifecycleCatalogFields({ agentRef, active, sourceReadable, registry, describe, pendingAction = () => '', isDraining = () => false, lastAction = () => null }) {
    if (!active) {
        const reason = { code: 'not_enabled', message: NOT_ENABLED.message };
        return { instances: [], restart: eligibility(reason), reinstall: eligibility(reason) };
    }
    const records = instancesOf(registry, agentRef);
    const instances = records.map(([containerName, record]) => {
        const alias = String(record.alias || '');
        const duplicate = records.filter(([, other]) => String(other.alias || '') === alias).length > 1;
        const reason = duplicate ? AMBIGUOUS : (sourceReadable ? null : SOURCE_UNAVAILABLE);
        const pending = pendingAction({ agentRef, alias });
        const last = lastAction({ agentRef, alias });
        return {
            alias,
            containerName,
            ...describe(containerName, record),
            ...(pending ? { pendingAction: pending } : {}),
            ...(last ? { lastLifecycle: last } : {}),
            restart: eligibility(reason),
            reinstall: eligibility(reason || (isDraining(containerName) ? DRAINING : null)),
        };
    }).sort((left, right) => left.alias.localeCompare(right.alias));
    const single = instances.length === 1 ? instances[0] : null;
    const several = { code: 'several_instances', message: 'Choose one instance of this agent.' };
    return {
        instances,
        restart: single ? single.restart : eligibility(several),
        reinstall: single ? single.reinstall : eligibility(several),
    };
}

// One restart or reinstall per instance at a time, whoever asked for it. A
// reservation is taken before any work and released when the work settles.
export function createMarketplaceLifecycleFlights({ maxFlights = 16 } = {}) {
    const flights = new Map();
    return {
        pendingAction(target) {
            return flights.get(lifecycleTargetKey(target)) || '';
        },
        // Refuses a target whose operation is running, before its state is judged:
        // a restart in progress drains the route, for example.
        assertFree(target) {
            const pending = flights.get(lifecycleTargetKey(target));
            if (pending) {
                throw lifecycleRefusal('agent_operation_in_progress',
                    `A ${MARKETPLACE_LIFECYCLE_ACTIONS[pending].kind} of this agent is already in progress.`);
            }
        },
        reserve(target) {
            this.assertFree(target);
            const key = lifecycleTargetKey(target);
            if (flights.size >= maxFlights) {
                throw lifecycleRefusal('marketplace_lifecycle_busy', 'Too many agent operations are in progress. Retry later.', 429);
            }
            flights.set(key, target.action);
            let released = false;
            return () => {
                if (released) return;
                released = true;
                flights.delete(key);
            };
        },
    };
}

/** The bounded, secret-free cause of a failed routine: the innermost named step wins. */
export function lifecycleFailureCause(error, kind) {
    let current = error;
    for (let depth = 0; current && depth < 5; depth += 1) {
        if (typeof current.applyStep === 'string') return describeApplyCause(current, kind);
        current = current.cause;
    }
    return describeApplyCause(error, kind);
}
