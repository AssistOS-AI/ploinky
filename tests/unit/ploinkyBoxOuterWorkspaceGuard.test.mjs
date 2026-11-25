import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { resolveWorkspaceRoot } from '../../agentlib/source.mjs';
import { resolveWorkspaceIdentity } from '../../ploinky-box/identity.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const CONFLICT_CODE = 'PLOINKY_BOX_OUTER_WORKSPACE_CONFLICT';

function fixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-outer-guard-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

function registryEntry(name, entryPath) {
    return {
        name,
        path: entryPath,
        origin: `https://github.com/example/${name}`,
        branch: 'main',
        management: 'controller',
        robotEditable: true,
        state: 'active',
    };
}

// <root>/ws is an operator workspace that registers the checkout <root>/ws/robo.
// A robot planted <root>/ws/robo/.ploinky.
function plantedFixture(t, { registry } = {}) {
    const root = fixture(t);
    const ws = path.join(root, 'ws');
    const robo = path.join(ws, 'robo');
    fs.mkdirSync(path.join(ws, '.ploinky', 'data'), { recursive: true });
    fs.mkdirSync(path.join(robo, '.ploinky'), { recursive: true });
    fs.mkdirSync(path.join(robo, 'sub'));
    fs.writeFileSync(
        path.join(ws, '.ploinky', 'data', 'editable-repos.json'),
        registry ?? JSON.stringify({ version: 1, entries: [registryEntry('robo', 'robo')] }),
    );
    return { root, ws, robo, sub: path.join(robo, 'sub') };
}

function assertRefusedIdentity(options, ...fragments) {
    assert.throws(() => resolveWorkspaceIdentity(options), (error) => {
        assert.equal(error.name, 'WorkspaceResolutionError');
        assert.equal(error.code, CONFLICT_CODE);
        for (const fragment of fragments) assert.ok(error.message.includes(fragment), `${fragment} in ${error.message}`);
        return true;
    });
}

function assertRefusedSource(options) {
    assert.throws(() => resolveWorkspaceRoot(options), (error) => error.code === CONFLICT_CODE);
}

function runConfig({ cwd, env = {} }) {
    const configUrl = pathToFileURL(path.join(repositoryRoot, 'cli/utils/config.js')).href;
    const script = [
        `import { PLOINKY_WORKSPACE_ROOT } from ${JSON.stringify(configUrl)};`,
        'process.stdout.write(PLOINKY_WORKSPACE_ROOT);',
    ].join('\n');
    const childEnv = { ...process.env };
    delete childEnv.PLOINKY_WORKSPACE_ROOT;
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd,
        env: { ...childEnv, ...env },
        encoding: 'utf8',
    });
}

function assertConfigRefused(result, ...fragments) {
    assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
    assert.equal(result.stdout, '');
    for (const fragment of fragments) assert.ok(result.stderr.includes(fragment), `${fragment} in ${result.stderr}`);
}

test('a planted .ploinky inside a registered checkout is refused, naming the outer workspace and the checkout', (t) => {
    const { ws, robo, sub } = plantedFixture(t);
    for (const cwd of [robo, sub]) {
        assertRefusedIdentity({ env: {}, cwd: () => cwd }, ws, robo, 'cd "');
        assertRefusedSource({ cwd, env: {} });
        assertConfigRefused(runConfig({ cwd }), ws, robo, 'Run Ploinky from the outer workspace');
    }
});

test('a deeper planted .ploinky and a sibling marker chain are still refused', (t) => {
    const { ws, robo } = plantedFixture(t);
    const deep = path.join(robo, 'a', 'b');
    fs.mkdirSync(path.join(deep, '.ploinky'), { recursive: true });
    fs.mkdirSync(path.join(deep, 'c'));
    // robo/.ploinky and a/b/.ploinky: the nearest marker is a/b, the outer
    // check must still go past robo (a marker without a registry) to ws.
    assertRefusedIdentity({ env: {}, cwd: () => path.join(deep, 'c') }, ws, robo);
    assertRefusedSource({ cwd: path.join(deep, 'c'), env: {} });
});

test('every outer workspace is checked, not only the nearest one', (t) => {
    const root = fixture(t);
    const ws = path.join(root, 'ws');
    const mid = path.join(ws, 'mid');
    const robo = path.join(mid, 'robo');
    fs.mkdirSync(path.join(ws, '.ploinky', 'data'), { recursive: true });
    fs.mkdirSync(path.join(mid, '.ploinky'), { recursive: true });
    fs.mkdirSync(path.join(robo, '.ploinky'), { recursive: true });
    fs.writeFileSync(
        path.join(ws, '.ploinky', 'data', 'editable-repos.json'),
        JSON.stringify({ version: 1, entries: [registryEntry('robo', 'mid/robo')] }),
    );
    assertRefusedIdentity({ env: {}, cwd: () => robo }, ws, robo);
    assertRefusedSource({ cwd: robo, env: {} });
    // mid itself is a nested workspace outside every registered checkout.
    assert.equal(resolveWorkspaceIdentity({ env: {}, cwd: () => mid }).workspaceRoot, mid);
    assert.equal(resolveWorkspaceRoot({ cwd: mid, env: {} }), mid);
});

test('a differently capitalised spelling is judged by the platform it runs on', (t) => {
    const { root, ws } = plantedFixture(t);
    const probe = path.join(root, 'CaseProbe');
    fs.mkdirSync(probe);
    const insensitive = fs.existsSync(path.join(root, 'caseprobe'));
    const upper = path.join(ws, 'ROBO');
    const cwd = path.join(upper, 'sub');
    if (insensitive) {
        // The same directory under another spelling: still the checkout.
        assertRefusedIdentity({ env: {}, cwd: () => cwd });
        assertRefusedSource({ cwd, env: {} });
        assertConfigRefused(runConfig({ cwd }));
        assertRefusedIdentity({ env: { PLOINKY_WORKSPACE_ROOT: upper }, cwd: () => ws });
    } else {
        // `ROBO` is a different directory on a case-sensitive volume, so a
        // workspace there is not inside the registered `robo`.
        fs.mkdirSync(path.join(upper, '.ploinky'), { recursive: true });
        fs.mkdirSync(cwd);
        assert.equal(resolveWorkspaceIdentity({ env: {}, cwd: () => cwd }).workspaceRoot, upper);
        assert.equal(resolveWorkspaceRoot({ cwd, env: {} }), upper);
        assert.equal(runConfig({ cwd }).stdout, upper);
    }
});

test('a symlinked spelling of the checkout is refused', (t) => {
    const { root, ws, robo } = plantedFixture(t);
    const link = path.join(root, 'elsewhere');
    fs.mkdirSync(link);
    fs.symlinkSync(robo, path.join(link, 'alias'));
    const cwd = path.join(link, 'alias', 'sub');
    assertRefusedIdentity({ env: {}, cwd: () => cwd }, ws);
    assertRefusedSource({ cwd, env: {} });
    assertConfigRefused(runConfig({ cwd }));
    // The same through an explicit root.
    assertRefusedIdentity({ env: { PLOINKY_WORKSPACE_ROOT: path.join(link, 'alias') }, cwd: () => root }, ws);
});

test('a nested workspace outside every registered checkout is unchanged', (t) => {
    const { root, ws } = plantedFixture(t);
    const other = path.join(ws, 'other');
    const child = path.join(other, 'child');
    // robo2 shares a name prefix with the registered robo and must not match.
    const sibling = path.join(ws, 'robo2');
    fs.mkdirSync(path.join(other, '.ploinky'), { recursive: true });
    fs.mkdirSync(child);
    fs.mkdirSync(path.join(sibling, '.ploinky'), { recursive: true });
    for (const [cwd, expected] of [[child, other], [other, other], [sibling, sibling]]) {
        assert.equal(resolveWorkspaceIdentity({ env: {}, cwd: () => cwd }).workspaceRoot, expected);
        assert.equal(resolveWorkspaceRoot({ cwd, env: {} }), expected);
        assert.equal(runConfig({ cwd }).stdout, expected);
    }
    assert.equal(resolveWorkspaceIdentity({
        env: { PLOINKY_WORKSPACE_ROOT: other },
        cwd: () => root,
    }).workspaceRoot, other);
    // The outer workspace itself is not inside its own checkout.
    assert.equal(resolveWorkspaceIdentity({ env: {}, cwd: () => ws }).workspaceRoot, ws);
});

test('an outer workspace without a registry file leaves a nested workspace unchanged', (t) => {
    const root = fixture(t);
    const outer = path.join(root, 'outer');
    const inner = path.join(outer, 'inner');
    fs.mkdirSync(path.join(outer, '.ploinky'), { recursive: true });
    fs.mkdirSync(path.join(inner, '.ploinky'), { recursive: true });
    assert.equal(resolveWorkspaceIdentity({ env: {}, cwd: () => inner }).workspaceRoot, inner);
    assert.equal(resolveWorkspaceRoot({ cwd: inner, env: {} }), inner);
    assert.equal(runConfig({ cwd: inner }).stdout, inner);
});

test('a workspace with no outer workspace is unchanged', (t) => {
    const root = fixture(t);
    const ws = path.join(root, 'solo');
    const child = path.join(ws, 'child');
    fs.mkdirSync(path.join(ws, '.ploinky'), { recursive: true });
    fs.mkdirSync(child);
    const markerless = path.join(root, 'markerless');
    fs.mkdirSync(markerless);
    for (const cwd of [ws, child]) {
        assert.equal(resolveWorkspaceIdentity({ env: {}, cwd: () => cwd }).workspaceRoot, ws);
        assert.equal(resolveWorkspaceRoot({ cwd, env: {} }), ws);
        assert.equal(runConfig({ cwd }).stdout, ws);
    }
    assert.equal(resolveWorkspaceIdentity({ env: {}, cwd: () => markerless }).markerFound, false);
    assert.equal(runConfig({ cwd: markerless }).stdout, markerless);
});

test('a malformed or unreadable outer registry refuses a workspace below it', (t) => {
    for (const [label, registry] of [
        ['invalid JSON', '{not json'],
        ['wrong version', JSON.stringify({ version: 2, entries: [] })],
        ['entries is not an array', JSON.stringify({ version: 1, entries: {} })],
        ['an entry has no path', JSON.stringify({ version: 1, entries: [{ name: 'robo' }] })],
        ['an entry path is not a string', JSON.stringify({ version: 1, entries: [{ name: 'robo', path: 7 }] })],
        ['null document', 'null'],
    ]) {
        const { ws, robo, sub } = plantedFixture(t, { registry });
        assertRefusedIdentity({ env: {}, cwd: () => sub }, ws, 'cannot be validated');
        assertRefusedSource({ cwd: robo, env: {} });
        assertConfigRefused(runConfig({ cwd: sub }), ws, 'cannot be validated');
        assert.ok(label);
    }

    // The registry path is a directory: unreadable, not absent.
    const unreadable = plantedFixture(t);
    const registryPath = path.join(unreadable.ws, '.ploinky', 'data', 'editable-repos.json');
    fs.rmSync(registryPath);
    fs.mkdirSync(registryPath);
    assertRefusedIdentity({ env: {}, cwd: () => unreadable.sub }, unreadable.ws, 'cannot be validated');
    assertRefusedSource({ cwd: unreadable.sub, env: {} });

    // `.ploinky/data` is a file: the registry cannot be present or absent.
    const blocked = plantedFixture(t);
    fs.rmSync(path.join(blocked.ws, '.ploinky', 'data'), { recursive: true });
    fs.writeFileSync(path.join(blocked.ws, '.ploinky', 'data'), 'x');
    assertRefusedIdentity({ env: {}, cwd: () => blocked.sub }, blocked.ws, 'cannot be validated');
});

test('a malformed registry does not affect a workspace that is not below it', (t) => {
    const { root } = plantedFixture(t, { registry: '{not json' });
    const unrelated = path.join(root, 'unrelated');
    fs.mkdirSync(path.join(unrelated, '.ploinky'), { recursive: true });
    assert.equal(resolveWorkspaceIdentity({ env: {}, cwd: () => unrelated }).workspaceRoot, unrelated);
    assert.equal(resolveWorkspaceRoot({ cwd: unrelated, env: {} }), unrelated);
});

test('an explicit PLOINKY_WORKSPACE_ROOT inside a registered checkout is refused', (t) => {
    const { root, ws, robo, sub } = plantedFixture(t);
    const other = path.join(ws, 'other');
    fs.mkdirSync(other);
    for (const explicit of [robo, sub]) {
        assertRefusedIdentity({ env: { PLOINKY_WORKSPACE_ROOT: explicit }, cwd: () => root }, ws, robo);
        assertRefusedSource({ cwd: root, env: { PLOINKY_WORKSPACE_ROOT: explicit } });
        assertConfigRefused(runConfig({ cwd: root, env: { PLOINKY_WORKSPACE_ROOT: explicit } }), ws, robo);
    }
    // An explicit root with no marker of its own, outside every checkout, and
    // the outer workspace itself keep today's behaviour.
    for (const explicit of [other, ws]) {
        assert.equal(resolveWorkspaceIdentity({ env: { PLOINKY_WORKSPACE_ROOT: explicit }, cwd: () => root }).workspaceRoot, explicit);
        assert.equal(resolveWorkspaceRoot({ cwd: root, env: { PLOINKY_WORKSPACE_ROOT: explicit } }), explicit);
        assert.equal(runConfig({ cwd: root, env: { PLOINKY_WORKSPACE_ROOT: explicit } }).stdout, explicit);
    }
    // A missing explicit root still falls through to discovery.
    assert.equal(resolveWorkspaceIdentity({
        env: { PLOINKY_WORKSPACE_ROOT: path.join(root, 'missing') },
        cwd: () => ws,
    }).workspaceRoot, ws);
});

test('the master key and git credential roots refuse the same planted workspace', async (t) => {
    const { ws, sub } = plantedFixture(t);
    const savedRoot = process.env.PLOINKY_WORKSPACE_ROOT;
    delete process.env.PLOINKY_WORKSPACE_ROOT;
    t.after(() => {
        if (savedRoot !== undefined) process.env.PLOINKY_WORKSPACE_ROOT = savedRoot;
    });
    const { resolveMasterKeySeed } = await import('../../cli/utils/security/masterKey.js?outer-guard');
    assert.throws(
        () => resolveMasterKeySeed({ purpose: 'outer-guard-test', startDir: sub }),
        (error) => error.code === CONFLICT_CODE && error.message.includes(ws),
    );
    const gitCredentialsUrl = pathToFileURL(path.join(repositoryRoot, 'cli/utils/git/gitCredentials.js')).href;
    const script = [
        `import { resolveGitCredentialsDir } from ${JSON.stringify(gitCredentialsUrl)};`,
        'try { process.stdout.write(resolveGitCredentialsDir(undefined, { override: \'\' })); }',
        'catch (error) { process.stdout.write(`${error.code}`); }',
    ].join('\n');
    const childEnv = { ...process.env };
    delete childEnv.PLOINKY_WORKSPACE_ROOT;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: sub,
        env: childEnv,
        encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, CONFLICT_CODE);
});

// The guard runs in a child with a timeout, so a registry that blocks a read
// fails the test instead of hanging the run.
function guardInChild(cwd) {
    const identityUrl = pathToFileURL(path.join(repositoryRoot, 'ploinky-box/identity.mjs')).href;
    const script = [
        `import { resolveWorkspaceIdentity } from ${JSON.stringify(identityUrl)};`,
        'try { process.stdout.write(JSON.stringify({ root: resolveWorkspaceIdentity({ env: {}, cwd: () => process.cwd() }).workspaceRoot })); }',
        'catch (error) { process.stdout.write(JSON.stringify({ code: error.code, message: error.message,',
        '  outer: error.cause?.outerWorkspace, checkout: error.cause?.checkout })); }',
    ].join('\n');
    const childEnv = { ...process.env };
    delete childEnv.PLOINKY_WORKSPACE_ROOT;
    const started = Date.now();
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd,
        env: childEnv,
        encoding: 'utf8',
        timeout: 10000,
    });
    assert.equal(result.error, undefined, `the guard did not return promptly: ${result.error?.message}`);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Date.now() - started < 8000);
    return JSON.parse(result.stdout);
}

function plantInnerRegistry(robo, content) {
    fs.mkdirSync(path.join(robo, '.ploinky', 'data'), { recursive: true });
    fs.mkdirSync(path.join(robo, 'sub', '.ploinky'), { recursive: true });
    const file = path.join(robo, '.ploinky', 'data', 'editable-repos.json');
    if (content === undefined) {
        assert.equal(spawnSync('mkfifo', [file]).status, 0);
    } else {
        fs.writeFileSync(file, content);
    }
}

test('a registry the robot plants inside the checkout is never read before the trusted outer one', (t) => {
    const cases = [
        ['malformed JSON', '{bad'],
        ['a valid registry naming a decoy checkout', JSON.stringify({ version: 1, entries: [{ path: 'sub' }] })],
        ['a FIFO in place of the registry', undefined],
    ];
    for (const [label, content] of cases) {
        const { ws, robo, sub } = plantedFixture(t);
        plantInnerRegistry(robo, content);
        const outcome = guardInChild(sub);
        assert.equal(outcome.code, CONFLICT_CODE, label);
        assert.equal(outcome.outer, ws, label);
        assert.equal(outcome.checkout, robo, label);
        assert.ok(outcome.message.includes(ws) && outcome.message.includes(robo), label);
        assert.ok(!outcome.message.includes('cannot be validated'), label);
    }
});

test('a symlink, FIFO or directory in place of the outer registry is unreadable, not absent', (t) => {
    for (const make of [
        (file, ws) => { fs.rmSync(file); fs.symlinkSync(path.join(ws, 'real.json'), file); },
        (file) => { fs.rmSync(file); assert.equal(spawnSync('mkfifo', [file]).status, 0); },
    ]) {
        const { ws, sub } = plantedFixture(t);
        fs.writeFileSync(path.join(ws, 'real.json'), JSON.stringify({ version: 1, entries: [registryEntry('robo', 'robo')] }));
        make(path.join(ws, '.ploinky', 'data', 'editable-repos.json'), ws);
        const outcome = guardInChild(sub);
        assert.equal(outcome.code, CONFLICT_CODE);
        assert.equal(outcome.outer, ws);
        assert.ok(outcome.message.includes('cannot be validated'), outcome.message);
    }
});
