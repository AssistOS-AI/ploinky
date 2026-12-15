import crypto from 'node:crypto';

import { createCommandLineAccess } from './commandLineAccess.mjs';
import { createCommandLineReader } from './commandLineReader.mjs';
import { createFileAccess } from './fileAccess.mjs';
import { createProcfs } from './procfs.mjs';
import { createRootReader } from './rootIdentity.mjs';
import { createTimeIndex, newEpoch, parseCursor } from './records.mjs';
import { createSampler } from './sampler.mjs';

// The process inventory: everything outside it (the process table, the container list, the reader, the clock and the
// timers) is injected, so it runs in a test with a fake process table and no Router.
//
//   const inventory = createProcessInventory({ listContainers, reader, grantHolders, lastReinstall, ... });
//
// Injected, all optional except the reader and the container list:
//   listContainers()          async, one entry per running agent container, canary containers included:
//                             { name, agent (qualified reference), instance, enableGeneration, imageRef, imageId,
//                               firstPid (pid of its first process as this process table shows it), canary,
//                               mounts: [{ source, target, readOnly }] }
//   containersStamp()         optional, synchronous: a string that changes whenever the agents registry changes. The container
//                             list is asked for again only when it, the monitors seen in the process table, or a pending
//                             namespace says it can have changed
//   grantHolders()            synchronous, the agent references that hold the grant (it is read while a hello is built)
//   lastReinstall(agent)      sync or async, { at, actorKind } of the last Reinstall, or null
//   reader                    the object of the reader client; start() and stop() are called with the sampler
//   procRoot, fs, onProcRead  the process table root, a file-system object, an observer of every read
//   commandLineReader         optional { read(pid, maxBytes), start(), stop() } for command lines; without one, a thread reads
//                             them when the process table is the real one, and `fs` is used when a test injects it
//   now, scheduler            the clock and { setTimeout, clearTimeout }; options overrides the sampler constants
//   workspaceRoot             the host path of the workspace, to tell a workspace mount from a data volume
//   ploinkyScriptPrefixes     the install and system folders whose scripts a Ploinky-owned program may have read
//   locationRules             overrides of the location targets (runTargets, codeTargets, privateHomeTargets, sharedTargets)
//   const subscription = inventory.subscribe({ cursor: 'epoch.seq', onRecord });   // hello, replay or gap + snapshot, then live
//   inventory.setPolicy({ revision, off }, { setBy });   // { ok, status, policy } or { ok: false, status, code }
//   inventory.getPolicy();                               // { revision, off, setBy, at } or null
//   await inventory.resolveFile({ id: { pid, start, gen }, which, sha256 });   // { ok, stream, size, sha256 } or { ok: false, code, status }
//   subscription.close(); inventory.close();

export const SCHEMA_VERSION = 1;
export const GRACE_MS = 60_000;
export const MAX_POLICY_ENTRIES = 512;

const QUALIFIED_AGENT = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function publicPolicy(policy) {
    return policy ? { revision: policy.revision, off: [...policy.off], scanPrivateHome: [...policy.scanPrivateHome], ...(policy.diskMetrics.length ? { diskMetrics: [...policy.diskMetrics] } : {}), setBy: policy.setBy, at: policy.at } : null;
}

function validAgentList(list) {
    return Array.isArray(list) && list.length <= MAX_POLICY_ENTRIES
        && list.every((entry) => typeof entry === 'string' && QUALIFIED_AGENT.test(entry));
}

// Checks a policy request the way the POST operation does. Returns { revision, off, scanPrivateHome } or null.
// `scanPrivateHome` is optional and names the agents whose scripts in the private home may be handed over.
export function validatePolicyRequest(request) {
    if (!request || !Number.isSafeInteger(request.revision) || request.revision < 1) return null;
    if (!validAgentList(request.off)) return null;
    const scan = request.scanPrivateHome === undefined ? [] : request.scanPrivateHome;
    if (!validAgentList(scan)) return null;
    const disk = request.diskMetrics === undefined ? [] : request.diskMetrics;
    if (!Array.isArray(disk) || !disk.every((metric) => metric === 'io' || metric === 'openFiles')) return null;
    return { revision: request.revision, off: [...new Set(request.off)].sort(), scanPrivateHome: [...new Set(scan)].sort(), ...(disk.length ? { diskMetrics: [...new Set(disk)].sort() } : {}) };
}

export function createProcessInventory(deps = {}) {
    const now = deps.now || Date.now;
    const scheduler = deps.scheduler || { setTimeout, clearTimeout };
    const graceMs = deps.graceMs ?? GRACE_MS;
    const supported = deps.supported !== false;
    const timeIndex = createTimeIndex();
    const previousEpochs = new Map();
    const subscribers = new Set();
    const procfs = deps.procfs || createProcfs({ root: deps.procRoot || '/proc', fs: deps.fs, onRead: deps.onProcRead });
    // Command lines are read by a child process (a test that injects a file system or its own reader reads them through that). The
    // reader and the owners it blinded live as long as the inventory: a restart of the sampler must not start them clean, which
    // would leak one stuck child per restart. The child itself starts with the sampler and is let go, never waited for, with it.
    const commandLineSource = deps.commandLineReader
        || (deps.fs || deps.procfs ? null : createCommandLineReader({ root: deps.procRoot || '/proc', onRead: deps.onProcRead }));
    const commandLineHooks = { ownerOf: () => null, stalled() {}, blocked() {}, unavailable() {} };
    const commandLines = createCommandLineAccess({
        reader: commandLineSource || { read: (pid, maxBytes, options) => (options?.digestOnly ? procfs.readCmdlineDigest(pid, maxBytes) : procfs.readCmdline(pid, maxBytes)) },
        ownerOf: (pid) => commandLineHooks.ownerOf(pid),
        onOwnerStalled: (owner, pid) => commandLineHooks.stalled(owner, pid),
        onBlocked: (error) => commandLineHooks.blocked(error),
        onUnavailable: (error) => commandLineHooks.unavailable(error),
    });
    let policy = null;
    let sampler = null;
    let graceTimer = null;
    let closed = false;

    const fileAccess = createFileAccess({
        getSampler: () => sampler,
        getPolicy: () => policy,
        workspaceRoot: deps.workspaceRoot || '',
        locationRules: deps.locationRules,
        ploinkyScriptPrefixes: deps.ploinkyScriptPrefixes,
    });

    // One random key per inventory, in memory only: never written, logged or sent. The masking publishes inline code as a digest
    // keyed with it, so that a short secret cannot be recovered from the digest. The digest is HMAC(key, owner key, NUL, text), the
    // owner key being the agent reference (`ploinky` for Ploinky's own programs): digests are comparable only within one agent and
    // under one key, so that guesses started in one agent confirm nothing about another. A new Router run has a new key;
    // `inlineKey`, the first eight hex characters of the SHA-256 of the key, tells a subscriber under which key digests are comparable.
    const inlineSecret = Buffer.from((deps.randomBytes || crypto.randomBytes)(32));
    const inlineDigest = (ownerKey, text) => crypto.createHmac('sha256', inlineSecret).update(`${ownerKey}\0${String(text)}`).digest('hex').slice(0, 32);
    const inlineKey = crypto.createHash('sha256').update(inlineSecret).digest('hex').slice(0, 8);

    function helloFields() {
        return {
            schema: SCHEMA_VERSION,
            inlineKey,
            supported,
            ...(supported ? {} : { reason: deps.unsupportedReason || 'unsupported deployment' }),
            holders: [...(deps.grantHolders?.() || [])],
            policy: policy ? { revision: policy.revision, off: [...policy.off], scanPrivateHome: [...policy.scanPrivateHome], ...(policy.diskMetrics.length ? { diskMetrics: [...policy.diskMetrics] } : {}) } : null,
            intervalMs: deps.options?.intervalMs ?? 1000,
        };
    }

    function startSampler() {
        sampler = createSampler({
            procfs,
            readRootId: deps.readRootId || (deps.procfs ? null : createRootReader({ root: deps.procRoot || '/proc', fs: deps.fs, onRead: deps.onProcRead })),
            commandLines,
            commandLineHooks,
            commandLineControl: commandLineSource,
            inlineDigest,
            reader: deps.reader,
            now,
            scheduler,
            epoch: newEpoch(deps.randomBytes),
            timeIndex,
            options: deps.options,
            retentionMs: deps.retentionMs,
            maxRecords: deps.maxRecords,
            fingerprintLimits: deps.fingerprintLimits,
            listContainers: deps.listContainers || (() => []),
            lastReinstall: deps.lastReinstall,
            workspaceRoot: deps.workspaceRoot || '',
            locationRules: deps.locationRules,
            containersStamp: deps.containersStamp,
            maxBytesPerOwner: deps.maxBytesPerOwner,
            ploinkyScriptPrefixes: deps.ploinkyScriptPrefixes,
            getPolicy: () => policy,
            onOwnerOff: (ownerKey) => fileAccess.endStreams(ownerKey),
            onReaderStats: deps.onReaderStats,
        });
        sampler.start();
    }

    function stopSampler() {
        if (!sampler) return;
        const stoppedAt = now();
        const stopped = sampler;
        sampler = null;
        previousEpochs.set(stopped.epoch, stoppedAt);
        while (previousEpochs.size > 3600) previousEpochs.delete(previousEpochs.keys().next().value);
        fileAccess.revalidate?.();
        stopped.stop();
    }

    function describeGap(cursor, log) {
        const to = now();
        if (cursor && cursor.epoch === log.epoch) {
            return { from: timeIndex.lookup(cursor.epoch, cursor.seq), to, reason: 'overflow' };
        }
        if (cursor && previousEpochs.has(cursor.epoch)) {
            return { from: timeIndex.lookup(cursor.epoch, cursor.seq) ?? previousEpochs.get(cursor.epoch), to, reason: 'sampler-stopped' };
        }
        return { from: null, to, reason: 'router-restarted' };
    }

    return {
        // `cursor` is `<epoch>.<sequence>` (or { epoch, seq }); `onRecord` receives each record object in order. The first
        // record is a `hello` that is not part of the numbered log: its `s` is the sequence the replay continues after.
        subscribe({ cursor: rawCursor, onRecord }) {
            if (closed) throw new Error('inventory closed');
            const given = rawCursor !== undefined && rawCursor !== null && rawCursor !== '';
            const cursor = given ? parseCursor(rawCursor) : null;
            if (!supported) {
                onRecord({ t: 'hello', e: null, s: 0, at: now(), ...helloFields() });
                return { epoch: null, close() {} };
            }
            const hello = helloFields();
            if (graceTimer) { scheduler.clearTimeout(graceTimer); graceTimer = null; }
            if (!sampler || !sampler.running) startSampler();
            const { log } = sampler;
            let replay = [];
            let gap = null;
            let position = log.head;
            if (given) {
                if (cursor && cursor.epoch === log.epoch && log.canReplayFrom(cursor.seq)) {
                    replay = log.since(cursor.seq);
                    position = cursor.seq;
                } else {
                    gap = describeGap(cursor, log);
                }
            }
            let unlisten = () => {};
            const armGrace = () => {
                if (subscribers.size === 0 && !closed && sampler?.running && !graceTimer) {
                    graceTimer = scheduler.setTimeout(() => { graceTimer = null; stopSampler(); }, graceMs);
                    graceTimer?.unref?.();
                }
            };
            try {
                onRecord({ t: 'hello', e: log.epoch, s: position, at: now(), ...hello });
                for (const record of replay) onRecord(record);
                unlisten = log.listen(onRecord);
            } catch (error) {
                unlisten();
                armGrace();
                throw error;
            }
            const subscription = {
                epoch: log.epoch,
                closed: false,
                close() {
                    if (subscription.closed) return;
                    subscription.closed = true;
                    unlisten();
                    subscribers.delete(subscription);
                    armGrace();
                },
            };
            subscribers.add(subscription);
            // The gap that answers this subscriber's own unusable cursor is for this subscriber alone, unnumbered like the hello.
            if (gap) {
                try { onRecord({ t: 'gap', e: log.epoch, s: log.head, at: now(), ...gap, scope: 'all' }); } catch (error) { subscription.close(); throw error; }
            }
            if (gap || !given) sampler.requestSnapshot();
            return subscription;
        },
        // The list of agents whose monitoring is off. It takes effect at the next poll and is echoed in the stream.
        setPolicy(request, { setBy = '' } = {}) {
            const valid = validatePolicyRequest(request);
            if (!valid) return { ok: false, status: 400, code: 'invalid_policy' };
            if (policy && valid.revision <= policy.revision) {
                return { ok: false, status: 409, code: 'stale_policy_revision', policy: publicPolicy(policy) };
            }
            policy = { revision: valid.revision, off: valid.off, scanPrivateHome: valid.scanPrivateHome, diskMetrics: valid.diskMetrics || [], setBy: String(setBy), at: now() };
            fileAccess.revalidate();
            if (sampler?.running) sampler.log.append('hello', helloFields());
            return { ok: true, status: 200, policy: publicPolicy(policy) };
        },
        getPolicy: () => publicPolicy(policy),
        resolveFile: (request, options) => fileAccess.resolveFile(request, options),
        // One poll now (the timer does this every second); resolves when it is complete. For supervision and tests.
        poll: () => (sampler ? sampler.poll() : Promise.resolve(false)),
        readerStats: () => (sampler ? sampler.readerStats() : Promise.resolve(null)),
        status: () => ({
            running: Boolean(sampler?.running),
            epoch: sampler?.epoch || null,
            subscribers: subscribers.size,
            graceArmed: graceTimer !== null,
            completedPolls: sampler?.completedPolls || 0,
        }),
        close() {
            closed = true;
            if (graceTimer) scheduler.clearTimeout(graceTimer);
            graceTimer = null;
            for (const subscription of [...subscribers]) subscription.close();
            stopSampler();
            commandLineSource?.stop?.();
        },
        // The sampler of the current run, for tests that need its queue and handles.
        get sampler() { return sampler; },
    };
}
