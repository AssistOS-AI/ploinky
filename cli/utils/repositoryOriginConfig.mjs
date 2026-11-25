import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { readEditableRegistry, registeredRepositoryFor, resolveRegisteredPath } from './editableRepos/registry.mjs';

const ORIGIN_TIMEOUT_MS = 2000;
const ORIGIN_MAX_BYTES = 1024 * 1024;
const originArgs = directory => ['-C', directory, 'config', '--get', 'remote.origin.url'];

// The registered entry's own origin, '' for any other path that reaches a
// registered repository (a folder inside one, or a `.git` leading into one),
// and null when Git may be asked.
function registeredOrigin(directory) {
    const entries = readEditableRegistry();
    const registered = resolveRegisteredPath(directory, { entries });
    if (registered) return registered.origin;
    return registeredRepositoryFor(directory, { entries }) ? '' : null;
}

// Git owns repository discovery, safe.directory and the complete effective config.
export function readOriginFromGitConfig(directory) {
    const registered = registeredOrigin(directory);
    if (registered !== null) return registered;
    if (!fs.existsSync(path.join(directory, '.git'))) return '';
    try {
        return execFileSync('git', originArgs(directory), {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: ORIGIN_TIMEOUT_MS,
        }).replace(/\n$/, '');
    } catch { return ''; }
}

export function readOriginFromGitConfigAsync(directory, { signal } = {}) {
    if (signal?.aborted) return Promise.resolve('');
    // A registry that cannot be read fails closed: no process is created, and
    // the caller sees a rejection, never a silent fall-through to Git.
    let registered;
    try { registered = registeredOrigin(directory); }
    catch (error) { return Promise.reject(error); }
    if (registered !== null) return Promise.resolve(registered);
    if (signal?.aborted || !fs.existsSync(path.join(directory, '.git'))) return Promise.resolve('');
    return new Promise(resolve => {
        let child;
        try { child = spawn('git', originArgs(directory), { stdio: ['ignore', 'pipe', 'ignore'] }); }
        catch { resolve(''); return; }
        let failed = false;
        let bytes = 0;
        const chunks = [];
        const terminate = () => {
            failed = true;
            chunks.length = 0;
            child.kill('SIGKILL');
        };
        const timer = setTimeout(terminate, ORIGIN_TIMEOUT_MS);
        const onAbort = () => terminate();
        signal?.addEventListener('abort', onAbort, { once: true });
        child.on('error', () => { failed = true; });
        child.stdout.on('error', terminate);
        child.stdout.on('data', chunk => {
            if (failed) return;
            bytes += chunk.length;
            if (bytes > ORIGIN_MAX_BYTES) terminate();
            else chunks.push(chunk);
        });
        // Resolve on close, never on exit/error: the direct child and pipes are settled.
        child.once('close', code => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(!failed && !signal?.aborted && code === 0 ? Buffer.concat(chunks).toString('utf8').replace(/\n$/, '') : '');
        });
        if (signal?.aborted) terminate();
    });
}
