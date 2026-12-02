# Router source reference review for Marketplace restart and reinstall, 2026-12-02

`authHandlers/marketplaceRoutes.js` gains the `restart_agent` and `reinstall_agent` actions of `POST /api/marketplace/agents`. Its bytes move from `a91b50f1` to `cc961320`. Every registered row keeps its statement and anchor; only its line moves.

This record is not a substitute for a security review.

| Row | From | To |
| --- | --- | --- |
| marketplace-repos-read.get | 1045 | 1161 |
| marketplace-agents-read.get | 1014 | 1130 |
| marketplace-install_repo.post, marketplace-uninstall_repo.post | 1137 | 1254 |
| marketplace-enable_agent.post | 1163 | 1280 |
| marketplace-disable_agent.post | 1187 | 1303 |

`router-inventory.mjs` adds two rows after the reviewed prior inventories, pinned to the same blob and to line 1312 (`} else if (isMarketplaceLifecycleAction(action)) {`): `marketplace-restart_agent.post` and `marketplace-reinstall_agent.post`. The baseline, candidate and canonical entries of the prior inventories are unchanged.

| Check before the new dispatch | Where it stays |
| --- | --- |
| Administrator session, then exact Origin and mutation proof | Before the body is read, as for enable and disable |
| Captured `PROD` | `marketplaceMutations.mjs` lists both actions as `disabled`, so the request is 403 `disabled_in_production` before the target is read |
| Agent assertions | `agentAllowed` still lists only `enable_agent`: 403 `agent_action_forbidden` |
| Route lease | Committed at the handler top, after the body, and again right before the worker starts |
| Target | Exactly one enabled non-canary registry record of `repo/agent` and alias with a readable manifest, else 409; a reinstall of a drained agent is 409 |

The agent listing adds `instances`, `restart` and `reinstall` per agent. `projectMarketplaceAgent` removes `statusDetail` from each instance for callers who are not administrators or machine callers.

The scoped acceptance policy (`acceptance/policy.json`) and its enumerated files are unchanged: they describe the four Marketplace actions of the accepted candidate, and a live run of the two new rows is pending.

## Parent status, lifecycle failures and Disable of one instance

`authHandlers/marketplaceRoutes.js` moves again, from `cc961320` to `0c693516`. Every registered row keeps its statement and anchor; only its line moves. The prior blob entries stay as reviewed.

| Row | From | To |
| --- | --- | --- |
| marketplace-repos-read.get | 1161 | 1246 |
| marketplace-agents-read.get | 1130 | 1215 |
| marketplace-install_repo.post, marketplace-uninstall_repo.post | 1254 | 1339 |
| marketplace-enable_agent.post | 1280 | 1365 |
| marketplace-disable_agent.post | 1303 | 1388 |
| marketplace-restart_agent.post, marketplace-reinstall_agent.post | 1312 | 1410 |

`router-inventory.mjs` pins the two lifecycle rows to the new blob and line 1410.

What changed in the source, and why none of it grants authority:

| Change | Authority |
| --- | --- |
| The parent status of an active agent is derived from its per-instance records, and the lifecycle failure answer carries one decision of status, established code and fields for the receipt and the synchronous body | None. The same administrator-only dispatch, Origin and mutation proof, PROD refusal and route lease run before either; only the content and HTTP status of an answer change |
| `disable_agent` takes an optional `instance`, the container name of one enabled record of the agent | None. The caller is still the administrator, with the same proof and PROD rules. The instance must be a record of the requested agent: an unknown one is refused (409) before any mutation, and several records without an instance are refused (409). The exact record is then passed to the same `disableAgent` |

The scoped acceptance policy (`acceptance/policy.json`) and its enumerated files are unchanged, and a live run of the restart, reinstall and multi-instance disable rows is pending.

## Disable identity at the workspace lock

The Marketplace handler moves from `0c693516` to `f142d3ab`. The six catalog, repository, enable and disable entries retain their statements and lines. The restart and reinstall dispatch moves from line 1410 to 1409 with the same statement.

The Disable route captures the selected registration and passes it to the lifecycle operation. That operation checks the source, exact instance and available runtime identifiers under the workspace and network locks. A request admitted without a registration can clear only a verified static configuration for its source. Dependency status is cleared after the locked operation reports removal of the final instance.

## Fresh route plan for a peer read

`RoutingServer.js` moves from `ea829d41` to `193e132f`. Its 23 registered statements retain the same text and anchors. The canary-status row moves from line 471 to 476 and retains its exact loopback, local CLI administrator, and generation requirements. `edgeRoutePlan.js` moves from `bac9ce1a` to `61c947a5`, preserving its five registered statements and anchors.

Before a supported read reaches normal route authorization, the Router can replace an unverified initial capture or a stale plan with one verified active plan. The successor must preserve route, runtime and access identity when a predecessor is available. The normal authorization path uses the accepted plan. An anonymous public Agent-root read can also use its one recovery attempt before opening a file or connection. The final check still commits the exact current lease. Router commands, delegated requests, mutation proofs, relay admission and unauthorized targets retain their existing checks. Live authorization acceptance remains pending.
