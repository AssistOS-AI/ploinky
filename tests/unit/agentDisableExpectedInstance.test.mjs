import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The exact (Marketplace) disable with the optional expected instance values: they are compared with the
// registered record at admission and again, from the admission, under the workspace lock.

const originalCwd = process.cwd();
const originalWorkspaceRoot = process.env.PLOINKY_WORKSPACE_ROOT;
const workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ploinky-disable-expected-'));
process.chdir(workspace);
process.env.PLOINKY_WORKSPACE_ROOT = workspace;
fs.mkdirSync('.ploinky');

const agents = await import(new URL('../../cli/utils/agents.js', import.meta.url).href);
const { WORKSPACE_START_LOCK_PATH } = await import(new URL('../../cli/utils/runtime/maintenanceLocks.js', import.meta.url).href);

test.after(() => {
    process.chdir(originalCwd);
    if (originalWorkspaceRoot === undefined) delete process.env.PLOINKY_WORKSPACE_ROOT;
    else process.env.PLOINKY_WORKSPACE_ROOT = originalWorkspaceRoot;
    fs.rmSync(workspace, { recursive: true, force: true });
});

const record = (agentName, extra = {}) => ({
    type: 'agent', repoName: 'repo', agentName, instanceId: `i-${agentName}`, enableGeneration: `g-${agentName}`, runMode: 'isolated', ...extra,
});
const registry = () => ({
    c_alpha: record('alpha'),
    c_beta: record('beta'),
    c_beta_blue: record('beta', { alias: 'blue', instanceId: 'i-beta-blue', enableGeneration: 'g-beta-blue' }),
    c_canary: record('canary', { canaryOf: 'c_alpha' }),
    _config: { static: { agent: 'repo/alpha' } },
});

function harness(initial = registry()) {
    let reg = structuredClone(initial);
    const disabled = [];
    const mutations = [];
    const assertLocked = () => assert.equal(JSON.parse(fs.readFileSync(WORKSPACE_START_LOCK_PATH)).ownerPid, process.pid);
    const dependencies = {
        loadAgentsImpl: () => { assertLocked(); return structuredClone(reg); },
        readRoutingImpl: () => ({ routes: {} }),
        reconcileCanariesImpl: () => [],
        snapshotSourcesImpl: () => ({}),
        withApplyLock: callback => callback({}),
        readPreparationOwner: () => null,
        disableBusyRetryMs: 1,
        retireNoWaitMarkersImpl: () => { mutations.push('retire-markers'); },
        commitWithdrawal(next) {
            assertLocked();
            mutations.push('withdraw');
            reg = structuredClone(next.agents);
            return { selector: { state: 'active' } };
        },
        inactivateGeneration: () => assert.fail('unexpected fallback'),
        classifyRecordRuntimeImpl: () => ({ kind: 'container' }),
        stopAndRemoveImpl: name => { assertLocked(); disabled.push(name); return [name]; },
        containerExistsImpl: () => false,
    };
    return { dependencies, disabled, mutations, registry: () => reg, change: (mutate) => mutate(reg) };
}

const request = { agentRef: 'repo/alpha', instance: 'c_alpha' };

test('admission carries the expected values only when the request has them', () => {
    const map = registry();
    const identity = { containerName: 'c_alpha', repoName: 'repo', agentName: 'alpha', alias: '', instanceId: 'i-alpha', enableGeneration: 'g-alpha', containerId: undefined, launchId: undefined };
    assert.deepEqual(agents.admitMarketplaceDisable(map, request), { ...request, identity });
    assert.deepEqual(
        agents.admitMarketplaceDisable(map, { ...request, expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' }),
        { ...request, expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha', identity },
    );
    assert.deepEqual(agents.admitMarketplaceDisable(map, { ...request, expectedEnableGeneration: 'g-alpha' }),
        { ...request, expectedEnableGeneration: 'g-alpha', identity });
});

test('admission refuses a value that is not the registered one, whichever of the two differs', () => {
    const map = registry();
    for (const expected of [
        { expectedInstanceId: 'i-earlier' },
        { expectedEnableGeneration: 'g-earlier' },
        { expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-earlier' },
        { expectedInstanceId: 'i-earlier', expectedEnableGeneration: 'g-alpha' },
        { expectedInstanceId: '' },
        { expectedEnableGeneration: '' },
        { expectedInstanceId: 'i-beta' },
    ]) {
        assert.equal(agents.admitMarketplaceDisable(map, { ...request, ...expected }).status, 'stale_target', JSON.stringify(expected));
    }
});

test('a registered record without the identity values never matches an expected value', () => {
    const map = { c_old: { type: 'agent', repoName: 'repo', agentName: 'old' } };
    const old = { agentRef: 'repo/old', instance: 'c_old' };
    for (const expected of [{ expectedInstanceId: '' }, { expectedEnableGeneration: '' }, { expectedInstanceId: 'undefined' }]) {
        assert.equal(agents.admitMarketplaceDisable(map, { ...old, ...expected }).status, 'stale_target', JSON.stringify(expected));
    }
    assert.equal(agents.admitMarketplaceDisable(map, old).identity.instanceId, undefined, 'without expected values it is admitted as before');
});

test('expected values never select a key: a canary, a target without an instance and a static-only target keep their own answers', () => {
    const expected = { expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' };
    assert.deepEqual(agents.admitMarketplaceDisable(registry(), { agentRef: 'repo/canary', instance: 'c_canary', ...expected }), { status: 'agent_instance_not_found' });
    assert.deepEqual(agents.admitMarketplaceDisable(registry(), { agentRef: 'repo/gamma', instance: 'c_gamma', ...expected }), { status: 'agent_instance_not_found' });
    // A static-only target has no record that could carry the values: it is refused, not removed.
    const staticOnly = { _config: { static: { agent: 'repo/alpha' } } };
    assert.deepEqual(agents.admitMarketplaceDisable(staticOnly, { agentRef: 'repo/alpha', ...expected }), { status: 'agent_instance_not_found' });
    assert.deepEqual(agents.admitMarketplaceDisable(staticOnly, { agentRef: 'repo/alpha', instance: 'c_alpha', ...expected }), { status: 'agent_instance_not_found' });
    assert.equal(agents.admitMarketplaceDisable(staticOnly, { agentRef: 'repo/alpha' }).identity, null);
    // Several instances and no instance named: the values do not choose one.
    assert.deepEqual(agents.admitMarketplaceDisable(registry(), { agentRef: 'repo/beta', ...expected }), { status: 'agent_instance_required' });
    // Without the values an unknown key keeps its answer.
    assert.deepEqual(agents.admitMarketplaceDisable(registry(), { agentRef: 'repo/alpha', instance: 'c_missing' }), { status: 'agent_instance_not_found' });
});

// A recreate keeps the runtime under NAME__candidate_<12 hex>: the key the finding names is gone, another instance runs.
const rekeyed = (reg = registry(), extra = {}) => {
    const next = structuredClone(reg);
    delete next.c_alpha;
    next.c_alpha__candidate_437f67392dd6 = record('alpha', { instanceId: 'i-alpha-2', enableGeneration: 'g-alpha-2', ...extra });
    return next;
};

test('a key that was replaced under another key is a stale target when expected values are given', () => {
    const map = rekeyed();
    const stale = agents.admitMarketplaceDisable(map, { ...request, expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' });
    assert.equal(stale.status, 'stale_target');
    assert.equal(stale.identity.containerName, 'c_alpha__candidate_437f67392dd6');
    assert.equal(Object.hasOwn(stale, 'expectedInstanceId') || Object.hasOwn(stale, 'expectedEnableGeneration'), false, 'the given values are not echoed');
    assert.equal(agents.admitMarketplaceDisable(map, { ...request, expectedEnableGeneration: 'g-alpha' }).status, 'stale_target');
    // The alias of the running instance is what the caller logs.
    const aliased = rekeyed(registry(), { alias: 'blue' });
    assert.equal(agents.admitMarketplaceDisable(aliased, { ...request, expectedInstanceId: 'i-alpha' }).identity.alias, 'blue');
    // The values never select the running instance: its own key with its own values is the only way in.
    const own = agents.admitMarketplaceDisable(map, { agentRef: 'repo/alpha', instance: 'c_alpha__candidate_437f67392dd6', expectedInstanceId: 'i-alpha-2', expectedEnableGeneration: 'g-alpha-2' });
    assert.equal(own.status, undefined);
    assert.equal(own.identity.containerName, 'c_alpha__candidate_437f67392dd6');
    // Without the values the old answer stays.
    assert.deepEqual(agents.admitMarketplaceDisable(map, request), { status: 'agent_instance_not_found' });
    // A key registered for another agent does not make this agent's finding selectable either.
    assert.equal(agents.admitMarketplaceDisable(registry(), { agentRef: 'repo/alpha', instance: 'c_beta', expectedInstanceId: 'i-beta' }).status, 'stale_target');
});

test('admission is the stale answer for a stale single record and carries its alias', () => {
    const map = registry();
    map.c_alpha.alias = 'blue';
    const stale = agents.admitMarketplaceDisable(map, { ...request, expectedInstanceId: 'i-earlier' });
    assert.deepEqual([stale.status, stale.identity.alias, stale.identity.containerName], ['stale_target', 'blue', 'c_alpha']);
});

test('an identity that rotated under the lock is a stale target when expected values were given', async () => {
    const cases = {
        'generation rotated, only the id was sent': { sent: { expectedInstanceId: 'i-alpha' }, change: (reg) => { reg.c_alpha.enableGeneration = 'g-rotated'; } },
        'launch id rotated': { sent: { expectedInstanceId: 'i-alpha' }, change: (reg) => { reg.c_alpha.launchId = 'launch-2'; } },
        'replaced under another key': { sent: { expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' }, change: (reg) => { Object.assign(reg, rekeyed(reg)); delete reg.c_alpha; } },
    };
    for (const [name, { sent, change }] of Object.entries(cases)) {
        const h = harness();
        const admission = agents.admitMarketplaceDisable(h.registry(), { ...request, ...sent });
        assert.equal(admission.status, undefined, name);
        h.change(change);
        const before = structuredClone(h.registry());
        const outcome = await agents.disableMarketplaceAgent(admission, h.dependencies);
        assert.equal(outcome.status, 'stale_target', name);
        assert.deepEqual([h.disabled, h.mutations, h.registry()], [[], [], before], name);
    }
    // Every instance of the agent gone: nothing is running that the finding could be stale against.
    const h = harness();
    const admission = agents.admitMarketplaceDisable(h.registry(), { ...request, expectedInstanceId: 'i-alpha' });
    h.change((reg) => { delete reg.c_alpha; });
    assert.equal((await agents.disableMarketplaceAgent(admission, h.dependencies)).status, 'agent_instance_not_found');
});

test('the values the stream publishes for a container are the values admission compares, re-keyed candidate included', async () => {
    const { containerListFrom } = await import(new URL('../../cli/server/workspaceProcesses/routerInputs.mjs', import.meta.url).href);
    const candidate = 'c_alpha__candidate_437f67392dd6';
    const map = rekeyed();
    const live = [
        { containerName: candidate, repoName: 'repo', agentName: 'alpha', containerImage: 'img:1', imageId: 'sha256:aa', state: { running: true, pid: 4242 }, mounts: [] },
    ];
    const [published] = containerListFrom(live, map);
    assert.deepEqual([published.name, published.agent, published.instance, published.enableGeneration], [candidate, 'repo/alpha', 'i-alpha-2', 'g-alpha-2']);
    const stream = { agentRef: published.agent, instance: published.name, expectedInstanceId: published.instance, expectedEnableGeneration: published.enableGeneration };
    const admitted = agents.admitMarketplaceDisable(map, stream);
    assert.equal(admitted.status, undefined);
    assert.equal(admitted.identity.containerName, candidate);
    // The predecessor's finding: its key, and the values it published before the recreate.
    const before = containerListFrom([{ ...live[0], containerName: 'c_alpha' }], registry())[0];
    assert.deepEqual([before.instance, before.enableGeneration], ['i-alpha', 'g-alpha']);
    for (const old of [
        { instance: before.name, expectedInstanceId: before.instance, expectedEnableGeneration: before.enableGeneration },
        { instance: candidate, expectedInstanceId: before.instance, expectedEnableGeneration: before.enableGeneration },
        { instance: candidate, expectedInstanceId: published.instance, expectedEnableGeneration: before.enableGeneration },
    ]) {
        assert.equal(agents.admitMarketplaceDisable(map, { agentRef: 'repo/alpha', ...old }).status, 'stale_target', JSON.stringify(old));
    }
});

test('matching values disable the instance under the lock', async () => {
    const h = harness();
    const admission = agents.admitMarketplaceDisable(h.registry(), { ...request, expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' });
    const outcome = await agents.disableMarketplaceAgent(admission, h.dependencies);
    assert.equal(outcome.status, 'removed');
    assert.deepEqual(h.disabled, ['c_alpha']);
    assert.equal(h.registry().c_alpha, undefined);
});

test('an instance replaced between admission and the lock is refused under the lock and nothing is mutated', async () => {
    for (const field of ['instanceId', 'enableGeneration']) {
        const h = harness();
        const admission = agents.admitMarketplaceDisable(h.registry(), { ...request, expectedInstanceId: 'i-alpha', expectedEnableGeneration: 'g-alpha' });
        // The admission matched; the replacement arrives before the exact removal runs.
        h.change((reg) => { reg.c_alpha[field] = 'replacement'; });
        const outcome = await agents.disableMarketplaceAgent(admission, h.dependencies);
        assert.equal(outcome.status, 'stale_target', field);
        const expected = registry();
        expected.c_alpha[field] = 'replacement';
        assert.deepEqual([h.disabled, h.mutations, h.registry()], [[], [], expected], field);
    }
});

test('the lock recheck compares against the values of the request, not the admission snapshot', async () => {
    // The request named an earlier instance and was refused at admission; a forged admission that skipped the
    // comparison must still be refused when the lock is held.
    const h = harness();
    const admission = { ...agents.admitMarketplaceDisable(h.registry(), request), expectedInstanceId: 'i-earlier' };
    assert.equal((await agents.disableMarketplaceAgent(admission, h.dependencies)).status, 'stale_target');
    assert.deepEqual([h.disabled, h.mutations, h.registry()], [[], [], registry()]);
});

test('without expected values a replacement is still refused as an unknown instance', async () => {
    const h = harness();
    const admission = agents.admitMarketplaceDisable(h.registry(), request);
    h.change((reg) => { reg.c_alpha.instanceId = 'replacement'; });
    const outcome = await agents.disableMarketplaceAgent(admission, h.dependencies);
    assert.deepEqual(outcome, { status: 'agent_instance_not_found' });
    assert.deepEqual([h.disabled, h.mutations], [[], []]);
});
