import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./writerLinux.py', import.meta.url));
const operationId = /^[a-f0-9]{32}$/u;

// Only the fixed helper protocol is exposed. Both paths are opened before the
// child starts, so neither the checkout nor the protected store is selected by
// data in the operation request.
export function runWriterOperation({ workspace, checkout, operationStore, request }) {
    if (process.platform !== 'linux' || !fs.existsSync('/proc/self/fd')) throw new Error('writer_requires_linux');
    if (!request || request.version !== 1 || !operationId.test(request.operationId || '')
        || !['apply', 'recover'].includes(request.kind)) throw new Error('invalid_writer_request');
    const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
    const workspacePath = path.resolve(workspace);
    const relative = path.relative(workspacePath, path.resolve(checkout));
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
        throw new Error('invalid_writer_request');
    }
    let checkoutFd;
    let storeFd;
    let workspaceFd;
    try {
        storeFd = fs.openSync(path.resolve(operationStore), flags);
        workspaceFd = fs.openSync(workspacePath, flags);
        let checkoutMissing = false;
        try { checkoutFd = fs.openSync(path.resolve(checkout), flags); }
        catch (error) {
            if (request.kind !== 'recover' || error.code !== 'ENOENT') throw error;
            checkoutMissing = true;
        }
        const input = { ...request, checkoutMissing, checkoutPath: Buffer.from(relative.split(path.sep).join('/')).toString('base64') };
        const result = spawnSync('/usr/bin/python3', ['-I', '-S', helper], {
            input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 1024 * 1024,
            env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['pipe', 'pipe', 'pipe', checkoutFd ?? workspaceFd, storeFd, workspaceFd],
        });
        if (result.error || result.status === null) throw new Error('writer_helper_failed_recovery_required');
        let payload;
        try { payload = JSON.parse(result.stdout); } catch { throw new Error('writer_helper_failed_recovery_required'); }
        if (![0, 1, 4].includes(result.status) || payload.exit !== result.status) throw new Error('writer_helper_failed_recovery_required');
        return payload;
    } finally {
        if (workspaceFd !== undefined) fs.closeSync(workspaceFd);
        if (storeFd !== undefined) fs.closeSync(storeFd);
        if (checkoutFd !== undefined) fs.closeSync(checkoutFd);
    }
}
