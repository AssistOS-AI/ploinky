// Where a file lives, from the mount the reader reports for the open file, and whether an agent can write another
// agent's code. Both are pure. The rules use the targets the container list declares; a mount that matches none of
// them is `other` (or `temp` for an in-memory file system), never a guess.

export const LOCATION_RULES = Object.freeze({
    codeTargets: Object.freeze(['/code', '/Agent', '/skills']),
    privateHomeTargets: Object.freeze(['/root']),
    sharedTargets: Object.freeze(['/shared']),
    runTargets: Object.freeze(['/run/ploinky', '/ploinky', '/run/secrets', '/secrets']),
    temporaryFileSystems: Object.freeze(['tmpfs', 'ramfs']),
});

function trimSlash(value) {
    const text = String(value || '');
    return text.length > 1 && text.endsWith('/') ? text.slice(0, -1) : text;
}

export function pathWithin(child, parent) {
    const a = trimSlash(child);
    const b = trimSlash(parent);
    if (!a || !b) return false;
    return a === b || b === '/' || a.startsWith(`${b}/`);
}

function targetIn(point, targets) {
    return targets.some((target) => pathWithin(point, target));
}

// The container mount whose target is the longest prefix of `point`: the most specific mount decides.
export function owningMount(point, mounts) {
    let best = null;
    for (const mount of mounts || []) {
        if (!mount || typeof mount.target !== 'string' || !pathWithin(point, mount.target)) continue;
        if (!best || trimSlash(mount.target).length > trimSlash(best.target).length) best = mount;
    }
    return best;
}

// A mount-table origin contains raw path bytes encoded as base64. Never compare decoded display paths for origin proof.
function validBase64(value) {
    if (typeof value !== 'string' || value.length === 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
    return Buffer.from(value, 'base64').toString('base64') === value;
}

function validOrigin(origin) {
    return Boolean(origin && typeof origin.deviceId === 'string' && /^\d+:\d+$/.test(origin.deviceId)
        && validBase64(origin.rootB64) && validBase64(origin.fsTypeB64)
        && Buffer.from(origin.rootB64, 'base64')[0] === 47);
}

export function proofStampCurrent(reader, proof) {
    if (!reader.getProofStamp) return true;
    const stamp = reader.getProofStamp();
    return Boolean(stamp && proof && stamp.generation === proof.generation && stamp.ownTableHash === proof.ownTableHash);
}

// True when the container's proof was built from the mount table the reader answered from: complete (or in the legacy
// private-root mode) and stamped with the opened mount's helper generation and own-table hash. An `unverified` verdict under
// such a proof is final. Under any other it only says that the proof has not caught up with the table yet (a container was
// started meanwhile, or a peer's launch record was still being written): the list is read again and the file with it.
export function proofCurrentFor(mount, container) {
    const proof = container?.mountProof;
    return Boolean(proof && (proof.complete === true || proof.privateRootOnly === true) && proof.generation && proof.ownTableHash
        && mount?.generation === proof.generation && mount?.ownTableHash === proof.ownTableHash);
}

export function sameMountOrigin(a, b) {
    return validOrigin(a) && validOrigin(b) && a.deviceId === b.deviceId
        && a.rootB64 === b.rootB64 && a.fsTypeB64 === b.fsTypeB64;
}

function validIdentity(value) {
    return value && typeof value.dev === 'string' && /^\d+$/.test(value.dev)
        && typeof value.ino === 'string' && /^\d+$/.test(value.ino);
}

function sameIdentity(a, b) {
    return validIdentity(a) && b && a.dev === b.dev && a.ino === b.ino;
}

const preparedCatalogs = new WeakMap();

// Only catalogs copied here may use the compiled index. Other arrays remain live inputs and are checked every time.
export function prepareProtectedOrigins(origins) {
    const copy = origins.map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const clone = { ...entry };
        if (entry.bindIdentity && typeof entry.bindIdentity === 'object') clone.bindIdentity = Object.freeze({ ...entry.bindIdentity });
        return Object.freeze(clone);
    });
    const byDevice = new Map(), identities = new Map();
    let validAll = true;
    copy.forEach((entry) => {
        if (!validOrigin(entry)) { validAll = false; return; }
        const roots = byDevice.get(entry.deviceId) || [];
        roots.push(Buffer.from(entry.rootB64, 'base64'));
        byDevice.set(entry.deviceId, roots);
        if (validIdentity(entry.bindIdentity)) {
            const inos = identities.get(entry.bindIdentity.dev) || new Set();
            inos.add(entry.bindIdentity.ino);
            identities.set(entry.bindIdentity.dev, inos);
        }
    });
    Object.freeze(copy);
    preparedCatalogs.set(copy, { validAll, byDevice, identities });
    return copy;
}

function rootsOverlap(left, right) {
    const contains = (parent, child) => parent.equals(child) || (parent.length === 1 && parent[0] === 47)
        || (child.length > parent.length && child.subarray(0, parent.length).equals(parent) && child[parent.length] === 47);
    return contains(left, right) || contains(right, left);
}

function protectedOverlap(mount, origins) {
    const prepared = preparedCatalogs.get(origins);
    if (!prepared) return origins.some((entry) => validOrigin(entry)
        && (originOverlaps(mount, entry) || sameIdentity(mount.bindIdentity, entry.bindIdentity)));
    const identity = mount.bindIdentity;
    if (validIdentity(identity) && prepared.identities.get(identity.dev)?.has(identity.ino)) return true;
    const roots = prepared.byDevice.get(mount.deviceId);
    if (!roots) return false;
    const root = Buffer.from(mount.rootB64, 'base64');
    return roots.some((other) => rootsOverlap(root, other));
}

function originOverlaps(a, b) {
    if (!validOrigin(a) || !validOrigin(b) || a.deviceId !== b.deviceId) return false;
    const left = Buffer.from(a.rootB64, 'base64');
    const right = Buffer.from(b.rootB64, 'base64');
    return rootsOverlap(left, right);
}

function sameObject(mount, bind) {
    return sameMountOrigin(mount, bind.origin) && sameIdentity(mount.bindIdentity, bind.bindIdentity);
}

// A run file or secret of an agent, decided without the proof being current or complete: the opened mount sits on a run target,
// or overlaps (or is the same object as) a protected origin the container's proof names. `ploinky-run` or `null`. It only ever makes
// a file more restricted, so it is said at once while the rest of the proof catches up, never left to wait (see detailsReader.mjs).
export function runFileLocation(mount, container, rules = LOCATION_RULES) {
    if (!mount || typeof mount.point !== 'string') return null;
    if (targetIn(mount.point, [...LOCATION_RULES.runTargets, ...(rules.runTargets || [])])) return 'ploinky-run';
    const origins = container?.mountProof?.protectedOrigins;
    if (!Array.isArray(origins) || !validOrigin(mount)) return null;
    return protectedOverlap(mount, origins) ? 'ploinky-run' : null;
}

// Files opened by the Box's own process are subject to the separate trusted-script check.
function boxLocation(mount, rules) {
    if (!mount || typeof mount.point !== 'string') return 'other';
    if (targetIn(mount.point, [...LOCATION_RULES.runTargets, ...(rules.runTargets || [])])) return 'ploinky-run';
    if (mount.point === '/') return 'agent-root';
    return rules.temporaryFileSystems.includes(String(mount.fstype || '')) ? 'temp' : 'other';
}

// Agents receive a positive classification only when the opened mount matches the protected origin catalog and the
// runtime's source and object identities for this helper generation. `unverified` is internal and never grants bytes.
export function classifyLocation(mount, container, { workspaceRoot = '', rules = LOCATION_RULES, ownerKind = 'agent' } = {}) {
    if (ownerKind === 'ploinky') return boxLocation(mount, rules);
    if (!mount || typeof mount.point !== 'string') return 'unverified';
    const point = mount.point;
    const runTargets = [...LOCATION_RULES.runTargets, ...(rules.runTargets || [])];
    if (targetIn(point, runTargets)) return 'ploinky-run';
    const proof = container?.mountProof;
    if (!proof || (!proof.complete && proof.privateRootOnly !== true) || !proof.generation || !proof.ownTableHash
        || mount.generation !== proof.generation || mount.ownTableHash !== proof.ownTableHash || !validOrigin(mount)
        || !validBase64(mount.pointB64) || mount.pointB64 !== Buffer.from(point).toString('base64')
        || mount.fsTypeB64 !== Buffer.from(String(mount.fstype || '')).toString('base64')
        || !Array.isArray(proof.protectedOrigins) || (preparedCatalogs.has(proof.protectedOrigins)
            ? !preparedCatalogs.get(proof.protectedOrigins).validAll : proof.protectedOrigins.some((entry) => !validOrigin(entry)))) return 'unverified';
    if (protectedOverlap(mount, proof.protectedOrigins)) return 'ploinky-run';
    if (proof.privateRootOnly === true) {
        // Old registry records cannot distinguish a historical credential bind from shared data.
        // The helper can still witness this exact container's separate, engine-owned image layer.
        const expected = container.privateRoot;
        if (!expected || !mount.privateRoot || expected.containerId !== mount.privateRoot.containerId
            || expected.layerId !== mount.privateRoot.layerId || !/^[0-9a-f]{64}$/.test(expected.containerId)
            || !/^[0-9a-f]{64}$/.test(expected.layerId) || point !== '/' || mount.rootB64 !== 'Lw=='
            || !['overlay', 'fuse.fuse-overlayfs'].includes(mount.fstype) || !validIdentity(mount.bindIdentity)) return 'unverified';
        return 'agent-root';
    }
    if (!proof.protectedOrigins.length) return 'unverified';
    if (!Array.isArray(container.mounts)) return 'unverified';
    const mounts = container.mounts;
    // Data bindings take precedence over a positive code/root alias of the same opened object.
    const data = mounts.find((entry) => entry && (!entry.runtimeBind || entry.secret)
        && sameObject(mount, entry));
    if (data) {
        if (data.secret || targetIn(data.target, runTargets)) return 'ploinky-run';
        if (data.readOnly) return 'other';
        return workspaceRoot && data.source && pathWithin(workspaceRoot, data.source) ? 'workspace' : 'data-volume';
    }
    const privateBind = mounts.find((entry) => entry?.runtimeBind && sameObject(mount, entry)
        && (rules.privateHomeTargets.includes(entry.target) || rules.sharedTargets.includes(entry.target)));
    if (privateBind) return rules.privateHomeTargets.includes(privateBind.target) ? 'private-home' : 'shared';
    if (point === '/') {
        return sameMountOrigin(mount, proof.root) && sameIdentity(mount.bindIdentity, proof.rootIdentity)
            ? 'agent-root' : 'unverified';
    }
    const declared = mounts.find((entry) => entry && trimSlash(entry.target) === trimSlash(point) && sameObject(mount, entry));
    if (declared) {
        const target = declared.target;
        if (declared.secret || targetIn(target, runTargets)) return 'ploinky-run';
        if (declared.runtimeBind && rules.codeTargets.includes(target)) return 'code';
        if (declared.runtimeBind && rules.privateHomeTargets.includes(target)) return 'private-home';
        if (declared.runtimeBind && rules.sharedTargets.includes(target)) return 'shared';
        if (declared.readOnly) return 'other';
        return workspaceRoot && declared.source && pathWithin(workspaceRoot, declared.source) ? 'workspace' : 'data-volume';
    }
    if (mount.rootB64 === 'Lw==' && rules.temporaryFileSystems.includes(mount.fstype)) {
        const knownOrigins = [...proof.protectedOrigins, ...mounts.map((entry) => entry.origin)];
        if (proof.root) knownOrigins.push(proof.root);
        if (knownOrigins.every((entry) => validOrigin(entry) && entry.deviceId !== mount.deviceId)) return 'temp';
    }
    return 'unverified';
}

// The location of a file that was never opened (a script that exited before it was read), from its path alone: the most specific
// mount of the container that declares the path's place, judged by `classifyLocation` itself on a mount shaped from what the
// protected proof says of that declared mount, so that precedence and protected origins cannot drift from the opened-file rule.
// `null` when nothing can be said: a program of Ploinky, a path that is not absolute and plain, no declared mount around it (the
// path cannot tell the root layer from an undeclared tmpfs), a proof that is not current and complete, or a mount without a
// proven origin. The result is a statement about the path, not about a file: a symbolic link inside a mount can lead elsewhere,
// which is why the caller marks it as "by path", and it never makes a file readable.
export function classifyPathLocation(path, container, { workspaceRoot = '', rules = LOCATION_RULES, ownerKind = 'agent' } = {}) {
    if (ownerKind !== 'agent' || typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')
        || path.split('/').some((part) => part === '.' || part === '..') || !Array.isArray(container?.mounts)) return null;
    const proof = container.mountProof;
    // A proof in the legacy private-root mode proves only the root layer, never a mount; it is refused here, not left to chance.
    if (!proof || proof.privateRootOnly === true || !proof.complete) return null;
    const declared = owningMount(path, container.mounts);
    if (!declared || !validOrigin(declared.origin) || !validIdentity(declared.bindIdentity)) return null;
    const fstype = Buffer.from(declared.origin.fsTypeB64, 'base64').toString('utf8');
    const point = trimSlash(declared.target);
    const mount = { ...declared.origin, point, pointB64: Buffer.from(point).toString('base64'), fstype, bindIdentity: declared.bindIdentity,
        generation: proof.generation, ownTableHash: proof.ownTableHash };
    const location = classifyLocation(mount, container, { workspaceRoot, rules, ownerKind });
    return ['unverified', 'agent-root', 'temp'].includes(location) ? null : location;
}

// The source folder of an agent's code: the host path behind its code mount.
export function codeSourceOf(container, rules = LOCATION_RULES) {
    for (const mount of container?.mounts || []) {
        if (mount && mount.target === '/code' && typeof mount.source === 'string') return mount.source;
    }
    for (const mount of container?.mounts || []) {
        if (mount && rules.codeTargets.includes(mount.target) && typeof mount.source === 'string') return mount.source;
    }
    return '';
}

// True when any running agent has a writable mount that holds, or lies inside, this agent's code folder.
// Paths are compared as the container list gives them, with no link resolution: the caller supplies resolved sources.
export function codeWritableByAgents(container, containers) {
    const code = codeSourceOf(container);
    if (!code) return false;
    for (const other of containers || []) {
        for (const mount of other?.mounts || []) {
            if (!mount || mount.readOnly || typeof mount.source !== 'string') continue;
            if (pathWithin(code, mount.source) || pathWithin(mount.source, code)) return true;
        }
    }
    return false;
}
