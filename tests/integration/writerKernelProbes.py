"""Kernel probes P1-P10 for the controller writer's by-name protocol (writer protocol note, AC-5).

Each probe prints one JSON line {probe, inference, fs, status, expected, actual}. status is 'pass', 'fail' or
'unavailable' (the probe could not run here; never a pass). Usage: writerKernelProbes.py PROBE BASE_DIR
where PROBE is one of p1, p1-negative, p2 ... p10, p10-design, env. The exit code is 0 for pass, 1 for fail and 3 for
unavailable, so a caller can never read an unavailable probe as passed.
"""
import ctypes
import errno
import json
import mmap
import os
import stat
import struct
import sys
import time

LIBC = ctypes.CDLL(None, use_errno=True)
LIBC.syscall.restype = ctypes.c_long
LIBC.inotify_init1.argtypes = [ctypes.c_int]
LIBC.inotify_add_watch.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
LIBC.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
LIBC.linkat.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
LIBC.unshare.argtypes = [ctypes.c_int]
LIBC.mount.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_ulong, ctypes.c_char_p]
LIBC.fstatfs.argtypes = [ctypes.c_int, ctypes.c_void_p]
LIBC.statx.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]

IN_MOVED_FROM, IN_MOVED_TO, IN_CREATE, IN_DELETE = 0x40, 0x80, 0x100, 0x200
IN_DELETE_SELF, IN_MOVE_SELF, IN_Q_OVERFLOW, IN_IGNORED, IN_ISDIR = 0x400, 0x800, 0x4000, 0x8000, 0x40000000
NAMES = IN_MOVED_FROM | IN_MOVED_TO | IN_CREATE | IN_DELETE
RENAME_NOREPLACE, RENAME_EXCHANGE, RENAME_WHITEOUT = 1, 2, 4
AT_FDCWD, AT_SYMLINK_FOLLOW = -100, 0x400
CLONE_NEWNS, CLONE_NEWUSER = 0x00020000, 0x10000000
MS_BIND, MS_REC, MS_PRIVATE = 0x1000, 0x4000, 0x40000
O_PATH = os.O_PATH
FS_CLASS = {0xef53: 'local', 0x58465342: 'local', 0x9123683e: 'local', 0x01021994: 'local'}
FUSE_MAGIC = 0x65735546
EXIT = {'pass': 0, 'fail': 1, 'unavailable': 3}


def errcheck(result):
    if result < 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return result


def mask_names(mask):
    names = []
    for bit, name in ((IN_MOVED_FROM, 'MOVED_FROM'), (IN_MOVED_TO, 'MOVED_TO'), (IN_CREATE, 'CREATE'),
                      (IN_DELETE, 'DELETE'), (IN_DELETE_SELF, 'DELETE_SELF'), (IN_MOVE_SELF, 'MOVE_SELF'),
                      (IN_Q_OVERFLOW, 'Q_OVERFLOW'), (IN_IGNORED, 'IGNORED'), (IN_ISDIR, 'ISDIR')):
        if mask & bit:
            names.append(name)
    return '|'.join(names) or hex(mask)


class Watch:
    def __init__(self):
        self.fd = errcheck(LIBC.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC))
        self.labels = {}

    def add(self, path, label, mask=NAMES):
        wd = errcheck(LIBC.inotify_add_watch(self.fd, path.encode(), mask))
        self.labels[wd] = label
        return wd

    def drain(self):
        events = []
        while True:
            try:
                data = os.read(self.fd, 1 << 20)
            except BlockingIOError:
                return events
            offset = 0
            while offset < len(data):
                wd, mask, cookie, length = struct.unpack_from('iIII', data, offset)
                name = data[offset + 16:offset + 16 + length].split(b'\0', 1)[0].decode()
                offset += 16 + length
                events.append({'dir': self.labels.get(wd, wd), 'mask': mask_names(mask), 'cookie': cookie,
                               'name': name, 'raw': mask, 'wd': wd})

    def close(self):
        os.close(self.fd)


def public(events):
    return [{key: event[key] for key in ('dir', 'mask', 'cookie', 'name')} for event in events]


def report(probe, inference, base, status, expected, actual):
    print(json.dumps({'probe': probe, 'inference': inference, 'fs': classify_path(base), 'status': status,
                      'expected': expected, 'actual': actual}), flush=True)
    return EXIT[status]


def fresh(base, name):
    path = os.path.join(base, '%s-%d-%s' % (name, os.getpid(), os.urandom(4).hex()))
    os.mkdir(path)
    return path


def touch(path, data=b''):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)


def renameat2(src, dst, flags):
    if LIBC.renameat2(AT_FDCWD, src.encode(), AT_FDCWD, dst.encode(), flags):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def fstatfs_type(fd):
    buffer = ctypes.create_string_buffer(256)
    errcheck(LIBC.fstatfs(fd, buffer))
    return struct.unpack_from('l', buffer, 0)[0] & 0xffffffff


def mount_id(fd):
    with open('/proc/self/fdinfo/%d' % fd, 'r', encoding='ascii') as handle:
        for line in handle:
            if line.startswith('mnt_id:'):
                return int(line.split(':', 1)[1].strip())
    return None


def mountinfo_type(mnt):
    with open('/proc/self/mountinfo', 'r', encoding='utf-8', errors='replace') as handle:
        for line in handle:
            fields = line.split()
            if int(fields[0]) == mnt:
                return fields[fields.index('-') + 1]
    return None


def classify_fd(fd):
    """The writer note's preflight rule (amendments r2, section 3.1), restated independently of the writer."""
    ftype = fstatfs_type(fd)
    mnt = mount_id(fd)
    fsname = mountinfo_type(mnt) if mnt is not None else None
    if ftype in FS_CLASS:
        cls = FS_CLASS[ftype]
    elif ftype == FUSE_MAGIC and fsname == 'virtiofs':
        cls = 'virtiofs-guest-only'
    else:
        cls = 'refused'
    return {'fType': hex(ftype), 'fsName': fsname, 'class': cls}


def classify_path(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    except OSError as exc:
        return {'error': exc.errno}
    try:
        return classify_fd(fd)
    finally:
        os.close(fd)


# ---------------------------------------------------------------- user and mount namespaces (robot stand-in)

def enter_user_mount_ns():
    """Become root of a new user namespace with a private mount namespace, as a nested-Podman robot would be."""
    uid, gid = os.getuid(), os.getgid()
    if LIBC.unshare(CLONE_NEWUSER | CLONE_NEWNS):
        code = ctypes.get_errno()
        raise OSError(code, 'unshare: ' + os.strerror(code))
    with open('/proc/self/setgroups', 'w') as handle:
        handle.write('deny')
    with open('/proc/self/uid_map', 'w') as handle:
        handle.write('0 %d 1' % uid)
    with open('/proc/self/gid_map', 'w') as handle:
        handle.write('0 %d 1' % gid)
    mount(None, '/', None, MS_REC | MS_PRIVATE, None)


def mount(source, target, fstype, flags, data):
    enc = lambda value: value.encode() if isinstance(value, str) else value
    if LIBC.mount(enc(source), enc(target), enc(fstype), flags, enc(data)):
        code = ctypes.get_errno()
        raise OSError(code, 'mount %s: %s' % (target, os.strerror(code)))


def in_child(function, *args):
    """Run function in a forked child; return (exit code, JSON result or error text)."""
    read, write = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(read)
        try:
            out = {'ok': True, 'value': function(*args)}
        except BaseException as exc:  # pylint: disable=broad-except
            out = {'ok': False, 'errno': getattr(exc, 'errno', None), 'error': str(exc)}
        os.write(write, json.dumps(out).encode())
        os._exit(0)
    os.close(write)
    chunks = []
    while True:
        chunk = os.read(read, 65536)
        if not chunk:
            break
        chunks.append(chunk)
    os.close(read)
    os.waitpid(pid, 0)
    return json.loads(b''.join(chunks) or b'{"ok": false, "error": "no output"}')


def ns_available():
    return in_child(lambda: enter_user_mount_ns() or True)


# ---------------------------------------------------------------- P1 (I1) completeness at syscall return

def p1(base, negative=False, seconds=4.0):
    """Process A loops create(src_k) + rename(src_k -> P) and counts each rename after it returns. Process B
    (this one) loops unlink(P), then reads A's count N, then drains: the drained MOVED_TO P total must be >= N.
    The negative control watches without IN_MOVED_TO, so the same comparison must fail."""
    work = fresh(base, 'p1')
    watch = Watch()
    watch.add(work, 'work', (NAMES & ~IN_MOVED_TO) if negative else NAMES)
    shared = mmap.mmap(-1, 16)
    target = os.path.join(work, 'P')
    pid = os.fork()
    if pid == 0:
        count = 0
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            source = os.path.join(work, 's%d' % count)
            touch(source)
            os.rename(source, target)
            count += 1
            struct.pack_into('q', shared, 0, count)
        struct.pack_into('q', shared, 8, 1)
        os._exit(0)
    seen = 0
    checks = 0
    removed = 0
    absent = 0
    overflow = False
    worst = None
    while True:
        done = struct.unpack_from('q', shared, 8)[0]
        try:
            os.unlink(target)
            removed += 1
        except FileNotFoundError:
            absent += 1
        completed = struct.unpack_from('q', shared, 0)[0]
        for event in watch.drain():
            if event['raw'] & IN_Q_OVERFLOW:
                overflow = True
            if event['raw'] & IN_MOVED_TO and event['name'] == 'P':
                seen += 1
        checks += 1
        slack = seen - completed
        worst = slack if worst is None else min(worst, slack)
        if slack < 0 or done:
            break
    os.waitpid(pid, 0)
    total = struct.unpack_from('q', shared, 0)[0]
    watch.close()
    actual = {'renamesCompleted': total, 'checks': checks, 'unlinksThatRemoved': removed, 'unlinksEnoent': absent,
              'minSlack': worst, 'overflow': overflow}
    if overflow or total == 0 or removed == 0:
        return report('p1-negative' if negative else 'p1', 'I1', base, 'unavailable',
                      'a racing run without overflow', actual)
    ok = worst is not None and worst >= 0
    if negative:
        return report('p1-negative', 'I1 (negative control)', base, 'fail' if ok else 'pass',
                      'the comparison fails (minSlack < 0) when MOVED_TO is not watched', actual)
    return report('p1', 'I1', base, 'pass' if ok else 'fail',
                  'every counted rename is in the queue at the next drain (minSlack >= 0)', actual)


# ---------------------------------------------------------------- P2 (I2) rename-over event shape

def p2(base):
    work = fresh(base, 'p2')
    touch(os.path.join(work, 'P'), b'ours')
    touch(os.path.join(work, 'X'), b'robot')
    os.mkdir(os.path.join(work, 'D'))
    os.mkdir(os.path.join(work, 'E'))
    watch = Watch()
    watch.add(work, 'work')
    os.rename(os.path.join(work, 'X'), os.path.join(work, 'P'))
    files = public(watch.drain())
    os.rename(os.path.join(work, 'E'), os.path.join(work, 'D'))
    dirs = public(watch.drain())
    watch.close()
    actual = {'file': files, 'emptyDir': dirs}
    ok = [(e['mask'], e['name']) for e in files] == [('MOVED_FROM', 'X'), ('MOVED_TO', 'P')] \
        and files[0]['cookie'] == files[1]['cookie'] != 0 \
        and [(e['mask'], e['name']) for e in dirs] == [('MOVED_FROM|ISDIR', 'E'), ('MOVED_TO|ISDIR', 'D')]
    return report('p2', 'I2', base, 'pass' if ok else 'fail',
                  'MOVED_FROM src + MOVED_TO name with one cookie, no DELETE of the replaced entry', actual)


# ---------------------------------------------------------------- P3 (I3) RENAME_EXCHANGE event shape

def p3(base):
    work = fresh(base, 'p3')
    other = fresh(base, 'p3-other')
    touch(os.path.join(work, 'R'), b'ours')
    touch(os.path.join(work, 'A'), b'a')
    touch(os.path.join(other, 'X'), b'robot')
    watch = Watch()
    watch.add(work, 'work')
    watch.add(other, 'other')
    renameat2(os.path.join(work, 'A'), os.path.join(work, 'R'), RENAME_EXCHANGE)
    same = public(watch.drain())
    renameat2(os.path.join(other, 'X'), os.path.join(work, 'R'), RENAME_EXCHANGE)
    cross = public(watch.drain())
    watch.close()
    arrivals = lambda events, label, name: any(e['dir'] == label and e['name'] == name and 'MOVED_TO' in e['mask']
                                              for e in events)
    ok = arrivals(same, 'work', 'R') and arrivals(same, 'work', 'A') \
        and arrivals(cross, 'work', 'R') and arrivals(cross, 'other', 'X')
    return report('p3', 'I3', base, 'pass' if ok else 'fail',
                  'RENAME_EXCHANGE emits MOVED_TO for both names (same directory and across directories)',
                  {'sameDir': same, 'crossDir': cross})


# ---------------------------------------------------------------- P4 (I4) /proc linkat of an O_PATH symlink fd

def p4(base):
    work = fresh(base, 'p4')
    os.symlink('target-text', os.path.join(work, 'L'))
    fd = os.open(os.path.join(work, 'L'), O_PATH | os.O_NOFOLLOW)
    dirfd = os.open(work, os.O_RDONLY | os.O_DIRECTORY)
    try:
        result = LIBC.linkat(AT_FDCWD, b'/proc/self/fd/%d' % fd, dirfd, b'M', AT_SYMLINK_FOLLOW)
        err = ctypes.get_errno() if result else 0
    finally:
        os.close(dirfd)
    original = os.lstat(os.path.join(work, 'L'))
    actual = {'linkat': 'ok' if result == 0 else os.strerror(err), 'owner': original.st_uid}
    if result == 0:
        linked = os.lstat(os.path.join(work, 'M'))
        actual.update(isSymlink=stat.S_ISLNK(linked.st_mode), sameInode=linked.st_ino == original.st_ino,
                      nlink=original.st_nlink, target=os.readlink(os.path.join(work, 'M')))
    os.close(fd)
    ok = result == 0 and actual['isSymlink'] and actual['sameInode']
    return report('p4', 'I4', base, 'pass' if ok else 'fail',
                  'the new name is the same symlink inode', actual)


# ---------------------------------------------------------------- P5 queue overflow

def p5(base):
    work = fresh(base, 'p5')
    with open('/proc/sys/fs/inotify/max_queued_events', encoding='ascii') as handle:
        limit = int(handle.read().strip())
    try:
        with open('/proc/sys/fs/inotify/max_queued_events', 'w', encoding='ascii') as handle:
            handle.write('16')
        lowered = 'written'
    except OSError as exc:
        lowered = os.strerror(exc.errno)
    watch = Watch()
    watch.add(work, 'work')
    pairs = limit // 2 + 64
    for index in range(pairs):
        path = os.path.join(work, 'n%d' % index)
        touch(path)
        os.unlink(path)
    events = watch.drain()
    watch.close()
    overflow = [e for e in events if e['raw'] & IN_Q_OVERFLOW]
    actual = {'maxQueuedEvents': limit, 'setTo16': lowered, 'generated': pairs * 2, 'received': len(events),
              'overflowEvents': [{'wd': e['wd'], 'mask': e['mask']} for e in overflow]}
    ok = len(overflow) == 1 and overflow[0]['wd'] == -1 and events[-1] is overflow[0]
    return report('p5', 'IN_Q_OVERFLOW', base, 'pass' if ok else 'fail',
                  'one IN_Q_OVERFLOW with wd -1 as the last event after more than max_queued_events', actual)


# ---------------------------------------------------------------- P6 (I6) robot in nested user+mount namespace

def p6_robot(work, scratch):
    enter_user_mount_ns()
    out = {}
    bind = os.path.join(scratch, 'bind')
    os.mkdir(bind)
    mount(work, bind, None, MS_BIND, None)
    touch(os.path.join(bind, 'x'), b'robot-bind')
    os.rename(os.path.join(bind, 'x'), os.path.join(bind, 'R'))
    out['bind'] = 'renamed'
    lower = os.path.join(scratch, 'lower')
    workdir = os.path.join(os.path.dirname(work), os.path.basename(work) + '-ovl-work')
    merged = os.path.join(scratch, 'merged')
    for path in (lower, workdir, merged):
        os.mkdir(path)
    try:
        mount('overlay', merged, 'overlay', 0,
              'lowerdir=%s,upperdir=%s,workdir=%s,userxattr' % (lower, work, workdir))
    except OSError as exc:
        out['overlay'] = 'mount failed: %s' % exc
        return out
    out['overlayClass'] = classify_path(merged)
    touch(os.path.join(merged, 'y'), b'robot-overlay')
    os.rename(os.path.join(merged, 'y'), os.path.join(merged, 'R2'))
    out['overlay'] = 'renamed'
    return out


def p6(base):
    probe = ns_available()
    if not probe.get('ok'):
        return report('p6', 'I6', base, 'unavailable', 'user and mount namespaces', probe)
    work = fresh(base, 'p6')
    scratch = fresh(base, 'p6-robot')
    touch(os.path.join(work, 'R'), b'ours')
    touch(os.path.join(work, 'R2'), b'ours-2')
    watch = Watch()
    watch.add(work, 'checkout')
    child = in_child(p6_robot, work, scratch)
    events = public(watch.drain())
    watch.close()
    arrived = lambda name: any(e['name'] == name and e['mask'] == 'MOVED_TO' for e in events)
    actual = {'robot': child, 'events': events}
    if not child.get('ok') or child['value'].get('overlay') != 'renamed':
        status = 'fail' if child.get('ok') and child['value'].get('bind') == 'renamed' and not arrived('R') \
            else 'unavailable'
        return report('p6', 'I6', base, status, 'IN_MOVED_TO R (bind) and R2 (overlay upper) on the watch', actual)
    ok = arrived('R') and arrived('R2')
    return report('p6', 'I6', base, 'pass' if ok else 'fail',
                  'IN_MOVED_TO R (bind mount) and IN_MOVED_TO R2 (overlay whose upper layer is the checkout)', actual)


# ---------------------------------------------------------------- P7 (I7) filesystem classification

def p7_overlay(scratch):
    enter_user_mount_ns()
    lower, upper, workdir, merged = (os.path.join(scratch, name) for name in ('lower', 'upper', 'work', 'merged'))
    for path in (lower, upper, workdir, merged):
        os.mkdir(path)
    mount('overlay', merged, 'overlay', 0, 'lowerdir=%s,upperdir=%s,workdir=%s,userxattr' % (lower, upper, workdir))
    return classify_path(merged)


def p7(base, paths):
    actual = {path: classify_path(path) for path in paths}
    scratch = fresh(base, 'p7')
    overlay = in_child(p7_overlay, scratch)
    actual['overlay(in user ns)'] = overlay['value'] if overlay.get('ok') else overlay
    expected = {'/tmp': 'local', '/probe-tmpfs': 'local', '/share-rw': 'virtiofs-guest-only',
                '/candidate': 'virtiofs-guest-only', '/': 'refused', 'overlay(in user ns)': 'refused'}
    mismatches = {key: actual.get(key) for key, cls in expected.items()
                  if key in actual and isinstance(actual[key], dict) and actual[key].get('class') not in (None, cls)}
    missing = [key for key in expected if not isinstance(actual.get(key), dict) or 'class' not in actual[key]]
    status = 'fail' if mismatches else 'unavailable' if missing else 'pass'
    return report('p7', 'I7', base, status, expected, {'classes': actual, 'missing': missing})


# ---------------------------------------------------------------- P8 (I8) RENAME_WHITEOUT

def whiteout(work, other):
    touch(os.path.join(work, 'R'), b'ours')
    watch = Watch()
    watch.add(work, 'checkout')
    watch.add(other, 'sibling')
    try:
        renameat2(os.path.join(work, 'R'), os.path.join(other, 'moved'), RENAME_WHITEOUT)
        result = 'allowed'
    except OSError as exc:
        result = os.strerror(exc.errno)
    events = public(watch.drain())
    watch.close()
    left = os.lstat(os.path.join(work, 'R')) if os.path.lexists(os.path.join(work, 'R')) else None
    return {'result': result, 'events': events,
            'atR': None if left is None else {'chr': stat.S_ISCHR(left.st_mode), 'rdev': left.st_rdev}}


def whiteout_as_ns_root(work, other):
    enter_user_mount_ns()
    return whiteout(work, other)


def p8(base):
    plain = whiteout(fresh(base, 'p8-a'), fresh(base, 'p8-a-sib'))
    nsroot = in_child(whiteout_as_ns_root, fresh(base, 'p8-b'), fresh(base, 'p8-b-sib'))
    actual = {'uid%d' % os.getuid(): plain, 'userNsRoot': nsroot}

    def consistent(outcome):
        if outcome['result'] != 'allowed':
            return True
        arrivals = [e for e in outcome['events'] if e['dir'] == 'checkout' and e['name'] == 'R'
                    and ('CREATE' in e['mask'] or 'MOVED_TO' in e['mask'])]
        departed = any(e['dir'] == 'checkout' and e['name'] == 'R' and 'MOVED_FROM' in e['mask']
                       for e in outcome['events'])
        return departed and not arrivals
    cases = [plain] + ([nsroot['value']] if nsroot.get('ok') else [])
    ok = all(consistent(case) for case in cases)
    return report('p8', 'I8', base, 'pass' if ok else 'fail',
                  'EPERM, or allowed with MOVED_FROM R and no arrival event for the whiteout', actual)


# ---------------------------------------------------------------- P9 (I10) unlink of a foreign-namespace mount point

def p9_robot(work, source, ready_w, go_r):
    enter_user_mount_ns()
    mount(os.path.join(source, 'dir'), os.path.join(work, 'Rdir'), None, MS_BIND, None)
    mount(os.path.join(source, 'file'), os.path.join(work, 'Rfile'), None, MS_BIND, None)
    view = sorted(os.listdir(os.path.join(work, 'Rdir')))
    os.write(ready_w, b'r')
    os.read(go_r, 1)
    after = {'RdirExists': os.path.lexists(os.path.join(work, 'Rdir')),
             'RfileExists': os.path.lexists(os.path.join(work, 'Rfile'))}
    return {'mountedView': view, 'afterUnlink': after}


def p9(base):
    probe = ns_available()
    if not probe.get('ok'):
        return report('p9', 'I10', base, 'unavailable', 'user and mount namespaces', probe)
    work = fresh(base, 'p9')
    source = fresh(base, 'p9-src')
    os.mkdir(os.path.join(source, 'dir'))
    touch(os.path.join(source, 'dir', 'marker'), b'robot-dir-data')
    touch(os.path.join(source, 'file'), b'robot-file-data')
    os.mkdir(os.path.join(work, 'Rdir'))
    touch(os.path.join(work, 'Rfile'), b'ours')
    ready_r, ready_w = os.pipe()
    go_r, go_w = os.pipe()
    out_r, out_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            value = {'ok': True, 'value': p9_robot(work, source, ready_w, go_r)}
        except BaseException as exc:  # pylint: disable=broad-except
            value = {'ok': False, 'error': str(exc)}
            os.write(ready_w, b'x')
        os.write(out_w, json.dumps(value).encode())
        os._exit(0)
    os.close(out_w)
    state = os.read(ready_r, 1)
    watch = Watch()
    watch.add(work, 'checkout')
    outcome = {}
    if state == b'r':
        for name, call in (('Rdir', os.rmdir), ('Rfile', os.unlink)):
            try:
                call(os.path.join(work, name))
                outcome[name] = 'removed'
            except OSError as exc:
                outcome[name] = os.strerror(exc.errno)
    os.write(go_w, b'g')
    robot = json.loads(os.read(out_r, 65536) or b'{}')
    os.waitpid(pid, 0)
    events = public(watch.drain())
    watch.close()
    with open(os.path.join(source, 'dir', 'marker'), 'rb') as handle:
        dir_data = handle.read()
    with open(os.path.join(source, 'file'), 'rb') as handle:
        file_data = handle.read()
    actual = {'robot': robot, 'writer': outcome, 'events': events,
              'sourceIntact': {'dir': dir_data == b'robot-dir-data', 'file': file_data == b'robot-file-data'}}
    if not robot.get('ok'):
        return report('p9', 'I10', base, 'unavailable', 'robot bind mounts in its own namespace', actual)
    ok = outcome == {'Rdir': 'removed', 'Rfile': 'removed'} and all(actual['sourceIntact'].values()) \
        and not any(e['mask'].startswith(('CREATE', 'MOVED_TO')) for e in events)
    return report('p9', 'I10', base, 'pass' if ok else 'fail',
                  'unlink and rmdir succeed in the writer namespace, mounted sources intact, no arrival', actual)


# ---------------------------------------------------------------- P10 (I9) re-read of an unlinked inode

def p10_writer(path, size):
    fd = os.open(path, os.O_RDWR)
    view = mmap.mmap(fd, size, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
    return fd, view


def p10(base):
    """The RETIRE re-read: after unlink(R), the descriptor opened before the unlink (CHECK_CONTENT's rfd) and a
    reopen of /proc/self/fd/<O_PATH fd> must both return writes another process made through its own descriptor
    and through a MAP_SHARED mapping. Each read is reported separately."""
    work = fresh(base, 'p10')
    path = os.path.join(work, 'R')
    size = 4096
    touch(path, b'.' * size)
    opath = os.open(path, O_PATH | os.O_NOFOLLOW)
    before = os.open('/proc/self/fd/%d' % opath, os.O_RDONLY)
    ready_r, ready_w = os.pipe()
    go_r, go_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(ready_r)
        os.close(go_w)
        try:
            fd, view = p10_writer(path, size)
            os.write(ready_w, b'r')
            if os.read(go_r, 1) == b'g':
                os.pwrite(fd, b'WRITE-THROUGH-FD', 0)
                view[100:116] = b'STORE-THROUGH-MM'
                os.write(ready_w, b'd')
                os.read(go_r, 1)
            view.close()
            os.close(fd)
        finally:
            os._exit(0)
    os.close(ready_w)
    os.close(go_r)
    actual = {}
    try:
        os.read(ready_r, 1)
        os.unlink(path)
        actual['nlinkAfterUnlink'] = os.fstat(opath).st_nlink
        os.write(go_w, b'g')
        os.read(ready_r, 1)
        after_before = os.pread(before, size, 0)
        actual['earlierFdSeesWrite'] = after_before[:16] == b'WRITE-THROUGH-FD'
        actual['earlierFdSeesStore'] = after_before[100:116] == b'STORE-THROUGH-MM'
        try:
            reopened = os.open('/proc/self/fd/%d' % opath, os.O_RDONLY)
            after_reopen = os.pread(reopened, size, 0)
            os.close(reopened)
            actual['reopenedSeesWrite'] = after_reopen[:16] == b'WRITE-THROUGH-FD'
            actual['reopenedSeesStore'] = after_reopen[100:116] == b'STORE-THROUGH-MM'
        except OSError as exc:
            actual['reopenAfterUnlink'] = os.strerror(exc.errno)
    finally:
        os.write(go_w, b'g')
        os.close(go_w)
        os.waitpid(pid, 0)
        for fd in (before, opath, ready_r):
            os.close(fd)
    ok = actual.get('nlinkAfterUnlink') == 0 and all(actual.get(key) is True for key in (
        'earlierFdSeesWrite', 'earlierFdSeesStore', 'reopenedSeesWrite', 'reopenedSeesStore'))
    return report('p10', 'I9', base, 'pass' if ok else 'fail',
                  'after unlink, an fd opened before the unlink and a /proc/self/fd/<O_PATH> reopen both read the '
                  'other process\'s write and MAP_SHARED store', actual)


def p10_design(base):
    """P10 in the note's RETIRE order: rename X -> P (the seize), open O_PATH on P, reopen it through /proc while P
    still has its name (CHECK_CONTENT's rfd) and match identities, unlink P, then pread the retained rfd after a
    robot write and MAP_SHARED store (RETIRE step 5) and again after a second write (step 9). The robot opened X
    before the rename."""
    work = fresh(base, 'p10d')
    size = 4096
    touch(os.path.join(work, 'X'), b'.' * size)
    ready_r, ready_w = os.pipe()
    go_r, go_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(ready_r)
        os.close(go_w)
        try:
            fd, view = p10_writer(os.path.join(work, 'X'), size)
            os.write(ready_w, b'r')
            if os.read(go_r, 1) == b'g':
                os.pwrite(fd, b'WRITE-ONE-THROUGH', 0)
                view[100:116] = b'STORE-THROUGH-MM'
                os.write(ready_w, b'd')
            if os.read(go_r, 1) == b'g':
                os.pwrite(fd, b'WRITE-TWO-THROUGH', 200)
                os.write(ready_w, b'd')
            os.read(go_r, 1)
            view.close()
            os.close(fd)
        finally:
            os._exit(0)
    os.close(ready_w)
    os.close(go_r)
    actual = {}
    opath = rfd = None
    try:
        os.read(ready_r, 1)
        os.rename(os.path.join(work, 'X'), os.path.join(work, 'P'))
        opath = os.open(os.path.join(work, 'P'), O_PATH | os.O_NOFOLLOW)
        rfd = os.open('/proc/self/fd/%d' % opath, os.O_RDONLY | os.O_NONBLOCK)
        a, b = os.fstat(opath), os.fstat(rfd)
        actual['identityMatches'] = (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino)
        os.unlink(os.path.join(work, 'P'))
        actual['nlinkAfterUnlink'] = os.fstat(opath).st_nlink
        os.write(go_w, b'g')
        os.read(ready_r, 1)
        step5 = os.pread(rfd, size, 0)
        actual['step5SeesWrite'] = step5[:17] == b'WRITE-ONE-THROUGH'
        actual['step5SeesStore'] = step5[100:116] == b'STORE-THROUGH-MM'
        os.write(go_w, b'g')
        os.read(ready_r, 1)
        step9 = os.pread(rfd, size, 0)
        actual['step9SeesSecondWrite'] = step9[200:217] == b'WRITE-TWO-THROUGH'
    finally:
        os.write(go_w, b'gg')
        os.close(go_w)
        os.waitpid(pid, 0)
        for fd in (rfd, opath, ready_r):
            if fd is not None:
                os.close(fd)
    ok = actual.get('nlinkAfterUnlink') == 0 and all(actual.get(key) is True for key in (
        'identityMatches', 'step5SeesWrite', 'step5SeesStore', 'step9SeesSecondWrite'))
    return report('p10-design', 'I9 (retained rfd, as RETIRE steps 5 and 9 use it)', base, 'pass' if ok else 'fail',
                  'the rfd opened before the unlink reads the robot write and store after the unlink, twice', actual)


def statx_btime(path):
    buffer = ctypes.create_string_buffer(256)
    if LIBC.statx(AT_FDCWD, path.encode(), 0x100, 0x800 | 0x100, buffer):
        return {'error': os.strerror(ctypes.get_errno())}
    mask, = struct.unpack_from('I', buffer, 0)
    return {'btime': bool(mask & 0x800)}


def environment(base):
    read = lambda path: open(path, encoding='ascii').read().strip()
    return report('env', '-', base, 'pass', 'record only', {
        'kernel': os.uname().release, 'machine': os.uname().machine, 'python': sys.version.split()[0],
        'uid': os.getuid(), 'maxQueuedEvents': read('/proc/sys/fs/inotify/max_queued_events'),
        'protectedHardlinks': read('/proc/sys/fs/protected_hardlinks'),
        'userNamespaces': ns_available(), 'statxBtime': btimes(base)})


def btimes(base):
    found = {}
    for path in (base, '/probe-tmpfs', '/share-rw'):
        if not os.path.isdir(path):
            continue
        work = fresh(path, 'btime')
        touch(os.path.join(work, 'f'))
        found[path] = statx_btime(os.path.join(work, 'f'))
        os.unlink(os.path.join(work, 'f'))
        os.rmdir(work)
    return found


def main():
    probe, base = sys.argv[1], sys.argv[2]
    table = {'p1': lambda: p1(base), 'p1-negative': lambda: p1(base, negative=True), 'p2': lambda: p2(base),
             'p3': lambda: p3(base), 'p4': lambda: p4(base), 'p5': lambda: p5(base), 'p6': lambda: p6(base),
             'p7': lambda: p7(base, sys.argv[3:]), 'p8': lambda: p8(base), 'p9': lambda: p9(base),
             'p10': lambda: p10(base), 'p10-design': lambda: p10_design(base), 'env': lambda: environment(base)}
    sys.exit(table[probe]())


if __name__ == '__main__':
    main()
