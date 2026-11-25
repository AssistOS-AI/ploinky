// Paths are repository-relative byte strings: Git tree names need not be UTF-8.
const SLASH = 0x2f;
const DOT_GIT = Buffer.from('.git');
const ROBOTEAM = Buffer.from('.roboteam');
const NODE_MODULES = Buffer.from('node_modules');
const DOT = Buffer.from('.');
const DOT_DOT = Buffer.from('..');

/**
 * Splits a repository-relative byte path into its components. Shared with the
 * capture walk so that live paths and tree paths are parsed by one rule.
 */
export function splitProjectionPath(value) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (!bytes.length || bytes[0] === SLASH || bytes.at(-1) === SLASH || bytes.includes(0)) {
        throw new Error('invalid_projection_path');
    }
    const result = [];
    let start = 0;
    for (let i = 0; i <= bytes.length; i++) {
        if (i !== bytes.length && bytes[i] !== SLASH) continue;
        const part = bytes.subarray(start, i);
        if (!part.length || part.equals(DOT) || part.equals(DOT_DOT)) {
            throw new Error('invalid_projection_path');
        }
        result.push(part);
        start = i + 1;
    }
    return result;
}

const components = splitProjectionPath;

function prefix(prefixParts, parts) {
    return prefixParts.length <= parts.length && prefixParts.every((part, i) => part.equals(parts[i]));
}

/** Shared filter for live walks and private-store tree walks. */
export function createProjection({ sparse = null, excludes = [], agentFolders = [] } = {}) {
    if (sparse !== null && !Array.isArray(sparse)) throw new Error('invalid_sparse_cone');
    const cones = sparse?.map(components) ?? null;
    const excluded = excludes.map(components);
    const agentModules = agentFolders.map(folder => [...components(folder), NODE_MODULES]);

    return function project(value, type) {
        const parts = components(value);
        if (parts[0].equals(DOT_GIT)) return 'exclude';
        if (parts.some(part => part.equals(ROBOTEAM))) return 'exclude';
        if (excluded.some(item => prefix(item, parts)) || agentModules.some(item => prefix(item, parts))) return 'exclude';

        // Git cone mode includes top-level files, files immediately under every
        // cone ancestor, and all descendants of each selected directory.
        if (cones) {
            const parent = parts.slice(0, -1);
            const inCone = cones.some(cone => prefix(cone, parts));
            const ancestor = cones.some(cone => prefix(parts, cone));
            const parentAncestor = parent.length === 0 || cones.some(cone => prefix(parent, cone));
            if (!(inCone || (type === 'directory' ? ancestor : parentAncestor))) return 'exclude';
        }
        if (parts.some(part => part.equals(DOT_GIT))) throw new Error('nested_repository');
        if (!['file', 'symlink', 'directory'].includes(type)) throw new Error('unsupported_entry');
        return 'include';
    };
}
