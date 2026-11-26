import fs from 'node:fs';
import path from 'node:path';

import { resolveAgentRepositoryPath } from '../agentRepositorySource.mjs';
import { readCheckoutMetadata } from '../editableRepos/gitData.mjs';
import { resolveRegisteredPath } from '../editableRepos/registry.mjs';
import { repositoryIdentity } from '../repositorySource.mjs';

export const SOURCE_MOVEMENT_REFUSED = 'PLOINKY_SOURCE_MOVEMENT_REFUSED';

export function sourceMovementRefused(name, reason) {
    const error = new Error(`${SOURCE_MOVEMENT_REFUSED} ${name}: ${reason}`);
    error.code = SOURCE_MOVEMENT_REFUSED;
    if (/^[A-Za-z0-9][A-Za-z0-9_./-]{0,255}$/u.test(name)) error.source = name;
    return error;
}

export function verifyRepositoryPresent(name, {
    directory = null, branch = null, origin = null, entry = null,
} = {}) {
    try {
        const source = directory ?? resolveAgentRepositoryPath(name);
        const registered = entry ?? resolveRegisteredPath(source);
        if (fs.realpathSync(source) !== source || !fs.lstatSync(source).isDirectory()) {
            throw new Error('checkout has an unexpected location');
        }
        const wantedBranch = (branch === 'default' ? null : branch) || registered?.branch;
        if (registered?.state === 'legacy-copy') {
            if ((wantedBranch && registered.branch !== wantedBranch)
                || (origin && repositoryIdentity(registered.origin) !== repositoryIdentity(origin))
                || fs.lstatSync(path.join(source, '.git'), { throwIfNoEntry: false })) {
                throw new Error('legacy copy does not match the registered source identity');
            }
            return { source, registered, legacy: true, ref: `refs/heads/${registered.branch}` };
        }
        const live = readCheckoutMetadata(source);
        if (!live.commit || (wantedBranch && live.symbolicRef !== `refs/heads/${wantedBranch}`)
            || (registered && live.symbolicRef !== `refs/heads/${registered.branch}`)) {
            throw new Error('checkout HEAD does not match the configured branch');
        }
        const identity = repositoryIdentity(live.origin);
        if ((registered && (!identity || identity !== repositoryIdentity(registered.origin)))
            || (origin && (!identity || identity !== repositoryIdentity(origin)))) {
            throw new Error('checkout origin does not match the configured repository');
        }
        return { source, registered, commit: live.commit, ref: live.symbolicRef };
    } catch (error) {
        if (error.code === SOURCE_MOVEMENT_REFUSED) throw error;
        const reason = error.code === 'ENOENT' ? 'required checkout is missing' : error.message;
        throw sourceMovementRefused(name, reason);
    }
}
