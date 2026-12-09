import fs from 'node:fs';
import path from 'node:path';

import { REPOS_DIR } from '../../utils/config.js';
import { resolveAgentRepositoryPath } from '../../utils/agentRepositorySource.mjs';

/**
 * McpToolPolicy — MCP tool access decisions (DS016). Maps mcp-config `tags` to
 * default access classes, bootstraps persisted policy at boot (persisted wins),
 * and evaluates whether a caller may invoke a tool. Fail-closed: missing /
 * unknown / ambiguous policy denies.
 *
 * Access classes: `authenticated` (any router-authenticated session — a `user`
 * or a `guest` that passed the agent's route auth), `admin` (admin users only),
 * `internal` (source agents only). Reads/writes via an injected repository.
 */

const ACCESS_TAGS = new Set(['authenticated', 'internal', 'admin']);

// A modifier tag does not choose an access class. `prod-disabled` marks a tool
// that is refused while the captured PROD is true (the capture lists it per
// route at the start that captured PROD; the tag is never read per call).
const MODIFIER_TAGS = new Set(['prod-disabled']);

/**
 * Append a default entry to `state.mcpTools` for every agent+tool in
 * `defaults` that has no entry yet, and return the appended entries. An
 * existing entry (an administrator's included) is never changed.
 */
export function appendToolDefaults(state, defaults = [], { actor = 'router:boot' } = {}) {
    const seen = new Set(state.mcpTools.map((entry) => `${entry.agent} ${entry.tool}`));
    const now = new Date().toISOString();
    const added = [];
    for (const def of defaults) {
        const key = `${def.agent} ${def.tool}`;
        if (seen.has(key)) continue;
        const entry = {
            agent: def.agent,
            tool: def.tool,
            access: def.access,
            source: 'mcp-config',
            enabled: true,
            createdAt: now,
            createdBy: actor,
            updatedAt: now,
            updatedBy: actor,
        };
        state.mcpTools.push(entry);
        seen.add(key);
        added.push(entry);
    }
    return added;
}

export class McpToolPolicy {
    // `readProdGates` returns the captured production state (`{ prod, routes }`
    // or `{ unavailable: true }`). The composition root passes the Router's
    // reader; a policy built without one applies no production gating.
    constructor({ repository, readProdGates = null }) {
        this._repo = repository;
        this._readProdGates = typeof readProdGates === 'function' ? readProdGates : null;
    }

    // Classify a tool's tags. Only access tags and the `prod-disabled` modifier
    // are recognized; any other tag is invalid (fail closed). `internal`+`admin`
    // is invalid. No access tag → authenticated.
    accessFromTags(tags) {
        const list = Array.isArray(tags)
            ? tags.map((tag) => String(tag || '').trim().toLowerCase()).filter(Boolean)
            : [];
        for (const tag of list) {
            if (!ACCESS_TAGS.has(tag) && !MODIFIER_TAGS.has(tag)) {
                return { invalid: true, reason: `unknown tag '${tag}'` };
            }
        }
        const set = new Set(list);
        if (set.has('internal') && set.has('admin')) {
            return { invalid: true, reason: 'internal+admin is not a valid combination' };
        }
        if (set.has('internal')) return { access: 'internal' };
        if (set.has('admin')) return { access: 'admin' };
        return { access: 'authenticated' };
    }

    _readMcpConfigTools(agentDir) {
        if (!agentDir) return [];
        try {
            const parsed = JSON.parse(fs.readFileSync(path.join(agentDir, 'mcp-config.json'), 'utf8'));
            return Array.isArray(parsed?.tools) ? parsed.tools : [];
        } catch {
            return [];
        }
    }

    _resolveAgentDir(route) {
        if (route && typeof route.hostPath === 'string' && route.hostPath) {
            return route.hostPath;
        }
        const repo = String(route?.repo || '').trim();
        const agent = String(route?.agent || '').trim();
        return repo && agent ? path.join(resolveAgentRepositoryPath(repo), agent) : '';
    }

    // Build `[{ agent, tool, access }]` defaults from each route's mcp-config
    // tags. Tools with invalid tags are skipped (logged) → deny by default.
    // The policy key is the ROUTE KEY (the URL/alias segment), because that is
    // the identifier enforcement evaluates against (`evaluate({ agent })` where
    // `agent` is the route segment from the request URL). Keying on `route.agent`
    // instead would leave aliased routes failing closed at runtime.
    collectDefaults(routes = {}) {
        const defaults = [];
        for (const [routeKey, route] of Object.entries(routes || {})) {
            const agentName = String(routeKey || route?.agent || '').trim();
            if (!agentName) continue;
            for (const tool of this._readMcpConfigTools(this._resolveAgentDir(route))) {
                const toolName = typeof tool?.name === 'string' ? tool.name : '';
                if (!toolName) continue;
                const classified = this.accessFromTags(tool.tags);
                if (classified.invalid) {
                    console.error(`[ploinky] MCP tool ${agentName}/${toolName} has invalid access tags (${classified.reason}); leaving it deny-by-default.`);
                    continue;
                }
                defaults.push({ agent: agentName, tool: toolName, access: classified.access });
            }
        }
        return defaults;
    }

    // Persist a default entry for any agent+tool with no existing entry. A
    // persisted entry (e.g. admin-edited) always wins and is never overwritten.
    bootstrapDefaults(defaults = []) {
        if (!Array.isArray(defaults) || !defaults.length) return { added: 0 };
        let added = 0;
        try {
            this._repo.mutate((state) => {
                added = appendToolDefaults(state, defaults).length;
                return state;
            });
        } catch (err) {
            console.error(`[ploinky] MCP policy bootstrap skipped: ${err?.message || err}`);
        }
        return { added };
    }

    // Convenience for boot: collect defaults from routes, then persist them.
    bootstrap(routes = {}) {
        return this.bootstrapDefaults(this.collectDefaults(routes));
    }

    // Decide whether `caller` may invoke `agent`/`tool`. Fail-closed.
    evaluate({ agent, tool, caller }) {
        return this._decide(this._repo.getMcpToolEntry(agent, tool), { agent, tool, caller });
    }

    // The decision for an already-resolved policy entry (`null` = no entry,
    // `{ corrupt: true }` = unreadable policy). Shared by `evaluate` and
    // `filterTools` so both apply exactly the same rules.
    _decide(entry, { agent, tool, caller }) {
        if (entry && entry.corrupt) {
            return { allow: false, code: 'POLICY_PERSISTENCE_ERROR', status: 500 };
        }
        // The captured production gates come before every persisted entry: an
        // `authenticated` entry never re-enables a gated tool, and an
        // unavailable capture is PROD true for every tool (fail closed).
        const prodDecision = this._prodDecision(agent, tool);
        if (prodDecision) return prodDecision;
        if (!entry || entry.enabled === false) {
            return { allow: false, code: 'AGENT_POLICY_DENIED', status: 403 };
        }
        const access = entry.access;
        const kind = caller?.kind;
        if (kind === 'agent') {
            const delegatedUser = caller?.delegatedUser && typeof caller.delegatedUser === 'object'
                ? caller.delegatedUser
                : null;
            if (delegatedUser) {
                if (access === 'authenticated' && String(caller?.delegatedTool || '') === String(tool || '')) {
                    return { allow: true, access, delegated: true };
                }
                return { allow: false, code: 'AGENT_POLICY_DENIED', status: 403 };
            }
            return access === 'internal'
                ? { allow: true, access }
                : { allow: false, code: 'AGENT_POLICY_DENIED', status: 403 };
        }
        if (kind === 'user' || kind === 'guest') {
            if (access === 'authenticated') {
                return { allow: true, access };
            }
            if (access === 'admin') {
                return caller.isAdmin
                    ? { allow: true, access }
                    : { allow: false, code: 'ADMIN_REQUIRED', status: 403 };
            }
            return { allow: false, code: 'AGENT_POLICY_DENIED', status: 403 };
        }
        return { allow: false, code: 'AUTH_REQUIRED', status: 401 };
    }

    _prodDecision(agent, tool) {
        if (!this._readProdGates) return null;
        const captured = this._readProdGates();
        if (!captured || captured.unavailable) {
            return { allow: false, code: 'PROD_POLICY_UNAVAILABLE', status: 503 };
        }
        const gated = captured.prod
            && Object.hasOwn(captured.routes || {}, String(agent))
            && captured.routes[String(agent)].tools.includes(String(tool));
        return gated ? { allow: false, code: 'PROD_DISABLED', status: 403 } : null;
    }

    // Decide whether `caller` may read/list MCP resources. Resources are not in
    // the per-tool policy model (per-resource admin/internal tagging is deferred,
    // DS016); they are an `authenticated`-class capability — any router-
    // authenticated session (user/guest/admin) may read, but internal agent
    // callers and anonymous callers may not. Fail-closed for unknown kinds.
    evaluateResource({ caller }) {
        const kind = caller?.kind;
        if (kind === 'user' || kind === 'guest') {
            return { allow: true };
        }
        if (kind === 'agent') {
            return { allow: false, code: 'AGENT_POLICY_DENIED', status: 403 };
        }
        return { allow: false, code: 'AUTH_REQUIRED', status: 401 };
    }

    // Keep only the tools the caller is allowed to invoke (for tools/list).
    // The policy is loaded once per call (one store version check), and every
    // tool in this response is decided against that same view. A corrupt
    // policy yields `{ corrupt: true }` for every tool, so all are denied.
    filterTools(agent, tools, caller) {
        if (!Array.isArray(tools) || !tools.length) return [];
        const loaded = this._repo.snapshot();
        return tools.filter((tool) => {
            const name = typeof tool?.name === 'string' ? tool.name : '';
            if (!name) return false;
            const entry = loaded.ok
                ? (loaded.index.mcp.get(`${String(agent)} ${String(name)}`) || null)
                : { corrupt: true };
            return this._decide(entry, { agent, tool: name, caller }).allow;
        });
    }
}

export default McpToolPolicy;
