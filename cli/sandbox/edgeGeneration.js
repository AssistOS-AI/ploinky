import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { domainToASCII } from 'node:url';
import { assertWorkspaceMutationLease } from '../utils/runtime/maintenanceLocks.js';
import { assertNetworkLifecycleCapability } from './networkLifecycle.js';
import { recordOwnedEdgeSelection } from './edgeSelectionMutations.mjs';
import { parseSealedEdgeSelector } from './edgeSelectorRecord.mjs';
import { isCanaryRecord, validateCanaryField, validateCanaryLinks } from './canaryRecord.mjs';

import {
    AGENTS_FILE,
    PLOINKY_WORKSPACE_ROOT,
    ROUTING_FILE,
} from '../utils/config.js';
import { normalizeManifestHttpRouteAccess } from '../server/policy/HttpRouteProviders.js';
import { isRouteCacheMark, manifestHttpRouteSpecs } from '../server/policy/routeCacheMarks.js';
import { normalizeRequiredCapability } from '../server/authHandlers/requiredCapability.js';
import { AGENT_PORT_ROUTE, parseAgentPortSelector } from '../server/agentPortConvention/parseSelector.js';
import { HttpRouteAccessPath } from '../server/policy/HttpRouteAccessPath.js';
import { resolveBrowserEntryPath } from '../server/browserEntryPath.js';
import { agentPortRelayDenial, normalizeAgentPortRelayPolicy } from '../server/agentPortConvention/relayPolicy.js';
import { resolveAgentAuthPolicy } from '../utils/manifestAuth.js';
import { deriveAgentPrincipalId } from '../utils/security/agentIdentity.js';
import { compileHttpRoutePolicy } from '../server/policy/HttpRoutePolicyCompiler.js';
import { TargetedLifecycleRefusal } from './targetedLifecycle.mjs';
import { resolveManifestRuntimeProfile } from '../utils/runtime/profileService.js';
import {
    capturePublicRouterHosts,
    deriveRouterOrigins,
    parsePublicRouterHosts,
    serializePublicRouterHosts,
} from '../utils/publicRouterHosts.mjs';
import { parseRouterOriginList } from '../../Agent/lib/routerOrigins.mjs';
import {
    parseMediaHostPort,
    parseRouterHostPort,
    selectedMediaHostPort,
    selectedRouterHostPort,
} from './routerPort.js';
import {
    compileHardwareAvailability,
    markRouteHardwareUnavailable,
    validateAvailabilityProjection,
} from '../server/hardwareAvailability.mjs';
import {
    inspectHardwareAvailabilityStore,
    installHardwareAvailabilityStore,
    restoreHardwareAvailabilityWitness,
    sweepHardwareAvailabilityTemps,
} from './hardwareAvailabilityStore.mjs';
import { resolveEffectiveHardwareAvailability } from '../server/hardwareAvailabilityResolver.mjs';
import {
    edgeGenerationPublicationSemantics,
    publicationSemanticDigest,
} from '../../ploinky-box/cloudflared/publicationPlan.mjs';

export const EDGE_GENERATION_SCHEMA_VERSION = 1;
export const EDGE_TOPOLOGY_CONTAINER_DIR = '/run/ploinky-edge-topology';
export const EDGE_TOPOLOGY_CONTAINER_FILE = `${EDGE_TOPOLOGY_CONTAINER_DIR}/current.json`;
export const EDGE_DESIRED_CANDIDATE_MAX_BYTES = 1024 * 1024;
export const PRIVATE_ROUTER_AUDIENCE = 'ploinky-private-router';
export const ROUTER_SURFACE_CATALOG = Object.freeze([
    'agent-mcp',
    'blob-transfer',
    'browser-auth',
    'marketplace-ui',
    'user-admin',
    'webtty',
    'webchat',
    'workspace-assets',
]);

const ROUTER_SURFACES = new Set(ROUTER_SURFACE_CATALOG);
const EMPTY_ROUTING_BYTES = Buffer.from(JSON.stringify({ routes: {} }));
const EMPTY_POLICY_BYTES = Buffer.from(JSON.stringify({
    schema: 'router-policy',
    httpRoutes: [],
    mcpTools: [],
}));
const EMPTY_DESIRED_BYTES = Buffer.from(JSON.stringify({
    hosts: {},
}));
const EMPTY_AGENTS_BYTES = Buffer.from('{}');
const AGENT_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SECRET_HANDLE = /^[a-z0-9](?:[a-z0-9/_-]{0,253}[a-z0-9_-])?$/;
const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOPOLOGY_STATES = new Set([
    'ready',
    'reconciling',
    'error',
]);
const EDGE_PREPARATION_LEASE_SCHEMA_VERSION = 3;
// Preparation lease modes. A replacement lease binds one exact inactive
// selector. Additive and withdrawn leases bind the exact active predecessor
// whose mutable sources stay untouched until their commit: an additive
// candidate stages beside its predecessor, a withdrawn candidate replaces the
// identity of a runtime whose routes that predecessor already withdrew.
const PREPARATION_LEASE_MODES = Object.freeze(['replacement', 'additive', 'withdrawn']);
const ACTIVE_BOUND_LEASE_MODES = new Set(['additive', 'withdrawn']);
const DRAIN_OWNER_REASONS = new Set(['probe-failure', 'replacement', 'hardware-readback']);
const DRAIN_OWNER_KEYS = Object.freeze(['containerName', 'enableGeneration', 'instanceId', 'reason']);
const COMMIT_FROM_MUTABLE_SOURCES = Symbol('commitFromMutableSources');
const APPLY_LOCK_CAPABILITIES = new WeakMap();
const PREPARED_HOST_MODE_CAPABILITIES = new WeakMap();

// A box media address must be an operator-configured ordinary public unicast
// address. Special-purpose ranges cannot identify the box even when an entry
// (for example a protocol anycast allocation) is globally reachable.
const NON_GLOBAL_UNICAST_IPV4_RANGES = Object.freeze([
    ['0.0.0.0', 8, 'this-network'],
    ['10.0.0.0', 8, 'private-use'],
    ['100.64.0.0', 10, 'shared-address-space'],
    ['127.0.0.0', 8, 'loopback'],
    ['169.254.0.0', 16, 'link-local'],
    ['172.16.0.0', 12, 'private-use'],
    ['192.0.0.0', 24, 'IETF-protocol-assignments'],
    ['192.0.2.0', 24, 'documentation'],
    ['192.31.196.0', 24, 'AS112-service'],
    ['192.52.193.0', 24, 'AMT-service'],
    ['192.88.99.0', 24, 'deprecated-6to4-relay'],
    ['192.168.0.0', 16, 'private-use'],
    ['192.175.48.0', 24, 'AS112-service'],
    ['198.18.0.0', 15, 'benchmarking'],
    ['198.51.100.0', 24, 'documentation'],
    ['203.0.113.0', 24, 'documentation'],
    ['224.0.0.0', 4, 'multicast'],
    ['240.0.0.0', 4, 'reserved-or-limited-broadcast'],
].map(([network, prefixLength, purpose]) => Object.freeze({
    network,
    prefixLength,
    purpose,
})));

function edgeError(message, code = 'EDGE_GENERATION_INVALID') {
    const error = new Error(message);
    error.code = code;
    return error;
}

function canonicalIpv4Integer(value) {
    if (typeof value !== 'string' || value !== value.trim()) return null;
    const parts = value.split('.');
    if (parts.length !== 4 || parts.some((part) => !/^(?:0|[1-9][0-9]{0,2})$/.test(part))) return null;
    const octets = parts.map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    return octets.reduce((integer, octet) => (integer * 256) + octet, 0) >>> 0;
}

function ipv4RangeContains(address, network, prefixLength) {
    const mask = prefixLength === 0 ? 0 : (0xffffffff << (32 - prefixLength)) >>> 0;
    return ((address & mask) >>> 0) === ((network & mask) >>> 0);
}

export function normalizePublicMediaIPv4(value) {
    const address = canonicalIpv4Integer(value);
    if (address === null || net.isIP(value) !== 4) {
        throw edgeError('edge desired media.publicIPv4 must be an exact canonical literal IPv4 address');
    }
    const special = NON_GLOBAL_UNICAST_IPV4_RANGES.find((entry) => (
        ipv4RangeContains(address, canonicalIpv4Integer(entry.network), entry.prefixLength)
    ));
    if (special) {
        throw edgeError(
            `edge desired media.publicIPv4 must be a globally routable unicast IPv4 address; ${value} is in ${special.network}/${special.prefixLength} (${special.purpose})`,
        );
    }
    return value;
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function assertObject(value, label) {
    if (!isPlainObject(value)) throw edgeError(`${label} must be an object`);
    return value;
}

function assertOnlyKeys(value, allowed, label) {
    for (const key of Object.keys(value)) {
        if (RESERVED_OBJECT_KEYS.has(key) || !allowed.has(key)) {
            throw edgeError(`${label} contains unsupported field '${key}'`);
        }
    }
}

function stableValue(value) {
    if (Array.isArray(value)) return value.map(stableValue);
    if (isPlainObject(value)) {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
    }
    return value;
}

function stableStringify(value) {
    return JSON.stringify(stableValue(value));
}

function deepFreeze(value, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return value;
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    return Object.freeze(value);
}

function resolveWorkspaceRoot(workspaceRoot) {
    return path.resolve(String(workspaceRoot || process.env.PLOINKY_WORKSPACE_ROOT || PLOINKY_WORKSPACE_ROOT));
}

export function resolveEdgeGenerationPaths({ workspaceRoot } = {}) {
    const root = resolveWorkspaceRoot(workspaceRoot);
    const ploinkyDir = path.join(root, '.ploinky');
    const edgeDir = path.join(ploinkyDir, 'data', 'edge-routing');
    const topologyDir = path.join(ploinkyDir, 'run', 'edge-topology');
    return {
        root,
        ploinkyDir,
        routingFile: root === PLOINKY_WORKSPACE_ROOT ? ROUTING_FILE : path.join(ploinkyDir, 'routing.json'),
        agentsFile: root === PLOINKY_WORKSPACE_ROOT ? AGENTS_FILE : path.join(ploinkyDir, 'agents.json'),
        policyFile: path.join(ploinkyDir, 'data', 'router-security', 'policy-state.json'),
        desiredFile: path.join(edgeDir, 'desired.json'),
        edgeDir,
        generationsDir: path.join(edgeDir, 'generations'),
        activeSelectorFile: path.join(edgeDir, 'active.json'),
        applyLockFile: path.join(edgeDir, 'apply.lock'),
        preparationLeaseFile: path.join(edgeDir, 'preparation-lease.json'),
        availabilityWitnessFile: path.join(edgeDir, 'hardware-availability.witness.json'),
        availabilityStoreDir: path.join(edgeDir, 'hardware-availability'),
        availabilityPolicyFile: path.join(edgeDir, 'hardware-availability', 'policy.json'),
        topologyDir,
        topologyGenerationsDir: path.join(topologyDir, 'generations'),
        topologyCurrentFile: path.join(topologyDir, 'current.json'),
    };
}

function parseJsonBytes(bytes, label) {
    try {
        return JSON.parse(Buffer.from(bytes).toString('utf8'));
    } catch (_) {
        // Parser diagnostics can echo the malformed source text on newer Node
        // releases. Desired state may contain secret handles, so never include
        // source fragments in an operator-visible error.
        throw edgeError(`${label} is not valid JSON`);
    }
}

function readExact(file, { label = file } = {}) {
    try {
        return fs.readFileSync(file);
    } catch (error) {
        throw edgeError(`${label} is unavailable: ${error?.message || error}`);
    }
}

function hasPersistedGenerationEvidence(paths) {
    if (fs.existsSync(paths.activeSelectorFile) || fs.existsSync(paths.topologyCurrentFile)) return true;
    for (const directory of [paths.generationsDir, paths.topologyGenerationsDir]) {
        try {
            if (fs.readdirSync(directory).length > 0) return true;
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                throw edgeError(`edge initialization evidence is unavailable: ${error?.message || error}`);
            }
        }
    }
    return false;
}

function discardEmptyDestroyTombstone(paths, present) {
    if (present.some(Boolean)) return false;
    const selector = readSelector(paths);
    if (!selector
        || selector.state !== 'inactive'
        || selector.reason !== 'cli-workspace-destroy'
        || selector.generation
        || selector.previousGeneration) return false;
    if (fs.existsSync(paths.topologyCurrentFile)) return false;
    for (const directory of [paths.generationsDir, paths.topologyGenerationsDir]) {
        try {
            if (fs.readdirSync(directory).length > 0) return false;
        } catch (error) {
            if (error?.code !== 'ENOENT') return false;
        }
    }
    fs.unlinkSync(paths.activeSelectorFile);
    fsyncDirectory(path.dirname(paths.activeSelectorFile));
    return true;
}

const AVAILABILITY_OPERATOR_RESET = 'Operator reset: run `ploinky stop`, remove both '
    + '.ploinky/data/edge-routing/hardware-availability.witness.json and '
    + '.ploinky/data/edge-routing/hardware-availability/, then run `ploinky start` '
    + '(all committed hardware denials are discarded); or restore both from a backup with a matching storeId.';

// The hardware-availability store of one workspace, decided under the apply
// lock by the witness and the store directory (D1.4). `complete` says the four
// edge sources are all present (an upgrade), not absent (a fresh workspace).
// A present witness or directory never gets replaced or emptied: any missing
// or invalid member refuses with EDGE_GENERATION_SOURCE_UNAVAILABLE.
function reconcileHardwareAvailabilityStore(paths, { complete, assertApplyLock, testHooks }) {
    const store = { paths, assertApplyLock, fsApi: testHooks?.fsApi, faults: testHooks?.faults };
    sweepHardwareAvailabilityTemps(store);
    const { witness, directory } = inspectHardwareAvailabilityStore(store);
    const refuse = (detail) => {
        throw edgeError(
            `hardware availability store is unavailable: ${detail}; ${AVAILABILITY_OPERATOR_RESET}`,
            'EDGE_GENERATION_SOURCE_UNAVAILABLE',
        );
    };
    if (witness.state === 'invalid') refuse(`witness '${paths.availabilityWitnessFile}' ${witness.problem}`);
    if (directory.state === 'invalid') refuse(`store '${paths.availabilityStoreDir}' ${directory.problem}`);
    if (directory.state === 'absent') {
        if (witness.state === 'valid') {
            refuse(`store '${paths.availabilityStoreDir}' is missing although witness '${paths.availabilityWitnessFile}' records its initialization`);
        }
        installHardwareAvailabilityStore({ ...store, initializedBy: complete ? 'upgrade' : 'fresh' });
        return complete ? 'installed-upgrade' : 'installed-fresh';
    }
    if (witness.state === 'valid') {
        if (witness.document.storeId !== directory.document.storeId) {
            refuse(`store '${paths.availabilityStoreDir}' does not match witness '${paths.availabilityWitnessFile}'`);
        }
        return 'kept';
    }
    restoreHardwareAvailabilityWitness(store);
    return 'witness-restored';
}

export function initializeFreshEdgeRoutingSources(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const release = acquireApplyLock(paths, options);
    // Process-local proof that this init holds the apply lock, for the store.
    const applyLockCapability = Object.freeze({});
    APPLY_LOCK_CAPABILITIES.set(applyLockCapability, paths.applyLockFile);
    try {
        const sources = [
            ['routing.json', paths.routingFile, EMPTY_ROUTING_BYTES, 0o600],
            ['agents.json', paths.agentsFile, EMPTY_AGENTS_BYTES, 0o600],
            ['policy-state.json', paths.policyFile, EMPTY_POLICY_BYTES, 0o600],
            ['edge desired state', paths.desiredFile, EMPTY_DESIRED_BYTES, 0o600],
        ];
        let present = sources.map(([, file]) => fs.existsSync(file));
        // `destroy` intentionally leaves an inactive selector while sources
        // exist, but an interrupted/manual empty-workspace cleanup can leave
        // only that selector behind. Treat this exact destroy tombstone as an
        // empty baseline instead of reporting an unrecoverable partial state.
        if (discardEmptyDestroyTombstone(paths, present)) {
            present = sources.map(([, file]) => fs.existsSync(file));
        }
        const complete = present.every(Boolean);
        if (!complete && (present.some(Boolean) || hasPersistedGenerationEvidence(paths))) {
            const missing = sources
                .filter((_, index) => !present[index])
                .map(([label]) => label)
                .join(', ');
            throw edgeError(
                `edge routing sources are incomplete; missing ${missing || 'required source files'}; `
                + 'restore exact validated sources before coordinated apply',
                'EDGE_GENERATION_SOURCE_UNAVAILABLE',
            );
        }
        // Either all four sources or none (with no generation evidence): the
        // availability store is installed, kept or restored before any source.
        const hardwareAvailability = reconcileHardwareAvailabilityStore(paths, {
            complete,
            assertApplyLock: (storePaths) => assertStorePathsUnderApplyLock(paths, applyLockCapability, storePaths),
            testHooks: options.testHooks?.hardwareAvailability,
        });
        if (complete) return Object.freeze({ initialized: false, paths, hardwareAvailability });
        for (const [label, file, bytes, mode] of sources) {
            installImmutableDurable(file, bytes, mode, {
                conflictMessage: `${label} appeared during fresh edge initialization`,
                conflictCode: 'EDGE_GENERATION_SOURCE_UNAVAILABLE',
            });
        }
        return Object.freeze({ initialized: true, paths, hardwareAvailability });
    } finally {
        APPLY_LOCK_CAPABILITIES.delete(applyLockCapability);
        release();
    }
}

function fsyncDirectory(directory) {
    let fd;
    try {
        fd = fs.openSync(directory, fs.constants.O_RDONLY);
        fs.fsyncSync(fd);
    } catch (error) {
        // Directory fsync is not supported by every host filesystem. File fsync
        // and atomic rename remain authoritative on those platforms.
        if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF'].includes(error?.code)) throw error;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch (_) {}
        }
    }
}

function atomicWrite(file, bytes, { mode, afterRename } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    let fd;
    try {
        fd = fs.openSync(tmp, 'wx', mode || 0o600);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(tmp, file);
        afterRename?.();
        fsyncDirectory(path.dirname(file));
    } catch (error) {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch (_) {}
        }
        try { removeDurableTemp(tmp); } catch (_) {}
        throw error;
    }
}

function writeDurableTemp(file, bytes, mode) {
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true });
    const tmp = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    let fd;
    try {
        fd = fs.openSync(tmp, 'wx', mode);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fsyncDirectory(directory);
        return tmp;
    } catch (error) {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch (_) {}
        }
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw error;
    }
}

function removeDurableTemp(tmp) {
    try {
        fs.unlinkSync(tmp);
        fsyncDirectory(path.dirname(tmp));
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
}

function installImmutableDurable(file, bytes, mode, {
    afterTempFsync = null,
    conflictMessage = 'immutable file already exists with different bytes',
    conflictCode = 'EDGE_GENERATION_CORRUPT',
} = {}) {
    const tmp = writeDurableTemp(file, bytes, mode);
    let preserveCrashArtifact = false;
    try {
        if (typeof afterTempFsync === 'function') {
            try {
                afterTempFsync({ file, tmp });
            } catch (error) {
                // A deterministic test hook models abrupt process death after
                // the durable temp exists. Preserve the artifact exactly as a
                // real crash would; retry must ignore it.
                preserveCrashArtifact = true;
                throw error;
            }
        }
        try {
            fs.linkSync(tmp, file);
            fsyncDirectory(path.dirname(file));
            return { created: true, file, tmp };
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
            const existing = fs.readFileSync(file);
            if (!existing.equals(Buffer.from(bytes))) {
                throw edgeError(conflictMessage, conflictCode);
            }
            return { created: false, file, tmp };
        }
    } finally {
        if (!preserveCrashArtifact) removeDurableTemp(tmp);
    }
}

function readDesiredCandidateFile(candidateFile) {
    const raw = String(candidateFile || '').trim();
    if (!raw) throw edgeError('Edge desired-state candidate path is required.', 'EDGE_DESIRED_CANDIDATE_INVALID');
    const file = path.resolve(raw);
    let initial;
    try {
        initial = fs.lstatSync(file, { bigint: true });
    } catch (error) {
        throw edgeError(`edge desired candidate is unavailable: ${error?.message || error}`, 'EDGE_DESIRED_CANDIDATE_INVALID');
    }
    if (!initial.isFile() || initial.isSymbolicLink()) {
        throw edgeError('edge desired candidate must be a non-symlink regular file', 'EDGE_DESIRED_CANDIDATE_INVALID');
    }
    if (initial.size > BigInt(EDGE_DESIRED_CANDIDATE_MAX_BYTES)) {
        throw edgeError(
            `edge desired candidate exceeds ${EDGE_DESIRED_CANDIDATE_MAX_BYTES} bytes`,
            'EDGE_DESIRED_CANDIDATE_TOO_LARGE',
        );
    }

    let fd;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino) {
            throw edgeError('edge desired candidate changed before it could be read', 'EDGE_DESIRED_CANDIDATE_RACE');
        }
        if (opened.size > BigInt(EDGE_DESIRED_CANDIDATE_MAX_BYTES)) {
            throw edgeError(
                `edge desired candidate exceeds ${EDGE_DESIRED_CANDIDATE_MAX_BYTES} bytes`,
                'EDGE_DESIRED_CANDIDATE_TOO_LARGE',
            );
        }
        const bytes = fs.readFileSync(fd);
        const finished = fs.fstatSync(fd, { bigint: true });
        if (bytes.length > EDGE_DESIRED_CANDIDATE_MAX_BYTES
            || finished.dev !== opened.dev || finished.ino !== opened.ino
            || finished.size !== opened.size || finished.mtimeNs !== opened.mtimeNs
            || finished.ctimeNs !== opened.ctimeNs) {
            throw edgeError('edge desired candidate changed while it was being read', 'EDGE_DESIRED_CANDIDATE_RACE');
        }
        return bytes;
    } catch (error) {
        if (error?.code?.startsWith?.('EDGE_DESIRED_')) throw error;
        throw edgeError(`edge desired candidate cannot be read safely: ${error?.message || error}`, 'EDGE_DESIRED_CANDIDATE_INVALID');
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch (_) {}
        }
    }
}

function digestParts(parts) {
    const hash = crypto.createHash('sha256');
    for (const [name, bytes] of parts) {
        const label = Buffer.from(String(name), 'utf8');
        const body = Buffer.from(bytes);
        hash.update(Buffer.from(String(label.length)));
        hash.update(Buffer.from(':'));
        hash.update(label);
        hash.update(Buffer.from(':'));
        hash.update(Buffer.from(String(body.length)));
        hash.update(Buffer.from(':'));
        hash.update(body);
        hash.update(Buffer.from('\n'));
    }
    return `sha256:${hash.digest('hex')}`;
}

function sourceDigest(bytes) {
    return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function compiledDigest(compiled) {
    return `sha256:${crypto.createHash('sha256').update(stableStringify(compiled)).digest('hex')}`;
}

function decodeCanonicalBase64(value, label) {
    if (typeof value !== 'string' || !value.length || value.length % 4 !== 0
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
        throw edgeError(`${label} is not canonical base64`, 'EDGE_GENERATION_CORRUPT');
    }
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) {
        throw edgeError(`${label} is not canonical base64`, 'EDGE_GENERATION_CORRUPT');
    }
    return bytes;
}

function normalizeServicePort(value, label) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'boolean') throw edgeError(`${label} must be an integer TCP port`);
    const raw = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > 65535) {
        throw edgeError(`${label} must be an integer TCP port in 1..65535`);
    }
    return raw;
}

function validatePolicy(policy) {
    assertObject(policy, 'policy-state');
    if (policy.schema !== 'router-policy') throw edgeError('policy-state has an unexpected schema');
    if (!Array.isArray(policy.httpRoutes) || !Array.isArray(policy.mcpTools)) {
        throw edgeError('policy-state is missing httpRoutes/mcpTools');
    }
    for (const [index, entry] of policy.httpRoutes.entries()) {
        assertObject(entry, `policy-state.httpRoutes[${index}]`);
    }
    for (const [index, entry] of policy.mcpTools.entries()) {
        assertObject(entry, `policy-state.mcpTools[${index}]`);
        if (typeof entry.agent !== 'string' || !entry.agent
            || typeof entry.tool !== 'string' || !entry.tool
            || !['authenticated', 'internal', 'admin'].includes(String(entry.access || '').trim().toLowerCase())
            || (entry.enabled !== undefined && typeof entry.enabled !== 'boolean')) {
            throw edgeError(`policy-state.mcpTools[${index}] is invalid`);
        }
    }
}

function asManifestHttpRouteSpecs(manifest, routeKey) {
    if (manifest?.routerAccess === undefined || manifest?.routerAccess === null) return [];
    const routerAccess = assertObject(manifest.routerAccess, `manifest(${routeKey}).routerAccess`);
    const raw = routerAccess.httpRoutes;
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) && !isPlainObject(raw)) {
        throw edgeError(`manifest(${routeKey}).routerAccess.httpRoutes must be an array or object`);
    }
    return manifestHttpRouteSpecs(raw);
}

function collectStrictManifestPolicyEntries(routing, manifests) {
    const entries = [];
    for (const [routeKey, route] of Object.entries(routing.routes || {})) {
        if (!route || route.disabled) continue;
        const manifest = manifests[routeKey] || {};
        const publicCacheByPath = new Map();
        for (const [index, spec] of asManifestHttpRouteSpecs(manifest, routeKey).entries()) {
            assertObject(spec, `manifest(${routeKey}).routerAccess.httpRoutes[${index}]`);
            if (spec.enabled !== undefined && typeof spec.enabled !== 'boolean') {
                throw edgeError(`manifest(${routeKey}).routerAccess.httpRoutes[${index}].enabled must be a boolean`);
            }
            const normalized = normalizeManifestHttpRouteAccess(spec, { routeKey });
            if (!normalized.ok) {
                throw edgeError(
                    `manifest(${routeKey}).routerAccess.httpRoutes[${index}] is invalid: ${normalized.error || normalized.code}`,
                );
            }
            if (Object.hasOwn(spec, 'cache') && (!isRouteCacheMark(spec.cache) || normalized.access !== 'public')) {
                throw edgeError(`manifest(${routeKey}).routerAccess.httpRoutes[${index}].cache must be page, immutable or never on a public entry`);
            }
            if (spec.enabled === false) continue;
            if (normalized.access === 'public') {
                const mark = spec.cache ?? null;
                if (publicCacheByPath.has(normalized.path) && publicCacheByPath.get(normalized.path) !== mark) {
                    throw edgeError(`manifest(${routeKey}).routerAccess.httpRoutes has conflicting cache marks for ${normalized.path}`);
                }
                publicCacheByPath.set(normalized.path, mark);
            }
            entries.push({
                path: normalized.path,
                access: normalized.access,
                routeKey: normalized.routeKey,
                source: 'manifest',
                ...(normalized.publicProtocol ? { publicProtocol: normalized.publicProtocol } : {}),
                ...(normalized.guestScope ? { guestScope: normalized.guestScope } : {}),
                ...(normalized.guestScopeParam ? { guestScopeParam: normalized.guestScopeParam } : {}),
            });
        }
    }
    return entries;
}

function collectWorkspaceLogConsumers(routing, manifests, agents) {
    return collectRouterAccessConsumers(routing, manifests, agents, 'workspaceLogs');
}

// Agents whose manifest sets routerAccess.agentExec may run processes in global-mode agent containers
// through the private agent-exec route (RoboTeam runs robot phases there). The callers are derived
// from the verified generation's own routing, manifests and agents when a request arrives, not stored
// in compiled.security, so generations saved before this capability still verify unchanged.
export function agentExecConsumersOf(generation) {
    return collectRouterAccessConsumers(generation?.routing || {}, generation?.manifests || {}, generation?.agents || {}, 'agentExec');
}

// Agents whose manifest sets routerAccess.agentLifecycle may ask for the Restart or Reinstall of an
// agent whose sources are inside a working folder they supply. Like agentExec, the holders are derived
// from the verified generation when a request arrives and are not stored in compiled.security; the
// caller rule also requires each holder's source to be a managed repository checkout.
export function agentLifecycleConsumersOf(generation) {
    return collectRouterAccessConsumers(generation?.routing || {}, generation?.manifests || {}, generation?.agents || {}, 'agentLifecycle');
}

// Agents whose manifest sets routerAccess.workspaceProcesses may read the private process inventory
// (/api/edge/workspace-processes): its stream, its monitoring switch list and the bytes of eligible
// files. Derived per request from the verified generation like agentExec, so nothing is stored.
export function workspaceProcessConsumersOf(generation) {
    return collectRouterAccessConsumers(generation?.routing || {}, generation?.manifests || {}, generation?.agents || {}, 'workspaceProcesses');
}

function collectRouterAccessConsumers(routing, manifests, agents, field) {
    const consumers = [];
    for (const [routeKey, route] of Object.entries(routing.routes || {})) {
        if (!route || route.disabled) continue;
        const value = manifests?.[routeKey]?.routerAccess?.[field];
        if (value === undefined || value === null || value === false) continue;
        if (value !== true) {
            throw edgeError(`manifest(${routeKey}).routerAccess.${field} must be a boolean`);
        }
        consumers.push(...resolvePrivateRouteMembers({
            routeKey,
            route,
            agent: `${String(route.repo || '').trim()}/${String(route.agent || '').trim()}`,
        }, agents));
    }
    return consumers;
}

function routeDefaultDecision(routing, agents, manifests, routeKey, seen = new Set()) {
    const key = String(routeKey || '');
    if (!key || seen.has(key)) return { access: 'guest', routeKey: key, source: 'routeDefault' };
    seen.add(key);
    const route = routing.routes?.[key];
    const record = route?.canary ? agents[route.container] : Object.values(agents || {}).find((entry) => entry && entry.type === 'agent' && !isCanaryRecord(entry) && (
        String(entry.alias || '') === key
        || (String(entry.repoName || '') === String(route?.repo || '')
            && String(entry.agentName || '') === String(route?.agent || ''))
        || String(entry.agentName || '') === key
    ));
    const mode = String(resolveAgentAuthPolicy(manifests[key], record?.auth).mode || '').trim().toLowerCase();
    if (mode === 'guest') return { access: 'guest', routeKey: key, source: 'routeDefault' };
    if (mode && mode !== 'none') return { access: 'authenticated', routeKey: key, source: 'routeDefault' };
    const staticKey = String(routing.static?.agent || '').trim();
    if (staticKey && staticKey !== key) {
        const staticDecision = routeDefaultDecision(routing, agents, manifests, staticKey, seen);
        return staticDecision.access === 'authenticated'
            ? { access: 'authenticated', routeKey: key, source: 'routeDefault' }
            : { access: 'guest', routeKey: key, source: 'routeDefault' };
    }
    return { access: 'guest', routeKey: key, source: 'routeDefault' };
}

function normalizeAgentReference(value, label) {
    const raw = String(value || '').trim();
    const parts = raw.split('/');
    if (parts.length !== 2 || !parts.every((part) => AGENT_SEGMENT.test(part))) {
        throw edgeError(`${label} must be an exact <repo>/<agent> identifier`);
    }
    return raw;
}

function normalizePublicHostname(value, label) {
    const raw = String(value || '');
    if (!raw || raw !== raw.trim() || raw.endsWith('.') || raw.includes(':') || raw.includes('/')
        || /[\u0000-\u0020\u007f,@\\%]/.test(raw)) {
        throw edgeError(`${label} must be an exact DNS hostname without a port`);
    }
    const hostname = domainToASCII(raw.toLowerCase());
    const labels = hostname.split('.');
    if (!hostname || hostname.length > 253 || labels.length < 2 || net.isIP(hostname)
        || hostname === 'localhost' || hostname.endsWith('.localhost')
        || labels.some((part) => !part || part.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))) {
        throw edgeError(`${label} must be a valid non-local public hostname`);
    }
    return hostname;
}

function normalizeSecretHandle(value, label) {
    const handle = String(value || '').trim();
    if (!SECRET_HANDLE.test(handle) || handle.includes('//') || handle.split('/').some((part) => part === '.' || part === '..')) {
        throw edgeError(`${label} must be an opaque secret-store handle`);
    }
    return handle;
}

function uniqueStrings(values, label, normalizer = (value) => String(value || '').trim()) {
    if (!Array.isArray(values)) throw edgeError(`${label} must be an array`);
    const seen = new Set();
    return values.map((value, index) => {
        const normalized = normalizer(value, `${label}[${index}]`);
        if (!normalized || seen.has(normalized)) throw edgeError(`${label} contains a duplicate or empty value`);
        seen.add(normalized);
        return normalized;
    });
}

function normalizeDesired(desired) {
    assertObject(desired, 'edge desired state');
    assertOnlyKeys(desired, new Set(['hosts', 'cloudflare', 'media', 'turn']), 'edge desired state');

    const hostsInput = assertObject(desired.hosts, 'edge desired hosts');
    const hosts = {};
    for (const [rawHostname, rawEntry] of Object.entries(hostsInput)) {
        const hostname = normalizePublicHostname(rawHostname, `edge desired host '${rawHostname}'`);
        if (Object.prototype.hasOwnProperty.call(hosts, hostname)) {
            throw edgeError(`duplicate desired hostname '${hostname}'`);
        }
        const entry = assertObject(rawEntry, `edge desired host '${hostname}'`);
        assertOnlyKeys(entry, new Set([
            'agent', 'routerSurfaces', 'rootApplication', 'dnsManagement',
        ]), `edge desired host '${hostname}'`);
        const agent = normalizeAgentReference(entry.agent, `edge desired host '${hostname}'.agent`);
        const normalized = { agent };
        if (entry.rootApplication !== undefined) {
            const label = `edge desired host '${hostname}'.rootApplication`;
            const rootApplication = assertObject(entry.rootApplication, label);
            assertOnlyKeys(rootApplication, new Set(['agent', 'port']), label);
            if (!Number.isInteger(rootApplication.port) || rootApplication.port < 1 || rootApplication.port > 65535) {
                throw edgeError(`${label}.port must be an integer port`);
            }
            normalized.rootApplication = {
                agent: normalizeAgentReference(rootApplication.agent, `${label}.agent`),
                port: rootApplication.port,
            };
        }
        // DNS ownership is publication input only; routing never reads it.
        if (entry.dnsManagement !== undefined) {
            if (!['managed', 'external'].includes(entry.dnsManagement)) {
                throw edgeError(`edge desired host '${hostname}'.dnsManagement is invalid`);
            }
            normalized.dnsManagement = entry.dnsManagement;
        }
        if (entry.routerSurfaces !== undefined) {
            const surfaces = uniqueStrings(entry.routerSurfaces, `edge desired host '${hostname}'.routerSurfaces`);
            for (const surface of surfaces) {
                if (!ROUTER_SURFACES.has(surface)) throw edgeError(`unknown Router surface '${surface}' for '${hostname}'`);
            }
            normalized.routerSurfaces = surfaces.sort();
        }
        hosts[hostname] = normalized;
    }

    let cloudflare;
    if (desired.cloudflare !== undefined) {
        const input = assertObject(desired.cloudflare, 'edge desired cloudflare');
        assertOnlyKeys(input, new Set([
            'accountId',
            'zoneId',
            'tunnelId',
            'tunnelName',
            'tunnelTokenSecret',
            'apiTokenSecret',
            'deleteTunnelOnTeardown',
        ]), 'edge desired cloudflare');
        cloudflare = {};
        for (const key of ['accountId', 'zoneId', 'tunnelId']) {
            if (input[key] !== undefined) {
                const value = String(input[key] || '').trim();
                if (!value || value.length > 256 || /\s/.test(value)) throw edgeError(`edge desired cloudflare.${key} is invalid`);
                cloudflare[key] = value;
            }
        }
        if (input.tunnelName !== undefined) {
            const value = String(input.tunnelName || '').trim();
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(value)) {
                throw edgeError('edge desired cloudflare.tunnelName is invalid');
            }
            cloudflare.tunnelName = value;
        }
        for (const key of ['tunnelTokenSecret', 'apiTokenSecret']) {
            if (input[key] !== undefined) cloudflare[key] = normalizeSecretHandle(input[key], `edge desired cloudflare.${key}`);
        }
        if (input.deleteTunnelOnTeardown !== undefined) {
            if (typeof input.deleteTunnelOnTeardown !== 'boolean') {
                throw edgeError('edge desired cloudflare.deleteTunnelOnTeardown must be a boolean');
            }
            cloudflare.deleteTunnelOnTeardown = input.deleteTunnelOnTeardown;
        }
    }

    let media;
    if (desired.media !== undefined) {
        const input = assertObject(desired.media, 'edge desired media');
        assertOnlyKeys(input, new Set(['publicIPv4', 'addressMode']), 'edge desired media');
        const publicIPv4 = normalizePublicMediaIPv4(input.publicIPv4);
        const addressMode = String(input.addressMode || '').trim();
        if (!['direct', 'nat-forward'].includes(addressMode)) {
            throw edgeError("edge desired media.addressMode must be 'direct' or 'nat-forward'");
        }
        media = { publicIPv4, addressMode };
    }

    let turn;
    if (desired.turn !== undefined) {
        const input = assertObject(desired.turn, 'edge desired turn');
        assertOnlyKeys(input, new Set(['urls', 'credentialMode', 'sharedSecret', 'credentialConsumers']), 'edge desired turn');
        const urls = uniqueStrings(input.urls, 'edge desired turn.urls');
        if (!urls.length || !urls.every((url) => /^turns?:[^\s]+$/i.test(url))) {
            throw edgeError('edge desired turn.urls must contain external TURN URLs');
        }
        const hasUdpLane = urls.some((url) => /^turn:[^?]+\?(?:[^#]*&)?transport=udp(?:&|$)/i.test(url));
        const hasTlsLane = urls.some((url) => /^turns:[^?]+\?(?:[^#]*&)?transport=tcp(?:&|$)/i.test(url));
        if (!hasUdpLane || !hasTlsLane) {
            throw edgeError('edge desired turn.urls must declare both external TURN/UDP and TURN/TLS lanes');
        }
        const credentialMode = String(input.credentialMode || '').trim();
        if (credentialMode !== 'turn-rest') throw edgeError("edge desired turn.credentialMode must be 'turn-rest'");
        turn = {
            urls,
            credentialMode,
            sharedSecret: normalizeSecretHandle(input.sharedSecret, 'edge desired turn.sharedSecret'),
            credentialConsumers: uniqueStrings(
                input.credentialConsumers,
                'edge desired turn.credentialConsumers',
                normalizeAgentReference,
            ),
        };
    }

    return {
        hosts,
        ...(cloudflare !== undefined ? { cloudflare } : {}),
        ...(media ? { media } : {}),
        ...(turn ? { turn } : {}),
    };
}

// The automatic owner of a drain: the exact runtime identity whose withdrawal
// a Watchdog or replacement restart may complete. An operator drain has none.
function normalizeDrainOwner(value, label = 'drain owner') {
    if (!isPlainObject(value)
        || stableStringify(Object.keys(value).sort()) !== stableStringify(DRAIN_OWNER_KEYS)
        || DRAIN_OWNER_KEYS.some((key) => typeof value[key] !== 'string' || !value[key])
        || !DRAIN_OWNER_REASONS.has(value.reason)) {
        throw edgeError(`${label} must name one exact container, instanceId, enableGeneration and automatic reason`);
    }
    return {
        containerName: value.containerName,
        instanceId: value.instanceId,
        enableGeneration: value.enableGeneration,
        reason: value.reason,
    };
}

function validateRoutingShape(routing, manifests, options) {
    assertObject(routing, 'routing state');
    const routes = routing.routes === undefined ? {} : assertObject(routing.routes, 'routing.routes');
    for (const [routeKey, route] of Object.entries(routes)) {
        if (!routeKey || RESERVED_OBJECT_KEYS.has(routeKey)) throw edgeError(`routing route key '${routeKey}' is invalid`);
        assertObject(route, `routing route '${routeKey}'`);
        if (Object.hasOwn(route, 'canary')) validateCanaryField(route.canary, `routing.routes.${routeKey}.canary`, options);
        if (route.hostPort !== undefined) normalizeServicePort(route.hostPort, `routing.routes.${routeKey}.hostPort`);
        if (route.hardwareAvailability !== undefined) {
            try {
                validateAvailabilityProjection(route.hardwareAvailability);
            } catch (error) {
                throw edgeError(`routing.routes.${routeKey}.hardwareAvailability is invalid: ${error.message}`);
            }
        }
        if (route.draining !== undefined && typeof route.draining !== 'boolean') {
            throw edgeError(`routing.routes.${routeKey}.draining must be a boolean`);
        }
        if (route.drainOwner !== undefined) {
            normalizeDrainOwner(route.drainOwner, `routing.routes.${routeKey}.drainOwner`);
            if (route.draining !== true || String(route.container || '') !== route.drainOwner.containerName) {
                throw edgeError(`routing.routes.${routeKey}.drainOwner requires a draining route of its exact container`);
            }
        }
        const manifest = manifests[routeKey];
        if (manifest) {
            assertObject(manifest, `manifest(${routeKey})`);
            if (manifest.routerAccess?.entryPath !== undefined) {
                try { resolveBrowserEntryPath(routeKey, manifest); }
                catch (error) { throw edgeError(`manifest(${routeKey}).${error.message}`); }
            }
            if (Object.prototype.hasOwnProperty.call(manifest, 'httpServices')) {
                throw edgeError(`manifest(${routeKey}).httpServices is unsupported; use routerAccess.httpRoutes with agent-port convention paths`);
            }
            if (manifest?.routerAccess?.requiredCapability !== undefined
                && normalizeRequiredCapability(manifest.routerAccess.requiredCapability) === null) {
                throw edgeError(`manifest(${routeKey}).routerAccess.requiredCapability must be a non-empty capability identifier of at most 128 characters`);
            }
            if (Object.prototype.hasOwnProperty.call(manifest.routerAccess || {}, 'localAuthRoles')) {
                throw edgeError(`manifest(${routeKey}).routerAccess.localAuthRoles is unsupported; authenticated identities must supply the required capability`);
            }
            let relayPolicy;
            try {
                relayPolicy = normalizeAgentPortRelayPolicy(
                    manifest?.routerAccess?.agentPorts,
                    `manifest(${routeKey}).routerAccess.agentPorts`,
                );
            } catch (error) {
                throw edgeError(error.message);
            }
            // A route the manifest declares on one of its own agent ports would
            // compile and then always answer 403 if the opt-out closes that port.
            for (const spec of asManifestHttpRouteSpecs(manifest, routeKey)) {
                if (!isPlainObject(spec) || spec.enabled === false) continue;
                const port = closedAgentPortRoute(spec.path, routeKey, relayPolicy);
                if (port !== null) {
                    throw edgeError(
                        `manifest(${routeKey}).routerAccess.httpRoutes declares ${spec.path} on agent port ${port}, `
                        + 'which routerAccess.agentPorts closes; open that port in agentPorts or remove the route',
                    );
                }
            }
        }
    }
}

/**
 * The port of `/base-agent-additional-server/<routeKey>/<port>/...` when the
 * relay policy closes it. The path is read exactly as the route providers read
 * it (trimmed, a leading slash added, normalized, then parsed as a selector);
 * a path they would reject is left to them.
 */
function closedAgentPortRoute(pathValue, routeKey, relayPolicy) {
    const rawPath = String(pathValue || '').trim();
    const agentRelativePath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    if (agentRelativePath !== `/${AGENT_PORT_ROUTE}` && !agentRelativePath.startsWith(`/${AGENT_PORT_ROUTE}/`)) {
        return null;
    }
    const normalized = HttpRouteAccessPath.normalize(agentRelativePath);
    if (!normalized.ok) return null;
    let selector;
    try {
        selector = parseAgentPortSelector(normalized.path.endsWith('/*') ? normalized.path.slice(0, -1) : normalized.path);
    } catch {
        return null;
    }
    if (!selector || selector.agent !== routeKey) return null;
    return agentPortRelayDenial(relayPolicy, selector.port) ? selector.port : null;
}

function routeMatchesAgent(route, agentRef) {
    return `${String(route?.repo || '').trim()}/${String(route?.agent || '').trim()}` === agentRef;
}

function resolveAgentRoute(agentRef, routing) {
    const matches = Object.entries(routing.routes || {}).filter(([, route]) => (
        route && !route.disabled && routeMatchesAgent(route, agentRef)
    ));
    if (matches.length !== 1) {
        throw edgeError(`agent '${agentRef}' must resolve to exactly one enabled effective route`);
    }
    return { routeKey: matches[0][0], route: matches[0][1], agent: agentRef };
}

// A root application is resolved among installed routes, disabled ones
// included: its availability is answered per request (inactive owner or
// runtime), while an uninstalled reference can never compile.
function resolveRootApplicationRoute(rootApplication, ownerRouteKey, routing, hostname) {
    const matches = Object.entries(routing.routes || {}).filter(([, route]) => (
        route && routeMatchesAgent(route, rootApplication.agent)
    ));
    if (matches.length !== 1) {
        throw edgeError(`edge desired host '${hostname}'.rootApplication agent '${rootApplication.agent}' must resolve to exactly one installed route`);
    }
    const [routeKey] = matches[0];
    if (routeKey === ownerRouteKey) {
        throw edgeError(`edge desired host '${hostname}'.rootApplication must differ from the host owner`);
    }
    return routeKey;
}

function resolveEnabledIdentity(routeSelection, agents) {
    const exactContainer = String(routeSelection.route?.container || '').trim();
    const records = Object.entries(agents || {}).filter(([containerName, record]) => {
        if (!isPlainObject(record) || record.type !== 'agent' || isCanaryRecord(record)) return false;
        if (exactContainer && containerName === exactContainer) return true;
        return String(record.alias || '') === routeSelection.routeKey
            || (String(record.repoName || '') === String(routeSelection.route?.repo || '')
                && String(record.agentName || '') === String(routeSelection.route?.agent || ''));
    });
    const selected = exactContainer
        ? records.find(([containerName]) => containerName === exactContainer)
        : (records.length === 1 ? records[0] : null);
    if (!selected) throw edgeError(`agent '${routeSelection.agent}' has no unambiguous enabled instance identity`);
    const [containerName, record] = selected;
    const instanceId = String(record.instanceId || '').trim();
    const enableGeneration = String(record.enableGeneration || '').trim();
    if (!instanceId || !enableGeneration) {
        throw edgeError(`agent '${routeSelection.agent}' lacks current instanceId/enableGeneration`);
    }
    return {
        agentId: `agent:${routeSelection.agent}`,
        instanceId,
        enableGeneration,
        routeKey: routeSelection.routeKey,
        containerName,
    };
}

// Route and registry sources are validated together before compiling any ACL.
// Host-network admission is a separate physical capability and uses only the
// primary identity until a launch explicitly prepares its own capability.
function resolvePrivateRouteMembers(selection, agents) {
    const primary = resolveEnabledIdentity(selection, agents);
    if (!selection.route.canary) return [primary];
    const containerName = selection.route.canary.container;
    const record = agents[containerName];
    return [primary, {
        agentId: primary.agentId,
        instanceId: record.instanceId,
        enableGeneration: record.enableGeneration,
        routeKey: selection.routeKey,
        containerName,
    }];
}

function publicationDisposition(desired) {
    const cloudflare = desired.cloudflare;
    const hostCount = Object.keys(desired.hosts).length;
    const existingRequired = ['accountId', 'zoneId', 'tunnelId', 'tunnelTokenSecret', 'apiTokenSecret'];
    const managedRequired = ['accountId', 'zoneId', 'tunnelName', 'apiTokenSecret'];
    const keys = cloudflare ? Object.keys(cloudflare) : [];
    const connectorOnly = Boolean(cloudflare)
        && keys.length === 1
        && keys[0] === 'tunnelTokenSecret'
        && hostCount > 0;
    const existingTunnel = Boolean(cloudflare)
        && keys.length === existingRequired.length
        && existingRequired.every((key) => Boolean(cloudflare[key]));
    const managedAllowed = new Set([...managedRequired, 'deleteTunnelOnTeardown']);
    const managedTunnel = Boolean(cloudflare)
        && keys.every((key) => managedAllowed.has(key))
        && managedRequired.every((key) => Boolean(cloudflare[key]));
    const apiManaged = existingTunnel || managedTunnel;
    const absent = cloudflare === undefined && hostCount === 0;
    if (absent) {
        return {
            mode: 'local-only',
            management: null,
            defaultState: 'ready',
            complete: true,
        };
    }
    if (connectorOnly || apiManaged) {
        return {
            mode: 'cloudflare',
            management: connectorOnly ? 'connector-only' : 'api-managed',
            defaultState: 'reconciling',
            complete: true,
        };
    }
    return {
        mode: 'error',
        management: null,
        defaultState: 'error',
        complete: false,
    };
}

function collectManifestHostNetworkCapabilities(routing, manifests, agents) {
    const capabilities = [];
    for (const [routeKey, route] of Object.entries(routing.routes || {})) {
        if (!route || route.disabled) continue;
        const manifest = manifests[routeKey];
        if (!manifest) continue;
        const agentRef = `${String(route.repo || '').trim()}/${String(route.agent || '').trim()}`;
        const identity = resolveEnabledIdentity({ routeKey, route, agent: agentRef }, agents);
        const record = agents?.[identity.containerName];
        const runtimeProfile = resolveManifestRuntimeProfile(manifest, {
            agentName: agentRef,
            persistedProfileName: record?.profile,
            fallbackProfileName: 'default',
            path: `manifest(${routeKey})`,
        });
        if (runtimeProfile.network.mode === 'host') capabilities.push(identity);
    }
    return capabilities;
}

function manifestEnableReference(entry) {
    const raw = entry && typeof entry === 'object' && !Array.isArray(entry)
        ? (entry.agent ?? entry.ref ?? entry.spec ?? entry.name)
        : entry;
    const token = String(raw || '').trim().split(/\s+/).find((part) => (
        part && part.toLowerCase() !== 'no-wait'
    )) || '';
    if (!token) return '';
    const slashIndex = token.indexOf('/');
    const colonIndex = token.indexOf(':');
    if (slashIndex >= 0 && colonIndex > slashIndex) {
        return token.slice(0, colonIndex);
    }
    return token;
}

function routeAgentRecord(route, agents) {
    const direct = route?.container ? agents?.[route.container] : null;
    if (direct && direct.type === 'agent' && !isCanaryRecord(direct)) return direct;
    const matches = Object.values(agents || {}).filter((record) => (
        record
        && record.type === 'agent'
        && !isCanaryRecord(record)
        && record.repoName === route?.repo
        && record.agentName === route?.agent
    ));
    return matches.length === 1 ? matches[0] : null;
}

function manifestEnableEntriesForRoute(manifest, route, agents) {
    const entries = Array.isArray(manifest?.enable) ? [...manifest.enable] : [];
    const profile = String(routeAgentRecord(route, agents)?.profile || '').trim().toLowerCase();
    const profiles = manifest?.profiles && typeof manifest.profiles === 'object'
        ? manifest.profiles
        : {};
    const profileBlock = profiles[profile] || profiles.default;
    if (Array.isArray(profileBlock?.enable)) entries.push(...profileBlock.enable);
    return entries;
}

function resolveEnabledRouteKey(reference, routes, parentRoute) {
    const value = String(reference || '').trim();
    if (!value) return '';
    if (Object.hasOwn(routes, value) && routes[value] && !routes[value].disabled) return value;

    const separator = value.includes('/') ? '/' : (value.includes(':') ? ':' : '');
    let matches;
    if (separator) {
        const [repo, agent] = value.split(separator, 2);
        matches = Object.entries(routes).filter(([, route]) => (
            route
            && !route.disabled
            && route.repo === repo
            && route.agent === agent
        ));
    } else {
        matches = Object.entries(routes).filter(([, route]) => (
            route && !route.disabled && route.agent === value
        ));
        const sameRepo = matches.filter(([, route]) => route.repo === parentRoute?.repo);
        if (sameRepo.length === 1) matches = sameRepo;
    }
    return matches.length === 1 ? matches[0][0] : '';
}

export function agentDeclaresDependency(snapshot, caller, target) {
    if (!caller || !target || caller === target) return false;
    const routes = snapshot?.routing?.routes || {};
    const callerRoutes = Object.entries(routes).filter(([, route]) => (
        route && !route.disabled && route.repo && route.agent
        && deriveAgentPrincipalId(route.repo, route.agent) === caller
    ));
    return callerRoutes.length > 0 && callerRoutes.every(([key, route]) => (
        manifestEnableEntriesForRoute(snapshot.manifests?.[key], route, snapshot.agents).some(entry => {
            const dependency = routes[resolveEnabledRouteKey(manifestEnableReference(entry), routes, route)];
            return dependency?.repo && dependency.agent
                && deriveAgentPrincipalId(dependency.repo, dependency.agent) === target;
        })
    ));
}

function compileAgentMcpRouteClosure(rootRouteKey, routing, manifests, agents) {
    const routes = routing?.routes || {};
    const allowed = new Set();
    const pending = [rootRouteKey];
    while (pending.length) {
        const routeKey = pending.shift();
        if (allowed.has(routeKey)) continue;
        const route = routes[routeKey];
        if (!route || route.disabled) continue;
        allowed.add(routeKey);
        for (const entry of manifestEnableEntriesForRoute(manifests?.[routeKey], route, agents)) {
            const dependencyRouteKey = resolveEnabledRouteKey(
                manifestEnableReference(entry),
                routes,
                route,
            );
            if (dependencyRouteKey && !allowed.has(dependencyRouteKey)) {
                pending.push(dependencyRouteKey);
            }
        }
    }
    return [...allowed].sort();
}

const webchatTargetCache = new WeakMap();

// The WebChat targets a host may launch: its selected root's manifest
// dependency closure, only when the host exposes the webchat surface. It is
// derived from the generation's own digest-bound sources rather than stored in
// the compiled state, so generations written before this check load, apply and
// verify byte for byte unchanged. Anything unresolvable yields no targets.
export function edgeWebchatTargets(generation, host) {
    if (!generation || typeof generation !== 'object') return [];
    const hostname = String(host || '');
    let byHost = webchatTargetCache.get(generation);
    if (!byHost) {
        byHost = new Map();
        webchatTargetCache.set(generation, byHost);
    }
    if (byHost.has(hostname)) return byHost.get(hostname);
    let targets = [];
    const rootRouteKey = String(generation.compiled?.hosts?.[hostname]?.routeKey || '');
    const surfaces = generation.compiled?.surfaces?.[hostname];
    if (rootRouteKey && Array.isArray(surfaces) && surfaces.includes('webchat')) {
        try {
            targets = compileAgentMcpRouteClosure(rootRouteKey, generation.routing, generation.manifests, generation.agents);
        } catch (_) {
            targets = [];
        }
    }
    const frozen = Object.freeze([...targets]);
    byHost.set(hostname, frozen);
    return frozen;
}

const hostServiceRouteCache = new WeakMap();

function compiledHostServiceRoutes(generation, hostname) {
    const compiled = generation.compiled;
    return {
        agentMcpRoutes: [...(compiled?.agentMcpRoutes?.[hostname] || [])],
        dependencyHttpRoutes: (compiled?.dependencyHttpRoutes?.[hostname] || [])
            .map(({ path: routePath, routeKey }) => ({ path: routePath, routeKey })),
    };
}

function hostServiceRoutesOf(generation, hostname) {
    const compiled = generation.compiled;
    const base = compiledHostServiceRoutes(generation, hostname);
    const surfaces = compiled?.surfaces?.[hostname];
    if (!Array.isArray(surfaces) || !surfaces.includes('marketplace-ui')) return base;

    const rootRouteKey = String(compiled.hosts?.[hostname]?.routeKey || '');
    const routes = generation.routing?.routes || {};
    const rootRoute = routes[rootRouteKey];
    if (!rootRouteKey || !rootRoute || rootRoute.disabled) return base;
    // The extension is limited to the Marketplace UI's own admission class: an
    // SSO host root, the predicate publicMarketplaceAuthContext applies. Any
    // other host keeps the compiled closure.
    const rootRecord = routeAgentRecord(rootRoute, generation.agents);
    const rootMode = String(resolveAgentAuthPolicy(generation.manifests?.[rootRouteKey], rootRecord?.auth).mode || '')
        .trim().toLowerCase();
    if (rootMode !== 'sso') return base;

    const policyEntries = compiled.policy?.entries;
    const routeDefaults = compiled.policy?.routeDefaults;
    if (!Array.isArray(policyEntries)) throw edgeError('compiled policy entries are missing');
    if (!routeDefaults || typeof routeDefaults !== 'object') throw edgeError('compiled route defaults are missing');
    // An enabled agent joins only when reaching it on this host cannot widen
    // admission: its compiled route default is authenticated, or its own
    // resolved mode is explicitly guest (guest-by-design agents such as
    // WebMeet). A none-mode agent inherits its default from the workspace
    // static agent, which need not be the host root; if that default is guest
    // the agent stays off this host, as before the extension.
    const enabled = new Set();
    for (const [routeKey, route] of Object.entries(routes)) {
        if (!route || route.disabled) continue;
        const record = routeAgentRecord(route, generation.agents);
        if (!record) continue;
        const ownMode = String(resolveAgentAuthPolicy(generation.manifests?.[routeKey], record.auth).mode || '')
            .trim().toLowerCase();
        if (routeDefaults[routeKey]?.access === 'authenticated' || ownMode === 'guest') enabled.add(routeKey);
    }
    const dependencyEntries = new Map();
    const admit = ({ path: routePath, routeKey }) => {
        if (typeof routePath !== 'string' || typeof routeKey !== 'string') {
            throw edgeError('compiled route entry is malformed');
        }
        dependencyEntries.set(`${routeKey}\u0000${routePath}`, { path: routePath, routeKey });
    };
    base.dependencyHttpRoutes.forEach(admit);
    for (const entry of policyEntries) {
        if (entry?.source === 'manifest' && enabled.has(entry.routeKey) && entry.routeKey !== rootRouteKey) admit(entry);
    }
    return {
        agentMcpRoutes: surfaces.includes('agent-mcp') ? [...new Set([...base.agentMcpRoutes, ...enabled])].sort() : base.agentMcpRoutes,
        dependencyHttpRoutes: [...dependencyEntries.values()].sort((left, right) => (
            left.routeKey.localeCompare(right.routeKey)
            || left.path.localeCompare(right.path)
        )),
    };
}

// The Router surfaces a host admits for agents other than its selected root.
// The compiled closure (the root's manifest `enable` graph) is the base. On a
// host that exposes the Marketplace UI with an SSO root, every enabled agent
// of this generation whose route default is authenticated or whose own mode is
// guest joins it, because Marketplace enables agents outside the root manifest. Like edgeWebchatTargets this is derived from the generation's
// own digest-bound sources and never stored, so generations written before it
// load and verify byte for byte; any failure yields the compiled base only.
export function edgeHostServiceRoutes(generation, host) {
    const empty = { agentMcpRoutes: Object.freeze([]), dependencyHttpRoutes: Object.freeze([]) };
    if (!generation || typeof generation !== 'object') return Object.freeze(empty);
    const hostname = String(host || '');
    let byHost = hostServiceRouteCache.get(generation);
    if (!byHost) {
        byHost = new Map();
        hostServiceRouteCache.set(generation, byHost);
    }
    if (byHost.has(hostname)) return byHost.get(hostname);
    let routes;
    try {
        routes = hostServiceRoutesOf(generation, hostname);
    } catch (_) {
        try {
            routes = compiledHostServiceRoutes(generation, hostname);
        } catch (__) {
            routes = { agentMcpRoutes: [], dependencyHttpRoutes: [] };
        }
    }
    const frozen = Object.freeze({
        agentMcpRoutes: Object.freeze(routes.agentMcpRoutes),
        dependencyHttpRoutes: Object.freeze(routes.dependencyHttpRoutes.map((entry) => Object.freeze(entry))),
    });
    byHost.set(hostname, frozen);
    return frozen;
}

function compileGeneration({ routing, policy, desired, agents, manifests }, workspaceRoot, options) {
    validatePolicy(policy);
    validateRoutingShape(routing, manifests, options);
    assertObject(agents, 'agents registry');
    validateCanaryLinks(routing, agents, workspaceRoot);
    const normalizedDesired = normalizeDesired(desired);
    const hostNetworkCapabilities = collectManifestHostNetworkCapabilities(routing, manifests, agents);
    const workspaceLogConsumers = collectWorkspaceLogConsumers(routing, manifests, agents);
    // Validated like workspaceLogs; the holders are derived per request, so nothing is stored.
    collectRouterAccessConsumers(routing, manifests, agents, 'agentLifecycle');
    collectRouterAccessConsumers(routing, manifests, agents, 'workspaceProcesses');
    const turnCredentialConsumers = (normalizedDesired.turn?.credentialConsumers || []).flatMap((agentRef) => (
        resolvePrivateRouteMembers(resolveAgentRoute(agentRef, routing), agents)
    ));

    const routeDefaults = {};
    const policyNamespaces = [];
    for (const [routeKey, route] of Object.entries(routing.routes || {})) {
        if (!route || route.disabled) continue;
        routeDefaults[routeKey] = routeDefaultDecision(routing, agents, manifests, routeKey);
        policyNamespaces.push({
            id: `agent-root:${routeKey}`,
            kind: 'agent-root',
            routeKey,
            prefix: `/${encodeURIComponent(routeKey)}`,
        });
    }
    const manifestPolicyEntries = collectStrictManifestPolicyEntries(routing, manifests);
    for (const [index, entry] of manifestPolicyEntries.entries()) {
        if (!entry.publicProtocol) continue;
        policyNamespaces.push({
            id: `public-protocol:${entry.routeKey}:${index}`,
            kind: 'agent-port',
            routeKey: entry.routeKey,
            prefix: entry.path.endsWith('/*') ? entry.path.slice(0, -2) : entry.path,
        });
    }
    const compiledPolicy = compileHttpRoutePolicy({
        entries: [
            ...policy.httpRoutes.map((entry) => ({ ...entry, source: 'policy' })),
            ...manifestPolicyEntries,
        ],
        namespaces: policyNamespaces,
        routeDefaults,
    });
    const hosts = {};
    const surfaces = {};
    const agentMcpRoutes = {};
    const dependencyHttpRoutes = {};
    for (const [hostname, entry] of Object.entries(normalizedDesired.hosts)) {
        const selectedRoute = resolveAgentRoute(entry.agent, routing);
        const rootApplicationRouteKey = entry.rootApplication
            ? resolveRootApplicationRoute(entry.rootApplication, selectedRoute.routeKey, routing, hostname)
            : '';
        // A root application's own closure joins the owner's; a host without
        // one compiles exactly as before.
        const dependencyRouteKeys = [...new Set([
            ...compileAgentMcpRouteClosure(selectedRoute.routeKey, routing, manifests, agents),
            ...(rootApplicationRouteKey
                ? compileAgentMcpRouteClosure(rootApplicationRouteKey, routing, manifests, agents)
                : []),
        ])].sort();
        const dependencyRouteKeySet = new Set(dependencyRouteKeys);
        hosts[hostname] = {
            kind: 'agent-root',
            agent: entry.agent,
            routeKey: selectedRoute.routeKey,
            ...(entry.rootApplication ? {
                rootApplication: {
                    agent: entry.rootApplication.agent,
                    routeKey: rootApplicationRouteKey,
                    port: entry.rootApplication.port,
                },
            } : {}),
        };
        surfaces[hostname] = [...(entry.routerSurfaces || [])];
        agentMcpRoutes[hostname] = surfaces[hostname].includes('agent-mcp')
            ? dependencyRouteKeys
            : [];
        dependencyHttpRoutes[hostname] = manifestPolicyEntries
            .filter((routeEntry) => (
                routeEntry.routeKey !== selectedRoute.routeKey
                && dependencyRouteKeySet.has(routeEntry.routeKey)
            ))
            .map((routeEntry) => ({
                path: routeEntry.path,
                routeKey: routeEntry.routeKey,
            }))
            .sort((left, right) => (
                left.routeKey.localeCompare(right.routeKey)
                || left.path.localeCompare(right.path)
            ));
    }

    // Refused/blocked instances keep their logical routes; the generation
    // records their unavailable state so every transport denies them. The key
    // is present only when an instance is unavailable.
    let hardwareAvailability;
    try {
        hardwareAvailability = compileHardwareAvailability(routing);
    } catch (error) {
        throw edgeError(error.message);
    }
    return {
        desired: normalizedDesired,
        compiled: {
            hosts,
            surfaces,
            agentMcpRoutes,
            dependencyHttpRoutes,
            policy: compiledPolicy,
            security: {
                hostNetworkCapabilities,
                workspaceLogConsumers,
                turnCredentialConsumers,
            },
            publication: publicationDisposition(normalizedDesired),
            ...(hardwareAvailability ? { hardwareAvailability } : {}),
        },
    };
}

function capturedPublicRouterHosts() {
    try {
        return capturePublicRouterHosts();
    } catch (error) {
        throw edgeError(`protected public Router binding hosts are invalid: ${error?.message || error}`);
    }
}

// Physical publication inputs owned by the host-created Box. The public host
// list and outer Router port together determine the direct-binding origins, so
// both are immutable generation sources rather than values read while serving.
function captureRuntimeBindingSources() {
    const routerHostPort = selectedRouterHostPort();
    const mediaHostPort = selectedMediaHostPort();
    const routerPublicHosts = capturedPublicRouterHosts();
    return {
        routerHostPort,
        routerHostPortBytes: Buffer.from(String(routerHostPort), 'utf8'),
        mediaHostPort,
        mediaHostPortBytes: Buffer.from(String(mediaHostPort), 'utf8'),
        routerPublicHosts,
        routerPublicHostsBytes: Buffer.from(serializePublicRouterHosts(routerPublicHosts), 'utf8'),
        routerOrigins: deriveRouterOrigins(routerPublicHosts, routerHostPort),
    };
}

function collectCapturedSources(paths, verifiedPredecessor) {
    const routingBytes = readExact(paths.routingFile, { label: 'routing.json' });
    const policyBytes = readExact(paths.policyFile, { label: 'policy-state.json' });
    const desiredBytes = readExact(paths.desiredFile, { label: 'edge desired state' });
    const agentsBytes = readExact(paths.agentsFile, { label: 'agents.json' });
    const routing = parseJsonBytes(routingBytes, 'routing.json');
    const policy = parseJsonBytes(policyBytes, 'policy-state.json');
    const desired = parseJsonBytes(desiredBytes, 'edge desired state');
    const agents = parseJsonBytes(agentsBytes, 'agents.json');
    const {
        routerHostPort,
        routerHostPortBytes,
        mediaHostPort,
        mediaHostPortBytes,
        routerPublicHosts,
        routerPublicHostsBytes,
        routerOrigins,
    } = captureRuntimeBindingSources();
    const manifestBytes = {};
    const manifests = {};
    for (const [routeKey, route] of Object.entries(routing?.routes || {}).sort(([left], [right]) => left.localeCompare(right))) {
        const hostPath = String(route?.hostPath || '').trim();
        if (!hostPath) continue;
        const bytes = readExact(path.join(hostPath, 'manifest.json'), { label: `manifest(${routeKey})` });
        manifestBytes[routeKey] = bytes;
        manifests[routeKey] = parseJsonBytes(bytes, `manifest(${routeKey})`);
    }
    const parts = [
        ['routing.json', routingBytes],
        ['policy-state.json', policyBytes],
        ['edge-desired.json', desiredBytes],
        ['agents.json', agentsBytes],
        ['router-host-port', routerHostPortBytes],
        ['media-host-port', mediaHostPortBytes],
        ['router-public-hosts', routerPublicHostsBytes],
        ...Object.entries(manifestBytes).sort(([left], [right]) => left.localeCompare(right)).map(([routeKey, bytes]) => [`manifest:${routeKey}`, bytes]),
    ];
    const generation = digestParts(parts);
    const semantic = compileGeneration({ routing, policy, desired, agents, manifests }, paths.root, {
        allowHistoricalThresholds: generation === verifiedPredecessor,
    });
    return {
        generation,
        parts,
        routing,
        policy,
        desired: semantic.desired,
        agents,
        manifests,
        routerHostPort,
        mediaHostPort,
        routerPublicHosts,
        routerOrigins,
        compiled: semantic.compiled,
        bytes: {
            routingBytes,
            policyBytes,
            desiredBytes,
            agentsBytes,
            routerHostPortBytes,
            mediaHostPortBytes,
            routerPublicHostsBytes,
            manifestBytes,
        },
    };
}

function jsonSourceBytes(value) {
    return Buffer.from(JSON.stringify(value, null, 2), 'utf8');
}

function candidateSourceBytes(value, file, label) {
    if (value === undefined) return readExact(file, { label });
    return Buffer.isBuffer(value) ? Buffer.from(value) : jsonSourceBytes(value);
}

function collectCandidateSources(paths, {
    routing,
    policy,
    desired,
    agents,
    manifestBytes = {},
} = {}, verifiedPredecessor = undefined) {
    const routingBytes = candidateSourceBytes(routing, paths.routingFile, 'routing.json');
    const policyBytes = candidateSourceBytes(policy, paths.policyFile, 'policy-state.json');
    const desiredBytes = candidateSourceBytes(desired, paths.desiredFile, 'edge desired state');
    const agentsBytes = candidateSourceBytes(agents, paths.agentsFile, 'agents.json');
    const parsedRouting = parseJsonBytes(routingBytes, 'routing.json');
    const parsedPolicy = parseJsonBytes(policyBytes, 'policy-state.json');
    const parsedDesired = parseJsonBytes(desiredBytes, 'edge desired state');
    const parsedAgents = parseJsonBytes(agentsBytes, 'agents.json');
    const {
        routerHostPort,
        routerHostPortBytes,
        mediaHostPort,
        mediaHostPortBytes,
        routerPublicHosts,
        routerPublicHostsBytes,
        routerOrigins,
    } = captureRuntimeBindingSources();
    const exactManifestBytes = {};
    const manifests = {};
    for (const [routeKey, route] of Object.entries(parsedRouting?.routes || {}).sort(([left], [right]) => left.localeCompare(right))) {
        const hostPath = String(route?.hostPath || '').trim();
        if (!hostPath) continue;
        const supplied = manifestBytes[routeKey];
        const bytes = supplied === undefined
            ? readExact(path.join(hostPath, 'manifest.json'), { label: `manifest(${routeKey})` })
            : (Buffer.isBuffer(supplied) ? Buffer.from(supplied) : Buffer.from(String(supplied), 'utf8'));
        exactManifestBytes[routeKey] = bytes;
        manifests[routeKey] = parseJsonBytes(bytes, `manifest(${routeKey})`);
    }
    const parts = [
        ['routing.json', routingBytes],
        ['policy-state.json', policyBytes],
        ['edge-desired.json', desiredBytes],
        ['agents.json', agentsBytes],
        ['router-host-port', routerHostPortBytes],
        ['media-host-port', mediaHostPortBytes],
        ['router-public-hosts', routerPublicHostsBytes],
        ...Object.entries(exactManifestBytes).sort(([left], [right]) => left.localeCompare(right))
            .map(([routeKey, bytes]) => [`manifest:${routeKey}`, bytes]),
    ];
    const generation = digestParts(parts);
    const semantic = compileGeneration({
        routing: parsedRouting,
        policy: parsedPolicy,
        desired: parsedDesired,
        agents: parsedAgents,
        manifests,
    }, paths.root, { allowHistoricalThresholds: generation === verifiedPredecessor });
    return {
        generation,
        parts,
        routing: parsedRouting,
        policy: parsedPolicy,
        desired: semantic.desired,
        agents: parsedAgents,
        manifests,
        routerHostPort,
        mediaHostPort,
        routerPublicHosts,
        routerOrigins,
        compiled: semantic.compiled,
        bytes: {
            routingBytes,
            policyBytes,
            desiredBytes,
            agentsBytes,
            routerHostPortBytes,
            mediaHostPortBytes,
            routerPublicHostsBytes,
            manifestBytes: exactManifestBytes,
        },
    };
}

// The mutable sources with every manifest taken from captured bytes instead of
// the agent directories. A manifest synchronized after that capture is not read.
function collectPinnedSources(paths, generationId, verifiedPredecessor = undefined) {
    return collectCandidateSources(paths, {
        manifestBytes: loadCapturedGeneration(paths, generationId).bytes.manifestBytes,
    }, verifiedPredecessor);
}

function generationFile(paths, generation) {
    const hex = String(generation || '').replace(/^sha256:/, '');
    if (!/^[a-f0-9]{64}$/.test(hex)) throw edgeError('invalid edge generation id', 'EDGE_GENERATION_CORRUPT');
    return path.join(paths.generationsDir, `${hex}.json`);
}

function acquireApplyLock(paths, options = {}) {
    fs.mkdirSync(paths.edgeDir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const lockId = crypto.randomUUID();
        const record = {
            pid: process.pid,
            lockId,
            createdAt: new Date().toISOString(),
        };
        const tmp = writeDurableTemp(paths.applyLockFile, Buffer.from(JSON.stringify(record)), 0o600);
        let preserveCrashArtifact = false;
        let acquired = false;
        try {
            if (typeof options.testHooks?.afterApplyLockTempFsync === 'function') {
                try {
                    options.testHooks.afterApplyLockTempFsync({ paths, tmp, record: { ...record } });
                } catch (error) {
                    preserveCrashArtifact = true;
                    throw error;
                }
            }
            fs.linkSync(tmp, paths.applyLockFile);
            fsyncDirectory(paths.edgeDir);
            acquired = true;
            return () => {
                try {
                    const before = fs.lstatSync(paths.applyLockFile);
                    const current = JSON.parse(fs.readFileSync(paths.applyLockFile, 'utf8'));
                    const after = fs.lstatSync(paths.applyLockFile);
                    if (current?.lockId !== lockId || before.dev !== after.dev || before.ino !== after.ino) return;
                    fs.unlinkSync(paths.applyLockFile);
                    fsyncDirectory(paths.edgeDir);
                } catch (_) {}
            };
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
            let stale = false;
            try {
                const before = fs.lstatSync(paths.applyLockFile);
                const document = JSON.parse(fs.readFileSync(paths.applyLockFile, 'utf8'));
                const pid = Number(document?.pid || 0);
                const existingLockId = String(document?.lockId || '');
                const createdAt = String(document?.createdAt || '');
                if (!Number.isSafeInteger(pid) || pid < 1
                    || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(existingLockId)
                    || !createdAt || !Number.isFinite(Date.parse(createdAt))) {
                    throw new Error('invalid lock owner');
                }
                try {
                    process.kill(pid, 0);
                } catch (probeError) {
                    if (probeError?.code === 'ESRCH') stale = true;
                    else throw probeError;
                }
                if (stale) {
                    const after = fs.lstatSync(paths.applyLockFile);
                    if (before.dev !== after.dev || before.ino !== after.ino) stale = false;
                }
            } catch (_) {
                // An unreadable/invalid lock cannot be proven stale. Preserve it
                // and require operator inspection instead of racing another apply.
                stale = false;
            }
            if (stale && attempt === 0) {
                try {
                    fs.unlinkSync(paths.applyLockFile);
                    fsyncDirectory(paths.edgeDir);
                    continue;
                } catch (_) {}
            }
            throw edgeError('edge generation apply is already in progress', 'EDGE_GENERATION_BUSY');
        } finally {
            if (!preserveCrashArtifact) {
                try { removeDurableTemp(tmp); } catch (cleanupError) {
                    // An already-acquired lock remains authoritative even if a
                    // harmless unique temp artifact cannot be removed.
                    if (!acquired) throw cleanupError;
                }
            }
        }
    }
    throw edgeError('edge generation apply is already in progress', 'EDGE_GENERATION_BUSY');
}

function hasApplyLockCapability(paths, capability) {
    return Boolean(capability)
        && APPLY_LOCK_CAPABILITIES.get(capability) === paths.applyLockFile;
}

function acquireApplyLockCapability(paths, options = {}) {
    if (hasApplyLockCapability(paths, options.applyLockCapability)) {
        return {
            capability: options.applyLockCapability,
            release: () => {},
        };
    }
    const releaseLock = acquireApplyLock(paths, options);
    const capability = Object.freeze({});
    APPLY_LOCK_CAPABILITIES.set(capability, paths.applyLockFile);
    return {
        capability,
        release() {
            APPLY_LOCK_CAPABILITIES.delete(capability);
            releaseLock();
        },
    };
}

/**
 * Hold the edge apply lock across one complete candidate mutation and apply.
 * The opaque capability is process-local and path-bound; callers cannot turn
 * a boolean option into a lock bypass.
 */
export function withEdgeGenerationApplyLock(callback, options = {}) {
    if (typeof callback !== 'function') {
        throw edgeError('edge generation mutation requires a callback', 'EDGE_GENERATION_INVALID');
    }
    const paths = resolveEdgeGenerationPaths(options);
    const { capability, release } = acquireApplyLockCapability(paths, options);
    let result;
    try {
        assertPreparationLeaseForApply(paths, options.preparationLease);
        result = callback(capability);
    } catch (error) {
        release();
        throw error;
    }
    if (result && typeof result.then === 'function') {
        return Promise.resolve(result).finally(() => {
            release();
        });
    }
    release();
    return result;
}

function readSelector(paths, onMissing) {
    let bytes;
    try {
        bytes = fs.readFileSync(paths.activeSelectorFile, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') onMissing?.();
        return null;
    }
    try {
        return parseSealedEdgeSelector(bytes);
    } catch (_) {
        return null;
    }
}

function loadGenerationById(paths, generationId) {
    let document;
    try {
        document = JSON.parse(fs.readFileSync(generationFile(paths, generationId), 'utf8'));
    } catch (error) {
        throw edgeError(`previous edge routing generation is corrupt: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
    return reconstructGeneration(document, {
        generation: generationId,
        publicationState: 'error',
    });
}

/**
 * Read-only: one generation of this workspace by id, selected or not. It exists
 * for the hardware-availability evidence probe, which evaluates the resolver
 * lock-free against the generation the selector names; only tests import it.
 */
export function loadEdgeRoutingGenerationForEvidence(generationId, options = {}) {
    const id = String(generationId || '');
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) {
        throw edgeError('edge routing generation evidence requires one exact generation id', 'EDGE_GENERATION_INVALID');
    }
    return loadGenerationById(resolveEdgeGenerationPaths(options), id);
}

function selectedPreviousGeneration(paths, selector) {
    const generationId = selector?.state === 'active'
        ? selector.generation
        : selector?.previousGeneration;
    if (!generationId) return null;
    return loadGenerationById(paths, generationId);
}

function mediaAddressConfiguration(generation) {
    const media = generation?.desired?.media;
    return media
        ? Object.freeze({
            publicIPv4: media.publicIPv4,
            addressMode: media.addressMode,
        })
        : null;
}

function exactCapabilityOwner(generation, label) {
    const owners = generation?.compiled?.security?.hostNetworkCapabilities || [];
    if (owners.length !== 1) {
        throw edgeError(
            `${label} media configuration requires exactly one current host-network capability owner; found ${owners.length}`,
            'EDGE_MEDIA_OWNER_INVALID',
        );
    }
    return owners[0];
}

function sameCapabilityOwner(left, right) {
    return ['agentId', 'instanceId', 'enableGeneration', 'routeKey', 'containerName']
        .every((field) => left?.[field] === right?.[field]);
}

function mediaRestartOwner(previous, next) {
    if (!previous) return null;
    const before = mediaAddressConfiguration(previous);
    const after = mediaAddressConfiguration(next);
    if (stableStringify(before) === stableStringify(after)) return null;
    const owner = exactCapabilityOwner(next, 'selected');
    if (before) {
        const previousOwner = exactCapabilityOwner(previous, 'previous selected');
        if (!sameCapabilityOwner(previousOwner, owner)) {
            throw edgeError(
                'media address and host-network capability ownership cannot change in one coordinated apply',
                'EDGE_MEDIA_OWNER_INVALID',
            );
        }
    } else if (!(previous.compiled?.security?.hostNetworkCapabilities || [])
        .some((candidate) => sameCapabilityOwner(candidate, owner))) {
        // The first configuration for a newly selected capability owner is
        // consumed by its normal launch. There is no previously effective
        // owner to drain or restart.
        return null;
    }
    return owner;
}

function affectedSelectorIds(generation, owner) {
    const selectors = new Set([
        `runtime:${owner.containerName}`,
        `capability:${owner.agentId}:${owner.instanceId}:${owner.enableGeneration}`,
        `media:${owner.agentId}`,
        `agent-root:${owner.routeKey}`,
    ]);
    for (const [hostname, record] of Object.entries(generation.compiled.hosts || {})) {
        if (record?.routeKey === owner.routeKey) {
            selectors.add(`host:${hostname}`);
        }
    }
    return Object.freeze([...selectors].sort());
}

function selectorMatchesInactiveApply(paths, expected) {
    const current = readSelector(paths);
    return current?.state === 'inactive'
        && current.activationId === expected.activationId
        && current.previousGeneration === expected.previousGeneration
        && current.selectorDigest === expected.selectorDigest;
}

function selectInactiveCandidate(paths, expected, generationId, reason) {
    if (!selectorMatchesInactiveApply(paths, expected)) {
        throw edgeError('edge selector changed before inactive candidate selection', 'EDGE_GENERATION_RACE');
    }
    const selector = sealSelector({
        schemaVersion: EDGE_GENERATION_SCHEMA_VERSION,
        state: 'inactive',
        generation: generationId,
        previousGeneration: expected.previousGeneration || '',
        reason: String(reason || 'candidate-selected-inactive'),
        activationId: crypto.randomUUID(),
        changedAt: new Date().toISOString(),
    });
    writeOwnedEdgeSelector(paths, selector);
    return deepFreeze(selector);
}

function createPreparedHostModeCapability(paths, selector, generation, owner, preparationLease = null) {
    const token = Object.freeze({});
    PREPARED_HOST_MODE_CAPABILITIES.set(token, Object.freeze({
        paths,
        selector,
        generation: generation.generation,
        owner: Object.freeze({ ...owner }),
        preparationLease,
    }));
    return token;
}

export function prepareHostModeCapabilityForInactiveGeneration(owner, options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const preparationLease = options.preparationLease
        ? assertPreparationLeaseForApply(paths, options.preparationLease)
        : null;
    if (preparationLease) assertPreparedSelectorStillSelected(paths, preparationLease);
    const selector = readSelector(paths);
    const generationId = ACTIVE_BOUND_LEASE_MODES.has(preparationLease?.mode)
        ? preparationLease.preparedGeneration
        : selector?.generation;
    if (!generationId
        || (!preparationLease && selector?.state !== 'inactive')) {
        throw edgeError('host network launch requires one selected prepared configuration generation', 'HOST_MODE_CAPABILITY_DENIED');
    }
    const generation = loadGenerationById(paths, generationId);
    const exact = (generation.compiled?.security?.hostNetworkCapabilities || []).find((entry) => (
        entry.agentId === String(owner?.agentId || '')
        && entry.instanceId === String(owner?.instanceId || '')
        && entry.enableGeneration === String(owner?.enableGeneration || '')
        && entry.routeKey === String(owner?.routeKey || '')
        && entry.containerName === String(owner?.containerName || '')
    ));
    if (!exact) {
        throw edgeError('inactive generation does not grant this exact host-network runtime owner', 'HOST_MODE_CAPABILITY_DENIED');
    }
    return createPreparedHostModeCapability(paths, selector, generation, exact, preparationLease);
}

function writeOwnedEdgeSelector(paths, selector, options = {}) {
    const before = readSelector(paths);
    atomicWrite(paths.activeSelectorFile, Buffer.from(JSON.stringify(selector, null, 2)), {
        mode: 0o600,
        afterRename: options.testHooks?.afterSelectorRename
            ? () => options.testHooks.afterSelectorRename({ paths, selector, before }) : undefined,
    });
    recordOwnedEdgeSelection({ selectorFile: paths.activeSelectorFile, before, after: selector });
}

function exactSelector(left, right) {
    return Boolean(left && right && left.state === right.state
        && left.generation === right.generation && left.activationId === right.activationId
        && left.selectorDigest === right.selectorDigest);
}

// The rename may have succeeded even when its durability or observer failed.
// Keep the conservative policy for both committed and unknown outcomes.
function selectorWriteFailure(paths, intended, previous, cause) {
    const actual = readSelector(paths);
    if (exactSelector(actual, previous)) return cause;
    const committed = exactSelector(actual, intended);
    const error = edgeError(
        committed ? 'edge selector was published but its settlement requires recovery'
            : 'edge selector publication is indeterminate and requires recovery',
        committed ? 'EDGE_SELECTOR_COMMITTED_RECOVERY_REQUIRED' : 'EDGE_SELECTOR_INDETERMINATE',
    );
    error.cause = cause;
    if (committed) error.edgeSelectorCommitted = true;
    else error.edgeSelectorIndeterminate = true;
    return error;
}

function sealSelector(selector) {
    return {
        ...selector,
        selectorDigest: sourceDigest(Buffer.from(stableStringify(selector))),
    };
}

export function inactivateEdgeRoutingGeneration(reason = 'candidate-change', options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const { release } = acquireApplyLockCapability(paths, options);
    try {
        // A caller-supplied predicate, evaluated under this same lock, may
        // decline the inactivation (a primary whose canary serves everyone).
        if (typeof options.abortIf === 'function' && options.abortIf() === true) return null;
        const previous = readSelector(paths);
        // An exact-selector inactivation withdraws only the named active
        // activation. Any other selector already reflects a newer decision
        // (or already fails closed) and is left untouched.
        if (options.expectedActiveSelector !== undefined) {
            const expected = options.expectedActiveSelector;
            if (previous?.state !== 'active'
                || previous.generation !== expected?.generation
                || previous.activationId !== expected?.activationId) {
                return null;
            }
        }
        const selector = sealSelector({
            schemaVersion: EDGE_GENERATION_SCHEMA_VERSION,
            state: 'inactive',
            ...(options.preserveSelectedGeneration === true
                && previous?.state === 'inactive'
                && previous.generation
                ? { generation: previous.generation }
                : {}),
            previousGeneration: previous?.state === 'active' ? previous.generation : previous?.previousGeneration || '',
            reason: String(reason || 'candidate-change'),
            activationId: crypto.randomUUID(),
            changedAt: new Date().toISOString(),
        });
        writeOwnedEdgeSelector(paths, selector);
        return deepFreeze(selector);
    } finally {
        release();
    }
}

/**
 * `stop`'s inactivation. A killed start's graph preparation can be retired
 * only while its exact inactive selector is still selected; when stop could
 * not retire it itself (for example while a live Watchdog held the workspace
 * lease), that selector is the next start's only proof. Routing is already
 * fail-closed under it and every apply is denied while the lease exists, so
 * it is kept instead of replaced. Any other selector is inactivated as usual.
 */
export function inactivateEdgeRoutingGenerationForStop(reason, options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const { capability, release } = acquireApplyLockCapability(paths, options);
    try {
        let lease = null;
        try { lease = readPreparationLease(paths); } catch (_) {}
        if (lease && lease.pid !== process.pid
            && lease.mode === 'replacement' && lease.reason === 'workspace-graph-enable-prelaunch'
            && preparationOwnerStopped(lease.pid)) {
            try {
                assertPreparedSelectorStillSelected(paths, lease);
                return deepFreeze({ preserved: true, pid: lease.pid, selector: readSelector(paths) });
            } catch (_) {
                // No longer the exact prepared selector: nothing to preserve.
            }
        }
        return deepFreeze({
            preserved: false,
            selector: inactivateEdgeRoutingGeneration(reason, { ...options, applyLockCapability: capability }),
        });
    } finally {
        release();
    }
}

function sourceDigests(captured) {
    return {
        routing: sourceDigest(captured.bytes.routingBytes),
        policy: sourceDigest(captured.bytes.policyBytes),
        desired: sourceDigest(captured.bytes.desiredBytes),
        agents: sourceDigest(captured.bytes.agentsBytes),
        routerHostPort: sourceDigest(captured.bytes.routerHostPortBytes),
        mediaHostPort: sourceDigest(captured.bytes.mediaHostPortBytes),
        routerPublicHosts: sourceDigest(captured.bytes.routerPublicHostsBytes),
        manifests: Object.fromEntries(
            Object.entries(captured.bytes.manifestBytes).sort(([left], [right]) => left.localeCompare(right))
                .map(([key, bytes]) => [key, sourceDigest(bytes)]),
        ),
    };
}

function lifecycleRoutingProjection(routing) {
    const projected = structuredClone(routing);
    for (const route of Object.values(projected?.routes || {})) {
        if (!isPlainObject(route)) continue;
        delete route.hostPort;
        // Like a runtime target, availability is runtime state of a staged
        // identity, not part of its lifecycle binding.
        delete route.hardwareAvailability;
    }
    return projected;
}

function lifecycleAgentProjection(agents) {
    return Object.fromEntries(Object.entries(agents || {})
        .filter(([, record]) => isPlainObject(record) && record.type === 'agent')
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([containerName, record]) => [containerName, {
            type: 'agent',
            repoName: String(record.repoName || ''),
            agentName: String(record.agentName || ''),
            alias: String(record.alias || ''),
            instanceId: String(record.instanceId || ''),
            enableGeneration: String(record.enableGeneration || ''),
            authMode: String(record.auth?.mode || ''),
            profile: String(record.profile || ''),
            runMode: String(record.runMode || ''),
            projectPath: String(record.projectPath || ''),
            develRepo: String(record.develRepo || ''),
        }]));
}

function lifecycleBindingDigest(captured) {
    const digests = captured?.sourceDigests || sourceDigests(captured);
    return sourceDigest(Buffer.from(stableStringify({
        routing: lifecycleRoutingProjection(captured.routing),
        agents: lifecycleAgentProjection(captured.agents),
        policy: digests.policy,
        desired: digests.desired,
        routerHostPort: digests.routerHostPort,
        mediaHostPort: digests.mediaHostPort,
        routerPublicHosts: digests.routerPublicHosts,
        manifests: digests.manifests,
    })));
}

function lifecycleBindingChangeLabels(prepared, captured) {
    const labels = [];
    const preparedRouting = lifecycleRoutingProjection(prepared.routing);
    const capturedRouting = lifecycleRoutingProjection(captured.routing);
    if (stableStringify(preparedRouting) !== stableStringify(capturedRouting)) {
        labels.push('routing');
    }

    const preparedAgents = lifecycleAgentProjection(prepared.agents);
    const capturedAgents = lifecycleAgentProjection(captured.agents);
    const agentNames = new Set([
        ...Object.keys(preparedAgents),
        ...Object.keys(capturedAgents),
    ]);
    for (const containerName of Array.from(agentNames).sort()) {
        const before = preparedAgents[containerName];
        const after = capturedAgents[containerName];
        if (!before || !after) {
            labels.push(`agents[${containerName}]`);
            continue;
        }
        for (const field of Object.keys(before)) {
            if (before[field] !== after[field]) {
                labels.push(`agents[${containerName}].${field}`);
            }
        }
    }

    const capturedDigests = sourceDigests(captured);
    for (const source of ['policy', 'desired', 'routerHostPort', 'mediaHostPort', 'routerPublicHosts']) {
        if (prepared.sourceDigests?.[source] !== capturedDigests[source]) {
            labels.push(source);
        }
    }
    const manifestKeys = new Set([
        ...Object.keys(prepared.sourceDigests?.manifests || {}),
        ...Object.keys(capturedDigests.manifests || {}),
    ]);
    for (const routeKey of Array.from(manifestKeys).sort()) {
        if (prepared.sourceDigests?.manifests?.[routeKey] !== capturedDigests.manifests?.[routeKey]) {
            labels.push(`manifests[${routeKey}]`);
        }
    }
    return labels;
}

function readPreparationLease(paths) {
    let before;
    try {
        before = fs.lstatSync(paths.preparationLeaseFile);
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw edgeError(`edge preparation lease is unavailable: ${error?.message || error}`, 'EDGE_PREPARATION_CORRUPT');
    }
    if (!before.isFile() || before.isSymbolicLink() || before.size > 16 * 1024) {
        throw edgeError('edge preparation lease is not one exact bounded regular file', 'EDGE_PREPARATION_CORRUPT');
    }
    try {
        const lease = JSON.parse(fs.readFileSync(paths.preparationLeaseFile, 'utf8'));
        const after = fs.lstatSync(paths.preparationLeaseFile);
        const keys = Object.keys(lease || {}).sort();
        const expectedKeys = [
            'createdAt',
            'lifecycleBindingDigest',
            'mode',
            'pid',
            'predecessorGeneration',
            'preparedGeneration',
            'reason',
            'schemaVersion',
            'selectorActivationId',
            'selectorDigest',
            'transactionId',
            ...(Object.hasOwn(lease || {}, 'pinnedManifests') ? ['pinnedManifests'] : []),
        ].sort();
        if (before.dev !== after.dev || before.ino !== after.ino
            || !isPlainObject(lease)
            || stableStringify(keys) !== stableStringify(expectedKeys)
            || lease.schemaVersion !== EDGE_PREPARATION_LEASE_SCHEMA_VERSION
            || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(lease.transactionId || ''))
            || !/^sha256:[a-f0-9]{64}$/.test(String(lease.preparedGeneration || ''))
            || !/^sha256:[a-f0-9]{64}$/.test(String(lease.lifecycleBindingDigest || ''))
            || !PREPARATION_LEASE_MODES.includes(String(lease.mode || ''))
            || (ACTIVE_BOUND_LEASE_MODES.has(lease.mode) && !/^sha256:[a-f0-9]{64}$/.test(String(lease.predecessorGeneration || '')))
            || (lease.mode === 'replacement' && String(lease.predecessorGeneration || '') !== '')
            || (lease.pinnedManifests !== undefined
                && (lease.pinnedManifests !== true || !ACTIVE_BOUND_LEASE_MODES.has(lease.mode)))
            || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(lease.selectorActivationId || ''))
            || !/^sha256:[a-f0-9]{64}$/.test(String(lease.selectorDigest || ''))
            || !Number.isSafeInteger(lease.pid) || lease.pid < 1
            || !String(lease.reason || '')
            || !Number.isFinite(Date.parse(String(lease.createdAt || '')))) {
            throw new Error('invalid preparation lease');
        }
        return deepFreeze({ ...lease });
    } catch (error) {
        if (error?.code === 'EDGE_PREPARATION_CORRUPT') throw error;
        throw edgeError('edge preparation lease is corrupt; explicit operator repair is required', 'EDGE_PREPARATION_CORRUPT');
    }
}

function normalizePreparationLease(value) {
    if (!isPlainObject(value)) return null;
    const transactionId = String(value.transactionId || '');
    const preparedGeneration = String(value.preparedGeneration || '');
    const binding = String(value.lifecycleBindingDigest || '');
    const selectorActivationId = String(value.selectorActivationId || '');
    const selectorDigest = String(value.selectorDigest || '');
    const mode = String(value.mode || '');
    const predecessorGeneration = String(value.predecessorGeneration || '');
    if (!transactionId || !preparedGeneration || !binding || !selectorActivationId || !selectorDigest
        || !PREPARATION_LEASE_MODES.includes(mode)
        || (ACTIVE_BOUND_LEASE_MODES.has(mode) && !predecessorGeneration)
        || (mode === 'replacement' && predecessorGeneration)) return null;
    return {
        transactionId,
        preparedGeneration,
        lifecycleBindingDigest: binding,
        selectorActivationId,
        selectorDigest,
        mode,
        predecessorGeneration,
    };
}

// `pinnedManifests` marks a targeted publication: its candidate carries the
// manifests its holder loaded, and peers keep those of the active predecessor,
// so its commit never reads the agent directories.
function createPreparationLease(paths, captured, reason, { mode = 'replacement', selector: suppliedSelector, pinnedManifests = false } = {}) {
    if (readPreparationLease(paths)) {
        throw edgeError('another edge lifecycle preparation is already outstanding', 'EDGE_PREPARATION_BUSY');
    }
    const selector = suppliedSelector || readSelector(paths);
    const validSelector = ACTIVE_BOUND_LEASE_MODES.has(mode)
        ? selector?.state === 'active' && Boolean(selector.generation)
        : selector?.state === 'inactive' && selector.generation === captured.generation;
    if (!validSelector || !selector.activationId || !selector.selectorDigest) {
        throw edgeError(
            ACTIVE_BOUND_LEASE_MODES.has(mode)
                ? `${mode} edge preparation requires the exact predecessor generation to remain active`
                : 'edge preparation requires the exact captured generation to remain selected and inactive',
            'EDGE_PREPARATION_RACE',
        );
    }
    const document = {
        schemaVersion: EDGE_PREPARATION_LEASE_SCHEMA_VERSION,
        transactionId: crypto.randomUUID(),
        preparedGeneration: captured.generation,
        lifecycleBindingDigest: lifecycleBindingDigest(captured),
        mode,
        predecessorGeneration: ACTIVE_BOUND_LEASE_MODES.has(mode) ? selector.generation : '',
        selectorActivationId: selector.activationId,
        selectorDigest: selector.selectorDigest,
        reason: String(reason || 'edge-generation-prepare-inactive'),
        pid: process.pid,
        createdAt: new Date().toISOString(),
        ...(pinnedManifests ? { pinnedManifests: true } : {}),
    };
    installImmutableDurable(paths.preparationLeaseFile, Buffer.from(JSON.stringify(document, null, 2)), 0o600, {
        conflictMessage: 'another edge lifecycle preparation appeared concurrently',
        conflictCode: 'EDGE_PREPARATION_BUSY',
    });
    return deepFreeze({
        transactionId: document.transactionId,
        preparedGeneration: document.preparedGeneration,
        lifecycleBindingDigest: document.lifecycleBindingDigest,
        selectorActivationId: document.selectorActivationId,
        selectorDigest: document.selectorDigest,
        mode: document.mode,
        predecessorGeneration: document.predecessorGeneration,
    });
}

function assertPreparationLeaseForApply(paths, provided, { preparing = false } = {}) {
    const current = readPreparationLease(paths);
    if (preparing) {
        if (current) throw edgeError('another edge lifecycle preparation is already outstanding', 'EDGE_PREPARATION_BUSY');
        return null;
    }
    const normalized = normalizePreparationLease(provided);
    if (!current && !normalized) return null;
    if (!current) {
        throw edgeError('edge lifecycle preparation lease is stale or already committed', 'EDGE_PREPARATION_STALE');
    }
    if (!normalized
        || current.transactionId !== normalized.transactionId
        || current.preparedGeneration !== normalized.preparedGeneration
        || current.lifecycleBindingDigest !== normalized.lifecycleBindingDigest
        || current.selectorActivationId !== normalized.selectorActivationId
        || current.selectorDigest !== normalized.selectorDigest
        || current.mode !== normalized.mode
        || current.predecessorGeneration !== normalized.predecessorGeneration) {
        throw edgeError('edge lifecycle preparation is outstanding; unrelated apply is denied', 'EDGE_PREPARATION_BUSY');
    }
    return current;
}

function assertPreparedSelectorStillSelected(paths, lease) {
    if (!lease) return;
    const selector = readSelector(paths);
    const expectedGeneration = ACTIVE_BOUND_LEASE_MODES.has(lease.mode)
        ? lease.predecessorGeneration
        : lease.preparedGeneration;
    const expectedState = ACTIVE_BOUND_LEASE_MODES.has(lease.mode) ? 'active' : 'inactive';
    if (selector?.state !== expectedState
        || selector.generation !== expectedGeneration
        || selector.activationId !== lease.selectorActivationId
        || selector.selectorDigest !== lease.selectorDigest) {
        throw edgeError(
            `edge lifecycle preparation no longer owns the exact ${expectedState} selector; restart preparation`,
            'EDGE_PREPARATION_STALE',
        );
    }
}

function removePreparationLease(paths, expected) {
    const current = readPreparationLease(paths);
    if (!current || current.transactionId !== expected?.transactionId) {
        throw edgeError('edge lifecycle preparation lease changed before commit', 'EDGE_PREPARATION_RACE');
    }
    fs.unlinkSync(paths.preparationLeaseFile);
    fsyncDirectory(paths.edgeDir);
}

// ESRCH is the only proof that a preparation owner stopped. EPERM or success
// leaves the owner live, including when an unrelated process reused its PID.
function preparationOwnerStopped(pid) {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return error?.code === 'ESRCH';
    }
}

/** Retire a failed inactive preparation while a serialized reinstall owns the workspace. */
export function retireAbandonedAgentPreparation(containerName, options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    assertWorkspaceMutationLease(options.workspaceMutationLease, {
        runningDir: path.join(paths.root, '.ploinky', 'running'),
    });
    assertNetworkLifecycleCapability(options.networkLifecycleCapability, {
        lockPath: path.join(paths.root, '.ploinky', 'run', 'network.lock'),
    });
    const { release } = acquireApplyLockCapability(paths, options);
    try {
        const lease = readPreparationLease(paths);
        if (!lease) return { retired: false };
        if (lease.mode !== 'replacement') {
            throw edgeError('reinstall cannot retire an additive routing preparation', 'EDGE_PREPARATION_BUSY');
        }
        assertPreparedSelectorStillSelected(paths, lease);
        if (lease.pid !== process.pid && !preparationOwnerStopped(lease.pid)) {
            throw edgeError(`routing preparation is still owned by pid ${lease.pid}`, 'EDGE_PREPARATION_BUSY');
        }
        const prepared = loadCapturedGeneration(paths, lease.preparedGeneration).generation;
        if (lifecycleBindingDigest(prepared) !== lease.lifecycleBindingDigest) {
            throw edgeError('routing preparation lifecycle binding changed', 'EDGE_PREPARATION_CORRUPT');
        }
        const agents = JSON.parse(fs.readFileSync(paths.agentsFile, 'utf8'));
        const expected = prepared.agents?.[containerName];
        const current = agents?.[containerName];
        const identityFields = ['type', 'repoName', 'agentName', 'instanceId', 'enableGeneration'];
        if (expected?.type !== 'agent' || !expected.instanceId || !expected.enableGeneration
            || identityFields.some(field => current?.[field] !== expected[field])) {
            throw edgeError('routing preparation does not match the enabled reinstall target', 'EDGE_PREPARATION_SOURCE_CHANGED');
        }
        const targetRotation = lease.reason.startsWith('runtime-identity-rotation:')
            && lease.reason.endsWith(`:${containerName}`);
        // A workspace-start preparation covers the whole graph. Only retire it
        // when every enabled identity still matches its captured graph; corrected
        // installation files and runtime-only fields may legitimately differ.
        const graphStart = lease.reason === 'workspace-graph-enable-prelaunch'
            && stableStringify(lifecycleAgentProjection(agents)) === stableStringify(lifecycleAgentProjection(prepared.agents));
        if (!targetRotation && !graphStart) {
            throw edgeError('routing preparation belongs to another lifecycle operation', 'EDGE_PREPARATION_BUSY');
        }
        assertPreparationLeaseForApply(paths, lease);
        assertPreparedSelectorStillSelected(paths, lease);
        removePreparationLease(paths, lease);
        return { retired: true, transactionId: lease.transactionId };
    } finally {
        release();
    }
}

/**
 * Retire an additive or withdrawn preparation whose owner process stopped.
 * Such a lease keeps its active predecessor selected and grants nothing until
 * its commit, so removing it changes no authorization: a withdrawn route stays
 * drained. A live owner, or a lease of another mode, is refused.
 */
export function retireAbandonedActiveBoundPreparation(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const { release } = acquireApplyLockCapability(paths, options);
    try {
        const lease = readPreparationLease(paths);
        if (!lease) return { retired: false };
        if (!ACTIVE_BOUND_LEASE_MODES.has(lease.mode)) {
            throw edgeError(
                `edge lifecycle preparation ${JSON.stringify(lease.reason)} is a ${lease.mode} preparation; retire it through the host stop and start`,
                'EDGE_PREPARATION_BUSY',
            );
        }
        if (lease.pid === process.pid || !preparationOwnerStopped(lease.pid)) {
            throw edgeError(
                `edge lifecycle preparation ${JSON.stringify(lease.reason)} is still owned by pid ${lease.pid}; wait for that operation to finish`,
                'EDGE_PREPARATION_BUSY',
            );
        }
        // An owner that stopped inside its coordinated apply may have left its
        // withdrawn candidate in the mutable sources.
        if (lease.mode === 'withdrawn') restoreWithdrawnPredecessorSources(paths, lease);
        removePreparationLease(paths, lease);
        return { retired: true, mode: lease.mode, transactionId: lease.transactionId, pid: lease.pid };
    } finally {
        release();
    }
}

/**
 * Retire the graph preparation of a workspace start whose process stopped
 * before committing or aborting it. Start and restart call this before their
 * first selector rewrite: only the exact inactive selector captured in the
 * lease still binds it. Anything that cannot be proven abandoned is refused
 * with the host recovery, which retires the lease while the Box is stopped.
 */
export function retireAbandonedWorkspaceStartPreparation(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    assertWorkspaceMutationLease(options.workspaceMutationLease, {
        runningDir: path.join(paths.root, '.ploinky', 'running'),
    });
    assertNetworkLifecycleCapability(options.networkLifecycleCapability, {
        lockPath: path.join(paths.root, '.ploinky', 'run', 'network.lock'),
    });
    const { release } = acquireApplyLockCapability(paths, options);
    try {
        const lease = readPreparationLease(paths);
        if (!lease) return { retired: false };
        const owner = `edge lifecycle preparation ${JSON.stringify(lease.reason)} (pid ${lease.pid})`;
        const hostRecovery = 'stop the exact Box from its host workspace with `ploinky stop`, '
            + 'then run `ploinky start`, which retires the preparation while the Box is stopped';
        const refuse = (why) => edgeError(
            `${owner} cannot be retired automatically: ${why}; ${hostRecovery}`,
            'EDGE_PREPARATION_BUSY',
        );
        if (lease.pid === process.pid) throw refuse('it is owned by this process');
        if (!preparationOwnerStopped(lease.pid)) {
            throw edgeError(
                `${owner} is still owned by a running process; wait for that operation to finish, or ${hostRecovery}`,
                'EDGE_PREPARATION_BUSY',
            );
        }
        if (lease.mode !== 'replacement' || lease.reason !== 'workspace-graph-enable-prelaunch') {
            throw refuse('it belongs to another lifecycle operation');
        }
        try {
            assertPreparedSelectorStillSelected(paths, lease);
        } catch (_) {
            throw refuse('its exact inactive selector was replaced');
        }
        let prepared;
        try {
            prepared = loadCapturedGeneration(paths, lease.preparedGeneration).generation;
        } catch (_) {
            throw refuse('its captured generation cannot be loaded');
        }
        if (lifecycleBindingDigest(prepared) !== lease.lifecycleBindingDigest) {
            throw refuse('its captured generation no longer matches its lifecycle binding');
        }
        let agents;
        try {
            agents = JSON.parse(fs.readFileSync(paths.agentsFile, 'utf8'));
        } catch (_) {
            throw refuse('the agent registry cannot be read');
        }
        if (stableStringify(lifecycleAgentProjection(agents))
            !== stableStringify(lifecycleAgentProjection(prepared.agents))) {
            throw refuse('enabled agent identities changed after it was captured');
        }
        assertPreparationLeaseForApply(paths, lease);
        assertPreparedSelectorStillSelected(paths, lease);
        removePreparationLease(paths, lease);
        return { retired: true, transactionId: lease.transactionId, pid: lease.pid };
    } finally {
        release();
    }
}

function buildGenerationDocument(captured) {
    return {
        schemaVersion: EDGE_GENERATION_SCHEMA_VERSION,
        generation: captured.generation,
        sourceDigests: sourceDigests(captured),
        sources: {
            routing: captured.bytes.routingBytes.toString('base64'),
            policy: captured.bytes.policyBytes.toString('base64'),
            desired: captured.bytes.desiredBytes.toString('base64'),
            agents: captured.bytes.agentsBytes.toString('base64'),
            routerHostPort: captured.bytes.routerHostPortBytes.toString('base64'),
            mediaHostPort: captured.bytes.mediaHostPortBytes.toString('base64'),
            routerPublicHosts: captured.bytes.routerPublicHostsBytes.toString('base64'),
            manifests: Object.fromEntries(
                Object.entries(captured.bytes.manifestBytes).sort(([left], [right]) => left.localeCompare(right))
                    .map(([key, bytes]) => [key, bytes.toString('base64')]),
            ),
        },
        compiledDigest: compiledDigest(captured.compiled),
        compiled: captured.compiled,
    };
}

function persistCapturedGeneration(paths, captured, options = {}) {
    const persisted = buildGenerationDocument(captured);
    const file = generationFile(paths, captured.generation);
    fs.mkdirSync(paths.generationsDir, { recursive: true });
    const output = Buffer.from(JSON.stringify(persisted, null, 2));
    installImmutableDurable(file, output, 0o600, {
        conflictMessage: 'immutable edge generation file already exists with different bytes',
        conflictCode: 'EDGE_GENERATION_CORRUPT',
        afterTempFsync: typeof options.testHooks?.afterGenerationTempFsync === 'function'
            ? ({ file: immutableFile, tmp }) => options.testHooks.afterGenerationTempFsync({
                paths,
                captured,
                file: immutableFile,
                tmp,
            })
            : null,
    });
    return file;
}

function capturedGenerationSnapshot(captured, publicationState) {
    return deepFreeze({
        schemaVersion: EDGE_GENERATION_SCHEMA_VERSION,
        generation: captured.generation,
        publicationState,
        sourceDigests: sourceDigests(captured),
        routing: captured.routing,
        policy: captured.policy,
        desired: captured.desired,
        agents: captured.agents,
        manifests: captured.manifests,
        routerHostPort: captured.routerHostPort,
        mediaHostPort: captured.mediaHostPort,
        routerPublicHosts: captured.routerPublicHosts,
        routerOrigins: captured.routerOrigins,
        compiled: captured.compiled,
    });
}

function decodeGenerationSources(document) {
    assertObject(document, 'generation document');
    assertOnlyKeys(document, new Set([
        'schemaVersion',
        'generation',
        'sourceDigests',
        'sources',
        'compiledDigest',
        'compiled',
    ]), 'generation document');
    const sources = assertObject(document.sources, 'generation sources');
    assertOnlyKeys(sources, new Set([
        'routing',
        'policy',
        'desired',
        'agents',
        'routerHostPort',
        'mediaHostPort',
        'routerPublicHosts',
        'manifests',
    ]), 'generation sources');
    // Every generation binds its physical publication inputs. A document
    // without one of them is unsupported, never completed from the environment.
    for (const source of ['routerHostPort', 'mediaHostPort', 'routerPublicHosts']) {
        if (sources[source] === undefined) {
            throw edgeError(`generation is missing its required ${source} source`, 'EDGE_GENERATION_CORRUPT');
        }
    }
    const manifestSources = assertObject(sources.manifests, 'generation manifest sources');
    const manifestBytes = Object.fromEntries(Object.entries(manifestSources).sort(([left], [right]) => left.localeCompare(right)).map(([routeKey, value]) => {
        if (!routeKey || RESERVED_OBJECT_KEYS.has(routeKey)) throw edgeError('generation manifest source key is invalid', 'EDGE_GENERATION_CORRUPT');
        return [routeKey, decodeCanonicalBase64(value, `generation manifest source '${routeKey}'`)];
    }));
    return {
        routingBytes: decodeCanonicalBase64(sources.routing, 'generation routing source'),
        policyBytes: decodeCanonicalBase64(sources.policy, 'generation policy source'),
        desiredBytes: decodeCanonicalBase64(sources.desired, 'generation desired source'),
        agentsBytes: decodeCanonicalBase64(sources.agents, 'generation agents source'),
        routerHostPortBytes: decodeCanonicalBase64(sources.routerHostPort, 'generation Router host-port source'),
        mediaHostPortBytes: decodeCanonicalBase64(sources.mediaHostPort, 'generation media host-port source'),
        routerPublicHostsBytes: decodeCanonicalBase64(sources.routerPublicHosts, 'generation public Router hosts source'),
        manifestBytes,
    };
}

function reconstructGeneration(document, selector) {
    if (document.schemaVersion !== EDGE_GENERATION_SCHEMA_VERSION || document.generation !== selector.generation) {
        throw edgeError('active edge routing generation schema or identity is invalid', 'EDGE_GENERATION_CORRUPT');
    }
    const bytes = decodeGenerationSources(document);
    const routing = parseJsonBytes(bytes.routingBytes, 'captured routing.json');
    const policy = parseJsonBytes(bytes.policyBytes, 'captured policy-state.json');
    const desiredInput = parseJsonBytes(bytes.desiredBytes, 'captured edge desired state');
    const agents = parseJsonBytes(bytes.agentsBytes, 'captured agents.json');
    let routerHostPort;
    try {
        routerHostPort = parseRouterHostPort(bytes.routerHostPortBytes.toString('utf8'), {
            source: 'captured Router host port',
        });
    } catch (error) {
        throw edgeError(`captured Router host port is invalid: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
    let mediaHostPort;
    try {
        mediaHostPort = parseMediaHostPort(bytes.mediaHostPortBytes.toString('utf8'), {
            source: 'captured media host port',
        });
    } catch (error) {
        throw edgeError(`captured media host port is invalid: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
    // Origins derive only from the captured hosts, never from today's environment.
    let routerPublicHosts;
    let routerOrigins;
    try {
        routerPublicHosts = parsePublicRouterHosts(bytes.routerPublicHostsBytes.toString('utf8'));
        routerOrigins = deriveRouterOrigins(routerPublicHosts, routerHostPort);
    } catch (error) {
        throw edgeError(`captured public Router hosts are invalid: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
    const manifests = Object.fromEntries(Object.entries(bytes.manifestBytes).map(([routeKey, value]) => (
        [routeKey, parseJsonBytes(value, `captured manifest(${routeKey})`)]
    )));
    const expectedManifestKeys = Object.entries(routing?.routes || {})
        .filter(([, route]) => Boolean(String(route?.hostPath || '').trim()))
        .map(([routeKey]) => routeKey)
        .sort();
    if (stableStringify(expectedManifestKeys) !== stableStringify(Object.keys(manifests).sort())) {
        throw edgeError('active edge routing generation manifest source set is invalid', 'EDGE_GENERATION_CORRUPT');
    }
    let semantic;
    try {
        semantic = compileGeneration({
            routing,
            policy,
            desired: desiredInput,
            agents,
            manifests,
            routerHostPort,
        }, undefined, { allowHistoricalThresholds: true });
    } catch (error) {
        throw edgeError(`active edge routing generation semantics are invalid: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
    const parts = [
        ['routing.json', bytes.routingBytes],
        ['policy-state.json', bytes.policyBytes],
        ['edge-desired.json', bytes.desiredBytes],
        ['agents.json', bytes.agentsBytes],
        ['router-host-port', bytes.routerHostPortBytes],
        ['media-host-port', bytes.mediaHostPortBytes],
        ['router-public-hosts', bytes.routerPublicHostsBytes],
        ...Object.entries(bytes.manifestBytes).sort(([left], [right]) => left.localeCompare(right)).map(([routeKey, value]) => [`manifest:${routeKey}`, value]),
    ];
    if (digestParts(parts) !== selector.generation) {
        throw edgeError('active edge routing generation digest verification failed', 'EDGE_GENERATION_CORRUPT');
    }
    const expectedDigests = sourceDigests({ bytes });
    const storedCompiled = assertObject(document.compiled, 'generation compiled state');
    // The stored compiled state must equal today's compilation exactly; a
    // generation missing a derived field is unsupported and fails closed.
    if (stableStringify(document.sourceDigests) !== stableStringify(expectedDigests)
        || document.compiledDigest !== compiledDigest(semantic.compiled)
        || stableStringify(storedCompiled) !== stableStringify(semantic.compiled)) {
        throw edgeError('active edge routing generation semantic verification failed', 'EDGE_GENERATION_CORRUPT');
    }
    return {
        schemaVersion: EDGE_GENERATION_SCHEMA_VERSION,
        generation: selector.generation,
        publicationState: selector.publicationState,
        sourceDigests: expectedDigests,
        routing,
        policy,
        desired: semantic.desired,
        agents,
        manifests,
        routerHostPort,
        mediaHostPort,
        routerPublicHosts,
        routerOrigins,
        compiled: semantic.compiled,
    };
}

function loadCapturedGeneration(paths, generationId) {
    let document;
    try {
        document = JSON.parse(fs.readFileSync(generationFile(paths, generationId), 'utf8'));
    } catch (error) {
        throw edgeError(`prepared edge routing generation is corrupt: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
    const generation = reconstructGeneration(document, {
        generation: generationId,
        publicationState: 'error',
    });
    return { generation, bytes: decodeGenerationSources(document) };
}

function writeCapturedMutableSources(paths, captured) {
    atomicWrite(paths.routingFile, captured.bytes.routingBytes, { mode: 0o600 });
    atomicWrite(paths.policyFile, captured.bytes.policyBytes, { mode: 0o600 });
    atomicWrite(paths.desiredFile, captured.bytes.desiredBytes, { mode: 0o600 });
    atomicWrite(paths.agentsFile, captured.bytes.agentsBytes, { mode: 0o600 });
}

function restoreMutableSourcesFromGeneration(paths, generationId) {
    const prepared = loadCapturedGeneration(paths, generationId);
    writeCapturedMutableSources(paths, { bytes: prepared.bytes });
}

function selectPublicationState(compiled, requested) {
    const desired = compiled.publication;
    const state = requested === undefined ? desired.defaultState : String(requested || '').trim();
    if (!TOPOLOGY_STATES.has(state)) throw edgeError(`unsupported edge publication state '${state}'`);
    if (desired.mode === 'local-only' && state !== 'ready' && state !== 'error') {
        throw edgeError(`publication state '${state}' is impossible in local-only mode`);
    }
    if (desired.mode === 'cloudflare' && !['reconciling', 'ready', 'error'].includes(state)) {
        throw edgeError(`publication state '${state}' is impossible in Cloudflare mode`);
    }
    if (desired.mode === 'error' && state !== 'error') {
        throw edgeError('incomplete Cloudflare desired state must remain in error');
    }
    return state;
}

function generationPublicationSemanticDigest(generation) {
    try {
        return publicationSemanticDigest(edgeGenerationPublicationSemantics(generation));
    } catch (_) {
        return null;
    }
}

// A lifecycle generation keeps its active predecessor's ready publication only
// when both publish exactly the same Cloudflare semantics: mode, management,
// tunnel, origin, secret handles and every host's compiled route key. The
// predecessor's ready proof then still describes the path from each hostname
// to this Router; anything else is proven again by cloudflared from reconciling.
function carriedPublicationState(predecessor, predecessorState, candidate) {
    if (predecessorState !== 'ready' || !predecessor || !candidate) return null;
    if (candidate.compiled?.publication?.mode !== 'cloudflare'
        || predecessor.compiled?.publication?.mode !== 'cloudflare') return null;
    const before = generationPublicationSemanticDigest(predecessor);
    const after = generationPublicationSemanticDigest(candidate);
    return before && after && before === after ? 'ready' : null;
}

function verifiedSelectorDocument(value) {
    if (!isPlainObject(value)) return null;
    const { selectorDigest, ...body } = value;
    return selectorDigest === sourceDigest(Buffer.from(stableStringify(body))) ? value : null;
}

// The active predecessor whose publication a lifecycle apply may carry
// forward. The caller names the selector it read before the inactivation it
// performed under this same apply-lock hold; that inactive selector must still
// be selected and name the predecessor, so no older or foreign generation can
// lend its readiness.
function publicationCarrySource(paths, selectedBefore, options) {
    if (options.publicationState !== undefined) return null;
    const predecessor = verifiedSelectorDocument(options.publicationPredecessor);
    if (predecessor?.state !== 'active' || !predecessor.generation) return null;
    let publicationState = null;
    if (selectedBefore?.state === 'active') {
        if (selectedBefore.generation !== predecessor.generation
            || selectedBefore.activationId !== predecessor.activationId) return null;
        publicationState = selectedBefore.publicationState;
    } else {
        const inactivation = verifiedSelectorDocument(options.publicationPredecessorInactivation);
        if (selectedBefore?.state !== 'inactive'
            || inactivation?.state !== 'inactive'
            || selectedBefore.activationId !== inactivation.activationId
            || selectedBefore.selectorDigest !== inactivation.selectorDigest
            || selectedBefore.previousGeneration !== predecessor.generation) return null;
        publicationState = predecessor.publicationState;
    }
    if (publicationState !== 'ready') return null;
    try {
        return { generation: loadGenerationById(paths, predecessor.generation), publicationState };
    } catch (_) {
        return null;
    }
}

function topologyMedia(desired, mediaHostPort) {
    if (!desired.media && !desired.turn) return undefined;
    const media = {};
    if (desired.media) {
        media.publicIPv4 = desired.media.publicIPv4;
        media.addressMode = desired.media.addressMode;
        media.udpPort = mediaHostPort;
    }
    if (desired.turn) {
        media.turn = {
            urls: [...desired.turn.urls],
            credentialMode: desired.turn.credentialMode,
            credentialPath: '/api/edge/turn-credentials',
        };
    }
    return media;
}

function topologyRouterOrigins(generation) {
    return [...generation.routerOrigins];
}

function topologyConfigurationGeneration(generation) {
    // Hash only the stable, non-secret configuration consumers can observe.
    // Runtime targets, active locators, policy state, and publication readiness
    // are intentionally represented by the separate authorization/publication
    // generations below.
    const media = topologyMedia(generation.desired, generation.mediaHostPort);
    const configuration = {
        ...(media ? { media } : {}),
        routerOrigins: topologyRouterOrigins(generation),
    };
    return sourceDigest(Buffer.from(stableStringify(configuration)));
}

function writeTopologyForGeneration(paths, generation, publicationState, options = {}) {
    let previousPublication = 0;
    try {
        previousPublication = Number(JSON.parse(fs.readFileSync(paths.topologyCurrentFile, 'utf8')).publicationGeneration || 0);
    } catch (_) {}
    const media = topologyMedia(generation.desired, generation.mediaHostPort);
    const routerOrigins = topologyRouterOrigins(generation);
    const topology = {
        configurationGeneration: topologyConfigurationGeneration(generation),
        // Router uses this private snapshot binding and never returns it from
        // the authenticated browser locator projection.
        authorizationGeneration: generation.generation,
        publicationGeneration: previousPublication + 1,
        state: publicationState,
        ...(media ? { media } : {}),
        // Advisory discovery only. This file is published before the selector
        // commit, so consumers confirm active origins through the private
        // runtime-origins operation before relying on them.
        routerOrigins,
    };
    fs.mkdirSync(paths.topologyGenerationsDir, { recursive: true });
    const topologyName = `${generation.generation.replace(/^sha256:/, '')}-${topology.publicationGeneration}.json`;
    const immutable = path.join(paths.topologyGenerationsDir, topologyName);
    const output = Buffer.from(JSON.stringify(topology, null, 2));
    installImmutableDurable(immutable, output, 0o644, {
        conflictMessage: 'immutable edge topology file already exists with different bytes',
        conflictCode: 'EDGE_TOPOLOGY_INVALID',
        afterTempFsync: typeof options.testHooks?.afterTopologyTempFsync === 'function'
            ? ({ file, tmp }) => options.testHooks.afterTopologyTempFsync({
                paths,
                generation,
                topology,
                file,
                tmp,
            })
            : null,
    });
    if (options.publishCurrent !== false) {
        atomicWrite(paths.topologyCurrentFile, output, { mode: 0o644 });
    }
    return deepFreeze(topology);
}

export function applyEdgeRoutingGeneration(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const receivedApplyLockCapability = hasApplyLockCapability(paths, options.applyLockCapability);
    let {
        capability: applyLockCapability,
        release: releaseApplyLock,
    } = acquireApplyLockCapability(paths, options);
    let applyLockHeld = true;
    let transactionStarted = false;
    let selectorCommitted = false;
    let beforeSelectorRollback = null;
    let selectorWriteAttempted = false;
    let intendedSelector = null;
    let priorSelector = null;
    try {
        // A withdrawn lease commits active to active: its predecessor already
        // withdrew the replaced runtime's routes, so no inactive window is
        // needed. Every other check is the additive commit's.
        if (normalizePreparationLease(options.preparationLease)?.mode === 'withdrawn'
            && options.activate !== false && options.createPreparationLease !== true) {
            return commitAdditiveEdgeRoutingGeneration(options.preparationLease, {
                ...options,
                applyLockCapability,
                [COMMIT_FROM_MUTABLE_SOURCES]: true,
            });
        }
        const expectedGeneration = options.expectedGeneration === undefined
            ? null
            : String(options.expectedGeneration || '');
        if (expectedGeneration !== null) {
            if (!/^sha256:[a-f0-9]{64}$/.test(expectedGeneration)) {
                throw edgeError('expected edge generation is invalid', 'EDGE_GENERATION_INVALID');
            }
            const beforeInactivation = collectCapturedSources(paths);
            if (beforeInactivation.generation !== expectedGeneration) {
                throw edgeError(
                    'edge routing sources no longer match the exact generation being committed',
                    'EDGE_GENERATION_RACE',
                );
            }
        }
        const preparationLease = assertPreparationLeaseForApply(paths, options.preparationLease, {
            preparing: options.createPreparationLease === true,
        });
        assertPreparedSelectorStillSelected(paths, preparationLease);
        const selectedBefore = readSelector(paths);
        const previous = selectedPreviousGeneration(paths, selectedBefore);
        const carrySource = publicationCarrySource(paths, selectedBefore, options);
        transactionStarted = true;
        let inactiveSelector = inactivateEdgeRoutingGeneration(options.reason || 'coordinated-apply', {
            ...options,
            applyLockCapability,
        });
        if (options.desiredCandidateFile !== undefined) {
            const candidateBytes = readDesiredCandidateFile(options.desiredCandidateFile);
            atomicWrite(paths.desiredFile, candidateBytes, { mode: 0o600 });
        }
        const captured = collectCapturedSources(paths);
        if (expectedGeneration !== null && captured.generation !== expectedGeneration) {
            throw edgeError(
                'edge routing sources changed before exact generation commit',
                'EDGE_GENERATION_RACE',
            );
        }
        const persisted = buildGenerationDocument(captured);
        const file = generationFile(paths, captured.generation);
        fs.mkdirSync(paths.generationsDir, { recursive: true });
        const output = Buffer.from(JSON.stringify(persisted, null, 2));
        installImmutableDurable(file, output, 0o600, {
            conflictMessage: 'immutable edge generation file already exists with different bytes',
            conflictCode: 'EDGE_GENERATION_CORRUPT',
            afterTempFsync: typeof options.testHooks?.afterGenerationTempFsync === 'function'
                ? ({ file: immutableFile, tmp }) => options.testHooks.afterGenerationTempFsync({
                    paths,
                    captured,
                    file: immutableFile,
                    tmp,
                })
                : null,
        });
        const recaptured = collectCapturedSources(paths);
        if (recaptured.generation !== captured.generation) {
            throw edgeError('edge routing sources changed during coordinated apply', 'EDGE_GENERATION_RACE');
        }
        const publicationState = selectPublicationState(
            captured.compiled,
            options.publicationState === undefined
                ? carriedPublicationState(carrySource?.generation, carrySource?.publicationState, captured) || undefined
                : options.publicationState,
        );
        const selector = sealSelector({
            schemaVersion: EDGE_GENERATION_SCHEMA_VERSION,
            state: 'active',
            generation: captured.generation,
            publicationState,
            activationId: crypto.randomUUID(),
            activatedAt: new Date().toISOString(),
        });
        const generation = capturedGenerationSnapshot(captured, publicationState);
        // A validated immutable candidate remains the selected generation even
        // while authorization is inactive. Keep the last active generation
        // separately so a failed non-reloadable restart is required again on
        // repair rather than being mistaken for an already-applied config.
        inactiveSelector = selectInactiveCandidate(
            paths,
            inactiveSelector,
            captured.generation,
            options.reason || 'coordinated-apply',
        );
        if (options.activate === false) {
            const topology = writeTopologyForGeneration(paths, generation, 'error', options);
            const createdPreparationLease = options.createPreparationLease === true
                ? createPreparationLease(paths, captured, options.reason)
                : null;
            return {
                selector: inactiveSelector,
                generation,
                topology,
                paths,
                ...(createdPreparationLease ? { preparationLease: createdPreparationLease } : {}),
            };
        }
        if (preparationLease
            && preparationLease.lifecycleBindingDigest !== lifecycleBindingDigest(captured)) {
            let changed = [];
            try {
                changed = lifecycleBindingChangeLabels(
                    loadGenerationById(paths, preparationLease.preparedGeneration),
                    captured,
                );
            } catch (_) {}
            const detail = changed.length
                ? ` (changed: ${changed.slice(0, 12).join(', ')}${changed.length > 12 ? ', …' : ''})`
                : '';
            throw edgeError(
                `edge lifecycle sources or captured manifests changed after preparation${detail}; restart from a fresh inactive generation`,
                'EDGE_PREPARATION_SOURCE_CHANGED',
            );
        }
        let restartOwner = mediaRestartOwner(previous, generation);
        if (restartOwner && typeof options.isCapabilityRuntimeEffective === 'function') {
            const effective = options.isCapabilityRuntimeEffective(Object.freeze({
                generation: previous,
                owner: Object.freeze({ ...restartOwner }),
            }));
            if (effective !== true) restartOwner = null;
        }
        if (restartOwner) {
            if (typeof options.restartCapabilityRuntime !== 'function') {
                throw edgeError(
                    'media address configuration changed but no coordinated capability-runtime restart owner is installed',
                    'EDGE_TARGETED_RESTART_REQUIRED',
                );
            }
            // Publish the selected configuration as unavailable before asking
            // its exact runtime owner to drain. No active locator from the old
            // generation survives a failed drain or restart.
            writeTopologyForGeneration(paths, generation, 'error', options);
            const affectedSelectors = affectedSelectorIds(generation, restartOwner);
            const preparedHostModeCapability = createPreparedHostModeCapability(
                paths,
                inactiveSelector,
                generation,
                restartOwner,
            );
            const assertSelectorsInactive = (payload) => (
                payload?.containerName === restartOwner.containerName
                && stableStringify(payload?.affectedSelectors) === stableStringify(affectedSelectors)
                && selectorMatchesInactiveApply(paths, inactiveSelector)
            );
            if (receivedApplyLockCapability) {
                throw edgeError(
                    'coordinated capability-runtime restart cannot run inside a caller-owned edge apply lock',
                    'EDGE_GENERATION_LOCK_ORDER',
                );
            }
            // The network lifecycle transaction remains authoritative across
            // the entire apply. Release the short edge lock before physical
            // runtime mutation/readiness, then reacquire and revalidate the
            // exact candidate and inactive selector before authorization.
            releaseApplyLock();
            applyLockHeld = false;
            let restartError;
            try {
                options.restartCapabilityRuntime(Object.freeze({
                    generation,
                    owner: Object.freeze({ ...restartOwner }),
                    affectedSelectors,
                    assertSelectorsInactive,
                    preparedHostModeCapability,
                    networkLifecycleCapability: options.networkLifecycleCapability,
                }));
            } catch (error) {
                restartError = error;
            } finally {
                PREPARED_HOST_MODE_CAPABILITIES.delete(preparedHostModeCapability);
            }
            ({
                capability: applyLockCapability,
                release: releaseApplyLock,
            } = acquireApplyLockCapability(paths, {
                ...options,
                applyLockCapability: undefined,
            }));
            applyLockHeld = true;
            if (restartError) throw restartError;
            const afterRestart = collectCapturedSources(paths);
            if (afterRestart.generation !== captured.generation) {
                throw edgeError('edge routing sources changed during coordinated targeted restart', 'EDGE_GENERATION_RACE');
            }
            if (!selectorMatchesInactiveApply(paths, inactiveSelector)) {
                throw edgeError('edge selector changed during coordinated targeted restart', 'EDGE_GENERATION_RACE');
            }
        }
        const topology = writeTopologyForGeneration(paths, generation, publicationState, options);
        const beforeSelectorCommit = options.beforeSelectorCommit || options.testHooks?.beforeSelectorCommit;
        if (typeof beforeSelectorCommit === 'function') {
            // The predecessor is the inactive selector this commit replaces; an
            // activation intent names both before the rename (Q30).
            beforeSelectorRollback = beforeSelectorCommit({
                paths, generation, topology, selector, predecessorSelector: inactiveSelector,
            }) || null;
            if (beforeSelectorRollback && typeof beforeSelectorRollback !== 'function') throw edgeError('invalid pre-selector rollback', 'EDGE_ADDITIVE_CALLBACK_INVALID');
        }
        // The selector is the transaction's sole authorization commit point and
        // must be written last. A crash at any earlier phase therefore leaves the
        // already-installed inactive selector authoritative on restart.
        if (!selectorMatchesInactiveApply(paths, inactiveSelector)) {
            throw edgeError('edge selector changed before authorization commit', 'EDGE_GENERATION_RACE');
        }
        if (preparationLease) removePreparationLease(paths, preparationLease);
        options.testHooks?.beforeSelectorWrite?.({ paths, selector, predecessor: inactiveSelector });
        intendedSelector = selector;
        priorSelector = inactiveSelector;
        selectorWriteAttempted = true;
        writeOwnedEdgeSelector(paths, selector, options);
        selectorCommitted = true;
        options.afterSelectorCommit?.({ paths, generation, topology, selector });
        return { selector: deepFreeze(selector), generation, topology, paths };
    } catch (error) {
        if (selectorWriteAttempted && !selectorCommitted) error = selectorWriteFailure(paths, intendedSelector, priorSelector, error);
        const indeterminate = error.edgeSelectorIndeterminate === true;
        selectorCommitted ||= error.edgeSelectorCommitted === true;
        if (!selectorCommitted && !indeterminate && beforeSelectorRollback) beforeSelectorRollback();
        if (selectorCommitted) error.edgeSelectorCommitted = true;
        if (!selectorCommitted && !indeterminate && transactionStarted && applyLockHeld) {
            inactivateEdgeRoutingGeneration(error?.code || 'apply-failed', {
                ...options,
                applyLockCapability,
                preserveSelectedGeneration: true,
            });
        }
        throw error;
    } finally {
        if (applyLockHeld) releaseApplyLock();
    }
}

/**
 * Validate and durably install one exact candidate without authorizing it.
 * Runtime replacement/startup uses this phase before physical mutation; a
 * later coordinated apply is the only operation that can commit an active
 * selector after target and readiness checks have succeeded.
 */
export function prepareEdgeRoutingGeneration(options = {}) {
    return applyEdgeRoutingGeneration({
        ...options,
        activate: false,
        createPreparationLease: true,
        publicationState: 'error',
        reason: options.reason || 'edge-generation-prepare-inactive',
    });
}

/**
 * Install an immutable additive candidate while leaving the exact predecessor
 * selector and all mutable lifecycle sources untouched. The preparation lease
 * is the only authority that can later flip this candidate active. With a
 * `policyOwner` container, a supplied `policy` may only add the MCP tool
 * defaults of that runtime's routes.
 */
export function prepareAdditiveEdgeRoutingGeneration(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    if (!hasApplyLockCapability(paths, options.applyLockCapability)) {
        throw edgeError(
            'additive edge preparation requires the exact live apply-lock capability',
            'EDGE_GENERATION_CAPABILITY_REQUIRED',
        );
    }
    assertPreparationLeaseForApply(paths, undefined, { preparing: true });
    const active = loadActiveEdgeRoutingGeneration(options);
    if (options.expectedActiveGeneration !== undefined
        && active.selector.generation !== String(options.expectedActiveGeneration || '')) {
        throw edgeError('active predecessor changed before additive preparation', 'EDGE_GENERATION_RACE');
    }
    const targeted = options.targetedPublication;
    const mutable = targeted
        ? collectPinnedSources(paths, active.selector.generation, active.selector.generation)
        : collectCapturedSources(paths, active.selector.generation);
    if (mutable.generation !== active.selector.generation) {
        throw edgeError(
            'mutable edge sources no longer match the active predecessor',
            'EDGE_GENERATION_SOURCE_CHANGED',
        );
    }
    const captured = collectCandidateSources(paths, targeted
        ? { ...options, manifestBytes: { ...mutable.bytes.manifestBytes, ...targeted.manifestBytes } }
        : options);
    // A replacement that names its runtime as `policyOwner` may only add the
    // MCP tool defaults of that runtime's routes to the supplied `policy`.
    if (options.policyOwner !== undefined && options.policy !== undefined) {
        assertOwnToolDefaultsOnly(mutable.policy, captured.policy, ownedRouteKeys(captured, String(options.policyOwner || '')), {
            label: 'additive replacement',
            code: 'EDGE_ADDITIVE_POLICY_NOT_SUBSET',
        });
    }
    if (targeted) assertTargetOnlyAuthority(active.generation, capturedGenerationSnapshot(captured, 'error'), targeted);
    persistCapturedGeneration(paths, captured, options);
    const generation = capturedGenerationSnapshot(captured, 'error');
    const preparationLease = createPreparationLease(
        paths,
        captured,
        options.reason || 'edge-generation-prepare-additive',
        { mode: 'additive', selector: active.selector, pinnedManifests: Boolean(targeted) },
    );
    return {
        selector: active.selector,
        generation,
        paths,
        preparationLease,
    };
}

function preparedRuntimeRegistryRecord(preparationLease, {
    containerName,
    instanceId,
    enableGeneration,
    ...options
} = {}, { requiredMode = null } = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const lease = assertPreparationLeaseForApply(paths, preparationLease);
    if (!lease || (requiredMode && lease.mode !== requiredMode)) {
        throw edgeError(
            requiredMode
                ? `prepared runtime identity requires one ${requiredMode} preparation lease`
                : 'prepared runtime identity requires one preparation lease',
            'EDGE_PREPARATION_STALE',
        );
    }
    assertPreparedSelectorStillSelected(paths, lease);
    const prepared = loadCapturedGeneration(paths, lease.preparedGeneration);
    const record = prepared.generation?.agents?.[String(containerName || '')];
    if (!record
        || record.type !== 'agent'
        || String(record.instanceId || '') !== String(instanceId || '')
        || String(record.enableGeneration || '') !== String(enableGeneration || '')) {
        throw edgeError(
            'preparation does not authorize the exact runtime identity',
            'EDGE_PREPARATION_SOURCE_CHANGED',
        );
    }
    return Object.freeze(structuredClone(record));
}

export function assertPreparedRuntimeIdentity(preparationLease, options = {}) {
    return preparedRuntimeRegistryRecord(preparationLease, options);
}

export function assertAdditivePreparedRuntimeIdentity(preparationLease, options = {}) {
    return preparedRuntimeRegistryRecord(preparationLease, options, { requiredMode: 'additive' });
}

// The mutable sources as the holder of this lease reads them.
function collectLeaseSources(paths, lease) {
    return lease?.pinnedManifests
        ? collectPinnedSources(paths, lease.preparedGeneration)
        : collectCapturedSources(paths);
}

// The holder of a withdrawn lease writes its routing and registry into the
// mutable sources, never the policy. A preparation that added the MCP tool
// defaults of the runtime's routes (DS016) therefore publishes its policy in
// place of the drained predecessor's untouched policy source. Any other policy
// source is left as it is, for the binding check to refuse. A refused commit
// restores the predecessor's sources, this policy included.
function carryPreparedWithdrawnPolicy(paths, lease, prepared, captured) {
    if (lease.mode !== 'withdrawn' || captured.bytes.policyBytes.equals(prepared.bytes.policyBytes)) return false;
    const predecessor = loadCapturedGeneration(paths, lease.predecessorGeneration);
    if (!captured.bytes.policyBytes.equals(predecessor.bytes.policyBytes)) return false;
    atomicWrite(paths.policyFile, prepared.bytes.policyBytes, { mode: 0o600 });
    return true;
}

// The commit checks that run before any write: the sources must keep the
// prepared lifecycle binding and live manifests, and supplied sources leave
// the mutable sources at the active predecessor.
function assertAdditiveCommitSources(paths, lease, options, fromMutableSources) {
    const prepared = loadCapturedGeneration(paths, lease.preparedGeneration);
    let captured = fromMutableSources ? collectLeaseSources(paths, lease) : collectCandidateSources(paths, {
        routing: options.routing === undefined ? prepared.bytes.routingBytes : options.routing,
        policy: options.policy === undefined ? prepared.bytes.policyBytes : options.policy,
        desired: options.desired === undefined ? prepared.bytes.desiredBytes : options.desired,
        agents: options.agents === undefined ? prepared.bytes.agentsBytes : options.agents,
        manifestBytes: options.manifestBytes === undefined ? prepared.bytes.manifestBytes : options.manifestBytes,
    });
    if (fromMutableSources && options.expectedGeneration !== undefined
        && captured.generation !== String(options.expectedGeneration || '')) {
        throw edgeError('edge routing sources changed before exact generation commit', 'EDGE_GENERATION_RACE');
    }
    if (fromMutableSources && carryPreparedWithdrawnPolicy(paths, lease, prepared, captured)) {
        captured = collectLeaseSources(paths, lease);
    }
    if (lease.lifecycleBindingDigest !== lifecycleBindingDigest(captured)) {
        const changed = lifecycleBindingChangeLabels(prepared.generation, captured);
        const detail = changed.length
            ? ` (changed: ${changed.slice(0, 12).join(', ')}${changed.length > 12 ? ', …' : ''})`
            : '';
        throw edgeError(
            `additive edge lifecycle identity changed after preparation${detail}`,
            'EDGE_PREPARATION_SOURCE_CHANGED',
        );
    }
    if (!lease.pinnedManifests) {
        const liveManifestCandidate = collectCandidateSources(paths, {
            routing: captured.routing,
            policy: captured.policy,
            desired: captured.desired,
            agents: captured.agents,
        });
        if (stableStringify(sourceDigests(liveManifestCandidate).manifests)
            !== stableStringify(sourceDigests(captured).manifests)) {
            throw edgeError(
                'captured manifest bytes changed before additive authorization commit',
                'EDGE_PREPARATION_SOURCE_CHANGED',
            );
        }
    }
    if (!fromMutableSources) {
        const predecessorSources = lease.pinnedManifests
            ? collectPinnedSources(paths, lease.predecessorGeneration, lease.predecessorGeneration)
            : collectCapturedSources(paths, lease.predecessorGeneration);
        if (predecessorSources.generation !== lease.predecessorGeneration) {
            throw edgeError(
                'mutable edge sources changed while the additive predecessor remained active',
                'EDGE_GENERATION_SOURCE_CHANGED',
            );
        }
    }
    return { prepared, captured };
}

// Return the mutable sources of a withdrawn lease to its drained active
// predecessor. Only a coordinated apply holding that lease writes them before
// its commit; the lease denies every other apply meanwhile.
function restoreWithdrawnPredecessorSources(paths, lease) {
    let current = null;
    try {
        current = (lease.pinnedManifests
            ? collectPinnedSources(paths, lease.predecessorGeneration)
            : collectCapturedSources(paths)).generation;
    } catch (_) {}
    if (current !== lease.predecessorGeneration) {
        restoreMutableSourcesFromGeneration(paths, lease.predecessorGeneration);
    }
}

function restoreWithdrawnPredecessorAfterRefusal(paths, lease, error) {
    try {
        restoreWithdrawnPredecessorSources(paths, lease);
        return error;
    } catch (restoreError) {
        const restoreFailure = edgeError(
            `withdrawn edge predecessor restoration failed: ${restoreError?.message || restoreError}`,
            'EDGE_ADDITIVE_RESTORE_FAILED',
        );
        restoreFailure.cause = error;
        restoreFailure.restoreCauses = Object.freeze([restoreError]);
        return restoreFailure;
    }
}

/**
 * Commit one prepared additive candidate. Only locator/runtime-only fields may
 * differ from preparation, so the launched runtime can supply its final port
 * and registry metadata without changing the admitted lifecycle identity.
 */
export function commitAdditiveEdgeRoutingGeneration(preparationLease, options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    if (!hasApplyLockCapability(paths, options.applyLockCapability)) {
        throw edgeError(
            'additive edge commit requires the exact live apply-lock capability',
            'EDGE_GENERATION_CAPABILITY_REQUIRED',
        );
    }
    const lease = assertPreparationLeaseForApply(paths, preparationLease);
    if (!lease || !ACTIVE_BOUND_LEASE_MODES.has(lease.mode)) {
        throw edgeError('additive edge commit requires one additive or withdrawn preparation lease', 'EDGE_PREPARATION_STALE');
    }
    assertPreparedSelectorStillSelected(paths, lease);
    // A coordinated apply holding a withdrawn lease has already written its
    // candidate into the mutable sources; anything else supplies it here and
    // leaves the mutable sources at the active predecessor until commit. A
    // refused written candidate is returned to the drained predecessor, so no
    // later apply can publish its unproven identity.
    const fromMutableSources = options[COMMIT_FROM_MUTABLE_SOURCES] === true;
    let prepared;
    let captured;
    try {
        ({ prepared, captured } = assertAdditiveCommitSources(paths, lease, options, fromMutableSources));
    } catch (error) {
        if (fromMutableSources) throw restoreWithdrawnPredecessorAfterRefusal(paths, lease, error);
        throw error;
    }

    let selectorCommitted = false;
    let beforeSelectorRollback = null;
    let selectorWriteAttempted = false;
    let intendedSelector = null;
    let priorSelector = null;
    const predecessorTopology = fs.existsSync(paths.topologyCurrentFile)
        ? { exists: true, bytes: fs.readFileSync(paths.topologyCurrentFile) }
        : { exists: false, bytes: null };
    try {
        persistCapturedGeneration(paths, captured, options);
        writeCapturedMutableSources(paths, captured);
        const recaptured = collectLeaseSources(paths, lease);
        if (recaptured.generation !== captured.generation) {
            throw edgeError('edge routing sources changed during additive commit', 'EDGE_GENERATION_RACE');
        }
        const publicationState = selectPublicationState(
            captured.compiled,
            options.publicationState === undefined
                ? carriedPublicationState(
                    loadGenerationById(paths, lease.predecessorGeneration),
                    readSelector(paths)?.publicationState,
                    captured,
                ) || undefined
                : options.publicationState,
        );
        const generation = capturedGenerationSnapshot(captured, publicationState);
        const selector = sealSelector({
            schemaVersion: EDGE_GENERATION_SCHEMA_VERSION,
            state: 'active',
            generation: captured.generation,
            publicationState,
            activationId: crypto.randomUUID(),
            activatedAt: new Date().toISOString(),
        });
        const topology = writeTopologyForGeneration(paths, generation, publicationState, options);
        const beforeSelectorCommit = options.beforeSelectorCommit || options.testHooks?.beforeSelectorCommit;
        if (typeof beforeSelectorCommit === 'function') {
            const rollback = beforeSelectorCommit({ paths, generation, topology, selector });
            if (rollback !== undefined && typeof rollback !== 'function') {
                throw edgeError(
                    'additive pre-selector commit callback returned an invalid rollback callback',
                    'EDGE_ADDITIVE_CALLBACK_INVALID',
                );
            }
            beforeSelectorRollback = rollback || null;
        }
        if (typeof options.testHooks?.afterBeforeSelectorCommit === 'function') {
            options.testHooks.afterBeforeSelectorCommit({ paths, generation, topology, selector });
        }
        assertPreparedSelectorStillSelected(paths, lease);
        priorSelector = readSelector(paths);
        intendedSelector = selector;
        selectorWriteAttempted = true;
        writeOwnedEdgeSelector(paths, selector, options);
        selectorCommitted = true;
        options.afterSelectorCommit?.({ paths, generation, topology, selector });
        removePreparationLease(paths, lease);
        return { selector: deepFreeze(selector), generation, topology, paths };
    } catch (error) {
        if (selectorWriteAttempted && !selectorCommitted) error = selectorWriteFailure(paths, intendedSelector, priorSelector, error);
        selectorCommitted ||= error.edgeSelectorCommitted === true;
        if (selectorCommitted) error.edgeSelectorCommitted = true;
        if (!selectorCommitted && !error.edgeSelectorIndeterminate) {
            const restoreErrors = [];
            if (beforeSelectorRollback) {
                try { beforeSelectorRollback(); } catch (restoreError) { restoreErrors.push(restoreError); }
            }
            try {
                restoreMutableSourcesFromGeneration(paths, lease.predecessorGeneration);
            } catch (restoreError) {
                restoreErrors.push(restoreError);
            }
            try {
                if (predecessorTopology.exists) {
                    atomicWrite(paths.topologyCurrentFile, predecessorTopology.bytes, { mode: 0o644 });
                } else {
                    try { fs.unlinkSync(paths.topologyCurrentFile); } catch (restoreError) {
                        if (restoreError?.code !== 'ENOENT') throw restoreError;
                    }
                    fsyncDirectory(path.dirname(paths.topologyCurrentFile));
                }
            } catch (restoreError) {
                restoreErrors.push(restoreError);
            }
            if (restoreErrors.length > 0) {
                const restoreFailure = edgeError(
                    `additive edge predecessor restoration failed: ${restoreErrors.map((item) => item?.message || item).join('; ')}`,
                    'EDGE_ADDITIVE_RESTORE_FAILED',
                );
                restoreFailure.cause = error;
                restoreFailure.restoreCauses = Object.freeze([...restoreErrors]);
                throw restoreFailure;
            }
        }
        throw error;
    }
}

const WITHDRAWAL_MODES = new Set(['remove', 'drain', 'unavailable']);

function withdrawalError(message) {
    return edgeError(`edge withdrawal is not a subset of its active predecessor: ${message}`, 'EDGE_WITHDRAWAL_NOT_SUBSET');
}

function sameRuntimeIdentity(record, owner) {
    return isPlainObject(record) && record.type === 'agent'
        && String(record.instanceId || '') === owner.instanceId
        && String(record.enableGeneration || '') === owner.enableGeneration;
}

function drainedRoute(route, drainOwner) {
    const next = { ...route, draining: true };
    delete next.hostPort;
    delete next.serviceTargets;
    if (drainOwner) next.drainOwner = drainOwner;
    else delete next.drainOwner;
    return next;
}

function normalizeWithdrawals(withdraw) {
    if (!Array.isArray(withdraw) || withdraw.length === 0) {
        throw withdrawalError('it names no runtime');
    }
    const seen = new Set();
    return withdraw.map((entry) => {
        const containerName = String(entry?.containerName || '').trim();
        const mode = String(entry?.mode || '');
        if (!containerName || seen.has(containerName) || !WITHDRAWAL_MODES.has(mode)) {
            throw withdrawalError('each entry must name one distinct container and a remove, drain or unavailable mode');
        }
        seen.add(containerName);
        return {
            containerName,
            mode,
            drainOwner: mode === 'drain' && entry.drainOwner !== undefined && entry.drainOwner !== null
                ? normalizeDrainOwner(entry.drainOwner)
                : null,
            projection: mode === 'unavailable' ? validateAvailabilityProjection(entry.projection) : null,
        };
    });
}

// Derive the withdrawn candidate from the exact active predecessor. A caller
// may supply its own routing/registry candidate (a disable that also clears
// workspace configuration); proveWithdrawalSubset checks it either way.
function deriveWithdrawalCandidate(predecessor, withdrawals, { routing: suppliedRouting, agents: suppliedAgents } = {}) {
    const routing = suppliedRouting === undefined ? structuredClone(predecessor.routing) : structuredClone(suppliedRouting);
    const agents = suppliedAgents === undefined ? structuredClone(predecessor.agents) : structuredClone(suppliedAgents);
    routing.routes = isPlainObject(routing.routes) ? routing.routes : {};
    for (const withdrawal of withdrawals) {
        const { containerName, mode } = withdrawal;
        const record = predecessor.agents?.[containerName];
        const routeKeys = Object.entries(predecessor.routing?.routes || {})
            .filter(([, route]) => String(route?.container || '') === containerName)
            .map(([routeKey]) => routeKey);
        if (mode === 'remove') {
            if (!isPlainObject(record) && routeKeys.length === 0) {
                throw withdrawalError(`'${containerName}' is neither registered nor routed`);
            }
            if (suppliedRouting === undefined) {
                for (const routeKey of routeKeys) delete routing.routes[routeKey];
                if (String(routing.static?.container || '') === containerName) delete routing.static;
            }
            if (suppliedAgents === undefined) delete agents[containerName];
            continue;
        }
        if (!isPlainObject(record) || record.type !== 'agent' || routeKeys.length === 0) {
            throw withdrawalError(`'${containerName}' has no registered routed runtime to ${mode}`);
        }
        if (withdrawal.drainOwner && (withdrawal.drainOwner.containerName !== containerName
            || !sameRuntimeIdentity(record, withdrawal.drainOwner))) {
            throw edgeError(`drain owner of '${containerName}' is not its registered runtime identity`, 'EDGE_WITHDRAWAL_OWNER_STALE');
        }
        for (const routeKey of routeKeys) {
            const current = predecessor.routing.routes[routeKey];
            if (mode === 'unavailable') {
                routing.routes[routeKey] = markRouteHardwareUnavailable(current, withdrawal.projection);
                continue;
            }
            if (current.draining === true && !current.drainOwner && withdrawal.drainOwner) {
                throw edgeError(`'${containerName}' is held by an operator drain`, 'EDGE_WITHDRAWAL_OPERATOR_DRAIN');
            }
            // Re-draining an automatically drained route keeps the owner that
            // already admits its restart, provided it names the same identity.
            // An operator drain records no owner and clears an existing one, so
            // it blocks automatic restarts like every operator drain.
            let owner = withdrawal.drainOwner;
            if (current.draining === true && current.drainOwner && owner
                && current.drainOwner.instanceId === owner.instanceId
                && current.drainOwner.enableGeneration === owner.enableGeneration) {
                owner = current.drainOwner;
            }
            routing.routes[routeKey] = drainedRoute(current, owner);
        }
    }
    return { routing, agents };
}

function stableSet(values, key = (value) => stableStringify(value)) {
    return new Set((values || []).map(key));
}

function assertSubsetOf(candidate, predecessor, label, key) {
    const allowed = stableSet(predecessor, key);
    for (const value of candidate || []) {
        if (!allowed.has(key ? key(value) : stableStringify(value))) {
            throw withdrawalError(`${label} gains ${JSON.stringify(value).slice(0, 200)}`);
        }
    }
}

function assertMapSubsetOf(candidate, predecessor, label) {
    for (const [key, value] of Object.entries(candidate || {})) {
        if (!Object.hasOwn(predecessor || {}, key) || stableStringify(predecessor[key]) !== stableStringify(value)) {
            throw withdrawalError(`${label}.${key} changed`);
        }
    }
}

const routeEntryKey = (entry) => `${entry?.routeKey}\u0000${entry?.path}`;

/**
 * Prove that a withdrawal grants nothing its predecessor did not. Sources may
 * change only by removing routes and registry records, draining routes or
 * marking them unavailable; the compiled authority is then compared directly,
 * because removing a route can still make a name reference unique or change a
 * workspace default (RF-I2). Any other difference refuses the withdrawal.
 */
function proveWithdrawalSubset(predecessor, candidate, withdrawals) {
    const byContainer = new Map(withdrawals.map((entry) => [entry.containerName, entry]));
    for (const source of ['policy', 'desired', 'routerHostPort', 'mediaHostPort', 'routerPublicHosts']) {
        if (predecessor.sourceDigests?.[source] !== candidate.sourceDigests?.[source]) {
            throw withdrawalError(`${source} changed`);
        }
    }
    for (const [routeKey, digest] of Object.entries(candidate.sourceDigests?.manifests || {})) {
        if (predecessor.sourceDigests?.manifests?.[routeKey] !== digest) throw withdrawalError(`manifest(${routeKey}) changed`);
    }

    const beforeRoutes = predecessor.routing?.routes || {};
    const afterRoutes = candidate.routing?.routes || {};
    const removedRecords = withdrawals.filter((entry) => entry.mode === 'remove')
        .map((entry) => ({ containerName: entry.containerName, record: predecessor.agents?.[entry.containerName] }));
    for (const [routeKey, before] of Object.entries(beforeRoutes)) {
        const after = afterRoutes[routeKey];
        const withdrawal = byContainer.get(String(before?.container || ''));
        if (after === undefined) {
            const owned = removedRecords.some(({ containerName, record }) => (
                String(before?.container || '') === containerName
                || (record && String(before?.repo || '') === String(record.repoName || '')
                    && String(before?.agent || '') === String(record.agentName || '')
                    && String(before?.alias || '') === String(record.alias || ''))
            ));
            if (!owned) throw withdrawalError(`route '${routeKey}' was removed without withdrawing its runtime`);
            continue;
        }
        let expected = before;
        if (withdrawal?.mode === 'drain') {
            expected = drainedRoute(before, before.draining === true && before.drainOwner
                && stableStringify(after.drainOwner) === stableStringify(before.drainOwner)
                ? before.drainOwner
                : withdrawal.drainOwner);
        } else if (withdrawal?.mode === 'unavailable') {
            expected = markRouteHardwareUnavailable(before, withdrawal.projection);
        }
        if (stableStringify(after) !== stableStringify(expected)) throw withdrawalError(`route '${routeKey}' changed`);
    }
    for (const routeKey of Object.keys(afterRoutes)) {
        if (!Object.hasOwn(beforeRoutes, routeKey)) throw withdrawalError(`route '${routeKey}' was added`);
    }
    const { routes: _beforeRoutes, static: beforeStatic, ...beforeRouting } = predecessor.routing || {};
    const { routes: _afterRoutes, static: afterStatic, ...afterRouting } = candidate.routing || {};
    if (stableStringify(beforeRouting) !== stableStringify(afterRouting)) throw withdrawalError('routing configuration changed');
    if (afterStatic !== undefined ? stableStringify(afterStatic) !== stableStringify(beforeStatic)
        : beforeStatic !== undefined && !byContainer.has(String(beforeStatic.container || ''))) {
        throw withdrawalError('the routing static agent changed');
    }

    const beforeAgents = predecessor.agents || {};
    const afterAgents = candidate.agents || {};
    for (const [key, value] of Object.entries(afterAgents)) {
        if (!Object.hasOwn(beforeAgents, key)) throw withdrawalError(`registry record '${key}' was added`);
        if (key === '_config' && isPlainObject(value) && isPlainObject(beforeAgents[key])) {
            assertMapSubsetOf(value, beforeAgents[key], 'registry configuration');
            continue;
        }
        if (stableStringify(value) !== stableStringify(beforeAgents[key])) throw withdrawalError(`registry record '${key}' changed`);
    }
    for (const key of Object.keys(beforeAgents)) {
        if (!Object.hasOwn(afterAgents, key) && key !== '_config' && byContainer.get(key)?.mode !== 'remove') {
            throw withdrawalError(`registry record '${key}' was removed without withdrawing it`);
        }
    }

    const before = predecessor.compiled;
    const after = candidate.compiled;
    if (stableStringify(before.hosts) !== stableStringify(after.hosts)) throw withdrawalError('public host selection changed');
    if (stableStringify(before.surfaces) !== stableStringify(after.surfaces)) throw withdrawalError('public host surfaces changed');
    if (stableStringify(before.publication) !== stableStringify(after.publication)) throw withdrawalError('publication changed');
    for (const hostname of Object.keys(after.hosts || {})) {
        assertSubsetOf(after.agentMcpRoutes?.[hostname], before.agentMcpRoutes?.[hostname], `agentMcpRoutes(${hostname})`);
        assertSubsetOf(after.dependencyHttpRoutes?.[hostname], before.dependencyHttpRoutes?.[hostname], `dependencyHttpRoutes(${hostname})`, routeEntryKey);
        const beforeService = edgeHostServiceRoutes(predecessor, hostname);
        const afterService = edgeHostServiceRoutes(candidate, hostname);
        assertSubsetOf(afterService.agentMcpRoutes, beforeService.agentMcpRoutes, `host service MCP routes(${hostname})`);
        assertSubsetOf(afterService.dependencyHttpRoutes, beforeService.dependencyHttpRoutes, `host service HTTP routes(${hostname})`, routeEntryKey);
        assertSubsetOf(edgeWebchatTargets(candidate, hostname), edgeWebchatTargets(predecessor, hostname), `webchat targets(${hostname})`);
    }
    assertSubsetOf(after.policy?.entries, before.policy?.entries, 'policy entries');
    assertMapSubsetOf(after.policy?.routeDefaults, before.policy?.routeDefaults, 'policy route defaults');
    const beforeNamespaces = new Map((before.policy?.namespaces || []).map((entry) => [entry.id, stableStringify(entry)]));
    for (const namespace of after.policy?.namespaces || []) {
        if (beforeNamespaces.get(namespace.id) !== stableStringify(namespace)) {
            throw withdrawalError(`policy namespace '${namespace.id}' changed`);
        }
    }
    for (const field of ['hostNetworkCapabilities', 'workspaceLogConsumers', 'turnCredentialConsumers']) {
        assertSubsetOf(after.security?.[field], before.security?.[field], `security.${field}`);
    }
    for (const [routeKey, entry] of Object.entries(after.hardwareAvailability || {})) {
        const beforeEntry = before.hardwareAvailability?.[routeKey];
        if (beforeEntry !== undefined && stableStringify(beforeEntry) === stableStringify(entry)) continue;
        if (byContainer.get(String(afterRoutes[routeKey]?.container || ''))?.mode !== 'unavailable') {
            throw withdrawalError(`hardware availability of '${routeKey}' changed`);
        }
    }
    for (const routeKey of Object.keys(before.hardwareAvailability || {})) {
        if (afterRoutes[routeKey] && !Object.hasOwn(after.hardwareAvailability || {}, routeKey)) {
            throw withdrawalError(`hardware unavailability of '${routeKey}' was lifted`);
        }
    }
}

// Publish one already-validated candidate as the new active selector, from the
// exact active predecessor it was derived from. The selector is never written
// inactive; a failure before it restores the predecessor's mutable sources.
function publishActiveSuccessor(paths, captured, {
    predecessorSelector,
    publicationState,
    recapture = () => collectCapturedSources(paths),
    options = {},
}) {
    let selectorCommitted = false;
    const predecessorTopology = fs.existsSync(paths.topologyCurrentFile)
        ? { exists: true, bytes: fs.readFileSync(paths.topologyCurrentFile) }
        : { exists: false, bytes: null };
    const assertPredecessorSelected = () => {
        const current = readSelector(paths);
        if (current?.state !== 'active'
            || current.generation !== predecessorSelector.generation
            || current.activationId !== predecessorSelector.activationId
            || current.selectorDigest !== predecessorSelector.selectorDigest) {
            throw edgeError('active edge selector changed before withdrawal commit', 'EDGE_GENERATION_RACE');
        }
    };
    try {
        persistCapturedGeneration(paths, captured, options);
        writeCapturedMutableSources(paths, captured);
        const recaptured = recapture();
        if (recaptured.generation !== captured.generation) {
            throw edgeError('edge routing sources changed during withdrawal commit', 'EDGE_GENERATION_RACE');
        }
        const generation = capturedGenerationSnapshot(captured, publicationState);
        const selector = sealSelector({
            schemaVersion: EDGE_GENERATION_SCHEMA_VERSION,
            state: 'active',
            generation: captured.generation,
            publicationState,
            activationId: crypto.randomUUID(),
            activatedAt: new Date().toISOString(),
        });
        const topology = writeTopologyForGeneration(paths, generation, publicationState, options);
        if (typeof options.testHooks?.beforeSelectorCommit === 'function') {
            options.testHooks.beforeSelectorCommit({ paths, generation, topology, selector });
        }
        assertPredecessorSelected();
        writeOwnedEdgeSelector(paths, selector);
        selectorCommitted = true;
        return { selector: deepFreeze(selector), generation, topology, paths };
    } catch (error) {
        if (!selectorCommitted) {
            const restoreErrors = [];
            try {
                restoreMutableSourcesFromGeneration(paths, predecessorSelector.generation);
            } catch (restoreError) {
                restoreErrors.push(restoreError);
            }
            try {
                if (predecessorTopology.exists) {
                    atomicWrite(paths.topologyCurrentFile, predecessorTopology.bytes, { mode: 0o644 });
                } else {
                    try { fs.unlinkSync(paths.topologyCurrentFile); } catch (restoreError) {
                        if (restoreError?.code !== 'ENOENT') throw restoreError;
                    }
                    fsyncDirectory(path.dirname(paths.topologyCurrentFile));
                }
            } catch (restoreError) {
                restoreErrors.push(restoreError);
            }
            if (restoreErrors.length > 0) {
                const restoreFailure = edgeError(
                    `edge withdrawal predecessor restoration failed: ${restoreErrors.map((item) => item?.message || item).join('; ')}`,
                    'EDGE_WITHDRAWAL_RESTORE_FAILED',
                );
                restoreFailure.cause = error;
                restoreFailure.restoreCauses = Object.freeze([...restoreErrors]);
                throw restoreFailure;
            }
        }
        throw error;
    }
}

/**
 * Withdraw runtimes from the active generation without an inactive window
 * (D3). `remove` deletes their routes and registry records (disable), `drain`
 * marks their routes draining without a target while keeping their identity
 * (an automatic drain records its `drainOwner`), and `unavailable` applies a
 * hardware refusal projection. The candidate must be a proven subset of its
 * exact active predecessor, whose mutable sources must still be current, and
 * no preparation lease may be outstanding. Nothing is written on refusal.
 * Returns the new active selector; an unchanged candidate returns the
 * predecessor with `unchanged: true`. With `pinManifests` (a targeted lifecycle
 * operation) a manifest synchronized since the predecessor was captured does
 * not refuse it: the withdrawal keeps the predecessor's captured manifests.
 */
export function commitWithdrawalEdgeRoutingGeneration({
    withdraw,
    reason = 'edge-withdrawal',
    routing,
    agents,
    pinManifests = false,
    ...options
} = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    if (!hasApplyLockCapability(paths, options.applyLockCapability)) {
        throw edgeError(
            'edge withdrawal requires the exact live apply-lock capability',
            'EDGE_GENERATION_CAPABILITY_REQUIRED',
        );
    }
    if (readPreparationLease(paths)) {
        throw edgeError('edge lifecycle preparation is outstanding; withdrawal must wait for it', 'EDGE_PREPARATION_BUSY');
    }
    const withdrawals = normalizeWithdrawals(withdraw);
    const active = loadActiveEdgeRoutingGeneration(options);
    const mutable = pinManifests
        ? collectPinnedSources(paths, active.selector.generation)
        : collectCapturedSources(paths);
    if (mutable.generation !== active.selector.generation) {
        throw edgeError(
            'mutable edge sources no longer match the active predecessor',
            'EDGE_GENERATION_SOURCE_CHANGED',
        );
    }
    const predecessorDocument = loadCapturedGeneration(paths, active.selector.generation);
    const derived = deriveWithdrawalCandidate(active.generation, withdrawals, { routing, agents });
    const captured = collectCandidateSources(paths, {
        routing: derived.routing,
        agents: derived.agents,
        policy: mutable.bytes.policyBytes,
        desired: mutable.bytes.desiredBytes,
        manifestBytes: predecessorDocument.bytes.manifestBytes,
    });
    const candidate = capturedGenerationSnapshot(captured, active.selector.publicationState);
    proveWithdrawalSubset(active.generation, candidate, withdrawals);
    if (generationPublicationSemanticDigest(active.generation) !== generationPublicationSemanticDigest(candidate)) {
        throw withdrawalError('publication semantics changed');
    }
    if (stableStringify(candidate.routing) === stableStringify(active.generation.routing)
        && stableStringify(candidate.agents) === stableStringify(active.generation.agents)) {
        return { selector: active.selector, generation: active.generation, paths, unchanged: true };
    }
    return publishActiveSuccessor(paths, captured, {
        predecessorSelector: active.selector,
        publicationState: active.selector.publicationState,
        ...(pinManifests ? { recapture: () => collectPinnedSources(paths, captured.generation) } : {}),
        options: { ...options, reason },
    });
}

/**
 * Classify a refused withdrawal. Lock or preparation contention is retried by
 * its owner (`defer`). A route an operator drain already withdrew from the
 * active generation stays out of service (`held`). Anything else falls back to
 * global inactivation.
 */
export function edgeWithdrawalRefusalDisposition(error) {
    if (error?.code === 'EDGE_WITHDRAWAL_OPERATOR_DRAIN') return 'held';
    return ['EDGE_PREPARATION_BUSY', 'EDGE_GENERATION_BUSY'].includes(error?.code) ? 'defer' : 'global';
}

// The route keys one runtime owns, and the routes whose authentication other
// agents inherit: the workspace static agent and each host's selected root.
function ownedRouteKeys(generation, containerName) {
    return Object.entries(generation.routing?.routes || {})
        .filter(([, route]) => String(route?.container || '') === containerName)
        .map(([routeKey]) => routeKey);
}

function inheritedAuthRouteKeys(generation) {
    const keys = new Set();
    const staticRoute = generation.routing?.static || {};
    for (const [routeKey, route] of Object.entries(generation.routing?.routes || {})) {
        if (routeKey === staticRoute.agent || (route?.agent && route.agent === staticRoute.agent)
            || (route?.container && route.container === staticRoute.container)) keys.add(routeKey);
    }
    for (const host of Object.values(generation.compiled?.hosts || {})) {
        keys.add(host.routeKey);
        if (host.rootApplication?.routeKey) keys.add(host.rootApplication.routeKey);
    }
    return keys;
}

function inheritedAuthProjection(manifest) {
    const { ploinky, guest, pwd, sso, routerAccess } = manifest || {};
    return { ploinky, guest, pwd, sso, requiredCapability: routerAccess?.requiredCapability, capabilityDeniedRedirect: routerAccess?.capabilityDeniedRedirect };
}

// Which agent may call which other agent, as the Router decides it per request.
function declaredDependencies(generation) {
    const principals = [...new Set(Object.values(generation.routing?.routes || {})
        .filter((route) => route && !route.disabled && route.repo && route.agent)
        .map((route) => deriveAgentPrincipalId(route.repo, route.agent)))].sort();
    return principals.flatMap((caller) => principals
        .filter((target) => agentDeclaresDependency(generation, caller, target))
        .map((target) => [caller, target]));
}

// Everything a generation grants outside one runtime's own routes, by name.
function authorityOutside(generation, owned, inherited) {
    const compiled = generation.compiled;
    const foreign = (entry) => !owned.has(String(entry?.routeKey || ''));
    const withoutOwned = (map) => Object.fromEntries(Object.entries(map || {}).filter(([routeKey]) => !owned.has(routeKey)));
    const hosts = Object.keys(compiled.hosts || {}).sort();
    return {
        'host selection': compiled.hosts,
        'host surfaces': compiled.surfaces,
        publication: compiled.publication,
        'hardware availability': withoutOwned(compiled.hardwareAvailability),
        'agent dependencies': compiled.agentMcpRoutes,
        'dependency routes': Object.fromEntries(hosts.map((host) => [host, (compiled.dependencyHttpRoutes?.[host] || []).filter(foreign)])),
        'HTTP routes': (compiled.policy?.entries || []).filter(foreign),
        'route defaults': withoutOwned(compiled.policy?.routeDefaults),
        // A public-protocol namespace id counts the entries of every route before it, so an unrelated entry renumbers it.
        'route policy': (compiled.policy?.namespaces || []).filter(foreign)
            .map((namespace) => (namespace.kind === 'agent-port' ? { ...namespace, id: '' } : namespace)),
        'workspace log access': (compiled.security?.workspaceLogConsumers || []).filter(foreign),
        'TURN credentials': (compiled.security?.turnCredentialConsumers || []).filter(foreign),
        'host networking': [(compiled.security?.hostNetworkCapabilities || []).filter(foreign),
            (compiled.security?.hostNetworkCapabilities || []).some((entry) => !foreign(entry))],
        'agent execution access': agentExecConsumersOf(generation).filter(foreign),
        // Not filtered to other routes: a targeted action may not give its own route this capability
        // either. Only whether the own route holds it is compared, so its rotated identity is not a change.
        'agent lifecycle access': [agentLifecycleConsumersOf(generation).filter(foreign),
            agentLifecycleConsumersOf(generation).some((entry) => !foreign(entry))],
        // Compared the same way: a targeted restart can neither give its own route the process inventory nor take it away.
        'process inventory access': [workspaceProcessConsumersOf(generation).filter(foreign),
            workspaceProcessConsumersOf(generation).some((entry) => !foreign(entry))],
        'host services': hosts.map((host) => {
            const services = edgeHostServiceRoutes(generation, host);
            return [services.agentMcpRoutes.filter((routeKey) => !owned.has(routeKey)), services.dependencyHttpRoutes.filter(foreign)];
        }),
        'WebChat targets': hosts.map((host) => edgeWebchatTargets(generation, host)),
        'declared agent dependencies': declaredDependencies(generation),
        'terminal providers': [...owned].sort().map((routeKey) => generation.manifests?.[routeKey]?.webtty ?? null),
        'sign-in that other agents inherit': [...inherited].sort().map((routeKey) => [routeKey, inheritedAuthProjection(generation.manifests?.[routeKey])]),
    };
}

function targetedRefusal(message, cause) {
    return new TargetedLifecycleRefusal('edge_targeted_publication_refused', message, { cause });
}

// A targeted publication may change only what its own runtime's routes grant.
function assertTargetOnlyAuthority(predecessor, candidate, { routeKeys }) {
    const owned = new Set(routeKeys);
    // A staged candidate runs under its own container name, so which routes other agents inherit from is the predecessor's.
    const inherited = inheritedAuthRouteKeys(predecessor);
    const before = authorityOutside(predecessor, owned, inherited);
    const after = authorityOutside(candidate, owned, inherited);
    const changed = Object.keys(before).filter((label) => stableStringify(before[label]) !== stableStringify(after[label]));
    if (changed.length) {
        throw targetedRefusal(`The updated manifest also changes the routing of other agents (${changed.join(', ')}), so it was not applied here. `
            + 'Run ploinky restart for this agent on the host to apply it to the whole workspace.');
    }
}

/** The publication names the manifest this operation loaded; refuse any other. */
export function assertTargetedManifest(publication, manifest) {
    for (const bytes of Object.values(publication.manifestBytes)) {
        let parsed = null;
        try { parsed = JSON.parse(bytes.toString('utf8')); } catch (_) {}
        if (stableStringify(parsed) !== stableStringify(manifest)) {
            throw targetedRefusal('The manifest of this agent changed while the action was starting. Retry.');
        }
    }
    return publication;
}

/**
 * Decide whether one runtime can be restarted or reinstalled without any
 * workspace-wide routing change, before it is drained or removed. Nothing is
 * written. The runtime must own exactly its one route: that is what the action
 * withdraws, reopens and publishes. The returned publication names the exact
 * manifest bytes the runtime starts with: its transactions publish those for
 * its own route, keep the active predecessor's captured manifests for every
 * other route, and never read a manifest another agent has pending on disk.
 * `requireCurrentManifests` also refuses any such pending manifest, for a
 * runtime whose automatic recovery would read it.
 */
export function captureTargetedPublication({ containerName, agentPath, manifest, requireCurrentManifests = false, ...options } = {}) {
    const exactContainerName = String(containerName || '').trim();
    let active;
    try {
        active = loadActiveEdgeRoutingGeneration(options);
    } catch (error) {
        if (error?.code !== 'EDGE_GENERATION_INACTIVE') throw error;
        throw targetedRefusal('Workspace routing is not active, so one agent cannot be changed alone. Run ploinky restart on the host.', error);
    }
    const { paths } = active;
    if (readPreparationLease(paths)) {
        throw edgeError('another edge lifecycle preparation is outstanding; retry when it finishes', 'EDGE_PREPARATION_BUSY');
    }
    const activeId = active.selector.generation;
    const mutable = collectPinnedSources(paths, activeId, activeId);
    if (mutable.generation !== activeId) {
        throw targetedRefusal('Workspace routing has other changes that are not published yet, so one agent cannot be changed alone. Run ploinky restart for this agent on the host.');
    }
    const routeKeys = ownedRouteKeys(active.generation, exactContainerName);
    const route = routeKeys.length === 1 ? active.generation.routing.routes[routeKeys[0]] : null;
    const record = active.generation.agents?.[exactContainerName];
    if (!route || record?.type !== 'agent' || routeKeys[0] !== String(record.alias || record.agentName || '')
        || route.repo !== record.repoName || route.agent !== record.agentName) {
        throw targetedRefusal('This agent does not have exactly its own published route. Run ploinky restart for this agent on the host.');
    }
    if (Object.hasOwn(route, 'canary')) {
        throw targetedRefusal('A canary of this agent is running, so it cannot be changed alone here.');
    }
    const hostPath = String(route.hostPath || '').trim();
    if (!hostPath || path.resolve(hostPath) !== path.resolve(String(agentPath || ''))) {
        throw targetedRefusal('The source of this agent moved since it was enabled. Run ploinky restart for this agent on the host.');
    }
    const manifestBytes = { [routeKeys[0]]: readExact(path.join(hostPath, 'manifest.json'), { label: `manifest(${routeKeys[0]})` }) };
    const publication = Object.freeze({ containerName: exactContainerName, routeKeys: Object.freeze(routeKeys), manifestBytes: Object.freeze(manifestBytes) });
    assertTargetedManifest(publication, manifest);
    if (requireCurrentManifests && collectCapturedSources(paths, activeId).generation !== activeId) {
        throw targetedRefusal('Agent manifests changed since they were published, and this agent runs in a native sandbox. Run ploinky restart for this agent on the host.');
    }
    let candidate;
    try {
        candidate = collectCandidateSources(paths, { manifestBytes: { ...mutable.bytes.manifestBytes, ...manifestBytes } }, activeId);
    } catch (error) {
        throw targetedRefusal(`The updated manifest cannot be published: ${String(error?.message || error).slice(0, 300)}`, error);
    }
    assertTargetOnlyAuthority(active.generation, capturedGenerationSnapshot(candidate, active.selector.publicationState), publication);
    return publication;
}

const REPLACEMENT_IDENTITY_FIELDS = Object.freeze(['instanceId', 'enableGeneration']);

// MCP tool policy is not part of compiled authority, so the compiled checks
// never see it. A replaced runtime may only add the default entries of its own
// routes' new tools (DS016): route policy and every published tool entry, an
// administrator's included, stay exactly as they are.
function assertOwnToolDefaultsOnly(predecessor, candidate, routeKeys, {
    label = 'withdrawn replacement',
    code = 'EDGE_WITHDRAWAL_POLICY_NOT_SUBSET',
} = {}) {
    const refuse = (detail) => edgeError(`${label} may only add MCP tool defaults of its own routes (${detail})`, code);
    try {
        validatePolicy(candidate);
    } catch (error) {
        throw refuse(error.message);
    }
    if (stableStringify({ ...candidate, mcpTools: [] }) !== stableStringify({ ...predecessor, mcpTools: [] })) {
        throw refuse('route policy changed');
    }
    const published = predecessor.mcpTools;
    if (candidate.mcpTools.length < published.length
        || published.some((entry, index) => stableStringify(entry) !== stableStringify(candidate.mcpTools[index]))) {
        throw refuse('a published tool entry changed');
    }
    const owned = new Set(routeKeys);
    const seen = new Set(published.map((entry) => `${entry.agent} ${entry.tool}`));
    for (const entry of candidate.mcpTools.slice(published.length)) {
        const key = `${entry.agent} ${entry.tool}`;
        if (!owned.has(entry.agent) || seen.has(key) || entry.enabled !== true || entry.source !== 'mcp-config') {
            throw refuse(`tool entry '${key}'`);
        }
        seen.add(key);
    }
}

/**
 * Prepare the replacement identity of one runtime whose routes the active
 * generation already withdrew by a drain (D4). The candidate reopens those
 * routes without a target and may change only that runtime's identity and
 * runtime-only registry fields; it is installed immutably, never selected, and
 * bound to the exact active predecessor by a `withdrawn` lease. Its commit
 * reuses the additive checks and publishes the ready target. A supplied
 * `policy` may only add the MCP tool defaults of that runtime's routes.
 */
export function prepareWithdrawnReplacementEdgeRoutingGeneration({
    containerName,
    agents: suppliedAgents,
    policy: suppliedPolicy,
    reason,
    targetedPublication = null,
    ...options
} = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    if (!hasApplyLockCapability(paths, options.applyLockCapability)) {
        throw edgeError(
            'withdrawn edge preparation requires the exact live apply-lock capability',
            'EDGE_GENERATION_CAPABILITY_REQUIRED',
        );
    }
    assertPreparationLeaseForApply(paths, undefined, { preparing: true });
    const exactContainerName = String(containerName || '').trim();
    const active = loadActiveEdgeRoutingGeneration(options);
    const mutable = targetedPublication
        ? collectPinnedSources(paths, active.selector.generation)
        : collectCapturedSources(paths);
    if (mutable.generation !== active.selector.generation) {
        throw edgeError(
            'mutable edge sources no longer match the active predecessor',
            'EDGE_GENERATION_SOURCE_CHANGED',
        );
    }
    const routing = structuredClone(active.generation.routing);
    const routeKeys = Object.entries(routing.routes || {})
        .filter(([, route]) => String(route?.container || '') === exactContainerName)
        .map(([routeKey]) => routeKey);
    if (!exactContainerName || routeKeys.length === 0
        || routeKeys.some((routeKey) => routing.routes[routeKey].draining !== true
            || routing.routes[routeKey].hostPort !== undefined
            || routing.routes[routeKey].serviceTargets !== undefined)) {
        throw edgeError(
            `withdrawn replacement of '${exactContainerName}' requires every one of its routes to be drained in the active generation`,
            'EDGE_WITHDRAWAL_NOT_DRAINED',
        );
    }
    for (const routeKey of routeKeys) {
        delete routing.routes[routeKey].draining;
        delete routing.routes[routeKey].drainOwner;
    }
    const agents = suppliedAgents === undefined ? structuredClone(active.generation.agents) : structuredClone(suppliedAgents);
    const before = active.generation.agents || {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(agents || {})])) {
        if (key === exactContainerName) continue;
        if (stableStringify(agents?.[key]) !== stableStringify(before[key])) {
            throw edgeError(`withdrawn replacement may not change registry record '${key}'`, 'EDGE_WITHDRAWAL_NOT_SUBSET');
        }
    }
    const beforeProjection = lifecycleAgentProjection({ [exactContainerName]: before[exactContainerName] })[exactContainerName];
    const afterProjection = lifecycleAgentProjection({ [exactContainerName]: agents?.[exactContainerName] })[exactContainerName];
    if (!beforeProjection || !afterProjection || !afterProjection.instanceId || !afterProjection.enableGeneration
        || Object.keys(beforeProjection).some((field) => !REPLACEMENT_IDENTITY_FIELDS.includes(field)
            && beforeProjection[field] !== afterProjection[field])) {
        throw edgeError(
            `withdrawn replacement of '${exactContainerName}' may change only its runtime identity`,
            'EDGE_WITHDRAWAL_NOT_SUBSET',
        );
    }
    if (suppliedPolicy !== undefined) assertOwnToolDefaultsOnly(mutable.policy, suppliedPolicy, routeKeys);
    const predecessorDocument = loadCapturedGeneration(paths, active.selector.generation);
    const captured = collectCandidateSources(paths, {
        routing,
        agents,
        policy: suppliedPolicy === undefined ? mutable.bytes.policyBytes : suppliedPolicy,
        desired: mutable.bytes.desiredBytes,
        manifestBytes: { ...predecessorDocument.bytes.manifestBytes, ...targetedPublication?.manifestBytes },
    });
    // Reopening grants nothing beyond the predecessor except the rotated
    // identity: compiled authority is identical once that identity is mapped
    // back to the one it replaces.
    const rotated = String(agents[exactContainerName].instanceId || '');
    const rotatedGeneration = String(agents[exactContainerName].enableGeneration || '');
    const previous = before[exactContainerName];
    const restoreIdentity = (value) => JSON.parse(JSON.stringify(value), (_key, field) => (
        isPlainObject(field) && field.containerName === exactContainerName
            && field.instanceId === rotated && field.enableGeneration === rotatedGeneration
            ? { ...field, instanceId: String(previous.instanceId || ''), enableGeneration: String(previous.enableGeneration || '') }
            : field
    ));
    if (targetedPublication) {
        // A changed manifest of this runtime is published with it, and only its
        // own authority may differ.
        assertTargetOnlyAuthority(active.generation, capturedGenerationSnapshot(captured, 'error'), targetedPublication);
    } else if (stableStringify(restoreIdentity(captured.compiled)) !== stableStringify(active.generation.compiled)) {
        throw edgeError(
            `withdrawn replacement of '${exactContainerName}' changes compiled authority`,
            'EDGE_WITHDRAWAL_NOT_SUBSET',
        );
    }
    persistCapturedGeneration(paths, captured, options);
    const generation = capturedGenerationSnapshot(captured, 'error');
    const preparationLease = createPreparationLease(
        paths,
        captured,
        reason || `edge-generation-prepare-withdrawn:${exactContainerName}`,
        { mode: 'withdrawn', selector: active.selector, pinnedManifests: Boolean(targetedPublication) },
    );
    return { selector: active.selector, generation, paths, preparationLease };
}

/** Whether a preparation lease keeps its exact active predecessor selected. */
export function isActiveBoundPreparationLease(lease) {
    return ACTIVE_BOUND_LEASE_MODES.has(String(lease?.mode || ''));
}

export function abortEdgeRoutingPreparation(preparationLease, options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const { capability: applyLockCapability, release } = acquireApplyLockCapability(paths, options);
    try {
        const current = assertPreparationLeaseForApply(paths, preparationLease);
        if (!current) throw edgeError('no edge lifecycle preparation is outstanding', 'EDGE_PREPARATION_STALE');
        if (ACTIVE_BOUND_LEASE_MODES.has(current.mode)) {
            // The active predecessor stays selected. A withdrawn candidate's
            // routes therefore stay withdrawn until a later proven commit, and
            // a candidate its holder wrote into the mutable sources is dropped.
            assertPreparedSelectorStillSelected(paths, current);
            if (current.mode === 'withdrawn') restoreWithdrawnPredecessorSources(paths, current);
            const selector = readSelector(paths);
            removePreparationLease(paths, current);
            return { selector: deepFreeze(selector), paths };
        }
        const selector = inactivateEdgeRoutingGeneration(
            options.reason || 'edge-lifecycle-preparation-aborted',
            { ...options, applyLockCapability, preserveSelectedGeneration: true },
        );
        removePreparationLease(paths, current);
        return { selector, paths };
    } finally {
        release();
    }
}

export function applyEdgeDesiredStateFile(candidateFile, options = {}) {
    return applyEdgeRoutingGeneration({
        ...options,
        reason: options.reason || 'operator-edge-desired-apply',
        desiredCandidateFile: candidateFile,
    });
}

/**
 * Compile a desired-state candidate against the workspace's current routing,
 * policy, agent and manifest sources under the edge apply lock, writing
 * nothing. A coordinator validates its successor bytes with this before it
 * replaces any authority, because a failed apply leaves the selector
 * inactive. Any compile error throws; success returns the would-be generation.
 */
export function validateEdgeDesiredCandidate(bytes, options = {}) {
    if (!Buffer.isBuffer(bytes) && typeof bytes !== 'string') {
        throw edgeError('edge desired candidate must be bytes', 'EDGE_DESIRED_CANDIDATE_INVALID');
    }
    const candidate = Buffer.from(bytes);
    if (candidate.length > EDGE_DESIRED_CANDIDATE_MAX_BYTES) {
        throw edgeError(
            `edge desired candidate exceeds ${EDGE_DESIRED_CANDIDATE_MAX_BYTES} bytes`,
            'EDGE_DESIRED_CANDIDATE_TOO_LARGE',
        );
    }
    const paths = resolveEdgeGenerationPaths(options);
    const { release } = acquireApplyLockCapability(paths, options);
    try {
        const captured = collectCandidateSources(paths, { desired: candidate });
        buildGenerationDocument(captured);
        return deepFreeze({
            generation: captured.generation,
            desiredDigest: sourceDigest(candidate),
            hostnames: Object.keys(captured.desired.hosts).sort(),
            publicationMode: captured.compiled.publication?.mode || '',
        });
    } finally {
        release();
    }
}

// A generation binds the public hosts the Box was created with.
function routerPublicHostsMatchRuntime(generation) {
    if (!Array.isArray(generation?.routerPublicHosts)) return false;
    try {
        return serializePublicRouterHosts(capturePublicRouterHosts())
            === serializePublicRouterHosts(generation.routerPublicHosts);
    } catch (_) {
        return false;
    }
}

// Verified active-generation cache. A generation id is a content digest and
// every field reconstructGeneration() returns is bound to that digest or copied
// from the selector's generation and publicationState, so one verified object
// serves every later call for the same (generationsDir, id, publicationState).
// Each call still reads and validates the selector, compares the generation
// file's lstat stamp (a deleted, replaced or rewritten file is re-verified
// exactly as before) and re-checks the runtime bindings. Errors are never
// cached, and the activationId is not part of the key: lease holders compare it
// against a freshly read selector.
const ACTIVE_GENERATION_CACHE_LIMIT = 4;
const activeGenerationCache = new Map();
// Provenance stays with a caller's immutable route even after cache eviction.
// Keep it outside the serialized generation and release it with the route.
const verifiedRouteOrigins = new WeakMap();

export function verifiedRouteOrigin(route) {
    return verifiedRouteOrigins.get(route);
}

const activeGenerationCacheCounters = { hits: 0, misses: 0, reconstructs: 0 };

function generationFileStamp(stat) {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function activeGenerationCacheStats() {
    return {
        size: activeGenerationCache.size,
        limit: ACTIVE_GENERATION_CACHE_LIMIT,
        hits: activeGenerationCacheCounters.hits,
        misses: activeGenerationCacheCounters.misses,
        reconstructs: activeGenerationCacheCounters.reconstructs,
    };
}

function resetActiveGenerationCache() {
    activeGenerationCache.clear();
    activeGenerationCacheCounters.hits = 0;
    activeGenerationCacheCounters.misses = 0;
    activeGenerationCacheCounters.reconstructs = 0;
}

function readVerifiedGenerationDocument(file, selector) {
    let document;
    try {
        document = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        throw edgeError(`active edge routing generation is corrupt: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
    activeGenerationCacheCounters.reconstructs += 1;
    try {
        return reconstructGeneration(document, selector);
    } catch (error) {
        if (error?.code === 'EDGE_GENERATION_CORRUPT') throw error;
        throw edgeError(`active edge routing generation is corrupt: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
}

function loadVerifiedActiveGeneration(paths, selector) {
    const file = generationFile(paths, selector.generation);
    const key = `${paths.generationsDir}\0${selector.generation}\0${selector.publicationState}`;
    let stamp = null;
    try {
        const stat = fs.lstatSync(file, { bigint: true });
        // A symlink or other non-regular file is never cached: its stamp does
        // not describe the bytes a read would return.
        if (stat.isFile()) stamp = generationFileStamp(stat);
    } catch (error) {
        activeGenerationCache.delete(key);
        throw edgeError(`active edge routing generation is corrupt: ${error?.message || error}`, 'EDGE_GENERATION_CORRUPT');
    }
    const cached = activeGenerationCache.get(key);
    if (cached && stamp !== null && cached.stamp === stamp) {
        activeGenerationCache.delete(key);
        activeGenerationCache.set(key, cached);
        activeGenerationCacheCounters.hits += 1;
        return cached.generation;
    }
    if (cached) activeGenerationCache.delete(key);
    activeGenerationCacheCounters.misses += 1;
    const generation = deepFreeze(readVerifiedGenerationDocument(file, selector));
    for (const [routeKey, route] of Object.entries(generation.routing.routes ?? {})) {
        verifiedRouteOrigins.set(route, Object.freeze({ generation: selector.generation, routeKey }));
    }
    if (stamp !== null) {
        activeGenerationCache.set(key, { stamp, generation });
        while (activeGenerationCache.size > ACTIVE_GENERATION_CACHE_LIMIT) {
            activeGenerationCache.delete(activeGenerationCache.keys().next().value);
        }
    }
    return generation;
}

function loadActiveGeneration(options, onSelectorMissing) {
    const paths = resolveEdgeGenerationPaths(options);
    const selector = readSelector(paths, onSelectorMissing);
    if (!selector) {
        const error = edgeError('edge routing generation is inactive', 'EDGE_GENERATION_INACTIVE');
        error.selectorUnverified = true;
        throw error;
    }
    if (selector.state !== 'active' || !selector.generation || !selector.activationId
        || !TOPOLOGY_STATES.has(selector.publicationState)) {
        throw edgeError('edge routing generation is inactive', 'EDGE_GENERATION_INACTIVE');
    }
    const generation = loadVerifiedActiveGeneration(paths, selector);
    if (generation.routerHostPort !== selectedRouterHostPort()) {
        throw edgeError(
            'active edge routing generation was compiled for a different physical Router host port; coordinated apply is required',
            'EDGE_GENERATION_RUNTIME_MISMATCH',
        );
    }
    if (generation.mediaHostPort !== selectedMediaHostPort()) {
        throw edgeError(
            'active edge routing generation was compiled for a different physical media host port; coordinated apply is required',
            'EDGE_GENERATION_RUNTIME_MISMATCH',
        );
    }
    if (!routerPublicHostsMatchRuntime(generation)) {
        throw edgeError(
            'active edge routing generation was compiled for different public Router hosts; coordinated apply is required',
            'EDGE_GENERATION_RUNTIME_MISMATCH',
        );
    }
    // The cached generation is already deeply frozen; only the per-call parts
    // are frozen here, because deepFreeze() has no already-frozen shortcut.
    return Object.freeze({ selector: deepFreeze(selector), generation, paths: deepFreeze(paths) });
}

export function loadActiveEdgeRoutingGeneration(options = {}) {
    return loadActiveGeneration(options);
}

/**
 * Prove that the mutable lifecycle inputs still contain the exact bytes used
 * by the active generation. Callers use this under the edge apply lock before
 * beginning a fail-closed mutation after asynchronous runtime work.
 */
export function assertActiveEdgeRoutingSourcesCurrent(options = {}) {
    const active = loadActiveEdgeRoutingGeneration(options);
    const captured = collectCapturedSources(active.paths, active.selector.generation);
    if (captured.generation !== active.selector.generation) {
        throw edgeError(
            'edge routing sources changed since the active generation was selected',
            'EDGE_GENERATION_SOURCE_CHANGED',
        );
    }
    return active;
}

/**
 * Validate the post-runtime route/registry candidate against the lifecycle
 * inputs used to launch the runtime, while allowing only the route locator and
 * runtime-only registry metadata excluded by lifecycleBindingDigest().
 * Returning the exact candidate digest lets the subsequent coordinated apply
 * reject any source race before it can publish a different generation.
 */
export function captureEdgeRoutingLifecycleMutationGeneration(active, options = {}) {
    const expected = active?.generation || active;
    if (!expected?.generation || !expected?.sourceDigests) {
        throw edgeError(
            'edge lifecycle mutation requires one validated active generation',
            'EDGE_GENERATION_INVALID',
        );
    }
    const paths = active?.paths || resolveEdgeGenerationPaths(options);
    const captured = collectCapturedSources(paths);
    if (lifecycleBindingDigest(captured) !== lifecycleBindingDigest(expected)) {
        throw edgeError(
            'edge lifecycle sources changed during runtime route activation',
            'EDGE_GENERATION_SOURCE_CHANGED',
        );
    }
    return captured.generation;
}

/**
 * Capture the exact digest of the complete mutable edge candidate while the
 * caller owns the apply lock. A later apply must supply this digest so a
 * competing source mutation cannot be committed accidentally after the short
 * mutation lock has been released for lifecycle work.
 */
export function captureEdgeRoutingCandidateGeneration(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    if (!hasApplyLockCapability(paths, options.applyLockCapability)) {
        throw edgeError(
            'edge candidate capture requires the exact live apply-lock capability',
            'EDGE_GENERATION_CAPABILITY_REQUIRED',
        );
    }
    return collectLeaseSources(paths, readPreparationLease(paths)).generation;
}

// The store paths a mutation is about to write must be exactly those of the
// workspace whose live apply lock the capability proves.
const STORE_BINDING_KEYS = Object.freeze([
    'root', 'edgeDir', 'applyLockFile', 'availabilityWitnessFile', 'availabilityStoreDir', 'availabilityPolicyFile',
]);

function assertStorePathsUnderApplyLock(lockPaths, capability, storePaths) {
    if (!hasApplyLockCapability(lockPaths, capability)) {
        throw edgeError(
            'hardware availability mutation requires the exact live apply-lock capability',
            'EDGE_GENERATION_CAPABILITY_REQUIRED',
        );
    }
    if (!storePaths || typeof storePaths !== 'object' || !STORE_BINDING_KEYS.every((key) => storePaths[key] === lockPaths[key])) {
        throw edgeError(
            'hardware availability mutation targets a store outside the workspace that holds the apply lock',
            'EDGE_GENERATION_CAPABILITY_REQUIRED',
        );
    }
}

/**
 * Assert that the caller holds the exact live apply lock for this workspace
 * and that `storePaths`, the resolved paths the store is about to write, are
 * under that same workspace. The hardware-availability store's mutations are
 * made only under it and call this as `assertApplyLock(paths)`.
 */
export function assertEdgeGenerationApplyLockCapability(options = {}) {
    assertStorePathsUnderApplyLock(resolveEdgeGenerationPaths(options), options.applyLockCapability, options.storePaths);
}

/**
 * Return the validated selector even while authorization is inactive. This is
 * intentionally narrower than loading a generation: coordinators use it only
 * to prove that a retry still refers to the exact selected candidate (or, for
 * an inactivated active generation, its exact predecessor).
 */
export function readEdgeRoutingSelection(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    const selector = readSelector(paths);
    if (!selector) {
        throw edgeError('edge routing selector is missing or corrupt', 'EDGE_GENERATION_CORRUPT');
    }
    return deepFreeze({ selector, paths });
}

/**
 * Observe who owns the outstanding preparation lease, or null. This grants
 * nothing: every retirement or apply still validates the lease under the
 * apply lock.
 */
export function readEdgeRoutingPreparationOwner(options = {}) {
    const lease = readPreparationLease(resolveEdgeGenerationPaths(options));
    return lease ? deepFreeze({ pid: lease.pid, reason: lease.reason, mode: lease.mode }) : null;
}

/** Whether a preparation owner's process provably stopped (never this process). */
export function edgePreparationOwnerStopped(owner) {
    const pid = Number(owner?.pid);
    return Number.isInteger(pid) && pid > 0 && pid !== process.pid && preparationOwnerStopped(pid);
}

// The hardware-availability resolver's output for one captured generation
// (M-NW-01 D2-S). Both lease families capture it and fence commit()/isCurrent()
// on its revision; a store that cannot be read fails the capture and the fence.
function resolveLeaseEffective(generation, options = {}) {
    return resolveEffectiveHardwareAvailability({
        generation,
        paths: resolveEdgeGenerationPaths(options),
        ...(options.runningDir ? { runningDir: options.runningDir } : {}),
        ...(options.fsApi ? { fsApi: options.fsApi } : {}),
    });
}

const selectorMissingObservation = Symbol('selector-missing');

export function isSelectorMissingObservation(observed) {
    return observed === selectorMissingObservation;
}

export function captureEdgeRoutingLease(options = {}) {
    const active = loadActiveEdgeRoutingGeneration(options);
    const generationId = active.selector.generation;
    const activationId = active.selector.activationId;
    const owner = options.expectedOwner
        ? assertRouterAttestationOwner(active.generation, options.expectedOwner, {
            mismatchCode: 'EDGE_GENERATION_STALE',
            mismatchMessage: 'active Router attestation owner does not match its immutable generation record',
        })
        : null;
    const effective = resolveLeaseEffective(active.generation, options);
    const observeCurrent = () => {
        let selectorMissing = false;
        try {
            const current = loadActiveGeneration(options, () => { selectorMissing = true; });
            if (current.selector.generation !== generationId) {
                return { id: current.selector.generation, activationId: current.selector.activationId };
            }
            return current.selector.activationId === activationId
                && resolveLeaseEffective(active.generation, options).revision === effective.revision;
        } catch (_) {
            return selectorMissing ? selectorMissingObservation : false;
        }
    };
    const isCurrent = () => observeCurrent() === true;
    return Object.freeze({
        id: generationId,
        activationId,
        snapshot: active.generation,
        effective,
        observeCurrent,
        ...(owner ? { owner } : {}),
        commit: isCurrent,
        isCurrent,
    });
}

export function captureEdgeRoutingObservationLease({ expectedGeneration, ...options } = {}) {
    const expected = String(expectedGeneration || '');
    if (!/^sha256:[a-f0-9]{64}$/.test(expected)) {
        throw edgeError(
            'Router authority observation requires one exact registered generation',
            'EDGE_GENERATION_INVALID',
        );
    }
    const paths = resolveEdgeGenerationPaths(options);
    const capture = () => {
        const selector = readSelector(paths);
        if (!selector || !selector.activationId) {
            throw edgeError(
                'registered Router authority observation generation is no longer selected',
                'EDGE_GENERATION_RACE',
            );
        }
        let generation;
        let preparationTransactionId = '';
        if (selector.generation === expected) {
            generation = selector.state === 'active'
                ? loadActiveEdgeRoutingGeneration(options).generation
                : loadGenerationById(paths, expected);
        } else {
            const preparationLease = readPreparationLease(paths);
            if (!ACTIVE_BOUND_LEASE_MODES.has(preparationLease?.mode)
                || preparationLease.preparedGeneration !== expected) {
                throw edgeError(
                    'registered Router authority observation generation is no longer selected',
                    'EDGE_GENERATION_RACE',
                );
            }
            assertPreparedSelectorStillSelected(paths, preparationLease);
            const prepared = loadCapturedGeneration(paths, expected);
            if (lifecycleBindingDigest(prepared.generation)
                !== preparationLease.lifecycleBindingDigest) {
                throw edgeError(
                    'registered Router authority observation preparation changed',
                    'EDGE_PREPARATION_SOURCE_CHANGED',
                );
            }
            generation = prepared.generation;
            preparationTransactionId = preparationLease.transactionId;
        }
        if (generation.routerHostPort !== selectedRouterHostPort()) {
            throw edgeError(
                'registered Router authority observation generation targets a different physical Router port',
                'EDGE_GENERATION_RUNTIME_MISMATCH',
            );
        }
        if (generation.mediaHostPort !== selectedMediaHostPort()) {
            throw edgeError(
                'registered Router authority observation generation targets a different physical media port',
                'EDGE_GENERATION_RUNTIME_MISMATCH',
            );
        }
        if (!routerPublicHostsMatchRuntime(generation)) {
            throw edgeError(
                'registered Router authority observation generation targets different public Router hosts',
                'EDGE_GENERATION_RUNTIME_MISMATCH',
            );
        }
        return { selector, generation, preparationTransactionId, effective: resolveLeaseEffective(generation, options) };
    };
    const initial = capture();
    const isCurrent = () => {
        try {
            const current = capture();
            return current.selector.state === initial.selector.state
                && current.selector.generation === initial.selector.generation
                && current.selector.activationId === initial.selector.activationId
                && current.selector.selectorDigest === initial.selector.selectorDigest
                && current.generation.generation === initial.generation.generation
                && current.preparationTransactionId === initial.preparationTransactionId
                && current.effective.revision === initial.effective.revision;
        } catch (_) {
            return false;
        }
    };
    return Object.freeze({
        id: expected,
        activationId: initial.selector.activationId,
        snapshot: initial.generation,
        effective: initial.effective,
        commit: isCurrent,
        isCurrent,
    });
}

const ROUTER_ATTESTATION_CHECKPOINTS = Object.freeze([
    'post-observation',
    'pre-credentials',
    'pre-runtime',
    'post-inspection',
]);

function assertRouterAttestationOwner(generation, expectedOwner, {
    mismatchCode,
    mismatchMessage,
} = {}) {
    const owner = Object.freeze({
        containerName: String(expectedOwner?.containerName || '').trim(),
        principal: String(expectedOwner?.principal || '').trim(),
        instanceId: String(expectedOwner?.instanceId || '').trim(),
        enableGeneration: String(expectedOwner?.enableGeneration || '').trim(),
    });
    if (Object.values(owner).some((value) => !value)) {
        throw edgeError(
            'Router attestation requires one complete exact runtime owner',
            'EDGE_GENERATION_INVALID',
        );
    }
    const record = generation?.agents?.[owner.containerName];
    const recordPrincipal = record
        ? `agent:${String(record.repoName || '')}/${String(record.agentName || '')}`
        : '';
    if (!record || record.type !== 'agent'
        || recordPrincipal !== owner.principal
        || String(record.instanceId || '') !== owner.instanceId
        || String(record.enableGeneration || '') !== owner.enableGeneration) {
        throw edgeError(
            mismatchMessage || 'Router attestation owner does not match its immutable generation record',
            mismatchCode || 'EDGE_GENERATION_STALE',
        );
    }
    return owner;
}

function preparedRouterAttestationSnapshot(paths, preparationLease, expectedOwner) {
    const current = assertPreparationLeaseForApply(paths, preparationLease);
    assertPreparedSelectorStillSelected(paths, current);
    const prepared = ACTIVE_BOUND_LEASE_MODES.has(current.mode)
        ? loadCapturedGeneration(paths, current.preparedGeneration)
        : null;
    const generation = prepared?.generation
        || loadGenerationById(paths, current.preparedGeneration);
    const captured = prepared
        ? { ...generation, bytes: prepared.bytes }
        : collectCapturedSources(paths);
    if (lifecycleBindingDigest(captured) !== current.lifecycleBindingDigest) {
        throw edgeError(
            'prepared Router attestation lifecycle sources changed before its checkpoint',
            'EDGE_PREPARATION_SOURCE_CHANGED',
        );
    }
    if (prepared && !current.pinnedManifests) {
        const liveManifests = collectCandidateSources(paths, {
            routing: prepared.bytes.routingBytes,
            policy: prepared.bytes.policyBytes,
            desired: prepared.bytes.desiredBytes,
            agents: prepared.bytes.agentsBytes,
        });
        if (stableStringify(sourceDigests(liveManifests).manifests)
            !== stableStringify(generation.sourceDigests.manifests)) {
            throw edgeError(
                'prepared Router attestation manifest bytes changed before its checkpoint',
                'EDGE_PREPARATION_SOURCE_CHANGED',
            );
        }
    }
    const owner = assertRouterAttestationOwner(generation, expectedOwner, {
        mismatchCode: 'EDGE_PREPARATION_STALE',
        mismatchMessage: 'prepared Router attestation owner does not match its immutable generation record',
    });
    return Object.freeze({
        current,
        generation,
        owner,
    });
}

function capturePreparedRouterAttestationLease(options) {
    const paths = resolveEdgeGenerationPaths(options);
    const expectedOwner = options.expectedOwner;
    const initial = withEdgeGenerationApplyLock(
        () => preparedRouterAttestationSnapshot(
            paths,
            options.preparationLease,
            expectedOwner,
        ),
        { ...options, preparationLease: options.preparationLease },
    );
    const isCurrent = () => {
        try {
            const current = withEdgeGenerationApplyLock(
                () => preparedRouterAttestationSnapshot(
                    paths,
                    options.preparationLease,
                    expectedOwner,
                ),
                { ...options, preparationLease: options.preparationLease },
            );
            return current.current.transactionId === initial.current.transactionId
                && current.generation.generation === initial.generation.generation;
        } catch (_) {
            return false;
        }
    };
    return Object.freeze({
        id: initial.generation.generation,
        activationId: initial.current.selectorActivationId,
        transactionId: initial.current.transactionId,
        snapshot: initial.generation,
        owner: initial.owner,
        commit: isCurrent,
        isCurrent,
    });
}

export function createRouterAttestationGenerationLease(options = {}) {
    const lease = options.preparationLease
        ? capturePreparedRouterAttestationLease(options)
        : captureEdgeRoutingLease(options);
    let checkpointIndex = 0;
    const checkpoint = (name) => {
        const expected = ROUTER_ATTESTATION_CHECKPOINTS[checkpointIndex];
        if (name !== expected) {
            throw edgeError(
                `Router attestation generation checkpoint '${name}' is out of order; expected '${expected || 'none'}'`,
                'EDGE_GENERATION_CHECKPOINT_INVALID',
            );
        }
        if (lease.commit() !== true) {
            throw edgeError(
                `edge routing generation changed at Router attestation checkpoint '${name}'`,
                'EDGE_GENERATION_RACE',
            );
        }
        checkpointIndex += 1;
        return true;
    };
    return Object.freeze({
        id: lease.id,
        activationId: lease.activationId,
        ...(lease.transactionId ? { transactionId: lease.transactionId } : {}),
        snapshot: lease.snapshot,
        ...(lease.owner ? { owner: lease.owner } : {}),
        // attestRouterAuthority owns the first checkpoint through its existing
        // generationLease.commit() contract.
        commit: () => checkpoint('post-observation'),
        checkpoint,
        isCurrent: () => lease.isCurrent(),
        get complete() { return checkpointIndex === ROUTER_ATTESTATION_CHECKPOINTS.length; },
    });
}

export function readCurrentEdgeTopology(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    let document;
    try {
        document = JSON.parse(fs.readFileSync(paths.topologyCurrentFile, 'utf8'));
    } catch (error) {
        throw edgeError(`edge topology is unavailable: ${error?.message || error}`, 'EDGE_TOPOLOGY_INVALID');
    }
    if (!isPlainObject(document)
        || !TOPOLOGY_STATES.has(document.state)
        || !Number.isSafeInteger(document.publicationGeneration) || document.publicationGeneration < 1
        || !/^sha256:[a-f0-9]{64}$/.test(String(document.configurationGeneration || ''))
        || !/^sha256:[a-f0-9]{64}$/.test(String(document.authorizationGeneration || ''))) {
        throw edgeError('edge topology has an unsupported or invalid schema', 'EDGE_TOPOLOGY_INVALID');
    }
    try {
        parseRouterOriginList(document.routerOrigins);
    } catch (_) {
        throw edgeError('edge topology Router origins are invalid', 'EDGE_TOPOLOGY_INVALID');
    }
    return deepFreeze(document);
}

export function edgeRuntimeEnvironment(networkMode, options = {}) {
    const mode = String(networkMode || '').trim().toLowerCase();
    if (mode === 'none') return {};
    const paths = resolveEdgeGenerationPaths(options);
    const host = mode === 'host' ? '127.0.0.1' : 'host.containers.internal';
    return {
        PLOINKY_EDGE_TOPOLOGY_FILE: mode === 'host' ? paths.topologyCurrentFile : EDGE_TOPOLOGY_CONTAINER_FILE,
        PLOINKY_ROUTER_URL: `http://${host}:8080`,
        PLOINKY_ROUTER_AUTHORITY: `127.0.0.1:${selectedRouterHostPort()}`,
        PLOINKY_INTERNAL_ROUTER_URL: `http://${host}:8081`,
    };
}

export function edgeTopologyMount(options = {}) {
    const paths = resolveEdgeGenerationPaths(options);
    return { source: paths.topologyDir, target: EDGE_TOPOLOGY_CONTAINER_DIR, readOnly: true };
}

export function assertHostModeGenerationCapability({
    agentId,
    instanceId,
    enableGeneration,
    routeKey,
    containerName,
}, options = {}) {
    const requestedOwner = Object.freeze({
        agentId: String(agentId || ''),
        instanceId: String(instanceId || ''),
        enableGeneration: String(enableGeneration || ''),
        routeKey: String(routeKey || ''),
        containerName: String(containerName || ''),
    });
    if (Object.values(requestedOwner).some((value) => !value)) {
        throw edgeError('host network mode requires a complete exact runtime owner', 'HOST_MODE_CAPABILITY_DENIED');
    }
    if (options.preparedCapability !== undefined) {
        const prepared = PREPARED_HOST_MODE_CAPABILITIES.get(options.preparedCapability);
        let selectorCurrent = false;
        if (ACTIVE_BOUND_LEASE_MODES.has(prepared?.preparationLease?.mode)) {
            try {
                const current = assertPreparationLeaseForApply(prepared.paths, prepared.preparationLease);
                assertPreparedSelectorStillSelected(prepared.paths, current);
                selectorCurrent = true;
            } catch (_) {}
        } else if (prepared) {
            selectorCurrent = selectorMatchesInactiveApply(prepared.paths, prepared.selector);
        }
        const matches = prepared
            && prepared.owner.agentId === requestedOwner.agentId
            && prepared.owner.instanceId === requestedOwner.instanceId
            && prepared.owner.enableGeneration === requestedOwner.enableGeneration
            && prepared.owner.routeKey === requestedOwner.routeKey
            && prepared.owner.containerName === requestedOwner.containerName
            && selectorCurrent;
        if (!matches) {
            throw edgeError('host network mode requires an exact prepared-generation capability', 'HOST_MODE_CAPABILITY_DENIED');
        }
        return prepared.generation;
    }
    const active = loadActiveEdgeRoutingGeneration(options);
    const matches = active.generation.compiled.security.hostNetworkCapabilities.some((entry) => (
        entry.agentId === requestedOwner.agentId
        && entry.instanceId === requestedOwner.instanceId
        && entry.enableGeneration === requestedOwner.enableGeneration
        && entry.routeKey === requestedOwner.routeKey
        && entry.containerName === requestedOwner.containerName
    ));
    if (!matches) throw edgeError('host network mode requires an exact active-generation capability', 'HOST_MODE_CAPABILITY_DENIED');
    return active.selector.generation;
}

function pairedRouteForPrincipal(snapshot, agentId) {
    return Object.entries(snapshot?.routing?.routes || {}).find(([, route]) => (
        route?.canary && `agent:${route.repo}/${route.agent}` === agentId
    ));
}

function registeredPrimaryIdentity(snapshot, agentId, pair) {
    for (const [containerName, record] of Object.entries(snapshot?.agents || {})) {
        if (!record || record.type !== 'agent' || isCanaryRecord(record)) continue;
        if (pair && containerName !== pair[1].container) continue;
        const principal = `agent:${String(record.repoName || '').trim()}/${String(record.agentName || '').trim()}`;
        if (principal !== agentId) continue;
        return {
            agentId: principal,
            instanceId: String(record.instanceId || containerName),
            enableGeneration: String(record.enableGeneration || ''),
            routeKey: pair?.[0] ?? String(record.alias || record.agentName || ''),
        };
    }
    return null;
}

export function currentEnabledAgentIdentity(snapshot, agentId) {
    const wanted = String(agentId || '').trim();
    return registeredPrimaryIdentity(snapshot, wanted, pairedRouteForPrincipal(snapshot, wanted));
}

export function resolvePrivateCallerIdentity(snapshot, { agentId, instanceId, enableGeneration }) {
    const matches = (identity) => identity?.instanceId === instanceId && identity?.enableGeneration === enableGeneration;
    const pair = pairedRouteForPrincipal(snapshot, agentId);
    if (pair) {
        const [routeKey, route] = pair;
        if (route.disabled) return null;
        const members = resolvePrivateRouteMembers({ routeKey, route, agent: `${route.repo}/${route.agent}` }, snapshot.agents);
        return members.find(matches) || null;
    }
    const primary = registeredPrimaryIdentity(snapshot, agentId);
    return primary && matches(primary) ? primary : null;
}

// Whether the principal has any enabled identity at all, so a caller whose
// tuple matches none of them is told its assertion is stale, as before.
export function principalHasEnabledIdentity(snapshot, agentId) {
    const pair = pairedRouteForPrincipal(snapshot, agentId);
    if (pair) return !pair[1].disabled;
    return Boolean(registeredPrimaryIdentity(snapshot, agentId)?.enableGeneration);
}

export function defaultEdgeDesiredStateBytes() {
    return Buffer.from(EMPTY_DESIRED_BYTES);
}

export const __testables = Object.freeze({
    activeGenerationCacheStats,
    resetActiveGenerationCache,
});

export default {
    abortEdgeRoutingPreparation,
    applyEdgeRoutingGeneration,
    commitAdditiveEdgeRoutingGeneration,
    commitWithdrawalEdgeRoutingGeneration,
    captureEdgeRoutingLease,
    captureEdgeRoutingObservationLease,
    createRouterAttestationGenerationLease,
    edgeRuntimeEnvironment,
    edgeTopologyMount,
    inactivateEdgeRoutingGeneration,
    initializeFreshEdgeRoutingSources,
    assertActiveEdgeRoutingSourcesCurrent,
    captureEdgeRoutingLifecycleMutationGeneration,
    captureEdgeRoutingCandidateGeneration,
    loadActiveEdgeRoutingGeneration,
    readEdgeRoutingSelection,
    prepareAdditiveEdgeRoutingGeneration,
    prepareEdgeRoutingGeneration,
    prepareHostModeCapabilityForInactiveGeneration,
    prepareWithdrawnReplacementEdgeRoutingGeneration,
    readCurrentEdgeTopology,
    resolveEdgeGenerationPaths,
    withEdgeGenerationApplyLock,
};
