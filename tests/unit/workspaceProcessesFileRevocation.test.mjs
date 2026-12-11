import assert from 'node:assert/strict';
import test from 'node:test';

import { createRig, deferred, settle, sha256Of } from './workspaceProcessesKit.test.mjs';

async function privateFixture(t) {
    const rig = createRig();
    const owner = 'repo/alpha';
    const policy = (revision, allowed) => rig.inventory.setPolicy({ revision, off: [], scanPrivateHome: allowed ? [owner] : [] });
    policy(1, true);
    const agent = rig.addAgent(owner, { firstPid: 100 });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/root/demo.js'] });
    rig.reader.setScript(150, '/root/demo.js', { content: 'demo', mount: { point: '/root', fstype: 'tmpfs', readOnly: false } });
    await rig.open();
    t.after(() => rig.inventory.close());
    const request = { id: { pid: 150, start: 1500, gen: 1 }, which: 'script', sha256: sha256Of('demo') };
    return { rig, request, policy };
}

test('removing and restoring private-home access invalidates a request still waiting for its hash', async (t) => {
    const { rig, request, policy } = await privateFixture(t);
    const gate = deferred();
    rig.reader.state.gate = gate;
    const pending = rig.inventory.resolveFile(request);
    await settle();
    policy(2, false);
    policy(3, true);
    gate.resolve();
    assert.equal((await pending).code, 'restricted_location');
    assert.equal(rig.reader.calls.some((call) => call.startsWith('read:')), false);
    const next = await rig.inventory.resolveFile(request);
    assert.equal(next.ok, true);
    next.stream.destroy();
});

test('revocation still reaches a slow HTTP response after its source stream has ended', async (t) => {
    const { rig, request, policy } = await privateFixture(t);
    const response = new AbortController();
    let revocations = 0;
    const result = await rig.inventory.resolveFile(request, { signal: response.signal, onRevoke: () => { revocations++; } });
    assert.equal(result.ok, true);
    for await (const chunk of result.stream) assert.ok(chunk.length);
    policy(2, true);
    assert.equal(revocations, 0);
    policy(3, false);
    assert.equal(revocations, 1);
    response.abort();
    policy(4, true);
    policy(5, false);
    assert.equal(revocations, 1);
});
