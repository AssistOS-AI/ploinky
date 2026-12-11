import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Point-of-use enforcement of a delegated Restart or Reinstall (an agent acting
// for a working folder): the worker re-checks under the lease, the restart and
// reinstall check again on the plan they launch, the launch mounts only the
// admitted directories and checks them again after create and before start, no
// host hook runs, and mcp-config.json is copied once without following a link.
// The same fixtures without the option behave exactly as before.
//
// Two parts. In-process tests use the existing seams (rules, hooks, the copy,
// the reconcile transaction, the worker request and its launcher). Scenario
// tests run the real ensureAgentService, restartEnabledAgent, reinstallAgent and
// worker request in a child process of this file against a test-owned fake
// container engine on PATH (the dependency-store fake); no real engine is used.

const SELF = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------------------
// Child-process driver (this file, run with DELEGATED_LAUNCH_DRIVER=<config>).

if (process.env.DELEGATED_LAUNCH_DRIVER) {
    const config = JSON.parse(fs.readFileSync(process.env.DELEGATED_LAUNCH_DRIVER, 'utf8'));
    const root = process.env.PLOINKY_WORKSPACE_ROOT;
    const results = [];
    let preparedLease = null;
    const agentsFile = path.join(root, '.ploinky', 'agents.json');
    const option = (step) => (step.delegated ? config.delegatedLifecycle : undefined);
    const summary = (value) => value && ({ containerName: value.containerName, containerId: value.containerId || null });
    async function runStep(step) {
        const agentPath = config.agentPath;
        if (step.action === 'init-edge') {
            const { initializeFreshEdgeRoutingSources } = await import('../../cli/sandbox/edgeGeneration.js');
            initializeFreshEdgeRoutingSources({ workspaceRoot: root });
            return {};
        }
        if (step.action === 'register') {
            const agents = fs.existsSync(agentsFile) ? JSON.parse(fs.readFileSync(agentsFile, 'utf8') || '{}') : {};
            agents[config.containerName] = step.record;
            fs.writeFileSync(agentsFile, JSON.stringify(agents, null, 2));
            const routingFile = path.join(root, '.ploinky', 'routing.json');
            const routing = fs.existsSync(routingFile) ? JSON.parse(fs.readFileSync(routingFile, 'utf8') || '{}') : {};
            routing.routes = { ...(routing.routes || {}), [step.record.agentName]: { container: config.containerName, hostPath: agentPath, repo: step.record.repoName, agent: step.record.agentName } };
            if (step.port) routing.port = step.port;
            fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2));
            return {};
        }
        if (step.action === 'prepare-lease') {
            const edge = await import('../../cli/sandbox/edgeGeneration.js');
            preparedLease = edge.withEdgeGenerationApplyLock((applyLockCapability) => {
                edge.inactivateEdgeRoutingGeneration('delegated-launch-test:stage', { applyLockCapability });
                return edge.prepareEdgeRoutingGeneration({ reason: 'delegated-launch-test', applyLockCapability }).preparationLease;
            });
            return {};
        }
        if (step.action === 'enable-sandbox') {
            const { setHostSandboxDisabled } = await import('../../cli/utils/runtime/sandboxRuntime.js');
            setHostSandboxDisabled(false);
            return {};
        }
        if (step.action === 'launch') {
            // The workspace start path: a prepared generation, then readiness-free activation.
            const { ensureAgentService } = await import('../../cli/sandbox/docker/agentServiceManager.js');
            const { withWorkspaceMutationLease } = await import('../../cli/utils/runtime/maintenanceLocks.js');
            const manifest = JSON.parse(fs.readFileSync(path.join(agentPath, 'manifest.json'), 'utf8'));
            return summary(await withWorkspaceMutationLease({ operation: 'workspace-start' }, async () => {
                const record = JSON.parse(fs.readFileSync(agentsFile, 'utf8'))[config.containerName];
                const delegatedLifecycle = option(step);
                if (step.hookAfterAdmission) {
                    // A robot write that lands right after startAgentContainer compared the manifest bytes:
                    // only the pre-container lifecycle's own read of the profile can see the new hook.
                    const manifestFile = path.join(agentPath, 'manifest.json');
                    const original = fs.readFileSync;
                    let planted = false;
                    fs.readFileSync = function patchedReadFileSync(file, ...rest) {
                        const value = original.call(this, file, ...rest);
                        if (!planted && rest.length === 0 && String(file) === manifestFile && new Error().stack.includes('startAgentContainer')) {
                            planted = true;
                            const changed = JSON.parse(value.toString('utf8'));
                            changed.profiles = { ...(changed.profiles || {}), default: { ...(changed.profiles?.default || {}), [step.hookAfterAdmission]: step.hookValue } };
                            fs.writeFileSync(manifestFile, JSON.stringify(changed, null, 2));
                        }
                        return value;
                    };
                }
                const result = await ensureAgentService(config.agentName, manifest, agentPath, {
                    containerName: config.containerName, routerEndpoint: null,
                    instanceId: record.instanceId, enableGeneration: record.enableGeneration,
                    preservePreparedRegistryRecord: true, preparationLease: preparedLease,
                    // Both real callers (restart and reinstall) force the replacement.
                    ...(delegatedLifecycle ? { delegatedLifecycle, ...(step.noForce ? {} : { forceRecreate: true, forceRecreateReason: 'delegated test' }) } : {}),
                });
                if (result?.requiresEdgeActivation) {
                    const { activatePreparedRuntimeAfterReadiness } = await import('../../cli/commands/workspaceUtil.js');
                    await activatePreparedRuntimeAfterReadiness({ result, routeKey: config.agentName, repoName: config.repoName, shortAgentName: config.agentName, agentPath });
                } else if (preparedLease) {
                    const { mergeRoutingConfig } = await import('../../cli/server/routingFile.js');
                    await mergeRoutingConfig((current) => current, { reason: 'delegated-launch-test-ready', preparationLease: preparedLease });
                }
                preparedLease = null;
                return result;
            }));
        }
        if (step.action === 'restart') {
            const { restartEnabledAgent } = await import('../../cli/commands/agentRestart.js');
            const delegatedLifecycle = option(step);
            await restartEnabledAgent(`${config.repoName}/${config.agentName}`, { targetedOnly: true, ...(delegatedLifecycle ? { delegatedLifecycle } : {}) });
            return {};
        }
        if (step.action === 'reinstall') {
            const { reinstallAgent } = await import('../../cli/commands/workspaceUtil.js');
            const delegatedLifecycle = option(step);
            await reinstallAgent(`${config.repoName}/${config.agentName}`, { routerRunning: true, targetedOnly: true, ...(delegatedLifecycle ? { delegatedLifecycle } : {}) });
            return {};
        }
        if (step.action === 'worker') {
            const { runMarketplaceLifecycleRequest } = await import('../../cli/server/marketplaceEnableWorkerThread.js');
            const { withHeldOrAcquiredWorkspaceMutationLease } = await import('../../cli/utils/runtime/maintenanceLocks.js');
            const delegatedLifecycle = option(step);
            return withHeldOrAcquiredWorkspaceMutationLease({ operation: `marketplace-${step.kind}:${crypto.randomUUID()}` },
                () => runMarketplaceLifecycleRequest({ action: step.kind, agentRef: `${config.repoName}/${config.agentName}`, alias: '', ...(delegatedLifecycle ? { delegatedLifecycle } : {}) }));
        }
        throw new Error(`unknown step ${step.action}`);
    }
    // What the worker posts for a failure: the receipt reads exactly this.
    const { serializeLifecycleError } = await import('../../cli/server/marketplaceEnableWorkerThread.js');
    for (const step of config.steps) {
        try {
            results.push({ step: step.label || step.action, ok: true, value: await runStep(step) });
        } catch (error) {
            results.push({ step: step.label || step.action, ok: false, code: error?.code || null, serialized: serializeLifecycleError(error),
                message: String(error?.message || error).slice(0, 2000) });
            if (!step.allowFailure) break;
        }
    }
    fs.writeFileSync(config.out, JSON.stringify(results, null, 2));
    process.exit(0);
}

// ---------------------------------------------------------------------------
// In-process tests.

const test = (await import('node:test')).default;
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-delegated-launch-')));
const workspace = path.join(base, 'ws');
fs.mkdirSync(workspace);
const previousRoot = process.env.PLOINKY_WORKSPACE_ROOT;
process.env.PLOINKY_WORKSPACE_ROOT = workspace;

const rules = await import('../../cli/sandbox/delegatedLifecycle.mjs');
const { TargetedLifecycleRefusal } = await import('../../cli/sandbox/targetedLifecycle.mjs');
const hooks = await import('../../cli/utils/runtime/lifecycleHooks.js');
const { syncAgentMcpConfig, getAgentMcpConfigPath } = await import('../../cli/sandbox/docker/common.js');
const { resolveEffectiveRuntimeCapabilities } = await import('../../cli/sandbox/runtimeCapabilities.js');
const { reconcileExactHardwareInstance } = await import('../../cli/sandbox/hardwareLimits/reconcile.mjs');
const { runMarketplaceLifecycleRequest } = await import('../../cli/server/marketplaceEnableWorkerThread.js');
const { runMarketplaceRestartWorker, runMarketplaceReinstallWorker } = await import('../../cli/server/marketplaceEnableWorker.js');
const { installFakeEngine } = await import('./dependencyStoreFakeEngine.mjs');

test.after(() => {
    if (previousRoot === undefined) delete process.env.PLOINKY_WORKSPACE_ROOT;
    else process.env.PLOINKY_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(base, { recursive: true, force: true });
});

const CALLER = 'agent:managed/caller';
const write = (file, content, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content, mode ? { mode } : undefined); return file; };
const remove = (target) => fs.rmSync(target, { recursive: true, force: true });
write(path.join(base, 'foreign-mcp.json'), '{"tools":[{"name":"foreign"}]}\n');

function refusedWith(code, run, label = code) {
    assert.throws(run, (error) => {
        assert.equal(error.code, code, `${label}: ${error.stack}`);
        assert.equal(error.status, 409, label);
        assert.ok(error instanceof TargetedLifecycleRefusal, `${label}: a refusal keeps its own type`);
        return true;
    });
}

// An agent folder inside working folder `folder` of `ws`: code, skills, manifest.
function agentFixture(ws, folder, name, manifest = { container: 'node:20', start: 'node index.js', network: { mode: 'none' }, readiness: { protocol: 'none' } }) {
    const dir = path.join(ws, folder, name);
    write(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    write(path.join(dir, 'mcp-config.json'), '{"tools":[{"name":"admitted"}]}\n');
    write(path.join(dir, 'code', 'index.js'), 'console.log("v1")\n');
    fs.mkdirSync(path.join(dir, 'skills', 'one'), { recursive: true });
    return dir;
}

function optionFor(ws, folder, name, callerPrincipal = CALLER) {
    const admitted = rules.admitDelegatedSources({ workingFolder: folder, workspaceRoot: ws, agentDir: path.join(ws, folder, name), agentRef: `${folder}/${name}`, callerPrincipal });
    const plain = (value) => (value ? { path: value.path, dev: value.dev, ino: value.ino } : null);
    return { workingFolder: folder, callerPrincipal, admitted: { agentDir: plain(admitted.agentDir), codePath: plain(admitted.codePath), skillsPath: plain(admitted.skillsPath) } };
}

const recreate = (dir) => { fs.renameSync(dir, `${dir}-old-${crypto.randomUUID()}`); fs.mkdirSync(dir); };

// Rules for the option and the launch -------------------------------------------

test('the option is validated as plain data of the expected form', () => {
    const dir = agentFixture(workspace, 'opt', 'alpha');
    const option = optionFor(workspace, 'opt', 'alpha');
    const normalized = rules.normalizeDelegatedLifecycleOption(structuredClone(option));
    assert.deepEqual(JSON.parse(JSON.stringify(normalized)), option);
    assert.ok(Object.isFrozen(normalized) && Object.isFrozen(normalized.admitted) && Object.isFrozen(normalized.admitted.codePath));
    const variants = [
        null, 'x', [], new (class Option {})(),
        { ...option, extra: 1 }, { workingFolder: option.workingFolder, admitted: option.admitted },
        { ...option, workingFolder: '' }, { ...option, workingFolder: 7 }, { ...option, workingFolder: 'a\0b' }, { ...option, workingFolder: 'x'.repeat(1025) },
        { ...option, callerPrincipal: 'user:x' }, { ...option, callerPrincipal: 'agent:a/b/c' }, { ...option, callerPrincipal: 'agent:a' },
        { ...option, admitted: { ...option.admitted, extra: null } },
        { ...option, admitted: { agentDir: option.admitted.agentDir, codePath: option.admitted.codePath } },
        { ...option, admitted: { ...option.admitted, codePath: { ...option.admitted.codePath, dev: 5 } } },
        { ...option, admitted: { ...option.admitted, codePath: { ...option.admitted.codePath, ino: '01' } } },
        { ...option, admitted: { ...option.admitted, codePath: { ...option.admitted.codePath, path: 'relative/code' } } },
        { ...option, admitted: { ...option.admitted, codePath: { ...option.admitted.codePath, path: `${dir}/code/../../elsewhere` } } },
        { ...option, admitted: { ...option.admitted, codePath: { ...option.admitted.codePath, path: path.join(workspace, 'elsewhere') } } },
        { ...option, admitted: { ...option.admitted, skillsPath: { ...option.admitted.skillsPath, path: path.join(workspace, 'elsewhere') } } },
        { ...option, admitted: { ...option.admitted, skillsPath: undefined } },
        Object.defineProperty({ ...option }, 'workingFolder', { get: () => 'opt', enumerable: true }),
        Object.assign(Object.create({ inherited: true }), option),
    ];
    for (const value of variants) {
        assert.throws(() => rules.normalizeDelegatedLifecycleOption(value), { code: rules.DELEGATED_LIFECYCLE_OPTION_INVALID }, JSON.stringify(value));
    }
    assert.deepEqual(rules.normalizeDelegatedLifecycleOption({ ...option, admitted: { ...option.admitted, skillsPath: null } }).admitted.skillsPath, null);
    remove(path.join(workspace, 'opt'));
});

test('the target directory is the hostPath of the one route the instance owns', () => {
    const route = (extra = {}) => ({ routing: { routes: { demo: { container: 'c_demo', hostPath: '/ws/proj/demo', ...extra } } } });
    assert.equal(rules.delegatedTargetAgentDir(route(), 'c_demo'), '/ws/proj/demo');
    for (const snapshot of [null, {}, route({ hostPath: '' }), route({ hostPath: 'relative' }), route({ disabled: true }), route({ canary: {} }),
        { routing: { routes: { demo: { container: 'c_demo', hostPath: '/a' }, alias: { container: 'c_demo', hostPath: '/a' } } } }]) {
        refusedWith('agent_source_changed', () => rules.delegatedTargetAgentDir(snapshot, 'c_demo'));
    }
    refusedWith('agent_source_changed', () => rules.delegatedTargetAgentDir(route(), 'c_other'));
});

test('the created container must bind exactly the admitted code and skills directories', () => {
    const record = (mounts) => ({ Mounts: mounts });
    const bind = (Source, Destination, extra = {}) => ({ Type: 'bind', Source, Destination, RW: false, ...extra });
    const expected = { codePath: '/ws/proj/demo/code', skillsPath: '/ws/proj/demo/skills' };
    assert.doesNotThrow(() => rules.assertDelegatedMounts(record([bind('/ws/proj/demo/code', '/code'), bind('/ws/proj/demo/skills', '/code/skills/'), bind('/x', '/other')]), expected));
    assert.doesNotThrow(() => rules.assertDelegatedMounts(record([bind('/ws/proj/demo/code', '/code')]), { codePath: expected.codePath, skillsPath: null }));
    for (const [label, mounts, wanted = expected] of [
        ['no mounts', undefined],
        ['code elsewhere', [bind('/ws/other', '/code'), bind('/ws/proj/demo/skills', '/code/skills')]],
        ['code missing', [bind('/ws/proj/demo/skills', '/code/skills')]],
        ['code twice', [bind('/ws/proj/demo/code', '/code'), bind('/ws/proj/demo/code', '/code/'), bind('/ws/proj/demo/skills', '/code/skills')]],
        ['code not a bind', [bind('/ws/proj/demo/code', '/code', { Type: 'volume' }), bind('/ws/proj/demo/skills', '/code/skills')]],
        ['skills elsewhere', [bind('/ws/proj/demo/code', '/code'), bind('/ws/other', '/code/skills')]],
        ['skills missing', [bind('/ws/proj/demo/code', '/code')]],
        ['an unexpected skills bind', [bind('/ws/proj/demo/code', '/code'), bind('/ws/other', '/code/skills')], { codePath: expected.codePath, skillsPath: null }],
    ]) {
        refusedWith('agent_source_changed', () => rules.assertDelegatedMounts(record(mounts), wanted), label);
    }
});

test('the launch sources are the admitted directories, refused once any of them changed', () => {
    agentFixture(workspace, 'src', 'alpha');
    const option = optionFor(workspace, 'src', 'alpha');
    assert.deepEqual({ ...rules.delegatedLaunchSources(option) }, {
        agentDir: path.join(workspace, 'src', 'alpha'), codePath: path.join(workspace, 'src', 'alpha', 'code'), skillsPath: path.join(workspace, 'src', 'alpha', 'skills'),
    });
    for (const [label, swap] of [
        ['code recreated', () => recreate(path.join(workspace, 'src', 'alpha', 'code'))],
        ['skills replaced by a link', () => { remove(path.join(workspace, 'src', 'alpha', 'skills')); fs.symlinkSync(path.join(workspace, 'src', 'alpha', 'code'), path.join(workspace, 'src', 'alpha', 'skills')); }],
        ['agent directory replaced by a link', () => { fs.renameSync(path.join(workspace, 'src', 'alpha'), path.join(workspace, 'src', 'moved')); fs.symlinkSync(path.join(workspace, 'src', 'moved'), path.join(workspace, 'src', 'alpha')); }],
    ]) {
        remove(path.join(workspace, 'src'));
        agentFixture(workspace, 'src', 'alpha');
        const admitted = optionFor(workspace, 'src', 'alpha');
        swap();
        refusedWith('agent_source_changed', () => rules.delegatedLaunchSources(admitted), label);
    }
    remove(path.join(workspace, 'src'));
});

test('A3 and A6: every privileged capability, including unmanaged host mounts, is refused outside a Box', () => {
    const descriptor = (manifest) => resolveEffectiveRuntimeCapabilities({ container: 'node:20', ...manifest }, { agentId: 'proj/demo', runtime: 'podman', workspaceRoot: workspace });
    assert.ok(rules.PRIVILEGED_CAPABILITIES.includes('unmanagedHostMounts'));
    const unmanaged = descriptor({ volumes: { [path.join(base, 'outside-host-path')]: '/data' } });
    assert.ok(unmanaged.capabilities.unmanagedHostMounts > 0, 'the fixture names a host path outside the workspace');
    refusedWith('runtime_privilege_refused', () => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: unmanaged }));
    refusedWith('runtime_privilege_refused', () => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: descriptor({ containerSecurity: { privileged: true } }) }), 'privileged outside a Box');
    assert.doesNotThrow(() => rules.assertDelegatedRuntimeAllowed({ runtime: 'podman', descriptor: descriptor({ volumes: { 'data/x': '/data' } }) }), 'a managed workspace volume (D53)');
});

// Host hooks -----------------------------------------------------------------------

// A managed-source agent with the given profile, read by the hook functions themselves.
function hookAgent(name, profile) {
    const dir = path.join(workspace, '.ploinky', 'repos', 'hooks', name);
    write(path.join(dir, 'manifest.json'), JSON.stringify({ container: 'node:20', profiles: { default: profile } }));
    return dir;
}
const marker = (name) => path.join(base, `hook-ran-${name}`);
const hookScript = (dir, name) => write(path.join(dir, `${name}.sh`), `#!/bin/sh\ntouch ${JSON.stringify(marker(name))}\n`, 0o755);

test('preinstall: refused with its own code and nothing runs; the same agent without the option runs it', () => {
    hooks.resetPreinstallRunInProcess();
    const dir = hookAgent('pre', { preinstall: `touch ${JSON.stringify(marker('pre'))}` });
    assert.throws(() => hooks.runPreContainerLifecycle('pre', 'hooks', dir, 'default', { hostHooks: 'refuse' }), (error) => {
        assert.ok(error instanceof TargetedLifecycleRefusal, 'M1: thrown as a refusal, not flattened into an error string');
        assert.equal(error.code, 'host_hook_refused');
        assert.equal(error.message, rules.DELEGATED_LIFECYCLE_REFUSALS.host_hook_refused.message);
        return true;
    });
    assert.equal(fs.existsSync(marker('pre')), false, 'zero host hook runs');
    assert.deepEqual(hooks.runPreContainerLifecycle('pre', 'hooks', dir, 'default'), { success: true, errors: [] });
    assert.equal(fs.existsSync(marker('pre')), true, 'the negative control runs the hook');
    assert.throws(() => hooks.runPreContainerLifecycle('pre', 'hooks', dir, 'default', { hostHooks: 'yes' }), TypeError);
});

test('a preinstall hook added to the manifest after admission is refused by the read that would run it', () => {
    hooks.resetPreinstallRunInProcess();
    const dir = hookAgent('late', {});
    const admittedProfile = { ...JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).profiles.default };
    assert.doesNotThrow(() => rules.assertNoDelegatedHostHooks(admittedProfile), 'admitted without a hook');
    write(path.join(dir, 'manifest.json'), JSON.stringify({ container: 'node:20', profiles: { default: { preinstall: `touch ${JSON.stringify(marker('late'))}` } } }));
    refusedWith('host_hook_refused', () => hooks.runPreContainerLifecycle('late', 'hooks', dir, 'default', { hostHooks: 'refuse' }));
    assert.equal(fs.existsSync(marker('late')), false);
});

test('hosthook_aftercreation and hosthook_postinstall: refused before they run, in both lifecycle functions', () => {
    for (const field of ['hosthook_aftercreation', 'hosthook_postinstall']) {
        const name = `post-${field}`;
        const dir = hookAgent(name, {});
        hookScript(dir, name);
        write(path.join(dir, 'manifest.json'), JSON.stringify({ container: 'node:20', profiles: { default: { [field]: `${name}.sh` } } }));
        refusedWith('host_hook_refused', () => hooks.runProfileLifecycle(name, 'default', { agentPath: dir, repoName: 'hooks', skipInstallHooks: true, hostHooks: 'refuse' }), field);
        if (field === 'hosthook_postinstall') {
            refusedWith('host_hook_refused', () => hooks.runPostStartLifecycle('c', name, 'default', { agentPath: dir, repoName: 'hooks', hostHooks: 'refuse' }), `${field} after start`);
        }
        assert.equal(fs.existsSync(marker(name)), false, `${field}: zero host hook runs`);
        const result = hooks.runProfileLifecycle(name, 'default', { agentPath: dir, repoName: 'hooks', skipInstallHooks: true });
        assert.equal(result.success, true, JSON.stringify(result.errors));
        assert.equal(fs.existsSync(marker(name)), true, `${field}: the negative control runs the hook`);
    }
});

// mcp-config.json --------------------------------------------------------------------

test('mcp-config.json under noFollow: a regular file is copied, anything else is refused and nothing is copied', () => {
    const dir = path.join(workspace, 'mcp', 'alpha');
    const workDir = path.join(workspace, '.data', 'agents', 'mcp-alpha');
    const target = path.join(workDir, 'mcp-config.json');
    const reset = () => { remove(dir); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(workDir, { recursive: true }); fs.writeFileSync(target, 'previous'); };
    const foreign = write(path.join(base, 'foreign-mcp.json'), '{"tools":[{"name":"foreign"}]}\n');

    reset();
    write(path.join(dir, 'mcp-config.json'), '{"tools":[]}\n', 0o640);
    assert.equal(syncAgentMcpConfig('c', dir, 'mcp-alpha', { workDir, noFollow: true }), true);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"tools":[]}\n');
    assert.equal(fs.statSync(target).mode & 0o777, 0o640, 'the mode is copied as copyFileSync does');
    assert.equal(getAgentMcpConfigPath(dir, { noFollow: true }), path.join(dir, 'mcp-config.json'));

    reset();
    assert.equal(syncAgentMcpConfig('c', dir, 'mcp-alpha', { workDir, noFollow: true }), false, 'absent');
    assert.equal(fs.readFileSync(target, 'utf8'), 'previous');

    for (const [label, plant] of [
        ['a link', () => fs.symlinkSync(foreign, path.join(dir, 'mcp-config.json'))],
        ['a dangling link', () => fs.symlinkSync(path.join(base, 'nowhere'), path.join(dir, 'mcp-config.json'))],
        ['a directory', () => fs.mkdirSync(path.join(dir, 'mcp-config.json'))],
        ['a FIFO (must not block)', () => spawnSync('mkfifo', [path.join(dir, 'mcp-config.json')])],
    ]) {
        reset();
        plant();
        refusedWith('agent_source_changed', () => syncAgentMcpConfig('c', dir, 'mcp-alpha', { workDir, noFollow: true }), label);
        assert.equal(fs.readFileSync(target, 'utf8'), 'previous', `${label}: nothing copied`);
    }
    reset();
    write(path.join(dir, 'mcp-config.json'), Buffer.alloc(1024 * 1024 + 1, 0x20));
    refusedWith('agent_source_changed', () => syncAgentMcpConfig('c', dir, 'mcp-alpha', { workDir, noFollow: true }), 'larger than 1 MiB');
    assert.equal(fs.readFileSync(target, 'utf8'), 'previous', 'an oversized file is not copied');
    assert.equal(syncAgentMcpConfig('c', dir, 'mcp-alpha', { workDir }), true, 'without the option the size is not bounded, as today');

    reset();
    fs.symlinkSync(foreign, path.join(dir, 'mcp-config.json'));
    assert.equal(getAgentMcpConfigPath(dir, { noFollow: true }), null, 'lstat under noFollow');
    assert.equal(getAgentMcpConfigPath(dir), path.join(dir, 'mcp-config.json'), 'the default follows the link as before');
    assert.equal(syncAgentMcpConfig('c', dir, 'mcp-alpha', { workDir }), true, 'the negative control follows the link exactly as today');
    assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(foreign, 'utf8'));
});

test('mcp-config.json under noFollow: a link or hard link planted at the target after the path check is never written through', () => {
    const dir = path.join(workspace, 'mcp', 'race');
    const workDir = path.join(workspace, '.data', 'agents', 'mcp-race');
    const target = path.join(workDir, 'mcp-config.json');
    for (const kind of ['symlink', 'hard link']) {
        remove(dir); remove(workDir);
        fs.mkdirSync(workDir, { recursive: true });
        write(path.join(dir, 'mcp-config.json'), '{"tools":["admitted"]}\n', 0o644);
        const victim = write(path.join(base, `victim-${kind.replace(' ', '-')}.txt`), 'victim\n', 0o600);
        // Plant the link after the path check has passed: at the first open or write of
        // anything in the work directory, right before it runs.
        const originals = { openSync: fs.openSync, writeFileSync: fs.writeFileSync };
        let planted = false;
        const plantFirst = (name) => function patched(file, ...rest) {
            if (!planted && typeof file === 'string' && path.dirname(file) === workDir) {
                planted = true;
                if (kind === 'symlink') fs.symlinkSync(victim, target); else fs.linkSync(victim, target);
            }
            return originals[name].call(this, file, ...rest);
        };
        fs.openSync = plantFirst('openSync');
        fs.writeFileSync = plantFirst('writeFileSync');
        let outcome;
        try { outcome = syncAgentMcpConfig('c', dir, 'mcp-race', { workDir, noFollow: true }); } catch (error) { outcome = error; } finally { Object.assign(fs, originals); }
        assert.equal(planted, true, `${kind}: the link was planted inside the window`);
        assert.equal(fs.readFileSync(victim, 'utf8'), 'victim\n', `${kind}: the planted link's target is unchanged`);
        assert.equal(fs.statSync(victim).mode & 0o777, 0o600, `${kind}: its mode is unchanged`);
        // The rename lands a fresh regular file over whatever was planted.
        assert.equal(outcome, true, `${kind}: ${outcome?.stack || outcome}`);
        {
            const stats = fs.lstatSync(target);
            assert.ok(stats.isFile() && !stats.isSymbolicLink(), `${kind}: the target is a fresh regular file`);
            assert.notEqual(stats.ino, fs.statSync(victim).ino, `${kind}: not the planted inode`);
            assert.equal(fs.readFileSync(target, 'utf8'), '{"tools":["admitted"]}\n');
            assert.equal(stats.mode & 0o777, 0o644);
        }
        assert.deepEqual(fs.readdirSync(workDir).filter((name) => name.endsWith('.tmp')), [], `${kind}: no temporary file is left`);
    }
});

// The restart transaction (reconcile) ------------------------------------------------

// The fixture `rc/demo` must exist; the harness reads it, it does not write it.
function reconcileHarness({ profileConfig = {}, manifest = {}, descriptorOf = (value) => value, option, atUseCheck = null } = {}) {
    const dir = path.join(workspace, 'rc', 'demo');
    const record = { type: 'agent', repoName: 'rc', agentName: 'demo', alias: '', instanceId: 'i-1', enableGeneration: 'g-1', containerId: 'a'.repeat(64), profile: 'default' };
    const descriptor = descriptorOf(resolveEffectiveRuntimeCapabilities({ container: 'node:20', ...manifest }, { agentId: 'rc/demo', runtime: 'podman', workspaceRoot: workspace }));
    const plan = { manifest: { container: 'node:20' }, agentPath: dir, runtime: 'podman', profileResolution: { profileConfig, resolvedProfileName: 'default', network: { mode: 'none' } }, runtimeAdmission: { descriptor }, routerEndpoint: null };
    const calls = [];
    const deps = {
        loadRegistry: () => ({ c_demo: structuredClone(record) }), loadPlan: () => plan, readPolicy: () => ({ token: 't' }), policyCheck: () => {},
        maintenance: (_key, _options, callback) => callback(), network: async (callback) => callback({ capability: true }),
        coordinate: async () => { calls.push('coordinate'); return {}; },
        capturePublication: () => { calls.push('capture'); return { routeKeys: ['demo'] }; },
        prepare: async () => { calls.push('drain'); return { identity: { instanceId: 'i-1', enableGeneration: 'g-1' }, targetedRestart: {} }; },
        ensure: async (_name, _manifest, _path, options) => { calls.push(['ensure', options.delegatedLifecycle || null]); return { containerName: 'c_demo', hostPort: 0, containerId: 'b'.repeat(64), registryRecord: record }; },
        readiness: async () => {}, commit: async () => { calls.push('commit'); }, activate: async () => {}, cleanupTargeted: () => {}, cleanupPrepared: () => {},
        loadRouting: () => ({ routes: { demo: { container: 'c_demo' } } }), workspaceRoot: workspace,
        ...(atUseCheck ? { atUseCheck } : {}),
    };
    const run = (options = {}) => reconcileExactHardwareInstance({ key: 'c_demo', record: structuredClone(record) },
        { origin: 'cli', readinessKind: 'restart', targetedOnly: true, ...(option === undefined ? {} : { delegatedLifecycle: option }), ...options }, deps);
    return { dir, calls, run };
}

async function reconcileCase({ profileConfig, manifest, descriptorOf, swap, withOption = true } = {}) {
    remove(path.join(workspace, 'rc'));
    agentFixture(workspace, 'rc', 'demo');
    const option = optionFor(workspace, 'rc', 'demo');
    const harness = reconcileHarness({ profileConfig, manifest, descriptorOf, option: withOption ? option : undefined });
    if (swap) swap(harness.dir);
    let error = null;
    try { await harness.run(); } catch (caught) { error = caught; }
    return { error, calls: harness.calls, option };
}

test('restart: unchanged sources pass and the option reaches the launch; refusals leave the target undrained', async () => {
    const passed = await reconcileCase();
    assert.equal(passed.error, null, passed.error?.stack);
    assert.deepEqual(passed.calls.map((call) => (Array.isArray(call) ? call[0] : call)), ['capture', 'drain', 'ensure', 'commit']);
    assert.deepEqual(JSON.parse(JSON.stringify(passed.calls[2][1])), passed.option, 'ensure receives the option');

    const cases = [
        ['code recreated after admission', 'agent_source_changed', { swap: (dir) => recreate(path.join(dir, 'code')) }],
        ['mcp-config.json replaced by a link after admission', 'agent_source_changed', { swap: (dir) => { remove(path.join(dir, 'mcp-config.json')); fs.symlinkSync(path.join(base, 'foreign-mcp.json'), path.join(dir, 'mcp-config.json')); } }],
        ['a preinstall hook in the profile', 'host_hook_refused', { profileConfig: { preinstall: 'true' } }],
        ['a hosthook_aftercreation in the profile', 'host_hook_refused', { profileConfig: { hosthook_aftercreation: 'x.sh' } }],
        ['nested Podman', 'runtime_privilege_refused', { manifest: { containerSecurity: { nestedPodman: true } } }],
        ['host network', 'runtime_privilege_refused', { manifest: { network: { mode: 'host' } } }],
        ['a declared GPU', 'runtime_privilege_refused', { manifest: { containerSecurity: { gpu: true } } }],
        ['a GPU share (A4: the MPS cohort is never entered)', 'runtime_privilege_refused', { descriptorOf: (value) => ({ ...value, hardwareGpu: { smPercent: 25, vramPercent: 25 } }) }],
    ];
    for (const [label, code, input] of cases) {
        const { error, calls } = await reconcileCase(input);
        assert.equal(error?.code, code, `${label}: ${error?.stack}`);
        assert.ok(error instanceof TargetedLifecycleRefusal, label);
        assert.deepEqual(calls, ['capture'], `${label}: nothing drained, launched or coordinated`);
    }
});

test('A4: the GPU or MPS dispatch condition itself refuses the option, even past the at-use check', async () => {
    remove(path.join(workspace, 'rc'));
    agentFixture(workspace, 'rc', 'demo');
    const harness = reconcileHarness({ option: optionFor(workspace, 'rc', 'demo'), atUseCheck: () => {},
        descriptorOf: (value) => ({ ...value, hardwareGpu: { smPercent: 25, vramPercent: 25 } }) });
    await assert.rejects(harness.run(), (error) => { assert.equal(error.code, 'runtime_privilege_refused'); return error instanceof TargetedLifecycleRefusal; });
    assert.deepEqual(harness.calls, ['capture'], 'the MPS cohort is never coordinated');
});

test('restart without the option keeps today\'s behaviour for the same fixtures', async () => {
    for (const input of [{ profileConfig: { preinstall: 'true' } }, { swap: (dir) => recreate(path.join(dir, 'code')) }]) {
        const { error, calls } = await reconcileCase({ ...input, withOption: false });
        assert.equal(error, null, error?.stack);
        assert.deepEqual(calls.map((call) => (Array.isArray(call) ? call[0] : call)), ['capture', 'drain', 'ensure', 'commit']);
        assert.equal(calls[2][1], null, 'no option reaches the launch');
    }
    remove(path.join(workspace, 'rc'));
    agentFixture(workspace, 'rc', 'demo');
    const option = optionFor(workspace, 'rc', 'demo');
    const harness = reconcileHarness({ option });
    await assert.rejects(harness.run({ targetedOnly: false }), /must be targeted/);
    assert.deepEqual(harness.calls, []);
});

// The worker ---------------------------------------------------------------------------

function workerHarness() {
    remove(path.join(workspace, 'wk'));
    const dir = agentFixture(workspace, 'wk', 'demo');
    const record = { type: 'agent', repoName: 'wk', agentName: 'demo', alias: '', instanceId: 'i', enableGeneration: 'g' };
    const runs = [];
    const seams = {
        loadRegistry: () => ({ c_demo: record }),
        loadRestart: async () => async (key, options) => runs.push(['restart', key, options]),
        loadReinstall: async () => async (key, options) => runs.push(['reinstall', key, options]),
        loadSnapshot: () => ({ routing: { routes: { demo: { container: 'c_demo', hostPath: dir, repo: 'wk', agent: 'demo' } } } }),
        workspaceRoot: workspace,
    };
    return { dir, runs, seams, option: optionFor(workspace, 'wk', 'demo') };
}

test('worker: under the lease the scope rule runs again on the current generation, then the option is passed on', async () => {
    for (const action of ['restart', 'reinstall']) {
        const { runs, seams, option } = workerHarness();
        await runMarketplaceLifecycleRequest({ action, agentRef: 'wk/demo', alias: '', delegatedLifecycle: option }, seams);
        assert.equal(runs.length, 1);
        assert.equal(runs[0][1], 'c_demo');
        assert.deepEqual(Object.keys(runs[0][2]).sort(), ['delegatedLifecycle', 'targetedOnly']);
        assert.equal(runs[0][2].targetedOnly, true);
        assert.deepEqual(JSON.parse(JSON.stringify(runs[0][2].delegatedLifecycle)), option);
    }
    const plain = workerHarness();
    await runMarketplaceLifecycleRequest({ action: 'restart', agentRef: 'wk/demo', alias: '' }, plain.seams);
    assert.deepEqual(plain.runs, [['restart', 'c_demo', { targetedOnly: true }]], 'without the option the call is exactly as before');
});

test('worker: a change after admission, a moved route or a malformed option never reaches the restart', async () => {
    const cases = [
        ['code recreated', 'agent_source_changed', (h) => recreate(path.join(h.dir, 'code'))],
        ['agent directory replaced by a link to a managed agent', 'agent_source_changed', (h) => {
            const managed = path.join(workspace, '.ploinky', 'repos', 'managed', 'demo');
            fs.mkdirSync(managed, { recursive: true });
            fs.renameSync(h.dir, `${h.dir}-old`);
            fs.symlinkSync(managed, h.dir);
        }],
        ['mcp-config.json replaced by a link', 'agent_source_changed', (h) => { remove(path.join(h.dir, 'mcp-config.json')); fs.symlinkSync(path.join(base, 'foreign-mcp.json'), path.join(h.dir, 'mcp-config.json')); }],
        ['the generation routes the instance to another source', 'agent_source_changed', (h) => { h.seams.loadSnapshot = () => ({ routing: { routes: { demo: { container: 'c_demo', hostPath: path.join(workspace, 'elsewhere') } } } }); }],
        ['no active generation', 'agent_source_changed', (h) => { h.seams.loadSnapshot = () => null; }],
        ['a malformed option', rules.DELEGATED_LIFECYCLE_OPTION_INVALID, (h) => { h.option = { ...h.option, extra: true }; }],
    ];
    for (const [label, code, change] of cases) {
        const harness = workerHarness();
        change(harness);
        await assert.rejects(runMarketplaceLifecycleRequest({ action: 'restart', agentRef: 'wk/demo', alias: '', delegatedLifecycle: harness.option }, harness.seams),
            (error) => { assert.equal(error.code, code, `${label}: ${error.stack}`); return true; });
        assert.deepEqual(harness.runs, [], `${label}: no restart`);
        remove(`${harness.dir}-old`);
    }
});

test('worker launcher: the option travels as validated plain data, and only when given', async () => {
    const { option } = workerHarness();
    for (const [run, action] of [[runMarketplaceRestartWorker, 'restart'], [runMarketplaceReinstallWorker, 'reinstall']]) {
        const seen = [];
        class FakeWorker extends EventEmitter {
            constructor(_url, { workerData }) {
                super();
                seen.push(workerData);
                queueMicrotask(() => this.emit('message', { ok: true, result: { ok: true } }));
            }
        }
        await run({ agentRef: 'wk/demo', alias: '', delegatedLifecycle: option }, { WorkerClass: FakeWorker });
        await run({ agentRef: 'wk/demo', alias: '' }, { WorkerClass: FakeWorker });
        assert.deepEqual(seen[0].delegatedLifecycle, option);
        assert.equal(seen[0].action, action);
        assert.deepEqual(Object.keys(seen[1]).sort(), ['action', 'agentRef', 'alias', 'operationId'], 'without the option the worker data is as before');
        let constructed = 0;
        // A worker that never answers: should one start, the short watchdog fails the check at once.
        class CountingWorker extends EventEmitter { constructor() { super(); constructed += 1; } terminate() { return Promise.resolve(0); } }
        for (const value of [{ ...option, admitted: null }, null, false, '', 0]) {
            await assert.rejects(run({ agentRef: 'wk/demo', delegatedLifecycle: value }, { WorkerClass: CountingWorker, timeoutMs: 500, retainLease: () => {} }),
                { code: rules.DELEGATED_LIFECYCLE_OPTION_INVALID }, JSON.stringify(value));
        }
        assert.equal(constructed, 0, 'a malformed or falsy option starts no worker; only an absent one means none');
    }
});

// The real launch, restart and reinstall against the fake engine ---------------------------------

const CONTAINER = 'ploinky_proj_demo';
const REGISTRATION = { type: 'agent', repoName: 'proj', agentName: 'demo', runMode: 'isolated', profile: 'default', instanceId: 'inst-1', enableGeneration: 'gen-1' };

// A wrapper engine: the dependency-store fake, plus an optional change made by
// the test right after the engine `create` (between create and start).
const SWAP_SCRIPT = String.raw`
const fs = require('fs'); const path = require('path');
const [action, agentDir, stateFile, foreign] = process.argv.slice(2);
if (action === 'code') { fs.renameSync(path.join(agentDir, 'code'), path.join(agentDir, 'code-old')); fs.mkdirSync(path.join(agentDir, 'code')); }
if (action === 'mount') {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  for (const container of Object.values(state.containers)) for (const mount of container.Mounts) if (mount.Destination === '/code') mount.Source = path.join(path.dirname(agentDir), 'elsewhere');
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}
if (action === 'mcp') { fs.rmSync(path.join(agentDir, 'mcp-config.json')); fs.symlinkSync(foreign, path.join(agentDir, 'mcp-config.json')); }
// A host hook written into the manifest after create (before the post-start lifecycle reads it).
if (action === 'hook-aftercreation' || action === 'hook-postinstall') {
  const file = path.join(agentDir, 'manifest.json'); const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const field = action === 'hook-aftercreation' ? 'hosthook_aftercreation' : 'hosthook_postinstall';
  manifest.profiles = { ...(manifest.profiles || {}), default: { ...((manifest.profiles || {}).default || {}), [field]: 'hook.sh' } };
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
}
// The same manifest bytes, now behind a link: only the scope rule refuses this.
if (action === 'manifest-link') {
  const file = path.join(agentDir, 'manifest.json'); const copy = path.join(path.dirname(agentDir), 'manifest-copy.json');
  fs.copyFileSync(file, copy); fs.rmSync(file); fs.symlinkSync(copy, file);
}
// The fake engine answers no status query; a real one prints the state of the named container.
if (action === 'status') {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const found = Object.values(state.containers).find((c) => c.Name === foreign || c.Id === foreign || (foreign.length >= 12 && c.Id.startsWith(foreign)));
  if (!found) { process.stderr.write('Error: no such container ' + foreign + '\n'); process.exit(125); }
  process.stdout.write(String(found.State.Status || (found.State.Running ? 'running' : 'exited')) + '\n');
}
// The fake engine records no exit code; a stopped fixture agent exits 0, as a clean drain does.
if (action === 'exit0') {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  for (const container of Object.values(state.containers)) if (container.State && container.State.Running !== true) container.State.ExitCode = 0;
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}
`;

function scenario(t, { manifest } = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-delegated-scenario-')));
    t.after(() => remove(root));
    const ws = path.join(root, 'ws');
    const agentDir = agentFixture(ws, 'proj', 'demo', manifest);
    fs.mkdirSync(path.join(ws, '.ploinky', 'data'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.ploinky', 'shared'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'proj', 'elsewhere'), { recursive: true });
    const foreign = write(path.join(root, 'foreign-mcp.json'), '{"tools":[{"name":"foreign"}]}\n');
    const engine = installFakeEngine(root, { engines: ['podman'] });
    const realEngine = path.join(engine.binDir, 'podman-real');
    fs.renameSync(path.join(engine.binDir, 'podman'), realEngine);
    const swapScript = write(path.join(root, 'swap.cjs'), SWAP_SCRIPT);
    write(path.join(engine.binDir, 'podman'), `#!/bin/sh
if [ "$1" = container ] && [ "$2" = inspect ] && [ "$3" = --format ] && [ "$4" = '{{.State.Status}}' ] && [ -n "$5" ]; then
  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(swapScript)} status ${JSON.stringify(agentDir)} "$FAKE_ENGINE_STATE" "$5"
fi
${JSON.stringify(realEngine)} "$@"; status=$?
if [ "$1" = stop ] || [ "$1" = kill ]; then
  ${JSON.stringify(process.execPath)} ${JSON.stringify(swapScript)} exit0 ${JSON.stringify(agentDir)} "$FAKE_ENGINE_STATE" ${JSON.stringify(foreign)}
  if [ -n "$DELEGATED_SWAP_ON_DRAIN" ] && [ ! -e ${JSON.stringify(path.join(root, 'swapped-on-drain'))} ]; then
    ${JSON.stringify(process.execPath)} ${JSON.stringify(swapScript)} "$DELEGATED_SWAP_ON_DRAIN" ${JSON.stringify(agentDir)} "$FAKE_ENGINE_STATE" ${JSON.stringify(foreign)}
    touch ${JSON.stringify(path.join(root, 'swapped-on-drain'))}
  fi
fi
if [ "$1" = create ] && [ -n "$DELEGATED_SWAP" ] && [ ! -e ${JSON.stringify(path.join(root, 'swapped'))} ]; then
  ${JSON.stringify(process.execPath)} ${JSON.stringify(swapScript)} "$DELEGATED_SWAP" ${JSON.stringify(agentDir)} "$FAKE_ENGINE_STATE" ${JSON.stringify(foreign)}
  touch ${JSON.stringify(path.join(root, 'swapped'))}
fi
exit $status
`, 0o755);
    const env = {
        ...process.env, ...engine.env, PLOINKY_WORKSPACE_ROOT: ws, PLOINKY_ROOT: ws, CONTAINER_RUNTIME: 'podman', HOME: path.join(root, 'home'),
        PLOINKY_AGENTLIB_FINGERPRINT: 'fixture-fingerprint', PLOINKY_AGENTLIB_MODE: 'local', PLOINKY_AGENTLIB_SOURCE_ID: 'd'.repeat(64),
    };
    delete env.DELEGATED_LAUNCH_DRIVER;
    const option = () => optionFor(ws, 'proj', 'demo');
    const drive = (steps, { swap = '', swapOnDrain = '', delegatedLifecycle = null } = {}) => {
        const out = path.join(root, `out-${crypto.randomUUID()}.json`);
        const config = write(path.join(root, `config-${crypto.randomUUID()}.json`), JSON.stringify({
            steps, out, agentPath: agentDir, containerName: CONTAINER, agentName: 'demo', repoName: 'proj', delegatedLifecycle,
        }));
        const run = spawnSync(process.execPath, [SELF], { cwd: ws, env: { ...env, DELEGATED_LAUNCH_DRIVER: config, ...(swap ? { DELEGATED_SWAP: swap } : {}), ...(swapOnDrain ? { DELEGATED_SWAP_ON_DRAIN: swapOnDrain } : {}) }, encoding: 'utf8', timeout: 180_000 });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        return Object.fromEntries(JSON.parse(fs.readFileSync(out, 'utf8')).map((entry) => [entry.step, entry]));
    };
    const creates = () => engine.calls().filter((call) => call[0] === 'create');
    const starts = () => engine.calls().filter((call) => call[0] === 'start');
    const codeMount = () => Object.values(engine.state().containers).map((c) => c.Mounts.find((m) => m.Destination === '/code')?.Source);
    const workMcp = () => {
        const file = path.join(ws, '.data', 'agents', 'demo', 'mcp-config.json');
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    };
    const setup = [
        { action: 'init-edge' },
        { action: 'register', port: 8080, record: { ...REGISTRATION, projectPath: path.join(ws, '.data', 'agents', 'demo') } },
        { action: 'prepare-lease' },
    ];
    return { root, ws, agentDir, foreign, engine, drive, option, creates, starts, codeMount, workMcp, setup };
}

const assertOk = (step, label) => assert.equal(step?.ok, true, `${label}: ${JSON.stringify(step)}`);
// Asserted on the worker's real serialisation, which is what the receipt carries.
const assertRefused = (step, code, label) => {
    assert.equal(step?.ok, false, `${label}: ${JSON.stringify(step)}`);
    assert.equal(step.serialized?.code, code, `${label}: ${JSON.stringify(step)}`);
    assert.equal(step.serialized.status, 409, label);
    assert.equal(step.serialized.marketplaceRefusal, true, `${label}: serialised as a refusal with its own code`);
};

test('ordinary service launch preserves its monitor provenance in the final registry record', (t) => {
    const s = scenario(t);
    const steps = s.drive([...s.setup, { action: 'launch', delegated: false, label: 'start' }]);
    assertOk(steps.start, 'initial start');
    const record = JSON.parse(fs.readFileSync(path.join(s.ws, '.ploinky', 'agents.json'), 'utf8'))[CONTAINER];
    assert.equal(record.containerId, steps.start.value.containerId);
    assert.ok(Object.hasOwn(record.config, 'workspaceProcessOrigins'));
    assert.equal(record.config.workspaceProcessCredentialMount, null);
    assert.ok(Object.hasOwn(record.config, 'workspaceProcessCredentialMount'));
});

test('launch: /code is the admitted directory even when .ploinky/code/<agent> holds something else', (t) => {
    for (const delegated of [true, false]) {
        const s = scenario(t);
        const stale = path.join(s.ws, '.ploinky', 'code', 'demo');
        fs.mkdirSync(stale, { recursive: true });
        fs.writeFileSync(path.join(stale, 'index.js'), 'console.log("not the admitted code")\n');
        const steps = s.drive([...s.setup, { action: 'launch', delegated, label: 'launch' }], { delegatedLifecycle: s.option() });
        assertOk(steps.launch, `delegated=${delegated}`);
        assert.deepEqual(s.codeMount(), [delegated ? path.join(s.agentDir, 'code') : stale],
            delegated ? 'the -v ...:/code source is the admitted path' : 'the negative control mounts what the link location holds, as today');
        assert.equal(s.starts().length, 1);
    }
});

test('launch: a change between create and start is refused before the engine start, in the host or none branch', (t) => {
    for (const swap of ['code', 'mount']) {
        const s = scenario(t);
        const steps = s.drive([...s.setup, { action: 'launch', delegated: true, label: 'launch' }], { swap, delegatedLifecycle: s.option() });
        assertRefused(steps.launch, 'agent_source_changed', `swap ${swap}`);
        assert.equal(s.creates().length, 1, `${swap}: the container was created`);
        assert.equal(s.starts().length, 0, `${swap}: the engine start never ran`);
        assert.deepEqual(Object.keys(s.engine.state().containers), [], `${swap}: the created candidate was removed (M4: no runtime is left)`);
    }
    const control = scenario(t);
    const steps = control.drive([...control.setup, { action: 'launch', delegated: false, label: 'launch' }], { swap: 'code', delegatedLifecycle: control.option() });
    assertOk(steps.launch, 'the negative control starts anyway');
    assert.equal(control.starts().length, 1);
});

test('launch: declared host hooks, privileges, a GPU, host networking and a host sandbox are refused before any create', (t) => {
    const hookMarker = (s) => path.join(s.root, 'hook-ran');
    const cases = [
        ['preinstall', 'host_hook_refused', (s) => ({ profiles: { default: { preinstall: `touch ${JSON.stringify(hookMarker(s))}` } } })],
        ['hosthook_aftercreation', 'host_hook_refused', () => ({ profiles: { default: { hosthook_aftercreation: 'hook.sh' } } })],
        ['hosthook_postinstall', 'host_hook_refused', () => ({ profiles: { default: { hosthook_postinstall: 'hook.sh' } } })],
        // Outside a Box the existing admission refuses nested Podman first (422); inside one the delegated refusal applies.
        ['nested Podman', 'PLOINKY_BOX_RUNTIME_CAPABILITY_UNSUPPORTED', () => ({ containerSecurity: { nestedPodman: true } })],
        ['privileged, outside a Box', 'runtime_privilege_refused', () => ({ containerSecurity: { privileged: true } })],
        ['a declared GPU', 'runtime_privilege_refused', () => ({ containerSecurity: { gpu: true } })],
        ['host network', 'runtime_privilege_refused', () => ({ network: { mode: 'host' } })],
        // A host sandbox passes the existing admission only with host networking.
        ['a host sandbox', 'runtime_unsupported', () => ({ 'lite-sandbox': true, network: { mode: 'host' } })],
    ];
    const base = { container: 'node:20', start: 'node index.js', network: { mode: 'none' }, readiness: { protocol: 'none' } };
    for (const [label, code, extra] of cases) {
        const s = scenario(t);
        const manifest = { ...base, ...extra(s) };
        write(path.join(s.agentDir, 'manifest.json'), JSON.stringify(manifest));
        write(path.join(s.agentDir, 'hook.sh'), `#!/bin/sh\ntouch ${JSON.stringify(hookMarker(s))}\n`, 0o755);
        const steps = s.drive([...s.setup, ...(label === 'a host sandbox' ? [{ action: 'enable-sandbox' }] : []), { action: 'launch', delegated: true, label: 'launch' }],
            { delegatedLifecycle: s.option() });
        if (code.startsWith('PLOINKY_')) {
            assert.equal(steps.launch?.ok, false, `${label}: ${JSON.stringify(steps.launch)}`);
            assert.equal(steps.launch.serialized?.code, code, `${label}: ${JSON.stringify(steps.launch)}`);
        } else {
            assertRefused(steps.launch, code, label);
        }
        assert.equal(s.creates().length, 0, `${label}: zero engine create calls`);
        assert.equal(fs.existsSync(hookMarker(s)), false, `${label}: zero host hook runs`);
        assert.equal(fs.existsSync(path.join(s.root, 'fake-engine-pids')), false, `${label}: no host sandbox process`);
    }
});

test('launch without the option runs the same host hooks and renders privileged exactly as today', (t) => {
    const s = scenario(t);
    const markerFile = path.join(s.root, 'hook-ran');
    write(path.join(s.agentDir, 'manifest.json'), JSON.stringify({ container: 'node:20', start: 'node index.js', network: { mode: 'none' }, readiness: { protocol: 'none' },
        containerSecurity: { privileged: true }, profiles: { default: { preinstall: `touch ${JSON.stringify(markerFile)}` } } }));
    const steps = s.drive([...s.setup, { action: 'launch', delegated: false, label: 'launch' }], { delegatedLifecycle: s.option() });
    assertOk(steps.launch, 'control');
    assert.equal(fs.existsSync(markerFile), true, 'the preinstall hook ran');
    assert.ok(s.creates()[0].includes('--privileged'), 'privileged is rendered outside a Box (A3 baseline)');
});

test('A1: mcp-config.json is copied once without following a link; a link swapped in after create changes nothing', (t) => {
    const linked = scenario(t);
    fs.rmSync(path.join(linked.agentDir, 'mcp-config.json'));
    fs.symlinkSync(linked.foreign, path.join(linked.agentDir, 'mcp-config.json'));
    const refusedSteps = linked.drive([...linked.setup, { action: 'launch', delegated: true, label: 'launch' }], {
        // Admitted while it was a regular file.
        delegatedLifecycle: (() => {
            fs.rmSync(path.join(linked.agentDir, 'mcp-config.json'));
            fs.writeFileSync(path.join(linked.agentDir, 'mcp-config.json'), '{"tools":[{"name":"admitted"}]}\n');
            const value = linked.option();
            fs.rmSync(path.join(linked.agentDir, 'mcp-config.json'));
            fs.symlinkSync(linked.foreign, path.join(linked.agentDir, 'mcp-config.json'));
            return value;
        })(),
    });
    assertRefused(refusedSteps.launch, 'agent_source_changed', 'a link at the first copy');
    assert.equal(linked.creates().length, 0, 'no create');
    assert.equal(linked.workMcp(), null, 'no copy');

    for (const delegated of [true, false]) {
        const s = scenario(t);
        const steps = s.drive([...s.setup, { action: 'launch', delegated, label: 'launch' }], { swap: 'mcp', delegatedLifecycle: s.option() });
        assertOk(steps.launch, `delegated=${delegated}`);
        assert.equal(s.workMcp(), delegated ? '{"tools":[{"name":"admitted"}]}\n' : fs.readFileSync(s.foreign, 'utf8'),
            delegated ? 'the work-directory file keeps the admitted content' : 'the negative control copies through the link again, as today');
    }
});

test('restart and reinstall end to end: the admitted launch passes, a change after admission is refused before any drain or create', (t) => {
    for (const kind of ['restart', 'reinstall']) {
        const s = scenario(t);
        const option = s.option();
        const started = s.drive([...s.setup, { action: 'launch', delegated: false, label: 'start' }]);
        assertOk(started.start, `${kind}: initial start`);
        const before = { creates: s.creates().length, calls: s.engine.calls().length };
        const passed = s.drive([{ action: kind, delegated: true, label: kind }], { delegatedLifecycle: option });
        assertOk(passed[kind], `${kind} with unchanged sources`);
        assert.equal(s.creates().length, before.creates + 1, `${kind}: one new runtime`);
        assert.deepEqual([...new Set(s.codeMount())], [path.join(s.agentDir, 'code')], `${kind}: it binds the admitted code`);

        recreate(path.join(s.agentDir, 'code'));
        const createsBefore = s.creates().length;
        const callsBefore = s.engine.calls().length;
        const refused = s.drive([{ action: kind, delegated: true, label: kind }], { delegatedLifecycle: option });
        assertRefused(refused[kind], 'agent_source_changed', `${kind} after the code changed`);
        assert.equal(s.creates().length, createsBefore, `${kind}: zero create calls`);
        const mutating = s.engine.calls().slice(callsBefore).filter((call) => ['stop', 'kill', 'rm', 'create', 'start'].includes(call[0]));
        assert.deepEqual(mutating, [], `${kind}: nothing stopped, removed or created`);

        // The same manifest bytes behind a link: the launch would accept them,
        // only the at-use scope rule refuses (it separates the two layers).
        const fresh = s.option();
        const manifestFile = path.join(s.agentDir, 'manifest.json');
        const copy = path.join(s.ws, 'proj', 'manifest-copy.json');
        fs.copyFileSync(manifestFile, copy);
        fs.rmSync(manifestFile);
        fs.symlinkSync(copy, manifestFile);
        const linkedCalls = s.engine.calls().length;
        const linked = s.drive([{ action: kind, delegated: true, label: kind }], { delegatedLifecycle: fresh });
        assertRefused(linked[kind], 'agent_source_changed', `${kind} with manifest.json behind a link`);
        assert.deepEqual(s.engine.calls().slice(linkedCalls).filter((call) => ['stop', 'kill', 'rm', 'create', 'start'].includes(call[0])), [],
            `${kind}: manifest link: nothing stopped, removed or created`);
    }
});

test('A5: a refusal met after the drain keeps its own code, and the agent is left down', (t) => {
    const s = scenario(t);
    assertOk(s.drive([...s.setup, { action: 'launch', delegated: false, label: 'start' }]).start, 'initial start');
    const option = s.option();
    const createsBefore = s.creates().length;
    const steps = s.drive([{ action: 'restart', delegated: true, label: 'restart' }], { swapOnDrain: 'code', delegatedLifecycle: option });
    const route = JSON.parse(fs.readFileSync(path.join(s.ws, '.ploinky', 'routing.json'), 'utf8')).routes?.demo || null;
    const containers = Object.values(s.engine.state().containers).map((c) => ({ name: c.Name, status: c.State?.Status, exitCode: c.State?.ExitCode }));
    assertRefused(steps.restart, 'agent_source_changed', 'a change during the drain');
    assert.equal(route?.draining, true, 'the route stays drained: the agent is down (A5)');
    assert.deepEqual(containers, [], 'the host or none predecessor was removed by the drain and no successor exists');
    assert.equal(s.creates().length, createsBefore, 'no successor was created from the changed source');
});

test('the worker request end to end: re-checked under the lease, then restarted with the admitted paths', (t) => {
    const s = scenario(t);
    const started = s.drive([...s.setup, { action: 'launch', delegated: false, label: 'start' }]);
    assertOk(started.start, 'initial start');
    const option = s.option();
    const passed = s.drive([{ action: 'worker', kind: 'restart', delegated: true, label: 'worker' }], { delegatedLifecycle: option });
    assertOk(passed.worker, 'worker restart');
    assert.equal(passed.worker.value.containerName, CONTAINER);
    fs.writeFileSync(path.join(s.agentDir, 'manifest.json'), JSON.stringify({ container: 'node:20', start: 'node index.js', network: { mode: 'none' }, readiness: { protocol: 'none' },
        profiles: { default: { preinstall: 'true' } } }));
    const createsBefore = s.creates().length;
    const hooked = s.drive([{ action: 'worker', kind: 'restart', delegated: true, label: 'worker' }], { delegatedLifecycle: option });
    assertRefused(hooked.worker, 'host_hook_refused', 'a hook added after admission');
    assert.equal(s.creates().length, createsBefore, 'a hook added after admission: nothing created');
});

test('restart and reinstall refuse a host sandbox before any lock', (t) => {
    for (const kind of ['restart', 'reinstall']) {
        const s = scenario(t, { manifest: { container: 'node:20', start: 'node index.js', 'lite-sandbox': true, network: { mode: 'host' }, readiness: { protocol: 'none' } } });
        const option = s.option();
        const steps = s.drive([{ action: 'init-edge' }, { action: 'register', port: 8080, record: REGISTRATION }, { action: 'enable-sandbox' }, { action: kind, delegated: true, label: kind }], { delegatedLifecycle: option });
        assertRefused(steps[kind], 'runtime_unsupported', kind);
        assert.equal(fs.existsSync(path.join(s.ws, '.ploinky', 'running', 'maintenance')), false, `${kind}: no maintenance lock was taken`);
        assert.equal(fs.existsSync(path.join(s.root, 'fake-engine-pids')), false, `${kind}: no sandbox process`);
    }
});


const PROFILED = { container: 'node:20', start: 'node index.js', network: { mode: 'none' }, readiness: { protocol: 'none' }, profiles: { default: {} } };

test('a host hook written into the manifest after create is refused where the post-start lifecycle would run it', (t) => {
    for (const field of ['aftercreation', 'postinstall']) {
        for (const delegated of [true, false]) {
            const s = scenario(t, { manifest: PROFILED });
            const markerFile = path.join(s.root, 'hook-ran');
            write(path.join(s.agentDir, 'hook.sh'), `#!/bin/sh\ntouch ${JSON.stringify(markerFile)}\n`, 0o755);
            const steps = s.drive([...s.setup, { action: 'launch', delegated, label: 'launch' }], { swap: `hook-${field}`, delegatedLifecycle: s.option() });
            if (delegated) {
                assertRefused(steps.launch, 'host_hook_refused', `hosthook_${field} added after create`);
                assert.equal(fs.existsSync(markerFile), false, `hosthook_${field}: zero host hook runs`);
                assert.equal(s.creates().length, 1, `hosthook_${field}: the container was created`);
                assert.deepEqual(Object.keys(s.engine.state().containers), [], `hosthook_${field}: the created container was removed`);
            } else {
                // Without the option the hook runs on the controller; the start path then fails its own
                // generation check because the manifest changed, which is not what this control is about.
                assert.equal(fs.existsSync(markerFile), true, `hosthook_${field}: the negative control reaches and runs the hook: ${JSON.stringify(steps.launch)}`);
            }
        }
    }
});

test('a preinstall written after startAgentContainer compared the manifest is refused by the pre-container lifecycle', (t) => {
    for (const delegated of [true, false]) {
        const s = scenario(t, { manifest: PROFILED });
        const markerFile = path.join(s.root, 'hook-ran');
        const steps = s.drive([...s.setup, { action: 'launch', delegated, label: 'launch', hookAfterAdmission: 'preinstall', hookValue: `touch ${JSON.stringify(markerFile)}` }],
            { delegatedLifecycle: s.option() });
        if (delegated) {
            assertRefused(steps.launch, 'host_hook_refused', 'preinstall added after the byte comparison');
            assert.equal(fs.existsSync(markerFile), false, 'zero host hook runs');
            assert.equal(s.creates().length, 0, 'refused before create');
        } else {
            assert.equal(fs.existsSync(markerFile), true, `the negative control runs the late preinstall: ${JSON.stringify(steps.launch)}`);
        }
    }
});

test('a delegated launch that does not force the replacement is refused before any runtime work', (t) => {
    const s = scenario(t);
    const steps = s.drive([...s.setup, { action: 'launch', delegated: true, noForce: true, label: 'launch' }], { delegatedLifecycle: s.option() });
    assert.equal(steps.launch?.ok, false, JSON.stringify(steps.launch));
    assert.equal(steps.launch.serialized?.code, rules.DELEGATED_LIFECYCLE_OPTION_INVALID, JSON.stringify(steps.launch));
    assert.equal(s.creates().length, 0);
});

// The managed-network branch needs a real engine for its Router attestation, so
// its order is proven from the source: the delegated check runs inside the
// pre-start checkpoint, before the guard cleanup is prepared, and the managed
// transaction calls that checkpoint with the created container's inspect record
// before the engine `start`. Structural only; the host or none branch above is
// behavioural.
test('managed branch (structural): the before-start check precedes the guard cleanup and the engine start', () => {
    const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const manager = read('cli/sandbox/docker/agentServiceManager.js');
    const preStart = manager.slice(manager.indexOf('const preStartGeneratedRouterLaunch = ({ launch, record }) => {'));
    const body = preStart.slice(0, preStart.indexOf('\n    };'));
    assert.ok(body.length > 0, 'the managed pre-start checkpoint receives the inspect record');
    const check = body.indexOf('assertDelegatedBeforeRuntimeStart(record);');
    const guard = body.indexOf('prepareGuardMountpointCleanupBeforeStart();');
    assert.ok(check > 0 && guard > check, 'M2: the delegated check comes before the guard cleanup');
    assert.match(manager, /preStartLaunch: preStartGeneratedRouterLaunch,/);
    const lifecycle = read('cli/sandbox/networkLifecycle.js');
    assert.match(lifecycle, /beforeStart: preStartLaunch\n\s+\? \(context\) => preStartLaunch\(\{ \.\.\.context, launch \}\)/);
    const finalize = lifecycle.slice(lifecycle.indexOf('if (beforeStart) beforeStart({ plan, containerId: ownedContainerId, record: configured });'));
    assert.ok(finalize.indexOf("['start', ownedContainerId]") > 0, 'M3: beforeStart gets the configured inspect record, then the engine start runs');
});
