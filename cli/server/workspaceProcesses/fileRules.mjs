// Which files may be fingerprinted and which may have their bytes handed over, by location. Pure.
// A file in a location classed as a Ploinky run file or secret is never fingerprinted and never handed over, executable or
// script. Otherwise an executable of a running program is always eligible. A script depends on where it lives; a script of a
// Ploinky-owned program depends on its path alone. Scripts in private data locations are fingerprinted only, except that the
// private home alone may be opened for hand-over for an agent the policy lists in `scanPrivateHome`.

export const PLOINKY_SCRIPT_PREFIXES = Object.freeze(['/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/', '/opt/', '/etc/']);

const OPEN_LOCATIONS = new Set(['agent-root', 'temp', 'code']);
const FINGERPRINT_ONLY_LOCATIONS = new Set(['private-home', 'shared', 'data-volume', 'workspace', 'other']);

export function ploinkyScriptAllowed(path, prefixes = PLOINKY_SCRIPT_PREFIXES) {
    const text = String(path || '');
    if (!text.startsWith('/') || text.split('/').includes('..')) return false;
    return prefixes.some((prefix) => text.startsWith(prefix));
}

// Whether a script of a Ploinky-owned program may be opened at all (checked before the reader is asked).
export function scriptMayBeOpened({ ownerKind, path, prefixes }) {
    if (ownerKind !== 'ploinky') return true;
    return ploinkyScriptAllowed(path, prefixes);
}

export function fileEligibility({ which, location, ownerKind, path, prefixes, scanPrivateHome = false }) {
    if (location === 'ploinky-run' || location === 'unverified') return { fingerprint: false, bytes: false };
    if (which === 'exe') return { fingerprint: true, bytes: true };
    if (ownerKind === 'ploinky') {
        const allowed = ploinkyScriptAllowed(path, prefixes);
        return { fingerprint: allowed, bytes: allowed };
    }
    if (OPEN_LOCATIONS.has(location)) return { fingerprint: true, bytes: true };
    if (location === 'private-home' && scanPrivateHome) return { fingerprint: true, bytes: true };
    if (FINGERPRINT_ONLY_LOCATIONS.has(location)) return { fingerprint: true, bytes: false };
    return { fingerprint: false, bytes: false };
}
