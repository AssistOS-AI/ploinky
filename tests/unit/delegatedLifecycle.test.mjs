import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Delegated Restart and Reinstall: an agent that holds routerAccess.agentLifecycle
// in the verified generation, from a managed repository checkout, may act on an
// agent whose sources are inside a working folder it supplies. These tests cover
// the rules module (scope, sources, identity, caller, refusals) on a real
// filesystem, and the generation side: build validation of the new key and the
// targeted-publication row that keeps a target from gaining it.

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-delegated-lifecycle-')));
const workspace = path.join(base, 'ws');
fs.mkdirSync(workspace);
const previous = {};
for (const [name, value] of Object.entries({ PLOINKY_WORKSPACE_ROOT: workspace, PLOINKY_ROUTER_HOST_PORT: '18080', PLOINKY_MEDIA_HOST_PORT: '17891' })) {
    previous[name] = process.env[name];
    process.env[name] = value;
}

const rules = await import('../../cli/sandbox/delegatedLifecycle.mjs');
const edge = await import('../../cli/sandbox/edgeGeneration.js');
const { TargetedLifecycleRefusal } = await import('../../cli/sandbox/targetedLifecycle.mjs');
const { resolveEffectiveRuntimeCapabilities } = await import('../../cli/sandbox/runtimeCapabilities.js');
const { withNetworkLifecycleLock } = await import('../../cli/sandbox/networkLifecycle.js');
const { coordinateReplacementRuntimeIdentity } = await import('../../cli/sandbox/docker/agentServiceManager.js');
const { prepareTargetedAgentRestart, commitTargetedAgentRestart } = await import('../../cli/commands/targetedAgentRestart.js');
const { activatePreparedRuntimeAfterReadiness } = await import('../../cli/commands/workspaceUtil.js');

test.after(() => {
    for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
});

const CALLER = 'agent:fx/caller';
const at = (...parts) => path.join(workspace, ...parts);
const mkdir = (...parts) => { fs.mkdirSync(at(...parts), { recursive: true }); return at(...parts); };
const touch = (...parts) => { fs.mkdirSync(path.dirname(at(...parts)), { recursive: true }); fs.writeFileSync(at(...parts), '{}'); return at(...parts); };
const link = (target, ...parts) => { fs.mkdirSync(path.dirname(at(...parts)), { recursive: true }); fs.symlinkSync(target, at(...parts)); return at(...parts); };
const remove = (...parts) => fs.rmSync(at(...parts), { recursive: true, force: true });

function refusedWith(code, status, run, label = code) {
    assert.throws(run, (error) => {
        assert.equal(error.code, code, `${label}: ${error.stack}`);
        assert.equal(error.status, status);
        assert.equal(error instanceof TargetedLifecycleRefusal, status === 409, `${code} is a refusal of its own type`);
        assert.ok(!error.message.includes(workspace), 'no path in the message');
        return true;
    });
}

// An agent folder with a code directory, skills and the four regular files.
function agentFixture(...parts) {
    mkdir(...parts, 'code');
    mkdir(...parts, 'skills');
    for (const name of rules.ADMITTED_SOURCE_FILES) touch(...parts, name);
    touch(...parts, 'code', 'manifest.json');
    touch(...parts, 'code', 'package.json');
    return at(...parts);
}

agentFixture('proj', 'alpha');
mkdir('proj', 'beta');
touch('proj', 'beta', 'manifest.json');
agentFixture('sibling', 'gamma');
mkdir('.data', 'x');
mkdir('.ploinky', 'repos', 'fx', 'caller');
agentFixture('ünï-proj', 'agent');

const admit = (workingFolder, agentDir, extra = {}) => rules.admitDelegatedSources({
    workingFolder, workspaceRoot: workspace, agentDir, agentRef: `proj/${path.basename(agentDir)}`, callerPrincipal: CALLER, ...extra,
});

// Scope rule ---------------------------------------------------------------

test('an agent inside the working folder, or equal to it, is admitted with its real sources', () => {
    const admitted = admit('proj', at('proj', 'alpha'));
    assert.equal(admitted.agentDir.path, at('proj', 'alpha'));
    assert.equal(admitted.codePath.path, at('proj', 'alpha', 'code'));
    assert.equal(admitted.skillsPath.path, at('proj', 'alpha', 'skills'));
    for (const entry of [admitted.agentDir, admitted.codePath, admitted.skillsPath]) {
        const stats = fs.statSync(entry.path, { bigint: true });
        assert.deepEqual([entry.dev, entry.ino], [String(stats.dev), String(stats.ino)]);
    }
    assert.ok(Object.isFrozen(admitted));

    const equal = admit('proj/alpha', at('proj', 'alpha'));
    assert.ok(rules.sameDelegatedSources(equal, admitted), 'a folder equal to the agent directory admits the same sources');

    const bare = admit('proj', at('proj', 'beta'));
    assert.equal(bare.codePath.path, at('proj', 'beta'), 'without code the agent directory itself is the code');
    assert.equal(bare.skillsPath, null);
});

test('a non-ASCII working folder is accepted', () => {
    const admitted = rules.admitDelegatedSources({ workingFolder: 'ünï-proj', workspaceRoot: workspace, agentDir: at('ünï-proj', 'agent'), agentRef: 'ünï-proj/agent', callerPrincipal: CALLER });
    assert.equal(admitted.agentDir.path, at('ünï-proj', 'agent'));
});

test('an agent in a sibling folder is outside the working folder', () => {
    refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('sibling', 'gamma')));
    refusedWith('agent_outside_working_folder', 403, () => admit('proj/alpha', at('proj', 'beta')));
    refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'missing')));
    refusedWith('agent_outside_working_folder', 403, () => admit('proj', 'proj/alpha'));
});

test('malformed working folders are refused before the filesystem is read', () => {
    let reads = 0;
    const counting = { realpathSync: (p) => { reads += 1; return fs.realpathSync(p); }, lstatSync: (p) => { reads += 1; return fs.lstatSync(p); }, statSync: (p, o) => { reads += 1; return fs.statSync(p, o); } };
    for (const value of ['', '.', '/', '/proj', 'a/../..', '..', 'proj/..', 'proj/./alpha', './.ploinky', './/.data', 'proj//alpha', 'proj/', 'x'.repeat(1025), 'proj\0', 'a\0b', undefined, null, 7, ['proj']]) {
        refusedWith('invalid_working_folder', 400, () => rules.validateWorkingFolder(value, { workspaceRoot: workspace, fs: counting }));
    }
    assert.equal(reads, 0);
    // A resolved-looking object is never trusted in place of the string.
    for (const value of [{ path: '/', root: '/' }, { relative: 'proj', path: at('proj'), root: workspace }, rules.validateWorkingFolder('proj', { workspaceRoot: workspace })]) {
        refusedWith('invalid_working_folder', 400, () => rules.admitDelegatedSources({ workingFolder: value, workspaceRoot: workspace, agentDir: at('.ploinky', 'repos', 'fx', 'caller'), agentRef: 'fx/other', callerPrincipal: CALLER }));
        refusedWith('invalid_working_folder', 400, () => rules.admitDelegatedSources({ workingFolder: value, workspaceRoot: workspace, agentDir: at('proj', 'alpha'), agentRef: 'proj/alpha', callerPrincipal: CALLER }));
    }
    // The length bound alone, on a filesystem where every path is a directory.
    const permissive = { realpathSync: (p) => p, lstatSync: () => ({ isFile: () => false }), statSync: () => ({ isDirectory: () => true, dev: 1n, ino: 2n }) };
    assert.equal(rules.validateWorkingFolder('x'.repeat(1024), { workspaceRoot: workspace, fs: permissive }).relative.length, 1024);
    refusedWith('invalid_working_folder', 400, () => rules.validateWorkingFolder('x'.repeat(1025), { workspaceRoot: workspace, fs: permissive }));
});

test('masked workspace entries are refused by name, however they are spelled', () => {
    for (const name of ['.ploinky', '.PLOINKY', '.Ploinky ', '.data', '.DATA.', '.data. .', '.env', '.ENV', '.ploinky-box', '.ploinky-box.x', '.PLOINKY-BOX.backup', '．ploinky']) {
        assert.ok(rules.isHiddenWorkspaceEntry(name), name);
        refusedWith('invalid_working_folder', 400, () => rules.validateWorkingFolder(`${name}/repos`, { workspaceRoot: workspace }));
        refusedWith('invalid_working_folder', 400, () => rules.validateWorkingFolder(name, { workspaceRoot: workspace }));
    }
    for (const name of ['proj', '.ploinkyx', '.github', 'data', '.environment']) assert.equal(rules.isHiddenWorkspaceEntry(name), false, name);
});

test('the real folder must be a directory strictly below the real workspace root, outside masked entries', () => {
    link(at('.ploinky'), 'to-ploinky');
    link(at('.data', 'x'), 'to-data');
    link('.', 'to-root');
    link(path.dirname(workspace), 'to-outside');
    touch('a-file');
    for (const value of ['to-ploinky/repos', 'to-ploinky', 'to-data', 'to-root', 'to-outside', 'a-file', 'missing', 'proj/missing']) {
        refusedWith('invalid_working_folder', 400, () => rules.validateWorkingFolder(value, { workspaceRoot: workspace }));
    }
    refusedWith('invalid_working_folder', 400, () => rules.validateWorkingFolder('proj', { workspaceRoot: 'relative/root' }));
    refusedWith('invalid_working_folder', 400, () => rules.validateWorkingFolder('proj', {}));
    const folder = rules.validateWorkingFolder('proj', { workspaceRoot: workspace });
    assert.deepEqual({ ...folder }, { relative: 'proj', path: at('proj'), root: workspace });
    for (const name of ['to-ploinky', 'to-data', 'to-root', 'to-outside', 'a-file']) remove(name);
});

test('a filesystem error other than absence refuses instead of admitting', () => {
    const broken = { realpathSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
    refusedWith('invalid_working_folder', 400, () => rules.validateWorkingFolder('proj', { workspaceRoot: workspace, fs: broken }));
    const lstatBroken = { lstatSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
    refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'alpha'), { fs: lstatBroken }));
});

// Sources ------------------------------------------------------------------

test('code and skills that leave the agent directory, or dangle, are refused', () => {
    agentFixture('proj', 'delta');
    for (const entry of ['code', 'skills']) {
        for (const [label, target] of [['a sibling folder', at('sibling', 'gamma')], ['agent data', at('.data', 'x')], ['a dangling link', at('proj', 'nowhere')],
            ['the working folder', at('proj')], ['a managed checkout', at('.ploinky', 'repos', 'fx', 'caller')]]) {
            remove('proj', 'delta', entry);
            link(target, 'proj', 'delta', entry);
            refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'delta')), `${entry} as ${label}`);
        }
        remove('proj', 'delta', entry);
        touch('proj', 'delta', entry);
        refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'delta')), `${entry} as a file`);
        remove('proj', 'delta', entry);
        mkdir('proj', 'delta', entry);
    }
    // A link that stays inside the agent directory is followed and admitted at its real path.
    mkdir('proj', 'delta', 'src');
    remove('proj', 'delta', 'code');
    link('src', 'proj', 'delta', 'code');
    assert.equal(admit('proj', at('proj', 'delta')).codePath.path, at('proj', 'delta', 'src'));
    remove('proj', 'delta');
});

test('each controller-read file must be absent or a regular file, in the agent and the code directory', () => {
    for (const where of [[], ['code']]) {
        for (const name of rules.ADMITTED_SOURCE_FILES) {
            agentFixture('proj', 'epsilon');
            if (where.length) touch('proj', 'epsilon', 'code', name);
            remove('proj', 'epsilon', ...where, name);
            link(at('sibling', 'gamma', name), 'proj', 'epsilon', ...where, name);
            refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'epsilon')), `${[...where, name].join('/')} as a link`);
            remove('proj', 'epsilon', ...where, name);
            link(at('proj', 'epsilon', 'code', 'package.json'), 'proj', 'epsilon', ...where, name);
            if (!where.length || name !== 'package.json') refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'epsilon')), `${name} as an inner link`);
            remove('proj', 'epsilon', ...where, name);
            mkdir('proj', 'epsilon', ...where, name);
            refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'epsilon')), `${name} as a directory`);
            remove('proj', 'epsilon', ...where, name);
            assert.ok(admit('proj', at('proj', 'epsilon')), `${name} absent is admitted`);
            remove('proj', 'epsilon');
        }
    }
});

test('an agent directory that is a link out of the working folder is refused', () => {
    link(at('.ploinky', 'repos', 'fx', 'caller'), 'proj', 'managed');
    link(at('sibling', 'gamma'), 'proj', 'foreign');
    link(at('proj', 'alpha'), 'proj', 'inside');
    refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'managed')));
    refusedWith('agent_outside_working_folder', 403, () => admit('proj', at('proj', 'foreign')));
    assert.equal(admit('proj', at('proj', 'inside')).agentDir.path, at('proj', 'alpha'), 'a link inside the folder admits its real directory');
    for (const name of ['managed', 'foreign', 'inside']) remove('proj', name);
});

test('an alias instance shares its agent source and is admitted the same way', () => {
    // Two routes of one agent (the primary and an alias) carry the same hostPath in the generation.
    const routes = { alpha: { hostPath: at('proj', 'alpha') }, 'alpha-two': { hostPath: at('proj', 'alpha') } };
    const [primary, alias] = Object.values(routes).map((route) => admit('proj', route.hostPath));
    assert.ok(rules.sameDelegatedSources(primary, alias));
});

test('an agent may not target itself', () => {
    refusedWith('agent_lifecycle_self_target', 403, () => admit('proj', at('proj', 'alpha'), { callerPrincipal: 'agent:proj/alpha' }));
    refusedWith('agent_action_forbidden', 403, () => admit('proj', at('proj', 'alpha'), { callerPrincipal: '' }));
    assert.ok(admit('proj', at('proj', 'alpha'), { callerPrincipal: 'agent:proj/beta' }));
});

// Identity -----------------------------------------------------------------

test('sources replaced after admission are agent_source_changed, a 409 refusal', () => {
    agentFixture('proj', 'zeta');
    const input = { workingFolder: 'proj', workspaceRoot: workspace, agentDir: at('proj', 'zeta'), agentRef: 'proj/zeta', callerPrincipal: CALLER };
    const admitted = rules.admitDelegatedSources(input);
    assert.ok(rules.sameDelegatedSources(rules.recheckDelegatedSources({ ...input, admitted }), admitted));

    const swaps = [
        ['code recreated', () => { remove('proj', 'zeta', 'code'); mkdir('proj', 'zeta', 'code'); }],
        ['code replaced by a link to agent data', () => { remove('proj', 'zeta', 'code'); link(at('.data', 'x'), 'proj', 'zeta', 'code'); }],
        ['skills removed', () => remove('proj', 'zeta', 'skills')],
        ['skills recreated', () => { remove('proj', 'zeta', 'skills'); mkdir('proj', 'zeta', 'skills'); }],
        ['mcp-config.json replaced by a link', () => { remove('proj', 'zeta', 'mcp-config.json'); link(at('sibling', 'gamma', 'mcp-config.json'), 'proj', 'zeta', 'mcp-config.json'); }],
        ['agent directory replaced by a link to a managed agent', () => { fs.renameSync(at('proj', 'zeta'), at('proj', 'zeta-old')); link(at('.ploinky', 'repos', 'fx', 'caller'), 'proj', 'zeta'); }],
        ['agent directory recreated', () => { fs.renameSync(at('proj', 'zeta'), at('proj', 'zeta-old')); agentFixture('proj', 'zeta'); }],
    ];
    for (const [label, swap] of swaps) {
        remove('proj', 'zeta'); remove('proj', 'zeta-old');
        agentFixture('proj', 'zeta');
        const before = rules.admitDelegatedSources(input);
        swap();
        refusedWith('agent_source_changed', 409, () => rules.recheckDelegatedSources({ ...input, admitted: before }), label);
    }
    remove('proj', 'zeta'); remove('proj', 'zeta-old');
    refusedWith('agent_source_changed', 409, () => rules.assertSameDelegatedSources(null, admitted));
});

test('a launch path must be exactly the admitted physical directory', () => {
    agentFixture('proj', 'eta');
    const admitted = admit('proj', at('proj', 'eta'));
    assert.equal(rules.assertAdmittedDirectory(admitted.codePath.path, admitted.codePath).path, at('proj', 'eta', 'code'));
    link(at('proj', 'eta', 'code'), 'eta-code-link');
    refusedWith('agent_source_changed', 409, () => rules.assertAdmittedDirectory(at('eta-code-link'), admitted.codePath));
    refusedWith('agent_source_changed', 409, () => rules.assertAdmittedDirectory(admitted.skillsPath.path, admitted.codePath));
    refusedWith('agent_source_changed', 409, () => rules.assertAdmittedDirectory(admitted.codePath.path, null));
    remove('proj', 'eta', 'code'); mkdir('proj', 'eta', 'code');
    refusedWith('agent_source_changed', 409, () => rules.assertAdmittedDirectory(admitted.codePath.path, admitted.codePath));
    remove('proj', 'eta', 'code'); link(at('sibling', 'gamma', 'code'), 'proj', 'eta', 'code');
    refusedWith('agent_source_changed', 409, () => rules.assertAdmittedDirectory(admitted.codePath.path, admitted.codePath));
    remove('proj', 'eta'); remove('eta-code-link');
});

// Caller rule ----------------------------------------------------------------

const REPOS = at('.ploinky', 'repos');
mkdir('.ploinky', 'repos', 'fx', 'helper');
mkdir('.ploinky', 'repos-x', 'fx', 'caller');
mkdir('fx', 'caller');
link(at('fx', 'caller'), '.ploinky', 'repos', 'fx', 'escaping');

const callerRecord = (name, extra = {}) => ({ type: 'agent', repoName: 'fx', agentName: name, instanceId: `${name}-i`, enableGeneration: `${name}-g`, ...extra });
function callerSnapshot({ hostPath = at('.ploinky', 'repos', 'fx', 'caller'), flag = true, extraRoutes = {}, extraManifests = {}, extraAgents = {} } = {}) {
    return {
        routing: { routes: {
            caller: { repo: 'fx', agent: 'caller', container: 'caller-c', hostPath },
            helper: { repo: 'fx', agent: 'helper', container: 'helper-c', hostPath: at('.ploinky', 'repos', 'fx', 'helper') },
            ...extraRoutes,
        } },
        manifests: { caller: flag === 'absent' ? { routerAccess: {} } : { routerAccess: { agentLifecycle: flag } }, helper: {}, ...extraManifests },
        agents: { 'caller-c': callerRecord('caller'), 'helper-c': callerRecord('helper'), ...extraAgents },
    };
}
const decide = (snapshot, caller = CALLER, reposDir = REPOS) => rules.delegatedCallerDecision(snapshot, caller, { reposDir });

test('a capable caller from a managed checkout passes the caller rule', () => {
    const decision = decide(callerSnapshot());
    assert.deepEqual({ ...decision, routeKeys: [...decision.routeKeys] }, { ok: true, routeKeys: ['caller'] });
    assert.deepEqual(edge.agentLifecycleConsumersOf(callerSnapshot()).map((entry) => [entry.agentId, entry.routeKey]), [[CALLER, 'caller']]);
});

test('the caller rule refuses every other caller with agent_action_forbidden', () => {
    const cases = [
        ['no snapshot', null, 'no_snapshot'],
        ['a snapshot without routing', {}, 'no_snapshot'],
        ['flag false', callerSnapshot({ flag: false }), 'not_capable'],
        ['flag absent', callerSnapshot({ flag: 'absent' }), 'not_capable'],
        ['flag not a boolean', callerSnapshot({ flag: 'yes' }), 'not_capable'],
        ['flag true from a workspace checkout', callerSnapshot({ hostPath: at('fx', 'caller') }), 'unmanaged_source'],
        ['flag true from a sibling of the repositories directory', callerSnapshot({ hostPath: at('.ploinky', 'repos-x', 'fx', 'caller') }), 'unmanaged_source'],
        ['flag true from a managed link that leaves the repositories directory', callerSnapshot({ hostPath: at('.ploinky', 'repos', 'fx', 'escaping') }), 'unmanaged_source'],
        ['flag true from a missing hostPath', callerSnapshot({ hostPath: at('.ploinky', 'repos', 'fx', 'gone') }), 'unmanaged_source'],
        ['flag true without hostPath', callerSnapshot({ hostPath: '' }), 'unmanaged_source'],
        ['flag true from the repositories directory itself', callerSnapshot({ hostPath: REPOS }), 'unmanaged_source'],
        ['two routes of one principal, one from a workspace checkout', callerSnapshot({
            extraRoutes: { 'caller-two': { repo: 'fx', agent: 'caller', container: 'caller-two-c', hostPath: at('fx', 'caller') } },
            extraManifests: { 'caller-two': { routerAccess: { agentLifecycle: true } } },
            extraAgents: { 'caller-two-c': callerRecord('caller', { alias: 'caller-two', instanceId: 'two-i', enableGeneration: 'two-g' }) },
        }), 'unmanaged_source'],
        ['two managed routes of one principal, one without the flag', callerSnapshot({
            extraRoutes: { 'caller-two': { repo: 'fx', agent: 'caller', container: 'caller-two-c', hostPath: at('.ploinky', 'repos', 'fx', 'caller') } },
            extraAgents: { 'caller-two-c': callerRecord('caller', { alias: 'caller-two', instanceId: 'two-i', enableGeneration: 'two-g' }) },
        }), 'not_capable'],
        ['a disabled route only', (() => { const value = callerSnapshot(); value.routing.routes.caller.disabled = true; return value; })(), 'no_route'],
        ['a capable route without an enabled identity', (() => { const value = callerSnapshot(); delete value.agents['caller-c']; return value; })(), 'not_capable'],
    ];
    for (const [label, snapshot, reason] of cases) {
        assert.deepEqual({ ...decide(snapshot) }, { ok: false, code: 'agent_action_forbidden', status: 403, reason }, label);
        refusedWith('agent_action_forbidden', 403, () => rules.assertDelegatedCaller(snapshot, CALLER, { reposDir: REPOS }));
    }
    assert.equal(decide(callerSnapshot(), 'agent:fx/helper').reason, 'not_capable', 'another enabled agent');
    assert.equal(decide(callerSnapshot(), 'agent:fx/unknown').reason, 'no_route', 'an unknown principal');
    assert.equal(decide(callerSnapshot(), '').reason, 'no_route');
    assert.equal(rules.delegatedCallerDecision(callerSnapshot(), CALLER, {}).reason, 'unmanaged_source', 'no repositories directory');
    assert.equal(decide(callerSnapshot(), CALLER, 'relative/repos').reason, 'unmanaged_source');
});

test('flipping only the caller hostPath between a managed and a workspace checkout flips the decision', () => {
    const managed = callerSnapshot();
    const workspaceCheckout = structuredClone(managed);
    workspaceCheckout.routing.routes.caller.hostPath = at('fx', 'caller');
    assert.equal(decide(managed).ok, true);
    assert.equal(decide(workspaceCheckout).ok, false);
    const back = structuredClone(workspaceCheckout);
    back.routing.routes.caller.hostPath = at('.ploinky', 'repos', 'fx', 'caller');
    assert.equal(decide(back).ok, true);
});

// Profile and descriptor refusals ------------------------------------------------

const descriptorOf = (manifest) => resolveEffectiveRuntimeCapabilities({ container: 'node:20', ...manifest }, { agentId: 'proj/alpha', runtime: 'podman', workspaceRoot: workspace });

test('a host hook declared in the active profile is host_hook_refused', () => {
    for (const field of rules.HOST_HOOK_FIELDS) {
        for (const value of ['echo run', ['echo run'], '']) {
            refusedWith('host_hook_refused', 409, () => rules.assertNoDelegatedHostHooks({ [field]: value }));
            refusedWith('host_hook_refused', 409, () => rules.assertDelegatedProfileAllowed({ profileConfig: { [field]: value }, runtime: 'podman', descriptor: descriptorOf({}) }));
        }
    }
    for (const profile of [undefined, null, {}, { install: 'npm ci', postinstall: 'echo in-container', hosthook_other: 'x' }]) {
        assert.doesNotThrow(() => rules.assertNoDelegatedHostHooks(profile));
    }
});

test('a runtime that is not a container is runtime_unsupported', () => {
    for (const runtime of ['bwrap', 'seatbelt', '', undefined, 'lite-sandbox']) {
        refusedWith('runtime_unsupported', 409, () => rules.assertDelegatedRuntimeAllowed({ runtime, descriptor: descriptorOf({}) }));
    }
    for (const runtime of ['podman', 'docker']) assert.doesNotThrow(() => rules.assertDelegatedRuntimeAllowed({ runtime, descriptor: descriptorOf({}) }));
});

test('runtime privileges, a GPU and an MPS share are runtime_privilege_refused, in or out of a Box', () => {
    const declared = [
        ['nested Podman', { containerSecurity: { nestedPodman: true } }],
        ['privileged', { containerSecurity: { privileged: true } }],
        ['a declared GPU that is not attached', { containerSecurity: { gpu: true } }],
        ['host network', { network: { mode: 'host' } }],
        ['host IPC from llmRuntime', { llmRuntime: { enabled: true, runtimePolicy: { ipc: 'host' } } }],
        ['security options from llmRuntime', { llmRuntime: { enabled: true, runtimePolicy: { securityOpt: ['label=disable'] } } }],
    ];
    for (const [label, manifest] of declared) {
        refusedWith('runtime_privilege_refused', 409, () => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: descriptorOf(manifest) }), label);
    }
    const clean = descriptorOf({});
    for (const field of rules.PRIVILEGED_CAPABILITIES) {
        for (const value of [true, 1]) {
            refusedWith('runtime_privilege_refused', 409, () => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: { ...clean, capabilities: { ...clean.capabilities, [field]: value } } }), field);
        }
    }
    for (const extra of [{ hardwareGpu: { smPercent: 50, vramPercent: 50 } }, { gpuAttach: { attached: true } }, { gpuGrant: { admitted: true } }]) {
        refusedWith('runtime_privilege_refused', 409, () => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: { ...clean, ...extra } }));
    }
    refusedWith('runtime_privilege_refused', 409, () => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: clean, mpsGeneration: 'mps-1' }));
    for (const descriptor of [undefined, null, {}, { capabilities: null }]) {
        refusedWith('runtime_privilege_refused', 409, () => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor }));
    }
    assert.doesNotThrow(() => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: clean }));
    assert.doesNotThrow(() => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: descriptorOf({ volumes: { data: '/data' }, env: { A: '1' } }) }), 'D53 manifest edits are accepted');
});

test('refusals are checked in a fixed order: hooks, runtime, privileges', () => {
    const everything = { profileConfig: { preinstall: 'x' }, runtime: 'bwrap', descriptor: descriptorOf({ containerSecurity: { nestedPodman: true } }) };
    refusedWith('host_hook_refused', 409, () => rules.assertDelegatedProfileAllowed(everything));
    refusedWith('runtime_unsupported', 409, () => rules.assertDelegatedProfileAllowed({ ...everything, profileConfig: {} }));
    refusedWith('runtime_privilege_refused', 409, () => rules.assertDelegatedProfileAllowed({ ...everything, profileConfig: {}, runtime: 'podman' }));
    refusedWith('invalid_working_folder', 400, () => admit('', at('proj', 'alpha'), { callerPrincipal: 'agent:proj/alpha' }));
    refusedWith('agent_lifecycle_self_target', 403, () => admit('proj', at('sibling', 'gamma'), { agentRef: 'proj/alpha', callerPrincipal: 'agent:proj/alpha' }));
});

test('every refusal code has its plan status and the right type', () => {
    assert.deepEqual(Object.fromEntries(Object.entries(rules.DELEGATED_LIFECYCLE_REFUSALS).map(([code, entry]) => [code, entry.status])), {
        invalid_working_folder: 400, agent_action_forbidden: 403, agent_outside_working_folder: 403, agent_lifecycle_self_target: 403,
        host_hook_refused: 409, runtime_privilege_refused: 409, runtime_unsupported: 409, agent_source_changed: 409,
    });
    for (const code of Object.keys(rules.DELEGATED_LIFECYCLE_REFUSALS)) {
        const error = rules.delegatedLifecycleRefusal(code);
        assert.equal(error.code, code);
        assert.equal(error.status, rules.DELEGATED_LIFECYCLE_REFUSALS[code].status);
        assert.equal(error instanceof TargetedLifecycleRefusal, error.status === 409);
        assert.equal(error instanceof rules.DelegatedLifecycleRefusal, error.status !== 409);
    }
    assert.throws(() => rules.delegatedLifecycleRefusal('nope'), TypeError);
});

// Generation: build validation and the targeted-publication row ------------------------

const ploinkyDir = at('.ploinky');
const repoDir = path.join(ploinkyDir, 'repos', 'gx');
const HOST = 'app.example.com';
const genOptions = { workspaceRoot: workspace };
const NAMES = ['alpha', 'beta', 'root'];
const container = (name) => `${name}-container`;
const agentDir = (name) => path.join(repoDir, name);
const manifestFile = (name) => path.join(agentDir(name), 'manifest.json');
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2)); };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const genRecord = (name, extra = {}) => ({ type: 'agent', repoName: 'gx', agentName: name, instanceId: `${name}-instance`, enableGeneration: `${name}-generation`,
    profile: 'default', auth: { mode: 'none' }, containerId: Buffer.from(name.padEnd(32, '.')).toString('hex').slice(0, 64), runtime: 'podman', ...extra });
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
    edge.applyEdgeRoutingGeneration({ ...genOptions, reason: 'delegated-lifecycle-fixture', publicationState: 'error' });
}
const active = () => edge.loadActiveEdgeRoutingGeneration(genOptions);
const editManifest = (name, change) => { const value = readJson(manifestFile(name)); change(value); writeJson(manifestFile(name), value); };
const capture = () => edge.captureTargetedPublication({ ...genOptions, containerName: container('alpha'), agentPath: agentDir('alpha'), manifest: readJson(manifestFile('alpha')) });
const locked = (run) => withNetworkLifecycleLock((networkLifecycleCapability) => run(networkLifecycleCapability));

async function refusedPublication(message) {
    await assert.rejects(async () => capture(), (error) => {
        assert.equal(error.code, 'edge_targeted_publication_refused', error.stack);
        assert.equal(error.status, 409);
        assert.match(error.message, message);
        return true;
    });
}

test('a non-boolean routerAccess.agentLifecycle fails the generation build; booleans build', () => {
    for (const value of ['yes', 1, {}, ['x']]) {
        assert.throws(() => seed((all) => { all.alpha.routerAccess.agentLifecycle = value; }), /routerAccess\.agentLifecycle must be a boolean/, JSON.stringify(value));
    }
    for (const value of [true, false]) {
        seed((all) => { all.alpha.routerAccess.agentLifecycle = value; });
        assert.deepEqual(edge.agentLifecycleConsumersOf(active().generation).map((entry) => entry.routeKey), value ? ['alpha'] : []);
    }
});

test('the verified generation drives the caller rule', () => {
    seed((all) => { all.alpha.routerAccess.agentLifecycle = true; });
    const snapshot = active().generation;
    assert.equal(rules.delegatedCallerDecision(snapshot, 'agent:gx/alpha', { reposDir: path.join(ploinkyDir, 'repos') }).ok, true);
    assert.equal(rules.delegatedCallerDecision(snapshot, 'agent:gx/beta', { reposDir: path.join(ploinkyDir, 'repos') }).reason, 'not_capable');
    assert.equal(rules.delegatedCallerDecision(snapshot, 'agent:gx/alpha', { reposDir: at('proj') }).reason, 'unmanaged_source');
});

test('a targeted publication that gains agentLifecycle on its own route is refused; the same manifest without it publishes', async () => {
    seed();
    editManifest('alpha', (value) => { value.routerAccess.httpRoutes.push({ path: '/fresh/*', access: 'authenticated' }); value.routerAccess.agentExec = true; value.routerAccess.agentLifecycle = true; });
    await refusedPublication(/agent lifecycle access/);

    seed();
    editManifest('alpha', (value) => { value.routerAccess.httpRoutes.push({ path: '/fresh/*', access: 'authenticated' }); value.routerAccess.agentExec = true; });
    assert.deepEqual(capture().routeKeys, ['alpha'], 'the negative control publishes');

    seed();
    editManifest('alpha', (value) => { value.routerAccess.agentLifecycle = false; });
    assert.deepEqual(capture().routeKeys, ['alpha'], 'an explicit false grants nothing');

    seed((all) => { all.alpha.routerAccess.agentLifecycle = true; });
    editManifest('alpha', (value) => { delete value.routerAccess.agentLifecycle; });
    await refusedPublication(/agent lifecycle access/);
});

test('a target that already holds agentLifecycle is still restarted and reinstalled alone', async () => {
    seed((all) => { all.alpha.routerAccess.agentLifecycle = true; });
    editManifest('alpha', (value) => { value.routerAccess.httpRoutes.push({ path: '/fresh/*', access: 'authenticated' }); });
    const publication = capture();
    assert.deepEqual(publication.routeKeys, ['alpha']);

    // Restart: drain, then reopen under a rotated identity.
    const transition = await locked((networkLifecycleCapability) => prepareTargetedAgentRestart({
        containerName: container('alpha'), routeKey: 'alpha', repoName: 'gx', shortAgentName: 'alpha', record: active().generation.agents[container('alpha')],
        networkLifecycleCapability, agentPath: agentDir('alpha'), targetedPublication: publication,
    }, { mergeRouting() { throw new Error('no workspace-wide fallback'); } }));
    await locked((networkLifecycleCapability) => commitTargetedAgentRestart({
        transition, agentPath: agentDir('alpha'), networkLifecycleCapability,
        result: { containerName: container('alpha'), hostPort: 42001, registryRecord: { ...genRecord('alpha'), containerId: 'd'.repeat(64) } },
    }, { retireEntriesAfterApply: async () => {}, sleep: async () => {} }));
    const restarted = active().generation;
    assert.equal(restarted.routing.routes.alpha.hostPort, 42001, 'the route reopened on the successor');
    assert.deepEqual(edge.agentLifecycleConsumersOf(restarted).map((entry) => entry.routeKey), ['alpha']);

    // Reinstall: stage beside the predecessor, then switch.
    const reinstall = capture();
    const rotated = await locked((networkLifecycleCapability) => coordinateReplacementRuntimeIdentity({
        containerName: container('alpha'), existingRecord: active().generation.agents[container('alpha')], reason: 'reinstall command',
        networkLifecycleCapability, stageAlongsidePredecessor: true, portMappings: [], targetedPublication: reinstall,
    }));
    // The staged candidate was checked under its own, rotated identity.
    assert.notEqual(rotated.preparedRegistryRecord.instanceId, 'alpha-instance', 'the identity rotated');
    await locked((networkLifecycleCapability) => activatePreparedRuntimeAfterReadiness({
        result: {
            containerName: rotated.candidateContainerName, hostPort: 42002, requiresEdgeActivation: true, preparationLease: rotated.preparationLease,
            registryRecord: { ...rotated.preparedRegistryRecord, containerId: 'e'.repeat(64) },
            ...(rotated.candidateContainerName === container('alpha') ? {} : { replacementPredecessor: { containerName: container('alpha'), containerId: 'f'.repeat(64) } }),
        },
        routeKey: 'alpha', repoName: 'gx', shortAgentName: 'alpha', agentPath: agentDir('alpha'), networkLifecycleCapability,
    }, { retirePredecessor() {}, retireEntriesAfterApply: async () => {} }));
    assert.deepEqual(edge.agentLifecycleConsumersOf(active().generation).map((entry) => entry.routeKey), ['alpha']);
});
