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
C = os.path.join(workspace, checkout)
S = os.path.join(workspace, sibling)
counts = {'completed': 0, 'cross': 0, 'within': 0, 'final': 0, 'renames': 0, 'finalAbsent': 0, 'backBlocked': 0,
          'substituted': 0, 'substituteIdle': 0, 'substituteDeleted': 0,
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
        # The writer restored the original while we held its published entry: we discard our moved copy.
        os.unlink(away)
        counts['backBlocked'] += 1
        return False
    counts['final'] += 1
    return True


def substitute():
    """Robot attack on reserved names: move a writer backup or trash entry aside, put our own file or directory
    under its name, then remove ours and give the writer's entry back."""
    sub = os.path.join(C, 'sub')
    try:
        names = [name for name in os.listdir(sub) if name.startswith(('.ploinky-bak-', '.ploinky-tra-'))]
    except FileNotFoundError:
        names = []
    if not names:
        counts['substituteIdle'] += 1
        return False
    reserved = os.path.join(sub, names[0])
    aside = os.path.join(S, 'subst-aside')
    try:
        rename(reserved, aside)
    except FileNotFoundError:
        return False
    try:
        swap(reserved, aside)
    except OSError as exc:
        # Something took our substitute or the writer's entry: a test failure, recorded rather than a crash.
        counts['failures'].append({'substitute': errno.errorcode.get(exc.errno, exc.errno), 'name': names[0]})
        if os.path.lexists(aside) and not os.path.lexists(reserved):
            back(aside, reserved)
    return True


def swap(reserved, aside):
    as_directory = counts['substituted'] % 2 == 1
    created = None
    try:
        if as_directory:
            os.mkdir(reserved)
            with open(os.path.join(reserved, 'inner'), 'w', encoding='ascii') as handle:
                handle.write('robot')
        else:
            fd = os.open(reserved, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            os.write(fd, b'robot')
            os.close(fd)
        created = os.lstat(reserved).st_ino
    except FileExistsError:
        pass
    except FileNotFoundError:
        # The writer's verified unlink of its backup name hit our freshly swapped-in file (see the oracle).
        counts['substituteDeleted'] += 1
    dwell()
    if created is not None:
        try:
            info = os.lstat(reserved)
        except FileNotFoundError:
            info = None
            counts['substituteDeleted'] += 1
        if info is not None and info.st_ino == created:
            if as_directory:
                os.unlink(os.path.join(reserved, 'inner'))
                os.rmdir(reserved)
            else:
                os.unlink(reserved)
        elif info is not None:
            counts['failures'].append({'substitute': 'name held by another entry'})
    back(aside, reserved)
    counts['substituted'] += 1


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


def control(block):
    ready, _, _ = select.select([sys.stdin], [], [], None if block else 0)
    return sys.stdin.readline().strip() if ready else None


def main():
    root_mount = mount_id(workspace)
    mounts = {name: mount_id(os.path.join(workspace, name)) for name in protected['dirs'] + protected['files']}
    emit('ready', rootMount=root_mount, mounts=mounts, pid=os.getpid())
    command = control(True)
    kinds = (cross, within, final, substitute, cross, within, final, substitute, into_protected)
    step = 0
    while command != 'stop':
        if command == 'pause':
            LOG.flush()
            emit('paused', counts=counts)
            command = control(True)
            continue
        burst_end = time.monotonic() + random.uniform(0, 0.03)
        while time.monotonic() < burst_end:
            action = kinds[step % len(kinds)]
            step += 1
            if action is into_protected:
                into_protected()
            elif action is substitute:
                substitute()
            elif action() is not False:
                counts['completed'] += 1
        idle_end = time.monotonic() + random.uniform(0, 0.06)
        while time.monotonic() < idle_end:
            command = control(False) or command
            if command in ('pause', 'stop'):
                break
            time.sleep(0.002)
        else:
            command = control(False) or 'run'
    emit('stopped', counts=counts, masks={name: listing(os.path.join(workspace, name)) for name in protected['dirs']})


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:  # pylint: disable=broad-except
        emit('error', error='%s: %s' % (type(exc).__name__, exc), counts=counts)
        sys.exit(1)
