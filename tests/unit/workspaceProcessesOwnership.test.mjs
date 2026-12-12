import assert from 'node:assert/strict';
import test from 'node:test';

import { containerNameFromConmon, pendingCandidates, resolveOwners } from '../../cli/server/workspaceProcesses/ownership.mjs';
import { createRig } from './workspaceProcessesKit.test.mjs';

function entry(pid, ppid, ns, comm = 'p') {
    return { pid, ppid, start: pid * 10, ns, comm };
}

function tableOf(...entries) {
    return new Map(entries.map((item) => [item.pid, item]));
}

const BOX = 'pid:[1]';

test('A16: a program in an agent namespace belongs to that agent; an exec session has origin exec', () => {
    const table = tableOf(entry(1, 0, BOX), entry(900, 1, BOX, 'conmon'), entry(100, 900, 'pid:[a]'), entry(101, 100, 'pid:[a]'), entry(102, 900, 'pid:[a]', 'exec'));
    const owners = resolveOwners({ table, containers: [{ name: 'c-a', agent: 'r/a', firstPid: 100 }], pendingSince: new Map(), now: 0 });
    assert.deepEqual([owners.get(100).kind, owners.get(100).origin], ['agent', 'tree']);
    assert.deepEqual([owners.get(101).container.agent, owners.get(101).origin, owners.get(101).nested], ['r/a', 'tree', false]);
    assert.deepEqual([owners.get(102).container.agent, owners.get(102).origin], ['r/a', 'exec'], 'its parent is a monitor, not the first process');
});

test('A16: a process in an inner namespace under an agent process is that agent, nested', () => {
    const table = tableOf(entry(1, 0, BOX), entry(900, 1, BOX, 'conmon'), entry(100, 900, 'pid:[a]'), entry(110, 100, 'pid:[inner]'), entry(111, 110, 'pid:[inner]'));
    const owners = resolveOwners({ table, containers: [{ name: 'c-a', agent: 'r/a', firstPid: 100 }], pendingSince: new Map(), now: 0 });
    assert.deepEqual([owners.get(111).container.agent, owners.get(111).nested], ['r/a', true]);
});

test('A16/A39: helpers under the Box first process, in their own namespace, are owned by ploinky; nothing is unknown', () => {
    const table = tableOf(entry(1, 0, BOX, 'init'), entry(5, 1, BOX), entry(600, 1, 'pid:[pasta]', 'pasta'), entry(601, 600, 'pid:[pasta]'));
    const owners = resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0 });
    for (const pid of [1, 5, 600, 601]) assert.equal(owners.get(pid).kind, 'ploinky', String(pid));
});

test('A16: a new container is attributed from the name its monitor carries, at once; otherwise it is pending for 10 s and then unknown', () => {
    const table = tableOf(entry(1, 0, BOX), entry(900, 1, BOX, 'conmon'), entry(300, 900, 'pid:[new]'), entry(301, 300, 'pid:[new]'));
    const pendingSince = new Map();
    const unlisted = resolveOwners({ table, containers: [], conmonNames: new Map([[900, 'c-new']]), pendingSince, now: 1000 });
    assert.equal(unlisted.get(301).kind, 'pending');
    assert.equal(resolveOwners({ table, containers: [], conmonNames: new Map(), pendingSince, now: 10_900 }).get(301).kind, 'pending');
    assert.equal(resolveOwners({ table, containers: [], conmonNames: new Map(), pendingSince, now: 11_001 }).get(301).kind, 'unknown');
    const listedWithoutPid = [{ name: 'c-new', agent: 'r/new', firstPid: 0 }];
    const attributed = resolveOwners({ table, containers: listedWithoutPid, conmonNames: new Map([[900, 'c-new']]), pendingSince, now: 1000 });
    assert.deepEqual([attributed.get(301).kind, attributed.get(301).container.agent, attributed.get(301).origin], ['agent', 'r/new', 'tree']);
    assert.equal(pendingSince.size, 0, 'a resolved namespace is forgotten');
});

test('A16: a process whose namespace cannot be read without a complete Box-ns chain is unknown', () => {
    const table = tableOf(entry(1, 0, BOX), entry(7, 0, null));
    assert.equal(resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0 }).get(7).kind, 'unknown');
});

test('ancestor loops and a missing parent do not hang or throw', () => {
    const table = tableOf(entry(10, 11, 'pid:[x]'), entry(11, 10, 'pid:[x]'), entry(12, 99, 'pid:[y]'));
    const owners = resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0 });
    assert.equal(owners.get(10).kind, 'unknown');
    assert.equal(owners.get(12).kind, 'unknown');
});

test('the container name comes from the -n or --name argument of the monitor', () => {
    assert.equal(containerNameFromConmon(['conmon', '--api-version', '1', '-n', 'c-1', '-c', 'id']), 'c-1');
    assert.equal(containerNameFromConmon(['conmon', '--name=c-2']), 'c-2');
    assert.equal(containerNameFromConmon(['conmon', '-n']), '');
});

test('A39: a canary container is attributed like any other and marked canary; the stream never reports owner unknown', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const canary = rig.addAgent('repo/canary', { firstPid: 400, container: { canary: true } });
    canary.spawn(401, { comm: 'w', exe: '/usr/bin/w', args: ['w'] });
    rig.proc.add(700, { comm: 'pasta', ns: 'pid:[pasta]', ppid: 1, exe: '/usr/bin/pasta', args: ['pasta'] });
    await rig.open();
    const programs = rig.of('snapshot').flatMap((part) => part.programs);
    assert.ok(programs.length > 0);
    assert.deepEqual(programs.filter((program) => program.owner.kind === 'unknown' || program.owner.kind === 'pending'), []);
    assert.equal(programs.find((program) => program.pid === 401).owner.canary, true);
    assert.equal(programs.find((program) => program.pid === 700).owner.kind, 'ploinky');
});

test('A16: a container the list does not know yet is attributed on its first sample once the monitor names it', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const fresh = rig.addAgent('repo/fresh', { firstPid: 300, listed: false });
    fresh.spawn(301, { comm: 'w', exe: '/usr/bin/w', args: ['w'] });
    await rig.open();
    assert.equal(rig.of('snapshot').flatMap((part) => part.programs).filter((program) => program.pid >= 300 && program.pid < 400).length, 0, 'pending: not read');
    rig.containers.push({ name: fresh.container.name, agent: 'repo/fresh', instance: 'i', enableGeneration: 1, imageRef: 'r', imageId: 'x', firstPid: 300, canary: false, mounts: [] });
    await rig.tick(1000);
    const started = rig.of('started').filter((record) => record.program.pid === 301);
    assert.equal(started.length, 1);
    assert.equal(started[0].program.owner.agent, 'repo/fresh');
});

test('A16: a monitor inside an agent namespace is that agent starting an inner container: its programs are nested, never pending or unknown', () => {
    const table = tableOf(
        entry(1, 0, BOX), entry(900, 1, BOX, 'conmon'), entry(100, 900, 'pid:[a]'),
        entry(110, 100, 'pid:[a]', 'conmon'), entry(111, 110, 'pid:[inner]'), entry(112, 111, 'pid:[inner]'),
    );
    const owners = resolveOwners({ table, containers: [{ name: 'c-a', agent: 'r/a', firstPid: 100 }], conmonNames: new Map([[110, 'inner']]), pendingSince: new Map(), now: 0 });
    for (const pid of [111, 112]) assert.deepEqual([owners.get(pid).kind, owners.get(pid).container.agent, owners.get(pid).nested], ['agent', 'r/a', true], String(pid));
    assert.deepEqual([...pendingCandidates(table, [{ name: 'c-a', agent: 'r/a', firstPid: 100 }]).keys()], [], 'an inner monitor is not a candidate');
});

test('A4: the command line of an inner container monitor of a switched-off agent is not read', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: ['repo/alpha'] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(110, { comm: 'conmon', exe: '/usr/bin/conmon', args: ['conmon', '-n', 'inner'] });
    rig.proc.add(111, { ns: 'pid:[inner]', ppid: 110, comm: 'robot', exe: '/usr/bin/robot', args: ['robot'] });
    await rig.open();
    assert.ok(!rig.reads.includes('cmdline:110') && !rig.reads.includes('cmdline:111'));
    const on = createRig();
    on.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const gamma = on.addAgent('repo/gamma', { firstPid: 100 });
    gamma.spawn(110, { comm: 'conmon', exe: '/usr/bin/conmon', args: ['conmon', '-n', 'inner'] });
    on.proc.add(111, { ns: 'pid:[inner]', ppid: 110, comm: 'robot', exe: '/usr/bin/robot', args: ['robot'] });
    await on.open();
    const robot = on.of('snapshot').flatMap((part) => part.programs).find((program) => program.pid === 111);
    assert.deepEqual([robot.owner.agent, robot.nested], ['repo/gamma', true]);
});

test('an unreadable process does not fail the poll: its details are empty and flagged, and every other process is reported', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'locked', exe: '/usr/bin/locked', args: ['locked', '--token=CANARY-X'] });
    alpha.spawn(151, { comm: 'open', exe: '/usr/bin/open', args: ['open'] });
    rig.proc.failRead(150, 'cmdline', 'EACCES');
    rig.proc.failRead(150, 'exe', 'EACCES');
    await rig.open();
    const programs = rig.of('snapshot').flatMap((part) => part.programs);
    const locked = programs.find((program) => program.pid === 150);
    assert.equal(locked.cmd.unreadable, true);
    assert.equal(locked.cmd.text, '');
    assert.equal(programs.find((program) => program.pid === 151).cmd.text, 'open');
    rig.proc.failRead(151, 'stat', 'EACCES');
    await rig.tick(1000);
    await rig.tick(1000);
    assert.equal(rig.inventory.status().completedPolls, 3, 'every poll completes');
    rig.proc.failRead(5, 'ns/pid', 'EACCES');
    rig.proc.add(7, { ns: 'pid:[1]', ppid: 0, comm: 'seven', exe: '/usr/bin/seven', args: ['seven'] });
    rig.proc.failRead(7, 'ns/pid', 'EACCES');
    await rig.tick(1000);
    assert.equal(rig.of('gap').some((record) => record.scope === 'unknown'), true, 'a process whose namespace cannot be read without a complete Box-ns chain is unknown and not read');
});

test('Q2-1: an unreadable-namespace helper under a complete Box-ns chain becomes ploinky with no unknown gap', async () => {
    const table = tableOf(
        entry(1, 0, BOX, 'podman-init'),
        entry(379, 1, BOX, 'Watchdog.js'),
        entry(387, 379, BOX, 'RoutingServer.js'),
        entry(91067, 387, BOX, 'podman'),
        entry(91084, 91067, BOX, 'exe'),
        entry(91095, 91084, BOX, 'python3'),
        entry(418378, 91095, null, 'python3'),
    );
    const owners = resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0 });
    assert.deepEqual([owners.get(418378).kind, owners.get(418378).origin], ['ploinky', 'tree']);

    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    rig.proc.add(379, { ns: BOX, ppid: 1, comm: 'Watchdog.js', exe: '/usr/local/bin/node', args: ['node', 'Watchdog.js'] });
    rig.proc.add(91095, { ns: BOX, ppid: 379, comm: 'python3', exe: '/usr/bin/python3', args: ['python3', 'readerHelper.py'] });
    rig.proc.add(418378, { ns: BOX, ppid: 91095, comm: 'python3', exe: '/usr/bin/python3', args: [] });
    rig.proc.failRead(418378, 'ns/pid', 'EACCES');
    await rig.open();
    assert.equal(rig.of('gap').some((record) => record.scope === 'unknown'), false);
    const helper = rig.of('snapshot').flatMap((part) => part.programs).find((program) => program.pid === 418378);
    assert.equal(helper?.owner?.kind, 'ploinky');
});

test('Q2-2: an unreadable-namespace process under an agent container chain stays unknown', () => {
    const table = tableOf(
        entry(1, 0, BOX),
        entry(900, 1, BOX, 'conmon'),
        entry(100, 900, 'pid:[a]'),
        entry(101, 100, null, 'worker'),
        entry(102, 100, BOX, 'spoof'),
        entry(103, 102, null, 'grandchild'),
    );
    const owners = resolveOwners({ table, containers: [{ name: 'c-a', agent: 'r/a', firstPid: 100 }], pendingSince: new Map(), now: 0 });
    assert.equal(owners.get(101).kind, 'unknown');
    assert.equal(owners.get(103).kind, 'unknown');
});

test('Q2-3: an incomplete chain, cycle, intermediate unreadable ancestor, or non-Box ancestor stays unknown', () => {
    const table = tableOf(
        entry(1, 0, BOX),
        entry(10, 99, BOX),
        entry(11, 10, null),
        entry(20, 21, BOX),
        entry(21, 20, BOX),
        entry(22, 20, null),
        entry(50, 1, null),
        entry(51, 50, null),
        entry(600, 1, 'pid:[pasta]', 'pasta'),
        entry(601, 600, null),
    );
    const owners = resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0 });
    assert.equal(owners.get(11).kind, 'unknown');
    assert.equal(owners.get(22).kind, 'unknown');
    assert.equal(owners.get(51).kind, 'unknown');
    assert.equal(owners.get(601).kind, 'unknown');
});

test('Q2-4: an unreadable-namespace process with ppid=0 stays unknown and still triggers unknown gap in sampler', async () => {
    const table = tableOf(entry(1, 0, BOX), entry(420326, 0, null, 'podman'));
    const owners = resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0 });
    assert.equal(owners.get(420326).kind, 'unknown');

    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    rig.proc.add(420326, { ns: BOX, ppid: 0, comm: 'podman', exe: '/usr/bin/podman', args: ['podman'] });
    rig.proc.failRead(420326, 'ns/pid', 'EACCES');
    await rig.open();
    assert.equal(rig.of('gap').some((record) => record.scope === 'unknown'), true);
});

test('Q2-5: a persistent unreadable-namespace helper under the Box chain stays published as ploinky across polls', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    rig.proc.add(91095, { ns: BOX, ppid: 1, comm: 'python3', exe: '/usr/bin/python3', args: ['python3', 'readerHelper.py'] });
    rig.proc.add(418378, { ns: BOX, ppid: 91095, comm: 'python3', exe: '/usr/bin/python3', args: [] });
    rig.proc.failRead(418378, 'ns/pid', 'EACCES');
    await rig.open();
    await rig.tick(1000);
    await rig.tick(1000);
    const snap = rig.of('snapshot').at(-1);
    const helper = snap?.programs?.find((program) => program.pid === 418378);
    assert.equal(helper?.owner?.kind, 'ploinky');
    assert.equal(rig.of('exited').some((record) => record.id.pid === 418378), false);
    assert.equal(rig.of('gap').some((record) => record.scope === 'unknown'), false);
});
