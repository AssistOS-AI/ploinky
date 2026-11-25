import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { PLOINKY_WORKSPACE_ROOT, REPOS_DIR } from '../utils/config.js';
import { findAgent } from '../utils/utils.js';
import { resolveAgentRepositoryPath } from '../utils/agentRepositorySource.mjs';
import { getConfigSnapshot } from '../utils/workspace.js';
import { verifyProtectedSources } from '../utils/editableRepos/verifyProtected.mjs';

const USAGE = 'Usage: editable-repo verify-protected [--json]';

function readManifest(directory) {
    try { return JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

function staticAgentFact(config) {
    const ref = typeof config?.static?.agent === 'string' ? config.static.agent.trim() : '';
    if (!ref) return null;
    const found = findAgent(ref);
    const agentDir = path.dirname(found.manifestPath);
    return { ref: `${found.repo}/${found.shortAgentName}`, repoDir: resolveAgentRepositoryPath(found.repo),
        agentDir, manifest: readManifest(agentDir) };
}

// The provider the Router would load: its location comes from the same
// resolution as the bridge's module loader.
async function ssoProviderFact(config) {
    const ref = config?.sso?.enabled === true && typeof config.sso.providerAgent === 'string'
        ? config.sso.providerAgent.trim() : '';
    if (!ref) return null;
    const { resolveProviderAgentPath } = await import('../server/auth/genericAuthBridge.js');
    const { tryLoadActiveSnapshot } = await import('../server/auth/providerConfigValues.js');
    const agentDir = resolveProviderAgentPath(ref, tryLoadActiveSnapshot());
    if (!agentDir) {
        throw new Error(`Cannot resolve the SSO provider agent '${ref}'; the protected sources cannot be verified.`);
    }
    return { ref, repoDir: path.dirname(agentDir), agentDir, entryPath: path.join(agentDir, 'runtime', 'index.mjs'),
        manifest: readManifest(agentDir) };
}

function managedRepositories() {
    let entries;
    try { entries = fs.readdirSync(REPOS_DIR, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink())
        .map(entry => ({ name: entry.name, directory: path.join(REPOS_DIR, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

// AgentLib: the selected source of this process, else the workspace checkout.
// Null means the Box image supplies it, which no registry entry can overlap.
function agentLibDirectory(workspaceRoot, env) {
    const selected = String(env.PLOINKY_AGENTLIB_DIR || '').trim();
    if (selected) return selected;
    const local = path.join(workspaceRoot, 'achillesAgentLib');
    return fs.existsSync(local) ? local : null;
}

export async function collectProtectedFacts({ workspaceRoot = PLOINKY_WORKSPACE_ROOT, env = process.env,
    ploinkyDir = path.resolve(import.meta.dirname, '../..') } = {}) {
    const config = getConfigSnapshot();
    return {
        staticAgent: staticAgentFact(config),
        ssoProvider: await ssoProviderFact(config),
        managedRepos: managedRepositories(),
        agentLibDir: agentLibDirectory(workspaceRoot, env),
        ploinkyDir,
    };
}

export async function runEditableRepoCommand(args, {
    workspaceRoot = PLOINKY_WORKSPACE_ROOT,
    collect = collectProtectedFacts,
    write = text => process.stdout.write(text),
} = {}) {
    const [op, ...rest] = args;
    if (op !== 'verify-protected') throw new Error(USAGE);
    let json;
    try {
        ({ values: { json } } = parseArgs({
            args: rest, options: { json: { type: 'boolean' } }, allowPositionals: false, strict: true,
        }));
    } catch { throw new Error(USAGE); }
    const rows = verifyProtectedSources(await collect({ workspaceRoot }), { workspaceRoot });
    const failed = rows.filter(row => row.editableOverlap);
    if (json) {
        write(`${JSON.stringify({ principals: rows }, null, 2)}\n`);
    } else {
        for (const row of rows) {
            const target = row.resolvedPath ?? '(supplied by the Box image)';
            write(`${row.editableOverlap ? 'FAIL' : 'ok  '} ${row.kind} ${row.ref} -> ${target}`
                + ` management=${row.management ?? 'none'} robotEditable=${row.robotEditable}\n`);
        }
        write(failed.length
            ? `${failed.length} protected principal(s) overlap a robot-editable checkout.\n`
            : 'All protected principals are clear of robot-editable checkouts.\n');
    }
    return failed.length ? 1 : 0;
}
