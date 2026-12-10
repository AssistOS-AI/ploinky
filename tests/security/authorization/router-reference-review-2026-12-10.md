# Router source reference review for the coding chat page, Marketplace action logging and the Router port variable, 2026-12-10

Four registered Router files had bytes that no review had registered, so the source drift check refused the checkout. This review registers the current bytes of each. Every registered row keeps its statement and anchor; only its line moves. The prior blob entries stay as reviewed. The intermediate bytes of the commits in between were never registered and are not registered now.

This record is not a substitute for a security review.

| File | Last registered | Now | Commits since the last registered bytes |
| --- | --- | --- | --- |
| `RoutingServer.js` | `193e132f` (`3ed07172`) | `09e2aea3` | `c4ca74db` (2026-12-04, Router port variable), `b986ec68` (2026-12-08, coding sessions in WebChat) |
| `edgeRoutePlan.js` | `61c947a5` (`3ed07172`) | `d6b47542` | `b986ec68` |
| `handlers/webtty.js` | `1e56909d` (`cde3eccc`) | `718e2eac` | `f8fdf4f1`, `bf52bbcf` (2026-12-03), `6058d2da` (2026-12-07), `b986ec68` (2026-12-08), `a25d0b85` (2026-12-09) |
| `authHandlers/marketplaceRoutes.js` | `cde5cace` (`6286baba`) | `1278a795` | `3855881b` (2026-12-04, lifecycle diagnostics) |

For each file the difference between the last registered bytes and the current bytes was read as one diff: 6 added and 1 removed line in `RoutingServer.js`, 7 and 2 in `edgeRoutePlan.js`, 36 and 3 in `handlers/webtty.js`, 62 and 8 in `authHandlers/marketplaceRoutes.js`. The commits in between were not read one by one.

## Rows

| File | Rows | Move |
| --- | --- | --- |
| `RoutingServer.js` | All 23 | Each moves down by 5 lines: `mcp-browser-client` 549 to 554, `internal-agent-control` 564 to 569, `agent-task-cancel` 629 to 634, `agent-task-status` and its alias 686 to 691, `health` 728 to 733, `agent-card` and its alias 817 to 822, `agent-root-proxy` 818 to 823, `agent-mcp` 823 to 828, `agent-openai` 829 to 834, `root` and `root-index` 855 to 860, the four `reserved-` rows 874 to 879, `unix-health` 1041 to 1046, `agent-additional-websocket` 1090 to 1095, `agent-root-websocket` 1131 to 1136 |
| `edgeRoutePlan.js` | All 5 | Each moves down by 1 line: `agent-additional-http` 229 to 230, `private-workspace-logs` 919 to 920, `private-workspace-metrics` 937 to 938, `private-runtime-origins` 955 to 956, `private-turn-credentials` 976 to 977 |
| `handlers/webtty.js` | All 10 | Each moves down by 33 lines: `webtty-ui` and `webtty-ui-slash` 302 to 335, `webtty-assets` 317 to 350, `webtty-discover` 336 to 369, `webtty-discovery-delete` 367 to 400, `webtty-create` 384 to 417, `webtty-stream` 422 to 455, `webtty-input` 476 to 509, `webtty-resize` 500 to 533, `webtty-delete` 567 to 600 |
| `authHandlers/marketplaceRoutes.js` | All 6 | `marketplace-agents-read` 1386 to 1418, `marketplace-repos-read` 1417 to 1449, `marketplace-install_repo` and `marketplace-uninstall_repo` 1567 to 1599, `marketplace-enable_agent` 1593 to 1625, `marketplace-disable_agent` 1616 to 1657 |

Two statements occur twice in `RoutingServer.js`: `&& isAgentTaskStatusProxyPath(agentProxyPath)` (lines 541 and 691) and `if (routePlan.kind === 'agent-port') {` (lines 997 and 1095). The registered rows name the second occurrence of each, which is the one that moved by the same 5 lines as its neighbours.

## Pins outside the registry

| Pin | Where | Before | After |
| --- | --- | --- | --- |
| `canary-status.get` | `router-inventory.mjs` | `RoutingServer.js` blob `193e132f`, line 476 | blob `09e2aea3`, line 481, same statement |
| `marketplace-restart_agent.post`, `marketplace-reinstall_agent.post` | `router-inventory.mjs` | `marketplaceRoutes.js` blob `cde5cace`, line 1637 | blob `1278a795`, line 1691, same statement |
| The five Live Sessions rows | `router-live-sessions-inventory.mjs` | `handlers/webtty.js` blob `1e56909d`, lines 220, 291, 295, 560, 554 | blob `718e2eac`, lines 224, 310, 314, 593, 587, same statements |

The notes and expected access of these rows are unchanged. `webtty-live-sessions.get` is still answered after the administrator gate and before the availability gate: the lines added above it are the three imports and one asset entry, the handler's entry condition above it was widened to accept the coding chat page, and the new file routes sit after the availability gate.

## `RoutingServer.js`

| Change | Authority |
| --- | --- |
| After the existing check that `PORT`, when set, is exactly 8080, the Router calls `releaseServicePortVariable()` so the variable does not remain in the process that runs agent enables, restarts and reinstalls (`c4ca74db`) | None. No route, guard or dispatch statement changes |
| The web terminal dispatch also takes the coding chat page: `if (isRouteMount(pathname, '/webtty') \|\| isCodingChatPage(parsedUrl))` (`b986ec68`) | See the next section |

## The coding chat page

`isCodingChatPage` (`webtty/codingChatRoute.mjs`) is true for the paths `/webchat`, `/webchat/` and `/webchat/index.html` when the query has `mode=coding`. Before this change such a request was planned and answered as any other WebChat request.

| Step | What now happens |
| --- | --- |
| Plan, control host | `edgeRoutePlan.js` plans it as the Router-owned `webtty` surface, as it does a `/webtty` path |
| Plan, agent-root host | 404 `ROUTE_SURFACE_DENIED` unless the host's compiled surfaces include `webtty`; then the `webtty` surface. Before, the path went through `surfaceForPath` like any WebChat path |
| Authentication | On the control host, `authHandlers/authContext.js` (changed in `b986ec68`; not a registered Router source) gives every `webtty` surface plan the context of `/webtty`, the workspace's static agent. The `agent=` query therefore no longer selects WebChat's target or its guest policy for this page. Other `/webtty` paths resolve as before. On an agent-root host the existing host-bound `webtty` context applies. `tests/unit/webttyHandler.test.mjs` covers it |
| Dispatch | `RoutingServer.js` hands it to `handleWebtty` at the web terminal dispatch, which comes before the `/webchat` dispatch |
| Handler | `handleWebtty` accepts the path, then requires a real administrator before anything else (401 `authentication_required` without a user, 403 `administrator_required` otherwise), then the availability gate. A `GET` returns the coding chat page. Any other method on that path matches no session path and is answered 404 `not_found` |

So for that exact query the answer moves from WebChat's policy to administrator only. Every other `/webchat` request, including other values of `mode`, is unaffected. The existing rows `webchat-ui`, `webchat-ui-no-slash` and `webchat-index` expect ordinary users to be allowed and do not describe the `mode=coding` branch, where those users now get 403; no row or probe covers it. This was read from the three files and `authHandlers/authContext.js`, not run.

## `handlers/webtty.js`

All of the following sit behind the administrator gate at the top of the handler. The four routes have no inventory row and none is added here, as with the four coding-session routes noted in the review of 2026-11-27.

| Change | Authority |
| --- | --- |
| `GET /webtty/chat`, `/webtty/chat/` and the coding chat page above | Administrator, then availability. Returns the coding chat page. Its Content-Security-Policy differs from the terminal's: images may also come from `data:` and `blob:`, and frames from `'self'` and any `http:` or `https:` origin. Message links open in a frame with no sandbox (`webchat/sidePanel.js`), so any http(s) page, or any page of this origin, can load inside this administrator page, and a page of the same origin can script it. WebChat itself sends no such policy |
| `GET /webtty/coding-sessions/:id/files?query=` (`:id` is 32 characters) | Administrator, availability, `GET` only. `webtty/codingChatFiles.mjs` then authorizes the session with `manager.authorize(req, routePlan, id, 'watch')`, requires a coding-session profile whose provider is declared as one in the generation's manifests, and requires a current lease that commits (409 `edge_generation_changed`). It lists name suggestions under the session's own working directory, accepts only one `query` parameter, and authorizes again before it answers |
| `POST /webtty/coding-sessions/:id/uploads` | Administrator, availability, `POST` only, then the mutation check before the body is read. The same session rule with `'input'` instead of `'watch'`. No query, no destination header and no overwrite header are accepted; the destination is the session's working directory. The client names the file and may name a relative sub-path (`X-File-Name`, `X-Relative-Path`), which the upload code confines below that directory without following links; missing parent directories are created. The upload itself is the WebChat upload handler with the workspace policy, which authorizes again and refuses if the session or its directory changed |
| `POST /webtty/coding-sessions` | The body limit rises from 8 KiB to 128 KiB. The checks around it are unchanged |
| `webtty-input.post` | After the unchanged authorization and commit, the handler tells the coding timers about the input and passes the request to `manager.input`. The row's statement is unchanged |
| The asset map | Gains the coding chat assets under `chat/`. They are served by the registered `webtty-assets.get` row, after the administrator gate |

`webtty/codingChatFiles.mjs`, `webtty/codingChatPage.mjs` and `webtty/codingChatRoute.mjs` are new and are not registered Router sources. They were read where the handler calls them. The WebChat upload handler, the workspace upload policy, `manager.authorize` and `manager.input` were not read for this review.

## `edgeRoutePlan.js`

The only change is the planning of the coding chat page described above: the import, the agent-root branch and the control-host branch. The five registered statements are unchanged.

## `authHandlers/marketplaceRoutes.js`

| Change | Authority |
| --- | --- |
| `enable_agent` and `disable_agent` log their outcome as `marketplace_lifecycle`, with the action, the agent reference, the alias for a disable, and the actor: the calling agent for an agent request, otherwise the administrator's id and label. A failure to log never fails the operation | None. Who may call either action is unchanged |
| `enable_agent` normalizes the agent reference before the action runs, so the logged reference is the one acted on | None |
| Five more static failure codes are answered, each with a fixed message: `PLOINKY_READINESS_FAILED` (502), `EDGE_GENERATION_SOURCE_CHANGED` (409), `PLOINKY_AGENT_SOURCE_MISSING` (404), `PLOINKY_PROD_GATES_DIRTY` (409), `PLOINKY_PROD_POLICY_UNAVAILABLE` (503). They apply to any Marketplace POST action whose error reaches the shared handler, and to the outcome of an asynchronous activation | None granted. A caller who was already allowed to start the action gets one of these fixed codes and messages instead of 400 `marketplace_action_failed` with the error's own message |
| `disable_agent` moves 41 lines, not 32 like the rows above it, because of the lines added inside the `enable_agent` branch | None |

## Checks

| Check | Result |
| --- | --- |
| `router-source-drift.test.mjs` before this change, at `da4b5d2a` | Failed: `UNREVIEWED_ROUTER_SOURCE` for the four files above |
| `node --test tests/security/authorization/*.test.mjs` after this change, at `da4b5d2a` with these files | 290 tests: 289 pass, 0 fail, 1 skipped. The skipped test is the RoboFlow and RoboTeam probe against a real server, which needs an AssistOSExplorer checkout that this machine does not have at the expected path |
| Live authorization run | Not done. The new routes have no inventory row and no probe |
| Independent review of this registration | Done on the uncommitted change at `da4b5d2a`: every new row and pin checked against the current bytes, no existing registry entry altered, no blocking finding. Its corrections to this note are applied and were not reviewed again |

## Not assessed

| Point | Why it is open |
| --- | --- |
| Whether a page served from this origin and written by an agent (for example through `/workspace-files` or `/blobs`) can be framed inside the coding chat page | Not traced |
| Whether `files` lets any administrator on the host-route list file names in another administrator's coding session | `manager.authorize` was not read |
| The `files` answer is sent without the handler's security headers | Seen in `webtty/codingChatFiles.mjs`; source hardening, outside this registration |
| The startup step that runs before authentication and is keyed on the planned surface | Not read |
