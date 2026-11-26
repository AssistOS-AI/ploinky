import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

import { PLOINKY_WORKSPACE_ROOT, REPOS_DIR } from '../utils/config.js';
import { readEditableRegistry } from '../utils/editableRepos/registry.mjs';
import { captureContent } from '../utils/editableRepos/capture.mjs';
import { getActiveProfile } from '../utils/runtime/profileService.js';
import { readAgentsSnapshot } from '../utils/workspace.js';
import { sourceMovementRefused, verifyRepositoryPresent } from '../utils/runtime/preserveSources.js';
import { canRecoverReservation } from '../utils/runtime/mutationAdmission.mjs';
import { prepareDefaultBootRepositories } from './ploinkyboot.js';
import { prepareManifestRepositories } from '../utils/runtime/bootstrapManifest.js';
import { readSourceRefs } from '../utils/runtime/sourceRefs.js';

async function captureSource(source, registered, capture) {
    const children = fs.readdirSync(source, { withFileTypes: true });
    const agentFolders = children.filter(child => child.isDirectory()
        && fs.existsSync(path.join(source, child.name, 'manifest.json'))).map(child => child.name);
    return capture({ ...registered, path: source, agentFolders }, { mode: 'hash-only' });
}

async function readDeployedSource(root, name) {
    const { readUpdateRecord } = await import('./agentUpdate/planningSources.mjs');
    return readUpdateRecord(root, 'deployed', name);
}

export async function verifyWorkspaceSourcesPresent({
    staticAgent, branchPolicy, recoverReservation, workspaceRoot = PLOINKY_WORKSPACE_ROOT,
    verifyRepository = verifyRepositoryPresent, readRegistry = readEditableRegistry,
    readAgents = readAgentsSnapshot, prepareBoot = prepareDefaultBootRepositories,
    prepareManifest = prepareManifestRepositories, checkRecovery = canRecoverReservation,
    capture = captureContent, readDeployed = readDeployedSource,
} = {}) {
    if (recoverReservation && !checkRecovery({ kind: 'recovery', id: recoverReservation })) {
        const error = new Error('reservation_not_recoverable');
        error.code = 'reservation_not_recoverable';
        throw error;
    }
    const sources = new Map();
    const verify = (name, options) => {
        const observed = verifyRepository(name, options);
        sources.set(observed.source, { ...observed, name: observed.registered?.name || name });
        return observed;
    };
    const agents = readAgents();
    const staticRef = staticAgent || agents._config?.static?.agent;
    if (!staticRef) throw sourceMovementRefused('workspace', 'start is not configured');
    const activeProfile = getActiveProfile();
    const rootAlias = Object.values(agents).find(record => record?.type === 'agent' && record.alias === staticRef);
    prepareBoot({ branchPolicy, preserveSources: true, verifyRepository: verify });
    const visited = new Set();
    const prepare = (ref, profile) => prepareManifest(ref, {
        visited, branchPolicy, profile, preserveSources: true, verifyRepository: verify,
    });
    await prepare(rootAlias ? `${rootAlias.repoName}/${rootAlias.agentName}` : staticRef, activeProfile);
    for (const record of Object.values(agents)) {
        if (record?.type === 'agent' && record.repoName && record.agentName) {
            await prepare(`${record.repoName}/${record.agentName}`, record.profile || activeProfile);
        }
    }
    for (const entry of readRegistry({ workspaceRoot })) {
        verify(entry.name, { directory: entry.path, entry });
    }
    for (const observed of sources.values()) {
        if (!observed.legacy) continue;
        try {
            const { name, source, registered } = observed;
            const deployed = await readDeployed(workspaceRoot, name);
            const deployedTree = deployed?.projectedTree || deployed?.tree;
            if (!/^[a-f0-9]{40}$/u.test(deployed?.commit || '') || !/^[a-f0-9]{40}$/u.test(deployedTree || '')) {
                throw new Error('missing deployed revision and projected tree');
            }
            const { projectedTree } = await captureSource(source, registered, capture);
            Object.assign(observed, { commit: deployed.commit, deployedTree, projectedTree });
        } catch (error) {
            throw sourceMovementRefused(observed.name, error.message);
        }
    }
    return sources;
}

export async function digestWorkspaceSources({
    workspaceRoot = PLOINKY_WORKSPACE_ROOT, managedRoot = REPOS_DIR,
    verifySources = verifyWorkspaceSourcesPresent, capture = captureContent, refs = readSourceRefs,
    ...options
} = {}) {
    const sources = await verifySources({ workspaceRoot, capture, ...options });
    let managed;
    try { managed = fs.readdirSync(managedRoot, { withFileTypes: true }); }
    catch (error) {
        if (error.code !== 'ENOENT') throw error;
        managed = [];
    }
    for (const entry of managed) {
        const source = path.join(managedRoot, entry.name);
        if (!entry.isDirectory() || sources.has(source) || !fs.existsSync(path.join(source, '.git'))) continue;
        sources.set(source, { name: entry.name, ...verifyRepositoryPresent(entry.name, { directory: source }) });
    }
    const inventory = [];
    for (const { name, source, registered, commit, ref, projectedTree: precheckedTree, legacy, deployedTree } of sources.values()) {
        const relative = path.relative(workspaceRoot, source);
        if (relative.startsWith('..') || path.isAbsolute(relative)) {
            throw sourceMovementRefused(name, 'checkout is outside the workspace');
        }
        const projectedTree = precheckedTree ?? (await captureSource(source, registered, capture)).projectedTree;
        const kind = registered?.robotEditable ? 'editable' : source.startsWith(`${managedRoot}${path.sep}`) ? 'managed' : 'workspace';
        inventory.push({
            name, kind, path: relative, commit, ref, projectedTree,
            ...(legacy ? { deployedTree, refsDigest: null } : { refsDigest: refs(source) }),
        });
    }
    inventory.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return { digest: createHash('sha256').update(JSON.stringify(inventory)).digest('hex'), inventory };
}

export async function runSourcesDigestCommand([action, ...args], { write = console.log } = {}) {
    if (action !== 'digest') throw new Error('Usage: sources digest --json [--verify-present [--recover-reservation ID]]');
    const { values } = parseArgs({ args, options: {
        json: { type: 'boolean' },
        'verify-present': { type: 'boolean' },
        'recover-reservation': { type: 'string' },
    }, strict: true, allowPositionals: false });
    const recoverReservation = values['recover-reservation'];
    if (recoverReservation !== undefined && (!values['verify-present'] || !/^[a-f0-9]{32}$/u.test(recoverReservation))) {
        throw new Error('sources digest --recover-reservation requires --verify-present and a reservation ID');
    }
    try {
        const report = values['verify-present']
            ? { present: true, sources: (await verifyWorkspaceSourcesPresent({ recoverReservation })).size }
            : await digestWorkspaceSources();
        write(values.json || values['verify-present'] ? JSON.stringify(report) : report.digest);
    } catch (error) {
        if (values.json && error.code) write(JSON.stringify({ error: error.code, source: error.source }));
        throw error;
    }
    return 0;
}
