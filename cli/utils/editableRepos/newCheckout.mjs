import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { STORE_GIT_CONFIG, storeGitEnvironment } from './privateStore.mjs';
import { createProjection } from './projection.mjs';
import { fetchUpstream } from './trustedFetch.mjs';
import { publishNewCheckout } from './checkoutPublication.mjs';

export function assertCheckoutPath(workspaceRoot, directory) {
    const relative = path.relative(workspaceRoot, directory);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`)) {
        throw new Error('invalid_editable_registry');
    }
    let current = workspaceRoot;
    for (const component of relative.split(path.sep)) {
        current = path.join(current, component);
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error('invalid_editable_checkout_path');
    }
}

function assertVacant(directory) {
    const basename = path.basename(directory).toLowerCase();
    if (fs.readdirSync(path.dirname(directory)).some(name => name.toLowerCase() === basename)) {
        throw new Error('editable_checkout_exists');
    }
}

function packCheckoutObjects(store, gitDir, commit) {
    // Limit the pack to objects reachable from this commit. The store may
    // also contain private snapshots, or omit blobs outside a sparse cone.
    const listing = store.run(['rev-list', '--objects', '--no-object-names', '--missing=print', commit])
        .toString('ascii').trimEnd().split('\n');
    const available = listing.filter(object => !object.startsWith('?'));
    const packs = path.join(gitDir, 'objects', 'pack');
    const hash = store.run(['pack-objects', '--no-reuse-delta', path.join(packs, 'pack')], `${available.join('\n')}\n`)
        .toString('ascii').trim();
    if (!/^[0-9a-f]{40}$/u.test(hash)) throw new Error('editable_checkout_pack_failed');
    if (available.length === listing.length) return false;
    fs.writeFileSync(path.join(packs, `pack-${hash}.promisor`), '', { flag: 'wx', mode: 0o600 });
    return true;
}

function populateCheckout(git, gitDir, store, entry, commit) {
    if (entry.sparse === null) {
        // A full clone preserves the ordinary Git worktree. Projection
        // exclusions still apply when the controller captures or compares it.
        git(['read-tree', '-m', '-u', commit]);
        return;
    }
    git(['sparse-checkout', 'set', '--cone', '--no-sparse-index', '--stdin'],
        Buffer.from(`${entry.sparse.join('\n')}\n`));
    // sparse-checkout set creates worktree-specific config. A standalone
    // checkout can use the ordinary version-0 config read by gitData.
    git(['config', '--local', '--remove-section', 'extensions']);
    git(['config', 'core.repositoryformatversion', '0']);
    fs.unlinkSync(path.join(gitDir, 'config.worktree'));
    git(['config', 'core.sparseCheckout', 'true']);
    git(['config', 'core.sparseCheckoutCone', 'true']);
    git(['read-tree', commit]);
    const project = createProjection(entry);
    const skipped = store.listTree(commit).filter(item => project(item.name, item.type) === 'exclude');
    if (skipped.length) {
        const input = Buffer.concat(skipped.flatMap(item => [item.name, Buffer.from([0])]));
        git(['update-index', '--skip-worktree', '-z', '--stdin'], input);
    }
    git(['checkout-index', '--all', '--index']);
}

export async function cloneEditableCheckout(store, entry, { trustedHosts, validate, register, unregister }) {
    const destination = entry.path;
    const root = store.workspaceRoot;
    const workspace = fs.lstatSync(root, { bigint: true });
    assertCheckoutPath(root, destination);
    assertVacant(destination);
    const { commit } = await fetchUpstream(store, entry, { trustedHosts });
    // Revalidate after fetch and keep the new .git under the private state
    // directory until every Git process touching it has exited.
    validate();
    assertCheckoutPath(root, destination);
    assertVacant(destination);
    const temporary = fs.mkdtempSync(path.join(path.dirname(store.directory), '.checkout-'));
    const gitDir = path.join(temporary, '.git');
    const staged = fs.lstatSync(temporary, { bigint: true });
    const git = (args, input) => {
        try {
            execFileSync('git', [...STORE_GIT_CONFIG, `--git-dir=${gitDir}`, `--work-tree=${temporary}`, ...args], {
                cwd: temporary, env: { ...storeGitEnvironment(store.home), GIT_ALLOW_PROTOCOL: '' },
                input, stdio: ['pipe', 'pipe', 'pipe'],
                timeout: 120_000,
            });
        } catch { throw new Error('editable_checkout_git_failed'); }
    };
    try {
        const ref = `refs/heads/${entry.branch}`;
        git(['init', '--quiet', '--template=', '--initial-branch', entry.branch]);
        const partial = packCheckoutObjects(store, gitDir, commit);
        git(['config', 'index.sparse', 'false']);
        git(['config', 'remote.origin.url', entry.origin]);
        git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
        git(['config', `branch.${entry.branch}.remote`, 'origin']);
        git(['config', `branch.${entry.branch}.merge`, ref]);
        if (partial) {
            git(['config', 'remote.origin.promisor', 'true']);
            git(['config', 'remote.origin.partialclonefilter', 'blob:none']);
        }
        populateCheckout(git, gitDir, store, entry, commit);
        git(['update-ref', `refs/remotes/origin/${entry.branch}`, commit]);
        git(['update-ref', ref, commit]);

        validate();
        assertCheckoutPath(root, destination);
        assertVacant(destination);
        // A crash during publication can leave a registered, missing
        // checkout. The reverse ordering would expose a live repository to
        // generic Git paths before the controller owns it.
        register();
        try {
            assertCheckoutPath(root, destination);
            assertVacant(destination);
            publishNewCheckout(temporary, destination, { staged, workspace });
        } catch (error) {
            const remaining = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
            if (remaining?.dev === staged.dev && remaining.ino === staged.ino) unregister();
            throw error;
        }
        return commit;
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}
