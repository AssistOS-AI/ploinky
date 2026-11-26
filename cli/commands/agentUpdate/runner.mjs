import { randomBytes } from 'node:crypto';
import { PLOINKY_WORKSPACE_ROOT } from '../../utils/config.js';
import { inspectWorkspaceStartLock } from '../../utils/runtime/maintenanceLocks.js';
import * as admission from '../../utils/runtime/mutationAdmission.mjs';
import { syncMetadata } from '../../utils/agentUpdates/metadataSeam.mjs';
import { updateFailureCode as reason } from './failure.mjs';
import { operationStore } from './store.mjs';
import * as material from './material.mjs';
import * as runtime from './runtimeEffects.mjs';
import { isDeepStrictEqual } from 'node:util';
import { hostSourceReceipts, verifyHostReadyInstances } from './hostSettlement.mjs';
import { activate, publishMetadata, result, undo, writeBaseline } from './activation.mjs';

const newId = () => randomBytes(16).toString('hex');
function needsRecovery(error) {
    const seen = new Set();
    for (let e = error; e && !seen.has(e); e = e.cause) {
        if (e.recoveryRequired) return true;
        seen.add(e);
    }
    return false;
}

async function dependencies(overrides) {
    const planning = await import('./planningInputs.mjs');
    return {
        ...material, ...runtime, syncMetadata, operationStore,
        plan: planning.prepareAgentUpdate, verify: planning.verifyAgentUpdatePreparation,
        display: planning.previewAgentUpdate, persistPreview: planning.persistPreview,
        observe: planning.observeRuntimeIdentities, verifyConsumer: planning.verifyAgentUpdateConsumer,
        restart: runtime.restartConsumers, readPolicy: runtime.readPolicyEntries,
        restorePolicy: runtime.restorePolicyEntries, enable: runtime.enableDependency, disable: runtime.disableDependency,
        ...overrides,
    };
}

function context(request, opId, api, workspaceRoot) {
    return {
        request, api, opId, workspaceRoot, journal: api.operationStore(workspaceRoot, opId), record: {},
        save(fields) {
            const next = { ...this.record, ...fields };
            this.journal.write(next);
            Object.assign(this.record, fields);
        },
        event(type, details = {}) {
            this.save({ events: [...(this.record.events || []), { type, ...details, at: new Date().toISOString() }] });
        },
    };
}

function recoveryResult(ctx, error) {
    return result(4, 'recovery-required', ctx.record.display, { recoveryId: ctx.opId, warnings: [reason(error)] });
}

async function execute(ctx, authority, carrier, hooks) {
    const { api, opId } = ctx;
    const prep = await api.plan({ ...ctx.request, operationId: opId, workspaceRoot: ctx.workspaceRoot });
    ctx.prep = prep;
    const display = api.display(prep, { includeChangedPaths: false });
    const plan = prep.plan;
    if (plan.kind === 'refused') return result(1, plan.reasons[0]?.code || 'refused', display);
    await api.verify(prep);
    if (plan.kind === 'none' && !prep.fetchedCommit) return result(0, 'none', display);
    ctx.journal.initialize();
    await api.verifyMaterial(ctx);
    const deps = plan.missingDependencies;
    const original = plan.boundInputs.runtimeIdentities;
    ctx.save({ opId, request: prep.request, repo: prep.repo, entry: prep.entry, captureOptions: prep.captureOptions,
        candidateTree: prep.candidate.projectedTree, rollbackTree: prep.rollback.projectedTree, original,
        deployedGeneration: prep.deployed?.deployedGeneration ?? null, instanceRepos: prep.instanceRepos,
        otherSources: Object.fromEntries(Object.entries(prep.otherSourceSnapshots || {}).map(([name, snapshot]) =>
            [name, { entry: snapshot.entry, projectedTree: snapshot.projectedTree, snapshotRef: snapshot.snapshotRef,
                deployedGeneration: snapshot.deployedGeneration }])),
        plan, display, images: plan.boundInputs.images, policyBefore: await api.readPolicy(),
        ownedDeps: [], events: [], downtime: false });
    ctx.event('rollback-material-verified');
    await hooks.beforeMutation?.(display);
    await api.verify(prep);
    authority.advanceReservation('mutating', { carrier, hostSettlementRequired: ctx.viaHost && plan.kind === 'whole',
        instanceSet: [...plan.instances, ...deps.map(dep => dep.key)] });
    ctx.mutating = true;
    try {
        const activated = await activate(ctx, deps);
        ctx.save(ctx.record.hostEvidence ? { hostOutcome: activated } : { terminal: activated });
        return activated;
    } catch (error) {
        ctx.event('failed', { code: reason(error) });
        if (needsRecovery(error) || ctx.record.pendingWriter) return recoveryResult(ctx, error);
        if (!ctx.record.downtime && !ctx.record.liveChanged && !ctx.record.pendingDependency && !ctx.record.ownedDeps.length) {
            const refused = result(1, reason(error), display);
            ctx.save({ terminal: refused });
            return refused;
        }
        const rolledBack = await undo(ctx, error);
        ctx.save(ctx.record.hostEvidence ? { hostOutcome: rolledBack } : { terminal: rolledBack });
        return rolledBack;
    }
}

async function recover(ctx) {
    ctx.mutating = true;
    ctx.record = ctx.journal.load();
    if (ctx.record.opId !== ctx.opId) throw new Error('update_operation_mismatch');
    if (ctx.record.terminal) return ctx.record.terminal;
    ctx.prep = ctx.api.resumePreparation(ctx);
    const recovered = await undo(ctx, new Error('recovered_interrupted_update'));
    ctx.save(ctx.record.hostEvidence && ctx.viaHost ? { hostOutcome: recovered } : { terminal: recovered });
    return recovered;
}

// CLI and detached workers have a process of their own. In-Box children see
// only this operation's carrier, including on the rollback restart.
async function withCarrier(carrier, fn) {
    const keys = { PLOINKY_RESERVATION_ID: carrier.reservationId, PLOINKY_RESERVATION_TOKEN_FILE: carrier.tokenFile };
    const previous = Object.fromEntries(Object.keys(keys).map(key => [key, process.env[key]]));
    Object.assign(process.env, keys);
    try { return await fn(); }
    finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

export async function runAgentUpdate(request, options = {}) {
    const authority = options.admission || admission;
    const workspaceRoot = options.workspaceRoot || PLOINKY_WORKSPACE_ROOT;
    const opId = request.recover || request.operationId || newId();
    let carrier;
    let ctx;
    try {
        const api = await dependencies(options.api);
        if (request.noWrite && !request.plan || request.fetch && request.noWrite) {
            return result(1, request.fetch ? 'fetch_requires_write' : 'invalid_update_request');
        }
        if (request.plan) {
            const preview = async () => {
                const prep = await api.plan({ ...request, workspaceRoot, operationId: opId });
                const display = request.noWrite || prep.plan.kind === 'refused' ? api.display(prep) : await api.persistPreview(prep);
                return prep.plan.kind === 'refused' ? result(1, prep.plan.reasons[0].code, display) : result(0, 'preview', display);
            };
            return await (request.noWrite ? preview() : authority.withMutationClaim({ operation: 'agent-update-plan',
                callerClass: request.requestSource === 'cli' ? 'cli' : 'router-request' }, preview));
        }
        ctx = context(request, opId, api, workspaceRoot);
        if (request.recover && request.repo) {
            const prior = ctx.journal.load().request;
            if (prior.repo !== request.repo || prior.agent !== request.agent) return result(1, 'update_operation_mismatch');
        }
        carrier = request.recover ? await authority.recoverReservation({ kind: 'agent-update', opId, inspectLease: options.inspectLease || inspectWorkspaceStartLock })
            : await authority.acquireReservation({ kind: 'agent-update', opId, inspectLease: options.inspectLease || inspectWorkspaceStartLock,
                callerClass: request.requestSource && request.requestSource !== 'cli' ? 'router-request' : 'cli' });
        ctx.mutating = Boolean(request.recover);
        let outcome;
        try {
            if (request.viaHost) {
                authority.agentUpdateHostAuthority({ opId, carrier });
                ctx.viaHost = true;
            }
            await options.onAcquired?.(carrier);
            outcome = await withCarrier(carrier, () => authority.withMutationClaim({ operation: 'agent-update', carrier },
                () => request.recover ? recover(ctx) : execute(ctx, authority, carrier, options)));
            if (ctx.viaHost && ctx.record.hostEvidence && [0, 3, 5].includes(outcome.exit)) {
                authority.agentUpdateHostAuthority({ opId, carrier, handoff: true });
                return { ...outcome, hostContinuation: { ...carrier, opId } };
            }
            if (ctx.mutating && outcome.exit !== 4) authority.advanceReservation('settled', { carrier });
        } catch (error) {
            outcome = ctx.mutating ? recoveryResult(ctx, error) : result(1, reason(error), ctx.record.display);
        }
        const released = authority.releaseReservation({ carrier });
        return !released.released && outcome.exit !== 4 ? recoveryResult(ctx, new Error(released.phase)) : outcome;
    } catch (error) {
        return carrier ? recoveryResult(ctx, error) : result(1, reason(error));
    }
}

export async function finishHostAgentUpdate(opId, graph, options = {}) {
    if (!['ready', 'unproven', 'failed'].includes(graph)) return result(1, 'invalid_host_graph_outcome');
    const authority = options.admission || admission;
    const carrier = options.carrier || authority.carrierFromEnvironment();
    const api = await dependencies(options.api);
    const ctx = context({}, opId, api, options.workspaceRoot || PLOINKY_WORKSPACE_ROOT);
    authority.agentUpdateHostAuthority({ opId, carrier, finalizing: true });
    try {
        ctx.record = ctx.journal.load();
        const { hostEvidence, hostOutcome, display } = ctx.record;
        if (ctx.record.opId !== opId || !hostEvidence || !hostOutcome) throw new Error('host_update_evidence_missing');
        if (graph === 'failed') throw new Error('host_graph_not_ready');
        ctx.prep = api.resumePreparation(ctx);
        const identities = await api.observe(ctx.prep);
        verifyHostReadyInstances(hostEvidence.identities, identities);
        const tree = hostEvidence.rollback ? ctx.prep.rollback : ctx.prep.candidate;
        const windows = new Set(hostEvidence.windows);
        if (graph === 'unproven' || !isDeepStrictEqual(hostEvidence.identities, identities)) windows.add('host_graph_replaced');
        try {
            const receipts = await hostSourceReceipts(ctx, tree);
            if (!isDeepStrictEqual(receipts, hostEvidence.receipts)) windows.add('host_source_changed');
        } catch { windows.add('host_source_changed'); }
        if (hostEvidence.rollback && windows.size) throw new Error('host_restore_launch_unproven');
        writeBaseline(ctx, { tree, identities, unproven: windows.size > 0 });
        const outcome = windows.size ? result(5, 'activated-unproven', display, { codeActivated: true,
            windowPaths: [...windows], warnings: ['activated-unproven: the running code is not proven equal to the reviewed plan'] })
            : hostEvidence.rollback ? hostOutcome : await publishMetadata(ctx);
        ctx.save({ terminal: outcome, hostEvidence: null });
        authority.advanceReservation('settled', { carrier });
        if (!authority.releaseReservation({ carrier }).released) throw new Error('host_reservation_unsettled');
        return outcome;
    } catch (error) {
        authority.releaseReservation({ carrier });
        return recoveryResult(ctx, error);
    }
}
