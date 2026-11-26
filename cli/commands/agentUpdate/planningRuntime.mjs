import path from 'node:path';
import { createHash } from 'node:crypto';
import { getRuntimeForAgent, isSandboxRuntime } from '../../sandbox/docker/common.js';
import { resolveLlmRuntimeAdmissionContext, isLlmRuntimeManifest } from '../../sandbox/docker/llmRuntimeIntegration.js';
import { inspectLocalImageId, normalizeImageId } from '../../sandbox/docker/runtimeImageIdentity.js';
import { assertExactContainerOwnership, IMMUTABLE_CONTAINER_ID,
    OCI_LOG_RUNTIMES } from '../../sandbox/docker/containerOwnership.js';
import { inspectExactContainer } from '../../sandbox/docker/containerFleet.js';
import { workspaceNetworkIdentity } from '../../sandbox/networkIdentity.js';
import { observeSandboxRuntime } from '../../sandbox/bwrap/bwrapFleet.js';
import { resolveManifestRuntimeProfile } from '../../utils/runtime/profileService.js';
import { getManifestEnvSpecs, resolveManifestImage } from '../../utils/security/secretVars.js';
import { manifestEnableEntries, parseEnableDirective } from '../../utils/runtime/bootstrapManifest.js';
import { PolicyStateRepository } from '../../server/policy/PolicyStateRepository.js';
import { readBoxGpuGrant } from '../../../ploinky-box/lib/gpuGrantMarker.mjs';
import { HARDWARE_GATE_ENV, parseHardwareGateValue } from '../../../ploinky-box/hardwareLimitsGate.mjs';
import { existsSync } from 'node:fs';
import { BOX_STORE_ROOT } from '../../sandbox/hardwareLimits/store.mjs';
import { decodePlanningObject, readPlanningFile } from './planningSnapshots.mjs';

export function readPersistedPolicy(workspaceRoot) {
    let document;
    try { document = decodePlanningObject(readPlanningFile(workspaceRoot, '.ploinky/data/router-security/policy-state.json')); }
    catch (error) { return error.code === 'ENOENT' ? {} : null; }
    const store = { currentVersion: () => 1, read: () => ({ document }) };
    const state = new PolicyStateRepository({ store }).snapshot();
    return state.ok ? Object.fromEntries(state.index.mcp) : null;
}

export function hostPlanningFacts(workspaceRoot) {
    const hardware = existsSync(path.join(BOX_STORE_ROOT, 'identity.json')) || parseHardwareGateValue(process.env[HARDWARE_GATE_ENV]) === true;
    const gpu = readBoxGpuGrant({ workspaceRoot });
    return { hardware, gpu: { present: gpu.present, valid: gpu.valid, state: gpu.state, digest: gpu.digest },
        hostRequired: hardware || (gpu.present && (!gpu.valid || gpu.state === 'active')) };
}

function profileFor(manifest, record) {
    return resolveManifestRuntimeProfile(manifest, { agentName: record.agentName, persistedProfileName: record.profile });
}

export function observeRunningInstance(key, record, {
    workspaceRoot, inspectContainer = inspectExactContainer, observeSandbox = observeSandboxRuntime,
} = {}) {
    const { instanceId, enableGeneration, containerId, runtime } = record;
    if (isSandboxRuntime(runtime) || !runtime) {
        const native = instanceId && enableGeneration ? observeSandbox(key, {
            expectedIdentity: { instanceId, enableGeneration },
        }) : null;
        if (native && !['absent', 'live-exact'].includes(native.state)) throw new Error('runtime_identity_unproven');
        const current = native?.state === 'live-exact' ? native.record : null;
        return { instanceId, enableGeneration, pid: current?.pid, start: current?.processIdentity, imageId: null };
    }
    if (!IMMUTABLE_CONTAINER_ID.test(containerId || '') || !OCI_LOG_RUNTIMES.includes(runtime)) {
        return { instanceId, enableGeneration, containerId: null, imageId: null };
    }
    const inspected = inspectContainer(runtime, containerId);
    if (!inspected) return { instanceId, enableGeneration, containerId: null, imageId: null };
    if (typeof inspected.State?.Running !== 'boolean' || inspected.State.Restarting === true) throw new Error('runtime_identity_unproven');
    if (!inspected.State.Running) return { instanceId, enableGeneration, containerId: null, imageId: null };
    assertExactContainerOwnership(key, record, inspected, containerId, workspaceNetworkIdentity(workspaceRoot).hash);
    const imageId = normalizeImageId(inspected.Image);
    if (!imageId) throw new Error('running_image_unproven');
    return { instanceId, enableGeneration, containerId, imageId };
}

export function observeSelectedImage(manifest, record, { inspectSelectedImage = inspectLocalImageId } = {}) {
    const runtime = getRuntimeForAgent(manifest);
    if (isSandboxRuntime(runtime)) return { hasImage: false, selectedImage: null };
    const { profileConfig } = profileFor(manifest, record);
    if (isLlmRuntimeManifest(manifest, profileConfig)) {
        const llm = resolveLlmRuntimeAdmissionContext({ runtime, manifest, profileConfig, agentName: record.agentName,
            alias: record.alias, env: process.env }).startup?.selection;
        const image = llm?.imageDigest || llm?.imageRef;
        return { hasImage: true, selectedImage: image ? inspectSelectedImage(image, runtime) || null : null };
    }
    const image = resolveManifestImage(manifest, profileConfig, { agentName: record.agentName, repoName: record.repoName });
    return { hasImage: true, selectedImage: inspectSelectedImage(image, runtime) || null };
}

const selectorPattern = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const templateSelector = /\{\{(secret|generatedSecret|sharedGeneratedSecret|var):([A-Za-z_][A-Za-z0-9_]*)\}\}/gu;
const gitResourceSelector = /\{\{(GIT_CREDENTIALS_CONTAINER_PATH|GIT_CREDENTIALS_KEY)\}\}/gu;
const sha256 = value => createHash('sha256').update(value).digest('hex');

function declaredPath(workspaceRoot, value) {
    const relative = path.relative(workspaceRoot, path.resolve(workspaceRoot, value));
    if (relative === '..' || relative.startsWith(`..${path.sep}`)) return { externalPathDigest: sha256(value) };
    return { path: relative || '.' };
}

// Only selector names go in the preview or digest. Literal env/expose values
// and resolved credentials never leave the manifest reader.
export function describePlanningPrivileges(key, record, manifest, workspaceRoot, hookBlob = () => undefined) {
    if (!manifest) return [];
    const { profileConfig, network, resolvedProfileName } = profileFor(manifest, record);
    const result = [];
    const append = (kind, details = {}) => result.push({ instance: key, kind, ...details });
    if (manifest.runtime?.resources?.gitCredentials) append('gitCredentials');
    append('profile', { profile: resolvedProfileName });
    if (['host', 'none'].includes(network.mode)) append('network', { mode: network.mode });
    if (manifest['lite-sandbox'] === true) append('lite-sandbox');
    const specs = getManifestEnvSpecs(manifest, profileConfig);
    for (const spec of specs) {
        if (selectorPattern.test(spec.sourceName || '')) append('env', { selector: spec.sourceName, runtime: spec.runtime !== false });
        if (spec.generated?.name && selectorPattern.test(spec.generated.name)) {
            append('generatedSecret', { selector: spec.generated.name, scope: spec.generated.scope });
        }
        const defaultValue = typeof spec.defaultValue === 'string' ? spec.defaultValue : '';
        for (const [, kind, selector] of defaultValue.matchAll(templateSelector)) append(kind, { selector });
        for (const [, selector] of defaultValue.matchAll(gitResourceSelector)) append('gitCredentials', { selector });
    }
    for (const item of Array.isArray(profileConfig?.secrets) ? profileConfig.secrets : []) {
        if (typeof item === 'string' && selectorPattern.test(item)) append('profileSecret', { selector: item });
    }
    const expose = Array.isArray(manifest.expose) ? manifest.expose : Object.values(manifest.expose || {});
    for (const item of expose) {
        const selector = typeof item === 'string' && item.startsWith('$') ? item.slice(1) : item?.ref;
        if (selectorPattern.test(selector || '')) append('expose', { selector });
    }
    const project = record.projectDir || record.projectPath;
    if (typeof project === 'string' && project) append('project', declaredPath(workspaceRoot, project));
    for (const location of new Set([...Object.keys(manifest.volumes || {}), ...Object.keys(profileConfig?.volumes || {})])) {
        append('volume', declaredPath(workspaceRoot, location));
    }
    for (const name of Object.keys(manifest.containerSecurity || {}).sort()) {
        if (/^[a-zA-Z][a-zA-Z0-9_-]*$/u.test(name) && manifest.containerSecurity[name]) append('containerSecurity', { name });
    }
    for (const hook of ['preinstall', 'hosthook_aftercreation', 'hosthook_postinstall']) {
        const value = profileConfig?.[hook];
        if (typeof value === 'string' && value) append('hostHook', { hook, digest: hookBlob(value) || sha256(value) });
    }
    for (const raw of manifestEnableEntries(manifest, resolvedProfileName)) {
        const dependency = parseEnableDirective(raw);
        const ref = /^(?:[A-Za-z0-9_.-]+[/:])?[A-Za-z0-9_.-]+/u.exec(dependency?.spec || '')?.[0];
        if (ref) append('enable', { ref });
    }
    const mode = record.runMode || record.mode || 'default';
    if (/^[A-Za-z0-9_-]+$/u.test(mode)) append('enableMode', { mode });
    return result;
}
