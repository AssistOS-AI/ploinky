// The real readerHelper.py, run where it cannot read agent files (macOS, or Linux outside
// podman's user namespace): framing, request validation, protocol failures and its launch
// through the real client. Its file-reading behaviour is checked inside a Box by
// tests/integration/workspace-processes/reader-box-check.sh.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { encodeMark } from '../../cli/server/workspaceProcesses/commandLineFrames.mjs';
import { createFrameDecoder, createReader } from '../../cli/server/workspaceProcesses/readerClient.mjs';

const HELPER = fileURLToPath(new URL('../../cli/server/workspaceProcesses/readerHelper.py', import.meta.url));
const PYTHON = '/usr/bin/python3';
const CAN_READ_AGENT_FILES = process.platform === 'linux' && process.getuid?.() === 0;

function startHelper(t) {
    const child = spawn(PYTHON, ['-I', '-S', HELPER], { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    const frames = [];
    const waiters = [];
    let stderr = '';
    const decoder = createFrameDecoder((value) => {
        frames.push(value);
        for (const waiter of waiters.splice(0)) waiter();
    });
    child.stdout.on('data', (chunk) => decoder.push(chunk));
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    return {
        pid: child.pid,
        frames,
        exited,
        stderr: () => stderr,
        send(...messages) { child.stdin.write(messages.map((message) => `${JSON.stringify(message)}\n`).join('')); },
        sendRaw(text) { child.stdin.write(text); },
        end() { child.stdin.end(); },
        async until(predicate, ms = 5000) {
            const deadline = Date.now() + ms;
            while (!predicate(frames)) {
                if (Date.now() > deadline) throw new Error(`helper frames: ${JSON.stringify(frames.map((f) => [f.type, f.id]))}; stderr: ${stderr}`);
                await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 50); });
            }
        },
        answer(id) { return frames.find((value) => value.type === 'J' && value.id === id)?.message; },
    };
}

test('the helper starts with an empty environment and announces protocol 2 and its own pid', async (t) => {
    const helper = startHelper(t);
    helper.send({ id: 1, op: 'ping' });
    await helper.until(() => helper.answer(1));
    assert.equal(helper.frames[0].type, 'J');
    assert.equal(helper.frames[0].id, 0);
    assert.equal(helper.frames[0].message.ready, true);
    assert.equal(helper.frames[0].message.protocol, 2);
    assert.ok(Number.isSafeInteger(helper.frames[0].message.pid) && helper.frames[0].message.pid > 1);
    assert.equal(helper.frames[0].message.pid, helper.pid, 'the helper reports its own pid');
    assert.deepEqual(helper.answer(1), { id: 1, ok: true });
    helper.end();
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
    assert.equal(helper.stderr(), '');
});

test('two self-test answers interleave their data frames and re-assemble exactly', async (t) => {
    const helper = startHelper(t);
    const first = Buffer.from('first answer, a little longer than the second one');
    const second = Buffer.from('second answer');
    helper.send(
        { id: 5, op: 'echo', data: first.toString('base64'), frame: 4 },
        { id: 6, op: 'echo', data: second.toString('base64'), frame: 3 },
    );
    await helper.until((frames) => frames.filter((value) => value.type === 'E').length === 2);
    const data = (id) => Buffer.concat(helper.frames.filter((value) => value.type === 'D' && value.id === id).map((value) => value.data));
    assert.equal(data(5).toString(), first.toString());
    assert.equal(data(6).toString(), second.toString());
    assert.ok(helper.frames.filter((value) => value.type === 'D' && value.id === 5).every((value) => value.data.length <= 4));
    const order = helper.frames.filter((value) => value.type === 'D').map((value) => value.id);
    assert.deepEqual(order.slice(0, 4), [5, 6, 5, 6], 'the scheduler alternates between answers');
    const ends = helper.frames.filter((value) => value.type === 'E').map((value) => value.id);
    assert.deepEqual(ends, [6, 5]);
});

test('the helper validates every request before anything else', async (t) => {
    const helper = startHelper(t);
    const path = (bytes) => Buffer.from(bytes).toString('base64');
    helper.send(
        { id: 1, op: 'openScript', pid: 5, start: '1', mark: '7', owner: 'o', path: path('a\0b') },
        { id: 2, op: 'openScript', pid: 5, start: '1', mark: '7', owner: 'o', path: path('x'.repeat(4097)) },
        { id: 3, op: 'openScript', pid: 5, start: '1', mark: '7', owner: 'o', path: '' },
        { id: 4, op: 'openScript', pid: 5, start: '01', mark: '7', owner: 'o', path: path('x') },
        { id: 5, op: 'openExecutable', pid: 0, start: '1', mark: '7', owner: 'o' },
        { id: 6, op: 'openExecutable', pid: 5, start: '1', mark: '7', owner: 'o', extra: true },
        { id: 7, op: 'fingerprint', handle: 1, maxBytes: 256 * 1024 * 1024 + 1 },
        { id: 8, op: 'read', handle: 1, offset: 0, length: 0, maxBytes: 10 },
        { id: 9, op: 'confirmDeleted', handle: 1, linkText: path('a\0') },
        { id: 10, op: 'nope' },
        { id: 11, op: 'echo', data: '***', frame: 4 },
        { id: 12, op: 'cancel', target: 999 },
        { id: 13, op: 'openExecutable', pid: 5, start: '1', mark: '7', owner: 'o' },
        { id: 14, op: 'openScript', pid: 5, start: '1', mark: '7', owner: 'o', path: path('x'.repeat(4096)) },
        { id: 15, op: 'openExecutable', pid: 5, start: '1' },
        { id: 16, op: 'openExecutable', pid: 5, start: '1', mark: '07', owner: 'o' },
        { id: 17, op: 'openScript', pid: 5, start: '1', mark: 'x', owner: 'o', path: path('x') },
        { id: 18, op: 'openExecutable', pid: 5, start: '1', mark: '7' },
        { id: 19, op: 'openExecutable', pid: 5, start: '1', mark: '7', owner: '' },
        { id: 20, op: 'openScript', pid: 5, start: '1', mark: '7', owner: 'x'.repeat(257), path: path('x') },
        { id: 21, op: 'openExecutable', pid: 5, start: '1', mark: '7', owner: 7 },
    );
    await helper.until(() => helper.answer(21));
    const code = (id) => [helper.answer(id).code, helper.answer(id).reason];
    assert.deepEqual(code(1), ['not-regular', 'invalid-path']);
    assert.deepEqual(code(2), ['not-regular', 'invalid-path']);
    assert.deepEqual(code(3), ['not-regular', 'invalid-path']);
    assert.deepEqual(code(4), ['invalid-request', 'start']);
    assert.deepEqual(code(5), ['invalid-request', 'pid']);
    assert.deepEqual(code(6), ['invalid-request', 'shape']);
    assert.deepEqual(code(7), ['invalid-request', 'maxBytes']);
    assert.deepEqual(code(8), ['invalid-request', 'length']);
    assert.deepEqual(code(9), ['invalid-request', 'invalid-path']);
    assert.deepEqual(code(10), ['invalid-request', 'shape']);
    assert.deepEqual(code(11), ['invalid-request', 'data']);
    assert.deepEqual(helper.answer(12), { id: 12, ok: true });
    assert.deepEqual(code(15), ['invalid-request', 'shape'], 'mark is required');
    assert.deepEqual(code(16), ['invalid-request', 'mark']);
    assert.deepEqual(code(17), ['invalid-request', 'mark']);
    assert.deepEqual(code(18), ['invalid-request', 'shape'], 'owner is required');
    for (const id of [19, 20, 21]) assert.deepEqual(code(id), ['invalid-request', 'owner']);
    if (!CAN_READ_AGENT_FILES) {
        // Valid requests reach the platform check, which refuses outside podman's namespace.
        assert.equal(helper.answer(13).code, 'reader-unavailable');
        assert.equal(helper.answer(14).code, 'reader-unavailable');
    }
});

test('protocol violations end the helper with status 2', async (t) => {
    for (const input of [
        'not json\n',
        '{"op":"ping"}\n',
        '{"id":0,"op":"ping"}\n',
        '{"id":4294967296,"op":"ping"}\n',
        `{"id":7,"op":"echo","data":"${Buffer.alloc(30000).toString('base64')}","frame":1}\n{"id":7,"op":"ping"}\n`,
        `${'x'.repeat(70000)}`,
    ]) {
        const helper = startHelper(t);
        helper.sendRaw(input);
        const { code } = await helper.exited;
        assert.equal(code, 2, `input ${input.slice(0, 40)}`);
    }
});

test('the real client launches the real helper and stops it', async () => {
    const spawned = [];
    const reader = createReader({
        command: [PYTHON, '-I', '-S', HELPER],
        timeoutMs: 5000,
        spawn(binary, args, options) {
            const child = spawn(binary, args, options);
            spawned.push({ options, child });
            return child;
        },
    });
    await reader.start();
    assert.deepEqual(spawned[0].options.env, {});
    if (!CAN_READ_AGENT_FILES) {
        await assert.rejects(reader.openExecutable({ pid: 1, start: 1, mark: 1, owner: 'o' }), { code: 'reader-unavailable' });
        await assert.rejects(reader.openScript({ pid: 1, start: 1, mark: 1, owner: 'o', path: '/x' }), { code: 'reader-unavailable' });
    }
    await reader.stop();
    assert.equal(spawned[0].child.exitCode, 0);
    assert.equal(spawned.length, 1);
});

test('the helper creates everything before a fork and talks to its child over a connection socket', () => {
    const source = fs.readFileSync(HELPER, 'utf8');
    const lines = source.split('\n');
    const firstCode = lines.findIndex((line) => /^(def|class) /.test(line));
    const imports = lines.map((line, index) => [line, index]).filter(([line]) => /^\s*(?:import\s+[\w.]+\s*$|import\s+[\w.]+(?:,|\s+as\s)|from\s+[\w.]+\s+import\s)/.test(line));
    assert.ok(imports.length > 0);
    for (const [line, index] of imports) {
        assert.ok(index < firstCode && !/^\s/.test(line), `import outside the module header: ${line}`);
    }
    assert.match(source, /socket\.socketpair\(socket\.AF_UNIX, socket\.SOCK_SEQPACKET\)/);
    assert.doesNotMatch(source, /SOCK_DGRAM/);
    assert.match(source, /del sys\.path\[:\], sys\.meta_path\[:\], sys\.path_hooks\[:\]/);
    for (const call of ['os.setgroups(groups)', 'os.setresgid(gid, gid, gid)', 'os.setresuid(uid, uid, uid)',
        'CAPSET(ctypes.byref(CAP_HEADER), ctypes.byref(CAP_ZERO))', 'CAPGET(ctypes.byref(CAP_HEADER), ctypes.byref(CAP_CHECK))']) {
        assert.ok(source.includes(call), call);
    }
    const inOrder = (message, ...needles) => {
        let at = 0;
        for (const needle of needles) {
            const next = source.indexOf(needle, at);
            assert.ok(next > 0, `${message}: missing ${needle}`);
            at = next + needle.length;
        }
    };
    inOrder('the child checks the identity, enters the root, drops its rights and only then resolves the path',
        'uid, gid, groups = process_ids(pid_fd)', "require_identity(pid_fd, spec['start'], spec['mark'])",
        'os.fchdir(root_fd)', 'os.chroot(', 'drop_privileges(uid, gid, groups)', 'require_reachable_cwd()',
        'return child_open(path, tables, roots, private_pin)');
    inOrder('the child classifies an O_PATH descriptor before any stat or reopen',
        'path_fd = openat2(path, O_PATH)', "mount_id = mount_id_of(tables['fdinfo'], path_fd)", 'classify(mount_id,', 'info = os.fstat(path_fd)',
        "reopen_for_reading(path_fd, tables['fd'])");
    inOrder('the parent classifies a received script descriptor before any stat or reopen',
        'def complete(self, result, path_fd):', 'mount = classify_here(path_fd, self.pid_fd)',
        'require_identity(self.pid_fd', 'info = os.fstat(path_fd)', 'reopen_for_reading(path_fd, State.fd_dir_fd)');
    inOrder('the parent classifies the root before it opens the executable or forks for a script',
        'def open_executable(', 'root_fd = trusted_root(pid_fd)', "path_fd = os.open('exe', O_PATH",
        'def open_script(', 'require_not_stalled(owner)', 'root_fd = trusted_root(pid_fd)', 'enqueue(ScriptJob(',
        'def confirm_deleted(', 'require_not_stalled(handle.owner)', 'root_fd = trusted_root(pid_fd)', 'enqueue(ConfirmJob(');
    const rootOpens = [...source.matchAll(/os\.open\('root'/g)].map((match) => match.index);
    assert.equal(rootOpens.length, 1, 'a root is opened in one place only');
    assert.ok(rootOpens[0] > source.indexOf('def open_root(') && rootOpens[0] < source.indexOf('def trusted_root('),
        'that place is open_root');
    assert.equal([...source.matchAll(/open_root\(/g)].length, 3, 'trusted_root and process mount description use the single root opener');
    inOrder('an executable is opened O_PATH and classified before any stat or reopen',
        "path_fd = os.open('exe', O_PATH", 'mount = classify_here(path_fd, pid_fd)', 'require_identity(pid_fd, start, mark)',
        'info = os.fstat(path_fd)', 'reopen_for_reading(path_fd, State.fd_dir_fd)');
    assert.doesNotMatch(source, /waitpid\([^)]*,\s*0\)/, 'the parent never waits for a child');
    assert.match(source, /RESOLVE_NO_MAGICLINKS = 0x02/);
    assert.doesNotMatch(source, /\b(execv|execl|subprocess|os\.system|popen)\b/i, 'the helper never executes anything');
});

// Loads the real helper module (its main loop does not run) and exercises the parts that need
// no /proc and no user namespace.
const HARNESS = String.raw`
import importlib.util, json, os, signal, socket, sys, time
spec = importlib.util.spec_from_file_location('reader_helper', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
out = {}

def outcome(function):
    try:
        return ['ok', function()]
    except m.Refusal as error:
        return [error.code, error.reason]

long_point = b'/' + b'a' * 4200
target = b'\n'.join([
    b'21 1 0:45 / / rw,relatime - fuse.fuse-overlayfs fuse-overlayfs rw,user_id=0',
    b'22 21 0:50 / /code ro,relatime - virtiofs share rw',
    b'23 21 0:60 / /dev/shm rw - tmpfs shm rw',
    b'24 21 0:70 / /mnt/agent rw - fuse.agentfs agentfs rw',
    b'25 21 0:71 / /proc rw - proc proc rw',
    b'26 21 0:72 / /mnt/own rw - overlay overlay rw',
    b'27 21 0:73 / ' + long_point + b' rw - tmpfs t rw',
    b'28 21 0:74 / /odd\\377\\040name rw - ramfs r ro',
])
own = b'1 0 0:45 / / rw - fuse.fuse-overlayfs x rw\n2 1 0:50 / /w rw - virtiofs share rw\n'
table, devices = m.parse_mountinfo(target), m.devices_of(own)
out['classify'] = {str(i): outcome(lambda i=i: m.classify(i, table, devices)) for i in (21, 22, 23, 24, 25, 26, 27, 28, 99)}

fields = [b'S'] + [b'0'] * 18 + [b'555'] + [b'0'] * 5 + [b'777'] + [b'0'] * 20
out['identity'] = list(m.identity_of(b'123 (odd) name) ' + b' '.join(fields)))

class Job:
    def __init__(self, owner):
        self.owner = owner
now = 1000.0
def decide(children, running, owner):
    m.CHILDREN.clear(); m.CHILDREN.update(children)
    m.RUNNING.clear(); m.RUNNING.update({index: Job(name) for index, name in enumerate(running)})
    return m.schedule(Job(owner), now)
out['schedule'] = {
    'two stuck': decide({1: ['A', 990.0], 2: ['A', 995.0]}, [], 'A'),
    'other owner while A is stalled': decide({1: ['A', 990.0], 2: ['A', 995.0]}, [], 'B'),
    'one stuck': decide({1: ['A', 990.0]}, [], 'A'),
    'own child running': decide({}, ['A'], 'A'),
    'another owner running': decide({}, ['A'], 'B'),
    'running slots full': decide({}, ['A', 'B', 'C', 'D'], 'E'),
    'stuck children hold no running slot': decide({i: ['S%d' % i, 990.0] for i in range(8)}, [], 'E'),
}
out['constants'] = [m.MAX_RUNNING_PER_OWNER, m.MAX_STUCK_PER_OWNER, m.MAX_RUNNING, m.MAX_UNREAPED, m.MAX_HANDLES]

# Sixteen PID namespaces of one agent (a robot's inner containers) share the agent's budget:
# every launch is followed by its child getting stuck.
m.CHILDREN.clear(); m.RUNNING.clear()
decisions = []
for namespace in range(16):
    decision = m.schedule(Job('robot'), now)
    decisions.append(decision)
    if decision == 'launch':
        m.CHILDREN[1000 + namespace] = ['robot', now - 5]  # killed 5 s ago and still there: stuck
out['sixteenNamespaces'] = decisions
out['cleanBesideRobot'] = m.schedule(Job('clean'), now)

# The global unreaped cap reached by several stalled owners: owners holding a stuck child are
# refused, a clean owner is still launched.
m.CHILDREN.clear(); m.RUNNING.clear()
for index in range(m.MAX_UNREAPED - 1):
    m.CHILDREN[3000 + index] = ['hostile-%d' % (index % 15), now - 5]
m.CHILDREN[4000] = ['single', now - 5]
out['cap'] = {'unreaped': len(m.CHILDREN), 'ownerWithOneStuck': m.schedule(Job('single'), now),
              'cleanOwner': m.schedule(Job('clean'), now), 'hostile': m.schedule(Job('hostile-0'), now)}

long_ago = time.monotonic() - 10  # both killed 10 s ago and still unreaped: stuck
m.CHILDREN.clear(); m.CHILDREN.update({1: ['A', long_ago], 2: ['A', long_ago]}); m.RUNNING.clear()
out['stalled'] = outcome(lambda: m.require_not_stalled('A'))
out['notStalled'] = outcome(lambda: m.require_not_stalled('B'))
m.CHILDREN.clear()

def sleeper(seconds, before=None):
    pid = os.fork()
    if pid == 0:
        if before:
            before()
        time.sleep(seconds)
        os._exit(0)
    return pid
m.CHILDREN.clear()
pid = sleeper(5)
m.CHILDREN[pid] = ['K', 0.0]
started = time.monotonic(); m.reap_children(); spent = time.monotonic() - started
kept = pid in m.CHILDREN
os.kill(pid, signal.SIGKILL)
for _ in range(100):
    m.reap_children()
    if pid not in m.CHILDREN:
        break
    time.sleep(0.02)
out['reap'] = {'fast': spent < 0.5, 'keptWhileAlive': kept, 'reapedAfterExit': pid not in m.CHILDREN}

kind = getattr(socket, 'SOCK_SEQPACKET', socket.SOCK_STREAM)
try:
    parent, child = socket.socketpair(socket.AF_UNIX, kind)
except OSError:
    parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
pid = sleeper(5, lambda: child.sendmsg([b'{"ok":true,"exists":false}']))
child.close()
job = m.ConfirmJob.__new__(m.ConfirmJob)
m.ChildJob.__init__(job, 1, None, None, (1, '1', '1', 'K'), b'/x')
job.sock, job.child = parent, pid
m.RUNNING.clear(); m.RUNNING[parent.fileno()] = job
m.CHILDREN.clear(); m.CHILDREN[pid] = ['K', time.monotonic() + 9]
time.sleep(0.2)
started = time.monotonic(); result, fd = job.collect(); spent = time.monotonic() - started
out['collect'] = {'result': result, 'fd': fd, 'fast': spent < 0.5, 'stillCounted': pid in m.CHILDREN,
                  'running': len(m.RUNNING)}
os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0)

written = []
m.write_all = written.append
sent = m.answer(5, big='x' * 70000)
small = json.loads(written[-1][5:])
out['oversize'] = {'sent': sent, 'answer': small, 'frameBytes': len(written[-1])}
fd = os.open('/dev/null', os.O_RDONLY)
m.HANDLES.clear(); m.State.reserved = 1
m.publish(9, fd, (1, '1', '1', 'K'), os.stat('/'), {'id': 1, 'point': 'x' * 70000, 'fstype': 'tmpfs', 'readOnly': False}, None)
try:
    os.fstat(fd)
    closed = False
except OSError:
    closed = True
out['publishRollback'] = {'handles': len(m.HANDLES), 'closed': closed, 'reserved': m.State.reserved,
                          'answer': json.loads(written[-1][5:])}
# A process whose root is on an unaccepted file system: refused by the parent for every
# operation, with no fork. Only /proc access is replaced; the trust rule is the real one.
import base64
forks = []
real_fork = os.fork
def no_fork():
    forks.append(1)
    raise AssertionError('fork attempted')
os.fork = no_fork
m.require_platform = lambda: None
m.open_process = lambda pid: os.open('/', os.O_RDONLY)
m.require_identity = lambda pid_fd, start, mark: None
m.open_root = lambda pid_fd: os.open('/', os.O_RDONLY)
root_mount = {'id': 26}
m.classify_here = lambda fd, pid_fd: m.classify(root_mount['id'], table, devices)
m.pool_request_inputs = lambda *a: (1000, 1000, [1000], 1, 1, root_mount['id'], (1, 1), os.open('/dev/null', os.O_RDONLY), None)
m.HANDLES.clear(); m.State.reserved = 0; m.CHILD_QUEUE.clear(); m.PENDING.clear()
m.HANDLES[7] = m.Handle(os.open('/dev/null', os.O_RDONLY), (5, '1', '1', 'robot'), os.stat('/'))
b64 = lambda text: base64.b64encode(text).decode('ascii')
del written[:]
for request in (
    {'id': 41, 'op': 'openScript', 'pid': 5, 'start': '1', 'mark': '1', 'owner': 'robot', 'path': b64(b'/own.js')},
    {'id': 42, 'op': 'openExecutable', 'pid': 5, 'start': '1', 'mark': '1', 'owner': 'robot'},
    {'id': 43, 'op': 'confirmDeleted', 'handle': 7, 'linkText': b64(b'/x (deleted)')},
):
    m.handle_line(json.dumps(request).encode('utf-8'))
answers = [json.loads(item[5:]) for item in written]
out['untrustedRoot'] = {'answers': [[a['id'], a.get('code'), a.get('reason')] for a in answers], 'forks': len(forks),
                        'queued': len(m.CHILD_QUEUE), 'pending': len(m.PENDING), 'reserved': m.State.reserved}
# The same request with an accepted root is queued for a child (it would fork only when launched).
root_mount['id'] = 21
m.handle_line(json.dumps({'id': 44, 'op': 'openScript', 'pid': 5, 'start': '1', 'mark': '1', 'owner': 'robot',
                          'path': b64(b'/own.js')}).encode('utf-8'))
out['trustedRoot'] = {'queued': len(m.CHILD_QUEUE), 'forks': len(forks)}
# A failing fork refuses only that job, and the helper goes on.
m.CHILDREN.clear(); m.RUNNING.clear(); del written[:]
def failing_fork():
    raise OSError(11, 'Resource temporarily unavailable')
os.fork = failing_fork
m.service_children()
out['forkFailure'] = {'answers': [json.loads(item[5:]) for item in written], 'queued': len(m.CHILD_QUEUE),
                      'running': len(m.RUNNING), 'reserved': m.State.reserved}
os.fork = real_fork
print(json.dumps(out))
`;

let harnessOutput = null;
function runHarness() {
    harnessOutput ||= new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', HARNESS, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr))));
    });
    return harnessOutput;
}

test('helper internals: classification, identity, stall refusal, non-blocking children, answer size', async () => {
    const output = await runHarness();
    const c = output.classify;
    assert.deepEqual(c['21'], ['ok', { id: 21, point: '/', fstype: 'fuse.fuse-overlayfs', readOnly: false }], 'container root: device also mounted by the helper');
    assert.deepEqual(c['22'], ['ok', { id: 22, point: '/code', fstype: 'virtiofs', readOnly: true }]);
    assert.deepEqual(c['23'], ['ok', { id: 23, point: '/dev/shm', fstype: 'tmpfs', readOnly: false }], 'in-memory file system');
    assert.deepEqual(c['24'], ['untrusted-fs', 'fuse.agentfs'], "the agent's own FUSE file system");
    assert.deepEqual(c['25'], ['pseudo-fs', 'proc']);
    assert.deepEqual(c['26'], ['untrusted-fs', 'overlay'], 'a kernel overlay the agent mounted');
    assert.equal(c['27'][0], 'ok');
    assert.equal(c['27'][1].point, null, 'a mount point longer than 4096 bytes is unknown');
    assert.deepEqual(c['28'], ['ok', { id: 28, point: '/odd� name', fstype: 'ramfs', readOnly: true }]);
    assert.deepEqual(c['99'], ['untrusted-fs', 'mount-not-in-process-table']);
    assert.deepEqual(output.identity, ['555', '777'], 'start time is field 22 and the mark field 28');
    assert.deepEqual(output.schedule, {
        'two stuck': 'refuse', 'other owner while A is stalled': 'launch', 'one stuck': 'launch',
        'own child running': 'wait', 'another owner running': 'launch', 'running slots full': 'wait',
        'stuck children hold no running slot': 'launch',
    });
    assert.deepEqual(output.constants, [1, 2, 4, 32, 1024]);
    assert.deepEqual(output.stalled, ['agent-stalled', 'owner-stalled']);
    assert.equal(output.notStalled[0], 'ok');
    assert.deepEqual(output.reap, { fast: true, keptWhileAlive: true, reapedAfterExit: true });
    assert.deepEqual(output.collect, { result: { ok: true, exists: false }, fd: null, fast: true, stillCounted: true, running: 0 },
        'a child that answered and then hangs never holds up the parent');
    assert.equal(output.oversize.sent, false);
    assert.deepEqual(output.oversize.answer, { id: 5, ok: false, code: 'reader-unavailable', reason: 'answer-too-large' });
    assert.ok(output.oversize.frameBytes < 200);
    assert.deepEqual(output.publishRollback, { handles: 0, closed: true, reserved: 0,
        answer: { id: 9, ok: false, code: 'reader-unavailable', reason: 'answer-too-large' } });
});

test('per-owner stall budget: many namespaces of one agent, other owners, the global cap and untrusted roots', async () => {
    const output = await runHarness();
    assert.deepEqual(output.sixteenNamespaces, ['launch', 'launch', ...Array(14).fill('refuse')],
        'sixteen namespaces of one owner share one budget: the third stuck child is never launched');
    assert.equal(output.cleanBesideRobot, 'launch', 'another owner is launched while the first is stalled');
    assert.deepEqual(output.cap, { unreaped: 32, ownerWithOneStuck: 'refuse', cleanOwner: 'launch', hostile: 'refuse' },
        'at the global cap only owners that hold stuck children are refused');
    assert.deepEqual(output.untrustedRoot, {
        answers: [[41, 'untrusted-fs', 'overlay'], [42, 'untrusted-fs', 'overlay'], [43, 'untrusted-fs', 'overlay']],
        forks: 0, queued: 0, pending: 0, reserved: 0,
    }, 'a root on an unaccepted file system is refused by the parent, with no child, for every operation');
    assert.deepEqual(output.trustedRoot, { queued: 1, forks: 0 });
    // On macOS the socket pair already fails (no SEQPACKET); on Linux the patched fork does.
    const [refused] = output.forkFailure.answers;
    assert.deepEqual({ ...output.forkFailure, answers: undefined }, { answers: undefined, queued: 0, running: 0, reserved: 0 });
    assert.equal(output.forkFailure.answers.length, 1);
    assert.equal(refused.id, 44);
    assert.equal(refused.code, 'reader-unavailable');
    assert.match(refused.reason, /^launch:E[A-Z]+$/, 'a failing launch refuses that job and the helper goes on');
});

// Drives the real scheduling: request handling, service_children, the real launch() with a real
// fork, collect, stop_child and reaping. Only the forked child's body is replaced (it answers at
// once, answers late, or hangs, chosen by the looked-up path) and /proc access is stubbed. Where
// os.kill is replaced by a no-op, a killed child survives its SIGKILL, as one blocked in an
// agent's FUSE request does.
const SCHEDULING_HARNESS = String.raw`
import base64, importlib.util, json, os, select, signal, socket, sys, time
try:
    pair = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    pair[0].close(); pair[1].close()
except OSError:
    socket.SOCK_SEQPACKET = socket.SOCK_STREAM  # macOS has no SEQPACKET socket pairs
spec = importlib.util.spec_from_file_location('reader_helper', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
out = {}
written = []
m.write_all = written.append
m.require_platform = lambda: None
m.open_process = lambda pid: os.open('/', os.O_RDONLY)
m.require_identity = lambda pid_fd, start, mark: None
m.open_root = lambda pid_fd: os.open('/', os.O_RDONLY)
m.classify_here = lambda fd, pid_fd: {'id': 1, 'point': '/', 'fstype': 'tmpfs', 'readOnly': False}
m.CHILD_SECONDS = 0.4
m.KILL_GRACE_SECONDS = 0.5
launched = []
real_launch = m.ChildJob.launch
def recording_launch(self):
    launched.append(self.rid)
    real_launch(self)
m.ChildJob.launch = recording_launch
def fake_child_main(sock, pid_fd, root_fd, spec):
    try:
        if spec['path'] == b'/late':
            time.sleep(0.3)
        if spec['path'] in (b'/ok', b'/late'):
            sock.sendmsg([b'{"ok":true,"exists":false}'])
        else:
            time.sleep(20)
    finally:
        os._exit(0)
m.child_main = fake_child_main
real_kill = os.kill
handles, counter = {}, [1000]

def handle_for(owner):
    if owner not in handles:
        hid = 100 + len(handles)
        m.HANDLES[hid] = m.Handle(os.open('/dev/null', os.O_RDONLY), (5, '1', '1', owner), os.stat('/'))
        handles[owner] = hid
    return handles[owner]
def request(owner, mode):
    counter[0] += 1
    m.handle_line(json.dumps({'id': counter[0], 'op': 'confirmDeleted', 'handle': handle_for(owner),
                              'linkText': base64.b64encode(mode).decode('ascii')}).encode('utf-8'))
    return counter[0]
def cancel(target):
    counter[0] += 1
    m.handle_line(json.dumps({'id': counter[0], 'op': 'cancel', 'target': target}).encode('utf-8'))
def code(rid):
    for item in written:
        message = json.loads(item[5:])
        if message['id'] == rid:
            return 'ok' if message.get('ok') else message.get('code')
    return None
def pump(seconds, until=lambda: False):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        m.service_children()
        fds = list(m.RUNNING)
        if fds:
            readable, _, _ = select.select(fds, [], [], 0.02)
            for fd in readable:
                if fd in m.RUNNING:
                    m.RUNNING[fd].finish()
        else:
            time.sleep(0.02)
        if until():
            return True
    return False
def reset():
    os.kill = real_kill
    for job in list(m.RUNNING.values()):
        job.stop_child()
    for pid in list(m.CHILDREN):
        try:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        except OSError:
            pass
    for table in (m.CHILDREN, m.RUNNING, m.PENDING):
        table.clear()
    m.CHILD_QUEUE.clear()
    del written[:], launched[:]

# Two owners whose child never answers, and a third owner served meanwhile.
reset()
x, y, z = request('X', b'/hang'), request('Y', b'/hang'), request('Z', b'/ok')
pump(0.3, lambda: code(z) is not None)
served = code(z)
pump(3, lambda: code(x) and code(y) and not m.CHILDREN)
out['twoHang'] = {'z': served, 'x': code(x), 'y': code(y), 'stalled': [m.stalled('X'), m.stalled('Y')],
                  'stuck': [m.stuck_children('X'), m.stuck_children('Y')], 'launched': [launched.index(r) for r in (x, y, z)]}

# A child that answers late, but before its deadline and kill: delivered, owner not stalled.
reset()
late = request('L', b'/late')
pump(2, lambda: code(late) is not None and not m.CHILDREN)
out['late'] = {'answer': code(late), 'stuck': m.stuck_children('L'), 'stalled': m.stalled('L')}

# An answer waiting in the socket when the deadline passes (one slow loop turn) is delivered.
reset()
waiting = request('W', b'/ok')
m.service_children()  # launches the child
time.sleep(0.6)  # the child answered long ago; its deadline has passed meanwhile
m.service_children()
out['answerAtDeadline'] = {'answer': code(waiting), 'stalled': m.stalled('W')}

# A killed child that dies promptly never makes its owner stuck, however often it happens.
reset()
answers = []
for _ in range(5):
    rid = request('P', b'/hang')
    pump(3, lambda: code(rid) is not None and not m.CHILDREN)
    answers.append(code(rid))
final = request('P', b'/ok')
pump(2, lambda: code(final) is not None)
out['diesPromptly'] = {'answers': answers, 'stuck': m.stuck_children('P'), 'stalled': m.stalled('P'),
                       'final': code(final)}

# Children that survive their SIGKILL: the slot stays held while they die, each becomes stuck
# after the grace time, two stall the owner and a third request is refused without a fork.
# Another owner is served throughout.
reset()
os.kill = lambda pid, sig: None
h1 = request('H', b'/hang')
h2 = request('H', b'/ok')
pump(0.5, lambda: code(h1) is not None)
first_answer = code(h1)
window = {'stuck': m.stuck_children('H'), 'dying': m.dying_children('H'), 'secondLaunched': h2 in launched}
b1 = request('B', b'/ok')
pump(0.3, lambda: code(b1) is not None)
window['otherOwner'] = code(b1)
pump(1, lambda: h2 in launched)
after_grace = {'stuck': m.stuck_children('H'), 'secondLaunched': h2 in launched}
pump(1, lambda: code(h2) is not None)
h3 = request('H', b'/hang')
pump(1.5, lambda: code(h3) is not None and m.stuck_children('H') == 2)
h4 = request('H', b'/ok')
pump(0.3)
b2 = request('B', b'/ok')
pump(0.5, lambda: code(b2) is not None)
out['survivesKill'] = {'first': first_answer, 'window': window, 'afterGrace': after_grace, 'second': code(h2),
                       'third': code(h3), 'stuck': m.stuck_children('H'), 'fourth': code(h4),
                       'fourthLaunched': h4 in launched, 'otherOwnerAfter': code(b2)}

# M-1: a cancel after a client timeout does not make the child stuck at once, but the owner gets
# no second child until the cancelled one is reaped or stuck.
reset()
c1 = request('C', b'/hang')
pump(0.2, lambda: c1 in launched)
cancel(c1)
c2 = request('C', b'/ok')
prompt = {'stuckAtOnce': m.stuck_children('C'), 'secondLaunchedAtOnce': c2 in launched}
pump(1, lambda: code(c2) is not None)
prompt.update({'second': code(c2), 'stuck': m.stuck_children('C'), 'cancelledAnswered': code(c1)})
reset()
os.kill = lambda pid, sig: None
d1 = request('D', b'/hang')
pump(0.2, lambda: d1 in launched)
cancel(d1)
d2 = request('D', b'/hang')
pump(0.2)
held = {'stuck': m.stuck_children('D'), 'secondLaunched': d2 in launched}
pump(1, lambda: d2 in launched)
cancel(d2)
pump(1, lambda: m.stuck_children('D') == 2)
d3 = request('D', b'/ok')
pump(0.3)
out['cancelled'] = {'killable': prompt, 'heldWhileDying': held, 'stuck': m.stuck_children('D'),
                    'third': code(d3), 'thirdLaunched': d3 in launched}

# Queue order between owners: a second job of a busy owner waits, later owners go first.
reset()
labels = {}
for label, owner, mode in (('A1', 'A', b'/hang'), ('A2', 'A', b'/ok'), ('B1', 'B', b'/ok'), ('C1', 'C', b'/ok')):
    labels[request(owner, mode)] = label
byname = {label: rid for rid, label in labels.items()}
pump(0.3, lambda: code(byname['B1']) and code(byname['C1']))
early = [labels[rid] for rid in launched]
still_waiting = code(byname['A2']) is None
pump(3, lambda: code(byname['A2']) is not None)
out['order'] = {'early': early, 'a2Waited': still_waiting, 'all': [labels[rid] for rid in launched],
                'answers': {label: code(rid) for rid, label in labels.items()}}

# Jobs still queued are refused once their owner becomes stalled; other owners go on.
reset()
os.kill = lambda pid, sig: None
queued = {label: request(owner, mode) for label, owner, mode in (
    ('H1', 'S', b'/hang'), ('H2', 'S', b'/hang'), ('H3', 'S', b'/ok'), ('H4', 'S', b'/ok'), ('B1', 'B', b'/ok'))}
pump(5, lambda: all(code(rid) for rid in queued.values()))
out['queuedRefused'] = {'answers': {label: code(rid) for label, rid in queued.items()},
                        'launched': sorted(label for label, rid in queued.items() if rid in launched)}
reset()
print(json.dumps(out))
`;

let schedulingOutput = null;
function runScheduling() {
    schedulingOutput ||= new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', SCHEDULING_HARNESS, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr || stdout))));
    });
    return schedulingOutput;
}

test('scheduling: two owners whose child never answers, while a third owner is served', async () => {
    const { twoHang } = await runScheduling();
    assert.equal(twoHang.z, 'ok', 'the third owner is answered while the other two hang');
    assert.deepEqual([twoHang.x, twoHang.y], ['timeout', 'timeout']);
    assert.deepEqual(twoHang.stalled, [false, false], 'a lookup that ends at the time limit stalls nobody');
    assert.deepEqual(twoHang.stuck, [0, 0]);
    assert.deepEqual(twoHang.launched, [0, 1, 2], 'all three owners ran at the same time');
});

test('scheduling: a late answer before the kill is delivered and its owner is not stalled', async () => {
    const { late } = await runScheduling();
    assert.deepEqual(late, { answer: 'ok', stuck: 0, stalled: false });
});

test('scheduling: an answer waiting in the socket when the deadline passes is delivered, not expired', async () => {
    const { answerAtDeadline } = await runScheduling();
    assert.deepEqual(answerAtDeadline, { answer: 'ok', stalled: false });
});

test('scheduling: a killed child that dies promptly never makes its owner stuck', async () => {
    const { diesPromptly } = await runScheduling();
    assert.deepEqual(diesPromptly.answers, Array(5).fill('timeout'));
    assert.equal(diesPromptly.stuck, 0);
    assert.equal(diesPromptly.stalled, false);
    assert.equal(diesPromptly.final, 'ok', 'five time limits in a row leave the owner served');
});

test('scheduling: children surviving their kill hold the slot, become stuck, and two stall the owner', async () => {
    const { survivesKill } = await runScheduling();
    assert.equal(survivesKill.first, 'timeout');
    assert.deepEqual(survivesKill.window, { stuck: 0, dying: 1, secondLaunched: false, otherOwner: 'ok' },
        'between the kill and the grace time the child is not stuck, but no second child of that owner runs');
    assert.deepEqual(survivesKill.afterGrace, { stuck: 1, secondLaunched: true });
    assert.equal(survivesKill.second, 'ok');
    assert.equal(survivesKill.third, 'timeout');
    assert.equal(survivesKill.stuck, 2);
    assert.equal(survivesKill.fourth, 'agent-stalled', 'with two stuck children the owner is refused');
    assert.equal(survivesKill.fourthLaunched, false, 'without a fork');
    assert.equal(survivesKill.otherOwnerAfter, 'ok', 'other owners are still served');
});

test('scheduling: a child cancelled after a client timeout holds its slot until reaped or stuck (M-1)', async () => {
    const { cancelled } = await runScheduling();
    assert.deepEqual(cancelled.killable, {
        stuckAtOnce: 0, secondLaunchedAtOnce: false, second: 'ok', stuck: 0, cancelledAnswered: null,
    }, 'a cancelled child that dies is reaped; the next lookup runs after it and nothing is stuck');
    assert.deepEqual(cancelled.heldWhileDying, { stuck: 0, secondLaunched: false },
        'no second child while the cancelled one is dying');
    assert.equal(cancelled.stuck, 2);
    assert.equal(cancelled.third, 'agent-stalled');
    assert.equal(cancelled.thirdLaunched, false);
});

test('scheduling: queue order between owners', async () => {
    const { order } = await runScheduling();
    assert.deepEqual(order.early, ['A1', 'B1', 'C1'], "A's second job waits for A's running child; B and C go first");
    assert.equal(order.a2Waited, true);
    assert.deepEqual(order.all, ['A1', 'B1', 'C1', 'A2']);
    assert.deepEqual(order.answers, { A1: 'timeout', A2: 'ok', B1: 'ok', C1: 'ok' });
});

test('scheduling: jobs still queued are refused when their owner becomes stalled', async () => {
    const { queuedRefused } = await runScheduling();
    assert.deepEqual(queuedRefused.answers, { H1: 'timeout', H2: 'timeout', H3: 'agent-stalled', H4: 'agent-stalled', B1: 'ok' });
    assert.deepEqual(queuedRefused.launched, ['B1', 'H1', 'H2'], 'no child is forked for the refused jobs');
});

test('a reaped child and a reused numeric pid are never signalled by an old job', async () => {
    const script = String.raw`
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
job = m.ChildJob(1, None, None, (1, '1', '1', 'owner'), b'/x')
job.child = 123
signals = []
os.kill = lambda pid, sig: signals.append(pid)
os.waitpid = lambda pid, flags: (pid, 0)
m.CHILDREN[123] = ['owner', None, job]
m.reap_children()
job.stop_child()
job.child = 123
m.CHILDREN[123] = ['other', None, object()]
job.stop_child()
print(json.dumps(signals))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, []);
});

test('Box script containment compares the opened file and trusted directory identities', async () => {
    const script = String.raw`
import importlib.util, json, os, sys, tempfile
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
with tempfile.TemporaryDirectory() as base:
    root = os.path.realpath(os.path.join(base, 'trusted')); os.mkdir(root)
    inside = os.path.join(root, 'script'); outside = os.path.join(base, 'private')
    open(inside, 'w').write('ok'); open(outside, 'w').write('private')
    os.symlink(inside, os.path.join(root, 'inside-link'))
    os.symlink(outside, os.path.join(root, 'outside-link'))
    view = os.path.join(base, 'target-view'); os.mkdir(view)
    view_file = os.path.join(view, 'script'); open(view_file, 'w').write('different mount view')
    info = os.stat(root)
    trusted_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    other_fd = os.open(view, os.O_RDONLY | os.O_DIRECTORY)
    roots = [(os.fsencode(root), trusted_fd)]
    paths = {}; real_readlink = os.readlink
    def readlink(path, dir_fd=None):
        if dir_fd == 99: return os.fsencode(paths[int(path)])
        return real_readlink(path, dir_fd=dir_fd)
    os.readlink = readlink
    real_fstat = os.fstat
    target_dirs = set()
    def fake_stat(fd):
        return info if fd in target_dirs else real_fstat(fd)
    os.fstat = fake_stat
    target_view = [False]
    def open_fake(path, flags, dir_fd=m.AT_FDCWD, resolve=0):
        flags = os.O_RDONLY | (os.O_DIRECTORY if flags & os.O_DIRECTORY else 0)
        if target_view[0] and dir_fd == m.AT_FDCWD and path == os.fsencode(root):
            fd = os.open(view, flags); target_dirs.add(fd); return fd
        return os.open(path, flags, **({} if dir_fd == m.AT_FDCWD else {'dir_fd': dir_fd}))
    m.openat2 = open_fake
    def check(path, selected_roots, reported=None):
        fd = os.open(path, os.O_RDONLY); paths[fd] = reported or os.path.realpath(path)
        try:
            m.require_box_script(fd, 99, selected_roots)
            return 'allowed'
        except m.Refusal:
            return 'refused'
        finally: os.close(fd)
    results = [check(os.path.join(root, 'inside-link'), roots),
               check(os.path.join(root, 'outside-link'), roots),
               check(inside, [(os.fsencode(root), other_fd)])]
    target_view[0] = True
    results.append(check(view_file, roots, inside))
    os.fstat = real_fstat
    os.close(trusted_fd); os.close(other_fd)
    print(json.dumps(results))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, ['allowed', 'refused', 'refused', 'refused']);
});

test('mountinfo projection preserves bytes, rejects stacked mounts, and binds identity to mount ID', async () => {
    const script = String.raw`
import base64, errno, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
raw = (b'1 0 0:1 / / rw - ext4 x rw\n'
       b'2 1 0:9 /physical\\040root /workspace rw - ext4 x rw\n'
       b'3 1 0:77 / /private rw - tmpfs x rw\n')
table = m.parse_mountinfo(raw)
resolved = m.resolve_mount_sources([b'/workspace/dir', b'/private/a'], raw)
stacked = raw + b'4 1 0:10 /hidden /workspace rw - ext4 x rw\n'
ambiguous = m.resolve_mount_sources([b'/workspace/dir'], stacked)
entry = m.select_mount(table, b'/private', exact=True)[1]
# A directory bind on the test filesystem. macOS can return a negative device ID for /dev/null.
directory = os.path.dirname(sys.argv[1])
expected = os.stat(directory)
m.openat2 = lambda path, flags: os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
m.mount_id_of = lambda fdinfo, fd: 3
found = m.mount_bind_identity(3, table, 0)
m.mount_id_of = lambda fdinfo, fd: 4
missing = m.mount_bind_identity(3, table, 0)
m.openat2 = lambda *a, **k: (_ for _ in ()).throw(OSError(errno.EAGAIN, 'temporary'))
try: m.mount_bind_identity(3, table, 0, required=True); temporary = 'allowed'
except m.Refusal as error: temporary = error.code
optional = m.mount_bind_identity(3, table, 0)
print(json.dumps({'resolved': resolved, 'ambiguous': ambiguous, 'entry': entry,
                  'device': str(expected.st_dev), 'inode': str(expected.st_ino),
                  'found': found, 'missing': missing, 'temporary': temporary, 'optional': optional}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    const decode = (value) => Buffer.from(value, 'base64').toString();
    assert.equal(output.resolved[0].deviceId, '0:9');
    assert.equal(decode(output.resolved[0].rootB64), '/physical root/dir');
    assert.equal(output.resolved[1].deviceId, '0:77');
    assert.deepEqual(output.ambiguous, [null]);
    assert.equal(decode(output.entry.pointB64), '/private');
    assert.equal(output.found.mountId, 3);
    assert.equal(output.found.dev, output.device);
    assert.equal(output.found.ino, output.inode);
    assert.match(output.found.dev, /^\d+$/);
    assert.match(output.found.ino, /^\d+$/);
    assert.equal(output.missing, null);
    assert.equal(output.temporary, 'reader-unavailable');
    assert.equal(output.optional, null);
});

test('process mount description uses only proc metadata and rejects changed identity', async () => {
    const script = String.raw`
import base64, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
mounts = b'1 0 0:42 / / rw - tmpfs x rw\n2 1 0:44 /data /code rw - ext4 x rw\n'
m.require_platform = lambda: None
m.State.proc_fd = 91; m.State.fdinfo_fd = 92
m.open_process = lambda pid: os.open('/dev/null', os.O_RDONLY)
m.open_root = lambda fd: os.open('/dev/null', os.O_RDONLY)
m.mount_id_of = lambda fdinfo, fd: 1
reads = []
changes = [False]; stat_count = [0]
def read(fd, name, limit=65536):
    reads.append(name)
    if name == 'stat':
        stat_count[0] += 1
        return b'changed' if changes[0] and stat_count[0] == 2 else b'stable'
    if name in ('mountinfo', 'self/mountinfo'): return mounts
    raise AssertionError('unexpected path')
m.read_small = read
m.identity_of = lambda data: ('11', '2' if data == b'changed' else '1')
answers = []
m.answer = lambda rid, **fields: answers.append(fields)
request = {'id': 1, 'op': 'describeProcessMounts', 'pid': 5, 'start': '11',
           'targets': [base64.b64encode(b'/code').decode()]}
m.dispatch(request, 1)
changes[0] = True; stat_count[0] = 0
try:
    m.dispatch(request, 2)
    changed = 'allowed'
except m.Refusal as error:
    changed = error.code
print(json.dumps({'first': answers[0], 'changed': changed, 'reads': reads}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output.first.identity, { pid: 5, start: '11' });
    assert.equal(output.first.root.deviceId, '0:42');
    assert.equal(output.first.entries[0].deviceId, '0:44');
    assert.equal(output.changed, 'identity-changed');
    assert.ok(output.reads.every((name) => ['stat', 'mountinfo', 'self/mountinfo'].includes(name)));
});

// The mount table of an agent's first process in a real Box on a macOS Podman machine (2026-12-11, only the user name changed).
// Its workspace bind carries the Box's own masked `.ploinky-box` submount (664), which the agent's guard bind (667) covers.
const PODMAN_MACHINE_AGENT_MOUNTINFO = fileURLToPath(new URL('../fixtures/workspace-processes/podman-machine-agent-mountinfo.txt', import.meta.url));

function describeMounts(mountinfo, rootMountId, targets) {
    const script = String.raw`
import base64, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
request = json.loads(sys.stdin.read())
mounts = base64.b64decode(request['mountinfo'])
m.require_platform = lambda: None
m.State.proc_fd = 91; m.State.fdinfo_fd = 92
m.open_process = lambda pid: os.open('/dev/null', os.O_RDONLY)
m.open_root = lambda fd: os.open('/dev/null', os.O_RDONLY)
m.mount_id_of = lambda fdinfo, fd: request['root']
def read(fd, name, limit=65536):
    if name == 'stat': return b'stable'
    if name in ('mountinfo', 'self/mountinfo'): return mounts
    raise AssertionError('unexpected path')
m.read_small = read
m.identity_of = lambda data: ('11', '1')
answers = []
m.answer = lambda rid, **fields: answers.append(fields)
m.dispatch({'id': 1, 'op': 'describeProcessMounts', 'pid': 5, 'start': '11',
            'targets': [base64.b64encode(t.encode()).decode() for t in request['targets']]}, 1)
own = m.resolve_mount_sources([t.encode() for t in request['targets']], mounts)
print(json.dumps({'described': answers[0], 'own': own}))
`;
    const input = JSON.stringify({ mountinfo: Buffer.from(mountinfo).toString('base64'), root: rootMountId, targets });
    return new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.end(input);
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
}

const shown = (entry) => entry && `${entry.deviceId} ${Buffer.from(entry.rootB64, 'base64')} ${Buffer.from(entry.fsTypeB64, 'base64')}`;

test('process mount description sees the top of a mount stacked over an inherited submount, as in a real Box', async () => {
    const workspace = '/Users/operator/work/testExplorerFresh';
    const output = await describeMounts(fs.readFileSync(PODMAN_MACHINE_AGENT_MOUNTINFO), 673, [
        `${workspace}/.ploinky-box`, '/code/node_modules', `${workspace}/.ploinky/repos/AchillesIDE/dpuAgent`, '/sys/fs/cgroup',
    ]);
    assert.equal(shown(output.described.root), '0:70 / fuse.fuse-overlayfs');
    assert.deepEqual(output.described.entries.map(shown), [
        '0:65 /ploinky-runtime-guards/d8f88a10b6e8f2c982baba7d/host tmpfs',
        '0:40 /operator/work/testExplorerFresh/.ploinky/deps/store/objects/740a32e0-0015-42ef-8922-da9a6009cd7b/payload/node_modules virtiofs',
        '0:40 /operator/work/testExplorerFresh/.ploinky/repos/AchillesIDE/dpuAgent virtiofs',
        '0:31 / cgroup2',
    ]);
    assert.equal(Buffer.from(output.described.entries[0].pointB64, 'base64').toString(), `${workspace}/.ploinky-box`);
    // The translation of the helper's own table, which feeds the protected catalog, still refuses any stack.
    assert.deepEqual(output.own.map(shown), [null, shown(output.described.entries[1]), shown(output.described.entries[2]), null]);
});

test('process mount description refuses siblings, hidden mounts, broken chains and unreadable tuples', async () => {
    const root = '1 0 0:1 / / rw - ext4 x rw\n';
    const cases = {
        // Two mounts on the same parent at one point: which one is visible cannot be told.
        siblings: [root + '2 1 0:9 /a /w rw - ext4 x rw\n3 1 0:10 /b /w rw - ext4 x rw\n', '/w', null],
        // A mount under a lower layer of a stack is hidden by the top layer.
        'under a covered layer': [root + '2 1 0:9 /a /w rw - ext4 x rw\n3 2 0:10 / /w/x rw - tmpfs x rw\n4 2 0:11 /b /w rw - ext4 x rw\n', '/w/x', null],
        'top of that stack': [root + '2 1 0:9 /a /w rw - ext4 x rw\n3 2 0:10 / /w/x rw - tmpfs x rw\n4 2 0:11 /b /w rw - ext4 x rw\n', '/w', '0:11 /b ext4'],
        // A deeper mount whose ancestor point was mounted over later is hidden, though nothing is stacked.
        'covered by a later ancestor': [root + '2 1 0:9 / /a/b/c rw - ext4 x rw\n3 1 0:10 / /a/b rw - tmpfs x rw\n', '/a/b/c', null],
        // Two layers on the same lower layer do not form one chain.
        'forked chain': [root + '2 1 0:9 /p /w rw - ext4 x rw\n3 2 0:10 /q /w rw - ext4 x rw\n4 2 0:11 /r /w rw - ext4 x rw\n', '/w', null],
        'parent missing': [root + '2 1 0:9 / /w rw - ext4 x rw\n5 9 0:10 /z /w/x rw - ext4 x rw\n', '/w/x', null],
        'unreadable ancestor tuple': [root + '2 1 0:9 relative /w rw - ext4 x rw\n3 2 0:10 / /w/x rw - tmpfs x rw\n', '/w/x', null],
        'no mount at the target': [root + '2 1 0:9 / /w rw - ext4 x rw\n', '/w/x', null],
        'one chain': [root + '2 1 0:9 /a /w rw - ext4 x rw\n3 2 0:10 /b /w rw - ext4 x rw\n4 3 0:11 /c /w rw - ext4 x rw\n', '/w', '0:11 /c ext4'],
    };
    for (const [name, [mountinfo, target, expected]] of Object.entries(cases)) {
        const output = await describeMounts(mountinfo, 1, [target]);
        assert.equal(shown(output.described.entries[0]), expected, name);
    }
});

// One shared helper serves every agent: a process that stacks many mounts at one point must not make it slow for the others.
test('process mount description refuses a stack deeper than any launch makes, quickly', async () => {
    const lines = ['1 0 0:1 / / rw - ext4 x rw', '2 1 0:9 /a /w rw - ext4 x rw'];
    for (let id = 3; id < 20_003; id += 1) lines.push(`${id} ${id - 1} 0:${id} /l${id} /w rw - ext4 x rw`);
    const started = process.hrtime.bigint();
    const output = await describeMounts(`${lines.join('\n')}\n`, 1, ['/w', '/w/x', '/w', '/w']);
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    assert.deepEqual(output.described.entries, [null, null, null, null]);
    assert.ok(seconds < 5, `decided in ${seconds.toFixed(2)} s`);
    // At the cap a single chain is still followed to its top.
    const capped = ['1 0 0:1 / / rw - ext4 x rw'];
    for (let id = 2; id < 66; id += 1) capped.push(`${id} ${id - 1} 0:${id} /l${id} /w rw - ext4 x rw`);
    assert.equal(shown((await describeMounts(`${capped.join('\n')}\n`, 1, ['/w'])).described.entries[0]), '0:65 /l65 ext4');
    capped.push('66 65 0:66 /l66 /w rw - ext4 x rw');
    assert.equal((await describeMounts(`${capped.join('\n')}\n`, 1, ['/w'])).described.entries[0], null);
});

test('private overlay witness rejects aliases, changed roots, nested mounts and changed mount tables', async () => {
    const script = String.raw`
import base64, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
request = {'containerId': 'a' * 64, 'layerId': 'c' * 64}
point = m.PRIVATE_OVERLAY_ROOT + b'/' + request['layerId'].encode() + b'/merged'
root = b'1 0 0:1 / / rw - ext4 x rw\n'
owned = root + b'2 1 0:50 / ' + point + b' rw - overlay overlay rw\n'
target = b'9 0 0:50 / / rw - overlay overlay rw\n10 9 0:70 / /nested rw - tmpfs x rw\n'
state = {'own': owned, 'opened': []}
m.read_whole = lambda fd, limit: state['own']
def fake_open(path, flags, dir_fd=m.AT_FDCWD, resolve=0):
    state['opened'].append([path.decode(), resolve])
    return os.open('/dev/null', os.O_RDONLY)
m.openat2 = fake_open
m.mount_id_of = lambda fdinfo, fd: 2
tables = {'own': 100, 'fdinfo': 101}
pin = m.pin_private_root(request, tables)
mt = m.parse_mountinfo(target)
bind = {'mountId': 9, 'dev': pin['dev'], 'ino': pin['ino']}
proof = m.private_root_proof(pin, 9, mt, bind, tables)
wrong = m.private_root_proof(pin, 9, mt, {**bind, 'ino': str(int(pin['ino']) + 1)}, tables)
nested = m.private_root_proof(pin, 10, mt, {**bind, 'mountId': 10}, tables)
state['own'] = owned + b'3 1 0:51 / /other rw - tmpfs x rw\n'
try: m.private_root_proof(pin, 9, mt, bind, tables); drift = 'allowed'
except m.Refusal as error: drift = error.code
state['own'] = owned + b'3 1 0:50 / /alias rw - overlay overlay rw\n'
alias = m.pin_private_root(request, tables)
state['own'] = owned + b'3 1 0:51 / ' + point + b' rw - overlay overlay rw\n'
stack = m.pin_private_root(request, tables)
mount = {'id': 9, 'pointB64': 'Lw==', 'rootB64': 'Lw==', 'deviceId': '0:50',
         'fsTypeB64': base64.b64encode(b'overlay').decode(), 'ownTableHash': pin['ownTableHash'],
         'bindIdentity': {'dev': pin['dev'], 'ino': pin['ino']}}
m.attach_private_root(mount, {'privateRootProof': proof}, request)
good = mount.get('privateRoot') == request
mount.pop('privateRoot'); mount['ownTableHash'] = '0' * 64
m.attach_private_root(mount, {'privateRootProof': proof}, request)
stale = mount.get('privateRoot')
os.close(pin['fd'])
print(json.dumps({'good': good, 'wrong': wrong, 'nested': nested, 'drift': drift,
                  'alias': alias, 'stack': stack, 'stale': stale, 'opened': state['opened']}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.equal(output.good, true);
    for (const key of ['wrong', 'nested', 'alias', 'stack', 'stale']) assert.equal(output[key], null, key);
    assert.equal(output.drift, 'reader-unavailable');
    assert.equal(output.opened.length, 1);
    assert.match(output.opened[0][0], /^\/home\/podman\/\.local\/share\/containers\/storage\/overlay\/c{64}\/merged$/);
    assert.equal(output.opened[0][1], 6, 'lookup refuses symlinks and magic links');
});

test('executable witness failures are reported for retry and release their owned descriptor', async () => {
    const script = String.raw`
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root = {'containerId': 'a' * 64, 'layerId': 'b' * 64}
outputs = []
for requested, code in ((root, 'timeout'), (root, 'reader-unavailable'), (root, 'identity-changed'), (None, 'timeout')):
    fd = os.open('/dev/null', os.O_RDONLY)
    m.State.reserved = 1
    job = m.ExecutableJob(1, None, None, (1, '1', '1', 'owner'), b'/x', fd, os.fstat(fd), {'id': 5}, requested)
    events = []
    m.refuse = lambda rid, error: events.append(['refuse', error.code])
    def publish(rid, handle, identity, info, mount, mode):
        events.append(['publish', mode]); os.close(handle); m.State.reserved -= 1
    m.publish = publish
    job.expire(m.Refusal(code, 'controlled'))
    try: os.fstat(fd); closed = False
    except OSError: closed = True
    outputs.append({'events': events, 'closed': closed, 'reserved': m.State.reserved})
print(json.dumps(outputs))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, [
        { events: [['refuse', 'timeout']], closed: true, reserved: 0 },
        { events: [['refuse', 'reader-unavailable']], closed: true, reserved: 0 },
        { events: [['refuse', 'identity-changed']], closed: true, reserved: 0 },
        { events: [['publish', null]], closed: true, reserved: 0 },
    ]);
});

test('a witness-only executable lookup can succeed after a timeout and never launches for a stalled owner', async () => {
    const script = String.raw`
import contextlib, errno, importlib.util, json, os, sys, tempfile
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root = {'containerId': 'a' * 64, 'layerId': 'b' * 64}
mount = {'id': 5, 'pointB64': 'Lw==', 'rootB64': 'Lw==', 'deviceId': '0:50',
         'fsTypeB64': 'b3ZlcmxheQ==', 'ownTableHash': 'c' * 64}
proof = {'mountId': 5, 'deviceId': '0:50', 'fsTypeB64': 'b3ZlcmxheQ==',
         'ownTableHash': 'c' * 64, 'dev': '7', 'ino': '8'}
old_open = os.open; old_readlink = os.readlink
with tempfile.TemporaryFile() as temp:
    temp.write(b'x'); temp.flush()
    m.open_process = lambda pid: os.dup(temp.fileno())
    m.trusted_root = lambda fd: os.dup(temp.fileno())
    m.require_identity = lambda *args: None
    m.classify_here = lambda fd, pid_fd: dict(mount)
    m.reopen_for_reading = lambda fd, directory: os.dup(fd)
    m.WATCHDOG = contextlib.nullcontext()
    def fake_open(path, flags, **kwargs):
        if path == 'exe': return os.dup(temp.fileno())
        return old_open(path, flags, **kwargs)
    os.open = fake_open
    def no_link(path, **kwargs):
        if path == b'exe': raise OSError(errno.ENAMETOOLONG, 'long')
        return old_readlink(path, **kwargs)
    os.readlink = no_link
    events = []; queued = []
    m.refuse = lambda rid, error: events.append(['refuse', error.code])
    def publish(rid, fd, identity, info, value, mode):
        events.append(['publish', value.get('privateRoot'), mode]); os.close(fd); m.State.reserved -= 1
    m.publish = publish
    m.enqueue = lambda job: queued.append(job)
    m.stalled = lambda owner: False
    m.State.reserved = 0
    m.open_executable(1, 1, '1', '1', 'owner', root)
    first = queued.pop(); first.expire(m.Refusal('timeout', 'controlled'))
    after_failure = m.State.reserved
    m.open_executable(2, 1, '1', '1', 'owner', root)
    second = queued.pop()
    no_path = second.path is None
    second.complete({'dirWorldWritable': None, 'bindIdentity': {'mountId': 5, 'dev': '7', 'ino': '8'}, 'privateRootProof': proof}, None)
    second.cleanup()
    after_success = m.State.reserved
    m.stalled = lambda owner: True
    m.open_executable(3, 1, '1', '1', 'owner', root)
    m.open_executable(4, 1, '1', '1', 'owner', None)
    os.open = old_open; os.readlink = old_readlink
    print(json.dumps({'events': events, 'afterFailure': after_failure, 'afterSuccess': after_success,
                      'afterStalled': m.State.reserved, 'queued': len(queued), 'noPath': no_path}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, { events: [['refuse', 'timeout'], ['publish', { containerId: 'a'.repeat(64), layerId: 'b'.repeat(64) }, null],
        ['refuse', 'agent-stalled'], ['publish', null, null]], afterFailure: 0, afterSuccess: 0, afterStalled: 0, queued: 0, noPath: true });
});

test('private witness lookup retries transient errors and closes its temporary descriptor', async () => {
    const script = String.raw`
import errno, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
request = {'containerId': 'a' * 64, 'layerId': 'b' * 64}
point = m.PRIVATE_OVERLAY_ROOT + b'/' + request['layerId'].encode() + b'/merged'
mounts = b'1 0 0:1 / / rw - ext4 x rw\n2 1 0:50 / ' + point + b' rw - overlay overlay rw\n'
m.mount_id_of = lambda fdinfo, fd: 2
opened = []
def fake_open(path, flags, **kwargs):
    fd = os.open('/dev/null', os.O_RDONLY); opened.append(fd); return fd
m.openat2 = fake_open
state = {'calls': 0, 'mode': 'temporary'}
def read(fd, limit):
    state['calls'] += 1
    if state['mode'] == 'temporary' and state['calls'] == 2: raise OSError(errno.EAGAIN, 'again')
    return mounts
m.read_whole = read
try: m.pin_private_root(request, {'own': 1, 'fdinfo': 2}); temporary = 'allowed'
except m.Refusal as error: temporary = error.code
try: os.fstat(opened[0]); closed = False
except OSError: closed = True
state['mode'] = 'ordinary'; state['calls'] = 0
m.openat2 = lambda *a, **k: (_ for _ in ()).throw(OSError(errno.ENOENT, 'missing'))
missing = m.pin_private_root(request, {'own': 1, 'fdinfo': 2})
m.openat2 = lambda *a, **k: (_ for _ in ()).throw(m.Refusal('reader-unavailable', 'openat2-unavailable'))
unsupported = m.pin_private_root(request, {'own': 1, 'fdinfo': 2})
m.openat2 = lambda *a, **k: (_ for _ in ()).throw(m.Refusal('identity-changed', 'changed'))
try: m.pin_private_root(request, {'own': 1, 'fdinfo': 2}); identity = 'allowed'
except m.Refusal as error: identity = error.code
print(json.dumps({'temporary': temporary, 'closed': closed, 'missing': missing, 'unsupported': unsupported, 'identity': identity}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, { temporary: 'reader-unavailable', closed: true, missing: null, unsupported: null, identity: 'identity-changed' });
});

test('private pin is closed if process identity work fails before chroot', async () => {
    const script = String.raw`
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
real_open = os.open
opened = []
def fake_open(path, flags, **kwargs):
    fd = real_open('/dev/null', os.O_RDONLY); opened.append(fd); return fd
os.open = fake_open
pinned = []
def fake_pin(request, tables):
    fd = real_open('/dev/null', os.O_RDONLY); pinned.append(fd); return {'fd': fd}
m.pin_private_root = fake_pin
m.process_ids = lambda fd: (_ for _ in ()).throw(m.Refusal('identity-changed', 'controlled'))
try: m.child_work_with_roots(1, 2, {'action': 'dirmode', 'path': None, 'privateRoot': {}}, None); code = 'allowed'
except m.Refusal as error: code = error.code
try: os.fstat(pinned[0]); closed = False
except OSError: closed = True
for fd in opened: os.close(fd)
os.open = real_open
print(json.dumps({'code': code, 'closed': closed}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, { code: 'identity-changed', closed: true });
});

test('executable proof recheck retries changed mount table and releases its descriptor', async () => {
    const script = String.raw`
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
fd = os.open('/dev/null', os.O_RDONLY); m.State.reserved = 1
request = {'containerId': 'a' * 64, 'layerId': 'b' * 64}
job = m.ExecutableJob(1, None, None, (1, '1', '1', 'owner'), b'/x', fd, os.fstat(fd),
                      {'id': 5, 'ownTableHash': 'c' * 64}, request)
events = []
m.refuse = lambda rid, error: events.append(error.code)
m.classify_here = lambda fd, pid_fd: {'id': 5, 'ownTableHash': 'd' * 64}
job.complete({'dirWorldWritable': None}, None); job.cleanup()
try: os.fstat(fd); closed = False
except OSError: closed = True
print(json.dumps({'events': events, 'closed': closed, 'reserved': m.State.reserved}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, { events: ['reader-unavailable'], closed: true, reserved: 0 });
});

test('Slice 1 (S1-1): pool constants, REQUEST_KEYS, full pool key components, and worker spawn/reuse', async () => {
    const script = String.raw`
import importlib.util, json, os, socket, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
consts = {
    'pdeathsig': m.PR_SET_PDEATHSIG,
    'dumpable': m.PR_SET_DUMPABLE,
    'maxWorkers': m.MAX_WORKERS,
    'maxPerOwner': m.MAX_WORKERS_PER_OWNER,
    'idleSeconds': m.WORKER_IDLE_SECONDS,
    'retireKeys': sorted(m.REQUEST_KEYS['retireOwner']),
    'statsKeys': sorted(m.REQUEST_KEYS['stats']),
}
def mkpair():
    kind = getattr(socket, 'SOCK_SEQPACKET', socket.SOCK_STREAM)
    try:
        return socket.socketpair(socket.AF_UNIX, kind)
    except OSError:
        return socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
spawned = []
peers = []
def fake_spawn(key, uid, gid, groups, root_fd):
    s1, s2 = mkpair()
    peers.append(s2)
    pid = 9000 + len(spawned)
    w = m.Worker(pid, s1, key)
    spawned.append(w)
    m.WORKER_STATS['workerSpawns'] += 1
    return w
m.spawn_worker = fake_spawn
k1 = ('repo/a#1:10', 10, 20, 30, (1, 40), 1000, 1000, (1000,))
w1, r1 = m.acquire_worker(k1, 1000, 1000, [1000], -1)
assert r1 is False
m.return_worker(w1)
w2, r2 = m.acquire_worker(k1, 1000, 1000, [1000], -1)
assert r2 is True and w2 is w1
m.return_worker(w2)
# Changing mount_id or mnt_ns_id must miss the pool key and spawn a fresh worker
w3, r3 = m.acquire_worker(('repo/a#1:10', 10, 20, 99, (1, 40), 1000, 1000, (1000,)), 1000, 1000, [1000], -1)
w4, r4 = m.acquire_worker(('repo/a#1:10', 10, 20, 30, (1, 99), 1000, 1000, (1000,)), 1000, 1000, [1000], -1)
m.return_worker(w3); m.return_worker(w4)
print(json.dumps({
    'consts': consts,
    'spawns': m.WORKER_STATS['workerSpawns'],
    'reuses': m.WORKER_STATS['workerReuses'],
    'evictions': m.WORKER_STATS['workerEvictions'],
    'sameReused': w2 is w1,
    'distinctMountId': w3 is not w1,
    'distinctMntNs': w4 is not w1,
    'pooledCount': len(m.POOLED_WORKERS),
}))
m.kill_all_workers(); m.CHILDREN.clear()
for p in peers: p.close()
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, {
        consts: {
            pdeathsig: 1, dumpable: 4, maxWorkers: 16, maxPerOwner: 2,
            idleSeconds: 60.0, retireKeys: ['id', 'op', 'owner'], statsKeys: ['id', 'op'],
        },
        spawns: 3, reuses: 1, evictions: 1, sameReused: true, distinctMountId: true, distinctMntNs: true, pooledCount: 2,
    });
});

test('Slice 1 (S1-2, Note 1): pooled ExecutableJob parent re-check failure publishes dirWorldWritable=None instead of refusing', async () => {
    const script = String.raw`
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
fd = os.open('/dev/null', os.O_RDONLY)
pid_fd = os.open('/dev/null', os.O_RDONLY)
m.State.reserved = 1
mount = {'id': 5, 'ownTableHash': 'c' * 64}
job = m.ExecutableJob(1, pid_fd, None, (100, '1', '2', 'repo/a#1:10'), b'/x', fd, os.fstat(fd), mount, None)
job.used_worker = True
published = []
refused = []
m.publish = lambda rid, pfd, identity, info, mt, dww: (published.append((rid, dww, mt.get('bindIdentity'))), os.close(pfd), setattr(m.State, 'reserved', 0))
m.refuse = lambda rid, err: refused.append(err.code)
m.require_identity = lambda pfd, s, mk: (_ for _ in ()).throw(m.Refusal('exited', 'gone'))
job.complete({'dirWorldWritable': True, 'bindIdentity': {'mountId': 5, 'dev': '1', 'ino': '2'}}, None)
job.cleanup()
print(json.dumps({'published': published, 'refused': refused, 'reserved': m.State.reserved}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, { published: [[1, null, null]], refused: [], reserved: 0 });
});

test('Slice 1 (S1-3, Note 2): live pooled workers do not count toward MAX_UNREAPED in stalled()', async () => {
    const script = String.raw`
import importlib.util, json, socket, sys, time
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
now = time.monotonic()
def mkpair():
    kind = getattr(socket, 'SOCK_SEQPACKET', socket.SOCK_STREAM)
    try:
        return socket.socketpair(socket.AF_UNIX, kind)
    except OSError:
        return socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
for i in range(16):
    s1, s2 = mkpair()
    s2.close()
    key = (f'repo/o{i}#1:1', 1, i, 1, (1, 1), 1000, 1000, (1000,))
    w = m.Worker(5000 + i, s1, key)
    m.POOLED_WORKERS[key] = w
for j in range(19):
    m.CHILDREN[6000 + j] = ['repo/other#1:1', now, None]
m.CHILDREN[6999] = ['repo/stuck#1:1', now - (m.KILL_GRACE_SECONDS + 1.0), None]
res = m.stalled('repo/stuck#1:1', now)
for w in list(m.POOLED_WORKERS.values()): w.close_sock()
m.POOLED_WORKERS.clear(); m.CHILDREN.clear()
print(json.dumps({'stalled': res}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, { stalled: false });
});

test('Slice 1 (S1-4 & S1-5, Notes 3 & 4): worker disarms ITIMER_REAL, resets cwd to /, and closes request FDs on success and error', async () => {
    const script = String.raw`
import importlib.util, json, os, signal, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
timers = []
m.signal.setitimer = lambda which, val: timers.append((which, val))
chdirs = []
fchdirs = []
real_fchdir = os.fchdir
m.os.chdir = lambda p: chdirs.append(p)
m.os.fchdir = lambda fd: fchdirs.append(fd)
m.require_reachable_cwd = lambda: None
opened_fds = []
def mkfd():
    fd = os.open('/dev/null', os.O_RDONLY)
    opened_fds.append(fd)
    return fd
m.mount_bind_identity = lambda *a, **k: None
m.dir_world_writable = lambda *a, **k: False
m.parse_mountinfo = lambda b: {}
m.read_whole = lambda *a, **k: b''
tables = {'fd': mkfd(), 'fdinfo': mkfd(), 'own': mkfd()}
# Case 1: relative open succeeding
t1, c1, r1 = mkfd(), mkfd(), mkfd()
m.child_open = lambda path, tbl, roots=None, pin=None: ({'ok': True, 'dirWorldWritable': False, 'bindIdentity': None, 'privateRootProof': None}, r1)
res1, fd1 = m.worker_serve_one({'action': 'open', 'path': 'cmVsLnNo', 'isB64': True}, tables, [t1, c1])
os.close(fd1)
# Case 2: relative open failing with Refusal
t2, c2 = mkfd(), mkfd()
m.child_open = lambda *a, **k: (_ for _ in ()).throw(m.Refusal('not-regular', 'bad'))
res2, fd2 = m.worker_serve_one({'action': 'open', 'path': 'cmVsLnNo', 'isB64': True}, tables, [t2, c2])
# Case 3: dirmode failing with OSError
t3 = mkfd()
m.parse_mountinfo = lambda b: (_ for _ in ()).throw(OSError(13, 'eacces'))
res3, fd3 = m.worker_serve_one({'action': 'dirmode', 'path': 'L3g=', 'isB64': True, 'dev': 1, 'ino': 2, 'mountId': 3}, tables, [t3])
def is_closed(fd):
    try: os.fstat(fd); return False
    except OSError: return True
print(json.dumps({
    'timers': timers,
    'chdirs': chdirs,
    'fchdirsLen': len(fchdirs),
    'res1Ok': res1['ok'], 'fd1Set': fd1 == r1,
    'res2Code': res2.get('code'), 'fd2None': fd2 is None,
    'res3Code': res3.get('code'), 'fd3None': fd3 is None,
    'reqFdsClosed': all(is_closed(x) for x in [t1, c1, t2, c2, t3]),
}))
for x in tables.values(): m.close_quietly(x)
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.equal(output.res1Ok, true);
    assert.equal(output.fd1Set, true);
    assert.equal(output.res2Code, 'not-regular');
    assert.equal(output.fd2None, true);
    assert.equal(output.res3Code, 'permission');
    assert.equal(output.fd3None, true);
    assert.equal(output.reqFdsClosed, true);
    assert.deepEqual(output.chdirs, ['/', '/']);
    assert.equal(output.fchdirsLen, 2);
    // Every pair of timer calls armed then disarmed to 0
    assert.equal(output.timers.length, 6);
    assert.equal(output.timers[0][1] > 0, true);
    assert.equal(output.timers[1][1], 0);
    assert.equal(output.timers[2][1] > 0, true);
    assert.equal(output.timers[3][1], 0);
    assert.equal(output.timers[4][1] > 0, true);
    assert.equal(output.timers[5][1], 0);
});

test('Slice 1 (S1-6): exact retire_owner, in-flight retirement, idle expiry, and real reap_children reaping', async () => {
    const script = String.raw`
import importlib.util, json, os, socket, subprocess, sys, time
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def mkpair():
    kind = getattr(socket, 'SOCK_SEQPACKET', socket.SOCK_STREAM)
    try:
        return socket.socketpair(socket.AF_UNIX, kind)
    except OSError:
        return socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
procs = []
def mkworker(owner, last_used):
    p = subprocess.Popen([sys.executable, '-I', '-S', '-c', 'import time; time.sleep(60)'], cwd='/', env={})
    procs.append(p)
    s1, s2 = mkpair()
    s2.close()
    k = (owner, 1, p.pid, 1, (1, 1), 1000, 1000, (1000,))
    w = m.Worker(p.pid, s1, k)
    w.last_used = last_used
    return w
now = 1000.0
w_exact = mkworker('repo/a#1:10', now)
w_prefix = mkworker('repo/a#1:100', now)
w_idle = mkworker('repo/b#2:20', now - 65.0)
w_busy = mkworker('repo/a#1:10', now)
m.POOLED_WORKERS[w_exact.key] = w_exact
m.POOLED_WORKERS[w_prefix.key] = w_prefix
m.POOLED_WORKERS[w_idle.key] = w_idle
w_busy.in_flight = True
class FakeJob: pass
fj = FakeJob(); fj.worker = w_busy; fj.owner = w_busy.owner
m.RUNNING[w_busy.sock.fileno()] = fj
retired_count = m.retire_owner('repo/a#1:10')
idle_timeout = m.loop_timeout(now)
m.sweep_workers(now)
after_timeout = m.loop_timeout(now)
deadline = time.monotonic() + 2.0
while (w_exact.pid in m.CHILDREN or w_idle.pid in m.CHILDREN) and time.monotonic() < deadline:
    m.reap_children()
    time.sleep(0.01)
def was_reaped(pid):
    try:
        done, _ = os.waitpid(pid, os.WNOHANG)
        return done != 0
    except ChildProcessError:
        return True
os.kill(w_prefix.pid, 0)
prefix_alive = True
out = {
    'retiredCount': retired_count,
    'busyMarkedRetired': w_busy.retired,
    'prefixStillPooled': w_prefix.key in m.POOLED_WORKERS,
    'prefixAlive': prefix_alive,
    'exactReapedFromChildren': w_exact.pid not in m.CHILDREN,
    'idleReapedFromChildren': w_idle.pid not in m.CHILDREN,
    'exactEchild': was_reaped(w_exact.pid),
    'idleEchild': was_reaped(w_idle.pid),
    'idleKills': m.WORKER_STATS['workerIdleKills'],
    'retirements': m.WORKER_STATS['workerRetirements'],
    'timeoutWithPooledNotNone': idle_timeout is not None,
    'timeoutAfterClearNotNone': after_timeout is not None,
}
m.RUNNING.clear()
m.kill_all_workers()
m.kill_worker(w_busy)
deadline = time.monotonic() + 2.0
while m.CHILDREN and time.monotonic() < deadline:
    m.reap_children()
    time.sleep(0.01)
for p in procs:
    if p.returncode is None:
        p.returncode = -9
print(json.dumps(out))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, {
        retiredCount: 2, busyMarkedRetired: true, prefixStillPooled: true, prefixAlive: true,
        exactReapedFromChildren: true, idleReapedFromChildren: true,
        exactEchild: true, idleEchild: true,
        idleKills: 1, retirements: 1,
        timeoutWithPooledNotNone: true, timeoutAfterClearNotNone: true,
    });
});

test('Slice 1 (S1-7): fork path retained for privateRoot/trustedBoxScript/ConfirmJob and MOUNT_CACHE caches sha256 by exact bytes', async () => {
    const script = String.raw`
import hashlib, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
fd = os.open('/dev/null', os.O_RDONLY)
info = os.fstat(fd)
mt = {'id': 1}
ex_pool = m.ExecutableJob(1, fd, fd, (10, '1', '1', 'o'), b'/x', fd, info, mt, None)
ex_priv = m.ExecutableJob(2, fd, fd, (10, '1', '1', 'o'), b'/x', fd, info, mt, {'containerId': 'a'*64, 'layerId': 'b'*64})
sc_pool = m.ScriptJob(3, fd, fd, (10, '1', '1', 'o'), b'/a.sh', False, None)
sc_box = m.ScriptJob(4, fd, fd, (10, '1', '1', 'o'), b'/usr/a.sh', True, None)
sc_priv = m.ScriptJob(5, fd, fd, (10, '1', '1', 'o'), b'/a.sh', False, {'containerId': 'a'*64, 'layerId': 'b'*64})
h = m.Handle(fd, (10, '1', '1', 'o'), info)
cf = m.ConfirmJob(6, fd, fd, h, b'/x')
txt = b'1 0 0:1 / / rw - ext4 x rw\n'
proj, devs, digest = m.mount_projection_with_hash(txt)
print(json.dumps({
    'pools': [ex_pool.can_pool(), ex_priv.can_pool(), sc_pool.can_pool(), sc_box.can_pool(), sc_priv.can_pool(), cf.can_pool()],
    'hashMatches': digest == hashlib.sha256(txt).hexdigest(),
}))
os.close(fd)
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, {
        pools: [true, false, true, false, false, false],
        hashMatches: true,
    });
});

test('Slice 1 review notes (S1-8): worker_main sets PR_SET_PDEATHSIG after drop_privileges and kill_worker checks worker identity', async () => {
    const script = String.raw`
import importlib.util, json, os, signal, socket, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
class DoneExit(BaseException): pass
def run_worker_main(returned_ppid):
    log = []
    s1, s2 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    rfd = os.open('/dev/null', os.O_RDONLY)
    opened = []
    orig_open, orig_listdir, orig_fchdir, orig_chroot, orig_close, orig_exit, orig_getppid = (
        m.os.open, m.os.listdir, m.os.fchdir, m.os.chroot, m.close_quietly, m.os._exit, m.os.getppid
    )
    def fake_open(p, flags, *a, **kw):
        log.append(('open', p))
        fd = orig_open('/dev/null', os.O_RDONLY)
        opened.append(fd)
        return fd
    m.os.open = fake_open
    m.os.listdir = lambda p: []
    m.os.fchdir = lambda fd: log.append(('fchdir', fd))
    m.os.chroot = lambda p: log.append(('chroot', p))
    m.close_quietly = lambda fd: (log.append(('close', fd)), orig_close(fd) if fd is not None else None)
    m.drop_privileges = lambda u, g, gr: log.append(('drop_privileges', u, g, list(gr)))
    m.PRCTL = lambda opt, a2, a3, a4, a5: (log.append(('prctl', opt, a2)), 0)[1]
    m.os.getppid = lambda: (log.append(('getppid',)), returned_ppid)[1]
    m.worker_loop = lambda s, t: log.append(('worker_loop',))
    def fake_exit(code):
        log.append(('exit', code))
        raise DoneExit(code)
    m.os._exit = fake_exit
    try:
        try:
            m.worker_main(s1, rfd, 1000, 1000, [1000], 4242)
        except DoneExit:
            pass
    finally:
        m.os.open, m.os.listdir, m.os.fchdir, m.os.chroot, m.close_quietly, m.os._exit, m.os.getppid = (
            orig_open, orig_listdir, orig_fchdir, orig_chroot, orig_close, orig_exit, orig_getppid
        )
        s2.close()
        for f in (s1.fileno(), rfd, *opened):
            try: orig_close(f)
            except OSError: pass
    return log

normal_log = run_worker_main(4242)
idx_chroot = normal_log.index(('chroot', '.'))
idx_drop = normal_log.index(('drop_privileges', 1000, 1000, [1000]))
idx_pdeath = normal_log.index(('prctl', m.PR_SET_PDEATHSIG, signal.SIGKILL))
idx_dump = normal_log.index(('prctl', m.PR_SET_DUMPABLE, 0))
idx_ppid = normal_log.index(('getppid',))
idx_loop = normal_log.index(('worker_loop',))

reparent_log = run_worker_main(1)

sa1, sa2 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM); sa2.close()
sb1, sb2 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM); sb2.close()
k = ('repo/x#1:1', 1, 2, 3, (1, 1), 1000, 1000, (1000,))
old_w = m.Worker(0, sa1, k)
new_w = m.Worker(0, sb1, k)
m.POOLED_WORKERS[k] = new_w
m.kill_worker(old_w, 'workerEvictions')
kept_new_worker = m.POOLED_WORKERS.get(k) is new_w
m.POOLED_WORKERS.pop(k, None)
new_w.close_sock()
print(json.dumps({
    'orderOk': idx_chroot < idx_drop < idx_pdeath < idx_dump < idx_ppid < idx_loop,
    'reparentSkippedLoop': ('worker_loop',) not in reparent_log and ('exit', 0) in reparent_log,
    'keptNewWorker': kept_new_worker,
}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, { orderOk: true, reparentSkippedLoop: true, keptNewWorker: true });
});

test('Question 4 (Q4-1..4): own unreaped children get helper identity without root access; mismatched exe, non-child, and wrong start stay refused', async () => {
    const script = String.raw`
import importlib.util, json, os, stat, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

self_pid = os.getpid()
CHILD_PID = 77701
ONESHOT_PID = 77702
NONCHILD_PID = 77703
MISMATCH_PID = 77704
CHILD_START = '55501'
SELF_START = '11100'
SELF_MARK = '99900'

fake_stat_by_fd = {}
fake_id_by_fd = {}
fake_exe_id_by_fd = {}
root_calls = []
published = []
enqueued = []

m.State.proc_fd = os.open('/dev/null', os.O_RDONLY)
m.State.fd_dir_fd = m.State.proc_fd
m.State.fdinfo_fd = m.State.proc_fd

def fake_open_process(pid):
    fd = os.open('/dev/null', os.O_RDONLY)
    if pid == self_pid:
        fake_id_by_fd[fd] = (SELF_START, SELF_MARK)
        fake_exe_id_by_fd[fd] = (126, 90001)
    elif pid == CHILD_PID:
        fake_id_by_fd[fd] = (CHILD_START, '0')
        fake_exe_id_by_fd[fd] = (126, 90001)
    elif pid == ONESHOT_PID:
        fake_id_by_fd[fd] = ('55502', SELF_MARK)
        fake_exe_id_by_fd[fd] = (126, 90001)
    elif pid == NONCHILD_PID:
        fake_id_by_fd[fd] = ('55503', SELF_MARK)
        fake_exe_id_by_fd[fd] = (126, 90001)
    elif pid == MISMATCH_PID:
        fake_id_by_fd[fd] = ('55504', '0')
        fake_exe_id_by_fd[fd] = (126, 88888)
    fake_stat_by_fd[fd] = os.stat_result((stat.S_IFREG | 0o755, 90001, 126, 1, 0, 0, 1234, 1, 2, 3))
    return fd

m.open_process = fake_open_process
m.self_exe_identity = lambda: (126, 90001)
m.child_exe_identity = lambda pfd: fake_exe_id_by_fd[pfd]
m.identity_of = lambda text: text
m.read_small = lambda dir_fd, name, limit=None: fake_id_by_fd[dir_fd] if name == 'stat' else b''
def fake_trusted_root(pid_fd):
    root_calls.append(fake_id_by_fd.get(pid_fd))
    if fake_id_by_fd.get(pid_fd) != (SELF_START, SELF_MARK):
        raise m.Refusal('untrusted-fs', 'mount-not-in-process-table')
    return os.open('/dev/null', os.O_RDONLY)
m.trusted_root = fake_trusted_root
orig_open = m.os.open
m.os.open = lambda p, *a, **kw: orig_open('/dev/null', os.O_RDONLY) if p == 'exe' else orig_open(p, *a, **kw)
m.os.readlink = lambda p, *a, **kw: b'/usr/bin/python3.14' if p == b'exe' else b'/'
m.os.fstat = lambda fd: os.stat_result((stat.S_IFREG | 0o755, 90001, 126, 1, 0, 0, 1234, 1, 2, 3))
m.classify_here = lambda path_fd, pid_fd: {'id': 855, 'deviceId': '0:126', 'rootB64': 'Lw==', 'pointB64': 'Lw==', 'fsTypeB64': 'b3ZlcmxheQ=='}
m.reopen_for_reading = lambda pfd, fdd: orig_open('/dev/null', os.O_RDONLY)
m.os.set_blocking = lambda fd, b: None
m.os.getpid = lambda: self_pid
def fake_enqueue(job):
    enqueued.append((type(job).__name__, job.identity, job.spec.get('dev'), job.spec.get('ino'), job.spec.get('mountId'), getattr(job, 'mount', None)))
    job.cleanup()
m.enqueue = fake_enqueue

# Ensure OWN_CHILDREN exists (fails before fix on 06e4f4f9)
m.OWN_CHILDREN[CHILD_PID] = CHILD_START
m.OWN_CHILDREN[ONESHOT_PID] = '55502'
m.OWN_CHILDREN[MISMATCH_PID] = '55504'

# Baseline helper self key
m.open_executable(1, self_pid, SELF_START, SELF_MARK, 'ploinky')
self_job = enqueued.pop()

# Q4-1a: pooled child with non-dumpable mark='0' gets helper's exact key without calling trusted_root on child
root_calls.clear()
m.open_executable(2, CHILD_PID, CHILD_START, '0', 'ploinky')
child_exe_job = enqueued.pop()
root_calls_q1a = list(root_calls)

# Q4-1b: one-shot child openScript with trustedBoxScript gets helper's identity without calling trusted_root on child
root_calls.clear()
m.open_script(3, ONESHOT_PID, '55502', SELF_MARK, b'/opt/ploinky/cli/server/workspaceProcesses/readerHelper.py', 'ploinky', True)
child_script_job = enqueued.pop()
root_calls_q1b = list(root_calls)

# Q4-2: own child whose exe differs from /proc/self/exe is refused (both exe and script), zero trusted_root calls, reserved=0
root_calls.clear()
q2_exe = q2_script = None
try:
    m.open_executable(4, MISMATCH_PID, '55504', '0', 'ploinky')
except m.Refusal as e:
    q2_exe = (e.code, e.reason)
try:
    m.open_script(5, MISMATCH_PID, '55504', '0', b'/opt/ploinky/x.py', 'ploinky', True)
except m.Refusal as e:
    q2_script = (e.code, e.reason)
root_calls_q2 = list(root_calls)

# Q4-3: non-child with identical exe/cmdline falls through to trusted_root and stays refused
root_calls.clear()
q3_exe = q3_script = None
try:
    m.open_executable(6, NONCHILD_PID, '55503', SELF_MARK, 'ploinky')
except m.Refusal as e:
    q3_exe = (e.code, e.reason)
try:
    m.open_script(7, NONCHILD_PID, '55503', SELF_MARK, b'/opt/ploinky/x.py', 'ploinky', True)
except m.Refusal as e:
    q3_script = (e.code, e.reason)
root_calls_q3 = list(root_calls)

# Q4-4: own child with wrong start is refused without calling trusted_root on child
root_calls.clear()
q4_exe = None
try:
    m.open_executable(8, CHILD_PID, '99999', '0', 'ploinky')
except m.Refusal as e:
    q4_exe = (e.code, e.reason)
root_calls_q4 = list(root_calls)

print(json.dumps({
    'sameKeyAsSelf': child_exe_job[1] == self_job[1] and child_exe_job[2:6] == self_job[2:6],
    'scriptUsesSelf': child_script_job[1] == self_job[1],
    'q1aRootOnlySelf': root_calls_q1a == [(SELF_START, SELF_MARK)],
    'q1bRootOnlySelf': root_calls_q1b == [(SELF_START, SELF_MARK)],
    'q2ExeRefusal': list(q2_exe),
    'q2ScriptRefusal': list(q2_script),
    'q2NoRootCalls': root_calls_q2 == [],
    'q3ExeRefusal': list(q3_exe),
    'q3ScriptRefusal': list(q3_script),
    'q3CheckedChildRoot': root_calls_q3 == [('55503', SELF_MARK), ('55503', SELF_MARK)],
    'q4WrongStartRefusal': list(q4_exe),
    'q4NoRootCalls': root_calls_q4 == [],
    'reserved': m.State.reserved,
}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, {
        sameKeyAsSelf: true,
        scriptUsesSelf: true,
        q1aRootOnlySelf: true,
        q1bRootOnlySelf: true,
        q2ExeRefusal: ['identity-changed', 'child-exe-mismatch'],
        q2ScriptRefusal: ['identity-changed', 'child-exe-mismatch'],
        q2NoRootCalls: true,
        q3ExeRefusal: ['untrusted-fs', 'mount-not-in-process-table'],
        q3ScriptRefusal: ['untrusted-fs', 'mount-not-in-process-table'],
        q3CheckedChildRoot: true,
        q4WrongStartRefusal: ['identity-changed', 'child-start-mismatch'],
        q4NoRootCalls: true,
        reserved: 0,
    });
});

test('Question 4 review note (Q4-5, pinning test): OWN_CHILDREN records starts on spawn/fork and cleans only when reaped', async () => {
    const script = String.raw`
import importlib.util, json, os, shutil, signal, subprocess, sys, tempfile, time
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
proc_tmp = tempfile.mkdtemp()
m.State.proc_fd = os.open(proc_tmp, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)

def write_fake_stat(pid, start_val):
    pdir = os.path.join(proc_tmp, str(pid))
    os.makedirs(pdir, exist_ok=True)
    fields = ['S', '1', '1', '1', '0', '-1', '0', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0', str(start_val), '0', '0', '0', '0', '0', '123456']
    with open(os.path.join(pdir, 'stat'), 'wb') as f:
        f.write(f'{pid} (python3) ' .encode('ascii') + ' '.join(fields).encode('ascii'))

p1 = subprocess.Popen([sys.executable, '-I', '-S', '-c', 'import time; time.sleep(60)'], cwd='/', env={})
expected_s1 = '90001'
write_fake_stat(p1.pid, expected_s1)
orig_fork = m.os.fork
orig_sockpair = m.socket.socketpair
try:
    class FakeSock:
        def __init__(self, n): self._n = n
        def fileno(self): return self._n
        def setblocking(self, v): pass
        def close(self): pass
    m.socket.socketpair = lambda *a: (FakeSock(901), FakeSock(902))
    m.os.fork = lambda: p1.pid
    w = m.spawn_worker(('repo/o#1:1', 1, 2, 3, (1, 1), 1000, 1000, (1000,)), 1000, 1000, [1000], -1)
    spawn_recorded = m.OWN_CHILDREN.get(p1.pid) == expected_s1

    m.CHILDREN[p1.pid] = ['repo/o#1:1', None, w]
    m.reap_children()
    still_kept_alive = (p1.pid in m.CHILDREN) and (p1.pid in m.OWN_CHILDREN)

    os.kill(p1.pid, signal.SIGKILL)
    deadline = time.monotonic() + 2.0
    while p1.pid in m.CHILDREN and time.monotonic() < deadline:
        m.reap_children()
        time.sleep(0.01)
    reaped_from_both = (p1.pid not in m.CHILDREN) and (p1.pid not in m.OWN_CHILDREN)
    p1.returncode = -9

    p2 = subprocess.Popen([sys.executable, '-I', '-S', '-c', 'import time; time.sleep(60)'], cwd='/', env={})
    expected_s2 = '90002'
    write_fake_stat(p2.pid, expected_s2)
    m.os.fork = lambda: p2.pid
    job = m.ChildJob(1, -1, -1, (10, '1', '1', 'repo/o#1:1'), b'/x')
    job.launch_fork()
    fork_recorded = (m.OWN_CHILDREN.get(p2.pid) == expected_s2) and (p2.pid in m.CHILDREN)
    m.RUNNING.clear()
    os.kill(p2.pid, signal.SIGKILL)
    deadline = time.monotonic() + 2.0
    while p2.pid in m.CHILDREN and time.monotonic() < deadline:
        m.reap_children()
        time.sleep(0.01)
    fork_reaped = (p2.pid not in m.CHILDREN) and (p2.pid not in m.OWN_CHILDREN)
    p2.returncode = -9
finally:
    m.os.fork = orig_fork
    m.socket.socketpair = orig_sockpair
    m.close_quietly(m.State.proc_fd)
    shutil.rmtree(proc_tmp, ignore_errors=True)
    m.CHILDREN.clear(); m.OWN_CHILDREN.clear()

print(json.dumps({
    'spawnRecorded': spawn_recorded,
    'stillKeptAlive': still_kept_alive,
    'reapedFromBoth': reaped_from_both,
    'forkRecorded': fork_recorded,
    'forkReaped': fork_reaped,
}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, {
        spawnRecorded: true,
        stillKeptAlive: true,
        reapedFromBoth: true,
        forkRecorded: true,
        forkReaped: true,
    });
});

test('Slice 2 (S2-1 & S2-2): readerHelper reuseHeld deduplicates handles within age window and releaseMany closes batches', async () => {
    const script = String.raw`
import importlib.util, json, os, stat, sys
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

answers = []
m.answer = lambda rid, **fields: (answers.append((rid, fields)), True)[1]
m.refuse = lambda rid, err: answers.append((rid, {'ok': False, 'code': err.code, 'reason': err.reason}))

now_box = [1000.0]
orig_mono = m.time.monotonic
m.time.monotonic = lambda: now_box[0]

st1 = os.stat_result((stat.S_IFREG | 0o755, 50001, 77, 1, 0, 0, 4096, 1, 2000, 3000))
mt = {'id': 10, 'deviceId': '0:77', 'rootB64': 'Lw==', 'pointB64': 'Lw==', 'fsTypeB64': 'b3ZlcmxheQ=='}

assert 'reuseHeld' in m.REQUEST_KEYS['openExecutable']
assert sorted(m.REQUEST_KEYS['releaseMany']) == ['handles', 'id', 'op']

fd1 = os.open('/dev/null', os.O_RDONLY)
m.State.reserved = 1
j1 = m.ExecutableJob(1, None, None, (101, '10', '20', 'repo/a#1:1'), b'/bin/sleep', fd1, st1, dict(mt), None, reuse_held=True)
j1.publish(False)
h1 = answers[-1][1]['handle']
first_reused = answers[-1][1].get('reusedHandle', False)

fd2 = os.open('/dev/null', os.O_RDONLY)
m.State.reserved += 1
j2 = m.ExecutableJob(2, None, None, (102, '11', '21', 'repo/a#1:1'), b'/bin/sleep', fd2, st1, dict(mt), None, reuse_held=True)
j2.publish(False)
r2 = answers[-1][1]
dup_closed = False
try: os.fstat(fd2)
except OSError: dup_closed = True

fd3 = os.open('/dev/null', os.O_RDONLY)
m.State.reserved += 1
j3 = m.ExecutableJob(3, None, None, (103, '12', '22', 'repo/b#2:2'), b'/bin/sleep', fd3, st1, dict(mt), None, reuse_held=True)
j3.publish(False)
r3 = answers[-1][1]

now_box[0] += m.REUSE_HANDLE_MAX_AGE + 1.0
fd4 = os.open('/dev/null', os.O_RDONLY)
m.State.reserved += 1
j4 = m.ExecutableJob(4, None, None, (104, '13', '23', 'repo/a#1:1'), b'/bin/sleep', fd4, st1, dict(mt), None, reuse_held=True)
j4.publish(False)
r4 = answers[-1][1]

orig_require_platform = m.require_platform
m.require_platform = lambda: None
m.dispatch({'id': 5, 'op': 'releaseMany', 'handles': [h1, r3['handle'], 999999]}, 5)
after_rm_count = len(m.HANDLES)
m.dispatch({'id': 6, 'op': 'releaseMany', 'handles': [r4['handle']]}, 6)
final_count = len(m.HANDLES)

m.time.monotonic = orig_mono
m.require_platform = orig_require_platform

print(json.dumps({
    'firstReused': first_reused,
    'secondSameHandle': r2['handle'] == h1,
    'secondReusedFlag': r2.get('reusedHandle') is True,
    'dupClosed': dup_closed,
    'reservedAfterSecond': m.State.reserved,
    'otherOwnerNewHandle': r3['handle'] != h1 and r3.get('reusedHandle', False) is False,
    'expiredAgeNewHandle': r4['handle'] != h1 and r4.get('reusedHandle', False) is False,
    'afterReleaseManyCount': after_rm_count,
    'finalCount': final_count,
    'reusableCleared': len(m.REUSABLE_HANDLES) == 0,
}))
`;
    const output = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, ['-I', '-S', '-c', script, HELPER], { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
    assert.deepEqual(output, {
        firstReused: false,
        secondSameHandle: true,
        secondReusedFlag: true,
        dupClosed: true,
        reservedAfterSecond: 0,
        otherOwnerNewHandle: true,
        expiredAgeNewHandle: true,
        afterReleaseManyCount: 1,
        finalCount: 0,
        reusableCleared: true,
    });
});

function createMockHelperReader(t, onRequest) {
    const sent = [];
    const encodeJ = (msg) => {
        const body = Buffer.from(JSON.stringify(msg), 'utf8');
        const hdr = Buffer.alloc(5);
        hdr.writeUInt32BE(body.length, 0);
        hdr[4] = 0x4a;
        return Buffer.concat([hdr, body]);
    };
    let child = null;
    const reader = createReader({
        command: ['/usr/bin/python3', '-I', '-S', HELPER],
        timeoutMs: 2000,
        readIdentity: async () => ({ start: '10', argv: ['/usr/bin/python3', '-I', '-S', HELPER], uid: 0 }),
        spawn() {
            child = new EventEmitter();
            child.stdin = new PassThrough();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.exitCode = null;
            child.signalCode = null;
            child.kill = () => {
                if (child.exitCode !== null) return;
                child.exitCode = 0;
                child.emit('exit', 0, null);
                child.emit('close', 0, null);
            };
            let buf = '';
            child.stdin.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
                    const line = buf.slice(0, idx);
                    buf = buf.slice(idx + 1);
                    if (!line.trim()) continue;
                    const msg = JSON.parse(line);
                    sent.push(msg);
                    onRequest(msg, (reply) => child.stdout.write(encodeJ(reply)));
                }
            });
            queueMicrotask(() => child.stdout.write(encodeJ({
                id: 0, ready: true, protocol: 2, pid: 4242, start: '10', argv: ['/usr/bin/python3', '-I', '-S', HELPER], uid: 0,
            })));
            return child;
        },
    });
    t.after(async () => { await reader.stop(); });
    return { reader, sent };
}

test('Slice-2 hardening (S2-H1): released reusedHandle reply returns handle:null without registering zombie handle', async (t) => {
    const replies = [];
    const openedPayload = (id, handle, extra = {}) => ({
        id, ok: true, handle, size: 123, inode: '100', device: '1', mtimeNs: '1000', ctimeNs: '1000',
        dirWorldWritable: false,
        mount: { id: 1, point: '/usr/bin', fstype: 'overlay', readOnly: true },
        ...extra,
    });
    const { reader, sent } = createMockHelperReader(t, (msg, send) => {
        if (msg.op === 'openExecutable') {
            if (replies.length === 0) {
                send(openedPayload(msg.id, 77));
                replies.push('first');
            } else {
                // Hold the second openExecutable reply until test controls the race ordering
                replies.push(() => send(openedPayload(msg.id, 77, { reusedHandle: true })));
            }
        } else if (msg.op === 'release') {
            send({ id: msg.id, ok: true });
        }
    });
    await reader.start();
    const first = await reader.openExecutable({ pid: 10, start: 100, mark: '1', owner: 'repo/a', reuseHeld: true });
    const pendingSecond = reader.openExecutable({ pid: 11, start: 101, mark: '2', owner: 'repo/a', reuseHeld: true });
    while (replies.length < 2) await new Promise((r) => setTimeout(r, 5));
    await reader.release(first.handle);
    replies[1]();
    const second = await pendingSecond;
    assert.equal(second.reusedHandle, true);
    assert.equal(second.handle, null, 'already-released handle id must not be re-registered as a zombie handle');
    // A subsequent release(null) must reject with invalid-argument; no extra release RPC occurred.
    await assert.rejects(() => reader.release(second.handle), { code: 'invalid-argument' });
    assert.equal(sent.filter((m) => m.op === 'release' && m.handle === 77).length, 1);
});

test('Slice-2 hardening (S2-H2): readerClient.releaseMany chunks >128 handles into batches <= 128', async (t) => {
    const batches = [];
    const { reader } = createMockHelperReader(t, (msg, send) => {
        if (msg.op === 'openExecutable') {
            send({
                id: msg.id, ok: true, handle: msg.id, size: 10, inode: String(1000 + msg.id), device: '1',
                mtimeNs: '1000', ctimeNs: '1000', dirWorldWritable: false,
                mount: { id: 1, point: '/usr/bin', fstype: 'overlay', readOnly: true },
            });
        } else if (msg.op === 'releaseMany') {
            batches.push(msg.handles);
            send({ id: msg.id, ok: true });
        }
    });
    await reader.start();
    const opened = [];
    for (let i = 0; i < 130; i += 1) {
        opened.push((await reader.openExecutable({ pid: 200 + i, start: 100 + i, mark: String(i), owner: 'repo/a' })).handle);
    }
    await reader.releaseMany(opened);
    assert.deepEqual(batches.map((b) => b.length), [128, 2]);
});

test('Slice-2 hardening (S2-H3): consecutive encodeMark calls return non-aliased buffers', () => {
    const b1 = encodeMark(1, 0);
    const b2 = encodeMark(2, 1);
    assert.notEqual(b1, b2, 'default encodeMark must not alias a shared global buffer');
    assert.equal(b1.readUInt32LE(5), 1);
    assert.equal(b1.readUInt32LE(9), 0);
    assert.equal(b2.readUInt32LE(5), 2);
    assert.equal(b2.readUInt32LE(9), 1);
});

function createMultiGenMockReader(t, handler) {
    const generations = [];
    const encodeJ = (msg) => {
        const body = Buffer.from(JSON.stringify(msg), 'utf8');
        const hdr = Buffer.alloc(5);
        hdr.writeUInt32BE(body.length, 0);
        hdr[4] = 0x4a;
        return Buffer.concat([hdr, body]);
    };
    const reader = createReader({
        command: ['/usr/bin/python3', '-I', '-S', HELPER],
        timeoutMs: 2000,
        restartDelayMs: 10,
        readIdentity: async () => ({ start: '10', argv: ['/usr/bin/python3', '-I', '-S', HELPER], uid: 0 }),
        spawn() {
            const genIndex = generations.length + 1;
            const child = new EventEmitter();
            const openHandles = new Set();
            const state = { genIndex, child, openHandles, requests: [], crash() {
                child.exitCode = 1;
                child.emit('exit', 1, null);
                child.emit('close', 1, null);
            } };
            generations.push(state);
            child.stdin = new PassThrough();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.exitCode = null;
            child.signalCode = null;
            child.kill = () => {
                if (child.exitCode !== null) return;
                child.exitCode = 0;
                child.emit('exit', 0, null);
                child.emit('close', 0, null);
            };
            let buf = '';
            const send = (reply) => child.stdout.write(encodeJ(reply));
            child.stdin.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
                    const line = buf.slice(0, idx);
                    buf = buf.slice(idx + 1);
                    if (!line.trim()) continue;
                    const msg = JSON.parse(line);
                    state.requests.push(msg);
                    handler({ genIndex, msg, openHandles, send, state });
                }
            });
            queueMicrotask(() => send({
                id: 0, ready: true, protocol: 2, pid: 5000 + genIndex, start: '10',
                argv: ['/usr/bin/python3', '-I', '-S', HELPER], uid: 0,
            }));
            return child;
        },
    });
    t.after(async () => { await reader.stop(); });
    return { reader, generations };
}

test('Slice-2 review (S2-R1): mixed-generation releaseMany drops stale generation locally and closes current handles without throwing', async (t) => {
    let nextHandle = 1;
    const { reader, generations } = createMultiGenMockReader(t, ({ msg, openHandles, send }) => {
        if (msg.op === 'openExecutable') {
            const hid = nextHandle++;
            openHandles.add(hid);
            send({
                id: msg.id, ok: true, handle: hid, size: 10, inode: String(100 + hid), device: '1',
                mtimeNs: '1000', ctimeNs: '1000', dirWorldWritable: false,
                mount: { id: 1, point: '/usr/bin', fstype: 'overlay', readOnly: true },
            });
        } else if (msg.op === 'releaseMany') {
            for (const hid of msg.handles) openHandles.delete(hid);
            send({ id: msg.id, ok: true });
        } else if (msg.op === 'release') {
            openHandles.delete(msg.handle);
            send({ id: msg.id, ok: true });
        }
    });
    await reader.start();
    const oldOpened = await reader.openExecutable({ pid: 10, start: 100, mark: '1', owner: 'repo/a' });
    generations[0].crash();
    // Wait until generation 2 is ready and can open a handle
    let newOpened = null;
    for (let i = 0; i < 40; i += 1) {
        try {
            newOpened = await reader.openExecutable({ pid: 11, start: 101, mark: '2', owner: 'repo/a' });
            break;
        } catch {
            await new Promise((r) => setTimeout(r, 10));
        }
    }
    assert.ok(newOpened && generations.length >= 2, 'second helper must start after first crashes');
    await reader.releaseMany([oldOpened.handle, newOpened.handle]);
    assert.equal(generations[1].openHandles.size, 0, 'new helper must have zero open handles left');
});

test('Slice-2 review (S2-R2): failing middle chunk still sends trailing chunk and keeps failed chunk releasable', async (t) => {
    let failChunk2Once = true;
    const { reader, generations } = createMultiGenMockReader(t, ({ msg, openHandles, send }) => {
        if (msg.op === 'openExecutable') {
            openHandles.add(msg.id);
            send({
                id: msg.id, ok: true, handle: msg.id, size: 10, inode: String(500 + msg.id), device: '1',
                mtimeNs: '1000', ctimeNs: '1000', dirWorldWritable: false,
                mount: { id: 1, point: '/usr/bin', fstype: 'overlay', readOnly: true },
            });
        } else if (msg.op === 'releaseMany') {
            if (failChunk2Once && msg.handles.length === 128 && openHandles.size < 260) {
                failChunk2Once = false;
                send({ id: msg.id, ok: false, error: 'timeout', reason: 'simulated-chunk-failure' });
                return;
            }
            for (const hid of msg.handles) openHandles.delete(hid);
            send({ id: msg.id, ok: true });
        }
    });
    await reader.start();
    const handles = [];
    for (let i = 0; i < 260; i += 1) {
        handles.push((await reader.openExecutable({ pid: 300 + i, start: 100 + i, mark: String(i), owner: 'repo/a' })).handle);
    }
    assert.equal(generations[0].openHandles.size, 260);
    let caught = null;
    try {
        await reader.releaseMany(handles);
    } catch (error) {
        caught = error;
    }
    assert.ok(caught, 'middle chunk failure must reject');
    assert.equal(caught.failedHandles?.length, 128, 'err.failedHandles must name only the 128 failed handles');
    // Chunks 1 (128) and 3 (4) must already be released in the helper even though chunk 2 failed!
    assert.equal(generations[0].openHandles.size, 128, 'chunk 1 and trailing chunk 3 must both be released');
    await reader.releaseMany(caught.failedHandles);
    assert.equal(generations[0].openHandles.size, 0, 'retrying err.failedHandles must close remaining handles cleanly');
});

test('Slice-2 review (S2-R3): already-released handle in releaseMany still releases valid siblings without leaking', async (t) => {
    const { reader, generations } = createMultiGenMockReader(t, ({ msg, openHandles, send }) => {
        if (msg.op === 'openExecutable') {
            openHandles.add(msg.id);
            send({
                id: msg.id, ok: true, handle: msg.id, size: 10, inode: String(900 + msg.id), device: '1',
                mtimeNs: '1000', ctimeNs: '1000', dirWorldWritable: false,
                mount: { id: 1, point: '/usr/bin', fstype: 'overlay', readOnly: true },
            });
        } else if (msg.op === 'release') {
            openHandles.delete(msg.handle);
            send({ id: msg.id, ok: true });
        } else if (msg.op === 'releaseMany') {
            for (const hid of msg.handles) openHandles.delete(hid);
            send({ id: msg.id, ok: true });
        }
    });
    await reader.start();
    const live1 = (await reader.openExecutable({ pid: 401, start: 10, mark: '1', owner: 'repo/a' })).handle;
    const preReleased = (await reader.openExecutable({ pid: 402, start: 11, mark: '2', owner: 'repo/a' })).handle;
    const live2 = (await reader.openExecutable({ pid: 403, start: 12, mark: '3', owner: 'repo/a' })).handle;
    await reader.release(preReleased);
    await assert.rejects(
        () => reader.releaseMany([live1, preReleased, live2]),
        { code: 'invalid-argument' },
    );
    assert.equal(generations[0].openHandles.size, 0, 'live1 and live2 must both be released even when one item is invalid');
});

test('Slice-2 review (S2-R4): readerGate.releaseMany batches per owner so a saturated owner cannot delay another owner', async () => {
    const { createReaderGate } = await import('../../cli/server/workspaceProcesses/readerGate.mjs');
    const releasedBatches = [];
    let releaseSlowGate;
    const slowBlocker = new Promise((resolve) => { releaseSlowGate = resolve; });
    const hSlowHeld = { id: 'slow-held' };
    const hSlow = { id: 'slow-1' };
    const hFast = { id: 'fast-1' };
    const gate = createReaderGate({
        perOwner: 1,
        reader: {
            async openExecutable(req) {
                if (req.owner === 'repo/slow') return { handle: req.pid === 1 ? hSlowHeld : hSlow };
                return { handle: hFast };
            },
            async fingerprint() {
                await slowBlocker;
                return { sha256: 'a'.repeat(64), bytes: 1 };
            },
            async releaseMany(handles) {
                releasedBatches.push(handles);
            },
        },
    });
    await gate.openExecutable({ owner: 'repo/slow', pid: 1 });
    await gate.openExecutable({ owner: 'repo/slow', pid: 2 });
    await gate.openExecutable({ owner: 'repo/fast', pid: 3 });
    // Saturate repo/slow's 1 concurrent slot with a blocked fingerprint call
    const hung = gate.fingerprint(hSlowHeld, { maxBytes: 10 });
    const pendingMany = gate.releaseMany([hSlow, hFast]);
    // Give microtasks a turn: repo/fast must release immediately even though repo/slow is saturated and listed first!
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(releasedBatches.length, 1, 'repo/fast releaseMany batch must run without waiting on saturated repo/slow');
    assert.deepEqual(releasedBatches[0], [hFast]);
    releaseSlowGate();
    await Promise.all([hung, pendingMany]);
    assert.equal(releasedBatches.length, 2);
    assert.deepEqual(releasedBatches[1], [hSlow]);
});
