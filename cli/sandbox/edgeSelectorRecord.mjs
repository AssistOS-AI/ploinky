import crypto from 'node:crypto';

// The sealed edge selector (`.ploinky/data/edge-routing/active.json`) as a
// pure value: its parser and identity helpers. The in-Box edge generation and
// the host activation recovery read the same file, so both use this module.
// It imports only Node built-ins: the host loads it without the in-Box CLI.

export const EDGE_SELECTOR_SCHEMA_VERSION = 1;
export const ACTIVATION_LINEAGE_SCHEMA_VERSION = 1;
export const ACTIVATION_LINEAGE_FILENAME = 'active-lineage.json';

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const OPERATION_ID_PATTERN = /^[0-9a-f]{32}$/;
const LINEAGE_KEYS = Object.freeze([
    'schemaVersion',
    'rootOperationId',
    'rootSelector',
    'activeGeneration',
    'currentSelector',
    'lineageDigest',
]);

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function stableValue(value) {
    if (Array.isArray(value)) return value.map(stableValue);
    if (isPlainObject(value)) {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
    }
    return value;
}

function selectorBodyDigest(body) {
    return `sha256:${crypto.createHash('sha256').update(Buffer.from(JSON.stringify(stableValue(body)))).digest('hex')}`;
}

/** Seal a selector body with its digest, exactly as the edge generation does. */
export function sealEdgeSelector(body) {
    return { ...body, selectorDigest: selectorBodyDigest(body) };
}

/**
 * Validate a parsed selector document. Returns the selector, or null for
 * anything that is not one sealed selector of this schema.
 */
export function validateSealedEdgeSelector(selector) {
    if (!isPlainObject(selector) || selector.schemaVersion !== EDGE_SELECTOR_SCHEMA_VERSION) return null;
    if (!['active', 'inactive'].includes(selector.state)) return null;
    const allowed = selector.state === 'active'
        ? new Set([
            'schemaVersion',
            'state',
            'generation',
            'publicationState',
            'activationId',
            'activatedAt',
            'selectorDigest',
        ])
        : new Set([
            'schemaVersion',
            'state',
            'generation',
            'previousGeneration',
            'reason',
            'activationId',
            'changedAt',
            'selectorDigest',
        ]);
    if (Object.keys(selector).some((key) => !allowed.has(key))) return null;
    if (selector.state === 'active' && !DIGEST_PATTERN.test(String(selector.generation || ''))) return null;
    if (selector.state === 'inactive'
        && ((selector.generation !== undefined
            && !DIGEST_PATTERN.test(String(selector.generation || '')))
            || (selector.previousGeneration
                && !DIGEST_PATTERN.test(String(selector.previousGeneration))))) return null;
    const { selectorDigest, ...body } = selector;
    if (selectorDigest !== selectorBodyDigest(body)) return null;
    return selector;
}

/** Parse selector text; null when it is not one valid sealed selector. */
export function parseSealedEdgeSelector(text) {
    try {
        return validateSealedEdgeSelector(JSON.parse(text));
    } catch (_) {
        return null;
    }
}

/** The four fields that identify one selector publication, or null. */
export function selectorIdentity(selector) {
    if (!isPlainObject(selector) || !['active', 'inactive'].includes(selector.state)) return null;
    return Object.freeze({
        state: selector.state,
        generation: selector.generation ?? null,
        activationId: String(selector.activationId ?? ''),
        selectorDigest: String(selector.selectorDigest ?? ''),
    });
}

/** Whether two selectors (or identities) name the same publication. */
export function sameSelectorIdentity(left, right) {
    const a = selectorIdentity(left);
    const b = selectorIdentity(right);
    return Boolean(a && b && a.state === b.state && a.generation === b.generation
        && a.activationId === b.activationId && a.selectorDigest === b.selectorDigest);
}

function validIdentityRecord(value, { states = ['active', 'inactive'] } = {}) {
    if (!isPlainObject(value)) return false;
    const keys = Object.keys(value);
    if (keys.length !== 4 || !['state', 'generation', 'activationId', 'selectorDigest'].every((key) => Object.hasOwn(value, key))) {
        return false;
    }
    return states.includes(value.state)
        && (value.generation === null || DIGEST_PATTERN.test(String(value.generation)))
        && (value.state !== 'active' || value.generation !== null)
        && typeof value.activationId === 'string' && value.activationId.length > 0 && value.activationId.length <= 64
        && DIGEST_PATTERN.test(String(value.selectorDigest));
}

/** Seal an activation lineage body with its digest and verify its schema. */
export function sealActivationLineage(body) {
    const sealed = { ...body, lineageDigest: selectorBodyDigest(body) };
    if (!validateSealedActivationLineage(sealed)) {
        throw new Error('Invalid activation lineage record');
    }
    return sealed;
}

/**
 * Validate a parsed activation lineage document. Returns the lineage, or null
 * for anything that is not one sealed lineage record of this schema.
 */
export function validateSealedActivationLineage(lineage) {
    if (!isPlainObject(lineage) || lineage.schemaVersion !== ACTIVATION_LINEAGE_SCHEMA_VERSION) return null;
    const keys = Object.keys(lineage);
    if (keys.length !== LINEAGE_KEYS.length || !LINEAGE_KEYS.every((key) => Object.hasOwn(lineage, key))) return null;
    if (!validIdentityRecord(lineage.currentSelector)) return null;
    if (lineage.rootOperationId === null) {
        if (lineage.rootSelector !== null || lineage.activeGeneration !== null) return null;
    } else {
        if (typeof lineage.rootOperationId !== 'string' || !OPERATION_ID_PATTERN.test(lineage.rootOperationId)) return null;
        if (!validIdentityRecord(lineage.rootSelector, { states: ['active'] })) return null;
        if (typeof lineage.activeGeneration !== 'string' || !DIGEST_PATTERN.test(lineage.activeGeneration)) return null;
        if (lineage.currentSelector.state === 'active' && lineage.currentSelector.generation !== lineage.activeGeneration) {
            return null;
        }
    }
    const { lineageDigest, ...body } = lineage;
    if (lineageDigest !== selectorBodyDigest(body)) return null;
    return lineage;
}

/** Parse lineage text; null when it is not one valid sealed lineage record. */
export function parseSealedActivationLineage(text) {
    try {
        return validateSealedActivationLineage(JSON.parse(text));
    } catch (_) {
        return null;
    }
}

/** Whether a validated lineage binds `currentSelector` to `operationId` and `rootSelector`. */
export function matchesActivationLineage(lineage, { operationId, rootSelector, currentSelector } = {}) {
    return Boolean(
        lineage
        && typeof operationId === 'string' && OPERATION_ID_PATTERN.test(operationId)
        && lineage.rootOperationId === operationId
        && sameSelectorIdentity(lineage.rootSelector, rootSelector)
        && sameSelectorIdentity(lineage.currentSelector, currentSelector),
    );
}
