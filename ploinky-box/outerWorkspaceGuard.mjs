// Host-side guard against a planted nested workspace.
//
// Robots can write inside the checkouts registered in
// `<workspace>/.ploinky/data/editable-repos.json`. A robot that creates
// `<registered checkout>/.ploinky` would otherwise make every operator command
// started below that directory resolve the checkout itself as a workspace with
// no registry, which switches off every controller-git guard. Every host-side
// workspace-root resolution therefore calls this guard with the root it
// selected. It continues upward past that root and refuses when an outer
// workspace's registry lists a checkout that is, or contains, the selected
// root, or when that registry cannot be read and validated (fail closed).
//
// Node built-ins only: the callers include modules that must not import the
// CLI configuration. The registry file is parsed here on purpose (the full
// reader in `cli/utils/editableRepos/registry.mjs` imports `config.js`, which
// resolves the workspace root at import time); only the shape needed to locate
// each checkout is checked, and any deviation refuses.
//
// Matching is physical: the registered path (resolved against its workspace)
// is compared by device and inode with every lexical and every real ancestor
// of the selected root, so symlinks, bind mounts and, on a case-insensitive
// volume, a differently capitalised spelling all match. A string comparison
// of the real path backs this up. No case folding is applied: on a
// case-sensitive volume `Robo` and `robo` are different directories.

import fs from 'node:fs';
import path from 'node:path';

import { PloinkyBoxError } from './errors.mjs';

export const OUTER_WORKSPACE_CONFLICT_CODE = 'PLOINKY_BOX_OUTER_WORKSPACE_CONFLICT';
export const EDITABLE_REGISTRY_RELATIVE_PATH = path.join('.ploinky', 'data', 'editable-repos.json');

export class OuterWorkspaceConflictError extends PloinkyBoxError {
    constructor(message, { outerWorkspace, checkout = null, ...options } = {}) {
        super(message, { ...options, code: OUTER_WORKSPACE_CONFLICT_CODE });
        this.outerWorkspace = outerWorkspace;
        this.checkout = checkout;
    }
}

function ancestorChain(value) {
    const chain = [];
    for (let current = value; ; current = path.dirname(current)) {
        chain.push(current);
        if (path.dirname(current) === current) return chain;
    }
}

function identityOf(value, fsApi) {
    try {
        const stat = fsApi.statSync(value, { bigint: true });
        return `${stat.dev}:${stat.ino}`;
    } catch {
        return null;
    }
}

function realpathOf(value, fsApi) {
    try {
        return (fsApi.realpathSync.native || fsApi.realpathSync)(value);
    } catch {
        return null;
    }
}

const within = (value, base) => value === base || value.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);

function isMarkerDirectory(directory, fsApi) {
    try {
        return fsApi.statSync(path.join(directory, '.ploinky')).isDirectory();
    } catch {
        return false;
    }
}

// The registered paths of one outer workspace, absolute. `null` when the
// workspace has no registry file; throws a plain Error naming the defect when
// the file cannot be read or is not the registry shape.
export function readRegisteredPaths(outer, fsApi = fs) {
    const file = path.join(outer, EDITABLE_REGISTRY_RELATIVE_PATH);
    // Only a regular file is read. A symlink, FIFO or device (which a robot
    // that can write the outer workspace's subtree could plant, or which could
    // block this read forever) is an unreadable registry, not an absent one.
    let text;
    try {
        let stat;
        try {
            stat = fsApi.lstatSync(file);
        } catch (error) {
            if (error?.code === 'ENOENT') return null;
            throw error;
        }
        if (!stat.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREGULAR' });
        const fd = fsApi.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
        try {
            if (!fsApi.fstatSync(fd).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREGULAR' });
            text = fsApi.readFileSync(fd, 'utf8');
        } finally {
            fsApi.closeSync(fd);
        }
    } catch (error) {
        throw new Error(`cannot read ${file} (${error?.code || error?.message})`);
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`${file} is not valid JSON`);
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
        throw new Error(`${file} is not a version 1 editable-repository registry`);
    }
    return parsed.entries.map((entry) => {
        if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || !entry.path.trim()) {
            throw new Error(`${file} has an entry without a path`);
        }
        return path.resolve(outer, entry.path);
    });
}

/**
 * The first of the `registered` absolute checkout paths that is, or contains,
 * `candidate`, or null. Physical match: lexical and real prefixes, plus the
 * device and inode of every lexical and real ancestor of `candidate`.
 */
export function registeredCheckoutContaining(candidate, registered, { fsApi = fs } = {}) {
    const resolved = path.resolve(candidate);
    const real = realpathOf(resolved, fsApi);
    const identities = new Set([...ancestorChain(resolved), ...(real ? ancestorChain(real) : [])]
        .map((value) => identityOf(value, fsApi)).filter(Boolean));
    for (const checkout of registered) {
        const physical = realpathOf(checkout, fsApi);
        const checkoutIdentity = identityOf(checkout, fsApi);
        const contains = within(resolved, checkout)
            || (real !== null && within(real, checkout))
            || (physical !== null && real !== null && within(real, physical))
            || (checkoutIdentity !== null && identities.has(checkoutIdentity));
        if (contains) return checkout;
    }
    return null;
}

/**
 * Throw `OuterWorkspaceConflictError` when `workspaceRoot` lies inside, or is,
 * a checkout registered by an outer workspace, or when an outer workspace's
 * registry cannot be validated. Returns `workspaceRoot` otherwise, so callers
 * can wrap their selection.
 *
 * @param {string} workspaceRoot the root the caller selected
 * @param {object} [options]
 * @param {typeof fs} [options.fsApi] file system seam (real `fs` by default)
 * @param {Function} [options.statSync] marker lookup seam used by callers that
 *   inject their own stat
 */
export function assertNotInsideOuterEditableCheckout(workspaceRoot, { fsApi = fs, statSync } = {}) {
    const candidate = path.resolve(workspaceRoot);
    const markerFs = statSync ? { ...fsApi, statSync } : fsApi;
    const real = realpathOf(candidate, fsApi);
    const lexicalChain = ancestorChain(candidate);
    const realChain = real ? ancestorChain(real) : [];
    const candidateIdentity = identityOf(candidate, fsApi);

    // Every ancestor of either spelling that is a workspace of its own.
    const outers = [];
    const seen = new Set();
    for (const directory of [...lexicalChain.slice(1), ...realChain]) {
        const identity = identityOf(directory, fsApi);
        if (identity && identity === candidateIdentity) continue;
        const key = identity || directory;
        if (seen.has(key)) continue;
        seen.add(key);
        if (isMarkerDirectory(directory, markerFs)) outers.push(directory);
    }
    if (!outers.length) return workspaceRoot;
    // Farthest first. A registry nearer to the root may lie inside a checkout
    // that the robot controls, so no registry is read before every farther one
    // has been checked: the first match, or unreadable registry, ends the walk
    // and names the outermost workspace, never a robot-planted one.
    const depth = (value) => value.split(path.sep).length;
    outers.sort((left, right) => depth(left) - depth(right));

    for (const outer of outers) {
        let registered;
        try {
            registered = readRegisteredPaths(outer, fsApi);
        } catch (error) {
            throw new OuterWorkspaceConflictError([
                `Ploinky refused to use "${candidate}" as a workspace.`,
                `It lies below the workspace "${outer}", whose editable-repository registry cannot be validated (${error.message}),`,
                'so Ploinky cannot prove that it is not inside a registered checkout.',
                `Repair the registry, or run Ploinky from "${outer}".`,
            ].join('\n'), { outerWorkspace: outer, cause: error });
        }
        if (!registered) continue;
        const checkout = registeredCheckoutContaining(candidate, registered, { fsApi });
        if (!checkout) continue;
        throw new OuterWorkspaceConflictError([
            `Ploinky refused to use "${candidate}" as a workspace.`,
            `It lies inside the registered editable checkout "${checkout}" of the outer workspace "${outer}".`,
            'Robots can write there, so a nested .ploinky in a checkout must not become a workspace of its own.',
            `Run Ploinky from the outer workspace: cd "${outer}"`,
        ].join('\n'), { outerWorkspace: outer, checkout });
    }
    return workspaceRoot;
}
