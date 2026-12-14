import { analyzeCommandLine, digestOf, MAX_RAW_COMMAND_BYTES } from './commandLine.mjs';
import { maskArguments, maskText } from './commandMasking.mjs';
import { baseName } from './scriptRule.mjs';

// The sampler's own view of one program, and the public shape of it. The raw command line is never kept: only its
// digest, the masked projection and the signals are.

// How many command lines were analysed (masked and examined for signals); for diagnostics and tests.
export const analysisCounter = { count: 0 };

export const DELETED_SUFFIX = ' (deleted)';

export function stripDeleted(linkText) {
    const text = String(linkText || '');
    return text.endsWith(DELETED_SUFFIX) ? text.slice(0, -DELETED_SUFFIX.length) : text;
}

export function programKey(pid, start) {
    return `${pid}:${start}`;
}

// Router-visible identity: zero is a valid stack mark even when the helper cannot inspect it.
export function sameProcess(procfs, identity) {
    return processIdentity(procfs, identity) === 'same';
}

export function processIdentity(procfs, identity) {
    try {
        const stat = procfs.readStat(identity.pid);
        if (!stat) return 'gone';
        return stat.pid === identity.pid && stat.start === identity.start && stat.startStack === identity.startStack ? 'same' : 'changed';
    } catch { return 'unreadable'; }
}

// What the poll reads when it first sees a program, sees it replaced, or checks it. A read that fails for any reason other than
// the process being gone (a permission error, for example) leaves that part empty and flags the details as unreadable; it never
// fails the poll. With `analyze: false` (the periodic check) only a digest of the command line is asked for: the bytes are
// requested for a program that is new or whose digest changed, and then with the most the owner's budget still allows, so that a
// longer line is not even copied (`deferred`).
//
// Same-poll bracket (`preVerified: true`): callers that already verified `(pid, start, startStack)` in this poll via
// `tableReader` (t0 = poll-start table read in `discover` and the 5 s `deepCheck`) may skip the duplicate pre-read check here
// because line 64 still performs a real post-read `sameProcess(procfs, identity)` read of `/proc/<pid>/stat` (t2) after reading
// cmdline, exe and owner/uid, catching exit, PID reuse and `execve` (`startStack`). Applies strictly to `/proc` metadata reads;
// file opens in `readerHelper.py` must never rely on `preVerified`.
export async function readDirectDetails(procfs, pid, {
    previousUid = null, previousOwnerId = null, analyze = true, budget = null, withholdEngine = false, inlineDigest = null, identity = null, preVerified = false, active = () => true,
} = {}) {
    if (!active() || (!preVerified && identity && !sameProcess(procfs, identity))) return null;
    let cmdline;
    let unreadable = false;
    const cap = budget && budget.remaining < budget.initial ? Math.min(MAX_RAW_COMMAND_BYTES, budget.remaining) : MAX_RAW_COMMAND_BYTES;
    try {
        cmdline = analyze ? await procfs.readCmdline(pid, MAX_RAW_COMMAND_BYTES, { cap }) : await procfs.readCmdlineDigest(pid, MAX_RAW_COMMAND_BYTES);
    } catch {
        cmdline = { bytes: Buffer.alloc(0), digest: digestOf(Buffer.alloc(0)), overLimit: false };
        unreadable = true;
    }
    if (!active() || !cmdline) return null;
    let linkText = '';
    try { linkText = (await procfs.readExeLink(pid)) || ''; } catch { linkText = ''; }
    if (!active()) return null;
    // The user id is read when it was never read, when the process was replaced, and when the owner of its directory changed.
    let ownerId = null;
    try { ownerId = procfs.readOwnerId(pid); } catch { ownerId = null; }
    let uid = previousUid;
    if (previousOwnerId === null || ownerId !== previousOwnerId) {
        try { uid = await procfs.readUid(pid); } catch { uid = null; }
    }
    if (!active() || (identity && !sameProcess(procfs, identity))) return null;
    const executable = stripDeleted(linkText);
    if (!analyze) return { linkText, executable, uid, ownerId, digest: cmdline.digest, analysis: null, unreadable };
    const digest = cmdline.tooBig ? null : digestOf(cmdline.bytes);
    // Analysis has a per-owner budget of bytes for each poll; the first line of a poll always fits.
    if (cmdline.tooBig || (budget && cmdline.bytes.length > budget.remaining && budget.remaining < budget.initial)) {
        return { linkText, executable, uid, ownerId, digest, analysis: null, unreadable, deferred: true };
    }
    if (budget) budget.remaining -= cmdline.bytes.length;
    analysisCounter.count += 1;
    const analysis = analyzeCommandLine(cmdline.bytes, {
        executable, overLimit: cmdline.overLimit, literalExecutable: linkText.endsWith(DELETED_SUFFIX) ? linkText : null, withholdEngine, inlineDigest,
    });
    if (unreadable) analysis.cmd.unreadable = true;
    return { linkText, executable, uid, ownerId, digest, analysis, unreadable };
}

// A path or name is published only when the masking of a command line would publish that very word unchanged and the text masking
// leaves it unchanged too (the same decision as for a script path); otherwise it is `null` and nothing of it is published.
export function publishableText(text) {
    const word = String(text || '');
    if (word === '') return '';
    if (Buffer.byteLength(word) > 4096) return null;
    if (maskArguments(['x', word], {}).args[1] !== word) return null;
    return maskText(word, { masked: 0 }) === word ? word : null;
}

// The published shape of an executable path: the path, or `path: null, pathWithheld: true`. The raw text stays with the caller.
export function setExePath(exe, text) {
    const path = publishableText(text);
    exe.path = path;
    if (path === null) exe.pathWithheld = true; else delete exe.pathWithheld;
    return exe;
}

// A program that runs from a memory file has no file: the fact is read from the raw link text, never from anything published.
export function setExeMemory(exe, linkText) {
    if (String(linkText || '').startsWith('/memfd:')) exe.memory = true; else delete exe.memory;
    return exe;
}

// The name of a program is its base name; `***` when that is not publishable.
export function nameOf({ executable, cmd, comm }) {
    const fromExecutable = baseName(executable);
    if (fromExecutable) return publishableText(fromExecutable) ?? '***';
    const first = String(cmd?.text || '').split(' ')[0];
    return publishableText(baseName(first) || String(comm || '')) ?? '***';
}

export function newProgram({ entry, owner, direct, now }) {
    const { analysis } = direct;
    return {
        key: programKey(entry.pid, entry.start),
        pid: entry.pid,
        ppid: entry.ppid,
        start: entry.start,
        gen: 1,
        startStack: entry.startStack,
        ownerKey: owner.key,
        ownerKind: owner.kind,
        readerLabel: owner.label,
        checking: false,
        container: owner.container,
        ownerPublic: owner.publicOwner,
        nested: owner.nested,
        origin: owner.origin,
        uid: direct.uid,
        ownerId: direct.ownerId,
        comm: entry.comm,
        name: nameOf({ executable: direct.executable, cmd: analysis.cmd, comm: entry.comm }),
        cmd: analysis.cmd,
        signals: analysis.signals,
        cmdDigest: direct.digest,
        pendingArgs: null,
        retryDetails: false,
        failures: { exe: 0, script: 0 },
        lastFailure: { exe: '', script: '' },
        pendingChange: false,
        scriptChoice: analysis.script,
        scriptChoiceLiteral: analysis.scriptLiteral,
        exe: setExeMemory(setExePath({ deleted: false, linkText: direct.linkText, confirmedFor: '', dirWorldWritable: null, location: null }, direct.executable), direct.linkText),
        script: scriptShape(analysis.script),
        files: { exe: null, script: null },
        fingerprints: { exe: null, script: null },
        pendingFingerprints: [],
        cpuTicks: entry.utime + entry.stime,
        rssPages: entry.rssPages,
        firstSeen: now,
        lastDeepAt: now,
        argChanges: 0,
        lastArgsReportAt: Number.NEGATIVE_INFINITY,
        ready: false,
        announced: false,
        exited: false,
        partial: false,
        dropped: false,
        detailsVersion: 0,
        commandEpoch: 0,
        fileEpoch: { exe: 0, script: 0 },
    };
}

export function scriptShape(choice) {
    if (choice.status === 'found') {
        const shape = { status: 'found', path: choice.path };
        if (choice.pathWithheld) shape.pathWithheld = true;
        return Object.assign(shape, { dirWorldWritable: null, location: null });
    }
    return { status: choice.status };
}

export function publicProgram(prog, { withFingerprints = false } = {}) {
    const exe = { path: prog.exe.path };
    if (prog.exe.pathWithheld) exe.pathWithheld = true;
    if (prog.exe.memory) exe.memory = true;
    Object.assign(exe, { deleted: prog.exe.deleted, dirWorldWritable: prog.exe.dirWorldWritable, location: prog.exe.location === 'unverified' ? 'other' : prog.exe.location });
    const script = { ...prog.script };
    if (script.location === 'unverified') script.location = 'other';
    if (withFingerprints) {
        if (prog.fingerprints.exe) exe.fingerprint = prog.fingerprints.exe;
        if (prog.fingerprints.script && script.status === 'found') script.fingerprint = prog.fingerprints.script;
    }
    return {
        pid: prog.pid,
        ppid: prog.ppid,
        start: prog.start,
        gen: prog.gen,
        owner: prog.ownerPublic,
        nested: prog.nested,
        origin: prog.origin,
        name: prog.name,
        cmd: { ...prog.cmd },
        signals: { ...prog.signals, uriSchemes: [...prog.signals.uriSchemes] },
        exe,
        script,
        uid: prog.uid,
    };
}

// The owner the reader counts stuck reads against: the agent, `#`, and the pid and start time of its container's first process.
// A restarted or replaced container always has a new first process, so a new container never inherits the blame of an old one.
export function readerLabel(agent, firstPid, firstStart) {
    const label = `${agent}#${firstPid}:${firstStart}`;
    return Buffer.byteLength(label) <= 256 ? label : `${Buffer.from(agent).subarray(0, 200).toString('utf8')}#${firstPid}:${firstStart}`;
}

export const readerOwner = (prog) => prog.readerLabel;

export function programId(prog) {
    return { pid: prog.pid, start: prog.start, gen: prog.gen };
}
