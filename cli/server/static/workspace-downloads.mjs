import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createZipStream } from './zip-stream.mjs';
import {
    isProtectedWorkspaceRequestPath,
    isProtectedWorkspaceSegments,
    isProtectedWorkspaceTarget,
    openClassifiedWorkspaceFile
} from '../utils/protectedWorkspacePaths.js';

function within(root, candidate) {
    return candidate === root || candidate.startsWith(root + path.sep);
}

// A download refuses exactly what the workspace-file preview refuses (controller
// state, agent data, Box host state and key material, in every folded
// spelling), so neither a direct request nor an ancestor folder's ZIP can reach
// it. Repository source under the workspace's own `.ploinky/repos` stays
// downloadable.
export function isPrivateDownloadPath(relativePath) {
    return isProtectedWorkspaceSegments(relativePath.split(/[\\/]/).filter(Boolean));
}

function denied() {
    return Object.assign(new Error('Access denied'), { statusCode: 403 });
}

async function inspect(root, candidate) {
    if (!within(root, candidate) || isPrivateDownloadPath(path.relative(root, candidate))) throw denied();
    // Refuses a symlink into a protected entry, a dangling link and a top-level
    // alias of a protected root before the path is resolved.
    if (await isProtectedWorkspaceTarget(root, candidate)) throw denied();
    const real = await fs.promises.realpath(candidate);
    if (!within(root, real) || isPrivateDownloadPath(path.relative(root, real))) throw denied();
    const stat = await fs.promises.lstat(real);
    if (!stat.isFile() && !stat.isDirectory()) throw denied();
    return { real, stat };
}

async function verifyEntry(root, entry) {
    const current = await inspect(root, entry.real);
    if (current.real !== entry.real || current.stat.dev !== entry.stat.dev || current.stat.ino !== entry.stat.ino) throw denied();
}

async function openEntry(root, entry) {
    await verifyEntry(root, entry);
    // The preview's open: bound to the classified canonical path in every
    // component, so a folder on the path swapped for a symlink after
    // classification cannot redirect it (path lookups can be raced; O_NOFOLLOW
    // covers only the last component).
    const handle = await openClassifiedWorkspaceFile(entry.real);
    if (!handle) throw denied();
    try {
        const stat = await handle.stat();
        await verifyEntry(root, entry);
        if (!stat.isFile() || stat.dev !== entry.stat.dev || stat.ino !== entry.stat.ino) throw denied();
        return handle;
    } catch (error) {
        await handle.close();
        throw error;
    }
}

async function* folderEntries(root, entry, name) {
    await verifyEntry(root, entry);
    yield { name: name + '/', stat: entry.stat, directory: true };
    const directory = await fs.promises.opendir(entry.real);
    try {
        for await (const child of directory) {
            // Never follow recursive symlinks, special devices or private paths.
            if (child.isSymbolicLink() || (!child.isFile() && !child.isDirectory())) continue;
            const candidate = path.join(entry.real, child.name);
            if (isPrivateDownloadPath(path.relative(root, candidate))) continue;
            const childEntry = await inspect(root, candidate);
            if (childEntry.real !== candidate) throw denied();
            const childName = name + '/' + child.name;
            if (childEntry.stat.isDirectory()) {
                yield* folderEntries(root, childEntry, childName);
            } else {
                yield { name: childName, stat: childEntry.stat, directory: false, open: () => openEntry(root, childEntry) };
            }
        }
    } finally {
        await directory.close().catch(error => {
            if (error.code !== 'ERR_DIR_CLOSED') throw error;
        });
    }
}

export function attachmentHeader(name) {
    const safe = name.replace(/[\x00-\x1f\x7f/\\]/g, '_');
    const fallback = safe.replace(/[^\x20-\x7e]|["\\]/g, '_');
    const encoded = encodeURIComponent(safe).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

// Called only after the Router's existing workspace-assets authorization gate.
export async function serveWorkspaceDownload(req, res, relativePath, workspaceRoot) {
    let handle;
    try {
        if (!['GET', 'HEAD'].includes(req.method || 'GET')) {
            res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
            res.end('Method not allowed');
            return;
        }
        if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')
            || relativePath.split('/').some(part => part === '.' || part === '..')) throw denied();
        // A protected path is refused whether or not it exists, so the status
        // cannot reveal private file names.
        if (isProtectedWorkspaceRequestPath(relativePath)) throw denied();
        const root = await fs.promises.realpath(workspaceRoot);
        const candidate = path.resolve(root, relativePath);
        if (candidate === root) throw denied();
        const entry = await inspect(root, candidate);
        const directory = entry.stat.isDirectory();
        const name = path.basename(candidate);
        if (!directory) handle = await openEntry(root, entry);
        const size = directory ? null : (await handle.stat()).size;
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, {
            'Content-Type': directory ? 'application/zip' : 'application/octet-stream',
            'Content-Disposition': attachmentHeader(name + (directory ? '.zip' : '')),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ...(directory ? {} : { 'Content-Length': size })
        });
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        const stream = directory
            ? createZipStream(folderEntries(root, entry, name))
            : size === 0 ? Readable.from([]) : handle.createReadStream({ autoClose: false, end: size - 1 });
        await pipeline(stream, res);
    } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) {
            res.destroy(error);
            return;
        }
        const status = error.statusCode || (['EACCES', 'EPERM', 'ELOOP'].includes(error.code) ? 403
            : ['ENOENT', 'ENOTDIR'].includes(error.code) ? 404 : 500);
        res.writeHead(status, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end(status === 403 ? 'Access denied' : status === 404 ? 'Not Found' : 'Download failed');
    } finally {
        if (handle && handle.fd !== -1) await handle.close();
    }
}
