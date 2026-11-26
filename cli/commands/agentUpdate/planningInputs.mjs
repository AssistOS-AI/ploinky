import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PLOINKY_WORKSPACE_ROOT } from '../../utils/config.js';
import { readAgentRegistrySnapshot } from '../../utils/agentRegistrySnapshot.js';
import { readEditableRegistry } from '../../utils/editableRepos/registry.mjs';
import { createPrivateStore } from '../../utils/editableRepos/privateStore.mjs';
import { hashBlob } from '../../utils/editableRepos/capture.mjs';
import { readCheckoutMetadata } from '../../utils/editableRepos/gitData.mjs';
import { fetchUpstream } from '../../utils/editableRepos/trustedFetch.mjs';
import { runWithRepositoryResolutionScope } from '../../utils/agentRepositorySource.mjs';
import { activeAgentLibSelection } from '../../sandbox/agentLibGrant.js';
import { AGENTLIB_ENV } from '../../../agentlib/contract.mjs';
import { classifyAgentUpdate, digestPlanInput, requiresEditableTarget, validAgentUpdateBaseline } from './plan.mjs';
import { capturePlanningSnapshot, decodePlanningObject, loadSnapshotManifests, planningError,
    pathRootFromEntry, readPlanningFile, readStoredSnapshot } from './planningSnapshots.mjs';
import { importCheckoutHead } from './planningHead.mjs';
import { readCheckoutHeadSnapshot } from './planningHeadRead.mjs';
import { collectEnabledSources, createManifestReader, enabledRegistryEntries, planCandidateDependencies,
    readRouteManifestDigests, readUpdateRecord, resolvePlanningSource } from './planningSources.mjs';
import { describePlanningPrivileges, hostPlanningFacts, observeRunningInstance, observeSelectedImage,
    readPersistedPolicy } from './planningRuntime.mjs';
import { selectRollbackTarget } from './rollbackTarget.mjs';
import { retirePreviewCapture } from './retention.mjs';
export { persistPreview, previewAgentUpdate } from './planningPreview.mjs';

const CORE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const safeName = value => typeof value === 'string' && NAME.test(value) && !value.includes('..');

function readPlanningRouting(workspaceRoot) {
    try { return decodePlanningObject(readPlanningFile(workspaceRoot, '.ploinky/routing.json')); }
    catch (error) {
        if (error.code === 'ENOENT') return { routes: {} };
        throw error;
    }
}

function isHostSource(repo, entry) {
    const hostNames = [path.basename(path.resolve(CORE_ROOT)), 'ploinky', 'achillesAgentLib'];
    if (hostNames.some(name => name.toLowerCase() === repo.toLowerCase())) return true;
    if (!entry) return false;
    const agentLib = process.env[AGENTLIB_ENV.dir] ? activeAgentLibSelection().sourceDir : null;
    return [CORE_ROOT, agentLib].filter(Boolean).some(directory => {
        const real = fs.realpathSync(directory);
        return entry.path === real || real.startsWith(`${entry.path}${path.sep}`)
            || entry.path.startsWith(`${real}${path.sep}`);
    });
}

async function readReference(store, record, entry, noWrite) {
    if (!record) return null;
    const projectedTree = record.projectedTree || record.tree;
    if (!projectedTree) return record;
    let material;
    try { material = readStoredSnapshot(store, projectedTree); }
    catch (error) {
        if (!record.commit) throw error;
        material = readStoredSnapshot(store, record.commit, { entry, commit: true });
        if (material.projectedTree !== projectedTree) throw planningError('snapshot_tree_mismatch');
        if (!noWrite) await materializeProjection(store, material, entry);
    }
    return { ...record, ...material };
}

function readHead(entry, readMetadata) {
    if (entry.state === 'legacy-copy') return null;
    try { return readMetadata(entry.path); }
    catch (error) {
        if (error.code !== 'metadata-uninspectable') throw error;
        return null;
    }
}

async function headSnapshot(store, entry, checkout, { noWrite, importHead }) {
    if (!checkout?.commit) return null;
    let material;
    try { material = readStoredSnapshot(store, checkout.commit, { entry, commit: true }); }
    catch (error) {
        if (!['private_store_tampered', 'private_store_git_failed'].includes(error.message)) throw error;
        if (noWrite) return readCheckoutHeadSnapshot(entry, checkout.commit);
        material = await importHead(store, entry, checkout.commit);
    }
    if (!noWrite) await materializeProjection(store, material, entry);
    return material;
}

async function materializeProjection(store, snapshot, entry) {
    const projection = await store.projectTree(snapshot.commit, entry);
    if (projection.projectedTree !== snapshot.projectedTree) throw planningError('snapshot_tree_mismatch');
}

function classifyOptions(repo, input, state) {
    return { repo, requestSource: input.requestSource, viaHost: input.viaHost, hostRequired: state.hardware?.hostRequired,
        ...state };
}

function refusedPreparation(repo, request, code) {
    const plan = { kind: 'refused', instances: [], missingDependencies: [], reasons: [{ code }] };
    return { repo, agent: request.agent, request, plan };
}

function normalizedIdentity(value) {
    return { instanceId: value.instanceId ?? null, enableGeneration: value.enableGeneration ?? null,
        containerId: value.containerId ?? null, pid: value.pid ?? null, start: value.start ?? null, imageId: value.imageId ?? null };
}

function readLaunchManifest(instance, repo, candidate) {
    if (instance.repo === repo) return { manifest: candidate.manifests[instance.agent], digest: candidate.manifestOids[instance.agent] };
    const bytes = readPlanningFile(instance.source, `${instance.agent}/manifest.json`);
    return { manifest: decodePlanningObject(bytes), digest: hashBlob(bytes) };
}

function instanceInput(instance, record) {
    return digestPlanInput({ source: instance.source, repo: instance.repo, agent: instance.agent, alias: instance.alias,
        profile: instance.profile || 'default', runMode: record.runMode || record.mode || 'default',
        projectPath: record.projectPath, develRepo: record.develRepo });
}

function hookId(snapshot, agent, source) {
    const relative = path.posix.normalize(`${agent}/${source}`);
    return snapshot?.entries?.find(item => String(item.path) === relative)?.oid;
}

function collectLaunchFacts({ instances, registry, repo, candidate, reference, observeSelected, workspaceRoot }) {
    const beforePrivileges = [];
    const afterPrivileges = [];
    const runningImages = Object.create(null);
    const selectedImages = Object.create(null);
    const manifests = Object.create(null);
    const instanceInputs = Object.create(null);
    for (const instance of instances) {
        const record = registry[instance.key];
        const target = instance.repo === repo;
        const { manifest, digest } = readLaunchManifest(instance, repo, candidate);
        runningImages[instance.key] = instance.imageId ?? null;
        instanceInputs[instance.key] = instanceInput(instance, record);
        if (!manifest) continue;
        manifests[instance.key] = digest;
        const image = observeSelected(manifest, record);
        instance.hasImage = image.hasImage;
        selectedImages[instance.key] = image.selectedImage;
        const hookBlob = target ? source => hookId(candidate, instance.agent, source) : undefined;
        const privileges = describePlanningPrivileges(instance.key, record, manifest, workspaceRoot, hookBlob);
        afterPrivileges.push(...privileges);
        const before = target ? describePlanningPrivileges(instance.key, record, reference?.manifests?.[instance.agent],
            workspaceRoot, source => hookId(reference, instance.agent, source)) : privileges;
        beforePrivileges.push(...before);
        if (target) instance.surfaces = ['server', ...(candidate.mcpTools[instance.agent]?.length ? ['per-call tool'] : []),
            ...(manifest.web || manifest.ui ? ['browser asset'] : [])];
    }
    return { beforePrivileges, afterPrivileges, runningImages, selectedImages, launchManifests: manifests, instanceInputs };
}

function observeDependencyImages(dependencies, reader, observeSelected) {
    const images = Object.create(null);
    for (const dependency of dependencies) {
        const source = reader.locate(dependency.ref);
        const manifest = reader.read(source.manifestPath, source);
        const { hasImage, selectedImage } = observeSelected(manifest, {
            repoName: source.repo, agentName: source.shortAgentName, alias: dependency.alias, profile: dependency.profile,
        });
        if (hasImage && !selectedImage) throw planningError('image_rebuild_required');
        images[`${dependency.ref}\0${dependency.alias || ''}`] = selectedImage;
    }
    return images;
}

async function captureLaunchSources({ entries, entry, enabledSources, workspaceRoot, operationId, capture, createStore }) {
    const snapshots = Object.create(null);
    for (const record of entries) {
        const source = pathRootFromEntry(record.name, record.path);
        if (source.path === entry.path) continue;
        const otherEntry = { ...source, ...record, path: source.path };
        const store = record.registered ? createStore(record.name, { workspaceRoot }) : null;
        const ref = store ? `refs/ploinky/operations/${operationId}/candidate` : null;
        const snapshot = await capture(otherEntry, store ? { mode: 'write', store, ref } : { mode: 'hash-only' });
        const projection = enabledSources.find(item => item.path === source.path)?.projectedTree;
        if (projection && snapshot.projectedTree !== projection) {
            throw planningError('content_changed');
        }
        const deployed = enabledSources.find(item => item.path === source.path)?.deployed;
        snapshots[record.name] = { ...snapshot, snapshotRef: ref, entry: otherEntry, store,
            deployedGeneration: deployed?.deployedGeneration ?? null };
    }
    return snapshots;
}

export function observeRuntimeIdentities({ workspaceRoot = PLOINKY_WORKSPACE_ROOT } = {}, {
    readRegistry = readAgentRegistrySnapshot, observeRunning = observeRunningInstance,
} = {}) {
    return Object.fromEntries(enabledRegistryEntries(readRegistry({ workspaceRoot })).map(([key, record]) =>
        [key, normalizedIdentity(observeRunning(key, record, { workspaceRoot }))]));
}

export async function prepareAgentUpdate({ repo, agent, requestSource = 'cli', viaHost = false, noWrite = false,
    fetch = false, operationId, preview = false, pinnedCommit = null, workspaceRoot = PLOINKY_WORKSPACE_ROOT } = {}, dependencies = {}) {
    if (!safeName(repo) || !safeName(agent)) throw planningError('invalid_agent_ref');
    if (noWrite && fetch) throw planningError('fetch_requires_write');
    if (operationId && !safeName(operationId)) throw planningError('invalid_operation_id');
    const request = { repo, agent, requestSource, viaHost, workspaceRoot, operationId, ...(preview && { preview }) };
    if (isHostSource(repo)) return { ...refusedPreparation(repo, request, 'host_only'), noWrite };
    const previewCapture = preview && !noWrite ? { id: randomBytes(16).toString('hex') } : null;
    try {
        const result = await runWithRepositoryResolutionScope(() =>
            collectPreparation(request, { noWrite, fetch, pinnedCommit, previewCapture }, dependencies));
        return { ...result, noWrite, ...(previewCapture && { previewCapture }) };
    } catch (error) {
        if (previewCapture) retirePreviewCapture({ previewCapture });
        throw error;
    }
}

async function collectPreparation(request, options, {
    readRegistry = readAgentRegistrySnapshot, readRegistered = readEditableRegistry, resolveSource = resolvePlanningSource,
    capture = capturePlanningSnapshot, createStore = createPrivateStore, readMetadata = readCheckoutMetadata,
    importHead = importCheckoutHead, fetchCandidate = fetchUpstream, collectSources = collectEnabledSources,
    readRouting = readPlanningRouting, readPolicy = readPersistedPolicy, observeRunning = observeRunningInstance,
    observeSelected = observeSelectedImage, observeHardware = hostPlanningFacts, resolveAgent,
} = {}) {
    const { repo, agent, requestSource, workspaceRoot, operationId } = request;
    const { noWrite, fetch, pinnedCommit, previewCapture } = options;
    const registered = readRegistered({ workspaceRoot });
    let entry;
    try { entry = resolveSource(repo, registered, { workspaceRoot }); }
    catch (error) {
        if (error.code === 'ENOENT') return refusedPreparation(repo, request, 'agent_not_found');
        throw error;
    }
    if (isHostSource(repo, entry)) return refusedPreparation(repo, request, 'host_only');
    const registryEntry = entry.registered ? entry : null;
    if (requiresEditableTarget(requestSource, registryEntry) || ((fetch || pinnedCommit) && !registryEntry)) {
        return refusedPreparation(repo, request, 'repository_not_editable');
    }
    const captureOptions = { agentFolders: entry.agentFolders };
    const registry = readRegistry({ workspaceRoot });
    const routing = readRouting(workspaceRoot);
    const sources = new Map([[repo, entry]]);
    const instances = enabledRegistryEntries(registry).map(([key, record]) => {
        if (!safeName(record.repoName) || !safeName(record.agentName)) throw planningError('instance_source_uninspectable');
        if (!sources.has(record.repoName)) {
            sources.set(record.repoName, resolveSource(record.repoName, registered, { workspaceRoot }));
        }
        return { key, repo: record.repoName, agent: record.agentName, profile: record.profile || '', alias: record.alias || '',
            source: sources.get(record.repoName).path, routeKeys: [], ...observeRunning(key, record, { workspaceRoot }) };
    });
    const targetInstances = instances.filter(instance => instance.repo === repo);
    const instanceRepos = Object.fromEntries(instances.map(instance => [instance.key, sources.get(instance.repo).name]));
    const store = createStore(entry.name, { workspaceRoot });
    if (previewCapture) previewCapture.store = store;
    const refId = previewCapture?.id ?? operationId;
    const ref = refId ? `refs/ploinky/operations/${refId}/candidate` : 'refs/ploinky/capture';
    const live = await capture(entry, { ...captureOptions, mode: noWrite ? 'hash-only' : 'write', store, ref });
    if (previewCapture) previewCapture.projectedTree = live.projectedTree;
    const checkout = readHead(entry, readMetadata);
    const deployedRecord = readUpdateRecord(workspaceRoot, 'deployed', entry.name);
    const baselineRecord = readUpdateRecord(workspaceRoot, 'baselines', entry.name);
    const baselineValid = validAgentUpdateBaseline(baselineRecord, deployedRecord, targetInstances);
    const deployed = await readReference(store, deployedRecord, entry, noWrite);
    const baseline = baselineValid ? await readReference(store, baselineRecord, entry, noWrite) : baselineRecord;
    const needHead = !baselineValid && !deployed || fetch || pinnedCommit;
    const head = needHead ? await headSnapshot(store, entry, checkout, { noWrite, importHead }) : null;
    let projected = live;
    let fetchedCommit = pinnedCommit;
    if (fetch) fetchedCommit = (await fetchCandidate(store, entry)).commit;
    if (fetchedCommit) {
        if (!head || checkout.symbolicRef !== `refs/heads/${entry.branch}` || head.projectedTree !== live.projectedTree) {
            throw planningError('local_changes');
        }
        try { store.run(['merge-base', '--is-ancestor', checkout.commit, fetchedCommit]); }
        catch { throw planningError('not_fast_forward'); }
        projected = readStoredSnapshot(store, fetchedCommit, { entry, commit: true });
        if (!noWrite) await materializeProjection(store, projected, entry);
    }
    const requiredAgents = new Set([agent, ...targetInstances.map(instance => instance.agent)]);
    const candidate = loadSnapshotManifests(projected, { requiredAgents });
    const reference = baselineValid ? baseline : deployed || head;
    const referenceManifests = reference?.entries ? loadSnapshotManifests(reference, { requiredAgents }) : reference;
    const earlier = { baseline: baselineValid ? referenceManifests : baseline, deployed: !baselineValid && deployed ? referenceManifests : deployed,
        headTree: !baselineValid && !deployed ? referenceManifests : head };
    const reader = createManifestReader({ repo, entry, candidate, workspaceRoot, resolveAgent });
    const launch = collectLaunchFacts({ instances, registry, repo, candidate, reference: referenceManifests, observeSelected, workspaceRoot });
    if (entry.imageBaked?.length) for (const instance of targetInstances) instance.surfaces?.push('image-baked');
    const persistedPolicy = readPolicy(workspaceRoot);
    const hardware = observeHardware(workspaceRoot);
    const enabledSources = await collectSources({ repo, entry, live, instances, registered, workspaceRoot });
    const routeManifestDigests = readRouteManifestDigests(routing, instances, { repo, entry, candidate, workspaceRoot });
    const state = { ...earlier, ...launch, instances, persistedPolicy, routeManifestDigests,
        preparedTree: candidate, registryEntry, enabledSources, hardware };
    let plan = classifyAgentUpdate(classifyOptions(repo, request, state));
    if (plan.kind !== 'refused' && !candidate.manifests[agent]) return refusedPreparation(repo, request, 'agent_not_found');
    if (!['none', 'refused'].includes(plan.kind)) {
        plan = { ...plan, missingDependencies: planCandidateDependencies(repo, instances, registry, reader) };
    }
    const dependencyImages = observeDependencyImages(plan.missingDependencies, reader, observeSelected);
    plan.boundInputs = { ...plan.boundInputs, launchManifests: launch.launchManifests,
        instanceInputs: launch.instanceInputs, dependencyManifests: reader.digests, dependencyImages };
    let rollback = null;
    if (plan.kind !== 'refused' && (plan.kind !== 'none' || fetchedCommit)) {
        try { rollback = selectRollbackTarget({ baseline, baselineValid, deployed, head }); }
        catch (error) {
            if ((error.code || error.message) !== 'no_rollback_target') throw error;
        }
    }
    const inputDigest = digestPlanInput({ repo, agent, entry, preparedTree: candidate.projectedTree, liveTree: live.projectedTree,
        checkout: checkout && { commit: checkout.commit, symbolicRef: checkout.symbolicRef, index: checkout.index?.checksum },
        fetchedCommit, rollbackTree: rollback?.projectedTree, deployedGeneration: deployed?.deployedGeneration,
        plan, hardware });
    const participating = new Map();
    if (plan.kind === 'whole') {
        for (const item of sources.values()) participating.set(item.path, item);
        for (const item of registered) participating.set(item.path, { ...item, registered: true });
    }
    for (const dependency of plan.missingDependencies) {
        const remote = resolveSource(dependency.ref.split('/')[0], registered, { workspaceRoot });
        participating.set(remote.path, remote);
    }
    const otherSourceSnapshots = operationId && !noWrite && !request.preview
        ? await captureLaunchSources({ entries: participating.values(), entry, enabledSources, workspaceRoot,
            operationId, capture, createStore }) : {};
    return { repo, agent, workspaceRoot, request, plan, entry, candidate, prepared: candidate, live, captureOptions, noWrite,
        rollback, baseline, deployed, head, store, checkout, fetchedCommit, inputDigest, instanceRepos,
        otherSourceSnapshots, hardware, reference };
}

export async function verifyAgentUpdatePreparation(preparation, dependencies) {
    const fresh = await prepareAgentUpdate({ ...preparation.request, noWrite: true, pinnedCommit: preparation.fetchedCommit }, dependencies);
    if (fresh.inputDigest === preparation.inputDigest && fresh.inputDigest) return fresh;
    const previous = preparation.plan.boundInputs;
    const current = fresh.plan.boundInputs;
    if (current && digestPlanInput(previous.managedHeads) !== digestPlanInput(current.managedHeads)) {
        throw planningError('revision_mismatch');
    }
    const changed = fresh.candidate?.projectedTree !== preparation.candidate?.projectedTree
        || fresh.live?.projectedTree !== preparation.live?.projectedTree
        || fresh.plan.unreviewedDigest !== preparation.plan.unreviewedDigest
        || digestPlanInput(fresh.plan.otherRepos ?? []) !== digestPlanInput(preparation.plan.otherRepos ?? [])
        || (current && ['launchManifests', 'routeManifests', 'dependencyManifests'].some(key =>
            digestPlanInput(previous[key]) !== digestPlanInput(current[key])));
    throw planningError(changed ? 'content_changed' : 'revision_mismatch');
}

function sameInput(before, after, code = 'revision_mismatch') {
    if (digestPlanInput(before) !== digestPlanInput(after)) throw planningError(code);
}

function restrictToOriginalKeys(previous, current) {
    return Object.fromEntries(Object.keys(previous).map(key => [key, current[key]]));
}

function checkoutConfiguration({ agentFolders, ...entry }) {
    return entry;
}

// This check runs after a fetch was applied or earlier launches changed their
// runtime tuples. Existing consumers must still use the same bound content,
// manifest, profile and local image IDs. Newly enabled dependencies may add
// registry and route entries and are verified by their planned manifests.
export async function verifyAgentUpdateConsumer(preparation, {
    readRegistry = readAgentRegistrySnapshot, readRegistered = readEditableRegistry, resolveSource = resolvePlanningSource,
    capture = capturePlanningSnapshot, collectSources = collectEnabledSources,
    readRouting = readPlanningRouting, observeSelected = observeSelectedImage, observeHardware = hostPlanningFacts, resolveAgent,
} = {}) {
    const { repo, workspaceRoot, entry, plan } = preparation;
    const previous = plan.boundInputs;
    return runWithRepositoryResolutionScope(async () => {
        const registered = readRegistered({ workspaceRoot });
        sameInput(checkoutConfiguration(entry), checkoutConfiguration(resolveSource(repo, registered, { workspaceRoot })));
        const registry = readRegistry({ workspaceRoot });
        const routing = readRouting(workspaceRoot);
        const enabled = enabledRegistryEntries(registry);
        const dependencies = new Set(plan.missingDependencies.map(item => item.key));
        if (enabled.some(([key]) => !Object.hasOwn(previous.instanceInputs, key) && !dependencies.has(key))) {
            throw planningError('revision_mismatch');
        }
        const instances = enabled.filter(([key]) => Object.hasOwn(previous.instanceInputs, key))
            .map(([key, record]) => ({ key, repo: record.repoName, agent: record.agentName, profile: record.profile || '',
                alias: record.alias || '', source: resolveSource(record.repoName, registered, { workspaceRoot }).path, routeKeys: [] }));
        if (instances.length !== Object.keys(previous.instanceInputs).length) throw planningError('revision_mismatch');
        const live = await capture(entry, { ...preparation.captureOptions, mode: 'hash-only' });
        if (live.projectedTree !== preparation.candidate.projectedTree) throw planningError('content_changed');
        const requiredAgents = new Set(instances.filter(instance => instance.repo === repo).map(instance => instance.agent));
        const candidate = loadSnapshotManifests(live, { requiredAgents });
        const launch = collectLaunchFacts({ instances, registry, repo, candidate, observeSelected, workspaceRoot });
        sameInput(previous.instanceInputs, launch.instanceInputs);
        sameInput(previous.launchManifests, launch.launchManifests, 'content_changed');
        sameInput(previous.images.selected, launch.selectedImages);
        sameInput(previous.privileges, digestPlanInput(launch.afterPrivileges));
        if (preparation.hardware) sameInput(preparation.hardware, observeHardware(workspaceRoot));

        const routes = readRouteManifestDigests(routing, instances, { repo, entry, candidate, workspaceRoot,
            previous: previous.routeManifests });
        sameInput(previous.routeManifests, restrictToOriginalKeys(previous.routeManifests, routes), 'content_changed');
        const reader = createManifestReader({ repo, entry, candidate, workspaceRoot, resolveAgent });
        planCandidateDependencies(repo, instances, registry, reader);
        sameInput(previous.dependencyImages, observeDependencyImages(plan.missingDependencies, reader, observeSelected));
        sameInput(previous.dependencyManifests, reader.digests, 'content_changed');

        const sources = await collectSources({ repo, entry, live, instances, registered, workspaceRoot });
        const next = classifyAgentUpdate({ repo, preparedTree: candidate, instances, enabledSources: sources }).boundInputs;
        sameInput(previous.managedHeads, next.managedHeads);
        sameInput(previous.sources.filter(source => source.path !== entry.path),
            next.sources.filter(source => source.path !== entry.path), 'content_changed');
        return true;
    });
}
