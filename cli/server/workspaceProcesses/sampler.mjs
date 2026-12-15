import { createCoverageBlockerState } from './coverageBlockers.mjs';
import { createDeepCheck } from './deepCheck.mjs';
import { createDetailsReader } from './detailsReader.mjs';
import { createExitedStore } from './exitedStore.mjs';
import { createFingerprintService } from './fingerprints.mjs';
import { proofStampCurrent } from './locations.mjs';
import { analyzeTable, PENDING_MS, resolveOwners } from './ownership.mjs';
import {
    newProgram, nameOf, programId, programKey, publicProgram, readDirectDetails, readerLabel, sameProcess, scriptShape, setExeMemory, setExePath,
} from './programState.mjs';
import { createResourceSampler } from './resourceSampler.mjs';
import { createReaderGate } from './readerGate.mjs';
import { createRecordLog, createTimeIndex } from './records.mjs';
import { createTableReader } from './tableReader.mjs';

// One sampler run (one epoch). Every poll reads the process table through the injected `procfs`, names each program's
// owner from the minimum (pid, parent pid, start time, PID namespace), and only for a monitored owner reads more.
//
// THE INVARIANT: nothing the poll awaits, and nothing the main thread buffers or computes, scales with a size or a duration that an
// agent controls. Every wait and every buffer on the poll path, with the bound that applies:
//
// Awaited by the poll
//   the reader's helper being ready (first poll of a start) ........... readerStartWaitMs, 5 s, once
//   the process table ................................................. one turn of the event loop per TABLE_CHUNK (128) processes;
//                                                                       every read in it is a synchronous status-line read
//   monitor names, container list, last Marketplace Reinstall ......... one shared discoveryFastMs deadline (750 ms)
//   command lines of new and replaced programs ........................ commandLineWaitMs, 500 ms for the whole poll; a slower read is
//                                                                       reported unreadable and read again at the five-second check;
//                                                                       owners side by side, one program of an owner at a time
//   details of new programs (reader) .................................. detailsDeadlineMs, 800 ms, and only when a snapshot is due
// Started by the poll and left; the result is applied when it arrives, if still wanted
//   the five-second check: digest, link, deleted-check, re-open, ..... one per program at a time (`checking`); the door's per-owner
//   argument report, retry                                              share and guard decide when each request leaves
//                                                                       synchronous identity reads bracket due work and its commits;
//                                                                       unchanged programs not due incur no extra reads
//   details of a program: executable, script, fingerprints ........... the door (readerGate.mjs): 48 in all, 2 per owner, a script
//                                                                       open only when its owner's share and one of 4 lanes are free
//   hashing ........................................................... queue 256, 8 at a time, one per owner (fingerprints.mjs)
// Buffered or computed on the main thread, with the most an agent can make it
//   a command line .................................................... 256 KiB read, an answer of at most ANSWER_CAP (1 MiB); the
//                                                                       periodic check receives a 32-byte digest; the line is analysed
//                                                                       in linear time within analysisBytesPerPoll (2 MiB) per owner,
//                                                                       and the budget is the cap of the request
//   what is published of it ........................................... at most 4 KiB of masked text; long arguments by length and hash
//   programs, entries and maps ........................................ one per process of the Box (limited by the kernel); exited
//                                                                       programs 256 per owner for 60 s
//   the replay log .................................................... 5 minutes, 200,000 records, 16 MiB per owner
//   a snapshot part ................................................... 200 programs
//   open files held ................................................... 512 in all, 128 per owner, 60 s
//   status-line descriptors of the process table (procfs.mjs) ......... one per process, at most 2048 and an eighth of the soft limit on
//                                                                       open files; closed when the process leaves the table; past the
//                                                                       bound, or when one cannot be opened, the line is read by path
//   a hand-over ....................................................... a stream from the helper, never buffered here
//   peers that block file coverage .................................... one entry per agent and per fleet cause of the last list adopted;
//                                                                       said once per start or change and once per full snapshot (a
//                                                                       gap each), compared only when a list is adopted

const SNAPSHOT_PART_SIZE = 200;
const DEGRADED_GAP_MS = 10_000;

export const SAMPLER_DEFAULTS = Object.freeze({
    intervalMs: 1000,
    deepIntervalMs: 5000,
    usageIntervalMs: 10_000,
    snapshotIntervalMs: 60_000,
    argumentReportMs: 60_000,
    detailsDeadlineMs: 800,
    commandLineWaitMs: 500,
    listDeadlineMs: 2000,
    discoveryFastMs: 750,
    boxFirstPid: 1,
    clockTicksPerSecond: 100,
    pageSize: 4096,
    exitedKeepMs: 60_000,
    maxExitedPerOwner: 256,
    scriptWaitPerAgent: 32,
    transientRetries: 3,
    proofWaitMs: 120_000,
    gateSlowMs: 2000,
    coverageBlockerDelayMs: 10_000,
    transientListRetryMs: 5000,
    readerStartWaitMs: 5000,
    analysisBytesPerPoll: 2 * 1024 * 1024,
});

export function createSampler(deps) {
    const config = { ...SAMPLER_DEFAULTS, ...(deps.options || {}) };
    const { procfs: rawProcfs, reader: rawReader, now, scheduler } = deps;
    // Every request to the reader goes through one gate that keeps the requests in flight below what the helper accepts.
    // It is fair between owners, and tells (as a gap naming the agent) when an owner is held back by its own slow requests.
    const reader = createReaderGate({
        reader: rawReader, now, slowMs: config.gateSlowMs, onSaturated: (owner) => emitDegraded(owner.split('#')[0] || 'all'),
        scriptQueuePerOwner: config.scriptWaitPerAgent,
    });
    // The reader owner of each process of the last poll: the agent, `#`, and the pid and start time of its container's first
    // process (a restarted or replaced container always has a new one); `ploinky` for Ploinky's own programs.
    // Command lines are read through the same door as everything else of the owner: see `procfsPoll` below for the poll's wait.
    const labelByPid = new Map();
    const activeLabelsByOwner = new Map();
    const labelRevision = new Map();

    function retireReaderLabel(label) {
        if (!label) return;
        labelRevision.delete(label);
        void Promise.resolve(rawReader.retireOwner?.(label)).catch(() => {});
    }

    function syncActiveReaderLabels(ownersMap) {
        const nextByOwner = new Map();
        const nextRevisions = new Map();
        for (const info of ownersMap.values()) {
            let set = nextByOwner.get(info.ownerKey);
            if (!set) { set = new Set(); nextByOwner.set(info.ownerKey, set); }
            set.add(info.label);
            nextRevisions.set(info.label, info.mountRevision);
        }
        for (const [ownerKey, prevSet] of activeLabelsByOwner) {
            const nextSet = nextByOwner.get(ownerKey);
            for (const label of prevSet) {
                if (!nextSet?.has(label)) retireReaderLabel(label);
            }
        }
        for (const [label, revision] of nextRevisions) {
            if (labelRevision.has(label) && labelRevision.get(label) !== revision) retireReaderLabel(label);
        }
        activeLabelsByOwner.clear();
        for (const [ownerKey, set] of nextByOwner) activeLabelsByOwner.set(ownerKey, set);
        labelRevision.clear();
        for (const [label, revision] of nextRevisions) labelRevision.set(label, revision);
    }
    // Command lines are read by a reader of their own (a child process, in production) that lives as long as the inventory, with
    // the owners it blinded: a read that stalls blinds its owner, and a new run of the sampler does not start them clean. What the
    // reader reports is shown in this run's stream.
    const commandLines = deps.commandLines;
    Object.assign(deps.commandLineHooks, {
        ownerOf: (pid) => labelByPid.get(pid) || null,
        stalled: (label) => emitDegraded(label.split('#')[0]),
        blocked: () => emitDegraded('all'),
        unavailable: () => emitDegraded('all', 'command-line reader cannot start'),
    });
    const procfs = {
        ...rawProcfs,
        readCmdline: (pid, maxBytes, options) => commandLines.read(pid, maxBytes, options),
        readCmdlineDigest: (pid, maxBytes) => commandLines.read(pid, maxBytes, { digestOnly: true }),
    };
    let readerStart = null;
    const log = createRecordLog({
        epoch: deps.epoch, now, retentionMs: deps.retentionMs, maxRecords: deps.maxRecords, maxBytesPerOwner: deps.maxBytesPerOwner,
    });
    const timeIndex = deps.timeIndex || createTimeIndex();
    const programs = new Map();
    const exited = createExitedStore({ keepMs: config.exitedKeepMs, maxPerOwner: config.maxExitedPerOwner });
    const analysisBudgets = new Map();
    // Maps of the owners found by the last poll and by this one: two of each, used in turn, so that nothing is allocated per poll.
    let lastOwners = new Map();
    let spareOwners = new Map();
    let spareIndex = new Map();
    const monitoredKeys = new Set();
    const pendingSince = new Map();
    const unmonitoredSince = new Map();
    const degradedAt = new Map();
    const snapshotDue = { all: true, agents: new Set() };
    let keptContainers = [];
    let keptSignature = null;
    let keptIdentities = new Map();
    const containerIdentities = new WeakMap();
    let collection = null;
    let fastClock = null;
    // A list built while the helper could not answer (`fileCoverageTransient`) is used, but asked for again from this time on.
    let transientRetryAt = null;
    // The peers that block file coverage, from the last list adopted (see coverageBlockers.mjs).
    const coverageBlockers = createCoverageBlockerState({ delayMs: config.coverageBlockerDelayMs });
    const mismatchSince = new Map();
    let lastPollAt = null;
    let lastUsageAt = null;
    let lastSnapshotAt = null;
    let inFlight = null;
    let lastPollEnded = null;
    let running = false;
    let timer = null;
    let completedPolls = 0;
    let monitoredOwners = new Map();
    let ownerIndex = new Map();

    // The last-Reinstall lookups of one poll share one deadline: after it no more are asked, however many containers there are.
    let reinstallClock = null;
    function lastReinstallBounded(agent) {
        if (now() >= fastClock.until) return undefined;
        if (!reinstallClock) {
            reinstallClock = { done: false, handle: null, promise: null };
            reinstallClock.promise = new Promise((resolve) => {
                reinstallClock.handle = scheduler.setTimeout(() => { reinstallClock.done = true; resolve(undefined); }, Math.max(0, fastClock.until - now()));
                reinstallClock.handle?.unref?.();
            });
        }
        if (reinstallClock.done) return undefined;
        return Promise.race([Promise.resolve(deps.lastReinstall(agent)), reinstallClock.promise]);
    }
    const tables = createTableReader({ procfs, lastReinstall: deps.lastReinstall ? lastReinstallBounded : undefined });
    const fingerprints = createFingerprintService({
        reader, now, limits: deps.fingerprintLimits,
        onDegraded: ({ reason, owner }) => emitDegraded(reason === 'queue-full' ? 'all' : owner),
    });

    let policySerial = 0;
    let policyCache = { source: null, state: { known: false, off: new Set(), serial: policySerial } };
    function policyState() {
        const policy = deps.getPolicy();
        if (policyCache.source !== policy) policyCache = { source: policy, state: { known: Boolean(policy), off: new Set(policy ? policy.off : []), serial: ++policySerial } };
        return policyCache.state;
    }

    function ownerMonitored(ownerKey) {
        const policy = policyState();
        if (!policy.known) return false;
        if (ownerKey === 'ploinky') return true;
        if (ownerKey === 'pending' || ownerKey === 'unknown') return false;
        return !policy.off.has(ownerKey);
    }

    function emit(type, fields, ownerKey = null) {
        if (!running) return null;
        return log.append(type, fields, { owner: ownerKey });
    }

    function emitGap(from, to, reason, scope, extra = null) {
        return emit('gap', extra ? { from, to, reason, scope, ...extra } : { from, to, reason, scope });
    }

    // `detail` (optional, additive) says why coverage was lost when the scope alone does not.
    function emitDegraded(scope, detail = null) {
        const at = now();
        const key = detail ? `${scope}:${detail}` : scope;
        const last = degradedAt.get(key);
        if (last !== undefined && at - last < DEGRADED_GAP_MS) return;
        degradedAt.set(key, at);
        emitGap(at, at, 'degraded', scope, detail ? { detail } : null);
    }

    // Says the peers that block file coverage: the ones not yet said, or all of them (right after a full snapshot, so that a
    // subscriber needs no other record to know the state). One `gap` per peer, never tagged with an owner (see coverageBlockers.mjs).
    // Nothing is compared or computed here unless a list was adopted or a full snapshot was taken.
    function announceCoverageBlockers(everything) {
        if (!everything && coverageBlockers.pending === 0) return;
        const at = now();
        for (const { scope, detail } of coverageBlockers.take(everything, at)) emitGap(at, at, 'degraded', scope, { detail });
    }

    function isLive(prog) {
        return running && !prog.dropped && (programs.get(prog.key) === prog || exited.get(prog.key) === prog) && ownerMonitored(prog.ownerKey);
    }

    // ----- records for one program -----

    function emitFingerprint(prog, id, which, result) {
        if (!ownerMonitored(prog.ownerKey)) return;
        if (result.unavailable) emit('fingerprint', { id, which, unavailable: result.unavailable, reason: result.reason }, prog.ownerKey);
        else emit('fingerprint', { id, which, sha256: result.sha256, bytes: result.bytes }, prog.ownerKey);
    }

    function flushPending(prog) {
        const queued = prog.pendingFingerprints.splice(0);
        for (const item of queued) {
            if (item.id.gen !== prog.gen || item.epoch === prog.fileEpoch[item.which]) emitFingerprint(prog, item.id, item.which, item.result);
        }
    }

    // A failure the core will try again is not an answer: nothing is emitted for it. After `transientRetries` failed retries the
    // answer becomes final, and the lost coverage is reported.
    function deliverFingerprint(prog, id, which, answer, epoch = prog.fileEpoch[which]) {
        if (id.gen === prog.gen && epoch !== prog.fileEpoch[which]) return;
        const { transient, ...settled } = answer;
        // One final answer only: what was settled for this file of this generation is not said again, whatever arrives later.
        if (id.gen === prog.gen && prog.fingerprints[which]) return;
        let result = settled;
        if (transient) {
            // A program that has exited, or an older generation of it, cannot be tried again: what is known is final now.
            if (id.gen !== prog.gen || prog.exited) {
                result = { unavailable: 'refused', reason: `${settled.reason} (not tried again: ${prog.exited ? 'the program exited' : 'the program was replaced'})` };
                emitDegraded('all');
            } else {
                prog.failures[which] += 1;
                prog.lastFailure[which] = settled.reason;
                if (prog.failures[which] <= config.transientRetries) { prog.retryDetails = true; return; }
                result = { unavailable: 'refused', reason: `${settled.reason} (still failing after ${config.transientRetries} retries)` };
                emitDegraded('all');
            }
        } else if (id.gen === prog.gen && !settled.unavailable && prog.failures) {
            prog.failures[which] = 0;
        }
        if (id.gen === prog.gen) {
            prog.fingerprints[which] = result;
            if (prog.proofWait) delete prog.proofWait[which];
        }
        if (!prog.announced && !prog.exited) prog.pendingFingerprints.push({ id, which, result, epoch });
        else emitFingerprint(prog, id, which, result);
    }

    // An agent file found `unverified` before its container's proof caught up with the mount table (see detailsReader.mjs) waits
    // for the next mount revision, which reads it again, for at most `proofWaitMs` from the first such verdict. Then, or when the
    // program exits first, the final answer is the one a current proof would have given: `restricted`. Decided on the poll, with no
    // reader work; a program that already has its answer is left alone.
    const UNVERIFIED = Object.freeze({ unavailable: 'restricted', reason: 'mount origin could not be verified' });
    function awaitProof(prog, id, which) {
        if (id.gen !== prog.gen || prog.fingerprints[which]) return;
        if (prog.exited) { deliverFingerprint(prog, id, which, UNVERIFIED); return; }
        prog.proofWait ||= {};
        if (prog.proofWait[which] === undefined) prog.proofWait[which] = now();
    }
    function endProofWait(prog, id, which) {
        if (id.gen === prog.gen && prog.proofWait) delete prog.proofWait[which];
    }
    // `force`: the generation will not be read again (it exited, or exec replaced it), so what still waits is answered now.
    function settleProofWait(prog, t, force = prog.exited) {
        if (!prog.proofWait) return;
        for (const which of ['exe', 'script']) {
            const since = prog.proofWait[which];
            if (since === undefined || (!force && t - since < config.proofWaitMs)) continue;
            delete prog.proofWait[which];
            if (!prog.fingerprints[which]) deliverFingerprint(prog, programId(prog), which, UNVERIFIED);
        }
    }

    function snapshotPendingFor(ownerKey) {
        return snapshotDue.all || snapshotDue.agents.has(ownerKey);
    }

    function announce(prog) {
        if (!prog.ready || prog.announced || prog.exited || !ownerMonitored(prog.ownerKey)) return;
        if (snapshotPendingFor(prog.ownerKey)) return;
        prog.announced = true;
        emit('started', { program: publicProgram(prog) }, prog.ownerKey);
        flushPending(prog);
    }

    // ----- reading the details of one program through the reader -----

    const details = createDetailsReader({
        reader, fingerprints, isLive, ownerMonitored, deliverFingerprint, awaitProof, endProofWait, announce, emit, deps,
        onDegraded: (scope) => emitDegraded(scope),
    });
    const { readDetails, confirmDeleted } = details;
    const deepCheck = createDeepCheck({
        procfs, reader, fingerprints, config, isLive, readDetails, confirmDeleted, emit, emitDegraded, budgetFor, digestFor,
    });

    // The keyed digest of inline code is per owner (see inventory.mjs).
    function digestFor(ownerKey) {
        return deps.inlineDigest ? (text) => deps.inlineDigest(ownerKey, text) : null;
    }

    function budgetFor(ownerKey) {
        if (!analysisBudgets.has(ownerKey)) analysisBudgets.set(ownerKey, { initial: config.analysisBytesPerPoll, remaining: config.analysisBytesPerPoll });
        return analysisBudgets.get(ownerKey);
    }

    // ----- ownership and policy -----

    // The container list is asked for only when it can have changed, judged on every poll from what the poll already has:
    // the names of the trusted container monitors in the process table and the registry stamp. It is asked for again while a
    // namespace is pending, and after a failed read. A list that failed to load is never remembered as good.
    function stampOf() {
        try { return String(deps.containersStamp?.() ?? ''); } catch { return `unreadable:${now()}`; }
    }

    // A namespace is still open when no listed container explains it: its monitor names no listed container (pending), or names
    // one whose entry does not point at this namespace (a stale entry). Both are asked about again for a bounded time.
    function hasPendingNamespace(analysis, t) {
        const known = new Set(keptContainers.map((container) => container.name));
        let open = false;
        for (const [ns, { conmon }] of analysis.candidates) {
            const named = tables.nameOf(conmon);
            const clock = named && known.has(named) ? mismatchSince : pendingSince;
            if (clock === mismatchSince && !mismatchSince.has(ns)) mismatchSince.set(ns, t);
            const since = clock.get(ns);
            if (since === undefined || t - since <= PENDING_MS) open = true;
        }
        for (const ns of [...mismatchSince.keys()]) if (!analysis.candidates.has(ns)) mismatchSince.delete(ns);
        return open;
    }

    function identity(entry) { return entry ? `${entry.pid}:${entry.start}:${entry.ns || ''}` : ''; }
    function monitorIdentity(table, analysis) {
        return [...table.values()].filter((entry) => entry.comm === 'conmon' && analysis.info.get(entry.pid)?.trusted)
            .map(identity).sort().join('\n');
    }
    function policyKey(policy) { return `${policy.serial}:${policy.known ? [...policy.off].sort().join('\n') : '?'}`; }
    function monitorFor(table, first) {
        const seen = new Set();
        let entry = first && table.get(first.ppid);
        while (entry && !seen.has(entry.pid)) {
            if (entry.comm === 'conmon') return entry;
            seen.add(entry.pid);
            entry = table.get(entry.ppid);
        }
        return null;
    }
    function retained(table, analysis, dirty) {
        return keptContainers.filter((container) => {
            const saved = keptIdentities.get(container.name);
            const first = table.get(container.firstPid);
            const monitor = monitorFor(table, first);
            return saved && identity(first) === saved.first && identity(monitor) === saved.monitor
                && monitor?.comm === 'conmon' && analysis.info.get(monitor.pid)?.trusted;
        }).map((container) => dirty ? { ...container, privateRoot: undefined,
            mountProof: { ...container.mountProof, complete: false, privateRootOnly: false },
            mountRevision: `dirty:${container.mountRevision || ''}` } : container);
    }
    async function containersFor(table, policy, t) {
        let analysis = analyzeTable({ table, containers: keptContainers, boxFirstPid: config.boxFirstPid });
        const stamp = stampOf();
        const policyId = policyKey(policy);
        const monitors = monitorIdentity(table, analysis);
        const pending = hasPendingNamespace(analysis, t);
        if (!collection) {
            const snapshot = new Map([...table].map(([pid, entry]) => [pid, { ...entry }]));
            const snapshotAnalysis = analyzeTable({ table: snapshot, containers: keptContainers, boxFirstPid: config.boxFirstPid });
            const refreshKey = {};
            const monitored = new Set(policy.off);
            const isMonitored = (owner) => policy.known && owner !== 'pending' && owner !== 'unknown'
                && !monitored.has(owner) && ownerMonitored(owner);
            const job = { stamp, policyId, monitors, snapshot, refreshKey, done: false, started: t };
            collection = job;
            job.promise = (async () => {
                const names = policy.known ? await tables.readMonitorNames(snapshot, snapshotAnalysis) : { names: [], found: new Map() };
                if (!running || collection !== job) return { stopped: true };
                const signature = `${names.names.join('\n')}\0${stamp}\0${policyId}`;
                const changed = keptSignature === null || signature !== keptSignature || pending
                    || (transientRetryAt !== null && t >= transientRetryAt);
                if (!changed) return { names, signature, list: null, changed };
                try { return { names, signature, list: await deps.listContainers({ isMonitored, refreshKey }), changed }; }
                catch { return { names, signature, failed: true, changed }; }
            })().then((result) => { job.result = result; job.done = true; }, () => { job.result = { failed: true }; job.done = true; });
        }
        const job = collection;
        if (!job.done) await Promise.race([job.promise, fastClock.promise]);
        if (!running || collection !== job) return { containers: [], analysis };
        if (job.done) {
            collection = null;
            const result = job.result;
            const current = job.stamp === stampOf() && job.policyId === policyKey(policyState())
                && job.monitors === monitorIdentity(table, analysis);
            const list = result.list;
            const identitiesMatch = !Array.isArray(list) || list.every((container) => {
                const before = job.snapshot.get(container.firstPid);
                const after = table.get(container.firstPid);
                return identity(before) && identity(before) === identity(after)
                    && identity(monitorFor(job.snapshot, before)) === identity(monitorFor(table, after));
            });
            // Stale identities prevent adoption. A discovery error still needs to reach the monitor.
            if (result.failed || (result.changed && !Array.isArray(list))) {
                keptSignature = null;
                emitDegraded('all', 'container list failed');
            } else if (current && identitiesMatch && (!Array.isArray(list) || !Object.hasOwn(list, 'refreshKey') || list.refreshKey === job.refreshKey)) {
                if (result.names) tables.adoptMonitorNames(result.names.found);
                if (Array.isArray(list)) {
                    keptContainers = list;
                    keptIdentities = new Map(list.map((container) => {
                        const first = table.get(container.firstPid);
                        const saved = { first: identity(first), monitor: identity(monitorFor(table, first)) };
                        containerIdentities.set(container, saved);
                        return [container.name, saved];
                    }));
                    keptSignature = result.signature;
                    coverageBlockers.adopt(list, now());
                    transientRetryAt = list.fileCoverageTransient === true ? t + config.transientListRetryMs : null;
                }
            } else keptSignature = null;
        } else if (t - job.started >= config.listDeadlineMs) {
            emitDegraded('all', 'container discovery timed out');
        }
        const dirty = !job.done || keptSignature === null || job.stamp !== stamp || job.policyId !== policyId || job.monitors !== monitors;
        const containers = retained(table, analysis, dirty);
        analysis = analyzeTable({ table, containers, boxFirstPid: config.boxFirstPid });
        return { containers, analysis };
    }

    // A promise that is waited for at most `ms`: after that the answer is `undefined` and the late result is left alone.
    function bounded(promise, ms) {
        return new Promise((resolve, reject) => {
            const handle = scheduler.setTimeout(() => resolve(undefined), ms);
            handle?.unref?.();
            Promise.resolve(promise).then((value) => { scheduler.clearTimeout(handle); resolve(value); }, (error) => { scheduler.clearTimeout(handle); reject(error); });
        });
    }

    function ownerKeyOf(owner) {
        return owner.kind === 'agent' ? owner.container.agent : owner.kind;
    }

    function dropOwnerState(ownerKey) {
        for (const prog of [...programs.values()]) if (prog.ownerKey === ownerKey) { prog.dropped = true; programs.delete(prog.key); }
        const labels = activeLabelsByOwner.get(ownerKey);
        if (labels) {
            for (const label of labels) retireReaderLabel(label);
            activeLabelsByOwner.delete(ownerKey);
        }
        exited.dropOwner(ownerKey);
        fingerprints.dropOwner(ownerKey);
        log.purgeOwner(ownerKey);
        deps.onOwnerOff?.(ownerKey);
    }

    // Opens and closes the "monitoring is off" intervals. Returns the scopes that just ended.
    function updateUnmonitored(policy, present, t) {
        const wanted = new Set();
        if (!policy.known) wanted.add('all');
        else for (const agent of policy.off) wanted.add(agent);
        if (present.has('pending')) wanted.add('pending');
        if (present.has('unknown')) wanted.add('unknown');
        for (const scope of wanted) {
            if (unmonitoredSince.has(scope)) continue;
            unmonitoredSince.set(scope, t);
            if (scope !== 'all' && scope !== 'pending' && scope !== 'unknown') dropOwnerState(scope);
            emitGap(t, t, 'monitoring-off', scope);
        }
        for (const [scope, since] of [...unmonitoredSince]) {
            if (wanted.has(scope)) continue;
            unmonitoredSince.delete(scope);
            emitGap(since, t, 'monitoring-off', scope);
            if (scope === 'all') snapshotDue.all = true;
            else if (scope !== 'pending' && scope !== 'unknown') snapshotDue.agents.add(scope);
        }
    }

    // ----- one poll -----

    // Returns the new program, null when the process is gone, or 'deferred' when the owner's analysis budget for this poll is spent.
    async function discover(entry, owner, t, via) {
        const direct = await readDirectDetails(via, entry.pid, {
            // Same-poll [t0, t2] metadata bracket (post-read sameProcess at programState.mjs:64; metadata reads only, never file opens).
            identity: entry, preVerified: true, active: () => running, budget: budgetFor(owner.key),
            withholdEngine: owner.kind === 'ploinky', inlineDigest: digestFor(owner.key),
        });
        if (!running || !direct) return null;
        if (direct.deferred) return 'deferred';
        const prog = newProgram({ entry, owner, direct, now: t });
        prog.rootId = deps.readRootId && !owner.nested ? deps.readRootId(entry.pid) : null;
        prog.lastDeepAt = t - (entry.pid % 5) * config.intervalMs;
        programs.set(prog.key, prog);
        return prog;
    }

    // The command line of a program arrived after its poll had given up waiting: it is analysed and taken over as any report of
    // arguments is (a `changed` record for an announced program, the `started` record for one not yet announced).
    function applyLate(prog, real) {
        emitDegraded(prog.ownerKey, 'command line was read late');
        const gen = prog.gen;
        const epoch = prog.commandEpoch;
        const identity = { pid: prog.pid, start: prog.start, startStack: prog.startStack };
        real.then(async (cmdline) => {
            if (!cmdline || !isLive(prog) || prog.exited || prog.gen !== gen || prog.commandEpoch !== epoch || !sameProcess(procfs, identity)) return;
            const again = await readDirectDetails({ ...procfs, readCmdline: async () => cmdline }, prog.pid, {
                identity, active: () => isLive(prog) && !prog.exited, previousUid: prog.uid, previousOwnerId: prog.ownerId, budget: budgetFor(prog.ownerKey), withholdEngine: prog.ownerKind === 'ploinky', inlineDigest: digestFor(prog.ownerKey),
            });
            if (!again?.analysis || !isLive(prog) || prog.exited || prog.gen !== gen || prog.commandEpoch !== epoch) return;
            prog.argChanges = 0;
            deepCheck.adopt(prog, again.analysis, again.digest, now(), 1);
        }, () => {});
    }

    async function handleReplaced(prog, entry, via) {
        const gen = prog.gen;
        const version = prog.detailsVersion;
        const epoch = prog.commandEpoch;
        const direct = await readDirectDetails(via, entry.pid, { identity: entry, active: () => isLive(prog) && !prog.exited, budget: budgetFor(prog.ownerKey), withholdEngine: prog.ownerKind === 'ploinky', inlineDigest: digestFor(prog.ownerKey) });
        if (!running || !direct || !isLive(prog) || prog.exited || prog.gen !== gen || prog.detailsVersion !== version
            || prog.commandEpoch !== epoch) return null;
        if (direct.deferred) { emitDegraded(prog.ownerKey); return null; }
        // The files of the replaced generation that still waited for the proof get their final answer under its own id.
        settleProofWait(prog, now(), true);
        delete prog.pendingHistorical;
        prog.gen += 1;
        prog.fileEpoch = { exe: 0, script: 0 };
        prog.proofWait = null;
        prog.startStack = entry.startStack;
        prog.rootId = deps.readRootId && !prog.nested ? deps.readRootId(entry.pid) : null;
        prog.uid = direct.uid;
        prog.ownerId = direct.ownerId;
        prog.cmd = direct.analysis.cmd;
        prog.signals = direct.analysis.signals;
        prog.cmdDigest = direct.digest;
        prog.scriptChoice = direct.analysis.script;
        prog.exe = setExeMemory(setExePath({ deleted: false, linkText: direct.linkText, confirmedFor: '', dirWorldWritable: null, location: null }, direct.executable), direct.linkText);
        prog.script = scriptShape(direct.analysis.script);
        prog.files = { exe: null, script: null };
        prog.fingerprints = { exe: null, script: null };
        prog.name = nameOf({ executable: direct.executable, cmd: direct.analysis.cmd, comm: entry.comm });
        prog.argChanges = 0;
        prog.failures = { exe: 0, script: 0 };
        prog.lastFailure = { exe: '', script: '' };
        prog.pendingChange = true;
        prog.ready = false;
        return prog;
    }

    function exitProgram(prog, t) {
        programs.delete(prog.key);
        const historical = prog.pendingHistorical;
        if (historical && historical.id.gen === prog.gen && historical.ownerKey === prog.ownerKey && historical.owner === prog.readerLabel
            && historical.mountRevision === prog.container?.mountRevision
            && (prog.ownerKind !== 'agent' || proofStampCurrent(reader, historical.proof))
            && historical.epoch.exe === prog.fileEpoch.exe && historical.epoch.script === prog.fileEpoch.script) {
            prog.exe = historical.exe;
            prog.script = historical.script;
            prog.files = historical.files;
        }
        delete prog.pendingHistorical;
        const monitored = ownerMonitored(prog.ownerKey);
        const partial = !prog.announced;
        const id = programId(prog);
        exited.add(prog, t);
        if (!monitored) return;
        emit('exited', partial ? { id, partial: true } : { id }, prog.ownerKey);
        if (partial) prog.pendingFingerprints.splice(0).forEach((item) => emitFingerprint(prog, item.id, item.which, item.result));
        // A file still waiting for its container's proof gets its final answer now: it will not be read again.
        settleProofWait(prog, t);
        // A file whose fingerprint failed in a way that was to be tried again gets its final answer now: there will be no retry.
        for (const which of ['exe', 'script']) {
            if (prog.failures[which] > 0 && !prog.fingerprints[which]) {
                deliverFingerprint(prog, id, which, { unavailable: 'refused', reason: prog.lastFailure[which] || 'reader unavailable', transient: true });
            }
        }
    }

    // A program whose attribution changed is reported as gone under its old owner; it starts again under the new one.
    function retire(prog) {
        programs.delete(prog.key);
        prog.dropped = true;
        if (ownerMonitored(prog.ownerKey)) emit('exited', prog.announced ? { id: programId(prog) } : { id: programId(prog), partial: true }, prog.ownerKey);
    }

    const resources = createResourceSampler({
        reader, procfs, getPolicy: deps.getPolicy,
        isCurrent: (prog) => running && programs.get(prog.key) === prog && ownerMonitored(prog.ownerKey)
            && sameProcess(procfs, { pid: prog.pid, start: prog.start, startStack: prog.startStack }),
    });

    function emitUsage(t) {
        const policy = deps.getPolicy();
        if (!policy) return;
        const boot = procfs.readBootInfo?.();
        if (boot) resources.schedule(programs.values(), boot.sampledBootMs);
        const groups = new Map();
        for (const prog of programs.values()) {
            if (!prog.ready || !ownerMonitored(prog.ownerKey)) continue;
            if (!groups.has(prog.ownerKey)) groups.set(prog.ownerKey, []);
            groups.get(prog.ownerKey).push([
                prog.pid, prog.start, prog.gen,
                Math.round((prog.cpuTicks / config.clockTicksPerSecond) * 1000) / 1000,
                prog.rssPages * config.pageSize,
                ...(boot ? [{ v: 1, bootId: boot.bootId, ageSeconds: Math.max(0, boot.sampledBootMs / 1000 - prog.start / config.clockTicksPerSecond),
                    sampledBootMs: boot.sampledBootMs,
                    ...Object.fromEntries((policy?.diskMetrics || []).map((metric) => [metric, resources.result(prog, metric, policy, boot.sampledBootMs)])),
                }] : []),
            ]);
        }
        for (const [ownerKey, samples] of groups) emit('usage', { samples, sampledAt: t }, ownerKey);
    }

    function emitSnapshot({ agent = null } = {}) {
        const groups = new Map();
        for (const prog of programs.values()) {
            if (!prog.ready || !ownerMonitored(prog.ownerKey)) continue;
            if (agent && prog.ownerKey !== agent) continue;
            if (!groups.has(prog.ownerKey)) groups.set(prog.ownerKey, []);
            groups.get(prog.ownerKey).push(prog);
        }
        const parts = [];
        for (const [ownerKey, list] of groups) {
            for (let at = 0; at < list.length; at += SNAPSHOT_PART_SIZE) parts.push({ ownerKey, list: list.slice(at, at + SNAPSHOT_PART_SIZE) });
        }
        if (!parts.length) parts.push({ ownerKey: null, list: [] });
        const asOf = log.head;
        parts.forEach((part, index) => {
            for (const prog of part.list) prog.announced = true;
            const fields = { asOf, part: index + 1, parts: parts.length, programs: part.list.map((prog) => publicProgram(prog, { withFingerprints: true })) };
            if (agent) fields.scope = agent;
            emit('snapshot', fields, part.ownerKey);
        });
        for (const prog of programs.values()) if (prog.announced) flushPending(prog);
        lastSnapshotAt = now();
        // Newer than the snapshot just taken, so that "newer than the last full snapshot" means "still blocking".
        if (!agent) announceCoverageBlockers(true);
    }

    function poll() {
        if (inFlight) return inFlight;
        if (!running) return Promise.resolve(false);
        inFlight = runPoll().finally(() => { inFlight = null; });
        return inFlight;
    }

    async function runPoll() {
        // The first poll of a start waits, for a bounded time, for the reader's helper to be ready.
        if (readerStart) {
            const starting = readerStart;
            readerStart = null;
            await waitFor(starting, config.readerStartWaitMs);
        }
        if (!running) return false;
        const t = now();
        fastClock = { until: t + config.discoveryFastMs };
        fastClock.promise = new Promise((resolve) => { fastClock.handle = scheduler.setTimeout(resolve, config.discoveryFastMs); fastClock.handle?.unref?.(); });
        // The command lines of this poll's new and replaced programs are waited for until a deadline that starts when the reads are
        // issued. A read that misses it leaves its program published with an unreadable command line and a degraded gap for its
        // owner; the late answer is applied when it arrives (`applyLate`).
        let deadlineTimer = null;
        let deadline = null;
        let deadlinePassed = false;
        reinstallClock = null;
        const startClock = () => {
            deadline = new Promise((resolve) => {
                deadlineTimer = scheduler.setTimeout(() => { deadlinePassed = true; resolve(); }, config.commandLineWaitMs);
                deadlineTimer?.unref?.();
            });
        };
        const tooSlow = () => deadline.then(() => { throw Object.assign(new Error('command line read is slow'), { code: 'slow' }); });
        const lateReads = new Map();
        const procfsPoll = {
            ...procfs,
            readCmdline: (pid, maxBytes, options) => {
                const real = procfs.readCmdline(pid, maxBytes, options);
                real.catch(() => {});
                const raced = Promise.race([real, tooSlow()]);
                raced.catch((error) => { if (error?.code === 'slow') lateReads.set(pid, real); });
                return raced;
            },
        };
        try {
            if (lastPollAt !== null && t - lastPollAt > 2 * config.intervalMs) {
                emitGap(lastPollAt, t, 'overrun', 'all');
                snapshotDue.all = true;
            }
            lastPollAt = t;
            let pids;
            try { pids = procfs.listPids(); } catch { return false; }
            const table = await tables.buildTable(pids);
            if (!running) return false;
            if (tables.takeUnreadable() > 0) emitDegraded('all', 'process status could not be read');
            const policy = policyState();
            analysisBudgets.clear();
            const { containers, analysis } = await containersFor(table, policy, t);
            if (!running) return false;
            const currentByName = new Map(containers.map((container) => [container.name, container]));
            const cleanContainers = new Set(keptContainers);
            const previousOwners = new Map();
            for (const [key, owner] of lastOwners) {
                if (owner.kind !== 'agent') { previousOwners.set(key, owner); continue; }
                const current = currentByName.get(owner.container.name);
                const before = containerIdentities.get(owner.container);
                const after = current && containerIdentities.get(current);
                if (current && cleanContainers.has(current) && before && after
                    && before.first === after.first && before.monitor === after.monitor
                    && current.firstPid === owner.container.firstPid && current.agent === owner.container.agent
                    && current.instance === owner.container.instance && current.enableGeneration === owner.container.enableGeneration) {
                    previousOwners.set(key, { ...owner, container: current });
                }
            }
            const owners = resolveOwners({
                table, containers, conmonNames: tables.conmonNameMap(), pendingSince, now: t, boxFirstPid: config.boxFirstPid,
                previousOwners, analysis, allowNameFallback: false,
            });
            const foundOwners = spareOwners;
            foundOwners.clear();
            const present = new Set();
            for (const owner of owners.values()) {
                if (owner.kind === 'pending' || owner.kind === 'unknown') present.add(owner.kind);
            }
            updateUnmonitored(policy, present, t);
            monitoredOwners = new Map();
            const foundIndex = spareIndex;
            foundIndex.clear();
            labelByPid.clear();
            monitoredKeys.clear();
            const fresh = new Set();
            const discoveries = new Map();
            const replacements = new Map();
            const queue = (map, owner, job) => { if (!map.has(owner)) map.set(owner, []); map.get(owner).push(job); };
            for (const entry of table.values()) {
                const found = owners.get(entry.pid);
                const ownerKey = ownerKeyOf(found);
                const key = entry.key;
                foundIndex.set(key, ownerKey);
                foundOwners.set(key, found);
                if (!ownerMonitored(ownerKey)) continue;
                monitoredKeys.add(key);
                // One public owner per container: an agent's main container and its canary run together under one agent reference.
                const memoKey = found.kind === 'agent' ? found.container.name : found.kind;
                if (!monitoredOwners.has(memoKey)) {
                    const first = found.kind === 'agent' ? table.get(found.container.firstPid) : null;
                    monitoredOwners.set(memoKey, {
                        ownerKey,
                        mountRevision: found.container?.mountRevision,
                        publicOwner: found.kind === 'agent' ? await tables.publicOwnerFor(found.container, containers) : { kind: found.kind },
                        label: found.kind === 'agent' ? readerLabel(ownerKey, found.container.firstPid, first ? first.start : 0) : 'ploinky',
                    });
                }
                if (!running) return false;
                const { publicOwner, label } = monitoredOwners.get(memoKey);
                labelByPid.set(entry.pid, label);
                let prog = programs.get(key);
                let carriedGeneration = 0;
                if (prog && prog.ownerKey !== ownerKey) {
                    carriedGeneration = prog.gen;
                    retire(prog);
                    prog = null;
                }
                if (!prog) {
                    const owner = { key: ownerKey, kind: found.kind, container: found.container, publicOwner, label, nested: found.nested, origin: found.origin };
                    queue(discoveries, ownerKey, async () => {
                        let created = null;
                        try { created = await discover(entry, owner, t, procfsPoll); } catch { created = null; }
                        if (created === 'deferred') { emitDegraded(ownerKey); monitoredKeys.delete(key); return; }
                        if (created) {
                            if (carriedGeneration) created.gen = carriedGeneration + 1;
                            fresh.add(created);
                            if (lateReads.has(entry.pid)) applyLate(created, lateReads.get(entry.pid));
                        }
                    });
                    continue;
                }
                if (prog.container?.mountRevision !== found.container?.mountRevision) {
                    prog.detailsVersion += 1;
                    prog.fileEpoch.exe += 1;
                    prog.fileEpoch.script += 1;
                    prog.pendingFingerprints.length = 0;
                    prog.files = { exe: null, script: null };
                    prog.fingerprints = { exe: null, script: null };
                    prog.retryDetails = true;
                    if (!prog.ready) fresh.add(prog);
                }
                prog.container = found.container;
                prog.ownerPublic = publicOwner;
                prog.readerLabel = label;
                prog.ppid = entry.ppid;
                prog.cpuTicks = entry.utime + entry.stime;
                prog.rssPages = entry.rssPages;
                if (entry.startStack !== prog.startStack) {
                    queue(replacements, ownerKey, async () => {
                        try {
                            if (await handleReplaced(prog, entry, procfsPoll)) {
                                fresh.add(prog);
                                if (lateReads.has(entry.pid)) applyLate(prog, lateReads.get(entry.pid));
                            }
                        } catch { /* the next poll sees the same change and tries again */ }
                    });
                } else if (!prog.ready && !prog.detailsPending) {
                    fresh.add(prog);
                }
            }
            syncActiveReaderLabels(monitoredOwners);
            // The command lines of new and replaced programs: owners side by side, one program of an owner at a time, so that the
            // owner's budget is spent before more bytes are asked for. The wait is bounded for the whole poll, and what follows the
            // deadline gives the event loop a turn between programs.
            if (discoveries.size || replacements.size) startClock();
            await Promise.all([...discoveries.values(), ...replacements.values()].map(async (jobs) => {
                for (const job of jobs) {
                    if (deadlinePassed) await new Promise((resolve) => { setImmediate(resolve); });
                    if (!running) return;
                    await job();
                }
            }));
            if (!running) return false;
            spareOwners = lastOwners;
            lastOwners = foundOwners;
            spareIndex = ownerIndex;
            ownerIndex = foundIndex;
            for (const prog of [...programs.values()]) {
                if (!monitoredKeys.has(prog.key)) {
                    const stillThere = table.get(prog.pid)?.key === prog.key;
                    if (stillThere) { prog.dropped = true; programs.delete(prog.key); } else exitProgram(prog, t);
                }
            }
            exited.expire(t);
            const tasks = Array.from(fresh, (prog) => {
                const task = readDetails(prog).catch(() => {});
                prog.detailsPending = task;
                void task.finally(() => { if (prog.detailsPending === task) prog.detailsPending = null; });
                return task;
            });
            // The checks that are due are started in one go, so that their digests travel in one batch, and are left: a check that
            // needs the reader finishes when the reader answers, never holding up the poll.
            for (const prog of programs.values()) {
                settleProofWait(prog, t);
                if (!prog.ready || prog.checking || t - prog.lastDeepAt < config.deepIntervalMs) continue;
                prog.checking = true;
                // Same-poll [t0, t2] metadata bracket verified by tableReader at poll start and programState.mjs:64 post-read.
                deepCheck(prog, t, { preVerified: true }).catch(() => {}).finally(() => { prog.checking = false; });
            }
            // The details of new programs are waited for only when a snapshot is due, so that it is complete; otherwise each is
            // announced when it is ready.
            const snapshotNow = !unmonitoredSince.has('all') && (snapshotDue.all || lastSnapshotAt === null || snapshotDue.agents.size > 0 || t - lastSnapshotAt >= config.snapshotIntervalMs);
            if (tasks.length && snapshotNow && config.detailsDeadlineMs > 0) await waitFor(Promise.allSettled(tasks), config.detailsDeadlineMs);
            if (!running) return false;
            fingerprints.sweep();
            // While no policy is known nothing is monitored: the stream carries only the gap, no snapshot.
            if (!unmonitoredSince.has('all')) {
                if (snapshotDue.all || lastSnapshotAt === null || t - lastSnapshotAt >= config.snapshotIntervalMs) {
                    const periodicStats = lastSnapshotAt === null || t - lastSnapshotAt >= config.snapshotIntervalMs;
                    emitSnapshot();
                    if (periodicStats && deps.onReaderStats) {
                        void Promise.resolve(rawReader.stats?.()).then((stats) => {
                            if (stats) deps.onReaderStats(stats);
                        }).catch(() => {});
                    }
                } else {
                    for (const agent of snapshotDue.agents) emitSnapshot({ agent });
                }
                snapshotDue.all = false;
                snapshotDue.agents.clear();
            }
            announceCoverageBlockers(false);
            if (lastUsageAt === null || t - lastUsageAt >= config.usageIntervalMs) { lastUsageAt = t; emitUsage(t); }
            for (const prog of programs.values()) announce(prog);
            timeIndex.note(log.epoch, log.head, t);
            log.trim(t);
            completedPolls += 1;
            return true;
        } finally {
            scheduler.clearTimeout(deadlineTimer);
            scheduler.clearTimeout(fastClock?.handle);
            scheduler.clearTimeout(reinstallClock?.handle);
            lastPollEnded = now();
        }
    }

    function waitFor(promise, ms) {
        return new Promise((resolve) => {
            const handle = scheduler.setTimeout(resolve, ms);
            handle?.unref?.();
            promise.then(() => { scheduler.clearTimeout(handle); resolve(); });
        });
    }

    function schedule(delay) {
        if (!running) return;
        timer = scheduler.setTimeout(async () => {
            timer = null;
            const started = now();
            try { await poll(); } catch { /* the next poll tries again */ }
            schedule(Math.max(0, config.intervalMs - (now() - started)));
        }, delay);
        timer?.unref?.();
    }

    return {
        log,
        epoch: log.epoch,
        config,
        fingerprints,
        // The gate every reader request of this run goes through (the hand-over uses it as well).
        reader,
        readerStats: () => rawReader.stats?.() ?? Promise.resolve(null),
        get running() { return running; },
        get completedPolls() { return completedPolls; },
        poll,
        start() {
            if (running) return;
            running = true;
            deps.commandLineControl?.start?.();
            try {
                readerStart = Promise.resolve(rawReader.start?.()).catch(() => { emitDegraded('all'); });
            } catch {
                readerStart = null;
                emitDegraded('all');
            }
            schedule(config.intervalMs);
            void poll().catch(() => {});
        },
        stop() {
            running = false;
            resources.close();
            readerStart = null;
            for (const prog of programs.values()) prog.dropped = true;
            programs.clear();
            exited.clear();
            log.clear();
            labelByPid.clear();
            activeLabelsByOwner.clear();
            labelRevision.clear();
            analysisBudgets.clear();
            lastOwners.clear(); spareOwners.clear(); spareIndex.clear(); ownerIndex.clear(); monitoredOwners.clear();
            monitoredKeys.clear(); pendingSince.clear(); unmonitoredSince.clear(); degradedAt.clear(); mismatchSince.clear();
            snapshotDue.agents.clear();
            keptContainers = [];
            keptSignature = null;
            keptIdentities.clear();
            collection = null;
            transientRetryAt = null;
            coverageBlockers.reset();
            policyCache = { source: null, state: { known: false, off: new Set(), serial: ++policySerial } };
            Object.assign(deps.commandLineHooks, { ownerOf: () => null, stalled: () => {}, blocked: () => {}, unavailable: () => {} });
            tables.close();
            rawProcfs.clearCache?.();
            if (timer) scheduler.clearTimeout(timer);
            timer = null;
            fingerprints.closeAll();
            void Promise.resolve(rawReader.stop?.()).catch(() => {});
            deps.commandLineControl?.stop?.();
        },
        // A snapshot now for a subscriber that joined or whose cursor was unusable; the first poll takes it otherwise.
        requestSnapshot() {
            if (completedPolls > 0 && !unmonitoredSince.has('all')) emitSnapshot();
            else snapshotDue.all = true;
        },
        // Programs by identity, for the hand-over of a file.
        findProgram(pid, start) {
            const key = programKey(pid, start);
            return programs.get(key) || exited.get(key) || null;
        },
        isMonitored: ownerMonitored,
        // The owner the last poll named for a process, whether or not it is monitored. Holds nothing else.
        ownerKeyFor: (pid, start) => ownerIndex.get(programKey(pid, start)) || null,
        unmonitoredScopes: () => new Map(unmonitoredSince),
        liveProgramCount: () => programs.size,
        get lastPollEnded() { return lastPollEnded; },
    };
}
