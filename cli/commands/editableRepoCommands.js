import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { PLOINKY_WORKSPACE_ROOT, REPOS_DIR } from '../utils/config.js';
import { findAgent } from '../utils/utils.js';
import { resolveAgentRepositoryPath } from '../utils/agentRepositorySource.mjs';
import { getConfigSnapshot } from '../utils/workspace.js';
import { verifyProtectedSources } from '../utils/editableRepos/verifyProtected.mjs';
import { assertCheckoutPath, cloneEditableCheckout } from '../utils/editableRepos/newCheckout.mjs';
import { createPrivateStore } from '../utils/editableRepos/privateStore.mjs';
import { createProjection } from '../utils/editableRepos/projection.mjs';
import { readEditableRegistry, registerEditableRepo, unregisterEditableRepo,
    validateEditableRepoRegistration } from '../utils/editableRepos/registry.mjs';
import { resolveTrustedHosts, validateTrustedOrigin } from '../utils/editableRepos/trustedFetch.mjs';
import { importVerifiedBundle } from '../utils/editableRepos/verifiedBundle.mjs';
import { withHeldOrAcquiredWorkspaceMutationLease } from '../utils/runtime/maintenanceLocks.js';

const registrationUsage = '<name> [--path <dir>] --origin <url> --branch <branch>'
    + ' [--sparse <dir>]… [--exclude <path>]… [--image-baked <glob>]…';
const usages = {
    'verify-protected': '[--json]',
    register: registrationUsage,
    clone: registrationUsage,
    unregister: '<name>',
    list: '[--json]',
    'store-import': '<name> --expect <commit> [--bundle <file> | <file>]',
};
const USAGE = Object.entries(usages).map(([name, usage], index) =>
    `${index ? '       ' : 'Usage: '}editable-repo ${name} ${usage}`).join('\n');
const registrationOptions = {
    path: { type: 'string' }, origin: { type: 'string' }, branch: { type: 'string' },
    sparse: { type: 'string', multiple: true }, exclude: { type: 'string', multiple: true },
    'image-baked': { type: 'string', multiple: true },
};

function parseOperatorArgs(op, args) {
    if (!Object.hasOwn(usages, op)) {
        throw new Error(USAGE);
    }
    const usage = `Usage: editable-repo ${op} ${usages[op]}`;
    const options = {
        register: registrationOptions,
        clone: registrationOptions,
        list: { json: { type: 'boolean' } },
        'store-import': { expect: { type: 'string' }, bundle: { type: 'string' } },
    };
    let parsed;
    try {
        parsed = parseArgs({ args, options: options[op] || {}, allowPositionals: op !== 'list', strict: true });
    } catch { throw new Error(usage); }
    const { positionals: [name, file], positionals, values } = parsed;
    if (op === 'list') return parsed;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name || '') || positionals.length > (op === 'store-import' ? 2 : 1)
        || (op === 'store-import' && (!values.expect || (values.bundle !== undefined && file !== undefined)))
        || (options[op] === registrationOptions && (!values.origin || !values.branch))) {
        throw new Error(usage);
    }
    return { name, file: values.bundle ?? file ?? '-', values };
}

function registrationEntry(name, values, workspaceRoot, trustedHosts) {
    const checkout = values.path ?? name;
    if (!checkout || /[\0\r\n]/u.test(checkout) || checkout.split(path.sep).includes('..')) {
        throw new Error('invalid_editable_checkout_path');
    }
    const entry = {
        name, path: path.resolve(workspaceRoot, checkout),
        origin: validateTrustedOrigin(values.origin, trustedHosts), branch: values.branch,
        sparse: values.sparse ?? null, excludes: values.exclude ?? [], imageBaked: values['image-baked'] ?? [],
        management: 'controller', robotEditable: true, state: 'active',
    };
    const pathLists = [...(entry.sparse || []), ...entry.excludes, ...entry.imageBaked];
    if (pathLists.some(value => !value || /[\0\r\n]/u.test(value))) throw new Error('invalid_projection_path');
    createProjection(entry);
    return entry;
}

async function runOperatorCommand(op, args, { workspaceRoot, write, testTransport }) {
    const { name, file, values } = parseOperatorArgs(op, args);
    const root = fs.realpathSync(workspaceRoot);
    const options = { workspaceRoot: root };
    if (op === 'list') {
        const entries = readEditableRegistry(options);
        if (values.json) write(`${JSON.stringify({ entries }, null, 2)}\n`);
        else for (const entry of entries) write(`${entry.name}\t${entry.path}\t${entry.branch}\t${entry.state}\n`);
        return 0;
    }
    if (root !== fs.realpathSync(PLOINKY_WORKSPACE_ROOT)) throw new Error('editable_repo_workspace_mismatch');
    for (const directory of ['.ploinky', '.ploinky/data', '.ploinky/running']) {
        assertCheckoutPath(root, path.join(root, directory));
    }
    return withHeldOrAcquiredWorkspaceMutationLease({ operation: `editable-repo-${op}` }, async () => {
        if (op === 'unregister') {
            unregisterEditableRepo(name, options);
            write(`Unregistered ${name}\n`);
        } else if (op === 'store-import') {
            const existing = readEditableRegistry(options)
                .find(entry => entry.name.toLowerCase() === name.toLowerCase());
            const store = createPrivateStore(existing?.name ?? name, options);
            await importVerifiedBundle(store, () => {
                if (file === '-') return process.stdin;
                if (!fs.statSync(file).isFile()) throw new Error('invalid_bundle_file');
                return fs.createReadStream(file);
            }, values.expect);
            write(`Imported ${name} at ${values.expect}\n`);
        } else {
            const trustedHosts = await resolveTrustedHosts();
            const registrationOptions = { ...options, trustedHosts };
            const entry = registrationEntry(name, values, root, trustedHosts);
            const validate = () => {
                validateEditableRepoRegistration(entry, registrationOptions);
                assertCheckoutPath(root, entry.path);
            };
            const register = () => registerEditableRepo(entry, registrationOptions);
            validate();
            if (op === 'clone') {
                if (path.dirname(entry.path) !== root) throw new Error('invalid_editable_checkout_path');
                const store = createPrivateStore(name, { ...options, testTransport });
                const commit = await cloneEditableCheckout(store, entry, { trustedHosts, validate, register,
                    unregister: () => unregisterEditableRepo(name, options) });
                write(`Cloned ${name} at ${commit}\n`);
            } else {
                register();
                write(`Registered ${name}\n`);
            }
        }
        return 0;
    });
}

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
    testTransport,
} = {}) {
    const [op, ...rest] = args;
    if (op !== 'verify-protected') return runOperatorCommand(op, rest, { workspaceRoot, write, testTransport });
    let json;
    try {
        ({ values: { json } } = parseArgs({
            args: rest, options: { json: { type: 'boolean' } }, allowPositionals: false, strict: true,
        }));
    } catch { throw new Error(`Usage: editable-repo verify-protected ${usages['verify-protected']}`); }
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
