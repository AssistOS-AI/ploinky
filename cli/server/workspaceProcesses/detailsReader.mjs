import { scriptMayBeOpened } from './fileRules.mjs';
import { isTransientFailure, referenceKey, unavailableFromError } from './fingerprints.mjs';
import { classifyLocation, classifyPathLocation, LOCATION_RULES, proofCurrentFor, proofStampCurrent, runFileLocation } from './locations.mjs';
import { DELETED_SUFFIX, nameOf, processIdentity, programId, publicProgram, readerOwner, scriptShape, setExePath } from './programState.mjs';

// Reads what only the reader can see for one program: the open executable and its location, the script, and the
// fingerprints. Never awaited by a poll beyond its bounded wait. Everything is re-checked when the reader answers:
// a result for a program that was dropped, switched off or replaced meanwhile is released and discarded.

export function createDetailsReader({ reader, fingerprints, isLive, ownerMonitored, deliverFingerprint, awaitProof = null, endProofWait = () => {}, announce, emit, onDegraded, deps }) {
    // A run file or secret is `ploinky-run` at once, whatever the state of the proof: an `unverified` verdict (a stale stamp, a
    // proof that has not caught up) is first checked against the run targets and the known protected origins (`runFileLocation`).
    const locate = (mount, prog) => {
        const rules = { ...LOCATION_RULES, ...(deps.locationRules || {}) };
        const location = prog.ownerKind === 'agent' && !proofStampCurrent(reader, mount) ? 'unverified'
            : classifyLocation(mount, prog.container, { ownerKind: prog.ownerKind, workspaceRoot: deps.workspaceRoot, rules });
        return location === 'unverified' && prog.ownerKind === 'agent' ? runFileLocation(mount, prog.container, rules) || location : location;
    };

    // An agent file found `unverified` while its container's proof had not caught up with the mount table the reader answered from
    // has no answer yet: the file is released, nothing is said, and the sampler reads it again when the list it adopts next gives the
    // container a new mount revision (or says the final `restricted` once the wait is over, see `awaitProof`). Under a proof that is
    // current, `unverified` is final at once. Nothing is fingerprinted or handed over either way.
    const answerUnverified = (prog, id, which, mount) => {
        if (awaitProof && prog.ownerKind === 'agent' && (!proofStampCurrent(reader, mount) || !proofCurrentFor(mount, prog.container))) {
            awaitProof(prog, id, which);
            return;
        }
        endProofWait(prog, id, which);
        deliverFingerprint(prog, id, which, { unavailable: 'restricted', reason: 'mount origin could not be verified' });
    };

    // The location of a script that was never opened, from its path and the container's mounts (see `classifyPathLocation`): `null`
    // when the origin of the mount cannot be verified now. It is a statement about a path only: the file is never read, so it
    // never enables a fingerprint or a hand-over, and the path itself is published (or withheld) as before.
    // Only for a program that shares its container's root directory: the root read when the program was first seen (or replaced)
    // is the one of the container's first process now. A chroot, or a nested container (`prog.nested`), names paths of another tree.
    const sharesContainerRoot = (prog) => !prog.nested && Boolean(prog.rootId) && typeof deps.readRootId === 'function'
        && deps.readRootId(prog.container?.firstPid) === prog.rootId;
    const locateByPath = (prog, path) => (prog.ownerKind === 'agent' && sharesContainerRoot(prog) && proofStampCurrent(reader, prog.container?.mountProof)
        ? classifyPathLocation(path, prog.container, { ownerKind: prog.ownerKind, workspaceRoot: deps.workspaceRoot, rules: { ...LOCATION_RULES, ...(deps.locationRules || {}) } })
        : null);

    // The reader's word that a program exited or was replaced, when its executable is opened, is taken only when the Router's own
    // process table agrees. The helper looks from podman's user namespace, where the kernel hides the start-of-stack mark of a
    // process it may not inspect (the Box's own processes, and anything run into the Box with `podman exec`): a program the table
    // still shows unchanged must never stay unannounced, so its executable is answered as refused and its details are completed. A
    // real exit or replacement keeps its path (the poll sees it). A script never holds up the announcement and keeps its answers.
    const GONE = new Set(['exited', 'identity-changed']);
    function readerDisagrees(prog, mark, error) {
        if (!GONE.has(error?.code)) return false;
        let stat = null;
        try { stat = deps.procfs?.readStat?.(prog.pid) ?? null; } catch { stat = null; }
        return Boolean(stat) && stat.start === prog.start && stat.startStack === mark;
    }
    const disagreement = (error) => ({ unavailable: 'refused', reason: `${error.code}: the process table still shows this process unchanged` });

    // The reason of a failure about a file whose path is not published is the error code alone: the reader's message can quote the path.
    const withheldReason = (prog, which, result) => {
        const withheld = which === 'script' ? prog.scriptChoice?.pathWithheld : prog.exe?.pathWithheld;
        if (!result.unavailable || !withheld) return result;
        return { ...result, reason: result.unavailable === 'refused' ? String(result.reason).split(':')[0].slice(0, 64) : result.unavailable };
    };

    function waiterFor(prog, id, which, epoch, withheld, handleKey) {
        const proof = prog.container?.mountProof;
        return {
            owner: prog.ownerKey, handleKey,
            isCurrent: () => isLive(prog) && (prog.ownerKind !== 'agent' || proofStampCurrent(reader, proof))
                && (prog.gen !== id.gen || prog.fileEpoch[which] === epoch),
            deliver: (result) => deliverFingerprint(prog, id, which, withheldReason(withheld, which, result), epoch),
        };
    }

    async function releaseQuietly(handle) {
        try { await reader.release(handle); } catch { /* the helper may be gone */ }
    }
    async function releaseIfOwned(info) {
        if (info && !info.reusedHandle && info.handle) await releaseQuietly(info.handle);
    }

    // The answer for a failed open or hash: a failure the core will try again is flagged, and is not published as an answer.
    const answerFor = (error) => (isTransientFailure(error) ? { ...unavailableFromError(error), transient: true } : unavailableFromError(error));

    // true or false when the helper answered, null when it could not say (the caller asks again later).
    async function confirmDeleted(handle, linkText, guard) {
        try {
            return (await reader.confirmDeleted(handle, linkText, guard)) === true;
        } catch {
            return null;
        }
    }

    const optionalBoolean = (value) => (value === true || value === false ? value : null);

    async function openExecutable(prog, eligible, { allowReuse = true } = {}) {
        let info;
        try {
            const request = {
                pid: prog.pid, start: prog.start, mark: prog.startStack, owner: readerOwner(prog),
                privateRoot: prog.container?.privateRoot,
                reuseHeld: allowReuse && !prog.exe.linkText.endsWith(DELETED_SUFFIX) && !prog.container?.privateRoot,
            };
            info = await reader.openExecutable(request, eligible);
            if (info?.reusedHandle && !info.handle && eligible()) {
                info = await reader.openExecutable({ ...request, reuseHeld: false }, eligible);
            }
        } catch (error) {
            if (error?.code === 'cancelled') return { stale: true };
            // An owner that has reached its limit of stuck readers: a final answer for that owner, not a temporary failure.
            if (error?.code === 'agent-stalled') onDegraded(prog.ownerKey);
            return { error, result: answerFor(error), info: null };
        }
        return { info };
    }

    async function readScript(prog, id, draft, eligible, observation) {
        const scriptObservation = { ...observation, scriptChoice: draft.scriptChoice || observation.scriptChoice };
        const path = scriptObservation.scriptChoice.openPath();
        if (!scriptMayBeOpened({ ownerKind: prog.ownerKind, path, prefixes: deps.ploinkyScriptPrefixes })) {
            draft.script.location = 'other';
            deliverFingerprint(prog, id, 'script', { unavailable: 'restricted', reason: 'script of a Ploinky program outside its install and system folders' });
            return;
        }
        let info;
        try {
            // The door looks again, when the request's turn comes, whether it is still wanted, and holds a script open for its owner
            // only while it is dispatched.
            info = await reader.openScript({ pid: prog.pid, start: prog.start, mark: observation.mark, path, owner: observation.owner, privateRoot: prog.container?.privateRoot, trustedBoxScript: prog.ownerKind === 'ploinky' }, eligible);
        } catch (error) {
            if (error?.code === 'cancelled' || !eligible()) return;
            if (error?.code === 'slot-full') {
                draft.script.location = 'other';
                onDegraded(prog.ownerKey);
                deliverFingerprint(prog, id, 'script', { unavailable: 'queue-full', reason: 'too many script reads wait for this agent' });
                return;
            }
            if (error?.code === 'agent-stalled') onDegraded(prog.ownerKey);
            draft.script.location = 'other';
            if (error?.code === 'exited' || error?.code === 'identity-changed') {
                draft.script.status = 'exited-before-read';
                // The file was not read, so the place the mount table gives its path is all there is, and it says so.
                const byPath = locateByPath(prog, path);
                if (byPath) Object.assign(draft.script, { location: byPath, locationByPath: true });
            }
            endProofWait(prog, id, 'script');
            deliverFingerprint(prog, id, 'script', withheldReason(scriptObservation, 'script', answerFor(error)));
            return;
        }
        if (!eligible()) {
            await releaseQuietly(info.handle);
            return;
        }
        draft.script.dirWorldWritable = optionalBoolean(info.dirWorldWritable);
        draft.script.location = locate(info.mount, prog);
        if (['ploinky-run', 'unverified'].includes(draft.script.location)) {
            await releaseQuietly(info.handle);
            if (!eligible()) return;
            if (draft.script.location === 'unverified') answerUnverified(prog, id, 'script', info.mount);
            else deliverFingerprint(prog, id, 'script', { unavailable: 'restricted', reason: 'file provided by Ploinky for the agent run' });
            return;
        }
        // A read that judged the file under a current proof ends any wait for it, whatever its hash answers later.
        endProofWait(prog, id, 'script');
        const tracked = fingerprints.track({ info, which: 'script', waiter: waiterFor(prog, id, 'script', observation.epoch.script, scriptObservation, referenceKey({ ...id, startStack: observation.mark, readerLabel: observation.owner }, 'script', info)) });
        draft.files.script = { key: tracked.key, handleKey: tracked.handleKey, size: info.size, mount: info.mount, location: draft.script.location, path };
    }

    async function handleBlockedExe(prog, id, draft, eligible, info) {
        draft.exe.dirWorldWritable = optionalBoolean(info.dirWorldWritable);
        draft.exe.location = locate(info.mount, prog);
        if (!['ploinky-run', 'unverified'].includes(draft.exe.location)) return false;
        // A run file or secret is never fingerprinted or held.
        await releaseIfOwned(info);
        if (!eligible()) return 'ineligible';
        if (draft.exe.location === 'unverified') answerUnverified(prog, id, 'exe', info.mount);
        else deliverFingerprint(prog, id, 'exe', { unavailable: 'restricted', reason: 'file provided by Ploinky for the agent run' });
        return 'handled';
    }

    function handleExeOpenFailure(prog, id, draft, observation, opened) {
        const disagrees = readerDisagrees(prog, observation.mark, opened.error);
        endProofWait(prog, id, 'exe');
        deliverFingerprint(prog, id, 'exe', withheldReason(observation, 'exe', disagrees ? disagreement(opened.error) : opened.result));
        if (GONE.has(opened.error?.code) && !disagrees) return false;
        draft.exe.location = 'other';
        return true;
    }

    async function readDetails(prog) {
        prog.detailsVersion += 1;
        prog.retryDetails = false;
        const version = prog.detailsVersion;
        const id = programId(prog);
        const observation = { exe: { ...prog.exe }, scriptChoice: prog.scriptChoice, owner: readerOwner(prog), mark: prog.startStack, cmd: prog.cmd, comm: prog.comm, scriptChoiceLiteral: prog.scriptChoiceLiteral, epoch: { ...prog.fileEpoch }, mountRevision: prog.container?.mountRevision, proof: prog.container?.mountProof };
        const eligible = () => isLive(prog) && prog.gen === id.gen && prog.detailsVersion === version;
        const draft = { exe: { ...prog.exe }, script: scriptShape(prog.scriptChoice), files: { exe: null, script: null } };
        let opened = await openExecutable(prog, eligible);
        if (opened.stale || !eligible()) {
            await releaseIfOwned(opened.info);
            return;
        }
        if (opened.info) {
            const { info } = opened;
            const blocked = await handleBlockedExe(prog, id, draft, eligible, info);
            if (blocked === 'ineligible') return;
            if (!blocked) {
                if (observation.exe.linkText.endsWith(DELETED_SUFFIX)) {
                    const confirmed = await confirmDeleted(info.handle, observation.exe.linkText, eligible);
                    if (confirmed === null) draft.confirmUnknown = true;
                    else {
                        draft.exe.deleted = confirmed;
                        draft.exe.confirmedFor = observation.exe.linkText;
                        // A file merely named with the suffix keeps its whole name, and the script rule sees that name.
                        if (!confirmed) {
                            setExePath(draft.exe, observation.exe.linkText);
                            draft.name = nameOf({ executable: observation.exe.linkText, cmd: observation.cmd, comm: observation.comm });
                            if (observation.scriptChoiceLiteral) {
                                draft.scriptChoice = observation.scriptChoiceLiteral;
                                draft.script = scriptShape(observation.scriptChoiceLiteral);
                            }
                        }
                    }
                    // The answer can come after the agent was switched off or the program replaced: the handle is not ours to keep then.
                    if (!eligible()) { await releaseIfOwned(info); return; }
                }
                const trackExe = (exeInfo) => fingerprints.track({
                    info: exeInfo,
                    which: 'exe',
                    waiter: waiterFor(prog, id, 'exe', observation.epoch.exe, observation, referenceKey({ ...id, startStack: observation.mark, readerLabel: observation.owner }, 'exe', exeInfo)),
                });
                endProofWait(prog, id, 'exe');
                let tracked = trackExe(info);
                let activeInfo = info;
                if (tracked.reuseMissed && eligible()) {
                    // The held handle missed the service's heldByHandle table in flight (for example evicted/swept); reopen un-reused once.
                    opened = await openExecutable(prog, eligible, { allowReuse: false });
                    if (opened.stale || !eligible()) { await releaseIfOwned(opened.info); return; }
                    if (opened.info) {
                        activeInfo = opened.info;
                        const retryBlocked = await handleBlockedExe(prog, id, draft, eligible, activeInfo);
                        if (retryBlocked === 'ineligible') return;
                        if (retryBlocked) tracked = null;
                        else {
                            endProofWait(prog, id, 'exe');
                            tracked = trackExe(activeInfo);
                        }
                    } else {
                        if (!handleExeOpenFailure(prog, id, draft, observation, opened)) return;
                        activeInfo = null;
                        tracked = null;
                    }
                }
                if (tracked && activeInfo) {
                    draft.files.exe = { key: tracked.key, handleKey: tracked.handleKey, size: activeInfo.size, mount: activeInfo.mount, location: draft.exe.location };
                }
            }
        } else if (!handleExeOpenFailure(prog, id, draft, observation, opened)) {
            return;
        }
        if (draft.script.status === 'found') await readScript(prog, id, draft, eligible, observation);
        if (!eligible()) return;
        if (prog.exited) {
            prog.exe = { location: draft.exe.location };
            prog.script = { status: draft.script.status, location: draft.script.location };
            prog.files = draft.files;
            return;
        }
        // Keep only handle-bound historical facts for an exit the next table has yet to observe; never publish this draft live.
        const identity = processIdentity(deps.procfs, { ...id, startStack: observation.mark });
        if (identity !== 'same') {
            prog.pendingHistorical = { id, owner: observation.owner, ownerKey: prog.ownerKey, mountRevision: observation.mountRevision, proof: observation.proof, epoch: observation.epoch, exe: draft.exe, script: draft.script, files: draft.files };
            if (identity === 'unreadable') {
                prog.retryDetails = true;
                onDegraded(prog.ownerKey);
            }
            return;
        }
        delete prog.pendingHistorical;
        prog.exe = draft.exe;
        prog.script = draft.script;
        prog.files = draft.files;
        if (draft.name) prog.name = draft.name;
        if (draft.scriptChoice) prog.scriptChoice = draft.scriptChoice;
        // A program that exited while its details were read keeps what a late hand-over needs and is not announced.
        prog.ready = true;
        // A failure the core will try again (delivered as such, or an unanswered deleted check) is retried at the next
        // five-second check; the change is announced once it succeeds.
        if (draft.confirmUnknown) prog.retryDetails = true;
        if (prog.pendingChange && !prog.retryDetails) {
            // A retry reports a change only when a published field differs from before it.
            const retry = prog.pendingChange === 'retry';
            const differs = !retry || JSON.stringify(publicProgram(prog)) !== prog.retryBaseline;
            prog.pendingChange = false;
            prog.retryBaseline = null;
            if (differs && prog.announced && ownerMonitored(prog.ownerKey)) {
                emit('changed', { id: programId(prog), what: 'executable', program: publicProgram(prog) }, prog.ownerKey);
            }
        }
        announce(prog);
    }

    return { readDetails, confirmDeleted };
}
