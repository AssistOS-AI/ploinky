// The sampler's door to command lines. Whatever reads them (the thread of commandLineReader.mjs, or a plain file read in a
// test) answers `stalled` for the process that does not return. That marks the owner of the process for the rest of the run:
// no further command line is read for any program of that owner, which are answered `stalled` at once and so are discovered
// with an unreadable command line, still attributed and fingerprinted. Other owners keep being read.

export function createCommandLineAccess({ reader, ownerOf, onOwnerStalled = () => {}, onBlocked = () => {}, onUnavailable = () => {} }) {
    const stalledOwners = new Set();
    return {
        stalledOwners,
        async read(pid, maxBytes, options = {}) {
            const owner = ownerOf(pid);
            if (owner && stalledOwners.has(owner)) throw Object.assign(new Error('command lines of this owner are no longer read'), { code: 'stalled', scope: 'owner' });
            try {
                return await reader.read(pid, maxBytes, { ...options, owner: owner || '' });
            } catch (error) {
                if (error?.code === 'reader-cannot-start') onUnavailable(error);
                if (error?.code === 'stalled') {
                    if (error.culprit && owner) {
                        stalledOwners.add(owner);
                        onOwnerStalled(owner, pid);
                    } else {
                        onBlocked(error);
                    }
                }
                throw error;
            }
        },
        reset() { stalledOwners.clear(); },
    };
}
