import assert from 'node:assert/strict';
import test from 'node:test';

import * as locations from '../../cli/server/workspaceProcesses/locations.mjs';
import { createRig } from './workspaceProcessesKit.test.mjs';

// A script reported as "exited before read" was never opened, so its location is taken from the container's mount table by
// its path, marked `locationByPath: true`, and never enables a fingerprint or a hand-over.

const gone = (rig, code) => async () => { rig.opened += 1; throw Object.assign(new Error('gone'), { code }); };

async function startedWith(scriptPath, { prepare = () => {}, failure = 'exited', spawn = {} } = {}) {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    prepare({ rig, agent });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', scriptPath], ...spawn });
    rig.opened = 0;
    if (failure) rig.reader.openScript = gone(rig, failure);
    await rig.open();
    await rig.run(1000);
    const program = rig.of('snapshot').flatMap((part) => part.programs).concat(rig.of('started').map((record) => record.program)).find((entry) => entry.pid === 150);
    return { rig, agent, program };
}

test('a code-mount script that exited before it was read is located by path: code, locationByPath true, no fingerprint, no hand-over', async () => {
    const { rig, program } = await startedWith('/code/quick.js');
    assert.equal(program.script.status, 'exited-before-read');
    assert.equal(program.script.location, 'code');
    assert.equal(program.script.locationByPath, true);
    assert.equal(program.script.path, '/code/quick.js');
    const answers = rig.of('fingerprint').filter((record) => record.id.pid === 150 && record.which === 'script');
    assert.deepEqual(answers.map((record) => [record.unavailable, record.sha256]), [['exited-before-read', undefined]]);
    const refused = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'script', sha256: 'a'.repeat(64) });
    assert.equal(refused.ok, false, 'nothing can be handed over for a file that was never read');
    const opened = rig.opened;
    await rig.run(6000);
    assert.equal(rig.opened, opened, 'the location by path asks the helper for nothing: the file is not opened again');
});

test('a script under the private home that exited before it was read is private-home by path', async () => {
    const { program } = await startedWith('/root/job.js');
    assert.deepEqual([program.script.status, program.script.location, program.script.locationByPath], ['exited-before-read', 'private-home', true]);
});

test('a script that lies on no declared mount is other and not marked: the path cannot tell the root layer from an undeclared tmpfs', async () => {
    const { program } = await startedWith('/tmp/quick.js');
    assert.deepEqual([program.script.status, program.script.location, program.script.locationByPath], ['exited-before-read', 'other', undefined]);
});

test('when the mount origin cannot be verified the location stays other and is not marked', async () => {
    const incomplete = await startedWith('/code/quick.js', { prepare: ({ agent }) => { agent.container.mountProof = { ...agent.container.mountProof, complete: false }; } });
    assert.deepEqual([incomplete.program.script.location, incomplete.program.script.locationByPath], ['other', undefined], 'incomplete proof');
    const oldStamp = await startedWith('/code/quick.js', { prepare: ({ rig }) => { rig.reader.getProofStamp = () => ({ generation: 99, ownTableHash: 'moved' }); } });
    assert.deepEqual([oldStamp.program.script.location, oldStamp.program.script.locationByPath], ['other', undefined], 'the helper generation moved on');
    const noOrigin = await startedWith('/code/quick.js', { prepare: ({ agent }) => { agent.container.mounts = agent.container.mounts.map((mount) => (mount.target === '/code' ? { ...mount, origin: undefined } : mount)); } });
    assert.deepEqual([noOrigin.program.script.location, noOrigin.program.script.locationByPath], ['other', undefined], 'the mount has no proven origin');
});

test('a withheld script path stays withheld, and the raw path is in no record', async () => {
    const { rig, program } = await startedWith('/code/password=CNRYEXIT1.js');
    assert.deepEqual([program.script.status, program.script.path, program.script.pathWithheld], ['exited-before-read', null, true]);
    assert.deepEqual([program.script.location, program.script.locationByPath], ['code', true]);
    assert.equal(JSON.stringify(rig.records).includes('CNRYEXIT1'), false);
});

test('only the exited and identity-changed answers are located by path: a refusal keeps other', async () => {
    const refused = await startedWith('/code/quick.js', { failure: '' });
    assert.equal(refused.program.script.status, 'found');
    assert.deepEqual([refused.program.script.location, refused.program.script.locationByPath], ['other', undefined]);
    const changed = await startedWith('/code/quick.js', { failure: 'identity-changed' });
    assert.deepEqual([changed.program.script.status, changed.program.script.location, changed.program.script.locationByPath], ['exited-before-read', 'code', true]);
});

test('the by-path location is carried by started and snapshot records; once the program is gone only its id is published, and the file is still refused', async () => {
    const { rig, program } = await startedWith('/code/quick.js');
    assert.equal(program.script.locationByPath, true);
    rig.proc.remove(150);
    await rig.tick(1000);
    const exited = rig.of('exited').filter((record) => record.id.pid === 150);
    assert.deepEqual(exited.map((record) => Object.keys(record).filter((key) => !['t', 'e', 's', 'at'].includes(key)).sort()), [['id']]);
    await rig.run(61_000);
    const later = rig.of('snapshot').flatMap((part) => part.programs).filter((entry) => entry.pid === 150 && entry.script.locationByPath);
    assert.equal(later.length, rig.of('snapshot').flatMap((part) => part.programs).filter((entry) => entry.pid === 150).length, 'only snapshots taken while it lived show it');
    const refused = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'script', sha256: 'b'.repeat(64) });
    assert.equal(refused.ok, false);
});

test('a program that exits while its script is being opened is partial, never started, and publishes no location of its script', async () => {
    const rig = createRig({ samplerOptions: { detailsDeadlineMs: 0 } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/quick.js'] });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    rig.reader.openScript = async () => { await gate; throw Object.assign(new Error('gone'), { code: 'exited' }); };
    await rig.open();
    rig.proc.remove(150);
    await rig.tick(1000);
    release();
    await rig.run(2000);
    assert.equal(rig.of('started').some((record) => record.program.pid === 150), false);
    assert.deepEqual(rig.of('exited').filter((record) => record.id.pid === 150).map((record) => record.partial), [true]);
    const ofIt = rig.records.filter((record) => (record.id?.pid ?? record.program?.pid) === 150);
    assert.deepEqual(ofIt.map((record) => record.t), ['exited', 'fingerprint', 'fingerprint']);
    assert.equal(JSON.stringify(ofIt).includes('locationByPath'), false);
    assert.equal(rig.of('snapshot').flatMap((part) => part.programs).some((entry) => entry.pid === 150), false);
});

// A program that does not share its container's root directory (a chroot, a nested inner container) is not located by path:
// the path it names is not the path in the container's mount table.
test('a program with a root of its own (chroot) or a nested program is not located by path', async () => {
    const chroot = await startedWith('/code/quick.js', { spawn: { rootLink: '/srv/jail' } });
    assert.deepEqual([chroot.program.script.status, chroot.program.script.location, chroot.program.script.locationByPath], ['exited-before-read', 'other', undefined], 'a differing root');
    const firstDiffers = await startedWith('/code/quick.js', { prepare: ({ agent, rig }) => { rig.proc.update(agent.firstPid, { rootLink: '/elsewhere' }); } });
    assert.deepEqual([firstDiffers.program.script.location, firstDiffers.program.script.locationByPath], ['other', undefined], 'the first process has another root');
    const unreadable = await startedWith('/code/quick.js', { prepare: ({ rig }) => rig.proc.failRead(150, 'root', 'EACCES') });
    assert.deepEqual([unreadable.program.script.location, unreadable.program.script.locationByPath], ['other', undefined], 'a root that cannot be read');
    const ownMounts = await startedWith('/code/quick.js', { spawn: { mntNs: 'mnt:[4026539999]' } });
    assert.deepEqual([ownMounts.program.script.location, ownMounts.program.script.locationByPath], ['other', undefined], 'a mount namespace of its own: the same root text, other contents');
    const firstOwnMounts = await startedWith('/code/quick.js', { prepare: ({ agent, rig }) => { rig.proc.update(agent.firstPid, { mntNs: 'mnt:[4026538888]' }); } });
    assert.deepEqual([firstOwnMounts.program.script.location, firstOwnMounts.program.script.locationByPath], ['other', undefined], 'the first process has another mount namespace');
    const noMountLink = await startedWith('/code/quick.js', { prepare: ({ rig }) => rig.proc.failRead(150, 'ns/mnt', 'EACCES') });
    assert.deepEqual([noMountLink.program.script.location, noMountLink.program.script.locationByPath], ['other', undefined], 'a mount namespace link that cannot be read');
    const same = await startedWith('/code/quick.js');
    assert.deepEqual([same.program.script.location, same.program.script.locationByPath], ['code', true], 'control: the same root');
});

test('the root and mount namespace of a program are read only as link text: nothing is statted, opened or resolved through /proc/<pid>/root or ns/mnt', async () => {
    const forbidden = [];
    const rig = createRig();
    for (const method of ['statSync', 'openFile', 'openSync', 'realpathSync', 'readInto', 'readFileSync', 'readPrefix']) {
        const original = rig.proc.fs[method];
        rig.proc.fs[method] = (...args) => {
            if (typeof args[0] === 'string' && /\/proc\/\d+\/(root|ns\/mnt)(\/|$)/.test(args[0])) { forbidden.push(`${method}:${args[0]}`); throw Object.assign(new Error('forbidden'), { code: 'EIO' }); }
            return original?.(...args);
        };
    }
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/quick.js'] });
    rig.opened = 0;
    rig.reader.openScript = gone(rig, 'exited');
    await rig.open();
    await rig.run(1000);
    const program = rig.of('snapshot').flatMap((part) => part.programs).concat(rig.of('started').map((record) => record.program)).find((entry) => entry.pid === 150);
    assert.deepEqual(forbidden, []);
    assert.deepEqual([program.script.location, program.script.locationByPath], ['code', true]);
    assert.ok(rig.proc.ops.syncBy.root >= 2 && rig.proc.ops.syncBy['ns/mnt'] >= 2, 'both links were read for the program and for the first process');
});

for (const failure of ['exited', 'identity-changed']) {
    test(`a nested inner-container program is not located by path (${failure})`, async () => {
        const rig = createRig();
        rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
        const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
        alpha.spawn(110, { comm: 'conmon', exe: '/usr/bin/conmon', args: ['conmon', '-n', 'inner'] });
        rig.proc.add(111, { ns: 'pid:[inner]', ppid: 110, comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/x.js'] });
        rig.reader.openScript = gone(rig, failure);
        rig.opened = 0;
        await rig.open();
        await rig.run(1000);
        const program = rig.of('snapshot').flatMap((part) => part.programs).concat(rig.of('started').map((record) => record.program)).find((entry) => entry.pid === 111);
        assert.equal(program.nested, true);
        assert.deepEqual([program.script.status, program.script.location, program.script.locationByPath], ['exited-before-read', 'other', undefined]);
    });
}

// ----- the pure classification -----

const b64 = (value) => Buffer.from(value).toString('base64');
const origin = (id, root = '/') => ({ deviceId: `0:${id}`, rootB64: b64(root), fsTypeB64: b64('ext4') });
const identity = (id) => ({ dev: '1', ino: String(id) });
const proof = { generation: 1, ownTableHash: 'stamp', complete: true, root: origin(1), rootIdentity: identity(1), protectedOrigins: [origin(90, '/protected')] };
const mounts = [
    ['/ws/alpha', '/code', true, true], ['/ws/alpha-deps', '/code/node_modules', false, false], ['/ws/home', '/root', false, true],
    ['/ws/shared', '/shared', false, true], ['/ws/data', '/data', false, false], ['/ws', '/workspace', false, false],
    ['/ws/run', '/run/ploinky', true, false], ['/ws/things', '/things', true, false],
].map(([source, target, readOnly, runtimeBind], index) => ({ source, target, readOnly, runtimeBind, origin: origin(index + 10), bindIdentity: identity(index + 10) }));
const container = { mountProof: proof, mounts };
const options = { workspaceRoot: '/ws', rules: locations.LOCATION_RULES };

test('classifyPathLocation: the most specific declared mount decides, with the classification of the sampler', () => {
    for (const [path, expected] of [
        ['/code/app.js', 'code'], ['/code', 'code'], ['/code/node_modules/x/index.js', 'data-volume'], ['/code/node_modules', 'data-volume'],
        ['/root/job.js', 'private-home'], ['/shared/a.js', 'shared'], ['/data/a.js', 'data-volume'], ['/workspace/a.js', 'workspace'],
        ['/run/ploinky/secret.js', 'ploinky-run'], ['/things/a.js', 'other'],
    ]) assert.equal(locations.classifyPathLocation(path, container, options), expected, path);
});

test('classifyPathLocation: a path that cannot be placed, or a mount that cannot be verified, gives null', () => {
    for (const path of ['/usr/lib/x.js', '/codex/a.js', 'code/a.js', '/code/../root/a.js', '/code/./a.js', '', undefined, '/code/a\0b.js']) {
        assert.equal(locations.classifyPathLocation(path, container, options), null, String(path));
    }
    assert.equal(locations.classifyPathLocation('/code/a.js', container, { ...options, ownerKind: 'ploinky' }), null, 'a program of Ploinky has no agent mounts');
    assert.equal(locations.classifyPathLocation('/code/a.js', { ...container, mountProof: { ...proof, complete: false } }, options), null);
    assert.equal(locations.classifyPathLocation('/code/a.js', { ...container, mountProof: { ...proof, protectedOrigins: [] } }, options), null);
    assert.equal(locations.classifyPathLocation('/code/a.js', { ...container, mountProof: { ...proof, privateRootOnly: true }, privateRoot: { containerId: 'a'.repeat(64), layerId: 'b'.repeat(64) } }, options), null,
        'the legacy private-root mode never classifies a mount');
    assert.equal(locations.classifyPathLocation('/code/a.js', { ...container, mounts: mounts.map((mount) => (mount.target === '/code' ? { ...mount, bindIdentity: undefined } : mount)) }, options), null);
    assert.equal(locations.classifyPathLocation('/code/a.js', { ...container, mounts: mounts.map((mount) => (mount.target === '/code' ? { ...mount, origin: { ...mount.origin, deviceId: 'x' } } : mount)) }, options), null);
    assert.equal(locations.classifyPathLocation('/code/a.js', { ...container, mounts: undefined }, options), null);
    assert.equal(locations.classifyPathLocation('/code/a.js', null, options), null);
});

test('classifyPathLocation: the protected-origin and data-binding precedence of the sampler applies', () => {
    const overlapping = { ...container, mountProof: { ...proof, protectedOrigins: [mounts[0].origin] } };
    assert.equal(locations.classifyPathLocation('/code/a.js', overlapping, options), 'ploinky-run', 'a mount whose origin is protected is a run file');
    const aliased = { ...container, mounts: [mounts[0], { ...mounts[4], origin: mounts[0].origin, bindIdentity: mounts[0].bindIdentity }] };
    assert.equal(locations.classifyPathLocation('/code/a.js', aliased, options), 'data-volume', 'a data binding of the same object wins over the code alias');
    const secret = { ...container, mounts: [{ ...mounts[0], secret: true }] };
    assert.equal(locations.classifyPathLocation('/code/a.js', secret, options), 'ploinky-run');
});
