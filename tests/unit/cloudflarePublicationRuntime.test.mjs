import '../helpers/isolatedWorkspaceRoot.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    createEdgePublicationRouteCoordinator,
    createExternalHostnameProbe,
    releaseExactPublicationLease,
    startCloudflarePublicationRuntime,
} from '../../ploinky-box/cloudflared/runtime.mjs';
import * as publicationPlan from '../../ploinky-box/cloudflared/publicationPlan.mjs';
import * as edgeGeneration from '../../cli/sandbox/edgeGeneration.js';
import { makeWorld } from './hardwareAvailabilityResolverFixtures.mjs';

const GENERATION = `sha256:${'a'.repeat(64)}`;

test('publication release keeps retrying its exact live lease until removal succeeds', async () => {
    const lease = {
        token: 'exact-publication-token',
        operation: 'cloudflare-publication:exact-activation',
    };
    const audits = [];
    const sleeps = [];
    let attempts = 0;
    let current = lease;

    const released = await releaseExactPublicationLease(lease, {
        releaseWorkspaceLease(candidate) {
            assert.equal(candidate, lease);
            attempts += 1;
            if (attempts < 3) return false;
            current = null;
            return true;
        },
        inspectWorkspaceLease() {
            return current
                ? { active: true, lock: current }
                : { active: false, lock: null };
        },
        audit(event, value) { audits.push({ event, value }); },
        retryDelayMs: 7,
        sleep: async (delayMs) => { sleeps.push(delayMs); },
    });

    assert.equal(released, true);
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [7, 7]);
    assert.deepEqual(audits, [
        {
            event: 'cloudflare-workspace-lease-release-deferred',
            value: {
                operation: 'cloudflare-publication:exact-activation',
                failures: 1,
            },
        },
        {
            event: 'cloudflare-workspace-lease-release-recovered',
            value: {
                operation: 'cloudflare-publication:exact-activation',
                failures: 2,
            },
        },
    ]);
});

test('publication release never removes a replacement workspace lease', async () => {
    const lease = {
        token: 'completed-publication-token',
        operation: 'cloudflare-publication:completed-activation',
    };
    let attempts = 0;
    let slept = false;
    const released = await releaseExactPublicationLease(lease, {
        releaseWorkspaceLease() {
            attempts += 1;
            return false;
        },
        inspectWorkspaceLease() {
            return {
                active: true,
                lock: { token: 'replacement-token' },
            };
        },
        sleep: async () => { slept = true; },
    });

    assert.equal(released, true);
    assert.equal(attempts, 1);
    assert.equal(slept, false);
});

test('edge publication coordinator commits only exact captured desired semantics and states', async () => {
    const desired = { hosts: {} };
    const calls = [];
    const committed = [];
    const edgeOps = {
        load() {
            return {
                selector: { generation: GENERATION },
                generation: { desired },
            };
        },
        inactivate(reason) { calls.push(['inactivate', reason]); },
        apply(options) {
            calls.push(['apply', options.publicationState, options.expectedGeneration]);
            return {
                selector: { generation: GENERATION, activationId: 'activation-ready' },
                generation: { desired },
            };
        },
    };
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
        onCommit: (id) => committed.push(id),
    });
    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'test' });
    await coordinator.commit({
        mode: 'local-only',
        publicationState: 'ready',
        configurationGeneration: GENERATION,
        hosts: {},
    });
    assert.deepEqual(calls, [['inactivate', 'test'], ['apply', 'ready', GENERATION]]);
    assert.deepEqual(committed, ['activation-ready']);
    await assert.rejects(() => coordinator.commit({
        mode: 'cloudflare',
        publicationState: 'ready',
        configurationGeneration: GENERATION,
        hosts: {},
    }), /does not match captured desired semantics/);
});

test('edge publication coordinator retries only a busy pre-mutation apply and commits once', async () => {
    const desired = { hosts: {} };
    const busy = Object.assign(new Error('edge generation apply is already in progress'), {
        code: 'EDGE_GENERATION_BUSY',
    });
    const calls = [];
    const waits = [];
    const committed = [];
    let applyAttempts = 0;
    const edgeOps = {
        load() {
            return {
                selector: { generation: GENERATION },
                generation: { desired },
            };
        },
        inactivate(reason) { calls.push(['inactivate', reason]); },
        apply(options) {
            applyAttempts += 1;
            calls.push(['apply', options.publicationState, options.expectedGeneration]);
            if (applyAttempts < 3) throw busy;
            return {
                selector: { generation: GENERATION, activationId: 'activation-ready' },
                generation: { desired },
            };
        },
    };
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
        edgeApplyBusyRetryAttempts: 3,
        edgeApplyBusyRetryDelayMs: 7,
        sleep: async (delayMs) => { waits.push(delayMs); },
        onCommit: (id) => committed.push(id),
    });

    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'test' });
    await coordinator.commit({
        mode: 'local-only',
        publicationState: 'ready',
        configurationGeneration: GENERATION,
        hosts: {},
    });

    assert.equal(applyAttempts, 3);
    assert.deepEqual(waits, [7, 7]);
    assert.deepEqual(
        calls.filter(([operation]) => operation === 'inactivate'),
        [['inactivate', 'test']],
        'a transient busy apply must not trigger fail-closed inactivation',
    );
    assert.deepEqual(committed, ['activation-ready']);
});

test('edge publication coordinator fails closed after bounded busy retries', async () => {
    const desired = { hosts: {} };
    const busy = Object.assign(new Error('edge generation apply is already in progress'), {
        code: 'EDGE_GENERATION_BUSY',
    });
    const inactivations = [];
    let applyAttempts = 0;
    let waits = 0;
    const edgeOps = {
        load() {
            return {
                selector: { generation: GENERATION },
                generation: { desired },
            };
        },
        inactivate(reason) { inactivations.push(reason); },
        apply() {
            applyAttempts += 1;
            throw busy;
        },
    };
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
        edgeApplyBusyRetryAttempts: 3,
        edgeApplyBusyRetryDelayMs: 0,
        sleep: async () => { waits += 1; },
    });

    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'test' });
    await assert.rejects(
        coordinator.commit({
            mode: 'local-only',
            publicationState: 'ready',
            configurationGeneration: GENERATION,
            hosts: {},
        }),
        (error) => error === busy,
    );
    assert.equal(applyAttempts, 3);
    assert.equal(waits, 2);
    assert.deepEqual(inactivations, ['test', 'publication-commit-failed']);
});

test('edge publication coordinator does not retry generation or connector identity drift', async () => {
    const desired = {
        cloudflare: { tunnelTokenSecret: 'publication/cloudflare-connector' },
        hosts: { 'app.example.test': { routeKey: 'app' } },
    };
    const changedDesired = {
        cloudflare: { tunnelTokenSecret: 'publication/different-connector' },
        hosts: desired.hosts,
    };
    const busy = Object.assign(new Error('edge generation apply is already in progress'), {
        code: 'EDGE_GENERATION_BUSY',
    });
    let applyAttempts = 0;
    let waits = 0;
    const inactivations = [];
    const edgeOps = {
        load() {
            return {
                selector: { generation: GENERATION },
                generation: { desired },
            };
        },
        inactivate(reason) { inactivations.push(reason); },
        apply() {
            applyAttempts += 1;
            if (applyAttempts === 1) throw busy;
            return {
                selector: { generation: GENERATION, activationId: 'activation-drifted' },
                generation: { desired: changedDesired },
            };
        },
    };
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
        edgeApplyBusyRetryAttempts: 5,
        sleep: async () => { waits += 1; },
    });

    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'test' });
    await assert.rejects(
        coordinator.commit({
            mode: 'cloudflare',
            publicationState: 'ready',
            configurationGeneration: GENERATION,
            hosts: desired.hosts,
        }),
        /edge sources changed before publication commit/,
    );
    assert.equal(applyAttempts, 2);
    assert.equal(waits, 1);
    assert.deepEqual(inactivations, ['test', 'publication-commit-failed']);
});

test('edge publication coordinator fails immediately when a busy retry observes generation drift', async () => {
    const desired = { hosts: {} };
    const busy = Object.assign(new Error('edge generation apply is already in progress'), {
        code: 'EDGE_GENERATION_BUSY',
    });
    const race = Object.assign(new Error('edge routing sources no longer match'), {
        code: 'EDGE_GENERATION_RACE',
    });
    let applyAttempts = 0;
    let waits = 0;
    const edgeOps = {
        load() {
            return {
                selector: { generation: GENERATION },
                generation: { desired },
            };
        },
        inactivate() {},
        apply(options) {
            assert.equal(options.expectedGeneration, GENERATION);
            applyAttempts += 1;
            if (applyAttempts === 1) throw busy;
            throw race;
        },
    };
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
        edgeApplyBusyRetryAttempts: 5,
        sleep: async () => { waits += 1; },
    });

    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'test' });
    await assert.rejects(
        coordinator.commit({
            mode: 'local-only',
            publicationState: 'ready',
            configurationGeneration: GENERATION,
            hosts: {},
        }),
        (error) => error === race,
    );
    assert.equal(applyAttempts, 2);
    assert.equal(waits, 1);
});

test('edge publication coordinator commit does not clobber a newer generation on EDGE_GENERATION_RACE', async () => {
    const desired = { hosts: {} };
    const race = Object.assign(new Error('edge routing sources no longer match'), { code: 'EDGE_GENERATION_RACE' });
    const inactivations = [];
    const edgeOps = {
        load: () => ({ selector: { generation: GENERATION }, generation: { desired } }),
        inactivate: (reason, options) => { inactivations.push({ reason, options }); },
        apply: () => { throw race; },
    };
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'test' });
    await assert.rejects(
        coordinator.commit({ mode: 'local-only', publicationState: 'ready', configurationGeneration: GENERATION, hosts: {} }),
        error => error === race,
    );
    assert.deepEqual(inactivations.map(e => e.reason), ['test']);
});

test('edge publication coordinator permits error only for the exact captured Cloudflare generation', async () => {
    const hosts = {
        'app.example.test': {
            agent: 'repo/app',
        },
    };
    const desired = {
        cloudflare: {
            tunnelTokenSecret: 'publication/cloudflare-connector',
        },
        hosts,
    };
    const applied = [];
    const edgeOps = {
        load() {
            return {
                selector: { generation: GENERATION },
                generation: { desired },
            };
        },
        inactivate() {},
        apply(options) {
            applied.push(options);
            return {
                selector: { generation: GENERATION, activationId: 'activation-error' },
                generation: { desired },
            };
        },
    };
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
    });
    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'test' });
    await coordinator.commit({
        mode: 'cloudflare',
        publicationState: 'error',
        configurationGeneration: GENERATION,
        hosts,
    });
    assert.equal(applied.at(-1).publicationState, 'error');

    await assert.rejects(() => coordinator.commit({
        mode: 'cloudflare',
        publicationState: 'error',
        configurationGeneration: `sha256:${'b'.repeat(64)}`,
        hosts,
    }), /outside its captured immutable generation/);
    await assert.rejects(() => coordinator.commit({
        mode: 'local-only',
        publicationState: 'error',
        configurationGeneration: GENERATION,
        hosts,
    }), /does not match captured desired semantics/);
    await assert.rejects(() => coordinator.commit({
        mode: 'cloudflare',
        publicationState: 'error',
        configurationGeneration: GENERATION,
        hosts: {},
    }), /does not match captured desired semantics/);
});

test('edge publication coordinator commits API-managed empty hosts as local-only teardown', async () => {
    const desired = {
        cloudflare: {
            accountId: 'account',
            zoneId: 'zone',
            tunnelName: 'qa',
            apiTokenSecret: 'publication/cloudflare-api',
            deleteTunnelOnTeardown: true,
        },
        hosts: {},
    };
    const applied = [];
    const edgeOps = {
        load() {
            return {
                selector: { generation: GENERATION },
                generation: { desired },
            };
        },
        inactivate() {},
        apply(options) {
            applied.push(options);
            return {
                selector: { generation: GENERATION, activationId: 'activation-local-only' },
                generation: { desired },
            };
        },
    };
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
    });

    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'teardown' });
    await coordinator.commit({
        mode: 'local-only',
        publicationState: 'ready',
        configurationGeneration: GENERATION,
        hosts: {},
    });

    assert.equal(applied.at(-1).publicationState, 'ready');
});

test('edge publication coordinator rejects error for a captured local-only generation', async () => {
    const desired = { hosts: {} };
    const edgeOps = {
        load() {
            return {
                selector: { generation: GENERATION },
                generation: { desired },
            };
        },
        inactivate() {},
        apply() { assert.fail('local-only error must not apply'); },
    };
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
    });
    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'test' });
    await assert.rejects(() => coordinator.commit({
        mode: 'local-only',
        publicationState: 'error',
        configurationGeneration: GENERATION,
        hosts: {},
    }), /does not match captured desired semantics/);
});

test('publication retry rejects a different inactive selected candidate before remote reconciliation', async () => {
    const newerGeneration = `sha256:${'b'.repeat(64)}`;
    let inactive = false;
    let selectedGeneration = GENERATION;
    let inactivationCount = 0;
    const desired = { hosts: {} };
    const edgeOps = {
        load() {
            if (inactive) throw Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' });
            return { selector: { generation: selectedGeneration }, generation: { desired } };
        },
        selection() {
            return {
                selector: {
                    state: 'inactive',
                    generation: selectedGeneration,
                    previousGeneration: GENERATION,
                },
            };
        },
        inactivate() {
            inactivationCount += 1;
            inactive = true;
        },
        apply() { assert.fail('stale inactive selection must never be applied'); },
    };
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
    await coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'initial' });
    selectedGeneration = newerGeneration;
    await assert.rejects(
        () => coordinator.inactivate({ configurationGeneration: GENERATION, reason: 'retry' }),
        /not the exact selected inactive generation/,
    );
    assert.equal(inactivationCount, 1);
});

test('external hostname proof requires exact inactive generation response through HTTPS host', async () => {
    const seen = [];
    const probe = createExternalHostnameProbe({
        fetchImpl: async (url, options) => {
            seen.push({ url, options });
            return new Response(JSON.stringify({ error: 'HOST_SELECTOR_INACTIVE' }), {
                status: 503,
                headers: { 'X-Ploinky-Edge-Generation': GENERATION },
            });
        },
    });
    assert.deepEqual(await probe({
        hostname: 'app.example.test',
        configurationGeneration: GENERATION,
    }), { ok: true, status: 503 });
    assert.match(seen[0].url, /^https:\/\/app\.example\.test\//);
    assert.equal(seen[0].options.redirect, 'manual');

    let wrongClock = 0;
    const wrong = createExternalHostnameProbe({
        timeoutMs: 1,
        pollIntervalMs: 1,
        now: () => wrongClock,
        sleep: async (delayMs) => { wrongClock += delayMs; },
        fetchImpl: async () => new Response(JSON.stringify({ error: 'HOST_SELECTOR_INACTIVE' }), {
            status: 503,
            headers: { 'X-Ploinky-Edge-Generation': `sha256:${'b'.repeat(64)}` },
        }),
    });
    assert.equal((await wrong({
        hostname: 'app.example.test',
        configurationGeneration: GENERATION,
    })).ok, false);
});

test('external hostname proof retains one connector while stale edge responses converge', async () => {
    let clock = 0;
    let requests = 0;
    const connector = { isRunning: () => true };
    const probe = createExternalHostnameProbe({
        timeoutMs: 5_000,
        pollIntervalMs: 500,
        now: () => clock,
        sleep: async (delayMs) => { clock += delayMs; },
        fetchImpl: async () => {
            requests += 1;
            const generation = requests < 3 ? `sha256:${'b'.repeat(64)}` : GENERATION;
            return new Response(JSON.stringify({ error: 'HOST_SELECTOR_INACTIVE' }), {
                status: 503,
                headers: { 'X-Ploinky-Edge-Generation': generation },
            });
        },
    });
    assert.deepEqual(await probe({
        hostname: 'app.example.test',
        configurationGeneration: GENERATION,
        connector,
    }), { ok: true, status: 503 });
    assert.equal(requests, 3);
    assert.equal(clock, 1_000);
});

test('external hostname proof never admits a wrong application during bounded retries', async () => {
    let clock = 0;
    let requests = 0;
    const probe = createExternalHostnameProbe({
        timeoutMs: 1_000,
        pollIntervalMs: 500,
        now: () => clock,
        sleep: async (delayMs) => { clock += delayMs; },
        fetchImpl: async () => {
            requests += 1;
            return new Response('<html>wrong application</html>', {
                status: 200,
                headers: { 'X-Ploinky-Edge-Generation': GENERATION },
            });
        },
    });
    assert.deepEqual(await probe({
        hostname: 'app.example.test',
        configurationGeneration: GENERATION,
    }), { ok: false, status: 200 });
    assert.equal(requests, 3);
    assert.equal(clock, 1_000);
});

test('external hostname proof fails when its connector exits before exact proof', async () => {
    let requests = 0;
    let running = true;
    const probe = createExternalHostnameProbe({
        timeoutMs: 5_000,
        pollIntervalMs: 500,
        sleep: async () => {},
        fetchImpl: async () => {
            requests += 1;
            running = false;
            return new Response(JSON.stringify({ error: 'HOST_SELECTOR_INACTIVE' }), {
                status: 503,
                headers: { 'X-Ploinky-Edge-Generation': GENERATION },
            });
        },
    });
    assert.deepEqual(await probe({
        hostname: 'app.example.test',
        configurationGeneration: GENERATION,
        connector: { isRunning: () => running },
    }), { ok: false, status: 503 });
    assert.equal(requests, 1);
});

test('runtime startup replaces stale persisted readiness before scanning a generation', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-stale-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const statusFile = path.join(workspace, 'status.json');
    fs.writeFileSync(statusFile, JSON.stringify({
        mode: 'cloudflare',
        management: 'connector-only',
        state: 'ready',
        connectorState: 'running',
        configurationGeneration: GENERATION,
        desiredDigest: `sha256:${'b'.repeat(64)}`,
        hostnames: ['stale.example.test'],
    }));
    const inactive = Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile,
        pollIntervalMs: 60_000,
        loadActive: () => { throw inactive; },
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async () => assert.fail('inactive startup must not reconcile'),
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(statusFile, 'utf8')), {
        mode: 'local-only',
        management: null,
        state: 'unstarted',
        connectorState: 'absent',
        configurationGeneration: '',
        desiredDigest: '',
        hostnames: [],
    });
    await runtime.stop();
});

test('publication runtime reconciles each successful selected activation once and stops its one controller', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let selected = null;
    let reconciliations = 0;
    const inputs = [];
    let stops = 0;
    let leaseAcquisitions = 0;
    let leaseReleases = 0;
    const inactive = Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        loadActive: () => {
            if (!selected) throw inactive;
            return selected;
        },
        createWorkspaceLease: ({ operation }) => {
            leaseAcquisitions += 1;
            return { token: `publication-${leaseAcquisitions}`, operation };
        },
        releaseWorkspaceLease: () => {
            leaseReleases += 1;
            return true;
        },
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async (input) => {
                reconciliations += 1;
                inputs.push(structuredClone(input));
            },
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => { stops += 1; },
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    selected = {
        selector: {
            generation: GENERATION,
            activationId: 'activation-one',
            publicationState: 'ready',
        },
        generation: { desired: { hosts: {} } },
    };
    await runtime.scan();
    await runtime.scan();
    assert.equal(reconciliations, 1);
    assert.equal(leaseAcquisitions, 1, 'a handled activation must not reacquire the workspace lease');
    assert.equal(leaseReleases, 1);
    selected = {
        ...selected,
        selector: { ...selected.selector, activationId: 'activation-two' },
    };
    await runtime.scan();
    assert.equal(reconciliations, 2);
    assert.equal(leaseAcquisitions, 2);
    assert.equal(leaseReleases, 2);
    assert.equal(inputs[0].selectedPublicationState, 'ready');
    assert.deepEqual(runtime.getStatus(), { state: 'fixture' });
    await runtime.stop();
    assert.equal(stops, 1);
});

test('workspace start contention defers publication without consuming the selected activation', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-start-race-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let selected = null;
    let workspaceBusy = true;
    let reconciliations = 0;
    let releases = 0;
    const inactive = Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        loadActive: () => {
            if (!selected) throw inactive;
            return selected;
        },
        createWorkspaceLease: () => {
            if (workspaceBusy) {
                throw Object.assign(new Error('workspace start active'), {
                    code: 'PLOINKY_WORKSPACE_MUTATION_BUSY',
                });
            }
            return { token: 'publication-lease', operation: 'cloudflare-publication:activation-race' };
        },
        releaseWorkspaceLease: (lease) => {
            assert.equal(lease.token, 'publication-lease');
            releases += 1;
            return true;
        },
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async () => { reconciliations += 1; },
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    selected = {
        selector: {
            generation: GENERATION,
            activationId: 'activation-race',
            publicationState: 'reconciling',
        },
        generation: { desired: { cloudflare: { tunnelId: 'fixture' }, hosts: {} } },
    };

    await runtime.scan();
    assert.equal(reconciliations, 0, 'publication must not mutate while workspace start owns the lease');
    workspaceBusy = false;
    await runtime.scan();
    assert.equal(reconciliations, 1, 'the unconsumed activation must reconcile after workspace start releases');
    assert.equal(releases, 1);
    await runtime.stop();
});

test('invalid selected-generation cleanup holds the shared workspace lease', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-invalid-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let heldLease = null;
    let invalidations = 0;
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        loadActive: () => {
            throw Object.assign(new Error('corrupt generation'), { code: 'EDGE_GENERATION_CORRUPT' });
        },
        createWorkspaceLease: ({ operation }) => {
            assert.equal(heldLease, null);
            heldLease = { token: `lease-${invalidations}`, operation };
            return heldLease;
        },
        releaseWorkspaceLease: (lease) => {
            assert.equal(lease, heldLease);
            heldLease = null;
            return true;
        },
        inactivateInvalidGeneration: (reason) => {
            assert.ok(heldLease, 'invalid-generation inactivation must run inside the workspace lease');
            assert.equal(reason, 'publication-generation-invalid');
            invalidations += 1;
        },
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async () => assert.fail('corrupt generation must not reconcile'),
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    await runtime.scan();
    assert.ok(invalidations >= 1);
    assert.equal(heldLease, null);
    await runtime.stop();
});

test('publication holds the shared workspace lease through the complete asynchronous reconciliation', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-lease-span-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let selected = null;
    let heldLease = null;
    let releaseReconcile;
    let markStarted;
    const reconcileStarted = new Promise((resolve) => { markStarted = resolve; });
    const continueReconcile = new Promise((resolve) => { releaseReconcile = resolve; });
    const acquire = ({ operation }) => {
        if (heldLease) {
            throw Object.assign(new Error('workspace mutation active'), {
                code: 'PLOINKY_WORKSPACE_MUTATION_BUSY',
            });
        }
        heldLease = { token: 'publication-span', operation };
        return heldLease;
    };
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        loadActive: () => {
            if (!selected) throw Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' });
            return selected;
        },
        createWorkspaceLease: acquire,
        releaseWorkspaceLease: (lease) => {
            assert.equal(lease, heldLease);
            heldLease = null;
            return true;
        },
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async () => {
                markStarted();
                await continueReconcile;
            },
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    selected = {
        selector: {
            generation: GENERATION,
            activationId: 'activation-span',
            publicationState: 'reconciling',
        },
        generation: { desired: { cloudflare: { tunnelId: 'fixture' }, hosts: {} } },
    };

    const scan = runtime.scan();
    await reconcileStarted;
    assert.match(heldLease.operation, /^cloudflare-publication:/);
    assert.throws(
        () => acquire({ operation: 'workspace-start' }),
        (error) => error?.code === 'PLOINKY_WORKSPACE_MUTATION_BUSY',
    );
    releaseReconcile();
    await scan;
    assert.equal(heldLease, null);
    await runtime.stop();
});

test('publication runtime retries a failed selected activation without changing desired mode', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-retry-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let selected = null;
    const inputs = [];
    const reasons = [];
    const inactive = Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' });
    let releaseRetry;
    const retryCompleted = new Promise(resolve => { releaseRetry = resolve; });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        retryInitialDelayMs: 1,
        retryMaximumDelayMs: 2,
        loadActive: () => {
            if (!selected) throw inactive;
            return selected;
        },
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async (input, options) => {
                inputs.push(structuredClone(input));
                reasons.push(options?.reason);
                if (inputs.length === 1) {
                    // The real controller inactivates the selector before it
                    // reports a failed reconciliation. Retry must retain its
                    // captured desired state even though active loading now
                    // fails closed.
                    selected = null;
                    throw Object.assign(new Error('transient fixture failure'), { code: 'TRANSIENT_FIXTURE' });
                }
                releaseRetry();
            },
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    selected = {
        selector: {
            generation: GENERATION,
            activationId: 'activation-retry',
            publicationState: 'reconciling',
        },
        generation: {
            desired: {
                cloudflare: { tunnelId: 'fixture-tunnel' },
                hosts: { 'app.example.test': { routeKey: 'demo' } },
            },
        },
    };
    await runtime.scan();
    await Promise.race([
        retryCompleted,
        new Promise((_, reject) => setTimeout(() => reject(new Error('retry did not run')), 1_000)),
    ]);
    assert.equal(inputs.length, 2);
    assert.deepEqual(inputs[1], inputs[0]);
    assert.deepEqual(reasons, ['selected-edge-generation', 'selected-edge-generation-retry']);
    assert.equal(inputs[1].selectedPublicationState, 'reconciling');
    assert.deepEqual(inputs[1].cloudflare, { tunnelId: 'fixture-tunnel' });
    await runtime.stop();
});

test('repeated retry lease faults are audited once and retries continue to recovery', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-retry-audit-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let selected = null;
    let acquisitions = 0;
    let reconciliations = 0;
    const audits = [];
    let recovered;
    const done = new Promise((resolve) => { recovered = resolve; });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace, statusFile: path.join(workspace, 'status.json'), pollIntervalMs: 60_000,
        retryInitialDelayMs: 1, retryMaximumDelayMs: 2,
        loadActive: () => { if (!selected) throw Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' }); return selected; },
        createWorkspaceLease: ({ operation }) => {
            acquisitions += 1;
            if (acquisitions > 1 && acquisitions < 5) throw Object.assign(new Error('fixture lease fault'), { code: 'LEASE_FAULT' });
            return { token: `lease-${acquisitions}`, operation };
        },
        releaseWorkspaceLease: () => true,
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async () => { if (++reconciliations === 1) throw new Error('retry'); recovered(); },
            getStatus: () => ({ state: 'fixture' }), stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }), audit: (event, entry) => audits.push({ event, entry }),
    });
    selected = { selector: { generation: GENERATION, activationId: 'retry-audit', publicationState: 'ready' },
        generation: { desired: { cloudflare: { tunnelId: 'fixture' }, hosts: {} } } };
    await runtime.scan();
    await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('retry stalled')), 1_000))]);
    assert.equal(acquisitions, 5);
    assert.equal(audits.filter(({ event }) => event === 'cloudflare-workspace-lease-error').length, 1);
    await runtime.stop();
});

test('publication runtime follows connector error commits across bounded retry activations', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-error-retry-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const desired = {
        cloudflare: {
            tunnelTokenSecret: 'publication/cloudflare-connector',
        },
        hosts: {
            'app.example.test': {
                agent: 'repo/app',
            },
        },
    };
    let selected = {
        selector: {
            generation: GENERATION,
            activationId: 'activation-initial',
            publicationState: 'reconciling',
        },
        generation: { desired },
    };
    let attempts = 0;
    let completed;
    const completion = new Promise((resolve) => { completed = resolve; });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        retryInitialDelayMs: 1,
        retryMaximumDelayMs: 2,
        loadActive: () => selected,
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async () => {
                attempts += 1;
                if (attempts < 3) {
                    selected = {
                        ...selected,
                        selector: {
                            ...selected.selector,
                            activationId: `activation-error-${attempts}`,
                            publicationState: 'error',
                        },
                    };
                    throw Object.assign(new Error('connector fixture failed'), {
                        code: 'CLOUDFLARE_HOST_PROBE_FAILED',
                    });
                }
                completed();
            },
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    await runtime.scan();
    await Promise.race([
        completion,
        new Promise((_, reject) => setTimeout(
            () => reject(new Error('error-activation retry did not converge')),
            1_000,
        )),
    ]);
    assert.equal(attempts, 3);
    await runtime.stop();
});

test('publication runtime retries a failed handled reconciling activation without a later route activation', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-reconciling-retry-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const desired = {
        cloudflare: {
            tunnelTokenSecret: 'publication/cloudflare-connector',
        },
        hosts: {
            'app.example.test': {
                agent: 'repo/app',
            },
        },
    };
    let selected = {
        selector: {
            generation: GENERATION,
            activationId: 'activation-initial',
            publicationState: 'reconciling',
        },
        generation: { desired },
    };
    let rememberActivation = () => {};
    let attempts = 0;
    const reasons = [];
    const audits = [];
    let completed;
    const completion = new Promise((resolve) => { completed = resolve; });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        retryInitialDelayMs: 1,
        retryMaximumDelayMs: 2,
        loadActive: () => selected,
        routeCoordinatorFactory: ({ onCommit }) => {
            rememberActivation = onCommit;
            return { inactivate() {}, commit() {} };
        },
        controllerFactory: () => ({
            reconcile: async (_input, options) => {
                attempts += 1;
                reasons.push(options?.reason);
                if (attempts < 3) {
                    selected = {
                        ...selected,
                        selector: {
                            ...selected.selector,
                            activationId: `activation-reconciling-commit-${attempts}`,
                            publicationState: 'reconciling',
                        },
                    };
                    rememberActivation(selected.selector.activationId);
                    throw Object.assign(new Error('external hostname proof failed'), {
                        code: 'CLOUDFLARE_HOST_PROBE_FAILED',
                    });
                }
                completed();
            },
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: (event, value) => audits.push({ event, value }),
    });
    await runtime.scan();
    await Promise.race([
        completion,
        new Promise((_, reject) => setTimeout(
            () => reject(new Error('handled reconciling activation retry did not run')),
            1_000,
        )),
    ]);
    assert.equal(attempts, 3);
    assert.deepEqual(reasons, [
        'selected-edge-generation',
        'selected-edge-generation-retry',
        'selected-edge-generation-retry',
    ]);
    assert.deepEqual(
        audits
            .filter((entry) => entry.event === 'cloudflare-publication-runtime-error')
            .map((entry) => entry.value.retryAttempt ?? null),
        [null, 1],
    );
    await runtime.stop();
});

test('a newer selected activation cancels an older scheduled publication retry', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-supersede-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let selected = null;
    const activationInputs = [];
    const inactive = Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        retryInitialDelayMs: 50,
        retryMaximumDelayMs: 50,
        loadActive: () => {
            if (!selected) throw inactive;
            return selected;
        },
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async (input) => {
                activationInputs.push(input.configurationGeneration);
                if (input.configurationGeneration === GENERATION) throw new Error('old activation failed');
            },
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    selected = {
        selector: { generation: GENERATION, activationId: 'activation-old', publicationState: 'reconciling' },
        generation: { desired: { cloudflare: { tunnelId: 'old' }, hosts: {} } },
    };
    await runtime.scan();
    const newerGeneration = `sha256:${'b'.repeat(64)}`;
    selected = {
        selector: { generation: newerGeneration, activationId: 'activation-new', publicationState: 'reconciling' },
        generation: { desired: { cloudflare: { tunnelId: 'new' }, hosts: {} } },
    };
    await runtime.scan();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(activationInputs, [GENERATION, newerGeneration]);
    await runtime.stop();
});

// R1: the verified-generation cache must not hide a generation file that is
// damaged after warm-up. This drives the scan against the real loader.
for (const damage of ['corrupted in place', 'deleted']) {
    test(`a warm generation cache does not hide a generation file ${damage} from the publication scan`, async (t) => {
        t.mock.method(console, 'error', () => {});
        t.mock.method(console, 'log', () => {});
        const world = makeWorld(t);
        const generation = world.selection().generation;
        const file = path.join(world.paths.generationsDir, `${generation.replace(/^sha256:/, '')}.json`);
        edgeGeneration.__testables.resetActiveGenerationCache();
        edgeGeneration.loadActiveEdgeRoutingGeneration(world.options);
        assert.equal(edgeGeneration.__testables.activeGenerationCacheStats().size, 1, 'the cache is warm');
        const warmReconstructs = edgeGeneration.__testables.activeGenerationCacheStats().reconstructs;
        edgeGeneration.loadActiveEdgeRoutingGeneration(world.options);
        assert.equal(edgeGeneration.__testables.activeGenerationCacheStats().reconstructs, warmReconstructs);

        if (damage === 'deleted') fs.unlinkSync(file);
        else fs.writeFileSync(file, '{"schemaVersion":1,"truncated":');

        let heldLease = null;
        const invalidations = [];
        const auditEvents = [];
        const runtime = startCloudflarePublicationRuntime({
            workspaceRoot: world.root,
            statusFile: path.join(world.root, 'status.json'),
            pollIntervalMs: 60_000,
            createWorkspaceLease: ({ operation }) => {
                assert.equal(heldLease, null);
                heldLease = { token: 'lease-warm-cache', operation };
                return heldLease;
            },
            releaseWorkspaceLease: (lease) => {
                assert.equal(lease, heldLease);
                heldLease = null;
                return true;
            },
            inactivateInvalidGeneration: (reason, options) => {
                assert.ok(heldLease, 'invalid-generation inactivation must run inside the workspace lease');
                invalidations.push({ reason, workspaceRoot: options?.workspaceRoot });
            },
            routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
            controllerFactory: () => ({
                reconcile: async () => assert.fail('a damaged generation must not reconcile'),
                getStatus: () => ({ state: 'fixture' }),
                stop: async () => {},
            }),
            probeHostname: async () => ({ ok: true }),
            audit: (event, value) => auditEvents.push({ event, value }),
        });
        await runtime.scan();
        // The runtime also scans once at start, so one or more invalidations are expected.
        assert.ok(invalidations.length >= 1);
        for (const invalidation of invalidations) {
            assert.deepEqual(invalidation, { reason: 'publication-generation-invalid', workspaceRoot: world.root });
        }
        assert.ok(auditEvents.some(({ event, value }) => event === 'cloudflare-generation-load-error'
            && value.code === 'EDGE_GENERATION_CORRUPT'));
        assert.equal(heldLease, null);
        await runtime.stop();
    });
}

// Semantic adoption: a route-only generation keeps the publication semantics of
// the ready proof, so the coordinator rebinds to it without touching the selector.
const SEMANTIC_GENERATION_ONE = `sha256:${'1'.repeat(64)}`;
const SEMANTIC_GENERATION_TWO = `sha256:${'2'.repeat(64)}`;
const SEMANTIC_GENERATION_THREE = `sha256:${'3'.repeat(64)}`;

function semanticGeneration({ hostname = 'office.example.test', routeKey = 'route-office' } = {}) {
    return {
        desired: {
            cloudflare: {
                accountId: 'account_123',
                zoneId: 'zone_123',
                tunnelId: 'tunnel_123',
                tunnelTokenSecret: 'publication/cloudflare-connector',
                apiTokenSecret: 'publication/cloudflare-api',
            },
            hosts: { [hostname]: { agent: 'repo/office' } },
        },
        compiled: { publication: { mode: 'cloudflare' }, hosts: { [hostname]: { routeKey } } },
    };
}

function semanticDigestOf(generation) {
    return publicationPlan.publicationSemanticDigest(
        publicationPlan.edgeGenerationPublicationSemantics(generation),
    );
}

function createSemanticEdge(initial) {
    const state = { active: initial, inactivations: [], applies: [] };
    const edgeOps = {
        load() {
            return structuredClone(state.active);
        },
        selection() { return { selector: { state: 'inactive' } }; },
        inactivate(reason, options) {
            state.inactivations.push({ reason, options: structuredClone(options) });
            return { state: 'inactive', activationId: 'inactive-1', selectorDigest: 'digest' };
        },
        apply(options) {
            state.applies.push(structuredClone(options));
            return {
                selector: {
                    state: 'active',
                    generation: options.expectedGeneration,
                    activationId: 'activation-applied',
                },
                generation: structuredClone(state.active.generation),
            };
        },
    };
    return { state, edgeOps };
}

function activeOf(generation, generationId, activationId = 'activation-1') {
    return {
        selector: { state: 'active', generation: generationId, activationId, publicationState: 'ready' },
        generation,
    };
}

test('coordinator adopt() rebinds its captured generation without inactivating or applying', async () => {
    const one = semanticGeneration();
    const { state, edgeOps } = createSemanticEdge(activeOf(one, SEMANTIC_GENERATION_ONE));
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
    await coordinator.inactivate({ configurationGeneration: SEMANTIC_GENERATION_ONE, reason: 'initial' });
    state.inactivations.length = 0;
    const digest = semanticDigestOf(one);
    state.active = activeOf(semanticGeneration(), SEMANTIC_GENERATION_TWO, 'activation-2');

    const adopted = await coordinator.adopt({
        configurationGeneration: SEMANTIC_GENERATION_TWO,
        semanticDigest: digest,
    });

    assert.equal(adopted.selector.generation, SEMANTIC_GENERATION_TWO);
    assert.deepEqual(state.inactivations, []);
    assert.deepEqual(state.applies, []);
    await coordinator.commit({
        mode: 'cloudflare',
        publicationState: 'ready',
        configurationGeneration: SEMANTIC_GENERATION_TWO,
        hosts: one.desired.hosts,
    });
    assert.equal(state.applies.length, 1);
    assert.equal(state.applies[0].expectedGeneration, SEMANTIC_GENERATION_TWO);
    await assert.rejects(() => coordinator.commit({
        mode: 'cloudflare',
        publicationState: 'ready',
        configurationGeneration: SEMANTIC_GENERATION_ONE,
        hosts: one.desired.hosts,
    }), /outside its captured immutable generation/);
});

for (const [label, changed] of [
    ['host', { hostname: 'meet.example.test', routeKey: 'route-office' }],
    ['route key', { routeKey: 'route-other' }],
]) {
    test(`coordinator adopt() refuses a generation whose ${label} semantics changed`, async () => {
        const one = semanticGeneration();
        const { state, edgeOps } = createSemanticEdge(activeOf(
            semanticGeneration(changed),
            SEMANTIC_GENERATION_TWO,
            'activation-2',
        ));
        const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
        await assert.rejects(
            () => coordinator.adopt({
                configurationGeneration: SEMANTIC_GENERATION_TWO,
                semanticDigest: semanticDigestOf(one),
            }),
            (error) => error.code === 'CLOUDFLARE_ADOPTION_SEMANTICS_CHANGED',
        );
        assert.deepEqual(state.inactivations, []);
        await assert.rejects(() => coordinator.commit({
            mode: 'cloudflare',
            publicationState: 'ready',
            configurationGeneration: SEMANTIC_GENERATION_TWO,
            hosts: changed.hostname ? { [changed.hostname]: { agent: 'repo/office' } } : one.desired.hosts,
        }), /outside its captured immutable generation/);
    });
}

test('coordinator adopt() refuses a generation that is not the selected active one', async () => {
    const one = semanticGeneration();
    const { edgeOps } = createSemanticEdge(activeOf(one, SEMANTIC_GENERATION_THREE, 'activation-3'));
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
    await assert.rejects(
        () => coordinator.adopt({
            configurationGeneration: SEMANTIC_GENERATION_TWO,
            semanticDigest: semanticDigestOf(one),
        }),
        (error) => error.code === 'CLOUDFLARE_ADOPTION_GENERATION_CHANGED',
    );
    await assert.rejects(
        () => coordinator.adopt({ configurationGeneration: SEMANTIC_GENERATION_THREE }),
        /requires an exact edge generation and semantic digest/,
    );
});

test('coordinator inactivate() withdraws a same-semantics active generation only when given its digest', async () => {
    const one = semanticGeneration();
    const { state, edgeOps } = createSemanticEdge(activeOf(
        semanticGeneration(),
        SEMANTIC_GENERATION_THREE,
        'activation-3',
    ));
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });

    await assert.rejects(
        () => coordinator.inactivate({ configurationGeneration: SEMANTIC_GENERATION_ONE, reason: 'exit' }),
        /not the selected active generation/,
    );
    assert.deepEqual(state.inactivations, []);

    const result = await coordinator.inactivate({
        configurationGeneration: SEMANTIC_GENERATION_ONE,
        reason: 'cloudflared-exit',
        semanticDigest: semanticDigestOf(one),
    });

    assert.deepEqual(result, { generation: SEMANTIC_GENERATION_THREE });
    assert.deepEqual(state.inactivations, [{
        reason: 'cloudflared-exit',
        options: {
            workspaceRoot: '/fixture',
            expectedActiveSelector: {
                generation: SEMANTIC_GENERATION_THREE,
                activationId: 'activation-3',
            },
            preserveActivationLineage: true,
            lineageExpectedGeneration: SEMANTIC_GENERATION_THREE,
        },
    }]);
});

test('coordinator inactivate() keeps a newer generation with different semantics selected', async () => {
    const one = semanticGeneration();
    const { state, edgeOps } = createSemanticEdge(activeOf(
        semanticGeneration({ routeKey: 'route-other' }),
        SEMANTIC_GENERATION_THREE,
        'activation-3',
    ));
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
    await assert.rejects(
        () => coordinator.inactivate({
            configurationGeneration: SEMANTIC_GENERATION_ONE,
            reason: 'cloudflared-exit',
            semanticDigest: semanticDigestOf(one),
        }),
        /not the selected active generation/,
    );
    assert.deepEqual(state.inactivations, []);
});

test('coordinator inactivate() leaves an exact generation withdrawal unchanged when a digest is supplied', async () => {
    const one = semanticGeneration();
    const { state, edgeOps } = createSemanticEdge(activeOf(one, SEMANTIC_GENERATION_ONE));
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
    const result = await coordinator.inactivate({
        configurationGeneration: SEMANTIC_GENERATION_ONE,
        reason: 'cloudflared-exit',
        semanticDigest: semanticDigestOf(one),
    });
    assert.equal(result, undefined);
    assert.deepEqual(state.inactivations, [{
        reason: 'cloudflared-exit',
        options: {
            workspaceRoot: '/fixture',
            preserveActivationLineage: true,
            lineageExpectedGeneration: SEMANTIC_GENERATION_ONE,
        },
    }]);
});

test('coordinator inactivateForStop() records the actually active same-semantics generation', async () => {
    const one = semanticGeneration();
    const stops = [];
    const { state, edgeOps } = createSemanticEdge(activeOf(
        semanticGeneration(),
        SEMANTIC_GENERATION_THREE,
        'activation-3',
    ));
    const coordinator = createEdgePublicationRouteCoordinator({
        workspaceRoot: '/fixture',
        edgeOps,
        onStopInactivation: (record) => stops.push(record),
    });

    assert.equal(await coordinator.inactivateForStop({
        configurationGeneration: SEMANTIC_GENERATION_ONE,
        reason: 'cloudflare-controller-stop',
    }), null, 'without a digest a different generation is never withdrawn');
    assert.deepEqual(state.inactivations, []);

    const stopped = await coordinator.inactivateForStop({
        configurationGeneration: SEMANTIC_GENERATION_ONE,
        reason: 'cloudflare-controller-stop',
        semanticDigest: semanticDigestOf(one),
    });

    assert.equal(stopped.generation, SEMANTIC_GENERATION_THREE);
    assert.equal(stopped.restorePublicationState, 'reconciling');
    assert.equal(stops.length, 1);
    assert.deepEqual(state.inactivations[0].options.expectedActiveSelector, {
        generation: SEMANTIC_GENERATION_THREE,
        activationId: 'activation-3',
    });
});

test('coordinator inactivateForStop() ignores a different-semantics generation even with a digest', async () => {
    const one = semanticGeneration();
    const { state, edgeOps } = createSemanticEdge(activeOf(
        semanticGeneration({ hostname: 'meet.example.test' }),
        SEMANTIC_GENERATION_THREE,
        'activation-3',
    ));
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
    assert.equal(await coordinator.inactivateForStop({
        configurationGeneration: SEMANTIC_GENERATION_ONE,
        reason: 'cloudflare-controller-stop',
        semanticDigest: semanticDigestOf(one),
    }), null);
    assert.deepEqual(state.inactivations, []);
});

test('publication runtime passes each selected host route key to the controller and its retry', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-publication-runtime-routekeys-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let selected = null;
    const inputs = [];
    let releaseRetry;
    const retryCompleted = new Promise((resolve) => { releaseRetry = resolve; });
    const inactive = Object.assign(new Error('inactive'), { code: 'EDGE_GENERATION_INACTIVE' });
    const runtime = startCloudflarePublicationRuntime({
        workspaceRoot: workspace,
        statusFile: path.join(workspace, 'status.json'),
        pollIntervalMs: 60_000,
        retryInitialDelayMs: 1,
        retryMaximumDelayMs: 1,
        loadActive: () => {
            if (!selected) throw inactive;
            return selected;
        },
        routeCoordinatorFactory: () => ({ inactivate() {}, commit() {} }),
        controllerFactory: () => ({
            reconcile: async (input) => {
                inputs.push(structuredClone(input));
                if (inputs.length === 1) throw new Error('transient fixture failure');
                releaseRetry();
            },
            getStatus: () => ({ state: 'fixture' }),
            stop: async () => {},
        }),
        probeHostname: async () => ({ ok: true }),
        audit: () => {},
    });
    const generation = semanticGeneration({ routeKey: 'route-office' });
    selected = {
        selector: { generation: GENERATION, activationId: 'activation-route-keys', publicationState: 'ready' },
        generation,
    };
    await runtime.scan();
    await Promise.race([
        retryCompleted,
        new Promise((_, reject) => setTimeout(() => reject(new Error('retry did not run')), 1_000)),
    ]);
    assert.equal(inputs.length, 2);
    for (const input of inputs) {
        assert.deepEqual(input.hostRouteKeys, { 'office.example.test': 'route-office' });
        assert.deepEqual(input.hosts, generation.desired.hosts);
        assert.deepEqual(input.cloudflare, generation.desired.cloudflare);
    }
    await runtime.stop();
});

// m1: an exit inactivation that loses its exact activation guard to a newer
// flip with the same publication semantics withdraws that flip too, within a
// bound, and never touches a flip with different semantics.
function flippingSemanticEdge(flips) {
    const { state, edgeOps } = createSemanticEdge(flips[0]);
    let index = 0;
    edgeOps.inactivate = (reason, options) => {
        state.inactivations.push({ reason, options: structuredClone(options) });
        if (index + 1 < flips.length) {
            index += 1;
            state.active = flips[index];
            return null;
        }
        return { state: 'inactive', activationId: 'inactive-1', selectorDigest: 'digest' };
    };
    return { state, edgeOps };
}

test('coordinator inactivate() withdraws a same-semantics flip that raced its exact guard', async () => {
    const one = semanticGeneration();
    const { state, edgeOps } = flippingSemanticEdge([
        activeOf(semanticGeneration(), SEMANTIC_GENERATION_TWO, 'activation-2'),
        activeOf(semanticGeneration(), SEMANTIC_GENERATION_THREE, 'activation-3'),
    ]);
    const coordinator = createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps });
    const result = await coordinator.inactivate({
        configurationGeneration: SEMANTIC_GENERATION_ONE,
        reason: 'cloudflared-exit',
        semanticDigest: semanticDigestOf(one),
    });
    assert.deepEqual(result, { generation: SEMANTIC_GENERATION_THREE });
    assert.deepEqual(state.inactivations.map((entry) => entry.options), [
        {
            workspaceRoot: '/fixture',
            expectedActiveSelector: { generation: SEMANTIC_GENERATION_TWO, activationId: 'activation-2' },
            preserveActivationLineage: true,
            lineageExpectedGeneration: SEMANTIC_GENERATION_TWO,
        },
        {
            workspaceRoot: '/fixture',
            expectedActiveSelector: { generation: SEMANTIC_GENERATION_THREE, activationId: 'activation-3' },
            preserveActivationLineage: true,
            lineageExpectedGeneration: SEMANTIC_GENERATION_THREE,
        },
    ]);
});

test('coordinator inactivate() stops at a different-semantics flip and bounds endless same-semantics flips', async () => {
    const one = semanticGeneration();
    const different = flippingSemanticEdge([
        activeOf(semanticGeneration(), SEMANTIC_GENERATION_TWO, 'activation-2'),
        activeOf(semanticGeneration({ hostname: 'meet.example.test' }), SEMANTIC_GENERATION_THREE, 'activation-3'),
    ]);
    await assert.rejects(
        () => createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps: different.edgeOps }).inactivate({
            configurationGeneration: SEMANTIC_GENERATION_ONE,
            reason: 'cloudflared-exit',
            semanticDigest: semanticDigestOf(one),
        }),
        /not the selected active generation/,
    );
    assert.equal(different.state.inactivations.length, 1, 'the different-semantics flip stays selected');

    const flips = Array.from({ length: 20 }, (_, index) => activeOf(
        semanticGeneration(),
        `sha256:${String(index % 10).repeat(64)}`,
        `activation-${index}`,
    ));
    const endless = flippingSemanticEdge(flips);
    await assert.rejects(
        () => createEdgePublicationRouteCoordinator({ workspaceRoot: '/fixture', edgeOps: endless.edgeOps }).inactivate({
            configurationGeneration: SEMANTIC_GENERATION_ONE,
            reason: 'cloudflared-exit',
            semanticDigest: semanticDigestOf(one),
        }),
        (error) => error.code === 'CLOUDFLARE_INACTIVATION_UNSETTLED',
    );
    assert.equal(endless.state.inactivations.length, 8);
    assert.ok(endless.state.inactivations.every((entry) => entry.options.expectedActiveSelector),
        'every attempt keeps the exact activation guard');
});
