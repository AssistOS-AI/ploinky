import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseUpdateRequest } from '../../cli/commands/updateRequest.js';
import { createMutationAdmission } from '../../cli/utils/runtime/mutationAdmission.mjs';

const baseline = { projectedTree: 'a'.repeat(40), deployedGeneration: 'g1' };
const deployed = { projectedTree: 'b'.repeat(40), deployedGeneration: 'g2' };
const head = { projectedTree: 'c'.repeat(40) };

test('newer deploy with the same instances does not use an older rollback baseline', async () => {
    const { selectRollbackTarget } = await import('../../cli/commands/agentUpdate/rollbackTarget.mjs');
    assert.equal(selectRollbackTarget({ baseline, baselineValid: true, deployed, head }), deployed);
    assert.equal(selectRollbackTarget({ baseline: { ...baseline, deployedGeneration: 'g2' }, baselineValid: true,
        deployed, head }).projectedTree, baseline.projectedTree);
    assert.equal(selectRollbackTarget({ baselineValid: false, head }), head);
    assert.throws(() => selectRollbackTarget({ baselineValid: false }), /no_rollback_target/);
});

test('rollback preflight rejects a missing blob including a path unchanged by the candidate', async () => {
    const { verifyTreeBlobs } = await import('../../cli/commands/agentUpdate/rollbackTarget.mjs');
    const oid = 'd'.repeat(40);
    const store = { listTree: () => [{ name: Buffer.from('alpha/main'), mode: '100644', oid }],
        run(args, input) {
            assert.equal(args[0], 'cat-file');
            assert.equal(input, oid + '\n');
            return Buffer.from(oid + ' missing\n');
        } };
    assert.throws(() => verifyTreeBlobs(store, baseline), /rollback_blob_missing/);
});

// Darwin lacks /proc/self/fd. Map just the fixture's descriptor-relative
// lookups to its temporary tree while still using the filesystem for no-follow
// opens, lstat, fstat and reads. Linux runs the native descriptor lookups.
function fixtureDescriptorPaths(t, root) {
    if (process.platform === 'linux') return;
    const opened = new Map();
    const expand = filename => {
        const match = /^\/proc\/self\/fd\/(\d+)(?:\/(.*))?$/u.exec(String(filename));
        const dir = match && opened.get(Number(match[1]));
        return dir ? path.join(dir, match[2] || '') : filename;
    };
    const { openSync, closeSync, lstatSync, readFileSync } = fs;
    t.mock.method(fs, 'openSync', (filename, ...args) => {
        const real = expand(filename);
        const fd = openSync(real, ...args);
        if (typeof real === 'string' && (real === root || real.startsWith(root + path.sep))) opened.set(fd, real);
        return fd;
    });
    t.mock.method(fs, 'closeSync', fd => {
        opened.delete(fd);
        return closeSync(fd);
    });
    t.mock.method(fs, 'lstatSync', (filename, ...args) => lstatSync(expand(filename), ...args));
    t.mock.method(fs, 'readFileSync', (filename, ...args) => {
        const match = /^\/proc\/self\/fdinfo\/(\d+)$/u.exec(String(filename));
        if (match && opened.has(Number(match[1]))) return 'mnt_id:\t1\n';
        return readFileSync(filename, ...args);
    });
}

function patchFixture(t, opId) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-patch-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fixtureDescriptorPaths(t, root);
    const dataDir = path.join(root, '.ploinky/data');
    const checkout = path.join(root, 'repo');
    const git = path.join(checkout, '.git');
    const patchDir = path.join(git, 'ploinky-failed');
    const patchPath = path.join(patchDir, opId + '.patch');
    const patchBytes = Buffer.from([0, 0xff, 0x0a, 0x0d]);
    fs.mkdirSync(git, { recursive: true });

    const calls = [];
    const snapshot = (tree, oid) => ({ projectedTree: tree, entries: [{ path: Buffer.from('alpha/main'), oid, mode: '100644' }] });
    const candidate = snapshot('c'.repeat(40), '1'.repeat(40));
    const live = snapshot('b'.repeat(40), '2'.repeat(40));
    const rollback = snapshot('a'.repeat(40), '3'.repeat(40));
    const store = { run(args) {
        calls.push([...args]);
        return args[0] === 'diff' ? patchBytes : Buffer.from(args.at(-1));
    } };
    let capture = live;
    const writes = [];
    const ctx = { prep: { candidate, rollback, live, workspaceRoot: root, entry: { name: 'repo', path: checkout }, store },
        opId, journal: { writers: '/private/writers' }, record: {},
        save(fields) { Object.assign(this.record, fields); }, event(type) { calls.push([type]); },
        api: { readLive: async () => capture, applyDelta: async request => {
            const [change] = request.changes;
            const { before, after } = change;
            if (before.type === after.type && (after.type === 'absent' || (before.mode === after.mode
                && before.data.equals(after.data) && (after.actualMode === undefined || before.actualMode === after.actualMode)))) {
                return { exit: 1, code: 'invalid_writer_request' };
            }
            if (!request.dryRun) writes.push(request);
            if (String(change.path).startsWith('.git/')) {
                assert.equal(path.join(checkout, String(change.path)), patchPath);
                const existing = fs.lstatSync(patchPath, { throwIfNoEntry: false });
                const matches = change.before.type === 'absent' ? !existing : existing?.isFile()
                    && change.before.actualMode === (existing.mode & 0o777) && change.before.data.equals(fs.readFileSync(patchPath));
                if (!matches) return { exit: 1, code: 'content_changed' };
                assert.equal(request.dryRun, undefined);
                fs.mkdirSync(patchDir, { recursive: true });
                fs.writeFileSync(patchPath, change.after.data, { flag: existing ? 'w' : 'wx', mode: change.after.mode });
                fs.chmodSync(patchPath, change.after.mode);
            } else if (!request.dryRun) {
                capture = change.after.data.equals(Buffer.from(rollback.entries[0].oid)) ? rollback : candidate;
            }
            return { exit: 0 };
        } } };
    return { root, dataDir, ctx, calls, writes, candidate, live, rollback, git, patchDir, patchPath, patchBytes };
}

test('a failed pull preserves its candidate, the later same-path edit and one binary patch across repeated rollback', async t => {
    const { restoreMaterial } = await import('../../cli/commands/agentUpdate/material.mjs');
    const { ctx, calls, writes, candidate, live, rollback, patchDir, patchPath, patchBytes } = patchFixture(t, 'd'.repeat(32));
    assert.equal(fs.existsSync(patchDir), false);
    assert.equal(await restoreMaterial(ctx), rollback);
    const firstPatch = fs.statSync(patchPath, { bigint: true });
    assert.equal(firstPatch.mode & 0o7777n, 0o644n);
    assert.equal(await restoreMaterial(ctx), rollback);
    const samePatch = fs.statSync(patchPath, { bigint: true });
    assert.equal(samePatch.ino, firstPatch.ino);
    assert.equal(samePatch.ctimeNs, firstPatch.ctimeNs);
    assert.deepEqual(fs.readFileSync(patchPath), patchBytes);
    assert.equal(writes.length, 2);
    assert.deepEqual(calls[0], ['update-ref', 'refs/ploinky/failed/' + ctx.opId + '/candidate', candidate.projectedTree]);
    assert.deepEqual(calls[1], ['update-ref', 'refs/ploinky/failed/' + ctx.opId + '/live', live.projectedTree]);
    assert.deepEqual(calls.find(([cmd]) => cmd === 'diff').slice(-3), [rollback.projectedTree, live.projectedTree, '--']);
    assert.equal(String(writes[0].changes[0].path), '.git/ploinky-failed/' + ctx.opId + '.patch');
    assert.deepEqual(writes[0].changes[0].after.data, patchBytes);
    assert.equal(String(writes[1].changes[0].before.data), live.entries[0].oid);
    assert.equal(String(writes[1].changes[0].after.data), rollback.entries[0].oid);
    assert.deepEqual(calls.at(-1), ['restore-applied']);
});

test('rollback replaces differing patch bytes with an exact before-image and leaves equal bytes alone', async t => {
    const { restoreMaterial } = await import('../../cli/commands/agentUpdate/material.mjs');
    const { ctx, writes, patchDir, patchPath, patchBytes, rollback } = patchFixture(t, '1'.repeat(32));
    fs.mkdirSync(patchDir);
    const changedBytes = Buffer.from([1, 0xff, 0x0a, 0x0d]);
    fs.writeFileSync(patchPath, changedBytes, { mode: 0o600 });
    assert.equal(await restoreMaterial(ctx), rollback);
    assert.deepEqual(writes[0].changes[0].before, { type: 'file', data: changedBytes, mode: 0o644, actualMode: 0o600 });
    assert.deepEqual(fs.readFileSync(patchPath), patchBytes);
    const count = writes.length;
    fs.chmodSync(patchPath, 0o600);
    assert.equal(await restoreMaterial(ctx), rollback);
    assert.equal(writes.length, count);
    assert.equal(fs.statSync(patchPath).mode & 0o7777, 0o600);
});

test('rollback refuses symlinked patch paths and leaves the target untouched', async t => {
    const { restoreMaterial } = await import('../../cli/commands/agentUpdate/material.mjs');
    const { root, ctx, git, patchDir, patchPath, patchBytes } = patchFixture(t, '2'.repeat(32));
    const writer = t.mock.method(ctx.api, 'applyDelta');
    const unrelated = path.join(root, 'unrelated');
    const foreignPatch = path.join(unrelated, path.basename(patchPath));
    fs.mkdirSync(unrelated);
    fs.writeFileSync(foreignPatch, patchBytes, { mode: 0o644 });
    fs.chmodSync(foreignPatch, 0o644);
    fs.mkdirSync(patchDir);
    fs.symlinkSync(foreignPatch, patchPath);
    await assert.rejects(restoreMaterial(ctx), { message: 'recovery_patch_changed', recoveryRequired: true });
    assert.equal(fs.readlinkSync(patchPath), foreignPatch);
    fs.unlinkSync(patchPath);
    fs.rmdirSync(patchDir);
    fs.symlinkSync(unrelated, patchDir);
    await assert.rejects(restoreMaterial(ctx), { message: 'recovery_patch_changed', recoveryRequired: true });
    assert.equal(fs.readlinkSync(patchDir), unrelated);
    fs.unlinkSync(patchDir);
    fs.rmdirSync(git);
    fs.symlinkSync(unrelated, git);
    await assert.rejects(restoreMaterial(ctx), { message: 'recovery_patch_changed', recoveryRequired: true });
    assert.equal(fs.readlinkSync(git), unrelated);
    assert.deepEqual(fs.readFileSync(foreignPatch), patchBytes);
    assert.equal(writer.mock.callCount(), 0);
});

test('rollback refuses when the patch binding changes during its read', async t => {
    const { restoreMaterial } = await import('../../cli/commands/agentUpdate/material.mjs');
    const { ctx, patchDir, patchPath, patchBytes } = patchFixture(t, '3'.repeat(32));
    const writer = t.mock.method(ctx.api, 'applyDelta');
    fs.mkdirSync(patchDir);
    fs.writeFileSync(patchPath, patchBytes, { mode: 0o644 });
    fs.chmodSync(patchPath, 0o644);
    const original = fs.statSync(patchPath, { bigint: true });
    const read = fs.readSync;
    const detached = patchPath + '.old';
    t.mock.method(fs, 'readSync', (fd, ...args) => {
        if (fs.fstatSync(fd, { bigint: true }).ino === original.ino && !fs.existsSync(detached)) {
            fs.renameSync(patchPath, detached);
            fs.writeFileSync(patchPath, patchBytes, { mode: 0o644 });
            fs.chmodSync(patchPath, 0o644);
        }
        return read(fd, ...args);
    });
    await assert.rejects(restoreMaterial(ctx), { message: 'recovery_patch_changed', recoveryRequired: true });
    assert.equal(fs.statSync(detached, { bigint: true }).ino, original.ino);
    assert.notEqual(fs.statSync(patchPath, { bigint: true }).ino, original.ino);
    assert.equal(writer.mock.callCount(), 0);
});

test('rollback leaves patch publication to the writer if the patch directory is missing', async t => {
    const { restoreMaterial } = await import('../../cli/commands/agentUpdate/material.mjs');
    const { ctx, writes, patchDir, patchPath, patchBytes } = patchFixture(t, '4'.repeat(32));
    const applyDelta = ctx.api.applyDelta;
    const replacement = Buffer.from('arrived before CAS');
    const writer = t.mock.method(ctx.api, 'applyDelta', request => {
        assert.equal(request.dryRun, undefined);
        assert.equal(fs.existsSync(patchDir), false);
        assert.deepEqual(request.changes[0].before, { type: 'absent' });
        assert.deepEqual(request.changes[0].after.data, patchBytes);
        fs.mkdirSync(patchDir);
        fs.writeFileSync(patchPath, replacement);
        return applyDelta(request);
    });
    await assert.rejects(restoreMaterial(ctx), { message: 'content_changed' });
    assert.deepEqual(fs.readFileSync(patchPath), replacement);
    assert.equal(writer.mock.callCount(), 1);
    assert.equal(writes.length, 1);
});

test('patched rollback can settle through the typed recover command after the first rollback restart fails', async t => {
    const { runAgentUpdate } = await import('../../cli/commands/agentUpdate/runner.mjs');
    const { runAgentUpdateCommand } = await import('../../cli/commands/agentUpdate/command.mjs');
    const opId = 'e'.repeat(32);
    const { root, dataDir, ctx, writes, candidate, rollback, patchPath, patchBytes } = patchFixture(t, opId);
    const dead = new Set();
    let ownerPid = 12;
    const authority = createMutationAdmission({ dataDir, leasePath: path.join(root, 'unused-lease'),
        identify: () => ({ scope: 'host', ownerScope: 'namespace', runtime: 'fixture', pid: ownerPid, start: String(ownerPid) }),
        ownerIsDead: owner => dead.has(owner.pid) });
    const original = { alpha: { instanceId: 'alpha', enableGeneration: '1', containerId: 'old', imageId: 'old-image' } };
    let current = structuredClone(original);
    let restarts = 0;
    const restartsFrom = [];
    const images = { running: { alpha: 'old-image' }, selected: { alpha: 'new-image' } };
    const plan = { kind: 'targeted', instances: ['alpha'], missingDependencies: [],
        boundInputs: { runtimeIdentities: original, images } };
    const services = { workspaceRoot: root, inspectLease: () => null, admission: authority, api: {
        ...ctx.api,
        plan: request => Object.assign(ctx.prep, { repo: 'repo', request, plan, instanceRepos: { alpha: 'repo' } }),
        display: () => ({ kind: plan.kind, instances: plan.instances }),
        verify: () => {}, verifyConsumer: () => {}, verifyMaterial: () => {},
        resumePreparation: () => ctx.prep,
        observe: () => structuredClone(current), readPolicy: () => [], restorePolicy: () => {},
        async restart({ beforeDowntime, beforeStart, images: expected }) {
            restarts++;
            await beforeDowntime();
            await beforeStart({ key: 'alpha' });
            restartsFrom.push((await ctx.api.readLive()).projectedTree);
            if (restarts < 3) throw new Error(restarts === 1 ? 'readiness_failed' : 'rollback_readiness_failed');
            current = { alpha: { ...original.alpha, containerId: 'restored', imageId: expected.alpha } };
        },
    } };
    const initial = await runAgentUpdate({ repo: 'repo', agent: 'alpha', operationId: opId, requestSource: 'cli' }, services);
    assert.equal(initial.exit, 4, JSON.stringify(initial));
    assert.deepEqual(initial.warnings, ['rollback_readiness_failed']);
    assert.equal(initial.recoveryId, opId);
    assert.equal(authority.showReservation().phase, 'recovery-required');
    assert.deepEqual(fs.readFileSync(patchPath), patchBytes);
    const firstPatch = fs.statSync(patchPath, { bigint: true });
    const writesAfterFirst = writes.length;
    dead.add(ownerPid++);
    const output = [];
    const exit = await runAgentUpdateCommand(parseUpdateRequest(['agent', '--recover', opId, '--json']), {
        workspaceRoot: root, env: {}, write: bytes => output.push(bytes),
        loadRunner: async () => ({ runAgentUpdate: request => runAgentUpdate(request, services) }),
    });
    assert.equal(exit, 3, output.join(''));
    assert.equal(JSON.parse(output.join('')).outcome, 'rolled-back');
    assert.equal(authority.showReservation(), null);
    assert.equal(writes.length, writesAfterFirst);
    assert.equal(fs.statSync(patchPath, { bigint: true }).ctimeNs, firstPatch.ctimeNs);
    assert.deepEqual(fs.readFileSync(patchPath), patchBytes);
    assert.deepEqual(restartsFrom, [candidate.projectedTree, rollback.projectedTree, rollback.projectedTree]);
});
