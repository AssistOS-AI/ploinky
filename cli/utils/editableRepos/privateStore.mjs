import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createProjection } from './projection.mjs';

const safeGitConfig = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'protocol.file.allow=never', '-c', 'http.followRedirects=false'];
const validName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const validOid = /^[0-9a-f]{40}$/u;

export function createPrivateStore(name, { workspaceRoot } = {}) {
    if (!validName.test(name || '') || !workspaceRoot) throw new Error('invalid_private_store');
    const parent = path.join(path.resolve(workspaceRoot), '.ploinky/data/agent-updates/store');
    const directory = path.join(parent, `${name}.git`);
    const home = path.join(parent, 'home');
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
    function run(args, input) {
        try {
            return execFileSync('git', [...safeGitConfig, `--git-dir=${directory}`, ...args], {
                cwd: parent, env, input, encoding: 'buffer', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 128 * 1024 * 1024
            });
        } catch { throw new Error('private_store_git_failed'); }
    }
    function init() {
        fs.mkdirSync(home, { recursive: true, mode: 0o700 });
        if (!fs.existsSync(directory)) {
            try { execFileSync('git', [...safeGitConfig, 'init', '--bare', '--', directory], {
                cwd: parent, env, stdio: 'pipe' }); }
            catch { throw new Error('private_store_init_failed'); }
        }
        if (!fs.lstatSync(directory).isDirectory()) throw new Error('invalid_private_store');
    }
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
            const heads = run(['bundle', 'list-heads', file]).toString('utf8').trim().split('\n');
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
    function projectTree(commit, options = {}) {
        if (!validOid.test(commit || '')) throw new Error('invalid_commit');
        init();
        const project = createProjection(options);
        const listing = run(['ls-tree', '-r', '-z', '--full-tree', commit]);
        const root = new Map();
        let start = 0;
        while (start < listing.length) {
            const end = listing.indexOf(0, start);
            const tab = listing.indexOf(9, start);
            if (end < 0 || tab < start || tab >= end) throw new Error('invalid_private_tree');
            const header = listing.subarray(start, tab).toString('latin1');
            const match = /^(100644|100755|120000|160000) (blob|commit) ([0-9a-f]{40})$/u.exec(header);
            if (!match) throw new Error('invalid_private_tree');
            const name = listing.subarray(tab + 1, end);
            const type = match[1] === '120000' ? 'symlink' : match[2] === 'blob' ? 'file' : 'gitlink';
            if (project(name, type) === 'include') {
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
                node.set(key, { name: leaf, mode: match[1], oid: match[3] });
            }
            start = end + 1;
        }
        function writeTree(node) {
            const records = [];
            for (const entry of node.values()) {
                const mode = entry.children ? '040000' : entry.mode;
                const oid = entry.children ? writeTree(entry.children) : entry.oid;
                records.push(Buffer.concat([Buffer.from(`${mode} ${entry.children ? 'tree' : 'blob'} ${oid}\t`), entry.name, Buffer.from([0])]));
            }
            const oid = run(['mktree', '-z', '--missing'], Buffer.concat(records)).toString('ascii').trim();
            if (!validOid.test(oid)) throw new Error('invalid_private_tree');
            return oid;
        }
        return { commit, projectedTree: writeTree(root) };
    }
    return { directory, init, importBundle, projectTree };
}
