// Puts every request to the reader through one door. The helper accepts only 64 pending requests and answers the rest "busy", and
// it serves one lookup per owner at a time, so the door is fair between owners: at most `limit` requests in flight in all, at
// most `perOwner` of them for one owner, at most `scriptLimit` script opens in all (4) (`scriptPerOwner` of them for one owner), and the
// owners that wait are served in turn. One owner whose requests do not return can therefore hold only its own share; the others are answered as before. A
// request takes its place only when it is dispatched: a script waiting for its owner's turn holds nothing for anyone else. A
// request can carry a guard: when its turn comes and the guard says it is no longer wanted (the agent was switched off, the
// program is gone) it is not sent and fails with code `cancelled`. A hand-over (`priority`) goes ahead of the other requests of
// its own owner. `onSaturated(owner)` is told when an owner is held back by its own limit while its oldest request in flight
// has been out for longer than `slowMs`.

export const MAX_READER_IN_FLIGHT = 48;
export const MAX_READER_IN_FLIGHT_PER_OWNER = 2;
export const MAX_SCRIPT_OPENS_PER_OWNER = 1;
// The helper runs at most four children at once (`MAX_RUNNING` in readerHelper.py) and one script open takes one of them, so four
// lanes use all of them; one open per owner keeps one owner from taking more than one lane.
export const MAX_SCRIPT_OPENS = 4;
export const SLOW_REQUEST_MS = 2000;

export function createReaderGate({
    reader, limit = MAX_READER_IN_FLIGHT, perOwner = MAX_READER_IN_FLIGHT_PER_OWNER, scriptPerOwner = MAX_SCRIPT_OPENS_PER_OWNER, scriptLimit = MAX_SCRIPT_OPENS,
    scriptQueuePerOwner = 32, now = Date.now, slowMs = SLOW_REQUEST_MS, onSaturated = () => {},
} = {}) {
    let active = 0;
    let activeScripts = 0;
    let activeDisk = 0;
    let peak = 0;
    let turn = 0;
    const queues = new Map();
    const running = new Map();
    // The owner of every open handle, so that a request that names only a handle is counted for its owner.
    const handleOwner = new Map();

    const scripts = (owner) => { let count = 0; for (const item of running.get(owner) || []) if (item.script) count += 1; return count; };
    // The first request of the owner that may be dispatched now: a script waits while the owner has its script open out.
    const eligible = (owner, queue) => queue.findIndex((item) =>
        (!item.script || (scripts(owner) < scriptPerOwner && activeScripts < scriptLimit))
        && (!item.disk || (activeDisk < 2 && ![...(running.get(owner) || [])].some((entry) => entry.disk))));

    function saturated(owner) {
        const set = running.get(owner);
        if (!set) return;
        for (const item of set) {
            if (now() - item.startedAt > slowMs) { onSaturated(owner); return; }
        }
    }

    function next() {
        const owners = [...queues.keys()];
        for (let step = 0; step < owners.length; step += 1) {
            const owner = owners[(turn + step) % owners.length];
            const held = (running.get(owner)?.size || 0) >= perOwner || eligible(owner, queues.get(owner)) < 0;
            if (held) { saturated(owner); continue; }
            turn = (turn + step + 1) % Math.max(1, owners.length);
            return owner;
        }
        return null;
    }

    function pump() {
        while (active < limit) {
            const owner = next();
            if (owner === null) break;
            const queue = queues.get(owner);
            const [item] = queue.splice(eligible(owner, queue), 1);
            if (!queue.length) queues.delete(owner);
            if (item.guard && !item.guard()) {
                item.reject(Object.assign(new Error('request no longer wanted'), { code: 'cancelled' }));
                continue;
            }
            active += 1;
            peak = Math.max(peak, active);
            item.startedAt = now();
            if (!running.has(owner)) running.set(owner, new Set());
            running.get(owner).add(item);
            if (item.script) activeScripts += 1;
            if (item.disk) activeDisk += 1;
            const finish = () => {
                active -= 1;
                if (item.script) activeScripts -= 1;
                if (item.disk) activeDisk -= 1;
                const set = running.get(owner);
                set.delete(item);
                if (!set.size) running.delete(owner);
                pump();
            };
            let call;
            try {
                item.onDispatch?.();
                call = Promise.resolve(item.action());
            } catch (error) {
                call = Promise.reject(error);
            }
            call.then((value) => { finish(); item.resolve(value); }, (error) => { finish(); item.reject(error); });
        }
    }

    function run(owner, action, { guard = null, priority = false, script = false, disk = false, onDispatch = null } = {}) {
        return new Promise((resolve, reject) => {
            if (!queues.has(owner)) queues.set(owner, []);
            const queue = queues.get(owner);
            if (script && queue.filter((item) => item.script).length >= scriptQueuePerOwner) {
                reject(Object.assign(new Error('too many script opens wait for this owner'), { code: 'slot-full' }));
                return;
            }
            const item = { action, guard, resolve, reject, startedAt: 0, script, disk, onDispatch };
            if (priority) queue.unshift(item); else queue.push(item);
            pump();
            if (queues.has(owner)) saturated(owner);
        });
    }

    const ownerOfHandle = (handle) => handleOwner.get(handle) ?? '';

    return {
        getProofStamp: reader.getProofStamp?.bind(reader),
        start: () => reader.start?.(),
        stop: () => reader.stop?.(),
        sampleDisk: (request, guard, { onDispatch = null } = {}) =>
            run(request.owner || '', () => reader.sampleDisk(request), { guard, disk: true, onDispatch }),
        async openExecutable(request, guard, { priority = false } = {}) {
            const info = await run(request.owner || '', () => reader.openExecutable(request), { guard, priority });
            if (info?.handle && !info.reusedHandle) handleOwner.set(info.handle, request.owner || '');
            return info;
        },
        async openScript(request, guard, { priority = false } = {}) {
            const info = await run(request.owner || '', () => reader.openScript(request), { guard, priority, script: true });
            if (info?.handle !== undefined) handleOwner.set(info.handle, request.owner || '');
            return info;
        },
        confirmDeleted: (handle, linkText, guard) => run(ownerOfHandle(handle), () => reader.confirmDeleted(handle, linkText), { guard }),
        // `onDispatch` is called when the request leaves the door: a hashing job counts as running from then on, not while it waits.
        fingerprint: (handle, options, guard, { priority = false, onDispatch = null } = {}) => run(ownerOfHandle(handle), () => reader.fingerprint(handle, options), { guard, priority, onDispatch }),
        read: (handle, options, guard) => run(ownerOfHandle(handle), () => reader.read(handle, options), { guard, priority: true }),
        async release(handle) {
            const owner = ownerOfHandle(handle);
            handleOwner.delete(handle);
            return run(owner, () => reader.release(handle), { priority: true });
        },
        async releaseMany(handles) {
            if (!Array.isArray(handles) || !handles.length) return;
            const byOwner = new Map();
            for (const handle of handles) {
                const owner = ownerOfHandle(handle);
                if (!byOwner.has(owner)) byOwner.set(owner, []);
                byOwner.get(owner).push(handle);
            }
            const failedSet = new Set();
            let firstError = null;
            await Promise.all([...byOwner].map(async ([owner, group]) => {
                if (typeof reader.releaseMany === 'function') {
                    try {
                        await run(owner, () => reader.releaseMany(group), { priority: true });
                        for (const handle of group) handleOwner.delete(handle);
                    } catch (error) {
                        const groupFailed = Array.isArray(error?.failedHandles)
                            ? new Set(error.failedHandles)
                            : (error?.code === 'invalid-argument' || error?.code === 'reader-restarted' ? new Set() : new Set(group));
                        for (const handle of group) {
                            if (groupFailed.has(handle)) failedSet.add(handle);
                            else handleOwner.delete(handle);
                        }
                        firstError ||= error;
                    }
                    return;
                }
                for (const handle of group) {
                    try {
                        await run(owner, () => reader.release(handle), { priority: true });
                        handleOwner.delete(handle);
                    } catch (error) {
                        if (error?.code === 'invalid-argument' || error?.code === 'reader-restarted') handleOwner.delete(handle);
                        else failedSet.add(handle);
                        firstError ||= error;
                    }
                }
            }));
            if (firstError) {
                if (failedSet.size) firstError.failedHandles = [...failedSet];
                throw firstError;
            }
        },
        stats: () => ({ active, queued: [...queues.values()].reduce((sum, queue) => sum + queue.length, 0), peak }),
    };
}
