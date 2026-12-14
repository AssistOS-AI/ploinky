# Router source reference review for the private process inventory, 2026-12-10

Two registered Router files change to add one private operation, `/api/edge/workspace-processes`, for the Security Monitor plan (`SECURITY_MONITOR_PLAN_2026-12-10_claude.md`, section 4.2). This review registers the new bytes of each. Every registered row keeps its statement and anchor; only its line moves where the new lines sit above it. The prior blob entries stay as reviewed. The new bytes are uncommitted on the branch `security-monitor-process-inventory`, on top of `e6b72a20`.

This record is not a substitute for a security review.

| File | Last registered | Now | Change |
| --- | --- | --- | --- |
| `RoutingServer.js` | `09e2aea3` (`e6b72a20`) | `63fe1ff7` | 1 line added after line 995 |
| `edgeRoutePlan.js` | `d6b47542` (`e6b72a20`) | `a1d9f0c8` | 23 lines added after line 1020 |

Full hashes: `RoutingServer.js` `63fe1ff75da61a3c44ae685373d1b9e66a6df7efa5dd9fd2411c3f06e53d6421`, `edgeRoutePlan.js` `a1d9f0c82ecebbb2cc206a0927bbbe22f4ad3b2e6f504e4c32713ef195b9f1ac`. Both differences were read in full as `git diff -U0` against `e6b72a20`: one hunk each, additions only.

## Rows

| File | Rows | Move |
| --- | --- | --- |
| `RoutingServer.js` | 3 of 23 | Each moves down by 1 line: `unix-health` 1046 to 1047, `agent-additional-websocket` 1095 to 1096, `agent-root-websocket` 1136 to 1137. The other 20 rows are above line 996 and keep their lines |
| `edgeRoutePlan.js` | 0 of 5 | All five registered rows (`agent-additional-http` 230, `private-workspace-logs` 920, `private-workspace-metrics` 938, `private-runtime-origins` 956, `private-turn-credentials` 977) are above the new block and keep their lines |

`if (routePlan.kind === 'agent-port') {` still occurs twice in `RoutingServer.js`, now at lines 998 and 1096. The registered `agent-additional-websocket` row names the second, which moved by 1 like its neighbours. The new rows were written by a script that took each row of the latest registered blob, added the offset only to lines below the insertion, and refused unless the trimmed source line at the new position equals the row's statement and contains its anchor. The registry file gained only the two new blob entries (144 added lines, none removed).

## Pins outside the registry

| Pin | Where | Before | After |
| --- | --- | --- | --- |
| `canary-status.get` | `router-inventory.mjs` | `RoutingServer.js` blob `09e2aea3`, line 481 | blob `63fe1ff7`, line 481, same statement (the new line is below it) |
| `private-workspace-processes.get`, `private-workspace-processes.post` (new) | `router-inventory.mjs`, `workspaceProcessesRows` | none | `edgeRoutePlan.js` blob `a1d9f0c8`, line 1021, statement `if (pathname === '/api/edge/workspace-processes') {` |

The two new rows follow the `marketplaceLifecycleRows` precedent: they are added after the reviewed prior inventories, pinned to their own blob and line, and checked by `routerSourceDrift` under the label `WORKSPACE_PROCESSES`. The current inventory grows from 136 to 138 rows; `router-live-sessions-inventory.test.mjs` indexes from the end and was updated to match.

## The operation

| Step | What happens |
| --- | --- |
| Plan (`edgeRoutePlan.js`) | On the private listener only, after the `agent-exec` block. `GET` is planned only when the raw request target is exactly `/api/edge/workspace-processes?follow=1` or `...?follow=1&after=<epoch>.<sequence>` (epoch 1 to 64 lowercase hex digits, sequence 1 to 15 decimal digits, the shape `parseCursor` accepts). `POST` is planned only with no query, not even an empty `?`. Any other method or query, and a dot-segment or other spelling that normalises to this path, is 400 `WORKSPACE_PROCESSES_REQUEST_INVALID`. A spelling that does not normalise to it (for example `workspace%2Dprocesses`, or a path below it) is not this operation and falls through to 404 `PRIVATE_ROUTE_SURFACE_DENIED`. The plan is `kind: 'private-operation'`, `operation: 'workspace-processes'`, with `workspaceProcesses: { action: 'stream', cursor }` or `{ action: 'request' }` |
| Authorization (`privateRouter.js`, not registered) | The caller ACL admits `GET` and `POST` on that one path, for callers from `workspaceProcessConsumersOf(plan.snapshot)`: current agent instances whose manifest sets `routerAccess.workspaceProcesses: true` in the request's verified generation. Nobody is admitted when no manifest declares it. The existing private checks apply unchanged: exact current instance and enable generation, hardware availability of the caller, assertion bound to method, path, query and body hash, and the per-caller replay cache. A caller without the grant is 403 `PRIVATE_CALLER_DENIED`; a replayed assertion is 401 |
| The grant (`edgeGeneration.js`, not registered) | Derived per request like `agentExec`, so stored generations stay valid and `compiled.security` is unchanged. Compilation calls the boolean validation explicitly, so a non-boolean value fails the build. In the targeted-publication guard a new row, `process inventory access`, is compared the way `agent lifecycle access` is, including whether the target's own route holds it, so a targeted restart or reinstall can neither give its own route the grant nor take it away |
| Dispatch (`RoutingServer.js`) | One line after the `agent-exec` line, in the same lazily imported form: `workspaceProcesses/route.mjs`, `handleWorkspaceProcessesRequest`. It runs after the body was read (at most 10 MiB, as for every private request) and after `authorizePrivateRoutePlan` |
| Handler (`workspaceProcesses/route.mjs`, new, not registered) | `commitRoutePlan` first for both methods (503 `edge_generation_changed`). `GET` answers 200 `application/x-ndjson` with the records of the inventory; the stream ends when `routePlan.lease.isCurrent()` stops holding (checked on every record and once a second), when the client closes, or when 8 MiB of records are unsent; an ended stream that has not finished within 5 s (a peer that stopped reading) is destroyed. A caller instance may hold at most 4 open streams; one more is 429 `too_many_streams`. `POST` takes a JSON body of at most 64 KiB (413 `request_too_large`): `action: "policy"` replaces the monitoring switch list, and the optional `scanPrivateHome` list of agents whose scripts in the private home may be handed over, with the verified caller as `setBy` (the inventory validates both lists; `scanPrivateHome` is not in section 5.4 of the Phase 0 report and was added to the inventory core while this change was written); `action: "file"` hands over the bytes of one eligible file of a running program, named by its identity and reported SHA-256, never by a path; a hand-over that makes no progress for 30 s is destroyed with its file stream. Every refusal is `{ "ok": false, "code" }` with the status defined in section 5.4 of `SECURITY_MONITOR_PHASE0_RESULTS_2026-12-10.md` |

What it returns: process records as fixed in that contract (masked command lines, executable and script identity, fingerprints, usage, gaps), the agent references holding the grant, the switch list, and on request the bytes of an executable or an eligible script with the header `ploinky-file-sha256`. A file whose bytes do not hash to the requested value has its last chunk withheld and the connection destroyed. It returns no environment, open files or network data, and it has no stop or kill operation. Nothing in the handler logs a command line, file bytes or the assertion; it logs the caller, the policy revision and entry count, and the file kind with a refusal code or size.

## Checks

| Check | Result |
| --- | --- |
| `router-source-drift.test.mjs` and the whole harness, `node --test tests/security/authorization/*.test.mjs` through `run-ploinky-tests.sh`, before this change at `e6b72a20` plus the uncommitted inventory core | 290 tests: 289 pass, 0 fail, 1 skipped |
| The same, after this change | 291 tests: 290 pass, 0 fail, 1 skipped. The skipped test is the RoboFlow and RoboTeam probe against a real server, which needs an AssistOSExplorer checkout that this machine does not have at the expected path. The added test is the one for the two new rows |
| Unit tests of the operation (`tests/unit/workspaceProcessesRoute.test.mjs`, `workspaceProcessesRoutePlan.test.mjs`, `workspaceProcessesRouteGrant.test.mjs`) | See the implementation report; they cover the planner cases, the ACL with and without the grant, the 401 replay, the build validation and the targeted-publication row, and the handler |
| Live authorization run | Not done. The new rows have no probe and no entry in `acceptance/expected-gaps.json` |
| Independent review of this registration | Not done yet |

## Not assessed

| Point | Why it is open |
| --- | --- |
| What a holder of the grant can learn about other agents through the stream and the file hand-over | That is the purpose of the operation and belongs to the security review of the inventory core, not to this registration |
| Whether the acceptance policy needs gap or check entries for the two new rows | `acceptance/` was not changed; see the implementation report |

## Follow-up to the body limit review

Router source `48dab8af88b392632e8788848b008b2cf32bebbf9607fb3c24c917cc8a73e4a3` passes the verified route plan to the first private body read at line 929. The workspace-processes operation accepts at most 64 KiB there, before assertion verification. Every registered dispatch statement, line and anchor matches the preceding blob. The canary status row still refers to line 481.
