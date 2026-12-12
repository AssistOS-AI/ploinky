// Fingerprints of the files programs run: a cache keyed by file identity, a bounded hashing queue with a per-owner byte
// budget, and the open handles the reader keeps so a file can still be read after its program has exited. The reader is
// injected; this module never touches a file itself.

const MIB = 1024 * 1024;

export const FINGERPRINT_LIMITS = Object.freeze({
    maxQueue: 256,
    // Hashing jobs at the helper at once, and at most one per owner: a job counts as running once the door has sent it, and an owner
    // whose job waits there (or hangs) delays only its own later jobs.
    concurrency: 8,
    maxHeld: 512,
    maxHeldPerOwner: 128,
    holdMs: 60_000,
    bytesPerMinute: 1024 * MIB,
    maxExecutableBytes: 256 * MIB,
    maxScriptBytes: 16 * MIB,
    maxCached: 8192,
});

export function fileKey(info) {
    return `${info.device}:${info.inode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export function referenceKey(prog, which, info) {
    return JSON.stringify([prog.readerLabel, prog.startStack, prog.pid, prog.start, prog.gen, which, fileKey(info)]);
}

export function sizeLimitFor(which, limits = FINGERPRINT_LIMITS) {
    return which === 'script' ? limits.maxScriptBytes : limits.maxExecutableBytes;
}

const TRANSIENT_CODES = new Set(['timeout', 'reader-restarted', 'reader-unavailable']);

// Maps a reader failure to the `unavailable` code of the stream.
export function unavailableFromError(error) {
    const code = String(error?.code || 'refused');
    const reason = String(error?.message || code).slice(0, 200);
    if (code === 'too-large') return { unavailable: 'too-large', reason };
    if (code === 'exited' || code === 'identity-changed') return { unavailable: 'exited-before-read', reason };
    return { unavailable: 'refused', reason: reason === code ? code : `${code}: ${reason}` };
}

export function isTransientFailure(error) {
    return TRANSIENT_CODES.has(String(error?.code || ''));
}

export function createFingerprintService({ reader, now, limits = {}, onDegraded = () => {} }) {
    const config = { ...FINGERPRINT_LIMITS, ...limits };
    const cache = new Map();
    const held = new Map();
    const heldByHandle = new Map();
    const jobs = new Map();
    const queue = [];
    const pendingVersions = new Map();
    const budget = new Map();
    let running = 0;
    const submittedBy = new Map();
    const retryRelease = new Set();

    function queueRetryRelease(handles) {
        for (const handle of handles) retryRelease.add(handle);
    }

    function releaseHandle(handle) {
        try {
            Promise.resolve(reader.release(handle)).catch((error) => {
                if (error?.code !== 'reader-restarted' && error?.code !== 'invalid-argument') retryRelease.add(handle);
            });
        } catch { /* a reader that is gone has nothing left to release */ }
    }

    function releaseHandles(handles) {
        if (!handles.length) return;
        if (typeof reader.releaseMany === 'function') {
            try {
                Promise.resolve(reader.releaseMany(handles)).catch((error) => {
                    if (error?.code === 'reader-restarted') return;
                    const retry = Array.isArray(error?.failedHandles)
                        ? error.failedHandles
                        : (error?.code === 'invalid-argument' ? [] : handles);
                    queueRetryRelease(retry);
                });
            } catch { /* a reader that is gone has nothing left to release */ }
            return;
        }
        for (const handle of handles) releaseHandle(handle);
    }

    function detachHeld(entry) {
        if (held.get(entry.handleKey) !== entry) return false;
        held.delete(entry.handleKey);
        if (heldByHandle.get(entry.handle) === entry) heldByHandle.delete(entry.handle);
        return true;
    }

    function removeHeld(entry) {
        if (!detachHeld(entry)) return;
        releaseHandle(entry.handle);
    }

    function releaseIfIdle(entry, batch = null) {
        if (entry.pins > 0) { entry.releaseWhenFree = true; return; }
        if (!batch) { removeHeld(entry); return; }
        if (detachHeld(entry)) batch.push(entry.handle);
    }

    function evictOldest(owner) {
        let oldest = null;
        for (const entry of held.values()) {
            if (entry.pins > 0 || (owner && !entry.owners.has(owner))) continue;
            if (!oldest || entry.acquiredAt < oldest.acquiredAt) oldest = entry;
        }
        if (!oldest) return false;
        removeHeld(oldest);
        return true;
    }

    // Keeps one handle per distinct file. Returns the entry, or null when the limits leave no room.
    function hold(key, handleKey, handle, owner, size) {
        const existing = held.get(handleKey);
        if (existing) {
            if (existing.handle !== handle) releaseHandle(handle);
            existing.owners.add(owner);
            return existing;
        }
        const ownedBy = () => [...held.values()].filter((entry) => entry.owners.has(owner)).length;
        while (ownedBy() >= config.maxHeldPerOwner) if (!evictOldest(owner)) return null;
        while (held.size >= config.maxHeld) if (!evictOldest(null)) return null;
        const entry = { key, handleKey, handle, size, owners: new Set([owner]), acquiredAt: now(), pins: 0, releaseWhenFree: false, shared: false };
        held.set(handleKey, entry);
        heldByHandle.set(handle, entry);
        return entry;
    }

    function charge(owner, bytes) {
        const at = now();
        const marks = (budget.get(owner) || []).filter((mark) => at - mark.at < 60_000);
        const used = marks.reduce((sum, mark) => sum + mark.bytes, 0);
        if (used + bytes > config.bytesPerMinute) {
            budget.set(owner, marks);
            return false;
        }
        marks.push({ at, bytes });
        budget.set(owner, marks);
        return true;
    }

    function remember(key, result) {
        cache.set(key, result);
        while (cache.size > config.maxCached) cache.delete(cache.keys().next().value);
    }

    function deliver(job, result) {
        for (const waiter of job.waiters) {
            if (waiter.isCurrent()) waiter.deliver(result);
        }
    }

    function unpin(entry) {
        entry.pins = Math.max(0, entry.pins - 1);
        if (entry.pins === 0 && entry.releaseWhenFree) removeHeld(entry);
    }

    function finish(job, result, cacheable) {
        jobs.delete(job.handleKey);
        if (pendingVersions.get(job.groupKey) === job) pendingVersions.delete(job.groupKey);
        if (result.unavailable && job.waiters.length > 1) {
            const rest = job.waiters.splice(1);
            for (const waiter of rest) {
                if (!waiter.isCurrent()) continue;
                const entry = held.get(waiter.handleKey);
                if (!entry) {
                    waiter.deliver({ unavailable: 'queue-full', reason: 'file handle no longer held' });
                    continue;
                }
                if (queue.length + submittedBy.size >= config.maxQueue || !charge(job.owner, entry.size)) {
                    onDegraded({ reason: 'queue-full', owner: job.owner });
                    waiter.deliver({ unavailable: 'queue-full', reason: 'hashing retry could not be queued' });
                    continue;
                }
                const next = { key: job.key, handleKey: entry.handleKey, entry, maxBytes: job.maxBytes,
                    waiters: [waiter], owner: job.owner, dispatched: false };
                entry.pins += 1;
                jobs.set(next.handleKey, next);
                queue.push(next);
            }
        }
        const live = job.waiters.some((waiter) => waiter.isCurrent());
        if (live && cacheable && !result.unavailable) remember(job.key, result);
        if (live) deliver(job, result);
        unpin(job.entry);
        if (job.dispatched) running -= 1;
        submittedBy.delete(job.owner);
        pump();
    }

    // The next job whose owner has none out, so that owners take turns and a slow one holds only its own place.
    function pump() {
        for (;;) {
            if (running >= config.concurrency) return;
            const index = queue.findIndex((job) => !submittedBy.has(job.owner));
            if (index < 0) return;
            const [job] = queue.splice(index, 1);
            if (!job.waiters.some((waiter) => waiter.isCurrent())) {
                jobs.delete(job.handleKey);
                if (pendingVersions.get(job.groupKey) === job) pendingVersions.delete(job.groupKey);
                unpin(job.entry);
                continue;
            }
            const cached = cache.get(job.key);
            if (cached) {
                jobs.delete(job.handleKey);
                if (pendingVersions.get(job.groupKey) === job) pendingVersions.delete(job.groupKey);
                deliver(job, cached);
                unpin(job.entry);
                continue;
            }
            submittedBy.set(job.owner, job);
            let call;
            try {
                // A request still queued at the door is not sent once nobody wants its answer any more.
                call = Promise.resolve(reader.fingerprint(job.entry.handle, { maxBytes: job.maxBytes }, () => job.waiters.some((waiter) => waiter.isCurrent()), {
                    onDispatch: () => { job.dispatched = true; running += 1; },
                }));
            } catch (error) {
                call = Promise.reject(error);
            }
            call.then(
                (value) => finish(job, { sha256: value.sha256, bytes: value.bytes }, true),
                (error) => finish(job, isTransientFailure(error) ? { ...unavailableFromError(error), transient: true } : unavailableFromError(error), !isTransientFailure(error)),
            );
        }
    }

    return {
        limits: config,
        // Registers an open file. `waiter` is { owner, isCurrent(), deliver(result) }; `deliver` gets { sha256, bytes } or
        // { unavailable, reason } once, possibly before this call returns. Returns { key, handle } of the held entry.
        track({ info, which, waiter }) {
            const owner = waiter.owner;
            const key = fileKey(info);
            let entry;
            let handleKey;
            if (info.reusedHandle) {
                const reused = heldByHandle.get(info.handle);
                if (!reused || reused.key !== key || !reused.owners.has(owner)) {
                    const cached = cache.get(key);
                    if (cached) { waiter.deliver(cached); return { key, handleKey: null, handle: null }; }
                    return { key, handleKey: null, handle: null, reuseMissed: true };
                }
                reused.shared = true;
                entry = reused;
                handleKey = reused.handleKey;
            } else {
                handleKey = waiter.handleKey || `${owner}:${info.handle}`;
                entry = hold(key, handleKey, info.handle, owner, info.size);
                if (!entry) {
                    releaseHandle(info.handle);
                    onDegraded({ reason: 'handles', owner });
                    waiter.deliver({ unavailable: 'queue-full', reason: 'too many files held open' });
                    return { key, handleKey: null, handle: null };
                }
            }
            const maxBytes = sizeLimitFor(which, config);
            if (info.size > maxBytes) {
                const result = { unavailable: 'too-large', reason: `larger than ${maxBytes} bytes` };
                waiter.deliver(result);
                return { key, handleKey, handle: entry.handle };
            }
            const cached = cache.get(key);
            if (cached) { waiter.deliver(cached); return { key, handleKey, handle: entry.handle }; }
            const groupKey = JSON.stringify([owner, key, maxBytes]);
            const existing = pendingVersions.get(groupKey);
            if (existing) { existing.waiters.push({ ...waiter, handleKey }); return { key, handleKey, handle: entry.handle }; }
            if (queue.length + submittedBy.size >= config.maxQueue) {
                onDegraded({ reason: 'queue-full', owner });
                waiter.deliver({ unavailable: 'queue-full', reason: 'hashing queue is full' });
                return { key, handleKey, handle: entry.handle };
            }
            if (!charge(owner, info.size)) {
                onDegraded({ reason: 'budget', owner });
                waiter.deliver({ unavailable: 'budget', reason: 'per-minute byte budget of the agent is used up' });
                return { key, handleKey, handle: entry.handle };
            }
            const job = { key, handleKey, groupKey, entry, maxBytes, waiters: [{ ...waiter, handleKey }], owner, dispatched: false };
            entry.pins += 1;
            jobs.set(handleKey, job);
            pendingVersions.set(groupKey, job);
            queue.push(job);
            pump();
            return { key, handleKey, handle: entry.handle };
        },
        // Registers a file for hand-over only (re-opened later): no hashing.
        adopt({ info, owner, handleKey }) {
            const key = fileKey(info);
            const entry = hold(key, handleKey || `${owner}:${info.handle}`, info.handle, owner, info.size);
            if (!entry) { releaseHandle(info.handle); return null; }
            return entry;
        },
        cached: (key) => cache.get(key) || null,
        heldEntry: (key) => held.get(key) || null,
        // Hand-over pins a handle so it is not released while its bytes are being sent. Returns an unpin function or null.
        pin(key) {
            const entry = held.get(key);
            if (!entry) return null;
            entry.pins += 1;
            let done = false;
            return () => { if (!done) { done = true; unpin(entry); } };
        },
        // Switching an agent off: its waiters, queued work, handles and budget go; running work is discarded when it ends.
        dropOwner(owner) {
            for (const job of [...jobs.values()]) {
                job.waiters = job.waiters.filter((waiter) => waiter.owner !== owner);
            }
            for (let index = queue.length - 1; index >= 0; index -= 1) {
                const job = queue[index];
                if (job.waiters.length) continue;
                queue.splice(index, 1);
                jobs.delete(job.handleKey);
                if (pendingVersions.get(job.groupKey) === job) pendingVersions.delete(job.groupKey);
                unpin(job.entry);
            }
            const batch = [];
            for (const entry of [...held.values()]) {
                if (!entry.owners.delete(owner)) continue;
                if (entry.owners.size === 0) releaseIfIdle(entry, batch);
            }
            releaseHandles(batch);
            budget.delete(owner);
        },
        // Handles are released 60 seconds after they were taken, unless a read still uses them.
        sweep() {
            const at = now();
            const batch = [...retryRelease];
            retryRelease.clear();
            for (const entry of [...held.values()]) {
                if (at - entry.acquiredAt >= config.holdMs) releaseIfIdle(entry, batch);
            }
            releaseHandles(batch);
        },
        closeAll() {
            cache.clear();
            budget.clear();
            for (const job of jobs.values()) job.waiters = [];
            queue.length = 0;
            jobs.clear();
            pendingVersions.clear();
            const batch = [...retryRelease];
            retryRelease.clear();
            for (const entry of [...held.values()]) if (detachHeld(entry)) batch.push(entry.handle);
            releaseHandles(batch);
        },
        stats() {
            return { queued: queue.length, running, held: held.size, cached: cache.size, jobs: jobs.size };
        },
        queuedOwners() {
            return queue.flatMap((job) => job.waiters.map((waiter) => waiter.owner));
        },
        heldOwners() {
            return [...held.values()].flatMap((entry) => [...entry.owners]);
        },
    };
}
