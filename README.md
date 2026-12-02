# Ploinky

Ploinky is a lightweight runtime for AI agents. It is technology‑agnostic: an agent can be implemented in any language as long as it reads from stdin and writes to stdout (a simple console process). Ploinky exposes that process as a terminal (Console) and also as a chat interface — the chat mirrors the same TTY stream for a nicer UX.

Beyond a single agent, Ploinky supports a multi‑agent workspace. Each agent runs in its own container. A local web router serves a simple web app and proxies API calls to the containers, so you can build applications that orchestrate multiple agents. A companion cloud component (in progress) will host multiple such custom apps, each with its own agents and routes.

See [local instruction skills](docs/local-instruction-skills.md) for launch scope metadata, RoboTeam's catalog boundary, and skill installation that preserves local edits. Default and manifest skills use relative symlinks. Update does not install, export, prune or validate skills; use the explicit skills commands to manage them.

## Prerequisites

The public `ploinky` command requires Node.js 22 or newer and rootless Podman.
Native Linux hosts use a supported baseline of Podman 5.4.0 or newer; macOS
uses Podman Machine. Docker and arbitrary remote engines are unsupported for
the outer Box. Git is needed to clone and update the host checkout. The
[bootstrap installer](#quick-install) checks these tools and installs or
upgrades what it can.

Run `ploinky diagnose` from the workspace to check the host environment:

| Requirement | What must be available |
| --- | --- |
| Rootless runtime | A regular login account, `newuidmap` and `newgidmap`, working user namespaces, and at least 65,536 contiguous mapped container UIDs and GIDs starting at zero |
| Nested devices | Read/write access to the `/dev/fuse` and `/dev/net/tun` character devices |
| Confinement | Seccomp support |
| Runtime helpers | The executable conmon and OCI runtime paths selected by `podman info` |
| Networking | The configured `pasta` (provided by `passt`) or `slirp4netns` executable, and the selected Netavark executable when applicable |
| Storage | The configured overlay mount helper, if one is selected; native overlay does not require host `fuse-overlayfs` |

By default, the Box runs nested Podman with cgroups disabled and sets no outer
CPU quota. An agent requesting CPU, memory or process limits is refused when
those limits cannot be enforced. With `PLOINKY_BOX_HARDWARE_LIMITS=on`,
nested-agent limits require writable delegated cgroup v2 with `nsdelegate`, the
verified runtime configuration, and the controller needed by each requested
resource. A missing controller refuses the affected agent; it does not prevent
unrelated agents from starting. See
[Hardware limits for agents](#hardware-limits-for-agents).

The general host prerequisite survey runs when `ploinky diagnose` or
`ploinky repair` is requested. Commands such as `ploinky start explorer` attempt their deployment
directly; a deployment failure retains its original error and exit code and
suggests running `ploinky diagnose`. The Node launcher guard, immutable image
contract, ownership, isolation and runtime readiness checks still apply to the
operations they protect. Ploinky never installs host packages or changes host
security configuration automatically.

For a Debian/Ubuntu installation, start with
`sudo apt-get update && sudo apt-get install podman uidmap passt conmon crun catatonit`.
Verify `podman --version` meets the minimum: an older distribution may need an
OS upgrade or a supported newer package source. Install other helpers only when
diagnostics report they are missing from the selected configuration.
Catatonit supplies the usual `--init` helper; a custom configured init path is
resolved by Podman rather than rejected because catatonit is absent from PATH.
Subordinate UID/GID ranges must be allocated by an administrator without
overlapping other users' ranges. After changing existing mappings, stop your
containers and run `podman system migrate` as your normal user before retrying.

Use the official [Node.js downloads](https://nodejs.org/en/download),
[Podman installation guide](https://podman.io/docs/installation), and
[rootless setup guide](https://github.com/containers/podman/blob/main/docs/tutorials/rootless_tutorial.md)
for your distribution. The packages inside the Box are checked separately by
its immutable image contract and entrypoint; they need not all be installed on
the physical host.

## Diagnose a failed deployment

```bash
cd /path/to/workspace
ploinky diagnose
ploinky --port 8082 --udp-port 7001 diagnose
ploinky diagnose --json > diagnosis.json
```

Run diagnostics as the normal deployment account on the physical host. The
report lists `PASS`, `FAIL`, `WARN` and `SKIP` checks, the actual commands and
exit codes, bounded redacted errors, and a next step for each failure. Independent
checks continue after a failure; dependent probes explain why they were skipped.
Progress goes to stderr, so `--json` produces a machine-readable stdout report.
Exit status is `0` for completed probes, `1` for failures and `2` when required
probes cannot be completed. A warning about unreadable loaded AppArmor policy
does not pretend that installed profile text proves kernel behavior.

Each failed or warning check links to remediation actions with explicit
privilege and automation labels:

| Label | How to proceed |
| --- | --- |
| `AUTO (no sudo)` | Run `ploinky repair` to apply the supported action after fresh safety checks |
| `MANUAL (no sudo)` | Follow the instructions as your normal user; the action needs your choice or review |
| `SUDO REQUIRED` | Ask an administrator to perform the listed system change or inspection |
| `MANUAL (privilege undetermined)` | Inspect the reported cause first; the evidence does not yet establish which privilege is needed |

Required administrator actions are grouped separately from optional
administrator diagnostics. An unreadable AppArmor policy or a missing literal
source rule alone is not a deployment blocker. A confirmed policy denial needs
administrator review. Installing system packages, allocating subordinate IDs,
and changing host device or security policy require administrator privileges.
Personal PATH, connection, port and storage choices remain manual user actions.

Diagnostics inspect Node/PATH, Podman and its selected helpers, subordinate
identity mappings, devices, storage driver/configuration, login/cgroup context,
seccomp, SELinux and AppArmor. They check the selected TCP/UDP ports, accounting
only for the existing owned Box's reservations. Installed profile checks cover
the nested namespace and FUSE cleanup paths that can block container startup.

Runtime probes create a temporary workspace on the selected filesystem and use
the normal image verification and Box lifecycle. They may pull the configured
Box image if it is missing, then export its verified immutable image for the
isolated inner stores. Host registry credentials are not copied into containers.
The probes exercise image loading, container creation/start/exec/removal,
mounted-file write/rename/read/unlink, registry DNS/HTTPS and a deeper Podman
engine using the existing nested-container confinement options. This can take
several minutes and needs temporary disk space for the image archives/stores.

The active deployment is not stopped, restarted or repaired. Temporary resources
are removed only after their identities are revalidated; cleanup failure is a
failed diagnostic with retained-resource information. No host profile, firewall,
storage driver or credentials are changed. Commands referencing removed test
containers are evidence of that attempt; rerun `ploinky diagnose` to reproduce
them. Diagnosis checks deployment infrastructure; it does not replay arbitrary
agent install hooks, start user workloads or replace application E2E tests.

## Repair user-level deployment issues

```bash
cd /path/to/workspace
ploinky repair --dry-run
ploinky repair
ploinky --port 8082 --udp-port 7001 repair
ploinky repair --json > repair.json
```

Run repair on the physical host as the regular deployment account. It rejects
execution as root and never invokes `sudo`. It first inspects the current
environment, applies eligible actions under the selected workspace's mutation
lock, then runs the full deployment diagnostics to verify the result. The
supported automatic actions are:

| Action | Eligibility and scope |
| --- | --- |
| Restrict saved Router binding permissions | Remove group/other permission bits from the exact validated, user-owned binding file. Shared-writable records, unsafe paths, and foreign ownership require manual review. File content stays intact. |
| Download a missing Box image | Pull the configured qualified registry reference only after confirming it is absent and the rootless engine is usable. Cached images are not refreshed. |
| Start an existing Podman Machine on macOS | Start the selected stopped Machine only after verifying its rootless settings and unchanged selection. No Machine is created or reconfigured. |

`--dry-run` previews those actions using inspection only: no repairs, mutation
lock, or temporary deployment probes. `ploinky --dry-run repair` is equivalent.
The regular command runs full diagnostic probes after its repairs, even if no
automatic action was eligible. These probes have the temporary-resource and
image-download behavior described above; a preview does not prove deployment
readiness.

The final report shows each repair outcome and the remaining actions, including
a separate list of required administrator steps. Run those steps separately,
then rerun `ploinky diagnose`. Optional administrator inspections stay optional.
An unresolved manual user action can still block deployment even when no sudo
steps remain. Repair exits nonzero if an action failed, verification failed, or
required probes could not be completed. The JSON report includes `before`,
`after`, `outcomes`, `remainingActions`, `sudoRequired`, and `exitCode`.

Repair never restarts the active workspace, edits host profiles, resets Podman
storage, terminates conflicting listeners, changes registry credentials, or
executes diagnostic hint text as shell commands. Ordinary deployment commands
suggest `ploinky diagnose` on failure; they do not invoke repairs automatically.

## Quick install

```bash
curl -fsSL https://www.ploinky.com/install.sh | bash
```

The bootstrap installer detects Linux or macOS, checks Node.js 22+, Podman and
Git, installs or upgrades what it can after confirmation, clones Ploinky, and
adds the `ploinky` command to your `PATH`. It asks for confirmation before
installing anything, reuses an existing checkout when one is present, and
otherwise clones Ploinky into `~/.local/share/ploinky/src`. If `ploinky` is
already on your `PATH` it leaves it untouched; otherwise it adds the checkout's
`bin` directory to your `PATH`. When it cannot install a prerequisite
automatically it prints the manual commands and continues. When it finishes,
run `ploinky start explorer` from your workspace.

## Getting started

```bash
# Clone and setup
git clone https://github.com/AssistOS-AI/ploinky.git
cd ploinky
export PATH="$PATH:$(pwd)/bin"

# Start the CLI
p-cli

# Enable an agent and start the workspace
enable agent my-agent
start my-agent 8080

# Browser chat surface (after Router login)
# http://localhost:8080/webchat/
```

## Usage

You can use Ploinky in two ways:

1.  **From within the project directory:**
    As shown in the "Getting started" section, you can run `p-cli` from within the cloned project directory.

2.  **Globally from any directory:**
    To use `ploinky` from anywhere, you need to add its location to your shell's configuration file (e.g., `.bashrc`, `.zshrc`).

    Add the following line to your `~/.bashrc` or `~/.zshrc` file, replacing `~/path/to/ploinky` with the actual path to your ploinky directory:

    ```bash
    export PATH="$PATH:~/path/to/ploinky/bin"
    ```

    After adding the line, restart your shell or run `source ~/.bashrc` (or `source ~/.zshrc`). You can then use `p-cli` or `ploinky` from any directory. For example:

    ```bash
    ploinky list agents
    ```

By default, the public entrypoint reconciles and starts one managed outer
runtime, then runs Ploinky core inside it. The runtime mounts the local checkout
read-only at `/opt/ploinky` and bind-mounts the selected host workspace
read-write at that same absolute path. The workspace path is also the runtime
working directory and its `PLOINKY_WORKSPACE_ROOT`, so a workspace at
`/home/user/project` is `/home/user/project` on the host, in the runtime, and in
the project grant of global and development agents. Ordinary agent containers
run one level inside this runtime and receive their project at that same path, so
host files are immediately visible to agents and files or directories created
there by agents persist on the host. Isolated agents keep their private project
and home at `/root`.

The workspace path must be mountable at itself: it is rejected before any Box
change if it contains `:`, a backslash, or a control character, ends with whitespace, or
replaces, contains, or lies inside a Box-owned location such as `/opt/ploinky`,
`/usr`, `/etc`, `/tmp` itself, the Box home configuration and stores, or the
`/Agent`, `/code`, `/shared`, `/root`, and `/home/agent` agent runtime paths.
Directories below `/tmp` or `/var/tmp` remain valid workspaces. `ploinky
diagnose` reports this check. Boxes and runtime images from the former fixed
`/workspace` layout are incompatible: they are rejected, not migrated, and a
Box must be recreated from an image whose working directory is `/` and whose
environment has no workspace root. The dependency cache and nested image cache are bind-mounted from
`<workspace>/.ploinky/box/dependencies` and `<workspace>/.ploinky/box/images`,
so they survive destroy and recreate; nested container state does not. The outer
runtime has four durable host binds and one transient `/tmp` tmpfs created with
`rw,exec,nosuid,nodev,mode=1777,notmpcopyup`; it owns no named volume. The tmpfs
is empty on every outer boot, so inner Podman runtime metadata cannot survive a
stop/start. Transient Unix sockets stay under the outer runtime's private
`/run/ploinky` filesystem so the writable host bind remains portable through a
macOS Podman Machine.
Dependency-cache seeding inside the Box likewise uses `cp -a` copies instead
of hard links or Node's recursive copy because shared macOS bind mounts cannot
preserve those operations reliably across the outer and nested containers.
The image build (`container-image-builds`) selects the MCP SDK and packages it
into `ploinky-box`. On startup the Box checks that supplied package (its name,
its entry point and a plain file tree) and copies it into
`/opt/ploinky/node_modules`, keyed by the Box image that carries it; a fresh
workspace therefore performs no MCP SDK Git or npm operation and needs no
GitHub credentials. Ploinky compares the SDK with no expected revision and
hashes none of its files.

Automatic repository bootstrap prepares `AchillesIDE`, `AchillesCLI`, and `copilot-agents`, reusing matching workspace checkouts before cloning missing repositories into `.ploinky/repos`. Explorer's manifest declares its additional repositories and uses `webmeet/liveKitServerAgent` for LiveKit (the WebMeet agents live in the `webmeet` repository; `multimedia`, `soplangAgent`, `tasksAgent` and `webAssist` live in `legacy-agents`; `soul-gateway` and `roboTeamAgent` live in `AchillesIDE`). The `basic` repository is optional: install it explicitly with `ploinky install repo basic` when needed.

### Production switch (`PROD`)

`PROD` is a `ploinky var` (`true` or `false`, default `false`) kept in the controller-only encrypted store (`.ploinky/data/.secrets`), which agents cannot write. It switches production-gated features off for a deployment. It is independent of `PLOINKY_REPOS_SOURCE` and of the workspace profile, with one coupling: `PROD true` requires the workspace profile `prod`.

```sh
ploinky profile prod
ploinky var PROD true     # stored now; active after the next start or whole restart
ploinky restart
```

- `ploinky var PROD` accepts exactly `true` or `false`. Any other value (`True`, `1`, `'true '`, an empty or oversized value) is refused with `PLOINKY_PROD_INVALID` and the store is unchanged. A value that is already stored but invalid makes `start` and a whole `restart` refuse before anything is stopped; `ploinky var PROD true|false` repairs it.
- `ploinky var PROD true` with another profile selected, `ploinky profile <name>` or `ploinky start --profile <name>` with `PROD true` stored and a profile other than `prod`, all refuse with `PLOINKY_PROD_PROFILE_MISMATCH` before any mutation. `ploinky var PROD false` first lifts the coupling. Profile `prod` with `PROD false` only warns.
- The stored value takes effect only when a deploy-path command captures it: `start` and a whole `restart` write the captured value to the controller-only file `.ploinky/data/mcp-prod-gates.json`. The Router, the Marketplace and every agent use only that captured value, so a stored change never takes effect at a Router-only restart (`ploinky restart router`), a watchdog respawn or per call. `ploinky profile show` prints `PROD` (stored) and `PROD (active)` (captured).
- The workspace `.env`, the caller's `PROD` environment variable and a manifest `env` entry named `PROD` never select it: the first two are ignored (the Router environment drops them) and the manifest entry is a validation error.
- Agents receive the captured value as a read-only `PROD` environment variable; a manifest `secrets` entry named `PROD` reads as missing. An unreadable or missing capture is treated as `true` (fail closed). What `PROD true` switches off is listed under [Production-gated features](#production-gated-features).
- A host `ploinky start` or `ploinky restart` on a running Box first runs the inspect-only in-Box `profile assert`, so a mismatch is refused before the Box is touched.

### Production-gated features

While the captured `PROD` is true, the Router refuses these features. The gates act on the value captured by `start` or a whole `restart`, never on the stored var (see [Production switch](#production-switch-prod)).

- **MCP tools.** A tool in an agent's `mcp-config.json` that carries the `prod-disabled` tag (a modifier: it never changes the tool's `authenticated`, `admin` or `internal` class) is refused with `403 PROD_DISABLED` and omitted from `tools/list`, for users and agents alike, and no persisted policy entry re-enables it. `start` and a whole `restart` read every enabled and graph route's `mcp-config.json` and record the tagged tool names per route in `.ploinky/data/mcp-prod-gates.json`. Under `PROD true` every captured route's `mcp-config.json` must be tracked and identical to git `HEAD` (tagged or not): a modified, staged, untracked, symlinked or non-git file refuses with `PLOINKY_PROD_GATES_DIRTY` before anything is stopped, so a deploy cannot capture a gate set it did not review. Editing the file afterwards changes nothing until the next start or whole restart. `ploinky restart router` and a watchdog respawn reuse the captured file. An enable (CLI, Marketplace or agent) merges only its own route into it, runs the same check under PROD, and never changes the captured `prod` value. An absent or unreadable capture is treated as `PROD true` and answers MCP calls with `503 PROD_POLICY_UNAVAILABLE`.
- **Marketplace.** A non-`GET` request to a resource other than `repos`, `agents`, `cache` or `hardware-limits` is refused with `403 {"error":"disabled_in_production"}` before authentication. For `repos` and `agents` the action is checked right after the request body is parsed: `install`, `remove`, `install_repo` and `uninstall_repo` are disabled, `restart_agent` and `reinstall_agent` are disabled (agent code changes only through the deploy workflow), `enable_agent` and `disable_agent` stay allowed, and any other action is refused. `cache` and `hardware-limits` keep their own handling. `GET /api/marketplace/agents` reports `permissions: { canManage, canRestart, canReinstall, production }`; under PROD `canRestart` and `canReinstall` are false. The tables live in `cli/server/authHandlers/marketplaceMutations.mjs`.
- **WebTTY.** The Box shell target is refused at launch and by the periodic session check; agent targets are unaffected.
- **`ploinky expose`** edits an agent manifest and is refused while the stored or the captured `PROD` is true.

### Environment profiles

The workspace profile is exactly one of `default`, `dev`, `qa` and `prod`, valid whatever the installed manifests declare (`ploinky profile prod` works before any repository exists). Local work uses `default`; `dev` is for a named shared development deployment. A manifest declares all four under `profiles`; `qa`, `dev` and `prod` are `{}` when they add nothing to `default`. A name that is not one of the four, such as a role name like `embedded`, is refused by `ploinky profile` and by `ploinky start --profile`; a stored role or unknown name in `.ploinky/profile` is read as `default` with one warning.

- Profiles are single-select. An agent record or an `enable` pin that names an environment (`default`, `dev`, `qa`, `prod`) follows the workspace profile: its own name when the manifest declares it, otherwise `default`. At the next `start` or whole `restart` a record whose profile changes gets a new runtime identity and its predecessor is removed, for enabled agents inside and outside the start graph alike. A role pin (`embedded`, `explorer`, ...) names a purpose rather than an environment and stays explicit.
- Targeted `ploinky restart <agent>`, watchdog recovery and `ploinky update` keep the recorded profile. A profile switch takes effect only through `start`, a whole `restart` or `enable`.
- `ploinky enable agent` refuses an operator-supplied per-agent environment profile that differs from the workspace profile (`PLOINKY_PROFILE_ENVIRONMENT_SCOPE`).
- Under the captured `PROD` every agent must declare `prod`: an agent without it refuses at `start`, whole `restart` and `enable` (`PLOINKY_PROFILE_NOT_FOUND`).
- `PLOINKY_PROFILE` keeps the resolved name; `PLOINKY_PROFILE_ENV` is `development` (for `default` and `dev`), `qa` or `prod`.
- `ploinky profile check [--require a,b]` checks that every enabled agent and every agent in the static agent's dependency graph declares each required profile (default `default,dev,qa,prod`) as an object; it exits non-zero on any failure and when no agent is enabled. `node cli/tools/checkManifestProfiles.mjs [--require a,b] <repoRoot>...` applies the same rules to repository roots: exit 0 when at least one manifest was found and all pass, 1 when any fails, 2 when no manifest was found (never a pass).

### Agent repositories in the workspace

You can keep agent repositories directly inside your [workspace](docs/wiki.html#definition-workspace). Every operation that selects an agent repository's source prefers the matching workspace checkout over `.ploinky/repos/<repository>`. This includes discovery, installed/active lists, Marketplace inventory, manifest and dependency preparation, and source selection for new runtimes.

For example, when Ploinky runs in `work`, it can use `work/AssistOSExplorer` for the registered repository `AchillesIDE` because its Git origin matches the registered URL. The cached `work/.ploinky/repos/AchillesIDE` is then unused for source selection. The agent still has the identity `AchillesIDE/explorer`.

A matching folder named after the registered repository takes priority; otherwise Ploinky matches Git origins among direct workspace children containing agent manifests. With no local match, it uses `.ploinky/repos`. Automatic preparation reuses the local checkout without switching its branch. An explicit repository update can pull into that checkout; uninstalling it unregisters it while preserving its files. Already running instances retain their selected source until a lifecycle transition creates a new runtime. See [repository selection and lifecycle details](docs/operations.html#workspace-agent-repositories).

#### Use only `.ploinky/repos` in production

In production, a workspace checkout is a risk: agents with workspace access (for example globally enabled agents, which see the whole workspace read-write at its host path) could modify it, and the next restart would run the modified code. Set `PLOINKY_REPOS_SOURCE=prod` to make Ploinky ignore workspace checkouts for every agent and skill repository:

```sh
PLOINKY_REPOS_SOURCE=prod ploinky restart   # or start, update
```

- `prod`: only the managed copies under `.ploinky/repos/<repository>` are resolved, listed, installed and run. Installation clones into `.ploinky/repos` even when a matching workspace checkout exists, and uninstalling removes the managed copy.
- `dev` (the default): workspace checkouts take precedence, as described above.
- Any other value is refused before anything changes.
- The values are independent of manifest profiles (`ploinky profile`): `prod` here selects only where repositories come from.

The host records the value in the Box environment, which every in-Box process (commands, Router, Watchdog) inherits, so it takes effect only after `ploinky start`, `ploinky restart` or `ploinky update` recreates the Box; the running agents are then restarted from the new source. The setting is kept: later commands without the variable keep the Box's current source, and `PLOINKY_REPOS_SOURCE=dev ploinky restart` switches back. Other commands never change it and print a note when the variable differs from the running Box. Only the host environment selects it: the value in the workspace `.env` or in secrets is ignored. Repositories declared with `link-install` are workspace checkouts by design and are not affected. The GPU wiring follows the same source: only manifests under `.ploinky/repos` can declare `containerSecurity.gpu`. A Box created after `ploinky destroy` takes the variable from the environment of the command that creates it.

| Invocation | Documented effect |
| --- | --- |
| `ploinky` or `p-cli` | Reconcile/start outer runtime; open Ploinky REPL |
| `ploinky cli` | Reconcile/start outer runtime; open `/bin/bash` as `podman` in the workspace directory, at its host path |
| `ploinky cli <agent>` | Reconcile/start outer runtime; attach to that agent's manifest CLI |
| `ploinky start ...` | Reconcile/start outer runtime; start the graph behind the fixed boundary |
| `ploinky restart AGENT` | Replace one agent's runtime in the existing Box generation; a routed managed container is drained and replaced only after it exits 0 within 35 seconds, otherwise its route stays draining and automatic replacement is blocked |
| `ploinky restart AGENT --accept-failed-drain CONTAINER_ID` | Replace the stopped container whose targeted drain was refused (its full `containerId` from `.ploinky/agents.json`), accepting possible loss of data it did not persist, and reopen the route after readiness |
| `ploinky --port <tcp> --udp-port <udp> start ...` | Select the physical Router TCP and media UDP ports; the in-Box Router target remains `8080/tcp` and the in-Box media listener equals the selected UDP port (default `7882/udp`) |
| `ploinky bind [ADDRESS:PORT:8080]` | Publish the public Router on this machine's IPv4 `ADDRESS` (`0` for all interfaces) and TCP `PORT`; recreate the Box and restart the configured graph when the mapping changes; save the binding for later lifecycle commands |
| `ploinky bind 127.0.0.1:PORT:8080` | Restore local-only Router access |
| `ploinky gpu grant [--agent REPO/AGENT] [--vendor VENDOR]` | Let the named agents use the host NVIDIA GPU and lift their denies; without `--agent`, lift a workspace-wide revoke so manifest-declared agents get the GPU again; recreate the Box with the device nodes and read-only driver libraries and restart the configured graph when the wiring changes |
| `ploinky gpu revoke [--agent REPO/AGENT]` | Deny the named agents, overriding their manifests; without `--agent`, withdraw every grant and turn manifest-declared GPU access off for the whole workspace |
| `ploinky gpu status` | Show the saved grant, host GPU discovery, and the Box's GPU wiring without mutation |
| `PLOINKY_BOX_HARDWARE_LIMITS=on ploinky start` (or `restart`, `update`) | Turn hardware limits on for this workspace and save the gate; the Box is recreated with the hardware wiring and prepared before graph work |
| `PLOINKY_BOX_HARDWARE_LIMITS=off ploinky restart` (or `start`, `update`) | Turn hardware limits off and save the gate; refused while agents still have stored limits |
| `PLOINKY_REPOS_SOURCE=prod ploinky restart` (or `start`, `update`) | Recreate the Box so that every agent and skill repository comes only from `.ploinky/repos`, ignoring workspace checkouts; kept until `PLOINKY_REPOS_SOURCE=dev` is applied the same way |
| `ploinky limits status` | Show the saved gate, hardware state, transition, Box state, host engine facts and stored per-agent limits without mutation; unobserved in-Box facts print as `unknown` |
| `ploinky limits clear --agent REPO/AGENT` / `ploinky limits clear --all` | Remove one agent's stored limits, or reset the whole policy store, on the host without a running Router |
| `ploinky status` | Inspect outer configuration/publishes/health and running core status without mutation |
| `ploinky diagnose [--json]` | Run host prerequisite/settings checks and isolated deployment command probes; report failures, commands, and actions labelled by privilege and automation eligibility |
| `ploinky repair [--dry-run] [--json]` | Apply supported normal-user fixes, verify with diagnostics, and list remaining manual and sudo-required actions; `--dry-run` only inspects and previews |
| `ploinky stop` | Stop core services, then stop outer runtime; keep `.ploinky/box` cache data |
| `ploinky unlock [--force-holder PID@MACHINE]` | Remove a workspace lock, its reclaim guard or the hardware store lock that a command no longer running left behind; see [Box host state, upgrading and recovery](#box-host-state-upgrading-and-recovery) |
| `ploinky --allow-host-process PID <command>` | Excuse one listed host process (repeatable) from the check that refuses Box creation while another Ploinky runtime of the workspace runs; its start time is verified again; see the same section |
| `ploinky update` / `ploinky update all [PATH]` | Update Ploinky (only when its checkout is inside the selected folder or the command is run from inside that checkout), AgentLib, registered and discovered repositories with verified fast-forward-only Git updates, then restart an already configured running workspace when every required input verified. `PATH` must be inside the workspace. Dirty, conflicted, diverged, detached, or operation-in-progress checkouts are preserved and reported as named skips; nothing is stashed, rebased, or reset. Dependency caches are not touched |
| `ploinky update repos` / `ploinky update repo <name>` | Update only registered repositories (or one) under the same workspace transaction; activation is recorded as pending rather than restarting the whole graph — run `ploinky restart` when ready |
| `ploinky destroy` | Without prompting, stop nested agents and remove the outer container, then this workspace's GPU-grant and hardware-limits records in `<workspace>/.ploinky-box`; retain the host workspace, `.data`, `.ploinky/data`, `.env`, `.ploinky/box` and the saved Router binding |
| `ploinky destroy --delete-cache` | Remove the outer container and those records without prompting, then delete `.ploinky/box/dependencies` and `.ploinky/box/images`, and, when no Box existed as destroy started, the Ploinky-managed AgentLib state `.ploinky/agentlib` |
| `ploinky destroy --delete-data --confirm-workspace PATH` | Remove the outer container, then irreversibly delete everything in this workspace without prompting: documents, `.data`, `.env`, `.ploinky` contents including the encryption identity, and non-skeleton `.ploinky-box` entries. An empty `.ploinky` and the `.ploinky-box` skeleton remain. `PATH` must be exactly this workspace. Refused, with nothing written, for a directory that is not a Ploinky workspace, the home directory or an ancestor of it, a workspace whose data directories or `.env` are links, a workspace that overlaps the running Ploinky checkout, a mount inside it, or another Box or running container using it. A failed removal exits 1 and running it again finishes. Output gives counts and never file names |
| `ploinky edge set FILE\|-` | Save the host-owned `.ploinky/edge-desired.json` from a file or piped input, atomically and privately, under the workspace lock. It needs no Box. A running Box writes the file itself, the host writes it only when the Box is absent or stopped and no other Ploinky runtime of the workspace runs, and any other Box state is refused. It activates nothing and takes effect on the next `ploinky start`, which compiles it fully |
| `ploinky var NAME --stdin` | Set a workspace variable from piped input, removing one trailing newline, so a secret never appears in a process list. A terminal is refused |
| REPL `status`/`stop`/`destroy` | Core workspace/router/agent scope; outer runtime remains |

Workspaces that have never enabled hardware limits retain the existing
generic-command behavior, including creating or starting the Box. A saved off
record alone, with no initialized store and no stored entries, retains that
behavior. A saved on gate, an initialized hardware store, or proven stored
entries restrict generic commands to an already-running compatible Box;
otherwise run `ploinky start` first. Invalid or unreadable hardware metadata is
not treated as a never-enabled workspace: repair it before an operation that
would create or replace the Box.

When REPL input is not a Ploinky command, Ploinky attempts that executable
directly using the runtime `PATH`; it does not depend on a separate `which`
utility. Success still depends on the executable being present in the image.
Optional system tools such as `ps` are not part of the Box image contract, while
`ploinky cli` retains the dedicated shell and agent-CLI behavior shown above.

The default outer image is the mutable
`docker.io/assistos/ploinky-box:latest` reference. Set `PLOINKY_BOX_IMAGE` to a
different tag or immutable digest reference when an alternate Box image is
needed; the public `--image` option remains unsupported. The selected image's
labels must be empty, its `/etc/ploinky-box` marker must contain exactly
`assistos/ploinky-box`, and its complete image configuration and capabilities
must match the source-owned allowlist. Ploinky pulls the selected reference only
when creating a missing Box or preparing a validated replacement, validates the
complete image metadata, and starts the captured image ID rather than racing the
mutable tag. Compatible reuse, stopped-box start, status, stop, and destroy do
not pull. A stopped compatible Box is started with the same immutable outer
container ID; only readiness output appended during that start is accepted,
and the final inspection must still prove the Box is running. Incompatible
images or foreign owned resources are rejected before
pulling, cache preparation, restart, upgrade, or replacement. Ploinky does not
migrate, clean, relabel, or adopt them: run `ploinky destroy` explicitly, then
recreate the Box. Ordinary destroy retains `.ploinky/box`;
`--delete-cache` performs an explicit storage reset of those two cache
directories and, when no Box existed as destroy started, of the Ploinky-managed
AgentLib state `.ploinky/agentlib` (a local `achillesAgentLib` checkout is never
touched), without deleting any other workspace file. Both forms remove this
workspace's host GPU-grant and hardware-limits records once the Box is gone, so
the next `ploinky start` at the same path begins from manifest defaults (see the
state table below).

Cross-repository release candidates record the AgentLib commit of the deployed
checkout in the release manifest. Run the offline release-bundle verifier
before recreating a test workspace; it checks that the recorded checkouts are
clean and at their exact commits and that `globalDeps` does not install a second
AgentLib. Ploinky itself pins no library revision: the Box image supplies
AchillesAgentLib and the MCP SDK, and a valid `<workspace>/achillesAgentLib`
checkout takes precedence. A different outer Box image changes the identity of
the supplied libraries and their dependency caches; a change of only the
recorded build provenance does not. Changes to actual image inputs still
require image-contract verification and a matching immutable image.

Prepared dependency caches bind both `achillesAgentLib` and `ploinky-agent-lib`
to that same admitted source. After npm completes, Ploinky replaces hoisted,
scoped, and nested copies of either package with source links and verifies them
before admitting the cache. This also covers dependencies that use the package
name `ploinky-agent-lib`, such as ALA. A different AgentLib identity or link
target is a different dependency tree: Ploinky builds a new one instead of
relinking a published tree. Linked local packages
are inspected without changing their source. If they contain or resolve a
different AgentLib, install those dependencies as package copies so Ploinky can
adapt the owned cache. Runtime caches and the selected library remain read-only.

State follows these stop/start and destroy boundaries:

| State | Where it lives | Survives stop/start? | Survives destroy? |
| --- | --- | --- | --- |
| Workspace data | Host bind at the workspace's own absolute path | Yes | Yes; no destroy path deletes it |
| Box dependency cache (the MCP SDK copied from the Box image) | Host bind from `.ploinky/box/dependencies` at `/opt/ploinky/node_modules` | Yes | Yes, unless `--delete-cache` |
| Nested image cache | Host bind from `.ploinky/box/images` at `/home/podman/.local/share/ploinky-images` | Yes | Yes, unless `--delete-cache` |
| Nested container records and writable layers | Box writable layer under `/home/podman/.local/share/containers/storage` | Yes | No |
| Inner Podman named volumes | Under the same disposable graphroot | Yes | No |
| Transient runtime metadata | Tmpfs path `/tmp/storage-run-1000` | No; `/tmp` is fresh each boot | No |
| Saved Router binding | Host file `<workspace>/.ploinky-box/router-bindings/<box-instance>.json` | Yes | Yes |
| GPU grant record (grants, denies, workspace revoke) and its generation files | Host `<workspace>/.ploinky-box/gpu-grants/<box-instance>.json` and `gpu-grants/<box-instance>/` | Yes | No; both destroy forms remove them after the Box is gone |
| Hardware-limits gate, policy store, transition journals and markers | Host `<workspace>/.ploinky-box/hardware-limits/<box-instance>.json` and `hardware-limits/<box-instance>/` | Yes | No; both destroy forms remove them after the Box is gone |

Destroy removes the two host record sets only after the outer Box is proven
gone, and only the paths derived from this exact workspace identity; another
workspace's records, the Router binding, host locks and update journals are
never touched. A pending gate-on to gate-off transition is closed first, and a
stale hardware-store lock is recovered under the usual proof that its holder is
dead. If removal is refused (a live, ownerless or other-host store lock, an
unreadable transition journal, or a record path that is not private Ploinky
state), the Box stays removed, the records are kept, the command exits 1 with a
message that says the records were kept and names the fix, and running
`ploinky destroy` again finishes. `--delete-cache` still deletes the cache in
that case and lists what it deleted.

## Box host state, upgrading and recovery

### Where Box host state lives

Each Box keeps its host state in `<workspace>/.ploinky-box/`: the saved Router binding, GPU grants, hardware limits, update records, the workspace lock, `quarantine/` and `tmp/`. Nothing goes in `~/.ploinky-box`; a directory by that name from an older Ploinky is ignored. Every Box and every agent runtime sees `.ploinky-box` as an empty read-only directory, so only host commands write it. The one exception is a Box with hardware limits on, which also gets its limits store (`.ploinky-box/hardware-limits/<box-instance>/store`) as a writable bind inside that directory.

### Upgrading and clean start

There is no backward compatibility. A Box created by an older Ploinky fails the compatibility check and must be recreated:

```sh
ploinky destroy
ploinky start
```

If an older Ploinky already destroyed the old Box before this version ever ran, remove the host-state directory itself before the first start (it holds host state only):

```sh
rm -r -- "<workspace>/.ploinky-box"
```

This never means deleting `.data/`, `.ploinky/data/` or `.env`, and it is not `.ploinky/` or `.ploinky/box`. Those hold user data and keys (agent homes, `master-key`, provider keys), and both `ploinky destroy` and `ploinky destroy --delete-cache` keep them. State in the old `~/.ploinky-box` is not read, so after the Box is recreated re-apply `ploinky bind`, `ploinky gpu grant` or `ploinky gpu revoke`, and any hardware limits.

If `.ploinky-box` already holds anything other than its own skeleton when the first command that configures the workspace (for example `start`, `restart`, `update`, `bind`, `gpu grant` or `gpu revoke`) adopts it (it has no `.ploinky-box/workspace.json` yet), that content is not trusted: it is moved to `.ploinky-box/quarantine/<UTC time>-<random>/`, and `workspace.json` records the adoption. Nothing is deleted. The same adoption removes the group and other permission bits of a `.ploinky-box` you own that an earlier version left readable (for example 0755); a link, a non-directory or a directory owned by someone else is refused instead. `stop`, `destroy`, `limits clear` and `unlock` never adopt.

### Refusals that protect host state

Creating or recreating a Box, adopting a workspace and creating a Box data path are refused while another Ploinky runtime of the workspace still runs, since it could write `.ploinky-box` meanwhile. Only Ploinky's own evidence is checked, the same way on Linux and macOS:

| Evidence | Blocks when |
| --- | --- |
| Running containers | A container is labelled as this workspace's Box (`io.assistos.ploinky-box.path-hash`) or as one of its host agent containers (`io.assistos.ploinky.managed=1` with this workspace's `io.assistos.ploinky.workspace` hash) |
| Launch records under `.ploinky/bwrap-pids` | A record names a process that still runs with the start time the record holds, or the record cannot be read |

Other processes and containers are not inspected: a snap or Flatpak desktop app, or a container that merely mounts the home directory, does not block. A host agent whose launch record was erased is not detected.

Stop what the refusal lists (`ploinky stop` for a Box of this workspace), or excuse one listed process that is not that agent by naming it before the command, for example `ploinky --allow-host-process 4242 start`. The option is repeatable, holds only for that exact process (its start time is read at the check and verified again before the check passes), and does not excuse an agent that an older Ploinky started without the host-state mask. `ploinky unlock` does not accept it.

Other refusals and protections:

| Rule | Effect |
| --- | --- |
| Nested Box workspaces | A Box whose workspace contains this one, or lies inside it, makes Box creation refuse, in both directions; stop and destroy one of them |
| Writable mounts stay inside the workspace | A read-write bind of the Box other than the workspace itself must resolve strictly inside the workspace and away from every `.ploinky-box` (any path component that folds to that name, including `.PLOINKY-BOX`), the Ploinky checkout and other Boxes' workspaces |
| Manifest volumes | A manifest volume source may not resolve into `.ploinky-box` of this or any workspace |
| Checkout shadow | When the Ploinky checkout lies inside the workspace, the Box binds it read-only over its workspace path, and binds each directory between the workspace and the checkout onto itself (still writable, but no longer renameable from inside the Box). A workspace that is, or lies inside, the checkout is refused |
| Router | Router-served workspace files never include `.ploinky-box`, at any depth |
| First-use quarantine | Described above |

### Activation recovery after a failed start, restart or update

A `ploinky start`, a whole `ploinky restart` or a full `ploinky update` can fail after its in-Box command has already published the new routing selector, for example when a later start step, the Router health check or the admission of the new version fails. The new version is then already serving, so the host keeps it running instead of stopping it and restoring the old one. Before it publishes, the in-Box command durably writes a write-once intent under `.ploinky/data/edge-routing/activations/` that names the exact selector it is about to publish, the Box and the workspace. After a failure the host waits until the engine has proven the in-Box command stopped, then compares the live selector with that intent. It rolls back only when the previous version is provably still in force; in every other case it keeps the graph and holds an activation barrier. A false barrier costs one `ploinky restart`; a false rollback would stop a serving version.

| Outcome | What you see | What to do |
| --- | --- | --- |
| Kept | The command exits 1 with a message ending in `[PLOINKY_BOX_ACTIVATION_RECOVERY_REQUIRED]`. `ploinky status` prints a line that starts with `Activation recovery required:` | Run `ploinky restart` to settle it, or `ploinky stop` |
| Rolled back | The previous version was restored and passed its checks, as before | Nothing; fix the cause and retry |
| In-Box command not proven stopped | A recovery record blocks new mutations until the engine confirms it stopped, as before | Wait, or run `ploinky stop` |

While the barrier is held, `start`, full and targeted `update`, single-agent `restart`, `bind`, `gpu grant`/`gpu revoke`, `edge set` and `limits clear` are refused without touching the Box. Other forwarded commands are refused too, except the read-only `list agents|repos|routes`, `echo VAR` and the read forms of `profile`, which only use the running Box as it is. Inside the Box a controller-only marker, `.ploinky/data/edge-routing/activation-barrier.json`, makes configuration and graph changes refuse with `[PLOINKY_ACTIVATION_RECOVERY_REQUIRED]`: Marketplace enable and repository changes, agent enable and disable, canary actions other than `status`, `reinstall`, `update`, and `var PROD` or profile changes. `stop`, `shutdown`, `destroy`, canary status and teardown, Watchdog restarts, no-wait workers, Router restarts, shells, Router policy writes and the Router's publication of the active selector's routes (Cloudflare) still run, because they serve the kept version rather than change it. A long-running process that is refused anyway (the Router, the Watchdog, the hardware-availability latcher) defers and retries as it does for a busy workspace; it never exits on the refusal.

`ploinky restart` is the settle step: it restarts the whole graph and, once that is admitted, removes the barrier (and any in-Box guard of that barrier the restart left) and prints `Activation recovery settled: …`. If the settle restart fails before it publishes, the kept version is restored and the barrier stays, even when the restore recreated the Box; if it fails after publishing, a new barrier replaces the old one; if its in-Box writer cannot be proven stopped, the next command that confirms the writer stopped puts the original barrier back unless the settle had published. `ploinky stop` ends the barrier once the engine reports both the barrier's Box and the workspace's current Box stopped or gone; a paused Box keeps it. If an in-Box guard is still present after a settle and cannot be removed, the barrier record is kept so that `ploinky stop` can clear both. A barrier record that cannot be read refuses every command that would change the Box; `stop` still runs but does not clear it, and the refusal says to run `ploinky stop` first (or confirm the Box is stopped), then repair or remove the record file it names and, if present, the in-Box guard `.ploinky/data/edge-routing/activation-barrier.json`, since a guard left behind alone has no host-side remover. An unreadable in-Box guard is never removed by a restart; `ploinky stop` removes it. `ploinky logs` and `ploinky canary status` print the `Activation recovery required:` line on stderr, so `canary status --json` keeps one JSON document on stdout. The line is also printed while the barrier is still a recovery record of an activation whose in-Box writer is not yet proven stopped. Automation that deploys onward should look for that line in `ploinky status` and run `ploinky restart` first. The captured PROD policy is never weakened on this path: with no captured policy yet and `PROD` on, the capture itself is staged before the new selector is published.

### Recovering stuck locks with `ploinky unlock`

```sh
ploinky unlock
ploinky unlock --force-holder PID@MACHINE
```

`ploinky unlock` is host-only. It looks at three locks that a command which is no longer running can leave behind: the reclaim guard `.ploinky-box/locks/workspace.lock.reclaim`, the workspace lock `.ploinky-box/locks/workspace.lock` and the hardware store lock `.ploinky-box/hardware-limits/<box-instance>/store/write.lock`. It removes one only when its holder is proven gone, using the same checks as lock acquisition. A holder that cannot be checked (it is on another machine, or it is a store lock whose PID is alive on this host) is removed only when `--force-holder PID@MACHINE` names exactly that holder, with the value printed by the busy error. Name only a holder that is really gone: naming one that is still running can let two commands hold the lock at once. A holder that is running is never removed, and the store lock is touched only with the workspace lock held and the Box observed stopped or absent.

It never removes a lock directory that holds anything besides its owner record, a lock with no or a malformed owner record, or anything that is not a private directory owned by you. Those are listed with the manual steps and the command exits 1; it exits 0 when no stuck lock remains. It never waits for the lock it is recovering and never creates `.ploinky-box`. A command that finds the workspace lock held prints a hint that names what `ploinky unlock` will do for that holder.

Unlock commands for one workspace run one at a time, under their own lock `.ploinky-box/locks/unlock.lock`. A second `ploinky unlock` waits up to 2 seconds for the running one, then refuses, names it and exits 1 without inspecting or removing anything; run it again once the first has finished. The lock of an unlock that is no longer running (for example one that was killed) is taken over automatically by the next one. Unlock never removes its own lock's reclaim guard: a stuck `.ploinky-box/locks/unlock.lock.reclaim` is listed with the `rm -r` step to run by hand once no unlock runs. A guard that vanishes while unlock handles it is reported as removed by another command; a guard that took the judged one's place is never deleted: it is put back under its name or, if that name is taken again, left aside and listed.

## WebTTY terminal targets

Explorer's folder menu can open a terminal at that folder in the Ploinky Box or
in an eligible live agent. The Router discovers targets with
`POST /webtty/target-discoveries`, creates the selected terminal with
`POST /webtty/sessions`, streams output over SSE, and accepts bounded input and
resize POSTs. Discovery returns only safe display data and random launch IDs;
container identities, translated paths, shell arguments, users, environment,
and runtime flags remain server-controlled.

The launch ID is carried to `/webtty/` only in the URL fragment and is removed
from browser history before the page creates a session. It is short-lived,
bound to the administrator login and active route generation, single-use, and
invalidates its sibling target choices when consumed. All mutations require the
same-origin, session-bound browser CSRF proof.

Rejected authentication-lease checks during agent-terminal startup emit a
server-only `webtty_auth_lease_rejected` audit entry with the fixed
`before_agent_prepare` or `after_agent_ready` phase and an allowlisted validation
reason. Unknown reasons are recorded as `unknown`; no credentials, session
fingerprints, or raw authentication data are included. These categories identify
the rejecting check, not necessarily its underlying cause, and do not change
authentication responses or startup cleanup.

An exception while confirming terminal reclamation emits a server-only
`webtty_reclamation_check_failed` audit entry containing only the target kind
(`box` or `agent`) and a fixed reason. Known reasons distinguish bounded proc
scan/file limits, access or I/O failures, malformed process evidence, and
identity changes; all other exceptions become `unknown`. Raw exceptions and
process or session identifiers are never included. Audit failures cannot delay
cleanup or change its result. This event identifies a failed check; it does not
prove the underlying cause or relax fail-closed cleanup and record retention.

WebTTY records exact Box or agent process evidence in the transient
`/run/ploinky/webtty` recovery directory using the v2 target-discriminated
schema. Startup recovery runs before the surface becomes available. Ambiguity
confined to one immutable agent target quarantines only that target; systemic
agent-provider evidence failure disables agent targets while leaving Box
terminals available. Unclassifiable or Box cleanup ambiguity fails all WebTTY
closed. Quarantines are never cleared by a timer. If retained evidence cannot
be reclaimed safely, recreate the exact managed Box with `ploinky destroy`
followed by the normal `ploinky start` workflow; recreation discards both the
ephemeral recovery records and nested runtime state while preserving the host
workspace and retained caches.

Box session enumeration overlaps at most four process-stat visits at a time.
It retains the one-second scan deadline, 8,192-entry limit, 64 KiB per-file
limit, and before/after process-start checks. A failed or expired scan cannot
start another batch or another stat read; pending file and directory handles
are still closed when their operations finish. Directory cleanup does not
extend the scan deadline. Agent startup-client enumeration remains serial.
This reduces serial I/O latency without treating incomplete process evidence
as successful reclamation.

Nested container records, writable layers, networks, and inner Podman named
volumes are discarded with the outer Box, so persistent agent data must use
explicit workspace binds. A Box created by an older layout, including the former
fixed `/workspace` mount, is not recognized and is not migrated: `ploinky start`
reports it as incompatible, and `ploinky stop` followed by `ploinky destroy`
removes it. For a `/workspace`-layout Box, `stop` still stops the outer Box but
reports that its in-Box stop could not run at the workspace path.

Ploinky no longer creates, inspects, or deletes any outer named volume. Named
volumes left over from an earlier layout (`-images`, `-ploinky-deps`,
`-containers`, `-workspace`) are inert: they neither establish ownership nor
block a new Box, and nothing removes them automatically. If you want the disk
space back, back up anything that exists only there, identify the exact owning
engine, and remove only those exact volumes by name:

```bash
ENGINE=podman # or docker, after exact inspection
OLD_INSTANCE=ploinky-box-OLDNAME
$ENGINE volume rm "$OLD_INSTANCE-images" "$OLD_INSTANCE-ploinky-deps"
```

Do not use a broad container or volume prune for this cleanup.

A compatible Box is reused or started when its creation configuration is an
exact normalized match. Changing the selected image reference or requested host
ports performs a transactional replacement after the candidate image and ports
validate; failure restores the previous immutable image and container. Other
mount, device, security, or creation drift fails before registry traffic or
container mutation and requires an explicit `ploinky destroy` followed by
recreation.

The outer container is named from the canonical absolute current directory, and
its cache directories live under that directory's `.ploinky/box`. The workspace
is mounted at its own absolute path rather than copied into engine storage. Ploinky
automatically discovers whether Podman or Docker owns the exact managed
container and fails closed on unreachable, split, or foreign state; there is no
public `--name`, `--engine`, or `PLOINKY_BOX_ENGINE` override. Ordinary
`destroy` removes only the selected outer container, preserving the host
workspace, the nested image cache, and the Ploinky dependency cache for
recreation; it then removes this workspace's GPU-grant and hardware-limits
records from `<workspace>/.ploinky-box`. The explicit `destroy --delete-cache` form also
deletes `.ploinky/box/dependencies` and `.ploinky/box/images` after the outer
container is gone, and, when no Box existed as destroy started, the
Ploinky-managed AgentLib state `.ploinky/agentlib`; neither form removes the workspace, `.data`,
`.ploinky/data` (including `master-key`), `.env`, repositories, agents, the
saved Router binding, or secrets.

Every managed box has exactly two engine publications, independent of graph or
workspace state: `127.0.0.1:<selectedRouterHostPort>:8080/tcp` and
`0.0.0.0:<selectedMediaHostPort>:<selectedMediaHostPort>/udp`. Only an explicit `ploinky bind`
replaces the Router's loopback address with `0.0.0.0` or one IPv4 address of this
host, as described in
[Publishing the Router on a host network interface](#publishing-the-router-on-a-host-network-interface).
`--port` changes only the physical Router port. `--udp-port` selects the media UDP port, which is both the physical-host port
and the in-Box listener port, and defaults to `7882`; the default publication stays `7882:7882`. A Box with a non-default
media port exports it to in-Box processes as `PLOINKY_BOX_MEDIA_PORT`; the default Box carries no such variable.
For example, `ploinky --port 9090 --udp-port 12345 start explorer` publishes
host TCP `9090` to in-Box TCP `8080` and host UDP `12345` to in-Box UDP `12345`.
A Box created by an earlier revision with a non-default host port and in-Box target `7882` is reported as
`legacy media target 7882 (replaced on next start)` and is replaced by the next `ploinky start`.
`--publish`, `--expose`, and `--listen-lan` are rejected. Agent `openPorts`,
HTTP-service targets, readiness, profiles, manifests, labels, and retained state
remain private and cannot add a third mapping. A managed Box creates its sole
core master key at `.ploinky/data/master-key` with mode `0600`. Host environment and
`.env` values cannot override that key; `.env` remains application-owned and is
never created, changed, or consulted for managed-key resolution. Missing,
malformed, or unsafe managed-key state fails closed before core readiness.
The key and the stores it encrypts (`.ploinky/data/.secrets` and the subject
identity keypair) live in `.ploinky/data`, which agent runtimes mask even through
a broad workspace bind. A key or store left at the retired `.ploinky/<name>`
spelling is refused; stop the workspace and move it into `.ploinky/data`.

The box image includes pinned multi-architecture `cloudflared`, supervised by
Ploinky core. No Cloudflare credentials selects explicit `local-only` mode: the
connector is absent and no public HTTP hostname exists. Cloudflare mode may use
an existing tunnel, run only an existing connector whose routes are maintained
externally, or explicitly opt into a Ploinky-managed tunnel. The managed form
uses `accountId`, `zoneId`, `tunnelName`, and `apiTokenSecret`; Ploinky creates a
uniquely owned remotely configured tunnel, obtains its connector token only in
memory, and reconciles ingress and DNS. `deleteTunnelOnTeardown` defaults to
`false`; when set to `true`, teardown deletes the tunnel only when the durable
ownership registry proves Ploinky created it. Invalid or partial configuration
fails closed without changing modes. Quick tunnels are never used, and the
connector origin is always in-box `http://127.0.0.1:8080`.
Managed names are 1-48 characters; Ploinky appends a unique ownership suffix.
Changing the requested name retains the previous tunnel until that name is
selected with an explicit empty-host teardown.

A desired host may name a `rootApplication`, `{ "agent": "<repo>/<agent>",
"port": <1-65535> }`, next to its owner `agent`. The owner remains the host's
selected route: Router surfaces, browser authentication, the CSRF host binding
and user administration keep the owner's context and capability checks. The
root application serves every other path at the host root through its
`/base-agent-additional-server/<agent>/<port>` relay with an empty
`X-Forwarded-Prefix`, under its own manifest route policy; `/admin*` reaches it
only through an explicit manifest route. The owner stays reachable under
`/<owner>/`, and a bare `/<owner>` GET or HEAD returns `302` to `/<owner>/`
with `Cache-Control: no-store`. The unqualified `/mcp` surface stays the
owner's, while `/<route>/mcp` and declared dependency routes admit the union of
both agents' `enable` closures. The root application must name exactly one
installed route other than the owner's. When it is disabled or draining it
answers `404 AGENT_OWNER_INACTIVE`, and when its record has no running
container `503 AGENT_RUNTIME_INACTIVE`, while the owner keeps serving.

A host may also set `dnsManagement: "external"` when another operator owns its
DNS record; this requires an API-managed tunnel. The Box then manages that
host's tunnel ingress, probes and readiness like any other host, but never
reads, creates, updates or deletes its DNS record. A host whose DNS record the
Box still owns cannot become external: publication refuses with
`CLOUDFLARE_EXTERNAL_DNS_TRANSFER_REFUSED` before any ingress or DNS change.
Coordinators that replace the desired state can first compile the candidate
bytes against the current sources with `validateEdgeDesiredCandidate`, which
writes nothing.

Ordinary agent images intentionally contain neither Podman nor Docker. Every
Ploinky-managed agent and helper container runs through nested Podman inside the
managed outer runtime. Managed networking requires rootless Podman
5.4 or newer with Netavark and an operational `pasta`; there is no
`slirp4netns` fallback. Managed `default` and `bridge` agents receive only the
exact `host.containers.internal:host-gateway` mapping, private Router locator,
and non-secret topology snapshot. Host mode requires an exact current-generation
capability; `none` receives no Router endpoint.

Topology is box-owned and mounted before consumers start. It distinguishes the
immutable route-and-policy authorization generation, a content-derived
configuration generation, and a monotonic readiness/publication generation.
The authenticated browser projection returns only one active `no-store` locator
plus configuration/publication ids, never the authorization id or inventory.

For local core development without entering the managed runtime, run the CLI
entry directly from your checkout:

```bash
node cli/index.js <args>
```

Ploinky uses `<workspace>/achillesAgentLib` when that directory is present and
valid. It mounts the source read-only for the Box and all consumers, and never
pulls or rewrites the local checkout. An invalid local directory is an error.
When the directory is absent, the Box uses the AchillesAgentLib copy its image
supplies at `/opt/ploinky-agentlib`; the host does not clone a fallback
repository. The image chooses and packages that copy. Ploinky checks it as a
package (its name, the entry points Ploinky loads, root ownership and
containment; the version is reported, not checked) and identifies it by the
immutable outer Box image that carries it, exposed to the outer Box container's
own processes as `PLOINKY_BOX_IMAGE_ID` and never to nested agents. It compares
the copy with no expected revision, prints no revision warning, has no strict
mode and hashes none of the image's library files. The image's build provenance
(repository, branch, commit and package version, when it records them) is
informational and appears in `ploinky status`, `ploinky diagnose` and the
`update` result. A local checkout keeps its own content fingerprint, so an edit
of its files, including uncommitted ones, is detected.
Creating a missing Box pulls the configured image before this selection, so the
supplied copy always comes from the image that Box is created from; with an
existing Box, selection uses the local image and pulls only when it is absent.
An image without a usable package must be rebuilt or replaced, or a valid local
checkout supplied. Direct host `ploinky-local` development requires a local
checkout because the image's copy is available only inside the Box.

Start, full restart, and update select the source again. Adding, removing or
editing a local checkout needs a full workspace restart: the Box is replaced
when the source changes, a targeted operation that would require replacing it
is refused before anything is changed, and there is no automatic reload. A
targeted agent restart keeps the admitted source. A library update means a new
Box image; general repository branch options do not change the image's copy.

## Publishing the Router on a host network interface

By default the public Router is reachable only through loopback on the machine
that runs Ploinky. To reach it from another computer without an SSH tunnel,
publish it on an interface of that machine:

```sh
ploinky bind                          # all IPv4 interfaces, current host port
ploinky bind 0:8083:8080              # all IPv4 interfaces, host TCP 8083
ploinky bind 192.168.1.50:8083:8080   # one IPv4 address assigned to this host
ploinky bind 127.0.0.1:8083:8080      # restore local-only access
ploinky --dry-run bind 0:8083:8080    # print the plan without changing anything
```

The mapping is `BIND_ADDRESS:HOST_TCP_PORT:IN_BOX_ROUTER_PORT`, and `0` means
`0.0.0.0`. A specific address must be a canonical IPv4 address assigned to the
machine running Ploinky, never the browser machine's address (the example
address above is illustrative). Host names are not resolved and IPv6 is not
supported. The last field must be `8080`, the public Router inside the Box; the
private Router port `8081` and agent ports are rejected. `8081` remains a valid
physical-host port, for example `0:8081:8080`.

Bind requires a configured workspace graph, so run `ploinky start AGENT` once
first. It keeps the graph's static agent and launch scope, the current Box
image, the mounted AchillesAgentLib generation, and the UDP media port. A
changed mapping recreates the Box through the normal replacement lifecycle,
because Podman cannot change the publications of an existing container. The
graph then restarts, briefly interrupting traffic, and bind waits until
`/health` answers through the bound address before it saves the binding. A
stopped graph or Box is started. Repeating an effective binding only verifies
health. Bind never pulls images; without an existing Box it uses the locally
present image. When a step fails, the previous publication, Box running state,
graph, and saved binding are restored. Before the old Box is replaced, other
listeners on the requested port are rejected, including listeners on other
interfaces when widening from loopback to `0.0.0.0` on the same port.

The binding is saved for this exact workspace as
`<workspace>/.ploinky-box/router-bindings/<box-instance>.json` with mode `0600`.
Every Box and agent runtime sees `.ploinky-box` as an empty read-only directory,
so agents cannot write it. `ploinky
start`, `restart`, `update`, commands that create a missing Box, and recreation
after `destroy` reuse it. A later `ploinky --port PORT start` keeps the saved
address and saves the new port. Without a saved binding a workspace stays
loopback-only; an unsafe or malformed saved binding fails closed. Ploinky refuses
workspace or writable cache paths that overlap the `.ploinky-box` host state directory,
including symlinks and filesystem aliases, before admitting or creating a Box.

Publishing the port alone is not enough, because the Router rejects unknown
`Host` headers with `421 UNKNOWN_HOST`. For a non-loopback binding the host
supervisor records the exact outer host names the Router may accept in the Box
environment as `PLOINKY_PUBLIC_ROUTER_HOSTS`: the bound address, or for
`0.0.0.0` every non-loopback IPv4 address outside container bridges, plus this
machine's host name, its short name, and `<short>.local`. Those names reach the
same control surface as loopback. Other hosts are still rejected, and request
headers, the Box's own addresses, workspace `.env` or secret files, and agent
configuration cannot extend the list. Sessions, per-origin CSRF proofs,
agent-port WebSocket origins, and preserved application redirects bind to the
exact browser origin, for example `http://192.168.1.50:8083`. Because the
trusted names are part of the Box configuration, a later `start`, `restart`, or
`update` recreates the Box when this machine's addresses or name change. A
specific address that is no longer assigned must be bound again.

On native Linux when Podman selects pasta, the Box explicitly uses IPv4-only
pasta networking. This keeps an IPv4 wildcard binding from also accepting IPv6
`localhost` connections that the IPv4 Router cannot serve. Existing Boxes using
default pasta are recreated by the next lifecycle reconciliation; status and
teardown remain available, and a failed replacement can restore the previous
network contract. Podman Machine and configured slirp4netns retain their engine
network defaults.

Each routing generation captures that host list together with the selected outer
Router port as immutable source input, so a rebind, port change, or rollback
produces a different generation. The Router refuses an active generation that was
captured for another host list with `503 EDGE_GENERATION_RUNTIME_MISMATCH` until
the restarted graph commits its own. From the same inputs Ploinky derives the
exact direct-binding origins, for example `http://192.168.1.50:8083` and
`http://<hostname>:8083`, and publishes them as the sorted `routerOrigins` array
in the agent-readable edge topology. A loopback-only binding publishes an empty
array, the wildcard itself is never an origin, and a generation captured before
this field existed publishes none. The topology file is advisory, because it is
written before the routing selector commits. An agent that relies on these
origins for a decision reads them from the private listener with a fresh private
assertion, for example through `/Agent/lib/runtimeRouterOrigins.mjs`:
`GET /api/edge/runtime-origins` answers only from the active routing lease with
`{ schemaVersion, authorizationGeneration, activationId, routerOrigins }` and
`Cache-Control: no-store`, and fails closed with `503` while routing is inactive
or changing. Ploinky only reports these origins; each agent decides whether to
trust them. Cloudflare agent-root host names are not included.

After an in-place Ploinky source update, `ploinky start` checks the running
Router's generation-reader compatibility through its existing local health
socket. If the reader is older or cannot be verified, startup stops it and
verifies a replacement before preparing the new routing generation. A compatible
Router is reused. If replacement fails, startup leaves routing inactive and
does not publish the new generation format. A full `ploinky restart` also reloads
the Router; adding an agent alone is not a legacy-generation migration.

WebChat creates its tab and page identities with cryptographic browser randomness
on both loopback and plain-HTTP LAN origins; it does not require the
secure-context-only `crypto.randomUUID()` method.

Successful bind, `start`, `restart`, and `update` commands and `ploinky status`
print the effective binding and browser URLs; `0.0.0.0` is shown as the listen
address but never offered as a URL. The bind address is not a client access
rule: Router traffic is plain HTTP without TLS, so restrict who can reach the
port with the host firewall or a trusted network. Bind does not change firewall
rules, DNS, tunnels, or authentication settings, and it does not rewrite callback
URLs registered with an SSO provider.

## Hardware limits for agents

Explorer administrators edit CPU cores, RAM percentage and eligible NVIDIA GPU
shares in Settings → Hardware limits. A policy belongs to `REPO/AGENT` and
applies to every alias instance. Save records desired policy; Apply reconciles
selected exact registry keys, drains and recreates changed instances, waits for
their required readiness and publishes fresh routes. Unchanged instances are
left running. Repaired blocking dependants are included in dependency order;
the response lists that expansion and each applied, refused, blocked or pending
identity. CPU and memory usage is shown against applied kernel limits.

The Router owns `GET` and `POST /api/marketplace/hardware-limits`. Reads require
an administrator session. Mutations also require exact Origin, current CSRF
proof and a policy epoch/revision token; Bearer requests are rejected before
body parsing. Concurrent changes return a conflict instead of overwriting
newer policy. Partial Apply results retain completed identities. Its bounded
deadline cancels cooperatively so runtime cleanup and lifecycle lease release
finish before another Apply starts. An unexpected worker exit requires host
restart recovery. Administration remains a separate navigation tab.

Hardware limits are off by default. Turn them on for a workspace with
`PLOINKY_BOX_HARDWARE_LIMITS=on ploinky start` (or `restart`, `update`); the
choice is saved on the host in `<workspace>/.ploinky-box/hardware-limits` and later
commands reuse it until `ploinky destroy` removes it with the stored limits.
Only `start`, `restart` and `update` apply the variable.
Turning the gate off while agents still have stored limits is refused with:

    N agents have stored hardware limits. Turn the gate on with PLOINKY_BOX_HARDWARE_LIMITS=on ploinky restart, or run ploinky limits clear --agent REPO/AGENT or ploinky limits clear --all on the host. No Box mutation was performed.

`ploinky limits status` shows, without changing anything, the saved gate, the
hardware state, any interrupted gate-off transition, the Box's state and
wiring, the host engine's cgroup version, OCI runtime and controllers, the
running Box's recorded OCI runtime, and each agent's stored limits. Facts the
host cannot observe, such as the Box's in-Box preparation, cgroup mount and
nested backend, are printed as `unknown` with the reason; it lists no
per-instance availability it has not observed. `ploinky limits clear --agent REPO/AGENT` and
`ploinky limits clear --all` remove stored limits on the host and work without a
running Router.

When the gate is on, every created, restarted or restored Box generation is
prepared before graph work: a fixed program running as the Box's
user-namespace root moves the Box's own tasks into `/ploinky/core`, enables the
available delegated `cpu`, `memory` and `pids` controllers and delegates only
`/ploinky` to the Box user. Agents with limits then run under
`/ploinky/agents` in a private cgroup namespace, and their applied values are
read back from the kernel before they are declared ready. `ploinky diagnose`
lists missing prerequisites and their manual fixes; Ploinky never changes host
mounts, boot settings or systemd delegation itself.

CPU quotas and memory limits use the kernel's cgroup controllers. A rendered
agent memory limit also sets an equal memory-and-swap limit, preventing swap
from extending the cap. Existing declared process-count limits remain
supported. Internal authority helpers are never refused because a resource
controller is absent: they retain their recorded flags and receive enforced
placement only when all required controllers are available.

An unenforceable limit refuses that agent. Blocking dependencies and consumers
explicitly waiting on a no-wait result propagate BLOCKED with the originating
reason; an optional no-wait child does not block its parent. Unrelated agents
continue starting. Refused and blocked agents are never ready. If a required
dependency blocks Explorer itself, `ploinky limits status` and
`ploinky limits clear` on the host remain the recovery path.

Store files are outside agent-visible workspace mounts, but administrator
authority is not protected from every workspace-capable agent: eligible agents
may read the workspace master key and forge administrator cookie/CSRF requests.
This exposure is accepted for v1. Bearer rejection and direct store isolation do
not remove it.

A host-network agent that also requests nested Podman is refused for this
unsupported combination only when it requests or stores a hardware limit. An
unlimited instance retains existing behavior. Ordinary host-network agents
remain eligible for CPU/RAM limits when their backend is verified. Such an
unlimited capable instance keeps the baseline cgroup behavior: the private
namespace proof does not cover it, so other agents' limits do not isolate them
from it.

CPU/RAM maxima are not reservations: host or ancestor memory pressure can still
kill a process below its own cap. Dependency installation, diagnose and
image-verification work is maintenance outside agent budgets.

### Declaring limits in a manifest

Any agent, whether or not it uses the LLM runtime, declares its own limits with
a top-level `hardwareLimits` object in its manifest or in a profile:

```json
{
  "container": "node:20-alpine",
  "hardwareLimits": { "memory": "512m", "cpus": "0.5", "pidsLimit": 128 },
  "profiles": {
    "default": {},
    "dev": { "hardwareLimits": { "cpus": "1" } }
  }
}
```

Only `memory`, `cpus` and `pidsLimit` are accepted, each with the same rules as
before; any other key is refused, and GPU shares stay administrator-only in
Settings → Hardware limits. The manifest root is one layer and the resolved
profile is another. The selected profile overrides the default profile key by
key and inherits the keys it leaves out. Precedence is unchanged: built-in
defaults, the manifest, the LLM catalog, the profile, and finally the
administrator's stored limits, which override every declaration.

Declaring `memory`, `cpus` or `pidsLimit` under
`llmRuntime.runtimePolicy.resources` still works but is deprecated: each
command or Router start prints one warning per agent naming the deprecated
paths and `hardwareLimits`, and the administrator read reports a
`deprecatedDeclaration` note. A key declared in both places of the same manifest
root or profile with different values refuses that agent with a fix that names
the manifest root or the profile; equal values are accepted, compared by meaning
(`1g` equals `1024m`, `1.0` equals `1`). Moving a declaration to `hardwareLimits`,
or writing an equal value in another spelling, leaves the limits hash unchanged,
so nothing restarts; the rendered arguments follow the declaration's own
spelling (`--memory 1g` versus `--memory 1024m`). The other `llmRuntime.runtimePolicy` settings (`shmSize`, `ulimits`,
`devices`, `ipc` and the rest) are not deprecated.

Upgrade note: earlier releases dropped a selected non-default profile's
`llmRuntime` settings, so `memory`, `cpus` or `pidsLimit` declared under
`llmRuntime.runtimePolicy.resources` in such a profile were silently ignored.
They now apply. On the next start or Apply that agent can be recreated with the
new limits, or, where limits cannot be enforced (hardware limits off or an
unprepared Box), refused with a fix for the declared limit. Remove or move the
declaration before upgrading if that is not wanted.

### GPU share limits

GPU shares use NVIDIA MPS and are best-effort, not a security boundary.
Share clients use the same Box user as the MPS daemon. They can issue control commands, widen settings, stop the daemon and alter its writable pipe-directory entries.
A process that drops the MPS environment can use the GPU outside MPS in DEFAULT compute mode.
The MPS device-memory limit applies to each CUDA process, not to the sum of every process in an agent.
A RAM cgroup limit does not cap dedicated GPU memory.
Only the host operator may choose EXCLUSIVE_PROCESS. It affects other CUDA users and workspaces. Ploinky never changes compute mode.

The operator command is `sudo nvidia-smi -i 0 -c EXCLUSIVE_PROCESS`; undo it
with `sudo nvidia-smi -i 0 -c DEFAULT`. These commands affect the whole selected
GPU. They are manual choices and are never run by Ploinky's tests.

Sharing requires GPU index 0 with a known dedicated memory model, a current GPU
grant for the exact agent, and both matching host driver MPS tools. Unified
GPUs, including GB10, and unknown memory models refuse a configured share.
SM and VRAM percentages are integers from 1 to 100. VRAM resolves against
dedicated device memory, rounded down to MiB, with a 512 MiB minimum.
Each share client keeps its exact share in `CUDA_MPS_ACTIVE_THREAD_PERCENTAGE`
and `CUDA_MPS_PINNED_DEVICE_MEM_LIMIT`. The daemon-wide default is the largest
SM share and the largest memory share rounded up to the next whole GiB, because
the driver reports its memory default in whole GiB (the captured driver 595.91.07
read back a configured 1044M as `1G`). The configured default is always a whole
GiB, so the readback is compared exactly, with no tolerance. A client value can
only tighten the default, and a process that drops its own variables can reach
the rounded default. The administrator status reports `vramMiB` (the configured
default) and `shareMemoryMiB` (the largest share it came from).

Prepare the selected image through normal agent startup before saving a GPU
share. Save inspects the canonical image and registered alias profiles without
pulling images or starting MPS. Images require an explicit nonroot numeric
UID:GID and managed default or bridge networking. Changing the process UID
later may make its MPS connection fail.

The administrator endpoint reports observed daemon status, verified defaults,
and the applied MPS generation. A lost daemon makes its clients pending even
when their policy hash is unchanged. Metrics label GPU values best-effort only
when the exact container's applied observation matches its generation label.
A default change can expand Apply to the old share-client cohort. Live GPU
behavior and the selected driver's control-reply format require separate
hardware qualification; offline checks do not establish those properties.

## GPU access for agents

Inside a Box, runtime admission rejects devices, CDI, `--gpus`, host IPC, and
security options, with one exception: the single CDI device
`ploinky.local/gpu=all` for the agents the Box's GPU wiring names. An agent gets
the host NVIDIA GPU in either of two ways:

- Its manifest declares it at the root, next to `nestedPodman`:
  `"containerSecurity": { "gpu": true }`. Any installed repo or workspace
  checkout can do this, and the agent then needs no host step. With
  `PLOINKY_REPOS_SOURCE=prod` only the installed repos under
  `.ploinky/repos` count: workspace checkouts are not agent sources then, so
  their manifests never declare the GPU. It gets the
  device when the Box's wiring names it; otherwise it still starts, without the
  device, and its container gets `PLOINKY_GPU_STATUS=unavailable` and
  `PLOINKY_GPU_REASON`, which says what to run on the host. So it never fails on
  a machine without a GPU.
- The operator grants it: `ploinky gpu grant --agent REPO/AGENT`. Such an agent
  requests the device in its manifest with
  `llmRuntime.runtimePolicy.devices: [{ "type": "cdi", "value": "ploinky.local/gpu=all" }]`,
  and admission refuses to start it when the wiring does not name it.

The operator's decision overrides the manifests:

```sh
ploinky gpu status                                    # read-only: GPU agents and their source, denies, host GPU, Box wiring
ploinky gpu grant --agent local-llms/local-llm        # grant an agent and lift its deny
ploinky gpu revoke --agent local-llms/local-llm       # deny an agent, even if its manifest declares the GPU
ploinky gpu revoke                                    # withdraw every grant; manifest-declared access off for the workspace
ploinky gpu grant                                     # lift that workspace revoke: manifest defaults apply again
```

The agents the wiring names are the manifest-declared agents minus the denied
ones (none after a workspace revoke), plus the operator's grants. Manifests are
read from `.ploinky/repos/<repo>/<agent>/manifest.json` and from workspace
checkouts `<workspace>/<repo>/<agent>/manifest.json`; they are workspace files
that agents with workspace access can write, so the operator revoke, recorded
in the workspace's masked `.ploinky-box/gpu-grants`, is the override. `--vendor VENDOR` (or `--vendor=VENDOR`)
is optional: it defaults to the only supported vendor, `nvidia`, and is required
only if several are ever supported.

The operator's grants, denies and workspace revoke are saved for this exact
workspace as `<workspace>/.ploinky-box/gpu-grants/<box-instance>.json` with mode `0600`,
inside `.ploinky-box`, which every Box and agent runtime masks read-only, and with the
same confinement checks as Router bindings. They last until `ploinky destroy`,
which removes them with the generation files: after a destroy, an operator
revoke or deny no longer applies, and the next start gives the GPU to the
manifest-declared agents again unless the revoke is repeated. `grant` first discovers the host GPU
whenever an agent would get it, and refuses, naming the item, when a device node
(`/dev/nvidia0`, `/dev/nvidiactl`, `/dev/nvidia-uvm`) is missing or not readable
and writable by this user, when a driver library (`libcuda.so.1`,
`libnvidia-ptxjitcompiler.so.1`, `libnvidia-ml.so.1`) or `nvidia-smi` is
missing, or when the loaded kernel module and the libraries disagree (a driver
updated but not yet rebooted).

The Box then gets explicit `--device` flags for those nodes and read-only binds
of each driver library under its soname in `/usr/local/nvidia/lib64` and of
`nvidia-smi` in `/usr/local/nvidia/bin`. There is no privileged mode, no added
capability, no host toolkit, and no Box environment change. Inside the Box the
nested Podman reads one hookless CDI spec, `/etc/cdi/ploinky-gpu.json`, whose
single device `ploinky.local/gpu=all` mounts those in-Box paths. A read-only
grant marker, `/etc/ploinky-box-gpu-grant.json`, names the workspace, the
agents, any denies that hide a declared agent, and the spec digest, and
admission allows exactly that device only for an agent it names. When the
operator's denies leave no agent, the Box gets only the marker, so admission can
say who revoked what. The agent's image sets `LD_LIBRARY_PATH` and `PATH` to
include `/usr/local/nvidia`.

A grant or revoke needs a configured graph once a Box exists, unless it leaves
the Box's wiring exactly as it is, in which case only the record changes. Like
bind, it keeps the image, AgentLib generation, and publication, recreates the
Box when the wiring changes, restarts the graph, and saves the record only after
`/health` answers. On a failure it rolls back: it recreates a Box with the
previous wiring, restarts the previous graph, restores the saved record, and
reports that the previous grant (or, with no saved record, the Box's previous
GPU wiring) is still in force. If a rollback step fails too, the error is
`PLOINKY_BOX_TRANSACTION_ROLLBACK_FAILED` and lists what could not be restored.
Without a Box, the record is saved for the next `ploinky start`.

While a Box exists, `revoke` first reads the workspace agent registry, routes,
and manifests. If an enabled agent that requests the GPU through
`runtimePolicy.devices` would lose it, it refuses before changing the Box and
names `ploinky disable agent REPO/AGENT`, or `ploinky destroy` (which removes
the saved grant) followed by `ploinky gpu revoke`, which then saves the revoke
for the next start; a manifest-declared agent simply restarts without the
GPU. Agents can write those
workspace files, so anything this check cannot read is skipped, and admission
during the graph restart remains the authority. An agent without the GPU is
told what to run (a manifest-declared agent in `PLOINKY_GPU_REASON`, an
operator-path agent in its admission refusal): `ploinky gpu grant --agent
REPO/AGENT` after a deny, `ploinky gpu grant` after a workspace revoke, or
`ploinky start` when its repo was installed after the Box was last prepared.

`start`, `restart`, and `update` rediscover the driver and re-read the
manifests, before the graph starts and again after it started (the in-Box start
may just have installed a repo whose manifest declares the GPU; the Box is then
replaced once more, restarting the graph once). That replacement first waits for
the start's no-wait launches, which may still be pulling images, to finish, for
at most 31 minutes; if they are still running then, the workspace keeps running
without that wiring and a later `ploinky start` applies it. If the replacement
fails and its rollback brings the previous Box and graph back, the workspace
also keeps running without that wiring; if the rollback cannot, the command
fails. A driver update or a changed
set of GPU agents changes the wiring fingerprint (the Box label
`io.assistos.ploinky-box.gpu-grant`), so the Box is recreated with regenerated
wiring. If discovery fails, the Box starts without GPU devices: an operator
grant is marked stale, and agents that request the GPU get `GPU grant stale:
<reason>; fix the host GPU driver, then run ploinky restart on the host`
(operator-path agents as a refusal, manifest-declared agents as their reason);
if only manifests ask for the GPU, the Box is exactly as without any GPU
access. Commands that only prepare an existing Box,
and `bind`, keep its current GPU wiring.

Loopback services inside an agent container are otherwise reachable by any
signed-in user with the Explorer capability through
`/base-agent-additional-server/<agent>/<port>/`. An agent that runs private
services on loopback (for example a model server) closes that relay in its
manifest with `routerAccess.agentPorts: false`, or allows only listed container
ports with `routerAccess.agentPorts: [7000]`. Leaving the field out, or setting
it to `true` or `null`, keeps every port open. A closed port is refused for
every caller, administrators included, and a manifest that also declares a
`routerAccess.httpRoutes` entry on a closed agent port is rejected when the
edge generation is compiled.

### Cloudflare caching for public routes

A public `routerAccess.httpRoutes` entry may declare `"cache": "page"` for a page or `"cache": "immutable"` for a versioned file. Caching starts disabled for each `repo/agent`. Administrators can enable it and select a page lifetime of 60, 120 or 300 seconds through `GET` and `POST /api/marketplace/cache`. The Router sets `Cloudflare-CDN-Cache-Control` on every answer except successful responses from its own public static handlers, which keep their existing headers. The default is `no-store`. Only an eligible anonymous response on a marked route receives a CDN lifetime. Requests with cookies or authorization and responses that set a cookie receive CDN `no-store`.

| Command | Purpose |
| --- | --- |
| `ploinky cache purge-config --host HOST --zone ZONE_ID --secret publication/HANDLE` | Associate a published host with its 32-hex-digit zone ID and an existing purge-token secret handle. |
| `ploinky cache clear --host HOST` | Ask the Router to purge the host and report whether Cloudflare accepted the request. |
| `ploinky cache hold --agent REPO/AGENT` | Persist a page-cache hold, purge configured hosts and check a marked page at the origin. Versioned immutable files stay eligible. |
| `ploinky cache release --agent REPO/AGENT` | Purge configured hosts and clear the hold after acceptance. |

The Router reads switches and holds from `.ploinky/data/cache-settings.json`. Purge configuration and per-host results live alongside it. [Router header contract, admin API and settings files](docs/http-route-access-security-model.md#public-route-caching)

## Core commands (in p-cli)

- `enable agent <name> [as <alias>]`: register an agent in `.ploinky/agents.json` (creates a minimal manifest if missing). Use `as <alias>` to spin up additional instances with unique container names.
- `update [folderPath]`: use the current directory as the update folder, or `folderPath` (which must be inside the workspace) when supplied. A Ploinky checkout is updated only when it is inside that folder or contains the launch folder. Each checkout is fetched once and fast-forwarded only when it is clean, on its configured branch and upstream, and not diverged; otherwise it is preserved and reported with a named reason (for example `dirty-worktree`, `diverged`, `detached-head`, `upstream-mismatch`). Every phase (Ploinky, AgentLib, repositories) produces a record; the command exits nonzero when any record failed or when a required input (a repository or AgentLib that the configured graph uses) was not verified, and activation happens only when every required input verified. Update never prepares dependency caches. AchillesAgentLib is revalidated from the local checkout or the copy the Box image supplies; update never pulls a local library checkout or clones a host fallback.
- `start <staticAgent> 8080`: first core start requires a static agent; subsequent runs can just use `start`.
  - Ensures all enabled agents are running and launches the fixed inner Router on `8080`. On the host-facing public wrapper, `ploinky start <agent> <port>` treats that positional port only as the physical-host port selection (loopback unless `ploinky bind` saved another address) and still forwards inner `8080` to core.
  - Serves static files from the repository of `<staticAgent>`; non `/<agent>/...` paths are static.
- `cli`: from the managed runtime, open `/bin/bash` as `podman` in the workspace directory (`PLOINKY_WORKSPACE_ROOT`).
- `cli <name> [args...]`: run the agent’s manifest CLI command interactively.
- `shell <name>`: open interactive `/bin/sh` in the agent container.
- WebChat is served by the running Router at `/webchat/`; the retired `webchat [--rotate]` CLI access command is no longer registered.
- `client tool <toolName> [--agent <agent>] [--parameters <params>] [-key value...]`: call an MCP tool exposed by an enabled agent.
- `client list tools|resources`: list MCP tools or resources exposed by enabled agents.
- `client status <agent>`: check agent health status.
- `logs tail [router|agent] [--startup]`: follow the Ploinky-owned Router file by default, or one agent from its current no-wait startup log through the automatic handoff to verified application output. `--startup` applies only to agents.
- `logs last [<N>] [router|agent] [--startup]`: show the last `N` lines (default 200, maximum 10000) for Router by default or one agent. Reading logs never creates, starts, or repairs a runtime.

Log completion offers one reference per enabled record and every offered reference round-trips to that record. Docker/Podman readers use immutable container IDs, while Bubblewrap/Seatbelt readers pin process-specific files; pre-cut sandbox processes require one restart and never fall back to legacy names. Application bytes are intentionally passed through unredacted, but control diagnostics are bounded and redact credentials. Cancellation waits for bounded TERM/KILL child cleanup before returning.
- `stop`: stop containers recorded in `.ploinky/agents.json` (do not remove).
- `shutdown`: stop and remove containers recorded in `.ploinky/agents.json`.
- `destroy`: stop the router, remove workspace containers, and clear `.ploinky/deps` while preserving isolated agent data in `.data/<agent-or-alias>`.
- `reinstall <agent>`: recreate one exact enabled agent registration and rebuild its dependency tree from empty npm state. Other aliases and shared seeds are untouched.

Marketplace offers the same two operations to an administrator: `POST /api/marketplace/agents` with `action` `restart_agent` or `reinstall_agent`, `agentRef` and, when an alias identifies the instance, `alias`. They run the routines behind `restart <agent>` and `reinstall <agent>` for exactly that enabled instance, in a Router worker under the workspace mutation lease; a targeted restart never accepts a refused drain from there. Nothing is enabled, installed or synchronized. With `Prefer: respond-async` the answer is `202` and a receipt at `GET /api/marketplace/agents?operation=<id>`. A second request for an instance whose operation is pending is refused with `409 agent_operation_in_progress`, except that the same administrator repeating the same request gets the pending receipt. `GET /api/marketplace/agents` lists `instances`, each with `restart` and `reinstall` as `available` or a `reason`, and `pendingAction` while one runs. An agent's own `status`, `running` and runtime fields come from one of its instances: the first with the highest state of running, starting, failed, paused, stopped and unknown.

These two actions change one instance only. Their routing publication takes the manifest of that instance, keeps the captured manifest, route and runtime of every other agent, and never selects an inactive generation; a manifest another agent has pending on disk stays pending. They are refused with `409` before anything is drained, removed or published when that is impossible: `edge_targeted_publication_refused` (other unpublished routing changes, a moved agent source, a running canary, or a manifest that also changes another agent's routes, dependencies, sign-in, terminal provider or host networking) and `mps_peer_restart_required` (the GPU share coordination would drain, recreate or restart the daemon of another client). The message names the host command that performs the wider operation. The CLI `restart` and `reinstall` are unchanged and keep their workspace-wide fallback. After a failed Reinstall of an agent with a fixed host port its route stays drained until Restart, as after a failed restart.

A failed operation answers with the same fields in its receipt `error` and in a synchronous response: `code`, `message` and, when known, `cause`, `hardwareOutcome` and `recoveryRequired`. A hardware refusal is `422`, a dependency block `424`, a refusal its own status, contention or a changed identity (`EDGE_PREPARATION_BUSY`, `EDGE_GENERATION_BUSY`, `hardware_limits_transition`, `identity_changed`, `revision_conflict`) and a refused drain (`TARGETED_DRAIN_FAILED`, `PLOINKY_AGENT_DRAINING`) `409`, a failed readiness (`PLOINKY_READINESS_FAILED`) `502`, a timeout `504`, a target left out of service (`TARGETED_RESTART_PUBLICATION_FAILED`) or a required workspace or dependency recovery `503` and any other runtime failure `500`. `disable_agent` accepts `instance`, the `containerName` of one listed instance, and refuses an agent with several instances without it (`409 agent_instance_required`).

The `/status` TCP control surface requires a real router-authenticated
local-admin session on an exact local-control Host. A
component token, invitation, agent assertion, media credential, or loopback
source is not administrator identity. Mutations also require exact Origin and a
session-bound CSRF proof.

## Dependency caches

Node-based agents consume an immutable, content-verified dependency tree. The lifecycle command that admits a runtime (`start`, `enable`, `restart`, `reinstall`) resolves the desired tree; `update` never prepares caches.

- New trees live under `.ploinky/deps/store/`. Each build gets a stable `objects/<build-id>/payload/` directory that is never renamed or modified after publication. A tree is keyed by every install input: runtime family and key, the immutable image ID (not the tag) or host toolchain identity, an explicit npm policy, the effective merged package manifest, the SDK bundle and full AgentLib identity, supported Git pins, and the registration's rebuild token.
- Every npm run starts from an empty `node_modules`. Before publication Ploinky verifies installed Git provenance against the requested full commit and hashes the actual installed tree; hidden lockfile metadata alone is not accepted as integrity. Inside a Box, the one exception is `node_modules/mcp-sdk` when the tree's contract names the image-supplied SDK: that subtree is identified by the supplying Box image and a completion record written after a fresh copy from the image, and it is still walked for file types, modes, symlink containment and plain-tree structure, but its file bytes are not hashed. The installed-tree digest covers every other dependency.
- Runtimes mount the tree read-only. A runtime is reused only when its admitted tree equals the desired one; a changed package, provider, image, pin or rebuild token creates a replacement runtime instead of mutating a mounted tree, and the predecessor keeps its tree until it retires.
- A corrupt tree is marked unusable for new consumers and rebuilt automatically; it is never repaired in place.
- `ploinky reinstall <agent>` issues a new rebuild token for that registration and rebuilds from empty npm state.
- After a successful start or reinstall, Ploinky collects only trees it can prove unreferenced: every admitted, desired, candidate and build/reader-receipt root, and every mount of every workspace container (including stopped ones), is retained, and collection is skipped entirely when the engine or any registry record cannot be read. Age or disk pressure never removes a live or unknown tree.
- Container trees are installed in a short-lived container started from the target image ID; `bwrap` and `seatbelt` trees are installed on the host. Seatbelt refuses to switch a tree while another consumer of the same source is live.

## Notes

- Containers run with the workspace directory mounted read‑write at the same path inside the container.
- Ploinky’s `Agent` tools directory is mounted read‑only at `/Agent` in every container, providing a supervisor script and helpers.
- If an agent manifest lacks an `agent` command, the container runs `/Agent/AgentServer.sh` which supervises the default AgentServer and restarts it if it exits.

## WebChat agent requirements

The browser enables message and attachment submission only after the current
agent runtime reports that it is ready. Starting, failed, or disconnected
sessions cannot accept new input. A message marked `Sending…` is still awaiting
server admission; rejected input keeps its draft and selected attachments for
correction or retry instead of appearing as successfully sent.
Control requests such as cancellation consume the HTTP response before their
promise completes, including empty responses, so the browser can finish the
request before a caller navigates away. The response status is unchanged.

- WebChat sends structured message envelopes over stdin. Agents that want a reliable chat experience should expose a real CLI process that reads stdin continuously and writes replies to stdout.
- A manifest `cli` that points to a plain shell such as `"/bin/sh"` or `"/bin/bash"` does not become conversational by itself. In that setup WebChat mirrors raw input to the shell, and the shell may simply echo or mis-handle the incoming payload.
- The recommended pattern is a dedicated CLI entrypoint such as `node /code/main.mjs` that parses WebChat input and keeps running for the full session.
- `ploinky cli <agent>` and WebChat share the same manifest `cli`, so the same command must be suitable for both interactive terminal use and WebChat streaming input.
- At WebChat startup, the CLI receives `PLOINKY_WEBCHAT_HAS_HISTORY=1` when the selected conversation already contains messages, otherwise `0`. Agents that emit a new-conversation introduction should omit it when the value is `1`; Ploinky supplies the prior conversation context with the next normal user message.

## Cloud (preview)

The cloud component will allow hosting multiple custom apps built on Ploinky, each with its own agents and routes.

## License

MIT License - see [LICENSE](LICENSE)

Repository consumers can use the shared workspace-first discovery and symlink installation API described in [local instruction skills](docs/local-instruction-skills.md#shared-repository-installation).
