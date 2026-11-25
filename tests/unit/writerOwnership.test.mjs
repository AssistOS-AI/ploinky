import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { applyDelta, recoverOperation } from '../../cli/utils/editableRepos/writer.mjs';

// AC-7 and row 35 (writer protocol note, amendments r2/r5): originals owned by another uid (1001) are preserved
// in copy mode. The fixtures need root: this file must start as container root with only CHOWN, SETUID and SETGID.
// It builds every fixture, starts one root helper that can chown on request (the "chown between preflight and
// preserve" case), then drops this process to uid 1000 with no capabilities before any writer runs. The writer
// never runs with a capability. Without root the tests are skipped with that reason, never passed.
const LINUX = process.platform === 'linux';
const ROOT = LINUX && process.getuid() === 0;
const ABSENT = { type: 'absent' };
const file = (data, mode = 0o644, actualMode) => ({ type: 'file', data, mode, ...(actualMode ? { actualMode } : {}) });
const opId = () => crypto.randomBytes(16).toString('hex');
const unb64 = value => Buffer.from(value, 'base64').toString();
const fixtures = {};
let chowner;

const CHOWNER = `import os, sys
for line in sys.stdin:
    uid, target = line.rstrip('\\n').split(' ', 1)
    try:
        os.chown(target, int(uid), int(uid)); print('ok', flush=True)
    except OSError as exc:
        print('error %d' % exc.errno, flush=True)`;

function build(name, owner) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `writer-own-${name}-`));
    const workspace = path.join(root, 'ws');
    const checkout = path.join(workspace, 'repo');
    const sibling = path.join(workspace, 'sibling');
    const operationStore = path.join(workspace, '.ploinky', 'data', 'writer-ops');
    for (const dir of [path.join(checkout, 'sub'), sibling, operationStore]) fs.mkdirSync(dir, { recursive: true });
    const leaf = path.join(checkout, 'sub', 'file');
    fs.writeFileSync(leaf, 'old');
    fs.chmodSync(leaf, 0o644);
    // Deepest first: root has no DAC_OVERRIDE, so it cannot traverse a 0700 directory it has given away.
    fs.chownSync(leaf, owner, owner);
    for (const dir of [operationStore, path.join(workspace, '.ploinky', 'data'), path.join(workspace, '.ploinky'), sibling,
        path.join(checkout, 'sub'), checkout, workspace, root]) {
        // 0755 so that the root chown helper (no DAC_READ_SEARCH) can still reach entries below.
        fs.chmodSync(dir, 0o755);
        fs.chownSync(dir, 1000, 1000);
    }
    fixtures[name] = { root, workspace, checkout, sibling, operationStore, leaf, sub: path.join(checkout, 'sub'),
        base: { workspace, checkout, operationStore } };
}

if (ROOT) {
    for (const name of ['copy', 'undo', 'denied', 'crash-i', 'crash-ii']) build(name, name === 'denied' ? 1000 : 1001);
    chowner = spawn('/usr/bin/python3', ['-I', '-S', '-c', CHOWNER], { stdio: ['pipe', 'pipe', 'inherit'] });
    chowner.lines = readline.createInterface({ input: chowner.stdout })[Symbol.asyncIterator]();
    process.setgroups([1000]);
    process.setgid(1000);
    process.setuid(1000);
}

function requireRoot(t) {
    if (!LINUX) return t.skip('Linux only'), true;
    if (!ROOT) return t.skip('needs a container started as root with CHOWN, SETUID and SETGID to build uid-1001 fixtures'), true;
    return false;
}

test.after(() => chowner?.stdin.end());

test('AC-7 setup: the writer runs as uid 1000 with no capabilities; the fixture leaf is owned by uid 1001, mode 0644', t => {
    if (requireRoot(t)) return;
    const status = fs.readFileSync('/proc/self/status', 'utf8');
    assert.match(status, /^Uid:\s+1000\s+1000\s+1000\s+1000$/mu);
    assert.match(status, /^CapEff:\s+0+$/mu);
    assert.match(status, /^CapPrm:\s+0+$/mu);
    const info = fs.statSync(fixtures.copy.leaf);
    assert.deepEqual([info.uid, info.mode & 0o777], [1001, 0o644]);
});

test('AC-7: a leaf owned by uid 1001 (0644) is replaced in copy mode; the store never holds a copy', async t => {
    if (requireRoot(t)) return;
    const f = fixtures.copy;
    const operationId = opId();
    const seen = new Set();
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: async () => {
            const dir = path.join(f.operationStore, operationId);
            if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) seen.add(name);
        } });
    assert.deepEqual([result.exit, result.code], [0, 'applied'], JSON.stringify(result));
    assert.equal(fs.readFileSync(f.leaf, 'utf8'), 'new');
    const events = fs.readFileSync(path.join(f.operationStore, operationId, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    assert.deepEqual(events.find(event => event.event === 'prepared').preserveModes, ['copy']);
    assert.ok(![...seen].some(name => name.startsWith('orig-')), `copy mode adds no store entry: ${[...seen]}`);
});

test('AC-7: a forced undo in copy mode restores the uid-1001 leaf with the same st_ino', async t => {
    if (requireRoot(t)) return;
    const f = fixtures.undo;
    const ino = fs.statSync(f.leaf).ino;
    let moved = false;
    const result = await applyDelta({ ...f.base, operationId: opId(), changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: async event => {
            if (!moved && event.step === 'publish' && event.phase === 'after') {
                moved = true;
                fs.renameSync(f.sub, path.join(f.sibling, 'away'));
                fs.renameSync(path.join(f.sibling, 'away'), f.sub);
            }
        } });
    assert.deepEqual([result.exit, result.undo], [4, 'verified'], JSON.stringify(result));
    const info = fs.statSync(f.leaf);
    assert.deepEqual([info.ino, info.uid, fs.readFileSync(f.leaf, 'utf8')], [ino, 1001, 'old']);
});

test('AC-7: an owner change between preflight and preserve gives preserve_denied, exit 4, with no switch of mode', async t => {
    if (requireRoot(t)) return;
    const f = fixtures.denied;
    const operationId = opId();
    let changed = false;
    const result = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
        stepBarrier: async event => {
            if (!changed && event.step === 'displace' && event.phase === 'checked') {
                changed = true;
                chowner.stdin.write(`1001 ${path.join(f.sub, fs.readdirSync(f.sub).find(name => name.startsWith('.ploinky-bak-')))}\n`);
                assert.equal((await chowner.lines.next()).value, 'ok');
            }
        } });
    assert.ok(changed);
    assert.deepEqual([result.exit, result.code], [4, 'preserve_denied'], JSON.stringify(result));
    const events = fs.readFileSync(path.join(f.operationStore, operationId, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    assert.deepEqual(events.find(event => event.event === 'prepared').preserveModes, ['link']);
    assert.ok(!events.some(event => event.event === 'preserve'), 'no preserve record in another mode');
    assert.equal(fs.readFileSync(f.leaf, 'utf8'), 'old', 'undo put the original back');
});

for (const variant of ['i', 'ii']) {
    test(`row 35(${variant}) recover after a crash in copy-mode preserve; B ${variant === 'i' ? 'intact' : 'removed'}`, async t => {
        if (requireRoot(t)) return;
        const f = fixtures[`crash-${variant}`];
        const ino = fs.statSync(f.leaf).ino;
        const operationId = opId();
        const crashed = await applyDelta({ ...f.base, operationId, changes: [{ path: 'sub/file', before: file('old'), after: file('new') }],
            stepBarrier: async (event, control) => {
                if (event.step === 'preserve' && event.phase === 'after') {
                    control.kill('SIGKILL');
                    await new Promise(resolve => setTimeout(resolve, 200));
                }
            } });
        assert.equal(crashed.signal, 'SIGKILL', JSON.stringify(crashed));
        assert.ok(!fs.readdirSync(path.join(f.operationStore, operationId)).some(name => name.startsWith('orig-')));
        if (variant === 'ii') {
            const backup = fs.readdirSync(f.sub).find(name => name.startsWith('.ploinky-bak-'));
            fs.unlinkSync(path.join(f.sub, backup));
        }
        const recovered = await recoverOperation({ ...f.base, operationId });
        assert.deepEqual([recovered.exit, recovered.code], [0, 'recovered'], JSON.stringify(recovered));
        const info = fs.statSync(f.leaf);
        assert.equal(fs.readFileSync(f.leaf, 'utf8'), 'old');
        assert.equal(info.mode & 0o777, 0o644);
        if (variant === 'i') assert.equal(info.ino, ino, 'B was placed back: the same inode');
        else assert.equal(info.uid, 1000, 'rebuilt from before.json: helper-owned, as the note states');
        assert.deepEqual(fs.readdirSync(f.sub).filter(name => name.startsWith('.ploinky-')), []);
    });
}
