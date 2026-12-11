import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyLocation, prepareProtectedOrigins, runFileLocation } from '../../cli/server/workspaceProcesses/locations.mjs';

const b = (s) => Buffer.from(s).toString('base64');
const origin = (deviceId, root, fs = 'ext4', bindIdentity = { dev: '1', ino: '1' }) =>
    ({ deviceId, rootB64: b(root), fsTypeB64: b(fs), bindIdentity });
const opened = (value, point = '/code') => ({ ...value, point, pointB64: b(point), fstype: Buffer.from(value.fsTypeB64, 'base64').toString(), generation: 1, ownTableHash: 'h' });
const container = (origins, overrides = {}) => ({ mounts: [], mountProof: { complete: true, generation: 1, ownTableHash: 'h', protectedOrigins: origins, ...overrides } });

test('prepared catalogs preserve live classification and restriction semantics', () => {
    const catalogs = [[], [origin('1:1', '/secret')], [origin('1:1', '/secret'), { deviceId: 'bad' }],
        [origin('1:1', '/secret', 'tmpfs', { dev: '9', ino: '3' })]];
    const mounts = [opened(origin('1:1', '/secret/child')), opened(origin('1:1', '/secrets')),
        opened(origin('1:2', '/else', 'ext4', { dev: '9', ino: '3' })), opened(origin('1:1', '/')),
        opened(origin('1:1', Buffer.from([47, 255]))), opened(origin('1:1', '/secret'), '/run/ploinky')];
    for (const entries of catalogs) for (const proof of [{}, { complete: false }, { privateRootOnly: true, complete: false }]) {
        const live = container(entries, proof), prepared = container(prepareProtectedOrigins(entries), proof);
        for (const mount of mounts) for (const m of [mount, { ...mount, generation: 2 }, { ...mount, pointB64: 'bad' }]) {
            assert.equal(classifyLocation(m, prepared), classifyLocation(m, live));
            assert.equal(runFileLocation(m, prepared), runFileLocation(m, live));
        }
    }
});

test('malformed entries block classification while valid entries still restrict, and data aliases take precedence', () => {
    const secret = origin('1:1', '/secret');
    const entries = prepareProtectedOrigins([secret, { deviceId: 'bad' }]);
    const mount = opened(origin('1:1', '/secret/child'));
    assert.equal(classifyLocation(mount, container(entries)), 'unverified');
    assert.equal(runFileLocation(mount, container(entries)), 'ploinky-run');
    const data = origin('2:1', '/data', 'ext4', { dev: '2', ino: '2' });
    const alias = opened(data);
    const proof = container(prepareProtectedOrigins([secret]));
    proof.mounts = [{ target: '/code', source: '/code', runtimeBind: true, origin: data, bindIdentity: data.bindIdentity },
        { target: '/data', source: '/data', runtimeBind: false, origin: data, bindIdentity: data.bindIdentity }];
    assert.equal(classifyLocation(alias, proof), 'data-volume');
});

test('prepared entries are defensive copies and mutable inputs are never cached', () => {
    const entries = [origin('1:1', '/secret', 'ext4', { dev: '9', ino: '3' })];
    const snapshot = prepareProtectedOrigins(entries);
    const live = container(entries), prepared = container(snapshot);
    const mount = opened(origin('1:2', '/other', 'ext4', { dev: '9', ino: '3' }));
    assert.equal(runFileLocation(mount, live), 'ploinky-run');
    entries[0].bindIdentity.ino = '4';
    assert.equal(runFileLocation(mount, live), null);
    assert.equal(runFileLocation(mount, prepared), 'ploinky-run');
    entries[0].deviceId = '1:2'; entries[0].rootB64 = b('/other');
    assert.equal(runFileLocation(mount, live), 'ploinky-run');
    entries[0].rootB64 = 'invalid';
    assert.equal(classifyLocation(mount, live), 'unverified');
    assert.equal(runFileLocation(mount, live), null);
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot[0]) && Object.isFrozen(snapshot[0].bindIdentity));
});
