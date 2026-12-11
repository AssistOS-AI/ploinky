// The Box's own processes, and anything run into the Box with `podman exec`, are seen by the reader helper from podman's user
// namespace, where the kernel hides their start-of-stack mark (it reads 0). Seen on a real Box on 2026-12-11: the helper answered
// such a program "identity changed", its details were never complete, and the program was never announced, while the process table
// attributed it to `ploinky`. A program the table still shows unchanged must always be announced, with its files unavailable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { resolveOwners } from '../../cli/server/workspaceProcesses/ownership.mjs';
import { createRig } from './workspaceProcessesKit.test.mjs';

const HELPER = fileURLToPath(new URL('../../cli/server/workspaceProcesses/readerHelper.py', import.meta.url));

test('a start-of-stack the kernel hides from the helper is a refusal, never a match and never a replacement', async () => {
    const script = String.raw`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def stat_line(start, mark):
    fields = ['0'] * 50
    fields[0] = 'S'; fields[19] = start; fields[25] = mark
    return ('670083 (secmon-probe-bo) ' + ' '.join(fields)).encode()
outcomes = []
# Values read on the Box: the Router saw 281474693506240, the helper read 0 for the same process.
for start, mark, asked in [('18081714', '0', '281474693506240'), ('18081714', '281474693506240', '281474693506240'),
                           ('18081714', '281474000000001', '281474693506240'), ('18081715', '0', '281474693506240'),
                           ('18081714', '0', '0')]:
    m.read_small = lambda fd, name, limit=65536, text=stat_line(start, mark): text
    try:
        m.require_identity(7, '18081714', asked)
        outcomes.append('match')
    except m.Refusal as error:
        outcomes.append(error.code + ':' + str(error.reason))
print(json.dumps(outcomes))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr))));
    });
    assert.deepEqual(output, [
        'permission:process-not-inspectable',
        'match',
        'identity-changed:start-or-mark',
        'identity-changed:start-or-mark',
        'match',
    ]);
});

test('a process run into the Box from outside is owner ploinky with origin exec; the Box tree and a broken chain stay tree', () => {
    const BOX = 'pid:[box]';
    const entry = (pid, ppid, ns = BOX) => ({ pid, ppid, start: pid * 10, ns, comm: 'p' });
    const table = new Map([entry(1, 0), entry(442, 434), entry(434, 1), entry(670083, 0), entry(670090, 670083), entry(700, 999)].map((item) => [item.pid, item]));
    const owners = resolveOwners({ table, containers: [], pendingSince: new Map(), now: 0 });
    const shown = (pid) => [owners.get(pid).kind, owners.get(pid).origin];
    assert.deepEqual(shown(442), ['ploinky', 'tree'], 'the Router');
    assert.deepEqual(shown(670083), ['ploinky', 'exec'], 'run with podman exec');
    assert.deepEqual(shown(670090), ['ploinky', 'exec'], 'its child');
    assert.deepEqual(shown(700), ['ploinky', 'tree'], 'a parent outside the table: not followed, today\'s answer');
});

async function rigWith(spawnIt) {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    spawnIt(rig, agent);
    await rig.open();
    await rig.run(3000);
    return rig;
}
const announced = (rig, pid) => [...rig.of('snapshot').flatMap((record) => record.programs), ...rig.of('started').map((record) => record.program)]
    .filter((program) => program.pid === pid);
const exeAnswers = (rig, pid) => rig.of('fingerprint').filter((record) => record.id.pid === pid && record.which === 'exe')
    .map((record) => record.sha256 ?? `${record.unavailable}: ${record.reason}`);

test('a program the helper calls replaced while the process table shows it unchanged is announced, its file refused', async () => {
    const cases = [
        ['a process run into the Box (identity-changed)', (rig) => {
            rig.proc.add(670083, { ns: rig.boxNs, ppid: 0, comm: 'secmon-probe-bo', exe: '/tmp/secmon-probe-boxexec', args: ['/tmp/secmon-probe-boxexec', '300'] });
            rig.reader.setExecutable(670083, { openFailWith: 'identity-changed' });
        }, 670083, ['ploinky', 'exec']],
        ['an agent program (exited)', (rig, agent) => {
            agent.spawn(150, { comm: 'tool', exe: '/usr/bin/tool', args: ['/usr/bin/tool'] });
            rig.reader.setExecutable(150, { openFailWith: 'exited' });
        }, 150, ['agent', 'tree']],
    ];
    for (const [name, setup, pid, [kind, origin]] of cases) {
        const rig = await rigWith(setup);
        const programs = announced(rig, pid);
        assert.equal(programs.length, 1, name);
        assert.deepEqual([programs[0].owner.kind, programs[0].origin, programs[0].exe.path], [kind, origin, rig.proc.get(pid).exe], name);
        assert.equal(exeAnswers(rig, pid).length, 1, name);
        assert.match(exeAnswers(rig, pid)[0], /^refused: (identity-changed|exited): the process table still shows this process unchanged$/, name);
    }
});

test('a real exit or replacement still ends the read: no refusal is made up for it', async () => {
    const gone = await rigWith((rig, agent) => {
        agent.spawn(150, { comm: 'tool', exe: '/usr/bin/tool', args: ['/usr/bin/tool'] });
        rig.reader.setExecutable(150, { openFailWith: 'exited' });
        const realOpen = rig.reader.openExecutable;
        rig.reader.openExecutable = async (request) => { if (request.pid === 150) rig.proc.remove(150); return realOpen(request); };
    });
    assert.deepEqual(announced(gone, 150), []);
    assert.equal(exeAnswers(gone, 150).length, 1);
    assert.match(exeAnswers(gone, 150)[0], /^exited-before-read: /);
    const replaced = await rigWith((rig, agent) => {
        agent.spawn(150, { comm: 'tool', exe: '/usr/bin/tool', args: ['/usr/bin/tool'] });
        rig.reader.setExecutable(150, { openFailWith: 'identity-changed' });
        const realOpen = rig.reader.openExecutable;
        rig.reader.openExecutable = async (request) => {
            if (request.pid === 150 && rig.proc.get(150)?.startStack === '281474000000000') rig.proc.update(150, { startStack: '281474999999999' });
            return realOpen(request);
        };
    });
    // The first generation was really replaced: its answer stays "exited before read", and the new generation is read on its own.
    const first = replaced.of('fingerprint').filter((record) => record.id.pid === 150 && record.which === 'exe' && record.id.gen === 1);
    assert.deepEqual(first.map((record) => record.unavailable), ['exited-before-read']);
    assert.ok(replaced.of('fingerprint').some((record) => record.id.pid === 150 && record.id.gen === 2), 'the new generation is answered');
});
