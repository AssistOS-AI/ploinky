import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodingSessionMetadata } from '../../cli/server/webtty/codingSessionMetadata.mjs';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-metadata-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, store: new CodingSessionMetadata(root) };
}

test('last user follows authenticated names and native binding across restarts', t => {
    const { root, store } = fixture(t);
    assert.deepEqual(store.read(), {});
    assert.equal(fs.existsSync(path.join(root, '.ploinky')), false);
    const session = { id: 'terminal', cwdRelative: 'project', profile: { provider: 'provider', id: 'robot.default.claude.p-launch' } };
    store.used(session, { user: { name: 'Ana Popescu', username: 'ana', token: 'secret' } });
    store.bind(session, 'native');
    store.used(session, { user: { displayName: 'Maria Ionescu', username: 'maria' } }, 'native');
    const saved = new CodingSessionMetadata(root).read();
    assert.equal(saved[store.sessionKey(session, 'native')].lastUsedBy, 'Maria Ionescu');
    assert.equal(saved[store.sessionKey(session)], undefined);
    assert.equal(JSON.stringify(saved).includes('secret'), false);
});

test('late native binding migrates an archived snapshot without losing the archive', t => {
    const { store } = fixture(t);
    const session = { id: 'terminal', cwdRelative: 'project', profile: { provider: 'provider', id: 'robot.default.claude.p-launch' } };
    store.put(store.sessionKey(session), { archivedAt: 123, kind: 'session', snapshot: { id: 'terminal', resumable: false } });
    store.bind(session, 'native');
    const saved = store.read();
    assert.equal(Object.keys(saved).length, 1);
    assert.equal(saved[store.sessionKey(session, 'native')].archivedAt, 123);
    assert.deepEqual(saved[store.sessionKey(session, 'native')].snapshot, { id: 'native', resumable: true });
});

test('metadata refuses symlinked state and leaves unrelated files intact', t => {
    const { root, store } = fixture(t);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, '.ploinky'));
    assert.throws(() => store.put('key', {}), /Invalid/);
    fs.unlinkSync(path.join(root, '.ploinky'));
    fs.mkdirSync(path.join(root, '.ploinky'));
    fs.writeFileSync(path.join(outside, 'data'), 'untouched');
    fs.symlinkSync(path.join(outside, 'data'), store.file);
    assert.throws(() => store.put('key', {}));
    assert.equal(fs.readFileSync(path.join(outside, 'data'), 'utf8'), 'untouched');
});

test('last user survives an empty launch and moves to native history after the first prompt', t => {
    const { store } = fixture(t);
    const session = { id: 'terminal', cwdRelative: 'project', profile: { provider: 'provider', id: 'robot.default.omp.p-launch' } };
    store.used(session, { user: { name: 'Ana' } });
    store.bind(session, 'pending-launch');
    session.codingSessionId = 'pending-launch';
    assert.equal(store.read()[store.sessionKey(session)].lastUsedBy, 'Ana');
    store.bind(session, 'native');
    session.codingNativeSessionId = 'native';
    store.used(session, { user: { name: 'Maria' } });
    assert.equal(store.read()[store.sessionKey(session, 'native')].lastUsedBy, 'Maria');
    assert.equal(store.read()[store.sessionKey(session)], undefined);
});
