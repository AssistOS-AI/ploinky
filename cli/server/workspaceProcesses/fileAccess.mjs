import { fileEligibility } from './fileRules.mjs';
import { classifyLocation, LOCATION_RULES, proofStampCurrent } from './locations.mjs';
import { fileKey, referenceKey, sizeLimitFor } from './fingerprints.mjs';
import { readerOwner } from './programState.mjs';

// The script path as the core knows it (the raw one, also for a script whose path is not published): kept with the held file.
function scriptPathOf(prog) {
    return prog.files?.script?.path ?? (prog.scriptChoice?.status === 'found' ? prog.scriptChoice.openPath() : undefined);
}

// Resolves a request for the bytes of one file of a running (or just exited) program into an open stream, or into a
// refusal. The request names a program and the fingerprint the stream reported, never a path.

export const REFUSAL_STATUS = Object.freeze({
    invalid_request: 400,
    unknown_program: 404,
    version_changed: 409,
    monitoring_off: 409,
    restricted_location: 403,
    too_large: 413,
    reader_unavailable: 503,
    read_timeout: 504,
});

// Maps the reader's error codes to the refusal codes of the hand-over.
export const READER_ERROR_TO_REFUSAL = Object.freeze({
    'identity-changed': 'version_changed',
    exited: 'version_changed',
    permission: 'restricted_location',
    'not-regular': 'restricted_location',
    'pseudo-fs': 'restricted_location',
    'untrusted-fs': 'restricted_location',
    'agent-stalled': 'reader_unavailable',
    'outside-root': 'restricted_location',
    'too-large': 'too_large',
    timeout: 'read_timeout',
    'reader-restarted': 'reader_unavailable',
    'reader-unavailable': 'reader_unavailable',
});

export function refusalFromError(error) {
    return READER_ERROR_TO_REFUSAL[String(error?.code || '')] || 'reader_unavailable';
}

function refusal(code) {
    return { ok: false, code, status: REFUSAL_STATUS[code] };
}

export function validateFileRequest(request) {
    const id = request?.id;
    if (!id || !Number.isSafeInteger(id.pid) || id.pid < 1 || !Number.isSafeInteger(id.start) || id.start < 0
        || !Number.isSafeInteger(id.gen) || id.gen < 1) return null;
    if (request.which !== 'exe' && request.which !== 'script') return null;
    if (typeof request.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(request.sha256)) return null;
    return { id: { pid: id.pid, start: id.start, gen: id.gen }, which: request.which, sha256: request.sha256 };
}

export function createFileAccess({ getSampler, getPolicy, ploinkyScriptPrefixes, workspaceRoot, locationRules }) {
    const active = new Set();
    const rules = { ...LOCATION_RULES, ...locationRules };

    async function resolveFile(raw, { signal, isCurrent = () => true, onRevoke } = {}) {
        const request = validateFileRequest(raw);
        if (!request) return refusal('invalid_request');
        const sampler = getSampler();
        if (!getPolicy() || !sampler?.running) return refusal('monitoring_off');
        const { id, which, sha256 } = request;
        const indexed = sampler.ownerKeyFor(id.pid, id.start);
        if (indexed && !sampler.isMonitored(indexed)) return refusal('monitoring_off');
        const prog = sampler.findProgram(id.pid, id.start);
        if (!prog) return refusal('unknown_program');
        if (!sampler.isMonitored(prog.ownerKey)) return refusal('monitoring_off');
        if (id.gen > prog.gen) return refusal('unknown_program');
        if (id.gen < prog.gen) return refusal('version_changed');
        if (which === 'script' && prog.script.status !== 'found') return refusal('unknown_program');
        const file = prog.files[which];
        const shape = which === 'exe' ? prog.exe : prog.script;
        const path = scriptPathOf(prog);
        const allows = (location) => fileEligibility({
            which, location, path, ownerKind: prog.ownerKind, prefixes: ploinkyScriptPrefixes,
            scanPrivateHome: (getPolicy()?.scanPrivateHome || []).includes(prog.ownerKey),
        }).bytes;
        if (!allows(shape.location)) return refusal('restricted_location');
        if (!file) return refusal('version_changed');
        const maxBytes = sizeLimitFor(which, sampler.fingerprints.limits);
        if (file.size > maxBytes) return refusal('too_large');
        if (prog.fingerprints[which]?.sha256 !== sha256) return refusal('version_changed');

        const reader = sampler.reader;
        let revoked = null;
        let stream = null;
        let unpin = null;
        let handedOver = false;
        let checkedContainer;
        let checkedLocation;
        function reason() {
            if (revoked) return revoked;
            if (signal?.aborted || !isCurrent() || getSampler() !== sampler || !sampler.running
                || !sampler.isMonitored(prog.ownerKey)) return 'monitoring_off';
            const observed = prog.files[which];
            if (prog.dropped || prog.gen !== id.gen || !observed || observed.handleKey !== file.handleKey) return 'version_changed';
            if (prog.ownerKind === 'agent') {
                if (!proofStampCurrent(reader, file.mount)) return 'restricted_location';
                if (checkedContainer !== prog.container) {
                    checkedContainer = prog.container;
                    checkedLocation = classifyLocation(file.mount, checkedContainer, { workspaceRoot, rules });
                }
                if (!allows(checkedLocation)) return 'restricted_location';
            }
            if (!allows(file.location) || !allows(observed.location)) return 'restricted_location';
            return null;
        }
        const wanted = () => !reason();
        const access = {
            owner: prog.ownerKey,
            revalidate() { this.cancel(reason()); },
            cancel(code) {
                if (revoked || !code) return;
                revoked = code;
                stream?.destroy();
                onRevoke?.(code);
            },
        };
        function forget() {
            active.delete(access);
            signal?.removeEventListener('abort', abort);
        }
        function abort() {
            revoked ||= 'monitoring_off';
            stream?.destroy();
            forget();
        }
        active.add(access);
        signal?.addEventListener('abort', abort, { once: true });
        try {
            if (!wanted()) return refusal(reason());
            let entry = sampler.fingerprints.heldEntry(file.handleKey);
            if (!entry) {
                if (prog.exited) return refusal('version_changed');
                const identity = { pid: prog.pid, start: prog.start, mark: prog.startStack, owner: readerOwner(prog), privateRoot: prog.container?.privateRoot };
                const info = which === 'exe' ? await reader.openExecutable(identity, wanted, { priority: true })
                    : await reader.openScript({ ...identity, path: file.path, trustedBoxScript: prog.ownerKind === 'ploinky' }, wanted, { priority: true });
                let owned = true;
                try {
                    const invalid = reason();
                    if (invalid) return refusal(invalid);
                    const location = classifyLocation(info.mount, prog.container, { workspaceRoot, rules, ownerKind: prog.ownerKind });
                    if (!allows(location)) return refusal('restricted_location');
                    if (fileKey(info) !== file.key || location !== file.location) return refusal('version_changed');
                    owned = false; // adopt takes ownership even when its size bound refuses the new handle
                    entry = sampler.fingerprints.adopt({ info, owner: prog.ownerKey, handleKey: referenceKey(prog, which, info) });
                    if (!entry) return refusal('version_changed');
                } finally {
                    if (owned) await reader.release(info.handle);
                }
            }
            unpin = sampler.fingerprints.pin(entry.handleKey);
            if (!unpin) return refusal('version_changed');
            const digest = await reader.fingerprint(entry.handle, { maxBytes }, wanted, { priority: true });
            if (!wanted()) return refusal(reason());
            if (digest.sha256 !== sha256) return refusal('version_changed');
            stream = await reader.read(entry.handle, { maxBytes }, wanted);
            if (!wanted()) { stream.destroy(); return refusal(reason()); }
            stream.once('error', () => {});
            stream.once('close', () => {
                unpin();
                // HTTP can still have bytes queued after its source closes. The response owns the policy
                // registration until its finish/close signal. Standalone readers own only their stream.
                if (!signal) forget();
            });
            handedOver = true;
            return { ok: true, status: 200, stream, size: file.size, sha256, refusal: reason };
        } catch (error) {
            return refusal(reason() || refusalFromError(error));
        } finally {
            if (!handedOver) { unpin?.(); forget(); }
        }
    }

    return {
        resolveFile,
        revalidate() { for (const access of active) access.revalidate(); },
        endStreams(owner) {
            for (const access of active) if (access.owner === owner) access.cancel('monitoring_off');
        },
        activeCount: (owner) => [...active].filter((access) => access.owner === owner).length,
    };
}
