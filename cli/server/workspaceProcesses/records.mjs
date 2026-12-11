import crypto from 'node:crypto';

// The numbered record log of one sampler run (one epoch): a five-minute replay buffer and live delivery. Every record
// carries the epoch (`e`), a sequence number (`s`) and the time (`at`). A record can be tagged with the owner whose data
// it holds, so that switching an agent off can drop exactly that agent's records from the buffer.

export const REPLAY_WINDOW_MS = 5 * 60_000;
export const MAX_BUFFERED_RECORDS = 200_000;
export const MAX_BYTES_PER_OWNER = 16 * 1024 * 1024;

export function newEpoch(randomBytes = crypto.randomBytes) {
    return randomBytes(8).toString('hex');
}

// Parses a cursor given as `<epoch>.<sequence>` or as { epoch, seq }. Returns null for anything else.
export function parseCursor(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'object') {
        const seq = Number(value.seq);
        return typeof value.epoch === 'string' && /^[0-9a-f]{1,64}$/.test(value.epoch) && Number.isSafeInteger(seq) && seq >= 0
            ? { epoch: value.epoch, seq } : null;
    }
    const match = /^([0-9a-f]{1,64})\.(\d{1,15})$/.exec(String(value));
    return match ? { epoch: match[1], seq: Number(match[2]) } : null;
}

export function createRecordLog({
    epoch, now, retentionMs = REPLAY_WINDOW_MS, maxRecords = MAX_BUFFERED_RECORDS, maxBytesPerOwner = MAX_BYTES_PER_OWNER,
}) {
    const entries = [];
    const ownerBytes = new Map();
    const listeners = new Set();
    let head = 0;
    let trimmedThrough = 0;

    function deliver(record) {
        for (const listener of [...listeners]) {
            try {
                listener(record);
            } catch {
                listeners.delete(listener);
            }
        }
    }

    function forget(entry) {
        if (entry.owner === null) return;
        const left = (ownerBytes.get(entry.owner) || 0) - entry.bytes;
        if (left > 0) ownerBytes.set(entry.owner, left); else ownerBytes.delete(entry.owner);
    }

    function trim(at = now()) {
        let drop = 0;
        while (drop < entries.length && (at - entries[drop].record.at > retentionMs || entries.length - drop > maxRecords)) drop += 1;
        if (drop) {
            trimmedThrough = Math.max(trimmedThrough, entries[drop - 1].record.s);
            for (let index = 0; index < drop; index += 1) forget(entries[index]);
            entries.splice(0, drop);
        }
    }

    // One owner may hold only so many bytes of the buffer: its oldest records go first. A cursor older than a dropped record
    // can no longer be caught up exactly, so the dropped sequence number counts as trimmed.
    function enforceOwnerLimit(owner) {
        if ((ownerBytes.get(owner) || 0) <= maxBytesPerOwner) return;
        for (let index = 0; index < entries.length && (ownerBytes.get(owner) || 0) > maxBytesPerOwner * 0.8; index += 1) {
            const entry = entries[index];
            if (entry.owner !== owner) continue;
            trimmedThrough = Math.max(trimmedThrough, entry.record.s);
            forget(entry);
            entries.splice(index, 1);
            index -= 1;
        }
    }

    return {
        epoch,
        get head() { return head; },
        get trimmedThrough() { return trimmedThrough; },
        get size() { return entries.length; },
        bytesOf: (owner) => ownerBytes.get(owner) || 0,
        append(type, fields = {}, { owner = null } = {}) {
            head += 1;
            const at = now();
            const record = { t: type, e: epoch, s: head, at, ...fields };
            const bytes = owner === null ? 0 : JSON.stringify(record).length;
            entries.push({ record, owner, bytes });
            if (owner !== null) {
                ownerBytes.set(owner, (ownerBytes.get(owner) || 0) + bytes);
                enforceOwnerLimit(owner);
            }
            deliver(record);
            trim(at);
            return record;
        },
        trim,
        clear() {
            entries.length = 0;
            ownerBytes.clear();
            listeners.clear();
            trimmedThrough = head;
        },
        // True when every record after `seq` is still buffered, so a subscriber at `seq` can be caught up exactly.
        canReplayFrom(seq) {
            return Number.isSafeInteger(seq) && seq >= trimmedThrough && seq <= head;
        },
        since(seq) {
            return entries.filter((entry) => entry.record.s > seq).map((entry) => entry.record);
        },
        records() {
            return entries.map((entry) => entry.record);
        },
        entries() {
            return entries.map((entry) => ({ record: entry.record, owner: entry.owner }));
        },
        // Drops the buffered records tagged with `owner`. A snapshot part keeps its place (its sequence number and its
        // position in a multi-part snapshot) but loses its programs.
        purgeOwner(owner) {
            let removed = 0;
            for (let index = entries.length - 1; index >= 0; index -= 1) {
                const entry = entries[index];
                if (entry.owner !== owner) continue;
                removed += 1;
                forget(entry);
                if (entry.record.t === 'snapshot') {
                    entry.record = { ...entry.record, programs: [] };
                    entry.owner = null;
                } else {
                    entries.splice(index, 1);
                }
            }
            return removed;
        },
        listen(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        get listenerCount() { return listeners.size; },
    };
}

// Remembers when each sequence number was current, so a gap can state the real interval for a cursor that is no longer
// usable. Entries are kept for about an hour, across epochs.
export function createTimeIndex({ limit = 3600 } = {}) {
    const marks = [];
    return {
        note(epoch, seq, at) {
            const last = marks[marks.length - 1];
            if (last && last.epoch === epoch && last.seq === seq) return;
            marks.push({ epoch, seq, at });
            if (marks.length > limit) marks.splice(0, marks.length - limit);
        },
        // The time at which `seq` of `epoch` was already current, or null when that epoch is not remembered.
        lookup(epoch, seq) {
            let found = null;
            for (const mark of marks) if (mark.epoch === epoch && mark.seq <= seq) found = mark.at;
            return found;
        },
        knows(epoch) {
            return marks.some((mark) => mark.epoch === epoch);
        },
    };
}
