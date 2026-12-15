import fs from 'node:fs/promises';
import path from 'node:path';

import { parseStatLine } from './procfs.mjs';
import { assertExactContainerOwnership } from '../../sandbox/docker/containerOwnership.js';
import { AGENTLIB_STABLE_MOUNT_PATH } from '../../../agentlib/contract.mjs';
import { BOX_HEALTH_PROBE_CONTROL_HOST_ROOT } from '../../utils/runtime/healthProbeControlPath.js';

function tupleEqual(a, b) {
    return Boolean(a && b && a.deviceId === b.deviceId && a.rootB64 === b.rootB64 && a.fsTypeB64 === b.fsTypeB64);
}

function sourceWithin(a, b) {
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

async function startOf(pid) {
    const stat = parseStatLine(await fs.readFile(`/proc/${pid}/stat`, 'utf8'));
    return stat?.pid === pid ? String(stat.start) : null;
}

// Engine paths are only compared as strings. All mount table translation happens in the confined reader.
export async function proveMountOrigins(container, entry, record, reader, readStart = startOf, allowed = () => true) {
    const proof = { generation: null, ownTableHash: null, complete: false, root: null, protectedOrigins: [] };
    container.mountProof = proof;
    const origins = record?.config?.workspaceProcessOrigins;
    if (!reader || !origins || origins.version !== 1 || !path.isAbsolute(origins.protectedSource || '')
        || !Array.isArray(origins.binds) || !entry.containerId || entry.containerId !== record?.containerId) return;
    try {
        if (!allowed()) return;
        const start = await readStart(container.firstPid);
        if (!allowed()) return;
        if (typeof start !== 'string' || !/^\d+$/.test(start)) return;
        const matches = container.mounts.map((mount) => origins.binds.find((bind) => bind.target === mount.target
            && bind.source === mount.source && bind.readOnly === mount.readOnly && path.isAbsolute(bind.physicalSource || '')
            && typeof bind.bindIdentity?.dev === 'string' && typeof bind.bindIdentity?.ino === 'string'));
        const knownMounts = container.mounts.map((mount, index) => ({ mount, bind: matches[index] })).filter((item) => item.bind);
        const mergedDir = path.isAbsolute(entry.mergedDir || '') ? entry.mergedDir : '';
        const sources = [...new Set([origins.protectedSource, ...knownMounts.map(({ bind }) => bind.physicalSource),
            ...(mergedDir ? [mergedDir] : [])])];
        const translated = new Map();
        let generation = null, hash = null;
        const sameStamp = (answer) => {
            if (!answer || !answer.generation || !answer.ownTableHash) return false;
            if (generation === null) { generation = answer.generation; hash = answer.ownTableHash; }
            return generation === answer.generation && hash === answer.ownTableHash;
        };
        for (let i = 0; i < sources.length; i += 8) {
            const batch = sources.slice(i, i + 8);
            const answer = await reader.resolveMountSources(batch);
            if (!allowed()) return;
            if (!sameStamp(answer) || !Array.isArray(answer.entries) || answer.entries.length !== batch.length) return;
            batch.forEach((source, index) => translated.set(source, answer.entries[index]));
        }
        const protectedOrigin = translated.get(origins.protectedSource);
        if (!protectedOrigin) return;
        const actual = [];
        let root = null;
        for (let i = 0; i < knownMounts.length; i += 4) {
            const batch = knownMounts.slice(i, i + 4);
            if (!allowed()) return;
            const answer = await reader.describeProcessMounts({ pid: container.firstPid, start, targets: batch.map(({ mount }) => mount.target) });
            if (!allowed()) return;
            if (!sameStamp(answer) || answer.identity?.pid !== container.firstPid || answer.identity?.start !== start
                || !Array.isArray(answer.entries) || answer.entries.length !== batch.length) return;
            if (i === 0) root = answer.root;
            else if (!tupleEqual(root, answer.root)) root = null;
            actual.push(...answer.entries);
        }
        if (!allowed() || await readStart(container.firstPid) !== start || !allowed() || actual.some((tuple, i) =>
            !tupleEqual(tuple, translated.get(knownMounts[i].bind.physicalSource)))) return;
        proof.generation = generation;
        proof.ownTableHash = hash;
        const rootIdentity = origins.rootIdentity;
        if (mergedDir && tupleEqual(root, translated.get(mergedDir)) && rootIdentity
            && typeof rootIdentity.dev === 'string' && typeof rootIdentity.ino === 'string') {
            proof.root = root;
            proof.rootIdentity = rootIdentity;
        }
        proof.protectedOrigins = [protectedOrigin];
        proof.complete = true;
        knownMounts.forEach(({ mount, bind }, index) => {
            const source = translated.get(bind.physicalSource);
            if (tupleEqual(source, actual[index])) {
                mount.origin = actual[index];
                mount.bindIdentity = bind.bindIdentity;
                mount.runtimeBind = Boolean(record.config.binds?.some((expected) => expected.source === bind.source
                    && expected.target === bind.target && (expected.ro === true) === bind.readOnly));
                if (sourceWithin(bind.physicalSource, origins.protectedSource)) mount.secret = true;
            }
        });
    } catch (_) { /* Missing provenance cannot authorize a file. */ }
}

// The protected catalog uses only launch attestations and the helper's own mount table. It never reads a peer process.
// `outcome.transient` is set when the helper could not say (no answer, an answer without a stamp, a changed stamp), so that the
// caller can tell a peer whose attestation contradicts the mount table from a table that could not be read just now.
export async function proveProtectedOrigins(container, entry, record, reader, runTargets, outcome = {}) {
    const origins = record?.config?.workspaceProcessOrigins;
    if (!reader || !origins || origins.version !== 1 || !path.isAbsolute(origins.protectedSource || '')
        || !origins.protectedOrigin || !Array.isArray(origins.binds) || !entry?.containerId
        || entry.containerId !== record?.containerId || !Object.hasOwn(record.config, 'workspaceProcessCredentialMount')) return null;
    try {
        const credential = record.config.workspaceProcessCredentialMount;
        const targets = new Set([...runTargets, ...(credential ? [credential.target] : [])]);
        const protectedBinds = origins.binds.filter((bind) => [...targets].some((target) =>
            typeof target === 'string' && (bind.target === target || bind.target.startsWith(`${target}/`))));
        if (credential && !protectedBinds.some((bind) => bind.target === credential.target && bind.source === credential.source)) return null;
        if (protectedBinds.some((bind) => !path.isAbsolute(bind.physicalSource || '') || !bind.bindIdentity || !bind.origin)) return null;
        const sources = [...new Set([origins.protectedSource, ...protectedBinds.map((bind) => bind.physicalSource)])];
        const translated = new Map();
        let generation = null, ownTableHash = null;
        for (let i = 0; i < sources.length; i += 8) {
            const batch = sources.slice(i, i + 8);
            const answer = await reader.resolveMountSources(batch);
            if (!answer?.generation || !answer?.ownTableHash || !Array.isArray(answer.entries)) { outcome.transient = true; return null; }
            if (answer.entries.length !== batch.length || answer.entries.some((item) => !item)) return null;
            if (generation === null) { generation = answer.generation; ownTableHash = answer.ownTableHash; }
            if (generation !== answer.generation || ownTableHash !== answer.ownTableHash) { outcome.transient = true; return null; }
            batch.forEach((source, index) => translated.set(source, answer.entries[index]));
        }
        if (!tupleEqual(origins.protectedOrigin, translated.get(origins.protectedSource))
            || protectedBinds.some((bind) => !tupleEqual(bind.origin, translated.get(bind.physicalSource)))) return null;
        const matching = protectedBinds.find((bind) => bind.physicalSource === origins.protectedSource);
        return { generation, ownTableHash, entries: [
            { ...origins.protectedOrigin, ...(matching ? { bindIdentity: matching.bindIdentity } : {}) },
            ...protectedBinds.map((bind) => ({ ...bind.origin, bindIdentity: bind.bindIdentity })),
        ] };
    } catch (_) { outcome.transient = true; return null; }
}

// A legacy record can bound its unknown protected mounts to admitted Box sources, but cannot prove their origins.
// This hint permits only a separate per-open private overlay-root witness; it never grants a bind classification.
const BOX_OVERLAY_ROOT = '/home/podman/.local/share/containers/storage/overlay';

export function managedAgent(entry, record, { workspaceHash, boxVerified = false } = {}) {
    if (!boxVerified || entry?.runtime !== 'podman' || record?.runtime !== 'podman'
        || record?.type !== 'agent' || !/^[a-f0-9]{64}$/.test(String(entry.containerId || ''))
        || !/^ploinky_[A-Za-z0-9._-]+$/.test(String(entry.containerName || ''))
        || !/^[A-Za-z0-9_.-]+$/.test(String(record.repoName || ''))
        || !/^[A-Za-z0-9_.-]+$/.test(String(record.agentName || ''))
        || entry.containerId !== record.containerId || !entry.state?.running || !Number.isSafeInteger(Number(entry.state?.pid))
        || Number(entry.state.pid) < 1 || !Array.isArray(entry.mounts)) return false;
    try {
        assertExactContainerOwnership(entry.containerName, record, { Id: entry.containerId, Name: entry.containerName,
            Config: { Labels: entry.ownership?.labels }, HostConfig: { Init: entry.ownership?.init } }, entry.containerId, workspaceHash);
    } catch (_) { return false; }
    const env = Array.isArray(entry.config?.env) ? entry.config.env : [];
    const values = (key) => env.filter((item) => item?.name === key).map((item) => item.value);
    const principal = `agent:${record.repoName}/${record.agentName}`;
    const identities = [...values('PLOINKY_AGENT_ID'), ...values('PLOINKY_AGENT_PRINCIPAL')];
    if (!identities.length || identities.some((value) => value !== principal)
        || values('PLOINKY_AGENT_INSTANCE_ID').length !== 1 || values('PLOINKY_AGENT_INSTANCE_ID')[0] !== record.instanceId
        || values('PLOINKY_AGENT_ENABLE_GENERATION').length !== 1
        || values('PLOINKY_AGENT_ENABLE_GENERATION')[0] !== record.enableGeneration) return false;
    return true;
}

// Why a legacy record's mounts are not bounded, or `null` when they are. The cause is one of a fixed set of codes that names the
// kind of fault and never a path, source or target: `unverified-container` (not a verified managed container), `launch-history`
// (the record does not say what the engine was asked for), `writable-bind` (a writable mount that no registered role explains),
// `unverified-mount` (another mount that no registered role explains) and `workspace` (the workspace or the run targets of the
// Router are not known, which no peer is to blame for). The first check that fails decides, in the order of the checks.
export function legacyBlockReason(entry, record, options = {}) {
    if (!managedAgent(entry, record, options)) return 'unverified-container';
    if (entry.mountsProven !== true || !Array.isArray(record.config?.binds) || !record.config.binds.length || !entry.mounts.length
        || !record.config.binds.some((bind) => bind.target === '/code' && entry.mounts.some((mount) =>
            mount.target === bind.target && mount.source === bind.source && mount.readOnly === (bind.ro === true)))) return 'launch-history';
    if (!Array.isArray(entry.originalBinds) || entry.originalBinds.length !== entry.mounts.length
        || new Set(entry.originalBinds.map((bind) => bind?.target)).size !== entry.originalBinds.length
        || new Set(entry.mounts.map((mount) => mount?.target)).size !== entry.mounts.length
        || entry.originalBinds.some((bind) => !entry.mounts.some((mount) => mount.source === bind.source
            && mount.target === bind.target && mount.readOnly === bind.readOnly))) return 'launch-history';
    const { workspaceRoot, runTargets = [], probeTarget, topologyTarget, descriptorTarget } = options;
    if (!Array.isArray(runTargets) || !runTargets.length || ![probeTarget, topologyTarget, descriptorTarget]
        .every((target) => typeof target === 'string' && target.startsWith('/'))) return 'workspace';
    const graphRoot = BOX_OVERLAY_ROOT;
    if (!path.isAbsolute(workspaceRoot || '') || workspaceRoot === '/' || path.normalize(workspaceRoot) !== workspaceRoot) return 'workspace';
    const within = (value, root) => value === root || value.startsWith(`${root}/`);
    if (within(workspaceRoot, graphRoot) || within(graphRoot, workspaceRoot)) return 'workspace';
    const health = `${BOX_HEALTH_PROBE_CONTROL_HOST_ROOT}/${entry.containerName}`;
    const protectedRoots = [path.join(workspaceRoot, '.data', 'agents'), path.join(workspaceRoot, '.data', 'robots'),
        path.join(workspaceRoot, '.ploinky'), path.join(workspaceRoot, '.ploinky-box')];
    const codeTargets = ['/code', '/code/node_modules', '/code/skills', '/Agent', '/Agent/node_modules', AGENTLIB_STABLE_MOUNT_PATH];
    const launchIds = entry.config.env.filter((item) => item?.name === 'PLOINKY_LAUNCH_ID').map((item) => item.value);
    const validLaunch = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.launchId || '')
        && launchIds.length === 1 && launchIds[0] === record.launchId;
    const registeredReadOnly = (mount) => mount.readOnly === true && record.config.binds.some((bind) =>
        bind.source === mount.source && bind.target === mount.target && bind.ro === true);
    // Staged Podman launches add read-only self-binds alongside the primary code and dependency mounts.
    const stagedSources = new Set(entry.mounts.filter((mount) =>
        (mount.target === '/code' || mount.target === '/code/node_modules') && codeTargets.includes(mount.target)
        && !runTargets.some((target) => within(mount.target, target)) && registeredReadOnly(mount)).map((mount) => mount.source));
    for (const mount of entry.mounts) {
        const source = mount?.source;
        if (typeof source !== 'string' || !path.isAbsolute(source) || path.normalize(source) !== source
            || typeof mount.target !== 'string' || !path.isAbsolute(mount.target)
            || path.normalize(mount.target) !== mount.target) return 'unverified-mount';
        const run = runTargets.some((target) => within(mount.target, target));
        const fixedHealth = source === health && mount.target === probeTarget && mount.readOnly === false;
        const fixedTopology = source === path.join(workspaceRoot, '.ploinky', 'run', 'edge-topology')
            && mount.target === topologyTarget && mount.readOnly === true;
        const fixedDescriptor = validLaunch && source === path.join(workspaceRoot, '.ploinky', 'run', 'router-descriptors', `${record.launchId}.json`)
            && mount.target === descriptorTarget && mount.readOnly === true;
        const codeRole = codeTargets.includes(mount.target) || (source === mount.target && stagedSources.has(source));
        const knownCode = !run && codeRole && registeredReadOnly(mount);
        const ordinary = !run && protectedRoots.some((root) => within(source, root));
        if (!fixedHealth && !fixedTopology && !fixedDescriptor && !knownCode && !ordinary) return mount.readOnly === true ? 'unverified-mount' : 'writable-bind';
    }
    return null;
}

export function legacySourcesBounded(entry, record, options = {}) {
    return legacyBlockReason(entry, record, options) === null;
}

export function privateRootFor(entry, record, options = {}) {
    if (!managedAgent(entry, record, options)) return null;
    if (options.legacy && !legacySourcesBounded(entry, record, options)) return null;
    const prefix = `${BOX_OVERLAY_ROOT}/`;
    if (entry.graphDriver?.name !== 'overlay' || typeof entry.mergedDir !== 'string' || !entry.mergedDir.startsWith(prefix)) return null;
    const match = /^([a-f0-9]{64})\/merged$/.exec(entry.mergedDir.slice(prefix.length));
    if (!match || entry.graphDriver.upperDir !== `${prefix}${match[1]}/diff`
        || entry.graphDriver.workDir !== `${prefix}${match[1]}/work`) return null;
    return { containerId: entry.containerId, layerId: match[1] };
}
