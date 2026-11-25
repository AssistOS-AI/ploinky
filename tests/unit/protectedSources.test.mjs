import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// M0c (D32 overlay): AC0c-1 aliasing, AC0c-2 host hooks and SSO. A protected
// principal that resolves into a `robotEditable` registry entry never has its
// host hooks run, its provider `providesConfig.command` run, or its SSO module
// loaded. The decision is by registry identity (dev:ino), so symlinks, `..`
// spellings, case variants and gitfiles that lead into the checkout are caught.
// Controls: the same hook, command or provider from an unregistered source or
// from a `robotEditable:false` entry runs exactly as before. Every refusal case
// is driven through an entry point that exists before M0c, so it fails there
// by observing the hook, command or module run.

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-sources-')));
const ws = path.join(base, 'ws');
const markers = path.join(base, 'markers');
fs.mkdirSync(path.join(ws, '.ploinky', 'data'), { recursive: true });
fs.mkdirSync(path.join(ws, '.ploinky', 'repos'), { recursive: true });
fs.mkdirSync(markers);
process.env.PLOINKY_WORKSPACE_ROOT = ws;
process.env.PLOINKY_MASTER_KEY = '8'.repeat(64);
const originalCwd = process.cwd();
process.chdir(ws);

const lifecycle = await import('../../cli/utils/runtime/lifecycleHooks.js');
const providers = await import('../../cli/sandbox/startupConfigProviders.js');
const { createGenericAuthBridge } = await import('../../cli/server/auth/genericAuthBridge.js');
const { findAgent } = await import('../../cli/utils/utils.js');
const { resolveAgentRepositoryPath } = await import('../../cli/utils/agentRepositorySource.mjs');
const { prepareLinkedRepositories } = await import('../../cli/utils/linkInstall.mjs');

const registryFile = path.join(ws, '.ploinky/data/editable-repos.json');
const agentsFile = path.join(ws, '.ploinky/agents.json');
const NAMED = 'editable-source-host-hook-refused';
const SSO_NAMED = 'editable-source-sso-provider-refused';

test.after(() => {
    process.chdir(originalCwd);
    fs.rmSync(base, { recursive: true, force: true });
});

function setRegistry(entries) {
    fs.writeFileSync(registryFile, JSON.stringify({ version: 1, entries: entries.map(([name, robotEditable, location = name]) => ({
        name, path: location, origin: `https://github.com/example/${name}.git`, branch: 'main',
        management: 'controller', robotEditable, state: 'active' })) }));
}

const clearRegistry = () => fs.rmSync(registryFile, { force: true });

let counter = 0;
const unique = prefix => `${prefix}${counter++}`;
const marker = id => path.join(markers, id);
const ran = id => fs.existsSync(marker(id));

// A workspace-root checkout (`.git` directory) or a managed repository.
function checkout(directory) {
    fs.mkdirSync(path.join(directory, '.git'), { recursive: true });
    return directory;
}

// `<repo>/<agent>/` with a manifest whose default profile names the three host
// hooks and one script per hook; each script appends the hook name to the marker.
function writeAgent(repoDir, agentName, id) {
    const agentDir = path.join(repoDir, agentName);
    fs.mkdirSync(path.join(agentDir, 'scripts'), { recursive: true });
    for (const hook of ['pre', 'after', 'post']) {
        const script = path.join(agentDir, 'scripts', `${hook}.sh`);
        fs.writeFileSync(script, `#!/bin/sh\necho ${hook} >> "${marker(id)}"\n`, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(agentDir, 'manifest.json'), JSON.stringify({ profiles: { default: {
        preinstall: 'scripts/pre.sh', hosthook_aftercreation: 'scripts/after.sh', hosthook_postinstall: 'scripts/post.sh',
    } } }));
    return agentDir;
}

const managedRepo = name => checkout(path.join(ws, '.ploinky', 'repos', name));
const workspaceRepo = name => checkout(path.join(ws, name));

function refused(result, code = NAMED) {
    assert.equal(result.success, false);
    assert.equal(result.code, code);
    assert.match(result.errors.join('\n'), new RegExp(code));
}

test('AC0c-2: preinstall of a robotEditable entry is refused before it runs; unregistered and robotEditable:false sources run it', () => {
    const cases = [
        { kind: 'robotEditable', editable: true, registered: true, repoName: unique('hk-edit') },
        { kind: 'robotEditable:false', editable: false, registered: true, repoName: unique('hk-ctl') },
        { kind: 'unregistered', editable: false, registered: false, repoName: unique('hk-plain') },
    ];
    setRegistry(cases.filter(item => item.registered).map(item => [item.repoName, item.editable]));
    for (const item of cases) {
        const id = unique('pre');
        const agentName = unique('agent');
        const repoDir = workspaceRepo(item.repoName);
        const agentDir = writeAgent(repoDir, agentName, id);
        const result = lifecycle.runPreContainerLifecycle(agentName, item.repoName, agentDir, 'default');
        if (item.editable) {
            refused(result);
            assert.equal(ran(id), false, `${item.kind}: the hook must not have run`);
        } else {
            assert.equal(result.success, true, `${item.kind}: ${result.errors}`);
            assert.equal(fs.readFileSync(marker(id), 'utf8'), 'pre\n', `${item.kind}: the hook runs as before`);
        }
    }
});

test('AC0c-2: a managed .ploinky/repos source runs its hooks with a registry present', () => {
    const other = unique('hk-other');
    setRegistry([[other, true]]);
    workspaceRepo(other);
    const id = unique('managed');
    const agentName = unique('agent');
    const repoName = unique('hk-managed');
    const agentDir = writeAgent(managedRepo(repoName), agentName, id);
    const result = lifecycle.runPreContainerLifecycle(agentName, repoName, agentDir, 'default');
    assert.equal(result.success, true, `${result.errors}`);
    assert.equal(fs.readFileSync(marker(id), 'utf8'), 'pre\n');
});

test('AC0c-2: pre-container lifecycle refuses an editable agent that declares only later host hooks, before the container exists', () => {
    const repoName = unique('hk-late');
    setRegistry([[repoName, true]]);
    const id = unique('late');
    const agentName = unique('agent');
    const agentDir = writeAgent(workspaceRepo(repoName), agentName, id);
    fs.writeFileSync(path.join(agentDir, 'manifest.json'), JSON.stringify({ profiles: { default: {
        hosthook_postinstall: 'scripts/post.sh' } } }));
    refused(lifecycle.runPreContainerLifecycle(agentName, repoName, agentDir, 'default'));
    assert.equal(ran(id), false);
});

test('AC0c-2: hosthook_aftercreation and hosthook_postinstall of a robotEditable entry are refused (profile lifecycle and post-start)', () => {
    const repoName = unique('hk-edit');
    setRegistry([[repoName, true]]);
    const id = unique('post');
    const agentName = unique('agent');
    const agentDir = writeAgent(workspaceRepo(repoName), agentName, id);
    refused(lifecycle.runProfileLifecycle(agentName, 'default', { repoName, agentPath: agentDir }));
    refused(lifecycle.runPostStartLifecycle('container-x', agentName, 'default', { repoName, agentPath: agentDir }));
    assert.equal(ran(id), false, 'no host hook may have run');
});

test('AC0c-2: hosthook_aftercreation and hosthook_postinstall of unregistered and robotEditable:false sources still run', () => {
    for (const [kind, registered] of [['unregistered', false], ['robotEditable:false', true]]) {
        const repoName = unique('hk-ok');
        if (registered) setRegistry([[repoName, false]]); else clearRegistry();
        const repoDir = workspaceRepo(repoName);
        const id = unique('postok');
        const agentName = unique('agent');
        const agentDir = writeAgent(repoDir, agentName, id);
        const result = lifecycle.runProfileLifecycle(agentName, 'default', { repoName, agentPath: agentDir });
        assert.equal(result.success, true, `${kind}: ${result.errors}`);
        assert.equal(fs.readFileSync(marker(id), 'utf8'), 'after\npost\n', `${kind}: both host hooks run as before`);
        const postId = unique('poststart');
        const postAgent = unique('agent');
        const postDir = writeAgent(repoDir, postAgent, postId);
        const second = lifecycle.runPostStartLifecycle('container-x', postAgent, 'default', { repoName, agentPath: postDir });
        assert.equal(second.success, true, `${kind}: ${second.errors}`);
        assert.equal(fs.readFileSync(marker(postId), 'utf8'), 'post\n');
    }
});

// The agent directory a hook is run for may reach the entry by an alias even
// though the manifest comes from an ordinary repository.
function aliasCases() {
    const target = unique('al-edit');
    const targetDir = workspaceRepo(target);
    const cases = [];
    const through = (name, makeAgentPath) => {
        const id = unique(`alias-${name}-`);
        const agentName = unique('agent');
        const host = unique('al-host');
        const hostDir = managedRepo(host);
        writeAgent(hostDir, agentName, id);
        const editableAgent = writeAgent(targetDir, agentName, id);
        cases.push({ name, id, agentName, host, agentPath: makeAgentPath(editableAgent, id) });
    };
    through('symlink', agent => {
        const link = path.join(ws, '.ploinky', 'repos', unique('al-link'));
        fs.symlinkSync(targetDir, link);
        return path.join(link, path.basename(agent));
    });
    through('dotted through a symlink', agent => {
        const deep = path.join(ws, unique('al-deep'));
        fs.mkdirSync(path.join(deep, 'inner'), { recursive: true });
        fs.symlinkSync(targetDir, path.join(deep, 'to-edit'));
        const sym = path.join(ws, unique('al-sym'));
        fs.symlinkSync(path.join(deep, 'inner'), sym);
        // Lexically `ws/al-symN/../to-edit`, physically `deep/to-edit` -> the checkout.
        return `${sym}${path.sep}..${path.sep}to-edit${path.sep}${path.basename(agent)}`;
    });
    through('gitfile', (agent, id) => {
        const gf = managedRepo(unique('al-gf'));
        fs.rmSync(path.join(gf, '.git'), { recursive: true });
        fs.writeFileSync(path.join(gf, '.git'), `gitdir: ${path.join(targetDir, '.git')}\n`);
        return writeAgent(gf, path.basename(agent), id);
    });
    return { target, cases };
}

test('AC0c-1: symlink, dotted and gitfile aliases of a robotEditable entry are refused for host hooks', () => {
    const { target, cases } = aliasCases();
    setRegistry([[target, true]]);
    for (const item of cases) {
        const result = lifecycle.runPreContainerLifecycle(item.agentName, item.host, item.agentPath, 'default');
        refused(result);
        assert.equal(ran(item.id), false, `${item.name}: the hook must not have run`);
    }
});

test('AC0c-1: the same aliases are not refused while the target is robotEditable:false or unregistered', () => {
    const { target, cases } = aliasCases();
    for (const registry of [() => setRegistry([[target, false]]), clearRegistry]) {
        registry();
        // The dotted spelling is collapsed by the hook runner's own path.join before the
        // script is found, so as a control it never reaches a script; it is refused above.
        for (const item of cases.filter(entry => entry.name !== 'dotted through a symlink')) {
            const result = lifecycle.runPreContainerLifecycle(item.agentName, item.host, item.agentPath, 'default');
            assert.equal(result.success, true, `${item.name}: ${result.errors}`);
            assert.ok(ran(item.id), `${item.name}: the hook runs`);
            fs.rmSync(marker(item.id));
            lifecycle.resetPreinstallRunInProcess();
        }
    }
});

test('AC0c-1: a case variant of a robotEditable entry is refused on a case-insensitive volume', t => {
    const target = unique('ci-edit');
    const targetDir = workspaceRepo(target);
    const variant = path.join(ws, target.toUpperCase());
    if (!fs.existsSync(variant)) {
        t.skip('the volume is case-sensitive; a case variant names a different directory');
        return;
    }
    setRegistry([[target, true]]);
    const id = unique('ci');
    const agentName = unique('agent');
    const host = unique('ci-host');
    writeAgent(managedRepo(host), agentName, id);
    const agentDir = writeAgent(targetDir, agentName, id);
    const result = lifecycle.runPreContainerLifecycle(agentName, host, path.join(variant, path.basename(agentDir)), 'default');
    refused(result);
    assert.equal(ran(id), false);
});

test('an unreadable registry fails closed for the hook guard', () => {
    fs.writeFileSync(registryFile, '{ not json');
    try {
        assert.throws(() => lifecycle.assertHostHooksAllowed({
            agentName: 'a', repoName: 'r', agentPath: ws, profileConfig: { preinstall: 'scripts/pre.sh' },
        }), /invalid_editable_registry/);
    } finally { clearRegistry(); }
});

function providerDescriptor(repoName, agentDir) {
    return {
        repoName, shortAgentName: 'cfg', agentPath: agentDir, profileName: 'default',
        manifest: { providesConfig: { command: `provider-${repoName}`, outputs: [{ name: 'PROTECTED_SOURCES_OUT', sensitive: false }] } },
        profileConfig: null,
    };
}

test('AC0c-2: a startup config provider command from a robotEditable entry is refused before any provider runs', async () => {
    const editable = unique('cfg-edit');
    const other = unique('cfg-plain');
    setRegistry([[editable, true]]);
    const calls = [];
    const runProviderCommand = ({ command }) => { calls.push(command); return { version: 1, values: [] }; };
    const editableDir = workspaceRepo(editable);
    const plainDir = workspaceRepo(other);
    await assert.rejects(
        providers.applyStartupConfigProviders({
            providers: [providerDescriptor(other, plainDir), providerDescriptor(editable, editableDir)],
            workspaceRoot: ws, runProviderCommand,
        }),
        error => error.code === NAMED && new RegExp(NAMED).test(error.message),
    );
    assert.deepEqual(calls, [], 'not even the ordinary provider ran: the pass stops before any command');
});

test('AC0c-2: startup config provider commands from unregistered and robotEditable:false sources run as before', async () => {
    const controller = unique('cfg-ctl');
    const plain = unique('cfg-plain');
    setRegistry([[controller, false]]);
    const calls = [];
    const runProviderCommand = ({ command }) => { calls.push(command); return { version: 1, values: [] }; };
    const result = await providers.applyStartupConfigProviders({
        providers: [providerDescriptor(controller, workspaceRepo(controller)), providerDescriptor(plain, workspaceRepo(plain))],
        workspaceRoot: ws, runProviderCommand,
    });
    assert.deepEqual(calls, [`provider-${controller}`, `provider-${plain}`]);
    assert.equal(result.providers.length, 2);
});

// `startWorkspace` runs the static agent's preinstall through `runStaticAgentPreinstall`
// (its smallest callable unit; the call sits inside startWorkspace's own try block).
test('AC0c-2: the provider guard reads the registry of the workspaceRoot it is given, not the process default', async () => {
    const other = path.join(base, 'other-ws');
    fs.mkdirSync(path.join(other, '.ploinky/data'), { recursive: true });
    const editableDir = checkout(path.join(other, 'edit'));
    clearRegistry();
    const registry = path.join(other, '.ploinky/data/editable-repos.json');
    const calls = [];
    const runProviderCommand = ({ command }) => { calls.push(command); return { version: 1, values: [] }; };
    const descriptor = providerDescriptor('edit', editableDir);
    // No registry in either root: the command runs.
    await providers.applyStartupConfigProviders({ providers: [descriptor], workspaceRoot: other, runProviderCommand });
    assert.deepEqual(calls, ['provider-edit']);
    fs.writeFileSync(registry, JSON.stringify({ version: 1, entries: [{ name: 'edit', path: 'edit',
        origin: 'https://github.com/example/edit.git', branch: 'main', management: 'controller', robotEditable: true, state: 'active' }] }));
    await assert.rejects(
        providers.applyStartupConfigProviders({ providers: [descriptor], workspaceRoot: other, runProviderCommand }),
        error => error.code === NAMED);
    assert.deepEqual(calls, ['provider-edit'], 'the editable provider command did not run a second time');
});

test('the static agent preinstall of a robotEditable entry is refused before it runs; other sources run it', async () => {
    const { runStaticAgentPreinstall } = await import('../../cli/commands/workspaceUtil.js');
    const cases = [
        { kind: 'robotEditable', registered: true, editable: true, repoName: unique('st-edit') },
        { kind: 'robotEditable:false', registered: true, editable: false, repoName: unique('st-ctl') },
        { kind: 'unregistered', registered: false, editable: false, repoName: unique('st-plain') },
    ];
    setRegistry(cases.filter(item => item.registered).map(item => [item.repoName, item.editable]));
    for (const item of cases) {
        const id = unique('static');
        const agentName = unique('agent');
        writeAgent(workspaceRepo(item.repoName), agentName, id);
        if (item.editable) {
            assert.throws(() => runStaticAgentPreinstall(`${item.repoName}/${agentName}`), error => new RegExp(NAMED).test(error.message), item.kind);
            assert.equal(ran(id), false, 'the static preinstall hook must not have run');
        } else {
            runStaticAgentPreinstall(`${item.repoName}/${agentName}`);
            assert.equal(fs.readFileSync(marker(id), 'utf8'), 'pre\n', `${item.kind}: the hook runs as before`);
        }
    }
});

// SSO. The provider module records that it was evaluated by appending to a
// marker file at its top level, so "no provider code loaded" is observable.
function writeProvider(repoDir, id) {
    const agentDir = path.join(repoDir, 'provider');
    fs.mkdirSync(path.join(agentDir, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'manifest.json'), JSON.stringify({ ssoProvider: true }));
    fs.writeFileSync(path.join(agentDir, 'runtime', 'index.mjs'), `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(marker(id))}, 'loaded\\n');
export function resolveProviderConfig() { return { issuerBaseUrl: 'https://fake.test', clientId: 'c' }; }
export function createProvider() {
    return { async sso_begin_login() { return { authorizationUrl: 'https://fake.test/auth', providerState: 'S', expiresAt: Date.now() + 60000 }; } };
}
`);
    return agentDir;
}

// Replaced by rename so a cached validated read can never see the old file.
function enableSso(repoName) {
    const temporary = `${agentsFile}.${counter++}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ _config: { sso: { enabled: true, providerAgent: `${repoName}/provider` } } }));
    fs.renameSync(temporary, agentsFile);
}

async function beginLogin() {
    return createGenericAuthBridge().beginLogin({ baseUrl: 'http://127.0.0.1:8080' });
}

test('AC0c-2: an SSO provider in a robotEditable entry is refused with a named code and its module is never loaded', async () => {
    const repoName = unique('sso-edit');
    setRegistry([[repoName, true]]);
    const id = unique('sso');
    writeProvider(workspaceRepo(repoName), id);
    enableSso(repoName);
    await assert.rejects(beginLogin(), error => error.code === SSO_NAMED);
    assert.equal(ran(id), false, 'no provider code was loaded');
});

test('AC0c-2: an SSO provider reached by symlink or gitfile is refused; a module file linked into an editable entry is refused', async () => {
    const target = unique('sso-target');
    const targetDir = workspaceRepo(target);
    setRegistry([[target, true]]);
    const id = unique('sso-alias');
    writeProvider(targetDir, id);
    const cases = {
        symlink: () => { const link = path.join(ws, '.ploinky/repos', unique('sso-link')); fs.symlinkSync(targetDir, link); return path.basename(link); },
        gitfile: () => {
            const name = unique('sso-gf');
            const dir = managedRepo(name);
            fs.rmSync(path.join(dir, '.git'), { recursive: true });
            fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(targetDir, '.git')}\n`);
            writeProvider(dir, unique('unused'));
            return name;
        },
        'module file only': () => {
            const name = unique('sso-file');
            const dir = path.join(ws, '.ploinky/repos', name, 'provider');
            fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ssoProvider: true }));
            fs.symlinkSync(path.join(targetDir, 'provider/runtime/index.mjs'), path.join(dir, 'runtime/index.mjs'));
            checkout(path.join(ws, '.ploinky/repos', name));
            return name;
        },
    };
    for (const [kind, make] of Object.entries(cases)) {
        enableSso(make());
        await assert.rejects(beginLogin(), error => error.code === SSO_NAMED, kind);
    }
    assert.equal(ran(id), false, 'the editable module was never imported');
});

test('AC0c-2: a cached SSO module is not reused once its source is a robotEditable entry', async () => {
    const repoName = unique('sso-cache');
    clearRegistry();
    const id = unique('sso-cached');
    writeProvider(workspaceRepo(repoName), id);
    enableSso(repoName);
    const bridge = createGenericAuthBridge();
    await bridge.beginLogin({ baseUrl: 'http://127.0.0.1:8080' });
    assert.equal(fs.readFileSync(marker(id), 'utf8'), 'loaded\n', 'control: the provider loads while unregistered');
    setRegistry([[repoName, true]]);
    await assert.rejects(bridge.beginLogin({ baseUrl: 'http://127.0.0.1:8080' }), error => error.code === SSO_NAMED);
});

test('AC0c-2: SSO providers from unregistered and robotEditable:false sources load as before', async () => {
    for (const [kind, registered] of [['unregistered', false], ['robotEditable:false', true]]) {
        const repoName = unique('sso-ok');
        if (registered) setRegistry([[repoName, false]]); else clearRegistry();
        const id = unique('sso-ok-id');
        writeProvider(workspaceRepo(repoName), id);
        enableSso(repoName);
        const result = await beginLogin();
        assert.ok(result.redirectUrl, kind);
        assert.equal(fs.readFileSync(marker(id), 'utf8'), 'loaded\n', kind);
    }
});

// r2 AC0c-1, literally: a registered repo whose live origin is rewritten to the
// static repo's URL never resolves as the static repo, an SSO provider or a
// link-install source, because the registry (not the live `.git/config`) names
// its identity. This part is enforced by the M0a resolution changes already in
// the base; the test pins it for the M0c principals.
test('AC0c-1: a registered repo with a rewritten live origin never resolves as the static repo, an SSO provider or a link-install source', async () => {
    const STATIC_URL = 'https://github.com/example/rw-static.git';
    const edit = unique('rw-edit');
    const editDir = workspaceRepo(edit);
    fs.writeFileSync(path.join(editDir, '.git', 'config'), `[remote "origin"]\n\turl = ${STATIC_URL}\n`);
    fs.mkdirSync(path.join(editDir, 'agent'), { recursive: true });
    fs.writeFileSync(path.join(editDir, 'agent', 'manifest.json'), JSON.stringify({ 'link-install': [STATIC_URL] }));
    setRegistry([[edit, true]]);
    const staticName = 'rw-static';
    const managed = managedRepo(staticName);
    const id = unique('rw-sso');
    writeProvider(managed, id);
    fs.mkdirSync(path.join(managed, 'agent'));
    fs.writeFileSync(path.join(managed, 'agent', 'manifest.json'), JSON.stringify({ 'link-install': [STATIC_URL] }));
    fs.writeFileSync(path.join(ws, '.ploinky/repo_sources.json'), JSON.stringify({ [staticName]: { url: STATIC_URL } }));
    try {
        // The static repository: the managed copy, never the rewritten checkout.
        assert.equal(resolveAgentRepositoryPath(staticName), managed);
        assert.equal(findAgent(`${staticName}/agent`).manifestPath, path.join(managed, 'agent', 'manifest.json'));
        // The SSO provider: loaded from the managed copy.
        enableSso(staticName);
        const bridge = createGenericAuthBridge();
        await bridge.beginLogin({ baseUrl: 'http://127.0.0.1:8080' });
        assert.equal(fs.readFileSync(marker(id), 'utf8'), 'loaded\n');
        // The link-install source: the rewritten checkout is not adopted.
        assert.throws(() => prepareLinkedRepositories({ 'link-install': [STATIC_URL] }, {
            workspaceRoot: ws, create: false, execFile() { throw new Error('no Git here'); } }), /missing from the workspace/);
        const { verifyProtectedSources } = await import('../../cli/utils/editableRepos/verifyProtected.mjs');
        const rows = verifyProtectedSources({
            staticAgent: { ref: `${staticName}/agent`, repoDir: managed, manifest: { 'link-install': [STATIC_URL] } },
            ssoProvider: null, managedRepos: [], agentLibDir: null, ploinkyDir: path.join(base, 'ploinky-copy'),
        }, { workspaceRoot: ws });
        const link = rows.find(row => row.kind === 'link-install');
        assert.deepEqual([link.resolvedPath, link.management, link.robotEditable, link.editableOverlap],
            [path.join(ws, 'rw-static'), null, false, false], 'the link-install row does not resolve into the rewritten entry');
        assert.equal(rows.find(row => row.kind === 'static-agent').editableOverlap, false);
    } finally { fs.rmSync(path.join(ws, '.ploinky/repo_sources.json'), { force: true }); }
});
