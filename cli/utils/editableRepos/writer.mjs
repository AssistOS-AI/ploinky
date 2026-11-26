import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The controller writer for registered checkouts (M0a, R-19). All live effects
// run in one fixed Linux helper that walks beneath the checkout root without
// following symlinks, journals every step in the protected operation store,
// watches the whole directory chain with inotify, and undoes the operation
// when anything in that chain moves. It removes only fresh private names it
// moved an entry into and verified, and reports every possible loss
// (`contested`, `rescued`, `unattributed`) and every foreign entry it left in
// place (`preserved`). The workspace and store are opened here, before the
// helper starts; request data never selects a descriptor.
const HELPER = fileURLToPath(new URL('./writerLinux.py', import.meta.url));
const PYTHON = '/usr/bin/python3';
const OPERATION_ID = /^[a-f0-9]{32}$/u;
const LOSS_ID = /^L[0-9]{1,9}$/u;
const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const HELPER_EXITS = new Set([0, 1, 4]);

export const WRITER_EXIT = Object.freeze({ ok: 0, refused: 1, recoveryRequired: 4 });

function assertLinux() {
    if (process.platform !== 'linux' || !fs.existsSync('/proc/self/fd')) throw new Error('writer_requires_linux');
}

function invalid() {
    return new Error('invalid_writer_request');
}

function bytes(value) {
    if (Buffer.isBuffer(value)) return value;
    if (typeof value === 'string') return Buffer.from(value);
    throw invalid();
}

function encodeContent(entry) {
    if (!entry || typeof entry !== 'object') throw invalid();
    if (entry.type === 'absent') return { type: 'absent' };
    if (entry.type === 'symlink') return { type: 'symlink', data: bytes(entry.target).toString('base64') };
    if (entry.type !== 'file') throw invalid();
    const encoded = { type: 'file', data: bytes(entry.data).toString('base64'), mode: entry.mode ?? 0o644 };
    if (entry.actualMode !== undefined) encoded.actualMode = entry.actualMode;
    return encoded;
}

function checkoutRelative(workspace, checkout) {
    const relative = path.relative(path.resolve(workspace), path.resolve(checkout));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw invalid();
    return Buffer.from(relative.split(path.sep).join('/')).toString('base64');
}

function decodePaths(payload) {
    const decode = value => (typeof value === 'string' ? Buffer.from(value, 'base64').toString() : value);
    const out = { ...payload };
    if (out.path !== undefined) out.path = decode(out.path);
    if (Array.isArray(out.paths)) out.paths = out.paths.map(decode);
    if (Array.isArray(out.deleted)) out.deleted = out.deleted.map(decode);
    for (const key of ['inodes', 'unresolved', 'residual', 'notes', 'contested', 'preserved', 'unattributed', 'rescued', 'retiredUnreread']) {
        if (Array.isArray(out[key])) out[key] = out[key].map(item => ({ ...item, path: decode(item.path) }));
    }
    if (out.sticky && typeof out.sticky === 'object') out.sticky = decodePaths(out.sticky);
    return out;
}

function helperFailure(details) {
    return { exit: 4, code: 'writer_helper_failed', state: 'recovery-required', undo: 'unverified', ...details };
}

// `stepBarrier` is a test seam: when the caller passes a function, the helper
// receives `--step-barrier` on argv and pauses at each journaled step until
// the function resolves. Production callers never pass it.
async function runHelper({ workspace, checkout, operationStore, request, stepBarrier }) {
    assertLinux();
    const input = { ...request, checkoutPath: checkoutRelative(workspace, checkout) };
    let storeFd;
    let workspaceFd;
    let child;
    try {
        storeFd = fs.openSync(path.resolve(operationStore), DIR_FLAGS);
        workspaceFd = fs.openSync(path.resolve(workspace), DIR_FLAGS);
        const stdio = ['pipe', 'pipe', 'pipe', storeFd, workspaceFd];
        const args = ['-I', '-S', HELPER];
        if (typeof stepBarrier === 'function') {
            stdio.push('pipe');
            args.push('--step-barrier');
        }
        child = spawn(PYTHON, args, { stdio, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    } finally {
        if (workspaceFd !== undefined) fs.closeSync(workspaceFd);
        if (storeFd !== undefined) fs.closeSync(storeFd);
    }
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    let barrierError;
    if (typeof stepBarrier === 'function') {
        const channel = child.stdio[5];
        const control = { kill: signal => child.kill(signal) };
        let pending = '';
        let queue = Promise.resolve();
        channel.on('data', chunk => {
            pending += chunk.toString();
            let newline;
            while ((newline = pending.indexOf('\n')) >= 0) {
                const event = JSON.parse(pending.slice(0, newline));
                pending = pending.slice(newline + 1);
                queue = queue.then(async () => {
                    if (barrierError) return;
                    try {
                        await stepBarrier(event, control);
                        if (!channel.destroyed) channel.write('go\n');
                    } catch (error) {
                        barrierError = error;
                        child.kill('SIGKILL');
                    }
                });
            }
        });
        channel.on('error', () => {});
    }
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
    const { status, signal } = await new Promise(resolve => {
        child.on('error', error => resolve({ status: null, signal: null, error }));
        child.on('close', (code, sig) => resolve({ status: code, signal: sig }));
    });
    const diagnostics = { status, signal, stderr: Buffer.concat(stderr).toString().slice(-2000) };
    if (barrierError) diagnostics.barrierError = barrierError.message;
    let payload;
    try {
        payload = JSON.parse(Buffer.concat(stdout).toString());
    } catch {
        return helperFailure(diagnostics);
    }
    if (!HELPER_EXITS.has(status) || payload.exit !== status) return helperFailure(diagnostics);
    return decodePaths(payload);
}

function checkOperationId(operationId) {
    if (!OPERATION_ID.test(operationId || '')) throw invalid();
}

/**
 * Apply a delta to a registered checkout.
 * changes: [{ path, before, after }] where before/after are {type:'absent'},
 * {type:'file', data, mode: 0o644|0o755, actualMode?} or {type:'symlink', target}.
 * Exit 0 applied (with inodes), 1 refused (nothing live changed), 4 recovery-required.
 */
export async function applyDelta({ workspace, checkout, operationStore, operationId, changes, dryRun = false, stepBarrier }) {
    assertLinux();
    checkOperationId(operationId);
    if (!Array.isArray(changes) || !changes.length) throw invalid();
    const encoded = changes.map(change => ({
        path: bytes(change.path).toString('base64'),
        before: encodeContent(change.before),
        after: encodeContent(change.after),
    }));
    const request = { version: 2, operationId, kind: dryRun ? 'dry-run' : 'apply', changes: encoded };
    return runHelper({ workspace, checkout, operationStore, request, stepBarrier });
}

/**
 * Explicit recovery for `update agent --recover` and D16 `--recover-reservation`.
 * Walks the checkout again from the workspace, restores unfinished paths from the
 * protected before-images and verifies them. Exit 0 recovered or already settled,
 * 1 unknown operation, 4 still recovery-required (state and journal retained).
 * A possible loss (`contested` with lossPossible, `unattributed`, `rescued`,
 * `retiredUnreread`) is
 * sticky: every later recovery stays at exit 4 and lists its id in
 * `unacknowledged` until an operator passes it in `acknowledge: ['L<n>', ...]`
 * (journaled as loss_acknowledged). An unknown id is exit 4 `acknowledge_refused`.
 * The writer never creates or releases a reservation; the caller releases only
 * after exit 0.
 */
export async function recoverOperation({ workspace, checkout, operationStore, operationId, acknowledge, stepBarrier }) {
    assertLinux();
    checkOperationId(operationId);
    const request = { version: 2, operationId, kind: 'recover' };
    if (acknowledge !== undefined) {
        if (!Array.isArray(acknowledge) || acknowledge.length > 1000 || !acknowledge.every(id => LOSS_ID.test(id))) throw invalid();
        request.acknowledge = [...acknowledge];
    }
    return runHelper({ workspace, checkout, operationStore, request, stepBarrier });
}
