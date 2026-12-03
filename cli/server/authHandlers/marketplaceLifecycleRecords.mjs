import nodeFs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { CONTROLLER_STATE_DIR } from '../../utils/config.js';
import { MARKETPLACE_LIFECYCLE_ACTIONS, lifecycleTargetKey } from './marketplaceAgentLifecycle.mjs';

// The last Restart or Reinstall of each enabled instance, for the Marketplace
// row of an administrator. One record per repository, agent and alias, kept in
// memory and mirrored to a controller state file so a Router respawn keeps it.
// Writes are asynchronous, one at a time, and never fail the operation they
// describe; a missing or unreadable file starts empty.

export const MARKETPLACE_LIFECYCLE_RECORDS_FILE = path.join(CONTROLLER_STATE_DIR, 'marketplace-lifecycle-actions.json');
export const MARKETPLACE_LIFECYCLE_RECORDS_LIMIT = 256;
const SCHEMA = 1;

const AGENT_REF = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const ALIAS = /^[a-zA-Z0-9_.-]{0,128}$/;
const OPERATION = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const CODE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ACTOR_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const CALLER = /^agent:[^/\s:]{1,128}\/[^/\s:]{1,128}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

/** Display text of at most `max` characters with no control characters, or ''. */
export function boundedDisplayText(value, max) {
    if (typeof value !== 'string') return '';
    const text = value.trim();
    if (!text || CONTROL.test(text) || [...text].length > max) return '';
    return text;
}

function sanitizeActor(actor) {
    if (!actor || typeof actor !== 'object') return null;
    if (actor.kind === 'agent') {
        if (!CALLER.test(String(actor.via || ''))) return null;
        const id = typeof actor.id === 'string' && ACTOR_ID.test(actor.id) ? actor.id : '';
        const label = boundedDisplayText(actor.label, 64);
        return { kind: 'agent', via: actor.via, ...(id ? { id } : {}), ...(label ? { label } : {}) };
    }
    if (actor.kind === 'admin') {
        const user = boundedDisplayText(actor.user, 128);
        return { kind: 'admin', ...(user ? { user } : {}) };
    }
    return null;
}

/** The stored shape of one record, or null when any required field is invalid. */
export function sanitizeLifecycleRecord(value) {
    if (!value || typeof value !== 'object') return null;
    const action = String(value.action || '');
    if (!Object.hasOwn(MARKETPLACE_LIFECYCLE_ACTIONS, action)) return null;
    if (value.result !== 'succeeded' && value.result !== 'failed') return null;
    const at = typeof value.at === 'string' && !Number.isNaN(Date.parse(value.at)) ? new Date(value.at).toISOString() : '';
    if (!at) return null;
    const actor = sanitizeActor(value.actor);
    if (!actor) return null;
    const operation = typeof value.operation === 'string' && OPERATION.test(value.operation) ? value.operation.toLowerCase() : '';
    const code = value.result === 'failed' && typeof value.code === 'string' && CODE.test(value.code) ? value.code : '';
    return { ...(operation ? { operation } : {}), action, result: value.result, ...(code ? { code } : {}), at, actor };
}

function targetOf(value) {
    const agentRef = String(value?.agentRef || '');
    const alias = String(value?.alias || '');
    return AGENT_REF.test(agentRef) && ALIAS.test(alias) ? { agentRef, alias } : null;
}

/**
 * The record store. `fs` needs `readFileSync` for the one lazy load and
 * `promises.{mkdir, writeFile, rename, rm}` for the mirror; `warn` receives a
 * short message without file content.
 */
export function createMarketplaceLifecycleRecords({
    file = MARKETPLACE_LIFECYCLE_RECORDS_FILE,
    fs = nodeFs,
    maxEntries = MARKETPLACE_LIFECYCLE_RECORDS_LIMIT,
    warn = (message) => console.warn(message),
} = {}) {
    let records = null;
    let queue = Promise.resolve();

    const load = () => {
        if (records) return records;
        records = new Map();
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        } catch (error) {
            warn(error?.code === 'ENOENT'
                ? '[marketplace] no lifecycle records saved yet; starting empty'
                : `[marketplace] lifecycle records unreadable (${error?.code || 'error'}); starting empty`);
            return records;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (_) {
            warn('[marketplace] lifecycle records are not valid JSON; starting empty');
            return records;
        }
        if (parsed?.schema !== SCHEMA || !Array.isArray(parsed.records)) {
            warn('[marketplace] lifecycle records have an unknown shape; starting empty');
            return records;
        }
        for (const entry of parsed.records.slice(-maxEntries)) {
            const target = targetOf(entry);
            const record = target ? sanitizeLifecycleRecord(entry.record) : null;
            if (record) records.set(lifecycleTargetKey(target), { ...target, record });
        }
        return records;
    };

    const write = async () => {
        const body = `${JSON.stringify({ schema: SCHEMA, records: [...load().values()] }, null, 2)}\n`;
        const temp = `${file}.${randomUUID()}.tmp`;
        try {
            await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            await fs.promises.writeFile(temp, body, { mode: 0o600, flag: 'wx' });
            await fs.promises.rename(temp, file);
        } catch (error) {
            warn(`[marketplace] lifecycle record not saved (${error?.code || 'error'}); kept in memory`);
            try { await fs.promises.rm(temp, { force: true }); } catch (_) { /* nothing to remove */ }
        }
    };

    return {
        /** The last record of one instance, or null. */
        get(target) {
            const key = targetOf(target);
            const entry = key ? load().get(lifecycleTargetKey(key)) : null;
            return entry ? structuredClone(entry.record) : null;
        },
        /** Store the last record of one instance and queue its mirror. Never throws. */
        record(target, value) {
            try {
                const key = targetOf(target);
                const record = key ? sanitizeLifecycleRecord(value) : null;
                if (!record) return null;
                const map = load();
                const id = lifecycleTargetKey(key);
                map.delete(id);
                map.set(id, { ...key, record });
                while (map.size > maxEntries) map.delete(map.keys().next().value);
                queue = queue.then(write, write).catch(() => {});
                return structuredClone(record);
            } catch (_) {
                return null;
            }
        },
        /** Resolves once every queued write, including one queued meanwhile, has finished. */
        async flush() {
            let current;
            do {
                current = queue;
                await current;
            } while (current !== queue);
        },
    };
}
