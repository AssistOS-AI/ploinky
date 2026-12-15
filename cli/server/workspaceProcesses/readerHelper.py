"""Workspace-process file reader for the Ploinky Router.

readerClient.mjs starts this file as `podman unshare python3 -I -S readerHelper.py` with an
empty environment. Inside podman's user namespace it can open files of agent containers that
the Router's own user cannot. It never executes anything from an agent and never returns
environment data.

Requests arrive as one JSON object per line on standard input, `{"id": n, "op": ...}`.
Answers are frames on standard output: a 4-byte big-endian payload length (the type byte is
not counted), one type byte, then the payload. `J` carries a JSON answer with its `id` (id 0
is the ready frame, which also reports this process's pid, start time, group and session),
`D` a data chunk whose payload starts with the 4-byte request id, `E` the end of a data
answer (exactly the 4-byte request id). A data answer ends with `E`, or with a `J` frame
whose `ok` is false. No JSON answer is larger than 64 KiB: a larger one is replaced by a
small refusal.

What is read, and with whose rights:
- Only file systems that Ploinky gave the container are read. A file is first opened with
  O_PATH, which neither opens it in its file system nor flushes on close, and is classified
  from the mount id of that descriptor: its mount must have a device that is also mounted in
  this helper's own namespace (the Box's file systems and every container's root), or be
  tmpfs or ramfs. Anything else, for example a FUSE file system an agent mounted itself and
  that may never answer, is refused `untrusted-fs` before any stat, read or reopen. Only an
  accepted regular file is reopened for reading, through /proc/self/fd.
- Program files are opened through the kernel link /proc/<pid>/exe with this helper's
  rights, which can include an execute-only file the process itself could not read (the
  plan accepts this).
- Pooled workers and lookup children stay strictly out of unaccepted roots. Standard
  `openExecutable` (`dirmode`) and `openScript` (`open`) requests reuse a bounded pool of
  persistent confined workers (`MAX_WORKERS`, `MAX_WORKERS_PER_OWNER`, `WORKER_IDLE_SECONDS`)
  keyed on owner, root device/inode/mount-id, mount namespace, and mapped credentials, and
  revalidated on every hit. Before entering or creating a worker for a target process, the parent
  checks the program's start time and start-of-stack mark, classifies the target root with
  `O_PATH` and mount-id trust rules, and opens the target's `/proc/<pid>/mountinfo` plus, for
  relative script paths, an `O_PATH` descriptor on its `/proc/<pid>/cwd` so workers never hold
  `pid_fd` or touch an unaccepted root.
- Each pooled worker chroots into the target root, drops capabilities and credentials, sets
  `PR_SET_PDEATHSIG(SIGKILL)` strictly after the privilege drop and `PR_SET_DUMPABLE(0)`, checks
  `getppid()`, arms `ITIMER_REAL` only around one request (disarming it afterwards), resolves
  paths with `openat2(RESOLVE_NO_MAGICLINKS)` and resets its working directory to `/` after
  relative lookups. Requests with `privateRoot`, `trustedBoxScript`, or `confirmDeleted` stay
  on a short-lived one-shot forked child (without the pooled-worker `PR_SET_PDEATHSIG` /
  `PR_SET_DUMPABLE(0)` / `getppid()` sequence; bounded by `ITIMER_REAL` and `os._exit(0)`),
  while the parent holds the target's `cwd` `O_PATH` descriptor only across `SCM_RIGHTS`
  handoff for relative script lookups and closes it immediately in `finally`.
- Opens targeting one of this helper's own live unreaped children (verified against
  `OWN_CHILDREN` by `(pid, start)` and matching `/proc/self/exe` device and inode) are answered
  from the helper's own identity instead of entering the child's chrooted root. Healthy idle
  pooled workers sit in `POOLED_WORKERS` outside `CHILDREN`; retired, evicted, idle-killed,
  dead, and one-shot children enter `CHILDREN` so `reap_children()` collects them without waiting.
  Owners remain isolated to `MAX_WORKERS_PER_OWNER` / single lookup slots, `KILL_GRACE_SECONDS`
  bounds stuck-child detection (`agent-stalled`), and the parent never waits on a child and
  never holds a descriptor on an unaccepted file system.

Limits accepted in review:
- The client ends a helper by its exact pid after checking its start time, argv and uid. A
  window remains between that check and the signal; it would need the pid to be reused inside
  it (Node has no pidfd).
- A script is opened by its name after the process started, so the file read is the one under
  that name at the time of the read, not necessarily the one the interpreter loaded.

Every module, ctypes type and structure is created before any fork: after the child enters
an agent's root a lazy import would fail, or worse search the agent's file system.
"""
import array
import base64
import ctypes
import errno
import hashlib
import json
import os
import posixpath
import select
import signal
import socket
import stat
import struct
import sys
import time
from collections import OrderedDict, deque
from types import MappingProxyType

PROTOCOL = 2
MAX_LINE = 65536
MAX_ANSWER = 65536
MAX_PATH = 4096
MAX_POINT = 4096
MAX_FSTYPE = 255
# Mounts stacked at one point of a process's path (see select_visible_mount): a launch makes two or three.
MAX_STACKED_MOUNTS = 64
# The sampler holds at most 512 files and has at most 48 requests in flight; the helper's own
# cap sits clearly above that, so the sampler can evict before the helper ever refuses an open.
MAX_HANDLES = 1024
MAX_RUNNING = 4  # children awaiting an answer, all owners together
MAX_RUNNING_PER_OWNER = 1
MAX_STUCK_PER_OWNER = 2
KILL_GRACE_SECONDS = 2.0  # a child still unreaped this long after its SIGKILL is stuck
MAX_UNREAPED = 32  # once reached, owners that hold stuck children are refused
MAX_OWNER = 256
MAX_PENDING = 64
MAX_BYTES = 256 * 1024 * 1024
MAX_READ = 1024 * 1024
MAX_ECHO = 49152
MAX_WALK = 4096
FRAME_DATA = 65536
HASH_STEP = 1024 * 1024
MAX_PROC_FILE = 4 * 1024 * 1024
STEP_SECONDS = 8.0
CHILD_SECONDS = 9.0
MAX_PID = 4194304
LINUX = sys.platform.startswith('linux')
O_PATH = getattr(os, 'O_PATH', 0o10000000)
MSG_CMSG_CLOEXEC = getattr(socket, 'MSG_CMSG_CLOEXEC', 0)
SYS_OPENAT2 = 437  # the same number on every Linux architecture
AT_FDCWD = -100
RESOLVE_NO_MAGICLINKS = 0x02
RESOLVE_NO_SYMLINKS = 0x04
RESOLVE_BENEATH = 0x08
PRIVATE_OVERLAY_ROOT = b'/home/podman/.local/share/containers/storage/overlay'
BOX_SCRIPT_ROOTS = (b'/usr', b'/bin', b'/sbin', b'/lib', b'/lib64', b'/opt', b'/etc')
PR_SET_PDEATHSIG = 1
PR_SET_DUMPABLE = 4
PR_SET_NO_NEW_PRIVS = 38
PR_CAP_AMBIENT = 47
PR_CAP_AMBIENT_CLEAR_ALL = 4
CAP_VERSION_3 = 0x20080522
MAX_WORKERS = 16
MAX_WORKERS_PER_OWNER = 2
WORKER_IDLE_SECONDS = 60.0
REUSE_HANDLE_MAX_AGE = 40.0
FRAME_J, FRAME_D, FRAME_E = 0x4A, 0x44, 0x45
CODES = frozenset([
    'identity-changed', 'permission', 'not-regular', 'pseudo-fs', 'untrusted-fs', 'outside-root',
    'too-large', 'timeout', 'reader-unavailable', 'exited', 'agent-stalled', 'invalid-request',
])
PSEUDO_FS = frozenset([
    b'proc', b'sysfs', b'devpts', b'devtmpfs', b'cgroup', b'cgroup2', b'mqueue', b'debugfs', b'tracefs',
    b'securityfs', b'pstore', b'bpf', b'configfs', b'fusectl', b'hugetlbfs', b'efivarfs', b'binfmt_misc',
    b'autofs', b'rpc_pipefs', b'nsfs', b'selinuxfs', b'sockfs', b'pipefs', b'anon_inodefs',
])
MEMORY_FS = frozenset([b'tmpfs', b'ramfs'])
MISSING = frozenset([
    errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.ENAMETOOLONG, errno.ENXIO, errno.ENODEV,
    errno.EISDIR,
])
REQUEST_KEYS = {
    'ping': {'id', 'op'},
    'echo': {'id', 'op', 'data', 'frame'},
    'cancel': {'id', 'op', 'target'},
    'openExecutable': {'id', 'op', 'pid', 'start', 'mark', 'owner', 'privateRoot', 'reuseHeld'},
    'openScript': {'id', 'op', 'pid', 'start', 'mark', 'path', 'owner', 'trustedBoxScript', 'privateRoot'},
    'resolveMountSources': {'id', 'op', 'paths'},
    'describeProcessMounts': {'id', 'op', 'pid', 'start', 'targets'},
    'confirmDeleted': {'id', 'op', 'handle', 'linkText'},
    'fingerprint': {'id', 'op', 'handle', 'maxBytes'},
    'read': {'id', 'op', 'handle', 'offset', 'length', 'maxBytes'},
    'release': {'id', 'op', 'handle'},
    'releaseMany': {'id', 'op', 'handles'},
    'retireOwner': {'id', 'op', 'owner'},
    'stats': {'id', 'op'},
    'sampleDisk': {'id', 'op', 'owner', 'processes', 'io', 'openFiles'},
}


class CapHeader(ctypes.Structure):
    _fields_ = [('version', ctypes.c_uint32), ('pid', ctypes.c_int)]


class CapData(ctypes.Structure):
    _fields_ = [('effective', ctypes.c_uint32), ('permitted', ctypes.c_uint32),
                ('inheritable', ctypes.c_uint32)]


class OpenHow(ctypes.Structure):
    _fields_ = [('flags', ctypes.c_uint64), ('mode', ctypes.c_uint64), ('resolve', ctypes.c_uint64)]


CapPair = CapData * 2
LIBC = ctypes.CDLL(None, use_errno=True)


def libc_function(name, argtypes=None, restype=ctypes.c_int):
    try:
        function = getattr(LIBC, name)
    except AttributeError:
        return None
    if argtypes is not None:
        function.argtypes = argtypes
    function.restype = restype
    return function


CAPSET = libc_function('capset')
CAPGET = libc_function('capget')
PRCTL = libc_function('prctl', [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong])
SYSCALL = libc_function('syscall', restype=ctypes.c_long)
CAP_HEADER = CapHeader(CAP_VERSION_3, 0)
CAP_ZERO = CapPair()
CAP_CHECK = CapPair()
OPEN_HOW = OpenHow(0, 0, RESOLVE_NO_MAGICLINKS)
# Exercise everything the child uses so no first-use import happens after the fork.
ctypes.byref(CAP_HEADER), ctypes.byref(CAP_ZERO), ctypes.byref(OPEN_HOW), ctypes.get_errno()
ctypes.c_long(0), ctypes.c_int(0), ctypes.c_char_p(b'warm'), ctypes.c_size_t(0), ctypes.sizeof(OpenHow)
json.loads(json.dumps({'warm': [1, 'x', True, None]}, separators=(',', ':')))
hashlib.sha256(b'warm').hexdigest()
base64.b64decode(base64.b64encode(b'warm'), validate=True)
array.array('i', [0]).tobytes()
posixpath.split(b'/warm/up'), posixpath.join(b'/warm', b'up'), posixpath.dirname(b'/warm/up')
struct.pack('>IB', 0, 0)
socket.CMSG_SPACE(8), socket.CMSG_SPACE(2 * array.array('i').itemsize)
errno.errorcode.get(errno.EACCES), os.strerror(errno.EACCES)


class Refusal(Exception):
    def __init__(self, code, reason=None):
        Exception.__init__(self, code)
        self.code = code if code in CODES else 'reader-unavailable'
        self.reason = None if reason is None else str(reason)[:128]

    def payload(self):
        return {'ok': False, 'code': self.code, 'reason': self.reason}


class ProtocolError(Exception):
    pass


class Watchdog:
    """Bounds one blocking step on an accepted file system. SIGALRM keeps its default action,
    so a step that is still waiting is made fatal and the process ends once the wait can be
    interrupted. A FUSE request its server has already read cannot be: the process then ends
    only when the server answers. That is why the parent touches accepted file systems only;
    the client's own timeout and liveness check cover the rest."""

    def __enter__(self):
        signal.setitimer(signal.ITIMER_REAL, STEP_SECONDS)

    def __exit__(self, *exc):
        signal.setitimer(signal.ITIMER_REAL, 0)
        return False


WATCHDOG = Watchdog()


class State:
    proc_fd = None
    fdinfo_fd = None
    fd_dir_fd = None
    overflow_uid = 65534
    overflow_gid = 65534
    next_handle = 1
    reserved = 0


HANDLES = {}
REUSABLE_HANDLES = {}  # (owner, dev, ino, size, mtime_ns, ctime_ns) -> hid
PENDING = {}
GENERATORS = OrderedDict()
CHILD_QUEUE = deque()
RUNNING = {}
CHILDREN = {}  # pid of every forked or killed child not yet reaped -> [owner, time of its SIGKILL or None, job/worker]
OWN_CHILDREN = {}  # pid of every live unreaped child (pooled or one-shot) -> start time string
POOLED_WORKERS = OrderedDict()  # worker key -> idle Worker (healthy idle workers are kept outside CHILDREN)
WORKER_STATS = {
    'workerSpawns': 0,
    'workerReuses': 0,
    'workerRetirements': 0,
    'workerEvictions': 0,
    'workerIdleKills': 0,
    'workerDeaths': 0,
    'forkPrivateRoot': 0,
    'forkTrustedBoxScript': 0,
    'forkConfirmDeleted': 0,
    'forkFallback': 0,
}


class Handle:
    __slots__ = ('fd', 'pid', 'start', 'mark', 'owner', 'dev', 'ino', 'size', 'mtime_ns', 'ctime_ns', 'created_at', 'reusable', 'reuse_key')

    def __init__(self, fd, identity, info, reusable=False):
        self.fd = fd
        self.pid, self.start, self.mark, self.owner = identity
        self.dev, self.ino = info.st_dev, info.st_ino
        self.size = info.st_size
        self.mtime_ns = info.st_mtime_ns
        self.ctime_ns = info.st_ctime_ns
        self.created_at = time.monotonic()
        self.reusable = bool(reusable)
        self.reuse_key = (self.owner, self.dev, self.ino, self.size, self.mtime_ns, self.ctime_ns) if reusable else None


def refusal(error, missing='not-regular'):
    name = errno.errorcode.get(error.errno, 'EUNKNOWN')
    if error.errno in (errno.EACCES, errno.EPERM):
        return Refusal('permission', name)
    if error.errno == errno.ESRCH:
        return Refusal('exited', name)
    if error.errno in MISSING:
        return Refusal(missing, name)
    return Refusal('reader-unavailable', name)


def close_quietly(fd):
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass


# Output framing ---------------------------------------------------------------------------

def write_all(data):
    view = memoryview(data)
    while view:
        view = view[os.write(1, view):]


def frame(kind, payload):
    write_all(struct.pack('>IB', len(payload), kind) + payload)


def send_json(message):
    """Writes one JSON answer; one that would exceed the client's frame limit becomes a small
    refusal instead. Returns whether the answer itself was sent."""
    payload = json.dumps(message, separators=(',', ':')).encode('utf-8')
    if len(payload) <= MAX_ANSWER:
        frame(FRAME_J, payload)
        return True
    small = {'id': message['id'], 'ok': False, 'code': 'reader-unavailable', 'reason': 'answer-too-large'}
    frame(FRAME_J, json.dumps(small, separators=(',', ':')).encode('utf-8'))
    return False


def answer(rid, **fields):
    message = {'id': rid, 'ok': True}
    message.update(fields)
    return send_json(message)


def refuse(rid, error):
    message = {'id': rid}
    message.update(error.payload())
    send_json(message)


def send_data(rid, data):
    prefix = struct.pack('>I', rid)
    for offset in range(0, len(data), FRAME_DATA):
        frame(FRAME_D, prefix + data[offset:offset + FRAME_DATA])


def send_end(rid):
    frame(FRAME_E, struct.pack('>I', rid))


# /proc access, always through one /proc/<pid> directory descriptor ---------------------

def read_small(dir_fd, name, limit=65536):
    fd = os.open(name, os.O_RDONLY | os.O_CLOEXEC, dir_fd=dir_fd)
    try:
        return read_whole(fd, limit)
    finally:
        os.close(fd)


def read_whole(fd, limit):
    """The current content of an open /proc file (generated again at offset 0)."""
    os.lseek(fd, 0, os.SEEK_SET)
    chunks, total = [], 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            return b''.join(chunks)
        total += len(chunk)
        if total > limit:
            raise Refusal('reader-unavailable', 'proc-file-too-large')
        chunks.append(chunk)


def open_process(pid):
    try:
        return os.open(str(pid), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=State.proc_fd)
    except OSError as error:
        raise refusal(error, missing='exited')


def identity_of(stat_text):
    """Start time (field 22) and start-of-stack mark (field 28) from a /proc/<pid>/stat text;
    fields after the closing ")" of the name start at 3."""
    fields = stat_text[stat_text.rindex(b')') + 2:].split(b' ')
    return fields[19].decode('ascii'), fields[25].decode('ascii')


def require_identity(pid_fd, start, mark):
    try:
        text = read_small(pid_fd, 'stat')
    except OSError as error:
        raise refusal(error, missing='exited')
    seen = identity_of(text)
    if seen != (start, mark):
        # The kernel shows a start-of-stack of 0 to a reader that may not inspect the process (one of the Box's own processes,
        # seen from podman's user namespace): the same start time with a hidden mark is a refusal, never taken as a match.
        if seen[0] == start and seen[1] == '0' and mark != '0':
            raise Refusal('permission', 'process-not-inspectable')
        raise Refusal('identity-changed', 'start-or-mark')


def record_child_start(pid):
    if State.proc_fd is None:
        return None
    try:
        return identity_of(read_small(State.proc_fd, f'{pid}/stat'))[0]
    except (OSError, ValueError, IndexError):
        return None


def self_exe_identity():
    st = os.stat('self/exe', dir_fd=State.proc_fd)
    return st.st_dev, st.st_ino


def child_exe_identity(pid_fd):
    st = os.stat('exe', dir_fd=pid_fd)
    return st.st_dev, st.st_ino


def resolve_own_child(pid_fd, pid, start, mark, private_root):
    expected_start = OWN_CHILDREN.get(pid)
    if expected_start is None:
        return None
    if private_root is not None:
        raise Refusal('untrusted-fs', 'own-child-private-root')
    if expected_start != start:
        raise Refusal('identity-changed', 'child-start-mismatch')
    try:
        seen = identity_of(read_small(pid_fd, 'stat'))
    except OSError as error:
        raise refusal(error, missing='exited')
    if seen[0] != start or (mark != '0' and seen[1] != mark):
        if seen[0] == start and seen[1] == '0' and mark != '0':
            raise Refusal('permission', 'process-not-inspectable')
        raise Refusal('identity-changed', 'start-or-mark')
    try:
        child_exe = child_exe_identity(pid_fd)
        self_exe = self_exe_identity()
    except OSError as error:
        raise refusal(error, missing='exited')
    if child_exe != self_exe:
        raise Refusal('identity-changed', 'child-exe-mismatch')
    self_pid = os.getpid()
    self_pid_fd = open_process(self_pid)
    try:
        self_start, self_mark = identity_of(read_small(self_pid_fd, 'stat'))
    except OSError as error:
        close_quietly(self_pid_fd)
        raise refusal(error, missing='exited')
    except BaseException:
        close_quietly(self_pid_fd)
        raise
    return self_pid_fd, self_pid, self_start, self_mark


def open_root(pid_fd):
    try:
        return os.open('root', O_PATH | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=pid_fd)
    except OSError as error:
        raise refusal(error, missing='exited')


def trusted_root(pid_fd):
    """The process's root as an O_PATH descriptor, accepted by the same rule as a file. Taken
    and classified by the parent before any child is forked; the child enters this descriptor."""
    root_fd = open_root(pid_fd)
    try:
        classify_here(root_fd, pid_fd)
    except BaseException:
        close_quietly(root_fd)
        raise
    return root_fd


def process_ids(pid_fd):
    """The fs ids and groups as this namespace shows them: what governs the process's own
    file access. An id this namespace cannot map shows as the overflow id; refuse it."""
    values = {}
    for line in read_small(pid_fd, 'status').split(b'\n'):
        key, _, rest = line.partition(b':')
        if key in (b'Uid', b'Gid', b'Groups'):
            values[key] = [int(item) for item in rest.split()]
    uid, gid, groups = values[b'Uid'][3], values[b'Gid'][3], values.get(b'Groups', [])
    if uid == State.overflow_uid or gid == State.overflow_gid or State.overflow_gid in groups:
        raise Refusal('permission', 'unmapped-id')
    return uid, gid, groups


def unescape(field):
    if b'\\' not in field:
        return field
    out, index = bytearray(), 0
    while index < len(field):
        part = field[index:index + 4]
        if len(part) == 4 and part[0:1] == b'\\' and all(48 <= c <= 55 for c in part[1:]):
            out.append(int(part[1:], 8) & 0xFF)
            index += 4
        else:
            out.append(field[index])
            index += 1
    return bytes(out)


# Room for the helper table and multiple active agent namespaces. The byte limit applies across all entries.
MOUNT_CACHE_MAX_ENTRIES = 16
MOUNT_CACHE_MAX_BYTES = 2 * 1024 * 1024
MOUNT_CACHE_MAX_SOURCE = 128 * 1024
MOUNT_CACHE = OrderedDict()
MOUNT_CACHE_BYTES = 0


def mount_projection_with_hash(text):
    """Parse fresh bytes into an immutable, size-bounded reusable projection with sha256."""
    global MOUNT_CACHE_BYTES
    cached = MOUNT_CACHE.get(text)
    if cached is not None:
        MOUNT_CACHE.move_to_end(text)
        return cached[0], cached[1], cached[2]
    table = {}
    for line in text.split(b'\n'):
        if not line:
            continue
        left, separator, right = line.partition(b' - ')
        parts = left.split(b' ')
        tail = right.split(b' ')
        if not separator or len(parts) < 6 or not parts[0].isdigit() or len(tail) < 3 or int(parts[0]) in table:
            raise Refusal('reader-unavailable', 'invalid-mountinfo')
        table[int(parts[0])] = (parts[2], parts[4], parts[5], tuple(tail), parts[3], parts[1])
    devices = frozenset(entry[0] for entry in table.values())
    projection = MappingProxyType(table)
    digest = hashlib.sha256(text).hexdigest()
    if len(text) <= MOUNT_CACHE_MAX_SOURCE:
        # Count shared objects more than once, and reserve space for cache bookkeeping.
        size = 4096 + sys.getsizeof(text) + sys.getsizeof(projection) + sys.getsizeof(table) + sys.getsizeof(devices) + sys.getsizeof(digest)
        for key, entry in table.items():
            size += sys.getsizeof(key) + sys.getsizeof(entry)
            for field in entry:
                size += sys.getsizeof(field)
                if isinstance(field, tuple):
                    size += sum(sys.getsizeof(value) for value in field)
        size += sum(sys.getsizeof(device) for device in devices)
        if size <= MOUNT_CACHE_MAX_BYTES:
            while MOUNT_CACHE and (len(MOUNT_CACHE) >= MOUNT_CACHE_MAX_ENTRIES
                                   or MOUNT_CACHE_BYTES + size > MOUNT_CACHE_MAX_BYTES):
                _, removed = MOUNT_CACHE.popitem(last=False)
                MOUNT_CACHE_BYTES -= removed[3]
            MOUNT_CACHE[text] = (projection, devices, digest, size)
            MOUNT_CACHE_BYTES += size
    return projection, devices, digest


def mount_projection(text):
    """Parse fresh bytes into an immutable, size-bounded reusable projection."""
    projection, devices, _ = mount_projection_with_hash(text)
    return projection, devices


def parse_mountinfo(text):
    """mount id -> (device, point, options, tail, root, parent id)."""
    return mount_projection(text)[0]


def devices_of(text):
    return mount_projection(text)[1]


def mount_id_of(fdinfo_dir, fd):
    for line in read_small(fdinfo_dir, str(fd)).split(b'\n'):
        if line.startswith(b'mnt_id:'):
            return int(line.split(b':', 1)[1].strip())
    raise Refusal('reader-unavailable', 'mount-id-unavailable')


def classify(mount_id, table, own_devices):
    """Accepts a mount only if Ploinky gave it to the container: its device is mounted in this
    helper's namespace too, or it is in memory. Decided from /proc text alone, before anything
    touches the file."""
    entry = table.get(mount_id)
    if entry is None:
        raise Refusal('untrusted-fs', 'mount-not-in-process-table')
    device, point, options, tail = entry[:4]
    fstype = tail[0]
    if fstype in PSEUDO_FS:
        raise Refusal('pseudo-fs', fstype.decode('ascii', 'replace'))
    if device not in own_devices and fstype not in MEMORY_FS:
        raise Refusal('untrusted-fs', fstype.decode('ascii', 'replace'))
    raw_point = unescape(point)
    super_options = tail[2].split(b',') if len(tail) > 2 else []
    return {'id': mount_id,
            'point': raw_point.decode('utf-8', 'replace') if len(raw_point) <= MAX_POINT else None,
            'fstype': fstype.decode('utf-8', 'replace') if len(fstype) <= MAX_FSTYPE else None,
            'readOnly': b'ro' in options.split(b',') or b'ro' in super_options}


def classify_here(fd, pid_fd):
    """Parent-side classification of a descriptor with fresh tables."""
    own_text = read_small(State.proc_fd, 'self/mountinfo', MAX_PROC_FILE)
    _, own, own_hash = mount_projection_with_hash(own_text)
    table = parse_mountinfo(read_small(pid_fd, 'mountinfo', MAX_PROC_FILE))
    mount_id = mount_id_of(State.fdinfo_fd, fd)
    result = classify(mount_id, table, own)
    identity = mount_tuple(table.get(mount_id))
    if identity is not None:
        result.update(identity)
    result['ownTableHash'] = own_hash
    return result


def mount_tuple(entry):
    if entry is None or len(entry) < 6 or not entry[3]:
        return None
    device, point, _, tail, root, _ = entry
    root, point, fs_type = unescape(root), unescape(point), tail[0]
    numbers = device.split(b':')
    if not valid_absolute(root) or not valid_absolute(point) or len(fs_type) > MAX_FSTYPE \
            or not fs_type or len(numbers) != 2 or not all(part.isdigit() for part in numbers):
        return None
    return {'deviceId': device.decode('ascii'), 'rootB64': base64.b64encode(root).decode('ascii'),
            'pointB64': base64.b64encode(point).decode('ascii'), 'fsTypeB64': base64.b64encode(fs_type).decode('ascii')}


def valid_absolute(path):
    return bool(path) and len(path) <= MAX_PATH and path.startswith(b'/') and b'\0' not in path \
        and posixpath.normpath(path) == path and not path.startswith(b'//')


def select_mount(table, path, exact=False):
    """Return a visible lexical mount only when no ancestor is stacked."""
    matches = []
    for entry in table.values():
        point = unescape(entry[1])
        if path == point or point == b'/' or path.startswith(point + b'/'):
            identity = mount_tuple(entry)
            if identity is None:
                return None
            matches.append((point, identity))
    counts = {}
    for point, _ in matches:
        counts[point] = counts.get(point, 0) + 1
    if not matches or any(count > 1 for count in counts.values()):
        return None
    point, result = max(matches, key=lambda item: len(item[0]))
    if exact and point != path:
        return None
    return point, result


def select_visible_mount(table, path):
    """The mount a process sees at exactly `path`, from its own mount table, following the kernel's
    parent links: where mounts are stacked at one point (an inherited submount masked by a later
    bind), only the top of a single parent chain is visible. The chain's bottom must hang from the
    mount visible at the nearest ancestor point, or the mount is hidden. A tuple that cannot be
    read, siblings stacked on one parent, a hidden mount, a broken chain or a stack deeper than
    MAX_STACKED_MOUNTS (which no launch makes, and which an agent could otherwise use to make the
    shared helper slow) is no answer. Linear in the table: each group is indexed once by parent."""
    groups = {}
    for mount_id, entry in table.items():
        point = unescape(entry[1])
        if path == point or point == b'/' or path.startswith(point + b'/'):
            identity = mount_tuple(entry)
            if identity is None or not entry[5].isdigit():
                return None
            members = groups.setdefault(point, [])
            if len(members) >= MAX_STACKED_MOUNTS:
                return None
            members.append((mount_id, int(entry[5]), identity))
    if b'/' not in groups or path not in groups:
        return None
    visible = None
    for point in sorted(groups, key=len):
        members = groups[point]
        ids = set(mount_id for mount_id, _, _ in members)
        above = {}
        for member in members:
            above.setdefault(member[1], []).append(member)
        bottoms = [member for member in members if member[1] not in ids]
        if len(bottoms) != 1 or (visible is not None and bottoms[0][1] != visible[0]):
            return None
        top, seen = bottoms[0], 1
        while top[0] in above:
            if len(above[top[0]]) != 1:
                return None
            top, seen = above[top[0]][0], seen + 1
            if seen > len(members):
                return None
        if seen != len(members):
            return None
        visible = top
    return path, visible[2]


def request_paths(request, key, limit):
    values = request.get(key)
    if not isinstance(values, list) or len(values) > limit:
        raise Refusal('invalid-request', key)
    paths = []
    for value in values:
        if not isinstance(value, str) or len(value) > (MAX_PATH + 2) // 3 * 4:
            raise Refusal('invalid-request', key)
        try:
            path = base64.b64decode(value.encode('ascii'), validate=True)
        except (ValueError, UnicodeEncodeError):
            raise Refusal('invalid-request', key)
        if not valid_absolute(path):
            raise Refusal('invalid-request', key)
        paths.append(path)
    return paths


def resolve_mount_sources(paths, own_text):
    table = parse_mountinfo(own_text)
    result = []
    for path in paths:
        selected = select_mount(table, path)
        if selected is None:
            result.append(None)
            continue
        point, identity = selected
        root = base64.b64decode(identity['rootB64'])
        suffix = path[len(point):].lstrip(b'/') if point != b'/' else path[1:]
        combined = posixpath.join(root, suffix) if suffix else root
        if not valid_absolute(combined):
            result.append(None)
            continue
        result.append({'deviceId': identity['deviceId'], 'rootB64': base64.b64encode(combined).decode('ascii'),
                       'fsTypeB64': identity['fsTypeB64']})
    return result


def reopen_for_reading(path_fd, fd_dir):
    """Opens the file behind an O_PATH descriptor for reading, through /proc/self/fd, with the
    caller's current rights."""
    return os.open(str(path_fd), os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=fd_dir)


def opened(hid, info, mount, dir_world_writable):
    return {'handle': hid, 'size': info.st_size, 'inode': str(info.st_ino), 'device': str(info.st_dev),
            'mtimeNs': str(info.st_mtime_ns), 'ctimeNs': str(info.st_ctime_ns), 'mount': mount,
            'dirWorldWritable': dir_world_writable}


def reserve_handle():
    if len(HANDLES) + State.reserved >= MAX_HANDLES:
        raise Refusal('reader-unavailable', 'too-many-handles')
    State.reserved += 1


def unregister_handle(hid):
    handle = HANDLES.pop(hid, None)
    if handle is None:
        return None
    if handle.reuse_key is not None and REUSABLE_HANDLES.get(handle.reuse_key) == hid:
        REUSABLE_HANDLES.pop(handle.reuse_key, None)
    close_quietly(handle.fd)  # on an accepted file system only
    return handle


def find_reusable_handle(owner, info, now=None):
    key = (owner, info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    hid = REUSABLE_HANDLES.get(key)
    if hid is None:
        return None
    handle = HANDLES.get(hid)
    if handle is None or not handle.reusable:
        REUSABLE_HANDLES.pop(key, None)
        return None
    now = time.monotonic() if now is None else now
    if now - handle.created_at >= REUSE_HANDLE_MAX_AGE:
        if REUSABLE_HANDLES.get(key) == hid:
            REUSABLE_HANDLES.pop(key, None)
        return None
    return hid


def register(fd, identity, info, reusable=False):
    hid = State.next_handle
    State.next_handle += 1
    State.reserved -= 1
    handle = Handle(fd, identity, info, reusable=reusable)
    HANDLES[hid] = handle
    if handle.reuse_key is not None:
        REUSABLE_HANDLES[handle.reuse_key] = hid
    return hid


def publish(rid, fd, identity, info, mount, dww, reusable=False):
    """Registers a handle and answers; a handle whose answer could not be sent is closed."""
    hid = register(fd, identity, info, reusable=reusable)
    if not answer(rid, **opened(hid, info, mount, dww)):
        unregister_handle(hid)


# The forked child --------------------------------------------------------------------------

def check_call(result, what):
    if result != 0:
        raise Refusal('reader-unavailable', what + ':' + errno.errorcode.get(ctypes.get_errno(), '?'))


def openat2(path, flags, dir_fd=AT_FDCWD, resolve=RESOLVE_NO_MAGICLINKS):
    """openat2 with RESOLVE_NO_MAGICLINKS: /proc/<n>/root, cwd, exe and fd links are refused."""
    if SYSCALL is None:
        raise Refusal('reader-unavailable', 'openat2-unavailable')
    OPEN_HOW.flags, OPEN_HOW.mode, OPEN_HOW.resolve = flags | os.O_CLOEXEC, 0, resolve
    ctypes.set_errno(0)
    fd = SYSCALL(ctypes.c_long(SYS_OPENAT2), ctypes.c_int(dir_fd), ctypes.c_char_p(path),
                 ctypes.byref(OPEN_HOW), ctypes.c_size_t(ctypes.sizeof(OpenHow)))
    if fd < 0:
        code = ctypes.get_errno()
        if code in (errno.ENOSYS, errno.E2BIG):
            raise Refusal('reader-unavailable', 'openat2-unavailable')
        raise OSError(code, os.strerror(code))
    return fd


def drop_privileges(uid, gid, groups):
    if CAPSET is None or CAPGET is None or PRCTL is None:
        raise Refusal('reader-unavailable', 'libc-symbols')
    os.setgroups(groups)
    os.setresgid(gid, gid, gid)
    os.setresuid(uid, uid, uid)
    check_call(PRCTL(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), 'no-new-privs')
    check_call(PRCTL(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0), 'ambient')
    # In this namespace an agent's user usually appears as uid 0, so the id change above
    # keeps every capability: clear them explicitly, then prove they are gone.
    CAP_HEADER.version, CAP_HEADER.pid = CAP_VERSION_3, 0
    for item in CAP_ZERO:
        item.effective = item.permitted = item.inheritable = 0
    check_call(CAPSET(ctypes.byref(CAP_HEADER), ctypes.byref(CAP_ZERO)), 'capset')
    CAP_HEADER.version, CAP_HEADER.pid = CAP_VERSION_3, 0
    check_call(CAPGET(ctypes.byref(CAP_HEADER), ctypes.byref(CAP_CHECK)), 'capget')
    if any(item.effective or item.permitted or item.inheritable for item in CAP_CHECK):
        raise Refusal('reader-unavailable', 'capabilities-remain')
    if os.getresuid() != (uid, uid, uid) or os.getresgid() != (gid, gid, gid) \
            or set(os.getgroups()) != set(groups):
        raise Refusal('reader-unavailable', 'ids-not-applied')


def require_reachable_cwd():
    """The working directory must lie beneath the root this child entered (a process can
    chroot without changing directory). Walks up with '..', which stops at the root, instead
    of getcwd, which fails on paths longer than 4096 bytes."""
    root = os.stat('/')
    fd = os.open('.', O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for _ in range(MAX_WALK):
            here = os.fstat(fd)
            if (here.st_dev, here.st_ino) == (root.st_dev, root.st_ino):
                return
            parent = os.open('..', O_PATH | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=fd)
            above = os.fstat(parent)
            os.close(fd)
            fd = parent
            if (above.st_dev, above.st_ino) == (here.st_dev, here.st_ino):
                break
    finally:
        os.close(fd)
    raise Refusal('outside-root', 'cwd-unreachable')


def dir_world_writable(path, dev, ino):
    """Mode of the directory that holds the file, found with the dropped rights: the leaf must
    be the same file, following at most eight symbolic links by hand (never a magic link).
    Otherwise the answer is unknown (None)."""
    try:
        current = path
        for _ in range(8):
            directory, leaf = posixpath.split(current)
            if not leaf:
                return None
            dir_fd = openat2(directory or b'.', O_PATH | os.O_DIRECTORY)
            try:
                entry = os.stat(leaf, dir_fd=dir_fd, follow_symlinks=False)
                if (entry.st_dev, entry.st_ino) == (dev, ino):
                    return bool(os.fstat(dir_fd).st_mode & stat.S_IWOTH)
                if not stat.S_ISLNK(entry.st_mode):
                    return None
                target = os.readlink(leaf, dir_fd=dir_fd)
            finally:
                os.close(dir_fd)
            current = target if target.startswith(b'/') else posixpath.join(directory or b'.', target)
        return None
    except Exception:
        return None


def trusted_box_roots():
    roots = []
    try:
        for path in BOX_SCRIPT_ROOTS:
            try:
                canonical = os.path.realpath(path)
                fd = openat2(canonical, O_PATH | os.O_DIRECTORY)
                roots.append((canonical, fd))
            except OSError:
                continue
    except BaseException:
        for _, fd in roots:
            close_quietly(fd)
        raise
    return roots


def require_box_script(path_fd, fd_dir, roots):
    """Reopen beneath a pinned Box directory and compare the actual file."""
    try:
        resolved = os.readlink(str(path_fd).encode(), dir_fd=fd_dir)
        original = os.fstat(path_fd)
        for root, directory in roots:
            if not resolved.startswith(root + b'/'):
                continue
            candidate = None
            try:
                candidate = openat2(resolved[len(root) + 1:], O_PATH, directory,
                                    RESOLVE_NO_MAGICLINKS | RESOLVE_BENEATH)
                actual = os.fstat(candidate)
                if (actual.st_dev, actual.st_ino) == (original.st_dev, original.st_ino):
                    return
            except OSError:
                continue
            finally:
                close_quietly(candidate)
    except OSError:
        pass
    raise Refusal('outside-root', 'box-script-location')


def mount_bind_identity(mount_id, table, fdinfo, required=False):
    point_fd = None
    try:
        entry = table.get(mount_id)
        point = unescape(entry[1]) if entry else b''
        if valid_absolute(point):
            point_fd = openat2(point, O_PATH)
            if mount_id_of(fdinfo, point_fd) == mount_id:
                point_info = os.fstat(point_fd)
                return {'dev': str(point_info.st_dev), 'ino': str(point_info.st_ino), 'mountId': mount_id}
    except Refusal as error:
        if required and retryable_witness_refusal(error):
            raise
    except OSError as error:
        if required and error.errno in (errno.EINTR, errno.EAGAIN, errno.EIO, errno.ETIMEDOUT):
            raise refusal(error, missing='reader-unavailable')
    finally:
        close_quietly(point_fd)
    return None


def retryable_witness_refusal(error):
    return error.code in ('timeout', 'identity-changed', 'exited') or (error.code == 'reader-unavailable'
        and error.reason not in ('openat2-unavailable', 'unsupported-platform'))


def pin_private_root(request, tables):
    """Pin only the engine's canonical overlay root, in the helper mount namespace."""
    if request is None:
        return None
    fd = None
    try:
        point = PRIVATE_OVERLAY_ROOT + b'/' + request['layerId'].encode('ascii') + b'/merged'
        before = read_whole(tables['own'], MAX_PROC_FILE)
        table = parse_mountinfo(before)
        selected = select_mount(table, point, exact=True)
        if selected is None:
            return None
        _, identity = selected
        if identity['rootB64'] != 'Lw==' or base64.b64decode(identity['fsTypeB64']) not in (b'overlay', b'fuse.fuse-overlayfs'):
            return None
        matches = [(mount_id, entry) for mount_id, entry in table.items() if entry[0].decode('ascii') == identity['deviceId']]
        if len(matches) != 1 or unescape(matches[0][1][1]) != point:
            return None
        fd = openat2(point, O_PATH | os.O_DIRECTORY, resolve=RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS)
        if mount_id_of(tables['fdinfo'], fd) != matches[0][0]:
            return None
        info = os.fstat(fd)
        if read_whole(tables['own'], MAX_PROC_FILE) != before:
            raise Refusal('reader-unavailable', 'mount-table-changed')
        pinned = {'fd': fd, 'deviceId': identity['deviceId'], 'fsTypeB64': identity['fsTypeB64'],
                  'ownTableHash': hashlib.sha256(before).hexdigest(),
                  'dev': str(info.st_dev), 'ino': str(info.st_ino)}
        fd = None
        return pinned
    except Refusal as error:
        if retryable_witness_refusal(error):
            raise
        return None
    except OSError as error:
        if error.errno in (errno.EINTR, errno.EAGAIN, errno.EIO, errno.ETIMEDOUT):
            raise refusal(error, missing='reader-unavailable')
        return None
    except (ValueError, UnicodeError):
        return None
    finally:
        close_quietly(fd)


def private_root_proof(pin, mount_id, table, bind, tables):
    if pin is None or not bind or bind.get('mountId') != mount_id:
        return None
    identity = mount_tuple(table.get(mount_id))
    if not identity or identity['pointB64'] != 'Lw==' or identity['rootB64'] != 'Lw==' \
            or identity['deviceId'] != pin['deviceId'] or identity['fsTypeB64'] != pin['fsTypeB64'] \
            or bind.get('dev') != pin['dev'] or bind.get('ino') != pin['ino']:
        return None
    try:
        if hashlib.sha256(read_whole(tables['own'], MAX_PROC_FILE)).hexdigest() != pin['ownTableHash']:
            raise Refusal('reader-unavailable', 'mount-table-changed')
    except Refusal as error:
        if retryable_witness_refusal(error):
            raise
        return None
    except OSError as error:
        if error.errno in (errno.EINTR, errno.EAGAIN, errno.EIO, errno.ETIMEDOUT):
            raise refusal(error, missing='reader-unavailable')
        return None
    return {'mountId': mount_id, 'deviceId': pin['deviceId'], 'fsTypeB64': pin['fsTypeB64'],
            'ownTableHash': pin['ownTableHash'], 'dev': pin['dev'], 'ino': pin['ino']}


def child_open(path, tables, roots=None, private_pin=None):
    """O_PATH first, classify, and only then check the type and the process's permission to
    read (a reopen with the dropped rights, closed again at once). Sends the O_PATH
    descriptor, which the parent classifies again before it reopens it."""
    path_fd = openat2(path, O_PATH)
    try:
        own = devices_of(read_whole(tables['own'], MAX_PROC_FILE))
        table = parse_mountinfo(read_whole(tables['target'], MAX_PROC_FILE))
        mount_id = mount_id_of(tables['fdinfo'], path_fd)
        classify(mount_id, table, own)
        info = os.fstat(path_fd)
        if not stat.S_ISREG(info.st_mode):
            raise Refusal('not-regular', 'file-type')
        if roots is not None:
            require_box_script(path_fd, tables['fd'], roots)
        os.close(reopen_for_reading(path_fd, tables['fd']))
        bind_identity = mount_bind_identity(mount_id, table, tables['fdinfo'], required=private_pin is not None)
        out = {'ok': True, 'dirWorldWritable': dir_world_writable(path, info.st_dev, info.st_ino),
               'bindIdentity': bind_identity, 'privateRootProof': private_root_proof(private_pin, mount_id, table, bind_identity, tables)}
        fd = path_fd
        path_fd = None
        return out, fd
    finally:
        close_quietly(path_fd)


def worker_decode_path(req):
    raw = req.get('path')
    if raw is None:
        return None
    if req.get('isB64'):
        return base64.b64decode(raw.encode('ascii'), validate=True)
    return raw.encode('utf-8') if isinstance(raw, str) else raw


def worker_serve_one(req, tables, fds):
    chdir_done = False
    fd = None
    target_fd = fds[0] if len(fds) > 0 else None
    cwd_fd = fds[1] if len(fds) > 1 else None
    for extra in fds[2:]:
        close_quietly(extra)
    tables['target'] = target_fd
    signal.setitimer(signal.ITIMER_REAL, CHILD_SECONDS - 1)
    try:
        action = req['action']
        path = worker_decode_path(req)
        relative = action == 'open' and path is not None and not path.startswith(b'/')
        if relative:
            if cwd_fd is None:
                raise Refusal('reader-unavailable', 'missing-cwd-fd')
            os.fchdir(cwd_fd)
            close_quietly(cwd_fd)
            cwd_fd = None
            chdir_done = True
            require_reachable_cwd()
        if action == 'open':
            result, fd = child_open(path, tables, None, None)
        elif action == 'dirmode':
            if target_fd is None:
                raise Refusal('reader-unavailable', 'missing-target-fd')
            table = parse_mountinfo(read_whole(target_fd, MAX_PROC_FILE))
            bind = mount_bind_identity(req['mountId'], table, tables['fdinfo'], required=False)
            mode = dir_world_writable(path, req['dev'], req['ino']) if path is not None else None
            result = {'ok': True, 'dirWorldWritable': mode, 'bindIdentity': bind, 'privateRootProof': None}
        else:
            raise Refusal('invalid-request', 'worker-action')
    except Refusal as error:
        result, fd = error.payload(), None
    except OSError as error:
        result, fd = refusal(error).payload(), None
    except BaseException:
        result, fd = Refusal('reader-unavailable', 'worker-failure').payload(), None
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        tables.pop('target', None)
        if target_fd is not None:
            close_quietly(target_fd)
        if cwd_fd is not None:
            close_quietly(cwd_fd)
        if chdir_done:
            try:
                os.chdir('/')
            except OSError:
                os._exit(1)
    return result, fd


def worker_loop(sock, tables):
    cmsg_space = socket.CMSG_SPACE(2 * array.array('i').itemsize)
    while True:
        data, ancillary, flags, _ = sock.recvmsg(65536, cmsg_space, MSG_CMSG_CLOEXEC)
        fds = []
        for level, kind, payload in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                received = array.array('i')
                received.frombytes(payload[:len(payload) - len(payload) % received.itemsize])
                fds.extend(received)
        if not data:
            for extra in fds:
                close_quietly(extra)
            return
        if flags & socket.MSG_CTRUNC:
            for extra in fds:
                close_quietly(extra)
            out = json.dumps(Refusal('reader-unavailable', 'bad-parent-message').payload(), separators=(',', ':')).encode('utf-8')
            sock.sendmsg([out], [])
            continue
        try:
            req = json.loads(data)
            if not isinstance(req, dict):
                raise ValueError('bad request')
        except ValueError:
            for extra in fds:
                close_quietly(extra)
            out = json.dumps(Refusal('reader-unavailable', 'bad-parent-message').payload(), separators=(',', ':')).encode('utf-8')
            sock.sendmsg([out], [])
            continue
        result, reply_fd = worker_serve_one(req, tables, fds)
        try:
            out = json.dumps(result, separators=(',', ':')).encode('utf-8')
            anc = [] if reply_fd is None else [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [reply_fd]))]
            sock.sendmsg([out], anc)
        finally:
            close_quietly(reply_fd)


def worker_main(sock, root_fd, uid, gid, groups, parent_pid):
    try:
        tables = {
            'fd': os.open('/proc/self/fd', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC),
            'fdinfo': os.open('/proc/self/fdinfo', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC),
            'own': os.open('/proc/self/mountinfo', os.O_RDONLY | os.O_CLOEXEC),
        }
        keep = (sock.fileno(), root_fd, tables['fd'], tables['fdinfo'], tables['own'])
        for name in os.listdir('/proc/self/fd'):
            if int(name) not in keep:
                close_quietly(int(name))
        del sys.path[:], sys.meta_path[:], sys.path_hooks[:]
        sys.path_importer_cache.clear()
        os.fchdir(root_fd)
        os.chroot('.')
        close_quietly(root_fd)
        drop_privileges(uid, gid, groups)
        # Credential changes clear PR_SET_PDEATHSIG in Linux: set it strictly after drop_privileges(),
        # disable core dumps, and check getppid() immediately to close any reparenting race.
        check_call(PRCTL(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0), 'pdeathsig')
        check_call(PRCTL(PR_SET_DUMPABLE, 0, 0, 0, 0), 'dumpable')
        if os.getppid() != parent_pid:
            os._exit(0)
        worker_loop(sock, tables)
    except BaseException:
        pass
    finally:
        os._exit(0)


def child_work(pid_fd, root_fd, spec):
    if spec['action'] == 'disk':
        return disk_work(pid_fd, spec), None
    roots = trusted_box_roots() if spec.get('trustedBoxScript') else None
    try:
        return child_work_with_roots(pid_fd, root_fd, spec, roots)
    finally:
        for _, fd in roots or ():
            close_quietly(fd)


def disk_work(proc_fd, spec):
    results, remaining = [], 2048
    deadline = time.monotonic() + 2.0
    own, fdinfo = None, None
    inherited = []
    special_ids, special_handles = set(), []
    if spec['openFiles']:
        try:
            own_text = read_small(proc_fd, 'self/mountinfo', MAX_PROC_FILE)
            own_table, own = mount_projection(own_text)
            fdinfo = os.open('self/fdinfo', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=proc_fd)
            # Pin kernel pseudo-filesystem mounts for the duration of the scan. These
            # mounts need not appear in the target's mountinfo.
            for make in (os.pipe, socket.socketpair, select.epoll):
                try:
                    handles = make()
                    if not isinstance(handles, tuple):
                        handles = (handles,)
                    special_handles.extend(handles)
                    fd = handles[0] if isinstance(handles[0], int) else handles[0].fileno()
                    special_ids.add(mount_id_of(fdinfo, fd))
                except (OSError, Refusal, ValueError):
                    pass
        except (OSError, Refusal, ValueError):
            pass
    try:
        for process in spec['processes']:
            result = {}
            if spec['io']:
                result['io'] = {'status': 'unavailable'}
            if spec['openFiles']:
                result['openFiles'] = {'status': 'unavailable'}
            pid_fd = None
            try:
                pid_fd = os.open(str(process['pid']), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=proc_fd)
                require_identity(pid_fd, process['start'], process['mark'])
                if spec['io']:
                    try:
                        fields = dict(line.split(b':', 1) for line in read_small(pid_fd, 'io').splitlines())
                        values = [fields[key].strip() for key in (b'read_bytes', b'write_bytes')]
                        if all(value.isdigit() for value in values):
                            result['io'] = {'status': 'ok', 'readBytes': values[0].decode(), 'writeBytes': values[1].decode()}
                    except (OSError, ValueError, KeyError, Refusal):
                        pass
                if spec['openFiles'] and fdinfo is not None:
                    try:
                        table = parse_mountinfo(read_small(pid_fd, 'mountinfo', MAX_PROC_FILE))
                        directory = os.open('fd', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=pid_fd)
                        seen, total, examined, partial = set(), 0, 0, False
                        excluded_inherited = False
                        try:
                            with os.scandir(directory) as entries:
                                for entry in entries:
                                    if examined >= 256 or remaining <= 0 or time.monotonic() >= deadline:
                                        partial = True
                                        break
                                    examined += 1
                                    remaining -= 1
                                    pinned = None
                                    try:
                                        pinned = os.open(entry.name, O_PATH | os.O_CLOEXEC, dir_fd=directory)
                                        mid = mount_id_of(fdinfo, pinned)
                                        if mid in special_ids:
                                            continue
                                        mount = table.get(mid)
                                        if mount is None:
                                            # Podman may hand in a device such as stdin from the Box mount namespace.
                                            # Only use the Box table to exclude pseudo and memory filesystems, never
                                            # to authorize a stat of a mount missing from the target's table.
                                            parent_mount = own_table.get(mid)
                                            if parent_mount and parent_mount[3][0] in PSEUDO_FS | MEMORY_FS:
                                                excluded_inherited = True
                                                continue
                                            partial = True
                                            continue
                                        if mount[3][0] in MEMORY_FS or mount[3][0] in PSEUDO_FS:
                                            continue
                                        classify(mid, table, own)
                                        info = os.fstat(pinned)
                                        if stat.S_ISREG(info.st_mode) and (info.st_dev, info.st_ino) not in seen:
                                            seen.add((info.st_dev, info.st_ino))
                                            total += info.st_blocks * 512
                                    except (OSError, Refusal):
                                        partial = True
                                    finally:
                                        close_quietly(pinned)
                        finally:
                            close_quietly(directory)
                        if examined or not partial:
                            result['openFiles'] = {'status': 'partial' if partial else 'ok', 'allocatedBytes': str(total),
                                                   'examinedFds': examined, 'uniqueFiles': len(seen)}
                            if excluded_inherited and not partial:
                                inherited.append(result)
                    except (OSError, Refusal, ValueError, IndexError):
                        pass
                require_identity(pid_fd, process['start'], process['mark'])
            except (OSError, Refusal, ValueError, IndexError):
                if spec['io']:
                    result['io'] = {'status': 'unavailable'}
                if spec['openFiles']:
                    result['openFiles'] = {'status': 'unavailable'}
            finally:
                close_quietly(pid_fd)
            results.append(result)
        if inherited:
            try:
                stable = own_text == read_small(proc_fd, 'self/mountinfo', MAX_PROC_FILE)
            except (OSError, Refusal):
                stable = False
            if not stable:
                for result in inherited:
                    if result['openFiles']['status'] == 'ok':
                        result['openFiles']['status'] = 'partial'
    finally:
        for handle in special_handles:
            if isinstance(handle, int):
                close_quietly(handle)
            else:
                handle.close()
        close_quietly(fdinfo)
    return {'ok': True, 'results': results}


def child_work_with_roots(pid_fd, root_fd, spec, roots):
    tables = {
        'fd': os.open('/proc/self/fd', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC),
        'fdinfo': os.open('/proc/self/fdinfo', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC),
        'own': os.open('/proc/self/mountinfo', os.O_RDONLY | os.O_CLOEXEC),
    }
    private_pin = pin_private_root(spec.get('privateRoot'), tables)
    try:
        return child_work_with_pin(pid_fd, root_fd, spec, roots, tables, private_pin)
    finally:
        if private_pin is not None:
            close_quietly(private_pin['fd'])


def child_work_with_pin(pid_fd, root_fd, spec, roots, tables, private_pin):
    action, path = spec['action'], spec['path']
    relative = action == 'open' and not path.startswith(b'/')
    uid, gid, groups = process_ids(pid_fd)
    require_identity(pid_fd, spec['start'], spec['mark'])
    tables['target'] = os.open('mountinfo', os.O_RDONLY | os.O_CLOEXEC, dir_fd=pid_fd)
    cwd_fd = os.open('cwd', O_PATH | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=pid_fd) if relative else None
    os.fchdir(root_fd)
    os.chroot('.')
    close_quietly(root_fd)
    close_quietly(pid_fd)
    drop_privileges(uid, gid, groups)
    # From here on, with the process's rights: nothing touched the agent's paths before.
    if relative:
        os.fchdir(cwd_fd)
        close_quietly(cwd_fd)
        require_reachable_cwd()
    if action == 'open':
        return child_open(path, tables, roots, private_pin)
    if action == 'dirmode':
        table = parse_mountinfo(read_whole(tables['target'], MAX_PROC_FILE))
        bind = mount_bind_identity(spec['mountId'], table, tables['fdinfo'], required=private_pin is not None)
        mode = dir_world_writable(path, spec['dev'], spec['ino']) if path is not None else None
        return {'ok': True, 'dirWorldWritable': mode,
                'bindIdentity': bind, 'privateRootProof': private_root_proof(private_pin, spec['mountId'], table, bind, tables)}, None
    try:
        link_fd = openat2(path, O_PATH | os.O_NOFOLLOW)
    except OSError as error:
        if error.errno in (errno.ENOENT, errno.ENOTDIR, errno.ENAMETOOLONG, errno.ELOOP):
            return {'ok': True, 'exists': False}, None
        raise
    entry = os.fstat(link_fd)
    return {'ok': True, 'exists': True, 'dev': entry.st_dev, 'ino': entry.st_ino}, None


def child_main(sock, pid_fd, root_fd, spec):
    try:
        signal.setitimer(signal.ITIMER_REAL, CHILD_SECONDS - 1)
        keep = (sock.fileno(), pid_fd, root_fd)
        for name in os.listdir('/proc/self/fd'):
            if int(name) not in keep:
                close_quietly(int(name))
        del sys.path[:], sys.meta_path[:], sys.path_hooks[:]
        sys.path_importer_cache.clear()
        fd = None
        try:
            result, fd = child_work(pid_fd, root_fd, spec)
        except Refusal as error:
            result = error.payload()
        except OSError as error:
            result = refusal(error).payload()
        except BaseException:
            result = Refusal('reader-unavailable', 'child-failure').payload()
        data = json.dumps(result, separators=(',', ':')).encode('utf-8')
        ancillary = [] if fd is None else [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [fd]))]
        sock.sendmsg([data], ancillary)
    finally:
        os._exit(0)


# Children: scheduling and per-owner accounting -------------------------------------------

def stuck_children(owner, now=None):
    """Children of the owner still unreaped KILL_GRACE_SECONDS after their SIGKILL."""
    now = time.monotonic() if now is None else now
    return sum(1 for entry in CHILDREN.values()
               if entry[0] == owner and entry[1] is not None and now - entry[1] >= KILL_GRACE_SECONDS)


def dying_children(owner=None, now=None):
    """Children sent SIGKILL and neither reaped nor stuck yet: they keep their owner's slot."""
    now = time.monotonic() if now is None else now
    return sum(1 for entry in CHILDREN.values()
               if (owner is None or entry[0] == owner) and entry[1] is not None and now - entry[1] < KILL_GRACE_SECONDS)


def running_children(owner, now=None):
    return sum(1 for job in RUNNING.values() if job.owner == owner) + dying_children(owner, now)


def stalled(owner, now=None):
    stuck = stuck_children(owner, now)
    return stuck >= MAX_STUCK_PER_OWNER or (stuck > 0 and len(CHILDREN) >= MAX_UNREAPED)


def require_not_stalled(owner):
    if stalled(owner):
        raise Refusal('agent-stalled', 'owner-stalled')


def schedule(job, now=None):
    """'refuse' a job whose owner is stalled; 'wait' while its owner's slot is held (a running
    child, or one killed and not yet reaped or stuck) or every running slot is taken; else
    'launch'. Stuck children hold no slot, so an owner without stuck children waits only for
    running or dying children: at most one per owner, each for at most CHILD_SECONDS plus
    KILL_GRACE_SECONDS."""
    if stalled(job.owner, now):
        return 'refuse'
    if running_children(job.owner, now) >= MAX_RUNNING_PER_OWNER \
            or len(RUNNING) + dying_children(None, now) >= MAX_RUNNING:
        return 'wait'
    return 'launch'


def child_ended_by_alarm(status):
    return os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGALRM


class Worker:
    __slots__ = ('pid', 'sock', 'key', 'owner', 'last_used', 'retired', 'in_flight', 'killed')

    def __init__(self, pid, sock, key):
        self.pid = pid
        self.sock = sock
        self.key = key
        self.owner = key[0]
        self.last_used = time.monotonic()
        self.retired = False
        self.in_flight = False
        self.killed = False

    def close_sock(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None


def in_flight_workers():
    return [job.worker for job in RUNNING.values() if getattr(job, 'worker', None) is not None]


def kill_worker(worker, stat_key=None, now=None):
    if worker is None or worker.killed:
        return
    worker.killed = True
    if POOLED_WORKERS.get(worker.key) is worker:
        POOLED_WORKERS.pop(worker.key, None)
    if worker.sock is not None:
        RUNNING.pop(worker.sock.fileno(), None)
        worker.close_sock()
    if stat_key:
        WORKER_STATS[stat_key] += 1
    if worker.pid:
        kill_at = time.monotonic() if now is None else now
        CHILDREN[worker.pid] = [worker.owner, kill_at, worker]
        try:
            os.kill(worker.pid, signal.SIGKILL)
        except OSError:
            pass


def kill_all_workers():
    for worker in list(POOLED_WORKERS.values()):
        kill_worker(worker)
    POOLED_WORKERS.clear()


def spawn_worker(key, uid, gid, groups, root_fd):
    parent = child = None
    parent_pid = os.getpid()
    try:
        parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        pid = os.fork()
    except OSError as error:
        for end in (parent, child):
            if end is not None:
                end.close()
        raise Refusal('reader-unavailable', 'launch:' + errno.errorcode.get(error.errno, '?'))
    if pid == 0:
        parent.close()
        worker_main(child, root_fd, uid, gid, groups, parent_pid)
    child.close()
    parent.setblocking(False)
    child_start = record_child_start(pid)
    if child_start is not None:
        OWN_CHILDREN[pid] = child_start
    WORKER_STATS['workerSpawns'] += 1
    return Worker(pid, parent, key)


def acquire_worker(key, uid, gid, groups, root_fd):
    existing = POOLED_WORKERS.pop(key, None)
    if existing is not None:
        if existing.retired:
            kill_worker(existing, 'workerRetirements')
        else:
            dead = False
            if existing.sock is not None:
                try:
                    readable, _, _ = select.select([existing.sock.fileno()], [], [], 0)
                    dead = bool(readable)
                except OSError:
                    dead = True
            if dead:
                kill_worker(existing, 'workerDeaths')
            else:
                existing.in_flight = True
                WORKER_STATS['workerReuses'] += 1
                return existing, True
    owner = key[0]
    while True:
        idle_owner = [w for w in POOLED_WORKERS.values() if w.owner == owner]
        busy_owner = sum(1 for w in in_flight_workers() if w.owner == owner)
        if len(idle_owner) + busy_owner < MAX_WORKERS_PER_OWNER or not idle_owner:
            break
        kill_worker(idle_owner[0], 'workerEvictions')
    while len(POOLED_WORKERS) + len(in_flight_workers()) >= MAX_WORKERS and POOLED_WORKERS:
        _, victim = POOLED_WORKERS.popitem(last=False)
        kill_worker(victim, 'workerEvictions')
    worker = spawn_worker(key, uid, gid, groups, root_fd)
    worker.in_flight = True
    return worker, False


def return_worker(worker):
    worker.in_flight = False
    worker.last_used = time.monotonic()
    if worker.retired or worker.killed:
        kill_worker(worker, 'workerRetirements' if not worker.killed else None)
        return
    if worker.key in POOLED_WORKERS:
        kill_worker(POOLED_WORKERS.pop(worker.key), 'workerEvictions')
    idle_owner = [w for w in POOLED_WORKERS.values() if w.owner == worker.owner]
    while len(idle_owner) >= MAX_WORKERS_PER_OWNER:
        kill_worker(idle_owner.pop(0), 'workerEvictions')
    while len(POOLED_WORKERS) >= MAX_WORKERS and POOLED_WORKERS:
        _, victim = POOLED_WORKERS.popitem(last=False)
        kill_worker(victim, 'workerEvictions')
    POOLED_WORKERS[worker.key] = worker


def retire_owner(owner):
    retired = 0
    for key, worker in list(POOLED_WORKERS.items()):
        if worker.owner == owner:
            POOLED_WORKERS.pop(key, None)
            kill_worker(worker, 'workerRetirements')
            retired += 1
    for worker in in_flight_workers():
        if worker.owner == owner and not worker.retired:
            worker.retired = True
            retired += 1
    return retired


def sweep_workers(now=None):
    now = time.monotonic() if now is None else now
    for key, worker in list(POOLED_WORKERS.items()):
        if now - worker.last_used >= WORKER_IDLE_SECONDS:
            POOLED_WORKERS.pop(key, None)
            kill_worker(worker, 'workerIdleKills', now)


def reap_children():
    for pid in list(CHILDREN):
        try:
            done, _ = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            done = pid
        if done:
            CHILDREN.pop(pid, None)
            OWN_CHILDREN.pop(pid, None)


def pool_request_inputs(pid_fd, root_fd, action, path):
    uid, gid, groups = process_ids(pid_fd)
    root_stat = os.fstat(root_fd)
    root_mount_id = mount_id_of(State.fdinfo_fd, root_fd)
    mnt_stat = os.stat('ns/mnt', dir_fd=pid_fd)
    target_fd = os.open('mountinfo', os.O_RDONLY | os.O_CLOEXEC, dir_fd=pid_fd)
    try:
        relative = action == 'open' and path is not None and not path.startswith(b'/')
        cwd_fd = os.open('cwd', O_PATH | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=pid_fd) if relative else None
    except BaseException:
        close_quietly(target_fd)
        raise
    return uid, gid, groups, root_stat.st_dev, root_stat.st_ino, root_mount_id, (mnt_stat.st_dev, mnt_stat.st_ino), target_fd, cwd_fd


class ChildJob:
    action = None

    def __init__(self, rid, pid_fd, root_fd, identity, path, spec=None):
        self.rid, self.pid_fd, self.root_fd, self.identity, self.path = rid, pid_fd, root_fd, identity, path
        self.owner = identity[3]
        self.spec = {'action': self.action, 'path': path, 'start': identity[1], 'mark': identity[2]}
        self.spec.update(spec or {})
        self.sock, self.child, self.worker, self.deadline = None, 0, None, 0.0
        self.used_worker = False

    def can_pool(self):
        return False

    def launch(self):
        if self.can_pool():
            self.launch_pooled()
            return
        self.launch_fork()

    def launch_fork(self):
        if self.spec.get('privateRoot') is not None:
            WORKER_STATS['forkPrivateRoot'] += 1
        elif self.spec.get('trustedBoxScript'):
            WORKER_STATS['forkTrustedBoxScript'] += 1
        elif self.action == 'lstat':
            WORKER_STATS['forkConfirmDeleted'] += 1
        else:
            WORKER_STATS['forkFallback'] += 1
        parent = child = None
        try:
            parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            pid = os.fork()
        except OSError as error:
            for end in (parent, child):
                if end is not None:
                    end.close()
            self.expire(Refusal('reader-unavailable', 'launch:' + errno.errorcode.get(error.errno, '?')))
            return
        if pid == 0:
            parent.close()
            child_main(child, self.pid_fd, self.root_fd, self.spec)
        child.close()
        parent.setblocking(False)
        child_start = record_child_start(pid)
        if child_start is not None:
            OWN_CHILDREN[pid] = child_start
        self.sock, self.child = parent, pid
        self.deadline = time.monotonic() + CHILD_SECONDS
        CHILDREN[pid] = [self.owner, None, self]
        RUNNING[parent.fileno()] = self

    def launch_pooled(self):
        target_fd = cwd_fd = None
        try:
            uid, gid, groups, root_dev, root_ino, root_mount_id, mnt_ns_id, target_fd, cwd_fd = pool_request_inputs(
                self.pid_fd, self.root_fd, self.action, self.path)
            require_identity(self.pid_fd, self.identity[1], self.identity[2])
            key = (self.owner, root_dev, root_ino, root_mount_id, mnt_ns_id, uid, gid, tuple(groups))
            req = {'action': self.action, 'isB64': True,
                   'path': base64.b64encode(self.path).decode('ascii') if self.path is not None else None}
            if self.action == 'dirmode':
                req['dev'] = self.spec['dev']
                req['ino'] = self.spec['ino']
                req['mountId'] = self.spec['mountId']
            data = json.dumps(req, separators=(',', ':')).encode('utf-8')
            send_fds = [target_fd, cwd_fd] if cwd_fd is not None else [target_fd]
            ancillary = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', send_fds))]
            for attempt in range(2):
                worker, reused = acquire_worker(key, uid, gid, groups, self.root_fd)
                try:
                    worker.sock.sendmsg([data], ancillary)
                    break
                except OSError:
                    kill_worker(worker, 'workerDeaths')
                    if not reused or attempt == 1:
                        raise Refusal('reader-unavailable', 'worker-send')
            self.worker = worker
            self.used_worker = True
            self.sock = worker.sock
            self.deadline = time.monotonic() + CHILD_SECONDS
            RUNNING[worker.sock.fileno()] = self
        except (Refusal, OSError) as error:
            self.expire(error if isinstance(error, Refusal) else refusal(error, missing='exited'))
        finally:
            close_quietly(target_fd)
            close_quietly(cwd_fd)

    def stop_child(self):
        """Ends the wait for this child without ever waiting for it: the socket is closed, the
        child is killed (our own, still unreaped child) and keeps its owner's slot until it is
        reaped, or becomes stuck KILL_GRACE_SECONDS after this kill. A child that already exited
        is simply reaped on the next turn and never counts as stuck."""
        if self.worker is not None:
            if self.sock is not None:
                RUNNING.pop(self.sock.fileno(), None)
                self.sock = None
            kill_worker(self.worker)
            self.worker = None
            return
        if self.sock is not None:
            RUNNING.pop(self.sock.fileno(), None)
            self.sock.close()
            self.sock = None
        if self.child:
            entry = CHILDREN.get(self.child)
            if entry is not None and len(entry) > 2 and entry[2] is self:
                if entry[1] is None:
                    entry[1] = time.monotonic()
                try:
                    os.kill(self.child, signal.SIGKILL)
                except OSError:
                    pass
            self.child = 0

    def collect(self):
        try:
            data, ancillary, flags, _ = self.sock.recvmsg(65536, socket.CMSG_SPACE(8), MSG_CMSG_CLOEXEC)
        except OSError:
            data, ancillary, flags = b'', [], 0
        fds = []
        for level, kind, payload in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                received = array.array('i')
                received.frombytes(payload[:len(payload) - len(payload) % received.itemsize])
                fds.extend(received)
        RUNNING.pop(self.sock.fileno(), None)
        if self.worker is not None:
            self.sock = None
            worker, self.worker = self.worker, None
            pid = worker.pid
            try:
                if not data:
                    kill_worker(worker, 'workerDeaths')
                    try:
                        done, status = os.waitpid(pid, os.WNOHANG)
                    except ChildProcessError:
                        done, status = 0, 0
                    if done:
                        CHILDREN.pop(pid, None)
                        OWN_CHILDREN.pop(pid, None)
                    alarmed = bool(done) and child_ended_by_alarm(status)
                    raise Refusal('timeout' if alarmed else 'reader-unavailable', 'child-ended')
                if flags & socket.MSG_CTRUNC or len(fds) > 1:
                    kill_worker(worker, 'workerDeaths')
                    raise Refusal('reader-unavailable', 'bad-child-message')
                try:
                    result = json.loads(data)
                except ValueError:
                    kill_worker(worker, 'workerDeaths')
                    raise Refusal('reader-unavailable', 'bad-child-message')
                if not isinstance(result, dict):
                    kill_worker(worker, 'workerDeaths')
                    raise Refusal('reader-unavailable', 'bad-child-message')
                expected_fds = 1 if (self.action == 'open' and result.get('ok') is True) else 0
                if len(fds) != expected_fds:
                    kill_worker(worker, 'workerDeaths')
                    raise Refusal('reader-unavailable', 'bad-child-message')
                return_worker(worker)
                if result.get('ok') is not True:
                    raise Refusal(result.get('code'), result.get('reason'))
            except BaseException:
                for fd in fds:
                    close_quietly(fd)
                raise
            return result, (fds[0] if fds else None)
        self.sock.close()
        self.sock = None
        pid, self.child = self.child, 0  # it exits by itself; reap_children collects it without waiting
        try:
            if not data:
                # Ended without an answer: if it is already reaped, tell its own alarm apart.
                try:
                    done, status = os.waitpid(pid, os.WNOHANG)
                except ChildProcessError:
                    done, status = 0, 0
                if done:
                    CHILDREN.pop(pid, None)
                    OWN_CHILDREN.pop(pid, None)
                alarmed = bool(done) and child_ended_by_alarm(status)
                raise Refusal('timeout' if alarmed else 'reader-unavailable', 'child-ended')
            if flags & socket.MSG_CTRUNC or len(fds) > 1:
                raise Refusal('reader-unavailable', 'bad-child-message')
            try:
                result = json.loads(data)
            except ValueError:
                raise Refusal('reader-unavailable', 'bad-child-message')
            if not isinstance(result, dict):
                raise Refusal('reader-unavailable', 'bad-child-message')
            if result.get('ok') is not True:
                raise Refusal(result.get('code'), result.get('reason'))
            if (self.action == 'open') != (len(fds) == 1):
                raise Refusal('reader-unavailable', 'bad-child-message')
        except BaseException:
            for fd in fds:
                close_quietly(fd)  # O_PATH descriptors: closing one never reaches a file system
            raise
        return result, (fds[0] if fds else None)

    def finish(self):
        PENDING.pop(self.rid, None)
        try:
            try:
                result, fd = self.collect()
            except Refusal as error:
                self.failed(error)
            else:
                self.complete(result, fd)
        finally:
            self.cleanup()

    def expire(self, error):
        PENDING.pop(self.rid, None)
        self.stop_child()
        try:
            self.failed(error)
        finally:
            self.cleanup()

    def cancel(self):
        if self in CHILD_QUEUE:
            CHILD_QUEUE.remove(self)
        self.stop_child()
        self.cleanup()

    def failed(self, error):
        refuse(self.rid, error)

    def cleanup(self):
        close_quietly(self.pid_fd)
        close_quietly(self.root_fd)
        self.pid_fd = self.root_fd = None


class DiskJob(ChildJob):
    action = 'disk'

    def complete(self, result, fd):
        answer(self.rid, results=result['results'])


def attach_private_root(mount, result, request):
    proof, bind = result.get('privateRootProof'), mount.get('bindIdentity')
    if not request or not isinstance(proof, dict) or not isinstance(bind, dict):
        return
    stamp = proof.get('ownTableHash')
    if not isinstance(stamp, str) or len(stamp) != 64 or any(c not in '0123456789abcdef' for c in stamp):
        return
    if mount.get('pointB64') != 'Lw==' or mount.get('rootB64') != 'Lw==':
        return
    if mount.get('fsTypeB64') not in ('b3ZlcmxheQ==', 'ZnVzZS5mdXNlLW92ZXJsYXlmcw=='):
        return
    if proof.get('mountId') != mount.get('id') or proof.get('deviceId') != mount.get('deviceId') \
            or proof.get('fsTypeB64') != mount.get('fsTypeB64') or proof.get('ownTableHash') != mount.get('ownTableHash') \
            or proof.get('dev') != bind.get('dev') or proof.get('ino') != bind.get('ino'):
        return
    mount['privateRoot'] = dict(request)


class ScriptJob(ChildJob):
    action = 'open'

    def __init__(self, rid, pid_fd, root_fd, identity, path, trusted_box_script=False, private_root=None):
        ChildJob.__init__(self, rid, pid_fd, root_fd, identity, path,
                          {'trustedBoxScript': trusted_box_script, 'privateRoot': private_root})
        self.reserved = True

    def can_pool(self):
        return self.spec.get('privateRoot') is None and not self.spec.get('trustedBoxScript')

    def complete(self, result, path_fd):
        fd = None
        try:
            mount = classify_here(path_fd, self.pid_fd)
            identity = result.get('bindIdentity')
            if isinstance(identity, dict) and identity.get('mountId') == mount.get('id') \
                    and all(isinstance(identity.get(key), str) and identity[key].isascii() and identity[key].isdigit()
                            for key in ('dev', 'ino')):
                mount['bindIdentity'] = {'dev': identity['dev'], 'ino': identity['ino']}
            else:
                mount['bindIdentity'] = None
            attach_private_root(mount, result, self.spec.get('privateRoot'))
            require_identity(self.pid_fd, self.identity[1], self.identity[2])
            with WATCHDOG:
                info = os.fstat(path_fd)
                if not stat.S_ISREG(info.st_mode):
                    raise Refusal('not-regular', 'file-type')
                fd = reopen_for_reading(path_fd, State.fd_dir_fd)
                again = os.fstat(fd)
            if (again.st_dev, again.st_ino) != (info.st_dev, info.st_ino):
                raise Refusal('identity-changed', 'file-replaced')
            os.set_blocking(fd, True)
        except (Refusal, OSError) as error:
            close_quietly(fd)
            refuse(self.rid, error if isinstance(error, Refusal) else refusal(error, 'reader-unavailable'))
            return
        finally:
            close_quietly(path_fd)
        dww = result.get('dirWorldWritable')
        self.reserved = False
        publish(self.rid, fd, self.identity, info, mount, dww if isinstance(dww, bool) else None)

    def cleanup(self):
        ChildJob.cleanup(self)
        if self.reserved:
            self.reserved = False
            State.reserved -= 1


class ExecutableJob(ChildJob):
    action = 'dirmode'

    def __init__(self, rid, pid_fd, root_fd, identity, link, fd, info, mount, private_root=None, reuse_held=False):
        ChildJob.__init__(self, rid, pid_fd, root_fd, identity, link,
                          {'dev': info.st_dev, 'ino': info.st_ino, 'mountId': mount['id'], 'privateRoot': private_root})
        self.fd, self.info, self.mount = fd, info, mount
        self.reuse_held = bool(reuse_held) and private_root is None and (link is None or not link.endswith(b' (deleted)'))

    def can_pool(self):
        return self.spec.get('privateRoot') is None

    def complete(self, result, fd):
        if self.used_worker:
            try:
                require_identity(self.pid_fd, self.identity[1], self.identity[2])
            except (Refusal, OSError) as error:
                self.failed(error if isinstance(error, Refusal) else refusal(error, missing='exited'))
                return
        dww = result.get('dirWorldWritable')
        identity = result.get('bindIdentity')
        if isinstance(identity, dict) and identity.get('mountId') == self.mount['id'] \
                and all(isinstance(identity.get(key), str) and identity[key].isascii() and identity[key].isdigit()
                        for key in ('dev', 'ino')):
            self.mount['bindIdentity'] = {'dev': identity['dev'], 'ino': identity['ino']}
        if self.spec.get('privateRoot'):
            try:
                current = classify_here(self.fd, self.pid_fd)
                if current.get('ownTableHash') != self.mount.get('ownTableHash'):
                    self.failed(Refusal('reader-unavailable', 'mount-table-changed'))
                    return
                if all(current.get(key) == self.mount.get(key) for key in ('id', 'deviceId', 'rootB64', 'pointB64', 'fsTypeB64', 'ownTableHash')):
                    attach_private_root(self.mount, result, self.spec['privateRoot'])
            except Refusal as error:
                if retryable_witness_refusal(error):
                    self.failed(error)
                    return
            except OSError as error:
                if error.errno in (errno.EINTR, errno.EAGAIN, errno.EIO, errno.ETIMEDOUT):
                    self.failed(refusal(error, missing='reader-unavailable'))
                    return
        self.publish(dww if isinstance(dww, bool) else None)

    def failed(self, error):
        if self.spec.get('privateRoot'):
            # A requested root witness is required for this open; preserve the reason so the sampler can retry.
            refuse(self.rid, error)
        else:
            # Without a witness request, only the optional directory mode is unknown.
            self.publish(None)

    def publish(self, dww):
        fd, self.fd = self.fd, None
        if self.reuse_held:
            existing = find_reusable_handle(self.identity[3], self.info)
            if existing is not None:
                close_quietly(fd)
                State.reserved -= 1
                answer(self.rid, **opened(existing, self.info, self.mount, dww), reusedHandle=True)
                return
            publish(self.rid, fd, self.identity, self.info, self.mount, dww, reusable=True)
            return
        publish(self.rid, fd, self.identity, self.info, self.mount, dww)

    def cleanup(self):
        ChildJob.cleanup(self)
        if self.fd is not None:
            close_quietly(self.fd)
            self.fd = None
            State.reserved -= 1


class ConfirmJob(ChildJob):
    action = 'lstat'

    def __init__(self, rid, pid_fd, root_fd, handle, link):
        ChildJob.__init__(self, rid, pid_fd, root_fd, (handle.pid, handle.start, handle.mark, handle.owner), link)
        self.handle = handle

    def complete(self, result, fd):
        same = result.get('exists') is True \
            and (result.get('dev'), result.get('ino')) == (self.handle.dev, self.handle.ino)
        answer(self.rid, deleted=not same)


# Operations ------------------------------------------------------------------------------

def need_int(request, key, low, high):
    value = request.get(key)
    if type(value) is not int or not low <= value <= high:
        raise Refusal('invalid-request', key)
    return value


def need_digits(request, key):
    value = request.get(key)
    if not isinstance(value, str) or not 0 < len(value) <= 20 or not value.isdigit() \
            or (len(value) > 1 and value[0] == '0') or not value.isascii():
        raise Refusal('invalid-request', key)
    return value


def need_bytes(request, key, limit):
    value = request.get(key)
    if not isinstance(value, str) or len(value) > (limit + 2) // 3 * 4:
        raise Refusal('invalid-request', key)
    try:
        return base64.b64decode(value.encode('ascii'), validate=True)
    except (ValueError, UnicodeEncodeError):
        raise Refusal('invalid-request', key)


def need_owner(request):
    value = request.get('owner')
    if not isinstance(value, str) or not value or len(value.encode('utf-8', 'surrogatepass')) > MAX_OWNER:
        raise Refusal('invalid-request', 'owner')
    return value


def need_path(request, key, code):
    data = need_bytes(request, key, 2 * MAX_PATH)
    if not data or len(data) > MAX_PATH or b'\0' in data:
        raise Refusal(code, 'invalid-path')
    return data


def need_handle(request):
    hid = need_int(request, 'handle', 1, 2 ** 53)
    handle = HANDLES.get(hid)
    if handle is None:
        raise Refusal('invalid-request', 'unknown-handle')
    return hid, handle


def require_platform():
    if not LINUX or State.proc_fd is None or State.fd_dir_fd is None:
        raise Refusal('reader-unavailable', 'unsupported-platform')
    if os.getuid() != 0:
        raise Refusal('reader-unavailable', 'not-in-user-namespace')


def enqueue(job):
    PENDING[job.rid] = job
    CHILD_QUEUE.append(job)


def open_executable(rid, pid, start, mark, owner, private_root=None, reuse_held=False):
    reserve_handle()
    pid_fd = root_fd = path_fd = fd = None
    try:
        pid_fd = open_process(pid)
        own = resolve_own_child(pid_fd, pid, start, mark, private_root)
        if own is not None:
            close_quietly(pid_fd)
            pid_fd, pid, start, mark = own
        else:
            require_identity(pid_fd, start, mark)
        root_fd = trusted_root(pid_fd)
        identity = (pid, start, mark, owner)
        try:
            link = os.readlink(b'exe', dir_fd=pid_fd)
        except OSError as error:
            if error.errno != errno.ENAMETOOLONG:
                raise refusal(error, missing='exited')
            link = None  # a path longer than the kernel will print: the directory stays unknown
        try:
            path_fd = os.open('exe', O_PATH | os.O_CLOEXEC, dir_fd=pid_fd)
        except OSError as error:
            raise refusal(error, missing='exited')
        mount = classify_here(path_fd, pid_fd)
        require_identity(pid_fd, start, mark)
        with WATCHDOG:
            info = os.fstat(path_fd)
            if not stat.S_ISREG(info.st_mode):
                raise Refusal('not-regular', 'file-type')
            fd = reopen_for_reading(path_fd, State.fd_dir_fd)
            again = os.fstat(fd)
        if (again.st_dev, again.st_ino) != (info.st_dev, info.st_ino):
            raise Refusal('identity-changed', 'executable-replaced')
        os.set_blocking(fd, True)
    except BaseException:
        for descriptor in (pid_fd, root_fd, path_fd, fd):
            close_quietly(descriptor)
        State.reserved -= 1
        raise
    close_quietly(path_fd)
    job = ExecutableJob(rid, pid_fd, root_fd, identity, link, fd, info, mount, private_root, reuse_held=reuse_held)
    if stalled(owner) or (link is None and private_root is None):
        try:
            if private_root is not None:
                job.failed(Refusal('agent-stalled', 'owner-stalled'))
            else:
                job.publish(None)
        finally:
            job.cleanup()
        return
    enqueue(job)


def open_script(rid, pid, start, mark, path, owner, trusted_box_script=False, private_root=None):
    require_not_stalled(owner)
    reserve_handle()
    pid_fd = root_fd = None
    try:
        pid_fd = open_process(pid)
        own = resolve_own_child(pid_fd, pid, start, mark, private_root)
        if own is not None:
            close_quietly(pid_fd)
            pid_fd, pid, start, mark = own
        else:
            require_identity(pid_fd, start, mark)
        root_fd = trusted_root(pid_fd)
    except BaseException:
        close_quietly(pid_fd)
        close_quietly(root_fd)
        State.reserved -= 1
        raise
    enqueue(ScriptJob(rid, pid_fd, root_fd, (pid, start, mark, owner), path, trusted_box_script, private_root))


def confirm_deleted(rid, handle, link):
    require_not_stalled(handle.owner)
    pid_fd = open_process(handle.pid)
    root_fd = None
    try:
        require_identity(pid_fd, handle.start, handle.mark)
        root_fd = trusted_root(pid_fd)
    except BaseException:
        close_quietly(pid_fd)
        close_quietly(root_fd)
        raise
    enqueue(ConfirmJob(rid, pid_fd, root_fd, handle, link))


def fingerprint_job(rid, fd, max_bytes):
    digest, offset = hashlib.sha256(), 0
    while True:
        with WATCHDOG:
            chunk = os.pread(fd, min(HASH_STEP, max_bytes + 1 - offset), offset)
        if not chunk:
            break
        offset += len(chunk)
        if offset > max_bytes:
            raise Refusal('too-large', 'limit')
        digest.update(chunk)
        yield
    answer(rid, sha256=digest.hexdigest(), bytes=offset)


def echo_job(rid, data, size):
    """Self-test: the data back as D frames, one per scheduler turn, so two echoes interleave."""
    prefix = struct.pack('>I', rid)
    for offset in range(0, len(data), size):
        frame(FRAME_D, prefix + data[offset:offset + size])
        yield
    send_end(rid)


def read_chunk(rid, handle, offset, length, max_bytes):
    if offset > max_bytes:
        raise Refusal('too-large', 'limit')
    try:
        with WATCHDOG:
            chunk = os.pread(handle.fd, min(length, max_bytes + 1 - offset), offset)
    except OSError as error:
        raise refusal(error, missing='reader-unavailable')
    if offset + len(chunk) > max_bytes:
        raise Refusal('too-large', 'limit')
    send_data(rid, chunk)
    send_end(rid)


class GeneratorJob:
    def __init__(self, rid, generator, fd=None):
        self.rid, self.generator, self.fd = rid, generator, fd

    def close(self):
        GENERATORS.pop(self.rid, None)
        self.generator.close()
        close_quietly(self.fd)
        self.fd = None

    cancel = close


def start_generator(rid, generator, fd=None):
    job = GeneratorJob(rid, generator, fd)
    PENDING[rid] = job
    GENERATORS[rid] = job


def dispatch(request, rid):
    op = request.get('op')
    keys = REQUEST_KEYS.get(op)
    actual_keys = set(request)
    if op == 'openScript' and 'trustedBoxScript' not in actual_keys:
        actual_keys.add('trustedBoxScript')
    if op in ('openExecutable', 'openScript') and 'privateRoot' not in actual_keys:
        actual_keys.add('privateRoot')
    if op == 'openExecutable' and 'reuseHeld' not in actual_keys:
        actual_keys.add('reuseHeld')
    if keys is None or actual_keys != keys:
        raise Refusal('invalid-request', 'shape')
    if op == 'ping':
        return answer(rid)
    if op == 'cancel':
        job = PENDING.pop(need_int(request, 'target', 1, 0xFFFFFFFF), None)
        if job is not None:
            job.cancel()
        return answer(rid)
    if op == 'retireOwner':
        return answer(rid, retired=retire_owner(need_owner(request)))
    if op == 'stats':
        return answer(rid, **WORKER_STATS, pooledWorkers=len(POOLED_WORKERS), runningJobs=len(RUNNING), unreapedChildren=len(CHILDREN))
    if op == 'sampleDisk':
        if len(PENDING) >= MAX_PENDING:
            raise Refusal('reader-unavailable', 'busy')
        owner = need_owner(request)
        processes = request.get('processes')
        if not isinstance(processes, list) or not 1 <= len(processes) <= 16 \
                or type(request.get('io')) is not bool or type(request.get('openFiles')) is not bool \
                or not (request['io'] or request['openFiles']):
            raise Refusal('invalid-request', 'disk-shape')
        checked = []
        for item in processes:
            if not isinstance(item, dict) or set(item) != {'pid', 'start', 'mark'}:
                raise Refusal('invalid-request', 'disk-identity')
            checked.append({'pid': need_int(item, 'pid', 1, MAX_PID),
                            'start': need_digits(item, 'start'), 'mark': need_digits(item, 'mark')})
        require_platform()
        require_not_stalled(owner)
        proc_fd = os.dup(State.proc_fd)
        job = DiskJob(rid, proc_fd, None, (0, '0', '0', owner), None,
                      {'processes': checked, 'io': request['io'], 'openFiles': request['openFiles']})
        return enqueue(job)
    if len(PENDING) >= MAX_PENDING:
        raise Refusal('reader-unavailable', 'busy')
    if op == 'echo':
        data = need_bytes(request, 'data', MAX_ECHO)
        return start_generator(rid, echo_job(rid, data, need_int(request, 'frame', 1, FRAME_DATA)))
    if op == 'resolveMountSources':
        paths = request_paths(request, 'paths', 8)
        require_platform()
        own_text = read_small(State.proc_fd, 'self/mountinfo', MAX_PROC_FILE)
        return answer(rid, ownTableHash=mount_projection_with_hash(own_text)[2], entries=resolve_mount_sources(paths, own_text))
    if op == 'describeProcessMounts':
        pid = need_int(request, 'pid', 1, MAX_PID)
        start = need_digits(request, 'start')
        targets = request_paths(request, 'targets', 4)
        require_platform()
        pid_fd = open_process(pid)
        root_fd = None
        try:
            before = identity_of(read_small(pid_fd, 'stat'))
            if before[0] != start:
                raise Refusal('identity-changed', 'start')
            root_fd = open_root(pid_fd)
            table = parse_mountinfo(read_small(pid_fd, 'mountinfo', MAX_PROC_FILE))
            root = mount_tuple(table.get(mount_id_of(State.fdinfo_fd, root_fd)))
            entries = []
            for target in targets:
                selected = select_visible_mount(table, target)
                entries.append(selected[1] if selected else None)
            own_text = read_small(State.proc_fd, 'self/mountinfo', MAX_PROC_FILE)
            if identity_of(read_small(pid_fd, 'stat')) != before:
                raise Refusal('identity-changed', 'start-or-mark')
            return answer(rid, identity={'pid': pid, 'start': start}, root=root, entries=entries,
                          ownTableHash=mount_projection_with_hash(own_text)[2])
        finally:
            close_quietly(root_fd)
            close_quietly(pid_fd)
    if op in ('openExecutable', 'openScript'):
        pid = need_int(request, 'pid', 1, MAX_PID)
        start, mark = need_digits(request, 'start'), need_digits(request, 'mark')
        owner = need_owner(request)
        path = need_path(request, 'path', 'not-regular') if op == 'openScript' else None
        private_root = request.get('privateRoot')
        if private_root is not None and (not isinstance(private_root, dict) or set(private_root) != {'containerId', 'layerId'}
                or any(not isinstance(private_root[key], str) or len(private_root[key]) != 64
                       or any(c not in '0123456789abcdef' for c in private_root[key]) for key in ('containerId', 'layerId'))):
            raise Refusal('invalid-request', 'privateRoot')
        require_platform()
        if path is None:
            reuse_held = request.get('reuseHeld', False)
            if type(reuse_held) is not bool:
                raise Refusal('invalid-request', 'reuseHeld')
            return open_executable(rid, pid, start, mark, owner, private_root, reuse_held=reuse_held)
        if type(request.get('trustedBoxScript', False)) is not bool:
            raise Refusal('invalid-request', 'trustedBoxScript')
        return open_script(rid, pid, start, mark, path, owner, request.get('trustedBoxScript', False), private_root)
    if op == 'confirmDeleted':
        link = need_path(request, 'linkText', 'invalid-request')
        require_platform()
        return confirm_deleted(rid, need_handle(request)[1], link)
    if op == 'release':
        require_platform()
        hid, _ = need_handle(request)
        unregister_handle(hid)
        return answer(rid)
    if op == 'releaseMany':
        require_platform()
        raw_handles = request.get('handles')
        if not isinstance(raw_handles, list) or len(raw_handles) > MAX_HANDLES:
            raise Refusal('invalid-request', 'handles')
        for hid in raw_handles:
            if type(hid) is not int or not 1 <= hid <= 2 ** 53:
                raise Refusal('invalid-request', 'handles')
        for hid in raw_handles:
            unregister_handle(hid)
        return answer(rid)
    max_bytes = need_int(request, 'maxBytes', 0, MAX_BYTES)
    if op == 'fingerprint':
        require_platform()
        # A private duplicate: a release during the hash cannot close or recycle this descriptor.
        fd = os.dup(need_handle(request)[1].fd)
        return start_generator(rid, fingerprint_job(rid, fd, max_bytes), fd)
    offset, length = need_int(request, 'offset', 0, MAX_BYTES), need_int(request, 'length', 1, MAX_READ)
    require_platform()
    return read_chunk(rid, need_handle(request)[1], offset, length, max_bytes)


def handle_line(line):
    try:
        request = json.loads(line)
    except ValueError:
        raise ProtocolError('malformed request')
    rid = request.get('id') if isinstance(request, dict) else None
    if type(rid) is not int or not 1 <= rid <= 0xFFFFFFFF or rid in PENDING:
        raise ProtocolError('invalid request id')
    try:
        dispatch(request, rid)
    except Refusal as error:
        refuse(rid, error)
    except OSError as error:
        refuse(rid, refusal(error, missing='reader-unavailable'))


# Main loop ---------------------------------------------------------------------------------

def step_generators():
    for rid in list(GENERATORS):
        job = GENERATORS.get(rid)
        if job is None:
            continue
        try:
            next(job.generator)
            continue
        except StopIteration:
            pass
        except Refusal as error:
            refuse(rid, error)
        except OSError as error:
            refuse(rid, refusal(error, missing='reader-unavailable'))
        PENDING.pop(rid, None)
        job.close()


def finish_answered():
    """Delivers every answer already waiting in a child's socket."""
    if RUNNING:
        readable, _, _ = select.select(list(RUNNING), [], [], 0)
        for fd in readable:
            if fd in RUNNING:
                RUNNING[fd].finish()


def service_children():
    # An answer that has arrived is delivered before any deadline is applied, so a slow turn
    # of this loop never turns it into a timeout.
    finish_answered()
    reap_children()
    now = time.monotonic()
    sweep_workers(now)
    for job in list(RUNNING.values()):
        if now >= job.deadline:
            job.expire(Refusal('timeout', 'child-deadline'))
    for job in list(CHILD_QUEUE):
        decision = schedule(job, now)
        if decision == 'refuse':
            CHILD_QUEUE.remove(job)
            job.expire(Refusal('agent-stalled', 'owner-stalled'))
        elif decision == 'launch':
            CHILD_QUEUE.remove(job)
            job.launch()


def loop_timeout(now=None):
    if GENERATORS:
        return 0
    if RUNNING or CHILD_QUEUE or dying_children():
        return 0.05
    if POOLED_WORKERS:
        now = time.monotonic() if now is None else now
        earliest = min(w.last_used + WORKER_IDLE_SECONDS for w in POOLED_WORKERS.values())
        return min(1.0, max(0.05, earliest - now))
    return 1.0 if CHILDREN else None


def own_identity():
    start = None
    if LINUX and State.proc_fd is not None:
        try:
            start = identity_of(read_small(State.proc_fd, 'self/stat'))[0]
        except (OSError, ValueError, IndexError):
            start = None
    return {'pid': os.getpid(), 'start': start, 'pgid': os.getpgrp(), 'sid': os.getsid(0)}


def setup():
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    if not LINUX:
        return
    try:
        State.proc_fd = os.open('/proc', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        State.fdinfo_fd = os.open('self/fdinfo', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=State.proc_fd)
        State.fd_dir_fd = os.open('self/fd', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=State.proc_fd)
    except OSError:
        State.proc_fd = None
        return
    for name in ('overflowuid', 'overflowgid'):
        try:
            with open('/proc/sys/kernel/' + name, 'rb') as stream:
                setattr(State, 'overflow_' + name[8:], int(stream.read().strip()))
        except (OSError, ValueError):
            pass


def main():
    setup()
    ready = {'id': 0, 'ok': True, 'ready': True, 'protocol': PROTOCOL, 'platform': 'linux' if LINUX else 'other'}
    ready.update(own_identity())
    send_json(ready)
    buffered = b''
    while True:
        service_children()
        idle_fds = [w.sock.fileno() for w in POOLED_WORKERS.values() if w.sock is not None]
        readable, _, _ = select.select([0] + list(RUNNING) + idle_fds, [], [], loop_timeout())
        if readable:
            rset = set(readable)
            for w in list(POOLED_WORKERS.values()):
                if w.sock is not None and w.sock.fileno() in rset:
                    POOLED_WORKERS.pop(w.key, None)
                    kill_worker(w, 'workerDeaths')
        for fd in readable:
            if fd != 0 and fd in RUNNING:
                RUNNING[fd].finish()
        if 0 in readable:
            chunk = os.read(0, 65536)
            if not chunk:
                return 0
            buffered += chunk
            while b'\n' in buffered:
                line, buffered = buffered.split(b'\n', 1)
                if len(line) > MAX_LINE:
                    raise ProtocolError('request too long')
                handle_line(line)
            if len(buffered) > MAX_LINE:
                raise ProtocolError('request too long')
        step_generators()


def shutdown():
    # Only our own forked children are signalled; none is waited for, so a child stuck in
    # the kernel cannot hold up the exit (it is reaped by whoever inherits it).
    for job in list(RUNNING.values()):
        job.stop_child()
    kill_all_workers()


if __name__ == '__main__':
    status = 1
    try:
        status = main()
    except ProtocolError:
        status = 2
    except BrokenPipeError:
        status = 0
    finally:
        shutdown()
    sys.exit(status)
