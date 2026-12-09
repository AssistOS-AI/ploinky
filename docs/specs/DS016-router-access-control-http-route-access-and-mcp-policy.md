---
title: DS016-router-access-control-http-route-access-and-mcp-policy
summary: Defines fail-closed HTTP route access, MCP tool policy, caller ACL composition, coordinated administration, and immutable policy generations.
---

# DS016 Router Access Control

## Introduction

Ploinky applies separate policy domains to browser and service routes and to MCP tool execution. Both domains share coordinated state and audit infrastructure but answer different authorization questions.

## Core Content

HTTP route access has the closed values `public`, `guest`, and `authenticated`. Public access permits only the explicitly supported safe methods and must not imply anonymous mutation. Guest access accepts a valid user session or mints a bounded route-scoped guest identity. Authenticated access requires a real user session under the selected route authentication policy. Unknown, missing, malformed, or inapplicable values deny access.

The one exception to safe-only public methods is a manifest route that declares `publicProtocol`: it admits exactly the listed methods (`GET`, `HEAD`, `POST`, `OPTIONS`) anonymously for an application that authenticates its own clients, never receives Router identity, and is refused over non-HTTP transports. Only an agent's own manifest can declare it, on an agent-port path of that agent. The Router never relays upstream `access-control-*` headers as sent. On a `publicProtocol` route with `allowCors`, it grants CORS only when the application echoes the request's exact origin, and then keeps only the advertised methods that the route declares, the advertised request headers among `authorization`, `content-type` and the route's `allowHeaders`, `www-authenticate` as the only exposed header, and a max age of at most 600 seconds. `allowHeaders` is a list of at most eight plain header names that cannot be a wildcard, a credential header such as `authorization` or `cookie`, or a header the Router strips or owns. It widens only the route that declares it: other `allowCors` routes keep at most `authorization` and `content-type`, and routes without `allowCors` drop upstream CORS headers entirely.

MCP tool policy has the closed values `authenticated`, `internal`, and `admin`. Authenticated user execution requires a Router-mediated user context. Internal execution requires an active authenticated agent principal and any required exact caller ACL. Admin execution requires a local administrator and must not accept an agent, SSO, guest, delegation, or network-placement proof as a substitute.

A tool without a persisted MCP entry is denied. Default entries come from the `tags` in an agent's `mcp-config.json`: a tool without an access tag defaults to `authenticated`, and a tool with an unknown tag or with both `internal` and `admin` gets no default and stays denied. A missing or unparsable `mcp-config.json` yields no defaults. The Router adds the missing defaults of every route when it starts, and an enable adds them inside its prepared generation. A targeted restart of a managed-container agent, from the CLI, the Marketplace or a hardware-limits reconcile, adds the missing defaults of the restarted route in the generation that publishes its successor, so tools that a repository update added are allowed once the restarted runtime serves them. Every other replacement of a registered runtime does the same for all routes of the replaced runtime: a restart of a host-sandbox agent, a reinstall of any agent, a Watchdog recovery and a replacement after a semantic-adoption mismatch. A replacement prepared beside its active predecessor or after the withdrawal of its routes carries the defaults in its prepared generation, and its commit publishes them whether the committer supplies the sources or writes routing and registry into the mutable sources. An inactive rotation stages them with its registry and routing before it captures its candidate. Every seed only adds entries: an existing entry, including one an administrator changed or disabled, is never replaced. A restart's or active-bound replacement's candidate is refused if it changes route policy or any published tool entry, or adds an entry for a route of another runtime. A restart or replacement whose seed cannot be computed or is refused still publishes its successor, reports the failure, and leaves those tools denied until the next Router start or enable.

Manifest routes, HTTP-service declarations, route defaults, caller ACLs, operator route entries, and MCP entries are distinct policy inputs. Operator-list commands may expose only persisted operator entries; an effective check must evaluate the same complete provider set used by dispatch and must identify the winning source without exposing secrets.

Policy mutation must occur through the Router-owned authenticated administrative command surface. Set and remove operations must inactivate affected selectors, stage the candidate, validate the complete host and pathname partition plus source health, and atomically install a new immutable route-and-policy generation before acknowledgement. Raw file edits, partial input, or matching size and timestamp do not become live policy.

HTTP, SSE, WebSocket, and MCP dispatch must use the active generation and exact lease and must revalidate immediately before dialing or executing the target. A corrupt digest, unreadable source, invalid schema, crash during apply, missing target, superseded lease, or incomplete partition leaves the affected selectors inactive. Recovery requires repairing candidate input and performing a new coordinated apply; translation, deletion, skipping, and fallback to an older generation are prohibited.

Router-owned internal paths, authentication, administration, metrics, Marketplace, bare control roots, and paths containing reserved internal agent segments must not be controlled by ordinary route policy. Audit records may preserve bounded decision evidence but must never contain tokens, cookies, secrets, or raw sensitive values.

Route access and MCP policy must remain separate, closed vocabularies compiled into one exact active generation so every transport makes the same fail-closed decision.

### Policy architecture rationale

| Decision | Reason |
| --- | --- |
| Keep HTTP route access and MCP tool policy as separate vocabularies | Route policy answers who may reach a web surface; MCP policy answers who may invoke a tool. Combining them would make transport-specific intent ambiguous. |
| Compile all policy providers into one immutable route-and-policy generation | HTTP, SSE, WebSocket, and MCP dispatch observe the same admitted snapshot instead of reading files at different times and reaching contradictory decisions. |
| Inactivate affected selectors before applying a replacement | A partially written, invalid, or crashed update cannot leave the old target reachable under policy that the operator intended to change. |
| Revalidate the exact lease immediately before dispatch | Authorization can become stale between initial routing and the upstream connection. Final generation and target checks close that race. |
| Reserve Router-owned namespaces outside ordinary route policy | An agent or operator route must not shadow authentication, administration, metrics, Marketplace, or other control-plane endpoints. |
| Admit extra CORS request headers per route, and only those the application also advertises | A cross-origin client such as an analytics tracker must send its own headers through the browser preflight. A bounded list on the one manifest route keeps credentials, wildcards and Router headers out, and intersecting it with the application's answer means neither side alone can widen what a browser may send. |
| Publish a restarted or replaced agent's new tool defaults with its successor | Without them, tools that a repository update adds fail closed until the Router restarts. Seeding only the replaced runtime's missing entries, in the generation the restart or replacement commits anyway, grants nothing the next Router start would not, never overrides an administrator, and adds no inactive window. |
| Never fall back to raw files or an older generation | Fallback would make corrupt or rejected configuration silently restore obsolete authority instead of failing visibly and safely. |
