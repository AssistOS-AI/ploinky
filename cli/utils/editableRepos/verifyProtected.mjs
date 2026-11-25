import fs from 'node:fs';
import path from 'node:path';
import { linkInstallDeclarations } from '../linkInstall.mjs';
import { physicalPath, readEditableRegistry, registeredRepositoryFor } from './registry.mjs';

// M0c `ploinky editable-repo verify-protected`. A protected principal is code
// that Ploinky or its static agent trusts: the static agent's repository, the
// SSO provider repository, the link-install checkouts that those manifests
// declare, every `.ploinky/repos/*` entry, AgentLib and Ploinky itself. A
// principal violates the boundary when it is, lies inside, or reaches through a
// gitfile a `robotEditable` registry entry (or such an entry lies inside it).
// The decision is by registry identity (dev:ino matching in registry.mjs), never
// by name or live origin, and no Git process is started.
//
// Link-install checkouts are exempt (D32): they are registered
// `management:'controller'`, `robotEditable:true` on purpose, and Ploinky never
// runs Git or hooks on them. The exemption belongs to the principal's kind,
// never to the registry entry: a path that is also the static agent's
// repository still fails as `static-agent`.

const within = (value, base) => value === base || value.startsWith(`${base}${path.sep}`);

function identityOf(value) {
    try {
        const stat = fs.statSync(value, { bigint: true });
        return `${stat.dev}:${stat.ino}`;
    } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
        throw error;
    }
}

// True when `entryPath` is the principal or lies inside it, by physical path
// (case-folded) or by the dev:ino of any ancestor of the entry.
function entryInside(entryPath, principalPath) {
    const principal = physicalPath(principalPath).full.toLowerCase();
    if (within(physicalPath(entryPath).full.toLowerCase(), principal)) return true;
    const target = identityOf(principalPath);
    if (!target) return false;
    for (let current = path.resolve(entryPath); ; current = path.dirname(current)) {
        if (identityOf(current) === target) return true;
        if (path.dirname(current) === current) return false;
    }
}

// How one location relates to the registry: the editable entry it reaches or
// contains (which decides the row), else any registered entry for reporting.
function relate(location, entries, editable) {
    const reach = list => (list.length ? registeredRepositoryFor(location, { entries: list }) : null);
    const editableMatch = reach(editable);
    const containedEditable = editable.find(entry => entryInside(entry.path, location));
    // The attributes shown are those of the entry that decides the row: an editable
    // entry the principal reaches or contains, else any registered one.
    const match = editableMatch || containedEditable || reach(entries)
        || entries.find(entry => entryInside(entry.path, location)) || null;
    return { match, overlap: Boolean(editableMatch || containedEditable) };
}

// `location` is the principal's own path. `also` are the further paths the
// runtime guards check for the same principal (the agent directory, the SSO module
// file): an agent directory that is a symlink into an editable checkout is an
// overlap even though the repository directory is not. The row names the first
// overlapping path, else the principal's own.
function describePrincipal({ ref, kind, location, also = [], exempt = false }, entries) {
    if (!location) {
        return { ref, resolvedPath: null, kind, management: null, robotEditable: false, editableOverlap: false };
    }
    const editable = entries.filter(entry => entry.robotEditable);
    const related = [location, ...also.filter(Boolean)]
        .map(candidate => ({ candidate, ...relate(candidate, entries, editable) }));
    const decisive = related.find(item => item.overlap) || related[0];
    return {
        ref,
        resolvedPath: physicalPath(decisive.candidate).full,
        kind,
        management: decisive.match?.management ?? null,
        robotEditable: decisive.match?.robotEditable ?? false,
        editableOverlap: !exempt && decisive.overlap,
    };
}

// The workspace checkout a link-install declaration stands for: the registry
// entry with the same origin identity, else the checkout Ploinky would adopt at
// `<workspace>/<name>`. Nothing is cloned, fetched or read through Git.
function linkInstallLocation(declaration, entries, workspaceRoot) {
    for (const entry of entries) {
        try {
            const [declared] = linkInstallDeclarations({ 'link-install': [entry.origin] });
            if (declared?.identity === declaration.identity) return entry.path;
        } catch { /* an origin that is not a link-install URL names no declaration */ }
    }
    return path.join(workspaceRoot, declaration.name);
}

/**
 * One row per protected principal: `{ref, resolvedPath, kind, management,
 * robotEditable, editableOverlap}`. `facts` names what the caller resolved:
 * `staticAgent` and `ssoProvider` as `{ref, repoDir, agentDir, entryPath?, manifest}`
 * (or null; `agentDir` and the SSO `entryPath` are also checked, as the runtime
 * guards check them),
 * `managedRepos` as `[{name, directory}]`, `agentLibDir` (null when the Box image
 * supplies AgentLib) and `ploinkyDir`.
 */
export function verifyProtectedSources(facts, { workspaceRoot }) {
    const root = path.resolve(workspaceRoot);
    const entries = readEditableRegistry({ workspaceRoot: root });
    const principals = [];
    for (const [kind, agent] of [['static-agent', facts.staticAgent], ['sso-provider', facts.ssoProvider]]) {
        if (agent) {
            principals.push({ ref: agent.ref, kind, location: agent.repoDir, also: [agent.agentDir, agent.entryPath] });
        }
    }
    const seen = new Set();
    for (const agent of [facts.staticAgent, facts.ssoProvider]) {
        for (const declaration of linkInstallDeclarations(agent?.manifest)) {
            if (seen.has(declaration.identity)) continue;
            seen.add(declaration.identity);
            principals.push({
                ref: `link-install:${declaration.name}`,
                kind: 'link-install',
                location: linkInstallLocation(declaration, entries, root),
                exempt: true,
            });
        }
    }
    for (const repo of facts.managedRepos || []) {
        principals.push({ ref: `.ploinky/repos/${repo.name}`, kind: 'managed-repo', location: repo.directory });
    }
    principals.push({ ref: 'achillesAgentLib', kind: 'agentlib', location: facts.agentLibDir || null });
    principals.push({ ref: 'ploinky', kind: 'ploinky', location: facts.ploinkyDir });
    return principals.map(principal => describePrincipal(principal, entries));
}
