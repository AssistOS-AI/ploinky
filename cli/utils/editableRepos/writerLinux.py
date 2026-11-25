"""Fixed protocol for controller-owned, journaled live-tree operations."""
import base64
import ctypes
import errno
import json
import os
import re
import secrets
import stat
import struct
import sys

LIBC = ctypes.CDLL(None, use_errno=True)
IN_NONBLOCK = os.O_NONBLOCK
IN_CLOEXEC = os.O_CLOEXEC
IN_CREATE = 0x100
IN_DELETE = 0x200
IN_MOVED_FROM = 0x40
IN_MOVED_TO = 0x80
IN_MOVE_SELF = 0x800
IN_DELETE_SELF = 0x400
IN_UNMOUNT = 0x2000
IN_Q_OVERFLOW = 0x4000
IN_IGNORED = 0x8000
IN_MASK_ADD = 0x20000000
RENAME_NOREPLACE = 1
O_PATH = getattr(os, 'O_PATH', 0o10000000)
ROOT_FD, STORE_FD, WORKSPACE_FD = 3, 4, 5


class Refusal(Exception):
    def __init__(self, code, err=None):
        super().__init__(code)
        self.code = code
        self.err = err


def decode(value):
    try:
        return base64.b64decode(value, validate=True)
    except Exception as exc:
        raise Refusal('invalid_writer_request') from exc


def path_parts(value):
    raw = decode(value)
    parts = raw.split(b'/')
    if not raw or any(part in (b'', b'.', b'..') or b'\0' in part for part in parts):
        raise Refusal('invalid_writer_request')
    return parts


def identity(fd):
    info = os.fstat(fd)
    return info.st_dev, info.st_ino


def mount_identity(fd):
    with open('/proc/self/fdinfo/%d' % fd, 'r', encoding='ascii') as handle:
        for line in handle:
            if line.startswith('mnt_id:'):
                return int(line.split(':', 1)[1].strip())
    raise Refusal('mount_identity_unavailable')


def write_all(fd, data):
    while data:
        size = os.write(fd, data)
        if size <= 0:
            raise OSError(errno.EIO, 'short write')
        data = data[size:]


def rename_noreplace(srcfd, src, dstfd, dst):
    if not hasattr(LIBC, 'renameat2'):
        raise Refusal('atomic_rename_unavailable')
    rc = LIBC.renameat2(srcfd, ctypes.c_char_p(src), dstfd, ctypes.c_char_p(dst), RENAME_NOREPLACE)
    if rc:
        code = ctypes.get_errno()
        if code in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP, errno.EXDEV):
            raise Refusal('atomic_rename_unavailable', code)
        raise OSError(code, os.strerror(code))


def open_dir(parent, name):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    # openat2 RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS.
    how = struct.pack('QQQ', flags, 0, 0x08 | 0x04 | 0x02)
    buffer = ctypes.create_string_buffer(how)
    result = LIBC.syscall(437, parent, ctypes.c_char_p(name), ctypes.byref(buffer), len(how))
    if result >= 0:
        return result
    code = ctypes.get_errno()
    if code not in (errno.ENOSYS, errno.EINVAL, errno.E2BIG):
        raise OSError(code, os.strerror(code))
    return os.open(name, flags, dir_fd=parent)


def sync_dir(fd):
    os.fsync(fd)


def read_entry(parent, name):
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return {'type': 'absent'}
    if stat.S_ISLNK(info.st_mode):
        target = os.readlink(name, dir_fd=parent)
        after = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if (info.st_dev, info.st_ino, info.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_ctime_ns):
            raise Refusal('content_changed')
        return {'type': 'symlink', 'data': base64.b64encode(target).decode('ascii'),
                'dev': info.st_dev, 'ino': info.st_ino}
    if not stat.S_ISREG(info.st_mode):
        raise Refusal('unsupported_entry')
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or (before.st_dev, before.st_ino) != (info.st_dev, info.st_ino):
            raise Refusal('content_changed')
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > 128 * 1024 * 1024:
                raise Refusal('entry_too_large')
            chunks.append(chunk)
        after = os.fstat(fd)
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            raise Refusal('content_changed')
        return {'type': 'file', 'data': base64.b64encode(b''.join(chunks)).decode('ascii'),
                'mode': 0o755 if after.st_mode & 0o111 else 0o644, 'actualMode': stat.S_IMODE(after.st_mode),
                'dev': after.st_dev, 'ino': after.st_ino}
    finally:
        os.close(fd)


def content_equal(left, right):
    return (all(left.get(key) == right.get(key) for key in ('type', 'data', 'mode'))
            and ('actualMode' not in right or left.get('actualMode') == right['actualMode']))


class Monitor:
    def __init__(self, chain, parent, names):
        self.fd = LIBC.inotify_init1(IN_NONBLOCK | IN_CLOEXEC)
        if self.fd < 0:
            raise OSError(ctypes.get_errno(), 'inotify_init1')
        self.parent = parent
        self.names = names
        self.parent_watch = None
        self.chain = chain
        self.root = identity(chain[0])
        self.expected = []
        for fd in chain:
            mask = IN_MOVE_SELF | IN_DELETE_SELF | IN_UNMOUNT | IN_MASK_ADD
            if fd == parent:
                mask |= IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO
            wd = LIBC.inotify_add_watch(self.fd, ctypes.c_char_p(('/proc/self/fd/%d' % fd).encode()), mask)
            if wd < 0:
                raise OSError(ctypes.get_errno(), 'inotify_add_watch')
            if fd == parent:
                self.parent_watch = wd
        self.check()

    def expect(self, mask, name):
        self.expected.append((mask, name))

    def check(self):
        moved = False
        lost = False
        while True:
            try:
                data = os.read(self.fd, 65536)
            except BlockingIOError:
                break
            offset = 0
            while offset < len(data):
                wd, mask, _cookie, length = struct.unpack_from('iIII', data, offset)
                name = data[offset + 16:offset + 16 + length].split(b'\0', 1)[0]
                offset += 16 + length
                if mask & (IN_UNMOUNT | IN_Q_OVERFLOW | IN_IGNORED):
                    lost = True
                if mask & (IN_MOVE_SELF | IN_DELETE_SELF):
                    moved = True
                for event in (IN_CREATE, IN_DELETE, IN_MOVED_FROM, IN_MOVED_TO):
                    if wd == self.parent_watch and mask & event and name in self.names:
                        item = (event, name)
                        if item in self.expected:
                            self.expected.remove(item)
                        else:
                            moved = True
        if lost:
            raise Refusal('watcher_lost')
        if self.expected:
            raise Refusal('watcher_event_missing')
        current = os.dup(self.parent)
        try:
            for expected in reversed(self.chain[:-1]):
                next_fd = os.open(b'..', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=current)
                os.close(current)
                current = next_fd
                if identity(current) != identity(expected):
                    moved = True
        finally:
            os.close(current)
        if moved:
            raise Refusal('relocated_during_write')

    def close(self):
        os.close(self.fd)

    def ensure_watcher_valid(self):
        while True:
            try:
                data = os.read(self.fd, 65536)
            except BlockingIOError:
                return
            offset = 0
            while offset < len(data):
                _wd, mask, _cookie, length = struct.unpack_from('iIII', data, offset)
                offset += 16 + length
                if mask & (IN_UNMOUNT | IN_Q_OVERFLOW | IN_IGNORED):
                    raise Refusal('watcher_lost')


def journal(opfd, event, **details):
    fd = os.open(b'journal.jsonl', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600, dir_fd=opfd)
    try:
        write_all(fd, (json.dumps({'event': event, **details}, separators=(',', ':')) + '\n').encode())
        os.fsync(fd)
    finally:
        os.close(fd)
    sync_dir(opfd)


def persist(opfd, name, data):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=opfd)
    try:
        write_all(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    sync_dir(opfd)


def checkout_chain(request):
    chain = [os.dup(WORKSPACE_FD)]
    try:
        device = os.fstat(ROOT_FD).st_dev
        if os.fstat(WORKSPACE_FD).st_dev != device:
            raise Refusal('cross_device')
        for part in path_parts(request.get('checkoutPath', '')):
            fd = open_dir(chain[-1], part)
            if os.fstat(fd).st_dev != device:
                os.close(fd)
                raise Refusal('cross_device')
            chain.append(fd)
        if identity(chain[-1]) != identity(ROOT_FD):
            raise Refusal('checkout_identity_changed')
        return chain
    except Exception:
        for fd in reversed(chain):
            os.close(fd)
        raise


def recover(request):
    operation = request['operationId'].encode()
    opfd = os.open(operation, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=STORE_FD)
    chain = []
    try:
        saved = read_entry(opfd, b'request.json')
        image = read_entry(opfd, b'before.json')
        log = read_entry(opfd, b'journal.jsonl')
        if saved['type'] != 'file' or image['type'] != 'file' or log['type'] != 'file':
            raise Refusal('invalid_recovery_journal')
        original = json.loads(decode(saved['data']))
        before = json.loads(decode(image['data']))
        try:
            entries = [json.loads(line) for line in decode(log['data']).splitlines()]
        except (ValueError, TypeError) as exc:
            raise Refusal('invalid_recovery_journal') from exc
        if not entries or entries[-1].get('event') in ('complete', 'recovery_complete'):
            raise Refusal('recovery_not_required')
        if (original.get('operationId') != request['operationId'] or original.get('version') != 1
                or original.get('checkoutPath') != request.get('checkoutPath')):
            raise Refusal('invalid_recovery_journal')
        parts = path_parts(original.get('path', ''))
        try:
            chain = checkout_chain(request)
            for part in parts[:-1]:
                fd = open_dir(chain[-1], part)
                if os.fstat(fd).st_dev != os.fstat(ROOT_FD).st_dev:
                    os.close(fd)
                    raise Refusal('cross_device')
                chain.append(fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                journal(opfd, 'recovery_incomplete', step='fresh_walk', errno=exc.errno, path=original['path'])
                return {'exit': 4, 'code': 'recovery_incomplete', 'undo': 'incomplete', 'errno': exc.errno}
            raise
        parent = chain[-1]
        if mount_identity(parent) != mount_identity(STORE_FD):
            raise Refusal('atomic_rename_unavailable')
        leaf = parts[-1]
        temp = b'.ploinky-tmp-' + operation
        backup = b'.ploinky-bak-' + operation
        # Unknown surviving live artifacts are preserved until their identity
        # can be reconciled; a recovery never silently removes them.
        if read_entry(parent, temp)['type'] != 'absent' or read_entry(parent, backup)['type'] != 'absent':
            journal(opfd, 'recovery_unverified', step='live_artifacts', path=original['path'])
            return {'exit': 4, 'code': 'recovery_required', 'undo': 'unverified'}
        current = read_entry(parent, leaf)
        if content_equal(current, before):
            journal(opfd, 'recovery_complete', path=original['path'])
            return {'exit': 0, 'code': 'recovered'}
        if current['type'] != 'absent' and not content_equal(current, original['after']):
            journal(opfd, 'recovery_unverified', step='foreign_content', path=original['path'])
            return {'exit': 4, 'code': 'recovery_required', 'undo': 'unverified'}
        replay = {'version': 1, 'operationId': secrets.token_hex(16), 'kind': 'apply', 'path': original['path'],
                  'checkoutPath': original['checkoutPath'],
                  'before': {key: current[key] for key in ('type', 'data', 'mode') if key in current},
                  'after': {key: before[key] for key in ('type', 'data', 'mode', 'actualMode') if key in before}}
        journal(opfd, 'recovery_replay_intent', replay=replay['operationId'], path=original['path'])
        result = main(replay)
        if result.get('exit') != 0 or not content_equal(read_entry(parent, leaf), before):
            journal(opfd, 'recovery_unverified', step='replay', path=original['path'])
            return {'exit': 4, 'code': 'recovery_required', 'undo': 'unverified'}
        journal(opfd, 'recovery_complete', replay=replay['operationId'], path=original['path'])
        return {'exit': 0, 'code': 'recovered'}
    finally:
        for fd in reversed(chain):
            os.close(fd)
        os.close(opfd)


def main(request):
    if request.get('version') != 1 or not re.fullmatch('[a-f0-9]{32}', request.get('operationId', '')):
        raise Refusal('invalid_writer_request')
    if request.get('kind') == 'recover':
        try:
            return recover(request)
        except Exception as exc:
            return {'exit': 4, 'code': 'recovery_required', 'undo': 'unverified',
                    'errno': getattr(exc, 'errno', None)}
    if request.get('kind') != 'apply':
        raise Refusal('invalid_writer_request')
    parts = path_parts(request.get('path', ''))
    expected = request.get('before')
    desired = request.get('after')
    if not isinstance(expected, dict) or not isinstance(desired, dict):
        raise Refusal('invalid_writer_request')
    for item in (expected, desired):
        if item.get('type') not in ('absent', 'file', 'symlink'):
            raise Refusal('invalid_writer_request')
        if item['type'] != 'absent':
            data = decode(item.get('data', ''))
            if item['type'] == 'symlink' and (not data or b'\0' in data):
                raise Refusal('invalid_writer_request')
            if item['type'] == 'file' and item.get('mode') not in (0o644, 0o755):
                raise Refusal('invalid_writer_request')
            if 'actualMode' in item and (not isinstance(item['actualMode'], int) or item['actualMode'] & ~0o777):
                raise Refusal('invalid_writer_request')
    if os.fstat(ROOT_FD).st_dev != os.fstat(STORE_FD).st_dev:
        raise Refusal('atomic_rename_unavailable')
    operation = request['operationId'].encode()
    os.mkdir(operation, 0o700, dir_fd=STORE_FD)
    sync_dir(STORE_FD)
    opfd = os.open(operation, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=STORE_FD)
    chain = checkout_chain(request)
    monitor = None
    try:
        device = os.fstat(ROOT_FD).st_dev
        for part in parts[:-1]:
            fd = open_dir(chain[-1], part)
            if os.fstat(fd).st_dev != device:
                os.close(fd)
                raise Refusal('cross_device')
            chain.append(fd)
        parent = chain[-1]
        if mount_identity(parent) != mount_identity(STORE_FD):
            raise Refusal('atomic_rename_unavailable')
        leaf = parts[-1]
        temp = b'.ploinky-tmp-' + operation
        backup = b'.ploinky-bak-' + operation
        monitor = Monitor(chain, parent, {leaf, temp, backup})
        before = read_entry(parent, leaf)
        if not content_equal(before, expected):
            raise Refusal('content_changed')
        persist(opfd, b'before.json', json.dumps(before, separators=(',', ':')).encode())
        persist(opfd, b'request.json', json.dumps(request, separators=(',', ':')).encode())
        journal(opfd, 'prepared', path=request['path'], parent=list(identity(parent)), temp=temp.decode(), backup=backup.decode())
        monitor.check()
        # Prove same-filesystem no-replace rename before touching live paths.
        persist(opfd, b'probe-a', b'')
        rename_noreplace(opfd, b'probe-a', opfd, b'probe-b')
        os.unlink(b'probe-b', dir_fd=opfd)
        sync_dir(opfd)
        monitor.check()
        temp_created = False
        backed_up = False
        published = False
        quarantined_backup = False
        temp_identity = None
        backup_identity = None
        step = 'prepare'
        try:
            if desired['type'] != 'absent':
                step = 'temp'
                journal(opfd, 'intent', step=step)
                monitor.expect(IN_CREATE, temp)
                if desired['type'] == 'file':
                    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
                    temp_created = True
                    try:
                        write_all(fd, decode(desired['data']))
                        os.fchmod(fd, desired.get('actualMode', desired['mode']))
                        os.fsync(fd)
                        temp_identity = identity(fd)
                    finally:
                        os.close(fd)
                else:
                    os.symlink(decode(desired['data']), temp, dir_fd=parent)
                    temp_created = True
                    info = os.stat(temp, dir_fd=parent, follow_symlinks=False)
                    temp_identity = (info.st_dev, info.st_ino)
                sync_dir(parent)
                journal(opfd, 'outcome', step=step, identity=list(temp_identity))
                monitor.check()
            if before['type'] != 'absent':
                step = 'backup'
                journal(opfd, 'intent', step=step)
                monitor.expect(IN_MOVED_FROM, leaf)
                monitor.expect(IN_MOVED_TO, backup)
                rename_noreplace(parent, leaf, parent, backup)
                backed_up = True
                backup_identity = (before['dev'], before['ino'])
                sync_dir(parent)
                journal(opfd, 'outcome', step=step, identity=list(backup_identity))
                monitor.check()
                actual = read_entry(parent, backup)
                if not content_equal(actual, before) or (actual.get('dev'), actual.get('ino')) != backup_identity:
                    raise Refusal('content_changed')
            if desired['type'] != 'absent':
                step = 'publish'
                journal(opfd, 'intent', step=step)
                monitor.expect(IN_MOVED_FROM, temp)
                monitor.expect(IN_MOVED_TO, leaf)
                rename_noreplace(parent, temp, parent, leaf)
                temp_created = False
                published = True
                sync_dir(parent)
                journal(opfd, 'outcome', step=step, identity=list(temp_identity))
                monitor.check()
                actual = read_entry(parent, leaf)
                if not content_equal(actual, desired) or (actual.get('dev'), actual.get('ino')) != temp_identity:
                    raise Refusal('content_changed')
            if backed_up:
                step = 'quarantine'
                journal(opfd, 'intent', step=step)
                actual = read_entry(parent, backup)
                if not content_equal(actual, before) or (actual.get('dev'), actual.get('ino')) != backup_identity:
                    raise Refusal('content_changed')
                monitor.expect(IN_MOVED_FROM, backup)
                rename_noreplace(parent, backup, opfd, b'backup')
                quarantined_backup = True
                backed_up = False
                sync_dir(parent)
                sync_dir(opfd)
                journal(opfd, 'outcome', step=step, identity=list(backup_identity))
                monitor.check()
            step = 'complete'
            monitor.check()
            journal(opfd, 'complete')
            return {'exit': 0, 'code': 'applied'}
        except Exception as exc:
            code = exc.code if isinstance(exc, Refusal) else 'writer_recovery_required'
            err = exc.err if isinstance(exc, Refusal) else getattr(exc, 'errno', None)
            journal(opfd, 'recovery_required', code=code, step=step, errno=err, path=request['path'])
            # Do not overwrite a foreign entry. Keep independent before-images
            # and the journal when any attempted undo cannot be verified.
            try:
                if published:
                    current = read_entry(parent, leaf)
                    if (current.get('dev'), current.get('ino')) != temp_identity or not content_equal(current, desired):
                        raise Refusal('undo_conflict')
                    rename_noreplace(parent, leaf, opfd, b'undone-new')
                    published = False
                if backed_up:
                    current = read_entry(parent, backup)
                    if (current.get('dev'), current.get('ino')) != backup_identity or not content_equal(current, before):
                        raise Refusal('undo_conflict')
                    rename_noreplace(parent, backup, parent, leaf)
                    backed_up = False
                elif quarantined_backup:
                    current = read_entry(opfd, b'backup')
                    if (current.get('dev'), current.get('ino')) != backup_identity or not content_equal(current, before):
                        raise Refusal('undo_conflict')
                    rename_noreplace(opfd, b'backup', parent, leaf)
                    quarantined_backup = False
                if temp_created:
                    current = read_entry(parent, temp)
                    if (current.get('dev'), current.get('ino')) != temp_identity or not content_equal(current, desired):
                        raise Refusal('undo_conflict')
                    rename_noreplace(parent, temp, opfd, b'undone-temp')
                    temp_created = False
                sync_dir(parent)
                sync_dir(opfd)
                if not content_equal(read_entry(parent, leaf), before):
                    raise Refusal('undo_conflict')
                monitor.ensure_watcher_valid()
                if code != 'relocated_during_write':
                    journal(opfd, 'undo_unverified', code=code, step=step, path=request['path'])
                    return {'exit': 4, 'code': code, 'undo': 'unverified'}
                journal(opfd, 'undo_verified', code=code, step=step, path=request['path'])
                return {'exit': 4, 'code': code, 'undo': 'verified'}
            except Exception as undo_error:
                undo_errno = getattr(undo_error, 'errno', None)
                inaccessible = undo_errno == errno.ENOENT and os.fstat(parent).st_nlink == 0
                journal(opfd, 'undo_incomplete' if inaccessible else 'undo_unverified', code=code,
                        step=step, errno=undo_errno, path=request['path'])
                return {'exit': 4, 'code': code, 'undo': 'incomplete' if inaccessible else 'unverified', 'errno': undo_errno}
    finally:
        if monitor is not None:
            monitor.close()
        for fd in reversed(chain):
            os.close(fd)
        os.close(opfd)


try:
    payload = json.load(sys.stdin)
    result = main(payload)
    print(json.dumps(result))
    sys.exit(result['exit'])
except Refusal as exc:
    print(json.dumps({'exit': 1, 'code': exc.code, 'errno': exc.err}))
    sys.exit(1)
except Exception as exc:
    print(json.dumps({'exit': 4, 'code': 'writer_recovery_required', 'errno': getattr(exc, 'errno', None)}))
    sys.exit(4)
