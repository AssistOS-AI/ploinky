import assert from 'node:assert/strict';
import test from 'node:test';

import { createRig, sha256Of } from './workspaceProcessesKit.test.mjs';

test('only the attested code mount reaches the hashing and byte readers', async (t) => {
    const rig = createRig();
    t.after(() => rig.inventory.close());
    rig.inventory.setPolicy({ revision: 1, off: [], scanPrivateHome: ['repo/demo'] });
    const agent = rig.addAgent('repo/demo', { firstPid: 100 });
    const bind = agent.container.mounts.find((entry) => entry.target === '/code');
    const proof = agent.container.mountProof;
    const mount = { point: '/code', fstype: 'tmpfs', ...bind.origin, bindIdentity: bind.bindIdentity };
    const fixtures = [
        ['code', mount],
        ['wrong-object', { ...mount, bindIdentity: { dev: '1', ino: '123' } }],
        ['old-generation', { ...mount, generation: 71 }],
        ['old-table', { ...mount, ownTableHash: '0'.repeat(64) }],
        ['credential', { ...mount, ...proof.protectedOrigins[0] }],
        ['different-root', { ...mount, point: '/' }],
    ];
    for (const [index, [name, view]] of fixtures.entries()) {
        const pid = 150 + index;
        agent.spawn(pid, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/demo.js'] });
        rig.reader.setScript(pid, '/code/demo.js', { content: name, mount: view });
    }
    await rig.open();
    for (const [index, [name]] of fixtures.entries()) {
        const pid = 150 + index;
        const id = { pid, start: pid * 10, gen: 1 };
        const fp = rig.of('fingerprint').find((entry) => entry.id.pid === pid && entry.which === 'script');
        const result = await rig.inventory.resolveFile({ id, which: 'script', sha256: sha256Of(name) });
        const handle = [...rig.reader.handles].find(([, file]) => file.content.toString() === name)?.[0];
        assert.ok(handle);
        if (index === 0) {
            assert.equal(fp.sha256, sha256Of(name));
            assert.equal(result.ok, true);
            result.stream.destroy();
        } else {
            // A view from another helper generation or mount table than the proof's is not judged until the proof catches up
            // (workspaceProcessesProofWait.test.mjs): no answer yet. Every other one is final at once.
            if (name === 'old-generation' || name === 'old-table') assert.equal(fp, undefined, name);
            else assert.equal(fp.unavailable, 'restricted', name);
            assert.equal(result.code, 'restricted_location', name);
            assert.ok(rig.reader.released.includes(handle), name);
            assert.ok(!rig.reader.calls.includes(`fingerprint:${handle}`), name);
            assert.ok(!rig.reader.calls.includes(`read:${handle}`), name);
        }
    }
    // A proof that never catches up gives them the final answer at the deadline, with no file read.
    await rig.run(120_000);
    for (const pid of [152, 153]) {
        const fp = rig.of('fingerprint').filter((entry) => entry.id.pid === pid && entry.which === 'script');
        assert.deepEqual(fp.map((entry) => `${entry.unavailable}: ${entry.reason}`), ['restricted: mount origin could not be verified'], String(pid));
    }
    const scripts = new Set(fixtures.slice(1).map(([name]) => name));
    const offending = rig.reader.calls.filter((call) => /^(fingerprint|read):/.test(call) && scripts.has(rig.reader.handles.get(call.split(':')[1])?.content.toString()));
    assert.deepEqual(offending, [], 'no file but the attested one was hashed or read');
});

test('a change in helper mount evidence denies a pending handover even if the file digest still matches', async (t) => {
    const rig = createRig();
    t.after(() => rig.inventory.close());
    rig.inventory.setPolicy({ revision: 1, off: [] });
    const agent = rig.addAgent('repo/demo', { firstPid: 100 });
    let stamp = agent.container.mountProof;
    rig.reader.getProofStamp = () => stamp;
    agent.spawn(150, { exe: '/usr/bin/node', args: ['node', '/code/demo.js'] });
    rig.reader.setScript(150, '/code/demo.js', { content: 'demo', mount: { point: '/code', fstype: 'tmpfs' } });
    await rig.open();
    const gate = Promise.withResolvers();
    rig.reader.state.gate = gate;
    const pending = rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'script', sha256: sha256Of('demo') });
    await new Promise((resolve) => setImmediate(resolve));
    stamp = { ...stamp, ownTableHash: '0'.repeat(64) };
    gate.resolve();
    assert.equal((await pending).code, 'restricted_location');
    assert.ok(!rig.reader.calls.some((call) => call.startsWith('read:')));
});

test('mixed legacy and attested owners hand over only independently witnessed private-root files', async (t) => {
    const rig = createRig();
    t.after(() => rig.inventory.close());
    rig.inventory.setPolicy({ revision: 1, off: [], scanPrivateHome: ['repo/legacy', 'repo/current'] });
    const wanted = new Map();
    const seen = [];
    for (const [i, name] of ['legacy', 'current'].entries()) {
        const firstPid = (i + 1) * 100;
        const agent = rig.addAgent(`repo/${name}`, { firstPid });
        const privateRoot = { containerId: String(i + 1).repeat(64), layerId: String(i + 3).repeat(64) };
        agent.container.privateRoot = privateRoot;
        Object.assign(agent.container.mountProof, { complete: false, privateRootOnly: true });
        if (name === 'legacy') {
            agent.container.mounts.forEach((mount) => {
                delete mount.origin; delete mount.bindIdentity; delete mount.runtimeBind;
            });
            agent.container.mountProof.protectedOrigins = [];
        }
        for (const [index, path] of ['/usr/bin/sample.js', '/code/ambiguous.js', '/root/home.js', '/run/secrets/tool.js'].entries()) {
            const pid = firstPid + index + 10;
            const point = ['/', '/code', '/root', '/run/secrets'][index];
            agent.spawn(pid, { comm: 'node', exe: '/usr/bin/node', args: ['node', path] });
            rig.reader.setScript(pid, path, { content: `script-${pid}`,
                mount: { point, fstype: point === '/' ? 'fuse.fuse-overlayfs' : 'tmpfs' } });
            rig.reader.setExecutable(pid, { content: `exe-${pid}` });
            wanted.set(pid, { privateRoot, point });
        }
    }
    for (const kind of ['openScript', 'openExecutable']) {
        const original = rig.reader[kind];
        rig.reader[kind] = async (request, ...rest) => {
            const result = await original(request, ...rest);
            const expected = wanted.get(request.pid);
            if (expected && request.privateRoot && result.mount.point === '/') {
                assert.deepEqual(request.privateRoot, expected.privateRoot);
                seen.push(kind);
                result.mount.privateRoot = { ...expected.privateRoot };
            }
            return result;
        };
    }
    await rig.open();
    for (const [pid, { point }] of wanted) {
        for (const which of ['exe', 'script']) {
            const name = `${which}-${pid}`;
            const fp = rig.of('fingerprint').find((entry) => entry.id.pid === pid && entry.which === which);
            const request = { id: { pid, start: pid * 10, gen: 1 }, which, sha256: sha256Of(name) };
            const file = await rig.inventory.resolveFile(request);
            if (which === 'exe' || point === '/') {
                assert.equal(fp.sha256, request.sha256, name);
                assert.equal(file.ok, true, name);
                const chunks = [];
                for await (const chunk of file.stream) chunks.push(chunk);
                assert.equal(Buffer.concat(chunks).toString(), name);
            } else {
                assert.equal(fp.unavailable, 'restricted', name);
                assert.equal(file.code, 'restricted_location', name);
                const handle = [...rig.reader.handles].find(([, item]) => item.content.toString() === name)?.[0];
                assert.ok(handle);
                assert.ok(!rig.reader.calls.includes(`fingerprint:${handle}`));
                assert.ok(!rig.reader.calls.includes(`read:${handle}`));
            }
        }
    }
    assert.ok(seen.includes('openScript') && seen.includes('openExecutable'));
    rig.clock.advance(61000);
    rig.inventory.sampler.fingerprints.sweep();
    seen.length = 0;
    const reacquired = await rig.inventory.resolveFile({ id: { pid: 110, start: 1100, gen: 1 },
        which: 'script', sha256: sha256Of('script-110') });
    assert.equal(reacquired.ok, true);
    assert.deepEqual(seen, ['openScript']);
    reacquired.stream.destroy();
});
