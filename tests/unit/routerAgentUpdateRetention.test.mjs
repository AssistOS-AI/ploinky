import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { operationStore } from '../../cli/commands/agentUpdate/store.mjs';
import { createAgentUpdateFiles } from '../../cli/server/agentUpdateOperationFiles.mjs';
import { createMutationAdmission } from '../../cli/utils/runtime/mutationAdmission.mjs';

const now = 1_800_000_000_000;
const sevenDays = 7 * 24 * 60 * 60 * 1000;
const hour = 60 * 60 * 1000;
const caller = 'test-caller';
const owner = { pid: 12, start: 'worker', runtime: 'fixture' };
const terminal = { ok: true, exit: 0, outcome: 'succeeded' };

function fixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'router-update-retention-')));
    const dataDir = path.join(root, '.ploinky/data');
    const directory = path.join(dataDir, 'agent-updates/router-operations');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const authority = createMutationAdmission({ dataDir, leasePath: path.join(root, 'unused-lease'),
        identify: () => ({ scope: 'host', ownerScope: 'namespace', runtime: 'fixture', pid: 12, start: 'worker' }),
        ownerIsDead: () => false });
    const files = createAgentUpdateFiles(root, { withAuthority: authority, now: () => now });
    const file = (id, suffix) => path.join(directory, id + '.' + suffix + '.json');
    const rate = key => path.join(directory, 'rate-' + createHash('sha256').update(key).digest('hex') + '.json');
    const begin = id => files.begin(id, caller, { repo: 'test', agent: 'worker' }, {}, owner);
    const finish = (id, result = terminal, age = sevenDays + 2000) => {
        files.finish(id, result);
        fs.utimesSync(file(id, 'result'), (now - age) / 1000, (now - age) / 1000);
    };
    const journal = (id, contents) => {
        const store = operationStore(root, id);
        store.initialize();
        store.write({ opId: id, ...contents });
    };
    return { root, authority, files, file, rate, begin, finish, journal };
}

test('Router write retires only old matching terminal families and keeps exact cutoff and unfinished jobs', t => {
    const { files, file, begin, finish, journal } = fixture(t);
    const expired = '1'.repeat(32);
    const residue = '2'.repeat(32);
    const boundary = '3'.repeat(32);
    const requestOnly = '4'.repeat(32);
    const workerOnly = '5'.repeat(32);
    const handoff = '6'.repeat(32);
    const mismatched = '7'.repeat(32);
    for (const id of [expired, residue, boundary, requestOnly, workerOnly, handoff, mismatched]) begin(id);
    files.take(expired, owner);
    files.take(workerOnly, owner);
    const old = (now - sevenDays - 2000) / 1000;
    fs.utimesSync(file(workerOnly, 'worker'), old, old);
    fs.utimesSync(file(requestOnly, 'request'), old, old);
    finish(expired);
    finish(residue);
    fs.unlinkSync(file(residue, 'request'));
    finish(boundary, terminal, sevenDays);
    finish(handoff);
    journal(handoff, { hostEvidence: { rollback: false } });
    finish(mismatched);
    fs.writeFileSync(file(mismatched, 'request'), JSON.stringify({ operationId: expired }));

    begin('8'.repeat(32));

    assert.equal(files.read(expired, caller), null);
    assert.equal(fs.existsSync(file(expired, 'worker')), false);
    assert.equal(fs.existsSync(file(expired, 'result')), false);
    assert.equal(fs.existsSync(file(residue, 'result')), false);
    assert.deepEqual(files.read(boundary, caller).result, terminal);
    assert.equal(files.read(requestOnly, caller).result, null);
    assert.equal(files.read(workerOnly, caller).result, null);
    assert.deepEqual(files.read(handoff, caller).result, terminal);
    assert.equal(fs.existsSync(file(mismatched, 'request')), true);
    assert.equal(fs.existsSync(file(mismatched, 'result')), true);
});

test('Router keeps reserved and unrecovered results, and retires recovery output after proved settlement', async t => {
    const { authority, files, file, begin, finish, journal } = fixture(t);
    const settled = '1'.repeat(32);
    const recovering = '2'.repeat(32);
    const unrecovered = '3'.repeat(32);
    const lost = '4'.repeat(32);
    const badRecovery = '5'.repeat(32);
    for (const id of [settled, recovering, unrecovered, lost, badRecovery]) begin(id);
    const recovery = id => ({ ok: false, exit: 4, outcome: 'recovery-required', recoveryId: id });
    for (const id of [settled, recovering, unrecovered]) finish(id, recovery(id));
    finish(lost, { ok: false, exit: 1, outcome: 'agent_update_worker_lost', recoveryId: lost });
    finish(badRecovery, recovery(settled));
    for (const id of [settled, recovering, lost, badRecovery]) {
        journal(id, { terminal: { ok: false, exit: 3, outcome: 'rolled-back' } });
    }
    const carrier = await authority.acquireReservation({ kind: 'agent-update', opId: recovering, inspectLease: () => null });
    try {
        begin('6'.repeat(32));

        assert.equal(files.read(settled, caller), null);
        assert.equal(fs.existsSync(file(lost, 'result')), false);
        assert.deepEqual(files.read(recovering, caller).result, recovery(recovering));
        assert.deepEqual(files.read(unrecovered, caller).result, recovery(unrecovered));
        assert.deepEqual(files.read(badRecovery, caller).result, recovery(settled));
    } finally {
        authority.releaseReservation({ carrier });
    }
});

test('Router sweep parses history before locking and keeps files replaced before retirement', t => {
    const { root, authority, files, file, begin, finish, journal } = fixture(t);
    const lockFile = path.join(root, '.ploinky/data/admission.lock');
    const retire = '1'.repeat(32);
    const newerResult = '2'.repeat(32);
    const newerJournal = '3'.repeat(32);
    for (const id of [retire, newerResult, newerJournal]) begin(id);
    for (const id of [retire, newerResult, newerJournal]) finish(id, {
        ...terminal, toJSON() {
            assert.equal(fs.existsSync(lockFile), false);
            return { ...terminal, evidence: 'routerResultSnapshot'.repeat(2000) };
        },
    });
    journal(retire, { terminal, evidence: 'engineJournalSnapshot'.repeat(2000) });
    journal(newerJournal, { terminal });
    const reads = new Set();
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (target, ...args) => {
        const result = read(target, ...args);
        for (const marker of ['routerResultSnapshot', 'engineJournalSnapshot']) {
            if (!Buffer.isBuffer(result) || !result.includes(marker)) continue;
            reads.add(marker);
            assert.equal(fs.existsSync(lockFile), false);
        }
        return result;
    });

    const fresh = now / 1000;
    const old = (now - sevenDays - 2000) / 1000;
    const updates = [
        () => {
            files.finish(newerResult, { ...terminal, outcome: 'preview' });
            fs.utimesSync(file(newerResult, 'result'), old, old);
        },
        () => operationStore(root, newerJournal).write({ opId: newerJournal, hostEvidence: { rollback: true } }),
    ];
    const expiry = createAgentUpdateFiles(root, { now: () => now, withAuthority: {
        withAgentUpdateRetentionLock(fn, options) {
            // Aging the other family later below isolates each pre-lock update
            // from the inventory and revalidation of the unrelated family.
            updates.shift()?.();
            return authority.withAgentUpdateRetentionLock(fn, options);
        },
    } });
    fs.utimesSync(file(retire, 'result'), fresh, fresh);
    fs.utimesSync(file(newerJournal, 'result'), fresh, fresh);
    expiry.sweep();
    assert.deepEqual(files.read(newerResult, caller).result, { ...terminal, outcome: 'preview' });
    fs.utimesSync(file(newerResult, 'result'), fresh, fresh);
    fs.utimesSync(file(newerJournal, 'result'), old, old);
    expiry.sweep();
    fs.utimesSync(file(retire, 'result'), old, old);
    expiry.sweep();

    assert.equal(files.read(retire, caller), null);
    assert.equal(fs.existsSync(file(newerJournal, 'result')), true);
    assert.deepEqual(reads, new Set(['routerResultSnapshot', 'engineJournalSnapshot']));
});

test('quota writes remove exactly stale foreign buckets and keep active, malformed and linked records', t => {
    const { files, rate } = fixture(t);
    assert.equal(files.takeRate('expired', now - hour), true);
    assert.equal(files.takeRate('active', now - hour + 2000), true);
    fs.writeFileSync(rate('malformed'), '{', { mode: 0o600 });
    fs.symlinkSync(rate('active'), rate('symlink'));
    fs.linkSync(rate('active'), rate('hardlink'));
    const unknown = path.join(path.dirname(rate('active')), 'rate-unrelated.json');
    fs.writeFileSync(unknown, JSON.stringify({ requests: [] }), { mode: 0o600 });

    assert.equal(files.takeRate(caller, now), true);

    assert.equal(fs.existsSync(rate('expired')), false);
    assert.equal(fs.readFileSync(rate('active'), 'utf8'), JSON.stringify({ requests: [now - hour + 2000] }));
    assert.equal(fs.readFileSync(rate('malformed'), 'utf8'), '{');
    assert.equal(fs.lstatSync(rate('symlink')).isSymbolicLink(), true);
    assert.equal(fs.statSync(rate('hardlink')).nlink, 2);
    assert.equal(fs.existsSync(unknown), true);
    assert.equal(files.takeRate(caller, now + hour), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(rate(caller))), { requests: [now + hour] });
});

// Pause the first writer after reading its bucket, and let the second either
// reach the shared lock or read the same bucket if the lock is missing.
function rateWorker({ root, time, gate, pause }) {
    const source = `
        const fs = require('node:fs');
        const path = require('node:path');
        const { workerData, parentPort } = require('node:worker_threads');
        const { moduleUrl, root, caller, time, gate, pause } = workerData;
        const load = fs.readFileSync;
        const link = fs.linkSync;
        let signaled = false;
        function signal() {
            if (signaled) return;
            signaled = true;
            parentPort.postMessage('contended');
        }
        fs.readFileSync = (fd, ...args) => {
            const data = load(fd, ...args);
            if (typeof fd === 'number' && Buffer.isBuffer(data) && data.toString().startsWith('{"requests":')) {
                signal();
                if (pause) Atomics.wait(gate, 0, 0, 10_000);
            }
            return data;
        };
        fs.linkSync = (source, dest) => {
            if (!pause && path.basename(dest) === 'admission.lock') signal();
            return link(source, dest);
        };
        import(moduleUrl).then(({ createAgentUpdateFiles }) => {
            const files = createAgentUpdateFiles(root);
            function attempt(retries) {
                try { parentPort.postMessage(files.takeRate(caller, time)); }
                catch (error) {
                    if (error.code !== 'PLOINKY_ADMISSION_LOCK_TIMEOUT' || retries === 0) throw error;
                    setTimeout(attempt, 10, retries - 1);
                }
            }
            parentPort.postMessage('ready');
            parentPort.once('message', () => attempt(20));
        }).catch(error => { throw error; });
    `;
    const moduleUrl = new URL('../../cli/server/agentUpdateOperationFiles.mjs', import.meta.url).href;
    return new Worker(source, { eval: true, workerData: { moduleUrl, root, caller, time, gate, pause } });
}

test('overlapping Router writers preserve all 60 accepted quota increments', { timeout: 15_000 }, async t => {
    const { files, rate, root } = fixture(t);
    assert.equal(files.takeRate(caller, now), true);
    const previousRequests = Array(58).fill(now);
    fs.writeFileSync(rate(caller), JSON.stringify({ requests: previousRequests }));
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const first = rateWorker({ root, time: now + 1, gate, pause: true });
    const second = rateWorker({ root, time: now + 2, gate, pause: false });
    t.after(() => Promise.all([first.terminate(), second.terminate()]));
    await Promise.all([once(first, 'message'), once(second, 'message')]);
    let next = once(first, 'message');
    first.postMessage('go');
    assert.deepEqual(await next, ['contended']);
    const firstDone = once(first, 'message');
    next = once(second, 'message');
    second.postMessage('go');
    assert.deepEqual(await next, ['contended']);
    const secondDone = once(second, 'message');
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    assert.deepEqual(await Promise.all([firstDone, secondDone]), [[true], [true]]);
    assert.deepEqual(JSON.parse(fs.readFileSync(rate(caller))), { requests: [...previousRequests, now + 1, now + 2] });
    assert.equal(files.takeRate(caller, now + 3), false);
});
