import { createHash } from 'node:crypto';
import { matchesGlob } from 'node:path';

export function digestPlanInput(value) {
    return createHash('sha256').update(JSON.stringify(value, (_, item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
    })).digest('hex');
}

const treeId = snapshot => snapshot?.projectedTree || snapshot?.tree || null;
const identityFields = ['instanceId', 'enableGeneration', 'containerId', 'pid', 'start', 'imageId'];
const instanceIdentity = instance => Object.fromEntries(identityFields.map(key => [key, instance[key] ?? null]));

export function validAgentUpdateBaseline(baseline, deployed, instances) {
    if (!treeId(baseline) || baseline.unproven || !baseline.instances) return false;
    if ((baseline.deployedGeneration ?? null) !== (deployed?.deployedGeneration ?? null)) return false;
    if (Object.keys(baseline.instances).length !== instances.length) return false;
    return instances.every(instance => {
        const current = instanceIdentity(instance);
        const prior = baseline.instances[instance.key];
        return prior && current.instanceId && current.enableGeneration
            && (current.containerId || (current.pid && current.start))
            && (instance.hasImage !== true || current.imageId)
            && digestPlanInput(current) === digestPlanInput(instanceIdentity(prior));
    });
}

function treeChanges(before, after) {
    const index = snapshot => new Map((snapshot?.entries || []).map(entry => [
        Buffer.from(entry.path).toString('hex'), entry,
    ]));
    const old = index(before);
    const next = index(after);
    const changed = [];
    for (const key of new Set([...old.keys(), ...next.keys()])) {
        const left = old.get(key);
        const right = next.get(key);
        if (left?.oid !== right?.oid || left?.mode !== right?.mode) changed.push(String((right || left).path));
    }
    return changed.sort();
}

function withoutContainer(manifest) {
    const { container, ...rest } = manifest;
    return rest;
}

function sourceReport(repo, sources, instances) {
    const managedHeads = new Map();
    const others = new Map();
    const unreviewed = new Map();
    const projections = new Map();
    for (const source of sources) {
        if (source.sourceClass === 'managed') {
            const previous = managedHeads.get(source.repo);
            if (!source.head || (previous && previous !== source.head)) throw new Error('managed_head_uninspectable');
            managedHeads.set(source.repo, source.head);
        }
        const projectedTree = treeId(source);
        if (!projectedTree) continue;
        const entry = { repo: source.repo, path: source.path, projectedTree };
        const key = `${source.repo}\0${source.path}`;
        projections.set(key, entry);
        if (source.sourceClass === 'registered' && source.repo !== repo) {
            const consumers = instances.filter(instance => instance.source === source.path);
            const reference = validAgentUpdateBaseline(source.baseline, source.deployed, consumers)
                ? source.baseline : source.deployed;
            if (projectedTree !== treeId(reference)) others.set(source.repo, { repo: source.repo, projectedTree });
        }
        if (source.sourceClass === 'workspace-unregistered') unreviewed.set(key, entry);
    }
    const ordered = map => [...map.keys()].sort().map(key => map.get(key));
    const unreviewedSources = ordered(unreviewed);
    return { otherRepos: ordered(others), managedHeads: Object.fromEntries(managedHeads),
        unreviewedSources, sourceTrees: ordered(projections),
        unreviewedDigest: digestPlanInput(unreviewedSources) };
}

function privilegeDiff(before, after) {
    const values = list => new Map(list.map(entry => [digestPlanInput(entry), entry]));
    const old = values(before);
    const next = values(after);
    const difference = (left, right) => [...left.keys()].filter(key => !right.has(key)).sort().map(key => left.get(key));
    const added = difference(next, old);
    const removed = difference(old, next);
    return { added, removed, digest: digestPlanInput({ added, removed }) };
}

function hasUnpersistedTool(instance, preparedTree, persistedPolicy) {
    const routeKeys = instance.routeKeys || [instance.routeKey || instance.agent];
    const tools = preparedTree.mcpTools?.[instance.agent] || [];
    return routeKeys.length > 0 && (persistedPolicy === null || routeKeys.some(routeKey =>
        tools.some(tool => !Object.hasOwn(persistedPolicy, `${routeKey} ${tool}`))));
}

export function requiresEditableTarget(requestSource, registryEntry) {
    return (requestSource === 'agent' || requestSource === 'browser') && registryEntry?.robotEditable !== true;
}

// Runtime identity is independent from the selected image reference. A mutable
// tag can move while all instance identities and source paths remain unchanged.
export function classifyAgentUpdate({
    repo, preparedTree, baseline, deployed, headTree, instances = [], persistedPolicy = {},
    runningImages = {}, selectedImages = {}, routeManifestDigests = {}, requestSource = 'cli',
    registryEntry, enabledSources = [], missingDependencies = [], hostOnly = false,
    hostRequired = false, viaHost = false, beforePrivileges = [], afterPrivileges = [],
}) {
    const enabled = instances.filter(instance => instance.repo === repo).sort((a, b) => a.key.localeCompare(b.key));
    const keys = enabled.map(instance => instance.key);
    const valid = validAgentUpdateBaseline(baseline, deployed, enabled);
    const reference = valid ? baseline : treeId(deployed) ? deployed : headTree;
    const changes = treeChanges(reference, preparedTree);
    const source = sourceReport(repo, enabledSources, instances);
    const privilegeDelta = privilegeDiff(beforePrivileges, afterPrivileges);
    const imageChanges = enabled.filter(({ key }) => runningImages[key] !== selectedImages[key])
        .map(({ key }) => ({ instance: key, from: runningImages[key] ?? null, to: selectedImages[key] ?? null }));
    const boundInputs = {
        routeManifests: routeManifestDigests,
        images: { running: runningImages, selected: selectedImages },
        privileges: digestPlanInput(afterPrivileges),
        managedHeads: source.managedHeads,
        sources: source.sourceTrees,
        persistedPolicy: digestPlanInput(persistedPolicy),
        runtimeIdentities: Object.fromEntries(instances.map(instance => [instance.key, instanceIdentity(instance)])),
    };
    const surfaces = Object.fromEntries(enabled.map(instance => [instance.key, instance.surfaces || []]));
    const result = (kind, selected, reasons) => ({ kind, instances: selected, missingDependencies,
        otherRepos: source.otherRepos, unreviewedSources: source.unreviewedSources,
        unreviewedDigest: source.unreviewedDigest, privilegeDelta, boundInputs, surfaces, reasons, imageChanges });
    const refuse = (code, detail) => result('refused', [], [{ code, ...(detail ? { detail } : {}) }]);

    if (hostOnly) return refuse('host_only');
    if (requiresEditableTarget(requestSource, registryEntry)) return refuse('repository_not_editable');
    const absent = enabled.find(({ agent }) => !Object.hasOwn(preparedTree.manifests, agent));
    if (absent) return refuse('enabled_agent_removed', absent.key);
    const baked = changes.find(file => (registryEntry?.imageBaked || []).some(glob => matchesGlob(file, glob)));
    const unavailable = enabled.find(({ key, hasImage }) => hasImage && !selectedImages[key]);
    if (baked || unavailable) return refuse('image_rebuild_required', baked || unavailable.key);

    if (valid && treeId(reference) === treeId(preparedTree)) {
        return imageChanges.length ? result('targeted', imageChanges.map(change => change.instance), [{ code: 'image_changed' }])
            : result('none', [], []);
    }

    const folders = new Set([...Object.keys(preparedTree.manifests), ...Object.keys(reference?.manifests || {})]);
    const activeFolders = new Set(enabled.map(instance => instance.agent));
    const affected = new Set(imageChanges.map(change => change.instance));
    const wholeReasons = [];
    if (!treeId(reference)) wholeReasons.push({ code: 'reference_tree_unavailable' });
    for (const file of changes) {
        const [folder, name, ...nested] = file.split('/');
        if (/^\.github\//u.test(file) || !name && (/\.md$/iu.test(file) || /^LICENSE/u.test(file))) continue;
        if (folders.has(folder) && !activeFolders.has(folder)) continue;
        if (file === 'package.json' || file === 'package-lock.json'
            || (activeFolders.has(folder) && !nested.length && ['package.json', 'package-lock.json'].includes(name))) {
            wholeReasons.push({ code: 'package_changed', detail: file });
        }
        if (activeFolders.has(folder) && name === 'manifest.json' && !nested.length) {
            const earlier = reference?.manifests?.[folder];
            if (!earlier || digestPlanInput(withoutContainer(earlier))
                !== digestPlanInput(withoutContainer(preparedTree.manifests[folder]))) {
                wholeReasons.push({ code: 'manifest_changed', detail: file });
            }
        }
        for (const { key, agent } of enabled) {
            if (!activeFolders.has(folder) || agent === folder) affected.add(key);
        }
    }
    for (const instance of enabled) {
        if (hasUnpersistedTool(instance, preparedTree, persistedPolicy)) {
            wholeReasons.push({ code: 'mcp_policy_unavailable', detail: instance.key });
        }
    }
    if (wholeReasons.length) {
        if (hostRequired && !viaHost) return refuse('host_required');
        return result('whole', instances.map(instance => instance.key).sort(), wholeReasons);
    }
    if (!valid) return result('repo', keys, [{ code: 'baseline_stale' }]);
    return affected.size ? result('targeted', keys.filter(key => affected.has(key)), [{ code: 'source_changed' }])
        : result('none', [], []);
}
