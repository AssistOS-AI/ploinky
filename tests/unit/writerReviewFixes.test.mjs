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

// Reproductions from the review and adversarial verification of 40bf7b45 (writer protocol note, amendments r6):
// V1, V2, V3, the four P5 sites, CR1, CR2, CR3 and the two lower-confidence items, kept as permanent tests. Each
// asserts the r6 behaviour and fails on 40bf7b45. The crash sweeps at the end kill the helper at every barrier of a
// multi-change, a delete-only and an mkdir operation and require recovery to converge.
const LINUX = process.platform === 'linux';
const KILLER = fileURLToPath(new URL('./writerJournalKiller.py', import.meta.url));
const ABSENT = { type: 'absent' };
const file = (data, mode = 0o644, actualMode) => ({ type: 'file', data, mode, ...(actualMode ? { actualMode } : {}) });
const opId = () => crypto.randomBytes(16).toString('hex');
const unb64 = value => Buffer.from(value, 'base64').toString();
const ARTIFACT = /^\.ploinky-(?:tmp|bak|tra|ret|dir|rcv|rst)-/u;
const STORE_FILES = ['before.json', 'journal.jsonl', 'request.json'];
const OLD = 'old-original-bytes!!';
const NEW = 'new-published-bytes';
const ROBOT = 'ROBOT-EDIT-BYTES-xyz';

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

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'writer-fixes-'));
    t.after(() => removeTree(root));
    const workspace = path.join(root, 'ws');
    const checkout = path.join(workspace, 'repo');
    const sub = path.join(checkout, 'sub');
    const sibling = path.join(workspace, 'sibling');
    const operationStore = path.join(workspace, '.ploinky', 'data', 'writer-ops');
    for (const dir of [sub, sibling, operationStore]) fs.mkdirSync(dir, { recursive: true });
    return { root, workspace, checkout, sub, sibling, operationStore, base: { workspace, checkout, operationStore } };
}

function journal(f, operationId) {
    const target = path.join(f.operationStore, operationId, 'journal.jsonl');
    if (!fs.existsSync(target)) return [];
    return fs.readFileSync(target, 'utf8').split('\n').filter(Boolean)
        .flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

function artifacts(dir) {
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ARTIFACT.test(entry.name)) found.push(path.join(dir, entry.name));
        if (entry.isDirectory() && entry.name !== '.ploinky') found.push(...artifacts(path.join(dir, entry.name)));
    }
    return found;
}

function contents(f) {
    const out = [];
    const visit = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (full === path.join(f.workspace, '.ploinky')) continue;
            const info = fs.lstatSync(full);
            if (info.isDirectory()) visit(full);
            else if (info.isFile()) out.push({ path: path.relative(f.workspace, full), data: fs.readFileSync(full, 'utf8') });
        }
    };
    visit(f.workspace);
    return out;
}

const alive = (f, marker) => contents(f).some(item => item.data.includes(marker));
const leafOf = f => (fs.existsSync(path.join(f.sub, 'file')) ? fs.readFileSync(path.join(f.sub, 'file'), 'utf8') : null);
const brief = r => r && { exit: r.exit, code: r.code, undo: r.undo, signal: r.signal, unacknowledged: r.unacknowledged };
const pause = () => new Promise(resolve => setTimeout(resolve, 200));

function linuxOnly(t) {
    if (LINUX) return false;
    t.skip('Linux only');
    return true;
}

function bounce(f) {
    fs.renameSync(f.sub, path.join(f.sibling, 'away'));
    fs.renameSync(path.join(f.sibling, 'away'), f.sub);
}

function roOnto(f, target, marker) {
    const temp = path.join(f.sibling, `src-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(temp, marker);
    fs.renameSync(temp, target);
}

async function recoverN(f, operationId, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await recoverOperation({ ...f.base, operationId }));
    return out;
}

// Recover, acknowledging sticky ids as an operator would, until exit 0 or the bound; returns every result.
async function recoverAcknowledging(f, operationId, bound = 4) {
    const out = [];
    for (let i = 0; i < bound; i++) {
        const last = out.at(-1);
        const acknowledge = last?.exit === 4 && last.unacknowledged?.length ? last.unacknowledged : undefined;
        const result = await recoverOperation({ ...f.base, operationId, ...(acknowledge ? { acknowledge } : {}) });
        out.push(result);
        if (result.exit === 0) break;
    }
    return out;
}

// The helper is this test process's own child: other test files may run their helpers concurrently.
function helperPid() {
    const found = [];
    for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/u.test(name) || Number(name) === process.pid) continue;
        try {
            const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8');
            const status = fs.readFileSync(`/proc/${name}/status`, 'utf8');
            const state = /^State:\s+(\S)/mu.exec(status)?.[1];
            const ppid = Number(/^PPid:\s+(\d+)/mu.exec(status)?.[1]);
            if (cmd.includes('writerLinux.py') && state !== 'Z' && ppid === process.pid) found.push(Number(name));
        } catch { /* raced */ }
    }
    assert.equal(found.length, 1, `expected one helper, found ${JSON.stringify(found)}`);
    return found[0];
}

// The killer is always stopped with the test (t.after), whatever the test does in between.
async function journalKiller(t, journalPath, count) {
    const child = spawn('/usr/bin/python3', ['-I', '-S', KILLER], { stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, 'ready');
    return {
        arm: async pid => {
            child.stdin.write(`${pid} ${journalPath} ${count} 20\n`);
            assert.equal((await lines.next()).value, 'armed');
        },
        result: async () => JSON.parse((await lines.next()).value ?? '{"reached":false}'),
        stop: () => { if (child.exitCode === null) child.kill('SIGKILL'); },
    };
}

// ------------------------------------------------------------------------------------ V1: record order in RETIRE

for (const mode of ['apply-capture', 'undo-leaf', 'recover-leaf']) {
    for (const offset of [1, 2]) {
        test(`V1 ${mode}: a robot rename-over at R, then SIGKILL ${offset} journal record(s) after the unlink, stays sticky`, async t => {
            if (linuxOnly(t)) return;
            const f = fixture(t);
            fs.writeFileSync(path.join(f.sub, 'file'), OLD);
            const operationId = opId();
            const journalPath = path.join(f.operationStore, operationId, 'journal.jsonl');
            const ctx = {};
            const want = event => event.op === 'unlink' && (mode === 'apply-capture' ? event.step === 'capture'
                : mode === 'undo-leaf' ? event.mode === 'undo' && event.role === 'leaf' : event.mode === 'recover' && event.role === 'leaf');
            const attack = async event => {
                if (ctx.done || !want(event)) return;
                if (event.phase === 'verified') {
                    ctx.marker = `ROBOT-V1-${mode}-${offset}`;
                    roOnto(f, path.join(f.sub, unb64(event.name)), ctx.marker);
                } else if (event.phase === 'unlinked') {
                    ctx.done = true;
                    const count = fs.readFileSync(journalPath, 'utf8').split('\n').length - 1;
                    ctx.killer = await journalKiller(t, journalPath, count + offset);
                    await ctx.killer.arm(helperPid());
                }
            };
            const changes = [{ path: 'sub/file', before: file(OLD), after: file(NEW) }];
            if (mode === 'recover-leaf') {
                await applyDelta({ ...f.base, operationId, changes, stepBarrier: async (event, control) => {
                    if (event.step === 'publish' && event.phase === 'after') { control.kill('SIGKILL'); await pause(); }
                } });
                await recoverOperation({ ...f.base, operationId, stepBarrier: attack });
            } else {
                let moved = false;
                await applyDelta({ ...f.base, operationId, changes, stepBarrier: async event => {
                    if (mode === 'undo-leaf' && !moved && event.step === 'publish' && event.phase === 'after') { moved = true; bounce(f); }
                    await attack(event);
                } });
            }
            const kill = ctx.killer ? await ctx.killer.result() : null;
            ctx.killer?.stop();
            const later = await recoverN(f, operationId, 3);
            t.diagnostic(JSON.stringify({ kill, later: later.map(brief) }));
            assert.ok(ctx.done && kill?.reached !== undefined, 'the RETIRE window was reached');
            assert.equal(alive(f, ctx.marker), false, 'the robot payload placed at R was removed (the residual)');
            assert.ok(later.every(result => result.exit === 4 && result.unacknowledged?.length), `never exit 0 after an unreported loss: ${JSON.stringify(later.map(brief))}`);
        });
    }
}

// ----------------------------------------------- V2: crash after a RETIRE outcome but before the final re-read

for (const mode of ['apply', 'undo', 'recover']) {
    test(`V2 ${mode}: a write through a held descriptor, then SIGKILL at the final barrier, is reported (retired_unreread)`, async t => {
        if (linuxOnly(t)) return;
        const f = fixture(t);
        fs.writeFileSync(path.join(f.sub, 'file'), OLD);
        const operationId = opId();
        const marker = `ROBOT-V2-${mode}`;
        let fd;
        const atFinal = async (event, control) => {
            if (event.phase === 'final' && event.mode === mode && fd !== undefined) {
                fs.writeSync(fd, marker, 0);
                control.kill('SIGKILL');
                await pause();
            }
        };
        await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file(OLD), after: file(NEW) }],
            stepBarrier: async (event, control) => {
                if (mode === 'apply' && fd === undefined && event.step === 'displace' && event.phase === 'before') fd = fs.openSync(path.join(f.sub, 'file'), 'r+');
                if (mode !== 'apply' && fd === undefined && event.step === 'publish' && event.phase === 'after') {
                    fd = fs.openSync(path.join(f.sub, 'file'), 'r+');
                    if (mode === 'undo') bounce(f);
                    else { control.kill('SIGKILL'); await pause(); return; }
                }
                await atFinal(event, control);
            } });
        if (mode === 'recover') await recoverOperation({ ...f.base, operationId, stepBarrier: atFinal });
        fs.closeSync(fd);
        const later = await recoverN(f, operationId, 2);
        const events = journal(f, operationId);
        t.diagnostic(JSON.stringify({ later: later.map(brief), alive: alive(f, marker) }));
        if (!alive(f, marker)) {
            assert.ok(later.every(result => result.exit === 4), 'robot bytes vanished while recovery returned exit 0');
        }
        assert.ok(events.some(event => event.event === 'retired_unreread'), 'the unread retired inode is reported');
        assert.ok(later.every(result => result.exit === 4 && result.unacknowledged?.length));
    });
}

// ------------------------------------------------------------------- V3: unstable read after an undo PLACE

const REWRITER = `import os, sys, time
fd = os.open(sys.argv[1], os.O_WRONLY)
data, duration = sys.argv[2].encode(), float(sys.argv[3])
print('opened', flush=True)
sys.stdin.readline()
os.pwrite(fd, data, 0)
print('writing', flush=True)
end = time.monotonic() + duration
while time.monotonic() < end:
    os.pwrite(fd, data, 0)
print('done', flush=True)`;

for (const ms of [0, 3, 30]) {
    test(`V3 a robot rewriting the original from the undo PLACE 'renamed' barrier for ${ms} ms never ends verified with robot bytes`, async t => {
        if (linuxOnly(t)) return;
        const f = fixture(t);
        fs.writeFileSync(path.join(f.sub, 'file'), OLD);
        const writer = spawn('/usr/bin/python3', ['-I', '-S', '-c', REWRITER, path.join(f.sub, 'file'), ROBOT, String(ms / 1000)], { stdio: ['pipe', 'pipe', 'inherit'] });
        const lines = readline.createInterface({ input: writer.stdout })[Symbol.asyncIterator]();
        assert.equal((await lines.next()).value, 'opened');
        const operationId = opId();
        let moved = false;
        let started = false;
        const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file(OLD), after: file(NEW) }],
            stepBarrier: async event => {
                if (!moved && event.step === 'publish' && event.phase === 'after') { moved = true; bounce(f); }
                if (!started && event.mode === 'undo' && event.op === 'place' && event.phase === 'renamed') {
                    started = true;
                    writer.stdin.write('go\n');
                    await lines.next();
                }
            } });
        assert.equal((await lines.next()).value, 'done');
        const later = await recoverN(f, operationId, 2);
        t.diagnostic(JSON.stringify({ result: brief(result), notes: result.notes, leaf: leafOf(f), later: later.map(brief) }));
        assert.ok(started);
        assert.equal(leafOf(f), ROBOT, 'the robot bytes stay at the leaf');
        assert.notEqual(result.undo, 'verified', 'undo must not settle robot bytes as moved_after_restore');
        assert.ok(result.preserved.some(item => unb64(item.name) === 'file' && item.reason === 'content_changed'), JSON.stringify(result.preserved));
        assert.ok(later.every(item => item.exit === 4));
    });
}

// --------------------------------------------------------------------------------------- P5: OSError sites

async function ioCase(t, prepare, changes, barrier) {
    const f = fixture(t);
    prepare(f);
    const operationId = opId();
    const ctx = { markers: [] };
    const first = await applyDelta({ ...f.base, operationId, changes, stepBarrier: barrier(f, ctx) });
    t.diagnostic(JSON.stringify({ first: brief(first), step: first.step }));
    assert.ok(ctx.done, 'the robot action ran');
    assert.equal(first.exit, 4, JSON.stringify(first));
    assert.notEqual(first.code, 'writer_io_error', 'an OSError escaped as writer_io_error instead of a classified outcome');
    assert.notEqual(first.undo, 'verified');
    return { f, first, operationId, ctx };
}

test('P5a preserve: the original lost its last name before linkat (ENOENT) is original_missing; recovery rebuilds it', async t => {
    if (linuxOnly(t)) return;
    const { f, first, operationId } = await ioCase(t, f => fs.writeFileSync(path.join(f.sub, 'file'), OLD),
        [{ path: 'sub/file', before: file(OLD), after: file(NEW) }], (f, ctx) => async event => {
            if (ctx.done || event.step !== 'displace' || event.phase !== 'checked') return;
            ctx.done = true;
            const backup = fs.readdirSync(f.sub).find(name => name.startsWith('.ploinky-bak-'));
            fs.unlinkSync(path.join(f.sub, backup)); // the robot removes B: the original has no name left
        });
    assert.equal(first.code, 'original_missing');
    const later = await recoverAcknowledging(f, operationId);
    assert.equal(later.at(-1).exit, 0, JSON.stringify(later.map(brief)));
    assert.equal(leafOf(f), OLD, 'recovery rebuilds the original from before.json');
});

for (const [label, act] of [
    ['moves D away before the open', (f, d) => fs.renameSync(d, path.join(f.sibling, 'moved-D'))],
    ['renames an empty directory over D and removes it', (f, d) => {
        fs.mkdirSync(path.join(f.sibling, 'robot-dir'));
        fs.renameSync(path.join(f.sibling, 'robot-dir'), d);
        fs.rmdirSync(d);
    }],
]) {
    test(`P5b mkdir_private: a robot ${label}; D is not adopted, contested, and the run fails classified`, async t => {
        if (linuxOnly(t)) return;
        const { f, operationId } = await ioCase(t, () => {}, [{ path: 'sub/nd/f', before: ABSENT, after: file('d') }],
            (f, ctx) => async event => {
                if (ctx.done || event.step !== 'mkdir' || event.phase !== 'renamed') return;
                ctx.done = true;
                act(f, path.join(f.sub, unb64(event.name)));
            });
        assert.ok(journal(f, operationId).some(event => event.event === 'name_contested'), 'D is reported as contested');
    });
}

test('P5c capture RETIRE: a robot exchanges R with a non-empty directory; it is given back or preserved, never stranded', async t => {
    if (linuxOnly(t)) return;
    const { f, operationId, first } = await ioCase(t, f => fs.writeFileSync(path.join(f.sub, 'file'), OLD),
        [{ path: 'sub/file', before: file(OLD), after: file(NEW) }], (f, ctx) => async event => {
            if (ctx.done || event.step !== 'capture' || event.phase !== 'verified' || event.op !== 'unlink') return;
            ctx.done = true;
            const dir = path.join(f.sibling, 'robot-dir');
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, 'inner'), 'ROBOT-P5C');
            const out = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', `import ctypes,sys
L=ctypes.CDLL(None,use_errno=True)
L.renameat2.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
sys.exit(0 if L.renameat2(-100,sys.argv[1].encode(),-100,sys.argv[2].encode(),2)==0 else 1)`, dir, path.join(f.sub, unb64(event.name))]);
            assert.equal(out.status, 0, 'RENAME_EXCHANGE');
        });
    assert.ok(alive(f, 'ROBOT-P5C'), 'the robot directory survives');
    const holder = contents(f).find(item => item.data === 'ROBOT-P5C').path;
    const parent = path.basename(path.dirname(holder));
    const preserved = first.preserved.map(item => unb64(item.name));
    assert.ok(!ARTIFACT.test(parent) || preserved.includes(parent), `robot directory at ${holder} without a preserved record: ${JSON.stringify(preserved)}`);
    assert.ok(preserved.length > 0);
    assert.ok(journal(f, operationId).some(event => event.event === 'give_back' || (event.event === 'intent' && event.op === 'give_back')));
});

// ------------------------------------------------------------------------------- CR1, CR2, CR3 crash rows

test('CR1 crash in the undo unlink window, parent removed before recovery: unattributed, never exit 0', async t => {
    if (linuxOnly(t)) return;
    const f = fixture(t);
    const operationId = opId();
    let moved = false;
    const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/new', before: ABSENT, after: file(NEW) }],
        stepBarrier: async (event, control) => {
            if (!moved && event.step === 'publish' && event.phase === 'after') { moved = true; bounce(f); }
            if (event.mode === 'undo' && event.phase === 'unlinked' && event.role === 'leaf') { control.kill('SIGKILL'); await pause(); }
        } });
    assert.equal(crashed.signal, 'SIGKILL', JSON.stringify(crashed));
    assert.deepEqual(fs.readdirSync(f.sub), []);
    fs.rmdirSync(f.sub); // the robot removes the now-empty parent
    const later = await recoverN(f, operationId, 2);
    t.diagnostic(JSON.stringify(later.map(brief)));
    assert.ok(later.every(result => result.exit === 4), 'an unlink without an outcome must stay sticky');
    assert.ok(journal(f, operationId).some(event => event.event === 'unattributed'));
});

for (const phase of ['renamed', 'verified']) {
    test(`CR2 crash inside the undo RETIRE of a created directory at '${phase}': recovery retires the ret directory`, async t => {
        if (linuxOnly(t)) return;
        const f = fixture(t);
        const operationId = opId();
        let moved = false;
        const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'n/new.js', before: ABSENT, after: file('x') }],
            stepBarrier: async (event, control) => {
                if (!moved && event.step === 'publish' && event.phase === 'after') {
                    moved = true;
                    fs.renameSync(path.join(f.checkout, 'n'), path.join(f.sibling, 'n-away'));
                    fs.renameSync(path.join(f.sibling, 'n-away'), path.join(f.checkout, 'n'));
                }
                if (event.mode === 'undo' && event.phase === phase && event.role === 'dir'
                    && (phase === 'renamed' ? event.op === 'seize' : event.op === 'rmdir')) { control.kill('SIGKILL'); await pause(); }
            } });
        assert.equal(crashed.signal, 'SIGKILL', JSON.stringify(crashed));
        assert.equal(artifacts(f.checkout).length, 1, 'the created directory sits at its ret name');
        const later = await recoverAcknowledging(f, operationId);
        t.diagnostic(JSON.stringify(later.map(brief)));
        assert.deepEqual([later.at(-1).exit, later.at(-1).code], [0, 'recovered']);
        assert.deepEqual(artifacts(f.workspace), [], 'no ret directory is left behind');
        assert.equal(fs.existsSync(path.join(f.checkout, 'n')), false);
    });
}

test('CR3 a J2 crash before an undo unlink in a created directory gives no false unattributed record', async t => {
    if (linuxOnly(t)) return;
    const f = fixture(t);
    const operationId = opId();
    let moved = false;
    const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'n/new.js', before: ABSENT, after: file('x') }],
        stepBarrier: async (event, control) => {
            if (!moved && event.step === 'publish' && event.phase === 'after') {
                moved = true;
                fs.renameSync(path.join(f.checkout, 'n'), path.join(f.sibling, 'n-away'));
                fs.renameSync(path.join(f.sibling, 'n-away'), path.join(f.checkout, 'n'));
            }
            if (event.mode === 'undo' && event.phase === 'verified' && event.op === 'unlink' && event.role === 'leaf') { control.kill('SIGKILL'); await pause(); }
        } });
    assert.equal(crashed.signal, 'SIGKILL');
    const recovered = await recoverOperation({ ...f.base, operationId });
    t.diagnostic(JSON.stringify(brief(recovered)));
    assert.ok(!journal(f, operationId).some(event => event.event === 'unattributed'), 'no unlink happened, so nothing is unattributed');
    assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
    assert.deepEqual(artifacts(f.workspace), []);
});

// ------------------------------------------------------------------------------- lower-confidence items

test('restore_bytes never copies setuid onto the helper-owned rebuilt original', async t => {
    if (linuxOnly(t)) return;
    const f = fixture(t);
    fs.writeFileSync(path.join(f.sub, 'file'), OLD);
    fs.chmodSync(path.join(f.sub, 'file'), 0o4755);
    assert.equal(fs.statSync(path.join(f.sub, 'file')).mode & 0o7777, 0o4755, 'fixture: setuid on our own file');
    const operationId = opId();
    await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file(OLD, 0o755), after: file(NEW) }],
        stepBarrier: async (event, control) => {
            if (event.step === 'preserve' && event.phase === 'before' || (event.step === 'displace' && event.phase === 'checked')) {
                for (const name of fs.readdirSync(f.sub).filter(item => item.startsWith('.ploinky-bak-'))) fs.unlinkSync(path.join(f.sub, name));
                control.kill('SIGKILL');
                await pause();
            }
        } });
    const later = await recoverAcknowledging(f, operationId);
    t.diagnostic(JSON.stringify(later.map(brief)));
    assert.equal(later.at(-1).exit, 0, JSON.stringify(later.map(brief)));
    assert.equal(leafOf(f), OLD);
    assert.equal(fs.statSync(path.join(f.sub, 'file')).mode & 0o7777, 0o755);
});

test('recovery gives an edited entry found at a ret name back to its user-visible source, never leaves it hidden', async t => {
    if (linuxOnly(t)) return;
    const f = fixture(t);
    fs.writeFileSync(path.join(f.sub, 'file'), OLD);
    const operationId = opId();
    let moved = false;
    let retName;
    await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file(OLD), after: file(NEW) }],
        stepBarrier: async (event, control) => {
            if (!moved && event.step === 'publish' && event.phase === 'after') { moved = true; bounce(f); }
            if (event.mode === 'undo' && event.phase === 'renamed' && event.op === 'seize' && event.role === 'leaf') {
                retName = unb64(event.name);
                control.kill('SIGKILL');
                await pause();
            }
        } });
    assert.ok(retName);
    fs.writeFileSync(path.join(f.sub, retName), 'ROBOT-EDITED-AT-RET'); // in-place edit of our published entry
    const recovered = await recoverOperation({ ...f.base, operationId });
    t.diagnostic(JSON.stringify(brief(recovered)));
    assert.equal(recovered.exit, 4);
    assert.equal(leafOf(f), 'ROBOT-EDITED-AT-RET', 'the edited entry is back at its user-visible name');
    assert.ok(!fs.existsSync(path.join(f.sub, retName)));
    assert.ok(recovered.preserved.length > 0);
});

// ---------------------------------------------------------------------------------------------- crash sweeps

const SWEEPS = {
    'multi-change': {
        setup: f => {
            fs.writeFileSync(path.join(f.sub, 'file'), OLD);
            fs.writeFileSync(path.join(f.sub, 'gone'), 'delete-me');
            fs.symlinkSync('file', path.join(f.sub, 'link'));
        },
        changes: [{ path: 'sub/file', before: file(OLD), after: file(NEW) }, { path: 'sub/gone', before: file('delete-me'), after: ABSENT },
            { path: 'sub/link', before: { type: 'symlink', target: 'file' }, after: { type: 'symlink', target: 'gone' } },
            { path: 'sub/added', before: ABSENT, after: file('added') }],
        before: { 'sub/': 'dir', 'sub/file': OLD, 'sub/gone': 'delete-me', 'sub/link': '->file' },
    },
    'delete-only': {
        setup: f => fs.writeFileSync(path.join(f.sub, 'gone'), 'delete-me'),
        changes: [{ path: 'sub/gone', before: file('delete-me'), after: ABSENT }],
        before: { 'sub/': 'dir', 'sub/gone': 'delete-me' },
    },
    mkdir: {
        setup: () => {},
        changes: [{ path: 'a/b/new.js', before: ABSENT, after: file('x') }, { path: 'a/c', before: ABSENT, after: file('y') }],
        before: { 'sub/': 'dir' },
    },
};

// The checkout as {path: bytes | '->target' | 'dir'}; a private directory reported in `residual` (row 34(i): created
// by mkdirat, crash before its record, never removed by design) is left out.
function tree(f, residualNames = new Set()) {
    const out = {};
    const visit = (dir, rel) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const full = path.join(dir, entry.name);
            const key = path.posix.join(rel, entry.name);
            if (residualNames.has(entry.name)) continue;
            if (entry.isSymbolicLink()) out[key] = `->${fs.readlinkSync(full)}`;
            else if (entry.isDirectory()) { out[`${key}/`] = 'dir'; visit(full, key); }
            else out[key] = fs.readFileSync(full, 'utf8');
        }
    };
    visit(f.checkout, '');
    return out;
}

for (const [name, sweep] of Object.entries(SWEEPS)) {
    test(`crash sweep (${name}): a SIGKILL at every barrier of apply, then recovery, converges to the before-image`, async t => {
        if (linuxOnly(t)) return;
        const probe = fixture(t);
        sweep.setup(probe);
        let total = 0;
        const dry = await applyDelta({ ...probe.base, operationId: opId(), changes: sweep.changes, stepBarrier: async () => { total += 1; } });
        assert.equal(dry.exit, 0, JSON.stringify(dry));
        const failures = [];
        const tallies = { exit0: 0, acknowledged: 0 };
        for (let k = 1; k <= total; k++) {
            const f = fixture(t);
            sweep.setup(f);
            const operationId = opId();
            let seen = 0;
            let at = null;
            const crashed = await applyDelta({ ...f.base, operationId, changes: sweep.changes, stepBarrier: async (event, control) => {
                seen += 1;
                if (seen === k) {
                    at = `${event.step}/${event.phase}/${event.op ?? ''}`;
                    control.kill('SIGKILL');
                    await pause();
                }
            } });
            const later = await recoverAcknowledging(f, operationId);
            const last = later.at(-1);
            if (later.length > 1) tallies.acknowledged += 1; else tallies.exit0 += 1;
            const residualNames = new Set((last.residual ?? []).filter(item => item.kind === 'emptyDir').map(item => unb64(item.name)));
            const observed = tree(f, residualNames);
            const store = fs.existsSync(path.join(f.operationStore, operationId)) ? fs.readdirSync(path.join(f.operationStore, operationId)).sort() : STORE_FILES;
            const ok = last.exit === 0 && JSON.stringify(observed) === JSON.stringify(sweep.before)
                && artifacts(f.workspace).filter(item => !residualNames.has(path.basename(item))).length === 0
                && JSON.stringify(store) === JSON.stringify(STORE_FILES);
            // Known limit of the note's design (reported for a ruling): a crash between mkdirat of a nested D and its
            // created record leaves D (never removed: identity unknown) inside an already placed created directory,
            // which rmdir then cannot remove. Recovery must stay exit 4, report D as residual, and hold no data.
            const nestedResidual = !ok && at === 'mkdir/renamed/mkdir' && last.exit === 4 && residualNames.size === 1
                && JSON.stringify(Object.keys(observed).filter(key => !(key in sweep.before))) === JSON.stringify(['a/'])
                && fs.readdirSync(path.join(f.checkout, 'a')).every(entry => residualNames.has(entry));
            if (nestedResidual) tallies.nestedResidual = (tallies.nestedResidual ?? 0) + 1;
            else if (!ok) failures.push({ k, at, crashed: brief(crashed), later: later.map(brief), observed, store });
        }
        t.diagnostic(`sweep ${name}: ${total} kill points; ${JSON.stringify(tallies)}`);
        assert.deepEqual(failures, []);
    });
}
