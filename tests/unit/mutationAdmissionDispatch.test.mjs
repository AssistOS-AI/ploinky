import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';

const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-admission-dispatch-')));
const variables = [
    'PLOINKY_WORKSPACE_ROOT',
    'PLOINKY_MASTER_KEY',
    'PLOINKY_RESERVATION_ID',
    'PLOINKY_RESERVATION_TOKEN_FILE',
    'PLOINKY_HOST_MUTATION_TOKEN',
];
const priorEnv = Object.fromEntries(variables.map(key => [key, process.env[key]]));
process.env.PLOINKY_WORKSPACE_ROOT = workspace;
process.env.PLOINKY_MASTER_KEY = '5'.repeat(64);
for (const key of variables.slice(2)) delete process.env[key];

const loadAdmission = () => import('../../cli/utils/runtime/mutationAdmission.mjs');
const leases = await import('../../cli/utils/runtime/maintenanceLocks.js');
const { getAgentContainerName } = await import('../../cli/sandbox/docker/common.js');
const { handleMarketplaceRoutes } = await import('../../cli/server/authHandlers/marketplaceRoutes.js');
const { runMarketplaceEnableWorker } = await import('../../cli/server/marketplaceEnableWorker.js');
const { runMarketplaceEnableRequest } = await import('../../cli/server/marketplaceEnableWorkerThread.js');
const { createMarketplaceRepositoryRunner } = await import('../../cli/server/marketplaceRepositoryWorker.mjs');
const { executeRepositoryTransaction } = await import('../../cli/server/marketplaceRepositoryWorkerThread.mjs');
const { runUpdateCommand } = await import('../../cli/commands/updateCommand.js');
const { mintAdminCsrfToken } = await import('../../cli/server/adminControlSecurity.js');
const { mintSessionJwt, getSession, isAdminUser } = await import('../../cli/server/auth/localService.js');
const { createCloudflaredRouterIntegration, startCloudflarePublicationRuntime } = await import('../../ploinky-box/cloudflared/index.mjs');
const { policy } = await import('../../cli/server/policy/index.js');
const { PolicyCommandInvoker } = await import('../../cli/server/policy/PolicyCommandInvoker.js');
const { PolicyCommandRegistry } = await import('../../cli/server/policy/PolicyCommandRegistry.js');
const { McpPolicySetCommand } = await import('../../cli/server/policy/commands/mcpPolicyCommands.js');
const { initializeFreshEdgeRoutingSources } = await import('../../cli/sandbox/edgeGeneration.js');
const { monitorTick, performContainerRestart } = await import('../../cli/server/containerMonitor.js');

const adminSession = mintSessionJwt({ id: 'local:admin', roles: ['admin'] }, 1, { channel: 'cli' });
const leaseFile = path.join(workspace, '.ploinky/running/workspace-start.json');
const reservationFile = path.join(workspace, '.ploinky/data/mutation-reservation.json');
const registryFile = path.join(workspace, '.ploinky/agents.json');
const beta = getAgentContainerName('beta', 'liveFixture');
const reservedCode = 'PLOINKY_WORKSPACE_MUTATION_RESERVED';

test.after(() => {
    for (const [key, value] of Object.entries(priorEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
});

function request(body, { prefer } = {}) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = body ? 'POST' : 'GET';
    req.headers = { host: 'localhost', origin: 'http://localhost', cookie: `ploinky_jwt=${adminSession}` };
    req.session = getSession(adminSession);
    if (prefer) req.headers.prefer = prefer;
    req.headers['x-ploinky-csrf-token'] = mintAdminCsrfToken({ req, sessionId: adminSession });
    return req;
}

function response() {
    return Object.assign(new EventEmitter(), {
        setHeader() {},
        writeHead(status) { this.status = status; },
        end(json) { this.body = JSON.parse(json); this.writableEnded = true; },
    });
}

function exposeCarrier(carrier) {
    process.env.PLOINKY_RESERVATION_ID = carrier.reservationId;
    process.env.PLOINKY_RESERVATION_TOKEN_FILE = carrier.tokenFile;
}

async function marketplace(resource, body, options = {}) {
    const res = response();
    const start = performance.now();
    const handled = await handleMarketplaceRoutes(request(body, options), res,
        new URL(`http://localhost/api/marketplace/${resource}`), {
            agentListOptions: { registry: {}, summaries: [], runtimeEntries: [], noWaitStates: new Map() },
            ...options,
        });
    assert.equal(handled, true);
    return { ...res, elapsed: performance.now() - start };
}

test('Marketplace mutation dispatch returns 409 within 500 ms even while the owner holds a lease', async () => {
    const admission = await loadAdmission();
    const carrier = await admission.acquireReservation({ kind: 'workflow', runId: 'dispatch-router' });
    exposeCarrier(carrier);
    const lease = leases.createWorkspaceMutationLease({ operation: 'workspace-start' });
    let workers = 0;
    const workerOptions = {
        repositoryWorkerEligibility: () => true,
        repositoryWorker: async () => { workers++; throw new Error('worker must not launch'); },
        enableAgentAction: async () => { workers++; throw new Error('enable must not dispatch'); },
    };
    try {
        const [listing, install, prepare] = await Promise.all([
            marketplace('agents'),
            marketplace('repos', { action: 'install', entries: [] }),
            marketplace('repos', { action: 'install_repo', url: './no-repo' }, workerOptions),
        ]);
        const remove = await marketplace('repos', { action: 'remove', paths: [] });
        const uninstall = await marketplace('repos', { action: 'uninstall_repo', target: 'liveFixture' }, workerOptions);
        const enableBody = { action: 'enable_agent', agentRef: 'liveFixture/beta' };
        const enable = await marketplace('agents', enableBody, workerOptions);
        const enableAsync = await marketplace('agents', enableBody, { ...workerOptions, prefer: 'respond-async' });
        const disable = await marketplace('agents', { action: 'disable_agent', agentRef: 'liveFixture/beta' });
        for (const mutation of [install, prepare, remove, uninstall, enable, enableAsync, disable]) {
            assert.equal(mutation.status, 409, JSON.stringify(mutation.body));
            assert.equal(mutation.body.error, 'operation_reserved');
        }
        for (const mutation of [install, prepare]) {
            assert.ok(mutation.elapsed < 500, `reservation response took ${mutation.elapsed} ms`);
        }
        assert.equal(listing.status, 200);
        assert.deepEqual(listing.body.marketplace.agents, []);
        assert.ok(listing.elapsed < 500, `read response took ${listing.elapsed} ms`);
        assert.equal(workers, 0);
        assert.equal(JSON.parse(fs.readFileSync(leaseFile)).token, lease.token);
    } finally {
        assert.equal(leases.releaseWorkspaceMutationLease(lease), true);
        assert.equal(admission.releaseReservation({ carrier }).released, true);
        for (const key of variables.slice(2)) delete process.env[key];
    }
});

test('a reservation published during repository dispatch prevents supervise and worker writes', async () => {
    const admission = await loadAdmission();
    let carrier;
    const runner = createMarketplaceRepositoryRunner({
        observer: {
            async scan() {
                carrier = await admission.acquireReservation({ kind: 'workflow', runId: 'dispatch-repository' });
                exposeCarrier(carrier);
                return { complete: true, records: [{ pid: process.pid }] };
            },
        },
        resolveExecutable: async value => value,
        spawnProcess: () => assert.fail('a reserved repository request must not spawn its supervisor'),
        diagnosticSink() {},
    });
    try {
        const body = { action: 'install_repo', url: './no-repo' };
        const result = await marketplace('repos', body, {
            repositoryWorkerEligibility: () => true, repositoryWorker: options => runner.run(options),
        });
        assert.equal(result.status, 409);
        assert.equal(result.body.error, 'operation_reserved');
        assert.equal(runner.snapshot().recoveryDebt, false);
        const messages = [];
        const transaction = await executeRepositoryTransaction({
            operation: body, operationId: 'fixture-repository', deadline: Date.now() + 5_000,
        }, {
            send: message => messages.push(message.type),
            settle: async () => {},
            authorize: async () => assert.fail('the reserved repository worker must not reach authorization'),
            prepareInstall: async () => assert.fail('the reserved repository worker must not prepare an installer'),
            install: async () => assert.fail('the reserved repository worker must not install'),
        });
        assert.equal(transaction.error.code, reservedCode);
        assert.deepEqual(messages, ['barrier']);
    } finally {
        assert.deepEqual(await runner.shutdown(), { ok: true });
        if (carrier) assert.equal(admission.releaseReservation({ carrier }).released, true);
        for (const key of variables.slice(2)) delete process.env[key];
    }
});

test('a held admission lock is refused within 500 ms and leaves no provisional Marketplace lease', async () => {
    const lock = path.join(workspace, '.ploinky/data/admission.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '{}', { flag: 'wx', mode: 0o600 });
    try {
        const result = await marketplace('repos', { action: 'install', entries: [] });
        assert.equal(result.status, 503, JSON.stringify(result.body));
        assert.equal(result.body.error, 'admission_unavailable');
        assert.ok(result.elapsed >= 80, 'the Router must give a brief lock time to clear');
        assert.ok(result.elapsed < 500, `reservation response took ${result.elapsed} ms`);
        assert.equal(fs.existsSync(leaseFile), false);
    } finally {
        fs.unlinkSync(lock);
    }
});

test('Router policy bootstrap waits for workspace start, consumes boot authority and leaves HTTP writes refused', async () => {
    const admission = await loadAdmission();
    const { bootstrapRouterPolicy } = await import('../../cli/server/routerPolicyBootstrap.mjs');
    const { paths } = initializeFreshEdgeRoutingSources({ workspaceRoot: workspace });
    const agentDir = path.join(workspace, 'fixture-agent');
    fs.mkdirSync(agentDir);
    fs.writeFileSync(path.join(agentDir, 'mcp-config.json'), JSON.stringify({ tools: [{ name: 'read', tags: [] }] }));
    const carrier = await admission.acquireReservation({ kind: 'workflow', runId: 'dispatch-policy' });
    exposeCarrier(carrier);
    process.env.PLOINKY_HOST_MUTATION_TOKEN = 'e'.repeat(64);
    const startLease = leases.createWorkspaceMutationLease({ operation: 'workspace-start' });
    let routesRead = false;
    const pending = bootstrapRouterPolicy({
        toolPolicy: policy.mcpToolPolicy,
        loadRoutes: () => {
            assert.equal(leases.heldWorkspaceMutationLease()?.operation, 'policy-bootstrap');
            routesRead = true;
            return { beta: { hostPath: agentDir } };
        },
    });
    try {
        for (const key of variables.slice(2)) assert.equal(process.env[key], undefined);
        assert.equal(routesRead, false, 'the owner start has yet to publish its routes');
        const invoker = new PolicyCommandInvoker({
            registry: new PolicyCommandRegistry().register(new McpPolicySetCommand({ repository: policy.repository })),
            auditLog: { record() {} }, getSession, isAdminUser, allowLocalSession: () => true,
        });
        const res = response();
        const before = fs.readFileSync(paths.policyFile);
        await invoker.handle(request({ command: 'mcp.policy.set', agent: 'beta', tool: 'read', access: 'admin' }), res);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.error.code, 'operation_reserved');
        assert.deepEqual(fs.readFileSync(paths.policyFile), before);
    } finally {
        assert.equal(leases.releaseWorkspaceMutationLease(startLease), true);
        try {
            assert.deepEqual(await pending, { added: 1 });
            assert.equal(routesRead, true);
            assert.equal(policy.repository.getMcpToolEntry('beta', 'read').access, 'authenticated');
        } finally {
            assert.equal(admission.releaseReservation({ carrier }).released, true);
        }
    }
});

test('Cloudflare retries the exact boot publication under its owner and clears authority after success', async () => {
    const admission = await loadAdmission();
    const { takeRouterBootstrapAuthority } = await import('../../cli/server/routerPolicyBootstrap.mjs');
    const carrier = await admission.acquireReservation({ kind: 'workflow', runId: 'dispatch-publication' });
    exposeCarrier(carrier);
    process.env.PLOINKY_HOST_MUTATION_TOKEN = 'f'.repeat(64);
    const startLease = leases.createWorkspaceMutationLease({ operation: 'workspace-start' });
    const generation = {
        desired: { hosts: {} },
    };
    let selected = { selector: {
        generation: `sha256:${'a'.repeat(64)}`, activationId: 'boot-generation', publicationState: 'ready',
    }, generation };
    let runtime;
    const reconciled = [];
    let commitActivation;
    let markReady;
    const ready = new Promise(resolve => { markReady = resolve; });
    const integration = createCloudflaredRouterIntegration({
        runtimeFactory: (options) => {
            runtime = startCloudflarePublicationRuntime({
                ...options, workspaceRoot: workspace, statusFile: path.join(workspace, 'test-cloudflare.json'),
                pollIntervalMs: 60_000, retryInitialDelayMs: 5,
                loadActive: () => selected,
                routeCoordinatorFactory: ({ onCommit }) => {
                    commitActivation = onCommit;
                    return {};
                },
                controllerFactory: () => ({
                    async reconcile(input, { reason }) {
                        reconciled.push({ generation: input.configurationGeneration, reason });
                        if (reconciled.length === 1) {
                            selected.selector = { ...selected.selector, activationId: 'boot-retry', publicationState: 'error' };
                            commitActivation(selected.selector.activationId, selected.selector);
                            throw new Error('retryable Cloudflare startup fixture');
                        }
                        markReady();
                    },
                    getStatus: () => ({}),
                    stop: async () => {},
                }),
            });
            return runtime;
        },
    });
    let held = true;
    try {
        integration.markPrivateListenerReady();
        integration.markPublicListenerReady({ bootstrapAuthority: takeRouterBootstrapAuthority() });
        for (const key of variables.slice(2)) assert.equal(process.env[key], undefined);
        await runtime.scan();
        assert.deepEqual(reconciled, []);
        assert.equal(leases.releaseWorkspaceMutationLease(startLease), true);
        held = false;
        await runtime.scan();
        let timer;
        try {
            await Promise.race([ready, new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('the boot publication did not retry')), 2_000);
            })]);
            await new Promise(resolve => setImmediate(resolve));
        } finally { clearTimeout(timer); }
        const bootGeneration = selected.selector.generation;
        assert.deepEqual(reconciled, [
            { generation: bootGeneration, reason: 'selected-edge-generation' },
            { generation: bootGeneration, reason: 'selected-edge-generation-retry' },
        ]);
        assert.equal(fs.existsSync(leaseFile), false);
        // A later activation cannot borrow ambient credentials or reuse the
        // first boot's authority, even with the same live reservation.
        exposeCarrier(carrier);
        selected = { selector: {
            ...selected.selector, activationId: 'later-generation', generation: `sha256:${'b'.repeat(64)}`,
        }, generation };
        await runtime.scan();
        assert.equal(reconciled.length, 2);
        assert.equal(admission.releaseReservation({ carrier }).released, true);
        await runtime.scan();
        assert.equal(reconciled.at(-1).generation, selected.selector.generation);
        assert.equal(reconciled.length, 3);
    } finally {
        if (held) assert.equal(leases.releaseWorkspaceMutationLease(startLease), true);
        await integration.stop();
        if (admission.showReservation()?.id === carrier.reservationId) admission.releaseReservation({ carrier });
        for (const key of variables.slice(2)) delete process.env[key];
    }
});

const runNode = promisify(execFile);
async function enableChild(ref, { reservationId, tokenFile }, { alias = '', replacementRegistry } = {}) {
    const env = { ...process.env, PLOINKY_RESERVATION_ID: reservationId, PLOINKY_RESERVATION_TOKEN_FILE: tokenFile };
    const agentsModule = new URL('../../cli/utils/agents.js', import.meta.url).href;
    const script = `
        import fs from 'node:fs';
        const replacement = ${JSON.stringify(replacementRegistry)};
        if (replacement) {
            const write = fs.writeFileSync;
            fs.writeFileSync = function (file, ...args) {
                const result = write.call(this, file, ...args);
                if (file === ${JSON.stringify(leaseFile)} && args[1]?.flag === 'wx') {
                    write.call(this, ${JSON.stringify(registryFile)}, JSON.stringify(replacement));
                }
                return result;
            };
        }
        const { enableAgent } = await import(${JSON.stringify(agentsModule)});
        try {
            await enableAgent(process.argv[1], undefined, undefined, process.argv[2] || undefined);
        } catch ({ code, message }) {
            console.log(JSON.stringify({ code, message }));
            process.exitCode = 1;
        }
    `;
    try {
        await runNode(process.execPath, ['--input-type=module', '-e', script, ref, alias], { env, cwd: workspace, timeout: 5_000 });
        assert.fail('fixture enable should end in an error');
    } catch (error) {
        assert.equal(error.code, 1, error.stderr || error.message);
        return JSON.parse(error.stdout.trim().split('\n').at(-1));
    }
}

test('Router worker authority cannot borrow an inherited pair, while CLI children are scoped to the exact instance', async () => {
    const admission = await loadAdmission();
    const repoPath = path.join(workspace, '.ploinky/repos/liveFixture');
    for (const agent of ['beta', 'outside']) {
        const agentDir = path.join(repoPath, agent);
        fs.mkdirSync(agentDir, { recursive: true });
        fs.writeFileSync(path.join(agentDir, 'manifest.json'), '{');
    }
    const carrier = await admission.acquireReservation({ kind: 'agent-update', opId: 'dispatch-enable', instanceSet: [beta] });
    exposeCarrier(carrier);
    try {
        await assert.rejects(runMarketplaceEnableWorker({ agentRef: 'liveFixture/beta' }, { timeoutMs: 5_000 }), { code: reservedCode });
        await assert.rejects(runMarketplaceEnableRequest({ agentRef: 'liveFixture/beta', callerClass: 'cli' }), { code: reservedCode });
        assert.equal(fs.existsSync(leaseFile), false);
        const allowed = await enableChild('liveFixture/beta', carrier);
        assert.match(allowed.message, /JSON|property name|Unexpected end/i);
        const denied = await enableChild('liveFixture/outside', carrier);
        assert.equal(denied.code, reservedCode);
        assert.equal(fs.existsSync(leaseFile), false);
    } finally {
        assert.equal(admission.releaseReservation({ carrier }).released, true);
        for (const key of variables.slice(2)) delete process.env[key];
    }
    const next = await admission.acquireReservation({ kind: 'agent-update', opId: 'dispatch-successor', instanceSet: [beta] });
    try {
        assert.equal((await enableChild('liveFixture/beta', carrier)).code, reservedCode);
    } finally {
        assert.equal(admission.releaseReservation({ carrier: next }).released, true);
    }
});

test('child enable uses the resolved name, alias and staged registry key, and detects target drift after lease publication', async () => {
    const admission = await loadAdmission();
    const staged = `${beta}__candidate_0123456789ab`;
    const alias = 'alternate';
    const aliasInstance = getAgentContainerName(alias, 'liveFixture');
    const unboundAlias = getAgentContainerName('unbound', 'liveFixture');
    const stagedRecord = { type: 'agent', agentName: 'beta', repoName: 'liveFixture' };
    for (const agent of ['beta', 'outside']) {
        const fixture = path.join(workspace, '.ploinky/repos/liveFixture', agent);
        fs.mkdirSync(fixture, { recursive: true });
        fs.writeFileSync(path.join(fixture, 'manifest.json'), '{');
    }
    fs.writeFileSync(registryFile, JSON.stringify({
        [staged]: stagedRecord,
        [beta]: stagedRecord,
        [aliasInstance]: { ...stagedRecord, alias },
    }));
    const canonicalOnly = await admission.acquireReservation({ kind: 'agent-update', opId: 'dispatch-canonical', instanceSet: [beta] });
    try {
        assert.equal((await enableChild('liveFixture/beta', canonicalOnly)).code, reservedCode);
    } finally {
        assert.equal(admission.releaseReservation({ carrier: canonicalOnly }).released, true);
    }
    const carrier = await admission.acquireReservation({
        kind: 'agent-update', opId: 'dispatch-exact', instanceSet: [staged, beta, aliasInstance, unboundAlias],
    });
    try {
        assert.match((await enableChild('beta', carrier)).message, /JSON|Unexpected end/i);
        assert.match((await enableChild('beta', carrier, { alias })).message, /JSON|Unexpected end/i);
        assert.equal((await enableChild('liveFixture/outside', carrier, { alias: 'beta' })).code, reservedCode);
        assert.equal((await enableChild('liveFixture/outside', carrier, { alias })).code, reservedCode);
        assert.equal((await enableChild('liveFixture/beta', carrier, { alias: 'unbound' })).code, reservedCode);
        assert.equal((await enableChild('beta', carrier, { alias: 'outside' })).code, reservedCode);
        const drifted = await enableChild('beta', carrier, {
            alias, replacementRegistry: { [aliasInstance]: { ...stagedRecord, agentName: 'outside', alias } },
        });
        assert.equal(drifted.code, 'PLOINKY_RUNTIME_INPUT_CHANGED');
        assert.equal(fs.existsSync(leaseFile), false);
        const { enableAgent } = await import('../../cli/utils/agents.js');
        exposeCarrier(carrier);
        await assert.rejects(enableAgent('liveFixture/beta', undefined, undefined, 'unbound'), /JSON|Unexpected end/i);
    } finally {
        assert.equal(admission.releaseReservation({ carrier }).released, true);
        for (const key of variables.slice(2)) delete process.env[key];
    }
});

test('transient dependency preparation is scoped to its exact runtime registration', async () => {
    const admission = await loadAdmission();
    const carrier = await admission.acquireReservation({ kind: 'agent-update', opId: 'dispatch-dependency', instanceSet: [beta] });
    const dependencyModule = new URL('../../cli/utils/dependencies/store/runtimeDependencies.mjs', import.meta.url).href;
    const script = `
        const { resolveDependencyLease } = await import(${JSON.stringify(dependencyModule)});
        try {
            resolveDependencyLease(null, { instance: process.argv[1] }).release();
            process.stdout.write('admitted');
        } catch ({ code }) {
            process.stdout.write(String(code));
        }
    `;
    const env = { ...process.env, PLOINKY_RESERVATION_ID: carrier.reservationId, PLOINKY_RESERVATION_TOKEN_FILE: carrier.tokenFile };
    try {
        for (const [instance, expected] of [[beta, 'admitted'], ['outside', reservedCode], ['', reservedCode]]) {
            const { stdout } = await runNode(process.execPath, ['--input-type=module', '-e', script, instance], { env, cwd: workspace, timeout: 5_000 });
            assert.equal(stdout, expected);
            assert.equal(fs.existsSync(leaseFile), false);
        }
    } finally {
        assert.equal(admission.releaseReservation({ carrier }).released, true);
    }
});

test('update preserves the reservation timeout reason and ID', async () => {
    const admission = await loadAdmission();
    const carrier = await admission.acquireReservation({ kind: 'workflow', runId: 'dispatch-timeout' });
    try {
        const update = await runUpdateCommand([], { leaseWaitMs: 0, insideBox: false, log() {}, error() {},
            handlers: { updateAllRepos: () => assert.fail('update must not reach repository operations') } });
        assert.equal(update.records.at(-1).code, 'workspace_mutation_lock_timeout');
        assert.deepEqual(update.records.at(-1).details, { reason: 'reserved', reservationId: carrier.reservationId });
    } finally {
        assert.equal(admission.releaseReservation({ carrier }).released, true);
    }
});

test('Watchdog logs the deferral for a crashed agent during both live and recovery-required reservations', async () => {
    const admission = await loadAdmission();
    const carrier = await admission.acquireReservation({ kind: 'workflow', runId: 'dispatch-watchdog' });
    exposeCarrier(carrier);
    try {
        for (const phase of ['acquired', 'recovery-required']) {
            if (phase === 'recovery-required') {
                admission.advanceReservation('mutating', { carrier });
                assert.equal(admission.releaseReservation({ carrier }).phase, phase);
            }
            assert.equal(JSON.parse(fs.readFileSync(reservationFile)).phase, phase);
            const logs = [];
            const target = {
                type: 'agent', containerName: beta, agentName: 'beta', repoName: 'liveFixture', isRestarting: true,
            };
            const monitor = {
                log: (_level, event, data) => logs.push({ event, data }),
                isShuttingDown: () => false,
                syncManagedContainers: () => assert.fail('the monitor must defer while the reservation is active'),
                createWorkspaceMutationLease: () => assert.fail('the Watchdog must not attempt to restart'),
                targets: new Map([[beta, target]]),
            };
            monitorTick(monitor);
            await performContainerRestart(monitor, target, 'not_running');
            assert.equal(target.isRestarting, false);
            const deferred = logs.find(entry => entry.event === 'container_restart_deferred_reservation'
                && entry.data.container === beta);
            assert.equal(deferred?.data.reason, phase === 'acquired' ? 'reserved' : phase);
        }
    } finally {
        for (const key of variables.slice(2)) delete process.env[key];
    }
});
