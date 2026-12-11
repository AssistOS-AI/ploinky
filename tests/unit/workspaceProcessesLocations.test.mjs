import assert from 'node:assert/strict';
import test from 'node:test';

import { fileEligibility } from '../../cli/server/workspaceProcesses/fileRules.mjs';
import { classifyLocation, codeWritableByAgents, LOCATION_RULES, pathWithin } from '../../cli/server/workspaceProcesses/locations.mjs';

const b64 = (value) => Buffer.from(value).toString('base64');
const origin = (id, root = '/') => ({ deviceId: `0:${id}`, rootB64: b64(root), fsTypeB64: b64('ext4') });
const identity = (id) => ({ dev: '1', ino: String(id) });
const proof = { generation: 1, ownTableHash: 'stamp', complete: true, root: origin(1), rootIdentity: identity(1),
    protectedOrigins: [origin(90, '/protected')] };
const binds = [
    ['/ws/alpha', '/code', true, true], ['/ws/alpha', '/Agent', true, true],
    ['/ws/home', '/root', false, true], ['/ws/shared', '/shared', false, true],
    ['/ws/data', '/data', false, false], ['/ws', '/workspace', false, false],
    ['/ws/run', '/run/ploinky', true, false], ['/ws/things', '/things', true, false],
];
const container = { mountProof: proof, mounts: binds.map(([source, target, readOnly, runtimeBind], index) => ({
    source, target, readOnly, runtimeBind, origin: origin(index + 10), bindIdentity: identity(index + 10),
})) };
const reported = (tuple, point, id, fstype = 'ext4') => ({ ...tuple, point, pointB64: b64(point), fstype,
    readOnly: false, bindIdentity: identity(id), generation: 1, ownTableHash: 'stamp' });
const mount = (point) => {
    if (point === '/') return reported(proof.root, point, 1);
    const found = container.mounts.find((entry) => entry.target === point);
    return found ? reported(found.origin, point, Number(found.bindIdentity.ino)) : reported(origin(99), point, 99);
};

test('agent location requires a proven opened origin and object identity', () => {
    const options = { workspaceRoot: '/ws' };
    for (const [point, expected] of [['/', 'agent-root'], ['/code', 'code'], ['/Agent', 'code'],
        ['/root', 'private-home'], ['/shared', 'shared'], ['/data', 'data-volume'], ['/workspace', 'workspace'],
        ['/run/ploinky', 'ploinky-run'], ['/things', 'other'], ['/mystery', 'unverified']]) {
        assert.equal(classifyLocation(mount(point), container, options), expected, point);
    }
    const temp = reported({ ...origin(91), fsTypeB64: b64('tmpfs') }, '/dev/shm', 91, 'tmpfs');
    assert.equal(classifyLocation(temp, container, options), 'temp');
    assert.equal(classifyLocation({ ...mount('/code'), generation: 2 }, container, options), 'unverified');
    assert.equal(classifyLocation({ ...mount('/code'), ownTableHash: 'old' }, container, options), 'unverified');
    assert.equal(classifyLocation({ ...mount('/code'), bindIdentity: identity(999) }, container, options), 'unverified');
    assert.equal(classifyLocation(mount('/code'), { ...container, mountProof: { ...proof, complete: false } }, options), 'unverified');
    assert.equal(classifyLocation(mount('/'), { ...container, mountProof: { ...proof, rootIdentity: identity(999) } }, options), 'unverified');
    assert.equal(classifyLocation(null, container, options), 'unverified');
});

test('protected and data origins override aliases at trusted targets', () => {
    const options = { workspaceRoot: '/ws' };
    const data = container.mounts.find((entry) => entry.target === '/data');
    for (const target of ['/code', '/root', '/']) {
        assert.equal(classifyLocation(reported(data.origin, target, Number(data.bindIdentity.ino)), container, options), 'data-volume');
        assert.equal(classifyLocation(reported(origin(90, '/protected/child'), target, 91), container, options), 'ploinky-run');
        assert.equal(classifyLocation(reported(origin(90, '/'), target, 91), container, options), 'ploinky-run');
    }
    const home = container.mounts.find((entry) => entry.target === '/root');
    for (const target of ['/code', '/']) {
        assert.equal(classifyLocation(reported(home.origin, target, Number(home.bindIdentity.ino)), container, options), 'private-home');
    }
    const dataTemp = reported({ ...data.origin, rootB64: b64('/'), fsTypeB64: b64('tmpfs') }, '/dev/shm', 999, 'tmpfs');
    assert.equal(classifyLocation(dataTemp, container, options), 'unverified');
    assert.equal(classifyLocation(mount('/run/ploinky'), container, { rules: { ...LOCATION_RULES, runTargets: [] } }), 'ploinky-run');
});

test('code of an agent is writable by agents when any running agent mounts a folder holding or inside it read-write', () => {
    const alpha = { agent: 'repo/alpha', mounts: [{ source: '/ws/Explorer/alpha', target: '/code', readOnly: true }] };
    const beta = { agent: 'repo/beta', mounts: [{ source: '/ws/Explorer/beta', target: '/code', readOnly: true }, { source: '/ws/home/beta', target: '/root', readOnly: false }] };
    assert.equal(codeWritableByAgents(alpha, [alpha, beta]), false);
    const wide = { agent: 'repo/wide', mounts: [{ source: '/ws', target: '/workspace', readOnly: false }] };
    assert.equal(codeWritableByAgents(alpha, [alpha, beta, wide]), true, 'a read-write mount of the whole workspace holds the code');
    const inside = { agent: 'repo/inside', mounts: [{ source: '/ws/Explorer/alpha/data', target: '/d', readOnly: false }] };
    assert.equal(codeWritableByAgents(alpha, [alpha, inside]), true, 'a read-write mount inside the code folder');
    const readOnlyWide = { agent: 'repo/ro', mounts: [{ source: '/ws', target: '/workspace', readOnly: true }] };
    assert.equal(codeWritableByAgents(alpha, [alpha, readOnlyWide]), false);
    const sibling = { agent: 'repo/sibling', mounts: [{ source: '/ws/Explorer/alpha-two', target: '/x', readOnly: false }] };
    assert.equal(codeWritableByAgents(alpha, [alpha, sibling]), false, 'a folder whose name merely starts the same is not the code folder');
    assert.equal(codeWritableByAgents({ agent: 'repo/none', mounts: [] }, [wide]), false);
});

test('path containment compares whole path segments', () => {
    assert.equal(pathWithin('/a/b', '/a'), true);
    assert.equal(pathWithin('/a', '/a/'), true);
    assert.equal(pathWithin('/ab', '/a'), false);
    assert.equal(pathWithin('/a', '/a/b'), false);
});

test('eligibility: executables always; scripts by location; Ploinky scripts only under install and system folders; private-home bytes always refused', () => {
    const open = { fingerprint: true, bytes: true };
    const printOnly = { fingerprint: true, bytes: false };
    const none = { fingerprint: false, bytes: false };
    for (const location of ['agent-root', 'temp', 'code']) assert.deepEqual(fileEligibility({ which: 'script', location, ownerKind: 'agent', path: '/x' }), open, location);
    for (const location of ['private-home', 'shared', 'data-volume', 'workspace', 'other']) assert.deepEqual(fileEligibility({ which: 'script', location, ownerKind: 'agent', path: '/x' }), printOnly, location);
    assert.deepEqual(fileEligibility({ which: 'script', location: 'ploinky-run', ownerKind: 'agent', path: '/x' }), none);
    assert.deepEqual(fileEligibility({ which: 'exe', location: 'private-home', ownerKind: 'agent' }), open);
    assert.deepEqual(fileEligibility({ which: 'exe', location: 'ploinky-run', ownerKind: 'ploinky' }), none, 'a run file or secret is never fingerprinted, executable or not');
    assert.deepEqual(fileEligibility({ which: 'exe', location: 'ploinky-run', ownerKind: 'agent' }), none);
    for (const which of ['exe', 'script']) assert.deepEqual(fileEligibility({ which, location: 'unverified', ownerKind: 'agent' }), none);
    assert.deepEqual(fileEligibility({ which: 'script', location: 'agent-root', ownerKind: 'ploinky', path: '/usr/lib/x.js' }), open);
    assert.deepEqual(fileEligibility({ which: 'script', location: 'agent-root', ownerKind: 'ploinky', path: '/ws/.ploinky/x.js' }), none);
    assert.deepEqual(fileEligibility({ which: 'script', location: 'agent-root', ownerKind: 'ploinky', path: 'relative.js' }), none);
    assert.deepEqual(fileEligibility({ which: 'script', location: 'agent-root', ownerKind: 'ploinky', path: '/usr/../ws/x.js' }), none);
});

test('private-root recovery requires a matching per-open witness and honors shared protected origins', () => {
    const privateRoot = { containerId: '1'.repeat(64), layerId: '2'.repeat(64) };
    const layer = { deviceId: '0:81', rootB64: b64('/'), fsTypeB64: b64('overlay') };
    const opened = { ...reported(layer, '/', 8, 'overlay'), privateRoot };
    const partial = { ...container, privateRoot, mountProof: { ...proof, complete: false, privateRootOnly: true, protectedOrigins: [] } };
    assert.equal(classifyLocation(opened, partial), 'agent-root');
    for (const [label, change] of [
        ['missing witness', { privateRoot: undefined }],
        ['different container', { privateRoot: { ...privateRoot, containerId: '3'.repeat(64) } }],
        ['different layer', { privateRoot: { ...privateRoot, layerId: '3'.repeat(64) } }],
        ['stale helper', { generation: 9 }],
        ['changed mount table', { ownTableHash: 'changed' }],
        ['no root identity', { bindIdentity: null }],
        ['chroot subdirectory', { rootB64: b64('/subdir') }],
        ['different filesystem', { fstype: 'tmpfs', fsTypeB64: b64('tmpfs') }],
        ['remapped point', { point: '/code', pointB64: b64('/code') }],
    ]) assert.equal(classifyLocation({ ...opened, ...change }, partial), 'unverified', label);
    partial.mountProof.protectedOrigins = [{ ...layer, rootB64: b64('/protected') }];
    assert.equal(classifyLocation(opened, partial), 'ploinky-run');
});
