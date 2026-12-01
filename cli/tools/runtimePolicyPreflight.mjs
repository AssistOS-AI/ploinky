import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export async function inspectProductionInventory(workspace) {
    if (!path.isAbsolute(workspace) || fs.realpathSync(workspace) !== workspace
        || process.env.PLOINKY_WORKSPACE_ROOT !== workspace || process.cwd() !== workspace) {
        throw new Error('Expected the exact workspace as the working directory and PLOINKY_WORKSPACE_ROOT.');
    }
    const { readAgentRegistrySnapshot } = await import('../utils/agentRegistrySnapshot.js');
    const { collectProdGateRoutes } = await import('../utils/runtime/prodGateInventory.mjs');
    const { checkManifestText, parseRequiredProfiles } = await import('../utils/runtime/profileRules.mjs');
    const { dryCaptureProdGates } = await import('../utils/runtime/mcpProdGates.mjs');
    const { isCanaryRecord } = await import('../sandbox/canaryRecord.mjs');
    const registry = readAgentRegistrySnapshot({ workspaceRoot: workspace });
    if (!registry._config?.static?.agent || Object.values(registry).some(isCanaryRecord)) {
        throw new Error('The deployment needs an identified static graph with no canary in progress.');
    }
    const routes = collectProdGateRoutes({ registry, workspaceProfile: 'prod', prod: true, strict: true });
    const byKey = new Map();
    for (const { routeKey, agentDir } of routes) {
        const dir = fs.realpathSync(agentDir);
        if (!routeKey || (byKey.has(routeKey) && byKey.get(routeKey) !== dir)) {
            throw new Error('An enabled route has an ambiguous source.');
        }
        byKey.set(routeKey, dir);
    }
    if (!byKey.size) throw new Error('The production graph is empty.');
    const capture = dryCaptureProdGates({ prod: true, workspaceProfile: 'prod', routes });
    const inventory = [];
    // Git location overrides must not substitute a different source tree.
    const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    const required = parseRequiredProfiles();
    for (const routeKey of [...byKey.keys()].sort()) {
        const dir = byKey.get(routeKey);
        const file = path.join(dir, 'manifest.json');
        if (!fs.lstatSync(file).isFile()) throw new Error(`${routeKey}: expected a regular manifest`);
        const bytes = fs.readFileSync(file);
        const issues = checkManifestText(bytes.toString('utf8'), required);
        if (issues.length) throw new Error(`${routeKey}: ${issues.join(', ')}`);
        const git = args => execFileSync('git', ['--no-replace-objects', '-C', dir, '-c', 'core.fsmonitor=false', ...args],
            { env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 });
        const head = git(['rev-parse', '--verify', 'HEAD^{commit}']).toString('utf8').trim();
        if (!/^[a-f0-9]{40}$/.test(head)) throw new Error(`${routeKey}: could not establish the source revision`);
        const tree = /^(100644|100755) blob ([a-f0-9]{40})\tmanifest\.json\0$/.exec(
            git(['ls-tree', '-z', head, '--', 'manifest.json']).toString('utf8'));
        const index = git(['ls-files', '--stage', '-z', '--', 'manifest.json']).toString('utf8');
        if (!tree || index !== `${tree[1]} ${tree[2]} 0\tmanifest.json\0`
            || !bytes.equals(git(['cat-file', 'blob', tree[2]]))) {
            throw new Error(`${routeKey}: manifest.json must match the committed source and index`);
        }
        inventory.push([routeKey, dir, head, sha(bytes), capture.routes[routeKey].sha256]);
    }
    // Container/enable IDs legitimately change on restart. The digest identifies
    // selected source and effective profiles, not an individual launch attempt.
    const environmentNames = new Set(required);
    const roles = Object.values(registry).filter(row => row?.type === 'agent'
        && row.profile && !environmentNames.has(row.profile))
        .map(row => [row.repoName, row.agentName, row.alias || '', row.profile])
        .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right), 'en'));
    return { schema: 1, profile: 'prod', count: byKey.size,
        inventoryDigest: 'sha256:' + sha(JSON.stringify([registry._config.static.agent, roles, inventory])) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const [option, workspace, profile, value, format, ...rest] = process.argv.slice(2);
        if (option !== '--workspace' || profile !== '--profile' || value !== 'prod' || format !== '--json' || rest.length) {
            throw new Error('Usage: runtimePolicyPreflight.mjs --workspace <absolute path> --profile prod --json');
        }
        if (process.env.PLOINKY_WORKSPACE_ROOT && process.env.PLOINKY_WORKSPACE_ROOT !== workspace) {
            throw new Error('Workspace environment does not match the requested deployment.');
        }
        process.env.PLOINKY_WORKSPACE_ROOT = workspace;
        console.log(JSON.stringify(await inspectProductionInventory(workspace)));
    } catch (error) {
        process.stderr.write(`Production inventory refused: ${String(error.message).slice(0, 1000)}\n`);
        process.exitCode = 1;
    }
}
