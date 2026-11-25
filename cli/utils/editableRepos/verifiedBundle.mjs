import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { STORE_GIT_CONFIG, storeGitEnvironment } from './privateStore.mjs';

function checkBundleInQuarantine(store, temporary, bundle, expectedCommit) {
    const directory = path.join(temporary, 'verified.git');
    const objects = path.join(directory, 'objects');
    const targetObjects = path.join(store.directory, 'objects');
    const git = args => {
        try {
            return execFileSync('git', [...STORE_GIT_CONFIG, `--git-dir=${directory}`, ...args], {
                cwd: temporary, env: storeGitEnvironment(store.home), stdio: 'pipe',
            }).toString('ascii');
        } catch { throw new Error('private_store_git_failed'); }
    };
    git(['init', '--quiet', '--bare', '--template=']);
    // The quarantine reads prerequisites from the store but writes received
    // objects to its own object database. The store gains no alternates.
    if (/[\r\n]/u.test(targetObjects)) throw new Error('invalid_private_store');
    fs.writeFileSync(path.join(objects, 'info', 'alternates'), `${targetObjects}\n`, { mode: 0o600 });
    git(['bundle', 'unbundle', bundle]);
    if (git(['cat-file', '-t', expectedCommit]).trim() !== 'commit') throw new Error('bundle_tip_not_commit');
    git(['fsck', '--strict', '--no-reflogs', expectedCommit]);
    return path.join(objects, 'pack');
}

function publishCheckedPack(store, source) {
    const target = path.join(store.directory, 'objects', 'pack');
    const names = fs.readdirSync(source);
    const pack = names.find(name => /^pack-[0-9a-f]{40}\.pack$/u.test(name));
    const basename = pack?.slice(0, -'.pack'.length);
    const index = `${basename}.idx`;
    if (!pack || !names.includes(index)
        || names.some(name => name !== pack && name !== index && name !== `${basename}.rev`)) {
        throw new Error('invalid_bundle_pack');
    }
    store.verify();
    if (!fs.lstatSync(target).isDirectory()) throw new Error('private_store_tampered');
    // The immutable pack becomes discoverable only once its index is linked.
    // A retry of the same import reuses the exact content-addressed files.
    for (const name of [pack, index]) {
        const destination = path.join(target, name);
        try { fs.linkSync(path.join(source, name), destination); }
        catch (error) {
            if (error.code !== 'EEXIST' || !fs.lstatSync(destination).isFile()) throw error;
        }
    }
}

export async function importVerifiedBundle(store, input, expectedCommit) {
    if (!/^[0-9a-f]{40}$/u.test(expectedCommit || '')) throw new Error('invalid_expected_commit');
    store.init();
    const temporary = fs.mkdtempSync(path.join(path.dirname(store.directory), '.bundle-'));
    const bundle = path.join(temporary, 'input.bundle');
    try {
        await pipeline(input(), fs.createWriteStream(bundle, { flags: 'wx', mode: 0o600 }));
        const heads = store.run(['bundle', 'list-heads', bundle]).toString('latin1').trimEnd().split('\n');
        const tip = heads.length === 1 && /^([0-9a-f]{40}) (?:HEAD|refs\/[^\s]+)$/u.exec(heads[0]);
        if (!tip || tip[1] !== expectedCommit) throw new Error('bundle_tip_mismatch');
        store.run(['bundle', 'verify', bundle]);
        const verifiedPack = checkBundleInQuarantine(store, temporary, bundle, expectedCommit);
        publishCheckedPack(store, verifiedPack);
        store.run(['update-ref', 'refs/ploinky/import', expectedCommit]);
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}
