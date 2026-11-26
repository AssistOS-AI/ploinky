import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTLIB_ENV } from '../../../agentlib/contract.mjs';
import { AGENT_UPDATE_ID, parseAgentUpdateRef } from '../../commands/updateRequest.js';
import { PLOINKY_WORKSPACE_ROOT, REPOS_DIR } from '../../utils/config.js';
import { resolveAgentTargetFromSnapshot } from '../../utils/agentTargetResolver.js';
import { editableSourceFor } from '../../utils/editableRepos/protectedSources.mjs';
import { readEditableRegistry, resolveRegisteredPath } from '../../utils/editableRepos/registry.mjs';
import { linkInstallDeclarations } from '../../utils/linkInstall.mjs';
import { resolveVarValue } from '../../utils/security/secretVars.js';
import { assertRouterMutationAdmitted, routerMutationRefusal } from '../workspaceMutationDispatch.mjs';
import { agentUpdateFailure, createAgentUpdateSpawner, edgeIdentity } from '../agentUpdateSpawner.mjs';
import { agentUpdateHttpStatus } from '../agentUpdateResponse.mjs';
import { sendJson } from './shared.js';

export const AGENT_UPDATES_PATH = '/api/marketplace/agent-updates';
export const AGENT_UPDATE_TOOL = 'agent-updates.update';
const bodyLimit = 8 * 1024;
// The user subject's ASCII alphabet leaves 251 bytes for the id after "user:".
const userPrincipalClaim = /^user:[A-Za-z0-9._:-]{1,251}$/u;
const spawner = createAgentUpdateSpawner({ workspaceRoot: PLOINKY_WORKSPACE_ROOT });
const core = fileURLToPath(new URL('../../../', import.meta.url));

function directoryIfPresent(directory) {
    if (!directory) return null;
    try { return fs.realpathSync(directory); }
    catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
        throw error;
    }
}

function protectedRepositories(snapshot, config, registered, agentLib) {
    const repositories = [core, agentLib];
    const { sso } = config;
    const refs = [snapshot.routing?.static?.agent, sso?.enabled === true && sso.providerAgent].filter(Boolean);
    const linkIdentities = new Set();
    for (const ref of refs) {
        const target = resolveAgentTargetFromSnapshot(ref, snapshot);
        if (!target?.hostPath) continue;
        repositories.push(path.dirname(target.hostPath));
        const manifest = Object.hasOwn(snapshot.manifests || {}, target.routeKey) ? snapshot.manifests[target.routeKey] : null;
        for (const link of linkInstallDeclarations(manifest)) linkIdentities.add(link.identity);
    }
    if (linkIdentities.size) {
        for (const entry of registered) {
            if (entry.robotEditable) continue;
            try {
                const [link] = linkInstallDeclarations({ 'link-install': [entry.origin] });
                if (linkIdentities.has(link.identity)) repositories.push(entry.path);
            } catch { /* An origin that is not a link-install URL names no protected source. */ }
        }
    }
    return repositories.map(directoryIfPresent).filter(Boolean);
}

export function mayRequestAgentUpdates(principal, snapshot, {
    managedRepos = REPOS_DIR,
    agentLib = process.env[AGENTLIB_ENV.dir],
    registered = readEditableRegistry,
    editableSource = editableSourceFor,
} = {}) {
    try {
        if (!principal?.startsWith('agent:')) return false;
        const ref = principal.slice('agent:'.length);
        const { repo, agent } = parseAgentUpdateRef(ref);
        const target = resolveAgentTargetFromSnapshot(ref, snapshot);
        if (!target?.hostPath || target.repo !== repo || target.agent !== agent) return false;
        // The permission comes from the manifest captured in this exact
        // active generation. A checkout edit alone cannot grant authority.
        if (!Object.hasOwn(snapshot.manifests || {}, target.routeKey)
            || snapshot.manifests[target.routeKey]?.agentUpdateRequests !== true) return false;
        const directory = fs.realpathSync(target.hostPath);
        if (editableSource([target.hostPath, directory])) return false;
        const managed = directoryIfPresent(managedRepos);
        // A protected source must contain the actual agent directory. Resolving
        // a repository name or following a managed checkout into another
        // workspace does not confer that source's authority.
        if (managed && path.join(managed, repo, agent) === directory) return true;
        return protectedRepositories(snapshot, snapshot.agents?._config || {}, registered(), agentLib)
            .some(root => path.join(root, agent) === directory);
    } catch {
        return false;
    }
}

export function listAgentUpdateTargets(snapshot, { entries = readEditableRegistry() } = {}) {
    const targets = new Map();
    for (const route of Object.values(snapshot?.routing?.routes || {})) {
        if (!route?.hostPath || typeof route.repo !== 'string' || typeof route.agent !== 'string') continue;
        const ref = `${route.repo}/${route.agent}`;
        try { parseAgentUpdateRef(ref); } catch { continue; }
        if (targets.has(ref) || !route.container || snapshot?.agents?.[route.container]?.type !== 'agent') continue;
        const source = directoryIfPresent(path.dirname(route.hostPath));
        const agent = directoryIfPresent(route.hostPath);
        if (!source || agent !== path.join(source, route.agent)) continue;
        if (resolveRegisteredPath(source, { entries })?.robotEditable === true) {
            targets.set(ref, { repo: route.repo, agent: route.agent, updatable: true, drift: null });
        }
    }
    return [...targets.keys()].sort().map(ref => targets.get(ref));
}

function parseBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    if (body.action !== 'update_agent') return null;
    if (!Object.keys(body).every(key => ['action', 'repo', 'agent', 'preview'].includes(key))) return null;
    if (typeof body.repo !== 'string' || typeof body.agent !== 'string'
        || body.preview !== undefined && typeof body.preview !== 'boolean') return null;
    try {
        const { repo, agent } = parseAgentUpdateRef(`${body.repo}/${body.agent}`);
        return { repo, agent, plan: body.preview === true, noWrite: false, fetch: false };
    } catch {
        return null;
    }
}

function callerIdentity(req, machine) {
    const id = machine ? req.marketplaceAgent?.callerPrincipal : req.user?.id || req.user?.userId || req.user?.principalId;
    if (typeof id !== 'string' || !id || id.length > 1024) return null;
    return JSON.stringify([machine ? 'agent' : req.authMode, id]);
}

export async function handleAgentUpdateRoutes(req, res, url, {
    routePlan, isAgentRequest, authorizeUser, authorizeAgent, verifyBrowserMutation, readBody, sendError,
    enabled = () => resolveVarValue('PLOINKY_AGENT_LIVE_UPDATES') === 'enabled',
    agentAllowed = mayRequestAgentUpdates,
    list = listAgentUpdateTargets,
    admit = () => assertRouterMutationAdmitted('agent-update'),
    operations = spawner,
} = {}) {
    res.setHeader('Cache-Control', 'no-store');
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        sendError(res, 405, 'method_not_allowed');
        return true;
    }
    const machine = isAgentRequest(req);
    const authorizeMachine = rawBody => {
        if (!authorizeAgent(req, res, {
            method, requestPath: url.pathname, query: url.search.slice(1),
            tool: method === 'POST' ? AGENT_UPDATE_TOOL : 'marketplace.read',
            ...(rawBody ? { rawBody } : {}),
        })) return false;
        if (agentAllowed(req.marketplaceAgent?.callerPrincipal, routePlan?.lease?.snapshot)) return true;
        sendError(res, 403, 'agent_action_forbidden');
        return false;
    };
    if (!machine && !await authorizeUser()) return true;
    if (!machine && (req.authMode === 'guest' || String(req.user?.id || '').startsWith('guest:')
        || (Array.isArray(req.user?.roles) && req.user.roles.some(role => String(role).trim().toLowerCase() === 'guest')))) {
        sendError(res, 401, 'not_authenticated');
        return true;
    }
    if (method === 'POST' && !machine) {
        const decision = verifyBrowserMutation();
        if (!decision.ok) {
            sendError(res, 403, decision.code.toLowerCase());
            return true;
        }
    }
    let body;
    if (method === 'POST') {
        let data;
        try {
            data = await readBody(req, { maxBytes: bodyLimit, rejectOversize: true });
        } catch (error) {
            const tooLarge = error.message === 'request_body_too_large';
            sendError(res, tooLarge ? 413 : 400, tooLarge ? 'request_body_too_large' : 'invalid_json');
            return true;
        }
        if (machine && !authorizeMachine(data.rawBody)) return true;
        body = data.body;
    } else if (machine && !authorizeMachine()) return true;
    const caller = callerIdentity(req, machine);
    if (!caller) {
        sendError(res, 403, 'stable_identity_required');
        return true;
    }
    const reply = result => {
        if (res.writableEnded || res.destroyed) return;
        const status = agentUpdateHttpStatus(result);
        if (status === 202) res.setHeader('Retry-After', '10');
        if (status === 409) {
            sendJson(res, status, { ...result, outcome: 'operation_reserved', error: 'operation_reserved' });
        } else if (status === 503) {
            const outcome = ['PLOINKY_ADMISSION_LOCK_TIMEOUT', 'PLOINKY_ADMISSION_STATE_INVALID'].includes(result.outcome)
                ? 'admission_unavailable' : result.outcome;
            sendJson(res, status, { ...result, outcome, error: outcome });
        } else sendJson(res, status, result);
    };
    try {
        edgeIdentity(routePlan?.lease);
        if (!enabled()) {
            sendJson(res, 409, { ...agentUpdateFailure('agent_updates_disabled'), error: 'agent_updates_disabled' });
            return true;
        }
        if (method === 'GET') {
            const operation = url.searchParams.get('operation');
            if (operation === null && !url.search) {
                admit();
                sendJson(res, 200, { ok: true, enabled: true, agents: list(routePlan.lease.snapshot) });
            } else if (url.searchParams.size !== 1 || !AGENT_UPDATE_ID.test(operation || '')) {
                sendError(res, 400, 'invalid_operation');
            } else {
                // Polling a previously accepted whole restart does not acquire
                // a reservation and works while that same operation owns one.
                const result = operations.read(operation, caller);
                if (!result) sendError(res, 404, 'operation_not_found');
                else reply(result);
            }
            return true;
        }
        const request = parseBody(body);
        if (!request || url.search) {
            sendError(res, 400, 'invalid_update_request');
            return true;
        }
        const onBehalfOf = machine ? req.headers['x-ploinky-on-behalf-of'] : undefined;
        if (onBehalfOf !== undefined && (typeof onBehalfOf !== 'string' || !userPrincipalClaim.test(onBehalfOf))) {
            sendError(res, 400, 'invalid_on_behalf_of');
            return true;
        }
        admit();
        if (!operations.takeRate(caller)) {
            sendError(res, 429, 'agent_update_rate_exceeded');
            return true;
        }
        const result = await operations.run({
            request: { ...request, requestSource: machine ? 'agent' : 'browser' }, caller, lease: routePlan.lease,
            agentClaim: onBehalfOf === undefined ? undefined : {
                callerPrincipal: req.marketplaceAgent.callerPrincipal, onBehalfOf,
            },
            onWhole: pending => new Promise(resolve => {
                if (res.writableEnded || res.destroyed) { resolve(); return; }
                res.once('close', resolve);
                reply(pending);
                if (res.writableFinished) resolve();
                else res.once('finish', resolve);
            }),
        });
        reply(result);
    } catch (error) {
        const refusal = routerMutationRefusal(error);
        if (refusal) sendJson(res, refusal.status, { ...agentUpdateFailure(refusal.code), error: refusal.code });
        else if (['edge_generation_changed', 'not_in_box'].includes(error.code)) reply(agentUpdateFailure(error.code));
        else reply(agentUpdateFailure('agent_update_worker_unavailable'));
    }
    return true;
}
