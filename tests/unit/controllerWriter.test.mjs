import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyDelta, recoverOperation } from '../../cli/utils/editableRepos/writer.mjs';

// Linux runs the real helper; on any other platform every entry point must
// refuse with writer_requires_linux and leave the tree untouched.
const LINUX = process.platform === 'linux';
const ABSENT = { type: 'absent' };
const file = (data, mode = 0o644, actualMode) => ({ type: 'file', data, mode, ...(actualMode ? { actualMode } : {}) });
const opId = () => crypto.randomBytes(16).toString('hex');
const ARTIFACT = /^\.ploinky-(?:tmp|bak|tra|rst)-/u;

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-writer-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'ws');
    const checkout = path.join(workspace, 'repo');
    const sibling = path.join(workspace, 'sibling');
    const operationStore = path.join(workspace, '.ploinky', 'data', 'writer-ops');
    for (const dir of [checkout, sibling, operationStore]) fs.mkdirSync(dir, { recursive: true });
    const reservation = path.join(workspace, '.ploinky', 'data', 'mutation-reservation.json');
    fs.writeFileSync(reservation, JSON.stringify({ id: 'fixture-reservation', kind: 'agent-update' }));
    const base = { workspace, checkout, operationStore };
    return { root, workspace, checkout, sibling, operationStore, reservation, base };
}

function artifacts(dir) {
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ARTIFACT.test(entry.name)) found.push(path.join(dir, entry.name));
        if (entry.isDirectory() && !entry.isSymbolicLink()) found.push(...artifacts(path.join(dir, entry.name)));
    }
    return found;
}

function journal(f, operationId) {
    return fs.readFileSync(path.join(f.operationStore, operationId, 'journal.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line));
}

const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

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
    const refused = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: '../escape', before: ABSENT, after: file('x') }] });
    assert.deepEqual([refused.exit, refused.code], [1, 'invalid_writer_request']);
    assert.deepEqual(fs.readdirSync(f.workspace).sort(), ['.ploinky', 'repo', 'sibling']);
});

test('multi-path delta: replace, create under new directories, delete, file to symlink, exec bit, hard-link break', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
    const c = f.checkout;
    fs.writeFileSync(path.join(c, 'a.txt'), 'old');
    fs.linkSync(path.join(c, 'a.txt'), path.join(f.sibling, 'link-to-a'));
    fs.writeFileSync(path.join(c, 'del.txt'), 'gone');
    fs.writeFileSync(path.join(c, 'ln'), 'was a file');
    fs.writeFileSync(path.join(c, 'bin.sh'), '#!/bin/sh\n');
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [
        { path: 'a.txt', before: file('old'), after: file('new') },
        { path: 'x/y/new.js', before: ABSENT, after: file('export default 1;\n') },
        { path: 'del.txt', before: file('gone'), after: ABSENT },
        { path: 'ln', before: file('was a file'), after: { type: 'symlink', target: 'a.txt' } },
        { path: 'bin.sh', before: file('#!/bin/sh\n'), after: file('#!/bin/sh\n', 0o755) },
    ] });
    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.equal(result.code, 'applied');
    assert.ok(['openat2', 'nofollow'].includes(result.walk));
    t.diagnostic(`component walk: ${result.walk}`);
    assert.deepEqual(result.deleted, ['del.txt']);
    assert.deepEqual(result.inodes.map(item => item.path), ['a.txt', 'x/y/new.js', 'ln', 'bin.sh']);
    for (const item of result.inodes) assert.equal(item.ino, fs.lstatSync(path.join(c, item.path)).ino);
    assert.equal(fs.readFileSync(path.join(c, 'a.txt'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(f.sibling, 'link-to-a'), 'utf8'), 'old', 'hard link outside must keep its bytes');
    assert.equal(fs.readFileSync(path.join(c, 'x/y/new.js'), 'utf8'), 'export default 1;\n');
    assert.equal(fs.existsSync(path.join(c, 'del.txt')), false);
    assert.equal(fs.readlinkSync(path.join(c, 'ln')), 'a.txt');
    assert.equal(fs.statSync(path.join(c, 'bin.sh')).mode & 0o777, 0o755);
    assert.deepEqual(artifacts(f.workspace), []);
    const events = journal(f, operationId);
    assert.equal(events.at(-1).event, 'complete');
    const before = JSON.parse(fs.readFileSync(path.join(f.operationStore, operationId, 'before.json')));
    assert.equal(Buffer.from(before[0].data, 'base64').toString(), 'old');
    assert.deepEqual(fs.readdirSync(path.join(f.operationStore, operationId)).filter(name => /^(?:orig|q)-/u.test(name)), []);
});

test('a stale precondition is refused with nothing created, and the same operation id then applies', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
    fs.writeFileSync(path.join(f.checkout, 'file'), 'actual');
    const operationId = opId();
    const stale = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('expected'), after: file('new') }] });
    assert.deepEqual([stale.exit, stale.code], [1, 'content_changed']);
    assert.equal(fs.existsSync(path.join(f.operationStore, operationId)), false);
    const dry = await applyDelta({ ...f.base, operationId, dryRun: true, changes: [{ path: 'file', before: file('actual'), after: file('new') }] });
    assert.deepEqual([dry.exit, dry.code], [0, 'dry_run_ok']);
    assert.equal(fs.existsSync(path.join(f.operationStore, operationId)), false);
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'actual');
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

test('traversal through a symlinked directory and a foreign temporary name are refused before any effect', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
    fs.symlinkSync('../sibling', path.join(f.checkout, 'link'));
    const linked = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: 'link/f', before: ABSENT, after: file('x') }] });
    assert.deepEqual([linked.exit, linked.code], [1, 'symlink_in_path']);
    assert.deepEqual(fs.readdirSync(f.sibling), []);
    fs.writeFileSync(path.join(f.checkout, 'file'), 'old');
    const operationId = opId();
    const foreign = path.join(f.checkout, `.ploinky-tmp-${operationId}-0`);
    fs.writeFileSync(foreign, 'foreign');
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('old'), after: file('new') }] });
    assert.deepEqual([result.exit, result.code], [1, 'operation_name_in_use']);
    assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'old');
});

function moveAt(stepName, phase, action) {
    let done = false;
    return async event => {
        if (!done && event.step === stepName && event.phase === phase) {
            done = true;
            await action(event);
        }
    };
}

test('a parent moved away and back between two checks is still detected and undone (latch control)', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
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

test('a final entry moved away just before displace is reported as relocation, not as an I/O error', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
    const result = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: moveAt('displace', 'before', () => fs.renameSync(path.join(f.checkout, 'sub/file'), path.join(f.sibling, 'away'))) });
    assert.deepEqual([result.exit, result.code, result.undo, result.step, result.errno], [4, 'relocated_during_write', 'verified', 'displace', 2],
        JSON.stringify(result));
    assert.ok(result.evidence.some(item => item.event === 'moved_from'), JSON.stringify(result.evidence));
    assert.equal(fs.readFileSync(path.join(f.sibling, 'away'), 'utf8'), 'old', 'the moved original is untouched');
    assert.deepEqual(artifacts(f.workspace), []);
});

test('an away-and-back move during capture restores the original from the private store', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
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
    assert.equal(fs.existsSync(path.join(f.operationStore, operationId, 'orig-0')), false);
    assert.deepEqual(artifacts(f.workspace), []);
});

test('a move during undo is followed through the pinned descriptor and still verifies', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'old');
    const ino = fs.statSync(path.join(f.checkout, 'sub/file')).ino;
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: async event => {
            if (event.step === 'publish' && event.phase === 'after') {
                fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
                fs.renameSync(path.join(f.sibling, 'sub'), path.join(f.checkout, 'sub'));
            }
            if (event.phase === 'undo') fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
        } });
    assert.deepEqual([result.exit, result.code, result.undo], [4, 'relocated_during_write', 'verified'], JSON.stringify(result));
    assert.equal(fs.readFileSync(path.join(f.sibling, 'sub/file'), 'utf8'), 'old');
    assert.equal(fs.statSync(path.join(f.sibling, 'sub/file')).ino, ino);
    assert.deepEqual(artifacts(f.workspace), []);
    assert.deepEqual((await recoverOperation({ ...f.base, operationId })).code, 'recovered');
});

test('a parent left in a sibling checkout is undone through the pinned descriptor', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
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
    if (!LINUX) return refusesOffLinux(f);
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

test('delete after move: incomplete outcome retains originals, journal and reservation; explicit recovery then completes', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
    fs.mkdirSync(path.join(f.checkout, '.git'));
    fs.writeFileSync(path.join(f.checkout, '.git/HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    fs.writeFileSync(path.join(f.checkout, 'sub/file'), 'original');
    fs.chmodSync(path.join(f.checkout, 'sub/file'), 0o751);
    const reservationHash = sha(f.reservation);
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('original', 0o755, 0o751), after: file('new') }],
        stepBarrier: moveAt('displace', 'checked', () => {
            fs.renameSync(path.join(f.checkout, 'sub'), path.join(f.sibling, 'sub'));
            fs.rmSync(path.join(f.sibling, 'sub'), { recursive: true });
        }) });
    assert.deepEqual([result.exit, result.code, result.undo, result.step, result.errno, result.path],
        [4, 'relocated_during_write', 'incomplete', 'publish', 2, 'sub/file'], JSON.stringify(result));
    assert.deepEqual(result.unresolved.map(item => [item.path, item.reason, item.errno]), [['sub/file', 'parent_removed', 2]]);
    const events = journal(f, operationId);
    const required = events.find(event => event.event === 'recovery_required');
    assert.deepEqual([required.code, required.step, required.errno, Buffer.from(required.path, 'base64').toString()],
        ['relocated_during_write', 'publish', 2, 'sub/file']);
    assert.equal(events.at(-1).event, 'undo_incomplete');
    const before = JSON.parse(fs.readFileSync(path.join(f.operationStore, operationId, 'before.json')));
    assert.equal(Buffer.from(before[0].data, 'base64').toString(), 'original');
    assert.equal(sha(f.reservation), reservationHash);
    fs.rmSync(path.join(f.checkout, '.git'), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
        const again = await recoverOperation({ ...f.base, operationId });
        assert.deepEqual([again.exit, again.code, again.undo, again.step, again.errno], [4, 'recovery_incomplete', 'incomplete', 'fresh_walk', 2],
            JSON.stringify(again));
        assert.equal(journal(f, operationId).at(-1).event, 'recovery_incomplete');
        assert.equal(sha(f.reservation), reservationHash);
    }
    // The fixture makes the removed directory available again before the explicit recovery succeeds.
    fs.mkdirSync(path.join(f.checkout, 'sub'));
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
    const restored = path.join(f.checkout, 'sub/file');
    assert.equal(fs.readFileSync(restored, 'utf8'), 'original');
    assert.equal(fs.statSync(restored).mode & 0o777, 0o751);
    assert.deepEqual(artifacts(f.workspace), []);
    assert.equal(sha(f.reservation), reservationHash, 'the writer never releases the reservation');
    const settled = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([settled.exit, settled.code], [0, 'settled']);
    assert.equal(fs.readFileSync(restored, 'utf8'), 'original');
});

test('a helper killed after publish leaves a journal that explicit recovery reconciles', async t => {
    const f = fixture(t);
    if (!LINUX) return refusesOffLinux(f);
    fs.writeFileSync(path.join(f.checkout, 'file'), 'old');
    const operationId = opId();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'file', before: file('old'), after: file('new') }],
        stepBarrier: async (event, control) => {
            if (event.step === 'publish' && event.phase === 'after') {
                control.kill('SIGKILL');
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        } });
    assert.deepEqual([result.exit, result.code, result.signal], [4, 'writer_helper_failed', 'SIGKILL'], JSON.stringify(result));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'new');
    assert.equal(artifacts(f.checkout).length, 1, 'the displaced original is still under its backup name');
    const recovered = await recoverOperation({ ...f.base, operationId });
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
    assert.equal(fs.readFileSync(path.join(f.checkout, 'file'), 'utf8'), 'old');
    assert.deepEqual(artifacts(f.workspace), []);
});
