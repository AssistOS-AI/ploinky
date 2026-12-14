// Programs that have exited, kept only as long as their file handles are held and only as much as a late fingerprint or a
// hand-over needs: identity, files, fingerprints and owner. At most `maxPerOwner` per owner; the oldest are dropped first.

const KEPT_FIELDS = [
    'key', 'pid', 'start', 'gen', 'ownerKey', 'ownerKind', 'container', 'exe', 'script', 'files', 'fingerprints',
    'pendingFingerprints', 'fileEpoch', 'announced', 'partial', 'exited', 'exitedAt', 'dropped', 'detailsVersion', 'retryDetails', 'pendingChange', 'failures', 'lastFailure', 'readerLabel', 'proofWait',
];

function slim(prog) {
    for (const field of Object.keys(prog)) {
        if (!KEPT_FIELDS.includes(field)) delete prog[field];
    }
    prog.exe = { location: prog.exe?.location ?? null };
    prog.script = { status: prog.script?.status, location: prog.script?.location ?? null };
}

export function createExitedStore({ keepMs, maxPerOwner }) {
    const programs = new Map();
    const perOwner = new Map();

    function remove(prog) {
        programs.delete(prog.key);
        const list = perOwner.get(prog.ownerKey);
        if (list) {
            const index = list.indexOf(prog);
            if (index >= 0) list.splice(index, 1);
            if (!list.length) perOwner.delete(prog.ownerKey);
        }
        prog.dropped = true;
    }

    return {
        add(prog, at) {
            prog.exited = true;
            prog.exitedAt = at;
            slim(prog);
            programs.set(prog.key, prog);
            if (!perOwner.has(prog.ownerKey)) perOwner.set(prog.ownerKey, []);
            const list = perOwner.get(prog.ownerKey);
            list.push(prog);
            while (list.length > maxPerOwner) remove(list[0]);
        },
        get: (key) => programs.get(key) || null,
        has: (key) => programs.has(key),
        expire(at) {
            for (const prog of [...programs.values()]) if (at - prog.exitedAt >= keepMs) remove(prog);
        },
        dropOwner(owner) {
            for (const prog of [...(perOwner.get(owner) || [])]) remove(prog);
        },
        clear() {
            for (const prog of programs.values()) prog.dropped = true;
            programs.clear();
            perOwner.clear();
        },
        size: () => programs.size,
    };
}
