import { sameScript } from './commandLine.mjs';
import {
    DELETED_SUFFIX, nameOf, programId, publicProgram, publishableText, readDirectDetails, readerOwner, sameProcess, scriptShape, setExeMemory, setExePath,
} from './programState.mjs';

// The five-second check of one program: the executable link (deleted, moved), a digest of the raw command line and, at most
// once per reporting interval, the command line analysed again. In between only the digest and a count are kept: the
// analysis (masking and signals) is done at report time, within the owner's byte budget for the poll.

export function createDeepCheck({ procfs, reader, fingerprints, config, isLive, readDetails, confirmDeleted, emit, emitDegraded, budgetFor, digestFor = () => null }) {
    async function withExecutableHandle(prog, action, current) {
        const entry = prog.files.exe ? fingerprints.heldEntry(prog.files.exe.handleKey) : null;
        if (entry && !entry.shared) {
            const unpin = fingerprints.pin(prog.files.exe.handleKey);
            if (unpin) {
                try { return await action(entry.handle); } finally { unpin(); }
            }
        }
        let info;
        try {
            info = await reader.openExecutable({ pid: prog.pid, start: prog.start, mark: prog.startStack, owner: readerOwner(prog) }, current);
        } catch {
            return null;
        }
        try {
            return current() ? await action(info.handle) : null;
        } finally {
            try { await reader.release(info.handle); } catch { /* the helper may be gone */ }
        }
    }

    // True when the executable was confirmed to be a file merely named with the suffix.
    function merelyNamed(prog) {
        return prog.exe.linkText.endsWith(DELETED_SUFFIX) && prog.exe.confirmedFor === prog.exe.linkText && !prog.exe.deleted;
    }

    async function checkExecutable(prog, direct, current) {
        const id = programId(prog);
        const deletedNow = direct.linkText.endsWith(DELETED_SUFFIX);
        let rawNow = direct.executable;
        let changed = false;
        let settled = true;
        if (deletedNow && prog.exe.confirmedFor !== direct.linkText) {
            const confirmed = await withExecutableHandle(prog, (handle) => confirmDeleted(handle, direct.linkText, current), current);
            if (!current()) return;
            // An answer of null means the helper could not say: ask again at the next check.
            if (confirmed === null) settled = false;
            else {
                prog.exe.confirmedFor = direct.linkText;
                if (confirmed !== prog.exe.deleted) { prog.exe.deleted = confirmed; changed = true; }
            }
        } else if (!deletedNow && prog.exe.deleted) {
            prog.exe.deleted = false;
            changed = true;
        }
        // A file that was confirmed to be merely named with the suffix is shown under its whole name; while the answer is
        // unknown the path is left as it is.
        if (deletedNow && prog.exe.confirmedFor === direct.linkText && !prog.exe.deleted) rawNow = direct.linkText;
        else if (!settled) rawNow = null;
        // Only what is published is compared: a change from one withheld path to another is nothing a reader could be told.
        const pathNow = rawNow === null ? prog.exe.path : publishableText(rawNow);
        if (rawNow !== null && (pathNow !== prog.exe.path || (pathNow === null) !== Boolean(prog.exe.pathWithheld))) {
            setExePath(prog.exe, rawNow);
            prog.name = nameOf({ executable: rawNow, cmd: prog.cmd, comm: prog.comm });
            changed = true;
        }
        // The fact that the program runs from a memory file comes from the raw link text.
        if (Boolean(prog.exe.memory) !== direct.linkText.startsWith('/memfd:')) {
            setExeMemory(prog.exe, direct.linkText);
            changed = true;
        }
        if (settled) prog.exe.linkText = direct.linkText;
        if (changed && prog.announced && isLive(prog)) emit('changed', { id, what: 'executable', program: publicProgram(prog) }, prog.ownerKey);
    }

    async function reportArguments(prog, t, current) {
        const identity = { pid: prog.pid, start: prog.start, startStack: prog.startStack };
        const again = await readDirectDetails(procfs, prog.pid, { identity, active: () => isLive(prog) && !prog.exited, previousUid: prog.uid, budget: budgetFor(prog.ownerKey), withholdEngine: prog.ownerKind === 'ploinky', inlineDigest: digestFor(prog.ownerKey) });
        if (!again || !current()) return;
        if (again.deferred) { emitDegraded(prog.ownerKey); return; }
        const count = prog.argChanges;
        prog.argChanges = 0;
        adopt(prog, again.analysis, again.digest, t, count);
    }

    // What the command line says is taken over: the text, the signals and the script (a changed script is another file). An
    // announced program is reported as changed. Also used for a command line that arrived after its poll had given up waiting.
    function adopt(prog, analysis, digest, t, count) {
        prog.commandEpoch += 1;
        prog.cmdDigest = digest;
        prog.lastArgsReportAt = t;
        const previousScript = prog.scriptChoice;
        prog.cmd = analysis.cmd;
        prog.signals = analysis.signals;
        prog.scriptChoiceLiteral = analysis.scriptLiteral;
        prog.scriptChoice = merelyNamed(prog) && analysis.scriptLiteral ? analysis.scriptLiteral : analysis.script;
        // The script path is read again at this rate: a new path is opened, the old file stays as it was observed.
        if (!sameScript(previousScript, prog.scriptChoice)) {
            // A script that changed within one generation is another file: what was known of the old one does not carry over.
            prog.fileEpoch.script += 1;
            prog.pendingFingerprints = prog.pendingFingerprints.filter((item) => item.which !== 'script');
            prog.fingerprints.script = null;
            prog.files.script = null;
            if (prog.proofWait) delete prog.proofWait.script;
            prog.failures.script = 0;
            prog.lastFailure.script = '';
            prog.script = scriptShape(prog.scriptChoice);
            if (prog.announced) prog.pendingChange = true;
            void readDetails(prog).catch(() => {});
        }
        if (prog.announced) emit('changed', { id: programId(prog), what: 'arguments', count, program: publicProgram(prog) }, prog.ownerKey);
    }

    async function deepCheck(prog, t, { preVerified = false } = {}) {
        const gen = prog.gen;
        const version = prog.detailsVersion;
        const commandEpoch = prog.commandEpoch;
        const identity = { pid: prog.pid, start: prog.start, startStack: prog.startStack };
        const stateValid = () => isLive(prog) && !prog.exited && prog.gen === gen
            && prog.detailsVersion === version && prog.commandEpoch === commandEpoch;
        const current = () => stateValid() && sameProcess(procfs, identity);
        const direct = await readDirectDetails(procfs, prog.pid, {
            // Same-poll [t0, t2] metadata bracket (post-read sameProcess at programState.mjs:64; metadata reads only, never file opens).
            identity, preVerified, active: () => isLive(prog) && !prog.exited, previousUid: prog.uid, previousOwnerId: prog.ownerId, analyze: false,
        });
        if (!direct || !stateValid()) return;
        prog.lastDeepAt = t;
        prog.uid = direct.uid;
        prog.ownerId = direct.ownerId;
        if (prog.retryDetails) {
            prog.retryDetails = false;
            prog.pendingChange = 'retry';
            prog.retryBaseline = JSON.stringify(publicProgram(prog));
            void readDetails(prog).catch(() => {});
            return;
        }
        if (direct.linkText !== prog.exe.linkText) {
            await checkExecutable(prog, direct, current);
            if (!current()) return;
        }
        if (direct.digest !== prog.cmdDigest) {
            prog.argChanges += 1;
            prog.cmdDigest = direct.digest;
        }
        if (prog.argChanges > 0 && t - prog.lastArgsReportAt >= config.argumentReportMs) await reportArguments(prog, t, current);
    }
    deepCheck.adopt = adopt;
    return deepCheck;
}
