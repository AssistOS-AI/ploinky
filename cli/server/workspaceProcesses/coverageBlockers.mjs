// Which peers stop the Router from fingerprinting agent files, and how the stream says so.
//
// The container list knows why the mounts of the fleet cannot be proven (mountOrigins.mjs, routerInputs.mjs): one peer whose
// launch history is missing, whose writable bind no registered role explains, or whose attestation contradicts the mount table
// leaves every agent file unverified, so that no agent file is fingerprinted anywhere. The lister attaches that knowledge to the
// list it returns as `fileCoverageBlockers`, a non-enumerable property (it is no part of any mount proof or revision):
// `[{ scope, cause }]`, `scope` the blocking agent reference or `all`, `cause` one of the codes below.
//
// The sampler publishes it as the existing `gap` record: `reason: 'degraded'`, `scope`, and the fixed `detail` of the cause. The
// detail texts are fixed and carry no path, source or bind target. A peer is said when it has blocked for `delayMs` (10 s: a
// container that is listed before its registry record exists, or a table that could not be read for a moment, is not a fault and
// clears unsaid), again when its cause changes and has lasted as long, and again right after every full snapshot while it still
// blocks. THE CLEARING RULE for a subscriber: a scope blocks
// file coverage while the newest `degraded` gap with a detail starting `file coverage blocked:` for that scope (for `all`, with
// that detail) is newer than the newest full snapshot (a `snapshot` without `scope`); coverage that returns is therefore
// silent, and a subscriber that joined or lost its cursor learns the state from the snapshot it asks for.
//
// An agent that is switched off is named like any other: its container is still part of the fleet whose mounts must be proven,
// so its existence blocks the others, and naming its reference reveals nothing about its programs (the policy that lists it is
// already public in `hello`). The record is therefore never tagged with an owner, which would drop it with the agent's data.

export const COVERAGE_BLOCK_PREFIX = 'file coverage blocked:';

export const COVERAGE_BLOCK_DETAIL = Object.freeze({
    'unverified-container': `${COVERAGE_BLOCK_PREFIX} unverified container`,
    'launch-history': `${COVERAGE_BLOCK_PREFIX} legacy launch history`,
    'writable-bind': `${COVERAGE_BLOCK_PREFIX} unbounded writable bind`,
    'unverified-mount': `${COVERAGE_BLOCK_PREFIX} unverified mount`,
    unlisted: `${COVERAGE_BLOCK_PREFIX} unlisted container`,
    'mount-table': `${COVERAGE_BLOCK_PREFIX} mount table unavailable`,
    workspace: `${COVERAGE_BLOCK_PREFIX} workspace or Box identity unverified`,
});

// When one agent has several causes (it can run several containers), the first of these is the one named.
const PRIORITY = Object.keys(COVERAGE_BLOCK_DETAIL);
const AGENT_REFERENCE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// The blockers of a list as a sorted array of unique `{ scope, cause }`: one per agent, and one per cause for `all`. Anything
// that is not a known cause or a qualified reference is dropped.
export function normalizeBlockers(blockers) {
    const found = new Map();
    for (const item of Array.isArray(blockers) ? blockers : []) {
        const scope = item?.scope;
        const cause = item?.cause;
        if (!Object.hasOwn(COVERAGE_BLOCK_DETAIL, cause) || (scope !== 'all' && !AGENT_REFERENCE.test(String(scope)))) continue;
        const key = scope === 'all' ? `all:${cause}` : scope;
        const earlier = found.get(key);
        if (!earlier || PRIORITY.indexOf(cause) < PRIORITY.indexOf(earlier.cause)) found.set(key, { scope, cause });
    }
    return [...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, value]) => value);
}

// What the sampler keeps between lists: the blockers of the list it last adopted, since when each has had its cause, and which
// ones are not yet said. It does work only when a new list is adopted, and a poll that has nothing unsaid returns at once.
const NOTHING = Object.freeze([]);

export function createCoverageBlockerState({ delayMs = 10_000 } = {}) {
    let current = new Map();
    let unsaid = new Set();
    const keyOf = (item) => (item.scope === 'all' ? `all:${item.cause}` : item.scope);
    const say = (item) => ({ scope: item.scope, detail: COVERAGE_BLOCK_DETAIL[item.cause] });
    return {
        adopt(list, at) {
            const next = new Map();
            for (const item of normalizeBlockers(list?.fileCoverageBlockers)) {
                const key = keyOf(item);
                const earlier = current.get(key);
                if (earlier?.cause === item.cause) next.set(key, earlier);
                else { next.set(key, { ...item, since: at }); unsaid.add(key); }
            }
            for (const key of unsaid) if (!next.has(key)) unsaid.delete(key);
            current = next;
        },
        // `{ scope, detail }` for what is to be said at `at`: everything that has blocked long enough (right after a full snapshot) or
        // only what is long enough and not yet said.
        take(everything, at) {
            if (current.size === 0 || (!everything && unsaid.size === 0)) return NOTHING;
            const out = [];
            for (const [key, item] of current) {
                if (at - item.since < delayMs || (!everything && !unsaid.has(key))) continue;
                unsaid.delete(key);
                out.push(say(item));
            }
            return out;
        },
        reset() {
            current = new Map();
            unsaid = new Set();
        },
        get size() { return current.size; },
        get pending() { return unsaid.size; },
    };
}
