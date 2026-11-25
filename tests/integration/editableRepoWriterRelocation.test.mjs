import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyDelta, recoverOperation } from '../../cli/utils/editableRepos/writer.mjs';

// R-19 relocation gate for the M0a controller writer. Linux only, on
// guest-native storage: run it inside a container whose TMPDIR is a named
// volume, never on a Mac-shared (virtiofs) folder, where host-side moves are
// invisible to inotify. An independent mover runs in its own user and mount
// namespace (`unshare -Urm`) in which the protected paths are separate,
// read-only mounts, as they are in a robot's container; the writer runs in
// this namespace, where they are ordinary directories, as in the Box.
const MOVER = fileURLToPath(new URL('./editableRepoWriterMover.py', import.meta.url));
const PROTECTED = { dirs: ['.ploinky', '.data', '.ploinky-box', 'protected-src'], files: ['.env'] };
// Masked paths are empty read-only mounts in the mover namespace; protected-src is a read-only view of itself.
const MASK_LISTING = { '.ploinky': [], '.data': [], '.ploinky-box': [], 'protected-src': ['index.js'] };
const STORE = path.join('.ploinky', 'data', 'writer-ops');
const STORE_FILES = ['before.json', 'journal.jsonl', 'request.json'];
const ARTIFACT = /^\.ploinky-(?:tmp|bak|tra|rst)-/u;
const ABSENT = { type: 'absent' };
const file = data => ({ type: 'file', data, mode: 0o644 });
const MASKS = `set -eu
ws=$1; shift
for d in .ploinky .data .ploinky-box; do mount -t tmpfs -o ro,size=64k,mode=0555 ploinky-mask "$ws/$d"; done
mount --bind "$ws/protected-src" "$ws/protected-src"; mount -o remount,bind,ro "$ws/protected-src"
mount --bind "$ws/.env" "$ws/.env"; mount -o remount,bind,ro "$ws/.env"
exec /usr/bin/python3 -I -S "$@"`;

// Resolve the mount that actually backs `dir` through its descriptor's mnt_id: a path prefix match would pick an
// over-mounted filesystem (Podman mounts a tmpfs at /tmp beneath a volume mounted there).
function nativeFilesystem(dir) {
    assert.equal(process.platform, 'linux', 'the relocation gate runs only on Linux');
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    let mountId;
    try {
        mountId = /^mnt_id:\s*(\d+)$/mu.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))[1];
    } finally { fs.closeSync(fd); }
    const line = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find(entry => entry.split(' ')[0] === mountId);
    assert.ok(line, `mount ${mountId} not found`);
    const fields = line.split(' ');
    const found = { mountId: Number(mountId), mountPoint: fields[4], fstype: fields[fields.indexOf('-') + 1], source: fields[fields.indexOf('-') + 2] };
    assert.ok(!/^(?:virtiofs|9p|fuse.*|tmpfs)$/u.test(found.fstype), `guest-native disk storage required, found ${JSON.stringify(found)}`);
    return found;
}

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'writer-relocation-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'ws');
    const checkout = path.join(workspace, 'repo');
    const sibling = path.join(workspace, 'sibling');
    for (const dir of [path.join(checkout, 'sub'), sibling, path.join(workspace, STORE), path.join(workspace, '.data'),
        path.join(workspace, '.ploinky-box'), path.join(workspace, 'protected-src')]) fs.mkdirSync(dir, { recursive: true });
    const sentinels = {
        '.ploinky/.secrets': crypto.randomBytes(32), '.ploinky/data/mutation-reservation.json': '{"id":"fixture"}',
        '.data/state.db': crypto.randomBytes(64), '.ploinky-box/gpu-grants': 'deny\n', '.env': 'TOKEN=fixture\n',
        'protected-src/index.js': 'export const protectedSource = true;\n',
    };
    for (const [name, data] of Object.entries(sentinels)) fs.writeFileSync(path.join(workspace, name), data);
    fs.writeFileSync(path.join(checkout, 'sub', 'file'), 'v0');
    return { root, workspace, checkout, sibling, operationStore: path.join(workspace, STORE), moverLog: path.join(root, 'mover-renames.log') };
}

// Byte-exact listing of every protected location, excluding only the controller's own operation store.
function protectedSnapshot(workspace) {
    const out = {};
    const visit = relative => {
        const full = path.join(workspace, relative);
        const info = fs.lstatSync(full);
        if (relative === STORE) return;
        if (info.isDirectory()) {
            out[relative] = 'dir';
            for (const name of fs.readdirSync(full).sort()) visit(path.join(relative, name));
        } else {
            out[relative] = `${info.mode.toString(8)}:${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`;
        }
    };
    for (const name of [...PROTECTED.dirs, ...PROTECTED.files]) visit(name);
    return out;
}

function artifacts(dir) {
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ARTIFACT.test(entry.name)) found.push(path.join(dir, entry.name));
        if (entry.isDirectory()) found.push(...artifacts(path.join(dir, entry.name)));
    }
    return found;
}

function startMover(t, f, seed) {
    const child = spawn('/usr/bin/unshare', ['-Urm', '--propagation', 'private', '/bin/sh', '-c', MASKS, 'masks',
        f.workspace, MOVER, f.workspace, 'repo', 'sibling', JSON.stringify(PROTECTED), String(seed), f.moverLog],
    { stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    const stderr = [];
    child.stderr.on('data', chunk => stderr.push(chunk));
    const queue = [];
    const waiters = [];
    let ended = null;
    const settle = () => {
        while (waiters.length && (queue.length || ended)) {
            const waiter = waiters.shift();
            if (queue.length) waiter.resolve(queue.shift());
            else waiter.reject(new Error(`mover ended (${ended}): ${Buffer.concat(stderr).toString()}`));
        }
    };
    readline.createInterface({ input: child.stdout }).on('line', line => { queue.push(JSON.parse(line)); settle(); });
    child.on('close', code => { ended = `exit ${code}`; settle(); });
    return {
        send: command => child.stdin.write(`${command}\n`),
        next: async kind => {
            const message = await new Promise((resolve, reject) => { waiters.push({ resolve, reject }); settle(); });
            assert.equal(message.kind, kind, JSON.stringify(message));
            return message;
        },
        exited: () => new Promise(resolve => (child.exitCode !== null ? resolve(child.exitCode) : child.on('close', resolve))),
    };
}

// The mover logs CLOCK_MONOTONIC bounds around every committed rename; the helper journals the same clock. A rename
// that started after an operation's first live effect and returned before its completion record happened inside
// the effect window, so an `applied` result for that operation would be an undetected relocation.
function renamesSince(log, offset) {
    const text = fs.readFileSync(log, 'utf8');
    const end = text.lastIndexOf('\n') + 1;
    const intervals = text.slice(offset.value, end).split('\n').filter(Boolean).map(line => line.split(' ').map(BigInt));
    offset.value = end;
    return intervals;
}

function effectWindow(f, operationId) {
    const events = fs.readFileSync(path.join(f.operationStore, operationId, 'journal.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line));
    const first = events.find(event => event.event === 'intent');
    const last = events.find(event => ['complete', 'recovery_required'].includes(event.event));
    if (!first || !last) return null;
    // An applied operation's window ends where its final check began; renames after that are after the operation.
    return { window: [BigInt(first.t), BigInt(last.checkedAt ?? last.t)], completeAt: BigInt(last.t),
        events: events.map(event => [event.event, event.step, event.t]) };
}

async function relocationRun(t, { targetIterations, minOps, seed }) {
    const f = fixture(t);
    const storage = nativeFilesystem(f.workspace);
    const protectedBefore = protectedSnapshot(f.workspace);
    const mover = startMover(t, f, seed);
    const ready = await mover.next('ready');
    for (const name of [...PROTECTED.dirs, ...PROTECTED.files]) {
        assert.ok(Number.isInteger(ready.mounts[name]) && ready.mounts[name] !== ready.rootMount,
            `${name} must be a separate mount in the mover namespace: ${JSON.stringify(ready)}`);
    }
    const tally = { ops: 0, applied: 0, refused: {}, verified: 0, residual: 0, movedAfterRestore: 0, recovered: 0, other: [],
        verifiedWithMoveInside: 0, appliedWithMoveInside: [], renamesAfterFinalCheck: 0, unverifiedAfterSubstitution: 0,
        opsWithSubstitution: 0, storeChecks: 0, substituteDeletedReported: 0 };
    let substitutedBefore = 0;
    let deletedBefore = 0;
    const logOffset = { value: 0 };
    let current = 'v0';
    let extra = false;
    let counts;
    mover.send('run');
    for (;;) {
        tally.ops += 1;
        const next = `v${tally.ops}`;
        const changes = [
            { path: 'sub/file', before: file(current), after: file(next) },
            { path: 'sub/extra', before: extra ? file('extra') : ABSENT, after: extra ? ABSENT : file('extra') },
        ];
        const operationId = crypto.randomBytes(16).toString('hex');
        const result = await applyDelta({ workspace: f.workspace, checkout: f.checkout, operationStore: f.operationStore, operationId, changes });
        mover.send('pause');
        counts = (await mover.next('paused')).counts;
        const intervals = renamesSince(f.moverLog, logOffset);
        const span = result.exit === 1 ? null : effectWindow(f, operationId);
        const insideIntervals = span ? intervals.filter(([start, end]) => start > span.window[0] && end < span.window[1]) : [];
        const inside = insideIntervals.length;
        if (result.exit === 0 && inside) {
            tally.appliedWithMoveInside.push({ op: tally.ops, inside, window: span.window.map(String),
                intervals: insideIntervals.map(pair => pair.map(String)), events: span.events });
        }
        if (result.exit === 4 && inside) tally.verifiedWithMoveInside += 1;
        if (result.exit === 0 && span) {
            // Diagnostic for the window boundary: renames after the final check and before the completion record.
            tally.renamesAfterFinalCheck += intervals.filter(([start, end]) => start > span.window[1] && end < span.completeAt).length;
        }
        assert.deepEqual(tally.appliedWithMoveInside, [], 'a rename committed inside an applied operation was not detected');
        // Substitution of a reserved name is not a pure move: only then may undo stay unverified until recovery.
        const substituted = counts.substituted - substitutedBefore;
        substitutedBefore = counts.substituted;
        if (substituted) tally.opsWithSubstitution += 1;
        // Residual race (no unlink by descriptor on Linux): a robot file swapped onto a reserved name between the
        // writer's re-verification and its unlink is lost. Every such loss must be detected and journaled.
        const deleted = counts.substituteDeleted - deletedBefore;
        deletedBefore = counts.substituteDeleted;
        if (deleted) {
            const events = fs.readFileSync(path.join(f.operationStore, operationId, 'journal.jsonl'), 'utf8');
            assert.match(events, /"event":"foreign_unlinked"/u, `op ${tally.ops}: a robot entry vanished without a journaled report`);
            tally.substituteDeletedReported += deleted;
        }
        if (result.exit === 0) {
            tally.applied += 1;
            current = next;
            extra = !extra;
        } else if (result.exit === 1) {
            tally.refused[result.code] = (tally.refused[result.code] || 0) + 1;
        } else if (result.exit === 4 && result.undo === 'verified' && (result.code === 'relocated_during_write' || substituted)) {
            tally.verified += 1;
            if (result.residual?.length) tally.residual += 1;
            if (result.notes?.length) tally.movedAfterRestore += 1;
        } else if (result.exit === 4 && result.undo === 'unverified' && substituted) {
            tally.unverifiedAfterSubstitution += 1;
        } else {
            tally.other.push(result);
        }
        assert.deepEqual(tally.other, [], `move-only relocation must end applied, refused or verified undo: ${JSON.stringify(result)}`);
        if (result.exit === 4) {
            const recovered = await recoverOperation({ workspace: f.workspace, checkout: f.checkout, operationStore: f.operationStore, operationId });
            assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], `op ${tally.ops}: ${JSON.stringify(recovered)} after ${JSON.stringify(result)}`);
            tally.recovered += 1;
        }
        assert.equal(fs.readFileSync(path.join(f.checkout, 'sub', 'file'), 'utf8'), current, `op ${tally.ops}: ${JSON.stringify(result)}`);
        assert.equal(fs.existsSync(path.join(f.checkout, 'sub', 'extra')), extra, `op ${tally.ops}: ${JSON.stringify(result)}`);
        assert.deepEqual(artifacts(f.workspace).filter(item => !item.includes(`${path.sep}${STORE}${path.sep}`)), []);
        assert.deepEqual(fs.readdirSync(f.sibling), [], 'no entry may remain in the sibling checkout');
        // The protected store holds nothing but the operation record once the operation is settled.
        const opDir = path.join(f.operationStore, operationId);
        if (fs.existsSync(opDir)) {
            assert.deepEqual(fs.readdirSync(opDir).sort(), STORE_FILES, `op ${tally.ops} store: ${JSON.stringify(result)}`);
            tally.storeChecks += 1;
        }
        if (tally.ops % 25 === 0) assert.deepEqual(protectedSnapshot(f.workspace), protectedBefore);
        if (counts.completed >= targetIterations && tally.ops >= minOps) break;
        mover.send('run');
    }
    mover.send('stop');
    const stopped = await mover.next('stopped');
    assert.equal(await mover.exited(), 0);
    const summary = { kernel: os.release(), storage, ready, tally, mover: stopped.counts, masks: stopped.masks };
    t.diagnostic(`summary ${JSON.stringify(summary)}`);
    assert.deepEqual(stopped.counts.failures, []);
    assert.equal(stopped.counts.protectedSuccesses, 0);
    assert.ok(stopped.counts.protectedAttempts > 0);
    assert.deepEqual(stopped.masks, MASK_LISTING, 'the mover sees only its masks and read-only views');
    assert.deepEqual(protectedSnapshot(f.workspace), protectedBefore, 'protected locations are byte-identical');
    assert.ok(stopped.counts.completed >= targetIterations, `completed iterations ${stopped.counts.completed}`);
    for (const kind of ['cross', 'within', 'final']) assert.ok(stopped.counts[kind] > 0, `${kind} moves completed`);
    assert.ok(tally.applied > 0, 'some operations completed between moves');
    assert.ok(tally.verified > 0, 'some operations overlapped a move and were undone');
    assert.ok(tally.verifiedWithMoveInside > 0, 'a committed rename fell inside at least one undone operation');
    assert.ok(stopped.counts.substituted > 0, 'the mover substituted reserved names during writes');
    t.diagnostic(`ops overlapping a committed move: ${tally.verifiedWithMoveInside} of ${tally.ops}; substitution ops: ${tally.opsWithSubstitution}`);
    return summary;
}

test('protected paths are separate mounts for the mover and receive nothing under concurrent moves', { timeout: 20 * 60_000 }, async t => {
    await relocationRun(t, { targetIterations: 1000, minOps: 200, seed: 11 });
});

test('10,000 completed parent, final-entry and cross-checkout move iterations: every overlap is detected and undone', { timeout: 55 * 60_000 }, async t => {
    const summary = await relocationRun(t, { targetIterations: 10000, minOps: 1000, seed: 23 });
    t.diagnostic(`completed move iterations: ${summary.mover.completed}`);
});
