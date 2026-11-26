"""Fixed protocol for controller-owned, journaled live-tree operations (R-19, writer by-name protocol).

writer.mjs opens the operation store and the workspace before this process starts and passes them as fds 3 and 4.
The request on stdin carries only repository-relative byte paths and typed contents; it cannot select a descriptor,
an executable or a syscall. Every live effect is journaled (intent before, outcome after) in the protected operation
directory, and the relocation evidence collected by the monitor is sticky for the whole operation.

By-name rule: the writer never unlinks or rmdirs any name except a fresh private name it renamed into (or mkdir-ed)
itself earlier in the same run, after verifying the entry on a newly opened O_PATH descriptor by identity and, for an
entry that ever had user-visible content, by content. The parent-directory inotify log must then show exactly one
arrival at that name, its own, and no more departures than its own. After unlinking a file the writer re-reads the
inode through the descriptor it opened before the unlink and rescues any bytes that changed. Everything else moves by
renameat2(RENAME_NOREPLACE). A detected possible loss is journaled with an id and stays sticky until acknowledged.
"""
import base64
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import re
import stat
import struct
import sys
import time

LIBC = ctypes.CDLL(None, use_errno=True)
LIBC.syscall.restype = ctypes.c_long
LIBC.inotify_init1.argtypes = [ctypes.c_int]
LIBC.inotify_init1.restype = ctypes.c_int
LIBC.inotify_add_watch.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
LIBC.inotify_add_watch.restype = ctypes.c_int
LIBC.linkat.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
LIBC.linkat.restype = ctypes.c_int
LIBC.readlinkat.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_size_t]
LIBC.readlinkat.restype = ctypes.c_ssize_t
LIBC.fstatfs.argtypes = [ctypes.c_int, ctypes.c_void_p]
LIBC.fstatfs.restype = ctypes.c_int
HAVE_RENAMEAT2 = hasattr(LIBC, 'renameat2')
HAVE_STATX = hasattr(LIBC, 'statx')
if HAVE_STATX:
    LIBC.statx.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]
    LIBC.statx.restype = ctypes.c_int
if HAVE_RENAMEAT2:
    LIBC.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    LIBC.renameat2.restype = ctypes.c_int

IN_MOVED_FROM, IN_MOVED_TO, IN_CREATE, IN_DELETE = 0x40, 0x80, 0x100, 0x200
IN_DELETE_SELF, IN_MOVE_SELF, IN_UNMOUNT, IN_Q_OVERFLOW, IN_IGNORED = 0x400, 0x800, 0x2000, 0x4000, 0x8000
IN_MASK_ADD, IN_ISDIR = 0x20000000, 0x40000000
ARRIVALS, DEPARTURES = IN_CREATE | IN_MOVED_TO, IN_DELETE | IN_MOVED_FROM
NAMED = ((IN_CREATE, 'create'), (IN_DELETE, 'delete'), (IN_MOVED_FROM, 'moved_from'), (IN_MOVED_TO, 'moved_to'))
RENAME_NOREPLACE = 1
AT_FDCWD, AT_SYMLINK_FOLLOW = -100, 0x400
AT_SYMLINK_NOFOLLOW, AT_EMPTY_PATH = 0x100, 0x1000
STATX_INO, STATX_BTIME = 0x100, 0x800
SYS_OPENAT2 = 437
RESOLVE_FLAGS = 0x08 | 0x04 | 0x02  # RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS
O_PATH = getattr(os, 'O_PATH', 0o10000000)
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
STORE_FD, WORKSPACE_FD, BARRIER_FD = 3, 4, 5
BARRIER = '--step-barrier' in sys.argv[1:]
WALK = {'mode': None}
MAX_ENTRY = 128 * 1024 * 1024
KINDS = (b'tmp', b'bak', b'tra', b'ret', b'dir', b'rcv', b'rst')
# Same-inode precondition (amendments r2, section 3.1): ext4, xfs, btrfs and tmpfs are local; FUSE only as virtiofs.
LOCAL_FS = {0xef53: 'ext4', 0x58465342: 'xfs', 0x9123683e: 'btrfs', 0x01021994: 'tmpfs'}
FUSE_MAGIC = 0x65735546
FS_IOC_GETFLAGS, FS_CASEFOLD_FL = 0x80086601, 0x40000000
# The step and mode the current syscall belongs to; only used to label test barriers.
CONTEXT = {'step': 'prepare', 'index': None, 'mode': 'apply'}
FD_LABELS = {}


class Refusal(Exception):
    """Nothing live was changed."""

    def __init__(self, code, err=None):
        super().__init__(code)
        self.code = code
        self.err = err


class Failure(Exception):
    """A live effect may exist; the operation is recovery-required."""

    def __init__(self, code, err=None):
        super().__init__(code)
        self.code = code
        self.err = err


def b64(value):
    return base64.b64encode(value).decode('ascii')


def decode(value):
    try:
        return base64.b64decode(value, validate=True)
    except Exception as exc:
        raise Refusal('invalid_writer_request') from exc


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def path_parts(value):
    raw = decode(value) if isinstance(value, str) else b''
    parts = raw.split(b'/')
    if not raw or any(part in (b'', b'.', b'..') or b'\0' in part for part in parts):
        raise Refusal('invalid_writer_request')
    if any(part.startswith(b'.ploinky-') and part[9:12] in KINDS and part[12:13] == b'-' for part in parts):
        raise Refusal('reserved_name')
    return parts


def statx_id(dirfd, name):
    """(dev, ino, birth time in ns or None) of `name` in `dirfd`, or of `dirfd` itself; never follows a symlink."""
    if not HAVE_STATX:
        info = os.stat(name, dir_fd=dirfd, follow_symlinks=False) if name else os.fstat(dirfd)
        return info.st_dev, info.st_ino, None
    buffer = ctypes.create_string_buffer(256)
    flags = AT_SYMLINK_NOFOLLOW | (0 if name else AT_EMPTY_PATH)
    if LIBC.statx(dirfd, name, flags, STATX_INO | STATX_BTIME, buffer):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    mask, = struct.unpack_from('I', buffer, 0)
    ino, = struct.unpack_from('Q', buffer, 32)
    seconds, nanos = struct.unpack_from('qI', buffer, 80)
    major, minor = struct.unpack_from('II', buffer, 136)
    return os.makedev(major, minor), ino, (seconds * 1000000000 + nanos) if mask & STATX_BTIME else None


def identity(fd):
    return statx_id(fd, b'')


def stat_id(parent, name):
    try:
        return statx_id(parent, name)
    except FileNotFoundError:
        return None


def mount_id(fd):
    with open('/proc/self/fdinfo/%d' % fd, 'r', encoding='ascii') as handle:
        for line in handle:
            if line.startswith('mnt_id:'):
                return int(line.split(':', 1)[1].strip())
    raise Refusal('mount_identity_unavailable')


def anchor_of(fd):
    return os.fstat(fd).st_dev, mount_id(fd)


def write_all(fd, data):
    view = memoryview(data)
    while view:
        size = os.write(fd, view)
        if size <= 0:
            raise OSError(errno.EIO, 'short write')
        view = view[size:]


def sync_dir(fd):
    os.fsync(fd)


def same_identity(found, ident):
    """Compare (dev, ino, birth time) triples. Without a birth time no identity is ever proven equal."""
    if found is None or ident is None:
        return False
    found, ident = tuple(found), tuple(ident)
    return len(found) == 3 and found == ident and found[2] is not None


# ---------------------------------------------------------------------------------------------------- test barriers

def barrier(phase, step, index, **extra):
    """Test-only pause point. Active only when writer.mjs passes --step-barrier on argv."""
    if not BARRIER:
        return
    event = {'phase': phase, 'step': step, 'index': index, 'mode': CONTEXT['mode']}
    for key, value in extra.items():
        if value is not None:
            event[key] = b64(value) if isinstance(value, bytes) else value
    write_all(BARRIER_FD, (json.dumps(event) + '\n').encode())
    reply = b''
    while not reply.endswith(b'\n'):
        chunk = os.read(BARRIER_FD, 64)
        if not chunk:
            raise Failure('barrier_closed')
        reply += chunk


def trace(op, dirfd, **names):
    """Every live by-name syscall is announced here first, so tests can substitute at that exact instant."""
    if BARRIER:
        barrier('syscall', CONTEXT['step'], CONTEXT['index'], op=op, dir=FD_LABELS.get(dirfd, 'fd'), **names)


# -------------------------------------------------------------------------- by-name syscalls (the only call sites)

def raise_errno():
    code = ctypes.get_errno()
    raise OSError(code, os.strerror(code))


def sys_rename(srcfd, src, dstfd, dst):
    """renameat2(RENAME_NOREPLACE): carries whatever holds `src` intact and never replaces `dst`."""
    if not HAVE_RENAMEAT2:
        raise Refusal('atomic_rename_unavailable')
    trace('rename', dstfd, src=src, dst=dst, srcdir=FD_LABELS.get(srcfd, 'fd'))
    if LIBC.renameat2(srcfd, src, dstfd, dst, RENAME_NOREPLACE):
        raise_errno()


def sys_unlink(dirfd, name):
    trace('unlink', dirfd, name=name)
    os.unlink(name, dir_fd=dirfd)


def sys_rmdir(dirfd, name):
    trace('rmdir', dirfd, name=name)
    os.rmdir(name, dir_fd=dirfd)


def sys_mkdir(dirfd, name):
    trace('mkdir', dirfd, name=name)
    os.mkdir(name, 0o755, dir_fd=dirfd)


def sys_link(fd, dstfd, name):
    """Hard-link exactly the inode behind `fd`; no name lookup in the source directory is involved."""
    trace('link', dstfd, name=name)
    if LIBC.linkat(AT_FDCWD, b'/proc/self/fd/%d' % fd, dstfd, name, AT_SYMLINK_FOLLOW):
        raise_errno()


def sys_create(dirfd, name):
    trace('create', dirfd, name=name)
    return os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dirfd)


def store_unlink(op, name):
    """Store-only removal: robots cannot reach the operation directory (R-19 mask)."""
    os.unlink(name, dir_fd=op)


def symlink_refusal(parent, name, code):
    """O_DIRECTORY|O_NOFOLLOW reports a symlinked component as ELOOP or ENOTDIR; name it either way."""
    info = lstat_at(parent, name) if code == errno.ENOTDIR else None
    if code == errno.ELOOP or (info is not None and stat.S_ISLNK(info.st_mode)):
        return Refusal('symlink_in_path', code)
    return None


def open_beneath(parent, name):
    """One component: openat2 with RESOLVE_BENEATH|NO_SYMLINKS|NO_MAGICLINKS, else an O_NOFOLLOW open."""
    if WALK['mode'] != 'nofollow':
        how = struct.pack('QQQ', DIR_FLAGS, 0, RESOLVE_FLAGS)
        buffer = ctypes.create_string_buffer(how, len(how))
        result = LIBC.syscall(ctypes.c_long(SYS_OPENAT2), ctypes.c_int(parent), ctypes.c_char_p(name),
                              ctypes.byref(buffer), ctypes.c_size_t(len(how)))
        if result >= 0:
            WALK['mode'] = 'openat2'
            return result
        code = ctypes.get_errno()
        # Seccomp profiles may answer an unknown syscall with EPERM; only then is the fallback taken.
        if WALK['mode'] == 'openat2' or code not in (errno.ENOSYS, errno.EPERM, errno.E2BIG, errno.EINVAL):
            refusal = symlink_refusal(parent, name, code)
            if refusal:
                raise refusal
            raise OSError(code, os.strerror(code))
        WALK['mode'] = 'nofollow'
    try:
        return os.open(name, DIR_FLAGS, dir_fd=parent)
    except OSError as exc:
        refusal = symlink_refusal(parent, name, exc.errno)
        if refusal:
            raise refusal from exc
        raise


def walk(base, parts, anchor):
    """Open each component beneath base; refuse symlinks and any device or mount change."""
    fds = []
    try:
        current = base
        for part in parts:
            fd = open_beneath(current, part)
            fds.append(fd)
            if anchor_of(fd) != anchor:
                raise Refusal('cross_device')
            current = fd
        return fds
    except BaseException:
        for fd in reversed(fds):
            os.close(fd)
        raise


def lstat_at(parent, name):
    try:
        return os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None


def read_entry(parent, name):
    """Preflight read by name, before any effect (read-only)."""
    info = lstat_at(parent, name)
    if info is None:
        return {'type': 'absent'}
    if stat.S_ISLNK(info.st_mode):
        target = os.readlink(name, dir_fd=parent)
        ident = stat_id(parent, name)
        after = lstat_at(parent, name)
        if after is None or ident is None or (info.st_ino, info.st_ctime_ns) != (after.st_ino, after.st_ctime_ns) \
                or ident[1] != info.st_ino:
            raise Refusal('content_changed')
        return {'type': 'symlink', 'data': b64(target), 'dev': info.st_dev, 'ino': info.st_ino, 'btime': ident[2],
                'uid': info.st_uid}
    if stat.S_ISDIR(info.st_mode):
        return {'type': 'directory', 'dev': info.st_dev, 'ino': info.st_ino}
    if not stat.S_ISREG(info.st_mode):
        raise Refusal('unsupported_entry')
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or (before.st_dev, before.st_ino) != (info.st_dev, info.st_ino):
            raise Refusal('content_changed')
        chunks, total = [], 0
        while True:
            chunk = os.read(fd, 1 << 16)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_ENTRY:
                raise Refusal('entry_too_large')
            chunks.append(chunk)
        after = os.fstat(fd)
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            raise Refusal('content_changed')
        return {'type': 'file', 'data': b64(b''.join(chunks)), 'mode': 0o755 if after.st_mode & 0o111 else 0o644,
                'actualMode': stat.S_IMODE(after.st_mode), 'dev': after.st_dev, 'ino': after.st_ino,
                'btime': identity(fd)[2], 'uid': after.st_uid, 'gid': after.st_gid, 'fullMode': after.st_mode}
    finally:
        os.close(fd)


def content_equal(actual, expected):
    if actual.get('type') != expected.get('type'):
        return False
    if expected['type'] == 'absent':
        return True
    if actual.get('data') != expected.get('data'):
        return False
    if expected['type'] == 'file':
        return actual.get('mode') == expected.get('mode') and (
            'actualMode' not in expected or actual.get('actualMode') == expected['actualMode'])
    return True


def pread_all(fd, limit):
    chunks, offset = [], 0
    while offset < limit:
        chunk = os.pread(fd, min(1 << 20, limit - offset), offset)
        if not chunk:
            break
        chunks.append(chunk)
        offset += len(chunk)
    return b''.join(chunks)


def readlink_fd(fd):
    buffer = ctypes.create_string_buffer(65536)
    size = LIBC.readlinkat(fd, b'', buffer, len(buffer))
    if size < 0:
        raise_errno()
    return buffer.raw[:size]


def check_content(fd, expected):
    """CHECK_CONTENT(fd, expected). Never reads by name. Returns (ok, rfd, snapshot); rfd stays open when ok.
    An unstable read (size or mtime changed across three tries) returns snapshot {'unstable': True}.

    Any error on the reopen (EACCES after a robot chmod, EWOULDBLOCK on a lease, ...) counts as a mismatch."""
    try:
        info = os.fstat(fd)
        if expected['type'] == 'symlink':
            if not stat.S_ISLNK(info.st_mode):
                return False, None, None
            target = readlink_fd(fd)
            return target == decode(expected['data']), None, {'sha256': sha256(target), 'size': len(target)}
        if expected['type'] != 'file' or not stat.S_ISREG(info.st_mode):
            return False, None, None
        rfd = os.open(b'/proc/self/fd/%d' % fd, os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK)
    except OSError:
        return False, None, None
    keep = False
    try:
        if not same_identity(identity(rfd), identity(fd)):
            return False, None, None
        for _attempt in range(3):
            before = os.fstat(rfd)
            data = pread_all(rfd, MAX_ENTRY + 1)
            after = os.fstat(rfd)
            # Amendments r5: (size, mtime_ns) only. A rename changes ctime, so a robot that merely moves the entry
            # must not make the read look unstable; the byte comparison below decides the content.
            if (before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns):
                break
        else:
            return False, None, {'unstable': True}
        mode = stat.S_IMODE(after.st_mode)
        snap = {'sha256': sha256(data), 'size': len(data), 'mode': mode, 'mtimeNs': after.st_mtime_ns}
        ok = len(data) <= MAX_ENTRY and data == decode(expected['data']) \
            and mode == expected.get('actualMode', expected.get('mode'))
        keep = ok
        return ok, (rfd if ok else None), snap
    except OSError:
        return False, None, None
    finally:
        if not keep:
            os.close(rfd)


# ------------------------------------------------------------------------------------------------------- monitor

class Monitor:
    """Raw inotify on every directory from the workspace to each pinned parent, with an ordered event log.

    Parents of changed paths and created directories are watched with names; the log keeps every named event
    (with its cookie) so that attribution (AR) can be decided for each private name after the run's last drain.
    Our own events are claimed after each syscall returns: renames by their cookie pair, mkdir and create by the
    single IN_CREATE of a fresh name. Self-events our own renames and rmdirs cause on watched directories are
    registered as expected counts after the syscall returns (the queue is drained just before it)."""

    def __init__(self):
        self.fd = LIBC.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        if self.fd < 0:
            raise Refusal('watcher_unavailable', ctypes.get_errno())
        self.watches = {}
        self.chains = []
        self.log = []
        self.evidence = []
        self.notes = []
        self.lost = []
        self.scanned = 0

    def watch(self, fd, label, names=False, user=(), store=False):
        mask = IN_MOVE_SELF | IN_DELETE_SELF | IN_UNMOUNT | IN_MASK_ADD
        if names:
            mask |= IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO
        wd = LIBC.inotify_add_watch(self.fd, ('/proc/self/fd/%d' % fd).encode(), mask)
        if wd < 0:
            raise Refusal('watcher_unavailable', ctypes.get_errno())
        entry = self.watches.setdefault(wd, {'label': label, 'user': set(), 'fd': fd, 'named': False, 'store': store,
                                             'expect': {IN_MOVE_SELF: 0, IN_DELETE_SELF: 0, IN_IGNORED: 0},
                                             'deleted': False})
        entry['named'] = entry['named'] or names
        entry['user'].update(user)
        return wd

    def add_chain(self, chain, labels, user=None):
        for position, fd in enumerate(chain):
            last = position == len(chain) - 1
            self.watch(fd, labels[position], names=last and user is not None, user=(user or ()) if last else ())
        self.chains.append((chain, labels))

    def drop_chains(self, fd):
        ident = identity(fd)
        self.chains = [(chain, labels) for chain, labels in self.chains
                       if not any(identity(item) == ident for item in chain)]

    def wd_of(self, fd):
        ident = identity(fd)
        for wd, entry in self.watches.items():
            if identity(entry['fd']) == ident:
                return wd
        return None

    def expect_self(self, wd, bit, count=1):
        if wd is not None and wd in self.watches:
            self.watches[wd]['expect'][bit] += count

    def drain(self):
        while True:
            try:
                data = os.read(self.fd, 1 << 16)
            except BlockingIOError:
                break
            offset = 0
            while offset < len(data):
                wd, mask, cookie, length = struct.unpack_from('iIII', data, offset)
                name = data[offset + 16:offset + 16 + length].split(b'\0', 1)[0]
                offset += 16 + length
                self.event(wd, mask, cookie, name)

    def event(self, wd, mask, cookie, name):
        if mask & IN_Q_OVERFLOW:
            self.lost.append({'mask': mask, 'dir': 'queue'})
            return
        entry = self.watches.get(wd)
        label = entry['label'] if entry else '?'
        for bit, kind in ((IN_MOVE_SELF, 'move_self'), (IN_DELETE_SELF, 'delete_self')):
            if mask & bit:
                if entry and entry['expect'][bit] > 0:
                    entry['expect'][bit] -= 1
                else:
                    self.evidence.append({'event': kind, 'dir': label})
                if bit == IN_DELETE_SELF and entry:
                    entry['deleted'] = True
        if mask & IN_UNMOUNT:
            self.lost.append({'mask': mask, 'dir': label})
        if mask & IN_IGNORED:
            if entry and entry['expect'][IN_IGNORED] > 0:
                entry['expect'][IN_IGNORED] -= 1
            elif not (entry and entry['deleted']):
                # An IGNORED that follows DELETE_SELF on the same watch is the directory's removal (already
                # evidence); any other IGNORED means the watch stopped reporting.
                self.lost.append({'mask': mask, 'dir': label})
        if name and entry and entry['named'] and mask & (ARRIVALS | DEPARTURES):
            self.log.append({'seq': len(self.log), 'wd': wd, 'mask': mask, 'cookie': cookie, 'name': name,
                             'claimed': False})

    def claim_rename(self, src_wd, src, dst_wd, dst):
        """Claim our rename's MOVED_FROM/MOVED_TO pair by its cookie; return the MOVED_TO seq or None."""
        for event in self.log:
            if event['claimed'] or event['wd'] != dst_wd or event['name'] != dst or not event['mask'] & IN_MOVED_TO:
                continue
            pair = None
            if src_wd is not None and self.watches.get(src_wd, {}).get('named'):
                pair = next((item for item in self.log if not item['claimed'] and item['wd'] == src_wd
                             and item['name'] == src and item['mask'] & IN_MOVED_FROM
                             and item['cookie'] == event['cookie']), None)
                if pair is None:
                    continue
                pair['claimed'] = True
            event['claimed'] = True
            return event['seq']
        self.lost.append({'dir': 'own_rename_unseen', 'name': b64(dst)})
        return None

    def claim_create(self, wd, name):
        for event in self.log:
            if not event['claimed'] and event['wd'] == wd and event['name'] == name and event['mask'] & IN_CREATE:
                event['claimed'] = True
                return event['seq']
        self.lost.append({'dir': 'own_create_unseen', 'name': b64(name)})
        return None

    def user_events(self):
        """Unclaimed events on user-visible names (a leaf, a created directory's name), in log order."""
        found = []
        for event in self.log[self.scanned:]:
            entry = self.watches.get(event['wd'])
            if event['claimed'] or not entry or event['name'] not in entry['user']:
                continue
            for bit, kind in NAMED:
                if event['mask'] & bit:
                    found.append({'event': kind, 'dir': entry['label'], 'name': b64(event['name'])})
        self.scanned = len(self.log)
        return found

    def attribution(self, pn):
        """AR(P): exactly one arrival, ours; no more departures than our own; no lost events."""
        arrivals = [e for e in self.log if e['wd'] == pn.wd and e['name'] == pn.name and e['mask'] & ARRIVALS]
        departures = [e for e in self.log if e['wd'] == pn.wd and e['name'] == pn.name and e['mask'] & DEPARTURES]
        clean = len(arrivals) == 1 and pn.arrival is not None and arrivals[0]['seq'] == pn.arrival \
            and len(departures) <= pn.departures and not self.lost
        events = [{'mask': e['mask'], 'cookie': e['cookie']} for e in arrivals + departures]
        return clean, events

    def ancestry(self):
        for chain, labels in self.chains:
            current = os.dup(chain[-1])
            try:
                for position in range(len(chain) - 2, -1, -1):
                    try:
                        parent = os.open(b'..', DIR_FLAGS, dir_fd=current)
                    except OSError as exc:
                        self.evidence.append({'event': 'ancestry', 'dir': labels[position + 1], 'errno': exc.errno})
                        break
                    os.close(current)
                    current = parent
                    if identity(current) != identity(chain[position]) or mount_id(current) != mount_id(chain[position]):
                        self.evidence.append({'event': 'ancestry', 'dir': labels[position + 1]})
                        break
            finally:
                os.close(current)

    def check(self, mode):
        """Apply: sticky relocation evidence and lost events fail the run. Undo and recovery: unclaimed events on
        user-visible names are notes; directory relocation still counts in recovery."""
        self.drain()
        found = self.user_events()
        if mode == 'apply':
            self.evidence.extend(found)
            self.ancestry()
            if self.evidence:
                raise Failure('relocated_during_write')
            if self.lost:
                raise Failure('watcher_lost')
            return
        self.notes.extend(found)
        if mode == 'recover':
            self.ancestry()
            if self.evidence:
                raise Failure('relocated_during_recovery')

    def close(self):
        os.close(self.fd)


# ------------------------------------------------------------------------------------------------- data model

class PrivateName:
    """One fresh private name: generated, journaled and watched before any syscall names it."""

    def __init__(self, name, kind, index, dirkey, src=None, role='entry'):
        self.name = name
        self.kind = kind
        self.index = index
        self.dirkey = dirkey
        self.src = src
        self.role = role
        self.wd = None
        self.arrival = None
        self.departures = 0
        self.unlinked = False
        self.pending_seize = False
        self.unlink_intent = None

    def record(self):
        return {'name': b64(self.name), 'kind': self.kind.decode(), 'dir': b64(self.dirkey), 'role': self.role}


class Change:
    def __init__(self, index, raw, op):
        self.index = index
        if not isinstance(raw, dict):
            raise Refusal('invalid_writer_request')
        self.path = raw.get('path')
        self.parts = path_parts(self.path)
        self.leaf = self.parts[-1]
        self.dirkey = b'/'.join(self.parts[:-1])
        self.before = validate_content(raw.get('before'))
        self.after = validate_content(raw.get('after'))
        if content_equal(self.before, self.after):
            raise Refusal('invalid_writer_request')
        self.op = op
        self.parent = None
        self.chain = []
        self.missing = []
        self.observed = None
        self.created_dirs = []
        self.created_fd = None
        self.created_id = None
        self.created_ids = set()
        self.restore_ids = set()
        self.names = {}
        self.displaced = False
        self.restored = False
        self.preserve = None
        self.fd_b = None

    def label(self, position):
        return b64(b'/'.join(self.parts[:position]))

    def entry_names(self):
        return [pn for pn in self.names.values() if pn.role == 'entry' and pn.kind != b'rcv']


def validate_content(item):
    if not isinstance(item, dict) or item.get('type') not in ('absent', 'file', 'symlink'):
        raise Refusal('invalid_writer_request')
    item = {key: item[key] for key in ('type', 'data', 'mode', 'actualMode') if key in item}
    if item['type'] != 'absent':
        data = decode(item.get('data', ''))
        if item['type'] == 'symlink' and (not data or b'\0' in data):
            raise Refusal('invalid_writer_request')
        if item['type'] == 'file' and item.get('mode') not in (0o644, 0o755):
            raise Refusal('invalid_writer_request')
        if 'actualMode' in item and (not isinstance(item['actualMode'], int) or item['actualMode'] & ~0o777):
            raise Refusal('invalid_writer_request')
    return item


def open_root(request, anchor):
    checkout = path_parts(request.get('checkoutPath', ''))
    labels = [b64(b'')] + [b64(b'/'.join(checkout[:i + 1])) for i in range(len(checkout))]
    return [os.dup(WORKSPACE_FD)] + walk(WORKSPACE_FD, checkout, anchor), labels


def open_parent(root, change, anchor):
    """Return (fds, missing): open as far as the path exists. A non-directory component is a precondition failure."""
    fds = []
    current = root
    for position, part in enumerate(change.parts[:-1]):
        try:
            fd = walk(current, [part], anchor)[0]
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return fds, change.parts[position:-1]
            for opened in fds:
                os.close(opened)
            if exc.errno == errno.ENOTDIR:
                raise Refusal('content_changed', exc.errno) from exc
            raise
        except BaseException:
            for opened in fds:
                os.close(opened)
            raise
        fds.append(fd)
        current = fd
    return fds, []


def parse_changes(request, op_name):
    raw = request.get('changes')
    if not isinstance(raw, list) or not raw or len(raw) > 20000:
        raise Refusal('invalid_writer_request')
    changes = [Change(index, item, op_name) for index, item in enumerate(raw)]
    keys = set()
    for change in changes:
        key = b'/'.join(change.parts)
        if key in keys:
            raise Refusal('overlapping_paths')
        keys.add(key)
    for change in changes:
        if any(b'/'.join(change.parts[:position]) in keys for position in range(1, len(change.parts))):
            raise Refusal('overlapping_paths')
    return changes


def original_id(change):
    image = change.observed or {}
    return (image['dev'], image['ino'], image.get('btime')) if 'ino' in image else None


def before_image(change):
    return change.observed if change.observed and change.observed.get('type') != 'absent' else None


def classify_filesystem(fd):
    """Same-inode precondition: a local disk filesystem or tmpfs, or virtiofs (guest-only); refuse anything else."""
    buffer = ctypes.create_string_buffer(256)
    if LIBC.fstatfs(fd, buffer):
        raise Refusal('filesystem_unsupported', ctypes.get_errno())
    ftype = struct.unpack_from('l', buffer, 0)[0] & 0xffffffff
    if ftype in LOCAL_FS:
        return {'fType': ftype, 'fsName': LOCAL_FS[ftype], 'class': 'local'}
    if ftype == FUSE_MAGIC:
        mnt = mount_id(fd)
        with open('/proc/self/mountinfo', 'r', encoding='utf-8', errors='replace') as handle:
            for line in handle:
                fields = line.split()
                if int(fields[0]) == mnt and fields[fields.index('-') + 1] == 'virtiofs':
                    return {'fType': ftype, 'fsName': 'virtiofs', 'class': 'virtiofs-guest-only'}
    raise Refusal('filesystem_unsupported')


def casefolded(fd):
    try:
        flags = fcntl.ioctl(fd, FS_IOC_GETFLAGS, struct.pack('l', 0))
    except OSError:
        return False
    return bool(struct.unpack('l', flags)[0] & FS_CASEFOLD_FL)


def preserve_mode(entry):
    """Link mode only when protected_hardlinks cannot refuse the link: our inode, or a regular file without setuid
    or setgid-plus-group-exec that we can read and write. Anything else is preserved in copy mode."""
    if entry.get('uid') == os.geteuid():
        return 'link'
    if entry.get('type') != 'file':
        return 'copy'
    full = entry.get('fullMode', 0)
    if full & stat.S_ISUID or (full & stat.S_ISGID and full & stat.S_IXGRP):
        return 'copy'
    if entry.get('gid') in os.getgroups() or entry.get('gid') == os.getegid():
        bits = (full >> 3) & 0o6
    else:
        bits = full & 0o6
    return 'link' if bits == 0o6 else 'copy'


# ------------------------------------------------------------------------------------------------------- session

class Session:
    """Descriptors, monitor and journal shared by one apply or recover run.

    Store rule: only entries this process created in the store, or the original identified by an open descriptor
    (hard-linked through that descriptor), ever enter the operation directory. No directory ever enters it."""

    def __init__(self, request, op_name):
        self.request = request
        self.op_name = op_name
        self.op = None
        self.op_wd = None
        self.monitor = None
        self.fds = []
        self.anchor = anchor_of(WORKSPACE_FD)
        self.effects = False
        self.seq = 0
        self.next_id = 1
        self.names = {}
        self.retired = []
        self.contested = []
        self.preserved = []
        self.rescued = []
        self.unattributed = []
        self.unread = []
        self.lost_journaled = 0
        self.handled = set()
        self.mode = 'apply'

    def close(self):
        if self.monitor:
            self.monitor.close()
        for item in self.retired:
            try:
                os.close(item['rfd'])
            except OSError:
                pass
        self.retired = []
        for fd in reversed(self.fds):
            try:
                os.close(fd)
            except OSError:
                pass

    def lines(self, *records):
        out = b''
        for event, details in records:
            record = {'event': event, 't': time.monotonic_ns(), **details}
            out += (json.dumps(record, separators=(',', ':')) + '\n').encode()
        return out

    def write_journal(self, data):
        fd = os.open(b'journal.jsonl', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=self.op)
        try:
            write_all(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)

    def journal(self, event, **details):
        self.write_journal(self.lines((event, details)))

    def journal2(self, *records):
        """J2: several records in one write followed by one fsync."""
        self.write_journal(self.lines(*records))

    def intent(self, op, change, **details):
        self.seq += 1
        if op != 'stage':
            self.effects = True
        self.journal('intent', n=self.seq, op=op, step=CONTEXT['step'], index=change.index, **details)
        return self.seq

    def persist(self, name, data):
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self.op)
        try:
            write_all(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        sync_dir(self.op)

    def load(self, name):
        entry = read_entry(self.op, name)
        if entry['type'] != 'file':
            raise Refusal('invalid_recovery_journal')
        return decode(entry['data'])

    def new_id(self):
        value = 'L%d' % self.next_id
        self.next_id += 1
        return value

    def new_name(self, kind, change, pd, dirkey, src=None, role='entry'):
        name = b'.ploinky-%s-%s-%d-%s' % (kind, self.op_name, change.index, os.urandom(16).hex().encode())
        pn = PrivateName(name, kind, change.index, dirkey, src, role)
        pn.wd = self.monitor.wd_of(pd)
        change.names[name] = pn
        self.names[name] = pn
        return pn

    def contest(self, change, pn, loss, reason, events=None):
        record = {'id': self.new_id(), 'index': change.index, 'path': change.path, 'name': b64(pn.name),
                  'lossPossible': loss, 'reason': reason, 'events': events or []}
        self.journal('name_contested', **record)
        self.contested.append(record)
        return record

    def preserve_record(self, change, name, reason):
        record = {'index': change.index, 'path': change.path, 'name': b64(name), 'reason': reason}
        self.journal('preserved', **record)
        self.preserved.append(record)

    def stage(self, change, step, content, **details):
        """Create a file or symlink inside the private store and journal its identity before it gets a live name."""
        name = b'stage-%d-%s' % (change.index, os.urandom(6).hex().encode())
        if content['type'] == 'file':
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                         dir_fd=self.op)
        elif content['type'] == 'symlink':
            os.symlink(decode(content['data']), name, dir_fd=self.op)
            fd = os.open(name, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=self.op)
        else:
            raise Failure('invalid_stage')
        ident = identity(fd)
        self.journal('created', step=step, index=change.index, identity=list(ident), staged=name.decode(), **details)
        barrier('staged', step, change.index)
        if content['type'] == 'file':
            write_all(fd, decode(content['data']))
            os.fchmod(fd, content.get('actualMode', content['mode']))
            os.fsync(fd)
        sync_dir(self.op)
        return name, fd, ident

    def clean_staging(self):
        """Remove staged files that never got a live name (store-only; no directory exists in the store)."""
        for name in os.listdir(self.op):
            # A crash inside the pre-effect store probe can leave probe-*; both are store-only, never live.
            if not name.startswith(('stage-', 'probe-')):
                continue
            raw = name.encode()
            ident = stat_id(self.op, raw)
            if ident is None:
                continue
            store_unlink(self.op, raw)
            self.journal('removed', identity=list(ident), staged=name)
        sync_dir(self.op)


def label_fd(fd, label):
    FD_LABELS[fd] = label


# ------------------------------------------------------------------------------------------------- primitives

def seize(s, change, pd, src, kind, expect, expected, defer_outcome=False, role=None, isdir=False, dir_wd=None):
    """SEIZE: move whatever holds `src` to a fresh private name and verify it there.

    Returns ('absent',), ('mismatch', reason), or ('ok', pn, fd, rfd, snapshot, n)."""
    dirkey = FD_LABELS.get(('key', pd), change.dirkey)
    pn = s.new_name(kind, change, pd, dirkey, src=src, role='dir' if isdir else 'entry')
    n = s.intent('seize', change, dir=b64(dirkey), src=b64(src), dst=b64(pn.name), kind=kind.decode(),
                 role=pn.role, expect=list(expect) if expect else None)
    barrier('before', CONTEXT['step'], change.index, op='seize', role=role, name=src, dst=pn.name)
    s.monitor.drain()
    try:
        sys_rename(pd, src, pd, pn.name)
    except FileNotFoundError:
        s.journal('outcome', n=n, op='seize', index=change.index, found=None, errno=errno.ENOENT)
        return ('absent',)
    except FileExistsError as exc:
        s.journal('outcome', n=n, op='seize', index=change.index, found=None, errno=errno.EEXIST)
        raise Failure('private_name_contested', exc.errno) from exc
    if isdir:
        s.monitor.expect_self(dir_wd, IN_MOVE_SELF)
    if src in s.names:
        # The source is itself one of our private names (B, T, an earlier R): this is our own departure from it.
        s.names[src].departures += 1
    barrier('renamed', CONTEXT['step'], change.index, op='seize', role=role, name=pn.name, src=src)
    fd = None
    found = None
    try:
        fd = os.open(pn.name, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=pd)
        found = identity(fd)
    except OSError:
        fd = None
    s.monitor.drain()
    pn.arrival = s.monitor.claim_rename(pn.wd, src, pn.wd, pn.name)
    ok = same_identity(found, expect)
    rfd, snap = None, None
    if ok and expected is not None and not isdir:
        ok, rfd, snap = check_content(fd, expected)
        reason = 'content_changed'
    else:
        reason = 'identity_mismatch'
    if not ok:
        s.journal('outcome', n=n, op='seize', index=change.index, found=list(found) if found else None, ok=False)
        if fd is not None:
            os.close(fd)
        if (snap or {}).get('unstable') and s.mode != 'apply':
            # Amendments r5: in undo and recovery an unstable read means "look again" within the reconcile bound.
            if give_back(s, change, pd, pn, src, 'content_unstable', isdir=isdir, dir_wd=dir_wd, record=False):
                return ('unstable',)
            return ('mismatch', 'content_unstable')
        give_back(s, change, pd, pn, src, reason, isdir=isdir, dir_wd=dir_wd)
        return ('mismatch', reason)
    if not defer_outcome:
        s.journal('outcome', n=n, op='seize', index=change.index, found=list(found), ok=True)
    barrier('verified', CONTEXT['step'], change.index, op='seize', role=role, name=pn.name)
    return ('ok', pn, fd, rfd, snap, n)


def give_back(s, change, pd, pn, src, reason, isdir=False, dir_wd=None, record=True):
    """GIVE_BACK: return an entry that failed verification to its source name, no-replace. It never unlinks."""
    n = s.intent('give_back', change, dir=b64(pn.dirkey), src=b64(pn.name), dst=b64(src), reason=reason)
    barrier('before', CONTEXT['step'], change.index, op='give_back', name=pn.name, dst=src)
    s.monitor.drain()
    try:
        sys_rename(pd, pn.name, pd, src)
    except FileExistsError:
        s.journal('outcome', n=n, op='give_back', index=change.index, errno=errno.EEXIST)
        s.preserve_record(change, pn.name, 'name_reoccupied')
        s.handled.add(pn.name)
        return False
    except FileNotFoundError:
        s.journal('outcome', n=n, op='give_back', index=change.index, errno=errno.ENOENT)
        s.preserve_record(change, pn.name, 'moved_by_other')
        s.handled.add(pn.name)
        return False
    if isdir:
        s.monitor.expect_self(dir_wd, IN_MOVE_SELF)
    barrier('renamed', CONTEXT['step'], change.index, op='give_back', name=src)
    s.monitor.drain()
    pn.departures += 1
    s.monitor.claim_rename(pn.wd, pn.name, pn.wd, src)
    s.journal('outcome', n=n, op='give_back', index=change.index)
    if record:
        s.preserve_record(change, src, reason)
    s.handled.add(pn.name)
    return True


def place(s, change, srcdir, src, pd, dst, expect, expected, role=None, src_pn=None, isdir=False, dir_wd=None,
          dst_pn=None):
    """PLACE: rename into a destination that must be vacant, then verify the placed entry by identity and content.

    Returns ('placed', fd) with the O_PATH fd open, ('blocked', errno), or ('mismatch', reason)."""
    n = s.intent('place', change, dir=b64(FD_LABELS.get(('key', pd), change.dirkey)), src=b64(src), dst=b64(dst),
                 srcdir='store' if srcdir == s.op else 'live', expect=list(expect) if expect else None)
    barrier('before', CONTEXT['step'], change.index, op='place', role=role, name=src, dst=dst)
    barrier('verified', CONTEXT['step'], change.index, op='place', role=role, name=src, dst=dst)
    s.monitor.drain()
    try:
        sys_rename(srcdir, src, pd, dst)
    except (FileExistsError, FileNotFoundError) as exc:
        s.journal('outcome', n=n, op='place', index=change.index, errno=exc.errno)
        if exc.errno == errno.EEXIST and s.mode == 'apply':
            # Apply: something new took the vacant destination; nothing moved, the occupant is kept, and the run
            # cannot complete. Undo and recovery re-read their hints instead (the occupant may be our own entry a
            # robot moved away and back); a foreign occupant then ends the path as leaf_conflict.
            s.preserve_record(change, dst, 'name_reoccupied')
        return ('blocked', exc.errno)
    if isdir:
        s.monitor.expect_self(dir_wd, IN_MOVE_SELF)
    barrier('renamed', CONTEXT['step'], change.index, op='place', role=role, name=dst)
    fd, found, gone = None, None, False
    try:
        fd = os.open(dst, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=pd)
        found = identity(fd)
    except FileNotFoundError:
        gone = True
    except OSError:
        fd = None
    s.monitor.drain()
    src_wd = s.op_wd if srcdir == s.op else s.monitor.wd_of(srcdir)
    seq = s.monitor.claim_rename(src_wd, src, s.monitor.wd_of(pd), dst)
    if dst_pn is not None:
        dst_pn.arrival = seq
    if src_pn is not None:
        src_pn.departures += 1
        s.handled.add(src_pn.name)
    if gone:
        # Our entry was moved on from `dst` before we could open it: nothing foreign is there to preserve. The caller
        # re-reads its hints (undo, recovery) or fails the step (apply).
        s.journal('outcome', n=n, op='place', index=change.index, found=None, errno=errno.ENOENT)
        return ('blocked', errno.ENOENT)
    ok = same_identity(found, expect)
    snap = None
    if ok and expected is not None and not isdir:
        ok, rfd, snap = check_content(fd, expected)
        if rfd is not None:
            os.close(rfd)
    s.journal('outcome', n=n, op='place', index=change.index, found=list(found) if found else None, ok=ok)
    if not ok:
        # Robot data in a place the robot could write: it is never moved again.
        if fd is not None:
            os.close(fd)
        if same_identity(found, expect) and (snap or {}).get('unstable') and s.mode != 'apply':
            # Amendments r5: our verified identity, read unstable; leave it and re-evaluate within the bound.
            return ('unstable', None)
        reason = 'identity_mismatch' if not same_identity(found, expect) else 'content_changed'
        s.preserve_record(change, dst, reason)
        return ('mismatch', 'placed_entry_changed')
    sync_dir(pd)
    if srcdir == s.op:
        sync_dir(s.op)
    return ('placed', fd)


def retire(s, change, pd, name, expect, expected, isdir=False, role=None, dir_wd=None, dir_fd=None):
    """RETIRE: the only operation that removes a live name. Returns 'removed', 'absent', or a failure reason."""
    result = seize(s, change, pd, name, b'ret', expect, expected, defer_outcome=True, role=role, isdir=isdir,
                   dir_wd=dir_wd)
    if result[0] in ('absent', 'unstable'):
        return result[0]
    if result[0] == 'mismatch':
        return result[1]
    _ok, pn, fd, rfd, snap, seized = result
    op = 'rmdir' if isdir else 'unlink'
    n = s.seq + 1
    s.seq = n
    records = [('outcome', {'n': seized, 'op': 'seize', 'index': change.index, 'found': list(expect), 'ok': True})]
    if snap is not None:
        records.append(('content_checked', {'index': change.index, 'name': b64(pn.name), 'sha256': snap['sha256'],
                                            'size': snap['size'], 'mode': snap.get('mode')}))
    records.append(('intent', {'n': n, 'op': op, 'step': CONTEXT['step'], 'index': change.index,
                               'dir': b64(pn.dirkey), 'name': b64(pn.name), 'identity': list(expect)}))
    s.journal2(*records)
    barrier('verified', CONTEXT['step'], change.index, op=op, role=role, name=pn.name)
    s.monitor.drain()
    try:
        if isdir:
            if dir_fd is not None:
                s.monitor.drop_chains(dir_fd)
            sys_rmdir(pd, pn.name)
        else:
            sys_unlink(pd, pn.name)
    except FileNotFoundError:
        s.journal('outcome', n=n, op=op, index=change.index, errno=errno.ENOENT)
        s.contest(change, pn, False, 'removed_by_other')
        close_quiet(fd, rfd)
        return 'contested'
    except OSError as exc:
        s.journal('outcome', n=n, op=op, index=change.index, errno=exc.errno)
        close_quiet(fd, rfd)
        if exc.errno in (errno.ENOTEMPTY, errno.EEXIST):
            give_back(s, change, pd, pn, name, 'content_added', isdir=isdir, dir_wd=dir_wd)
            return 'content_added'
        if exc.errno == errno.EBUSY:
            s.preserve_record(change, pn.name, 'busy')
            s.handled.add(pn.name)
            return 'busy'
        if exc.errno in (errno.EISDIR, errno.ENOTDIR):
            # r6 P5: the robot exchanged R with an entry of the other type; give back whatever is at R now.
            give_back(s, change, pd, pn, name, 'type_changed', isdir=not isdir)
            return 'type_changed'
        # r6 P5: any other unlink error is a journaled, classified outcome; the entry stays at R, reported.
        s.preserve_record(change, pn.name, 'unlink_failed_%s' % errno.errorcode.get(exc.errno, exc.errno))
        s.handled.add(pn.name)
        return 'unlink_failed'
    pn.departures += 1
    pn.unlinked = True
    if isdir:
        s.monitor.expect_self(dir_wd, IN_DELETE_SELF)
        s.monitor.expect_self(dir_wd, IN_IGNORED)
    barrier('unlinked', CONTEXT['step'], change.index, op=op, role=role, name=pn.name)
    sync_dir(pd)
    if rfd is not None:
        data, mode = reread(rfd)
        if sha256(data) != snap['sha256'] or mode != snap['mode']:
            rescue(s, change, pd, pn.dirkey, data, mode, 'write_in_window')
            snap = {'sha256': sha256(data), 'size': len(data), 'mode': mode}
    s.monitor.drain()
    clean, events = s.monitor.attribution(pn)
    # r6 V1: the attribution result is journaled before the outcome (step 7 before 8). Recovery treats an unlink
    # outcome without clean: true and without a matching contest as unattributed, so a crash anywhere between the
    # unlink and a clean outcome ends sticky.
    if not clean:
        s.contest(change, pn, True, 'events_lost' if s.monitor.lost else 'second_arrival_or_departure', events)
    s.journal('outcome', n=n, op=op, index=change.index, identity=list(expect), clean=clean)
    if fd is not None:
        os.close(fd)
    if rfd is not None:
        s.retired.append({'rfd': rfd, 'sha256': snap['sha256'], 'mode': snap['mode'], 'change': change, 'pd': pd,
                          'dirkey': pn.dirkey, 'ref': n})
    return 'removed' if clean else 'contested'


def close_quiet(*fds):
    for fd in fds:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def reread(rfd):
    data = pread_all(rfd, MAX_ENTRY + 1)
    return data, stat.S_IMODE(os.fstat(rfd).st_mode)


def rescue(s, change, pd, dirkey, data, mode, reason):
    """RESCUE: keep bytes that changed in the removal window under a fresh rcv name the writer never removes."""
    pn = s.new_name(b'rcv', change, pd, dirkey)
    n = s.intent('rescue', change, dir=b64(dirkey), dst=b64(pn.name))
    if len(data) > MAX_ENTRY:
        data = data[:MAX_ENTRY]
        reason = 'oversize'
    s.monitor.drain()
    try:
        fd = sys_create(pd, pn.name)
        try:
            barrier('created', CONTEXT['step'], change.index, op='rescue', name=pn.name)
            write_all(fd, data)
            os.fchmod(fd, mode & 0o777)
            os.fsync(fd)
        finally:
            os.close(fd)
        sync_dir(pd)
    except OSError as exc:
        s.journal('outcome', n=n, op='rescue', index=change.index, errno=exc.errno)
        s.contest(change, pn, True, 'rescue_failed_%s' % errno.errorcode.get(exc.errno, exc.errno))
        return None
    s.monitor.drain()
    pn.arrival = s.monitor.claim_create(pn.wd, pn.name)
    record = {'id': s.new_id(), 'index': change.index, 'path': change.path, 'name': b64(pn.name),
              'sha256': sha256(data), 'size': len(data)}
    s.journal('outcome', n=n, op='rescue', index=change.index)
    s.journal('content_rescued', **record)
    s.rescued.append(record)
    s.contest(change, pn, True, reason)
    return pn


def final_reread(s):
    """RETIRE step 9 (amendments r3/r4): re-read every retired inode through the descriptor opened before its
    unlink, before any terminal record. Returns True when something had to be rescued."""
    found = False
    started = time.monotonic_ns()
    for item in s.retired:
        data, mode = reread(item['rfd'])
        if sha256(data) != item['sha256'] or mode != item['mode']:
            rescue(s, item['change'], item['pd'], item['dirkey'], data, mode, 'write_after_retire')
            item['sha256'], item['mode'] = sha256(data), mode
            found = True
    # r6 V2: record which retired file inodes this re-read covered, before any terminal record. A retired file
    # inode no final_reread covers (a crash in between) is reported sticky as retired_unreread by recovery.
    s.journal('final_reread', refs=[item['ref'] for item in s.retired], startedAt=started)
    return found


def settle_lost(s):
    """After lost events every private name this run removed is a possible loss (sticky)."""
    if not s.monitor or not s.monitor.lost:
        return
    if len(s.monitor.lost) > s.lost_journaled:
        s.journal('events_lost', lost=s.monitor.lost[s.lost_journaled:][:20], count=len(s.monitor.lost))
        s.lost_journaled = len(s.monitor.lost)
    flagged = {record['name'] for record in s.contested if record['reason'] == 'events_lost'}
    for pn in s.names.values():
        if pn.unlinked and b64(pn.name) not in flagged:
            change = s.changes[pn.index]
            s.contest(change, pn, True, 'events_lost')


def attribute_all(s):
    """AR over every private name of this run that was not already reported. A name this run never moved into
    (blocked syscall, or a name journaled by an earlier run) must show no arrival at all."""
    reported = {record['name'] for record in s.contested}
    for pn in list(s.names.values()):
        if b64(pn.name) in reported or pn.kind == b'rcv' or pn.wd is None:
            continue
        change = s.changes[pn.index]
        if pn.arrival is None:
            arrivals = [e for e in s.monitor.log if e['wd'] == pn.wd and e['name'] == pn.name
                        and e['mask'] & ARRIVALS and not e['claimed']]
            if arrivals:
                s.contest(change, pn, False, 'foreign_arrival',
                          [{'mask': e['mask'], 'cookie': e['cookie']} for e in arrivals])
            continue
        clean, events = s.monitor.attribution(pn)
        if not clean:
            s.contest(change, pn, pn.unlinked, 'second_arrival_or_departure', events)


# -------------------------------------------------------------------------------------------------------- apply

def preflight(session, changes, root):
    parents = {}
    for change in changes:
        key = tuple(change.parts[:-1])
        if key not in parents:
            parents[key] = open_parent(root, change, session.anchor)
            session.fds.extend(parents[key][0])
        fds, missing = parents[key]
        change.chain = fds
        change.parent = fds[-1] if fds else root
        for fd in [root] + fds:
            if casefolded(fd):
                raise Refusal('filesystem_unsupported')
        if missing:
            if change.before['type'] != 'absent':
                raise Refusal('content_changed')
            change.missing = missing
            change.observed = {'type': 'absent'}
            continue
        change.observed = read_entry(change.parent, change.leaf)
        if change.observed['type'] == 'directory':
            raise Refusal('unsupported_entry')
        if not content_equal(change.observed, change.before):
            raise Refusal('content_changed')
        if change.observed['type'] != 'absent':
            change.preserve = preserve_mode(change.observed)


def apply(request, dry_run):
    op_name = request['operationId'].encode()
    changes = parse_changes(request, op_name)
    if not HAVE_RENAMEAT2:
        raise Refusal('atomic_rename_unavailable')
    session = Session(request, op_name)
    session.changes = changes
    try:
        try:
            root_chain, root_labels = open_root(request, session.anchor)
        except OSError as exc:
            raise Refusal('checkout_missing' if exc.errno == errno.ENOENT else 'io_error', exc.errno) from exc
        session.fds.extend(root_chain)
        if anchor_of(STORE_FD) != session.anchor:
            raise Refusal('atomic_rename_unavailable')
        fs_class = classify_filesystem(root_chain[-1])
        try:
            preflight(session, changes, root_chain[-1])
        except OSError as exc:
            raise Refusal('io_error', exc.errno) from exc
        if dry_run:
            return {'exit': 0, 'code': 'dry_run_ok', 'walk': WALK['mode'], 'fs': fs_class}
        with open('/proc/sys/fs/inotify/max_queued_events', 'r', encoding='ascii') as handle:
            queue_limit = int(handle.read().strip())
        try:
            os.mkdir(op_name, 0o700, dir_fd=STORE_FD)
        except FileExistsError as exc:
            raise Refusal('operation_exists', exc.errno) from exc
        sync_dir(STORE_FD)
        session.op = os.open(op_name, DIR_FLAGS, dir_fd=STORE_FD)
        label_fd(session.op, 'store')
        session.fds.insert(0, session.op)
        session.persist(b'before.json', json.dumps([change.observed for change in changes], separators=(',', ':')).encode())
        session.persist(b'request.json', json.dumps(request, separators=(',', ':')).encode())
        session.journal('prepared', walk=WALK['mode'], paths=[change.path for change in changes], fs=fs_class,
                        queueLimit=queue_limit, preserveModes=[change.preserve for change in changes])
        return run_effects(session, changes, root_chain, root_labels)
    finally:
        session.close()


def arm(session, changes, root_chain, root_labels):
    session.monitor = Monitor()
    session.monitor.add_chain(root_chain, root_labels)
    session.op_wd = session.monitor.watch(session.op, 'store', names=True, store=True)
    for change in changes:
        depth = len(change.chain)
        labels = root_labels + [change.label(position + 1) for position in range(depth)]
        user = {change.missing[0]} if change.missing else {change.leaf}
        session.monitor.add_chain(root_chain + change.chain, labels, user)
        label_fd(change.parent, change.label(depth))
        FD_LABELS[('key', change.parent)] = b'/'.join(change.parts[:depth])


def refuse_journaled(session, code, evidence=None):
    session.journal('refused', code=code, evidence=(evidence or [])[:20])
    return {'exit': 1, 'code': code, 'state': 'refused', 'walk': WALK['mode']}


def apply_step(session, name, change, action):
    CONTEXT.update(step=name, index=change.index)
    action()
    barrier('after', name, change.index)
    session.monitor.check('apply')
    barrier('checked', name, change.index)


def run_effects(session, changes, root_chain, root_labels):
    try:
        arm(session, changes, root_chain, root_labels)
        session.monitor.check('apply')
    except (Failure, Refusal, OSError) as exc:
        evidence = session.monitor.evidence if session.monitor else []
        code = 'relocated_before_write' if evidence else getattr(exc, 'code', 'watcher_unavailable')
        return refuse_journaled(session, code, evidence)
    for change in changes:
        if change.missing:
            continue
        try:
            again = read_entry(change.parent, change.leaf)
        except (OSError, Refusal):
            return refuse_journaled(session, 'content_changed')
        if not content_equal(again, change.observed) or again.get('ino') != change.observed.get('ino'):
            return refuse_journaled(session, 'content_changed')
    # Prove same-filesystem no-replace rename and descriptor hard links in the store before touching live paths.
    try:
        session.persist(b'probe-a', b'')
        sys_rename(session.op, b'probe-a', session.op, b'probe-b')
        probe = os.open(b'probe-b', O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=session.op)
        try:
            sys_link(probe, session.op, b'probe-c')
            births = identity(probe)[2]
        finally:
            os.close(probe)
        store_unlink(session.op, b'probe-b')
        store_unlink(session.op, b'probe-c')
        session.monitor.drain()
    except OSError:
        return refuse_journaled(session, 'atomic_rename_unavailable')
    if births is None:
        return refuse_journaled(session, 'identity_unavailable')
    created = {}
    try:
        for change in changes:
            create_parents(session, change, root_chain, root_labels, created)
            if change.after['type'] != 'absent':
                apply_step(session, 'temp', change, lambda c=change: create_temp(session, c))
            if change.before['type'] != 'absent':
                apply_step(session, 'displace', change, lambda c=change: displace(session, c))
                apply_step(session, 'preserve', change, lambda c=change: preserve(session, c))
            if change.after['type'] != 'absent':
                apply_step(session, 'publish', change, lambda c=change: publish(session, c))
        for change in changes:
            if change.displaced:
                apply_step(session, 'capture', change, lambda c=change: capture(session, c))
        CONTEXT.update(step='complete', index=None)
        barrier('final', 'complete', None)
        rescued = final_reread(session)
        checked_at = time.monotonic_ns()
        session.monitor.check('apply')
        attribute_all(session)
        if rescued or session.rescued:
            raise Failure('content_rescued')
        if session.contested:
            raise Failure('private_name_contested')
        if session.preserved:
            raise Failure('foreign_at_name')
    except (Failure, Refusal, OSError) as exc:
        if not session.effects:
            return refuse_journaled(session, getattr(exc, 'code', 'io_error'))
        return undo(session, changes, exc)
    inodes = []
    for change in changes:
        if change.after['type'] != 'absent':
            info = os.fstat(change.created_fd)
            inodes.append({'path': change.path, 'ino': info.st_ino, 'ctimeNs': str(info.st_ctime_ns)})
    session.journal('complete', inodes=inodes, checkedAt=checked_at)
    for item in session.retired:
        os.close(item['rfd'])
    session.retired = []
    # Store-only housekeeping after completion: the before-images stay in before.json.
    for change in changes:
        try:
            if change.preserve == 'link' and lstat_at(session.op, b'orig-%d' % change.index) is not None:
                store_unlink(session.op, b'orig-%d' % change.index)
        except OSError:
            pass
        close_quiet(change.created_fd, change.fd_b)
        change.created_fd = change.fd_b = None
    return {'exit': 0, 'code': 'applied', 'state': 'applied', 'walk': WALK['mode'], 'inodes': inodes,
            'deleted': [change.path for change in changes if change.after['type'] == 'absent']}


def create_parents(session, change, root_chain, root_labels, created):
    if not change.missing:
        return
    current = change.parent
    depth = len(change.chain)
    for offset, part in enumerate(change.missing):
        key = b'/'.join(change.parts[:depth + offset + 1])
        if key not in created:
            apply_step(session, 'mkdir', change,
                       lambda parent=current, name=part, dir_key=key: mkdir_private(session, change, parent, name,
                                                                                   dir_key, created))
        current = created[key]
        chain = root_chain + change.chain + [created[b'/'.join(change.parts[:depth + i + 1])] for i in range(offset + 1)]
        labels = root_labels + [change.label(position + 1) for position in range(len(chain) - len(root_chain))]
        last = offset == len(change.missing) - 1
        user = {change.leaf} if last else {change.missing[offset + 1]}
        session.monitor.add_chain(chain, labels, user)
    change.parent = current


def mkdir_private(s, change, parent, name, dir_key, created):
    """MKDIR_PRIVATE: create the directory under a fresh private name in the live parent, verify, then PLACE it."""
    parent_key = dir_key.rsplit(b'/', 1)[0] if b'/' in dir_key else b''
    pn = s.new_name(b'dir', change, parent, parent_key, role='dir')
    n = s.intent('mkdir', change, dir=b64(parent_key), dst=b64(pn.name), key=b64(dir_key))
    barrier('before', 'mkdir', change.index, op='mkdir', name=pn.name, dst=name)
    s.monitor.drain()
    try:
        sys_mkdir(parent, pn.name)
    except FileExistsError as exc:
        s.journal('outcome', n=n, op='mkdir', index=change.index, errno=exc.errno)
        raise Failure('private_name_contested', exc.errno) from exc
    barrier('renamed', 'mkdir', change.index, op='mkdir', name=pn.name)
    try:
        dfd = os.open(pn.name, DIR_FLAGS, dir_fd=parent)
    except OSError as exc:
        # r6 P5: D vanished or is not a directory any more: never adopted, contested, the run fails.
        s.monitor.drain()
        pn.arrival = s.monitor.claim_create(pn.wd, pn.name) if s.monitor.log else None
        s.journal('outcome', n=n, op='mkdir', index=change.index, errno=exc.errno, ok=False)
        s.contest(change, pn, False, 'not_adopted_%s' % errno.errorcode.get(exc.errno, exc.errno))
        raise Failure('private_name_contested', exc.errno) from exc
    s.fds.append(dfd)
    ident = identity(dfd)
    s.monitor.drain()
    pn.arrival = s.monitor.claim_create(pn.wd, pn.name)
    clean, events = s.monitor.attribution(pn)
    if not clean or anchor_of(dfd) != s.anchor:
        s.journal('outcome', n=n, op='mkdir', index=change.index, identity=list(ident), ok=False)
        s.contest(change, pn, False, 'second_arrival_or_departure', events)
        raise Failure('private_name_contested')
    record = {'parent': parent, 'parentKey': parent_key, 'name': name, 'D': pn.name, 'key': dir_key, 'id': ident,
              'fd': dfd, 'placed': False, 'index': change.index}
    change.created_dirs.append(record)
    s.journal('created', step='mkdir', index=change.index, identity=list(ident), name=b64(pn.name), dir=b64(dir_key))
    s.journal('outcome', n=n, op='mkdir', index=change.index, identity=list(ident), ok=True)
    label_fd(dfd, b64(dir_key))
    FD_LABELS[('key', dfd)] = dir_key
    record['wd'] = s.monitor.watch(dfd, b64(dir_key), names=True)
    created[dir_key] = dfd
    outcome = place(s, change, parent, pn.name, parent, name, ident, None, role='dir', src_pn=pn, isdir=True,
                    dir_wd=record['wd'])
    if outcome[0] != 'placed':
        raise Failure('foreign_at_name')
    os.close(outcome[1])
    record['placed'] = True


def create_temp(s, change):
    staged, fd, ident = s.stage(change, 'temp', change.after)
    change.created_fd = fd
    change.created_id = ident
    change.created_ids.add(ident)
    pn = s.new_name(b'tmp', change, change.parent, change.dirkey)
    change.temp = pn
    outcome = place(s, change, s.op, staged, change.parent, pn.name, ident, change.after, role='temp', dst_pn=pn)
    if outcome[0] != 'placed':
        raise Failure('foreign_at_name')
    os.close(outcome[1])


def displace(s, change):
    kind = b'bak' if change.after['type'] != 'absent' else b'tra'
    result = seize(s, change, change.parent, change.leaf, kind, original_id(change), change.observed, role='leaf')
    if result[0] == 'absent':
        raise Failure('relocated_during_write', errno.ENOENT)
    change.displaced = True
    if result[0] == 'mismatch':
        raise Failure('content_changed' if result[1] == 'content_changed' else 'foreign_at_name')
    _ok, pn, fd, rfd, _snap, _n = result
    close_quiet(rfd)
    change.fd_b = fd
    change.backup = pn


def preserve(s, change):
    """PRESERVE: link mode links the verified original into the store; copy mode creates no store entry."""
    if change.preserve == 'link':
        name = b'orig-%d' % change.index
        n = s.intent('preserve', change, mode='link', name=name.decode())
        try:
            sys_link(change.fd_b, s.op, name)
        except PermissionError as exc:
            s.journal('outcome', n=n, op='preserve', index=change.index, errno=exc.errno)
            raise Failure('preserve_denied', exc.errno) from exc
        except FileNotFoundError as exc:
            # r6 P5: the original has no name left (a robot removed B): original missing; the bytes stay
            # recoverable from before.json. No switch of mode.
            s.journal('outcome', n=n, op='preserve', index=change.index, errno=exc.errno)
            raise Failure('original_missing', exc.errno) from exc
        except OSError as exc:
            s.journal('outcome', n=n, op='preserve', index=change.index, errno=exc.errno)
            raise Failure('preserve_failed', exc.errno) from exc
        sync_dir(s.op)
        barrier('linked', 'preserve', change.index, op='preserve')
        if not same_identity(stat_id(s.op, name), original_id(change)):
            raise Failure('preserve_mismatch')
        s.monitor.drain()
        s.journal('preserve', index=change.index, mode='link', identity=list(original_id(change)))
        return
    s.intent('preserve', change, mode='copy')
    s.journal('preserve', index=change.index, mode='copy',
              sha256=sha256(decode(change.observed['data'])) if change.observed.get('data') else None)


def publish(s, change):
    pn = change.temp
    outcome = place(s, change, change.parent, pn.name, change.parent, change.leaf, change.created_id, change.after,
                    role='temp', src_pn=pn)
    if outcome[0] != 'placed':
        raise Failure('foreign_at_name', outcome[1] if outcome[0] == 'blocked' else None)
    os.close(outcome[1])


def capture(s, change):
    outcome = retire(s, change, change.parent, change.backup.name, original_id(change), change.observed,
                     role='backup')
    if outcome != 'removed':
        raise Failure('private_name_contested' if outcome == 'contested' else 'foreign_at_name')


# --------------------------------------------------------------------------------------------- undo / reconcile

def identity_class(change, ident):
    if ident is None:
        return None
    if same_identity(ident, original_id(change)):
        return 'original'
    if any(same_identity(ident, item) for item in change.created_ids):
        return 'created'
    if any(same_identity(ident, item) for item in change.restore_ids):
        return 'restored'
    return 'foreign'


def reconcile(s, change, parent, mode, sweep=False):
    """Return one path to its before-image through `parent` with the primitives only.

    The statx snapshot is a hint; every action re-verifies through SEIZE or PLACE, so a wrong hint leads to a
    GIVE_BACK, never to a deletion. With sweep=True (paths an earlier run settled) only provably redundant private
    names are retired and the leaf is never touched."""
    original = original_id(change)
    image = before_image(change)
    store_name = b'orig-%d' % change.index
    unstable = False
    try:
        for _attempt in range(256):
            hidden = None
            if os.fstat(parent).st_nlink == 0:
                return {'status': 'incomplete', 'reason': 'parent_removed', 'errno': errno.ENOENT}
            leaf = stat_id(parent, change.leaf)
            leaf_class = identity_class(change, leaf)
            live = []
            for pn in change.entry_names():
                if pn.name in s.handled:
                    continue
                ident = stat_id(parent, pn.name)
                if ident is not None:
                    live.append((pn, ident, identity_class(change, ident)))
            stored = stat_id(s.op, store_name) if change.preserve == 'link' else None
            stored_original = same_identity(stored, original)
            action = None
            # A foreign entry at a bak/tra/ret name goes back to its user-visible source, no-replace (recovery, r6;
            # undo only for one our own crashed seize carried there). It is never left hidden.
            pending = [item for item in live if item[2] in ('foreign', None) and item[0].kind in (b'bak', b'tra', b'ret')
                       and (item[0].pending_seize or mode == 'recover') and visible_src(change, item[0]) is not None]
            created_live = [item for item in live if item[2] == 'created']
            restored_live = [item for item in live if item[2] == 'restored']
            original_live = [item for item in live if item[2] == 'original']
            if pending and not sweep:
                pn = pending[0][0]
                give_back(s, change, parent, pn, visible_src(change, pn), 'foreign_at_private_name')
                continue
            if created_live:
                pn, ident, _ = created_live[0]
                action = retire(s, change, parent, pn.name, ident, change.after, role=role_of(pn))
                hidden = pn
            elif leaf_class == 'created' and not sweep:
                action = retire(s, change, parent, change.leaf, leaf, change.after, role='leaf')
            elif restored_live:
                pn, ident, _ = restored_live[0]
                action = retire(s, change, parent, pn.name, ident, restored_image(change), role='restored')
                hidden = pn
            elif leaf_class == 'restored' and original_live and not sweep:
                action = retire(s, change, parent, change.leaf, leaf, restored_image(change), role='restored')
            elif leaf_class == 'original' and original_live:
                pn = original_live[0][0]
                action = retire(s, change, parent, pn.name, original, image, role='backup')
                hidden = pn
            elif leaf_class == 'original' and stored_original:
                store_unlink(s.op, store_name)
                sync_dir(s.op)
                continue
            elif sweep:
                return verify_sweep(s, change, live)
            elif leaf is None and original_live:
                pn = original_live[0][0]
                result = place(s, change, parent, pn.name, parent, change.leaf, original, image, role='backup',
                               src_pn=pn)
                action = placed(change, result)
            elif leaf is None and stored_original:
                result = place(s, change, s.op, store_name, parent, change.leaf, original, image, role='store')
                action = placed(change, result)
            elif leaf is None and change.displaced and not change.restored and image is not None:
                if os.fstat(parent).st_nlink == 0:
                    return {'status': 'incomplete', 'reason': 'parent_removed', 'errno': errno.ENOENT}
                if mode != 'recover':
                    return {'status': 'unverified', 'reason': 'original_missing'}
                action = restore_bytes(s, change, parent)
            else:
                result = verify_path(s, change, parent, leaf, live, mode)
                if result is None:
                    continue
                return result
            if action == 'unstable':
                unstable = True
            if action in ('removed', 'absent', 'placed', 'blocked', 'unstable'):
                if mode == 'recover':
                    s.monitor.check('recover')
                continue
            if action == 'content_changed' and mode == 'recover' and hidden is not None \
                    and visible_src(change, hidden) is not None and stat_id(parent, hidden.name) is not None:
                # r6: an edited entry found at a hidden name goes back to its user-visible source, no-replace.
                give_back(s, change, parent, hidden, visible_src(change, hidden), 'content_changed')
            return {'status': 'unverified', 'reason': action}
        if unstable and stat_id(parent, change.leaf) is not None:
            # r6 V3: still unstable after the bound: the entry stays where it is, reported.
            s.preserve_record(change, change.leaf, 'content_changed')
        return {'status': 'unverified', 'reason': 'reconcile_unstable'}
    except OSError as exc:
        if exc.errno == errno.ENOENT and os.fstat(parent).st_nlink == 0:
            return {'status': 'incomplete', 'reason': 'parent_removed', 'errno': exc.errno}
        return {'status': 'unverified', 'reason': 'io_error', 'errno': exc.errno}
    except Failure as exc:
        if mode == 'recover' and exc.code == 'relocated_during_recovery':
            raise
        return {'status': 'unverified', 'reason': exc.code}
    except Refusal as exc:
        return {'status': 'unverified', 'reason': exc.code}


def visible_src(change, pn):
    """Follow a private name's journaled seize source to the user-visible name it came from (None for a temp)."""
    seen = set()
    current = pn
    while current is not None and current.name not in seen:
        seen.add(current.name)
        src = current.src
        if src is None:
            return None
        if not (src.startswith(b'.ploinky-') and src[9:12] in KINDS):
            return src
        current = change.names.get(src)
    return None


def role_of(pn):
    return {b'tmp': 'temp', b'bak': 'backup', b'tra': 'backup', b'ret': 'retired'}.get(pn.kind, 'private')


def placed(change, result):
    if result[0] == 'placed':
        os.close(result[1])
        change.restored = True
        return 'placed'
    if result[0] == 'unstable':
        # r6 V3: an unstable read never counts as restored; reconcile looks again within its bound.
        return 'unstable'
    if result[0] == 'blocked':
        return 'blocked'
    return 'placed_entry_changed'


def verify_sweep(s, change, live):
    if any(item[2] == 'foreign' for item in live):
        return {'status': 'unverified', 'reason': 'foreign_artifact'}
    return {'status': 'settled'}


def verify_path(s, change, parent, leaf, live, mode):
    if live:
        return {'status': 'unverified', 'reason': 'foreign_artifact'}
    if not change.displaced or change.observed['type'] == 'absent':
        return {'status': 'settled'}
    fd = None
    snap = None
    try:
        fd = os.open(change.leaf, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
        ok, rfd, snap = check_content(fd, image_for(change, leaf))
        close_quiet(rfd)
    except OSError:
        ok = False
    finally:
        close_quiet(fd)
    if not ok and (snap or {}).get('unstable') and mode != 'apply':
        return None  # Amendments r5: look again within the reconcile bound.
    if same_identity(leaf, original_id(change)) and ok:
        return {'status': 'settled'}
    if same_identity(leaf, original_id(change)) and not change.restored:
        # r6 V3: the original's inode at the leaf with other bytes stays there, reported; never settled.
        s.preserve_record(change, change.leaf, 'content_changed')
        return {'status': 'unverified', 'reason': 'leaf_conflict'}
    if mode == 'recover':
        return {'status': 'settled'} if ok else {'status': 'unverified', 'reason': 'leaf_conflict'}
    if change.restored and (leaf is None or not same_identity(leaf, change.created_id)):
        return {'status': 'settled', 'note': 'moved_after_restore'}
    return {'status': 'unverified', 'reason': 'leaf_conflict'}


def restored_image(change):
    """The before-image as rebuilt by the helper: permission bits only (r6), never setuid/setgid/sticky."""
    image = dict(change.observed)
    if image.get('type') == 'file':
        image['actualMode'] = image.get('actualMode', image.get('mode')) & 0o777
    return image


def image_for(change, ident):
    """Expected content of an entry by its identity: a rebuilt copy carries the masked mode."""
    if ident is not None and any(same_identity(ident, item) for item in change.restore_ids):
        return restored_image(change)
    return change.observed


def restore_bytes(s, change, parent):
    """Explicit recovery only: rebuild the original from the protected before-image, staged in the store."""
    image = restored_image(change)
    staged, fd, ident = s.stage(change, 'restore', image)
    os.close(fd)
    change.restore_ids.add(ident)
    result = place(s, change, s.op, staged, parent, change.leaf, ident, image, role='staged')
    if result[0] == 'blocked' and lstat_at(s.op, staged) is not None:
        # The leaf was taken meanwhile: the staged copy is ours and private, so it is discarded in the store.
        store_unlink(s.op, staged)
        s.journal('removed', index=change.index, identity=list(ident))
    return placed(change, result)


def remove_created_dirs(s, dirs, mode):
    """RETIRE every directory we created, newest first. rmdir never removes foreign contents."""
    problems = []
    for item in reversed(dirs):
        parent = item['parent']
        change = s.changes[item['index']]
        name = item['name'] if item['placed'] else item['D']
        CONTEXT.update(step=CONTEXT['step'], index=item['index'])
        try:
            ident = stat_id(parent, name)
            if ident is None and item['placed'] and stat_id(parent, item['D']) is not None:
                name, ident = item['D'], stat_id(parent, item['D'])
            if ident is None or not same_identity(ident, item['id']):
                if os.fstat(parent).st_nlink == 0 or ident is None:
                    continue
                problems.append({'dir': b64(item['key']), 'reason': 'foreign_at_name'})
                continue
            dir_wd, dir_fd = item.get('wd'), item.get('fd')
            if dir_wd is None:
                # Recovery: a watch armed on the created directory during the fresh walk sees our own self-events.
                for wd, entry in s.monitor.watches.items():
                    if same_identity(identity(entry['fd']), item['id']):
                        dir_wd, dir_fd = wd, entry['fd']
                        break
            outcome = retire(s, change, parent, name, item['id'], None, isdir=True, role='dir',
                             dir_wd=dir_wd, dir_fd=dir_fd)
            if outcome not in ('removed', 'absent'):
                problems.append({'dir': b64(item['key']), 'reason': outcome})
        except OSError as exc:
            if exc.errno == errno.ENOENT and os.fstat(parent).st_nlink == 0:
                continue
            problems.append({'dir': b64(item['key']), 'errno': exc.errno})
        except Failure as exc:
            problems.append({'dir': b64(item['key']), 'reason': exc.code})
    return problems


def run_records(s):
    return {'contested': s.contested, 'preserved': s.preserved, 'rescued': s.rescued,
            'unattributed': s.unattributed, 'retiredUnreread': s.unread}


def undo(session, changes, exc):
    monitor = session.monitor
    try:
        monitor.drain()
        monitor.evidence.extend(monitor.user_events())
        monitor.ancestry()
    except OSError:
        monitor.evidence.append({'event': 'ancestry_unavailable'})
    code = 'relocated_during_write' if monitor.evidence else getattr(exc, 'code', 'writer_io_error')
    err = getattr(exc, 'err', None) if isinstance(exc, (Failure, Refusal)) else getattr(exc, 'errno', None)
    failed = changes[CONTEXT['index']].path if isinstance(CONTEXT['index'], int) else None
    step = CONTEXT['step']
    session.journal('recovery_required', code=code, step=step, index=CONTEXT['index'], path=failed, errno=err,
                    evidence=monitor.evidence[:20], evidenceCount=len(monitor.evidence))
    CONTEXT.update(mode='undo', step='undo')
    session.mode = 'undo'
    results = []
    for change in reversed(changes):
        CONTEXT.update(index=change.index)
        barrier('undo', 'reconcile', change.index)
        result = reconcile(session, change, change.parent, 'undo')
        result.update(index=change.index, path=change.path)
        results.append(result)
        if result['status'] == 'settled':
            session.journal('path_settled', index=change.index)
    dirs = remove_created_dirs(session, [item for change in changes for item in change.created_dirs], 'undo')
    try:
        session.clean_staging()
    except OSError as cleanup_error:
        dirs.append({'staging': True, 'errno': cleanup_error.errno})
    residual = []
    for change in changes:
        if change.created_fd is not None:
            links = os.fstat(change.created_fd).st_nlink
            if links:
                residual.append({'index': change.index, 'path': change.path, 'nlink': links})
            os.close(change.created_fd)
            change.created_fd = None
        close_quiet(change.fd_b)
        change.fd_b = None
    CONTEXT.update(index=None)
    barrier('final', 'undo', None)
    rescued = final_reread(session)
    monitor.drain()
    monitor.notes.extend(monitor.user_events())
    settle_lost(session)
    attribute_all(session)
    states = {result['status'] for result in results}
    problem = 'unverified' in states or dirs or session.contested or session.preserved or monitor.lost or rescued \
        or session.rescued
    outcome = 'unverified' if problem else 'incomplete' if 'incomplete' in states else 'verified'
    unresolved = [result for result in results if result['status'] != 'settled']
    notes = [{'index': result['index'], 'path': result['path'], 'note': result['note']} for result in results if result.get('note')]
    notes += [{'path': None, 'note': 'user_event', **item} for item in monitor.notes[:20]]
    session.journal('undo_' + outcome, code=code, step=step, errno=err, paths=[c.path for c in changes],
                    unresolved=unresolved, dirs=dirs, residual=residual, notes=notes, **run_records(session))
    return {'exit': 4, 'code': code, 'state': 'recovery-required', 'undo': outcome, 'step': step, 'errno': err,
            'path': failed, 'paths': [c.path for c in changes], 'unresolved': unresolved, 'dirs': dirs,
            'residual': residual, 'notes': notes, 'evidence': monitor.evidence[:20], 'walk': WALK['mode'],
            **run_records(session)}


# ---------------------------------------------------------------------------------------------------- recovery

class TornJournal(Exception):
    def __init__(self, length, terminated):
        super().__init__('journal_torn')
        self.length = length
        self.terminated = terminated


def parse_journal(data):
    """Parse the append-only journal (F4, N5).

    The last non-empty line is torn if it is unterminated or does not parse. One or more consecutive non-JSON lines
    directly followed by a `journal_torn` record are skipped; any other non-JSON line is corruption."""
    lines = data.split(b'\n')
    tail = lines.pop()
    if tail.strip():
        try:
            json.loads(tail)
        except ValueError:
            pass
        raise TornJournal(len(tail), False)
    content = [line for line in lines if line.strip()]
    if content:
        try:
            json.loads(content[-1])
        except ValueError as exc:
            raise TornJournal(len(content[-1]), True) from exc
    entries = []
    pending = False
    for line in content:
        try:
            entry = json.loads(line)
        except ValueError:
            pending = True
            continue
        if pending and entry.get('event') != 'journal_torn':
            raise Refusal('invalid_recovery_journal')
        pending = False
        entries.append(entry)
    return entries


def load_operation(session, request):
    saved = json.loads(session.load(b'request.json'))
    images = json.loads(session.load(b'before.json'))
    entries = parse_journal(session.load(b'journal.jsonl'))
    if saved.get('operationId') != request['operationId'] or saved.get('checkoutPath') != request.get('checkoutPath'):
        raise Refusal('invalid_recovery_journal')
    changes = parse_changes(saved, session.op_name)
    if len(images) != len(changes):
        raise Refusal('invalid_recovery_journal')
    for change, image in zip(changes, images):
        change.observed = image
    state = {'settled': set(), 'dirs': [], 'created': {}, 'removed': set(), 'intents': {}, 'outcomes': set(),
             'sticky': {}, 'acknowledged': set(), 'unattributedRefs': set(), 'ids': [], 'entries': entries, 'maxN': 0,
             'unreadRefs': set(), 'lossNames': set(), 'covered': set(), 'unlinkOutcomes': {}}
    by_name = {}
    for entry in entries:
        event = entry.get('event')
        if event == 'prepared':
            for change, mode in zip(changes, entry.get('preserveModes') or []):
                change.preserve = mode
        if isinstance(entry.get('id'), str):
            state['ids'].append(entry['id'])
        if event in ('name_contested', 'unattributed', 'content_rescued', 'retired_unreread'):
            if event != 'name_contested' or entry.get('lossPossible'):
                state['sticky'][entry['id']] = entry
            if event == 'unattributed':
                state['unattributedRefs'].add(entry.get('ref'))
            if event == 'retired_unreread':
                state['unreadRefs'].add(entry.get('ref'))
            if event == 'name_contested' and entry.get('lossPossible'):
                state['lossNames'].add(entry.get('name'))
        if event == 'final_reread':
            state['covered'].update(entry.get('refs') or [])
        if isinstance(entry.get('n'), int):
            state['maxN'] = max(state['maxN'], entry['n'])
        if event == 'loss_acknowledged':
            state['acknowledged'].update(entry.get('ids') or [])
        if event == 'outcome' and 'n' in entry:
            state['outcomes'].add(entry['n'])
            failed = state.get('displaceIntents', {}).get(entry['n'])
            if failed is not None and entry.get('op') == 'seize' and entry.get('errno') in (errno.ENOENT, errno.EEXIST):
                failed.displaced = False
            if entry.get('op') in ('unlink', 'rmdir') and entry.get('identity'):
                state['removed'].add(tuple(entry['identity']))
            if entry.get('op') in ('unlink', 'rmdir') and 'errno' not in entry:
                state['unlinkOutcomes'][entry['n']] = entry
        if event == 'removed' and entry.get('identity'):
            state['removed'].add(tuple(entry['identity']))
        index = entry.get('index')
        change = changes[index] if isinstance(index, int) and 0 <= index < len(changes) else None
        if not change:
            continue
        if event == 'path_settled':
            state['settled'].add(index)
        elif event == 'created':
            ident = tuple(entry['identity'])
            if entry.get('step') == 'temp':
                change.created_ids.add(ident)
                change.created_id = ident
                state['created'][ident] = change
            elif entry.get('step') == 'restore':
                change.restore_ids.add(ident)
            elif entry.get('step') == 'mkdir':
                dir_key = decode(entry['dir'])
                record = {'key': dir_key, 'id': ident, 'index': index, 'D': decode(entry['name']), 'placed': False}
                state['dirs'].append(record)
                by_name[record['D']] = record
        elif event == 'intent':
            state['intents'][entry.get('n')] = entry
            op = entry.get('op')
            if op == 'seize' and entry.get('step') == 'displace':
                change.displaced = True
                state.setdefault('displaceIntents', {})[entry.get('n')] = change
            dst = decode(entry['dst']) if isinstance(entry.get('dst'), str) else b''
            if op in ('seize', 'mkdir', 'rescue') or (op == 'place' and dst.startswith(b'.ploinky-')):
                pn = PrivateName(dst, dst[9:12], index, decode(entry.get('dir', '')),
                                 decode(entry['src']) if entry.get('src') else None,
                                 'dir' if op == 'mkdir' or entry.get('role') == 'dir' else 'entry')
                change.names.setdefault(dst, pn)
            if op == 'place' and entry.get('srcdir') == 'live' and decode(entry['src']) in by_name:
                by_name[decode(entry['src'])]['placed'] = True
    for n, entry in state['intents'].items():
        if n in state['outcomes']:
            continue
        change = changes[entry['index']] if isinstance(entry.get('index'), int) else None
        if change is None:
            continue
        if entry.get('op') == 'seize':
            pn = change.names.get(decode(entry['dst']))
            if pn:
                pn.pending_seize = True
        if entry.get('op') in ('unlink', 'rmdir'):
            pn = change.names.get(decode(entry['name']))
            if pn:
                pn.unlink_intent = n
    # r6 V1: an unlink that completed without a clean attribution and without a matching loss contest, and r6 V2:
    # a retired file inode no final_reread covered. Both become sticky records in recover().
    state['unclean'], state['unread'] = [], []
    for n, outcome in state['unlinkOutcomes'].items():
        intent = state['intents'].get(n) or {}
        change = changes[intent['index']] if isinstance(intent.get('index'), int) else None
        if change is None:
            continue
        pn = change.names.get(decode(intent.get('name', '')))
        if pn is None:
            continue
        if outcome.get('clean') is not True and intent.get('name') not in state['lossNames'] \
                and n not in state['unattributedRefs']:
            state['unclean'].append((change, pn, n))
        if outcome.get('op') == 'unlink' and n not in state['covered'] and n not in state['unreadRefs']:
            state['unread'].append((change, pn, n))
    return changes, state


def record_sticky_from_journal(session, state):
    """Journal the sticky records the loaded journal implies (r6 V1, V2) before any decision is taken."""
    for change, pn, n in state['unclean']:
        record = {'id': session.new_id(), 'index': change.index, 'path': change.path, 'name': b64(pn.name),
                  'op': 'unlink' if pn.role == 'entry' else 'rmdir', 'ref': n, 'reason': 'unlink_not_attributed'}
        session.journal('unattributed', **record)
        session.unattributed.append(record)
        state['unattributedRefs'].add(n)
        state['sticky'][record['id']] = dict(record, event='unattributed')
    for change, pn, n in state['unread']:
        record = {'id': session.new_id(), 'index': change.index, 'path': change.path, 'name': b64(pn.name), 'ref': n}
        session.journal('retired_unreread', **record)
        session.unread.append(record)
        state['unreadRefs'].add(n)
        state['sticky'][record['id']] = dict(record, event='retired_unreread')
    state['unclean'], state['unread'] = [], []


def classify_unattributed_all(session, root, changes, reachable=True):
    """r6 CR1/CR3: an unlink or rmdir intent with no outcome whose name is gone, or whose directory cannot be
    reached at all, is unattributed (sticky). Each name is checked in its own journaled directory."""
    for change in changes:
        for pn in change.names.values():
            if not pn.unlink_intent or pn.unlink_intent in session.state['unattributedRefs']:
                continue
            present = False
            if reachable:
                try:
                    fds = walk_key(session, root, pn.dirkey)
                except (OSError, Refusal):
                    fds = None
                if fds is not None:
                    session.fds.extend(fds)
                    present = stat_id(fds[-1] if fds else root, pn.name) is not None
            if present:
                continue
            record = {'id': session.new_id(), 'index': change.index, 'path': change.path, 'name': b64(pn.name),
                      'op': 'unlink' if pn.role == 'entry' else 'rmdir', 'ref': pn.unlink_intent}
            session.journal('unattributed', **record)
            session.unattributed.append(record)
            session.state['unattributedRefs'].add(pn.unlink_intent)


def recover(request):
    op_name = request['operationId'].encode()
    acknowledge = request.get('acknowledge') or []
    if not isinstance(acknowledge, list) or len(acknowledge) > 1000 \
            or not all(isinstance(item, str) and re.fullmatch('L[0-9]{1,9}', item) for item in acknowledge):
        raise Refusal('invalid_writer_request')
    session = Session(request, op_name)
    CONTEXT.update(mode='recover', step='recover', index=None)
    session.mode = 'recover'
    try:
        try:
            session.op = os.open(op_name, DIR_FLAGS, dir_fd=STORE_FD)
        except FileNotFoundError as exc:
            raise Refusal('unknown_operation', exc.errno) from exc
        label_fd(session.op, 'store')
        session.fds.append(session.op)
        # From here on the operation exists: nothing below may answer "refused".
        if lstat_at(session.op, b'journal.jsonl') is None:
            session.journal('recovery_complete', reason='no_effects')
            return {'exit': 0, 'code': 'settled', 'state': 'settled', 'terminal': 'no_effects'}
        try:
            changes, state = load_operation(session, request)
        except TornJournal as torn:
            # The repair is the first write of this run: one write_all and one fsync.
            prefix = b'' if torn.terminated else b'\n'
            session.write_journal(prefix + session.lines(('journal_torn', {'length': torn.length})))
            return recovery_result(session, 'unverified', [{'status': 'unverified', 'reason': 'journal_torn'}],
                                   'load_journal')
        except (Refusal, OSError, ValueError, KeyError, TypeError) as exc:
            reason = getattr(exc, 'code', 'invalid_recovery_journal')
            return recovery_result(session, 'unverified', [{'status': 'unverified', 'reason': reason,
                                                            'errno': getattr(exc, 'errno', None)}], 'load_journal')
        session.changes = changes
        session.state = state
        numbers = [int(item[1:]) for item in state['ids'] if re.fullmatch('L[0-9]+', item)]
        session.next_id = max(numbers, default=0) + 1
        session.seq = state['maxN']
        if acknowledge:
            unknown = [item for item in acknowledge if item not in state['sticky']]
            if unknown:
                return {'exit': 4, 'code': 'acknowledge_refused', 'state': 'recovery-required', 'unknown': unknown,
                        **sticky_lists(state)}
            record_sticky_from_journal(session, state)
            session.journal('loss_acknowledged', ids=acknowledge)
            state['acknowledged'].update(acknowledge)
        record_sticky_from_journal(session, state)
        open_ids = unacknowledged(state)
        terminal = [entry['event'] for entry in state['entries'] if entry.get('event') in ('complete', 'refused',
                                                                                             'recovery_complete')]
        if terminal:
            if open_ids:
                session.journal('recovery_unverified', step='sticky', unacknowledged=open_ids)
                return {'exit': 4, 'code': 'recovery_unverified', 'state': 'recovery-required', 'undo': 'unverified',
                        'step': 'sticky', 'terminal': terminal[-1], **sticky_lists(state)}
            return {'exit': 0, 'code': 'settled', 'state': 'settled', 'terminal': terminal[-1]}
        pending = [change for change in changes if change.index not in state['settled']]
        session.journal('recovery_attempt', pending=[change.index for change in pending])
        return run_recovery(session, request, changes, pending, state)
    finally:
        session.close()


def unacknowledged(state):
    return [item for item in state['sticky'] if item not in state['acknowledged']]


def sticky_lists(state):
    records = list(state['sticky'].values())
    return {'unacknowledged': unacknowledged(state),
            'contested': [r for r in records if r.get('event') == 'name_contested'],
            'unattributed': [r for r in records if r.get('event') == 'unattributed'],
            'rescued': [r for r in records if r.get('event') == 'content_rescued'],
            'retiredUnreread': [r for r in records if r.get('event') == 'retired_unreread']}


def recovery_result(session, outcome, results, step=None, err=None, evidence=None, residual=None):
    unresolved = [result for result in results if result['status'] != 'settled']
    state = getattr(session, 'state', None)
    extra = run_records(session)
    if state is not None:
        for key, event in (('contested', 'name_contested'), ('rescued', 'content_rescued'),
                           ('unattributed', 'unattributed'), ('retiredUnreread', 'retired_unreread')):
            for record in extra[key]:
                if record.get('lossPossible', True):
                    state['sticky'][record['id']] = dict(record, event=event)
        open_ids = unacknowledged(state)
    else:
        open_ids = []
    if outcome == 'complete' and open_ids:
        outcome = 'unverified'
        step = 'sticky'
    session.journal('recovery_' + outcome, step=step, errno=err, unresolved=unresolved, evidence=(evidence or [])[:20],
                    residual=residual or [], unacknowledged=open_ids, **extra)
    if outcome == 'complete':
        return {'exit': 0, 'code': 'recovered', 'state': 'recovered', 'walk': WALK['mode'], 'residual': residual or [],
                **extra}
    return {'exit': 4, 'code': 'recovery_' + outcome, 'state': 'recovery-required', 'undo': outcome, 'step': step,
            'errno': err, 'unresolved': unresolved, 'evidence': (evidence or [])[:20], 'walk': WALK['mode'],
            'residual': residual or [], 'unacknowledged': open_ids, **extra,
            **({'sticky': sticky_lists(state)} if state is not None else {})}


def journaled_residual(session, state):
    """Entries we created (journaled before they got a live name) that no run ever proved removed."""
    entries = parse_journal(session.load(b'journal.jsonl'))
    removed = set(state['removed'])
    for entry in entries:
        if entry.get('event') in ('removed', 'outcome') and entry.get('identity') and entry.get('op') in (None, 'unlink', 'rmdir'):
            removed.add(tuple(entry['identity']))
    return [{'index': change.index, 'path': change.path, 'identity': list(ident)}
            for ident, change in state['created'].items() if ident not in removed]


def walk_key(session, root, key):
    return walk(root, key.split(b'/'), session.anchor) if key else []


def arm_recovery(session, root_chain, root_labels, changes):
    session.monitor = Monitor()
    session.monitor.add_chain(root_chain, root_labels)
    session.op_wd = session.monitor.watch(session.op, 'store', names=True, store=True)
    label_fd(root_chain[-1], b64(b''))
    FD_LABELS[('key', root_chain[-1])] = b''


def attach_names(session, change, parent, key):
    for pn in change.names.values():
        if pn.dirkey == key:
            pn.wd = session.monitor.wd_of(parent)
            session.names[pn.name] = pn


def retire_ret_dirs(session, root, changes, state, residual_dirs):
    """r6 CR2: a ret name holding a directory (a crashed RETIRE of a created directory). A matching empty created
    directory is retired; any other empty directory is residual; anything else is preserved. Deepest first."""
    problems = []
    names = [(change, pn) for change in changes for pn in change.names.values() if pn.role == 'dir' and pn.kind == b'ret']
    for change, pn in sorted(names, key=lambda item: -item[1].dirkey.count(b'/') - (1 if item[1].dirkey else 0)):
        try:
            fds = walk_key(session, root, pn.dirkey)
        except (OSError, Refusal):
            continue
        session.fds.extend(fds)
        parent = fds[-1] if fds else root
        session.monitor.watch(parent, b64(pn.dirkey), names=True)
        label_fd(parent, b64(pn.dirkey))
        FD_LABELS[('key', parent)] = pn.dirkey
        pn.wd = session.monitor.wd_of(parent)
        info = lstat_at(parent, pn.name)
        if info is None or pn.name in session.handled:
            continue
        ident = stat_id(parent, pn.name)
        empty = False
        if stat.S_ISDIR(info.st_mode):
            dfd = os.open(pn.name, DIR_FLAGS, dir_fd=parent)
            try:
                empty = not os.listdir(dfd)
            finally:
                os.close(dfd)
        ours = [item for item in state['dirs'] if same_identity(ident, item['id'])]
        session.handled.add(pn.name)
        if empty and ours:
            CONTEXT.update(index=change.index)
            outcome = retire(session, change, parent, pn.name, ours[0]['id'], None, isdir=True, role='dir')
            if outcome not in ('removed', 'absent'):
                problems.append({'dir': b64(pn.name), 'reason': outcome})
        elif empty:
            residual_dirs.append({'index': change.index, 'name': b64(pn.name), 'kind': 'emptyDir'})
        else:
            session.preserve_record(change, pn.name, 'foreign_at_private_name')
    return problems


def run_recovery(session, request, changes, pending, state):
    results = []
    problems = []
    residual_dirs = []
    try:
        session.clean_staging()
        try:
            root_chain, root_labels = open_root(request, session.anchor)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                classify_unattributed_all(session, None, changes, reachable=False)
                results = [{'status': 'incomplete', 'index': c.index, 'path': c.path, 'errno': exc.errno} for c in pending]
                return recovery_result(session, 'incomplete', results, 'fresh_walk', exc.errno,
                                       residual=journaled_residual(session, state))
            raise
        session.fds.extend(root_chain)
        root = root_chain[-1]
        arm_recovery(session, root_chain, root_labels, changes)
        # r6 CR1: before any path is skipped as missing or unreachable, every unfinished unlink is classified.
        classify_unattributed_all(session, root, changes)
        for change in changes:
            stored = stat_id(session.op, b'orig-%d' % change.index)
            if stored is not None and not same_identity(stored, original_id(change)):
                store_unlink(session.op, b'orig-%d' % change.index)
        pending_indexes = {change.index for change in pending}
        for change in changes:
            CONTEXT.update(index=change.index, step='recover' if change.index in pending_indexes else 'sweep')
            try:
                fds, missing = open_parent(root, change, session.anchor)
            except (OSError, Refusal):
                if change.index in pending_indexes:
                    raise
                continue
            session.fds.extend(fds)
            if missing:
                if change.index in pending_indexes:
                    needs_original = change.displaced and change.observed['type'] != 'absent'
                    status = 'incomplete' if needs_original else 'settled'
                    results.append({'status': status, 'index': change.index, 'path': change.path, 'step': 'fresh_walk',
                                    'errno': errno.ENOENT if needs_original else None})
                    if status == 'settled':
                        session.journal('path_settled', index=change.index)
                continue
            parent = fds[-1] if fds else root
            labels = root_labels + [change.label(position + 1) for position in range(len(fds))]
            session.monitor.add_chain(root_chain + fds, labels, {change.leaf})
            label_fd(parent, change.label(len(fds)))
            FD_LABELS[('key', parent)] = change.dirkey
            attach_names(session, change, parent, change.dirkey)
            session.monitor.check('recover')
            barrier('recover', 'reconcile', change.index)
            if change.index in pending_indexes:
                result = reconcile(session, change, parent, 'recover')
            else:
                result = reconcile(session, change, parent, 'recover', sweep=True)
            result.update(index=change.index, path=change.path)
            if change.index in pending_indexes or result['status'] != 'settled':
                results.append(result)
            if result['status'] == 'settled' and change.index in pending_indexes:
                session.journal('path_settled', index=change.index)
                if lstat_at(session.op, b'orig-%d' % change.index) is not None:
                    store_unlink(session.op, b'orig-%d' % change.index)
        CONTEXT.update(step='recover')
        for item in state['dirs']:
            item_change = changes[item['index']]
            parts = item['key'].split(b'/')
            parent_key = b'/'.join(parts[:-1])
            try:
                fds = walk_key(session, root, parent_key)
            except (OSError, Refusal):
                continue
            session.fds.extend(fds)
            parent = fds[-1] if fds else root
            session.monitor.watch(parent, b64(parent_key), names=True, user={parts[-1]})
            label_fd(parent, b64(parent_key))
            FD_LABELS[('key', parent)] = parent_key
            attach_names(session, item_change, parent, parent_key)
            item.update(parent=parent, name=parts[-1])
        for change in changes:
            for pn in change.names.values():
                if pn.role != 'dir' or pn.kind != b'dir':
                    continue
                if any(item['D'] == pn.name for item in state['dirs']):
                    continue
                parent_fds = None
                try:
                    parent_fds = walk_key(session, root, pn.dirkey)
                except (OSError, Refusal):
                    continue
                session.fds.extend(parent_fds)
                parent = parent_fds[-1] if parent_fds else root
                session.monitor.watch(parent, b64(pn.dirkey), names=True)
                pn.wd = session.monitor.wd_of(parent)
                info = lstat_at(parent, pn.name)
                if info is None:
                    continue
                empty = False
                if stat.S_ISDIR(info.st_mode):
                    dfd = os.open(pn.name, DIR_FLAGS, dir_fd=parent)
                    try:
                        empty = not os.listdir(dfd)
                    finally:
                        os.close(dfd)
                session.monitor.drain()
                arrived = any(e['wd'] == pn.wd and e['name'] == pn.name and e['mask'] & ARRIVALS
                              for e in session.monitor.log)
                session.handled.add(pn.name)
                if empty and not arrived:
                    residual_dirs.append({'index': change.index, 'name': b64(pn.name), 'kind': 'emptyDir'})
                else:
                    session.preserve_record(change, pn.name, 'unknown_private_directory')
        problems.extend(retire_ret_dirs(session, root, changes, state, residual_dirs))
        problems.extend(remove_created_dirs(session, [item for item in state['dirs'] if 'parent' in item], 'recover'))
        CONTEXT.update(index=None)
        barrier('final', 'recover', None)
        rescued = final_reread(session)
        session.monitor.check('recover')
        settle_lost(session)
        attribute_all(session)
        if rescued:
            problems.append({'reason': 'content_rescued'})
    except Failure as exc:
        return recovery_result(session, 'unverified', results, 'relocated_during_recovery', exc.err,
                               session.monitor.evidence if session.monitor else [],
                               residual=journaled_residual(session, state))
    except (Refusal, OSError) as exc:
        failure = {'status': 'unverified', 'reason': getattr(exc, 'code', 'io_error'),
                   'errno': getattr(exc, 'err', None) if isinstance(exc, Refusal) else exc.errno}
        return recovery_result(session, 'unverified', results + [failure], 'recovery_walk', failure['errno'],
                               residual=journaled_residual(session, state))
    residual = journaled_residual(session, state) + residual_dirs
    states = {result['status'] for result in results}
    run_problem = session.contested or session.preserved or session.rescued or session.unattributed or session.unread \
        or (session.monitor and session.monitor.lost)
    if 'unverified' in states or problems or run_problem:
        return recovery_result(session, 'unverified', results + ([{'status': 'unverified', 'dirs': problems}]
                                                                if problems else []), residual=residual)
    if 'incomplete' in states:
        first = next(result for result in results if result['status'] == 'incomplete')
        return recovery_result(session, 'incomplete', results, first.get('step', 'restore'), first.get('errno'),
                               residual=residual)
    return recovery_result(session, 'complete', results, residual=residual)


def main(request):
    if not isinstance(request, dict) or request.get('version') != 2 \
            or not re.fullmatch('[a-f0-9]{32}', str(request.get('operationId', ''))):
        raise Refusal('invalid_writer_request')
    kind = request.get('kind')
    if kind == 'recover':
        return recover(request)
    if kind in ('apply', 'dry-run'):
        return apply(request, kind == 'dry-run')
    raise Refusal('invalid_writer_request')


if __name__ == '__main__':
    try:
        try:
            payload = json.load(sys.stdin)
        except ValueError as exc:
            raise Refusal('invalid_writer_request') from exc
        result = main(payload)
    except Refusal as exc:
        result = {'exit': 1, 'code': exc.code, 'state': 'refused', 'errno': exc.err}
    except Exception as exc:  # pylint: disable=broad-except
        result = {'exit': 4, 'code': 'writer_recovery_required', 'state': 'recovery-required', 'undo': 'unverified',
                  'errno': getattr(exc, 'errno', None), 'error': type(exc).__name__}
    sys.stdout.write(json.dumps(result) + '\n')
    sys.stdout.flush()
    sys.exit(result['exit'])
