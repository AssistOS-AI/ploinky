import fs from 'node:fs';
import { createProjection } from '../../utils/editableRepos/projection.mjs';

const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY;
const stamp = stat => [stat.dev, stat.ino, stat.ctimeNs].join(':');

// Deleting a transient file removes its ctime from the file capture. The
// containing directory retains evidence even if the projected bytes revert.
export function directoryVersions(entry, options) {
    const project = createProjection({ ...entry, ...options });
    const versions = Object.create(null);
    function visit(fd, relative) {
        const root = '/proc/self/fd/' + fd;
        const before = stamp(fs.fstatSync(fd, { bigint: true }));
        for (const item of fs.readdirSync(root, { encoding: 'buffer', withFileTypes: true })) {
            if (!item.isDirectory()) continue;
            const child = relative.length ? Buffer.concat([relative, Buffer.from('/'), item.name]) : item.name;
            if (project(child, 'directory') !== 'include') continue;
            const next = fs.openSync(Buffer.concat([Buffer.from(root + '/'), item.name]), directoryFlags);
            try { visit(next, child); } finally { fs.closeSync(next); }
        }
        if (stamp(fs.fstatSync(fd, { bigint: true })) !== before) throw new Error('content_changed');
        versions[relative.toString('hex')] = before;
    }
    const fd = fs.openSync(entry.path, directoryFlags);
    try { visit(fd, Buffer.alloc(0)); } finally { fs.closeSync(fd); }
    return versions;
}
