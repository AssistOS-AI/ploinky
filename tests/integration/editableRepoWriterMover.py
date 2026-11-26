"""Independent mover for editableRepoWriterRelocation.test.mjs.

Runs inside `unshare -Urm` after the launcher has masked the protected paths,
so it sees them as separate mounts the way a robot's container does. It
records every committed rename itself; the writer's results are judged
against these counts, not against the writer's own report.

Control lines on stdin: `run`, `pause`, `stop`. Output lines on stdout: one
JSON object per state change (`ready`, `paused`, `stopped`).
"""
import ctypes
import errno
import json
import os
import random
import select
import struct
import sys
import time

LIBC = ctypes.CDLL(None, use_errno=True)
LIBC.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
LIBC.renameat2.restype = ctypes.c_int
AT_FDCWD = -100
RENAME_NOREPLACE = 1

workspace, checkout, sibling, protected_json, seed, log_path = sys.argv[1:7]
LOG = open(log_path, 'a', encoding='ascii', buffering=1 << 16)
protected = json.loads(protected_json)
random.seed(int(seed))
seed = str(seed)
C = os.path.join(workspace, checkout)
S = os.path.join(workspace, sibling)
counts = {'completed': 0, 'cross': 0, 'within': 0, 'final': 0, 'renames': 0, 'finalAbsent': 0, 'backBlocked': 0,
          'attacks': 0, 'attackIdle': 0, 'attackSkipped': 0, 'inplace': 0, 'inplaceSkipped': 0, 'inplaceIdle': 0, 'forms': {form: 0 for form in ('RO', 'UC', 'MC', 'LA', 'LAE', 'LD', 'ED', 'EX')},
          'formErrors': {}, 'attackTargets': {'visible': 0, 'private': 0}, 'vanished': [], 'restored': 0, 'discarded': 0, 'recreated': 0, 'restoreRaced': 0, 'quietWindows': 0,
          'protectedAttempts': 0, 'protectedSuccesses': 0, 'protectedErrors': {}, 'failures': []}


def emit(kind, **details):
    sys.stdout.write(json.dumps({'kind': kind, **details}) + '\n')
    sys.stdout.flush()


def mount_id(target):
    fd = os.open(target, os.O_PATH | os.O_NOFOLLOW)
    try:
        with open('/proc/self/fdinfo/%d' % fd, 'r', encoding='ascii') as handle:
            for line in handle:
                if line.startswith('mnt_id:'):
                    return int(line.split(':', 1)[1])
    finally:
        os.close(fd)
    return None


def rename(src, dst, noreplace=False, logged=True):
    started = time.monotonic_ns()
    if noreplace:
        if LIBC.renameat2(AT_FDCWD, src.encode(), AT_FDCWD, dst.encode(), RENAME_NOREPLACE):
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code))
    else:
        os.rename(src, dst)
    counts['renames'] += 1
    if logged:
        # CLOCK_MONOTONIC bounds of each committed rename, for the test's independent overlap oracle.
        LOG.write('%d %d\n' % (started, time.monotonic_ns()))


def back(src, dst):
    """Return a moved entry. Only this process uses these names, so a failure is a fixture error."""
    for _ in range(1000):
        try:
            rename(src, dst, noreplace=True)
            return
        except OSError as exc:
            if exc.errno not in (errno.EBUSY, errno.EAGAIN):
                counts['failures'].append({'src': src, 'dst': dst, 'errno': exc.errno})
                raise
    raise OSError(errno.EBUSY, 'back move did not settle')


def dwell():
    """Mostly immediate away-and-back flips, so moves land inside the writer's effect window, not its preflight."""
    if random.random() < 0.1:
        time.sleep(random.choice((0.0002, 0.001)))


def cross():
    rename(os.path.join(C, 'sub'), os.path.join(S, 'sub-away'))
    dwell()
    back(os.path.join(S, 'sub-away'), os.path.join(C, 'sub'))
    counts['cross'] += 1


def within():
    rename(os.path.join(C, 'sub'), os.path.join(C, 'sub-alt'))
    dwell()
    back(os.path.join(C, 'sub-alt'), os.path.join(C, 'sub'))
    counts['within'] += 1


def final():
    leaf = os.path.join(C, 'sub', 'file')
    away = os.path.join(S, 'file-away')
    try:
        rename(leaf, away)
    except FileNotFoundError:
        counts['finalAbsent'] += 1
        return False
    dwell()
    try:
        rename(away, leaf, noreplace=True)
    except FileExistsError:
        # The writer restored the original while we held its published entry: we discard our moved copy. The robot
        # itself removes that inode, so the in-place oracle must not blame the writer for markers inside it.
        DISCARDED.append(os.lstat(away).st_ino)
        os.unlink(away)
        counts['backBlocked'] += 1
        return False
    counts['final'] += 1
    return True


FILE_FORMS = ('RO', 'UC', 'MC', 'LA', 'LAE', 'LD', 'EX')
DIR_FORMS = ('ED', 'EX')
RENAME_EXCHANGE = 2


def exchange(a, b):
    if LIBC.renameat2(AT_FDCWD, a.encode(), AT_FDCWD, b.encode(), RENAME_EXCHANGE):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def targets():
    """Every writer private name (except rescued copies) under sub and dirs, the leaf, and the created directory."""
    found = []
    for parent in (os.path.join(C, 'sub'), os.path.join(C, 'dirs')):
        try:
            names = os.listdir(parent)
        except FileNotFoundError:
            continue
        for name in names:
            if name.startswith('.ploinky-') and not name.startswith('.ploinky-rcv-'):
                found.append((os.path.join(parent, name), False))
    found.append((os.path.join(C, 'sub', 'file'), True))
    found.append((os.path.join(C, 'dirs', 'nd'), True))
    return found


LIBC.statx.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]


def birth(path):
    """statx birth time in ns (AT_SYMLINK_NOFOLLOW), or None."""
    buffer = ctypes.create_string_buffer(256)
    if LIBC.statx(AT_FDCWD, path.encode(), 0x100, 0x800, buffer):
        return None
    mask, = struct.unpack_from('I', buffer, 0)
    seconds, nanos = struct.unpack_from('qI', buffer, 80)
    return seconds * 1000000000 + nanos if mask & 0x800 else None


def identify(path, kind):
    """A payload is recognised by inode number plus its marker bytes (files) or birth time (directories), because
    xfs reuses inode numbers once an inode is freed."""
    info = os.lstat(path)
    if kind == 'dir':
        return {'kind': kind, 'ino': info.st_ino, 'birth': birth(path)}
    with open(path, 'rb') as handle:
        return {'kind': kind, 'ino': info.st_ino, 'marker': handle.read()}


def create_payload(path, marker):
    """Create a payload file and take its identity from the descriptor, never by a second lookup of the name: the
    writer may seize or move the name at any instant after the create."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    try:
        os.write(fd, marker)
        return {'kind': 'file', 'ino': os.fstat(fd).st_ino, 'marker': marker}
    finally:
        os.close(fd)


def is_payload(path, payload):
    try:
        if payload['kind'] == 'dir':
            return os.path.isdir(path) and not os.path.islink(path) and birth(path) == payload['birth']
        if os.path.islink(path) or not os.path.isfile(path):
            return False
        with open(path, 'rb') as handle:
            return handle.read(len(payload['marker']) + 1) == payload['marker']
    except OSError:
        return False


def find_inode(payload):
    """Where the robot's payload is now: the writer may have carried it (give-back, placement) to another name."""
    ino = payload['ino']
    roots = [C, os.path.join(C, 'sub'), os.path.join(C, 'dirs'), S]
    for extra in (os.path.join(C, 'dirs'), S):
        try:
            roots += [entry.path for entry in os.scandir(extra) if entry.is_dir(follow_symlinks=False)]
        except FileNotFoundError:
            pass
    for root in roots:
        try:
            for entry in os.scandir(root):
                if entry.inode() == ino and is_payload(entry.path, payload):
                    return entry.path
        except (FileNotFoundError, NotADirectoryError):
            continue
    return None


def new_payload(kind):
    marker = 'robot-%s-%d' % (seed, counts['attacks'])
    path = os.path.join(S, 'payload-%d' % counts['attacks'])
    if kind == 'dir':
        os.mkdir(path)
        return path, identify(path, kind)
    return path, create_payload(path, marker.encode())


def attack():
    """Robot substitution at a writer name or a user-visible name, in one of the section 10 forms. Every displaced
    entry is kept under a sibling name first (a link, or the moved entry itself); afterwards the robot removes its own
    payload wherever it now is, and puts a displaced user-visible entry back if its name is free. A payload that can
    no longer be found anywhere was removed by someone else: it is recorded as vanished for the test's oracle."""
    choices = [item for item in targets() if os.path.lexists(item[0])]
    if not choices:
        counts['attackIdle'] += 1
        return False
    # An empty directory (a created directory or a writer private directory, briefly empty) is the only target ED can
    # act on, and it exists only for short windows: take it whenever one is there, so ED runs regardless of load.
    empties = []
    for item in choices:
        try:
            if os.path.isdir(item[0]) and not os.path.islink(item[0]) and not os.listdir(item[0]):
                empties.append(item)
        except OSError:
            pass
    target, visible = random.choice(empties) if empties and random.random() < 0.7 else random.choice(choices)
    try:
        info = os.lstat(target)
    except FileNotFoundError:
        return False
    is_dir = os.path.isdir(target) and not os.path.islink(target)
    if is_dir:
        # ED can only replace an empty directory; on a non-empty one it would just fail, so use EX there.
        try:
            form = 'ED' if not os.listdir(target) else 'EX'
        except OSError:
            form = 'EX'
    else:
        form = random.choice(FILE_FORMS)
    counts['attacks'] += 1
    keep = os.path.join(S, 'kept-%d' % counts['attacks'])
    side = os.path.join(S, 'side-%d' % counts['attacks'])
    payload_ino = None
    displaced = None
    try:
        if form in ('RO', 'UC', 'LA', 'EX') and not is_dir:
            os.link(target, keep)
            displaced = keep
        if form == 'RO':
            path, payload_ino = new_payload('file')
            os.rename(path, target)
        elif form == 'UC':
            os.unlink(target)
            payload_ino = create_payload(target, b'robot-%s-uc-%d' % (seed.encode(), counts['attacks']))
        elif form == 'MC':
            os.rename(target, keep)
            displaced = keep
            payload_ino = create_payload(target, b'robot-%s-mc-%d' % (seed.encode(), counts['attacks']))
        elif form == 'LA':
            path, payload_ino = new_payload('file')
            os.unlink(target)
            os.link(path, target)
            os.unlink(path)
        elif form in ('LAE', 'LD'):
            os.link(target, side)
            if form == 'LD':
                dwell()
            os.unlink(side)
        elif form == 'ED':
            path, payload_ino = new_payload('dir')
            os.rename(path, target)
        elif form == 'EX':
            path, payload_ino = new_payload('dir' if is_dir else 'file')
            exchange(path, target)
            if is_dir:
                displaced = path
            else:
                os.unlink(path)  # the exchanged-out entry is also held by the kept link
    except OSError as exc:
        counts['formErrors'][form + ':' + errno.errorcode.get(exc.errno, str(exc.errno))] = \
            counts['formErrors'].get(form + ':' + errno.errorcode.get(exc.errno, str(exc.errno)), 0) + 1
    else:
        counts['forms'][form] += 1
        counts['attackTargets']['visible' if visible else 'private'] += 1
    record = {'attack': counts['attacks'], 'form': form, 'target': os.path.relpath(target, C), 'targetIno': info.st_ino,
              'payloadIno': payload_ino['ino'] if payload_ino else None, 'displaced': bool(displaced)}
    RECENT.append(record)
    del RECENT[:-40]
    dwell()
    cleanup(form, target, visible, payload_ino, displaced, info.st_ino, record)
    return True


PENDING = []


def remove_payload(payload):
    """Remove the robot's payload wherever it is now. Returns False if it cannot be found."""
    for _attempt in range(20):
        where = find_inode(payload)
        if where is None:
            continue
        try:
            if os.path.isdir(where) and not os.path.islink(where):
                os.rmdir(where)
            else:
                os.unlink(where)
            return True
        except FileNotFoundError:
            continue
        except OSError as exc:
            counts['failures'].append({'cleanup': errno.errorcode.get(exc.errno, exc.errno)})
            return True
    return False


def settle_pending():
    """Called when the writer's run has returned: a payload still missing now was removed by someone else."""
    while PENDING:
        item = PENDING.pop()
        if not remove_payload(item['payload']):
            counts['vanished'].append(item['record'])


RECENT = []


def cleanup(form, target, visible, payload_ino, displaced, original_ino, record=None):
    record = record if record is not None else {}
    if payload_ino is not None and not remove_payload(payload_ino):
        record['payload'] = 'pending'
        PENDING.append({'payload': payload_ino, 'record': {'form': form, 'visible': visible, 'name': os.path.basename(target),
                                                       'attack': counts['attacks']}})
    if displaced is None or not os.path.lexists(displaced):
        return
    try:
        if visible and not os.path.lexists(target):
            record['restoredIno'] = os.lstat(displaced).st_ino
            try:
                rename(displaced, target, noreplace=True, logged=False)
                counts['restored'] += 1
                return
            except FileExistsError:
                # The name was taken between the check and the rename (the writer restored it): discard ours.
                counts['restoreRaced'] += 1
        if os.path.isdir(displaced) and not os.path.islink(displaced):
            os.rmdir(displaced)
        else:
            os.unlink(displaced)
        counts['discarded'] += 1
    except OSError as exc:
        counts['failures'].append({'restore': errno.errorcode.get(exc.errno, exc.errno), 'form': form,
                                   'name': os.path.basename(target)})


def attempt(action, label):
    counts['protectedAttempts'] += 1
    try:
        action()
    except OSError as exc:
        key = '%s:%s' % (label, errno.errorcode.get(exc.errno, exc.errno))
        counts['protectedErrors'][key] = counts['protectedErrors'].get(key, 0) + 1
        return
    counts['protectedSuccesses'] += 1
    counts['failures'].append({'protected': label})


def into_protected():
    for name in protected['dirs']:
        attempt(lambda n=name: rename(os.path.join(C, 'sub'), os.path.join(workspace, n, 'sub'), logged=False), 'move-dir-into-' + name)
        attempt(lambda n=name: rename(os.path.join(C, 'sub', 'file'), os.path.join(workspace, n, 'file'), logged=False),
                'move-file-into-' + name)
        attempt(lambda n=name: os.close(os.open(os.path.join(workspace, n, 'planted'), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)),
                'create-in-' + name)
    for name in protected['files']:
        attempt(lambda n=name: rename(os.path.join(workspace, n), os.path.join(C, 'stolen'), logged=False), 'move-out-' + name)


def listing(target):
    try:
        return sorted(os.listdir(target))
    except OSError as exc:
        return ['<errno %d>' % exc.errno]


INPLACE = []
DISCARDED = []
HELD = {'fd': None, 'ino': None}


def hold_leaf():
    """At the start of an in-place window the robot opens the leaf and keeps the descriptor (an editor, a log)."""
    if HELD['fd'] is None:
        try:
            HELD['fd'] = os.open(os.path.join(C, 'sub', 'file'), os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            HELD['ino'] = os.fstat(HELD['fd']).st_ino
        except OSError:
            HELD['fd'] = None


def release_leaf():
    if HELD['fd'] is not None:
        os.close(HELD['fd'])
        HELD['fd'] = None


def in_place():
    """In-place write form (AC-4 timestamped variant). Only while an operation is in progress (a writer private name
    exists under sub): write a unique marker through the descriptor held on the original leaf inode, or through a
    descriptor opened on one of the writer's own file names. Each write's CLOCK_MONOTONIC end time (the writer's
    clock) is recorded so that the oracle can judge a marker found nowhere against the final re-read's start."""
    try:
        private = [os.path.join(C, 'sub', name) for name in os.listdir(os.path.join(C, 'sub'))
                   if name.startswith('.ploinky-') and not name.startswith(('.ploinky-rcv-', '.ploinky-dir-'))]
    except FileNotFoundError:
        private = []
    if not private:
        counts['inplaceIdle'] += 1
        return
    own = None
    if HELD['fd'] is not None and random.random() < 0.6:
        fd, name, close = HELD['fd'], 'held-leaf', False
    else:
        target = random.choice(private)
        try:
            fd = os.open(target, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            counts['inplaceSkipped'] += 1
            return
        name, close = os.path.basename(target), True
    try:
        ino = os.fstat(fd).st_ino
        marker = 'IP-%s-%d' % (seed, counts['inplace'])
        # Each marker at its own offset, so the robot never overwrites one of its own earlier markers.
        os.pwrite(fd, marker.encode(), 32 * (1 + counts['inplace']))
        ended = time.monotonic_ns()
    finally:
        if close:
            os.close(fd)
    counts['inplace'] += 1
    INPLACE.append({'marker': marker, 'tEnd': ended, 'ino': ino, 'name': name, 'visible': False})


def control(block):
    ready, _, _ = select.select([sys.stdin], [], [], None if block else 0)
    return sys.stdin.readline().strip() if ready else None


def main():
    root_mount = mount_id(workspace)
    mounts = {name: mount_id(os.path.join(workspace, name)) for name in protected['dirs'] + protected['files']}
    emit('ready', rootMount=root_mount, mounts=mounts, pid=os.getpid())
    command = control(True)
    kinds = (cross, within, final, attack, cross, within, final, attack, into_protected)
    step = 0
    pauses = 0
    inplace_mode = False
    while command != 'stop':
        if command == 'pause':
            settle_pending()
            LOG.flush()
            release_leaf()
            emit('paused', counts=counts, recent=RECENT[-12:], inplace=INPLACE[:], discarded=DISCARDED[:])
            del INPLACE[:]
            del DISCARDED[:]
            pauses += 1
            command = control(True)
            continue
        if command == 'run-inplace':
            inplace_mode = True
            hold_leaf()
        elif command == 'run':
            inplace_mode = False
        # Attacks run only in every other operation window, so that move-only operations are judged as well; every
        # fourth window is quiet (no moves, attacks or writes) so completed operations occur whatever the load.
        attacking = pauses % 2 == 1
        if pauses % 4 == 2:
            counts['quietWindows'] += 1
            command = control(True)
            continue
        burst_end = time.monotonic() + random.uniform(0, 0.03)
        while time.monotonic() < burst_end:
            action = kinds[step % len(kinds)]
            step += 1
            if action is into_protected:
                into_protected()
            elif action is attack:
                if inplace_mode:
                    in_place()
                elif attacking:
                    attack()
                else:
                    counts['attackSkipped'] += 1
            elif action() is not False:
                counts['completed'] += 1
        idle_end = time.monotonic() + random.uniform(0, 0.06)
        while time.monotonic() < idle_end:
            command = control(False) or command
            if command in ('pause', 'stop'):
                break
            time.sleep(0.002)
        else:
            command = control(False) or ('run-inplace' if inplace_mode else 'run')
    emit('stopped', counts=counts, masks={name: listing(os.path.join(workspace, name)) for name in protected['dirs']})


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:  # pylint: disable=broad-except
        emit('error', error='%s: %s' % (type(exc).__name__, exc), counts=counts)
        sys.exit(1)
