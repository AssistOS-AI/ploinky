import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createPrivateStore, STORE_GIT_CONFIG, storeGitEnvironment } from '../../utils/editableRepos/privateStore.mjs';
import { planningError, readStoredSnapshot } from './planningSnapshots.mjs';

const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY;
const FILE_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const MAX_OBJECT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_FILES = 250_000;
const fdPath = fd => `/proc/self/fd/${fd}`;

function readDirectory(root, name, callback) {
    const fd = fs.openSync(path.join(root, name), DIR_FLAGS);
    try { return callback(fdPath(fd)); }
    finally { fs.closeSync(fd); }
}

function absent(root, name) {
    if (fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })) {
        throw planningError('checkout_metadata_uninspectable');
    }
}

// Copy object data only. The isolated Git command never opens the checkout's
// configuration, refs, index, hooks, object alternates or work tree.
function copyObjects(checkout, target) {
    let bytes = 0;
    let files = 0;
    const transfer = (source, name, destination) => {
        const fd = fs.openSync(path.join(source, name), FILE_FLAGS);
        try {
            const before = fs.fstatSync(fd, { bigint: true });
            bytes += Number(before.size);
            if (!before.isFile() || ++files > MAX_FILES || bytes > MAX_OBJECT_BYTES) {
                throw planningError('checkout_objects_uninspectable');
            }
            fs.copyFileSync(fdPath(fd), path.join(destination, name), fs.constants.COPYFILE_EXCL);
            const after = fs.fstatSync(fd, { bigint: true });
            if (after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.size !== before.size) {
                throw planningError('content_changed');
            }
        } finally { fs.closeSync(fd); }
    };
    readDirectory(checkout, '.', root => readDirectory(root, '.git', git => {
        absent(git, 'commondir');
        readDirectory(git, 'objects', objects => {
            const directories = fs.readdirSync(objects);
            if (directories.includes('info')) readDirectory(objects, 'info', info => {
                absent(info, 'alternates');
                absent(info, 'http-alternates');
            });
            for (const prefix of directories.filter(name => /^[a-f0-9]{2}$/u.test(name))) {
                const destination = path.join(target, prefix);
                fs.mkdirSync(destination);
                readDirectory(objects, prefix, source => {
                    for (const name of fs.readdirSync(source).filter(name => /^[a-f0-9]{38}$/u.test(name))) {
                        transfer(source, name, destination);
                    }
                });
            }
            if (directories.includes('pack')) readDirectory(objects, 'pack', source => {
                const packs = fs.readdirSync(source).filter(name => /^pack-[a-f0-9]{40}\.pack$/u.test(name));
                for (const pack of packs) {
                    transfer(source, pack, path.join(target, 'pack'));
                    transfer(source, pack.replace(/\.pack$/u, '.idx'), path.join(target, 'pack'));
                }
            });
        });
    }));
}

export async function importCheckoutHead(store, entry, commit) {
    if (!/^[a-f0-9]{40}$/u.test(commit || '')) throw planningError('invalid_snapshot_oid');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-head-'));
    try {
        const isolated = createPrivateStore('head', { workspaceRoot: temporary });
        isolated.init();
        copyObjects(entry.path, path.join(isolated.directory, 'objects'));
        // Confirm tree and object types from the pinned commit before import.
        readStoredSnapshot(isolated, commit, { entry, commit: true });
        const bundle = path.join(temporary, 'head.bundle');
        const run = args => execFileSync('git', [...STORE_GIT_CONFIG, `--git-dir=${isolated.directory}`, ...args], {
            cwd: temporary, env: storeGitEnvironment(isolated.home), stdio: 'pipe', timeout: 120_000,
        });
        try {
            run(['fsck', '--strict', '--no-reflogs', '--no-dangling', commit]);
            run(['update-ref', 'refs/heads/rollback', commit]);
            run(['bundle', 'create', bundle, 'refs/heads/rollback']);
        } catch { throw planningError('checkout_objects_uninspectable'); }
        await store.importBundle(fs.createReadStream(bundle), commit);
        return readStoredSnapshot(store, commit, { entry, commit: true });
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}
