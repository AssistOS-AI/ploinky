import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PLOINKY_WORKSPACE_ROOT } from '../config.js';

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const protectedNames = ['.ploinky', '.ploinky-box', '.data', '.env', '.git', 'node_modules'];

function protectedPeers(root) {
    const quarantines = fs.readdirSync(root).filter(name => name.toLowerCase().startsWith('.ploinky-box.'));
    return [...protectedNames, ...quarantines];
}

function projectedPhysical(absolute) {
    let ancestor = absolute;
    while (!physical(ancestor)) ancestor = path.dirname(ancestor);
    return path.resolve(physical(ancestor), path.relative(ancestor, absolute));
}

function protectedPath(candidate, root) {
    const fold = value => path.resolve(value).toLowerCase();
    const target = fold(candidate);
    const base = fold(root);
    if (target === base || !target.startsWith(`${base}${path.sep}`)) return true;
    const top = path.relative(base, target).split(path.sep)[0];
    if (top.startsWith('.ploinky-box.')) return true;
    return protectedNames.some(name => {
        const protectedRoot = path.join(base, name);
        return target === protectedRoot || target.startsWith(`${protectedRoot}${path.sep}`);
    });
}

function validateEntry(entry, root) {
    if (!entry || typeof entry !== 'object' || !namePattern.test(entry.name || '')
        || typeof entry.path !== 'string' || !entry.path || typeof entry.origin !== 'string'
        || !entry.origin || typeof entry.branch !== 'string' || !entry.branch
        || entry.management !== 'controller' || typeof entry.robotEditable !== 'boolean'
        || !['active', 'legacy-copy'].includes(entry.state)) throw new Error('invalid_editable_registry');
    const absolute = path.resolve(root, entry.path);
    if (protectedPath(absolute, root)) throw new Error('invalid_editable_registry');
    const realRoot = fs.realpathSync(root);
    let ancestor = absolute;
    while (!physical(ancestor)) ancestor = path.dirname(ancestor);
    const realAncestor = physical(ancestor);
    if (realAncestor !== realRoot && protectedPath(realAncestor, realRoot)) throw new Error('invalid_editable_registry');
    if (ancestor === absolute && protectedPath(realAncestor, realRoot)) throw new Error('invalid_editable_registry');
    if (ancestor === absolute && !fs.statSync(absolute).isDirectory()) throw new Error('invalid_editable_registry');
    const projected = projectedPhysical(absolute).toLowerCase();
    for (const name of protectedPeers(root)) {
        const protectedReal = physical(path.join(root, name))?.toLowerCase();
        if (protectedReal && (projected === protectedReal || projected.startsWith(`${protectedReal}${path.sep}`)
            || protectedReal.startsWith(`${projected}${path.sep}`))) throw new Error('invalid_editable_registry');
    }
    for (const key of ['sparse', 'excludes', 'imageBaked']) {
        if (entry[key] !== undefined && entry[key] !== null
            && (!Array.isArray(entry[key]) || entry[key].some(value => typeof value !== 'string'))) {
            throw new Error('invalid_editable_registry');
        }
    }
    return { ...entry, path: absolute };
}

export function readEditableRegistry({ workspaceRoot = PLOINKY_WORKSPACE_ROOT } = {}) {
    const root = path.resolve(workspaceRoot);
    const filename = path.join(root, '.ploinky/data/editable-repos.json');
    let data;
    try { data = fs.readFileSync(filename, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    let parsed;
    try { parsed = JSON.parse(data); } catch { throw new Error('invalid_editable_registry'); }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new Error('invalid_editable_registry');
    const entries = parsed.entries.map(entry => validateEntry(entry, root));
    if (new Set(entries.map(entry => entry.name.toLowerCase())).size !== entries.length
        || new Set(entries.map(entry => entry.path.toLowerCase())).size !== entries.length) throw new Error('invalid_editable_registry');
    for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
            const a = entries[i].path.toLowerCase();
            const b = entries[j].path.toLowerCase();
            const physicalA = projectedPhysical(entries[i].path).toLowerCase();
            const physicalB = projectedPhysical(entries[j].path).toLowerCase();
            if (a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`)
                || physicalA === physicalB || physicalA.startsWith(`${physicalB}${path.sep}`)
                || physicalB.startsWith(`${physicalA}${path.sep}`)) {
                throw new Error('invalid_editable_registry');
            }
        }
    }
    return entries;
}

function physical(value) {
    try { return fs.realpathSync(value); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}

// A lexical match still protects a registered path while it is absent or replaced.
export function resolveRegisteredPath(directory, options = {}) {
    const candidate = path.resolve(directory);
    const real = physical(candidate);
    const matches = readEditableRegistry(options).filter(entry => entry.path === candidate
        || (real && physical(entry.path) === real));
    if (matches.length > 1) throw new Error('ambiguous_editable_registry');
    return matches[0] || null;
}

// Called by the operator command while holding the workspace mutation lease.
export function registerEditableRepo(entry, { workspaceRoot = PLOINKY_WORKSPACE_ROOT, trustedHosts = ['github.com'] } = {}) {
    const root = path.resolve(workspaceRoot);
    const normalized = validateEntry(entry, root);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(normalized.branch) || normalized.branch.includes('..')
        || normalized.branch.includes('//') || normalized.branch.endsWith('/') || normalized.branch.endsWith('.')
        || normalized.branch.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'))) {
        throw new Error('invalid_editable_registry');
    }
    let url;
    try { url = new URL(normalized.origin); } catch { throw new Error('untrusted_origin'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
        || !trustedHosts.map(host => host.toLowerCase()).includes(url.hostname.toLowerCase())
        || !/^\/[^/]+\/[^/]+$/u.test(url.pathname)) throw new Error('untrusted_origin');
    const entries = readEditableRegistry({ workspaceRoot: root });
    const lowerPath = normalized.path.toLowerCase();
    const projected = projectedPhysical(normalized.path).toLowerCase();
    if (entries.some(item => item.name.toLowerCase() === normalized.name.toLowerCase() || item.path.toLowerCase() === lowerPath
        || item.path.toLowerCase().startsWith(`${lowerPath}${path.sep}`) || lowerPath.startsWith(`${item.path.toLowerCase()}${path.sep}`)
        || projectedPhysical(item.path).toLowerCase() === projected
        || projectedPhysical(item.path).toLowerCase().startsWith(`${projected}${path.sep}`)
        || projected.startsWith(`${projectedPhysical(item.path).toLowerCase()}${path.sep}`))) {
        throw new Error('editable_registry_conflict');
    }
    const file = path.join(root, '.ploinky/data/editable-repos.json');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    const stored = [...entries, normalized].map(item => ({ ...item, path: path.relative(root, item.path) }));
    try {
        const fd = fs.openSync(temporary, 'wx', 0o600);
        try { fs.writeFileSync(fd, `${JSON.stringify({ version: 1, entries: stored }, null, 2)}\n`); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
    return normalized;
}
