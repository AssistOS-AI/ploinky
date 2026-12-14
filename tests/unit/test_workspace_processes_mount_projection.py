"""Pure synthetic checks for the reader's mountinfo projections."""
import importlib.util
from pathlib import Path
import random
import unittest

HELPER = Path(__file__).resolve().parents[2] / 'cli/server/workspaceProcesses/readerHelper.py'
spec = importlib.util.spec_from_file_location('reader_helper', HELPER)
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


def reference(text):
    table = {}
    for line in text.split(b'\n'):
        if not line:
            continue
        left, separator, right = line.partition(b' - ')
        parts, tail = left.split(b' '), right.split(b' ')
        if not separator or len(parts) < 6 or not parts[0].isdigit() or len(tail) < 3 or int(parts[0]) in table:
            raise ValueError('invalid-mountinfo')
        table[int(parts[0])] = (parts[2], parts[4], parts[5], tuple(tail), parts[3], parts[1])
    return table


def raw(count, suffix=b''):
    return b''.join((str(i).encode() + b' 1 0:' + str(i).encode() + b' / /m' + str(i).encode()
                     + b' rw - ext4 x rw' + suffix + b'\n') for i in range(1, count + 1))


def reference_unescape(field):
    out, index = bytearray(), 0
    while index < len(field):
        part = field[index:index + 4]
        if len(part) == 4 and part[:1] == b'\\' and all(48 <= c <= 55 for c in part[1:]):
            out.append(int(part[1:], 8) & 0xff)
            index += 4
        else:
            out.append(field[index])
            index += 1
    return bytes(out)


class ProjectionTest(unittest.TestCase):
    def setUp(self):
        reader.MOUNT_CACHE.clear()
        reader.MOUNT_CACHE_BYTES = 0

    def test_equivalent_immutable_and_fresh_bytes(self):
        data = raw(128, b'\xff') + b'999 1 0:9 /a\\040b /a\\134b rw - tmpfs x rw\n'
        table = reader.parse_mountinfo(data)
        self.assertEqual(dict(table), reference(data))
        self.assertIs(table, reader.parse_mountinfo(bytes(bytearray(data))))
        self.assertEqual(reader.devices_of(data), frozenset(entry[0] for entry in table.values()))
        with self.assertRaises(TypeError):
            table[1] = None
        self.assertIsInstance(table[1][3], tuple)
        self.assertEqual(reader.unescape(b'/a\\040b\\134c\\777\\8'), b'/a b\\c\xff\\8')
        self.assertEqual(reader.unescape(b'/raw\xff'), b'/raw\xff')
        rng = random.Random(42)
        for _ in range(300):
            field = bytes(rng.choice(b'\\0123456789 /\xff') for _ in range(rng.randrange(50)))
            self.assertEqual(reader.unescape(field), reference_unescape(field))
        changed = data.replace(b'0:9 /a', b'0:8 /a')
        self.assertNotEqual(dict(reader.parse_mountinfo(changed)), dict(table))

    def test_invalid_and_duplicate_mounts_are_never_cached(self):
        line = raw(1)
        for data in (line + line, b'bad\n', b'1 2 3 4 5 6 - ext4 x\n'):
            with self.assertRaises(reader.Refusal) as failure:
                reader.parse_mountinfo(data)
            self.assertEqual(failure.exception.code, 'reader-unavailable')
            self.assertNotIn(data, reader.MOUNT_CACHE)
        stacked = b'1 0 0:1 / / rw - ext4 x rw\n2 1 0:2 / /x rw - ext4 x rw\n3 1 0:3 / /x rw - ext4 x rw\n'
        self.assertIsNone(reader.select_mount(reader.parse_mountinfo(stacked), b'/x/file'))

    def test_rotating_small_agent_tables_reuse_their_exact_projection(self):
        tables = [raw(64, str(i).encode()) for i in range(9)]
        first = [reader.parse_mountinfo(data) for data in tables]
        for data, prior in zip(tables, first):
            self.assertIs(reader.parse_mountinfo(memoryview(data).tobytes()), prior)

    def test_cache_bounds_and_oversize_bypass(self):
        for i in range(reader.MOUNT_CACHE_MAX_ENTRIES + 4):
            reader.parse_mountinfo(raw(64, str(i).encode()))
            self.assertLessEqual(len(reader.MOUNT_CACHE), reader.MOUNT_CACHE_MAX_ENTRIES)
            self.assertLessEqual(reader.MOUNT_CACHE_BYTES, reader.MOUNT_CACHE_MAX_BYTES)
        oversized = raw(1, b'x' * reader.MOUNT_CACHE_MAX_SOURCE)
        self.assertEqual(dict(reader.parse_mountinfo(oversized)), reference(oversized))
        self.assertNotIn(oversized, reader.MOUNT_CACHE)
        self.assertIsNot(reader.parse_mountinfo(oversized), reader.parse_mountinfo(oversized))

    def test_derived_size_limit_evicts_or_bypasses(self):
        original = reader.MOUNT_CACHE_MAX_BYTES
        try:
            reader.MOUNT_CACHE_MAX_BYTES = 100000
            first, second = raw(120, b'a'), raw(120, b'b')
            reader.parse_mountinfo(first)
            self.assertIn(first, reader.MOUNT_CACHE)
            reader.parse_mountinfo(second)
            self.assertLessEqual(reader.MOUNT_CACHE_BYTES, reader.MOUNT_CACHE_MAX_BYTES)
            self.assertNotIn(first, reader.MOUNT_CACHE)
            large_derived = raw(1000)
            reader.parse_mountinfo(large_derived)
            self.assertNotIn(large_derived, reader.MOUNT_CACHE)
        finally:
            reader.MOUNT_CACHE_MAX_BYTES = original


if __name__ == '__main__':
    unittest.main()
