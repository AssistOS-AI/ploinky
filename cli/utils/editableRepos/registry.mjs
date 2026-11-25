import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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

function nativePhysical(value) {
    try { return fs.realpathSync.native(value); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}

function fileIdentity(value) {
    try {
        const stat = fs.statSync(value, { bigint: true });
        return `${stat.dev}:${stat.ino}`;
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
    }
}

function ancestors(value) {
    const chain = [];
    for (let current = value; ; current = path.dirname(current)) {
        chain.push(current);
        if (path.dirname(current) === current) return chain;
    }
}

const within = (value, base) => value === base || value.startsWith(`${base}${path.sep}`);

/**
 * The path the OS, and so Git, opens for `value` relative to `base`, without
 * lexical normalisation first: a `..` after a symlink climbs from the
 * symlink's target, never from the spelling. The deepest existing prefix of
 * the raw spelling is resolved by realpath; a missing remainder is appended
 * (lexically, which only ever moves it closer to that real prefix).
 */
export function physicalPath(value, base = process.cwd()) {
    const raw = String(value);
    const parts = (path.isAbsolute(raw) ? raw : `${base}${path.sep}${raw}`).split(path.sep);
    for (let count = parts.length; count > 0; count--) {
        let real = null;
        try { real = fs.realpathSync.native(parts.slice(0, count).join(path.sep) || path.sep); }
        catch (error) { if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'ENAMETOOLONG'].includes(error.code)) throw error; }
        if (real) {
            const tail = parts.slice(count).filter(Boolean).join(path.sep);
            return { real, tail, full: tail ? path.resolve(real, tail) : real };
        }
    }
    return { real: path.sep, tail: raw, full: path.resolve(path.sep, raw) };
}

/**
 * The registered checkout that is `directory` or contains it, as
 * `{ entry, exact }`, or null. Matching uses, in turn: the lexical path (which
 * still protects a registered path while it is absent or replaced), the
 * dev:ino of every lexical ancestor and of every ancestor of the physical
 * path (symlinked, dotted, bind-mounted and differently cased spellings), and
 * a case-insensitive comparison of the physical spelling for a tail that does
 * not exist yet. One registry read per call; `entries` lets a single
 * discovery pass reuse the snapshot it read.
 */
export function findRegisteredCheckout(directory, { entries = null, ...options } = {}) {
    const list = entries || readEditableRegistry(options);
    if (!list.length) return null;
    const candidate = path.resolve(directory);
    const { real, tail } = physicalPath(directory);
    const projected = (tail ? path.join(real, tail) : real).toLowerCase();
    const chains = [[candidate, false], [real, Boolean(tail)]].map(([start, missing]) => ancestors(start).map((value, index) => ({
        identity: fileIdentity(value),
        exact: index === 0 && !missing,
    })));
    const matches = new Map();
    for (const entry of list) {
        const identity = fileIdentity(entry.path);
        const entryProjected = (nativePhysical(entry.path) || projectedPhysical(entry.path)).toLowerCase();
        let exact = null;
        if (within(candidate, entry.path)) exact = candidate === entry.path;
        for (const chain of identity ? chains : []) {
            const level = chain.find(item => item.identity === identity);
            if (level) exact = Boolean(exact) || level.exact;
        }
        if (tail && within(projected, entryProjected)) exact = Boolean(exact) || projected === entryProjected;
        if (exact !== null) matches.set(entry.name, { entry, exact });
    }
    if (matches.size > 1) throw new Error('ambiguous_editable_registry');
    return matches.values().next().value || null;
}

// Exact identity only: callers that need the entry's own values (origin,
// branch, name) use this; a folder inside the checkout is not the entry.
export function resolveRegisteredPath(directory, options = {}) {
    const match = findRegisteredCheckout(directory, options);
    return match?.exact ? match.entry : null;
}

// Routing and trust decisions: the checkout itself or any path inside it.
export function registeredCheckoutContaining(directory, options = {}) {
    return findRegisteredCheckout(directory, options)?.entry || null;
}

function readPointer(file) {
    try { return fs.readFileSync(file, 'utf8').slice(0, 4096); }
    catch (error) { if (['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES'].includes(error.code)) return null; throw error; }
}

// The repositories Git would open from `directory` at this discovery level,
// and whether its upward discovery stops there. A `.git` entry (directory,
// symlink or gitfile) is followed to its git directory and that directory's
// `commondir`; without one, the directory itself may be a git directory whose
// `commondir` names the repository. Every pointer is resolved physically.
function gitEntry(directory) {
    const dotGit = path.join(directory, '.git');
    let stat;
    // An ancestor this process cannot read is one Git cannot use either.
    try { stat = fs.lstatSync(dotGit, { throwIfNoEntry: false }); }
    catch (error) { if (['ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return { targets: [], stop: false }; throw error; }
    const targets = [];
    let gitDir = directory;
    if (stat) {
        targets.push(dotGit);
        gitDir = dotGit;
        if (stat.isFile()) {
            const match = /^gitdir:\s*(.+?)\s*$/mu.exec(readPointer(dotGit) || '');
            if (!match) return { targets, stop: true };
            gitDir = physicalPath(match[1], directory).full;
            targets.push(gitDir);
        }
    }
    const commondir = readPointer(path.join(gitDir, 'commondir'));
    if (commondir !== null && commondir.trim()) targets.push(physicalPath(commondir.trim(), gitDir).full);
    const hasHead = Boolean(fs.lstatSync(path.join(gitDir, 'HEAD'), { throwIfNoEntry: false }));
    if (!stat) return { targets, stop: hasHead && (commondir !== null || Boolean(fs.lstatSync(path.join(directory, 'objects'), { throwIfNoEntry: false }))) };
    return { targets, stop: !stat.isDirectory() || hasHead };
}

/**
 * The registered checkout whose repository a Git process started in
 * `directory` (as `-C`, cwd or a clone source) would use, or null. Besides the
 * directory itself, discovery is followed up its lexical and its physical
 * ancestor chain to the first level where Git would stop (see gitEntry).
 */
export function registeredRepositoryFor(directory, options = {}) {
    const entries = options.entries || readEditableRegistry(options);
    if (!entries.length) return null;
    const scoped = { ...options, entries };
    const direct = registeredCheckoutContaining(directory, scoped);
    if (direct) return direct;
    for (const chain of [ancestors(path.resolve(directory)), ancestors(physicalPath(directory).real)]) {
        for (const ancestor of chain) {
            const { targets, stop } = gitEntry(ancestor);
            for (const target of targets) {
                const match = registeredCheckoutContaining(target, scoped);
                if (match) return match;
            }
            if (stop) break;
        }
    }
    return null;
}

/**
 * The local path Git would open for a repository URL argument, or null when
 * the value is a remote transport. Git treats as a local path, relative to
 * its cwd, anything that is neither `scheme://` nor a scp-like `host:path`
 * missing on disk, and takes a `file://` URL's path (after any host) with
 * percent-decoding. The path is resolved physically from the raw spelling, so
 * `..` and `%2e%2e` segments climb as the OS climbs. An undecodable or
 * hostless-pathless file URL gives `invalid`, which callers refuse.
 */
export function localRepositorySource(value, { cwd = process.cwd() } = {}) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//u.exec(raw);
    if (scheme) {
        if (scheme[1].toLowerCase() !== 'file') return null;
        const rest = raw.slice(scheme[0].length);
        const slash = rest.indexOf('/');
        if (slash === -1) return 'invalid';
        try { return physicalPath(decodeURIComponent(rest.slice(slash)), path.sep).full; }
        catch { return 'invalid'; }
    }
    const colon = raw.indexOf(':');
    const slash = raw.indexOf('/');
    const local = physicalPath(raw, cwd).full;
    // `git clone host:path` still opens an existing local `host:path` first.
    if (colon > 0 && (slash === -1 || colon < slash) && !fs.lstatSync(local, { throwIfNoEntry: false })) return null;
    return local;
}

export const CONTROLLER_SOURCE_CODE = 'editable-checkout-controller-path';

// Throws before any Git process when a repository URL argument (clone or
// ls-remote source) is, or reaches, a registered checkout. Remote URLs never
// consult the registry.
export function assertNotRegisteredSource(value, { cwd = process.cwd(), label = 'repository source', ...options } = {}) {
    const local = localRepositorySource(value, { cwd });
    if (!local) return;
    const refuse = () => {
        const error = new Error(`${label} is a registered editable checkout; Ploinky never runs Git on it`);
        error.code = CONTROLLER_SOURCE_CODE;
        return error;
    };
    if (local === 'invalid') throw refuse();
    const entries = readEditableRegistry(options);
    // Git also tries the raw spelling with `.git` appended, and `<path>/.git`
    // (followed by registeredRepositoryFor).
    const suffixed = localRepositorySource(`${String(value).trim()}.git`, { cwd });
    for (const candidate of [local, suffixed, `${local}.git`]) {
        if (candidate === 'invalid') throw refuse();
        if (candidate && registeredRepositoryFor(candidate, { ...options, entries })) throw refuse();
    }
}

/**
 * A working directory for a Git command that takes no repository (ls-remote
 * of a URL, check-ref-format). Git still discovers a repository from its cwd
 * and applies that repository's config (for example `core.sshCommand`), so
 * when the current directory reaches a registered checkout the command runs
 * from the workspace root, or the filesystem root if that is not safe either.
 * Undefined means "inherit the current directory".
 */
export function repositoryNeutralCwd(options = {}) {
    const entries = readEditableRegistry(options);
    if (!entries.length) return undefined;
    const scoped = { ...options, entries };
    if (!registeredRepositoryFor(process.cwd(), scoped)) return undefined;
    const root = path.resolve(options.workspaceRoot || PLOINKY_WORKSPACE_ROOT);
    return registeredRepositoryFor(root, scoped) ? path.parse(root).root : root;
}

/**
 * Wrap a Git runner `(args, { cwd })` whose commands select their repository
 * by cwd only (no `-C`): a cwd that reaches a registered repository is refused
 * before any process with a `CONTROLLER_SOURCE_CODE` error. Modules that may
 * import only Node built-ins receive the wrapped runner from their caller.
 */
export function refuseRegisteredGitCwd(run, options = {}) {
    return (args, runOptions = {}) => {
        if (registeredRepositoryFor(runOptions.cwd || process.cwd(), options)) {
            const error = new Error(`${CONTROLLER_SOURCE_CODE}: registered editable checkout, no Git command is run`);
            error.code = CONTROLLER_SOURCE_CODE;
            throw error;
        }
        return run(args, runOptions);
    };
}

export function validateEditableRepoRegistration(entry, {
    workspaceRoot = PLOINKY_WORKSPACE_ROOT, trustedHosts = ['github.com'],
} = {}) {
    const root = path.resolve(workspaceRoot);
    const normalized = normalizeRegistration(entry, root);
    let url;
    try { url = new URL(normalized.origin); } catch { throw new Error('untrusted_origin'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
        || !trustedHosts.map(host => host.toLowerCase()).includes(url.hostname.toLowerCase())
        || !/^\/[^/]+\/[^/]+$/u.test(url.pathname)) throw new Error('untrusted_origin');
    return { normalized, entries: checkRegistrationConflict(normalized, root) };
}

function normalizeRegistration(entry, root) {
    const normalized = validateEntry(entry, root);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(normalized.branch) || normalized.branch.includes('..')
        || normalized.branch.includes('//') || normalized.branch.endsWith('/') || normalized.branch.endsWith('.')
        || normalized.branch.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'))) {
        throw new Error('invalid_editable_registry');
    }
    return normalized;
}

function registrationPath(absolute) {
    const { real, tail } = physicalPath(absolute);
    return {
        lexical: absolute.toLowerCase(),
        projected: (tail ? path.join(real, tail) : real).toLowerCase(),
        anchors: ancestors(real).map(directory => ({
            identity: fileIdentity(directory),
            remainder: [path.relative(directory, real), tail].filter(Boolean).join(path.sep)
                .normalize('NFC').toLowerCase().normalize('NFC'),
        })),
    };
}

function registrationPathsOverlap(a, b) {
    const overlap = (left, right) => within(left, right) || within(right, left);
    if (overlap(a.lexical, b.lexical) || overlap(a.projected, b.projected)) return true;
    const sameAnchor = ({ identity, remainder }, other) => other.anchors.some(anchor =>
        identity && identity === anchor.identity
        && (!remainder || !anchor.remainder || overlap(remainder, anchor.remainder)));
    return sameAnchor(a.anchors[0], b) || sameAnchor(b.anchors[0], a);
}

function checkRegistrationConflict(normalized, root, entries = readEditableRegistry({ workspaceRoot: root })) {
    const candidate = registrationPath(normalized.path);
    if (entries.some(item => item.name.toLowerCase() === normalized.name.toLowerCase()
        || registrationPathsOverlap(candidate, registrationPath(item.path)))) {
        throw new Error('editable_registry_conflict');
    }
    return entries;
}

function writeRegistry(entries, root) {
    let directory = root;
    for (const part of ['.ploinky', 'data']) {
        directory = path.join(directory, part);
        if (!fs.lstatSync(directory, { throwIfNoEntry: false })) fs.mkdirSync(directory, { mode: 0o700 });
        if (!fs.lstatSync(directory).isDirectory()) throw new Error('invalid_editable_registry');
    }
    const file = path.join(directory, 'editable-repos.json');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('invalid_editable_registry');
    const temporary = `${file}.${randomUUID()}.tmp`;
    const stored = entries.map(item => ({ ...item, path: path.relative(root, item.path) }));
    try {
        const fd = fs.openSync(temporary, 'wx', 0o600);
        try { fs.writeFileSync(fd, `${JSON.stringify({ version: 1, entries: stored }, null, 2)}\n`); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
}

// Registry mutations are called under the workspace mutation lease.
export function registerEditableRepo(entry, { workspaceRoot = PLOINKY_WORKSPACE_ROOT, trustedHosts = ['github.com'] } = {}) {
    const root = path.resolve(workspaceRoot);
    const { normalized, entries } = validateEditableRepoRegistration(entry, { workspaceRoot: root, trustedHosts });
    writeRegistry([...entries, normalized], root);
    return normalized;
}

// Link-install already validated the declaration for its own transport. The
// registry establishes a no-Git boundary regardless of its fetch eligibility.
export function isValidLinkedBranch(branch) {
    return typeof branch === 'string' && branch !== 'HEAD' && !branch.startsWith('-')
        && !branch.endsWith('.') && !branch.includes('..') && !branch.includes('@{')
        && !/[\x00-\x20\x7f~^:?*\x5b\\]/u.test(branch)
        && branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export function registerLinkedEditableRepo(entry, { workspaceRoot, replace = null }) {
    const root = path.resolve(workspaceRoot);
    const normalized = validateEntry({ ...replace, ...entry, management: 'controller', robotEditable: true,
        state: 'active' }, root);
    if (!isValidLinkedBranch(normalized.branch)) throw new Error('invalid_editable_registry');
    const entries = readEditableRegistry({ workspaceRoot: root });
    const index = replace ? entries.findIndex(item => isDeepStrictEqual(item, replace)) : -1;
    if (replace && (index < 0 || normalized.path !== replace.path || normalized.name !== replace.name
        || fs.lstatSync(normalized.path, { throwIfNoEntry: false }))) throw new Error('editable_registry_conflict');
    const remaining = entries.filter((_, i) => i !== index);
    checkRegistrationConflict(normalized, root, remaining);
    remaining.splice(index === -1 ? remaining.length : index, 0, normalized);
    writeRegistry(remaining, root);
    return { entry: normalized, rollback: () => writeRegistry(entries, root) };
}

export function unregisterEditableRepo(name, { workspaceRoot = PLOINKY_WORKSPACE_ROOT } = {}) {
    const root = path.resolve(workspaceRoot);
    const entries = readEditableRegistry({ workspaceRoot: root });
    const key = name.toLowerCase();
    const entry = entries.find(item => item.name.toLowerCase() === key);
    if (!entry) throw new Error('editable_repo_not_registered');
    writeRegistry(entries.filter(item => item !== entry), root);
    return entry;
}
