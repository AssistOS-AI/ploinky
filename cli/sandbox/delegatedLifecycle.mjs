// Rules for a Restart or Reinstall that another agent asks for on behalf of a
// delegated working folder. The caller holds `routerAccess.agentLifecycle` in
// the verified active generation, from a source under the managed repositories
// directory; the target's sources lie inside the supplied working folder. The
// same rules are applied when the request arrives and again where the code is
// used, so every filesystem access is injectable and every check is synchronous.
//
// Refusals carry their own code and HTTP status. Admission refusals (400, 403)
// are `DelegatedLifecycleRefusal`; refusals met where the code is used (409)
// are `TargetedLifecycleRefusal`, so the worker serialises them as refusals of
// the request. Messages never contain a filesystem path.

import nodeFs from 'node:fs';
import path from 'node:path';

import { agentLifecycleConsumersOf } from './edgeGeneration.js';
import { deriveAgentPrincipalId } from '../utils/security/agentIdentity.js';
import { TargetedLifecycleRefusal } from './targetedLifecycle.mjs';

export const WORKING_FOLDER_MAX_LENGTH = 1024;
export const HIDDEN_WORKSPACE_ENTRIES = Object.freeze(['.data', '.ploinky', '.ploinky-box', '.env']);
export const HIDDEN_WORKSPACE_PREFIX = '.ploinky-box.';
export const ADMITTED_SOURCE_FILES = Object.freeze(['manifest.json', 'mcp-config.json', 'package.json', 'package-lock.json']);
export const HOST_HOOK_FIELDS = Object.freeze(['preinstall', 'hosthook_aftercreation', 'hosthook_postinstall']);
// `unmanagedHostMounts` is a manifest volume naming a host path outside the managed workspace (possible only outside a Box).
export const PRIVILEGED_CAPABILITIES = Object.freeze(['privileged', 'nestedPodman', 'devices', 'cdi', 'gpu', 'hostIpc', 'securityOptions', 'hostNetwork', 'unmanagedHostMounts']);
export const DELEGATED_CONTAINER_RUNTIMES = Object.freeze(['docker', 'podman']);

export const DELEGATED_LIFECYCLE_REFUSALS = Object.freeze({
    invalid_working_folder: Object.freeze({ status: 400, message: 'The working folder is not a folder of this workspace that agents may be restarted from.' }),
    agent_action_forbidden: Object.freeze({ status: 403, message: 'This agent may not restart or reinstall other agents.' }),
    agent_outside_working_folder: Object.freeze({ status: 403, message: 'The agent, its code or its skills are not inside the working folder.' }),
    agent_lifecycle_self_target: Object.freeze({ status: 403, message: 'An agent may not restart or reinstall itself.' }),
    host_hook_refused: Object.freeze({ status: 409, message: 'This agent declares a command that runs on the host, so it must be restarted by a person from the Marketplace.' }),
    runtime_privilege_refused: Object.freeze({ status: 409, message: 'This agent requests runtime privileges or a GPU, so it must be restarted by a person from the Marketplace.' }),
    runtime_unsupported: Object.freeze({ status: 409, message: 'This agent does not run in a container, so it must be restarted by a person from the Marketplace.' }),
    agent_source_changed: Object.freeze({ status: 409, message: 'The files of this agent changed while the action was starting. Stop editing, then retry once.' }),
});

/** An admission refusal (400 or 403) of a delegated lifecycle request. */
export class DelegatedLifecycleRefusal extends Error {
    constructor(code, message = DELEGATED_LIFECYCLE_REFUSALS[code]?.message || code) {
        super(message);
        this.name = 'DelegatedLifecycleRefusal';
        this.code = code;
        this.status = DELEGATED_LIFECYCLE_REFUSALS[code]?.status || 403;
    }
}

const AT_USE_CODES = new Set(['host_hook_refused', 'runtime_privilege_refused', 'runtime_unsupported', 'agent_source_changed']);

/** The refusal for `code`, of the type its status calls for. */
export function delegatedLifecycleRefusal(code) {
    if (!Object.hasOwn(DELEGATED_LIFECYCLE_REFUSALS, code)) throw new TypeError(`unknown delegated lifecycle refusal '${code}'`);
    if (AT_USE_CODES.has(code)) return new TargetedLifecycleRefusal(code, DELEGATED_LIFECYCLE_REFUSALS[code].message);
    return new DelegatedLifecycleRefusal(code);
}

const refuse = (code) => { throw delegatedLifecycleRefusal(code); };

const defaultFs = Object.freeze({
    realpathSync: (target) => nodeFs.realpathSync(target),
    lstatSync: (target, options) => nodeFs.lstatSync(target, options),
    statSync: (target, options) => nodeFs.statSync(target, options),
});

function fsOf(options) {
    const supplied = options?.fs || {};
    return {
        realpathSync: supplied.realpathSync || defaultFs.realpathSync,
        lstatSync: supplied.lstatSync || defaultFs.lstatSync,
        statSync: supplied.statSync || defaultFs.statSync,
    };
}

/** A workspace root entry name as the hidden-entry rule compares it. */
export function foldWorkspaceEntry(name) {
    return String(name).normalize('NFKC').toLowerCase().replace(/[. ]+$/u, '');
}

/** Whether a workspace root entry is one of the masked controller entries. */
export function isHiddenWorkspaceEntry(name) {
    const folded = foldWorkspaceEntry(name);
    return HIDDEN_WORKSPACE_ENTRIES.includes(folded) || folded.startsWith(HIDDEN_WORKSPACE_PREFIX);
}

// Strictly below `parent`, by path components (so `repos-x` is not inside `repos`).
function isStrictlyBelow(child, parent) {
    const relative = path.relative(parent, child);
    return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const isAtOrBelow = (child, parent) => child === parent || isStrictlyBelow(child, parent);

function firstSegmentBelow(child, root) {
    return path.relative(root, child).split(path.sep)[0];
}

// The canonical real path, or null when it does not exist. Any other error refuses.
function realpathOrNull(fs, target, code) {
    try {
        return fs.realpathSync(target);
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        return refuse(code);
    }
}

function lstatOrNull(fs, target, code) {
    try {
        return fs.lstatSync(target);
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        return refuse(code);
    }
}

// `{ path, dev, ino }` of a canonical directory. `dev` and `ino` are decimal
// strings from a bigint stat, so they survive worker data and JSON unchanged.
function directoryIdentity(fs, realPath, code) {
    let stats;
    try {
        stats = fs.statSync(realPath, { bigint: true });
    } catch (_) {
        return refuse(code);
    }
    if (!stats?.isDirectory?.()) refuse(code);
    return Object.freeze({ path: realPath, dev: String(stats.dev), ino: String(stats.ino) });
}

/**
 * Validate a workspace-relative working folder. Returns
 * `{ relative, path, root }`, where `path` and `root` are real paths and `path`
 * is strictly below `root`. Throws `invalid_working_folder` (400).
 */
export function validateWorkingFolder(workingFolder, { workspaceRoot, ...options } = {}) {
    const fs = fsOf(options);
    if (typeof workingFolder !== 'string' || !workingFolder || workingFolder.length > WORKING_FOLDER_MAX_LENGTH
        || workingFolder.includes('\0') || workingFolder.startsWith('/')) refuse('invalid_working_folder');
    // A canonical relative path: no empty, `.` or `..` segment.
    const segments = workingFolder.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) refuse('invalid_working_folder');
    if (isHiddenWorkspaceEntry(segments[0])) refuse('invalid_working_folder');
    if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) refuse('invalid_working_folder');
    const root = realpathOrNull(fs, workspaceRoot, 'invalid_working_folder');
    if (!root) refuse('invalid_working_folder');
    const real = realpathOrNull(fs, path.join(root, ...segments), 'invalid_working_folder');
    if (!real || !isStrictlyBelow(real, root) || isHiddenWorkspaceEntry(firstSegmentBelow(real, root))) refuse('invalid_working_folder');
    directoryIdentity(fs, real, 'invalid_working_folder');
    return Object.freeze({ relative: workingFolder, path: real, root });
}

// `<directory>/code` or `<directory>/skills`: absent, or a directory whose real
// path is the agent directory or below it. A dangling link is refused.
function admittedSubdirectory(fs, agentReal, name) {
    const entry = path.join(agentReal, name);
    if (!lstatOrNull(fs, entry, 'agent_outside_working_folder')) return null;
    const real = realpathOrNull(fs, entry, 'agent_outside_working_folder');
    if (!real || !isAtOrBelow(real, agentReal)) refuse('agent_outside_working_folder');
    return directoryIdentity(fs, real, 'agent_outside_working_folder');
}

function assertRegularFilesOrAbsent(fs, directory) {
    for (const name of ADMITTED_SOURCE_FILES) {
        const stats = lstatOrNull(fs, path.join(directory, name), 'agent_outside_working_folder');
        if (stats && !stats.isFile()) refuse('agent_outside_working_folder');
    }
}

/**
 * Admit the sources of one target for a delegated restart or reinstall.
 *
 * `agentDir` is the target route's `hostPath` in the verified generation;
 * `agentRef` is `<repo>/<agent>`; `callerPrincipal` is `agent:<repo>/<agent>`.
 * `workingFolder` is the workspace-relative string; it is validated again on
 * every call, so a re-check sees the folder as it is now. Returns frozen `{ agentDir, codePath, skillsPath }`,
 * each `{ path, dev, ino }`; `codePath` is the agent directory itself when it
 * has no `code` entry, and `skillsPath` is null when it has no `skills` entry.
 *
 * Order: working folder (400), self-target (403), then sources (403).
 */
export function admitDelegatedSources({ workingFolder, workspaceRoot, agentDir, agentRef, callerPrincipal, ...options } = {}) {
    const fs = fsOf(options);
    // Only a string is accepted: a pre-resolved object would skip every folder check.
    const folder = validateWorkingFolder(workingFolder, { workspaceRoot, fs });
    const ref = String(agentRef || '');
    const [repo, agent, ...rest] = ref.split('/');
    if (!repo || !agent || rest.length) refuse('agent_outside_working_folder');
    if (!callerPrincipal) refuse('agent_action_forbidden');
    if (deriveAgentPrincipalId(repo, agent) === String(callerPrincipal)) refuse('agent_lifecycle_self_target');
    if (typeof agentDir !== 'string' || !path.isAbsolute(agentDir)) refuse('agent_outside_working_folder');
    const agentReal = realpathOrNull(fs, agentDir, 'agent_outside_working_folder');
    if (!agentReal || !isAtOrBelow(agentReal, folder.path) || !isStrictlyBelow(agentReal, folder.root)
        || isHiddenWorkspaceEntry(firstSegmentBelow(agentReal, folder.root))) refuse('agent_outside_working_folder');
    const agentIdentity = directoryIdentity(fs, agentReal, 'agent_outside_working_folder');
    const code = admittedSubdirectory(fs, agentReal, 'code');
    const skills = admittedSubdirectory(fs, agentReal, 'skills');
    assertRegularFilesOrAbsent(fs, agentReal);
    if (code && code.path !== agentReal) assertRegularFilesOrAbsent(fs, code.path);
    return Object.freeze({ agentDir: agentIdentity, codePath: code || agentIdentity, skillsPath: skills });
}

const sameIdentity = (left, right) => Boolean(left && right)
    && left.path === right.path && String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);

/** Whether two admitted source sets name the same directories. */
export function sameDelegatedSources(current, admitted) {
    if (!current || !admitted) return false;
    if (!sameIdentity(current.agentDir, admitted.agentDir) || !sameIdentity(current.codePath, admitted.codePath)) return false;
    if (current.skillsPath == null || admitted.skillsPath == null) return current.skillsPath == null && admitted.skillsPath == null;
    return sameIdentity(current.skillsPath, admitted.skillsPath);
}

/** Refuse with `agent_source_changed` (409) unless the sources are the admitted ones. */
export function assertSameDelegatedSources(current, admitted) {
    if (!sameDelegatedSources(current, admitted)) refuse('agent_source_changed');
    return current;
}

/**
 * Re-run the scope rule where the code is used and compare the result with the
 * admitted sources. Any failure, including a scope refusal, is
 * `agent_source_changed` (409). Returns the current sources.
 */
export function recheckDelegatedSources({ admitted, ...input } = {}) {
    let current;
    try {
        current = admitDelegatedSources(input);
    } catch (_) {
        return refuse('agent_source_changed');
    }
    return assertSameDelegatedSources(current, admitted);
}

/**
 * Refuse unless `sourcePath` is exactly an admitted directory: its real path is
 * itself, it is a directory, and its `dev` and `ino` are the admitted ones.
 */
export function assertAdmittedDirectory(sourcePath, admittedIdentity, options = {}) {
    const fs = fsOf(options);
    if (!admittedIdentity || typeof sourcePath !== 'string' || sourcePath !== admittedIdentity.path) refuse('agent_source_changed');
    let real;
    try { real = fs.realpathSync(sourcePath); } catch (_) { return refuse('agent_source_changed'); }
    if (real !== sourcePath) refuse('agent_source_changed');
    const identity = directoryIdentity(fs, real, 'agent_source_changed');
    if (!sameIdentity(identity, admittedIdentity)) refuse('agent_source_changed');
    return identity;
}

/**
 * Caller rule, from the verified active generation (`snapshot`): the caller
 * principal has at least one enabled route, every such route holds
 * `routerAccess.agentLifecycle`, and every such route's `hostPath` resolves
 * strictly below the real `reposDir`. Never throws.
 *
 * Returns `{ ok: true, routeKeys }` or
 * `{ ok: false, code: 'agent_action_forbidden', status: 403, reason }`, with
 * `reason` one of `no_snapshot`, `no_route`, `not_capable`, `unmanaged_source`.
 */
export function delegatedCallerDecision(snapshot, callerPrincipal, { reposDir, ...options } = {}) {
    const fs = fsOf(options);
    const denied = (reason) => Object.freeze({ ok: false, code: 'agent_action_forbidden', status: 403, reason });
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.routing) return denied('no_snapshot');
    const caller = String(callerPrincipal || '');
    if (!caller) return denied('no_route');
    const routes = Object.entries(snapshot.routing.routes || {}).filter(([, route]) => route && !route.disabled
        && route.repo && route.agent && deriveAgentPrincipalId(route.repo, route.agent) === caller);
    if (!routes.length) return denied('no_route');
    let consumers;
    try {
        consumers = agentLifecycleConsumersOf(snapshot);
    } catch (_) {
        return denied('not_capable');
    }
    const capable = new Set(consumers.filter((entry) => entry?.agentId === caller).map((entry) => String(entry.routeKey || '')));
    if (routes.some(([routeKey]) => !capable.has(routeKey))) return denied('not_capable');
    let managedRoot = null;
    try { managedRoot = typeof reposDir === 'string' && path.isAbsolute(reposDir) ? fs.realpathSync(reposDir) : null; } catch (_) { managedRoot = null; }
    if (!managedRoot) return denied('unmanaged_source');
    for (const [, route] of routes) {
        const hostPath = String(route.hostPath || '').trim();
        let real = null;
        try { real = hostPath && path.isAbsolute(hostPath) ? fs.realpathSync(hostPath) : null; } catch (_) { real = null; }
        if (!real || !isStrictlyBelow(real, managedRoot)) return denied('unmanaged_source');
    }
    return Object.freeze({ ok: true, routeKeys: Object.freeze(routes.map(([routeKey]) => routeKey)) });
}

/** The caller rule as an assertion: throws `agent_action_forbidden` (403). */
export function assertDelegatedCaller(snapshot, callerPrincipal, options = {}) {
    const decision = delegatedCallerDecision(snapshot, callerPrincipal, options);
    if (!decision.ok) refuse('agent_action_forbidden');
    return decision;
}

/** Refuse with `host_hook_refused` (409) when the active profile declares any host hook. */
export function assertNoDelegatedHostHooks(profileConfig) {
    const profile = profileConfig && typeof profileConfig === 'object' ? profileConfig : {};
    if (HOST_HOOK_FIELDS.some((field) => profile[field] !== undefined && profile[field] !== null)) refuse('host_hook_refused');
}

/**
 * Refuse a runtime a delegated restart may not launch. Order: a runtime that is
 * not `docker` or `podman` is `runtime_unsupported`; a missing descriptor, any
 * privileged capability, a declared or attached GPU, a hardware GPU share or an
 * MPS generation is `runtime_privilege_refused`. All 409.
 */
export function assertDelegatedRuntimeAllowed({ runtime, descriptor, mpsGeneration = null } = {}) {
    if (!DELEGATED_CONTAINER_RUNTIMES.includes(String(runtime || ''))) refuse('runtime_unsupported');
    const capabilities = descriptor?.capabilities;
    if (!capabilities || typeof capabilities !== 'object') refuse('runtime_privilege_refused');
    if (PRIVILEGED_CAPABILITIES.some((field) => Boolean(capabilities[field]))) refuse('runtime_privilege_refused');
    if (descriptor.containerSecurity?.gpu === true || descriptor.gpuAttach?.attached === true || descriptor.gpuGrant?.admitted === true
        || descriptor.hardwareGpu || mpsGeneration) refuse('runtime_privilege_refused');
}

/** The profile and descriptor refusals together, hooks first. */
export function assertDelegatedProfileAllowed({ profileConfig, runtime, descriptor, mpsGeneration = null } = {}) {
    assertNoDelegatedHostHooks(profileConfig);
    assertDelegatedRuntimeAllowed({ runtime, descriptor, mpsGeneration });
}

// ---------------------------------------------------------------------------
// The launch option. The handler creates `delegatedLifecycle` and hands it to
// the restart or reinstall worker; every place that uses it validates it again,
// because it crosses a thread boundary and travels through generic options.

const DECIMAL_IDENTITY = /^(?:0|[1-9]\d{0,39})$/u;
// The principal shape the agent assertion service verifies.
const AGENT_PRINCIPAL = /^agent:[^/\s:]+\/[^/\s:]+$/u;

export const DELEGATED_LIFECYCLE_OPTION_INVALID = 'DELEGATED_LIFECYCLE_OPTION_INVALID';

// Own, enumerable, string-keyed data properties only, on a plain object.
function isPlainData(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return Reflect.ownKeys(value).every((key) => {
        if (typeof key !== 'string') return false;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return descriptor.enumerable && Object.hasOwn(descriptor, 'value');
    });
}

function hasExactKeys(value, keys) {
    const own = Object.keys(value).sort();
    const wanted = [...keys].sort();
    return own.length === wanted.length && own.every((key, index) => key === wanted[index]);
}

function plainIdentity(value) {
    if (!isPlainData(value) || !hasExactKeys(value, ['path', 'dev', 'ino'])) return null;
    const { path: identityPath, dev, ino } = value;
    if (typeof identityPath !== 'string' || !identityPath || identityPath.length > 4096 || identityPath.includes('\0')
        || !path.isAbsolute(identityPath) || path.resolve(identityPath) !== identityPath) return null;
    if (typeof dev !== 'string' || typeof ino !== 'string' || !DECIMAL_IDENTITY.test(dev) || !DECIMAL_IDENTITY.test(ino)) return null;
    return Object.freeze({ path: identityPath, dev, ino });
}

/**
 * Validate the plain-data option `{ workingFolder, callerPrincipal, admitted }`
 * (`admitted` as `admitDelegatedSources` returns it) and return a frozen copy.
 * Anything else throws an error with code `DELEGATED_LIFECYCLE_OPTION_INVALID`.
 */
export function normalizeDelegatedLifecycleOption(value) {
    const invalid = () => {
        throw Object.assign(new Error('The delegated lifecycle option is malformed.'), { code: DELEGATED_LIFECYCLE_OPTION_INVALID, status: 500 });
    };
    if (!isPlainData(value) || !hasExactKeys(value, ['workingFolder', 'callerPrincipal', 'admitted'])) invalid();
    const { workingFolder, callerPrincipal, admitted } = value;
    if (typeof workingFolder !== 'string' || !workingFolder || workingFolder.length > WORKING_FOLDER_MAX_LENGTH || workingFolder.includes('\0')) invalid();
    if (typeof callerPrincipal !== 'string' || !AGENT_PRINCIPAL.test(callerPrincipal)) invalid();
    if (!isPlainData(admitted) || !hasExactKeys(admitted, ['agentDir', 'codePath', 'skillsPath'])) invalid();
    const agentDir = plainIdentity(admitted.agentDir);
    const codePath = plainIdentity(admitted.codePath);
    const skillsPath = admitted.skillsPath === null ? null : plainIdentity(admitted.skillsPath);
    if (!agentDir || !codePath || (admitted.skillsPath !== null && !skillsPath)) invalid();
    if (!isAtOrBelow(codePath.path, agentDir.path) || (skillsPath && !isAtOrBelow(skillsPath.path, agentDir.path))) invalid();
    return Object.freeze({ workingFolder, callerPrincipal, admitted: Object.freeze({ agentDir, codePath, skillsPath }) });
}

/**
 * The `hostPath` of the one route `containerName` owns in a verified generation
 * snapshot, as the targeted publication requires it. Anything else is
 * `agent_source_changed` (409).
 */
export function delegatedTargetAgentDir(snapshot, containerName) {
    const name = String(containerName || '');
    const owned = Object.values(snapshot?.routing?.routes || {}).filter((route) => route && String(route.container || '') === name);
    if (!name || owned.length !== 1 || owned[0].disabled || Object.hasOwn(owned[0], 'canary')) refuse('agent_source_changed');
    const hostPath = String(owned[0].hostPath || '').trim();
    if (!hostPath || !path.isAbsolute(hostPath)) refuse('agent_source_changed');
    return hostPath;
}

/**
 * The full check where the code is used: the scope rule again on `agentDir`
 * with identities equal to the admitted ones (`agent_source_changed`), then the
 * profile and descriptor refusals. Returns the current sources.
 */
export function assertDelegatedAtUse({ delegatedLifecycle, workspaceRoot, agentDir, agentRef, profileConfig, runtime, descriptor, mpsGeneration = null, fs } = {}) {
    const option = normalizeDelegatedLifecycleOption(delegatedLifecycle);
    const current = recheckDelegatedSources({
        workingFolder: option.workingFolder, workspaceRoot, agentDir, agentRef,
        callerPrincipal: option.callerPrincipal, admitted: option.admitted, ...(fs ? { fs } : {}),
    });
    assertDelegatedProfileAllowed({ profileConfig, runtime, descriptor, mpsGeneration });
    return current;
}

/**
 * The physical paths a delegated launch mounts: the admitted agent, code and
 * skills directories, each still exactly the admitted one. Returns
 * `{ agentDir, codePath, skillsPath }` as paths (`skillsPath` may be null).
 */
export function delegatedLaunchSources(delegatedLifecycle, options = {}) {
    const { admitted } = normalizeDelegatedLifecycleOption(delegatedLifecycle);
    const agentDir = assertAdmittedDirectory(admitted.agentDir.path, admitted.agentDir, options).path;
    const codePath = assertAdmittedDirectory(admitted.codePath.path, admitted.codePath, options).path;
    const skillsPath = admitted.skillsPath ? assertAdmittedDirectory(admitted.skillsPath.path, admitted.skillsPath, options).path : null;
    return Object.freeze({ agentDir, codePath, skillsPath });
}

function mountTarget(mount) {
    const destination = String(mount?.Destination || '');
    return destination.length > 1 ? path.posix.normalize(destination).replace(/\/+$/u, '') : destination;
}

/**
 * Compare the `/code` and `/code/skills` binds of a created container (its
 * engine inspect record) with the expected sources: exactly one `/code` bind of
 * `codePath`; one `/code/skills` bind of `skillsPath`, or none when it is null.
 */
export function assertDelegatedMounts(record, { codePath, skillsPath = null } = {}) {
    const mounts = Array.isArray(record?.Mounts) ? record.Mounts : null;
    if (!mounts || typeof codePath !== 'string' || !codePath) refuse('agent_source_changed');
    const at = (target) => mounts.filter((mount) => mountTarget(mount) === target);
    const isBindOf = (mount, source) => String(mount?.Type || 'bind') === 'bind' && path.resolve(String(mount?.Source || '')) === source;
    const code = at('/code');
    const skills = at('/code/skills');
    if (code.length !== 1 || !isBindOf(code[0], codePath)) refuse('agent_source_changed');
    if (skillsPath == null ? skills.length !== 0 : (skills.length !== 1 || !isBindOf(skills[0], skillsPath))) refuse('agent_source_changed');
}

/**
 * The check after the container was created and before it is started: the
 * admitted directories are unchanged, the launch mounts exactly them, and the
 * created container's binds name them. `mounted` is what the launch rendered:
 * `{ codePath, skillsPath }`, with `skillsPath` null when skills are not a
 * separate bind.
 */
export function assertDelegatedBeforeStart(delegatedLifecycle, record, mounted, options = {}) {
    const sources = delegatedLaunchSources(delegatedLifecycle, options);
    if (mounted?.codePath !== sources.codePath
        || (mounted?.skillsPath != null && mounted.skillsPath !== sources.skillsPath)) refuse('agent_source_changed');
    assertDelegatedMounts(record, { codePath: sources.codePath, skillsPath: mounted.skillsPath ?? null });
}
