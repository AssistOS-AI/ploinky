import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { acquireCheckoutLock } from './checkoutLock.js';
import { runGit, DEFAULT_NETWORK_TIMEOUT_MS } from './gitExec.js';
import { capturePreflight, resolveCheckoutIdentity } from './verifiedUpdate.js';

const JOURNAL = 'ploinky-marketplace-sync.json';
const fail = (code, extra = {}) => ({ status: 'failed', code, ...extra });
const longOperation = { timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS };
const isOid = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const dirty = ({ status }) => status.staged.length || status.unstaged.length || status.untracked.length;
const unsafe = state => !state?.status || !state.stashes || state.operations.active.length
    || state.operations.autostash.length || state.operations.locks.length || state.status.unmerged.length;

function sameBranch(first, second) {
    return first.symbolicRef === second.symbolicRef && first.upstream?.remote === second.upstream?.remote
        && first.upstream?.mergeRef === second.upstream?.mergeRef;
}

// Read only a regular file at the verified checkout path, with bounded memory.
// A removed tracked file (including a removed parent directory) is a valid edit.
function hashFile(hash, file, buffer) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return hash.update('missing');
    hash.update(`${stat.mode}:${stat.size}:`);
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) throw new Error('Unstable directory');
    if (stat.isSymbolicLink()) return hash.update(fs.readlinkSync(file, { encoding: 'buffer' }));
    if (!stat.isFile()) throw new Error('Unsupported file');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || fs.realpathSync(file) !== file
            || (process.platform === 'linux' && fs.realpathSync(`/proc/self/fd/${fd}`) !== file)) throw new Error('Unstable file');
        let offset = 0;
        while (offset < stat.size) {
            const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
            if (!count) throw new Error('Short read');
            hash.update(buffer.subarray(0, count));
            offset += count;
        }
        const after = fs.fstatSync(fd);
        if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) throw new Error('File changed during sync');
    } finally { fs.closeSync(fd); }
}

// A status listing alone cannot distinguish two edits of the same file.
// The digest stays in the server's one-use confirmation record.
function fingerprint(identity, state, target, remoteUrl) {
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify([identity.canonical, identity.gitDir, identity.commonDir, state.head,
        state.symbolicRef, state.upstream, remoteUrl, target, state.status]));
    const buffer = Buffer.alloc(65536);
    hashFile(hash, path.join(identity.gitDir, 'index'), buffer);
    const files = new Set([...state.status.staged, ...state.status.unstaged, ...state.status.untracked]);
    for (const file of files) {
        if (file.includes('\uFFFD') || file.split('/').some(part => !part || part === '..' || part === '.' || part === '.git')) {
            throw new Error('Unsupported Git path');
        }
        hash.update(JSON.stringify(file));
        hashFile(hash, path.join(identity.canonical, file), buffer);
    }
    return hash.digest('hex');
}

// Publish intent before Git can remove any local work. Replacing the complete
// record after stashing leaves either the unique message or the exact OID
// available even after interruption. Never auto-apply an interrupted stash.
function writeJournal(file, record) {
    const pending = record.stashId ? `${file}.${record.token}` : file;
    const fd = fs.openSync(pending, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (pending !== file) fs.renameSync(pending, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}

function stashChanges(git, message) {
    const stashed = git(['stash', 'push', '--include-untracked', '-m', message], longOperation);
    const listing = git(['stash', 'list', '--format=%H%x00%gs%x00']);
    const parts = listing.stdout.split('\0');
    const matches = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
        if (parts[i + 1].endsWith(message)) matches.push(parts[i].trim());
    }
    if (!stashed.ok || !listing.ok || matches.length !== 1 || !isOid(matches[0])) return '';
    return matches[0];
}

function createSyncGit() {
    const allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SSH_AUTH_SOCK', 'LANG'];
    const env = Object.fromEntries(allowed.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    env.GIT_ALLOW_PROTOCOL = 'https:http:ssh:git:file';
    env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
    return (directory, args, options = {}) => runGit(directory, [
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
        '-c', 'credential.helper=', '-c', 'maintenance.auto=false', ...args,
    ], { ...options, env, gitCredentials: args[0] === 'fetch' });
}

// The normal CLI update deliberately refuses dirty checkouts. Marketplace
// needs to inspect incoming commits first and keep one lock through restoration.
export function syncMarketplaceCheckout({ repoPath, managed, expectedFingerprint, expiresAt, assertSource } = {}) {
    const exec = createSyncGit();
    const identity = resolveCheckoutIdentity(repoPath, { exec });
    if (!identity.ok || typeof assertSource !== 'function') return fail('INVALID_CHECKOUT');
    try { assertSource(identity); } catch { return fail('SOURCE_CHANGED'); }
    const acquired = acquireCheckoutLock({ commonDir: identity.commonDir, checkout: identity.canonical });
    if (!acquired.ok) return fail('CHECKOUT_BUSY');
    const lock = acquired.lock;
    const journal = path.join(identity.gitDir, JOURNAL);
    const token = crypto.randomUUID();
    const ref = `refs/ploinky-marketplace-sync/${token}`;
    const git = (args, options) => exec(repoPath, args, options);
    const value = args => { const result = git(args); return result.ok ? result.stdout.trim() : ''; };
    const inspect = () => {
        const current = resolveCheckoutIdentity(repoPath, { exec });
        if (!lock.isHeld() || !current.ok || current.canonical !== identity.canonical
            || current.gitDir !== identity.gitDir || current.commonDir !== identity.commonDir) return null;
        return capturePreflight(current, { exec });
    };
    let target = '';
    let journalCreated = false;
    let stashId = '';
    let advanced = false;
    const recovery = () => fail('RECOVERY_REQUIRED', { stashId, stashKept: Boolean(stashId), advanced });
    try {
        if (fs.lstatSync(journal, { throwIfNoEntry: false })) return recovery();
        const before = inspect();
        if (unsafe(before)) return fail('OPERATION_IN_PROGRESS');
        if (!before.head || !before.branch) return fail('INVALID_CHECKOUT');
        const upstream = before.upstream;
        if (!upstream?.remote || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(upstream.remote)
            || !upstream.mergeRef?.startsWith('refs/heads/') || !git(['check-ref-format', upstream.mergeRef]).ok
            || (managed && (upstream.remote !== 'origin' || upstream.mergeRef !== `refs/heads/${before.branch}`))) {
            return fail('NO_UPSTREAM');
        }
        const remote = () => value(['remote', 'get-url', upstream.remote]);
        const remoteUrl = remote();
        if (!remoteUrl) return fail('NO_UPSTREAM');
        const fetched = git(['fetch', '--no-tags', '--no-recurse-submodules', '--quiet',
            upstream.remote, `+${upstream.mergeRef}:${ref}`], longOperation);
        if (!fetched.ok) return fail('FETCH_FAILED');
        target = value(['rev-parse', '--verify', `${ref}^{commit}`]);
        if (!isOid(target)) return fail('FETCH_FAILED');
        assertSource(identity);
        const fresh = inspect();
        if (unsafe(fresh) || fresh.head !== before.head || !sameBranch(before, fresh) || remote() !== remoteUrl) {
            return fail('SOURCE_CHANGED');
        }
        if (git(['merge-base', '--is-ancestor', target, fresh.head]).ok) {
            return expectedFingerprint ? fail('STALE_CONFIRMATION') : { status: 'current' };
        }
        const forward = git(['merge-base', '--is-ancestor', fresh.head, target]);
        if (!forward.ok) return fail(forward.status === 1 ? 'DIVERGED' : 'UPDATE_FAILED');
        const incoming = Number(value(['rev-list', '--count', `${fresh.head}..${target}`]));
        if (!Number.isSafeInteger(incoming) || incoming < 1) return fail('UPDATE_FAILED');
        const digest = fingerprint(identity, fresh, target, remoteUrl);
        if (dirty(fresh) && !expectedFingerprint) {
            return { status: 'stash_required', branch: fresh.branch, incoming, fingerprint: digest };
        }
        if (expectedFingerprint && expectedFingerprint !== digest) return fail('STALE_CONFIRMATION');
        assertSource(identity);
        const check = inspect();
        if (unsafe(check) || fingerprint(identity, check, target, remote()) !== digest) return fail('STALE_CONFIRMATION');

        if (expectedFingerprint && expiresAt !== undefined && Date.now() >= expiresAt) return fail('STALE_CONFIRMATION');
        const intent = { version: 1, token, branch: fresh.branch, head: fresh.head, target,
            previousStash: fresh.stashes[0] || null, message: `ploinky-marketplace-sync-${token}` };
        writeJournal(journal, intent);
        journalCreated = true;
        if (dirty(fresh)) {
            stashId = stashChanges(git, intent.message);
            if (!stashId) return recovery();
            writeJournal(journal, { ...intent, stashId });
            assertSource(identity);
            const saved = inspect();
            if (unsafe(saved) || dirty(saved) || saved.head !== fresh.head || !sameBranch(saved, fresh)
                || remote() !== remoteUrl || !saved.stashes.includes(stashId)) return recovery();
        }
        const merged = git(['-c', 'merge.autoStash=false', 'merge', '--ff-only', '--no-edit', '--quiet',
            '--no-overwrite-ignore', target], longOperation);
        const after = inspect();
        advanced = Boolean(after && after.head === target && after.symbolicRef === fresh.symbolicRef);
        if (unsafe(after) || dirty(after) || !sameBranch(after, fresh) || ![fresh.head, target].includes(after.head)
            || merged.timedOut || (merged.ok && !advanced)) return recovery();

        // A safe fast-forward refusal still needs the original files back.
        // Never pop or drop by position. Another client may own the top stash.
        if (stashId) {
            const restored = git(['stash', 'apply', '--index', stashId], longOperation);
            if (!restored.ok) return fail('RESTORE_CONFLICT', { stashId, stashKept: true, advanced });
            const restoredState = inspect();
            if (unsafe(restoredState) || restoredState.head !== after.head || !sameBranch(restoredState, after)
                || !restoredState.stashes.includes(stashId)) return recovery();
        }
        fs.unlinkSync(journal);
        journalCreated = false;
        const result = { advanced, restored: Boolean(stashId), stashKept: Boolean(stashId), stashId };
        return merged.ok ? { status: 'updated', incoming, ...result } : fail('UPDATE_FAILED', result);
    } catch (error) {
        if (journalCreated) return recovery();
        return fail(error?.code === 'SOURCE_CHANGED' ? 'SOURCE_CHANGED' : 'UPDATE_FAILED');
    } finally {
        if (target && lock.isHeld()) git(['update-ref', '-d', ref, target]);
        lock.release();
    }
}
