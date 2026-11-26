import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPrivateStore } from '../../cli/utils/editableRepos/privateStore.mjs';
import { createMutationAdmission } from '../../cli/utils/runtime/mutationAdmission.mjs';
import { persistPreview } from '../../cli/commands/agentUpdate/planningPreview.mjs';
import { operationStore } from '../../cli/commands/agentUpdate/store.mjs';
import { prepareAgentUpdate } from '../../cli/commands/agentUpdate/planningInputs.mjs';

const day = 24 * 60 * 60 * 1000;
const hex = number => number.toString(16).padStart(32, '0');
const ref = id => `refs/ploinky/operations/${id}/candidate`;
const prepared = area => fs.readdirSync(path.join(area, 'prepared')).filter(name => name !== '.last-published.json');
const restored = { ok: false, exit: 3, outcome: 'rolled-back' };

function fixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-retention-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ploinky'), { mode: 0o700 });
    const store = createPrivateStore('repo', { workspaceRoot: root });
    store.init();
    const tree = store.run(['mktree', '-z'], '').toString().trim();
    const area = path.join(root, '.ploinky/data/agent-updates');
    const withAuthority = createMutationAdmission({ dataDir: path.join(root, '.ploinky/data') });
    const preview = { repo: 'repo', agent: 'worker', plan: { kind: 'none' }, workspaceRoot: root, store,
        live: { projectedTree: tree }, candidate: { projectedTree: tree } };
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { mode: 0o700 });
    return { root, store, tree, area, withAuthority, preview, repo };
}

function record(directory, file, value, mtime) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(directory, file), JSON.stringify(value), { mode: 0o600 });
    fs.utimesSync(path.join(directory, file), mtime / 1000, mtime / 1000);
}

function createPreview(area, id, repo, mtime) {
    const dir = path.join(area, 'prepared', id);
    record(dir, 'record.json', { preparedId: id, repo }, mtime);
    record(dir, 'review.txt', {}, mtime);
    record(dir, 'changes.patch', {}, mtime);
}

function object(store, tree, note = 'capture') {
    const line = 'Fixture <fixture@fixture.test> 1000 +0000';
    const payload = `tree ${tree}\nauthor ${line}\ncommitter ${line}\n\n${note}\n`;
    return store.run(['hash-object', '-t', 'commit', '-w', '--stdin'], payload).toString().trim();
}

function pins(store) {
    return store.run(['for-each-ref', '--format=%(refname)', 'refs/ploinky']).toString().trim().split('\n');
}

test('publishing a preview keeps the newest twenty per repository and expires older than one day', t => {
    const { root, area, preview } = fixture(t);
    const now = Math.floor(Date.now() / 1000) * 1000;
    for (let i = 1; i <= 20; i++) createPreview(area, hex(i), 'repo', now - 100_000 + i * 1000);
    createPreview(area, hex(100), 'other', now - day);
    createPreview(area, hex(101), 'other', now - day - 1000);
    const outside = path.join(root, 'repo', 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'canary'), 'outside');
    fs.symlinkSync(outside, path.join(area, 'prepared', hex(102)));
    const current = persistPreview(preview, { now });
    const names = prepared(area).sort();
    assert.deepEqual(names, [...Array.from({ length: 19 }, (_, i) => hex(i + 2)),
        current.preparedId, hex(100), hex(102)].sort());
    assert.equal(fs.readFileSync(path.join(outside, 'canary'), 'utf8'), 'outside');
});

test('concurrent preview writers enforce one cap over their combined completed reports', async t => {
    const { area, root, tree } = fixture(t);
    const now = Date.now();
    for (let i = 1; i <= 19; i++) createPreview(area, hex(i), 'repo', now - 100_000 + i * 1000);
    const script = `
        import { persistPreview } from ${JSON.stringify(new URL('../../cli/commands/agentUpdate/planningPreview.mjs', import.meta.url).href)};
        import { createPrivateStore } from ${JSON.stringify(new URL('../../cli/utils/editableRepos/privateStore.mjs', import.meta.url).href)};
        const [workspaceRoot, tree, now] = process.argv.slice(1);
        process.stdin.once('data', () => {
            persistPreview({ repo: 'repo', agent: 'worker', plan: { kind: 'none' }, workspaceRoot,
                store: createPrivateStore('repo', { workspaceRoot }), live: { projectedTree: tree },
                candidate: { projectedTree: tree } }, { now: Number(now) });
            process.stdin.pause();
        });
    `;
    const children = Array.from({ length: 2 }, () => spawn(process.execPath,
        ['--input-type=module', '-e', script, root, tree, String(now)], { stdio: ['pipe', 'ignore', 'pipe'] }));
    const attempts = children.map(child => ({ child, completed: once(child, 'close') }));
    for (const { child } of attempts) child.stdin.end('\n');
    for (const { child, completed } of attempts) {
        let error = '';
        child.stderr.on('data', bytes => { error += bytes; });
        assert.equal((await completed)[0], 0, error);
    }
    const names = prepared(area);
    assert.equal(names.length, 20);
    assert.ok(!names.includes(hex(1)));
    assert.ok(names.every(id => /^[a-f\d]{32}$/u.test(id)));
});

test('an old partial preview expires after its claim drains and an unsafe partial preview stays intact', async t => {
    const { area, repo, preview, withAuthority } = fixture(t);
    const [partial, staged, unsafe, recent] = [110, 111, 112, 113].map(hex);
    const tempName = '.changes.patch.0dc2fb3b-107e-4fb6-a830-ffb0ad90011a.tmp';
    const now = Math.floor(Date.now() / 1000) * 1000;
    const old = now - day - 1000;
    const previewDir = id => path.join(area, 'prepared', id);
    for (const id of [partial, '.staged-' + staged, unsafe, recent]) {
        record(previewDir(id), tempName, {}, id === recent ? now : old);
    }
    const canary = path.join(repo, 'canary');
    fs.writeFileSync(canary, 'keep');
    fs.symlinkSync(canary, path.join(previewDir(unsafe), 'review.txt'));
    for (const id of [partial, '.staged-' + staged, unsafe]) fs.utimesSync(previewDir(id), old / 1000, old / 1000);
    let release;
    const pending = withAuthority.withMutationClaim({ operation: 'agent-update-plan' }, () =>
        new Promise(resolve => { release = resolve; }));
    t.after(() => release());
    persistPreview(preview, { withAuthority, now });
    assert.ok(fs.existsSync(previewDir(partial)), 'another preview claim still holds its report');
    release();
    await pending;
    persistPreview(preview, { withAuthority, now });
    assert.ok(!fs.existsSync(previewDir(partial)));
    assert.ok(!fs.existsSync(previewDir('.staged-' + staged)));
    assert.ok(fs.existsSync(path.join(previewDir(recent), tempName)));
    assert.ok(fs.lstatSync(path.join(previewDir(unsafe), 'review.txt')).isSymbolicLink());
    assert.equal(fs.readFileSync(canary, 'utf8'), 'keep');
});

test('a new drained update reclaims old settled journals and unreferenced packed pins', async t => {
    const { sweepAgentUpdateHistory } = await import('../../cli/commands/agentUpdate/retention.mjs');
    const { root, store, area, tree, withAuthority } = fixture(t);
    const now = Math.floor(Date.now() / 1000) * 1000;
    const old = now - 8 * day;
    const [obsolete, orphan, receipt, unfinished, pending, current, recent, boundary] = [1, 2, 3, 4, 5, 6, 7, 8].map(hex);
    for (const id of [obsolete, orphan, receipt, unfinished, pending, current, recent, boundary]) {
        store.run(['update-ref', ref(id), tree]);
    }
    store.run(['update-ref', 'refs/ploinky/failed/' + obsolete + '/live', tree]);
    // Git creates a local packed-ref file without needing a checkout or another repository.
    store.run(['pack-refs', '--all']);
    for (const id of [obsolete, receipt, unfinished, pending, recent, boundary]) {
        const journal = operationStore(root, id);
        journal.initialize();
        journal.write({ opId: id, terminal: id !== unfinished ? restored : null });
        const time = (id === recent ? now : id === boundary ? now - 7 * day : old) / 1000;
        fs.utimesSync(path.join(area, 'operations', id, 'journal.json'), time, time);
    }
    const scratch = path.join(area, 'operations', obsolete, 'writers', hex(10));
    record(scratch, 'journal.jsonl', { before: 'fixture' }, old);
    record(path.join(area, 'baselines'), 'other.json', { projectedTree: tree, snapshotRef: ref(receipt) }, old);
    record(path.join(area, 'router-operations'), pending + '.worker.json', { operationId: pending }, old);
    const check = () => sweepAgentUpdateHistory(root, { opId: current, withAuthority, now });
    check();
    assert.ok(pins(store).includes(ref(obsolete)));
    const carrier = await withAuthority.acquireReservation({ kind: 'agent-update', opId: current });
    check();
    check();
    assert.deepEqual(pins(store).sort(), ['refs/ploinky/failed/' + obsolete + '/live',
        ...[receipt, unfinished, pending, current, recent, boundary].map(ref)].sort());
    assert.deepEqual(fs.readdirSync(path.join(area, 'operations')).sort(),
        [receipt, unfinished, pending, recent, boundary].sort());
    assert.equal(withAuthority.releaseReservation({ carrier }).released, true);
});

test('history sweep preserves pins and journals until an unsafe writer subtree can be inspected', async t => {
    const { sweepAgentUpdateHistory } = await import('../../cli/commands/agentUpdate/retention.mjs');
    const { root, store, area, tree, withAuthority, repo } = fixture(t);
    const opId = hex(10);
    const oldId = hex(11);
    store.run(['update-ref', ref(oldId), tree]);
    const journal = operationStore(root, oldId);
    journal.initialize();
    journal.write({ opId: oldId, terminal: restored });
    const now = Date.now();
    const dir = path.join(area, 'operations', oldId);
    fs.utimesSync(path.join(dir, 'journal.json'), (now - 8 * day) / 1000, (now - 8 * day) / 1000);
    const sentinel = path.join(repo, 'sentinel');
    fs.writeFileSync(sentinel, 'keep');
    fs.symlinkSync(repo, path.join(journal.writers, hex(12)));
    const carrier = await withAuthority.acquireReservation({ kind: 'agent-update', opId });
    const sweep = () => sweepAgentUpdateHistory(root, { opId, withAuthority, now });
    sweep();
    assert.ok(fs.existsSync(dir));
    assert.ok(pins(store).includes(ref(oldId)));
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
    fs.unlinkSync(path.join(journal.writers, hex(12)));
    sweep();
    assert.ok(!fs.existsSync(dir));
    assert.ok(!pins(store).includes(ref(oldId)));
    assert.equal(withAuthority.releaseReservation({ carrier }).released, true);
});

test('settled private writer stages expire without following a symlink or stalling on replaced stages', async t => {
    const { sweepAgentUpdateHistory } = await import('../../cli/commands/agentUpdate/retention.mjs');
    const { root, area, repo, store, tree, withAuthority } = fixture(t);
    const [fileOp, symlinkOp, changedOp, unknownOp, ordinaryOp, peerOp, active] = [30, 31, 32, 33, 34, 35, 36].map(hex);
    const missingBirth = hex(38);
    const old = Date.now() - 8 * day;
    const operations = path.join(area, 'operations');
    const outside = path.join(repo, 'sentinel');
    fs.writeFileSync(outside, 'keep');
    const terminal = { ok: true, exit: 0, outcome: 'released' };
    for (const id of [fileOp, symlinkOp, changedOp, unknownOp, ordinaryOp, peerOp, missingBirth]) {
        store.run(['update-ref', ref(id), tree]);
        const journal = operationStore(root, id);
        journal.initialize();
        journal.write({ opId: id, terminal, ...(id === changedOp && {
            otherSources: { peer: { snapshotRef: ref(peerOp) } },
        }) });
        fs.utimesSync(path.join(operations, id, 'journal.json'), old / 1000, old / 1000);
        if (id === ordinaryOp || id === peerOp) continue;
        const writer = path.join(journal.writers, hex(37));
        fs.mkdirSync(writer, { mode: 0o700 });
        const name = 'stage-0-a1b2c3d4e5f6';
        const stage = path.join(writer, name);
        if (id === symlinkOp) fs.symlinkSync(outside, stage);
        else fs.writeFileSync(stage, 'image', { mode: id === fileOp ? 0o755 : 0o644 });
        const { dev, ino, birthtimeNs } = fs.lstatSync(stage, { bigint: true });
        const created = `{"event":"created","step":"temp","index":0,"staged":"${name}","identity":[${dev},${ino},${id === missingBirth ? null : birthtimeNs}]}\n`;
        fs.writeFileSync(path.join(writer, 'journal.jsonl'),
            '{"event":"prepared","paths":["YQ=="]}\n' + (id === unknownOp ? '' : created), { mode: 0o600 });
        if (id === changedOp) {
            fs.renameSync(stage, path.join(repo, 'previous-stage'));
            fs.writeFileSync(stage, 'replacement', { mode: 0o600 });
        }
    }
    const carrier = await withAuthority.acquireReservation({ kind: 'agent-update', opId: active });
    const sweep = () => sweepAgentUpdateHistory(root, { opId: active, withAuthority });
    sweep();
    sweep();
    assert.deepEqual(pins(store), [changedOp, unknownOp, peerOp, missingBirth].map(ref));
    assert.deepEqual(fs.readdirSync(operations).sort(), [changedOp, unknownOp, peerOp, missingBirth].sort());
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
    assert.equal(withAuthority.releaseReservation({ carrier }).released, true);
});

test('proved legacy rollbacks expire despite old dependency receipts, and unfinished writers remain', async t => {
    const { inspectAgentUpdateRetentionOperation, sweepAgentUpdateHistory } =
        await import('../../cli/commands/agentUpdate/retention.mjs');
    const { root, store, area, tree, withAuthority } = fixture(t);
    const [recovered, unfinished, noJournal, current, corrupt, transient] = [21, 22, 23, 24, 26, 27].map(hex);
    const now = Math.floor(Date.now() / 1000) * 1000;
    const stale = (now - 8 * day) / 1000;
    function opPath(id) { return path.join(area, 'operations', id); }
    for (const id of [recovered, unfinished, noJournal, corrupt, transient]) {
        const operation = operationStore(root, id);
        operation.initialize();
        store.run(['update-ref', ref(id), tree]);
        if (id === noJournal) {
            fs.utimesSync(opPath(id), stale, stale);
            continue;
        }
        const terminal = id === corrupt ? { ...restored, ok: true }
            : id === transient ? { ok: false, exit: 1, outcome: 'running' } : restored;
        operation.write({ opId: id, terminal,
            ...(id === recovered && { pendingDependency: 'repo/temporary', pendingIdentity: { instanceId: 'prior' } }),
            ...(id === unfinished && { pendingWriter: { opId: hex(25), role: 'restore' } }) });
        fs.utimesSync(path.join(opPath(id), 'journal.json'), stale, stale);
    }
    const snapshot = inspectAgentUpdateRetentionOperation(root, recovered, { snapshot: true });
    assert.equal(snapshot.status, 'terminal');
    assert.equal(snapshot.revalidate(), true);
    assert.equal(inspectAgentUpdateRetentionOperation(root, unfinished), 'unfinished');
    assert.equal(inspectAgentUpdateRetentionOperation(root, corrupt), 'unfinished');
    assert.equal(inspectAgentUpdateRetentionOperation(root, transient), 'unfinished');
    const carrier = await withAuthority.acquireReservation({ kind: 'agent-update', opId: current });
    sweepAgentUpdateHistory(root, { opId: current, withAuthority, now });
    assert.deepEqual(pins(store), [unfinished, corrupt, transient].map(ref));
    assert.ok(!fs.existsSync(opPath(recovered)));
    assert.ok(!fs.existsSync(opPath(noJournal)));
    assert.equal(snapshot.revalidate(), false);
    assert.equal(withAuthority.releaseReservation({ carrier }).released, true);
});

test('preview pins peel a raw capture commit and compare-and-delete its observed ref value', async t => {
    const { retirePreviewCapture } = await import('../../cli/commands/agentUpdate/retention.mjs');
    const { store, tree } = fixture(t);
    const commit = object(store, tree);
    const next = object(store, tree, 'another capture');
    const id = hex(1);
    const mine = { id, store, projectedTree: tree };
    store.run(['update-ref', ref(id), commit]);
    const changed = {
        run(args) {
            if (args[0] === 'update-ref') store.run(['update-ref', ref(id), next]);
            return store.run(args);
        },
    };
    retirePreviewCapture({ previewCapture: { ...mine, store: changed } });
    assert.equal(store.run(['rev-parse', ref(id)]).toString().trim(), next);
    retirePreviewCapture({ previewCapture: mine });
    assert.ok(!pins(store).includes(ref(id)));
});

test('a failing writable preview releases the unique capture pin it published', async t => {
    const { root, store, tree, repo } = fixture(t);
    const operationId = hex(1);
    const commit = object(store, tree);
    const prior = object(store, tree, 'existing live operation');
    store.run(['update-ref', ref(operationId), prior]);
    const failure = Error('fixture_capture_failed');
    await assert.rejects(() => prepareAgentUpdate({ repo: 'repo', agent: 'worker', workspaceRoot: root,
        operationId, preview: true }, {
        readRegistered: () => [],
        resolveSource: () => ({ name: 'repo', path: repo }),
        readRegistry: () => ({}),
        readRouting: () => ({}),
        capture(_entry, { ref: name }) {
            store.run(['update-ref', name, commit]);
            throw failure;
        },
    }), failure);
    assert.deepEqual(pins(store), [ref(operationId)]);
    assert.equal(store.run(['rev-parse', ref(operationId)]).toString().trim(), prior);
});
