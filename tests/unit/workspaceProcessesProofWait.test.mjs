// A file read before its container's mount proof caught up with the reader's mount table (a fresh Box, where every container start
// changes the helper's table and launch records are still being written) has no answer yet: it is read again when the next list
// gives the container a new mount revision. Seen on a real Box on 2026-12-11: every program found at boot was first announced
// `restricted`, a final answer that the Security Monitor learns as a file the Router will never fingerprint.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createRig, deferred, sha256Of } from './workspaceProcessesKit.test.mjs';

const CODE_MOUNT = { id: 2, point: '/code', fstype: 'tmpfs', readOnly: true };
const answers = (rig, pid) => rig.of('fingerprint').filter((record) => record.id.pid === pid)
    .map((record) => [record.which, record.sha256 ?? `${record.unavailable}: ${record.reason}`]);

async function bootRace({ proof, samplerOptions } = {}) {
    const rig = createRig({ samplerOptions });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    const current = agent.container.mountProof;
    agent.container.mountProof = proof(current);
    agent.container.mountRevision = 'listed while the proof had not caught up';
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/app.mjs'] });
    rig.reader.setExecutable(150, { content: 'node-binary' });
    rig.reader.setScript(150, '/code/app.mjs', { content: 'app', mount: CODE_MOUNT });
    await rig.open();
    await rig.run(3000);
    const catchUp = async () => {
        agent.container.mountProof = current;
        agent.container.mountRevision = 'listed with the current proof';
        rig.stamp = 'registry or mount table changed';
        await rig.run(3000);
    };
    return { rig, agent, catchUp };
}

for (const [name, proof] of [
    ['a peer launch record was not written yet (incomplete proof)', (current) => ({ ...current, complete: false, root: null })],
    ['a container started after the list was read (older mount table)', (current) => ({ ...current, ownTableHash: sha256Of('older mount table') })],
]) {
    test(`a file read before the proof caught up gets no final answer, then exactly one fingerprint: ${name}`, async () => {
        const { rig, catchUp } = await bootRace({ proof });
        assert.deepEqual(answers(rig, 150), [], 'nothing is said while the proof has not caught up');
        const opens = rig.reader.calls.filter((call) => call.startsWith('open')).length;
        await rig.run(10_000);
        assert.equal(rig.reader.calls.filter((call) => call.startsWith('open')).length, opens, 'no reader work while the proof stays the same');
        await catchUp();
        assert.deepEqual(answers(rig, 150), [['exe', sha256Of('node-binary')], ['script', sha256Of('app')]]);
        const announced = [...rig.of('started').map((record) => record.program), ...rig.of('snapshot').flatMap((record) => record.programs)];
        assert.ok(announced.some((program) => program.pid === 150), 'the program was announced while it waited');
        await rig.run(10_000);
        assert.equal(answers(rig, 150).length, 2, 'said once');
    });
}

test('a proof that never catches up gives the final restricted answer once, at the deadline, without reading again', async () => {
    const { rig } = await bootRace({ proof: (current) => ({ ...current, complete: false, root: null }), samplerOptions: { proofWaitMs: 20_000 } });
    const opens = rig.reader.calls.filter((call) => call.startsWith('open')).length;
    await rig.run(15_000);
    assert.deepEqual(answers(rig, 150), []);
    await rig.run(5_000);
    assert.deepEqual(answers(rig, 150), [['exe', 'restricted: mount origin could not be verified'], ['script', 'restricted: mount origin could not be verified']]);
    assert.equal(rig.reader.calls.filter((call) => call.startsWith('open')).length, opens, 'the deadline does no reader work');
    await rig.run(30_000);
    assert.equal(answers(rig, 150).length, 2);
});

test('under a current proof an unverified file is final at once, and an exit while waiting gives the final answer', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    // A mount the engine adds that no launch record declares, as podman's /run/podman-init on the Box's own overlay.
    agent.spawn(150, { comm: 'podman-init', exe: '/run/podman-init', args: ['/run/podman-init'] });
    rig.reader.setExecutable(150, { content: 'init', mount: { id: 9, point: '/run/podman-init', fstype: 'overlay', readOnly: true } });
    await rig.open();
    assert.deepEqual(answers(rig, 150), [['exe', 'restricted: mount origin could not be verified']]);

    const { rig: waiting } = await bootRace({ proof: (current) => ({ ...current, complete: false, root: null }) });
    assert.deepEqual(answers(waiting, 150), []);
    waiting.proc.remove(150);
    await waiting.run(2000);
    assert.deepEqual(answers(waiting, 150), [['exe', 'restricted: mount origin could not be verified'], ['script', 'restricted: mount origin could not be verified']]);
});

test('no file is handed over while its proof is pending', async () => {
    const { rig, catchUp } = await bootRace({ proof: (current) => ({ ...current, complete: false, root: null }) });
    const id = { pid: 150, start: 1500, gen: 1 };
    const refused = await rig.inventory.resolveFile({ id, which: 'script', sha256: sha256Of('app') });
    assert.equal(refused.ok, false);
    await catchUp();
    const handed = await rig.inventory.resolveFile({ id, which: 'script', sha256: sha256Of('app') });
    assert.equal(handed.ok, true);
    for await (const chunk of handed.stream) assert.ok(chunk);
});

test('a program replaced while it waited answers only for the new generation, once the proof catches up', async () => {
    const { rig, catchUp } = await bootRace({ proof: (current) => ({ ...current, complete: false, root: null }) });
    rig.reader.setExecutable(150, { content: 'second-binary' });
    rig.proc.update(150, { startStack: '281474402784608', exe: '/usr/bin/second', args: ['/usr/bin/second'] });
    await rig.run(2000);
    assert.deepEqual(answers(rig, 150), []);
    await catchUp();
    await rig.run(5000);
    const records = rig.of('fingerprint').filter((record) => record.id.pid === 150);
    assert.deepEqual(records.map((record) => [record.id.gen, record.which, record.sha256 ?? record.unavailable]), [[2, 'exe', sha256Of('second-binary')]]);
});

test('a re-read that finds the file under the current proof ends the wait, even while its hash is still running at the deadline', async () => {
    const { rig, catchUp } = await bootRace({ proof: (current) => ({ ...current, complete: false, root: null }), samplerOptions: { proofWaitMs: 20_000 } });
    const gate = deferred();
    rig.reader.state.gate = gate;
    await catchUp();
    await rig.run(6000);
    assert.ok(rig.reader.calls.some((call) => call.startsWith('fingerprint:')), 'the file was read again and its hash started');
    await rig.run(20_000);
    assert.deepEqual(answers(rig, 150), [], 'no final restricted while the hash runs');
    rig.reader.state.gate = null;
    gate.resolve();
    await rig.run(2000);
    assert.deepEqual(answers(rig, 150), [['exe', sha256Of('node-binary')], ['script', sha256Of('app')]]);
});
