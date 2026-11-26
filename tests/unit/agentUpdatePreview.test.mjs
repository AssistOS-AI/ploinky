import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentUpdateCommand } from '../../cli/commands/agentUpdate/command.mjs';
import { runAgentUpdate } from '../../cli/commands/agentUpdate/runner.mjs';
import { parseUpdateRequest } from '../../cli/commands/updateRequest.js';
import { createPrivateStore } from '../../cli/utils/editableRepos/privateStore.mjs';

function fixture(t) {
    const workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preview-')));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspaceRoot, '.ploinky'), { mode: 0o700 });
    const store = createPrivateStore('sample', { workspaceRoot });
    function tree(files) {
        const records = files.map(([name, oid, mode = '100644']) =>
            Buffer.concat([Buffer.from(`${mode} blob ${oid}\t`), Buffer.from(name), Buffer.alloc(1)]));
        return { projectedTree: store.run(['mktree', '-z'], Buffer.concat(records)).toString().trim() };
    }
    async function preview({ reference, live, candidate, noWrite = false }) {
        const args = ['agent', 'sample/worker', '--plan', '--json'];
        if (noWrite) args.push('--no-write');
        let json;
        const prep = { repo: 'sample', agent: 'worker', plan: { kind: 'targeted' }, workspaceRoot,
            reference, live, candidate, store, noWrite };
        const exit = await runAgentUpdateCommand(parseUpdateRequest(args), {
            workspaceRoot, write: text => { json = JSON.parse(text); },
            loadRunner: async () => ({ runAgentUpdate: request => runAgentUpdate(request, {
                workspaceRoot, api: { plan: () => prep }, admission: { withMutationClaim: (_, fn) => fn() },
            }) }),
        });
        assert.equal(exit, 0, JSON.stringify(json));
        return json.plan;
    }
    return { store, tree, preview, workspaceRoot,
        blob: data => store.run(['hash-object', '-w', '--stdin'], data).toString().trim() };
}

test('writable and read-only previews list the same projected A, M, D and T changes', async t => {
    const f = fixture(t);
    f.store.init();
    const old = f.blob('original');
    const next = f.blob('replacement');
    const name = 'added\tfile\n雪';
    const reference = f.tree([['deleted', old], ['edited', old], ['link', old]]);
    const rawName = Buffer.from([0x72, 0xff]);
    const literal = '"r\\377"';
    const candidate = f.tree([[name, next], ['edited', next], ['link', old, '120000'], [rawName, next], [literal, next]]);
    const expected = [
        { path: JSON.stringify(literal), status: 'A' },
        { path: name, status: 'A' }, { path: 'deleted', status: 'D' },
        { path: 'edited', status: 'M' }, { path: 'link', status: 'T' },
        { path: '"r\\377"', status: 'A' },
    ];
    const input = { reference, live: candidate, candidate };
    const writable = await f.preview(input);
    assert.deepEqual(writable.changedPaths, expected);
    assert.equal(writable.changedPathsTruncated, false);
    const record = path.join(f.workspaceRoot, '.ploinky/data/agent-updates/prepared', writable.preparedId, 'record.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(record)).changedPaths, expected);
    const readOnly = await f.preview({ ...input, noWrite: true });
    assert.deepEqual(readOnly.changedPaths, expected);
    assert.equal(readOnly.preparedId, null);
    const unchanged = await f.preview({ live: candidate, candidate, noWrite: true });
    assert.deepEqual(unchanged.changedPaths, []);
});

test('a read-only preview distinguishes unavailable projected trees from an empty diff', async t => {
    const f = fixture(t);
    const missing = { projectedTree: 'f'.repeat(40) };
    const cold = await f.preview({ live: missing, candidate: missing, noWrite: true });
    assert.equal(cold.changedPathsUnavailable, true);
    assert.ok(!Object.hasOwn(cold, 'changedPaths'));
    assert.deepEqual(fs.readdirSync(path.join(f.workspaceRoot, '.ploinky')), []);
    f.store.init();
    const present = f.tree([]);
    for (const [live, candidate] of [[present, missing], [missing, present]]) {
        const plan = await f.preview({ live, candidate, noWrite: true });
        assert.equal(plan.changedPathsUnavailable, true);
        assert.ok(!Object.hasOwn(plan, 'changedPaths'));
    }
});

test('exactly 500 changed paths fit and the 501st sets the truncation flag', async t => {
    const f = fixture(t);
    f.store.init();
    const oid = f.blob('file');
    const files = Array.from({ length: 501 }, (_, i) => ['file-' + String(i).padStart(3, '0'), oid]);
    const live = f.tree([]);
    for (const count of [500, 501]) {
        const plan = await f.preview({ live, candidate: f.tree(files.slice(0, count)), noWrite: true });
        assert.deepEqual(plan.changedPaths, files.slice(0, 500).map(([path]) => ({ path, status: 'A' })));
        assert.equal(plan.changedPathsTruncated, count > 500);
    }
});
