import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyDelta, recoverOperation } from '../../cli/utils/editableRepos/writer.mjs';

// Linux runs the real helper; on any other platform every entry point must
// refuse with writer_requires_linux and leave the tree untouched. The §10
// substitution matrix (writer protocol note) is generated below: every row and
// form cell is its own named test, judged by assertions A0-A7. With
// WRITER_ASSERTION_REPORT=1 each case also prints its per-assertion verdicts
// (used for the run against the 8acb46cb helper, AC-2).
const LINUX = process.platform === 'linux';
const REPORT = process.env.WRITER_ASSERTION_REPORT === '1';
const WRITER = fileURLToPath(new URL('../../cli/utils/editableRepos/writer.mjs', import.meta.url));
const ABSENT = { type: 'absent' };
const file = (data, mode = 0o644, actualMode) => ({ type: 'file', data, mode, ...(actualMode ? { actualMode } : {}) });
const opId = () => crypto.randomBytes(16).toString('hex');
const ARTIFACT = /^\.ploinky-(?:tmp|bak|tra|ret|dir|rcv|rst)-/u;
const RET_DIR = /^\.ploinky-(?:ret|dir)-[0-9a-f]{32}-\d+-[0-9a-f]{32}$/u;
const RESCUED = /^\.ploinky-rcv-/u;
const STORE_FILES = ['before.json', 'journal.jsonl', 'request.json'];
const STORE_ALLOWED = /^(?:before\.json|journal\.jsonl|request\.json|stage-\d+-[0-9a-f]{12}|orig-\d+|probe-[abc])$/u;
const b64 = value => Buffer.from(value).toString('base64');
const unb64 = value => Buffer.from(value, 'base64').toString();

function fixture(t, base = os.tmpdir()) {
    const root = fs.mkdtempSync(path.join(base, 'controller-writer-'));
    t.after(() => removeTree(root));
    const workspace = path.join(root, 'ws');
    const checkout = path.join(workspace, 'repo');
    const sibling = path.join(workspace, 'sibling');
    const operationStore = path.join(workspace, '.ploinky', 'data', 'writer-ops');
    for (const dir of [checkout, sibling, operationStore]) fs.mkdirSync(dir, { recursive: true });
    const reservation = path.join(workspace, '.ploinky', 'data', 'mutation-reservation.json');
    fs.writeFileSync(reservation, JSON.stringify({ id: 'fixture-reservation', kind: 'agent-update' }));
    return { root, workspace, checkout, sibling, operationStore, reservation, base: { workspace, checkout, operationStore } };
}

function removeTree(dir) {
    const open = target => {
        const info = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!info?.isDirectory()) return;
        try { fs.chmodSync(target, 0o700); } catch { /* foreign owner */ }
        for (const name of fs.readdirSync(target)) open(path.join(target, name));
    };
    try { open(dir); } catch { /* removal reports what remains */ }
    fs.rmSync(dir, { recursive: true, force: true });
}

function artifacts(dir, pattern = ARTIFACT) {
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (pattern.test(entry.name)) found.push(path.join(dir, entry.name));
        if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== '.ploinky') found.push(...artifacts(path.join(dir, entry.name), pattern));
    }
    return found;
}

function journal(f, operationId) {
    return fs.readFileSync(path.join(f.operationStore, operationId, 'journal.jsonl'), 'utf8')
        .split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

const sha = target => crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
const storeNames = (f, operationId) => fs.readdirSync(path.join(f.operationStore, operationId)).sort();

function storeEntries(f, operationId) {
    const dir = path.join(f.operationStore, operationId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).map(name => {
        const info = fs.lstatSync(path.join(dir, name));
        return { name, ino: info.ino, dir: info.isDirectory() };
    });
}

function killAt(step, phase, extra = () => true) {
    let done = false;
    return async (event, control) => {
        if (!done && event.step === step && event.phase === phase && extra(event)) {
            done = true;
            control.kill('SIGKILL');
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    };
}

function moveAt(stepName, phase, action) {
    let done = false;
    return async event => {
        if (!done && event.step === stepName && event.phase === phase) {
            done = true;
            await action(event);
        }
    };
}

function linuxOnly(t) {
    if (LINUX) return false;
    t.skip('Linux only');
    return true;
}

// Robot actions that Node's fs cannot express: RENAME_EXCHANGE and RENAME_WHITEOUT.
const RENAME2 = `import ctypes, os, sys
L = ctypes.CDLL(None, use_errno=True)
L.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
if L.renameat2(-100, sys.argv[1].encode(), -100, sys.argv[2].encode(), int(sys.argv[3])):
    e = ctypes.get_errno(); print(os.strerror(e)); sys.exit(1)`;
function rename2(src, dst, flags) {
    const out = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', RENAME2, src, dst, String(flags)], { encoding: 'utf8' });
    if (out.status !== 0) throw new Error(`renameat2(${flags}) ${src} -> ${dst}: ${out.stdout}${out.stderr}`);
}

// ------------------------------------------------------------------------------------------- general behaviour

async function refusesOffLinux(f) {
    fs.writeFileSync(path.join(f.checkout, 'file'), 'old');
    await assert.rejects(applyDelta({ ...f.base, operationId: opId(), changes: [{ path: 'file', before: file('old'), after: file('new') }] }),
        /writer_requires_linux/);
    await assert.rejects(recoverOperation({ ...f.base, operationId: opId() }), /writer_requires_linux/);
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'old');
}

test('writer refuses off Linux; on Linux the platform gate passes and request validation runs', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
    await assert.rejects(applyDelta({ ...f.base, operationId: 'not-an-id', changes: [] }), /invalid_writer_request/);
    await assert.rejects(recoverOperation({ ...f.base, operationId: opId(), acknowledge: ['X1'] }), /invalid_writer_request/);
    const refused = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: '../escape', before: ABSENT, after: file('x') }] });
    assert.deepEqual([refused.exit, refused.code], [1, 'invalid_writer_request']);
    for (const kind of ['tmp', 'bak', 'tra', 'ret', 'dir', 'rcv']) {
        const reserved = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: `.ploinky-${kind}-x`, before: ABSENT, after: file('x') }] });
        assert.deepEqual([reserved.exit, reserved.code], [1, 'reserved_name'], kind);
    }
    assert.deepEqual(fs.readdirSync(f.workspace).sort(), ['.ploinky', 'repo', 'sibling']);
});

test('multi-path delta: replace, create under new directories, delete, file to symlink, exec bit, hard-link break', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    const c = f.checkout;
    fs.writeFileSync(path.join(c, 'a.txt'), 'old');
    fs.linkSync(path.join(c, 'a.txt'), path.join(f.sibling, 'link-to-a'));
    fs.writeFileSync(path.join(c, 'del.txt'), 'gone');
    fs.writeFileSync(path.join(c, 'ln'), 'was a file');
    fs.writeFileSync(path.join(c, 'bin.sh'), '#!/bin/sh\n');
    fs.symlinkSync('a.txt', path.join(c, 'old-link'));
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [
        { path: 'a.txt', before: file('old'), after: file('new') },
        { path: 'x/y/new.js', before: ABSENT, after: file('export default 1;\n') },
        { path: 'del.txt', before: file('gone'), after: ABSENT },
        { path: 'ln', before: file('was a file'), after: { type: 'symlink', target: 'a.txt' } },
        { path: 'bin.sh', before: file('#!/bin/sh\n'), after: file('#!/bin/sh\n', 0o755) },
        { path: 'old-link', before: { type: 'symlink', target: 'a.txt' }, after: { type: 'symlink', target: 'bin.sh' } },
    ] });
    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.equal(result.code, 'applied');
    assert.ok(['openat2', 'nofollow'].includes(result.walk));
    assert.deepEqual(result.deleted, ['del.txt']);
    assert.deepEqual(result.inodes.map(item => item.path), ['a.txt', 'x/y/new.js', 'ln', 'bin.sh', 'old-link']);
    for (const item of result.inodes) assert.equal(item.ino, fs.lstatSync(path.join(c, item.path)).ino);
    assert.equal(fs.readFileSync(path.join(c, 'a.txt'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(f.sibling, 'link-to-a'), 'utf8'), 'old', 'hard link outside must keep its bytes');
    assert.equal(fs.readFileSync(path.join(c, 'x/y/new.js'), 'utf8'), 'export default 1;\n');
    assert.equal(fs.existsSync(path.join(c, 'del.txt')), false);
    assert.equal(fs.readlinkSync(path.join(c, 'ln')), 'a.txt');
    assert.equal(fs.readlinkSync(path.join(c, 'old-link')), 'bin.sh');
    assert.equal(fs.statSync(path.join(c, 'bin.sh')).mode & 0o777, 0o755);
    assert.deepEqual(artifacts(f.workspace), []);
    const events = journal(f, operationId);
    assert.equal(events.at(-1).event, 'complete');
    const prepared = events.find(event => event.event === 'prepared');
    assert.equal(prepared.fs.class, 'local');
    assert.deepEqual(prepared.preserveModes, ['link', null, 'link', 'link', 'link', 'link']);
    assert.deepEqual(storeNames(f, operationId), STORE_FILES, 'nothing but the operation record remains in the store');
});

test('a stale precondition is refused with nothing created, and the same operation id then applies', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.writeFileSync(path.join(f.checkout, 'file'), 'actual');
    const operationId = opId();
    const stale = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('expected'), after: file('new') }] });
    assert.deepEqual([stale.exit, stale.code], [1, 'content_changed']);
    assert.equal(fs.existsSync(path.join(f.operationStore, operationId)), false);
    const dry = await applyDelta({ ...f.base, operationId, dryRun: true, changes: [{ path: 'file', before: file('actual'), after: file('new') }] });
    assert.deepEqual([dry.exit, dry.code], [0, 'dry_run_ok']);
    assert.equal(fs.existsSync(path.join(f.operationStore, operationId)), false);
    const applied = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('actual'), after: file('new') }] });
    assert.equal(applied.exit, 0, JSON.stringify(applied));
    const again = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('new'), after: file('x') }] });
    assert.deepEqual([again.exit, again.code], [1, 'operation_exists']);
    const unknown = await recoverOperation({ ...f.base, operationId: opId() });
    assert.deepEqual([unknown.exit, unknown.code], [1, 'unknown_operation']);
    const settled = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([settled.exit, settled.code], [0, 'settled']);
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'new');
});

test('traversal through a symlinked directory is refused before any effect', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.symlinkSync('../sibling', path.join(f.checkout, 'link'));
    const linked = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: 'link/f', before: ABSENT, after: file('x') }] });
    assert.deepEqual([linked.exit, linked.code], [1, 'symlink_in_path']);
    assert.deepEqual(fs.readdirSync(f.sibling), []);
});

test('a parent moved away and back between two checks is still detected and undone (latch control)', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
    const ino = fs.statSync(path.join(f.checkout, 'sub/file')).ino;
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: moveAt('displace', 'after', () => {
            fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
            fs.renameSync(path.join(f.sibling, 'sub'), path.join(f.checkout, 'sub'));
        }) });
    assert.deepEqual([result.exit, result.code, result.undo, result.step], [4, 'relocated_during_write', 'verified', 'displace'],
        JSON.stringify(result));
    assert.ok(result.evidence.some(item => item.event === 'move_self'));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'sub/file'), 'utf8'), 'old');
    assert.equal(fs.statSync(path.join(f.checkout, 'sub/file')).ino, ino, 'the original inode is restored, not a copy');
    assert.deepEqual(artifacts(f.workspace), []);
    assert.equal(journal(f, operationId).at(-1).event, 'undo_verified');
    assert.deepEqual((await recoverOperation({ ...f.base, operationId })).code, 'recovered');
    assert.deepEqual((await recoverOperation({ ...f.base, operationId })).code, 'settled');
});

for (const [label, act] of [['moved away', (f, leaf) => fs.renameSync(leaf, path.join(f.sibling, 'away'))],
    ['deleted', (f, leaf) => fs.unlinkSync(leaf)]]) {
    test(`a final entry ${label} just before displace is reported as relocation, not as an I/O error`, async t => {
        const f = fixture(t);
        if (linuxOnly(t)) return;
        fs.mkdirSync(path.join(f.checkout, 'sub'));
        fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
        const result = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
            stepBarrier: moveAt('displace', 'before', () => act(f, path.join(f.checkout, 'sub/file'))) });
        assert.deepEqual([result.exit, result.code, result.undo, result.step, result.errno], [4, 'relocated_during_write', 'verified', 'displace', 2],
            JSON.stringify(result));
        assert.ok(result.evidence.some(item => item.event === (label === 'deleted' ? 'delete' : 'moved_from')), JSON.stringify(result.evidence));
        if (label !== 'deleted') assert.equal(fs.readFileSync(path.join(f.sibling, 'away'), 'utf8'), 'old', 'the moved original is untouched');
        assert.deepEqual(artifacts(f.workspace), []);
    });
}

test('an away-and-back move after capture restores the original from the private store', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
    const ino = fs.statSync(path.join(f.checkout, 'sub/file')).ino;
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: moveAt('capture', 'after', () => {
            fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
            fs.renameSync(path.join(f.sibling, 'sub'), path.join(f.checkout, 'sub'));
        }) });
    assert.deepEqual([result.exit, result.code, result.undo, result.step], [4, 'relocated_during_write', 'verified', 'capture'],
        JSON.stringify(result));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'sub/file'), 'utf8'), 'old');
    assert.equal(fs.statSync(path.join(f.checkout, 'sub/file')).ino, ino, 'the original came back from the store, not a copy');
    assert.deepEqual(storeNames(f, operationId), STORE_FILES);
    assert.deepEqual(artifacts(f.workspace), []);
});

test('a move during undo is followed through the pinned descriptor and still verifies', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
    const ino = fs.statSync(path.join(f.checkout, 'sub/file')).ino;
    const operationId = opId();
    let moved = false;
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: async event => {
            if (event.step === 'publish' && event.phase === 'after') {
                fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
                fs.renameSync(path.join(f.sibling, 'sub'), path.join(f.checkout, 'sub'));
            }
            if (event.phase === 'undo' && !moved) {
                moved = true;
                fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
            }
        } });
    assert.deepEqual([result.exit, result.code, result.undo], [4, 'relocated_during_write', 'verified'], JSON.stringify(result));
    assert.equal(fs.readFileSync(path.join(f.sibling, 'sub/file'), 'utf8'), 'old');
    assert.equal(fs.statSync(path.join(f.sibling, 'sub/file')).ino, ino);
    assert.deepEqual(artifacts(f.workspace), []);
    assert.deepEqual((await recoverOperation({ ...f.base, operationId })).code, 'recovered');
});

test('a parent left in a sibling checkout is undone through the pinned descriptor', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [
        { path: 'sub/file', before: file('old'), after: file('new') },
        { path: 'sub/added', before: ABSENT, after: file('added') },
    ], stepBarrier: moveAt('publish', 'after', event => {
        if (event.index === 0) fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
    }) });
    assert.deepEqual([result.exit, result.code, result.undo], [4, 'relocated_during_write', 'verified'], JSON.stringify(result));
    assert.deepEqual(fs.readdirSync(path.join(f.sibling, 'sub')), ['file']);
    assert.equal(fs.readFileSync(path.join(f.sibling, 'sub/file'), 'utf8'), 'old');
    assert.deepEqual(artifacts(f.workspace), []);
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered']);
});

test('a published entry carried into a sibling by a foreign rename is reported as residual', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
    const result = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: moveAt('publish', 'after', () => fs.renameSync(path.join(f.checkout, 'sub/file'), path.join(f.sibling, 'away'))) });
    assert.deepEqual([result.exit, result.code, result.undo], [4, 'relocated_during_write', 'verified'], JSON.stringify(result));
    assert.deepEqual(result.residual.map(item => [item.path, item.nlink]), [['sub/file', 1]]);
    assert.equal(fs.readFileSync(path.join(f.checkout, 'sub/file'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(f.sibling, 'away'), 'utf8'), 'new');
    assert.deepEqual(artifacts(f.workspace), []);
});

async function incompleteOperation(f) {
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'original');
    fs.chmodSync(path.join(f.checkout, 'sub/file'), 0o751);
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('original', 0o755, 0o751), after: file('new') }],
        stepBarrier: moveAt('preserve', 'checked', () => {
            fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
            fs.rmSync(path.join(f.sibling, 'sub'), { recursive: true });
        }) });
    // The robot destroyed our parked entries with the parent (R2): undo reports it, so it is not merely incomplete.
    assert.deepEqual([result.exit, result.undo], [4, 'unverified'], JSON.stringify(result));
    assert.deepEqual(result.unresolved.map(item => [item.path, item.reason, item.errno]), [['sub/file', 'parent_removed', 2]]);
    return { operationId, result };
}

test('delete after move: incomplete outcome retains originals, journal and reservation; explicit recovery then completes', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    const reservationHash = sha(f.reservation);
    const { operationId, result } = await incompleteOperation(f);
    assert.deepEqual([result.code, result.step, result.errno, result.path], ['relocated_during_write', 'publish', 2, 'sub/file'], JSON.stringify(result));
    const events = journal(f, operationId);
    assert.equal(events.at(-1).event, 'undo_unverified');
    assert.equal(sha(f.reservation), reservationHash);
    for (let attempt = 0; attempt < 2; attempt++) {
        const again = await recoverOperation({ ...f.base, operationId });
        assert.deepEqual([again.exit, again.code, again.undo, again.step, again.errno], [4, 'recovery_incomplete', 'incomplete', 'fresh_walk', 2],
            JSON.stringify(again));
        assert.equal(sha(f.reservation), reservationHash);
    }
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
    const restored = path.join(f.checkout, 'sub/file');
    assert.equal(fs.readFileSync(restored, 'utf8'), 'original');
    assert.equal(fs.statSync(restored).mode & 0o777, 0o751);
    assert.deepEqual(artifacts(f.workspace), []);
    assert.equal(sha(f.reservation), reservationHash, 'the writer never releases the reservation');
    assert.deepEqual((await recoverOperation({ ...f.base, operationId })).code, 'settled');
});

test('a helper killed after publish leaves a journal that explicit recovery reconciles', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.writeFileSync(path.join(f.checkout, 'file'), 'old');
    const ino = fs.statSync(path.join(f.checkout, 'file')).ino;
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('old'), after: file('new') }],
        stepBarrier: killAt('publish', 'after') });
    assert.deepEqual([result.exit, result.code, result.signal], [4, 'writer_helper_failed', 'SIGKILL'], JSON.stringify(result));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'new');
    assert.equal(artifacts(f.checkout).length, 1, 'the displaced original is still under its backup name');
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'old');
    assert.equal(fs.statSync(path.join(f.checkout, 'file')).ino, ino);
    assert.deepEqual(artifacts(f.workspace), []);
});

test('W2: recovery answers a journaled exit 4 when the parent became a symlink or a file, then settles after repair', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    const { operationId } = await incompleteOperation(f);
    const sub = path.join(f.checkout, 'sub');
    fs.symlinkSync('../sibling', sub);
    const throughSymlink = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([throughSymlink.exit, throughSymlink.code], [4, 'recovery_unverified'], JSON.stringify(throughSymlink));
    assert.deepEqual(fs.readdirSync(f.sibling), [], 'nothing was written through the symlink');
    fs.unlinkSync(sub);
    fs.writeFileSync(sub, 'not a directory');
    const throughFile = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([throughFile.exit, throughFile.code], [4, 'recovery_unverified'], JSON.stringify(throughFile));
    fs.unlinkSync(sub);
    fs.mkdirSync(sub);
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
    assert.equal(fs.readFileSync(path.join(sub, 'file'), 'utf8'), 'original');
    assert.deepEqual(storeNames(f, operationId), STORE_FILES);
});

test('W3: a helper killed during the temp write is recovered by journaled identity', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.writeFileSync(path.join(f.checkout, 'file'), 'old');
    const operationId = opId();
    const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('old'), after: file('new') }],
        stepBarrier: killAt('temp', 'staged') });
    assert.deepEqual([crashed.exit, crashed.code, crashed.signal], [4, 'writer_helper_failed', 'SIGKILL'], JSON.stringify(crashed));
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code, recovered.residual], [0, 'recovered', []], JSON.stringify(recovered));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'old');
    assert.deepEqual(artifacts(f.workspace), []);
    assert.deepEqual(storeNames(f, operationId), STORE_FILES);
});

test('W3: a recovery killed while staging the restored original is completed by the next recovery', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    fs.writeFileSync(path.join(f.checkout, 'file'), 'original');
    const operationId = opId();
    let backup;
    const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('original'), after: file('new') }],
        stepBarrier: async (event, control) => {
            if (event.step === 'displace' && event.phase === 'checked') {
                backup = artifacts(f.checkout)[0];
                control.kill('SIGKILL');
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        } });
    assert.equal(crashed.exit, 4);
    fs.rmSync(backup);
    const killed = await recoverOperation({ ...f.base, operationId, stepBarrier: killAt('restore', 'staged') });
    assert.deepEqual([killed.exit, killed.signal], [4, 'SIGKILL'], JSON.stringify(killed));
    // r6 V2: the killed recovery had retired our temp without a final re-read: reported until acknowledged.
    const sticky = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([sticky.exit, sticky.retiredUnreread.length], [4, 1], JSON.stringify(sticky));
    const recovered = await recoverOperation({ ...f.base, operationId, acknowledge: sticky.unacknowledged });
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'original');
    assert.deepEqual(artifacts(f.workspace), []);
    assert.deepEqual(storeNames(f, operationId), STORE_FILES);
});

test('W4: recovery after a crash journals and returns a created entry it cannot find as residual', async t => {
    const f = fixture(t);
    if (linuxOnly(t)) return;
    const operationId = opId();
    const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'added', before: ABSENT, after: file('new') }],
        stepBarrier: killAt('publish', 'after') });
    assert.equal(crashed.exit, 4);
    fs.renameSync(path.join(f.checkout, 'added'), path.join(f.sibling, 'moved'));
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
    assert.deepEqual(recovered.residual?.map(item => item.path), ['added'], JSON.stringify(recovered));
    const complete = journal(f, operationId).at(-1);
    assert.deepEqual([complete.event, complete.residual.length], ['recovery_complete', 1]);
});

// ------------------------------------------------------------------------------------------ §10 matrix harness

function scanMarkers(f) {
    const files = new Map();
    const dirs = new Set();
    const visit = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (full === path.join(f.workspace, '.ploinky')) continue;
            const info = fs.lstatSync(full);
            if (info.isDirectory()) {
                dirs.add(info.ino);
                visit(full);
            } else if (info.isFile()) {
                files.set(full, fs.readFileSync(full, 'utf8'));
            }
        }
    };
    visit(f.workspace);
    return { files: [...files.values()], dirs };
}

function makeRobot(ctx) {
    const { f } = ctx;
    const payload = tag => {
        const marker = `robot-${ctx.label}-${tag}-${crypto.randomBytes(6).toString('hex')}`;
        ctx.markers.push({ bytes: marker });
        return marker;
    };
    const stray = name => path.join(f.sibling, `${name}-${crypto.randomBytes(4).toString('hex')}`);
    const writeNew = (target, data) => {
        const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
        fs.writeSync(fd, data);
        fs.closeSync(fd);
    };
    // A K cell's robot directory carries a marker file; a D cell's is empty, so that our rmdir can remove it.
    const robotDir = (target, tag, empty) => {
        fs.mkdirSync(target);
        if (empty) ctx.robotDirs.push(fs.lstatSync(target).ino);
        else writeNew(path.join(target, 'inner'), payload(tag));
    };
    const exists = target => fs.lstatSync(target, { throwIfNoEntry: false });
    return {
        // Each form, applied to `target`; `dir` says whether the target slot holds a directory.
        RO(target, dir, empty) {
            const source = stray('ro');
            if (dir) robotDir(source, 'ro', empty); else writeNew(source, payload('ro'));
            if (dir) {
                // A non-empty directory cannot replace one; rename-over a directory needs an empty source.
                if (exists(target)) throw new Error('form RO is not applicable to an existing directory');
            }
            fs.renameSync(source, target);
        },
        UC(target, dir, empty) {
            const info = exists(target);
            if (info?.isDirectory()) fs.rmdirSync(target); else if (info) fs.unlinkSync(target);
            if (dir) robotDir(target, 'uc', empty); else writeNew(target, payload('uc'));
        },
        MC(target, dir, empty) {
            if (exists(target)) fs.renameSync(target, stray('aside'));
            if (dir) robotDir(target, 'mc', empty); else writeNew(target, payload('mc'));
        },
        LA(target) {
            const source = stray('la');
            writeNew(source, payload('la'));
            if (exists(target)) fs.unlinkSync(target);
            fs.linkSync(source, target);
        },
        LAE(target) {
            fs.linkSync(target, stray('lae'));
        },
        LD() {
            fs.unlinkSync(ctx.prelink);
        },
        ED(target) {
            const source = stray('ed');
            fs.mkdirSync(source);
            ctx.robotDirs.push(fs.lstatSync(source).ino);
            fs.renameSync(source, target);
        },
        EX(target, dir, empty) {
            const source = stray('ex');
            if (dir) robotDir(source, 'ex', empty); else writeNew(source, payload('ex'));
            rename2(source, target, 2);
        },
        CA(target) {
            writeNew(path.join(target, 'added'), payload('ca'));
        },
        WO(target) {
            rename2(target, stray('wo'), 4);
        },
    };
}

// The rows of §10 (with amendments r2/r3). `at` matches the candidate's barrier; `base` matches the 8acb46cb helper
// (with the syscall shim used for AC-2); null means the row has no window on base.
const FILE_ROWS = {
    1: { run: 'apply', at: { step: 'displace', phase: 'verified', op: 'seize' }, target: 'leaf',
        // EX is not applicable: at this barrier the leaf is vacant (r6 CR4), as the note marks for row 4.
        cells: { RO: 'K', UC: 'K', MC: 'K', LAE: 'V', LD: 'V' }, base: { step: 'displace', phase: 'verified' }, lae: 'name' },
    2: { run: 'apply', at: { step: 'displace', phase: 'renamed' }, target: 'name',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', LD: 'V', EX: 'K' }, base: null },
    3: { run: 'apply', at: { step: 'publish', phase: 'verified', op: 'place' }, target: 'name',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', EX: 'K' }, base: { step: 'publish', phase: 'verified' }, baseTarget: 'temp' },
    4: { run: 'apply', at: { step: 'publish', phase: 'before', op: 'place' }, target: 'leaf',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K' }, base: { step: 'publish', phase: 'before' }, vacant: true },
    5: { run: 'apply', at: { step: 'capture', phase: 'renamed', op: 'seize' }, target: 'name',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', LD: 'V', EX: 'K' }, base: null },
    6: { run: 'apply', at: { step: 'capture', phase: 'verified', op: 'unlink' }, target: 'name',
        cells: { RO: 'D', UC: 'D', MC: 'D', LA: 'Dn', LAE: 'V', LD: 'V', EX: 'D' }, base: { step: 'capture', phase: 'verified' }, baseTarget: 'backup' },
    9: { run: 'undo', at: { phase: 'before', op: 'seize', role: 'leaf' }, target: 'leaf',
        cells: { RO: 'K', UC: 'K', MC: 'K', LAE: 'V', EX: 'K' }, base: { syscall: 'unlink', name: 'leaf' } },
    10: { run: 'undo', at: { phase: 'verified', op: 'unlink', role: 'leaf' }, target: 'name',
        cells: { RO: 'D', UC: 'D', MC: 'D', LA: 'Dn', LAE: 'V', EX: 'D' }, base: { syscall: 'unlink', name: 'leaf' }, baseTarget: 'leaf' },
    11: { run: 'undo-temp', at: { phase: 'before', op: 'seize', role: 'temp' }, target: 'name',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', EX: 'K' }, base: { syscall: 'unlink', name: 'temp' }, baseTarget: 'temp' },
    12: { run: 'undo', at: { phase: 'verified', op: 'place', role: 'backup' }, target: 'name',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', LD: 'V', EX: 'K' }, base: { step: 'reconcile-link', phase: 'verified' }, baseTarget: 'backup' },
    13: { run: 'undo', at: { phase: 'verified', op: 'place', role: 'backup' }, target: 'dst',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K' }, base: { syscall: 'link', name: 'leaf' }, baseTarget: 'leaf', vacant: true },
    16: { run: 'recover-backup', at: { phase: 'verified', op: 'place', role: 'backup' }, target: 'name',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', LD: 'V', EX: 'K' }, base: { recoverPhase: 'verified' }, baseTarget: 'backup' },
    '17b': { run: 'recover-leaf', at: { phase: 'before', op: 'seize', role: 'leaf' }, target: 'leaf',
        cells: { RO: 'K', UC: 'K', MC: 'K', LAE: 'V', EX: 'K' }, base: { syscall: 'unlink', name: 'leaf' } },
    '17v': { run: 'recover-leaf', at: { phase: 'verified', op: 'unlink', role: 'leaf' }, target: 'name',
        cells: { RO: 'D', UC: 'D', MC: 'D', LA: 'Dn', LAE: 'V', EX: 'D' }, base: { syscall: 'unlink', name: 'leaf' }, baseTarget: 'leaf' },
    '18b': { run: 'sweep', at: { step: 'sweep', phase: 'before', op: 'seize' }, target: 'name',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', LD: 'V', EX: 'K' }, base: { syscall: 'unlink', name: 'backup' }, baseTarget: 'backup' },
    '18v': { run: 'sweep', at: { step: 'sweep', phase: 'verified', op: 'unlink' }, target: 'name',
        cells: { RO: 'D', UC: 'D', MC: 'D', LA: 'Dn', LAE: 'V', LD: 'V', EX: 'D' }, base: { syscall: 'unlink', name: 'backup' }, baseTarget: 'backup' },
    '18Tb': { run: 'sweep-temp', at: { step: 'sweep', phase: 'before', op: 'seize', role: 'temp' }, target: 'name',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', LD: 'V', EX: 'K' }, base: { syscall: 'unlink', name: 'temp' }, baseTarget: 'temp' },
    '18Tv': { run: 'sweep-temp', at: { step: 'sweep', phase: 'verified', op: 'unlink' }, target: 'name',
        cells: { RO: 'D', UC: 'D', MC: 'D', LA: 'Dn', LAE: 'V', LD: 'V', EX: 'D' }, base: { syscall: 'unlink', name: 'temp' }, baseTarget: 'temp' },
    20: { run: 'crash-seize', at: { step: 'displace', phase: 'before', op: 'seize' }, target: 'leaf',
        cells: { RO: 'K', UC: 'K', MC: 'K', EX: 'K' }, base: null },
    21: { run: 'recover-bytes', at: { phase: 'verified', op: 'place', role: 'staged' }, target: 'dst',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K' }, base: { syscall: 'rename', name: 'leaf' }, baseTarget: 'leaf', vacant: true },
    22: { run: 'undo-store', at: { phase: 'verified', op: 'place', role: 'store' }, target: 'dst',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K' }, base: { syscall: 'rename', name: 'leaf' }, baseTarget: 'leaf', vacant: true },
};
const DIR_ROWS = {
    7: { run: 'apply', at: { step: 'mkdir', phase: 'before', op: 'mkdir' }, target: 'dst',
        cells: { RO: 'K', UC: 'K', MC: 'K', LA: 'K', ED: 'K' }, base: { syscall: 'rename', name: 'n' }, baseTarget: 'n', vacant: true },
    8: { run: 'apply', at: { step: 'mkdir', phase: 'renamed', op: 'mkdir' }, target: 'name',
        cells: { UC: 'K', MC: 'K', ED: 'K', EX: 'K' }, base: null },
    14: { run: 'undo', at: { phase: 'before', op: 'seize', role: 'dir' }, target: 'name',
        cells: { UC: 'K', MC: 'K', ED: 'K', EX: 'K' }, base: { syscall: 'rmdir', name: 'n' }, baseTarget: 'n' },
    15: { run: 'undo', at: { phase: 'verified', op: 'rmdir' }, target: 'name',
        cells: { UC: 'D', MC: 'D', ED: 'D', EX: 'D' }, base: { syscall: 'rmdir', name: 'n' }, baseTarget: 'n' },
    '19b': { run: 'recover-dir', at: { phase: 'before', op: 'seize', role: 'dir' }, target: 'name',
        cells: { UC: 'K', MC: 'K', ED: 'K', EX: 'K' }, base: { syscall: 'rmdir', name: 'n' }, baseTarget: 'n' },
    '19v': { run: 'recover-dir', at: { phase: 'verified', op: 'rmdir' }, target: 'name',
        cells: { UC: 'D', MC: 'D', ED: 'D', EX: 'D' }, base: { syscall: 'rmdir', name: 'n' }, baseTarget: 'n' },
    23: { run: 'undo', at: { phase: 'verified', op: 'rmdir' }, target: 'name', cells: { CA: 'K' },
        base: { syscall: 'rmdir', name: 'n' }, baseTarget: 'n' },
};

function matches(spec, event, mode) {
    if (event.phase === 'syscall') return false;
    const at = spec.at;
    const wantMode = spec.run.startsWith('recover') || spec.run.startsWith('sweep') ? 'recover'
        : spec.run.startsWith('undo') ? 'undo' : spec.run === 'crash-seize' ? 'apply' : 'apply';
    if ((event.mode ?? mode) !== wantMode) return false;
    return Object.entries(at).every(([key, value]) => event[key] === value);
}

// The 8acb46cb helper has no private names; its windows are its own barriers or (through the AC-2 shim) the instant
// before a by-name syscall.
function baseMatches(spec, event, mode, ctx) {
    const base = spec.base;
    if (!base || event.mode) return false;
    if (base.syscall) {
        if (event.phase !== 'syscall' || event.op !== base.syscall) return false;
        const name = unb64(event.name ?? event.dst ?? '');
        return name === baseName(ctx, base.name);
    }
    if (base.recoverPhase) return mode === 'recover' && event.phase === base.recoverPhase;
    if (base.step === 'reconcile-link') return mode === 'undo' && event.phase === 'verified';
    return event.step === base.step && event.phase === base.phase;
}

function baseName(ctx, which) {
    const op = ctx.operationId;
    return { leaf: 'file', n: 'n', temp: `.ploinky-tmp-${op}-0`, backup: `.ploinky-bak-${op}-0` }[which];
}

function targetPath(ctx, spec, event, form) {
    const dir = ctx.dirRow ? ctx.f.checkout : path.join(ctx.f.checkout, 'sub');
    if (ctx.isBase) return path.join(dir, baseName(ctx, spec.baseTarget ?? (spec.target === 'leaf' ? 'leaf' : 'leaf')));
    if (form === 'LAE' && spec.lae) return path.join(dir, unb64(event[spec.lae]));
    if (spec.target === 'leaf') return path.join(dir, 'file');
    if (spec.target === 'dst') return path.join(dir, unb64(event.dst));
    return path.join(dir, unb64(event.name));
}

async function runCase(t, rowId, spec, form, expected, dirRow) {
    const f = fixture(t);
    const ctx = { f, label: `${rowId}-${form}`, markers: [], robotDirs: [], subs: 0, trace: [], storeBad: [], mode: 'apply',
        operationId: opId(), dirRow, isBase: process.env.WRITER_BASE_HELPER === '1' };
    const robot = makeRobot(ctx);
    const sub = path.join(f.checkout, 'sub');
    let changes;
    if (dirRow) {
        changes = [{ path: 'n/new.js', before: ABSENT, after: file('created') }];
    } else {
        fs.mkdirSync(sub);
        fs.writeFileSync(path.join(sub, 'file'), 'old');
        if (form === 'LD' && spec.run !== 'sweep-temp') {
            ctx.prelink = path.join(f.sibling, 'prelinked');
            fs.linkSync(path.join(sub, 'file'), ctx.prelink);
        }
        changes = [{ path: 'sub/file', before: file('old'), after: file('new') }];
    }
    const watchedDir = dirRow ? f.checkout : sub;
    const sampleStore = () => {
        for (const entry of storeEntries(f, ctx.operationId)) {
            if (entry.dir || !STORE_ALLOWED.test(entry.name)) ctx.storeBad.push(entry);
        }
    };
    // r6 CR4: a substitution counts only once the form returned; a form that throws is recorded and fails the case.
    const substitute = event => {
        const target = targetPath(ctx, spec, event, form);
        try {
            robot[form](target, dirRow && form !== 'CA', expected === 'D');
        } catch (error) {
            ctx.formError = `${error.code ?? ''} ${error.message}`;
            throw error;
        }
        ctx.subs += 1;
    };
    const bounce = () => {
        fs.renameSync(watchedDir === f.checkout ? path.join(f.checkout, 'n') : sub, path.join(f.sibling, 'away'));
        fs.renameSync(path.join(f.sibling, 'away'), watchedDir === f.checkout ? path.join(f.checkout, 'n') : sub);
    };
    const driver = {
        bounced: false,
        async apply(event, control) {
            // Undo rows: force an undo through sticky relocation evidence; crash rows: kill at the named point.
            if ((spec.run === 'undo' || spec.run.startsWith('sweep')) && !this.bounced && event.step === 'publish' && event.phase === 'after') {
                this.bounced = true;
                // sweep-temp: the robot keeps a link to our published entry, to give it back at the old temp name later.
                if (spec.run === 'sweep-temp') fs.linkSync(path.join(sub, 'file'), path.join(f.sibling, 'kept-temp'));
                bounce();
            }
            if (spec.run === 'undo-temp' && !this.bounced && event.step === 'temp' && event.phase === 'after') { this.bounced = true; bounce(); }
            if (spec.run === 'undo-store' && !this.bounced && event.step === 'preserve' && event.phase === 'checked') {
                this.bounced = true;
                fs.unlinkSync(path.join(sub, artifacts(sub).map(p => path.basename(p)).find(name => name.startsWith('.ploinky-bak-'))));
                bounce();
            }
            const kill = { 'recover-backup': ['publish', 'before'], 'recover-leaf': ['capture', 'before'], 'recover-dir': ['publish', 'before'],
                'recover-bytes': ['displace', 'checked'], 'crash-seize': ['displace', 'renamed'] }[spec.run];
            if (kill && !this.killed && event.step === kill[0] && event.phase === kill[1]) {
                this.killed = true;
                if (spec.run === 'recover-bytes') {
                    for (const item of artifacts(sub)) fs.unlinkSync(item);
                }
                control.kill('SIGKILL');
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        },
    };
    const barrier = async (event, control) => {
        if (event.phase === 'undo') ctx.mode = 'undo';
        if (event.phase === 'syscall') ctx.trace.push({ ...event, run: ctx.mode });
        sampleStore();
        if (ctx.subs === 0 && (ctx.isBase ? baseMatches(spec, event, ctx.mode, ctx) : matches(spec, event, ctx.mode))) substitute(event);
        if (ctx.mode !== 'recover') await driver.apply(event, control);
    };
    let judged = await applyDelta({ ...f.base, operationId: ctx.operationId, changes, stepBarrier: barrier });
    const applied = judged;
    if (spec.run === 'sweep') {
        // Settle the path by a verified undo, then a robot gives the original a second name at the old backup name.
        const backup = journal(f, ctx.operationId).find(event => event.event === 'intent' && event.op === 'seize' && event.step === 'displace');
        if (backup) fs.linkSync(path.join(sub, 'file'), path.join(sub, unb64(backup.dst)));
        else if (ctx.isBase) fs.linkSync(path.join(sub, 'file'), path.join(sub, baseName(ctx, 'backup')));
    }
    if (spec.run === 'sweep-temp') {
        // After the verified undo, the robot links our former published entry back at the old temp name.
        const temp = journal(f, ctx.operationId).find(event => event.event === 'intent' && event.op === 'place' && event.step === 'temp');
        const name = temp ? unb64(temp.dst) : baseName(ctx, 'temp');
        fs.linkSync(path.join(f.sibling, 'kept-temp'), path.join(sub, name));
        if (form === 'LD') ctx.prelink = path.join(f.sibling, 'kept-temp');
        else fs.unlinkSync(path.join(f.sibling, 'kept-temp'));
    }
    if (spec.run.startsWith('recover') || spec.run.startsWith('sweep') || spec.run === 'crash-seize') {
        ctx.mode = 'recover';
        judged = await recoverOperation({ ...f.base, operationId: ctx.operationId, stepBarrier: barrier });
    }
    sampleStore();
    const loss = journal(f, ctx.operationId).filter(event => event.event === 'name_contested' && event.lossPossible).map(event => event.id);
    const contestedAny = journal(f, ctx.operationId).some(event => event.event === 'name_contested');
    const later = [];
    if (expected === 'D' || expected === 'Dn') {
        for (let i = 0; i < 2; i++) later.push(await recoverOperation({ ...f.base, operationId: ctx.operationId }));
    }
    const unverified = judged.exit === 4 && (judged.undo === 'unverified' || judged.code === 'recovery_unverified');
    const scan = scanMarkers(f);
    // r6 CR4: a harness or helper failure (barrierError, writer_helper_failed outside a planned kill) is never a pass.
    const harnessFailed = Boolean(ctx.formError) || Boolean(judged.barrierError) || Boolean(applied.barrierError)
        || judged.code === 'writer_helper_failed';
    const verdict = {
        harness: !harnessFailed,
        A0: ctx.subs === 1,
        A1: ctx.markers.every(marker => scan.files.includes(marker.bytes)) && ctx.robotDirs.every(ino => scan.dirs.has(ino)),
        A2: unverified && loss.length > 0 && later.every(item => item.exit === 4 && loss.every(id => item.unacknowledged?.includes(id))),
        A3: traceOk(ctx),
        A4: ctx.storeBad.length === 0,
        A5: !contestedAny && ((judged.exit === 0 && ['applied', 'recovered'].includes(judged.code)) || (judged.exit === 4 && judged.undo === 'verified')),
        K: unverified,
    };
    const required = ['harness', ...{ K: ['A0', 'A1', 'K', 'A3', 'A4'], D: ['A0', 'A2', 'A3', 'A4'], Dn: ['A0', 'A1', 'A2', 'A3', 'A4'],
        V: ['A0', 'A1', 'A5', 'A3', 'A4'] }[expected]];
    if (REPORT) t.diagnostic(`assertions row=${rowId} form=${form} cell=${expected} ${Object.entries(verdict).map(([key, value]) => `${key}=${value ? 'ok' : 'not ok'}`).join(' ')}`);
    const details = JSON.stringify({ verdict, applied, judged, later, storeBad: ctx.storeBad.slice(0, 3), subs: ctx.subs });
    for (const key of required) assert.ok(verdict[key], `${key} failed: ${details}`);
}

// A3: every live unlink/rmdir targets a fresh ret/dir private name whose previous syscall was our rename into it (or
// mkdir of it) in the same directory; no mkdir ever targets the store.
function traceOk(ctx) {
    for (const [position, event] of ctx.trace.entries()) {
        if (event.op === 'mkdir' && event.dir === 'store') return false;
        if (!['unlink', 'rmdir'].includes(event.op) || event.dir === 'store') continue;
        const name = unb64(event.name);
        if (!RET_DIR.test(name)) return false;
        const previous = ctx.trace.slice(0, position).reverse().find(item => [item.name, item.src, item.dst].includes(event.name));
        if (!previous || !((previous.op === 'rename' && previous.dst === event.name) || (previous.op === 'mkdir' && previous.name === event.name))
            || previous.dir !== event.dir) return false;
    }
    return true;
}

for (const [rows, dirRow] of [[FILE_ROWS, false], [DIR_ROWS, true]]) {
    for (const [rowId, spec] of Object.entries(rows)) {
        for (const [form, expected] of Object.entries(spec.cells)) {
            const name = form === 'LAE' ? 'LA-e' : form === 'LA' ? 'LA-r' : form;
            test(`row ${rowId} ${name} (${expected})`, async t => {
                if (linuxOnly(t)) return;
                await runCase(t, rowId, spec, form, expected, dirRow);
            });
        }
    }
}

// --------------------------------------------------------------------------------- rows 24-41 and crash rows

async function replaceFixture(t) {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
    return { f, leaf: path.join(f.checkout, 'sub/file'), sub: path.join(f.checkout, 'sub'), operationId: opId(),
        changes: [{ path: 'sub/file', before: file('old'), after: file('new') }] };
}

function bounceSub(f) {
    fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'away'));
    fs.renameSync(path.join(f.sibling, 'away'), path.join(f.checkout, 'sub'));
}

const lossIds = (f, operationId) => journal(f, operationId).filter(e => e.event === 'name_contested' && e.lossPossible).map(e => e.id);
const rescuedBytes = f => artifacts(f.workspace, RESCUED).map(item => fs.readFileSync(item, 'utf8'));

async function assertSticky(f, operationId, ids) {
    for (let i = 0; i < 2; i++) {
        const again = await recoverOperation({ ...f.base, operationId });
        assert.equal(again.exit, 4, JSON.stringify(again));
        for (const id of ids) assert.ok(again.unacknowledged?.includes(id), `sticky id ${id} not listed: ${JSON.stringify(again)}`);
    }
}

test('row 24 undo RETIRE published leaf, before: an in-place write is given back, never removed (K)', async t => {
    if (linuxOnly(t)) return;
    const { f, leaf, operationId, changes } = await replaceFixture(t);
    let done = false;
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (event.step === 'publish' && event.phase === 'after') bounceSub(f);
        if (!done && event.mode === 'undo' && event.phase === 'before' && event.op === 'seize' && event.role === 'leaf') {
            done = true;
            fs.writeFileSync(leaf, 'robot-24');
        }
    } });
    assert.ok(done);
    assert.deepEqual([result.exit, result.undo], [4, 'unverified'], JSON.stringify(result));
    assert.equal(fs.readFileSync(leaf, 'utf8'), 'robot-24');
    assert.ok(result.preserved.some(item => item.reason === 'content_changed'), JSON.stringify(result.preserved));
});

for (const mode of ['undo', 'recover']) {
    test(`row ${mode === 'undo' ? 25 : '26v'} ${mode} RETIRE published leaf, verified: a write through an open descriptor is rescued (A1, A2)`, async t => {
        if (linuxOnly(t)) return;
        const { f, leaf, operationId, changes } = await replaceFixture(t);
        let fd;
        let wrote = false;
        const writer = async event => {
            if (!wrote && event.mode === mode && event.phase === 'verified' && event.op === 'unlink' && event.role === 'leaf') {
                wrote = true;
                fs.writeSync(fd, 'robot-25-window', 0);
            }
        };
        const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async (event, control) => {
            if (event.step === 'publish' && event.phase === 'after') {
                fd = fs.openSync(leaf, 'r+');
                if (mode === 'undo') bounceSub(f);
                else { control.kill('SIGKILL'); await new Promise(resolve => setTimeout(resolve, 200)); }
            }
            await writer(event);
        } });
        const judged = mode === 'undo' ? result : await recoverOperation({ ...f.base, operationId, stepBarrier: writer });
        fs.closeSync(fd);
        assert.ok(wrote);
        assert.equal(judged.exit, 4, JSON.stringify(judged));
        assert.ok(rescuedBytes(f).some(bytes => bytes.startsWith('robot-25-window')), 'the window write is rescued to an rcv name');
        const ids = lossIds(f, operationId);
        assert.ok(ids.length > 0);
        await assertSticky(f, operationId, ids);
    });
}

test('row 26b recover RETIRE published leaf, before: an in-place write is given back (K)', async t => {
    if (linuxOnly(t)) return;
    const { f, leaf, operationId, changes } = await replaceFixture(t);
    await applyDelta({ ...f.base, operationId, changes, stepBarrier: killAt('publish', 'after') });
    let done = false;
    const judged = await recoverOperation({ ...f.base, operationId, stepBarrier: async event => {
        if (!done && event.phase === 'before' && event.op === 'seize' && event.role === 'leaf') {
            done = true;
            fs.writeFileSync(leaf, 'robot-26');
        }
    } });
    assert.ok(done);
    assert.deepEqual([judged.exit, judged.code], [4, 'recovery_unverified'], JSON.stringify(judged));
    assert.equal(fs.readFileSync(leaf, 'utf8'), 'robot-26');
});

test('row 27 undo RETIRE T, before: an in-place write to T opened by name is kept (K)', async t => {
    if (linuxOnly(t)) return;
    const { f, sub, operationId, changes } = await replaceFixture(t);
    let done = false;
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (event.step === 'temp' && event.phase === 'after') bounceSub(f);
        if (!done && event.mode === 'undo' && event.phase === 'before' && event.op === 'seize' && event.role === 'temp') {
            done = true;
            fs.writeFileSync(path.join(sub, unb64(event.name)), 'robot-27');
        }
    } });
    assert.ok(done);
    assert.deepEqual([result.exit, result.undo], [4, 'unverified'], JSON.stringify(result));
    assert.ok(scanMarkers(f).files.includes('robot-27'));
});

test('row 28 capture RETIRE(B), before: a write through a descriptor opened before displace is kept; undo is unverified', async t => {
    if (linuxOnly(t)) return;
    const { f, leaf, operationId, changes } = await replaceFixture(t);
    const fd = fs.openSync(leaf, 'r+');
    let done = false;
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (!done && event.step === 'capture' && event.phase === 'before' && event.op === 'seize') {
            done = true;
            fs.writeSync(fd, 'robot-28', 0);
        }
    } });
    fs.closeSync(fd);
    assert.ok(done);
    assert.deepEqual([result.exit, result.undo], [4, 'unverified'], JSON.stringify(result));
    assert.ok(scanMarkers(f).files.some(bytes => bytes.startsWith('robot-28')), 'the edited original survives');
    assert.ok(result.preserved.length > 0);
});

test('row 29 publish PLACE, verified: an in-place write to T is never reported applied (A1, A6)', async t => {
    if (linuxOnly(t)) return;
    const { f, sub, leaf, operationId, changes } = await replaceFixture(t);
    let done = false;
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (!done && event.step === 'publish' && event.phase === 'verified' && event.op === 'place') {
            done = true;
            fs.writeFileSync(path.join(sub, unb64(event.name)), 'robot-29');
        }
    } });
    assert.ok(done);
    assert.notEqual(result.code, 'applied', 'A6: the edited temp was published as applied');
    assert.equal(result.exit, 4, JSON.stringify(result));
    assert.equal(fs.readFileSync(leaf, 'utf8'), 'robot-29', 'robot bytes stay at the leaf');
    assert.ok(result.preserved.some(item => unb64(item.name) === 'file'));
});

const OVERLAY_SCRIPT = `set -eu
ws=$1; lower=$2; upper=$3; work=$4; shift 4
mount -t overlay overlay -o lowerdir=$lower,upperdir=$upper,workdir=$work,userxattr "$ws"
exec "$@"`;
const APPLY_SCRIPT = `const { applyDelta } = await import(process.argv[1]);
const [workspace, checkout, operationStore, operationId] = process.argv.slice(2);
const result = await applyDelta({ workspace, checkout, operationStore, operationId, changes: [{ path: 'file', before: { type: 'file', data: 'old', mode: 0o644 }, after: { type: 'file', data: 'new', mode: 0o644 } }] });
console.log(JSON.stringify(result));`;

test('row 30 preflight refuses a checkout on an overlay mount with filesystem_unsupported and creates nothing (A7)', async t => {
    if (linuxOnly(t)) return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'writer-overlay-'));
    t.after(() => removeTree(root));
    const [ws, lower, upper, work] = ['ws', 'lower', 'upper', 'work'].map(name => path.join(root, name));
    for (const dir of [ws, lower, upper, work]) fs.mkdirSync(dir);
    fs.mkdirSync(path.join(lower, 'repo'));
    fs.mkdirSync(path.join(lower, '.ploinky', 'data', 'writer-ops'), { recursive: true });
    fs.writeFileSync(path.join(lower, 'repo', 'file'), 'old');
    const operationId = opId();
    const out = spawnSync('/usr/bin/unshare', ['-Urm', '--propagation', 'private', '/bin/sh', '-c', OVERLAY_SCRIPT, 'overlay', ws, lower, upper, work,
        process.execPath, '--input-type=module', '-e', APPLY_SCRIPT, WRITER, ws, path.join(ws, 'repo'), path.join(ws, '.ploinky', 'data', 'writer-ops'), operationId],
    { encoding: 'utf8' });
    assert.equal(out.status, 0, `overlay prerequisite unavailable: ${out.stderr}`);
    const result = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.deepEqual([result.exit, result.code], [1, 'filesystem_unsupported'], out.stdout);
    assert.deepEqual(fs.readdirSync(path.join(upper)).filter(name => name !== '.ploinky'), [], 'nothing created in the checkout');
    assert.equal(fs.existsSync(path.join(upper, '.ploinky', 'data', 'writer-ops', operationId)), false, 'nothing created in the store');
    assert.equal(fs.readFileSync(path.join(lower, 'repo', 'file'), 'utf8'), 'old');
});

test('row 31 a checkout on the virtiofs share applies with prepared.fs.class virtiofs-guest-only (guest-only evidence)', async t => {
    if (linuxOnly(t)) return;
    assert.ok(fs.existsSync('/share-rw'), 'the Linux runner mounts a writable virtiofs share at /share-rw');
    const f = fixture(t, '/share-rw');
    fs.writeFileSync(path.join(f.checkout, 'file'), 'old');
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('old'), after: file('new') }] });
    assert.deepEqual([result.exit, result.code], [0, 'applied'], JSON.stringify(result));
    const prepared = journal(f, operationId).find(event => event.event === 'prepared');
    assert.equal(prepared.fs.class, 'virtiofs-guest-only');
    assert.equal(prepared.fs.fsName, 'virtiofs');
});

for (const [row, step, phase, extra] of [['32', 'capture', 'renamed', null], ['33', 'undo', 'renamed', 'leaf']]) {
    test(`row ${row} recover after a crash in ${step === 'undo' ? 'undo RETIRE(leaf)' : 'capture RETIRE'} at renamed restores the original inode`, async t => {
        if (linuxOnly(t)) return;
        const { f, leaf, operationId, changes } = await replaceFixture(t);
        const ino = fs.statSync(leaf).ino;
        let killed = false;
        const crashed = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async (event, control) => {
            if (row === '33' && event.step === 'publish' && event.phase === 'after') bounceSub(f);
            const hit = row === '32' ? event.step === 'capture' && event.phase === 'renamed'
                : event.mode === 'undo' && event.phase === 'renamed' && event.role === extra;
            if (!killed && hit) {
                killed = true;
                control.kill('SIGKILL');
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        } });
        assert.deepEqual([crashed.exit, crashed.signal, killed], [4, 'SIGKILL', true], JSON.stringify(crashed));
        const recovered = await recoverOperation({ ...f.base, operationId });
        assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
        assert.equal(fs.readFileSync(leaf, 'utf8'), 'old');
        assert.equal(fs.statSync(leaf).ino, ino, 'the original inode, not a copy');
        assert.deepEqual(artifacts(f.workspace), []);
        assert.deepEqual(storeNames(f, operationId), STORE_FILES);
    });
}

for (const variant of ['i', 'ii']) {
    test(`row 34(${variant}) recover after a crash between mkdirat and its created record`, async t => {
        if (linuxOnly(t)) return;
        const f = fixture(t);
        const operationId = opId();
        let D;
        const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'n/new.js', before: ABSENT, after: file('x') }],
            stepBarrier: async (event, control) => {
                if (event.step === 'mkdir' && event.phase === 'renamed' && !D) {
                    D = unb64(event.name);
                    control.kill('SIGKILL');
                    await new Promise(resolve => setTimeout(resolve, 200));
                }
            } });
        assert.equal(crashed.signal, 'SIGKILL');
        if (variant === 'ii') fs.writeFileSync(path.join(f.checkout, D, 'robot'), 'robot-34');
        const recovered = await recoverOperation({ ...f.base, operationId });
        if (variant === 'i') {
            assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
            assert.deepEqual(recovered.residual.filter(item => item.kind === 'emptyDir').map(item => unb64(item.name)), [D]);
            assert.ok(fs.existsSync(path.join(f.checkout, D)), 'the writer never removes an unrecorded directory');
        } else {
            assert.deepEqual([recovered.exit, recovered.code], [4, 'recovery_unverified'], JSON.stringify(recovered));
            assert.ok(recovered.preserved.length > 0);
            assert.equal(fs.readFileSync(path.join(f.checkout, D, 'robot'), 'utf8'), 'robot-34');
        }
    });
}

test('row 36 capture RETIRE, verified: RENAME_WHITEOUT of R to the sibling is a departure, reported lossPossible (Dn)', async t => {
    if (linuxOnly(t)) return;
    const { f, sub, operationId, changes } = await replaceFixture(t);
    let moved;
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (!moved && event.step === 'capture' && event.phase === 'verified' && event.op === 'unlink') {
            moved = path.join(f.sibling, 'whiteout-moved');
            rename2(path.join(sub, unb64(event.name)), moved, 4);
        }
    } });
    assert.ok(moved, 'P8: RENAME_WHITEOUT is permitted here; the probe recorded it as allowed');
    assert.equal(fs.readFileSync(moved, 'utf8'), 'old', 'the moved entry is intact');
    assert.deepEqual([result.exit, result.undo], [4, 'unverified'], JSON.stringify(result));
    const ids = lossIds(f, operationId);
    assert.ok(ids.length > 0, 'the departure-only whiteout is reported lossPossible');
    await assertSticky(f, operationId, ids);
});

const BIND_ROBOT = `import ctypes, os, sys
L = ctypes.CDLL(None, use_errno=True)
L.mount.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_ulong, ctypes.c_char_p]
if L.mount(sys.argv[1].encode(), sys.argv[2].encode(), None, 0x1000, None):
    print('error', os.strerror(ctypes.get_errno()), flush=True); sys.exit(1)
print('ready', flush=True)
sys.stdin.read()`;

test('row 37 capture RETIRE, verified: a robot bind mount over R in its own namespace is detached, its source intact (V)', async t => {
    if (linuxOnly(t)) return;
    const { f, leaf, operationId, changes } = await replaceFixture(t);
    const source = path.join(f.sibling, 'robot-source');
    fs.writeFileSync(source, 'robot-37');
    let child;
    t.after(() => child?.kill('SIGKILL'));
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (!child && event.step === 'capture' && event.phase === 'verified' && event.op === 'unlink') {
            child = spawn('/usr/bin/unshare', ['-Urm', '--propagation', 'private', '/usr/bin/python3', '-I', '-S', '-c', BIND_ROBOT, source,
                path.join(f.checkout, 'sub', unb64(event.name))], { stdio: ['pipe', 'pipe', 'pipe'] });
            const line = await new Promise(resolve => readline.createInterface({ input: child.stdout }).once('line', resolve));
            assert.equal(line, 'ready');
        }
    } });
    child.stdin.end();
    assert.deepEqual([result.exit, result.code], [0, 'applied'], JSON.stringify(result));
    assert.equal(fs.readFileSync(source, 'utf8'), 'robot-37');
    assert.equal(fs.readFileSync(leaf, 'utf8'), 'new');
    assert.ok(!journal(f, operationId).some(event => event.event === 'name_contested'));
});

async function row6Loss(t) {
    const { f, sub, operationId, changes } = await replaceFixture(t);
    let done = false;
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (done || event.step !== 'capture' || event.phase !== 'verified' || event.op !== 'unlink') return;
        done = true;
        fs.writeFileSync(path.join(f.sibling, 'robot'), 'robot-38');
        fs.renameSync(path.join(f.sibling, 'robot'), path.join(sub, unb64(event.name)));
    } });
    assert.deepEqual([result.exit, result.undo], [4, 'unverified'], JSON.stringify(result));
    return { f, operationId, ids: lossIds(f, operationId) };
}

test('row 38 Q1: a possible loss is sticky across recoveries until acknowledged by id', async t => {
    if (linuxOnly(t)) return;
    const { f, operationId, ids } = await row6Loss(t);
    assert.equal(ids.length, 1);
    await assertSticky(f, operationId, ids);
    const unknown = await recoverOperation({ ...f.base, operationId, acknowledge: ['L999'] });
    assert.deepEqual([unknown.exit, unknown.code], [4, 'acknowledge_refused'], JSON.stringify(unknown));
    assert.ok(!journal(f, operationId).some(event => event.event === 'loss_acknowledged'), 'no acknowledgement journaled');
    const acknowledged = await recoverOperation({ ...f.base, operationId, acknowledge: ids });
    assert.deepEqual([acknowledged.exit, acknowledged.code], [0, 'recovered'], JSON.stringify(acknowledged));
    assert.deepEqual(journal(f, operationId).find(event => event.event === 'loss_acknowledged').ids, ids);
    assert.deepEqual((await recoverOperation({ ...f.base, operationId })).code, 'settled');
});

test('row 38(iii) Q1: acknowledging one of two ids keeps exit 4 listing the other', async t => {
    if (linuxOnly(t)) return;
    const { f, sub, operationId, changes } = await replaceFixture(t);
    fs.writeFileSync(path.join(sub, 'two'), 'old2');
    const both = [...changes, { path: 'sub/two', before: file('old2'), after: file('new2') }];
    const swap = (event, tag) => {
        fs.writeFileSync(path.join(f.sibling, tag), tag);
        fs.renameSync(path.join(f.sibling, tag), path.join(sub, unb64(event.name)));
    };
    let first = false;
    let second = false;
    const result = await applyDelta({ ...f.base, operationId, changes: both, stepBarrier: async event => {
        if (!first && event.step === 'capture' && event.phase === 'verified' && event.op === 'unlink') { first = true; swap(event, 'robot-a'); }
        if (!second && event.mode === 'undo' && event.phase === 'verified' && event.op === 'unlink' && event.role === 'leaf') { second = true; swap(event, 'robot-b'); }
    } });
    assert.ok(first && second);
    assert.equal(result.exit, 4);
    const ids = lossIds(f, operationId);
    assert.equal(ids.length, 2, JSON.stringify(result));
    const partial = await recoverOperation({ ...f.base, operationId, acknowledge: [ids[0]] });
    assert.equal(partial.exit, 4, JSON.stringify(partial));
    assert.deepEqual(partial.unacknowledged, [ids[1]]);
    const rest = await recoverOperation({ ...f.base, operationId, acknowledge: [ids[1]] });
    assert.deepEqual([rest.exit, rest.code], [0, 'recovered'], JSON.stringify(rest));
});

test('row 39 overflow: events lost while R is in its window make R lossPossible, sticky in the next recovery', async t => {
    if (linuxOnly(t)) return;
    const { f, sub, operationId, changes } = await replaceFixture(t);
    const limit = Number(fs.readFileSync('/proc/sys/fs/inotify/max_queued_events', 'utf8').trim());
    let flooded = false;
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (!flooded && event.step === 'capture' && event.phase === 'verified' && event.op === 'unlink') {
            flooded = true;
            const flood = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', `import os, sys
d = sys.argv[1]
for i in range(int(sys.argv[2])):
    p = os.path.join(d, 'flood-%d' % i); os.close(os.open(p, os.O_CREAT | os.O_WRONLY, 0o600)); os.unlink(p)`, sub, String(limit * 2)]);
            assert.equal(flood.status, 0);
        }
    } });
    assert.ok(flooded);
    assert.deepEqual([result.exit, result.undo], [4, 'unverified'], JSON.stringify(result).slice(0, 2000));
    const events = journal(f, operationId);
    assert.equal(events.find(event => event.event === 'prepared').queueLimit, limit, 'AC-10: queueLimit matches the run');
    assert.ok(events.some(event => event.event === 'events_lost'));
    const ids = events.filter(event => event.event === 'name_contested' && event.reason === 'events_lost' && event.lossPossible).map(event => event.id);
    assert.ok(ids.length > 0, 'the removed R is reported events_lost, lossPossible');
    await assertSticky(f, operationId, ids);
});

test('row 40 undo RETIRE published leaf, verified: LA-e then a write through Y is rescued and reported lossPossible', async t => {
    if (linuxOnly(t)) return;
    const { f, sub, operationId, changes } = await replaceFixture(t);
    let done = false;
    const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
        if (event.step === 'publish' && event.phase === 'after') bounceSub(f);
        if (!done && event.mode === 'undo' && event.phase === 'verified' && event.op === 'unlink' && event.role === 'leaf') {
            done = true;
            fs.linkSync(path.join(sub, unb64(event.name)), path.join(f.sibling, 'Y'));
            fs.writeFileSync(path.join(f.sibling, 'Y'), 'robot-40-through-Y');
        }
    } });
    assert.ok(done);
    assert.equal(result.exit, 4);
    assert.ok(rescuedBytes(f).includes('robot-40-through-Y'));
    assert.ok(lossIds(f, operationId).length > 0);
});

for (const mode of ['apply', 'undo', 'recover']) {
    test(`row 41 ${mode}: a write after the last RETIRE and before the final re-read is rescued before any terminal record`, async t => {
        if (linuxOnly(t)) return;
        const { f, leaf, operationId, changes } = await replaceFixture(t);
        let fd;
        let wrote = false;
        const atFinal = async event => {
            if (!wrote && event.phase === 'final' && event.mode === mode) {
                wrote = true;
                fs.writeSync(fd, 'robot-41-late', 0);
            }
        };
        const result = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async (event, control) => {
            if (mode === 'apply' && !fd && event.step === 'displace' && event.phase === 'before') fd = fs.openSync(leaf, 'r+');
            if (mode !== 'apply' && !fd && event.step === 'publish' && event.phase === 'after') {
                fd = fs.openSync(leaf, 'r+');
                if (mode === 'undo') bounceSub(f);
                else { control.kill('SIGKILL'); await new Promise(resolve => setTimeout(resolve, 200)); }
            }
            await atFinal(event);
        } });
        const judged = mode === 'recover' ? await recoverOperation({ ...f.base, operationId, stepBarrier: atFinal }) : result;
        fs.closeSync(fd);
        assert.ok(wrote);
        assert.equal(judged.exit, 4, JSON.stringify(judged));
        assert.notEqual(judged.code, 'applied');
        assert.ok(rescuedBytes(f).some(bytes => bytes.startsWith('robot-41-late')), 'rescued to an rcv name');
        const events = journal(f, operationId);
        const rescued = events.findIndex(event => event.event === 'content_rescued');
        const terminal = events.findIndex((event, index) => index > rescued && /^(complete|undo_|recovery_)/u.test(event.event));
        assert.ok(rescued >= 0 && terminal > rescued, 'the rescue precedes the terminal record');
        await assertSticky(f, operationId, lossIds(f, operationId));
    });
}

// Crash rows (§5 as amended): killed at each phase, then explicit recovery.
const CRASHES = [
    ['displace before', e => e.step === 'displace' && e.phase === 'before'],
    ['displace renamed', e => e.step === 'displace' && e.phase === 'renamed'],
    ['displace verified', e => e.step === 'displace' && e.phase === 'verified'],
    ['preserve (link) after', e => e.step === 'preserve' && e.phase === 'after'],
    ['publish before', e => e.step === 'publish' && e.phase === 'before'],
    ['publish after', e => e.step === 'publish' && e.phase === 'after'],
    ['capture renamed', e => e.step === 'capture' && e.phase === 'renamed'],
    ['capture verified (J2 written, before the unlink)', e => e.step === 'capture' && e.phase === 'verified' && e.op === 'unlink'],
    ['capture unlink window (after unlinkat, before its outcome)', e => e.step === 'capture' && e.phase === 'unlinked', 'window'],
    ['preserve linkat, before the preserve record', e => e.step === 'preserve' && e.phase === 'linked'],
    ['publish rename, before its outcome', e => e.step === 'publish' && e.phase === 'renamed'],
    ['temp staged', e => e.step === 'temp' && e.phase === 'staged'],
    ['mkdir after placement', e => e.step === 'mkdir' && e.phase === 'after', 'mkdir'],
];

for (const [label, hit, special] of CRASHES) {
    test(`crash row: killed at ${label}, then explicit recovery`, async t => {
        if (linuxOnly(t)) return;
        const f = fixture(t);
        const operationId = opId();
        fs.mkdirSync(path.join(f.checkout, 'sub'));
        fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
        const ino = fs.statSync(path.join(f.checkout, 'sub/file')).ino;
        const changes = special === 'mkdir' ? [{ path: 'n/new.js', before: ABSENT, after: file('x') }]
            : [{ path: 'sub/file', before: file('old'), after: file('new') }];
        let killed = false;
        const crashed = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async (event, control) => {
            if (!killed && hit(event)) {
                killed = true;
                control.kill('SIGKILL');
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        } });
        assert.deepEqual([crashed.exit, crashed.signal, killed], [4, 'SIGKILL', true], JSON.stringify(crashed));
        const recovered = await recoverOperation({ ...f.base, operationId });
        if (special === 'window') {
            assert.deepEqual([recovered.exit, recovered.code], [4, 'recovery_unverified'], JSON.stringify(recovered));
            assert.ok(recovered.unattributed.length === 1, JSON.stringify(recovered));
            await assertSticky(f, operationId, recovered.unattributed.map(item => item.id));
            return;
        }
        assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
        assert.equal(fs.readFileSync(path.join(f.checkout, 'sub/file'), 'utf8'), 'old');
        assert.equal(fs.statSync(path.join(f.checkout, 'sub/file')).ino, ino);
        assert.equal(fs.existsSync(path.join(f.checkout, 'n')), false);
        assert.deepEqual(artifacts(f.workspace), []);
        assert.deepEqual(storeNames(f, operationId), STORE_FILES);
    });
}

// Row 26, restored-copy variant: recovery holds a restored copy at the leaf while B (the original) is back.
async function restoredCopyState(t) {
    const { f, leaf, sub, operationId, changes } = await replaceFixture(t);
    let backup;
    await applyDelta({ ...f.base, operationId, changes, stepBarrier: async (event, control) => {
        if (event.step === 'displace' && event.phase === 'checked') {
            backup = artifacts(sub)[0];
            control.kill('SIGKILL');
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    } });
    const aside = path.join(f.sibling, 'original-aside');
    fs.renameSync(backup, aside);
    // Recovery 1 rebuilds the original from bytes and is killed once that copy has the leaf name.
    const first = await recoverOperation({ ...f.base, operationId, stepBarrier: killAt('recover', 'renamed', event => event.op === 'place' && event.role === 'staged') });
    assert.equal(first.signal, 'SIGKILL', JSON.stringify(first));
    assert.equal(fs.readFileSync(leaf, 'utf8'), 'old');
    fs.renameSync(aside, backup);
    return { f, leaf, operationId };
}

test('row 26r recover RETIRE restored copy, before: an in-place write is given back (K)', async t => {
    if (linuxOnly(t)) return;
    const { f, leaf, operationId } = await restoredCopyState(t);
    let done = false;
    const judged = await recoverOperation({ ...f.base, operationId, stepBarrier: async event => {
        if (!done && event.phase === 'before' && event.op === 'seize' && event.role === 'restored') {
            done = true;
            fs.writeFileSync(leaf, 'robot-26r');
        }
    } });
    assert.ok(done, 'recovery retired the restored copy');
    assert.deepEqual([judged.exit, judged.code], [4, 'recovery_unverified'], JSON.stringify(judged));
    assert.equal(fs.readFileSync(leaf, 'utf8'), 'robot-26r');
});

test('row 26r recover RETIRE restored copy, verified: a write through an open descriptor is rescued (A1, A2)', async t => {
    if (linuxOnly(t)) return;
    const { f, leaf, operationId } = await restoredCopyState(t);
    const fd = fs.openSync(leaf, 'r+');
    let done = false;
    const judged = await recoverOperation({ ...f.base, operationId, stepBarrier: async event => {
        if (!done && event.phase === 'verified' && event.op === 'unlink' && event.role === 'restored') {
            done = true;
            fs.writeSync(fd, 'robot-26r-window', 0);
        }
    } });
    fs.closeSync(fd);
    assert.ok(done);
    assert.equal(judged.exit, 4, JSON.stringify(judged));
    assert.ok(rescuedBytes(f).some(bytes => bytes.startsWith('robot-26r-window')));
    await assertSticky(f, operationId, lossIds(f, operationId));
});

test('crash row: killed in GIVE_BACK after its rename, before its outcome; recovery keeps the robot entry (K)', async t => {
    if (linuxOnly(t)) return;
    const { f, leaf, sub, operationId, changes } = await replaceFixture(t);
    let swapped = false;
    let killed = false;
    const crashed = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async (event, control) => {
        if (!swapped && event.step === 'displace' && event.phase === 'renamed') {
            swapped = true;
            fs.writeFileSync(path.join(f.sibling, 'robot'), 'robot-giveback');
            fs.renameSync(path.join(f.sibling, 'robot'), path.join(sub, unb64(event.name)));
        }
        if (!killed && event.op === 'give_back' && event.phase === 'renamed') {
            killed = true;
            control.kill('SIGKILL');
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    } });
    assert.deepEqual([crashed.signal, killed], ['SIGKILL', true], JSON.stringify(crashed));
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [4, 'recovery_unverified'], JSON.stringify(recovered));
    assert.equal(fs.readFileSync(leaf, 'utf8'), 'robot-giveback', 'the robot entry given back stays at the leaf');
});

test('crash row: killed in RESCUE after creating the rcv name; the unlink is unattributed and the rcv name kept', async t => {
    if (linuxOnly(t)) return;
    const { f, leaf, operationId, changes } = await replaceFixture(t);
    let fd;
    let wrote = false;
    let killed = false;
    let rcv;
    const crashed = await applyDelta({ ...f.base, operationId, changes, stepBarrier: async (event, control) => {
        if (event.step === 'publish' && event.phase === 'after' && !fd) {
            fd = fs.openSync(leaf, 'r+');
            bounceSub(f);
        }
        if (!wrote && event.mode === 'undo' && event.phase === 'verified' && event.op === 'unlink' && event.role === 'leaf') {
            wrote = true;
            fs.writeSync(fd, 'robot-rescue-crash', 0);
        }
        if (!killed && event.op === 'rescue' && event.phase === 'created') {
            killed = true;
            rcv = unb64(event.name);
            control.kill('SIGKILL');
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    } });
    fs.closeSync(fd);
    assert.deepEqual([crashed.signal, killed], ['SIGKILL', true], JSON.stringify(crashed));
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [4, 'recovery_unverified'], JSON.stringify(recovered));
    assert.equal(recovered.unattributed.length, 1, JSON.stringify(recovered));
    assert.ok(fs.existsSync(path.join(f.checkout, 'sub', rcv)), 'the rcv name is never removed');
    await assertSticky(f, operationId, recovered.unattributed.map(item => item.id));
});

// ------------------------------------------------------------------------------------------------ AC-6 F3, F4

test('AC-6 F4: a torn tail, then a torn repair write, never reads as invalid_recovery_journal; recovery then completes', async t => {
    if (linuxOnly(t)) return;
    const f = fixture(t);
    fs.writeFileSync(path.join(f.checkout, 'file'), 'old');
    const operationId = opId();
    const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('old'), after: file('new') }],
        stepBarrier: killAt('publish', 'after') });
    assert.equal(crashed.exit, 4);
    const journalPath = path.join(f.operationStore, operationId, 'journal.jsonl');
    fs.appendFileSync(journalPath, '{"event":"outco');
    const first = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([first.exit, first.code], [4, 'recovery_unverified'], JSON.stringify(first));
    const lines = fs.readFileSync(journalPath, 'utf8').split('\n');
    const fragment = lines.indexOf('{"event":"outco');
    assert.ok(fragment > 0 && JSON.parse(lines[fragment + 1]).event === 'journal_torn', lines.slice(-4).join('\n'));
    // A torn combined repair write: only part of "\n" + record landed (the next record also torn).
    fs.appendFileSync(journalPath, '{"event":"recovery_att');
    const second = await recoverOperation({ ...f.base, operationId });
    assert.equal(second.exit, 4);
    assert.notEqual(second.unresolved?.[0]?.reason, 'invalid_recovery_journal', JSON.stringify(second));
    fs.appendFileSync(journalPath, 'NOT-JSON\n');
    const third = await recoverOperation({ ...f.base, operationId });
    assert.notEqual(third.unresolved?.[0]?.reason, 'invalid_recovery_journal', JSON.stringify(third));
    const fourth = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([fourth.exit, fourth.code], [0, 'recovered'], JSON.stringify(fourth));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'old');
    // Corruption that is not a terminated tear stays invalid.
    const lines2 = fs.readFileSync(journalPath, 'utf8').split('\n');
    lines2.splice(2, 0, 'GARBAGE');
    fs.writeFileSync(journalPath, lines2.join('\n'));
    const corrupt = await recoverOperation({ ...f.base, operationId });
    assert.equal(corrupt.exit, 4);
    assert.equal(corrupt.unresolved?.[0]?.reason, 'invalid_recovery_journal', JSON.stringify(corrupt));
});
