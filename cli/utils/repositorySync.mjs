import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PLOINKY_WORKSPACE_ROOT, REPOS_DIR } from './config.js';
import { listAgentRepositoryNames, runWithRepositoryResolutionScope, workspaceAgentRepositoryPath } from './agentRepositorySource.mjs';

export const validSyncName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(value)
    && value !== 'node_modules';

function directoryIdentity(directory) {
    const stat = fs.lstatSync(directory, { bigint: true });
    if (!stat.isDirectory()) throw new Error('Invalid repository directory.');
    return [directory, String(stat.dev), String(stat.ino)];
}

// Git worktrees have a small .git file pointing to a private directory under
// the common repository. Require the reciprocal pointer and keep both inside
// the workspace. Ordinary checkouts need no config read or Git subprocess.
function gitDirectories(root, checkout) {
    const marker = path.join(checkout, '.git');
    const stat = fs.lstatSync(marker, { bigint: true });
    if (stat.isDirectory()) return { gitDir: marker, commonDir: marker };
    if (!stat.isFile() || stat.size > 4096n) return null;
    const target = /^gitdir: (.+)$/.exec(fs.readFileSync(marker, 'utf8').trimEnd())?.[1];
    if (!target) return null;
    const gitDir = fs.realpathSync(path.resolve(checkout, target));
    if (!gitDir.startsWith(root + path.sep) || path.basename(path.dirname(gitDir)) !== 'worktrees') return null;
    const commonDir = path.dirname(path.dirname(gitDir));
    const owner = path.dirname(commonDir);
    if (path.basename(commonDir) !== '.git' || !allowedRoot(root, owner)) return null;
    const reverse = path.join(gitDir, 'gitdir');
    const entry = fs.lstatSync(reverse);
    if (!entry.isFile() || entry.size > 4096 ||
        fs.realpathSync(path.resolve(gitDir, fs.readFileSync(reverse, 'utf8').trimEnd())) !== marker) return null;
    return { gitDir, commonDir };
}

function allowedRoot(root, directory) {
    const parent = path.dirname(directory);
    return (parent === root || parent === path.join(root, '.ploinky', 'repos'))
        && !path.basename(directory).startsWith('.') && path.basename(directory) !== 'node_modules';
}

function sourceFor(name, localPath) {
    if (!validSyncName(name)) return null;
    const root = fs.realpathSync(PLOINKY_WORKSPACE_ROOT);
    const repoPath = fs.realpathSync(localPath || path.join(REPOS_DIR, name));
    if (!allowedRoot(root, repoPath)) return null;
    if (localPath ? path.dirname(repoPath) !== root : repoPath !== path.join(root, '.ploinky', 'repos', name)) return null;
    const metadata = gitDirectories(root, repoPath);
    if (!metadata) return null;
    const { gitDir, commonDir } = metadata;
    const id = createHash('sha256').update(JSON.stringify([
        name, localPath || null, directoryIdentity(repoPath), directoryIdentity(gitDir), directoryIdentity(commonDir),
    ])).digest('hex');
    return { id, repoPath, managed: !localPath, gitDir, commonDir };
}

// Only installed repositories receive a binding. The binding is not authority.
export function marketplaceSyncSource(name, localPath) {
    try { return sourceFor(name, localPath)?.id || ''; }
    catch { return ''; }
}

function selectedSource(name, sourceId) {
    return runWithRepositoryResolutionScope(() => {
        if (!validSyncName(name) || !listAgentRepositoryNames().includes(name)) return null;
        const source = sourceFor(name, workspaceAgentRepositoryPath(name));
        if (!source || source.id !== sourceId) return null;
        // The managed repository directory can also contain skills-only repositories.
        const hasAgent = fs.readdirSync(source.repoPath, { withFileTypes: true }).some(entry =>
            entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join(source.repoPath, entry.name, 'manifest.json')));
        return hasAgent ? source : null;
    });
}

// Runs inside the admitted repository operation, never from a browser path.
// A new resolution scope for each check avoids reusing a stale catalog alias.
export async function syncInstalledRepository({ name, sourceId, expectedFingerprint, expiresAt }) {
    let source;
    try { source = selectedSource(name, sourceId); } catch { /* Missing or ambiguous source. */ }
    if (!source) return { status: 'failed', code: 'SOURCE_CHANGED' };
    const assertSource = identity => {
        const current = selectedSource(name, sourceId);
        if (!current || (identity && (identity.canonical !== current.repoPath ||
            identity.gitDir !== current.gitDir || identity.commonDir !== current.commonDir))) {
            throw Object.assign(new Error('The repository source changed.'), { code: 'SOURCE_CHANGED' });
        }
    };
    try {
        const { syncMarketplaceCheckout } = await import('./git/marketplaceSync.js');
        return await syncMarketplaceCheckout({
            repoPath: source.repoPath, managed: source.managed, expectedFingerprint, expiresAt, assertSource,
        });
    } catch (error) {
        return { status: 'failed', code: error?.code === 'SOURCE_CHANGED' ? 'SOURCE_CHANGED' : 'UPDATE_FAILED' };
    }
}
