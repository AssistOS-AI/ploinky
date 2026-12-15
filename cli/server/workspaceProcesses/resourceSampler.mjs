// Disk reads run independently of the table poll. A poll replaces the pending work; completions
// drain it fairly across owners, with no more than two batches in flight and one per owner.
export function createResourceSampler({ reader, procfs, getPolicy, isCurrent }) {
    const activeOwners = new Set();
    const cache = new WeakMap();
    let queues = new Map();
    let active = 0;
    let closed = false;
    const identity = (prog) => [prog.readerLabel, prog.ownerKey, prog.gen, prog.startStack, prog.container?.mountRevision].join('\0');

    function result(prog, metric, policy, bootMs) {
        const value = cache.get(prog)?.[metric];
        if (!value || value.policy !== policy || value.identity !== identity(prog)
            || bootMs - value.at > (metric === 'io' ? 30_000 : 120_000) || bootMs < value.at) return { status: 'waiting' };
        return value.data.status === 'ok' || value.data.status === 'partial'
            ? { ...value.data, sampledBootMs: value.at } : value.data;
    }

    function due(prog, metric, policy, bootMs) {
        const value = cache.get(prog)?.[metric];
        return policy.diskMetrics.includes(metric) && (!value || value.policy !== policy || value.identity !== identity(prog)
            || bootMs < value.at || bootMs - value.at >= (metric === 'io' ? 10_000 : 60_000));
    }

    function pump() {
        while (!closed && active < 2) {
            const owner = [...queues.keys()].find((key) => !activeOwners.has(key));
            if (owner === undefined) return;
            const jobs = queues.get(owner);
            const job = jobs.shift();
            queues.delete(owner);
            if (jobs.length) queues.set(owner, jobs);
            const { policy, io, openFiles } = job;
            const bootMs = procfs.readBootInfo?.()?.sampledBootMs;
            const batch = job.batch.filter(({ prog }) => bootMs === undefined || bootMs === null
                || (io && due(prog, 'io', policy, bootMs)) || (openFiles && due(prog, 'openFiles', policy, bootMs)));
            const current = (item) => !closed && getPolicy() === policy && isCurrent(item.prog)
                && identity(item.prog) === item.identity;
            if (!batch.some(current)) continue;
            const request = { owner, processes: [], io, openFiles };
            let dispatchedAt = null;
            const guard = () => {
                if (dispatchedAt !== null) return batch.some(current);
                for (let index = batch.length - 1; index >= 0; index -= 1) if (!current(batch[index])) batch.splice(index, 1);
                request.processes = batch.map(({ prog }) => ({ pid: prog.pid, start: prog.start, startStack: prog.startStack }));
                return batch.length > 0;
            };
            guard();
            active += 1;
            activeOwners.add(owner);
            const commit = (answers) => {
                if (dispatchedAt === null) return;
                batch.forEach((item, index) => {
                    if (!current(item) || !answers[index]) return;
                    const stored = cache.get(item.prog) || {};
                    for (const metric of ['io', 'openFiles']) {
                        if (request[metric] && answers[index][metric]) {
                            stored[metric] = { policy, identity: item.identity, at: dispatchedAt, data: answers[index][metric] };
                        }
                    }
                    cache.set(item.prog, stored);
                });
            };
            Promise.resolve().then(() => reader.sampleDisk(request, guard, {
                onDispatch: () => { dispatchedAt = procfs.readBootInfo?.()?.sampledBootMs ?? null; },
            })).then((answers) => {
                if (Array.isArray(answers) && answers.length === batch.length) commit(answers);
            }).catch(() => {
                commit(batch.map(() => ({ ...(io ? { io: { status: 'unavailable' } } : {}),
                    ...(openFiles ? { openFiles: { status: 'unavailable' } } : {}) })));
            }).finally(() => { active -= 1; activeOwners.delete(owner); pump(); });
        }
    }

    function schedule(programs, bootMs) {
        const policy = getPolicy();
        queues = new Map();
        if (closed || !policy?.diskMetrics?.length || typeof reader.sampleDisk !== 'function') return;
        const grouped = new Map();
        for (const prog of programs) {
            if (!prog.ready || !isCurrent(prog)) continue;
            const io = due(prog, 'io', policy, bootMs);
            const openFiles = due(prog, 'openFiles', policy, bootMs);
            if (!io && !openFiles) continue;
            const owner = prog.readerLabel;
            if (!grouped.has(owner)) grouped.set(owner, new Map());
            const kinds = grouped.get(owner);
            const key = `${io}:${openFiles}`;
            if (!kinds.has(key)) kinds.set(key, { io, openFiles, items: [] });
            kinds.get(key).items.push({ prog, identity: identity(prog) });
        }
        for (const [owner, kinds] of grouped) {
            const jobs = [];
            for (const { io, openFiles, items } of kinds.values()) {
                for (let at = 0; at < items.length; at += 16) jobs.push({ policy, io, openFiles, batch: items.slice(at, at + 16) });
            }
            queues.set(owner, jobs);
        }
        pump();
    }
    return { schedule, result, close() { closed = true; queues.clear(); } };
}
