import fs from 'node:fs';
import path from 'node:path';
import { resolveAgentRepositoryPath, sourceClass } from '../../utils/agentRepositorySource.mjs';
import { readCheckoutMetadata } from '../../utils/editableRepos/gitData.mjs';
import { resolveRegisteredPath } from '../../utils/editableRepos/registry.mjs';
import { PLOINKY_WORKSPACE_ROOT } from '../../utils/config.js';
import { planManifestDependencyEnables } from '../../utils/workspaceDependencyGraph.js';
import { findAgent } from '../../utils/utils.js';
import { hashBlob } from '../../utils/editableRepos/capture.mjs';
import { getAgentContainerName } from '../../sandbox/docker/common.js';
import { AGENT_ALIAS_PATTERN, assertAgentInstanceName } from '../../utils/agentRegistryResolver.js';
import { capturePlanningSnapshot, decodePlanningObject, pathRootFromEntry,
    planningError, readPlanningFile } from './planningSnapshots.mjs';

export function readUpdateRecord(workspaceRoot, kind, repo) {
    try {
        return decodePlanningObject(readPlanningFile(workspaceRoot, `.ploinky/data/agent-updates/${kind}/${repo}.json`));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

export const enabledRegistryEntries = registry => Object.entries(registry).filter(([, record]) => record?.type === 'agent')
    .sort(([left], [right]) => left.localeCompare(right));

export function resolvePlanningSource(repo, registered, { resolveRepo = resolveAgentRepositoryPath,
    workspaceRoot = PLOINKY_WORKSPACE_ROOT } = {}) {
    const sourcePath = fs.realpathSync(resolveRepo(repo));
    assertWorkspaceSource(workspaceRoot, sourcePath);
    const source = pathRootFromEntry(repo, sourcePath);
    const entry = resolveRegisteredPath(sourcePath, { entries: registered, workspaceRoot });
    return { ...source, ...(entry || {}), path: source.path, registered: Boolean(entry) };
}

function assertWorkspaceSource(workspaceRoot, source) {
    const root = fs.realpathSync(workspaceRoot);
    if (!source.startsWith(`${root}${path.sep}`)) throw planningError('instance_source_uninspectable');
}

export async function collectEnabledSources({ repo, entry, live, instances, registered, workspaceRoot }, {
    capture = capturePlanningSnapshot, readMetadata = readCheckoutMetadata, classifySource = sourceClass,
} = {}) {
    const sources = new Map();
    const registeredPaths = new Set();
    for (const record of registered) {
        const source = pathRootFromEntry(record.name, record.path);
        const projected = source.path === entry.path ? live : await capture({ ...source, ...record, path: source.path }, { mode: 'hash-only' });
        registeredPaths.add(source.path);
        sources.set(`${record.name}\0${source.path}`, { sourceClass: 'registered', repo: source.path === entry.path ? repo : record.name,
            path: source.path, projectedTree: projected.projectedTree,
            baseline: readUpdateRecord(workspaceRoot, 'baselines', record.name),
            deployed: readUpdateRecord(workspaceRoot, 'deployed', record.name) });
    }
    for (const instance of instances) {
        const key = `${instance.repo}\0${instance.source}`;
        if (registeredPaths.has(instance.source) || sources.has(key)) continue;
        const type = classifySource(instance);
        if (type === 'registered') throw planningError('registered_source_changed');
        if (type === 'managed') {
            const head = readMetadata(instance.source)?.commit;
            if (!head) throw planningError('managed_head_uninspectable');
            sources.set(key, { sourceClass: type, repo: instance.repo, path: instance.source, head });
            continue;
        }
        const source = pathRootFromEntry(instance.repo, instance.source);
        const projected = source.path === entry.path ? live : await capture(source, { mode: 'hash-only' });
        sources.set(key, { sourceClass: type, repo: instance.repo, path: source.path, projectedTree: projected.projectedTree });
    }
    return [...sources.values()];
}

export function createManifestReader({ repo, entry, candidate, workspaceRoot, resolveAgent = findAgent }) {
    const digests = Object.create(null);
    const resolved = new Map();
    function locate(ref) {
        const [owner, agent] = ref.split(/[:/]/u);
        if (owner !== repo || !agent) {
            const resolved = resolveAgent(ref);
            assertWorkspaceSource(workspaceRoot, fs.realpathSync(path.dirname(resolved.manifestPath)));
            return resolved;
        }
        const blob = candidate.entries.find(item => String(item.path) === `${agent}/manifest.json`);
        if (!blob) throw planningError('agent_not_found');
        return { repo, shortAgentName: agent, manifestPath: path.join(entry.path, agent, 'manifest.json'), blob };
    }
    function read(manifestPath, source) {
        if (!resolved.has(manifestPath)) {
            const bytes = source.blob ? candidate.readBlob(source.blob) : readPlanningFile(path.dirname(manifestPath), 'manifest.json');
            const oid = hashBlob(bytes);
            if (source.blob && oid !== source.blob.oid) throw planningError('content_changed');
            resolved.set(manifestPath, decodePlanningObject(bytes));
            digests[manifestPath] = oid;
        }
        return resolved.get(manifestPath);
    }
    const hasSameRepoAgent = (owner, agent) => owner === repo ? Object.hasOwn(candidate.manifestOids, agent) : undefined;
    return { locate, read, digests, hasSameRepoAgent };
}

export function readRouteManifestDigests(routing, instances, { repo, entry, candidate, workspaceRoot, previous = null }) {
    const result = Object.create(null);
    const owners = new Map(instances.map(instance => [instance.key, instance]));
    for (const [routeKey, route] of Object.entries(routing.routes || {})) {
        const owner = owners.get(route.container);
        if (!owner) continue;
        if (route.repo !== owner.repo || route.agent !== owner.agent) throw planningError('route_owner_changed');
        owner.routeKeys.push(routeKey);
        const fallback = path.join(owner.source, owner.agent);
        const configured = path.resolve(route.hostPath || fallback);
        let agentPath;
        try { agentPath = fs.realpathSync(configured); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            agentPath = configured;
        }
        assertWorkspaceSource(workspaceRoot, agentPath);
        // A lifecycle restart can refresh a stale locator to the resolved
        // source. The old locator and its bytes remain part of the plan.
        const prior = previous?.[routeKey];
        const boundPath = prior && prior.project === owner.source && agentPath === fallback ? prior.path : agentPath;
        const useCandidate = owner.repo === repo && boundPath === path.join(entry.path, owner.agent);
        let digest = useCandidate ? candidate.manifestOids[owner.agent] || null : null;
        if (!useCandidate) {
            try { digest = hashBlob(readPlanningFile(boundPath, 'manifest.json')); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        result[routeKey] = { path: boundPath, digest, project: owner.source };
    }
    return result;
}

export function planCandidateDependencies(repo, instances, registry, reader) {
    const enabled = new Set(instances.map(instance => `${instance.repo}/${instance.agent}\0${instance.alias || ''}`));
    const missing = new Map();
    for (const instance of instances.filter(instance => instance.repo === repo)) {
        const plan = planManifestDependencyEnables(`${repo}/${instance.agent}`, {
            loadRegistry: () => registry,
            alias: instance.alias,
            profile: instance.profile,
            resolveAgent: reader.locate,
            readAgentManifest: reader.read,
            hasSameRepoAgent: reader.hasSameRepoAgent,
        });
        for (const [list, noWait] of [[plan.before, false], [plan.after, true]]) {
            for (const dependency of list) {
                const alias = String(dependency.alias || '').trim();
                const selection = `${dependency.ref}\0${alias}`;
                if (enabled.has(selection)) continue;
                if (alias && !AGENT_ALIAS_PATTERN.test(alias)) throw planningError('dependency_alias_invalid');
                const [repoName, agentName] = dependency.ref.split('/');
                assertAgentInstanceName(alias || agentName);
                const key = getAgentContainerName(alias || agentName, repoName);
                const collision = Object.hasOwn(registry, key) || [...missing.values()].some(item => item.key === key && item.ref !== dependency.ref);
                if (collision) throw planningError('dependency_instance_conflict');
                const earlier = missing.get(selection);
                if (earlier && earlier.profile !== dependency.profile) throw planningError('dependency_profile_changed');
                if (!earlier || earlier.noWait) missing.set(selection, { ...dependency, alias, key, noWait });
            }
        }
    }
    return [...missing.values()];
}
