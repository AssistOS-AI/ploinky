import { defaultProcFs } from './procfs.mjs';

// Where a program's file tree comes from, as two pieces of link text: `/proc/<pid>/root` (its root directory) and
// `/proc/<pid>/ns/mnt` (its mount namespace), joined into one string, or `null` when either cannot be read (the process is gone,
// or a permission error: nothing is concluded from it, and a location by path is then not given). Only `readlink` is used: the
// kernel computes that text without calling into any file system behind it. A stat, an open or a path resolution through
// either link would enter a file system the agent can serve itself (a fuse mount, a nested container) and could wait for as
// long as the agent wants: nothing a poll waits on may depend on a duration an agent controls.
//
// A program has the container's tree only when both texts equal those of the container's first process (detailsReader.mjs).
// A chroot reads another root text. A program that unshared its mount namespace (a bind mount over a code file, a pivot_root
// into a tmpfs) reads the same root text, `/`, but another mount namespace, so the namespace text is compared as well. A
// nested container also reads `/` and may even share nothing else, which is why a nested program is excluded by its
// ownership and never compared.
// Not covered, and stated as a limit: a container whose agent holds SYS_ADMIN (nested Podman, privileged) can mount over its
// code inside the namespace it shares with its first process. The container list the sampler receives does not say whether the
// container has that capability (the projection of the engine's answer carries mounts, environment, ownership and the
// original bind arguments only), and no new engine call is made, so by-path locations are not withheld for such containers.
// One pair of readlinks for each new or replaced program, never by the periodic check, and none for a nested program.
export function createRootReader({ root = '/proc', fs = defaultProcFs, onRead = () => {} } = {}) {
    const link = (pid, name, kind) => {
        onRead(kind, pid);
        try {
            const text = fs.readlinkSync(`${root}/${pid}/${name}`);
            return typeof text === 'string' && text !== '' ? text : null;
        } catch {
            return null;
        }
    };
    return function readRootLink(pid) {
        const rootText = link(pid, 'root', 'root');
        if (rootText === null) return null;
        const mountText = link(pid, 'ns/mnt', 'mntns');
        return mountText === null ? null : `${rootText}\n${mountText}`;
    };
}
