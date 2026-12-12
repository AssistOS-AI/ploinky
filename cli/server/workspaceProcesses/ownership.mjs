// Ties each process to the agent container that owns it, from nothing but the process table and the container list.
// The order is: (1) the process shares an agent's PID namespace, (2) an outer namespace on its ancestry does (nested),
// (3) its namespace starts under a trusted `conmon` whose container is not listed yet (pending, for a limited time),
// (4) it lives under the Box's first process, or in its namespace (owner `ploinky`; `origin: exec` for a process run into the Box
// from outside, whose chain ends at a parentless process other than the Box's first one), (5) otherwise unknown.
//
// The table is analysed once per poll in one memoized pass from the top of every ancestor chain down: there is no depth
// limit, a cycle is cut where it closes, and a chain that does not reach a root is marked incomplete instead of being
// guessed. A container monitor is trusted only when its own chain reaches the Box's first process without crossing an
// agent namespace or a namespace that is itself a candidate; only such monitors are ever read.

export const PENDING_MS = 10_000;

// `-n <name>` or `--name <name>` in the arguments of a container monitor.
export function containerNameFromConmon(args) {
    for (let index = 0; index < args.length; index += 1) {
        const word = args[index];
        if ((word === '-n' || word === '--name') && index + 1 < args.length) return args[index + 1];
        if (word.startsWith('--name=')) return word.slice(7);
    }
    return '';
}

const agentish = (role) => role === 'agent' || role === 'candidate';

// `table` maps pid to { pid, ppid, start, ns, comm }. Returns the per-process facts of the pass and the candidate namespaces.
export function analyzeTable({ table, containers, boxFirstPid = 1 }) {
    const byNamespace = new Map();
    const byName = new Map();
    for (const container of containers) {
        const first = table.get(container.firstPid);
        if (first?.ns) byNamespace.set(first.ns, container);
        if (container.name) byName.set(container.name, container);
    }
    const boxFirst = table.get(boxFirstPid);
    const boxNs = boxFirst?.ns || null;
    const info = new Map();
    const candidates = new Map();

    function compute(entry, parent, parentEntry) {
        const ns = entry.ns;
        const sameNamespace = Boolean(parentEntry) && parentEntry.ns === ns;
        const listed = ns ? byNamespace.get(ns) : null;
        const first = sameNamespace ? parent.first : entry.pid;
        let role = null;
        if (listed) role = 'agent';
        else if (ns) {
            if (sameNamespace) role = parent.role;
            else role = parentEntry && parentEntry.comm === 'conmon' && parent.trusted ? 'candidate' : 'other';
        }
        if (role === 'candidate' && !sameNamespace) candidates.set(ns, { first: entry, conmon: parentEntry });
        const rootPid = listed ? listed.firstPid : first;
        const trusted = !agentish(role) && (entry.pid === boxFirstPid || Boolean(parent?.trusted));
        const inBoxNs = Boolean(boxNs && ns === boxNs && !agentish(role) && (entry.pid === boxFirstPid || Boolean(parent?.inBoxNs)));
        return {
            role,
            first,
            outer: parent ? (agentish(parent.role) && parentEntry.ns !== ns ? parentEntry.ns : parent.outer) : null,
            trusted,
            inBoxNs,
            // Only true when a real parent chain exists and every ancestor's PID namespace was read as the Box's own.
            boxChain: Boolean(parent && parent.trusted && parent.inBoxNs),
            reachesBox: entry.pid === boxFirstPid || Boolean(parent?.reachesBox),
            complete: entry.pid === boxFirstPid || entry.ppid === 0 || Boolean(parent?.complete),
            tree: entry.pid === rootPid || (sameNamespace && parent.tree),
        };
    }

    function resolve(start) {
        if (info.has(start.pid)) return;
        // Most entries follow a parent already resolved in this poll.
        const knownParent = info.get(start.ppid);
        if (knownParent) {
            info.set(start.pid, compute(start, knownParent, table.get(start.ppid)));
            return;
        }
        const stack = [];
        const onStack = new Set();
        let current = start;
        while (current && !info.has(current.pid) && !onStack.has(current.pid)) {
            onStack.add(current.pid);
            stack.push(current);
            current = table.get(current.ppid);
        }
        // `current` is a resolved ancestor, nothing (a parent outside the table) or a member of this chain (a cycle).
        let parent = current && info.has(current.pid) ? info.get(current.pid) : null;
        while (stack.length) {
            const entry = stack.pop();
            const parentEntry = parent ? table.get(entry.ppid) : null;
            parent = compute(entry, parent, parentEntry);
            info.set(entry.pid, parent);
        }
    }
    for (const entry of table.values()) resolve(entry);
    return { table, byNamespace, byName, info, candidates, boxFirstPid };
}

// Lists the namespaces that no listed container explains and whose first process hangs under a trusted `conmon`.
export function pendingCandidates(table, containers, boxFirstPid = 1) {
    return analyzeTable({ table, containers, boxFirstPid }).candidates;
}

// `conmonNames` maps a trusted monitor's pid to the container name it runs. `pendingSince` is the caller's own map from a
// namespace to when it was first seen unexplained; it is updated here. `previousOwners` maps `pid:start` to the owner
// found by the last poll: it answers for a process whose ancestry cannot be followed to a root this time.
export function resolveOwners({
    table, containers, conmonNames = new Map(), pendingSince, now, pendingMs = PENDING_MS, boxFirstPid = 1,
    previousOwners = new Map(), analysis = null,
}) {
    const { byNamespace, byName, info, candidates } = analysis || analyzeTable({ table, containers, boxFirstPid });
    const namespaceOwner = new Map();
    for (const [ns, { first, conmon }] of candidates) {
        const named = byName.get(conmonNames.get(conmon.pid) || '');
        if (named) {
            namespaceOwner.set(ns, { kind: 'agent', container: named });
            pendingSince.delete(ns);
            continue;
        }
        if (!pendingSince.has(ns)) pendingSince.set(ns, now);
        namespaceOwner.set(ns, { kind: now - pendingSince.get(ns) > pendingMs ? 'unknown' : 'pending', container: null, first });
    }
    for (const ns of [...pendingSince.keys()]) if (!candidates.has(ns)) pendingSince.delete(ns);
    const boxFirst = table.get(boxFirstPid);
    const owners = new Map();
    for (const entry of table.values()) owners.set(entry.pid, ownerOf(entry));
    return owners;

    function ownerOf(entry) {
        const facts = info.get(entry.pid);
        const origin = facts.tree ? 'tree' : 'exec';
        const direct = entry.ns ? byNamespace.get(entry.ns) : null;
        if (direct) return { kind: 'agent', container: direct, nested: false, origin };
        if (!facts.complete) {
            const previous = previousOwners.get(`${entry.pid}:${entry.start}`);
            if (previous) return previous;
        }
        if (!entry.ns) {
            return {
                kind: facts.complete && facts.boxChain ? 'ploinky' : 'unknown',
                container: null, nested: false, origin: 'tree',
            };
        }
        if (facts.outer) {
            const outerListed = byNamespace.get(facts.outer);
            if (outerListed) return { kind: 'agent', container: outerListed, nested: true, origin: 'tree' };
            const outerAttributed = namespaceOwner.get(facts.outer);
            if (outerAttributed?.kind === 'agent') return { kind: 'agent', container: outerAttributed.container, nested: true, origin: 'tree' };
            if (outerAttributed) return { kind: outerAttributed.kind, container: null, nested: false, origin: 'tree' };
        }
        if (facts.role === 'candidate') {
            const attributed = namespaceOwner.get(entry.ns);
            if (attributed.kind === 'agent') return { kind: 'agent', container: attributed.container, nested: false, origin };
            return { kind: attributed.kind, container: null, nested: false, origin: 'tree' };
        }
        if (facts.reachesBox) return { kind: 'ploinky', container: null, nested: false, origin: 'tree' };
        // In the Box's namespace with a whole chain that does not reach the Box's first process: run into the Box from outside it
        // (`podman exec`), an exec session of Ploinky's own. A chain that could not be followed keeps the tree answer.
        if (boxFirst && entry.ns === boxFirst.ns) return { kind: 'ploinky', container: null, nested: false, origin: facts.complete ? 'exec' : 'tree' };
        return { kind: 'unknown', container: null, nested: false, origin: 'tree' };
    }
}
