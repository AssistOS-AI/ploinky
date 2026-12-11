import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The generation side of routerAccess.workspaceProcesses (build validation, derivation per request, the
// targeted-publication row) and the Router's real inputs of the process inventory, on a temporary workspace.
// The fixture follows tests/unit/delegatedLifecycle.test.mjs, which covers agentLifecycle the same way.

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-workspace-processes-grant-')));
const workspace = path.join(base, 'ws');
fs.mkdirSync(workspace);
const previous = {};
for (const [name, value] of Object.entries({ PLOINKY_WORKSPACE_ROOT: workspace, PLOINKY_ROUTER_HOST_PORT: '18080', PLOINKY_MEDIA_HOST_PORT: '17891' })) {
    previous[name] = process.env[name];
    process.env[name] = value;
}

const edge = await import('../../cli/sandbox/edgeGeneration.js');
const inputs = await import('../../cli/server/workspaceProcesses/routerInputs.mjs');

test.after(() => {
    for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
});

const ploinkyDir = path.join(workspace, '.ploinky');
const repoDir = path.join(ploinkyDir, 'repos', 'gx');
const HOST = 'app.example.com';
const genOptions = { workspaceRoot: workspace };
const NAMES = ['alpha', 'beta', 'root'];
const container = (name) => `${name}-container`;
const agentDir = (name) => path.join(repoDir, name);
const manifestFile = (name) => path.join(agentDir(name), 'manifest.json');
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2)); };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const genRecord = (name) => ({ type: 'agent', repoName: 'gx', agentName: name, instanceId: `${name}-instance`, enableGeneration: `${name}-generation`,
    profile: 'default', auth: { mode: 'none' }, containerId: Buffer.from(name.padEnd(32, '.')).toString('hex').slice(0, 64), runtime: 'podman' });
const genManifests = () => ({
    alpha: { container: 'node:20', routerAccess: { httpRoutes: [{ path: '/live/*', access: 'public' }] } },
    beta: { container: 'node:20', routerAccess: { httpRoutes: [{ path: '/live/*', access: 'public' }] } },
    root: { container: 'node:20', ploinky: 'sso enable', enable: ['alpha', 'beta'], routerAccess: { requiredCapability: 'explorer.access' } },
});

function seed(edit = () => {}) {
    fs.rmSync(path.join(ploinkyDir, 'data'), { recursive: true, force: true });
    const all = genManifests();
    edit(all);
    for (const name of NAMES) writeJson(manifestFile(name), all[name]);
    writeJson(path.join(ploinkyDir, 'routing.json'), {
        routes: Object.fromEntries(NAMES.map((name, index) => [name, { repo: 'gx', agent: name, container: container(name), hostPath: agentDir(name), hostPort: 41001 + index }])),
        static: { agent: 'root', container: container('root') },
    });
    writeJson(path.join(ploinkyDir, 'agents.json'), Object.fromEntries(NAMES.map((name) => [container(name), genRecord(name)])));
    writeJson(path.join(ploinkyDir, 'data', 'edge-routing', 'desired.json'), { hosts: { [HOST]: { agent: 'gx/root', routerSurfaces: ['browser-auth', 'agent-mcp', 'marketplace-ui', 'webchat'] } } });
    writeJson(path.join(ploinkyDir, 'data', 'router-security', 'policy-state.json'), { schema: 'router-policy', httpRoutes: [], mcpTools: [] });
    edge.applyEdgeRoutingGeneration({ ...genOptions, reason: 'workspace-processes-fixture', publicationState: 'error' });
}
const active = () => edge.loadActiveEdgeRoutingGeneration(genOptions);
const editManifest = (name, change) => { const value = readJson(manifestFile(name)); change(value); writeJson(manifestFile(name), value); };
const capture = (name = 'alpha') => edge.captureTargetedPublication({ ...genOptions, containerName: container(name), agentPath: agentDir(name), manifest: readJson(manifestFile(name)) });
const holders = () => edge.workspaceProcessConsumersOf(active().generation).map((entry) => entry.routeKey);

async function refusedPublication(message, name = 'alpha') {
    await assert.rejects(async () => capture(name), (error) => {
        assert.equal(error.code, 'edge_targeted_publication_refused', error.stack);
        assert.equal(error.status, 409);
        assert.match(error.message, message);
        return true;
    });
}

// ----- the grant in the generation -----

test('a non-boolean routerAccess.workspaceProcesses fails the generation build; booleans build', () => {
    for (const value of ['yes', 1, 0, {}, ['x'], 'true']) {
        assert.throws(() => seed((all) => { all.alpha.routerAccess.workspaceProcesses = value; }), /routerAccess\.workspaceProcesses must be a boolean/, JSON.stringify(value));
    }
    for (const value of [true, false]) {
        seed((all) => { all.alpha.routerAccess.workspaceProcesses = value; });
        assert.deepEqual(holders(), value ? ['alpha'] : []);
    }
    seed();
    assert.deepEqual(holders(), [], 'no manifest declares it: nobody holds it');
});

test('the holders are derived from the verified generation and nothing is stored in compiled.security', () => {
    seed((all) => { all.beta.routerAccess.workspaceProcesses = true; });
    const generation = active().generation;
    assert.deepEqual(edge.workspaceProcessConsumersOf(generation).map((entry) => [entry.agentId, entry.instanceId, entry.enableGeneration]),
        [['agent:gx/beta', 'beta-instance', 'beta-generation']]);
    assert.equal(JSON.stringify(generation.compiled.security || {}).includes('workspaceProcess'), false);
    assert.deepEqual(edge.workspaceProcessConsumersOf({}), []);
    assert.deepEqual(inputs.grantHoldersFrom(generation), ['gx/beta']);
    assert.deepEqual(inputs.grantHoldersFrom(null), []);
});

test('A5: a targeted publication that gives its own route the grant is refused; the same manifest without it publishes', async () => {
    seed();
    editManifest('alpha', (value) => { value.routerAccess.httpRoutes.push({ path: '/fresh/*', access: 'authenticated' }); value.routerAccess.workspaceProcesses = true; });
    await refusedPublication(/process inventory access/);

    seed();
    editManifest('alpha', (value) => { value.routerAccess.httpRoutes.push({ path: '/fresh/*', access: 'authenticated' }); });
    assert.deepEqual(capture().routeKeys, ['alpha'], 'the negative control publishes');

    seed();
    editManifest('alpha', (value) => { value.routerAccess.workspaceProcesses = false; });
    assert.deepEqual(capture().routeKeys, ['alpha'], 'an explicit false grants nothing');

    // Another agent that already holds it does not let this one gain it.
    seed((all) => { all.beta.routerAccess.workspaceProcesses = true; });
    editManifest('alpha', (value) => { value.routerAccess.workspaceProcesses = true; });
    await refusedPublication(/process inventory access/);
});

test('A5: a targeted publication that takes the grant away from its own route is refused; keeping it publishes', async () => {
    seed((all) => { all.alpha.routerAccess.workspaceProcesses = true; });
    editManifest('alpha', (value) => { delete value.routerAccess.workspaceProcesses; });
    await refusedPublication(/process inventory access/);

    seed((all) => { all.alpha.routerAccess.workspaceProcesses = true; });
    editManifest('alpha', (value) => { value.routerAccess.workspaceProcesses = false; });
    await refusedPublication(/process inventory access/);

    seed((all) => { all.alpha.routerAccess.workspaceProcesses = true; });
    editManifest('alpha', (value) => { value.routerAccess.httpRoutes.push({ path: '/fresh/*', access: 'authenticated' }); });
    assert.deepEqual(capture().routeKeys, ['alpha'], 'a holder that keeps the grant is restarted alone');
});

test('a targeted publication of one agent is unaffected by another agent holding the grant', () => {
    seed((all) => { all.beta.routerAccess.workspaceProcesses = true; });
    editManifest('alpha', (value) => { value.routerAccess.httpRoutes.push({ path: '/fresh/*', access: 'authenticated' }); });
    assert.deepEqual(capture().routeKeys, ['alpha']);
});

// ----- the Router's inputs -----

const liveEntry = (name, extra = {}) => ({
    containerName: name,
    agentName: 'live-agent',
    repoName: 'live-repo',
    containerImage: 'docker.io/example/agent:1',
    imageId: 'f'.repeat(64),
    state: { status: 'running', running: true, pid: 4242 },
    config: { binds: [], env: [], ports: [] },
    mounts: [{ source: '/ws/code', target: '/code', readOnly: true }, { source: '/ws/.data/x', target: '/data', readOnly: false }],
    ...extra,
});

test('the container list takes identity from the registry, includes canaries and skips what is not a running agent', () => {
    const registry = {
        'ploinky_gx_alpha_ws_1': genRecord('alpha'),
        'ploinky_gx_alpha_ws_1__canary': { ...genRecord('alpha'), instanceId: 'canary-instance', enableGeneration: 'canary-generation', canaryOf: 'alpha' },
        'ploinky_gx_svc_ws_1': { type: 'service', repoName: 'gx', agentName: 'svc' },
    };
    const live = [
        liveEntry('ploinky_gx_alpha_ws_1'),
        liveEntry('ploinky_gx_alpha_ws_1__canary', { imageId: 'e'.repeat(64), state: { running: true, pid: 4343 } }),
        liveEntry('ploinky_gx_svc_ws_1'),
        liveEntry('ploinky_stopped', { state: { running: false, pid: 0 } }),
        liveEntry('ploinky_nopid', { state: { running: true, pid: 0 } }),
        liveEntry('ploinky_new_container', {
            repoName: 'gx', agentName: 'beta',
            config: { binds: [], ports: [], env: [{ name: 'PLOINKY_AGENT_INSTANCE_ID', value: 'env-instance' }, { name: 'PLOINKY_AGENT_ENABLE_GENERATION', value: 'env-generation' }] },
            state: { running: true, pid: 4444 },
        }),
        liveEntry('ploinky_unnamed', { repoName: '-', agentName: '-' }),
    ];
    assert.deepEqual(inputs.containerListFrom(live, registry), [
        {
            name: 'ploinky_gx_alpha_ws_1', agent: 'gx/alpha', instance: 'alpha-instance', enableGeneration: 'alpha-generation',
            imageRef: 'docker.io/example/agent:1', imageId: 'f'.repeat(64), firstPid: 4242, canary: false,
            mounts: [{ source: '/ws/code', target: '/code', readOnly: true }, { source: '/ws/.data/x', target: '/data', readOnly: false }],
        },
        {
            name: 'ploinky_gx_alpha_ws_1__canary', agent: 'gx/alpha', instance: 'canary-instance', enableGeneration: 'canary-generation',
            imageRef: 'docker.io/example/agent:1', imageId: 'e'.repeat(64), firstPid: 4343, canary: true,
            mounts: [{ source: '/ws/code', target: '/code', readOnly: true }, { source: '/ws/.data/x', target: '/data', readOnly: false }],
        },
        {
            name: 'ploinky_new_container', agent: 'gx/beta', instance: 'env-instance', enableGeneration: 'env-generation',
            imageRef: 'docker.io/example/agent:1', imageId: 'f'.repeat(64), firstPid: 4444, canary: false,
            mounts: [{ source: '/ws/code', target: '/code', readOnly: true }, { source: '/ws/.data/x', target: '/data', readOnly: false }],
        },
    ]);
});

test('the container projection carries the resolved image id and each mount read-only bit', async () => {
    const { collectLiveAgentContainersStrictAsync } = await import('../../cli/sandbox/docker/containerRegistry.js');
    const inspected = [{
        Name: '/ploinky_gx_alpha_ws_1', Id: 'ABC', Image: 'sha256:' + 'd'.repeat(64),
        Config: { Image: 'docker.io/example/agent:1', Env: ['PLOINKY_AGENT_ID=agent:gx/alpha'],
            Labels: { owner: 'test', 'io.assistos.ploinky.managed': '1' } },
        HostConfig: { Init: true },
        GraphDriver: { Name: 'overlay', Data: { MergedDir: '/storage/merged', UpperDir: '/storage/diff', WorkDir: '/storage/work' } },
        State: { Status: 'running', Running: true, Pid: 99 },
        Mounts: [{ Source: '/ws/code', Destination: '/code', RW: false }, { Source: '/ws/data', Destination: '/data', RW: true }],
    }];
    const execFileAsync = async (_runtime, args) => ({ stdout: args[0] === 'ps' ? 'ploinky_gx_alpha_ws_1\n' : JSON.stringify(inspected) });
    const [entry] = await collectLiveAgentContainersStrictAsync({ runtime: 'podman', execFileAsync });
    assert.equal(entry.imageId, 'sha256:' + 'd'.repeat(64));
    assert.equal(entry.mergedDir, '/storage/merged');
    assert.deepEqual(entry.graphDriver, { name: 'overlay', upperDir: '/storage/diff', workDir: '/storage/work' });
    assert.deepEqual(entry.ownership, { labels: { 'io.assistos.ploinky.managed': '1' }, init: true });
    assert.equal(entry.runtime, 'podman');
    assert.equal(entry.containerImage, 'docker.io/example/agent:1', 'the existing field is unchanged');
    assert.deepEqual(entry.config.binds, [{ source: '/ws/code', target: '/code' }, { source: '/ws/data', target: '/data' }], 'binds keep their shape');
    assert.deepEqual(entry.mounts, [{ source: '/ws/code', target: '/code', readOnly: true }, { source: '/ws/data', target: '/data', readOnly: false }]);
});

test('inventory projection does not inspect engine-provided mount sources', async () => {
    const { collectLiveAgentContainersStrictAsync } = await import('../../cli/sandbox/docker/containerRegistry.js');
    const inspect = [{ Name: '/ploinky_unknown', Id: 'abc', State: { Running: true, Pid: 11 },
        Config: { Env: [] }, Mounts: [{ Source: '/untrusted-path', Destination: '/code', RW: false }] }];
    const execFileAsync = async (_runtime, args) => ({ stdout: args[0] === 'ps' ? 'ploinky_unknown\n' : JSON.stringify(inspect) });
    const old = fs.existsSync;
    let touched = false;
    fs.existsSync = (file) => { if (String(file).startsWith('/untrusted-path')) touched = true; return old(file); };
    try {
        const [entry] = await collectLiveAgentContainersStrictAsync({ runtime: 'podman', execFileAsync, omitMountLookup: true });
        assert.equal(entry.repoName, '-');
        assert.equal(touched, false);
    } finally { fs.existsSync = old; }
});

test('original Podman argv projects only unambiguous pre-image bind arguments', async () => {
    const { collectLiveAgentContainersStrictAsync, originalPodmanBinds } = await import('../../cli/sandbox/docker/containerRegistry.js');
    const argv = ['podman', 'create', '--name', 'ploinky_test', '--env', 'PRIVATE_MARKER=never-project',
        '--image-volume=ignore', '-v', '/ws/code:/code:z,ro', '-v', '/ws/.data/agents/a:/root:z',
        'example/image:1', 'node', '-v', '/not/a/mount:/secret'];
    const expected = [{ source: '/ws/code', target: '/code', readOnly: true },
        { source: '/ws/.data/agents/a', target: '/root', readOnly: false }];
    assert.deepEqual(originalPodmanBinds(argv, 'example/image:1'), expected);
    const managedArgs = ['create', '--hosts-file=none', ...argv.slice(2)];
    for (const prefix of [[], ['--cgroup-manager=cgroupfs']]) {
        assert.deepEqual(originalPodmanBinds(['podman', ...prefix, ...managedArgs], 'example/image:1'), expected);
    }
    for (const flags of [['--cgroup-manager=systemd', ...managedArgs], ['create', '--hosts-file=/tmp/hosts'],
        ['create', '--privileged'], ['--cgroup-manager=cgroupfs', '--cgroup-manager=cgroupfs', 'create']]) {
        assert.equal(originalPodmanBinds(['podman', ...flags, ...argv.slice(2)], 'example/image:1'), null);
    }
    const inspect = [{ Name: '/ploinky_test', Id: 'abc', State: { Running: true, Pid: 11 },
        Config: { Image: 'example/image:1', Env: [], CreateCommand: argv }, Mounts: [] }];
    const execFileAsync = async (_runtime, args) => ({ stdout: args[0] === 'ps' ? 'ploinky_test\n' : JSON.stringify(inspect) });
    const [entry] = await collectLiveAgentContainersStrictAsync({ runtime: 'podman', execFileAsync, omitMountLookup: true });
    assert.deepEqual(entry.originalBinds, expected);
    assert.equal(JSON.stringify(entry).includes('PRIVATE_MARKER'), false);
    for (const spec of ['/ws/code:/code:ro,rw', '/ws/code:/code:ro,ro', '/ws/code:/code:z,shared',
        '/ws/../ws/code:/code:ro', '/ws/code:/code:ro,secret']) {
        assert.equal(originalPodmanBinds(['podman', 'create', '-v', spec, 'example/image:1'], 'example/image:1'), null, spec);
    }
    assert.equal(originalPodmanBinds(['podman', 'create', '-v', '/ws/a:/code:ro', '-v', '/ws/b:/code:ro', 'example/image:1'], 'example/image:1'), null);
    assert.equal(originalPodmanBinds(['podman', 'create', '--mount', 'type=bind,src=/ws/a,dst=/code', 'example/image:1'], 'example/image:1'), null);
    assert.equal(originalPodmanBinds(['podman', 'create', '--unknown', 'example/image:1', '-v', '/ws/code:/code:ro'], 'example/image:1'), null);
    assert.equal(originalPodmanBinds(null, 'example/image:1'), null);
});

// ----- item 1: container list freshness -----

test('every container list call reads the registry for that call: a registry change is visible to the very next call', async () => {
    const registryFile = path.join(base, 'freshness-agents.json');
    const writeRegistry = (instanceId) => fs.writeFileSync(registryFile, JSON.stringify({ ploinky_c: { ...genRecord('alpha'), instanceId } }));
    const readRegistry = () => JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    writeRegistry('first-instance');
    const list = inputs.createContainerLister({ collect: async () => [liveEntry('ploinky_c')], readRegistry });
    assert.equal((await list())[0].instance, 'first-instance');
    writeRegistry('second-instance');
    assert.equal((await list())[0].instance, 'second-instance', 'the very next call sees the change');

    // Negative control: a registry reader that keeps its first answer is caught by the same assertion.
    let kept = null;
    const staleList = inputs.createContainerLister({ collect: async () => [liveEntry('ploinky_c')], readRegistry: () => (kept ||= readRegistry()) });
    writeRegistry('third-instance');
    assert.equal((await staleList())[0].instance, 'third-instance');
    writeRegistry('fourth-instance');
    assert.notEqual((await staleList())[0].instance, 'fourth-instance', 'the check detects a stale list');
});

test('callers during a read share that read and never get an older result; a failed read rejects', async () => {
    let reads = 0;
    let release;
    const collect = async () => {
        reads += 1;
        const read = reads;
        if (read === 2) await new Promise((resolve) => { release = resolve; });
        if (read === 3) throw new Error('engine down');
        return [liveEntry(`ploinky_c${read}`)];
    };
    const list = inputs.createContainerLister({ collect, readRegistry: () => ({}) });
    assert.deepEqual((await list()).map((entry) => entry.name), ['ploinky_c1']);
    const first = list();
    const second = list();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads, 2, 'the second caller shares the read in flight');
    let settled = false;
    first.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'a caller waits for the read instead of getting the last list');
    release();
    assert.deepEqual((await first).map((entry) => entry.name), ['ploinky_c2']);
    assert.deepEqual((await second).map((entry) => entry.name), ['ploinky_c2']);
    await assert.rejects(list(), /engine down/, 'a failed read rejects instead of answering an older list');
    assert.deepEqual((await list()).map((entry) => entry.name), ['ploinky_c4'], 'the next call reads again');
});

test('the containers stamp follows the agents registry file and is empty when it is absent', () => {
    const registryFile = path.join(base, 'stamp-agents.json');
    const stamp = inputs.createContainersStamp({ file: registryFile });
    assert.equal(stamp(), '');
    fs.writeFileSync(registryFile, '{"a":1}');
    const first = stamp();
    assert.match(first, /^\d+:\d+:7:\d+:\d+$/);
    assert.equal(stamp(), first, 'an unchanged file gives the same stamp');
    let generation = 1;
    const proofStamp = inputs.createContainersStamp({ file: registryFile,
        reader: { getProofStamp: () => ({ generation, ownTableHash: 'abc' }) } });
    const firstProof = proofStamp();
    generation += 1;
    assert.notEqual(proofStamp(), firstProof, 'a helper restart invalidates the cached catalog');
    // A plain rewrite in place, same size and inode; only its times change (nanosecond times on this file system).
    fs.writeFileSync(registryFile, '{"a":2}');
    assert.equal(fs.statSync(registryFile).size, 7);
    assert.notEqual(stamp(), first, 'a rewrite of the same size changes the stamp');
    const replacement = `${registryFile}.next`;
    fs.writeFileSync(replacement, '{"a":3}');
    const before = stamp();
    fs.renameSync(replacement, registryFile);
    assert.notEqual(stamp(), before, 'a file replaced by rename changes the stamp');
    fs.rmSync(registryFile);
    assert.equal(stamp(), '');
    assert.equal(inputs.createContainersStamp({ fs: { statSync() { throw Object.assign(new Error('x'), { code: 'EACCES' }); } } })(), 'unreadable:EACCES');
});

// ----- item 2: the last Reinstall -----

const lifecycleFile = () => path.join(base, `marketplace-lifecycle-actions-${Math.random().toString(16).slice(2)}.json`);
const writeRecords = (file, records) => fs.writeFileSync(file, `${JSON.stringify({ schema: 1, records }, null, 2)}\n`);
const record = (agentRef, action, at, actor, result = 'succeeded') => ({ agentRef, alias: '', record: { action, result, at, actor, ...(result === 'failed' ? { code: 'X' } : {}) } });

test('a Reinstall by an admin is still reported after a later Restart by an agent replaced it in the record file', () => {
    const file = lifecycleFile();
    const lastReinstall = inputs.createLastReinstallReader({ file });
    assert.equal(lastReinstall('gx/alpha'), null, 'no file: no Reinstall');
    writeRecords(file, [record('gx/alpha', 'reinstall_agent', '2026-12-10T10:00:00.000Z', { kind: 'admin', user: 'root' })]);
    assert.deepEqual(lastReinstall('gx/alpha'), { at: Date.parse('2026-12-10T10:00:00.000Z'), actorKind: 'admin' });
    writeRecords(file, [record('gx/alpha', 'restart_agent', '2026-12-10T10:05:00.000Z', { kind: 'agent', via: 'agent:gx/robot' })]);
    assert.deepEqual(lastReinstall('gx/alpha'), { at: Date.parse('2026-12-10T10:00:00.000Z'), actorKind: 'admin' }, 'the Restart does not hide it');

    // Negative control: a reader that never saw the Reinstall (a new Router process) has nothing to report.
    assert.equal(inputs.createLastReinstallReader({ file })('gx/alpha'), null);
});

test('a Reinstall by an agent is reported with actor kind agent; only successful Reinstalls count; the newest wins', () => {
    const file = lifecycleFile();
    const lastReinstall = inputs.createLastReinstallReader({ file });
    writeRecords(file, [
        record('gx/alpha', 'reinstall_agent', '2026-12-10T10:00:00.000Z', { kind: 'admin', user: 'root' }),
        { ...record('gx/alpha', 'reinstall_agent', '2026-12-10T11:00:00.000Z', { kind: 'agent', via: 'agent:gx/robot' }), alias: 'second' },
        record('gx/beta', 'restart_agent', '2026-12-10T12:00:00.000Z', { kind: 'admin' }),
        record('gx/root', 'reinstall_agent', '2026-12-10T12:00:00.000Z', { kind: 'admin' }, 'failed'),
    ]);
    assert.deepEqual(lastReinstall('gx/alpha'), { at: Date.parse('2026-12-10T11:00:00.000Z'), actorKind: 'agent' });
    assert.equal(lastReinstall('gx/beta'), null, 'a Restart is not a Reinstall');
    assert.equal(lastReinstall('gx/root'), null, 'a failed Reinstall does not count');
    writeRecords(file, [record('gx/alpha', 'reinstall_agent', '2026-12-10T09:00:00.000Z', { kind: 'admin' })]);
    assert.deepEqual(lastReinstall('gx/alpha'), { at: Date.parse('2026-12-10T11:00:00.000Z'), actorKind: 'agent' }, 'an older record never replaces a newer one');
    writeRecords(file, [record('gx/beta', 'reinstall_agent', '2026-12-10T13:00:00.000Z', { kind: 'admin' })]);
    assert.deepEqual(lastReinstall('gx/beta'), { at: Date.parse('2026-12-10T13:00:00.000Z'), actorKind: 'admin' }, 'a changed file is read again');
    fs.writeFileSync(file, 'not json');
    assert.deepEqual(lastReinstall('gx/beta'), { at: Date.parse('2026-12-10T13:00:00.000Z'), actorKind: 'admin' }, 'an unreadable file removes nothing');
});

// ----- item 3: location rules -----

const { classifyLocation, LOCATION_RULES } = await import('../../cli/server/workspaceProcesses/locations.mjs');
const { fileEligibility } = await import('../../cli/server/workspaceProcesses/fileRules.mjs');

test('with the real rules, scripts on the git-credentials mount and on the router descriptor are run files, neither fingerprinted nor handed over', () => {
    const rules = { ...LOCATION_RULES, ...inputs.ROUTER_LOCATION_RULES };
    const agentContainer = {
        mounts: [
            { source: '/ws/.data/dpu-data/git-credentials', target: '/git-credentials', readOnly: false },
            { source: '/ws/.ploinky/descriptors/alpha.json', target: '/run/ploinky/router-descriptor.json', readOnly: true },
            { source: '/ws/.ploinky/probes/alpha', target: '/run/ploinky-health-probes', readOnly: false },
            { source: '/ws/.ploinky/edge-topology', target: '/run/ploinky-edge-topology', readOnly: true },
            { source: '/ws/.ploinky/agentlib', target: '/opt/ploinky-agentlib', readOnly: true },
            { source: '/ws/repo/alpha', target: '/code', readOnly: true },
            { source: '/ws/.ploinky/node_modules/alpha', target: '/code/node_modules', readOnly: true },
            { source: '/ws/repo/alpha/skills', target: '/code/skills', readOnly: false },
            { source: '/ws/.ploinky/Agent', target: '/Agent', readOnly: true },
            { source: '/ws/.ploinky/shared', target: '/shared', readOnly: false },
            { source: '/ws/.ploinky/home/alpha', target: '/root', readOnly: false },
        ],
    };
    const origin = (source) => ({ deviceId: '1:2', rootB64: Buffer.from(source).toString('base64'),
        fsTypeB64: Buffer.from('fuse.fuse-overlayfs').toString('base64') });
    agentContainer.mountProof = { generation: 1, ownTableHash: 'hash', complete: true,
        protectedOrigins: [origin('/ws/.data/dpu-data/git-credentials')] };
    for (const [index, mount] of agentContainer.mounts.entries()) {
        if (['/code', '/code/node_modules', '/code/skills', '/Agent', '/opt/ploinky-agentlib', '/root', '/shared'].includes(mount.target)) mount.runtimeBind = true;
        mount.origin = origin(mount.source);
        mount.bindIdentity = { dev: '1', ino: String(index + 1) };
    }
    const at = (point, selectedRules = rules) => {
        const mounted = agentContainer.mounts.find((entry) => entry.target === point);
        return classifyLocation({ id: 1, point, pointB64: Buffer.from(point).toString('base64'),
            fstype: 'fuse.fuse-overlayfs', readOnly: false, generation: 1, ownTableHash: 'hash',
            ...mounted.origin, bindIdentity: mounted.bindIdentity }, agentContainer, { workspaceRoot: '/ws', rules: selectedRules });
    };
    for (const point of ['/git-credentials', '/run/ploinky/router-descriptor.json', '/run/ploinky-health-probes', '/run/ploinky-edge-topology']) {
        assert.equal(at(point), 'ploinky-run', point);
        assert.deepEqual(fileEligibility({ which: 'script', location: at(point), ownerKind: 'agent', path: `${point}/x.sh` }), { fingerprint: false, bytes: false }, point);
    }
    for (const point of ['/code', '/code/node_modules', '/code/skills', '/Agent', '/opt/ploinky-agentlib']) assert.equal(at(point), 'code', point);
    assert.equal(at('/shared'), 'shared');
    assert.equal(at('/root'), 'private-home');

    assert.equal(at('/git-credentials', LOCATION_RULES), 'ploinky-run', 'credential origin survives overriding run targets');
});

test('the copied mount targets still match the modules that define them', () => {
    const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const targets = inputs.AGENT_CONTAINER_TARGETS;
    assert.ok(read('cli/sandbox/docker/healthProbes.js').includes(`export const PROBE_CONTROL_CONTAINER_ROOT = '${inputs.PROBE_CONTROL_CONTAINER_ROOT}';`));
    assert.ok(read('cli/sandbox/docker/agentHomeLayout.js').includes(`const containerHome = '${inputs.AGENT_CONTAINER_HOME}';`));
    const manager = read('cli/sandbox/docker/agentServiceManager.js');
    for (const statement of [
        `{ source: agentLibMountPath, target: '${targets.agentRuntime}', ro: true },`,
        `{ source: codeMountPath, target: '${targets.code}', ro: codeReadOnly },`,
        `{ source: preparedNodeModulesDir, target: '${targets.codeNodeModules}', ro: true },`,
        `[{ source: agentSkillsPath, target: '${targets.skills}', ro: skillsReadOnly }]`,
        `{ source: sharedDir, target: '${targets.shared}' },`,
    ]) assert.ok(manager.includes(statement), statement);
    // The imported ones are the defining modules' own values.
    assert.deepEqual(inputs.ROUTER_LOCATION_RULES.runTargets, ['/run/ploinky-health-probes', '/run/ploinky-edge-topology', '/run/ploinky/router-descriptor.json', '/git-credentials']);
    assert.ok(inputs.ROUTER_LOCATION_RULES.codeTargets.includes('/opt/ploinky-agentlib'));
});

test('createRouterInventory names the real location rules and containers stamp (checked in its source text only)', async () => {
    const { createProcessInventory } = await import('../../cli/server/workspaceProcesses/inventory.mjs');
    assert.equal(typeof createProcessInventory, 'function');
    const source = fs.readFileSync(new URL('../../cli/server/workspaceProcesses/routerInputs.mjs', import.meta.url), 'utf8');
    assert.match(source, /containersStamp: overrides\.containersStamp \|\| createContainersStamp\(\{ reader \}\)/);
    assert.match(source, /locationRules: overrides\.locationRules \|\| ROUTER_LOCATION_RULES/);
});

test('only a Router inside a Box is a supported deployment', () => {
    assert.deepEqual(inputs.deploymentSupport({ detect: () => true }), { supported: true });
    assert.deepEqual(inputs.deploymentSupport({ detect: () => false }), { supported: false, reason: 'the Router is not running inside a Ploinky Box' });
    assert.deepEqual(inputs.deploymentSupport({ detect: () => { throw new Error('marker is a link'); } }), { supported: false, reason: 'the Ploinky Box marker could not be verified' });
});

test('the Router inventory reads its grant holders from the latest observed generation', () => {
    seed((all) => { all.alpha.routerAccess.workspaceProcesses = true; });
    const hellos = [];
    const router = inputs.createRouterInventory({
        support: { supported: false, reason: 'test' }, reader: {}, listContainers: async () => [], lastReinstall: () => null,
    });
    router.inventory.subscribe({ onRecord: (record) => hellos.push(record) });
    router.observe(active().generation);
    router.inventory.subscribe({ onRecord: (record) => hellos.push(record) });
    seed((all) => { all.beta.routerAccess.workspaceProcesses = true; });
    router.observe(active().generation);
    router.inventory.subscribe({ onRecord: (record) => hellos.push(record) });
    assert.deepEqual(hellos.map((hello) => hello.holders), [[], ['gx/alpha'], ['gx/beta']]);
    assert.deepEqual(hellos.map((hello) => [hello.supported, hello.reason]), [[false, 'test'], [false, 'test'], [false, 'test']]);
    router.inventory.close();
});

test('mount proof binds launch identity to the inspected init and rejects replacements', async () => {
    const name = 'ploinky_test';
    const mounts = [
        { source: '/ws/code', target: '/code', readOnly: true },
        { source: '/ws/dependencies', target: '/code/node_modules', readOnly: true },
        { source: '/ws/data', target: '/code/data', readOnly: false },
        { source: '/ws/home', target: '/root', readOnly: false },
        { source: '/ws/volume', target: '/root/volume', readOnly: false },
        { source: '/ws/credentials', target: '/code/private', readOnly: false },
    ];
    const binds = [mounts[0], mounts[1], mounts[3]].map((mount) => ({ ...mount, ro: mount.readOnly }));
    const tuple = (source) => ({ deviceId: '1:2', rootB64: Buffer.from(source).toString('base64'), fsTypeB64: Buffer.from('ext4').toString('base64') });
    const origins = mounts.map((mount, i) => ({ ...mount, physicalSource: mount.source, origin: tuple(mount.source),
        bindIdentity: { dev: '1', ino: String(i + 1) } }));
    const record = { type: 'agent', repoName: 'gx', agentName: 'alpha', containerId: 'abc', config: {
        binds, workspaceProcessCredentialMount: { source: '/ws/credentials', target: '/code/private' },
        workspaceProcessOrigins: { version: 1, protectedSource: '/ws/credentials', protectedOrigin: tuple('/ws/credentials'), binds: origins },
    } };
    const entry = liveEntry(name, { containerId: 'abc', mounts });
    let mismatch = false, changeGeneration = false;
    const reader = {
        resolveMountSources: async (paths) => ({ generation: 1, ownTableHash: 'a', entries: paths.map(tuple) }),
        describeProcessMounts: async ({ pid, start, targets }) => ({ generation: changeGeneration ? 2 : 1,
            ownTableHash: 'a', identity: { pid, start }, root: tuple('/'), entries: targets.map((target) => {
                const mount = mounts.find((item) => item.target === target);
                return tuple(mismatch && target === '/code' ? '/different' : mount.source);
            }) }),
    };
    const list = (item = entry, saved = record, readStart = async () => '55') => inputs.createContainerLister({
        collect: async () => [item], readRegistry: () => ({ [name]: saved }), reader, readStart,
    })();
    const [agent] = await list();
    assert.equal(agent.mountProof.complete, true);
    const service = liveEntry('ploinky_service', { state: { running: true, pid: 999 } });
    const withService = inputs.createContainerLister({ collect: async () => [entry, service],
        readRegistry: () => ({ [name]: record, ploinky_service: { type: 'service' } }), reader, readStart: async () => '55' });
    assert.equal((await withService())[0].mountProof.complete, true, 'excluded services do not degrade a fully attested fleet');
    assert.deepEqual(agent.mounts.map((mount) => mount.runtimeBind), [true, true, false, true, false, false]);
    assert.equal(agent.mounts[5].secret, true, 'the custom credential target remains secret');
    assert.deepEqual(agent.mountProof.protectedOrigins[0], { ...tuple('/ws/credentials'), bindIdentity: { dev: '1', ino: '6' } });
    assert.deepEqual(agent.mounts[0].bindIdentity, { dev: '1', ino: '1' });
    assert.equal((await list({ ...entry, containerId: 'other' }))[0].mountProof.complete, false);
    assert.equal((await list(entry, { ...record, config: { binds } }))[0].mountProof.complete, false);
    let reads = 0;
    assert.equal((await list(entry, record, async () => ++reads === 1 ? '55' : '56'))[0].mountProof.complete, false);
    mismatch = true;
    assert.equal((await list())[0].mountProof.complete, false, 'a remounted target invalidates the entire catalog');
    mismatch = false; changeGeneration = true;
    assert.equal((await list())[0].mountProof.complete, false, 'mixed helper generations are refused');
    changeGeneration = false;
    const peer = liveEntry('peer', { containerId: 'peer-id', state: { running: true, pid: 4343 }, mounts });
    const peerRecord = { ...record, containerId: 'peer-id', agentName: 'beta' };
    const peerReader = { ...reader, describeProcessMounts: async (request) => {
        const answer = await reader.describeProcessMounts(request);
        if (request.pid === 4343 && request.targets.includes('/code')) {
            answer.entries[request.targets.indexOf('/code')] = tuple('/replaced');
        }
        return answer;
    } };
    const fleet = inputs.createContainerLister({ collect: async () => [entry, peer],
        readRegistry: () => ({ [name]: record, peer: peerRecord }), reader: peerReader, readStart: async () => '55' });
    const [healthy, changed] = await fleet();
    assert.equal(healthy.mountProof.complete, true, 'an unrelated peer code remount does not hide a valid owner');
    assert.equal(changed.mountProof.complete, false);
    assert.match(healthy.mountRevision, /^[0-9a-f]{64}$/);
    let peerProcessRead = false;
    const offReader = { ...reader, describeProcessMounts: async (request) => {
        if (request.pid === 4343) peerProcessRead = true;
        return reader.describeProcessMounts(request);
    } };
    const offFleet = inputs.createContainerLister({ collect: async () => [entry, peer],
        readRegistry: () => ({ [name]: record, peer: peerRecord }), reader: offReader,
        readStart: async (pid) => { if (pid === 4343) peerProcessRead = true; return '55'; } });
    const [active, off] = await offFleet({ isMonitored: (agent) => agent !== 'gx/beta' });
    assert.equal(active.mountProof.complete, true);
    assert.equal(off.mountProof.complete, false);
    assert.equal(peerProcessRead, false, 'switched-off peer process is not read');
    let enabled = true, descriptions = 0;
    const revoking = inputs.createContainerLister({ collect: async () => [entry], readRegistry: () => ({ [name]: record }),
        reader: { ...reader, describeProcessMounts: async (request) => { descriptions += 1; return reader.describeProcessMounts(request); } },
        readStart: async () => { enabled = false; return '55'; } });
    assert.equal((await revoking({ isMonitored: () => enabled }))[0].mountProof.complete, false);
    assert.equal(descriptions, 0, 'revocation during a pending process read prevents subsequent process reads');
    const unknownFleet = inputs.createContainerLister({ collect: async () => [entry, peer],
        readRegistry: () => ({ [name]: record, peer: { ...peerRecord, config: { binds } } }), reader,
        readStart: async () => '55' });
    assert.equal((await unknownFleet())[0].mountProof.complete, false, 'unknown historical protected origins fail closed');
});

test('legacy fallback is confined to exact managed private layers with bounded peers', async () => {
    const { NETWORK_LABELS } = await import('../../cli/sandbox/networkIdentity.js');
    const { NETWORK_SCHEMA_VERSION } = await import('../../cli/sandbox/networkContract.js');
    const { privateRootFor } = await import('../../cli/server/workspaceProcesses/mountOrigins.mjs');
    const make = (name, agent, digit) => {
        const containerId = digit.repeat(64);
        const layerId = (digit === 'a' ? 'c' : 'd').repeat(64);
        const basePath = `/home/podman/.local/share/containers/storage/overlay/${layerId}`;
        const record = { type: 'agent', runtime: 'podman', containerId, repoName: 'gx', agentName: agent,
            instanceId: `${agent}-instance`, enableGeneration: `${agent}-generation`,
            config: { binds: [{ source: `/ws/${agent}`, target: '/code', ro: true }] } };
        const env = [
            { name: 'PLOINKY_AGENT_ID', value: `agent:gx/${agent}` },
            { name: 'PLOINKY_AGENT_INSTANCE_ID', value: record.instanceId },
            { name: 'PLOINKY_AGENT_ENABLE_GENERATION', value: record.enableGeneration },
        ];
        const labels = { [NETWORK_LABELS.managed]: '1', [NETWORK_LABELS.resource]: 'agent',
            [NETWORK_LABELS.schema]: NETWORK_SCHEMA_VERSION, [NETWORK_LABELS.workspace]: 'hash',
            [NETWORK_LABELS.contract]: 'f'.repeat(64), [NETWORK_LABELS.instanceId]: record.instanceId,
            [NETWORK_LABELS.enableGeneration]: record.enableGeneration };
        const entry = liveEntry(name, { containerId, runtime: 'podman', state: { running: true, pid: digit === 'a' ? 100 : 200 },
            mountsProven: true,
            config: { env }, ownership: { labels, init: true }, mergedDir: `${basePath}/merged`,
            graphDriver: { name: 'overlay', upperDir: `${basePath}/diff`, workDir: `${basePath}/work` },
            mounts: [{ source: `/ws/${agent}`, target: '/code', readOnly: true }],
            originalBinds: [{ source: `/ws/${agent}`, target: '/code', readOnly: true }] });
        return { entry, record, layerId };
    };
    const first = make('ploinky_alpha', 'alpha', 'a');
    const second = make('ploinky_beta', 'beta', 'b');
    const opts = { workspaceRoot: '/ws', workspaceHash: 'hash', boxVerified: true, legacy: true,
        runTargets: [...LOCATION_RULES.runTargets, ...inputs.ROUTER_LOCATION_RULES.runTargets],
        probeTarget: inputs.PROBE_CONTROL_CONTAINER_ROOT, topologyTarget: '/run/ploinky-edge-topology',
        descriptorTarget: '/run/ploinky/router-descriptor.json' };
    assert.deepEqual(privateRootFor(first.entry, first.record, opts), { containerId: first.record.containerId, layerId: first.layerId });
    const invalid = [
        { ...first.entry, containerId: 'e'.repeat(64) },
        { ...first.entry, runtime: 'docker' },
        { ...first.entry, graphDriver: { ...first.entry.graphDriver, name: 'vfs' } },
        { ...first.entry, graphDriver: { ...first.entry.graphDriver, workDir: '/other/work' } },
        { ...first.entry, ownership: { ...first.entry.ownership, init: false } },
        { ...first.entry, config: { env: [{ name: 'PLOINKY_AGENT_ID', value: 'agent:foreign/agent' }] } },
        { ...first.entry, mounts: [{ source: '/outside/secret', target: '/data', readOnly: false }] },
    ];
    for (const entry of invalid) assert.equal(privateRootFor(entry, first.record, opts), null);
    assert.equal(privateRootFor(first.entry, first.record, { ...opts, boxVerified: false }), null);
    assert.equal(privateRootFor({ ...first.entry, mounts: [] }, first.record, opts), null);
    assert.equal(privateRootFor({ ...first.entry, mountsProven: false }, first.record, opts), null);
    assert.equal(privateRootFor(first.entry, { ...first.record, config: { binds: [] } }, opts), null);
    assert.equal(privateRootFor({ ...first.entry, originalBinds: null }, first.record, opts), null);
    assert.equal(privateRootFor({ ...first.entry, originalBinds: [{ ...first.entry.originalBinds[0], readOnly: false }] }, first.record, opts), null);
    assert.equal(privateRootFor({ ...first.entry, originalBinds: [{ ...first.entry.originalBinds[0], source: '/ws/old-spelling' }] }, first.record, opts), null);
    const withMounts = (mounts) => ({ ...first.entry, mounts, originalBinds: mounts.map((mount) => ({ ...mount })) });
    const code = first.entry.mounts[0];
    const deps = { source: '/ws/cache/alpha/modules', target: '/code/node_modules', readOnly: true };
    const self = (mount) => ({ ...mount, target: mount.source });
    const isolatedMounts = [code, deps, self(code), self(deps)];
    const isolatedRecord = { ...first.record, config: { binds: isolatedMounts.map((mount) => ({
        source: mount.source, target: mount.target, ro: true,
    })) } };
    assert.ok(privateRootFor(withMounts(isolatedMounts), isolatedRecord, opts), 'exact isolated code and dependency self-binds');
    assert.equal(privateRootFor(withMounts(isolatedMounts), first.record, opts), null, 'the self-bind requires its own registered role');
    assert.equal(privateRootFor(withMounts([code, deps, { ...self(code), readOnly: false }]), isolatedRecord, opts), null);
    assert.equal(privateRootFor(withMounts([code, self(deps)]), isolatedRecord, opts), null, 'the primary dependency bind must be present');
    assert.equal(privateRootFor(withMounts([...isolatedMounts, { source: '/ws/extra', target: '/ws/extra', readOnly: true }]),
        isolatedRecord, opts), null, 'arbitrary read-only self-bind');
    const dataMounts = [...first.entry.mounts, { source: '/ws/.data/agents/alpha', target: '/root', readOnly: false },
        { source: '/ws/.data/agents/shared', target: '/shared', readOnly: false }];
    assert.ok(privateRootFor(withMounts(dataMounts), first.record, opts));
    for (const mount of [
        { source: '/ws/data/alias', target: '/code/private', readOnly: false },
        { source: '/ws/.data/dpu-data/git-credentials', target: '/git-credentials', readOnly: false },
        { source: '/ws/.ploinky/arbitrary', target: '/run/ploinky/secrets', readOnly: true },
    ]) assert.equal(privateRootFor(withMounts([...dataMounts, mount]), first.record, opts), null);
    const launchId = '12345678-1234-4234-8234-123456789abc';
    const fixedMounts = [...dataMounts,
        { source: `/tmp/ploinky-health-probes/${first.entry.containerName}`, target: opts.probeTarget, readOnly: false },
        { source: '/ws/.ploinky/run/edge-topology', target: opts.topologyTarget, readOnly: true },
        { source: `/ws/.ploinky/run/router-descriptors/${launchId}.json`, target: opts.descriptorTarget, readOnly: true }];
    const fixedEntry = { ...withMounts(fixedMounts), config: { env: [...first.entry.config.env,
        { name: 'PLOINKY_LAUNCH_ID', value: launchId }] } };
    assert.ok(privateRootFor(fixedEntry, { ...first.record, launchId }, opts));
    assert.equal(privateRootFor(fixedEntry, { ...first.record, launchId: 'other' }, opts), null);
    const tuple = { deviceId: '1:2', rootB64: 'Lw==', fsTypeB64: 'ZXh0NA==' };
    let procCalls = 0;
    const reader = { resolveMountSources: async () => ({ generation: 1, ownTableHash: 'hash', entries: [tuple] }),
        describeProcessMounts: async () => { procCalls += 1; throw new Error('unexpected'); } };
    const makeList = (records = { ploinky_alpha: first.record, ploinky_beta: second.record }, live = [first.entry, second.entry]) =>
        inputs.createContainerLister({ collect: async () => live, readRegistry: () => records, reader,
            readStart: async () => { procCalls += 1; throw new Error('unexpected'); }, boxVerified: () => true,
            workspaceIdentity: () => ({ canonical: '/ws', hash: 'hash' }) });
    const [active, off] = await makeList()({ isMonitored: (agent) => agent !== 'gx/beta' });
    assert.equal(active.mountProof.privateRootOnly, true);
    assert.equal(active.mountProof.complete, false);
    assert.deepEqual(active.mountProof.protectedOrigins, []);
    assert.deepEqual(active.privateRoot, { containerId: first.record.containerId, layerId: first.layerId });
    assert.equal(off.mountProof.privateRootOnly, undefined);
    assert.equal(off.privateRoot, undefined);
    assert.equal(procCalls, 0);
    const partial = { ...second.record, config: { workspaceProcessOrigins: null } };
    assert.equal((await makeList({ ploinky_alpha: first.record, ploinky_beta: partial })())[0].mountProof.privateRootOnly, undefined);
    const foreign = { ...second.entry, containerId: 'e'.repeat(64) };
    assert.equal((await makeList(undefined, [first.entry, foreign])())[0].mountProof.privateRootOnly, undefined);
    const duplicate = { ...second.entry, mergedDir: first.entry.mergedDir, graphDriver: first.entry.graphDriver };
    assert.equal((await makeList(undefined, [first.entry, duplicate])())[0].mountProof.privateRootOnly, undefined);
    const noPeerRoot = { ...second.entry, graphDriver: { name: 'vfs' }, mergedDir: '' };
    const [available, unavailable] = await makeList(undefined, [first.entry, noPeerRoot])();
    assert.equal(available.mountProof.privateRootOnly, true, 'bounded peer without an overlay witness does not suppress another root');
    assert.equal(unavailable.mountProof.privateRootOnly, undefined);
    const mixed = [{ agent: 'gx/alpha', mounts: [], mountProof: { complete: true, generation: 1, ownTableHash: 'hash' } },
        { agent: 'gx/beta', mounts: [], mountProof: { complete: false } }];
    inputs.mergeMountCatalog(mixed, [{ generation: 1, ownTableHash: 'hash', entries: [tuple] }, { legacy: true, entries: [] }], {
        roots: [{ containerId: 'a', layerId: '1' }, { containerId: 'b', layerId: '2' }], stamp: { generation: 1, ownTableHash: 'hash' },
    });
    assert.equal(mixed[0].mountProof.privateRootOnly, true);
    assert.deepEqual(mixed[0].mountProof.protectedOrigins, [tuple]);
    assert.equal(mixed[1].mountProof.privateRootOnly, true);
    inputs.mergeMountCatalog(mixed, [null, { legacy: true, entries: [] }], {
        roots: [{ containerId: 'a', layerId: '1' }, { containerId: 'b', layerId: '2' }], stamp: { generation: 1, ownTableHash: 'hash' },
    });
    assert.equal(mixed[0].mountProof.privateRootOnly, undefined);
    assert.equal(mixed[0].privateRoot, undefined, 'a later denied merge cannot retain a previous private-root grant');
    const modernPeer = [{ agent: 'gx/alpha', mounts: [], mountProof: { complete: false } },
        { agent: 'gx/beta', mounts: [], mountProof: { complete: false } }];
    inputs.mergeMountCatalog(modernPeer, [{ legacy: true, entries: [] }, { generation: 1, ownTableHash: 'hash', entries: [tuple] }], {
        roots: [{ containerId: 'a', layerId: '1' }, null], stamp: { generation: 1, ownTableHash: 'hash' },
    });
    assert.equal(modernPeer[0].mountProof.privateRootOnly, true, 'a fully cataloged peer need not offer its own root');
    assert.deepEqual(modernPeer[0].mountProof.protectedOrigins, [tuple]);
    const failedOwner = [{ agent: 'gx/alpha', mounts: [], mountProof: { complete: false } },
        { agent: 'gx/beta', mounts: [], mountProof: { complete: false } }];
    inputs.mergeMountCatalog(failedOwner, [{ generation: 1, ownTableHash: 'hash', entries: [tuple] }, { legacy: true, entries: [] }], {
        roots: [{ containerId: 'a', layerId: '1' }, { containerId: 'b', layerId: '2' }], stamp: { generation: 1, ownTableHash: 'hash' },
    });
    assert.equal(failedOwner[0].mountProof.privateRootOnly, undefined, 'legacy uncertainty does not bypass a modern owner proof failure');
});
