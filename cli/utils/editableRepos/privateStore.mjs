import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createProjection } from './projection.mjs';
import { withStorePreparationClaim } from '../runtime/mutationAdmission.mjs';

// The controller-owned bare store for one registered repository. Every git
// process here runs with an environment built from nothing, against this store
// only (`--git-dir`, cwd = the store parent), and never against a checkout. The
// store is verified before each process: a symlinked component, an unexpected
// top-level entry (hooks, info, commondir, shallow, ...), an alternates file or
// any configuration beyond what `git init` writes refuses the operation. A lock
// file left by an interrupted git process is refused as a stale lock, by name,
// and never removed automatically.
export const STORE_GIT_CONFIG = Object.freeze(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'protocol.file.allow=never', '-c', 'http.followRedirects=false', '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false', '-c', 'credential.helper=']);
const validName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const validOid = /^[0-9a-f]{40}$/u;
const storeEntries = new Set(['HEAD', 'config', 'objects', 'refs', 'packed-refs']);
const configKeys = new Set(['repositoryformatversion', 'filemode', 'bare', 'ignorecase', 'precomposeunicode',
    'logallrefupdates']);
// Network processes (fetch and ls-remote, only through runAsync) also verify
// every received object, which refuses `.git` case variants such as `.GIT` and
// `.Git` in a tree, abort a transfer that stays under 1000 B/s for 60 s, and
// are killed with their whole process group after NETWORK_TIMEOUT_MS.
export const NETWORK_GIT_CONFIG = Object.freeze(['-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true',
    '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=60']);
export const NETWORK_TIMEOUT_MS = 30 * 60 * 1000;
const networkCommands = new Set(['fetch', 'ls-remote']);
// The only environment a caller may add: the single header entry that
// withGitCredentialEnv (gitCredentials.js) produces for the workspace token.
const CREDENTIAL_HEADER_KEY = 'http.https://github.com/.extraheader';
const credentialHeader = /^Authorization: Basic [A-Za-z0-9+/]+={0,2}$/u;
// The only `-c` settings a caller may put before the subcommand: the trusted
// fetch's transient remote. Nothing can override the fixed settings above,
// route the connection (proxy, CA, TLS checks, URL rewriting) or name another
// repository (`--git-dir`, `-C`, `--work-tree`, `--exec-path`, ...).
const callerSettings = new Set(['remote.upstream.url', 'remote.upstream.promisor', 'remote.upstream.partialclonefilter',
    'protocol.version', 'fetch.negotiationalgorithm']);
const transportKeys = new Set(['proxy', 'caFile', 'lowSpeedTime', 'timeoutMs', 'intercept']);
const MAX_OUTPUT = 128 * 1024 * 1024;
const KILL_GRACE_MS = 5000;

function tampered() { return new Error('private_store_tampered'); }

function staleLock(file) {
    const error = new Error(`private_store_stale_lock: ${file}`);
    error.code = 'private_store_stale_lock';
    error.file = file;
    return error;
}

function validExtraEnv(extraEnv) {
    if (!extraEnv || typeof extraEnv !== 'object') return false;
    const keys = Object.keys(extraEnv);
    return keys.length === 0 || (keys.length === 3 && extraEnv.GIT_CONFIG_COUNT === '1'
        && extraEnv.GIT_CONFIG_KEY_0 === CREDENTIAL_HEADER_KEY
        && credentialHeader.test(extraEnv.GIT_CONFIG_VALUE_0 ?? ''));
}

// Tests only: reach a local fake server through a loopback proxy and a test
// CA, shorten the network limits, or answer a call without git. Production
// callers never pass it; nothing reads it from the environment or a file.
function transportArgs(transport) {
    if (transport === undefined) return null;
    const positive = value => value === undefined || (Number.isInteger(value) && value > 0);
    const caFile = transport?.caFile;
    if (!transport || typeof transport !== 'object' || Object.keys(transport).some(key => !transportKeys.has(key))
        || (transport.proxy !== undefined && !/^http:\/\/127\.0\.0\.1:\d{1,5}$/u.test(transport.proxy))
        || (caFile !== undefined && (typeof caFile !== 'string' || !path.isAbsolute(caFile) || /[\0\n]/u.test(caFile)))
        || !positive(transport.lowSpeedTime) || !positive(transport.timeoutMs)
        || (transport.intercept !== undefined && typeof transport.intercept !== 'function')) {
        throw new Error('invalid_private_store');
    }
    return [...(transport.proxy ? ['-c', `http.proxy=${transport.proxy}`] : []),
        ...(transport.caFile ? ['-c', `http.sslCAInfo=${transport.caFile}`] : []),
        ...(transport.lowSpeedTime ? ['-c', `http.lowSpeedTime=${transport.lowSpeedTime}`] : [])];
}

// Any `*.lock` under refs/ is a lock an interrupted git process left behind.
function findRefLock(directory, relative, depth) {
    if (depth > 32) throw tampered();
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
        const name = `${relative}/${item.name}`;
        if (item.name.endsWith('.lock')) throw staleLock(name);
        if (item.isSymbolicLink()) throw tampered();
        if (item.isDirectory()) findRefLock(path.join(directory, item.name), name, depth + 1);
    }
}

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

export function createPrivateStore(name, options = {}) {
    const { workspaceRoot, testTransport } = options;
    if (!validName.test(name || '') || !workspaceRoot
        || Object.keys(options).some(key => key !== 'workspaceRoot' && key !== 'testTransport')) {
        throw new Error('invalid_private_store');
    }
    const routing = transportArgs(testTransport);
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
            const entries = fs.readdirSync(directory);
            const lock = entries.find(entry => entry.endsWith('.lock'));
            if (lock) throw staleLock(lock);
            for (const entry of entries) {
                if (!storeEntries.has(entry)) throw tampered();
            }
            for (const entry of ['objects', 'refs']) realDirectory(path.join(directory, entry));
            findRefLock(path.join(directory, 'refs'), 'refs', 0);
            if (!fs.lstatSync(path.join(directory, 'HEAD')).isFile()) throw tampered();
            absent(path.join(directory, 'objects', 'info', 'alternates'));
            absent(path.join(directory, 'objects', 'info', 'http-alternates'));
            verifyConfig(path.join(directory, 'config'));
        } catch (error) {
            if (error.code === 'private_store_stale_lock') throw error;
            throw tampered();
        }
    }

    // The argv for `args`, and whether its subcommand reaches the network.
    function gitArgs(args) {
        let index = 0;
        while (args[index] === '-c') {
            const key = String(args[index + 1] ?? '').split('=')[0].toLowerCase();
            if (!callerSettings.has(key)) throw new Error('invalid_private_store_args');
            index += 2;
        }
        const command = String(args[index] ?? '');
        if (!/^[a-z][a-z-]*$/u.test(command)) throw new Error('invalid_private_store_args');
        const network = networkCommands.has(command);
        const fixed = network ? [...STORE_GIT_CONFIG, ...NETWORK_GIT_CONFIG, ...(routing || [])] : STORE_GIT_CONFIG;
        return { argv: [...fixed, `--git-dir=${directory}`, ...args], network };
    }

    function local(args) {
        const { argv, network } = gitArgs(args);
        if (network) throw new Error('invalid_private_store_args');
        return argv;
    }

    function run(args, input) {
        const argv = local(args);
        verify();
        try {
            // Buffer input: Node rejects a string input under encoding 'buffer'.
            return execFileSync('git', argv, {
                cwd: parent, env, input: input === undefined ? undefined : Buffer.from(input),
                encoding: 'buffer', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: MAX_OUTPUT,
            });
        } catch { throw new Error('private_store_git_failed'); }
    }

    // Asynchronous runner, the only path for network operations. `extraEnv`
    // may carry only the credential header, and only for fetch or ls-remote.
    // stderr is never surfaced because Git may echo URLs and headers into it.
    function runAsync(args, { input, extraEnv = {}, errorCode = 'private_store_git_failed' } = {}) {
        let argv;
        let network;
        try {
            ({ argv, network } = gitArgs(args));
            if (!validExtraEnv(extraEnv) || (!network && Object.keys(extraEnv).length)) {
                throw new Error('invalid_private_store_env');
            }
            verify();
        } catch (error) { return Promise.reject(error); }
        if (testTransport?.intercept) {
            const answer = testTransport.intercept([...args]);
            if (answer !== undefined) return Promise.resolve(answer);
        }
        return new Promise((resolve, reject) => {
            // A network git runs in its own process group so the timeout also
            // ends git-remote-https and anything else it started. (execFile
            // ignores `detached`, so this collects the output itself.)
            const child = spawn('git', argv, { cwd: parent, env: { ...env, ...extraEnv },
                stdio: ['pipe', 'pipe', 'ignore'], detached: network });
            const chunks = [];
            let size = 0;
            let settled = false;
            let timedOut = false;
            let overflow = false;
            let killer = null;
            const signal = name => {
                try { process.kill(network ? -child.pid : child.pid, name); } catch { /* already gone */ }
            };
            const timer = network ? setTimeout(() => {
                timedOut = true;
                signal('SIGTERM');
                killer = setTimeout(() => signal('SIGKILL'), KILL_GRACE_MS);
            }, testTransport?.timeoutMs ?? NETWORK_TIMEOUT_MS) : null;
            const finish = (error, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearTimeout(killer);
                if (error) reject(error); else resolve(value);
            };
            child.stdout.on('data', chunk => {
                size += chunk.length;
                if (size > MAX_OUTPUT) { overflow = true; signal('SIGTERM'); } else chunks.push(chunk);
            });
            child.on('error', () => finish(new Error(errorCode)));
            child.on('close', code => {
                if (timedOut) finish(new Error('private_store_git_timeout'));
                else if (code !== 0 || overflow) finish(new Error(errorCode));
                else finish(null, Buffer.concat(chunks));
            });
            child.stdin.on('error', () => {});
            child.stdin.end(input === undefined ? undefined : input);
        });
    }

    // A streaming git process on this store (for example `fast-import`), with
    // the same checks, configuration and environment as `run`. If it fails,
    // the `fast_import_crash_<pid>` report it may write into the store (which
    // `verify()` would refuse) is removed: exactly this child's, and only a
    // regular file. Removal happens on `exit`, before any `close` listener.
    function spawnGit(args, { stdio = ['pipe', 'pipe', 'pipe'] } = {}) {
        const argv = local(args);
        verify();
        const child = spawn('git', argv, { cwd: parent, env, stdio });
        child.once('exit', code => {
            if (code === 0 || !Number.isInteger(child.pid)) return;
            const report = path.join(directory, `fast_import_crash_${child.pid}`);
            try { if (fs.lstatSync(report).isFile()) fs.unlinkSync(report); } catch { /* none was written */ }
        });
        return child;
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
        return withStorePreparationClaim({ workspaceRoot: root }, () => importIntoStore(stream, expectCommit));
    }

    async function importIntoStore(stream, expectCommit) {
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
        return withStorePreparationClaim({ workspaceRoot: root }, () => writeProjection(commit, options));
    }

    function writeProjection(commit, options) {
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

    return { name, directory, home, workspaceRoot: root, init, verify, run, runAsync, spawn: spawnGit, importBundle,
        listTree, projectTree };
}
