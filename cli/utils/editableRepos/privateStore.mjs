import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createProjection } from './projection.mjs';

// The controller-owned bare store for one registered repository. Every git
// process here runs with an environment built from nothing, against this store
// only (`--git-dir`, cwd = the store parent), and never against a checkout. The
// store is verified before each process: a symlinked component, an unexpected
// top-level entry (hooks, info, commondir, shallow, ...), an alternates file or
// any configuration beyond what `git init` writes refuses the operation.
export const STORE_GIT_CONFIG = Object.freeze(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'protocol.file.allow=never', '-c', 'http.followRedirects=false', '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false', '-c', 'credential.helper=']);
const validName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const validOid = /^[0-9a-f]{40}$/u;
const storeEntries = new Set(['HEAD', 'config', 'objects', 'refs', 'packed-refs']);
const configKeys = new Set(['repositoryformatversion', 'filemode', 'bare', 'ignorecase', 'precomposeunicode',
    'logallrefupdates']);
// The only environment a caller may add: the GIT_CONFIG_* entries that
// withGitCredentialEnv produces for a credentialed fetch or ls-remote.
const extraEnvKey = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/u;
// The only `-c` settings a caller may put before the subcommand: the trusted
// fetch's transient remote, and the routing a test uses to reach its local
// server. Nothing can override the fixed settings above or name another
// repository (`--git-dir`, `-C`, `--work-tree`, `--exec-path`, ...).
const callerSettings = new Set(['remote.upstream.url', 'remote.upstream.promisor', 'remote.upstream.partialclonefilter',
    'protocol.version', 'fetch.negotiationalgorithm', 'http.proxy', 'http.sslcainfo']);
const MAX_OUTPUT = 128 * 1024 * 1024;

function tampered() { return new Error('private_store_tampered'); }

function realDirectory(target, { create = false } = {}) {
    let stat;
    try { stat = fs.lstatSync(target); }
    catch (error) {
        if (error.code !== 'ENOENT' || !create) throw tampered();
        try { fs.mkdirSync(target, { mode: 0o700 }); } catch { throw tampered(); }
        stat = fs.lstatSync(target);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw tampered();
}

function absent(target) {
    try { fs.lstatSync(target); }
    catch (error) {
        if (error.code === 'ENOENT') return;
        throw tampered();
    }
    throw tampered();
}

// Accept exactly the [core] keys `git init --bare` writes on Linux and macOS.
function verifyConfig(file) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) throw tampered();
    const lines = fs.readFileSync(file, 'latin1').split('\n');
    if (lines[0] !== '[core]') throw tampered();
    for (const line of lines.slice(1)) {
        if (!line) continue;
        const match = /^\t([a-z]+) = ([a-z0-9]+)$/u.exec(line);
        if (!match || !configKeys.has(match[1])) throw tampered();
        if (match[1] === 'repositoryformatversion' && match[2] !== '0') throw tampered();
        if (match[1] === 'bare' && match[2] !== 'true') throw tampered();
    }
}

export function storeGitEnvironment(home) {
    return { PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'https' };
}

export function createPrivateStore(name, { workspaceRoot } = {}) {
    if (!validName.test(name || '') || !workspaceRoot) throw new Error('invalid_private_store');
    const root = path.resolve(workspaceRoot);
    const chain = ['.ploinky', 'data', 'agent-updates', 'store'];
    const parent = path.join(root, ...chain);
    const directory = path.join(parent, `${name}.git`);
    const home = path.join(parent, 'home');
    const env = storeGitEnvironment(home);

    function verifyParents({ create = false } = {}) {
        realDirectory(root);
        let current = root;
        for (const part of chain) {
            current = path.join(current, part);
            realDirectory(current, { create });
        }
        realDirectory(home, { create });
    }

    function verify() {
        try {
            verifyParents();
            realDirectory(directory);
            for (const entry of fs.readdirSync(directory)) {
                if (!storeEntries.has(entry)) throw tampered();
            }
            for (const entry of ['objects', 'refs']) realDirectory(path.join(directory, entry));
            if (!fs.lstatSync(path.join(directory, 'HEAD')).isFile()) throw tampered();
            absent(path.join(directory, 'objects', 'info', 'alternates'));
            absent(path.join(directory, 'objects', 'info', 'http-alternates'));
            verifyConfig(path.join(directory, 'config'));
        } catch { throw tampered(); }
    }

    function gitArgs(args) {
        let index = 0;
        while (args[index] === '-c') {
            const key = String(args[index + 1] ?? '').split('=')[0].toLowerCase();
            if (!callerSettings.has(key)) throw new Error('invalid_private_store_args');
            index += 2;
        }
        if (!/^[a-z][a-z-]*$/u.test(String(args[index] ?? ''))) throw new Error('invalid_private_store_args');
        return [...STORE_GIT_CONFIG, `--git-dir=${directory}`, ...args];
    }

    function run(args, input) {
        const argv = gitArgs(args);
        verify();
        try {
            // Buffer input: Node rejects a string input under encoding 'buffer'.
            return execFileSync('git', argv, {
                cwd: parent, env, input: input === undefined ? undefined : Buffer.from(input),
                encoding: 'buffer', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: MAX_OUTPUT,
            });
        } catch { throw new Error('private_store_git_failed'); }
    }

    // Asynchronous runner for network operations. `extraEnv` may carry only
    // GIT_CONFIG_* entries; stderr is never surfaced because Git may echo URLs
    // and headers into it.
    function runAsync(args, { input, extraEnv = {}, errorCode = 'private_store_git_failed' } = {}) {
        if (Object.keys(extraEnv).some(key => !extraEnvKey.test(key))) {
            return Promise.reject(new Error('invalid_private_store_env'));
        }
        let argv;
        try {
            argv = gitArgs(args);
            verify();
        } catch (error) { return Promise.reject(error); }
        return new Promise((resolve, reject) => {
            const child = execFile('git', argv, {
                cwd: parent, env: { ...env, ...extraEnv }, encoding: 'buffer', maxBuffer: MAX_OUTPUT,
            }, (error, stdout) => (error ? reject(new Error(errorCode)) : resolve(stdout)));
            child.stdin.on('error', () => {});
            child.stdin.end(input === undefined ? undefined : input);
        });
    }

    function init() {
        verifyParents({ create: true });
        // lstat, not exists: a dangling symlink must not let `git init` create
        // the store at its target.
        if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
            try {
                const initArgs = ['init', '--quiet', '--bare', '--template=', '--', directory];
                execFileSync('git', [...STORE_GIT_CONFIG, ...initArgs], { cwd: parent, env, stdio: 'pipe' });
            } catch { throw new Error('private_store_init_failed'); }
        }
        verify();
    }

    // `store-import`: the bundle is accepted only when it carries exactly one
    // tip and that tip is the expected commit.
    async function importBundle(stream, expectCommit) {
        if (!validOid.test(expectCommit || '')) throw new Error('invalid_expected_commit');
        init();
        const temporary = fs.mkdtempSync(path.join(parent, '.bundle-'));
        const file = path.join(temporary, 'input.bundle');
        try {
            const handle = await fs.promises.open(file, 'wx', 0o600);
            try {
                for await (const chunk of stream) await handle.writeFile(chunk);
                await handle.sync();
            } finally { await handle.close(); }
            const heads = run(['bundle', 'list-heads', file]).toString('latin1').split('\n').filter(Boolean);
            const match = heads.length === 1 && /^([0-9a-f]{40}) (?:HEAD|refs\/[^\s]+)$/u.exec(heads[0]);
            if (!match || match[1] !== expectCommit) throw new Error('bundle_tip_mismatch');
            run(['bundle', 'unbundle', file]);
            if (run(['cat-file', '-t', expectCommit]).toString('ascii').trim() !== 'commit') {
                throw new Error('bundle_tip_not_commit');
            }
            run(['update-ref', 'refs/ploinky/import', expectCommit]);
            return { commit: expectCommit };
        } finally { await fs.promises.rm(temporary, { recursive: true, force: true }); }
    }

    // Entries of `commit`'s tree in Git order, names as Buffers (not decoded).
    function listTree(commit) {
        if (!validOid.test(commit || '')) throw new Error('invalid_commit');
        const listing = run(['ls-tree', '-r', '-z', '--full-tree', commit]);
        const entries = [];
        let start = 0;
        while (start < listing.length) {
            const end = listing.indexOf(0, start);
            const tab = listing.indexOf(9, start);
            if (end < 0 || tab < start || tab >= end) throw new Error('invalid_private_tree');
            const header = listing.subarray(start, tab).toString('latin1');
            const match = /^(100644|100755|120000|160000) (blob|commit) ([0-9a-f]{40})$/u.exec(header);
            if (!match) throw new Error('invalid_private_tree');
            const type = match[1] === '120000' ? 'symlink' : match[2] === 'blob' ? 'file' : 'gitlink';
            entries.push({ name: Buffer.from(listing.subarray(tab + 1, end)), mode: match[1], oid: match[3], type });
            start = end + 1;
        }
        return entries;
    }

    function projectTree(commit, options = {}) {
        if (!validOid.test(commit || '')) throw new Error('invalid_commit');
        init();
        const project = createProjection(options);
        const root = new Map();
        for (const { name, mode, oid, type } of listTree(commit)) {
            if (project(name, type) !== 'include') continue;
            const parts = [];
            let partStart = 0;
            for (let i = 0; i <= name.length; i++) {
                if (i === name.length || name[i] === 47) {
                    parts.push(Buffer.from(name.subarray(partStart, i)));
                    partStart = i + 1;
                }
            }
            let node = root;
            for (let i = 0; i < parts.length - 1; i++) {
                const key = parts[i].toString('hex');
                if (!node.has(key)) node.set(key, { name: parts[i], children: new Map() });
                const entry = node.get(key);
                if (!entry.children) throw new Error('invalid_private_tree');
                node = entry.children;
            }
            const leaf = parts.at(-1);
            const key = leaf.toString('hex');
            if (node.has(key)) throw new Error('invalid_private_tree');
            node.set(key, { name: leaf, mode, oid });
        }
        function writeTree(node) {
            const records = [];
            for (const entry of node.values()) {
                const mode = entry.children ? '040000' : entry.mode;
                const oid = entry.children ? writeTree(entry.children) : entry.oid;
                const type = entry.children ? 'tree' : 'blob';
                records.push(Buffer.concat([Buffer.from(`${mode} ${type} ${oid}\t`), entry.name, Buffer.from([0])]));
            }
            const oid = run(['mktree', '-z', '--missing'], Buffer.concat(records)).toString('ascii').trim();
            if (!validOid.test(oid)) throw new Error('invalid_private_tree');
            return oid;
        }
        return { commit, projectedTree: writeTree(root) };
    }

    return { name, directory, workspaceRoot: root, init, verify, run, runAsync, importBundle, listTree, projectTree };
}
