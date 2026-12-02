// The one-instance boundary of the Marketplace Restart and Reinstall actions. A
// `targetedOnly` operation changes exactly one enabled instance: when it could
// only finish by changing another agent, the GPU daemon another agent uses, or
// the routing of the whole workspace, it is refused before the target is
// drained or removed. The CLI operations do not set it.

const MAX_CAUSE_DEPTH = 6;

/** A `targetedOnly` refusal. Its message names agents and a host command only. */
export class TargetedLifecycleRefusal extends Error {
    constructor(code, message, { cause } = {}) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = 'TargetedLifecycleRefusal';
        this.code = code;
        this.status = 409;
    }
}

/** The refusal an error carries, however many times a routine wrapped it. */
export function findTargetedRefusal(error) {
    for (let current = error, depth = 0; current && depth < MAX_CAUSE_DEPTH; current = current.cause, depth += 1) {
        if (current instanceof TargetedLifecycleRefusal) return current;
    }
    return null;
}

/**
 * A boundary met after the target was withdrawn is a failure of the operation,
 * not a refusal of the request: it keeps no refusal in its causes, so nobody is
 * told that nothing changed.
 */
export function withdrawnTargetFailure(error, containerName) {
    if (!findTargetedRefusal(error)) return error;
    return Object.assign(new Error(`its manifest or other routing changed while ${containerName} was being replaced, so its successor was not published; its route stays withdrawn until it is restarted again`),
        { code: 'TARGETED_RESTART_PUBLICATION_FAILED' });
}

function agentLabel({ key, ref, alias }) {
    return ref ? `${ref}${alias ? ` as ${alias}` : ''}` : key;
}

/** A client of the target itself, also under the name of its staged candidate. */
export function isTargetMpsClient(client, { key, record }) {
    return client.key === key || (client.ref === `${record?.repoName}/${record?.agentName}`
        && (client.alias || '') === (record?.alias || ''));
}

/**
 * Refuse a GPU share plan that takes down, recreates or restarts the daemon of
 * any client other than the target. `inFlight` clients are still starting on
 * the current daemon, so they keep it from being restarted.
 */
export function assertTargetOnlyMpsPlan(plan, { target, refusedPeers = [], inFlight = [] }) {
    const others = [...plan.drain, ...plan.recreate, ...refusedPeers,
        ...plan.expandedKeys.map((key) => ({ key })),
        ...(plan.stopDaemon || plan.startDaemon ? inFlight : [])]
        .filter((client) => !isTargetMpsClient(client, target));
    if (!others.length) return;
    const labels = new Map();
    for (const client of others) if (!labels.has(client.key) || client.ref) labels.set(client.key, agentLabel(client));
    const names = [...labels.values()].sort();
    const own = target.record?.alias || target.record?.agentName || target.key;
    throw new TargetedLifecycleRefusal('mps_peer_restart_required',
        `This also restarts other agents that share the GPU (${names.slice(0, 8).join(', ')}${names.length > 8 ? ', …' : ''}), `
        + `so it was not started. Run ploinky restart ${own} on the host to restart them together.`);
}
