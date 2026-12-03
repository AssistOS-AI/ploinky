# Router source reference review for delegated Marketplace restart and reinstall, 2026-12-03

`authHandlers/marketplaceRoutes.js` lets an agent that holds the lifecycle capability ask for the `restart_agent` and `reinstall_agent` actions of `POST /api/marketplace/agents` for an agent inside a working folder it names, and records who last restarted or reinstalled each instance. Its bytes move from `f142d3ab` to `955261a4` (first review) and then to `cde5cace` (fixes from that review, below). Every registered row keeps its statement and anchor; only its line moves. The prior blob entries, including `955261a4`, stay as reviewed.

This record is not a substitute for a security review.

| Row | `f142d3ab` | `955261a4` | `cde5cace` |
| --- | --- | --- | --- |
| marketplace-repos-read.get | 1246 | 1382 | 1417 |
| marketplace-agents-read.get | 1215 | 1351 | 1386 |
| marketplace-install_repo.post, marketplace-uninstall_repo.post | 1339 | 1532 | 1567 |
| marketplace-enable_agent.post | 1365 | 1558 | 1593 |
| marketplace-disable_agent.post | 1388 | 1581 | 1616 |
| marketplace-restart_agent.post, marketplace-reinstall_agent.post | 1409 | 1602 | 1637 |

`router-inventory.mjs` pins the two lifecycle rows to the final blob `cde5cace` and line 1637, with the same statement (`} else if (isMarketplaceLifecycleAction(action)) {`), exports `marketplaceLifecycleRows`, and rewrites their note. Their expected access for the four browser principals is unchanged: administrator only. `marketplace-lifecycle-registry.test.mjs` checks the six registered rows and the two lifecycle rows against the checkout bytes of this one file, so the check does not depend on the other Router sources.

## Lifecycle actions from a Bearer caller

| Check | Where it is |
| --- | --- |
| Captured `PROD` | Unchanged and first: both actions are 403 `disabled_in_production` after the body parse, before any assertion is verified or any target is read |
| Known action | Unchanged: 400 `unknown_action` |
| Assertion | Verified before the allow-list answer, for the action's own tool (`marketplace.restart_agent` or `marketplace.reinstall_agent`) over the exact method, path, query and body. An assertion that does not verify, a replay, or one signed for another tool is 401 `agent_assertion_rejected`; a delegated-user header is 403 `user_delegation_unsupported` (unchanged helper). Other agent actions keep the allow-list first |
| Caller rule | From the verified generation of the request (`routePlan.snapshot`, else `routePlan.lease.snapshot`): the caller principal has at least one enabled route, every such route holds `routerAccess.agentLifecycle`, and every such route's `hostPath` resolves strictly below the managed repositories directory. Every failure, including a missing generation, is the same 403 `agent_action_forbidden` with a fixed message, whatever the rule threw; its reason is never returned |
| Body | `session` must be a lowercase UUID (400 `session_required`); `workingFolder` must be a workspace folder strictly below the root, not a controller entry (400 `invalid_working_folder`); `actor` is display-only and an invalid field is dropped |
| Target | Exactly one enabled non-canary instance (409 as for administrators). Its source is the `hostPath` of the one route its container owns in the same generation, with the identity conditions of a targeted publication (else 409 `agent_source_unavailable`); that source and the real paths of its `code` and `skills` entries must lie inside the folder, its `manifest.json`, `mcp-config.json`, `package.json` and `package-lock.json` (in the source and in `code`) must be absent or regular files, never links, and the target must not be the caller (403 `agent_outside_working_folder`, `agent_lifecycle_self_target`) |
| Early refusals | Host hooks in the active profile (409 `host_hook_refused`), runtime privileges, GPU or host networking (409 `runtime_privilege_refused`), a host sandbox (409 `runtime_unsupported`); an input that cannot be read is 409, never a pass. The worker repeats these checks where the code is used |
| One operation per instance | No joining for an agent: any operation in flight on the instance, from any caller or session, is 409 `agent_operation_in_progress`; capacity is 429. The receipt is created without joining: a pending receipt of the same agent, session and instance refuses before the reservation, and a receipt the request did not create releases the reservation and refuses, so no reservation can be left behind |
| Receipt scope | `JSON.stringify(['agent', callerPrincipal, session])`. An administrator's receipts keep their session, origin and route scope, so neither can read the other's |
| Worker | Receives `{ agentRef, alias, delegatedLifecycle: { workingFolder, callerPrincipal, admitted } }`; an administrator's request still passes `{ agentRef, alias }` only |

An agent request is always asynchronous (202). Refusals after the caller rule are logged as `marketplace_lifecycle_refused` with bounded fields; any other failure there is answered as a bounded lifecycle failure and logged as `marketplace_lifecycle` with result `error`. Caller-rule refusals are not logged.

## Reads on the registered agents-read row

| Request | Authority |
| --- | --- |
| `GET /api/marketplace/agents?operation=<id>&session=<uuid>` with a Bearer assertion | Verified for `marketplace.read` over the exact query. Returns only a receipt started by that agent with that session; any other id, scope or an expired receipt is 404 `operation_not_found`. Before this change a Bearer operation read was refused by the administrator check |
| `GET /api/marketplace/agents?workingFolder=<rel>` with a Bearer assertion | Verified for `marketplace.read`. Answers `lifecycleScope` from the verified generation, the registry and the target folders only: no listing, container inventory or repository prefetch, and no record of earlier actions. `production`, a caller that fails the caller rule and an invalid folder give `available: false` with that reason and no agents |
| The ordinary listing | Unchanged for every caller, except that each instance carries `lastLifecycle` for administrators only; it is removed for verified agents and, with the other administrator metadata, for every other caller |

## Comment corrected

The comment above `lifecycleFailureDecision` said receipts are read only by the administrator who asked. It now says a receipt is read only in the scope that started it: the administrator's session and origin, or the verified calling agent with the conversation session it named.

## Changes that apply without the delegated option

| Change | Effect on today's callers |
| --- | --- |
| An unverifiable Bearer on `restart_agent` or `reinstall_agent` | 401 `agent_assertion_rejected` instead of 403 `agent_action_forbidden`. A verified agent without the capability still gets 403 `agent_action_forbidden` |
| `routerAccess.agentLifecycle` is validated whenever a generation is compiled (`edgeGeneration.js`, outside this file) | A non-boolean value fails the generation build (unit-tested). Loading a saved generation, including the active one, recompiles it (`readVerifiedGenerationDocument` calls `reconstructGeneration`, which calls `compileGeneration`), so a saved generation with a non-boolean value no longer loads (`EDGE_GENERATION_CORRUPT`); this load path was read, not run |
| The targeted check gains the row `agent lifecycle access` (`edgeGeneration.js`, outside this file) | It compares the holders on other routes and whether the target's own route holds the capability, so a targeted restart or reinstall cannot give the own route the capability (unit-tested) or take it away (read from the diff, not tested). The first Marketplace Restart of an agent after its manifest gains the flag ends in `edge_targeted_publication_refused`; a host restart or deploy publishes it |
| Record and log of every outcome | Each started restart or reinstall, including an administrator's, is recorded as the instance's last action in memory and in `.ploinky/data/marketplace-lifecycle-actions.json` (a write failure never fails the operation), and logged as `marketplace_lifecycle` |

The two `edgeGeneration.js` rows are described from that file's diff and its own tests; they are not part of the registered Marketplace source. The scoped acceptance policy (`acceptance/policy.json`) and its enumerated files are unchanged, and a live authorization run of the restart and reinstall rows, including an agent caller, is pending.

## Fixes from the first review (`955261a4` to `cde5cace`)

| Change | Authority |
| --- | --- |
| The agent path reserves the instance and creates its receipt through one synchronous step that never joins (`startUnjoinedLifecycleOperation`, with the receipt store's new `create`, which says whether it created the operation). It closes a window between a job's release of its reservation and the settling of its receipt, in which a second request of the same scope would have been joined to the old receipt and its reservation never released | None granted. A request that would have been joined is now 409; an administrator's request still uses `start` and its own joining rule |
| A failure after the caller rule that is not a refusal is logged as `marketplace_lifecycle` with result `error` | None. Logging only |
| The caller-rule answer is a fixed 403 `agent_action_forbidden` instead of the status and code of whatever was thrown | None. The rule throws only that refusal today |

