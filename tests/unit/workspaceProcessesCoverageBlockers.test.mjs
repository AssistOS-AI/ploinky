import assert from 'node:assert/strict';
import test from 'node:test';

import { createRig } from './workspaceProcessesKit.test.mjs';

const inputs = await import('../../cli/server/workspaceProcesses/routerInputs.mjs');
const origins = await import('../../cli/server/workspaceProcesses/mountOrigins.mjs');
const { LOCATION_RULES } = await import('../../cli/server/workspaceProcesses/locations.mjs');
const { NETWORK_LABELS } = await import('../../cli/sandbox/networkIdentity.js');
const { NETWORK_SCHEMA_VERSION } = await import('../../cli/sandbox/networkContract.js');

// Which peer stops the Router from fingerprinting agent files, and how that is said in the stream: one `gap` record with
// `reason: 'degraded'`, `scope` the blocking agent reference (`all` when no agent is to blame) and a fixed `detail`.

const DETAIL = {
    history: 'file coverage blocked: legacy launch history',
    writable: 'file coverage blocked: unbounded writable bind',
    mount: 'file coverage blocked: unverified mount',
    container: 'file coverage blocked: unverified container',
    unlisted: 'file coverage blocked: unlisted container',
    table: 'file coverage blocked: mount table unavailable',
    workspace: 'file coverage blocked: workspace or Box identity unverified',
};

// ----- cause attribution in the container lister -----

const tuple = { deviceId: '1:2', rootB64: 'Lw==', fsTypeB64: 'ZXh0NA==' };
const liveEntry = (name, extra = {}) => ({
    containerName: name, agentName: 'live-agent', repoName: 'live-repo', containerImage: 'docker.io/example/agent:1', imageId: 'f'.repeat(64),
    state: { status: 'running', running: true, pid: 4242 }, config: { binds: [], env: [], ports: [] },
    mounts: [{ source: '/ws/code', target: '/code', readOnly: true }], ...extra,
});

function peer(agent, digit, { attested = false } = {}) {
    const name = `ploinky_${agent}`;
    const containerId = digit.repeat(64);
    const layerId = (digit === 'a' ? 'c' : 'd').repeat(64);
    const basePath = `/home/podman/.local/share/containers/storage/overlay/${layerId}`;
    const code = { source: `/ws/${agent}`, target: '/code', readOnly: true };
    const record = { type: 'agent', runtime: 'podman', containerId, repoName: 'gx', agentName: agent, instanceId: `${agent}-instance`,
        enableGeneration: `${agent}-generation`, config: { binds: [{ source: code.source, target: code.target, ro: true }] } };
    if (attested) {
        record.config.workspaceProcessOrigins = { version: 1, protectedSource: '/ws/.ploinky', protectedOrigin: tuple, binds: [] };
        record.config.workspaceProcessCredentialMount = null;
    }
    const env = [{ name: 'PLOINKY_AGENT_ID', value: `agent:gx/${agent}` }, { name: 'PLOINKY_AGENT_INSTANCE_ID', value: record.instanceId },
        { name: 'PLOINKY_AGENT_ENABLE_GENERATION', value: record.enableGeneration }];
    const labels = { [NETWORK_LABELS.managed]: '1', [NETWORK_LABELS.resource]: 'agent', [NETWORK_LABELS.schema]: NETWORK_SCHEMA_VERSION,
        [NETWORK_LABELS.workspace]: 'hash', [NETWORK_LABELS.contract]: 'f'.repeat(64), [NETWORK_LABELS.instanceId]: record.instanceId,
        [NETWORK_LABELS.enableGeneration]: record.enableGeneration };
    const entry = liveEntry(name, { containerId, runtime: 'podman', state: { running: true, pid: digit === 'a' ? 100 : 200 }, mountsProven: true,
        config: { env }, ownership: { labels, init: true }, mergedDir: `${basePath}/merged`,
        graphDriver: { name: 'overlay', upperDir: `${basePath}/diff`, workDir: `${basePath}/work` }, mounts: [code], originalBinds: [{ ...code }] });
    return { name, entry, record };
}

const withMounts = (item, mounts) => ({ ...item, entry: { ...item.entry, mounts, originalBinds: mounts.map((mount) => ({ ...mount })) } });
const writable = { source: '/ws', target: '/workspace', readOnly: false };

function listerFor(items, { live = items.map((item) => item.entry), reader, boxVerified = true, identity = { canonical: '/ws', hash: 'hash' }, more = {} } = {}) {
    const records = { ...Object.fromEntries(items.map((item) => [item.name, item.record])), ...more };
    return inputs.createContainerLister({
        collect: async () => live, readRegistry: () => records, boxVerified: () => boxVerified, workspaceIdentity: () => identity,
        readStart: async () => { throw new Error('not read in this test'); },
        reader: reader || { resolveMountSources: async () => ({ generation: 1, ownTableHash: 'hash', entries: [tuple] }), describeProcessMounts: async () => { throw new Error('unexpected'); } },
    });
}

const blockersOf = async (lister) => (await lister({ isMonitored: () => false })).fileCoverageBlockers;

function stagedLaunch() {
    const { entry, name, record: launched } = peer('alpha', 'a', { attested: true });
    const staged = { ...launched };
    delete staged.runtime;
    delete staged.containerId;
    staged.config = { binds: [] };
    const [code] = entry.mounts;
    launched.config.workspaceProcessOrigins.binds = [{
        ...code, physicalSource: code.source, bindIdentity: { dev: '1', ino: '2' }, origin: tuple,
    }];
    const calls = [];
    const options = {
        collect: async () => [entry],
        readRegistry: () => ({ [name]: staged }),
        boxVerified: () => true,
        workspaceIdentity: () => ({ hash: 'hash', canonical: '/ws' }),
        readLaunch: (key) => { calls.push(key); return launched; },
        readStart: async () => '55',
        reader: {
            resolveMountSources: async paths => ({ generation: 1, ownTableHash: 'hash', entries: paths.map(() => tuple) }),
            describeProcessMounts: async ({ pid, start, targets }) => ({
                generation: 1, ownTableHash: 'hash', identity: { pid, start }, root: tuple, entries: targets.map(() => tuple),
            }),
        },
    };
    return { entry, name, launched, staged, options, calls };
}

test('a staged launch uses matching private evidence for file verification until the registry catches up', async () => {
    const { name, entry, staged, launched, options, calls } = stagedLaunch();
    const expected = structuredClone(staged);
    const list = inputs.createContainerLister(options);
    const result = await list();
    assert.deepEqual(result.fileCoverageBlockers, []);
    assert.equal(result[0].mountProof.complete, true);
    assert.equal(result[0].mountProof.root, null, 'the root needs a separate live witness');
    assert.equal(result.fileCoverageTransient, true);
    assert.deepEqual(calls, [{ containerName: name, containerId: entry.containerId, workspaceHash: 'hash',
        runtime: 'podman', repoName: 'gx', agentName: 'alpha', alias: null, instanceId: staged.instanceId, enableGeneration: staged.enableGeneration }]);
    assert.deepEqual(staged, expected, 'no registration or routing changes');
    Object.assign(staged, launched);
    const active = await list();
    assert.equal(active.fileCoverageTransient, false);
    assert.equal(active[0].mountProof.complete, true);
    assert.equal(calls.length, 1, 'published records never use temporary evidence');
});

test('a stranger, a conflicting record or an exposed launch directory cannot supply staged proof', async () => {
    for (const change of [
        ({ options }) => { options.readLaunch = () => null; },
        ({ options }) => { options.readLaunch = () => { throw new Error('unreadable'); }; },
        ({ options }) => { options.readRegistry = () => ({}); },
        ({ options }) => { options.boxVerified = () => false; },
        ({ entry }) => { entry.ownership.labels[NETWORK_LABELS.workspace] = 'other'; },
        ({ entry }) => { entry.config.env.push({ name: 'PLOINKY_AGENT_INSTANCE_ID', value: 'extra' }); },
        ({ staged }) => { staged.instanceId = 'different'; },
        ({ staged }) => { staged.containerId = 'd'.repeat(64); },
        ({ staged }) => { staged.config.workspaceProcessOrigins = null; },
        ({ staged }) => { staged.runtime = 'docker'; },
        ({ launched }) => { launched.enableGeneration = 'another'; },
        ({ launched }) => { launched.alias = 'another'; },
        ({ launched }) => { launched.containerId = 'b'.repeat(64); },
        ({ launched }) => { launched.config.workspaceProcessOrigins.protectedOrigin = { ...tuple, deviceId: '5:1' }; },
        ({ entry }) => { entry.mountsProven = false; },
        ({ entry }) => { entry.mounts.push({ source: '/tmp', target: '/shared', readOnly: false }); },
        ({ entry }) => { entry.mounts.push({ source: '/tmp/ploinky-monitor-launches/private', target: '/file', readOnly: true }); },
        ({ entry, options }) => { options.collect = async () => [entry, liveEntry('other', { mountsProven: true, mounts: [{ source: '/', target: '/box' }] })]; },
    ]) {
        const fixture = stagedLaunch();
        change(fixture);
        const result = await inputs.createContainerLister(fixture.options)();
        assert.equal(result[0].mountProof.complete, false, String(change));
        assert.ok(result.fileCoverageBlockers.length, String(change));
    }
});

test('the original discovery key follows an in-flight collection across sampler lifetimes', async () => {
    const { options } = stagedLaunch();
    const list = inputs.createContainerLister(options);
    const first = {}, next = {};
    const pending = list({ refreshKey: first });
    const shared = list({ refreshKey: next });
    assert.equal((await pending).refreshKey, first);
    assert.equal((await shared).refreshKey, first);
    assert.equal((await list({ refreshKey: next })).refreshKey, next);
    assert.equal(Object.keys(await shared).includes('refreshKey'), false);
});

test('a fleet of bounded legacy peers and a fleet of attested peers name no blocker', async () => {
    const alpha = peer('alpha', 'a');
    const beta = peer('beta', 'b');
    assert.deepEqual(await blockersOf(listerFor([alpha, beta])), []);
    assert.deepEqual(await blockersOf(listerFor([peer('alpha', 'a', { attested: true }), peer('beta', 'b', { attested: true })])), []);
});

test('a legacy peer with a writable workspace bind is named, with the cause writable-bind, and no one else is', async () => {
    const blockers = await blockersOf(listerFor([peer('alpha', 'a'), withMounts(peer('beta', 'b'), [peer('beta', 'b').entry.mounts[0], writable])]));
    assert.deepEqual(blockers, [{ scope: 'gx/beta', cause: 'writable-bind' }]);
});

test('causes of an unbounded legacy peer: launch history, a read-only mount nobody registered, a bind that is not what the engine was asked for', async () => {
    const alpha = peer('alpha', 'a');
    const beta = peer('beta', 'b');
    const named = async (changed) => blockersOf(listerFor([alpha, changed]));
    assert.deepEqual(await named({ ...beta, entry: { ...beta.entry, originalBinds: null } }), [{ scope: 'gx/beta', cause: 'launch-history' }]);
    assert.deepEqual(await named({ ...beta, entry: { ...beta.entry, mountsProven: false } }), [{ scope: 'gx/beta', cause: 'launch-history' }]);
    assert.deepEqual(await named({ ...beta, entry: { ...beta.entry, originalBinds: [{ ...beta.entry.originalBinds[0], source: '/ws/old-spelling' }] } }),
        [{ scope: 'gx/beta', cause: 'launch-history' }]);
    assert.deepEqual(await named(withMounts(beta, [beta.entry.mounts[0], { source: '/ws/extra', target: '/extra', readOnly: true }])),
        [{ scope: 'gx/beta', cause: 'unverified-mount' }]);
    assert.deepEqual(await named(withMounts(beta, [beta.entry.mounts[0], { source: 'relative/path', target: '/extra', readOnly: false }])),
        [{ scope: 'gx/beta', cause: 'unverified-mount' }]);
});

test('a peer that is not a verified managed container is named as such; a peer with no registry record likewise', async () => {
    const alpha = peer('alpha', 'a');
    const beta = peer('beta', 'b');
    assert.deepEqual(await blockersOf(listerFor([alpha, { ...beta, entry: { ...beta.entry, runtime: 'docker' } }])), [{ scope: 'gx/beta', cause: 'unverified-container' }]);
    const records = { [alpha.name]: alpha.record };
    const lister = inputs.createContainerLister({ collect: async () => [alpha.entry, beta.entry], readRegistry: () => records,
        boxVerified: () => true, workspaceIdentity: () => ({ canonical: '/ws', hash: 'hash' }),
        reader: { resolveMountSources: async () => ({ generation: 1, ownTableHash: 'hash', entries: [tuple] }) } });
    assert.deepEqual((await lister({ isMonitored: () => false })).fileCoverageBlockers, [{ scope: 'live-repo/live-agent', cause: 'unverified-container' }]);
});

test('an attested peer is named only when its attestation contradicts the mount table; an unreadable table names no one', async () => {
    const alpha = peer('alpha', 'a', { attested: true });
    const beta = peer('beta', 'b', { attested: true });
    const other = { deviceId: '9:9', rootB64: 'Lw==', fsTypeB64: 'ZXh0NA==' };
    assert.deepEqual(await blockersOf(listerFor([alpha, beta], { reader: { resolveMountSources: async () => ({ generation: 1, ownTableHash: 'hash', entries: [other] }) } })),
        [{ scope: 'gx/alpha', cause: 'unverified-mount' }, { scope: 'gx/beta', cause: 'unverified-mount' }]);
    const gone = await listerFor([alpha, beta], { reader: { resolveMountSources: async () => { throw new Error('helper gone'); } } })({ isMonitored: () => false });
    assert.deepEqual(gone.fileCoverageBlockers, [{ scope: 'all', cause: 'mount-table' }], 'a failing reader is not the fault of any peer: a fleet cause');
    assert.equal(gone.fileCoverageTransient, true, 'and the list is not to be kept');
    const noStamp = await listerFor([alpha, beta], { reader: { resolveMountSources: async () => ({ generation: 0, ownTableHash: '', entries: [] }) } })({ isMonitored: () => false });
    assert.deepEqual([noStamp.fileCoverageBlockers, noStamp.fileCoverageTransient], [[{ scope: 'all', cause: 'mount-table' }], true]);
    const settled = await listerFor([alpha, beta], { reader: { resolveMountSources: async () => ({ generation: 1, ownTableHash: 'hash', entries: [other] }) } })({ isMonitored: () => false });
    assert.equal(settled.fileCoverageTransient, false, 'a contradiction is an answer, not a failure to answer');
});

test('fleet causes have the scope all: an unlisted container, a missing root stamp, an unverified workspace identity', async () => {
    const alpha = peer('alpha', 'a');
    const beta = peer('beta', 'b');
    const stranger = liveEntry('ploinky_stranger', { containerId: 'e'.repeat(64), state: { running: true, pid: 300 } });
    const lister = listerFor([alpha, beta], { live: [alpha.entry, beta.entry, stranger], more: { ploinky_stranger: { type: 'service' } } });
    assert.deepEqual(await blockersOf(lister), [{ scope: 'all', cause: 'unlisted' }]);
    const noStamp = listerFor([alpha, beta], { reader: { resolveMountSources: async () => { throw new Error('no table'); } } });
    assert.deepEqual(await blockersOf(noStamp), [{ scope: 'all', cause: 'mount-table' }]);
    assert.deepEqual(await blockersOf(listerFor([alpha, beta], { identity: { canonical: '/', hash: 'hash' } })), [{ scope: 'all', cause: 'workspace' }]);
    assert.deepEqual(await blockersOf(listerFor([alpha, beta], { boxVerified: false })), [{ scope: 'all', cause: 'workspace' }], 'the Box not being verified is nobody\'s peer');
    assert.deepEqual(await blockersOf(listerFor([alpha, beta], { identity: null })), [{ scope: 'all', cause: 'workspace' }]);
    assert.deepEqual(await blockersOf(listerFor([alpha, { ...beta, entry: { ...beta.entry, runtime: 'docker' } }])), [{ scope: 'gx/beta', cause: 'unverified-container' }], 'while a peer that is not managed is');
});

test('the blockers carry no path, source or bind target, and legacyBlockReason gives the expected cause and bounded value for each shape', async () => {
    const alpha = peer('alpha', 'a');
    const beta = withMounts(peer('beta', 'b'), [peer('beta', 'b').entry.mounts[0], writable]);
    const blockers = await blockersOf(listerFor([alpha, beta]));
    const text = JSON.stringify(blockers);
    for (const secret of ['/ws', '/workspace', 'code', 'ploinky_']) assert.equal(text.includes(secret), false, secret);
    const opts = { workspaceRoot: '/ws', workspaceHash: 'hash', boxVerified: true, legacy: true,
        runTargets: [...LOCATION_RULES.runTargets, ...inputs.ROUTER_LOCATION_RULES.runTargets], probeTarget: inputs.PROBE_CONTROL_CONTAINER_ROOT,
        topologyTarget: '/run/ploinky-edge-topology', descriptorTarget: '/run/ploinky/router-descriptor.json' };
    const shapes = [
        [alpha, true, null], [beta, false, 'writable-bind'],
        [{ ...alpha, entry: { ...alpha.entry, mountsProven: false } }, false, 'launch-history'],
        [{ ...alpha, entry: { ...alpha.entry, runtime: 'docker' } }, false, 'unverified-container'],
        [{ ...alpha, record: { ...alpha.record, config: { binds: [] } } }, false, 'launch-history'],
        [{ ...alpha, entry: { ...alpha.entry, originalBinds: null } }, false, 'launch-history'],
        [withMounts(alpha, [alpha.entry.mounts[0], { source: '/ws/extra', target: '/extra', readOnly: true }]), false, 'unverified-mount'],
        [withMounts(alpha, [alpha.entry.mounts[0], { source: 'relative', target: '/extra', readOnly: false }]), false, 'unverified-mount'],
        [withMounts(alpha, [alpha.entry.mounts[0], { source: '/ws/.data/agents/alpha', target: '/root', readOnly: false }]), true, null],
        [withMounts(alpha, []), false, 'launch-history'],
    ];
    for (const [shape, bounded, cause] of shapes) {
        assert.equal(origins.legacySourcesBounded(shape.entry, shape.record, opts), bounded, `bounded: ${cause}`);
        assert.equal(origins.legacyBlockReason(shape.entry, shape.record, opts), cause);
    }
    assert.equal(origins.legacyBlockReason(alpha.entry, alpha.record, { ...opts, workspaceRoot: '/' }), 'workspace');
    assert.equal(origins.legacyBlockReason(alpha.entry, alpha.record, { ...opts, boxVerified: false }), 'unverified-container');
    assert.equal(origins.legacyBlockReason(alpha.entry, alpha.record, opts), null);
});

// ----- what the sampler says -----

const GAP = (rig) => rig.of('gap').filter((record) => record.reason === 'degraded' && String(record.detail || '').startsWith('file coverage blocked:'));
const fullSnapshotSeqs = (rig) => rig.of('snapshot').filter((record) => record.scope === undefined && record.part === 1).map((record) => record.s);

function withBlockers(options = {}) {
    const state = { blockers: [], reads: 0, accessed: 0 };
    const rig = createRig({ ...options, deps: { ...(options.deps || {}), listContainers: async () => {
        state.reads += 1;
        if (state.fail) throw new Error('engine unavailable');
        const list = rig.containers.map((container) => ({ ...container }));
        // A getter, so that the test counts how often the sampler looks at the blockers.
        Object.defineProperty(list, 'fileCoverageBlockers', { get() { state.accessed += 1; return state.blockers.map((item) => ({ ...item })); }, enumerable: false });
        return list;
    } } });
    rig.inventory.setPolicy({ revision: 1, off: options.off || [] }, { setBy: 't' });
    rig.addAgent('repo/alpha', { firstPid: 100 });
    rig.addAgent('repo/beta', { firstPid: 300 });
    return { rig, state };
}

test('an all-attested fleet emits nothing, however long it runs', async () => {
    const { rig } = withBlockers();
    await rig.open();
    await rig.run(130_000);
    assert.deepEqual(GAP(rig), []);
    assert.equal(rig.of('gap').some((record) => String(record.detail || '').startsWith('file coverage')), false);
});

test('one blocking peer is named by exactly one gap with the fixed text, which is not repeated while the state lasts', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'repo/beta', cause: 'writable-bind' }];
    await rig.open();
    await rig.run(30_000);
    const gaps = GAP(rig);
    assert.equal(gaps.length, 1);
    assert.deepEqual([gaps[0].t, gaps[0].reason, gaps[0].scope, gaps[0].detail, gaps[0].from === gaps[0].to], ['gap', 'degraded', 'repo/beta', DETAIL.writable, true]);
    assert.deepEqual(Object.keys(gaps[0]).sort(), ['at', 'detail', 'e', 'from', 'reason', 's', 'scope', 't', 'to']);
    assert.ok(gaps[0].s > Math.max(...fullSnapshotSeqs(rig).filter((seq) => seq <= gaps[0].s)), 'the gap is newer than the snapshot it follows');
    assert.deepEqual([state.reads, state.accessed], [1, 1], 'the list was read once and its blockers looked at once: nothing is recomputed while the list is unchanged');
});

test('a state that clears before it has lasted ten seconds is never said: a container listed before its record exists is not a fault', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'repo/beta', cause: 'unverified-container' }];
    await rig.open();
    await rig.run(5000);
    state.blockers = [];
    rig.stamp = 'registry-2';
    await rig.run(30_000);
    assert.deepEqual(GAP(rig), []);
    assert.equal(state.accessed, 2);
});

test('the state is repeated right after each full snapshot while it lasts, so the clearing rule needs no extra record', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'repo/beta', cause: 'launch-history' }];
    await rig.open();
    await rig.run(125_000);
    const snapshots = fullSnapshotSeqs(rig);
    const gaps = GAP(rig);
    assert.equal(snapshots.length, 3, 'snapshots at the start and each minute');
    assert.equal(gaps.length, snapshots.length, 'said when it had lasted ten seconds, then once after each later snapshot, and nowhere between');
    gaps.forEach((gap, index) => {
        assert.ok(gap.s > snapshots[index], `gap ${index} is newer than snapshot ${index}`);
        assert.ok(index + 1 >= snapshots.length || gap.s < snapshots[index + 1], 'and older than the next snapshot');
        assert.equal(gap.detail, DETAIL.history);
    });
    // The rule for a monitor: a peer blocks coverage while its newest such gap is newer than the newest full snapshot.
    const latest = Math.max(...snapshots);
    assert.deepEqual([...new Set(gaps.filter((gap) => gap.s > latest).map((gap) => gap.scope))], ['repo/beta']);
    state.blockers = [];
    rig.stamp = 'registry-2';
    await rig.run(70_000);
    const latestAfter = Math.max(...fullSnapshotSeqs(rig));
    assert.equal(latestAfter > latest, true);
    assert.deepEqual(GAP(rig).filter((gap) => gap.s > latestAfter), [], 'coverage returned: no gap is newer than the last snapshot');
});

test('a changed cause is said once more when it has lasted, and a second peer once; coverage returning says nothing', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'repo/beta', cause: 'launch-history' }];
    await rig.open();
    await rig.run(12_000);
    state.blockers = [{ scope: 'repo/beta', cause: 'writable-bind' }, { scope: 'repo/alpha', cause: 'unverified-mount' }];
    rig.stamp = 'registry-2';
    await rig.run(12_000);
    assert.deepEqual(GAP(rig).map((gap) => [gap.scope, gap.detail]),
        [['repo/beta', DETAIL.history], ['repo/alpha', DETAIL.mount], ['repo/beta', DETAIL.writable]]);
    state.blockers = [];
    rig.stamp = 'registry-3';
    await rig.run(12_000);
    assert.equal(GAP(rig).length, 3, 'the peers were recreated with a catalog: no further gap');
    await rig.run(130_000);
    assert.equal(GAP(rig).length, 3, 'and none at the snapshots that follow');
});

test('a fleet cause names the scope all', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'all', cause: 'unlisted' }];
    await rig.open();
    await rig.run(12_000);
    assert.deepEqual(GAP(rig).map((gap) => [gap.scope, gap.detail]), [['all', DETAIL.unlisted]]);
});

test('an agent that is switched off is named like any other, and switching it off later does not drop the gap', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'repo/beta', cause: 'writable-bind' }];
    await rig.open();
    await rig.run(12_000);
    assert.deepEqual(GAP(rig).map((gap) => gap.scope), ['repo/beta']);
    rig.inventory.setPolicy({ revision: 2, off: ['repo/beta'] }, { setBy: 't' });
    await rig.run(3000);
    const kept = () => rig.inventory.sampler.log.since(0).filter((record) => record.t === 'gap' && String(record.detail || '').startsWith('file coverage blocked:'));
    assert.equal(kept().length, 1, 'the agent\'s own records are purged when it is switched off; the gap, which has no owner, is not');
    state.blockers = [{ scope: 'repo/beta', cause: 'writable-bind' }, { scope: 'repo/alpha', cause: 'launch-history' }];
    rig.stamp = 'registry-2';
    await rig.run(12_000);
    assert.deepEqual(kept().map((record) => record.scope), ['repo/beta', 'repo/alpha'], 'and an agent that is off still blocks the others, and is named when it starts to');
});

test('a subscriber that joins later is told again, after its snapshot', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'repo/beta', cause: 'unverified-mount' }];
    await rig.open();
    await rig.run(12_000);
    const late = rig.subscribe();
    await rig.tick(1000);
    const seen = late.sink;
    const snapshot = seen.findIndex((record) => record.t === 'snapshot');
    const gapAt = seen.findIndex((record) => record.t === 'gap' && record.detail === DETAIL.mount);
    assert.ok(snapshot >= 0 && gapAt > snapshot, 'the repeat comes after the snapshot the late subscriber received');
});

test('the stream carries no path, source or bind target of the blocking peer', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'repo/beta', cause: 'writable-bind' }, { scope: 'all', cause: 'mount-table' }];
    await rig.open();
    await rig.run(12_000);
    assert.equal(GAP(rig).length, 2);
    const text = JSON.stringify(GAP(rig));
    for (const secret of ['/ws', '/workspace', '/code', '/root']) assert.equal(text.includes(secret), false, secret);
});

test('a list that could not be read keeps the state: the failure is not coverage coming back, and it is not said again afterwards', async () => {
    const { rig, state } = withBlockers();
    state.blockers = [{ scope: 'repo/beta', cause: 'launch-history' }];
    await rig.open();
    await rig.run(12_000);
    state.fail = true;
    rig.stamp = 'registry-2';
    await rig.tick(1000);
    assert.equal(rig.of('gap').some((gap) => gap.reason === 'degraded' && gap.scope === 'all' && gap.detail === 'container list failed'),
        true, 'the failed read identifies the failing operation');
    state.fail = false;
    rig.stamp = 'registry-3';
    await rig.run(15_000);
    assert.equal(GAP(rig).length, 1, 'the same state after the failure is not a new start');
});

test('end to end with the real container lister: a legacy peer with a writable workspace bind gives one gap; recreated with a catalog, coverage returns and nothing more is said', async () => {
    const alpha = peer('alpha', 'a');
    const beta = withMounts(peer('beta', 'b'), [peer('beta', 'b').entry.mounts[0], writable]);
    const world = { live: [alpha.entry, beta.entry], records: { [alpha.name]: alpha.record, [beta.name]: beta.record }, collects: 0 };
    const lister = inputs.createContainerLister({
        collect: async () => { world.collects += 1; return world.live; }, readRegistry: () => world.records, boxVerified: () => true,
        workspaceIdentity: () => ({ canonical: '/ws', hash: 'hash' }), readStart: async () => { throw new Error('not read in this test'); },
        reader: { resolveMountSources: async () => ({ generation: 1, ownTableHash: 'hash', entries: [tuple] }), describeProcessMounts: async () => { throw new Error('unexpected'); } },
    });
    const rig = createRig({ deps: { listContainers: (options) => lister(options) } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    rig.addAgent('gx/alpha', { firstPid: 100, listed: false, container: { name: alpha.name } });
    rig.addAgent('gx/beta', { firstPid: 200, listed: false, container: { name: beta.name } });
    await rig.open();
    await rig.run(30_000);
    assert.deepEqual(GAP(rig).map((gap) => [gap.scope, gap.detail]), [['gx/beta', DETAIL.writable]]);
    assert.equal(world.collects, 1, 'the engine was asked once');
    const recreated = peer('beta', 'b', { attested: true });
    world.live = [alpha.entry, recreated.entry];
    world.records = { [alpha.name]: alpha.record, [recreated.name]: recreated.record };
    rig.stamp = 'registry-2';
    await rig.run(70_000);
    assert.equal(world.collects, 2);
    assert.equal(GAP(rig).length, 1, 'coverage is possible again: no further gap, and none at the snapshot that follows');
    assert.equal(JSON.stringify(rig.records).includes('/workspace'), false);
});

// A catalog that could not be proven because the helper could not answer just now (busy, restarting) is not a fault of any peer,
// but it must not be kept as the list: the list is asked for again, and a state that lasts is named as a fleet cause.
function attestedFleet({ refusals }) {
    const alpha = peer('alpha', 'a', { attested: true });
    const beta = peer('beta', 'b', { attested: true });
    const world = { collects: 0, refusals, completes: [] };
    const lister = inputs.createContainerLister({
        collect: async () => { world.collects += 1; return [alpha.entry, beta.entry]; },
        readRegistry: () => ({ [alpha.name]: alpha.record, [beta.name]: beta.record }), boxVerified: () => true,
        workspaceIdentity: () => ({ canonical: '/ws', hash: 'hash' }), readStart: async () => '4242',
        reader: { resolveMountSources: async (batch) => {
            if (world.refusals > 0) { world.refusals -= 1; throw new Error('helper busy'); }
            return { generation: 1, ownTableHash: 'hash', entries: batch.map(() => tuple) };
        }, describeProcessMounts: async () => { throw new Error('unexpected'); } },
    });
    const rig = createRig({ deps: { listContainers: async (options) => {
        const list = await lister(options);
        world.completes.push(list.map((container) => container.mountProof?.complete));
        return list;
    } } });
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    rig.addAgent('gx/alpha', { firstPid: 100, listed: false, container: { name: alpha.name } });
    rig.addAgent('gx/beta', { firstPid: 200, listed: false, container: { name: beta.name } });
    return { rig, world };
}

test('one refusal of the helper while the list is built: the list is asked for again, coverage returns, and nothing is said', async () => {
    const { rig, world } = attestedFleet({ refusals: 1 });
    await rig.open();
    assert.deepEqual(world.completes[0], [false, false], 'the first list has no complete proof anywhere');
    await rig.run(20_000);
    assert.equal(world.collects, 2, 'asked once more, not kept and not asked every poll');
    assert.deepEqual(world.completes.at(-1), [true, true], 'coverage is back');
    assert.deepEqual(GAP(rig), []);
});

test('a refusal that lasts is asked again at a bounded pace and named once, as the fleet cause mount table unavailable; it clears silently', async () => {
    const { rig, world } = attestedFleet({ refusals: Infinity });
    await rig.open();
    await rig.run(30_000);
    assert.deepEqual(GAP(rig).map((gap) => [gap.scope, gap.detail]), [['all', DETAIL.table]], 'no peer is blamed');
    assert.ok(world.collects >= 4 && world.collects <= 8, `re-listed every few seconds, not every poll: ${world.collects}`);
    world.refusals = 0;
    await rig.run(10_000);
    assert.deepEqual(world.completes.at(-1), [true, true]);
    const collects = world.collects;
    await rig.run(30_000);
    assert.equal(world.collects, collects, 'once the list is whole it is kept again');
    assert.equal(GAP(rig).length, 1);
});
