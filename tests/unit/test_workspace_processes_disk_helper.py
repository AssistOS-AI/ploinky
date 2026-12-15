"""Deterministic disk scan checks without a live process or filesystem."""
import importlib.util
import os
from pathlib import Path
import types
import unittest
from unittest.mock import patch

HELPER = Path(os.environ.get('DISK_HELPER', Path(__file__).resolve().parents[2] / 'cli/server/workspaceProcesses/readerHelper.py'))
spec = importlib.util.spec_from_file_location('disk_reader_helper', HELPER)
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


class Handle:
    def __init__(self, fd):
        self.fd = fd
    def fileno(self):
        return self.fd
    def close(self):
        pass


class Entries:
    def __init__(self, count):
        self.count = count
    def __enter__(self):
        return iter(types.SimpleNamespace(name=str(i)) for i in range(self.count))
    def __exit__(self, *args):
        pass


class DiskScanTest(unittest.TestCase):
    def scan(self, mids, failed_probe=False, recheck=b'', processes=1):
        count = len(mids)
        stats = []
        def opening(path, flags, dir_fd=None):
            if path == 'self/fdinfo':
                return 10
            if path == 'fd':
                return 12
            if dir_fd == 12:
                return 100 + int(path)
            return 11
        def mount_id(fdinfo, fd):
            return {20: 1, 22: 2, 24: 3}.get(fd, mids[fd - 100] if fd >= 100 else 0)
        def fstat(fd):
            stats.append(fd)
            return types.SimpleNamespace(st_mode=0o100600, st_dev=7, st_ino=8 if fd in (100, 101) else fd,
                                         st_blocks=4)
        def socketpair():
            if failed_probe:
                raise OSError('probe failed')
            return Handle(22), Handle(23)
        with patch.object(reader.os, 'open', side_effect=opening), \
             patch.object(reader.os, 'scandir', return_value=Entries(count)), \
             patch.object(reader.os, 'fstat', side_effect=fstat), \
             patch.object(reader.os, 'pipe', return_value=(20, 21)), \
             patch.object(reader.socket, 'socketpair', side_effect=socketpair), \
             patch.object(reader.select, 'epoll', return_value=Handle(24), create=True), \
             patch.object(reader, 'close_quietly'), patch.object(reader, 'require_identity'), \
             patch.object(reader, 'read_small', side_effect=[b''] * (1 + processes) + [recheck]) as read, \
             patch.object(reader, 'mount_projection', return_value=({
                 4: (None, None, None, (b'tmpfs',)),
                 5: (None, None, None, (b'devtmpfs',)), 6: (None, None, None, (b'ext4',)),
                 7: (None, None, None, (b'tmpfs',)),
             }, set())), \
             patch.object(reader, 'parse_mountinfo', return_value={4: (None, None, None, (b'ext4',))}), \
             patch.object(reader, 'mount_id_of', side_effect=mount_id), \
             patch.object(reader, 'classify'):
            result = reader.disk_work(9, {'processes': [{'pid': i + 1, 'start': 1, 'mark': 1} for i in range(processes)],
                                          'io': False, 'openFiles': True})['results']
            self.reads = read.call_count
        self.samples = [item['openFiles'] for item in result]
        return self.samples[0], stats

    def test_mixed_and_duplicate_regular_files_and_special_fds(self):
        result, stats = self.scan([4, 4, 4, 1, 2, 3])
        self.assertEqual(result, {'status': 'ok', 'allocatedBytes': '4096', 'examinedFds': 6, 'uniqueFiles': 2})
        self.assertEqual(stats, [100, 101, 102])
        self.assertEqual(self.reads, 2)

    def test_unknown_and_failed_probe_are_partial_before_stat(self):
        result, stats = self.scan([4, 2, 99], failed_probe=True)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(stats, [100])

    def test_inherited_device_is_excluded_but_an_unverified_disk_mount_is_partial(self):
        complete, stats = self.scan([4, 5, 7])
        self.assertEqual(complete['status'], 'ok')
        self.assertEqual(stats, [100])
        incomplete, stats = self.scan([4, 6])
        self.assertEqual(incomplete['status'], 'partial')
        self.assertEqual(stats, [100])
        for recheck in (b'changed', OSError('unreadable')):
            _, stats = self.scan([4, 5], recheck=recheck, processes=2)
            self.assertEqual([row['status'] for row in self.samples], ['partial', 'partial'])
            self.assertEqual(stats, [100, 100])
            self.assertEqual(self.reads, 4)

    def test_limit_is_partial(self):
        result, _ = self.scan([1] * 257)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['examinedFds'], 256)


if __name__ == '__main__':
    unittest.main()
