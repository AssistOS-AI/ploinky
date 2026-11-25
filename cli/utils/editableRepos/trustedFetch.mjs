import { createProjection } from './projection.mjs';
import { withStorePreparationClaim } from '../runtime/mutationAdmission.mjs';
import { GIT_CREDENTIALS_HOST, readGitCredentials, withGitCredentialEnv } from '../git/gitCredentials.js';

// Credentialed fetch of a registered repository's URL into its private store.
// The only inputs are registry data (origin, branch, sparse cone); a checkout
// path is never accepted. The origin is revalidated here before any process
// starts: https only, a trusted host, no userinfo, port, query or fragment.
// Redirects are refused by the store's `http.followRedirects=false`, and other
// protocols by `GIT_ALLOW_PROTOCOL=https` and `protocol.file.allow=never`.
// Workspace credentials are added only to fetch and ls-remote, only for an
// origin on the credentials' host, and only as GIT_CONFIG_* environment
// entries; they never reach argv, the store, logs or error messages. Every
// process goes through the store's own runner, which pins the TLS, redirect,
// fsck and timeout settings; no option here can route or reconfigure it.

export const TRUSTED_HOSTS_VAR = 'PLOINKY_TRUSTED_GIT_HOSTS';
export const DEFAULT_TRUSTED_HOSTS = Object.freeze(['github.com']);
export const UPSTREAM_REF = 'refs/ploinky/upstream';
// Fetched here first; UPSTREAM_REF moves only once every wanted blob is present.
const STAGING_REF = 'refs/ploinky/fetching';

const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const hostPattern = new RegExp(`^(?=.{1,253}$)${label}(?:\\.${label})*$`, 'u');
const pathPattern = /^\/[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
const validOid = /^[0-9a-f]{40}$/u;
const REMOTE = 'upstream';
const NETWORK_FLAGS = ['--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-gc'];
// `trustedHosts`, `resolveVar` and `credentials` replace the workspace lookups
// in tests; any other option is refused.
const optionKeys = new Set(['trustedHosts', 'resolveVar', 'credentials']);

function refused() { return new Error('untrusted_origin'); }

/**
 * Trusted git hosts from the ploinky var PLOINKY_TRUSTED_GIT_HOSTS (comma or
 * space separated host names), default github.com. A malformed list is
 * refused rather than ignored. `resolveVar` replaces resolveVarValue in tests;
 * the default is imported lazily because it loads the workspace configuration.
 */
export async function resolveTrustedHosts({ resolveVar } = {}) {
    const resolve = resolveVar || (await import('../security/secretVars.js')).resolveVarValue;
    const raw = String(resolve(TRUSTED_HOSTS_VAR) ?? '').trim();
    if (!raw) return [...DEFAULT_TRUSTED_HOSTS];
    const hosts = raw.split(/[\s,]+/u).filter(Boolean).map(host => host.toLowerCase());
    if (!hosts.length || hosts.some(host => !hostPattern.test(host))) throw new Error('invalid_trusted_hosts');
    return [...new Set(hosts)];
}

/** The canonical registered URL, or `untrusted_origin`. */
export function validateTrustedOrigin(origin, trustedHosts = DEFAULT_TRUSTED_HOSTS) {
    if (typeof origin !== 'string' || !origin || /[\s\0-\x1f\x7f\\]/u.test(origin)) throw refused();
    let url;
    try { url = new URL(origin); } catch { throw refused(); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
        || origin.includes('?') || origin.includes('#') || origin.includes('@')
        || !Array.isArray(trustedHosts) || !trustedHosts.some(host => String(host).toLowerCase() === url.hostname)
        || !pathPattern.test(url.pathname) || url.pathname.split('/').some(part => part === '.' || part === '..')
        || url.href !== origin) throw refused();
    return url.href;
}

function validateBranch(branch) {
    if (typeof branch !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(branch) || branch.includes('..')
        || branch.includes('//') || branch.endsWith('/') || branch.endsWith('.')
        || branch.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'))) {
        throw new Error('invalid_upstream_branch');
    }
    return branch;
}

async function prepare(store, entry, options) {
    if (!options || typeof options !== 'object' || Object.keys(options).some(key => !optionKeys.has(key))) {
        throw new Error('invalid_fetch_options');
    }
    const trustedHosts = options.trustedHosts || await resolveTrustedHosts(options);
    const url = validateTrustedOrigin(entry?.origin, trustedHosts);
    const branch = validateBranch(entry?.branch);
    const credentials = Object.prototype.hasOwnProperty.call(options, 'credentials')
        ? options.credentials
        : readGitCredentials({ workspaceRoot: store.workspaceRoot });
    let extraEnv = {};
    if (credentials && credentials.host === GIT_CREDENTIALS_HOST && new URL(url).hostname === GIT_CREDENTIALS_HOST) {
        const withCredentials = withGitCredentialEnv({}, { credentials });
        extraEnv = Object.fromEntries(Object.entries(withCredentials).filter(([key]) => key.startsWith('GIT_CONFIG_')));
    }
    // The URL is given on the command line for this process only, so the store
    // config never names a remote and nothing can lazily fetch from it later.
    const remote = ['-c', `remote.${REMOTE}.url=${url}`, '-c', 'protocol.version=2'];
    const promisor = ['-c', `remote.${REMOTE}.promisor=true`, '-c', `remote.${REMOTE}.partialclonefilter=blob:none`];
    const network = (args, errorCode, { input, partial = false } = {}) => store.runAsync(
        [...remote, ...(partial ? promisor : []), ...args], { input, extraEnv, errorCode });
    return { url, branch, network };
}

/** The upstream commit of the registered branch, through ls-remote. */
export async function lsRemoteUpstream(store, entry, options = {}) {
    const { branch, network } = await prepare(store, entry, options);
    withStorePreparationClaim(store, () => store.init());
    const ref = `refs/heads/${branch}`;
    const output = await network(['ls-remote', REMOTE, ref], 'trusted_ls_remote_failed');
    const lines = output.toString('latin1').split('\n').filter(Boolean);
    const matches = lines.map(line => /^([0-9a-f]{40})\t(.+)$/u.exec(line)).filter(match => match && match[2] === ref);
    if (matches.length !== 1) throw new Error('upstream_branch_missing');
    return { commit: matches[0][1] };
}

/**
 * Fetch the registered branch into `refs/ploinky/upstream`, which is updated
 * only after every wanted blob is in the store. A sparse entry
 * fetches commits and trees with `--filter=blob:none` and then only the blobs
 * the shared projection includes (G-SPARSE); a full entry fetches everything.
 */
export async function fetchUpstream(store, entry, options = {}) {
    const { branch, network } = await prepare(store, entry, options);
    return withStorePreparationClaim(store, () => fetchIntoStore(store, entry, branch, network));
}

async function fetchIntoStore(store, entry, branch, network) {
    store.init();
    const sparse = entry.sparse ?? null;
    const project = createProjection({ sparse, excludes: entry.excludes || [],
        agentFolders: entry.agentFolders || [] });
    const filter = sparse === null ? [] : ['--filter=blob:none'];
    await network(['fetch', ...NETWORK_FLAGS, ...filter, REMOTE, `+refs/heads/${branch}:${STAGING_REF}`],
        'trusted_fetch_failed', { partial: sparse !== null });
    const commit = store.run(['rev-parse', '--verify', '--end-of-options', `${STAGING_REF}^{commit}`])
        .toString('ascii').trim();
    const tree = store.run(['rev-parse', '--verify', '--end-of-options', `${commit}^{tree}`]).toString('ascii').trim();
    if (!validOid.test(commit) || !validOid.test(tree)) throw new Error('trusted_fetch_failed');
    // Every wanted blob must be present afterwards. A full entry wants every
    // blob, which also completes a store that an earlier sparse fetch left partial.
    const wanted = [...new Set(store.listTree(commit)
        .filter(item => (sparse === null || project(item.name, item.type) === 'include') && item.type !== 'gitlink')
        .map(item => item.oid))];
    const missing = () => wanted.length ? store.run(['cat-file', '--batch-check=%(objectname) %(objecttype)'],
        `${wanted.join('\n')}\n`).toString('latin1').split('\n').filter(line => line && !/ blob$/u.test(line)) : [];
    const absent = missing().map(line => line.split(' ')[0]);
    if (absent.length) {
        await network(['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', ...NETWORK_FLAGS, '--filter=blob:none',
            '--stdin', REMOTE], 'trusted_fetch_failed', { input: `${absent.join('\n')}\n`, partial: true });
        if (missing().length) throw new Error('trusted_fetch_incomplete');
    }
    store.run(['update-ref', UPSTREAM_REF, commit]);
    return { commit, tree, blobs: wanted.length };
}
