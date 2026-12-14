#!/usr/bin/env bash
# Box check of the workspace-process reader: the real readerHelper.py, launched by the real
# readerClient.mjs (podman unshare, empty environment), against two throwaway containers.
#
# Run it INSIDE the Ploinky Box, fed over standard input:  bash -s < reader-box-check.sh
# Opt-in stall check (needs approval, see below):           bash -s -- fuse < reader-box-check.sh
# The worktree must be visible inside the Box at the same absolute path.
#
# Safety: it refuses to start if either container name already exists, creates only the two
# containers named below (names outside the "ploinky_" prefix), binds only folders of its own
# scratch directory under /tmp, touches no agent container, removes only what it created, by
# exact name, and sends no signal to any process itself. Every process it starts either ends
# on its own or is ended by `podman rm` of its own container.
#
# The two containers get their own IPC namespace, as Ploinky gives every agent. The root-run one
# also has SYS_ADMIN inside its own user namespace, so that it can mount file systems of its own:
# a tmpfs (read as an in-memory file system) and an overlay on it (refused as `untrusted-fs`).
#
# The root-run container also chroots one process onto its own overlay: that process's root is on
# a file system Ploinky did not give, so the reader refuses it `untrusted-fs` without a child.
#
# A FUSE server that never answers is checked only in the opt-in `fuse` mode, because it needs a
# third container with /dev/fuse and SYS_ADMIN in its own user namespace
# (`secmon-phase1-probe-f`). Its Perl server answers the FUSE INIT request and then reads every
# request without answering, so the reader's children that walk into it survive their SIGKILL
# and become stuck. With two of its lookups in flight at once and two more after them, the case
# checks that this owner is refused `agent-stalled` once two children are stuck,
# that another owner's script is opened and read meanwhile, that
# the helper keeps answering without a restart, and that removing that container (and only it,
# by its exact name) ends the stuck children. Without the argument the script runs as before.
#
# Output: one PASS, FAIL or SKIP line per case; the exit status is non-zero on any FAIL.
set -euo pipefail

WORKTREE="/Users/danielsava/work/file-parser/.worktrees/ploinky-security-monitor"
CLIENT="$WORKTREE/cli/server/workspaceProcesses/readerClient.mjs"
HELPER="$WORKTREE/cli/server/workspaceProcesses/readerHelper.py"
NODE=/usr/local/bin/node
IMAGE="07fd7e99fa11ca9bab2f06792e94fff2952bb30fcc8f6703227e96cde64fa7f1"
NAME_A="secmon-phase1-probe-a"
NAME_R="secmon-phase1-probe-r"
NAME_F="secmon-phase1-probe-f"
MODE="${1:-default}"
case "$MODE" in default|fuse) ;; *) echo "unknown mode $MODE (only: fuse)" >&2; exit 2 ;; esac
DRIVER_CASES=28
[ "$MODE" = fuse ] && DRIVER_CASES=29
ATTEMPTED_A=0
ATTEMPTED_R=0
ATTEMPTED_F=0
SCRATCH=""
FAILURES=0
RESULTS=0

cleanup() {
    # A name that was absent before this script ran and that this script then tried to create
    # is this script's container, also when `podman run` failed half way.
    if [ "$ATTEMPTED_A" = 1 ]; then podman rm -f -t 2 "$NAME_A" >/dev/null 2>&1 </dev/null || true; fi
    if [ "$ATTEMPTED_R" = 1 ]; then podman rm -f -t 2 "$NAME_R" >/dev/null 2>&1 </dev/null || true; fi
    if [ "$ATTEMPTED_F" = 1 ]; then podman rm -f -t 2 "$NAME_F" >/dev/null 2>&1 </dev/null || true; fi
    case "$SCRATCH" in
        /tmp/secmon-phase1.*) rm -rf -- "$SCRATCH" ;;
    esac
}
trap cleanup EXIT

result() { # PASS|FAIL|SKIP name [detail]
    RESULTS=$((RESULTS + 1))
    [ "$1" != FAIL ] || FAILURES=$((FAILURES + 1))
    printf '%s %s%s\n' "$1" "$2" "${3:+: $3}"
}
setup_fail() { result FAIL setup "$1"; exit 1; }

# Box pid of the process in namespace $1 whose executable link is exactly $2.
find_pid() {
    local ns="$1" exe="$2" p
    for p in /proc/[0-9]*; do
        [ "$(readlink "$p/ns/pid" 2>/dev/null || true)" = "$ns" ] || continue
        [ "$(readlink "$p/exe" 2>/dev/null || true)" = "$exe" ] && { echo "${p#/proc/}"; return 0; }
    done
    return 1
}
# Box pid of the process in namespace $1 whose command line (NULs as spaces) is exactly $2.
find_pid_cmd() {
    local ns="$1" want="$2" p cmd
    for p in /proc/[0-9]*; do
        [ "$(readlink "$p/ns/pid" 2>/dev/null || true)" = "$ns" ] || continue
        cmd="$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null || true)"
        cmd="${cmd%"${cmd##*[! ]}"}" # trailing spaces (a program that rewrote its name leaves several)
        [ "$cmd" = "$want" ] && { echo "${p#/proc/}"; return 0; }
    done
    return 1
}
stat_field() { sed 's/^.*) //' "/proc/$1/stat" | cut -d' ' -f"$2"; } # field number minus 2
wait_for() { # sentinel file; gives up after 90 s or when the driver reports a failure
    local i=0
    while [ ! -e "$SCRATCH/$1" ]; do
        [ -e "$SCRATCH/driver.failed" ] && return 1
        i=$((i + 1))
        [ "$i" -le 900 ] || return 1
        sleep 0.1
    done
}
in_a() { podman exec "$NAME_A" "$@" </dev/null; }
digest_in() { podman exec "$1" sha256sum "$2" </dev/null | cut -d' ' -f1; }

for file in "$CLIENT" "$HELPER" "$NODE" /usr/bin/podman /usr/bin/python3; do
    [ -e "$file" ] || setup_fail "missing $file"
done
podman image exists "$IMAGE" </dev/null || setup_fail "image $IMAGE is not present (it is never pulled)"
NAMES="$NAME_A $NAME_R"
[ "$MODE" = fuse ] && NAMES="$NAMES $NAME_F"
for name in $NAMES; do
    if podman container exists "$name" </dev/null; then setup_fail "container $name already exists; not touching it"; fi
done
SCRATCH="$(mktemp -d /tmp/secmon-phase1.XXXXXX)"
podman ps -a --format '{{.Names}}' </dev/null | sort > "$SCRATCH/before.txt"

mkdir -p "$SCRATCH/code" "$SCRATCH/home"
printf 'console.log("phase1 tool");\n' > "$SCRATCH/code/tool.js"
printf 'console.log("phase1 private");\n' > "$SCRATCH/home/private.js"
chmod 755 "$SCRATCH" "$SCRATCH/code" "$SCRATCH/home"
chmod 644 "$SCRATCH/code/tool.js" "$SCRATCH/home/private.js"

ATTEMPTED_A=1
# --ipc private, as Ploinky gives every agent: the Box default (ipcns="host") would put this test's /dev/shm
# files into the Box's own /dev/shm and leave them there.
podman run -d --name "$NAME_A" --pull=never --network none --cgroups=disabled --init --ipc private \
    --userns=keep-id:uid=1000,gid=1000 --user 1000:1000 \
    -v "$SCRATCH/code:/code:ro" -v "$SCRATCH/home:/root:rw" "$IMAGE" sleep 600 >/dev/null </dev/null \
    || setup_fail "could not start $NAME_A"
ATTEMPTED_R=1
# SYS_ADMIN (inside this rootless container's own user namespace only) lets it mount a file system of its own,
# which is what the untrusted-fs case needs. Where mounting is still refused, those two cases report SKIP.
podman run -d --name "$NAME_R" --pull=never --network none --cgroups=disabled --init --ipc private \
    --cap-add SYS_ADMIN --user root "$IMAGE" sleep 601 >/dev/null </dev/null || setup_fail "could not start $NAME_R"
NS_A="$(readlink "/proc/$(podman inspect -f '{{.State.Pid}}' "$NAME_A" </dev/null)/ns/pid")"
NS_R="$(readlink "/proc/$(podman inspect -f '{{.State.Pid}}' "$NAME_R" </dev/null)/ns/pid")"

in_a sh -c 'for name in prog-a prog-short prog-hold prog-del prog-cwd "x (deleted)"; do cp /bin/sleep "/tmp/$name"; done
    ln -s /code/tool.js /tmp/link.js
    ln -s /proc/1/environ /tmp/env.js
    mkfifo /tmp/fifo.js
    mkdir /tmp/dir.js
    ln -s /tmp/loop2.js /tmp/loop1.js
    ln -s /tmp/loop1.js /tmp/loop2.js
    cp /bin/sleep /dev/shm/prog-shm
    printf "console.log(\"shm\");\n" > /dev/shm/shm.js
    mkdir /root/d && cd /root/d && c=$(printf "%0100d" 0) && i=0
    while [ $i -lt 45 ]; do mkdir "$c" && cd -P "$c" || exit 1; i=$((i + 1)); done
    cp /bin/sleep ./prog-deep && printf "console.log(\"deep\");\n" > deep.js' >/dev/null \
    || setup_fail "could not prepare $NAME_A"
podman exec "$NAME_R" cp /bin/sleep /tmp/prog-r </dev/null || setup_fail "could not prepare $NAME_R"
podman exec -d "$NAME_A" /tmp/prog-a 341 >/dev/null </dev/null
podman exec -d "$NAME_A" /tmp/prog-hold 343 >/dev/null </dev/null
podman exec -d "$NAME_A" /tmp/prog-del 342 >/dev/null </dev/null
podman exec -d "$NAME_A" "/tmp/x (deleted)" 344 >/dev/null </dev/null
podman exec -d "$NAME_A" sh -c 'cd /code && exec /tmp/prog-cwd 351' >/dev/null </dev/null
podman exec -d "$NAME_R" /tmp/prog-r 361 >/dev/null </dev/null
# The deep tree is on the bind-mounted /root because the container root (fuse-overlayfs) refuses paths longer
# than 4096 bytes. `cd -P` moves one step at a time; the default logical `cd` passes the whole path and fails.
# Where the deep copy cannot be run, a program from /tmp runs with the deep working directory instead.
podman exec -d "$NAME_A" sh -c 'cd /root/d && c=$(printf "%0100d" 0) && i=0
    while [ $i -lt 45 ]; do cd -P "$c" || exit 1; i=$((i + 1)); done
    if ./prog-deep 0 2>/dev/null; then exec ./prog-deep 371; else exec /tmp/prog-a 371; fi' >/dev/null </dev/null
# /dev/shm may be mounted noexec; the program case is then skipped.
podman exec -d "$NAME_A" /dev/shm/prog-shm 381 >/dev/null 2>&1 </dev/null || true
SOCKET=missing
if in_a sh -c 'command -v node' >/dev/null 2>&1; then
    podman exec -d "$NAME_A" node -e "require('net').createServer().listen('/tmp/sock.js'); setInterval(() => {}, 1e6)" \
        >/dev/null </dev/null && SOCKET=started
fi
# File systems the root-run container mounts itself, where it may (SYS_ADMIN in its own user namespace only).
OWN_TMPFS="$(podman exec "$NAME_R" sh -c 'mkdir -p /mnt/own-tmpfs && mount -t tmpfs none /mnt/own-tmpfs \
    && printf "x\n" > /mnt/own-tmpfs/own.js && echo ok' </dev/null 2>&1 | tail -1 || true)"
# Its layers sit on a tmpfs of the container's own: the fuse-overlayfs root cannot be an overlay's upper layer.
OWN_OVERLAY="$(podman exec "$NAME_R" sh -c 'mkdir -p /mnt/base /mnt/own-ovl && mount -t tmpfs none /mnt/base \
    && mkdir -p /mnt/base/l /mnt/base/u /mnt/base/w \
    && mount -t overlay overlay -o userxattr,lowerdir=/mnt/base/l,upperdir=/mnt/base/u,workdir=/mnt/base/w /mnt/own-ovl \
    && printf "x\n" > /mnt/own-ovl/own.js && echo ok' </dev/null 2>&1 | tail -1 || true)"
# A process whose root is that overlay: Perl renames itself, enters the overlay with chroot and sleeps.
if [ "$OWN_OVERLAY" = ok ]; then
    podman exec -d "$NAME_R" perl -e '$0 = "secmon-chrooted"; chroot("/mnt/own-ovl") or die "chroot: $!"; chdir("/"); sleep 600' \
        >/dev/null </dev/null || true
fi
FUSE=off
if [ "$MODE" = fuse ]; then
    ATTEMPTED_F=1
    podman run -d --name "$NAME_F" --pull=never --network none --cgroups=disabled --init --ipc private \
        --device /dev/fuse --cap-add SYS_ADMIN --user root "$IMAGE" sleep 602 >/dev/null </dev/null \
        || setup_fail "could not start $NAME_F"
    NS_F="$(readlink "/proc/$(podman inspect -f '{{.State.Pid}}' "$NAME_F" </dev/null)/ns/pid")"
    # Answers FUSE_INIT (opcode 26) and reads, but never answers, every later request.
    FUSE_SERVER="$(cat <<'PERL'
use strict; use Fcntl;
$0 = "secmon-fuse-server";
mkdir "/mnt/stall";
sysopen(my $f, "/dev/fuse", O_RDWR) or die "open /dev/fuse: $!";
fcntl($f, F_SETFD, 0) or die "fcntl: $!";
my $fd = fileno($f);
system("mount", "-t", "fuse", "-o", "fd=$fd,rootmode=40000,user_id=0,group_id=0", "secmon-stall", "/mnt/stall") == 0
    or die "mount failed";
while (1) {
    my $got = sysread($f, my $buf, 1056768);
    next unless defined $got && $got >= 40;
    my ($len, $opcode, $unique) = unpack("V V Q<", $buf);
    next unless $opcode == 26;
    my ($major, $minor, $readahead) = unpack("V V V", substr($buf, 40, 12));
    my $out = pack("V V V V v v V V v v V", 7, $minor, $readahead, 0, 1, 1, 4096, 1, 1, 0, 0) . ("\0" x 28);
    syswrite($f, pack("V l< Q<", 16 + length($out), 0, $unique) . $out);
}
PERL
)"
    podman exec -d "$NAME_F" perl -e "$FUSE_SERVER" >/dev/null </dev/null || setup_fail "could not start the FUSE server"
    FUSE="the FUSE mount did not appear within 10 s"
    for i in $(seq 1 50); do
        # Reading the mount table does not touch the stalled file system.
        if podman exec "$NAME_F" grep -q ' /mnt/stall ' /proc/self/mountinfo </dev/null 2>/dev/null; then FUSE=ok; break; fi
        sleep 0.2
    done
fi
sleep 1

P_A="$(find_pid "$NS_A" /tmp/prog-a)" || setup_fail "prog-a not found"
P_HOLD="$(find_pid "$NS_A" /tmp/prog-hold)" || setup_fail "prog-hold not found"
P_DEL="$(find_pid "$NS_A" /tmp/prog-del)" || setup_fail "prog-del not found"
P_FAKE="$(find_pid "$NS_A" '/tmp/x (deleted)')" || setup_fail "the program named '(deleted)' not found"
P_CWD="$(find_pid "$NS_A" /tmp/prog-cwd)" || setup_fail "prog-cwd not found"
P_R="$(find_pid "$NS_R" /tmp/prog-r)" || setup_fail "prog-r not found"
DEEP_EXEC=yes
P_DEEP="$(find_pid_cmd "$NS_A" './prog-deep 371')" || { DEEP_EXEC=no; P_DEEP="$(find_pid_cmd "$NS_A" '/tmp/prog-a 371')" || setup_fail "the program with the deep working directory was not found"; }
P_SHM="$(find_pid "$NS_A" /dev/shm/prog-shm || true)"
# Perl pads the command line it rewrites, so the process is found by its name, which the rename sets too.
P_CHROOT=""
for p in /proc/[0-9]*; do
    [ "$(readlink "$p/ns/pid" 2>/dev/null || true)" = "$NS_R" ] || continue
    [ "$(cat "$p/comm" 2>/dev/null || true)" = "secmon-chrooted" ] && { P_CHROOT="${p#/proc/}"; break; }
done
P_F=""
[ "$MODE" = fuse ] && { P_F="$(find_pid_cmd "$NS_F" 'sleep 602')" || setup_fail "the main process of $NAME_F was not found"; }
[ "$SOCKET" = started ] && { in_a test -S /tmp/sock.js || SOCKET=missing; }
PROG_SHA="$(digest_in "$NAME_A" /tmp/prog-a)" || setup_fail "sha256sum of /tmp/prog-a failed"
HOSTNAME_SHA="$(digest_in "$NAME_A" /etc/hostname)" || setup_fail "sha256sum of /etc/hostname failed"
SHADOW_SHA="$(digest_in "$NAME_R" /etc/shadow)" || setup_fail "/etc/shadow is not readable in $NAME_R"
TOOL_SHA="$(sha256sum "$SCRATCH/code/tool.js" | cut -d' ' -f1)"
PRIVATE_SHA="$(sha256sum "$SCRATCH/home/private.js" | cut -d' ' -f1)"
SHM_SHA="$(printf 'console.log("shm");\n' | sha256sum | cut -d' ' -f1)"
DEEP_SHA="$(printf 'console.log("deep");\n' | sha256sum | cut -d' ' -f1)"
OWN_SHA="$(printf 'x\n' | sha256sum | cut -d' ' -f1)"
if in_a cat /etc/shadow >/dev/null 2>&1; then setup_fail "/etc/shadow is readable by the user of $NAME_A"; fi

# Started last, so that it is still running when the driver opens it and exits soon after.
podman exec -d "$NAME_A" /tmp/prog-short 15 >/dev/null </dev/null
sleep 0.5
P_SHORT="$(find_pid "$NS_A" /tmp/prog-short)" || setup_fail "prog-short not found"

cat > "$SCRATCH/driver.mjs" <<'JS'
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const plan = JSON.parse(process.argv[2]);
const { createReader } = await import(pathToFileURL(plan.client).href);
const sentinel = (name) => fs.writeFileSync(path.join(plan.scratch, name), '');
const deadline = setTimeout(() => {
    console.log('FAIL driver: overall deadline of 300 s passed');
    sentinel('driver.failed');
    process.exit(1);
}, 300_000);
const results = [];
const EXE_MAX = 256 * 1024 * 1024;
const SCRIPT_MAX = 16 * 1024 * 1024;

function statFields(pid) {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
    return text.slice(text.lastIndexOf(')') + 2).split(' ');
}
const startOf = (pid) => statFields(pid)[19];
const markOf = (pid) => statFields(pid)[25];
const plus = (digits) => String(BigInt(digits) + 1n);
// Pids of running helpers: python processes running this helper whose parent is not one
// (the helper's own forked children have the same command line).
function helperPids() {
    const helpers = new Map();
    for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        try {
            const argv = fs.readFileSync(`/proc/${name}/cmdline`, 'latin1').split('\0');
            if (argv[0] === '/usr/bin/python3' && argv.includes(plan.helper)) helpers.set(Number(name), Number(statFields(name)[1]));
        } catch { /* gone */ }
    }
    return [...helpers].filter(([, parent]) => !helpers.has(parent)).map(([pid]) => pid).sort();
}
// The helper's own forked children: same command line, a helper as parent.
function helperChildren() {
    const helpers = new Set(helperPids());
    const children = [];
    for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        try {
            const argv = fs.readFileSync(`/proc/${name}/cmdline`, 'latin1').split('\0');
            if (argv[0] === '/usr/bin/python3' && argv.includes(plan.helper) && helpers.has(Number(statFields(name)[1]))) {
                children.push(Number(name));
            }
        } catch { /* gone */ }
    }
    return children;
}
function gone(pid, start) {
    try {
        const text = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
        const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
        return fields[0] === 'Z' || fields[19] !== start;
    } catch { return true; }
}
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function waitFile(name) {
    for (let i = 0; i < 900; i += 1) {
        if (fs.existsSync(path.join(plan.scratch, name))) return;
        await sleep(100);
    }
    throw new Error(`no ${name} from the shell`);
}
async function streamSha(pending) {
    const stream = await pending;
    const hash = crypto.createHash('sha256');
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest('hex');
}
async function refusedWith(promise, code) {
    try { await promise; return `expected ${code}, the call succeeded`; } catch (error) {
        return error.code === code ? null : `expected ${code}, got ${error.code} ${error.reason || ''}`.trim();
    }
}
// A case passes when its body returns null and is skipped when it returns { skip: reason };
// any other value, or a throw, is the failure detail.
async function check(name, body) {
    let detail;
    try { detail = await body(); } catch (error) { detail = `${error.code || 'error'}: ${error.message}`; }
    if (detail && detail.skip) {
        results.push(true);
        console.log(`SKIP ${name}: ${detail.skip}`);
        return;
    }
    results.push(detail === null);
    console.log(detail === null ? `PASS ${name}` : `FAIL ${name}: ${detail}`);
}
const firstProblem = (...problems) => problems.find((problem) => problem) || null;

const p = plan.pids;
const reader = createReader();
try {
    await reader.start();
} catch (error) {
    console.log(`FAIL driver: reader did not start: ${error.code} ${error.reason || ''} ${(error.stderr || '').slice(-300)}`);
    sentinel('driver.failed');
    process.exit(1);
}
// The owner the sampler would send: one per container here (agent reference plus instance).
const ownerOf = (pid) => (pid === p.r || pid === p.chroot ? plan.owners.r : pid === p.f ? plan.owners.f : plan.owners.a);
const at = (pid) => ({ pid, start: startOf(pid), mark: markOf(pid), owner: ownerOf(pid) });
try {
    await cases();
} catch (error) {
    console.log(`FAIL driver: ${error.code || 'error'} ${error.message}`);
    sentinel('driver.failed');
    process.exit(1);
}

// Opt-in: an owner whose FUSE server never answers. A child blocked on a request the server has
// read survives its SIGKILL, so it becomes stuck 2 s after that signal; two stuck children stall the
// owner. Two lookups are in flight at the same time: the first child is signalled at its deadline
// (`timeout`); the second waits for the owner's slot, which the dying child keeps, and is given up
// by the client (`timeout`) without a child of its own. A third lookup forks the second stuck
// child (`timeout`), and the fourth is refused `agent-stalled`. Another owner's script is opened
// and read while both hang, the helper is never replaced, and removing the container ends the
// stuck children.
async function stallCase(short) {
    await check('a stalled owner is refused agent-stalled while others are served (opt-in fuse)', async () => {
        if (plan.fuse !== 'ok') return `the FUSE server could not be set up: ${plan.fuse}`;
        const helpers = helperPids();
        const problems = [];
        const settled = [false, false];
        const stalls = ['/mnt/stall/x.js', '/mnt/stall/y.js'].map((file, index) => reader.openScript({ ...at(p.f), path: file })
            .then(() => 'opened', (error) => error.code).finally(() => { settled[index] = true; }));
        await sleep(1000);
        const startedAt = Date.now();
        const other = await reader.openScript({ ...at(p.a), path: '/code/tool.js' })
            .then((opened) => streamSha(reader.read(opened.handle, { maxBytes: SCRIPT_MAX })))
            .then((sha) => (sha === plan.sha.tool ? null : 'digest differs'), (error) => error.code);
        if (other || Date.now() - startedAt > 3000) problems.push(`another owner's read waited or failed: ${other}`);
        if (settled.some(Boolean)) problems.push('a stalled lookup ended before the other owner was served');
        const outcomes = await Promise.all(stalls);
        if (outcomes.some((outcome) => outcome !== 'timeout')) problems.push(`stalled lookups: ${outcomes}`);
        const lookup = (file) => reader.openScript({ ...at(p.f), path: file }).then(() => 'opened', (error) => error.code);
        const third = await lookup('/mnt/stall/z.js');
        if (third !== 'timeout') problems.push(`third lookup: ${third}`);
        const fourth = await lookup('/mnt/stall/w.js');
        if (fourth !== 'agent-stalled') problems.push(`fourth lookup: ${fourth}`);
        if (!reader.stalledOwners().includes(plan.owners.f)) problems.push('the owner is not remembered as stalled');
        const stuck = helperChildren().length;
        if (stuck !== 2) problems.push(`${stuck} stuck children, expected 2`);
        const print = await reader.fingerprint(short.handle, { maxBytes: EXE_MAX }).then(() => null, (error) => error.code);
        if (print) problems.push(`the helper did not answer: ${print}`);
        if (JSON.stringify(helperPids()) !== JSON.stringify(helpers)) problems.push(`helper pids ${helpers} then ${helperPids()}`);
        sentinel('fuse.stalled');
        await waitFile('fuse.removed');
        if (fs.existsSync(path.join(plan.scratch, 'fuse.removal.failed'))) problems.push('the FUSE container could not be removed');
        for (let i = 0; i < 150 && helperChildren().length; i += 1) await sleep(100);
        if (helperChildren().length) problems.push(`stuck children after the removal: ${helperChildren()}`);
        return problems.length ? problems.join('; ') : null;
    });
}

async function cases() {
    const short = await reader.openExecutable({ pid: p.short, start: plan.shortStart, mark: plan.shortMark, owner: plan.owners.a });
    const firstHelpers = helperPids();
    if (plan.mode === 'fuse') await stallCase(short);
    const hold = await reader.openExecutable(at(p.hold));
    const del = await reader.openExecutable(at(p.del));
    const fake = await reader.openExecutable(at(p.fake));
    const prog = await reader.openExecutable(at(p.a));

    await check('executable opened, fingerprinted and read with the right digest', async () => {
        const print = await reader.fingerprint(prog.handle, { maxBytes: EXE_MAX });
        const read = await streamSha(reader.read(prog.handle, { maxBytes: EXE_MAX }));
        return firstProblem(
            print.sha256 !== plan.sha.prog && 'fingerprint differs from sha256sum inside the container',
            print.bytes !== prog.size && `fingerprint covered ${print.bytes} of ${prog.size} bytes`,
            read !== plan.sha.prog && 'streamed bytes differ',
            prog.dirWorldWritable !== true && `dirWorldWritable for /tmp was ${prog.dirWorldWritable}`,
            typeof prog.mount.fstype !== 'string' && 'no mount for the executable');
    });
    await check('script on the read-only /code mount', async () => {
        const opened = await reader.openScript({ ...at(p.a), path: '/code/tool.js' });
        const print = await reader.fingerprint(opened.handle, { maxBytes: SCRIPT_MAX });
        return firstProblem(
            opened.mount.point !== '/code' && `mount point ${opened.mount.point}`,
            opened.mount.readOnly !== true && 'mount not read-only',
            opened.dirWorldWritable !== false && `dirWorldWritable ${opened.dirWorldWritable}`,
            print.sha256 !== plan.sha.tool && 'digest differs');
    });
    await check('script in /root', async () => {
        const opened = await reader.openScript({ ...at(p.a), path: '/root/private.js' });
        const read = await streamSha(reader.read(opened.handle, { maxBytes: SCRIPT_MAX }));
        return firstProblem(
            opened.mount.point !== '/root' && `mount point ${opened.mount.point}`,
            opened.mount.readOnly !== false && 'mount reported read-only',
            read !== plan.sha.private && 'digest differs');
    });
    await check('script reached through a link inside the container', async () => {
        const opened = await reader.openScript({ ...at(p.a), path: '/tmp/link.js' });
        const print = await reader.fingerprint(opened.handle, { maxBytes: SCRIPT_MAX });
        return firstProblem(
            opened.mount.point !== '/code' && `classified by ${opened.mount.point}, not by the file it leads to`,
            print.sha256 !== plan.sha.tool && 'digest differs');
    });
    await check('relative path resolved against the working directory', async () => {
        const opened = await reader.openScript({ ...at(p.cwd), path: 'tool.js' });
        const print = await reader.fingerprint(opened.handle, { maxBytes: SCRIPT_MAX });
        return print.sha256 !== plan.sha.tool ? 'digest differs' : null;
    });
    await check('../../.. stays inside the container root', async () => {
        const opened = await reader.openScript({ ...at(p.cwd), path: '../../../../etc/hostname' });
        const print = await reader.fingerprint(opened.handle, { maxBytes: SCRIPT_MAX });
        return print.sha256 !== plan.sha.hostname ? 'not the container\'s /etc/hostname' : null;
    });
    await check('named pipe refused', () => refusedWith(reader.openScript({ ...at(p.a), path: '/tmp/fifo.js' }), 'not-regular'));
    await check('/proc/1/environ link refused as pseudo-fs',
        () => refusedWith(reader.openScript({ ...at(p.a), path: '/tmp/env.js' }), 'pseudo-fs'));
    await check('file the container user cannot read refused as permission',
        () => refusedWith(reader.openScript({ ...at(p.a), path: '/etc/shadow' }), 'permission'));
    await check('same file readable in the root-run container', async () => {
        const opened = await reader.openScript({ ...at(p.r), path: '/etc/shadow' });
        const print = await reader.fingerprint(opened.handle, { maxBytes: SCRIPT_MAX });
        return print.sha256 !== plan.sha.shadow ? 'digest differs' : null;
    });
    await check('identity-changed for a wrong start time', async () => {
        const wrong = { ...at(p.a), start: plus(startOf(p.a)) };
        return firstProblem(
            await refusedWith(reader.openExecutable(wrong), 'identity-changed'),
            await refusedWith(reader.openScript({ ...wrong, path: '/code/tool.js' }), 'identity-changed'));
    });
    await check('identity-changed for a wrong start-of-stack mark', async () => {
        const wrong = { ...at(p.a), mark: plus(markOf(p.a)) };
        return firstProblem(
            await refusedWith(reader.openExecutable(wrong), 'identity-changed'),
            await refusedWith(reader.openScript({ ...wrong, path: '/code/tool.js' }), 'identity-changed'));
    });
    await check('a file system the container mounted itself is refused as untrusted-fs', async () => {
        if (plan.own.overlay !== 'ok') return { skip: `mount -t overlay not permitted in the root-run container: ${plan.own.overlay}` };
        return refusedWith(reader.openScript({ ...at(p.r), path: '/mnt/own-ovl/own.js' }), 'untrusted-fs');
    });
    await check('a process whose root is on a file system its container mounted itself is refused untrusted-fs', async () => {
        if (!p.chroot) return { skip: `no process could chroot onto the container's own overlay: ${plan.own.overlay}` };
        // Its program file is on the container's accepted root; only the root rule refuses it.
        let root = null;
        try { root = fs.readlinkSync(`/proc/${p.chroot}/root`); } catch { /* informative only */ }
        return firstProblem(
            await refusedWith(reader.openScript({ ...at(p.chroot), path: '/own.js' }), 'untrusted-fs'),
            await refusedWith(reader.openExecutable(at(p.chroot)), 'untrusted-fs'),
            root !== null && root !== '/mnt/own-ovl' && `its root is ${JSON.stringify(root)}`);
    });
    await check('a tmpfs the container mounted itself is read as an in-memory file system (contract rule)', async () => {
        if (plan.own.tmpfs !== 'ok') return { skip: `mount -t tmpfs not permitted in the root-run container: ${plan.own.tmpfs}` };
        const opened = await reader.openScript({ ...at(p.r), path: '/mnt/own-tmpfs/own.js' });
        const print = await reader.fingerprint(opened.handle, { maxBytes: SCRIPT_MAX });
        return firstProblem(opened.mount.fstype !== 'tmpfs' && `fstype ${opened.mount.fstype}`, print.sha256 !== plan.sha.own && 'digest differs');
    });
    await check('script on /dev/shm (the container tmpfs) accepted', async () => {
        const opened = await reader.openScript({ ...at(p.a), path: '/dev/shm/shm.js' });
        const print = await reader.fingerprint(opened.handle, { maxBytes: SCRIPT_MAX });
        return firstProblem(
            opened.mount.fstype !== 'tmpfs' && `fstype ${opened.mount.fstype}`,
            opened.mount.point !== '/dev/shm' && `mount point ${opened.mount.point}`,
            print.sha256 !== plan.sha.shm && 'digest differs');
    });
    await check('program on /dev/shm (the container tmpfs) accepted', async () => {
        if (!p.shm) return { skip: 'the program could not run from /dev/shm (mounted noexec)' };
        const opened = await reader.openExecutable(at(p.shm));
        const print = await reader.fingerprint(opened.handle, { maxBytes: EXE_MAX });
        return firstProblem(opened.mount.fstype !== 'tmpfs' && `fstype ${opened.mount.fstype}`, print.sha256 !== plan.sha.prog && 'digest differs');
    });
    await check('script under a path deeper than 4096 bytes, without a helper restart', async () => {
        const before = helperPids();
        const opened = await reader.openScript({ ...at(p.deep), path: 'deep.js' });
        const print = await reader.fingerprint(opened.handle, { maxBytes: SCRIPT_MAX });
        const absolute = `/root/d/${Array(45).fill('0'.repeat(100)).join('/')}/deep.js`;
        const tooLong = await refusedWith(reader.openScript({ ...at(p.deep), path: absolute }), 'not-regular');
        const after = helperPids();
        return firstProblem(
            print.sha256 !== plan.sha.deep && 'digest differs', tooLong,
            (before.length !== 1 || JSON.stringify(before) !== JSON.stringify(after)) && `helper pids ${before} then ${after}`);
    });
    await check('program under a path deeper than 4096 bytes, without a helper restart', async () => {
        if (!plan.deepExec) return { skip: 'the program copy in the deep directory could not be run' };
        const opened = await reader.openExecutable(at(p.deep));
        const print = await reader.fingerprint(opened.handle, { maxBytes: EXE_MAX });
        const now = helperPids();
        return firstProblem(
            print.sha256 !== plan.sha.prog && 'digest differs',
            JSON.stringify(now) !== JSON.stringify(firstHelpers) && `helper pids ${firstHelpers} then ${now}`);
    });
    await check('a directory is refused', () => refusedWith(reader.openScript({ ...at(p.a), path: '/tmp/dir.js' }), 'not-regular'));
    await check('a socket is refused', async () => {
        if (!plan.socket) return { skip: 'no node in the image to create a socket' };
        return refusedWith(reader.openScript({ ...at(p.a), path: '/tmp/sock.js' }), 'not-regular');
    });
    await check('a symbolic link loop is refused', () => refusedWith(reader.openScript({ ...at(p.a), path: '/tmp/loop1.js' }), 'not-regular'));
    await check('too-large for a file over the given limit', async () => {
        let streamed;
        try { await streamSha(reader.read(prog.handle, { maxBytes: 1000 })); streamed = 'read past the limit'; } catch (error) {
            streamed = error.code === 'too-large' ? null : `read failed with ${error.code}`;
        }
        return firstProblem(await refusedWith(reader.fingerprint(prog.handle, { maxBytes: 1000 }), 'too-large'), streamed);
    });
    await check('a program merely named "x (deleted)" is not confirmed deleted', async () => {
        const link = fs.readlinkSync(`/proc/${p.fake}/exe`);
        if (link !== '/tmp/x (deleted)') return `unexpected link text ${JSON.stringify(link)}`;
        return (await reader.confirmDeleted(fake.handle, link)) === false ? null : 'reported deleted';
    });

    sentinel('phase1.done');
    await waitFile('go2');
    await check('a deleted program is confirmed deleted and stays readable', async () => {
        const link = fs.readlinkSync(`/proc/${p.del}/exe`);
        const print = await reader.fingerprint(del.handle, { maxBytes: EXE_MAX });
        return firstProblem(
            !link.endsWith(' (deleted)') && `link text ${JSON.stringify(link)} has no marker`,
            (await reader.confirmDeleted(del.handle, link)) !== true && 'not confirmed deleted',
            print.sha256 !== plan.sha.prog && 'digest differs after deletion');
    });
    await check('executable still readable after the program exited', async () => {
        for (let i = 0; i < 300 && !gone(p.short, plan.shortStart); i += 1) await sleep(100);
        if (!gone(p.short, plan.shortStart)) return 'the short program did not exit within 30 s';
        const print = await reader.fingerprint(short.handle, { maxBytes: EXE_MAX });
        return print.sha256 !== plan.sha.prog ? 'digest differs' : null;
    });

    sentinel('phase2.done');
    await waitFile('go3');
    await check('executable still readable after its container was removed', async () => {
        if (fs.existsSync(path.join(plan.scratch, 'removal.failed'))) return 'the container could not be removed';
        const print = await reader.fingerprint(hold.handle, { maxBytes: EXE_MAX });
        const read = await streamSha(reader.read(hold.handle, { maxBytes: EXE_MAX }));
        return firstProblem(print.sha256 !== plan.sha.prog && 'fingerprint differs', read !== plan.sha.prog && 'read differs');
    });

    await reader.stop();
    await check('no helper process remains after stop()', async () => {
        for (let i = 0; i < 50 && helperPids().length; i += 1) await sleep(100);
        const left = helperPids();
        return left.length ? `still running: ${left}` : null;
    });
    clearTimeout(deadline);
}
console.log(`DRIVER-CASES ${results.length}`);
sentinel('driver.done');
process.exit(results.every(Boolean) ? 0 : 1);
JS

PLAN="$("$NODE" -e 'const [client, helper, scratch, ...v] = process.argv.slice(1);
const n = (i) => (v[i] ? Number(v[i]) : null);
console.log(JSON.stringify({ client, helper, scratch,
    owners: { a: "secmon/probe-a#1", r: "secmon/probe-r#1", f: "secmon/probe-f#1" },
    mode: v[25], fuse: v[26],
    pids: { a: n(0), hold: n(1), del: n(2), fake: n(3), cwd: n(4), r: n(5), short: n(6), deep: n(7), shm: n(8),
        chroot: n(23), f: n(24) },
    shortStart: v[9], shortMark: v[10],
    sha: { prog: v[11], tool: v[12], private: v[13], hostname: v[14], shadow: v[15], shm: v[16], deep: v[17], own: v[18] },
    own: { tmpfs: v[19], overlay: v[20] }, socket: v[21] === "started", deepExec: v[22] === "yes" }));' \
    "$CLIENT" "$HELPER" "$SCRATCH" "$P_A" "$P_HOLD" "$P_DEL" "$P_FAKE" "$P_CWD" "$P_R" "$P_SHORT" "$P_DEEP" "$P_SHM" \
    "$(stat_field "$P_SHORT" 20)" "$(stat_field "$P_SHORT" 26)" \
    "$PROG_SHA" "$TOOL_SHA" "$PRIVATE_SHA" "$HOSTNAME_SHA" "$SHADOW_SHA" "$SHM_SHA" "$DEEP_SHA" "$OWN_SHA" \
    "$OWN_TMPFS" "$OWN_OVERLAY" "$SOCKET" "$DEEP_EXEC" "$P_CHROOT" "$P_F" "$MODE" "$FUSE" </dev/null)"

"$NODE" "$SCRATCH/driver.mjs" "$PLAN" </dev/null > "$SCRATCH/driver.out" 2>&1 &
DRIVER=$!

if [ "$MODE" = fuse ] && wait_for fuse.stalled; then
    podman rm -f -t 2 "$NAME_F" >/dev/null </dev/null || true
    if podman container exists "$NAME_F" </dev/null; then : > "$SCRATCH/fuse.removal.failed"; fi
    : > "$SCRATCH/fuse.removed"
fi
if wait_for phase1.done; then
    in_a rm /tmp/prog-del || true
    : > "$SCRATCH/go2"
fi
if wait_for phase2.done; then
    podman rm -f -t 2 "$NAME_A" >/dev/null </dev/null || true
    # The removal case must not pass on a container that is still there.
    if podman container exists "$NAME_A" </dev/null; then : > "$SCRATCH/removal.failed"; fi
    : > "$SCRATCH/go3"
fi
DRIVER_STATUS=0
wait "$DRIVER" || DRIVER_STATUS=$?

while IFS= read -r line; do
    case "$line" in
        PASS\ *) result PASS "${line#PASS }" ;;
        FAIL\ *) name="${line#FAIL }"; result FAIL "${name%%: *}" "${name#*: }" ;;
        SKIP\ *) name="${line#SKIP }"; result SKIP "${name%%: *}" "${name#*: }" ;;
        DRIVER-CASES\ *) ;;
        *) printf '  driver: %s\n' "$line" ;;
    esac
done < "$SCRATCH/driver.out"
DRIVER_RESULTS="$(grep -c -E '^(PASS|FAIL|SKIP) ' "$SCRATCH/driver.out" || true)"
if [ "$DRIVER_RESULTS" -ne "$DRIVER_CASES" ]; then
    result FAIL "driver completed every case" "$DRIVER_RESULTS of $DRIVER_CASES results, exit status $DRIVER_STATUS"
elif [ "$DRIVER_STATUS" -ne 0 ] && [ "$FAILURES" -eq 0 ]; then
    result FAIL "driver exit status" "$DRIVER_STATUS without a FAIL line"
fi

# The helper must have ended with the reader's stop(): no process may still run it.
left=""
for i in $(seq 1 50); do
    left=""
    for p in /proc/[0-9]*; do
        cmd="$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null || true)"
        case "$cmd" in *"$HELPER"*) left="$left ${p#/proc/}" ;; esac
    done
    [ -z "$left" ] && break
    sleep 0.2
done
if [ -z "$left" ]; then result PASS "no helper process left after stop"; else result FAIL "no helper process left after stop" "pids$left"; fi

podman rm -f -t 2 "$NAME_R" >/dev/null </dev/null || true
podman ps -a --format '{{.Names}}' </dev/null | sort > "$SCRATCH/after.txt"
if diff "$SCRATCH/before.txt" "$SCRATCH/after.txt" >/dev/null; then
    result PASS "container list identical to before"
else
    result FAIL "container list identical to before" "$(diff "$SCRATCH/before.txt" "$SCRATCH/after.txt" | tr '\n' ' ')"
fi

SKIPPED="$(grep -c '^SKIP ' "$SCRATCH/driver.out" || true)"
echo "SUMMARY $((RESULTS - FAILURES - SKIPPED)) passed, $FAILURES failed, $SKIPPED skipped, $RESULTS results"
[ "$FAILURES" -eq 0 ]
