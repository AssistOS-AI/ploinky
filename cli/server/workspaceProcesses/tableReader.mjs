import { MAX_RAW_COMMAND_BYTES } from './commandLine.mjs';
import { codeWritableByAgents } from './locations.mjs';
import { containerNameFromConmon } from './ownership.mjs';
import { programKey } from './programState.mjs';

// The owner minimum of every process (pid, parent pid, start time, PID namespace link) and the container-monitor names
// used to attribute a container that the container list does not know yet. Nothing else of a process is read here.

// How many processes are read before the event loop gets a turn. The reads are synchronous and take a few microseconds each,
// so a chunk holds the loop for about a millisecond or two; the whole table is never read in one go.
export const TABLE_CHUNK = 128;

const yieldToLoop = () => new Promise((resolve) => { setImmediate(resolve); });

export function createTableReader({ procfs, lastReinstall }) {
    // Both are keyed by pid and checked against the start time, so no key string is made for a process that did not change.
    const nsCache = new Map();
    const conmonNames = new Map();
    // The table of this poll and the one of the last poll: two maps used in turn, so that nothing is allocated for them.
    let tables = [new Map(), new Map()];
    let unreadable = 0;
    let closed = false;

    function readOne(pid, table, previous) {
        let stat;
        try {
            stat = procfs.readStat(pid);
        } catch {
            // A read that fails for any reason other than the process being gone does not make it exit: its last entry is kept,
            // and the poll is reported as degraded.
            const known = previous.get(pid);
            if (known) { table.set(pid, known); unreadable += 1; }
            return;
        }
        if (!stat) return;
        let cached = nsCache.get(pid);
        let ns;
        let boxPidNs = false;
        if (cached && cached.start === stat.start) {
            ns = cached.ns;
            boxPidNs = Boolean(cached.boxPidNs);
        } else {
            // Only a link that was read is remembered: a failed read is tried again at the next poll. A link that
            // answers "gone" belongs to a process that exited since its status line was read: it is not in this table.
            let nsError = null;
            try {
                ns = procfs.readNamespace(pid);
            } catch (error) {
                ns = ''; // cannot be read (a permission error, for example): the process stays, with no namespace
                nsError = error;
            }
            if (ns === null) return;
            if (ns) {
                nsCache.set(pid, { start: stat.start, ns, boxPidNs: false });
            } else {
                ns = null;
                if (nsError?.code === 'EACCES' && typeof procfs.readStatusNsPid === 'function') {
                    try {
                        const nsPids = procfs.readStatusNsPid(pid);
                        if (Array.isArray(nsPids) && nsPids.length === 1 && nsPids[0] === String(pid)) {
                            const again = procfs.readStatFresh ? procfs.readStatFresh(pid) : procfs.readStat(pid);
                            if (again && again.start === stat.start) boxPidNs = true;
                        }
                    } catch {
                        boxPidNs = false;
                    }
                }
                if (boxPidNs) nsCache.set(pid, { start: stat.start, ns: null, boxPidNs: true });
            }
        }
        // A status line that did not change gives the same parsed object: the entry of the last poll is reused as it is.
        const known = previous.get(pid);
        table.set(pid, known && known.source === stat && known.ns === ns && Boolean(known.boxPidNs) === boxPidNs
            ? known
            : { ...stat, ns, boxPidNs, source: stat, key: programKey(stat.pid, stat.start) });
    }

    function prune(cache, table) {
        for (const [pid, cached] of cache) if (table.get(pid)?.start !== cached.start) cache.delete(pid);
    }

    return {
        close() {
            closed = true;
            nsCache.clear();
            conmonNames.clear();
            for (const table of tables) table.clear();
        },
        // How many processes of the last table could not be read (and were kept as they were), once.
        takeUnreadable() {
            const count = unreadable;
            unreadable = 0;
            return count;
        },
        // The returned map is reused two polls later: it is valid for the poll that asked for it.
        async buildTable(pids) {
            const [table, previous] = tables;
            tables = [previous, table];
            table.clear();
            for (let from = 0; from < pids.length && !closed; from += TABLE_CHUNK) {
                const to = Math.min(pids.length, from + TABLE_CHUNK);
                for (let index = from; index < to; index += 1) readOne(pids[index], table, previous);
                if (to < pids.length) await yieldToLoop();
            }
            if (closed) return table;
            prune(nsCache, table);
            prune(conmonNames, table);
            return table;
        },
        // Reads, once per monitor process, the container name of every container monitor that `analysis` trusts (outside every
        // agent namespace and every candidate namespace) and returns the sorted identities `name@pid:start`. A monitor is a
        // process, not a name: a container replaced under the same name has a new monitor. Nothing else of any process is read.
        async readMonitorNames(table, analysis) {
            const names = new Set();
            const found = new Map();
            for (const entry of table.values()) {
                if (closed) break;
                if (entry.comm !== 'conmon' || !analysis.info.get(entry.pid)?.trusted) continue;
                let cached = conmonNames.get(entry.pid);
                if (!cached || cached.start !== entry.start) {
                    let name = '';
                    try {
                        const read = await procfs.readCmdline(entry.pid, MAX_RAW_COMMAND_BYTES);
                        if (read) name = containerNameFromConmon(read.bytes.toString('utf8').split('\0'));
                    } catch { name = ''; }
                    // A monitor that could not be read is asked again at the next poll.
                    if (closed) break;
                    if (!name) continue;
                    cached = { start: entry.start, name, identity: `${name}@${entry.key}` };
                }
                found.set(entry.pid, cached);
                names.add(cached.identity);
            }
            return { names: [...names].sort(), found };
        },
        adoptMonitorNames(found) {
            for (const [pid, cached] of found) conmonNames.set(pid, cached);
        },
        // The name a monitor carries, when it has been read.
        nameOf(entry) {
            const cached = conmonNames.get(entry.pid);
            return cached && cached.start === entry.start ? cached.name : '';
        },
        conmonNameMap() {
            const byPid = new Map();
            for (const [pid, cached] of conmonNames) byPid.set(pid, cached.name);
            return byPid;
        },
        async publicOwnerFor(container, containers) {
            const owner = {
                kind: 'agent',
                agent: container.agent,
                container: container.name,
                instance: container.instance,
                enableGeneration: container.enableGeneration,
                imageRef: container.imageRef,
                imageId: container.imageId,
                canary: Boolean(container.canary),
                codeWritableByAgents: codeWritableByAgents(container, containers),
            };
            try {
                const reinstall = await lastReinstall?.(container.agent);
                if (reinstall) owner.lastReinstall = { at: reinstall.at, actorKind: reinstall.actorKind };
            } catch { /* no record */ }
            return owner;
        },
    };
}
