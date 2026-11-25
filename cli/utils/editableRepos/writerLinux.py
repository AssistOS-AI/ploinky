"""Fixed protocol for controller-owned, journaled live-tree operations (R-19).

writer.mjs opens the operation store and the workspace before this process
starts and passes them as fds 3 and 4. The request on stdin carries only
repository-relative byte paths and typed contents; it cannot select a
descriptor, an executable or a syscall. Every live effect is journaled
(intent before, outcome after) in the protected operation directory, and the
relocation evidence collected by the monitor is sticky for the whole
operation: a directory moved away and back still counts.
"""
import base64
import ctypes
import errno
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
IN_MASK_ADD = 0x20000000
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


def path_parts(value):
    raw = decode(value) if isinstance(value, str) else b''
    parts = raw.split(b'/')
    if not raw or any(part in (b'', b'.', b'..') or b'\0' in part for part in parts):
        raise Refusal('invalid_writer_request')
    if any(part.startswith(b'.ploinky-') and part[9:13] in (b'tmp-', b'bak-', b'tra-', b'rst-') for part in parts):
        raise Refusal('reserved_name')
    return parts


def statx_id(dirfd, name):
    """(dev, ino, birth time in ns or None) of `name` in `dirfd`, or of `dirfd` itself; never follows a symlink.

    The birth time distinguishes an inode number the filesystem reused after the original entry was deleted.
    """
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


def rename_noreplace(srcfd, src, dstfd, dst):
    if not HAVE_RENAMEAT2:
        raise Refusal('atomic_rename_unavailable')
    if LIBC.renameat2(srcfd, src, dstfd, dst, RENAME_NOREPLACE):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def symlink_refusal(parent, name, code):
    """O_DIRECTORY|O_NOFOLLOW reports a symlinked component as ELOOP or ENOTDIR; name it either way."""
    info = lstat_at(parent, name) if code == errno.ENOTDIR else None
    if code == errno.ELOOP or (info is not None and stat.S_ISLNK(info.st_mode)):
        return Refusal('symlink_in_path', code)
    return None


def link_fd(fd, dstfd, name):
    """Hard-link exactly the inode behind `fd`; no name lookup in the source directory is involved."""
    if LIBC.linkat(AT_FDCWD, b'/proc/self/fd/%d' % fd, dstfd, name, AT_SYMLINK_FOLLOW):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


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
        return {'type': 'symlink', 'data': b64(target), 'dev': info.st_dev, 'ino': info.st_ino, 'btime': ident[2]}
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
                'btime': identity(fd)[2]}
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


def same_identity(found, ident):
    """Compare (dev, ino, birth time) triples. Without a birth time no identity is ever proven equal."""
    if found is None or ident is None:
        return False
    found, ident = tuple(found), tuple(ident)
    return len(found) == 3 and found == ident and found[2] is not None


class Monitor:
    """Raw inotify on every directory from the workspace to each pinned parent, plus fd ancestry walks."""

    def __init__(self):
        self.fd = LIBC.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        if self.fd < 0:
            raise Refusal('watcher_unavailable', ctypes.get_errno())
        self.watches = {}
        self.chains = []
        self.expected = []
        self.evidence = []
        self.lost = []
        self.named = True

    def watch(self, fd, label, names=()):
        mask = IN_MOVE_SELF | IN_DELETE_SELF | IN_UNMOUNT | IN_MASK_ADD
        if names:
            mask |= IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO
        wd = LIBC.inotify_add_watch(self.fd, ('/proc/self/fd/%d' % fd).encode(), mask)
        if wd < 0:
            raise Refusal('watcher_unavailable', ctypes.get_errno())
        entry = self.watches.setdefault(wd, {'label': label, 'names': set(), 'fd': fd})
        entry['names'].update(names)
        return wd

    def add_chain(self, chain, labels, names=()):
        for position, fd in enumerate(chain):
            self.watch(fd, labels[position], names if position == len(chain) - 1 else ())
        self.chains.append((chain, labels))

    def wd_of(self, fd):
        ident = identity(fd)
        for wd, entry in self.watches.items():
            if identity(entry['fd']) == ident:
                return wd
        return None

    def expect(self, fd, bit, name):
        self.expected.append((self.wd_of(fd), bit, name))

    def drain(self):
        while True:
            try:
                data = os.read(self.fd, 1 << 16)
            except BlockingIOError:
                break
            offset = 0
            while offset < len(data):
                wd, mask, _cookie, length = struct.unpack_from('iIII', data, offset)
                name = data[offset + 16:offset + 16 + length].split(b'\0', 1)[0]
                offset += 16 + length
                entry = self.watches.get(wd)
                label = entry['label'] if entry else '?'
                if mask & IN_MOVE_SELF:
                    self.evidence.append({'event': 'move_self', 'dir': label})
                if mask & IN_DELETE_SELF:
                    self.evidence.append({'event': 'delete_self', 'dir': label})
                if mask & (IN_UNMOUNT | IN_Q_OVERFLOW | IN_IGNORED):
                    self.lost.append({'mask': mask, 'dir': label})
                if not entry or name not in entry['names']:
                    continue
                for bit, event in NAMED:
                    if not mask & bit:
                        continue
                    if (wd, bit, name) in self.expected:
                        self.expected.remove((wd, bit, name))
                    elif self.named:
                        self.evidence.append({'event': event, 'dir': label, 'name': b64(name)})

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

    def check(self):
        self.drain()
        self.ancestry()
        if self.evidence:
            raise Failure('relocated_during_write')
        if self.lost or self.expected:
            raise Failure('watcher_lost')

    def close(self):
        os.close(self.fd)


def barrier(phase, step, index):
    """Test-only pause point. Active only when writer.mjs passes --step-barrier on argv."""
    if not BARRIER:
        return
    write_all(BARRIER_FD, (json.dumps({'phase': phase, 'step': step, 'index': index}) + '\n').encode())
    reply = b''
    while not reply.endswith(b'\n'):
        chunk = os.read(BARRIER_FD, 64)
        if not chunk:
            raise Failure('barrier_closed')
        reply += chunk


class Change:
    def __init__(self, index, raw, op):
        self.index = index
        if not isinstance(raw, dict):
            raise Refusal('invalid_writer_request')
        self.path = raw.get('path')
        self.parts = path_parts(self.path)
        self.leaf = self.parts[-1]
        self.before = validate_content(raw.get('before'))
        self.after = validate_content(raw.get('after'))
        if content_equal(self.before, self.after):
            raise Refusal('invalid_writer_request')
        self.temp = b'.ploinky-tmp-%s-%d' % (op, index)
        self.old = (b'.ploinky-bak-%s-%d' if self.after['type'] != 'absent' else b'.ploinky-tra-%s-%d') % (op, index)
        self.parent = None
        self.chain = []
        self.missing = []
        self.observed = None
        self.created_dirs = []
        self.created_fd = None
        self.created_id = None
        # Identities journaled before the entry got a live name: our temp entries, and restored copies.
        self.created_ids = set()
        self.restore_ids = set()
        self.displaced = False
        self.displaced_entry = None
        self.restored = False

    def label(self, position):
        return b64(b'/'.join(self.parts[:position]))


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


class Session:
    """Descriptors, monitor and journal shared by one apply or recover run.

    Store rule: only entries this process created in the store, or the original identified by an open descriptor
    (hard-linked through that descriptor), ever enter the operation directory. Nothing is renamed into it by name.
    """

    def __init__(self, request, op_name):
        self.request = request
        self.op_name = op_name
        self.op = None
        self.monitor = None
        self.fds = []
        self.anchor = anchor_of(WORKSPACE_FD)
        self.step = 'prepare'
        self.index = None
        self.effects = False
        # Foreign entries our verified unlink removed in the race window: never part of a verified undo.
        self.foreign_unlinked = []

    def close(self):
        if self.monitor:
            self.monitor.close()
        for fd in reversed(self.fds):
            try:
                os.close(fd)
            except OSError:
                pass

    def journal(self, event, **details):
        fd = os.open(b'journal.jsonl', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=self.op)
        try:
            record = {'event': event, 't': time.monotonic_ns(), **details}
            write_all(fd, (json.dumps(record, separators=(',', ':')) + '\n').encode())
            os.fsync(fd)
        finally:
            os.close(fd)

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

    def effect(self, step, change, action, expected=()):
        """Journal intent, perform one live syscall, journal outcome, then pause (tests only) and verify."""
        self.step, self.index = step, change.index
        self.journal('intent', step=step, index=change.index)
        self.effects = True
        barrier('before', step, change.index)

        def mark():
            # Registered only once our own syscall has succeeded, so a foreign event that arrives first can never
            # consume an expectation meant for ours.
            for fd, bit, name in expected:
                self.monitor.expect(fd, bit, name)

        details = action(mark) or {}
        barrier('done', step, change.index)
        self.journal('outcome', step=step, index=change.index, **details)
        barrier('after', step, change.index)
        self.monitor.check()
        barrier('checked', step, change.index)

    def stage(self, change, step, content, **details):
        """Create a new entry inside the private store and journal its identity before it gets any live name."""
        name = b'stage-%d-%s' % (change.index, os.urandom(6).hex().encode())
        kind = content['type']
        if kind == 'file':
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                         dir_fd=self.op)
        elif kind == 'symlink':
            os.symlink(decode(content['data']), name, dir_fd=self.op)
            fd = os.open(name, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=self.op)
        else:
            os.mkdir(name, 0o755, dir_fd=self.op)
            fd = os.open(name, DIR_FLAGS, dir_fd=self.op)
        ident = identity(fd)
        self.journal('created', step=step, index=change.index, identity=list(ident), staged=name.decode(), **details)
        barrier('staged', step, change.index)
        if kind == 'file':
            write_all(fd, decode(content['data']))
            os.fchmod(fd, content.get('actualMode', content['mode']))
            os.fsync(fd)
        sync_dir(self.op)
        return name, fd, ident

    def remove_owned(self, parent, name, ident, index):
        """Remove one of our own live entries in place. It never enters the store.

        The entry is verified on an open descriptor, re-verified by name, then unlinked. The descriptor's link
        count proves the unlink removed our inode; if a foreign entry took the name in between, that is reported.
        """
        fd = os.open(name, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
        try:
            info = os.fstat(fd)
            if not same_identity(identity(fd), ident):
                raise Failure('foreign_artifact')
            if not same_identity(stat_id(parent, name), ident):
                raise Failure('foreign_artifact')
            if stat.S_ISDIR(info.st_mode):
                os.rmdir(name, dir_fd=parent)
                removed = os.fstat(fd).st_nlink == 0
            else:
                os.unlink(name, dir_fd=parent)
                removed = os.fstat(fd).st_nlink == info.st_nlink - 1
            sync_dir(parent)
            if not removed:
                self.journal('foreign_unlinked', index=index, name=b64(name))
                self.foreign_unlinked.append({'index': index, 'name': b64(name)})
                raise Failure('foreign_unlinked')
            self.journal('removed', index=index, identity=list(ident))
        finally:
            os.close(fd)

    def clean_staging(self):
        """Remove staged entries that never got a live name (a crash between creation and placement)."""
        for name in os.listdir(self.op):
            if not name.startswith('stage-'):
                continue
            raw = name.encode()
            info = lstat_at(self.op, raw)
            ident = stat_id(self.op, raw)
            if info is None or ident is None:
                continue
            if stat.S_ISDIR(info.st_mode):
                os.rmdir(raw, dir_fd=self.op)
            else:
                os.unlink(raw, dir_fd=self.op)
            self.journal('removed', identity=list(ident), staged=name)
        sync_dir(self.op)


def preflight(session, changes, root):
    # Changes under the same parent share one walk, so they all see the same directory even if it moves meanwhile.
    parents = {}
    for change in changes:
        key = tuple(change.parts[:-1])
        if key not in parents:
            parents[key] = open_parent(root, change, session.anchor)
            session.fds.extend(parents[key][0])
        fds, missing = parents[key]
        change.chain = fds
        change.parent = fds[-1] if fds else root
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
        for name in (change.temp, change.old):
            if lstat_at(change.parent, name) is not None:
                raise Refusal('operation_name_in_use')


def apply(request, dry_run):
    op_name = request['operationId'].encode()
    changes = parse_changes(request, op_name)
    if not HAVE_RENAMEAT2:
        raise Refusal('atomic_rename_unavailable')
    session = Session(request, op_name)
    try:
        try:
            root_chain, root_labels = open_root(request, session.anchor)
        except OSError as exc:
            raise Refusal('checkout_missing' if exc.errno == errno.ENOENT else 'io_error', exc.errno) from exc
        session.fds.extend(root_chain)
        # Staged entries leave the store by rename and originals enter it by hard link: one mount is required.
        if anchor_of(STORE_FD) != session.anchor:
            raise Refusal('atomic_rename_unavailable')
        try:
            preflight(session, changes, root_chain[-1])
        except OSError as exc:
            raise Refusal('io_error', exc.errno) from exc
        if dry_run:
            return {'exit': 0, 'code': 'dry_run_ok', 'walk': WALK['mode']}
        try:
            os.mkdir(op_name, 0o700, dir_fd=STORE_FD)
        except FileExistsError as exc:
            raise Refusal('operation_exists', exc.errno) from exc
        sync_dir(STORE_FD)
        session.op = os.open(op_name, DIR_FLAGS, dir_fd=STORE_FD)
        session.fds.insert(0, session.op)
        session.persist(b'before.json', json.dumps([change.observed for change in changes], separators=(',', ':')).encode())
        session.persist(b'request.json', json.dumps(request, separators=(',', ':')).encode())
        session.journal('prepared', walk=WALK['mode'], paths=[change.path for change in changes])
        return run_effects(session, changes, root_chain, root_labels)
    finally:
        session.close()


def arm(session, changes, root_chain, root_labels):
    session.monitor = Monitor()
    session.monitor.add_chain(root_chain, root_labels)
    for change in changes:
        depth = len(change.chain)
        labels = root_labels + [change.label(position + 1) for position in range(depth)]
        names = {change.missing[0]} if change.missing else {change.leaf, change.temp, change.old}
        session.monitor.add_chain(root_chain + change.chain, labels, names)


def refuse_journaled(session, code, evidence=None):
    session.journal('refused', code=code, evidence=(evidence or [])[:20])
    return {'exit': 1, 'code': code, 'state': 'refused', 'walk': WALK['mode']}


def run_effects(session, changes, root_chain, root_labels):
    try:
        arm(session, changes, root_chain, root_labels)
        session.monitor.check()
    except (Failure, Refusal, OSError) as exc:
        evidence = session.monitor.evidence if session.monitor else []
        code = 'relocated_before_write' if evidence else getattr(exc, 'code', 'watcher_unavailable')
        return refuse_journaled(session, code, evidence)
    # Re-read every leaf now that the watches are armed: a change between preflight and arming is refused here.
    for change in changes:
        if change.missing:
            continue
        try:
            again = read_entry(change.parent, change.leaf)
        except (OSError, Refusal):
            return refuse_journaled(session, 'content_changed')
        if not content_equal(again, change.observed) or again.get('ino') != change.observed.get('ino'):
            return refuse_journaled(session, 'content_changed')
    # Prove same-filesystem no-replace rename and descriptor hard links before touching live paths.
    try:
        session.persist(b'probe-a', b'')
        rename_noreplace(session.op, b'probe-a', session.op, b'probe-b')
        probe = os.open(b'probe-b', O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=session.op)
        try:
            link_fd(probe, session.op, b'probe-c')
            births = identity(probe)[2]
        finally:
            os.close(probe)
        os.unlink(b'probe-b', dir_fd=session.op)
        os.unlink(b'probe-c', dir_fd=session.op)
    except OSError:
        return refuse_journaled(session, 'atomic_rename_unavailable')
    if births is None:
        # Without birth times a reused inode number cannot be told from ours, so nothing could be undone safely.
        return refuse_journaled(session, 'identity_unavailable')
    created = {}
    try:
        for change in changes:
            create_parents(session, change, root_chain, root_labels, created)
            if change.after['type'] != 'absent':
                session.effect('temp', change, lambda mark, c=change: create_temp(session, c, mark),
                               [(change.parent, IN_MOVED_TO, change.temp)])
            if change.before['type'] != 'absent':
                session.effect('displace', change, lambda mark, c=change: displace(session, c, mark),
                               [(change.parent, IN_CREATE, change.old), (change.parent, IN_DELETE, change.leaf)])
            if change.after['type'] != 'absent':
                session.effect('publish', change, lambda mark, c=change: publish(session, c, mark),
                               [(change.parent, IN_CREATE, change.leaf), (change.parent, IN_DELETE, change.temp)])
        for change in changes:
            if change.displaced:
                session.effect('capture', change, lambda mark, c=change: capture(session, c, mark),
                               [(change.parent, IN_DELETE, change.old)])
        session.step, session.index = 'complete', None
        barrier('final', 'complete', None)
        # Every rename that returned before this instant has queued its event, so the check below sees it.
        checked_at = time.monotonic_ns()
        session.monitor.check()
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
    # The captured originals were verified by descriptor; the independent before-images stay in before.json.
    # This is private-store housekeeping after completion, so a failure here never changes the outcome.
    for change in changes:
        try:
            if change.displaced and lstat_at(session.op, b'orig-%d' % change.index) is not None:
                os.unlink(b'orig-%d' % change.index, dir_fd=session.op)
        except OSError:
            pass
        if change.created_fd is not None:
            os.close(change.created_fd)
            change.created_fd = None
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

            def make(mark, parent=current, name=part, dir_key=key):
                staged, fd, ident = session.stage(change, 'mkdir', {'type': 'directory'}, dir=b64(dir_key))
                session.fds.append(fd)
                rename_noreplace(session.op, staged, parent, name)
                mark()
                if anchor_of(fd) != session.anchor:
                    raise Failure('cross_device')
                created[dir_key] = fd
                change.created_dirs.append({'parent': parent, 'name': name, 'key': dir_key, 'id': ident})
                sync_dir(parent)
                sync_dir(session.op)
                return {'dir': b64(dir_key), 'identity': list(ident)}

            session.effect('mkdir', change, make, [(current, IN_MOVED_TO, part)])
        current = created[key]
        last = offset == len(change.missing) - 1
        names = {change.leaf, change.temp, change.old} if last else {change.missing[offset + 1]}
        watch_created(session, change, root_chain, root_labels, created, offset, names)
    change.parent = current


def watch_created(session, change, root_chain, root_labels, created, offset, names):
    depth = len(change.chain)
    chain = root_chain + change.chain + [created[b'/'.join(change.parts[:depth + i + 1])] for i in range(offset + 1)]
    labels = root_labels + [change.label(position + 1) for position in range(len(chain) - len(root_chain))]
    session.monitor.add_chain(chain, labels, names)


def create_temp(session, change, mark):
    staged, fd, ident = session.stage(change, 'temp', change.after)
    change.created_fd = fd
    change.created_id = ident
    change.created_ids.add(ident)
    rename_noreplace(session.op, staged, change.parent, change.temp)
    mark()
    sync_dir(change.parent)
    sync_dir(session.op)
    return {'identity': list(ident)}


def relink(session, parent, source, ident, target_dir, target, index, mark=None, on_link=None):
    """Give the descriptor-verified inode at `source` the name `target`, then drop `source`.

    Nothing is renamed by name, so an entry substituted at `source` after the check can never be carried to
    `target`: the new name always refers to exactly the verified inode. The old name is unlinked only after it is
    re-verified, and the descriptor's link count proves which inode lost a name.
    """
    fd = os.open(source, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
    try:
        if not same_identity(identity(fd), ident):
            raise Failure('foreign_artifact')
        link_fd(fd, target_dir, target)
        sync_dir(target_dir)
        if on_link:
            on_link()
        links = os.fstat(fd).st_nlink
        if not same_identity(stat_id(parent, source), ident):
            raise Failure('foreign_artifact')
        barrier('verified', session.step, session.index)
        os.unlink(source, dir_fd=parent)
        sync_dir(parent)
        if os.fstat(fd).st_nlink != links - 1:
            session.journal('foreign_unlinked', index=index, name=b64(source))
            session.foreign_unlinked.append({'index': index, 'name': b64(source)})
            raise Failure('foreign_unlinked')
        if mark:
            mark()
    finally:
        os.close(fd)


def displace(session, change, mark):
    original = original_id(change)

    def linked():
        change.displaced = True

    relink(session, change.parent, change.leaf, original, change.parent, change.old, change.index, mark, linked)
    entry = read_entry(change.parent, change.old)
    change.displaced_entry = entry
    # A concurrent in-place edit between preflight and the link would otherwise be captured as the "original".
    found = (entry.get('dev'), entry.get('ino'), entry.get('btime'))
    if not same_identity(found, original) or not content_equal(entry, change.observed):
        raise Failure('content_changed')
    return {'identity': list(found)}


def publish(session, change, mark):
    relink(session, change.parent, change.temp, change.created_id, change.parent, change.leaf, change.index, mark)
    return {'identity': list(change.created_id)}


def capture(session, change, mark):
    """Move the displaced original out of the live tree without ever admitting an unverified entry to the store."""
    name = b'orig-%d' % change.index
    relink(session, change.parent, change.old, original_id(change), session.op, name, change.index, mark)
    return {'stored': name.decode()}


def original_id(change):
    image = change.observed or {}
    return (image['dev'], image['ino'], image.get('btime')) if 'ino' in image else None


def ours(change, info):
    """One of our temp entries, recognized only by an identity journaled before it had a live name."""
    return info is not None and not same_identity(info, original_id(change)) \
        and any(same_identity(info, ident) for ident in change.created_ids)


def restore_from_name(session, change, parent):
    """Put the original back from its backup name: the leaf gets exactly the descriptor-verified inode."""

    def linked():
        change.restored = True

    relink(session, parent, change.old, original_id(change), parent, change.leaf, change.index, on_link=linked)


def restore_bytes(session, change, parent):
    """Explicit recovery only: rebuild the original from the protected before-image, staged in the store."""
    session.journal('intent', step='restore', index=change.index)
    staged, fd, ident = session.stage(change, 'restore', change.observed)
    os.close(fd)
    change.restore_ids.add(ident)
    try:
        rename_noreplace(session.op, staged, parent, change.leaf)
    except OSError:
        # The leaf was taken meanwhile: the staged copy is ours and private, so it is simply discarded.
        os.unlink(staged, dir_fd=session.op)
        session.journal('removed', index=change.index, identity=list(ident))
        raise
    sync_dir(parent)
    sync_dir(session.op)
    session.journal('outcome', step='restore', index=change.index, identity=list(ident))


def reconcile(session, change, parent, mode):
    """Return one path to its before-image through `parent`, preserving every foreign entry.

    Undo verifies our own effects: displaced originals are back under their name with the same identity, and none
    of our names remain. Explicit recovery may also rebuild an original from the protected before-image.
    """
    original = original_id(change)
    store_name = b'orig-%d' % change.index
    try:
        for _attempt in range(256):
            leaf = stat_id(parent, change.leaf)
            temp = stat_id(parent, change.temp)
            old = stat_id(parent, change.old)
            stored = stat_id(session.op, store_name)
            leaf_original = same_identity(leaf, original)
            try:
                if ours(change, temp):
                    session.remove_owned(parent, change.temp, temp, change.index)
                elif ours(change, leaf):
                    session.remove_owned(parent, change.leaf, leaf, change.index)
                elif leaf is not None and same_identity(old, original) \
                        and any(same_identity(leaf, ident) for ident in change.restore_ids):
                    # An earlier recovery rebuilt the original from bytes; the original itself is back: prefer it.
                    session.remove_owned(parent, change.leaf, leaf, change.index)
                elif leaf_original and same_identity(old, original):
                    # The same original under both names: drop our backup link.
                    session.remove_owned(parent, change.old, original, change.index)
                elif leaf is not None and stored is not None and same_identity(stored, original) \
                        and (leaf_original or any(same_identity(leaf, ident) for ident in change.restore_ids)):
                    os.unlink(store_name, dir_fd=session.op)
                    sync_dir(session.op)
                elif leaf is None and same_identity(old, original):
                    restore_from_name(session, change, parent)
                elif leaf is None and same_identity(stored, original):
                    rename_noreplace(session.op, store_name, parent, change.leaf)
                    change.restored = True
                    sync_dir(parent)
                    sync_dir(session.op)
                elif leaf is None and change.displaced and not change.restored and change.observed['type'] != 'absent':
                    if os.fstat(parent).st_nlink == 0:
                        return {'status': 'incomplete', 'reason': 'parent_removed', 'errno': errno.ENOENT}
                    if mode != 'recover':
                        return {'status': 'unverified', 'reason': 'original_missing'}
                    restore_bytes(session, change, parent)
                    change.restored = True
                else:
                    return verify_path(change, parent, leaf, temp, old, mode)
            except (FileExistsError, FileNotFoundError):
                # A concurrent rename changed the names between our lstat and our syscall: look again.
                if os.fstat(parent).st_nlink == 0:
                    return {'status': 'incomplete', 'reason': 'parent_removed', 'errno': errno.ENOENT}
            except Refusal as exc:
                # A rename of the entry while we read it changes its ctime; that is movement, not new content.
                if exc.code != 'content_changed':
                    raise
            except Failure as exc:
                # A name changed between our check and our descriptor check: the state moved on, look again.
                if exc.code != 'foreign_artifact':
                    raise
            if mode == 'recover':
                session.monitor.check()
        return {'status': 'unverified', 'reason': 'reconcile_unstable'}
    except OSError as exc:
        if exc.errno == errno.ENOENT and os.fstat(parent).st_nlink == 0:
            return {'status': 'incomplete', 'reason': 'parent_removed', 'errno': exc.errno}
        return {'status': 'unverified', 'reason': 'io_error', 'errno': exc.errno}
    except Failure as exc:
        if mode == 'recover' and exc.code == 'relocated_during_write':
            raise
        return {'status': 'unverified', 'reason': exc.code}
    except Refusal as exc:
        return {'status': 'unverified', 'reason': exc.code}


def verify_path(change, parent, leaf, temp, old, mode):
    if temp is not None or old is not None:
        return {'status': 'unverified', 'reason': 'foreign_artifact'}
    if not change.displaced or change.observed['type'] == 'absent':
        return {'status': 'settled'}
    current = read_entry(parent, change.leaf)
    if same_identity(leaf, original_id(change)) and content_equal(current, change.displaced_entry or change.observed):
        return {'status': 'settled'}
    if mode == 'recover':
        # Explicit recovery settles only on a byte-verified leaf.
        if content_equal(current, change.observed):
            return {'status': 'settled'}
        return {'status': 'unverified', 'reason': 'leaf_conflict'}
    if change.restored and (leaf is None or not same_identity(leaf, change.created_id)):
        # Our no-replace rename put the original back under its name; a later foreign rename moved it on.
        # Reported, not hidden: the caller sees it in `notes`.
        return {'status': 'settled', 'note': 'moved_after_restore'}
    return {'status': 'unverified', 'reason': 'leaf_conflict'}


def remove_created_dirs(session, dirs):
    """Remove directories we created, newest first. rmdir never removes foreign contents."""
    problems = []
    for item in reversed(dirs):
        parent = item['parent']
        try:
            info = stat_id(parent, item['name'])
            if info is not None and same_identity(info, item['id']):
                session.remove_owned(parent, item['name'], item['id'], item.get('index'))
        except OSError as exc:
            if exc.errno == errno.ENOENT and os.fstat(parent).st_nlink == 0:
                continue
            problems.append({'dir': b64(item['key']), 'errno': exc.errno})
        except Failure as exc:
            problems.append({'dir': b64(item['key']), 'reason': exc.code})
    return problems


def undo(session, changes, exc):
    monitor = session.monitor
    try:
        monitor.drain()
        monitor.ancestry()
    except OSError:
        monitor.evidence.append({'event': 'ancestry_unavailable'})
    # Evidence is classified first; undo's own renames on our names are not evidence.
    monitor.named = False
    code = 'relocated_during_write' if monitor.evidence else getattr(exc, 'code', 'writer_io_error')
    err = getattr(exc, 'err', None) if isinstance(exc, (Failure, Refusal)) else getattr(exc, 'errno', None)
    failed = changes[session.index].path if session.index is not None else None
    step = session.step
    session.journal('recovery_required', code=code, step=step, index=session.index, path=failed, errno=err,
                    evidence=monitor.evidence[:20], evidenceCount=len(monitor.evidence))
    results = []
    for change in reversed(changes):
        barrier('undo', 'reconcile', change.index)
        result = reconcile(session, change, change.parent, 'undo')
        result.update(index=change.index, path=change.path)
        results.append(result)
        if result['status'] == 'settled':
            session.journal('path_settled', index=change.index)
    dirs = remove_created_dirs(session, [dict(item, index=change.index) for change in changes for item in change.created_dirs])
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
    states = {result['status'] for result in results}
    lost = session.foreign_unlinked
    outcome = 'unverified' if 'unverified' in states or dirs or lost else 'incomplete' if 'incomplete' in states else 'verified'
    unresolved = [result for result in results if result['status'] != 'settled']
    notes = [{'index': result['index'], 'path': result['path'], 'note': result['note']} for result in results if result.get('note')]
    session.journal('undo_' + outcome, code=code, step=step, errno=err, paths=[c.path for c in changes],
                    unresolved=unresolved, dirs=dirs, residual=residual, notes=notes, foreignUnlinked=lost)
    return {'exit': 4, 'code': code, 'state': 'recovery-required', 'undo': outcome, 'step': step, 'errno': err,
            'path': failed, 'paths': [c.path for c in changes], 'unresolved': unresolved, 'dirs': dirs,
            'residual': residual, 'notes': notes, 'foreignUnlinked': lost, 'evidence': monitor.evidence[:20],
            'walk': WALK['mode']}


class TornJournal(Exception):
    def __init__(self, length):
        super().__init__('journal_torn')
        self.length = length


def parse_journal(data):
    """Parse the append-only journal. A final fragment without a newline is a write cut short by a crash.

    A fragment that an earlier recovery terminated is followed by a `journal_torn` record and skipped.
    """
    lines = data.split(b'\n')
    tail = lines.pop()
    if tail.strip():
        raise TornJournal(len(tail))
    entries = []
    pending = None
    for line in lines:
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            if pending is not None:
                raise Refusal('invalid_recovery_journal')
            pending = line
            continue
        if pending is not None and entry.get('event') != 'journal_torn':
            raise Refusal('invalid_recovery_journal')
        pending = None
        entries.append(entry)
    if pending is not None:
        raise Refusal('invalid_recovery_journal')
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
    dirs = []
    settled = set()
    created = {}
    removed = set()
    for entry in entries:
        event = entry.get('event')
        if event == 'removed':
            removed.add(tuple(entry.get('identity', ())))
        index = entry.get('index')
        change = changes[index] if isinstance(index, int) and 0 <= index < len(changes) else None
        if not change:
            continue
        if event == 'path_settled':
            settled.add(index)
        elif event == 'created':
            ident = tuple(entry['identity'])
            if entry.get('step') == 'temp':
                change.created_ids.add(ident)
                change.created_id = ident
                created[ident] = change
            elif entry.get('step') == 'restore':
                change.restore_ids.add(ident)
            elif entry.get('step') == 'mkdir':
                dirs.append({'key': decode(entry['dir']), 'id': ident, 'index': index})
                created[ident] = change
        elif event == 'intent' and entry.get('step') == 'displace':
            change.displaced = True
    return entries, changes, settled, dirs, created, removed


def recover(request):
    op_name = request['operationId'].encode()
    session = Session(request, op_name)
    try:
        try:
            session.op = os.open(op_name, DIR_FLAGS, dir_fd=STORE_FD)
        except FileNotFoundError as exc:
            raise Refusal('unknown_operation', exc.errno) from exc
        session.fds.append(session.op)
        # From here on the operation exists: nothing below may answer "refused".
        if lstat_at(session.op, b'journal.jsonl') is None:
            # The journal is written before the first live effect, so without it nothing live ever changed.
            session.journal('recovery_complete', reason='no_effects')
            return {'exit': 0, 'code': 'settled', 'state': 'settled', 'terminal': 'no_effects'}
        try:
            entries, changes, settled, dirs, created, removed = load_operation(session, request)
        except TornJournal as torn:
            fd = os.open(b'journal.jsonl', os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=session.op)
            try:
                write_all(fd, b'\n')
                os.fsync(fd)
            finally:
                os.close(fd)
            session.journal('journal_torn', length=torn.length)
            return recovery_result(session, 'unverified', [{'status': 'unverified', 'reason': 'journal_torn'}], 'load_journal')
        except (Refusal, OSError, ValueError, KeyError, TypeError) as exc:
            reason = getattr(exc, 'code', 'invalid_recovery_journal')
            return recovery_result(session, 'unverified', [{'status': 'unverified', 'reason': reason,
                                                            'errno': getattr(exc, 'errno', None)}], 'load_journal')
        terminal = [entry['event'] for entry in entries if entry.get('event') in ('complete', 'refused', 'recovery_complete')]
        if terminal:
            return {'exit': 0, 'code': 'settled', 'state': 'settled', 'terminal': terminal[-1]}
        pending = [change for change in changes if change.index not in settled]
        session.journal('recovery_attempt', pending=[change.index for change in pending])
        return run_recovery(session, request, changes, pending, dirs, created, removed)
    finally:
        session.close()


def recovery_result(session, outcome, results, step=None, err=None, evidence=None, residual=None):
    unresolved = [result for result in results if result['status'] != 'settled']
    session.journal('recovery_' + outcome, step=step, errno=err, unresolved=unresolved, evidence=(evidence or [])[:20],
                    residual=residual or [])
    if outcome == 'complete':
        return {'exit': 0, 'code': 'recovered', 'state': 'recovered', 'walk': WALK['mode'], 'residual': residual or []}
    return {'exit': 4, 'code': 'recovery_' + outcome, 'state': 'recovery-required', 'undo': outcome, 'step': step,
            'errno': err, 'unresolved': unresolved, 'evidence': (evidence or [])[:20], 'walk': WALK['mode'],
            'residual': residual or []}


def sweep_settled(session, change, root):
    """For a path undo already settled, drop names that are provably ours and left behind by a later foreign
    rename: a temp entry by journaled identity, or a backup name that is a second link of the original the leaf
    holds. Foreign entries are never touched; an unreachable parent is simply skipped."""
    try:
        fds, missing = open_parent(root, change, session.anchor)
    except (OSError, Refusal):
        return
    session.fds.extend(fds)
    if missing:
        return
    parent = fds[-1] if fds else root
    original = original_id(change)
    try:
        temp = stat_id(parent, change.temp)
        if ours(change, temp):
            session.remove_owned(parent, change.temp, temp, change.index)
        if same_identity(stat_id(parent, change.leaf), original) and same_identity(stat_id(parent, change.old), original):
            session.remove_owned(parent, change.old, original, change.index)
    except (OSError, Failure):
        pass


def journaled_residual(session, created, removed):
    """Entries we created (journaled before they got a live name) that no run ever proved removed."""
    entries = parse_journal(session.load(b'journal.jsonl'))
    removed = removed | {tuple(entry.get('identity', ())) for entry in entries if entry.get('event') == 'removed'}
    return [{'index': change.index, 'path': change.path, 'identity': list(ident)}
            for ident, change in created.items() if ident not in removed]


def run_recovery(session, request, changes, pending, dirs, created, removed):
    results = []
    problems = []
    try:
        session.clean_staging()
        try:
            root_chain, root_labels = open_root(request, session.anchor)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                results = [{'status': 'incomplete', 'index': c.index, 'path': c.path, 'errno': exc.errno} for c in pending]
                return recovery_result(session, 'incomplete', results, 'fresh_walk', exc.errno,
                                       residual=journaled_residual(session, created, removed))
            raise
        session.fds.extend(root_chain)
        root = root_chain[-1]
        session.monitor = Monitor()
        session.monitor.named = False
        session.monitor.add_chain(root_chain, root_labels)
        for change in pending:
            fds, missing = open_parent(root, change, session.anchor)
            session.fds.extend(fds)
            if missing:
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
            session.monitor.check()
            barrier('recover', 'reconcile', change.index)
            result = reconcile(session, change, parent, 'recover')
            result.update(index=change.index, path=change.path)
            results.append(result)
            if result['status'] == 'settled':
                session.journal('path_settled', index=change.index)
                if lstat_at(session.op, b'orig-%d' % change.index) is not None:
                    os.unlink(b'orig-%d' % change.index, dir_fd=session.op)
        pending_indexes = {change.index for change in pending}
        for change in changes:
            if change.index not in pending_indexes:
                sweep_settled(session, change, root)
        for item in dirs:
            parts = item['key'].split(b'/')
            try:
                fds = walk(root, parts[:-1], session.anchor)
            except (OSError, Refusal):
                continue
            session.fds.extend(fds)
            item.update(parent=fds[-1] if fds else root, name=parts[-1])
            problems.extend(remove_created_dirs(session, [item]))
        session.monitor.check()
    except Failure as exc:
        return recovery_result(session, 'unverified', results, 'relocated_during_recovery', exc.err,
                               session.monitor.evidence if session.monitor else [],
                               residual=journaled_residual(session, created, removed))
    except (Refusal, OSError) as exc:
        # The operation exists and may be partly restored: report it, keep its state, never answer "refused".
        failure = {'status': 'unverified', 'reason': getattr(exc, 'code', 'io_error'),
                   'errno': getattr(exc, 'err', None) if isinstance(exc, Refusal) else exc.errno}
        return recovery_result(session, 'unverified', results + [failure], 'recovery_walk', failure['errno'],
                               residual=journaled_residual(session, created, removed))
    residual = journaled_residual(session, created, removed)
    states = {result['status'] for result in results}
    if 'unverified' in states or problems:
        return recovery_result(session, 'unverified', results + [{'status': 'unverified', 'dirs': problems}],
                               residual=residual)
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
