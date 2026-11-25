import { execFileSync } from 'node:child_process';
import path from 'node:path';

// Node's rename replaces an empty directory. Both supported hosts expose an
// exclusive rename relative to open parent directories.
const EXCLUSIVE_RENAME = `
import ctypes
import errno
import os
import sys

source_parent, source, target_parent, target, *identity = sys.argv[1:]
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
source_fd = os.open(source_parent, flags)
target_fd = os.open(target_parent, flags)
staged = os.stat(source, dir_fd=source_fd, follow_symlinks=False)
workspace = os.fstat(target_fd)
actual = [staged.st_dev, staged.st_ino, workspace.st_dev, workspace.st_ino]
if actual != [int(value) for value in identity]:
    sys.exit(1)
libc = ctypes.CDLL(None, use_errno=True)
if sys.platform == 'darwin':
    rename, exclusive = libc.renameatx_np, 0x4  # RENAME_EXCL
else:
    rename, exclusive = libc.renameat2, 0x1  # RENAME_NOREPLACE
if rename(source_fd, os.fsencode(source), target_fd, os.fsencode(target), exclusive):
    sys.exit(2 if ctypes.get_errno() == errno.EEXIST else 1)
`;

export function publishNewCheckout(temporary, destination, { staged, workspace }) {
    try {
        execFileSync('/usr/bin/python3', ['-I', '-S', '-c', EXCLUSIVE_RENAME,
            path.dirname(temporary), path.basename(temporary), path.dirname(destination), path.basename(destination),
            ...[staged.dev, staged.ino, workspace.dev, workspace.ino].map(String)], { stdio: 'ignore' });
    } catch (error) {
        throw new Error(error.status === 2 ? 'editable_checkout_exists' : 'editable_checkout_publication_failed',
            { cause: error });
    }
}
