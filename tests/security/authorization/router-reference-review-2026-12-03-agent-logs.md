# Router source reference review for agent logs, 2026-12-03

The private `workspace-logs` operation (`POST /api/edge/workspace-logs` on the private Router surface) gains `source: "agent"` with the actions `list` and `get`. No registered Router file changes: every file in `router-reference-obligations.json` keeps its bytes, and no row, blob, anchor or line moves. The registry and the inventories are unchanged.

This record is not a substitute for a security review.

| Changed file | Registered | Change |
| --- | --- | --- |
| `cli/server/workspaceLogFiles.js` | No | `executeWorkspaceLogOperation` loads `workspaceAgentLogs.js` lazily when `source` is `agent`. The `router` and `policy` sources, `maintenance` and the `Unsupported workspace log source: <source>` message are unchanged. |
| `cli/server/workspaceAgentLogs.js` (new) | No | Lists the agent records of the workspace registry and returns a bounded tail of one agent's output. |
| `cli/server/workspaceAgentLogLines.js` (new) | No | Line masking, engine record parsing, stream merge and the bounded file tail reader used by `workspaceAgentLogs.js`. |
| `cli/commands/logUtils.js` | No | Optional `timestamps` flag on the runtime log arguments; the default argument list is unchanged. |
| `ploinky-box/lifecycle/container-logs.mjs` | No | Exports its existing record-prefix and diagnostic patterns; no behaviour change. |

What stays as it was:

| Check | Where it stays |
| --- | --- |
| Caller ACL | `security.workspaceLogConsumers`, POST only, the one path (`cli/server/privateRouter.js`) |
| Assertion, replay protection, route lease | The unchanged private-operation handler in `RoutingServer.js` |
| Error envelope | Every throw is still HTTP 400 `workspace_log_operation_failed`; the agent source throws only fixed messages |

What widens: a caller in `workspaceLogConsumers` can now read the recent output of every agent in the workspace, canaries included, in addition to the Router and Policy logs. Agent output can contain secrets; the line masking is narrow and best effort, not a safeguard. Any agent that declares `routerAccess.workspaceLogs` gains this access.

The pre-existing `cli/server/handlers/webtty.js` source drift is not registered here.
