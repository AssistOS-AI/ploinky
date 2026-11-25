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
HAVE_RENAMEAT2 = hasattr(LIBC, 'renameat2')
if HAVE_RENAMEAT2:
    LIBC.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    LIBC.renameat2.restype = ctypes.c_int

IN_MOVED_FROM, IN_MOVED_TO, IN_CREATE, IN_DELETE = 0x40, 0x80, 0x100, 0x200
IN_DELETE_SELF, IN_MOVE_SELF, IN_UNMOUNT, IN_Q_OVERFLOW, IN_IGNORED = 0x400, 0x800, 0x2000, 0x4000, 0x8000
IN_MASK_ADD = 0x20000000
NAMED = ((IN_CREATE, 'create'), (IN_DELETE, 'delete'), (IN_MOVED_FROM, 'moved_from'), (IN_MOVED_TO, 'moved_to'))
RENAME_NOREPLACE = 1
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


def identity(fd):
    info = os.fstat(fd)
    return info.st_dev, info.st_ino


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
        after = lstat_at(parent, name)
        if after is None or (info.st_ino, info.st_ctime_ns) != (after.st_ino, after.st_ctime_ns):
            raise Refusal('content_changed')
        return {'type': 'symlink', 'data': b64(target), 'dev': info.st_dev, 'ino': info.st_ino}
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
                'actualMode': stat.S_IMODE(after.st_mode), 'dev': after.st_dev, 'ino': after.st_ino}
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


def same_identity(info, ident):
    return info is not None and ident is not None and (info.st_dev, info.st_ino) == tuple(ident)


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
        self.restore = b'.ploinky-rst-%s-%d' % (op, index)
        self.parent = None
        self.chain = []
        self.missing = []
        self.observed = None
        self.created_dirs = []
        self.created_fd = None
        self.created_id = None
        self.temp_unproven = False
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
    """Descriptors, monitor and journal shared by one apply or recover run."""

    def __init__(self, request, op_name):
        self.request = request
        self.op_name = op_name
        self.op = None
        self.monitor = None
        self.fds = []
        self.anchor = anchor_of(WORKSPACE_FD)
        self.step = 'prepare'
        self.index = None
        self.quarantined = 0
        self.effects = False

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
        self.journal('outcome', step=step, index=change.index, **details)
        barrier('after', step, change.index)
        self.monitor.check()
        barrier('checked', step, change.index)

    def quarantine(self, parent, name, info, index):
        """Move one of our own live artifacts into the store, prove its identity there, then dispose of it."""
        while True:
            qname = b'q-%d-%d' % (index, self.quarantined)
            self.quarantined += 1
            if lstat_at(self.op, qname) is None:
                break
        rename_noreplace(parent, name, self.op, qname)
        moved = lstat_at(self.op, qname)
        if moved is None or (moved.st_dev, moved.st_ino) != (info.st_dev, info.st_ino):
            # A foreign entry took the name between our lstat and the rename: give it back untouched.
            rename_noreplace(self.op, qname, parent, name)
            raise Failure('foreign_artifact')
        if stat.S_ISDIR(moved.st_mode):
            os.rmdir(qname, dir_fd=self.op)
        else:
            os.unlink(qname, dir_fd=self.op)
        sync_dir(parent)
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
        for name in (change.temp, change.old, change.restore):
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
        # Backups and trash are captured into the store by rename, so it must share the checkout's mount.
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
        names = {change.missing[0]} if change.missing else {change.leaf, change.temp, change.old, change.restore}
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
    # Prove same-filesystem no-replace rename before touching live paths.
    try:
        session.persist(b'probe-a', b'')
        rename_noreplace(session.op, b'probe-a', session.op, b'probe-b')
        os.unlink(b'probe-b', dir_fd=session.op)
    except OSError:
        return refuse_journaled(session, 'atomic_rename_unavailable')
    created = {}
    try:
        for change in changes:
            create_parents(session, change, root_chain, root_labels, created)
            if change.after['type'] != 'absent':
                session.effect('temp', change, lambda mark, c=change: create_temp(c, mark),
                               [(change.parent, IN_CREATE, change.temp)])
            if change.before['type'] != 'absent':
                session.effect('displace', change, lambda mark, c=change: displace(c, mark),
                               [(change.parent, IN_MOVED_FROM, change.leaf), (change.parent, IN_MOVED_TO, change.old)])
            if change.after['type'] != 'absent':
                session.effect('publish', change, lambda mark, c=change: publish(c, mark),
                               [(change.parent, IN_MOVED_FROM, change.temp), (change.parent, IN_MOVED_TO, change.leaf)])
        for change in changes:
            if change.displaced:
                session.effect('capture', change, lambda mark, c=change: capture(session, c, mark),
                               [(change.parent, IN_MOVED_FROM, change.old)])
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
    # The original entries were verified in the store; the independent before-images stay in before.json.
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
                os.mkdir(name, 0o755, dir_fd=parent)
                mark()
                fd = walk(parent, [name], session.anchor)[0]
                session.fds.append(fd)
                created[dir_key] = fd
                change.created_dirs.append({'parent': parent, 'name': name, 'key': dir_key, 'id': identity(fd)})
                sync_dir(parent)
                return {'dir': b64(dir_key), 'identity': list(identity(fd))}

            session.effect('mkdir', change, make, [(current, IN_CREATE, part)])
        current = created[key]
        last = offset == len(change.missing) - 1
        names = {change.leaf, change.temp, change.old, change.restore} if last else {change.missing[offset + 1]}
        watch_created(session, change, root_chain, root_labels, created, offset, names)
    change.parent = current


def watch_created(session, change, root_chain, root_labels, created, offset, names):
    depth = len(change.chain)
    chain = root_chain + change.chain + [created[b'/'.join(change.parts[:depth + i + 1])] for i in range(offset + 1)]
    labels = root_labels + [change.label(position + 1) for position in range(len(chain) - len(root_chain))]
    session.monitor.add_chain(chain, labels, names)


def create_temp(change, mark):
    data = decode(change.after['data'])
    if change.after['type'] == 'file':
        fd = os.open(change.temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                     dir_fd=change.parent)
        mark()
        change.created_fd = fd
        write_all(fd, data)
        os.fchmod(fd, change.after.get('actualMode', change.after['mode']))
        os.fsync(fd)
    else:
        os.symlink(data, change.temp, dir_fd=change.parent)
        mark()
        fd = os.open(change.temp, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=change.parent)
        change.created_fd = fd
        if not stat.S_ISLNK(os.fstat(fd).st_mode) or os.readlink(change.temp, dir_fd=change.parent) != data:
            raise Failure('content_changed')
    change.created_id = identity(fd)
    sync_dir(change.parent)
    return {'identity': list(change.created_id)}


def displace(change, mark):
    rename_noreplace(change.parent, change.leaf, change.parent, change.old)
    mark()
    change.displaced = True
    sync_dir(change.parent)
    entry = read_entry(change.parent, change.old)
    change.displaced_entry = entry
    # A concurrent edit between preflight and this rename would otherwise be captured as the "original".
    if (entry.get('dev'), entry.get('ino')) != (change.observed['dev'], change.observed['ino']) \
            or not content_equal(entry, change.observed):
        raise Failure('content_changed')
    return {'identity': [entry['dev'], entry['ino']]}


def publish(change, mark):
    rename_noreplace(change.parent, change.temp, change.parent, change.leaf)
    mark()
    sync_dir(change.parent)
    if not same_identity(lstat_at(change.parent, change.leaf), change.created_id):
        raise Failure('content_changed')
    return {'identity': list(change.created_id)}


def capture(session, change, mark):
    name = b'orig-%d' % change.index
    rename_noreplace(change.parent, change.old, session.op, name)
    mark()
    sync_dir(change.parent)
    sync_dir(session.op)
    if not same_identity(lstat_at(session.op, name), (change.observed['dev'], change.observed['ino'])):
        raise Failure('content_changed')
    return {'stored': name.decode()}


def original_id(change):
    image = change.observed or {}
    return (image['dev'], image['ino']) if 'ino' in image else None


def ours(session, change, parent, name, info):
    """Recognize one of our created entries: by journaled identity, or after a crash by its exact bytes."""
    if info is None or same_identity(info, original_id(change)):
        return False
    if change.created_id is not None:
        return same_identity(info, change.created_id)
    if change.temp_unproven and change.after['type'] != 'absent':
        try:
            return content_equal(read_entry(parent, name), change.after)
        except Refusal:
            return False
    return False


def restored_copy(parent, name, change):
    try:
        return content_equal(read_entry(parent, name), change.observed)
    except Refusal:
        return False


def restore_bytes(session, change, parent):
    """Explicit recovery only: rebuild the original from the protected before-image."""
    session.journal('intent', step='restore', index=change.index)
    data = decode(change.observed['data'])
    if change.observed['type'] == 'file':
        fd = os.open(change.restore, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                     dir_fd=parent)
        try:
            write_all(fd, data)
            os.fchmod(fd, change.observed.get('actualMode', change.observed['mode']))
            os.fsync(fd)
        finally:
            os.close(fd)
    else:
        os.symlink(data, change.restore, dir_fd=parent)
    rename_noreplace(parent, change.restore, parent, change.leaf)
    sync_dir(parent)
    session.journal('outcome', step='restore', index=change.index)


def reconcile(session, change, parent, mode):
    """Return one path to its before-image through `parent`, preserving every foreign entry.

    Undo verifies our own effects: displaced originals are back under their name with the same identity, and none
    of our names remain. Explicit recovery may also rebuild an original from the protected before-image.
    """
    original = original_id(change)
    store_name = b'orig-%d' % change.index
    try:
        for _attempt in range(256):
            leaf = lstat_at(parent, change.leaf)
            temp = lstat_at(parent, change.temp)
            old = lstat_at(parent, change.old)
            rst = lstat_at(parent, change.restore)
            stored = lstat_at(session.op, store_name)
            try:
                if temp is not None and ours(session, change, parent, change.temp, temp):
                    session.quarantine(parent, change.temp, temp, change.index)
                elif rst is not None and restored_copy(parent, change.restore, change):
                    session.quarantine(parent, change.restore, rst, change.index)
                elif leaf is not None and ours(session, change, parent, change.leaf, leaf):
                    session.quarantine(parent, change.leaf, leaf, change.index)
                elif leaf is None and old is not None and same_identity(old, original):
                    rename_noreplace(parent, change.old, parent, change.leaf)
                    change.restored = True
                    sync_dir(parent)
                elif leaf is None and stored is not None and same_identity(stored, original):
                    rename_noreplace(session.op, store_name, parent, change.leaf)
                    change.restored = True
                    sync_dir(parent)
                elif leaf is None and change.displaced and not change.restored and change.observed['type'] != 'absent':
                    if os.fstat(parent).st_nlink == 0:
                        return {'status': 'incomplete', 'reason': 'parent_removed', 'errno': errno.ENOENT}
                    if mode != 'recover':
                        return {'status': 'unverified', 'reason': 'original_missing'}
                    restore_bytes(session, change, parent)
                    change.restored = True
                else:
                    return verify_path(change, parent, leaf, temp, old, rst, mode)
            except (FileExistsError, FileNotFoundError):
                # A concurrent rename changed the names between our lstat and our no-replace rename: look again.
                if os.fstat(parent).st_nlink == 0:
                    return {'status': 'incomplete', 'reason': 'parent_removed', 'errno': errno.ENOENT}
            except Refusal as exc:
                # A rename of the entry while we read it changes its ctime; that is movement, not new content.
                if exc.code != 'content_changed':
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


def verify_path(change, parent, leaf, temp, old, rst, mode):
    if temp is not None or old is not None or rst is not None:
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


def remove_created_dirs(dirs):
    """Remove directories we created, newest first. rmdir never removes foreign contents."""
    problems = []
    for item in reversed(dirs):
        parent = item['parent']
        try:
            info = lstat_at(parent, item['name'])
            if info is not None and same_identity(info, item['id']):
                os.rmdir(item['name'], dir_fd=parent)
                sync_dir(parent)
        except OSError as exc:
            if exc.errno == errno.ENOENT and os.fstat(parent).st_nlink == 0:
                continue
            problems.append({'dir': b64(item['key']), 'errno': exc.errno})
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
    dirs = remove_created_dirs([item for change in changes for item in change.created_dirs])
    residual = []
    for change in changes:
        if change.created_fd is not None:
            links = os.fstat(change.created_fd).st_nlink
            if links:
                residual.append({'index': change.index, 'path': change.path, 'nlink': links})
            os.close(change.created_fd)
            change.created_fd = None
    states = {result['status'] for result in results}
    outcome = 'unverified' if 'unverified' in states or dirs else 'incomplete' if 'incomplete' in states else 'verified'
    unresolved = [result for result in results if result['status'] != 'settled']
    notes = [{'index': result['index'], 'path': result['path'], 'note': result['note']} for result in results if result.get('note')]
    session.journal('undo_' + outcome, code=code, step=step, errno=err, paths=[c.path for c in changes],
                    unresolved=unresolved, dirs=dirs, residual=residual, notes=notes)
    return {'exit': 4, 'code': code, 'state': 'recovery-required', 'undo': outcome, 'step': step, 'errno': err,
            'path': failed, 'paths': [c.path for c in changes], 'unresolved': unresolved, 'dirs': dirs,
            'residual': residual, 'notes': notes, 'evidence': monitor.evidence[:20], 'walk': WALK['mode']}


def load_operation(session, request):
    saved = json.loads(session.load(b'request.json'))
    images = json.loads(session.load(b'before.json'))
    try:
        entries = [json.loads(line) for line in session.load(b'journal.jsonl').splitlines() if line.strip()]
    except ValueError as exc:
        raise Refusal('invalid_recovery_journal') from exc
    if saved.get('operationId') != request['operationId'] or saved.get('checkoutPath') != request.get('checkoutPath'):
        raise Refusal('invalid_recovery_journal')
    changes = parse_changes(saved, session.op_name)
    if len(images) != len(changes):
        raise Refusal('invalid_recovery_journal')
    for change, image in zip(changes, images):
        change.observed = image
    dirs = []
    settled = set()
    for entry in entries:
        index = entry.get('index')
        change = changes[index] if isinstance(index, int) and 0 <= index < len(changes) else None
        if entry.get('event') == 'path_settled' and change:
            settled.add(index)
        if not change or entry.get('event') not in ('intent', 'outcome'):
            continue
        if entry.get('step') == 'temp':
            if entry['event'] == 'outcome':
                change.created_id = tuple(entry['identity'])
                change.temp_unproven = False
            elif change.created_id is None:
                change.temp_unproven = True
        if entry.get('step') == 'displace' and entry['event'] == 'intent':
            change.displaced = True
        if entry.get('step') == 'mkdir' and entry['event'] == 'outcome':
            dirs.append({'key': decode(entry['dir']), 'id': tuple(entry['identity'])})
    return entries, changes, settled, dirs


def recover(request):
    op_name = request['operationId'].encode()
    session = Session(request, op_name)
    try:
        try:
            session.op = os.open(op_name, DIR_FLAGS, dir_fd=STORE_FD)
        except FileNotFoundError as exc:
            raise Refusal('unknown_operation', exc.errno) from exc
        session.fds.append(session.op)
        entries, changes, settled, dirs = load_operation(session, request)
        terminal = [entry['event'] for entry in entries if entry.get('event') in ('complete', 'refused', 'recovery_complete')]
        if terminal:
            return {'exit': 0, 'code': 'settled', 'state': 'settled', 'terminal': terminal[-1]}
        pending = [change for change in changes if change.index not in settled]
        session.journal('recovery_attempt', pending=[change.index for change in pending])
        return run_recovery(session, request, changes, pending, dirs)
    finally:
        session.close()


def recovery_result(session, outcome, results, step=None, err=None, evidence=None):
    unresolved = [result for result in results if result['status'] != 'settled']
    session.journal('recovery_' + outcome, step=step, errno=err, unresolved=unresolved, evidence=(evidence or [])[:20])
    if outcome == 'complete':
        return {'exit': 0, 'code': 'recovered', 'state': 'recovered', 'walk': WALK['mode']}
    return {'exit': 4, 'code': 'recovery_' + outcome, 'state': 'recovery-required', 'undo': outcome, 'step': step,
            'errno': err, 'unresolved': unresolved, 'evidence': (evidence or [])[:20], 'walk': WALK['mode']}


def run_recovery(session, request, changes, pending, dirs):
    try:
        root_chain, root_labels = open_root(request, session.anchor)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            results = [{'status': 'incomplete', 'index': c.index, 'path': c.path, 'errno': exc.errno} for c in pending]
            return recovery_result(session, 'incomplete', results, 'fresh_walk', exc.errno)
        raise
    session.fds.extend(root_chain)
    root = root_chain[-1]
    session.monitor = Monitor()
    session.monitor.named = False
    session.monitor.add_chain(root_chain, root_labels)
    results = []
    try:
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
        problems = []
        for item in dirs:
            parts = item['key'].split(b'/')
            try:
                fds = walk(root, parts[:-1], session.anchor)
            except OSError:
                continue
            session.fds.extend(fds)
            item.update(parent=fds[-1] if fds else root, name=parts[-1])
            problems.extend(remove_created_dirs([item]))
        session.monitor.check()
    except Failure as exc:
        return recovery_result(session, 'unverified', results, 'relocated_during_recovery', exc.err,
                               session.monitor.evidence)
    states = {result['status'] for result in results}
    if 'unverified' in states or problems:
        return recovery_result(session, 'unverified', results + [{'status': 'unverified', 'dirs': problems}])
    if 'incomplete' in states:
        first = next(result for result in results if result['status'] == 'incomplete')
        return recovery_result(session, 'incomplete', results, first.get('step', 'restore'), first.get('errno'))
    return recovery_result(session, 'complete', results)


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
