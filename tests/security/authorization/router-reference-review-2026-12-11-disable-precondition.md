# Router source reference review for the disable precondition, 2026-12-11

One registered Router file changes: `authHandlers/marketplaceRoutes.js`. The Marketplace action `disable_agent` accepts two optional fields, `expectedInstanceId` and `expectedEnableGeneration`, and refuses with 409 `stale_target` when a given value is not the registered instance's value. This is Phase 1b of the Security Monitor plan (`SECURITY_MONITOR_PLAN_2026-12-10_claude.md`, section 4.4, "Stop button"). This review registers the new bytes. Every registered row keeps its statement and anchor. The prior blob entries stay as reviewed. The new bytes are uncommitted on the branch `security-monitor-process-inventory`, on top of `dbd7561e`.

This record is not a substitute for a security review.

| File | Last registered | Now | Change |
| --- | --- | --- | --- |
| `authHandlers/marketplaceRoutes.js` | `1278a795` (`e6b72a20`) | `c19d4372` | 17 lines added and 1 replaced in the `disable_agent` branch, 16 more lines in all |

Full hash: `c19d4372e80489c6e533220b8875a59e89e1827e63e5bf229b3fdc57fc36d8ca`. The difference was read in full as `git diff` against `dbd7561e`: two hunks, both inside the `disable_agent` branch, after line 1657. The same change adds a comparison to `admitMarketplaceDisable` in `cli/utils/agents.js`, which is not a registered Router source.

## What the change does

| Step | Before | Now |
| --- | --- | --- |
| Input | `agentRef` and an optional `instance` (a string, else 400 `invalid_agent_instance`) | The same, plus two optional strings. A value that is present and not a string is 400 `invalid_expected_instance_id` or `invalid_expected_enable_generation`, answered before the registry is read |
| Admission | The registered record named by `agentRef` and `instance` is snapshotted | The same snapshot. When a given value differs from the record's `instanceId` or `enableGeneration`, admission answers `stale_target`; when the named key is not registered for this agent but another instance of the agent is (an ordinary recreate re-keys the runtime as `NAME__candidate_<12 hex>`), `stale_target`; when no instance of the agent is registered, or the target is static-only, `agent_instance_not_found`. The stale answer carries the running instance's identity so the audit entry names its alias; the given values are not logged |
| Under the mutation lock | The disable routine compares the snapshot with the current record and answers `agent_instance_not_found` on any difference | The routine repeats the whole admission, and when values were given a snapshot difference of the same agent's instance (a new id or generation, another launch, or a replacement under another key) answers `stale_target`; only the loss of every instance of the agent stays `agent_instance_not_found`. A request without the fields gets the previous answers |
| Answer | | 409 `{ "ok": false, "error": "stale_target", "message": "A different instance of this agent is running now. Review the current instance before disabling it." }`. Nothing is mutated and the running instance keeps running. When the difference appears only on the second look, after the disable routine's canary reconciliation of the admitted target has run (an order this change does not alter), the canary teardown has already happened and only the target itself is left alone |

## Rows

| Row | Registered statement | Line before | Line now | Why its meaning is unchanged |
| --- | --- | --- | --- | --- |
| `marketplace-repos-read.get` | `const marketplacePayload = async () => ...` | 1449 | 1449 | Above the change |
| `marketplace-agents-read.get` | `...buildMarketplaceAgents(req.user, options),` | 1418 | 1418 | Above the change |
| `marketplace-install_repo.post` and `marketplace-uninstall_repo.post` | `} else if (action === 'install_repo' \|\| action === 'uninstall_repo') {` | 1599 | 1599 | Above the change |
| `marketplace-enable_agent.post` | `} else if (action === 'enable_agent') {` | 1625 | 1625 | Above the change |
| `marketplace-disable_agent.post` | `} else if (action === 'disable_agent') {` | 1657 | 1657 | The dispatch statement is the same line. Who reaches the branch is decided before it: the administrator session and the browser proof, and for agents the allow-list that holds only `enable_agent` (`agentAllowed`), so a verified agent still cannot disable. The new fields only add refusals inside the branch |
| `marketplace-restart_agent.post` and `marketplace-reinstall_agent.post` (pinned in `router-inventory.mjs`, not in the registry file) | `} else if (isMarketplaceLifecycleAction(action)) {` | 1691 | 1707 | Moved down by the 16 net added lines. The branch is not touched |

## Pins outside the registry

| Pin | Where | Before | After |
| --- | --- | --- | --- |
| `marketplace-restart_agent.post`, `marketplace-reinstall_agent.post` | `router-inventory.mjs` | `marketplaceRoutes.js` blob `1278a795`, line 1691 | blob `c19d4372`, line 1707, same statement |

No other file pins `marketplaceRoutes.js`. The registry file gains one blob entry, `c19d4372`, with the six rows above, and keeps every earlier entry. It is byte-identical to `json.dumps(indent=2)` plus a trailing newline.

## Authority

| Question | Answer |
| --- | --- |
| Who may call `disable_agent` | Unchanged. The new code runs after the body is read and the lease committed (`marketplaceRoutes.js` lines 1527 to 1536) and inside the `disable_agent` branch, which is reached for an agent caller only through `agentAllowed`, which lists `enable_agent` alone for the agents resource. The session, Origin and CSRF checks that precede line 1526 were not re-read for this review; this change does not touch them |
| Can the fields widen what a call may do | No. Each given value can only add a refusal. A request without them takes the same path as before |
| Can a caller learn an instance identity from the answer | No. The answer names neither value; it carries one fixed message |
| Which instance is disabled | Still only the registry key named by `instance` (or the only record of the agent). The values never select a key: a key that is not registered answers `stale_target` while another instance of the agent runs, and an unknown key of an agent without instances, a canary record or a target with only a static registration answers `agent_instance_not_found`; in every case nothing is removed and the instance that runs is not selected |
| Does a value of an agent without the identity fields match | No. A record without `instanceId` or `enableGeneration` never equals a given string, so it answers `stale_target` |
| What the values are | The two strings the workspace-process stream publishes as `owner.instance` and `owner.enableGeneration`. The stream computes `String(record?.instanceId \|\| <PLOINKY_AGENT_INSTANCE_ID of the container's launch environment> \|\| '')` (`workspaceProcesses/routerInputs.mjs`, `containerListFrom`), and the same for the generation. For a container whose registry record has both fields, which is every record this code creates, that is the record's own value. A record that lacks a field publishes the environment value, which this check refuses as `stale_target` because the comparison reads the record only |

## Checks

| Check | Result |
| --- | --- |
| `router-source-drift.test.mjs` and the Marketplace registry test with the new source and the old registry | Failed, as expected: the new bytes were unregistered |
| `node --test tests/security/authorization/*.test.mjs` after this change | 291 tests: 290 pass, 0 fail, 1 skipped (the RoboFlow and RoboTeam probe that needs an AssistOSExplorer checkout this machine lacks at the expected path) |
| Unit tests | `tests/unit/agentDisableExpectedInstance.test.mjs` and `tests/unit/marketplaceDisableExpectedInstance.test.mjs`, with the existing disable and Marketplace suites |
| Live authorization run | Not done. No row or probe changes: the route, the method and the access class are the same |
| Independent review of this registration | Not done |

## Not assessed

| Point | Why it is open |
| --- | --- |
| The Explorer page that will send the fields | A later phase |
| Whether a value that is an empty string should be a 400 | It is a string, so it is compared and refused as `stale_target` |
