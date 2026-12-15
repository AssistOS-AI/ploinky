import nodeFs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { AGENTLIB_STABLE_MOUNT_PATH } from '../../../agentlib/contract.mjs';
import { isInsideBox } from '../../../ploinky-box/lib/boxMarker.mjs';
import { isCanaryRecord } from '../../sandbox/canaryRecord.mjs';
import { MONITOR_LAUNCH_ROOT, readWorkspaceProcessLaunchAttestation } from '../../sandbox/workspaceProcessLaunchAttestation.mjs';
import { collectLiveAgentContainersStrictAsync, getAgentsRegistry } from '../../sandbox/docker/containerRegistry.js';
import { EDGE_TOPOLOGY_CONTAINER_DIR, workspaceProcessConsumersOf } from '../../sandbox/edgeGeneration.js';
import { AGENTS_FILE, PLOINKY_WORKSPACE_ROOT } from '../../utils/config.js';
import { DEFAULT_GIT_CREDENTIALS_CONTAINER_PATH } from '../../utils/git/gitCredentials.js';
import { GENERATED_ROUTER_DESCRIPTOR_CONTAINER_FILE } from '../../utils/security/generatedRouterDescriptor.js';
import { MARKETPLACE_LIFECYCLE_RECORDS_FILE, sanitizeLifecycleRecord } from '../authHandlers/marketplaceLifecycleRecords.mjs';
import { createProcessInventory } from './inventory.mjs';
import { createReader } from './readerClient.mjs';
import { legacyBlockReason, managedAgent, privateRootFor, proveMountOrigins, proveProtectedOrigins } from './mountOrigins.mjs';
import { normalizeBlockers } from './coverageBlockers.mjs';
import { LOCATION_RULES, prepareProtectedOrigins } from './locations.mjs';
import { workspaceNetworkIdentity } from '../../sandbox/networkIdentity.js';

// The real inputs of the process inventory inside the Router: the container list and its stamp, the grant holders, the
// last Marketplace Reinstall of each agent, the location rules of agent containers and whether this deployment is
// supported. Each factory takes its sources as
// arguments, so it can be tested without a container engine or a Router.

const QUALIFIED_AGENT = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// Copied from modules that are too heavy to import here (they load the container engine helpers or worker plumbing).
// tests/unit/workspaceProcessesRouteGrant.test.mjs reads each source file and fails if the value there changes.
// cli/sandbox/docker/healthProbes.js: `export const PROBE_CONTROL_CONTAINER_ROOT = '/run/ploinky-health-probes';`
export const PROBE_CONTROL_CONTAINER_ROOT = '/run/ploinky-health-probes';
// cli/sandbox/docker/agentServiceManager.js, the binds of an agent container: `/Agent`, `/code`, `/code/node_modules`,
// `/code/skills` and `/shared`.
export const AGENT_CONTAINER_TARGETS = Object.freeze({
    agentRuntime: '/Agent',
    code: '/code',
    codeNodeModules: '/code/node_modules',
    skills: '/code/skills',
    shared: '/shared',
});
// cli/sandbox/docker/agentHomeLayout.js: `const containerHome = '/root';`
export const AGENT_CONTAINER_HOME = '/root';

// The mount targets Ploinky itself gives an agent container, for the location of a file. A file on a run-file or
// secret target is neither fingerprinted nor handed over. Custom credential destinations are also identified by source.
export const ROUTER_LOCATION_RULES = Object.freeze({
    runTargets: Object.freeze([
        PROBE_CONTROL_CONTAINER_ROOT,
        EDGE_TOPOLOGY_CONTAINER_DIR,
        GENERATED_ROUTER_DESCRIPTOR_CONTAINER_FILE,
        DEFAULT_GIT_CREDENTIALS_CONTAINER_PATH,
    ]),
    codeTargets: Object.freeze([
        AGENT_CONTAINER_TARGETS.code,
        AGENT_CONTAINER_TARGETS.codeNodeModules,
        '/Agent/node_modules',
        AGENT_CONTAINER_TARGETS.skills,
        AGENT_CONTAINER_TARGETS.agentRuntime,
        AGENTLIB_STABLE_MOUNT_PATH,
    ]),
    privateHomeTargets: Object.freeze([AGENT_CONTAINER_HOME]),
    sharedTargets: Object.freeze([AGENT_CONTAINER_TARGETS.shared]),
});

function envValue(entry, name) {
    const found = (entry?.config?.env || []).find((pair) => pair?.name === name);
    return typeof found?.value === 'string' ? found.value : '';
}

// One entry per running agent container, canaries included, in the shape the inventory documents. `live` is the
// projection of `containerRegistry.js`; `registry` is the agents registry keyed by container name. The registry is
// the source of identity; a container it does not know yet is still listed under the agent its launch environment
// names, so that its programs are attributed at once instead of staying pending.
export function containerListFrom(live, registry = {}) {
    const list = [];
    for (const entry of Array.isArray(live) ? live : []) {
        const name = String(entry?.containerName || '');
        const firstPid = Number(entry?.state?.pid || 0);
        if (!name || !entry?.state?.running || !Number.isSafeInteger(firstPid) || firstPid < 1) continue;
        const record = Object.hasOwn(registry || {}, name) ? registry[name] : null;
        if (record && record.type !== undefined && record.type !== 'agent') continue;
        // The projection writes '-' for a name it could not find.
        const known = (value) => (value && value !== '-' ? String(value) : '');
        const repo = known(record?.repoName) || known(entry.repoName);
        const agentName = known(record?.agentName) || known(entry.agentName);
        const agent = `${repo}/${agentName}`;
        if (!QUALIFIED_AGENT.test(agent)) continue;
        list.push({
            name,
            agent,
            instance: String(record?.instanceId || envValue(entry, 'PLOINKY_AGENT_INSTANCE_ID') || ''),
            enableGeneration: String(record?.enableGeneration || envValue(entry, 'PLOINKY_AGENT_ENABLE_GENERATION') || ''),
            imageRef: String(entry.containerImage && entry.containerImage !== '-' ? entry.containerImage : record?.containerImage || ''),
            imageId: String(entry.imageId || ''),
            firstPid,
            canary: isCanaryRecord(record) || name.endsWith('__canary'),
            mounts: (Array.isArray(entry.mounts) ? entry.mounts : []).map((mount) => ({
                source: String(mount?.source || ''), target: String(mount?.target || ''),
                readOnly: mount?.readOnly === true,
            })),
        });
    }
    return list;
}

export function mergeMountCatalog(containers, catalogs, { roots = [], stamp = null, isMonitored = () => true } = {}) {
    const firstCatalog = catalogs.find((catalog) => catalog && !catalog.legacy);
    const complete = catalogs.length === containers.length && catalogs.every((catalog) => catalog && !catalog.legacy
        && catalog.generation === firstCatalog.generation && catalog.ownTableHash === firstCatalog.ownTableHash);
    const legacy = catalogs.some((catalog) => catalog?.legacy);
    const bounded = legacy && catalogs.length === containers.length && catalogs.every((catalog) => catalog)
        && roots.length === containers.length
        && stamp?.generation && stamp?.ownTableHash && catalogs.every((catalog) => catalog.legacy
            || (catalog.generation === stamp.generation && catalog.ownTableHash === stamp.ownTableHash));
    const protectedOrigins = prepareProtectedOrigins(catalogs.flatMap((catalog) => catalog?.entries || []));
    for (const [index, container] of containers.entries()) {
        const ownerProof = container.mountProof.complete;
        delete container.privateRoot;
        delete container.mountProof.privateRootOnly;
        container.mountProof.complete &&= complete && container.mountProof.generation === firstCatalog.generation
            && container.mountProof.ownTableHash === firstCatalog.ownTableHash;
        container.mountProof.protectedOrigins = protectedOrigins;
        const uniqueRoot = roots[index] && roots.filter((root) => root?.layerId === roots[index].layerId).length === 1;
        if (bounded && isMonitored(container.agent) && uniqueRoot && (catalogs[index].legacy || ownerProof)
            && (catalogs[index].legacy || (container.mountProof.generation === stamp.generation
                && container.mountProof.ownTableHash === stamp.ownTableHash))) {
            container.privateRoot = roots[index];
            container.mountProof.generation = stamp.generation;
            container.mountProof.ownTableHash = stamp.ownTableHash;
            container.mountProof.privateRootOnly = true;
        }
        container.mountRevision = createHash('sha256').update(JSON.stringify([container.mountProof, container.mounts, container.privateRoot])).digest('hex');
    }
    return containers;
}

// Inspect the whole fleet, including agents with monitoring turned off. A mount of the store, a parent, or even
// one of its files disqualifies all provisional evidence. Engine paths are never followed by the Router.
function launchStoreIsPrivate(live) {
    return live.every(entry => entry.mountsProven === true && entry.mounts?.length && entry.mounts.every(({ source }) => {
        if (typeof source !== 'string' || !path.posix.isAbsolute(source) || path.posix.resolve(source) !== source) return false;
        return source !== '/' && source !== MONITOR_LAUNCH_ROOT
            && !source.startsWith(`${MONITOR_LAUNCH_ROOT}/`) && !MONITOR_LAUNCH_ROOT.startsWith(`${source}/`);
    }));
}

// A prepared no-wait identity exists before its container ID can be published. Only the monitor's mount checks
// may use this launch's evidence in the meantime. No route, registry entry or ownership decision is changed.
function recordForProof(entry, record, workspaceHash, readLaunch) {
    if (!workspaceHash || record?.type !== 'agent' || record.containerId != null || record.launchId != null
        || (record.runtime != null && record.runtime !== 'podman') || entry.runtime !== 'podman'
        || !record.config || !Array.isArray(record.config.binds)
        || Object.hasOwn(record.config, 'workspaceProcessOrigins') || Object.hasOwn(record.config, 'workspaceProcessCredentialMount')) return record;
    const { repoName, agentName, instanceId, enableGeneration } = record;
    const expected = { containerName: entry.containerName, containerId: entry.containerId, workspaceHash,
        runtime: entry.runtime, repoName, agentName, alias: record.alias || null, instanceId, enableGeneration };
    try {
        const proof = readLaunch(expected);
        if (proof?.repoName === repoName && proof.agentName === agentName && (proof.alias || null) === expected.alias
            && proof.instanceId === instanceId && proof.enableGeneration === enableGeneration
            && proof.config?.workspaceProcessOrigins?.version === 1 && Object.hasOwn(proof.config, 'workspaceProcessCredentialMount')
            && managedAgent(entry, proof, { workspaceHash, boxVerified: true })) return proof;
    } catch { /* Missing or changing launch data cannot authorize a file. */ }
    return record;
}

// The container list for the sampler. Every call reads the engine and the registry for that call; callers that arrive
// while a read is running share that read, never an earlier result. A failed read rejects.
export function createContainerLister({
    collect = () => collectLiveAgentContainersStrictAsync({ omitMountLookup: true }),
    readRegistry = getAgentsRegistry,
    readLaunch = readWorkspaceProcessLaunchAttestation,
    reader = null,
    readStart,
    boxVerified = () => isInsideBox(),
    workspaceIdentity = () => workspaceNetworkIdentity(PLOINKY_WORKSPACE_ROOT),
} = {}) {
    let inFlight = null;
    return function listContainers({ isMonitored = () => true, refreshKey } = {}) {
        inFlight ||= (async () => {
            try {
                const live = await collect();
                const registry = readRegistry() || {};
                const containers = containerListFrom(live, registry);
                const catalogs = [];
                const roots = [];
                // Why no agent file can be fingerprinted when none can (see coverageBlockers.mjs): the peers whose catalog is missing.
                const blockers = [];
                // Set when the helper could not answer just now (see `outcome.transient`): the sampler then does not keep this list.
                let transient = false;
                let identity = null, insideBox = false;
                try { identity = workspaceIdentity(); insideBox = boxVerified() === true; } catch (_) { /* no fallback */ }
                const launchHash = insideBox && identity?.hash && launchStoreIsPrivate(live) ? identity.hash : null;
                for (const container of containers) {
                    const entry = live.find((item) => item.containerName === container.name);
                    const published = Object.hasOwn(registry, container.name) ? registry[container.name] : null;
                    if (!published?.containerId || published.containerId !== entry.containerId) transient = true;
                    const record = recordForProof(entry, published, launchHash, readLaunch);
                    const config = record?.config;
                    const legacy = config && typeof config === 'object' && !Array.isArray(config)
                        && !Object.hasOwn(config, 'workspaceProcessOrigins') && !Object.hasOwn(config, 'workspaceProcessCredentialMount');
                    const options = { workspaceRoot: identity?.canonical, workspaceHash: identity?.hash,
                        boxVerified: insideBox, legacy: Boolean(legacy),
                        runTargets: [...LOCATION_RULES.runTargets, ...ROUTER_LOCATION_RULES.runTargets],
                        probeTarget: PROBE_CONTROL_CONTAINER_ROOT, topologyTarget: EDGE_TOPOLOGY_CONTAINER_DIR,
                        descriptorTarget: GENERATED_ROUTER_DESCRIPTOR_CONTAINER_FILE };
                    const root = privateRootFor(entry, record, options);
                    roots.push(root);
                    const reason = legacy ? legacyBlockReason(entry, record, options) : null;
                    const outcome = {};
                    const catalog = legacy && reason === null ? { legacy: true, entries: [] } : await proveProtectedOrigins(container, entry, record, reader,
                        [...LOCATION_RULES.runTargets, ...ROUTER_LOCATION_RULES.runTargets], outcome);
                    catalogs.push(catalog);
                    if (catalog === null) {
                        // A table that could not be read just now is nobody's fault: it is a fleet cause, said only if it lasts, and the list is
                        // asked for again. A peer without a record cannot be told from a stranger.
                        if (outcome.transient) { transient = true; blockers.push({ scope: 'all', cause: 'mount-table' }); }
                        // A legacy peer cannot be judged without the Box and the workspace being known: that is the fleet's fault, not its own.
                        const cause = legacy ? reason : outcome.transient ? null : (record ? 'unverified-mount' : 'unverified-container');
                        if (cause === 'workspace' || (legacy && cause === 'unverified-container' && (!insideBox || !identity))) blockers.push({ scope: 'all', cause: 'workspace' });
                        else if (cause) blockers.push({ scope: container.agent, cause });
                    }
                    if (isMonitored(container.agent)) await proveMountOrigins(container, entry, record, reader,
                        readStart, () => isMonitored(container.agent));
                    else container.mountProof = { generation: null, ownTableHash: null, complete: false, root: null, protectedOrigins: [] };
                }
                const hasUnlisted = live.some((entry) => entry?.state?.running && Number(entry.state.pid) > 0
                    && !containers.some((container) => container.name === entry.containerName));
                if (hasUnlisted && catalogs.some((catalog) => catalog?.legacy)) { catalogs.push(null); blockers.push({ scope: 'all', cause: 'unlisted' }); }
                let stamp = null;
                if (catalogs.some((catalog) => catalog?.legacy) && !hasUnlisted) {
                    try {
                        const answer = await reader.resolveMountSources(['/']);
                        if (answer?.entries?.length === 1 && answer.entries[0]) stamp = answer;
                    } catch (_) { /* no fallback */ }
                    if (!stamp) { transient = true; blockers.push({ scope: 'all', cause: 'mount-table' }); }
                }
                for (const container of containers) {
                    if (!isMonitored(container.agent)) {
                        container.mountProof.complete = false;
                        for (const mount of container.mounts) {
                            delete mount.origin;
                            delete mount.bindIdentity;
                            delete mount.runtimeBind;
                            delete mount.secret;
                        }
                    }
                }
                const merged = mergeMountCatalog(containers, catalogs, { roots, stamp, isMonitored });
                Object.defineProperty(merged, 'refreshKey', { value: refreshKey, enumerable: false });
                Object.defineProperty(merged, 'fileCoverageBlockers', { value: normalizeBlockers(blockers), enumerable: false });
                Object.defineProperty(merged, 'fileCoverageTransient', { value: transient, enumerable: false });
                return merged;
            } finally {
                inFlight = null;
            }
        })();
        return inFlight;
    };
}

// `containersStamp()`: the identity of the agents registry file, read with one stat on every call (empty when the file
// is absent). The inventory asks for the container list again whenever it differs.
export function createContainersStamp({ file = AGENTS_FILE, fs = nodeFs, reader = null } = {}) {
    return function containersStamp() {
        let stat;
        try {
            stat = fs.statSync(file, { bigint: true });
        } catch (error) {
            return error?.code === 'ENOENT' ? '' : `unreadable:${error?.code || 'error'}`;
        }
        const proof = reader?.getProofStamp?.();
        return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}${proof ? `:${proof.generation}:${proof.ownTableHash}` : ''}`;
    };
}

// The agent references that hold routerAccess.workspaceProcesses in a verified generation, sorted and unique.
export function grantHoldersFrom(generation) {
    if (!generation) return [];
    let consumers;
    try { consumers = workspaceProcessConsumersOf(generation); } catch (_) { return []; }
    const holders = new Set();
    for (const entry of consumers) {
        const agent = String(entry?.agentId || '').replace(/^agent:/, '');
        if (QUALIFIED_AGENT.test(agent)) holders.add(agent);
    }
    return [...holders].sort();
}

// `lastReinstall(agent)`: the time and actor kind of the most recent successful Marketplace Reinstall of any instance of
// the agent. The Marketplace keeps only the last action per instance in the file it mirrors its records to, so a
// Restart after a Reinstall replaces it there. This reader therefore remembers, per agent, the most recent Reinstall it
// has observed, for the life of the Router process: the memory starts empty after a Router restart, and a Reinstall
// that is replaced in the file before any call reads it is never seen. The file is read again whenever its identity,
// size or times differ from the last read, which is checked on every call.
export function createLastReinstallReader({ file = MARKETPLACE_LIFECYCLE_RECORDS_FILE, fs = nodeFs } = {}) {
    let seen = null;
    const observed = new Map();
    function observe() {
        let stat;
        try { stat = fs.statSync(file, { bigint: true }); } catch (_) { seen = null; return; }
        const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        if (key === seen) return;
        let parsed = null;
        try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* an unreadable file adds nothing */ }
        for (const entry of Array.isArray(parsed?.records) ? parsed.records : []) {
            const agent = String(entry?.agentRef || '');
            const record = QUALIFIED_AGENT.test(agent) ? sanitizeLifecycleRecord(entry.record) : null;
            if (!record || record.action !== 'reinstall_agent' || record.result !== 'succeeded') continue;
            const at = Date.parse(record.at);
            if (!observed.has(agent) || at > observed.get(agent).at) observed.set(agent, { at, actorKind: record.actor.kind });
        }
        seen = key;
    }
    return function lastReinstall(agent) {
        observe();
        const found = observed.get(String(agent || ''));
        return found ? { at: found.at, actorKind: found.actorKind } : null;
    };
}

// Version 1 supports a Router inside a Box, where every agent is a container.
export function deploymentSupport({ detect = isInsideBox } = {}) {
    try {
        return detect()
            ? { supported: true }
            : { supported: false, reason: 'the Router is not running inside a Ploinky Box' };
    } catch (_) {
        return { supported: false, reason: 'the Ploinky Box marker could not be verified' };
    }
}

// The Router's inventory. `observe(generation)` records the verified generation of the request being served; the
// grant holders of each hello are read from the latest one.
export function createRouterInventory(overrides = {}) {
    let generation = null;
    const support = overrides.support || deploymentSupport();
    const reader = overrides.reader || createReader();
    const inventory = createProcessInventory({
        procRoot: '/proc',
        reader,
        listContainers: overrides.listContainers || createContainerLister({ reader }),
        containersStamp: overrides.containersStamp || createContainersStamp({ reader }),
        locationRules: overrides.locationRules || ROUTER_LOCATION_RULES,
        grantHolders: () => grantHoldersFrom(generation),
        lastReinstall: overrides.lastReinstall || createLastReinstallReader(),
        workspaceRoot: overrides.workspaceRoot ?? PLOINKY_WORKSPACE_ROOT,
        supported: support.supported,
        ...(support.supported ? {} : { unsupportedReason: support.reason }),
        onReaderStats: overrides.onReaderStats || ((stats) => console.log('[workspace-processes] reader-stats', JSON.stringify(stats))),
    });
    return {
        inventory,
        observe(snapshot) {
            if (snapshot) generation = snapshot;
        },
    };
}
