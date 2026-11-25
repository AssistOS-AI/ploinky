import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// AC0c-4 at unit level (D32 overlay): `verify-protected --json` lists one row
// per protected principal, `{ref, resolvedPath, kind, management, robotEditable,
// editableOverlap}`, and exits 0 only when no principal overlaps a robotEditable
// registry entry. Link-install checkouts are registered management:'controller',
// robotEditable:true and are not violations; the exemption belongs to the
// principal's kind, not to the entry. The Box version of AC0c-4 (a fixture Box
// through the host `ploinky` command) is later work.

const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const ROW_KEYS = ['editableOverlap', 'kind', 'management', 'ref', 'resolvedPath', 'robotEditable'];
const LIBRARY = 'https://github.com/example/Library.git';
const OTHER = 'https://github.com/example/Other.git';

function workspace(t) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verify-protected-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const root = path.join(base, 'ws');
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    fs.mkdirSync(path.join(root, '.ploinky/repos'), { recursive: true });
    return { base, root };
}

const checkout = directory => { fs.mkdirSync(path.join(directory, '.git'), { recursive: true }); return directory; };

function register(root, entries) {
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: entries.map(
        ([name, robotEditable, location = name]) => ({ name, path: location, origin: `https://github.com/example/${name}.git`,
            branch: 'main', management: 'controller', robotEditable, state: 'active' })) }));
}

// The facts a real run resolves from the workspace, supplied directly.
function facts(root, overrides = {}) {
    const app = checkout(path.join(root, '.ploinky/repos/app'));
    fs.mkdirSync(path.join(root, 'achillesAgentLib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'ploinky-copy'), { recursive: true });
    return {
        staticAgent: { ref: 'app/agent', repoDir: app, manifest: { 'link-install': [LIBRARY, OTHER] } },
        ssoProvider: null,
        managedRepos: [{ name: 'app', directory: app }],
        agentLibDir: path.join(root, 'achillesAgentLib'),
        ploinkyDir: path.join(root, 'ploinky-copy'),
        ...overrides,
    };
}

async function run(root, collected) {
    const { runEditableRepoCommand } = await import('../../cli/commands/editableRepoCommands.js');
    const output = [];
    const code = await runEditableRepoCommand(['verify-protected', '--json'], {
        workspaceRoot: root, collect: () => collected, write: text => output.push(text) });
    return { code, rows: JSON.parse(output.join('')).principals };
}

const byKind = (rows, kind) => rows.filter(row => row.kind === kind);

test('AC0c-4: a clean fixture exits 0 and lists link-install rows as controller / robotEditable:true', async t => {
    const { root } = workspace(t);
    checkout(path.join(root, 'Library'));
    register(root, [['Library', true]]);
    const { code, rows } = await run(root, facts(root));
    assert.equal(code, 0);
    for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ROW_KEYS);
    assert.deepEqual(rows.map(row => row.kind), ['static-agent', 'link-install', 'link-install', 'managed-repo', 'agentlib', 'ploinky']);
    assert.deepEqual(rows.filter(row => row.editableOverlap), []);
    const library = rows.find(row => row.ref === 'link-install:Library');
    assert.equal(library.management, 'controller');
    assert.equal(library.robotEditable, true);
    assert.equal(library.editableOverlap, false, 'a controller-managed link-install checkout is not a violation');
    assert.equal(library.resolvedPath, path.join(root, 'Library'));
    const other = rows.find(row => row.ref === 'link-install:Other');
    assert.deepEqual([other.management, other.robotEditable, other.editableOverlap], [null, false, false]);
    assert.equal(rows.find(row => row.kind === 'static-agent').resolvedPath, path.join(root, '.ploinky/repos/app'));
});

test('AC0c-4: negative control, the static agent repository registered robotEditable:true exits non-zero', async t => {
    const { root } = workspace(t);
    const app = checkout(path.join(root, 'app'));
    register(root, [['app', true]]);
    const { code, rows } = await run(root, facts(root, {
        staticAgent: { ref: 'app/agent', repoDir: app, manifest: {} }, managedRepos: [] }));
    assert.equal(code, 1);
    const row = byKind(rows, 'static-agent')[0];
    assert.deepEqual([row.management, row.robotEditable, row.editableOverlap], ['controller', true, true]);
});

test('the link-install exemption follows the principal kind: a static repository that is also a link-install target still fails', async t => {
    const { root } = workspace(t);
    const library = checkout(path.join(root, 'Library'));
    register(root, [['Library', true]]);
    const { code, rows } = await run(root, facts(root, {
        staticAgent: { ref: 'lib/agent', repoDir: library, manifest: { 'link-install': [LIBRARY] } }, managedRepos: [] }));
    assert.equal(code, 1);
    assert.equal(byKind(rows, 'static-agent')[0].editableOverlap, true);
    assert.equal(byKind(rows, 'link-install')[0].editableOverlap, false);
});

function violation(name, make) {
    return { name, make };
}

const violations = [
    violation('a .ploinky/repos entry that is a symlink into the entry', (root, target) => {
        const link = path.join(root, '.ploinky/repos/linked');
        fs.symlinkSync(target, link);
        return { managedRepos: [{ name: 'linked', directory: link }] };
    }),
    violation('a .ploinky/repos entry whose gitfile leads into the entry', (root, target) => {
        const dir = checkout(path.join(root, '.ploinky/repos/gf'));
        fs.rmSync(path.join(dir, '.git'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(target, '.git')}\n`);
        return { managedRepos: [{ name: 'gf', directory: dir }] };
    }),
    violation('the SSO provider repository inside the entry', (root, target) => ({
        ssoProvider: { ref: 'edit/provider', repoDir: path.join(target, 'sub'), manifest: {} } })),
    violation('AgentLib reached through a dotted spelling', (root, target) => {
        const deep = path.join(root, 'deep');
        fs.mkdirSync(path.join(deep, 'inner'), { recursive: true });
        fs.symlinkSync(target, path.join(deep, 'lib'));
        const sym = path.join(root, 'sym');
        fs.symlinkSync(path.join(deep, 'inner'), sym);
        return { agentLibDir: `${sym}${path.sep}..${path.sep}lib` };
    }),
    violation('Ploinky inside the entry', (root, target) => ({ ploinkyDir: path.join(target, 'ploinky') })),
    violation('a registered entry inside the Ploinky tree', (root, target) => {
        const pk = path.join(root, 'pk');
        fs.mkdirSync(path.join(pk, 'nested'), { recursive: true });
        register(root, [['nested', true, 'pk/nested']]);
        checkout(path.join(pk, 'nested'));
        return { ploinkyDir: pk };
    }),
];

for (const item of violations) {
    test(`AC0c-4: ${item.name} fails, and passes once the entry is robotEditable:false`, async t => {
        const { root } = workspace(t);
        const target = checkout(path.join(root, 'edit'));
        fs.mkdirSync(path.join(target, 'sub'), { recursive: true });
        register(root, [['edit', true]]);
        const overrides = item.make(root, target);
        const registryText = fs.readFileSync(path.join(root, '.ploinky/data/editable-repos.json'), 'utf8');
        const flagged = await run(root, facts(root, overrides));
        assert.equal(flagged.code, 1);
        assert.equal(flagged.rows.filter(row => row.editableOverlap).length, 1);
        const entries = JSON.parse(registryText).entries.map(entry => ({ ...entry, robotEditable: false }));
        fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries }));
        const clear = await run(root, facts(root, overrides));
        assert.equal(clear.code, 0, 'a controller-only entry is not a robot-editable overlap');
        assert.equal(clear.rows.find(row => row.robotEditable === false && row.management === 'controller') !== undefined, true);
    });
}

test('a case variant of a robotEditable entry is flagged on a case-insensitive volume', async t => {
    const { root } = workspace(t);
    checkout(path.join(root, 'edit'));
    if (!fs.existsSync(path.join(root, 'EDIT'))) { t.skip('the volume is case-sensitive'); return; }
    register(root, [['edit', true]]);
    const { code, rows } = await run(root, facts(root, { ploinkyDir: path.join(root, 'EDIT', 'ploinky') }));
    assert.equal(code, 1);
    assert.equal(byKind(rows, 'ploinky')[0].editableOverlap, true);
});

test('with no registry every row is clear and nothing is reported as registered', async t => {
    const { root } = workspace(t);
    const { code, rows } = await run(root, facts(root));
    assert.equal(code, 0);
    assert.deepEqual(rows.map(row => [row.management, row.robotEditable, row.editableOverlap]).filter(([m, r, o]) => m !== null || r || o), []);
});

test('an unreadable registry fails closed and usage errors are rejected', async t => {
    const { root } = workspace(t);
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), '{ nope');
    await assert.rejects(run(root, facts(root)), /invalid_editable_registry/);
    const { runEditableRepoCommand } = await import('../../cli/commands/editableRepoCommands.js');
    await assert.rejects(runEditableRepoCommand(['verify-protected', '--bogus']), /Usage: editable-repo verify-protected/);
    await assert.rejects(runEditableRepoCommand(['other']), /Usage: editable-repo verify-protected/);
});

test('the command is registered and described', async () => {
    const { getCommandRegistry } = await import('../../cli/commands/commandRegistry.js');
    assert.deepEqual(getCommandRegistry()['editable-repo'], ['verify-protected']);
    const lines = [];
    const log = console.log;
    console.log = value => lines.push(String(value));
    try {
        (await import('../../cli/commands/help.js')).showHelp(['editable-repo'], { surface: 'core' });
    } finally { console.log = log; }
    assert.match(lines.join('\n'), /verify-protected/);
});

// The command through the core dispatcher (`handleCommand`, which `ploinky
// editable-repo ...` reaches) in a workspace whose static agent and link-install
// checkout are configured, resolving every fact from the workspace itself. A
// subprocess, because the workspace root is fixed when `config.js` is imported.
test('AC0c-4: the dispatcher resolves the facts, prints the JSON rows and returns the exit status', async t => {
    const { writeAgentLibCheckout } = await import('../helpers/agentlibFixture.mjs');
    const { root } = workspace(t);
    writeAgentLibCheckout(path.join(root, 'achillesAgentLib'));
    const app = path.join(root, '.ploinky/repos/app');
    fs.mkdirSync(path.join(app, 'agent'), { recursive: true });
    fs.writeFileSync(path.join(app, 'agent/manifest.json'), JSON.stringify({ 'link-install': [LIBRARY] }));
    checkout(path.join(root, 'Library'));
    fs.writeFileSync(path.join(root, '.ploinky/agents.json'), JSON.stringify({ _config: { static: { agent: 'app/agent', port: 8080 } } }));
    const script = `
        const { handleCommand } = await import(${JSON.stringify(new URL('../../cli/commands/cli.js', import.meta.url).href)});
        const code = await handleCommand(['editable-repo', 'verify-protected', '--json']);
        process.stderr.write('EXIT=' + code);
    `;
    const invoke = () => spawnSync(process.execPath, [
        ...(!process.env.PLOINKY_AGENTLIB_DIR ? ['--import', path.join(sourceRoot, 'tests/helpers/agentlibTestContract.mjs')] : []),
        '--input-type=module', '-e', script], {
        cwd: root, encoding: 'utf8', env: { ...process.env, PLOINKY_WORKSPACE_ROOT: root, PLOINKY_MASTER_KEY: '5'.repeat(64) } });
    const exitOf = result => Number(/EXIT=(\d+)/.exec(result.stderr)?.[1]);
    register(root, [['Library', true]]);
    const clean = invoke();
    assert.equal(exitOf(clean), 0, `${clean.stderr}\n${clean.stdout}`);
    const rows = JSON.parse(clean.stdout).principals;
    assert.deepEqual(rows.find(row => row.ref === 'link-install:Library'),
        { ref: 'link-install:Library', resolvedPath: path.join(root, 'Library'), kind: 'link-install',
            management: 'controller', robotEditable: true, editableOverlap: false });
    assert.equal(rows.find(row => row.kind === 'static-agent').ref, 'app/agent');
    assert.deepEqual(rows.filter(row => row.editableOverlap), []);
    // Negative control: the same static repository, now a robotEditable workspace checkout.
    fs.rmSync(app, { recursive: true });
    fs.symlinkSync(checkout(path.join(root, 'appsrc')), app);
    fs.mkdirSync(path.join(root, 'appsrc/agent'));
    fs.writeFileSync(path.join(root, 'appsrc/agent/manifest.json'), JSON.stringify({ 'link-install': [LIBRARY] }));
    register(root, [['Library', true], ['appsrc', true]]);
    const dirty = invoke();
    assert.equal(exitOf(dirty), 1, `${dirty.stderr}\n${dirty.stdout}`);
    const flagged = JSON.parse(dirty.stdout).principals.filter(row => row.editableOverlap);
    assert.deepEqual(flagged.map(row => row.kind).sort(), ['managed-repo', 'static-agent']);
});
