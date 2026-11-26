import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
let classifyAgentUpdate;
let digestPlanInput;
test.beforeEach(async () => {
    ({ classifyAgentUpdate, digestPlanInput } = await import('../../cli/commands/agentUpdate/plan.mjs'));
});

const repo = 'fixture';
const alpha = { key: 'alpha-key', repo, agent: 'alpha', routeKey: 'alpha', instanceId: 'alpha-1',
    enableGeneration: '1', containerId: 'alpha-container', imageId: 'alpha-image', hasImage: true };
const alias = { ...alpha, key: 'alias-key', routeKey: 'alias', instanceId: 'alias-1', containerId: 'alias-container' };
const beta = { key: 'beta-key', repo, agent: 'beta', instanceId: 'beta-1', enableGeneration: '1',
    containerId: 'beta-container', imageId: 'beta-image', hasImage: true };
const gamma = { ...beta, key: 'gamma-key', repo: 'other', agent: 'gamma', routeKey: 'gamma' };
const manifests = { alpha: { container: 'alpha:latest' }, beta: { container: 'beta:latest' }, sleeping: {} };
const standardFiles = { 'alpha/manifest.json': 'alpha-manifest', 'beta/manifest.json': 'beta-manifest',
    'sleeping/manifest.json': 'sleeping-manifest', 'alpha/index.js': 'alpha', 'beta/index.js': 'beta' };

function tree(projectedTree, files = {}, overrides = {}) {
    const entries = Object.entries({ ...standardFiles, ...files }).filter(([, oid]) => oid !== null)
        .map(([file, oid]) => ({ path: Buffer.from(file), oid, mode: '100644' }));
    return { projectedTree, entries, manifests, ...overrides };
}

function setup(overrides = {}) {
    const instances = [alpha, alias, beta, gamma];
    const previous = tree('old');
    const runningImages = { [alpha.key]: alpha.imageId, [alias.key]: alias.imageId, [beta.key]: beta.imageId };
    return { repo, instances, deployed: { ...previous, deployedGeneration: 2 },
        baseline: { ...previous, deployedGeneration: 2, instances: Object.fromEntries(instances
            .filter(instance => instance.repo === repo).map(instance => [instance.key, instance])) },
        preparedTree: previous, runningImages, selectedImages: runningImages, ...overrides };
}

const run = overrides => classifyAgentUpdate(setup(overrides));

test('equal tree with stale runtime gives repo', () => {
    const result = run({ instances: [{ ...alpha, containerId: 'successor' }, alias, beta, gamma] });
    assert.equal(result.kind, 'repo');
    assert.deepEqual(result.instances, [alias.key, alpha.key, beta.key]);
});

test('baseline older than deployed generation gives repo', () => {
    const result = run({ deployed: { ...tree('old'), deployedGeneration: 3 } });
    assert.equal(result.kind, 'repo');
});

test('an unproven baseline gives repo although its tree and running identities match', () => {
    assert.equal(run({ baseline: { ...setup().baseline, unproven: true } }).kind, 'repo');
});

test('missing baseline compares R3–R5 against deployed', () => {
    assert.equal(run({ baseline: null, preparedTree: tree('new', { 'alpha/index.js': 'edited' }) }).kind, 'repo');
    const result = run({ baseline: null, preparedTree: tree('new', { 'alpha/manifest.json': 'edited' }, {
        manifests: { ...manifests, alpha: { ...manifests.alpha, enable: ['beta'] } },
    }) });
    assert.equal(result.kind, 'whole');
    assert.deepEqual(result.instances, [alias.key, alpha.key, beta.key, gamma.key]);
});

test('no reference tree gives whole', () => {
    assert.equal(run({ baseline: null, deployed: null }).kind, 'whole');
    assert.equal(run({ baseline: null, deployed: null, headTree: tree('old') }).kind, 'repo');
});

test('identical source and image IDs yield none, a changed image targets exactly its consumer', () => {
    assert.equal(run().kind, 'none');
    const selectedImages = { ...setup().selectedImages, [alpha.key]: 'alpha-prepared-image' };
    const result = run({ selectedImages });
    assert.equal(result.kind, 'targeted');
    assert.deepEqual(result.instances, [alpha.key]);
    assert.deepEqual(result.imageChanges, [{ instance: alpha.key, from: 'alpha-image', to: 'alpha-prepared-image' }]);
});

test('prepares repo and target refusals before any restart scope', () => {
    for (const [options, code] of [
        [{ hostOnly: true }, 'host_only'],
        [{ requestSource: 'agent' }, 'repository_not_editable'],
        [{ selectedImages: { [alias.key]: alias.imageId, [beta.key]: beta.imageId } }, 'image_rebuild_required'],
        [{ registryEntry: { imageBaked: ['alpha/**'] }, preparedTree: tree('new', { 'alpha/index.js': 'edited' }) },
            'image_rebuild_required'],
        [{ preparedTree: tree('new', { 'alpha/manifest.json': null }, { manifests: { beta: manifests.beta } }) },
            'enabled_agent_removed'],
    ]) {
        const result = run(options);
        assert.equal(result.kind, 'refused');
        assert.equal(result.reasons[0].code, code);
        assert.deepEqual(result.instances, []);
    }
});

test('Router callers require a registered robot-editable target and operator scope is preserved', () => {
    for (const registryEntry of [null, { robotEditable: false }]) {
        for (const requestSource of ['browser', 'agent']) {
            assert.equal(run({ requestSource, registryEntry }).reasons[0]?.code, 'repository_not_editable');
            assert.equal(run({ requestSource, registryEntry: { robotEditable: true } }).kind, 'none');
        }
        assert.equal(run({ requestSource: 'cli', registryEntry }).kind, 'none');
    }
});

test('manifest container change targets only the folder and its enabled aliases', () => {
    const preparedTree = tree('new', { 'alpha/manifest.json': 'edited' }, {
        manifests: { ...manifests, alpha: { container: 'alpha:next' } },
    });
    const result = run({ preparedTree });
    assert.equal(result.kind, 'targeted');
    assert.deepEqual(result.instances, [alias.key, alpha.key]);
});

test('ordinary folder change targets its aliases, shared file change targets only the repo', () => {
    assert.deepEqual(run({ preparedTree: tree('new', { 'alpha/index.js': 'edited' }) }).instances, [alias.key, alpha.key]);
    const result = run({ preparedTree: tree('new', { 'shared/index.js': 'edited' }) });
    assert.equal(result.kind, 'targeted');
    assert.deepEqual(result.instances, [alias.key, alpha.key, beta.key]);
});

test('lockfiles rebuild the whole graph, disabled folders and supporting docs are ignored', () => {
    for (const file of ['package.json', 'package-lock.json', 'alpha/package-lock.json']) {
        assert.equal(run({ preparedTree: tree('new', { [file]: 'edited' }) }).kind, 'whole');
    }
    for (const file of ['README.md', 'LICENSE.txt', '.github/workflows/build.yml', 'sleeping/package.json']) {
        assert.equal(run({ preparedTree: tree('new', { [file]: 'edited' }) }).kind, 'none');
    }
});

test('added tool without every alias policy entry gives whole', () => {
    const preparedTree = tree('new', { 'alpha/mcp-config.json': 'edited' }, { mcpTools: { alpha: ['tool'] } });
    assert.equal(run({ preparedTree, persistedPolicy: { 'alpha tool': {} } }).kind, 'whole');
    assert.equal(run({ preparedTree, persistedPolicy: null }).kind, 'whole');
    assert.equal(run({ preparedTree, persistedPolicy: { 'alpha tool': {}, 'alias tool': {} } }).kind, 'targeted');
});

test('MCP removal or tag changes with persisted tools only affect the folder', () => {
    const persistedPolicy = { 'alpha kept': { access: 'admin' }, 'alias kept': { access: 'internal' } };
    const preparedTree = tree('new', { 'alpha/mcp-config.json': 'edited-tags-and-removed-tool' }, {
        mcpTools: { alpha: ['kept'] },
    });
    const result = run({ preparedTree, persistedPolicy });
    assert.equal(result.kind, 'targeted');
    assert.deepEqual(result.instances, [alias.key, alpha.key]);
});

test('host-required whole scopes refuse in the Box and remain a whole scope for the host', () => {
    const options = { preparedTree: tree('new', { 'package.json': 'new' }), hostRequired: true };
    assert.equal(run(options).reasons[0].code, 'host_required');
    assert.equal(run({ ...options, viaHost: true }).kind, 'whole');
});

test('W1 binds managed HEADs, other registered drift and sorted unregistered projections even on none', () => {
    const managed = { repo: 'managed', path: '/ws/.ploinky/repos/managed', sourceClass: 'managed', head: 'b'.repeat(40) };
    const constructor = { repo: 'constructor', path: '/ws/.ploinky/repos/constructor', sourceClass: 'managed', head: 'a'.repeat(40) };
    const unregistered = { repo: 'z-other', path: '/ws/local', sourceClass: 'workspace-unregistered', projectedTree: 'local1' };
    const earlier = { repo: 'a-other', path: '/ws/alternate', sourceClass: 'workspace-unregistered', projectedTree: 'local2' };
    const changed = { repo: 'changed', path: '/ws/changed', sourceClass: 'registered', projectedTree: 'changed',
        deployed: { projectedTree: 'old' } };
    const original = { repo: 'unchanged', path: '/ws/unchanged', sourceClass: 'registered', projectedTree: 'old',
        deployed: { projectedTree: 'old' } };
    const result = run({ enabledSources: [managed, constructor, unregistered, earlier, changed, original] });
    assert.equal(result.kind, 'none');
    assert.deepEqual(result.boundInputs.managedHeads, { managed: managed.head, constructor: constructor.head });
    assert.deepEqual(result.unreviewedSources.map(item => item.repo), ['a-other', 'z-other']);
    assert.deepEqual(result.otherRepos, [{ repo: 'changed', projectedTree: 'changed' }]);
    assert.equal(result.unreviewedDigest, digestPlanInput(result.unreviewedSources));
    assert.equal(result.unreviewedDigest, run({ enabledSources: [earlier, unregistered] }).unreviewedDigest);
});

test('planner uses captured dependencies and enforces same-operation revision proof without writing', async t => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-update-plan-'));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    const write = (pathname, value) => {
        const file = path.join(workspaceRoot, pathname);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(value));
    };
    write(`${repo}/alpha/manifest.json`, { enable: ['beta'] });
    let betaSource = Buffer.from('{}');
    write('.ploinky/data/editable-repos.json', { version: 1, entries: [{ name: repo, path: repo,
        origin: 'https://github.com/example/fixture', branch: 'main', management: 'controller',
        robotEditable: true, state: 'active' }] });
    const enabled = { [alpha.key]: { type: 'agent', repoName: repo, agentName: 'alpha', instanceId: 'alpha-1', enableGeneration: '1' } };
    write('.ploinky/agents.json', enabled);

    const { prepareAgentUpdate, previewAgentUpdate, verifyAgentUpdateConsumer, verifyAgentUpdatePreparation }
        = await import('../../cli/commands/agentUpdate/planningInputs.mjs');
    const { resolvePlanningSource } = await import('../../cli/commands/agentUpdate/planningSources.mjs');
    const { computeTreeOid, hashBlob } = await import('../../cli/utils/editableRepos/capture.mjs');
    const inventory = () => Object.fromEntries(fs.readdirSync(workspaceRoot, { recursive: true, withFileTypes: true })
        .filter(item => item.isFile()).map(item => {
            const file = path.join(item.parentPath, item.name);
            return [path.relative(workspaceRoot, file), hashBlob(fs.readFileSync(file))];
        }));
    const capture = async (entry, options) => {
        assert.equal(options.mode, 'hash-only');
        const readBlob = item => String(item.path) === 'beta/manifest.json'
            ? betaSource : fs.readFileSync(path.join(entry.path, String(item.path)));
        const files = ['alpha/manifest.json', 'beta/manifest.json'];
        const entries = files.map(file => ({ path: Buffer.from(file), mode: '100644', oid: hashBlob(readBlob({ path: file })) }));
        return { projectedTree: computeTreeOid(entries), entries, readBlob };
    };
    const dependencies = {
        resolveSource: (name, registered) => resolvePlanningSource(name, registered, { workspaceRoot,
            resolveRepo: owner => path.join(workspaceRoot, owner) }),
        capture,
        readMetadata: () => null,
        readRouting: () => ({ routes: { alpha: { repo, agent: 'alpha', container: alpha.key } } }),
        readPolicy: () => ({}),
        observeHardware: () => ({ hostRequired: false }),
        observeRunning: (_, record) => ({ instanceId: record.instanceId, enableGeneration: record.enableGeneration,
            pid: 20, start: 'identity' }),
        observeSelected: () => ({ hasImage: false, selectedImage: null }),
    };
    const before = inventory();
    const prepared = await prepareAgentUpdate({ repo, agent: 'alpha', workspaceRoot, noWrite: true }, dependencies);
    assert.equal(prepared.plan.kind, 'whole');
    assert.deepEqual(prepared.plan.missingDependencies.map(item => [item.ref, item.noWait]), [[`${repo}/beta`, false]]);
    assert.ok(prepared.plan.missingDependencies[0].key.startsWith('ploinky_fixture_beta_'));
    assert.equal(previewAgentUpdate(prepared).preparedId, null);
    assert.deepEqual(inventory(), before);
    assert.equal((await verifyAgentUpdatePreparation(prepared, dependencies)).inputDigest, prepared.inputDigest);

    let managedHead = 'a'.repeat(40);
    let unregisteredTree = 'b'.repeat(40);
    const withPeers = { ...dependencies, collectSources: async () => [
        { repo: 'managed', path: '/fixture/managed', sourceClass: 'managed', head: managedHead },
        { repo: 'local', path: '/fixture/local', sourceClass: 'workspace-unregistered', projectedTree: unregisteredTree },
    ] };
    const withPeerPlan = await prepareAgentUpdate({ repo, agent: 'alpha', workspaceRoot, noWrite: true }, withPeers);
    assert.equal((await verifyAgentUpdatePreparation(withPeerPlan, withPeers)).inputDigest, withPeerPlan.inputDigest);
    managedHead = 'c'.repeat(40);
    await assert.rejects(verifyAgentUpdatePreparation(withPeerPlan, withPeers), { code: 'revision_mismatch' });
    managedHead = 'a'.repeat(40);
    unregisteredTree = 'd'.repeat(40);
    await assert.rejects(verifyAgentUpdatePreparation(withPeerPlan, withPeers), { code: 'content_changed' });

    write('.ploinky/agents.json', { [alpha.key]: { ...enabled[alpha.key], instanceId: 'alpha-2' } });
    await assert.rejects(verifyAgentUpdatePreparation(prepared, dependencies), { code: 'revision_mismatch' });
    assert.equal(await verifyAgentUpdateConsumer(prepared, dependencies), true);
    betaSource = Buffer.from('{"version":"changed"}');
    await assert.rejects(verifyAgentUpdateConsumer(prepared, dependencies), { code: 'content_changed' });
});

test('browser write planning and hash-only re-verification bind identical inputs until editability is revoked', async t => {
    const { prepareAgentUpdate, verifyAgentUpdatePreparation } = await import('../../cli/commands/agentUpdate/planningInputs.mjs');
    const { computeTreeOid, hashBlob } = await import('../../cli/utils/editableRepos/capture.mjs');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'write-plan-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, repo);
    fs.mkdirSync(path.join(source, 'alpha'), { recursive: true });
    const baseCommit = 'b'.repeat(40);
    const upstream = 'c'.repeat(40);
    const manifest = Buffer.from('{}');
    const old = Buffer.from('old');
    const next = Buffer.from('new');
    const snapshot = content => {
        const entries = [['alpha/manifest.json', manifest], ['alpha/code.js', content]].map(([file, data]) =>
            ({ path: Buffer.from(file), mode: '100644', oid: hashBlob(data) }));
        return { entries, projectedTree: computeTreeOid(entries), readBlob: item => item.oid === hashBlob(manifest) ? manifest : content };
    };
    const live = snapshot(old);
    const updated = snapshot(next);
    const store = {
        listTree: commit => (commit === upstream ? updated : live).entries.map(item => ({ ...item, name: item.path, type: 'file' })),
        projectTree: commit => commit === upstream ? updated : live,
        run(args) {
            if (args[0] === 'merge-base') return Buffer.alloc(0);
            assert.deepEqual(args, ['cat-file', 'blob', hashBlob(manifest)]);
            return manifest;
        },
    };
    const entry = { name: repo, path: source, registered: true, robotEditable: true, agentFolders: ['alpha'], branch: 'main' };
    const checkout = { commit: baseCommit, symbolicRef: 'refs/heads/main', index: { checksum: 'index-digest' } };
    let fetches = 0;
    const modes = [];
    const deps = {
        resolveSource: () => ({ ...entry }), readRegistered: () => [entry], createStore: () => store,
        readRegistry: () => ({ alpha: { type: 'agent', repoName: repo, agentName: 'alpha', instanceId: 'id', enableGeneration: '1' } }),
        readMetadata: () => checkout, readRouting: () => ({ routes: {} }), readPolicy: () => ({}),
        observeRunning: () => ({ instanceId: 'id', enableGeneration: '1', containerId: 'running', imageId: 'image' }),
        observeSelected: () => ({ hasImage: true, selectedImage: 'image' }), observeHardware: () => ({ hostRequired: false }),
        collectSources: () => [{ repo: 'managed', sourceClass: 'managed', head: baseCommit }],
        fetchCandidate: () => { fetches++; return { commit: upstream }; },
        capture(_entry, options) { modes.push(options.mode); return { ...live, mode: options.mode }; },
    };
    const boundFields = p => ({
        repo: p.repo, agent: p.agent, entry: p.entry, preparedTree: p.candidate.projectedTree, liveTree: p.live.projectedTree,
        checkout: { commit: p.checkout.commit, symbolicRef: p.checkout.symbolicRef, index: p.checkout.index.checksum },
        fetchedCommit: p.fetchedCommit, rollbackTree: p.rollback.projectedTree, deployedGeneration: p.deployed?.deployedGeneration,
        plan: p.plan, hardware: p.hardware,
    });
    const request = { repo, agent: 'alpha', workspaceRoot: root, requestSource: 'browser', operationId: 'd'.repeat(32) };
    const planned = await prepareAgentUpdate({ ...request, fetch: true }, deps);
    const verified = await verifyAgentUpdatePreparation(planned, deps);
    assert.deepEqual(modes, ['write', 'hash-only']);
    assert.equal(fetches, 1);
    assert.deepEqual(boundFields(planned), boundFields(verified));
    assert.equal(digestPlanInput(boundFields(planned)), planned.inputDigest);
    assert.equal(digestPlanInput(boundFields(verified)), verified.inputDigest);
    assert.equal(planned.inputDigest, verified.inputDigest);

    entry.robotEditable = false;
    for (const requestSource of ['browser', 'agent']) {
        const refused = await prepareAgentUpdate({ ...request, requestSource }, deps);
        assert.equal(refused.plan.reasons[0].code, 'repository_not_editable');
    }
    entry.registered = false;
    const refused = await prepareAgentUpdate(request, deps);
    assert.equal(refused.plan.reasons[0].code, 'repository_not_editable');
    assert.deepEqual(modes, ['write', 'hash-only'], 'ineligible Router targets are refused before capture');
    assert.notEqual((await prepareAgentUpdate({ ...request, requestSource: 'cli', noWrite: true }, deps)).plan.kind, 'refused');
});
