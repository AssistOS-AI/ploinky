import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// AC0a-6 (routing half): `update repo <registered>` and every other generic
// update route end in one named controller-path outcome before any Git
// process. A `git` shim first on PATH logs every invocation (its arguments and
// working directory) and fails, so a Git process anywhere in the run shows in
// the log whatever module spawned it. The controller fast-forward itself is a
// later slice; until then the outcome is an explicit `skipped` record.

const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const url = file => pathToFileURL(path.join(sourceRoot, file)).href;
const CODE = 'editable-checkout-controller-path';

function fixture(t) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-repo-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const root = path.join(base, 'ws');
    const shim = path.join(base, 'bin');
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    fs.mkdirSync(shim);
    fs.mkdirSync(path.join(base, 'home'));
    fs.writeFileSync(path.join(shim, 'git'), '#!/bin/sh\nprintf "%s|%s\\n" "$(pwd)" "$*" >> "$GIT_SHIM_LOG"\nexit 1\n', { mode: 0o755 });
    // robo and Library are checkouts; legacy is a registered legacy copy with no `.git`.
    for (const name of ['robo', 'Library', 'plain']) {
        fs.mkdirSync(path.join(root, name, '.git'), { recursive: true });
        fs.mkdirSync(path.join(root, name, 'agent'));
        fs.writeFileSync(path.join(root, name, 'agent/manifest.json'), '{}');
    }
    fs.mkdirSync(path.join(root, 'legacy/agent'), { recursive: true });
    fs.writeFileSync(path.join(root, 'legacy/agent/manifest.json'), '{}');
    const entry = (name, robotEditable, state = 'active') => ({ name, path: name, origin: `https://github.com/example/${name}.git`,
        branch: 'main', management: 'controller', robotEditable, state });
    fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [
        entry('robo', true), entry('Library', false), entry('legacy', true, 'legacy-copy')] }));
    return { base, root, shim, log: path.join(base, 'git.log') };
}

function run(f, body) {
    fs.writeFileSync(f.log, '');
    const resultFile = path.join(f.base, 'result.json');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const result = spawnSync(process.execPath, [...(!process.env.PLOINKY_AGENTLIB_DIR
        ? ['--import', path.join(sourceRoot, 'tests/helpers/agentlibTestContract.mjs')] : []),
    '--input-type=module', '-e', `
        import fs from 'node:fs';
        const source = file => import(${JSON.stringify(url(''))} + file);
        const finish = value => fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify(value));
        ${body}`], { cwd: f.root, encoding: 'utf8', env: { ...env, HOME: path.join(f.base, 'home'),
        PATH: `${f.shim}${path.delimiter}${process.env.PATH}`, GIT_SHIM_LOG: f.log, RESULT_FILE: resultFile,
        PLOINKY_WORKSPACE_ROOT: f.root, GIT_CEILING_DIRECTORIES: f.base, GIT_TERMINAL_PROMPT: '0' } });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    return { value: JSON.parse(fs.readFileSync(resultFile, 'utf8')), git: fs.readFileSync(f.log, 'utf8').split('\n').filter(Boolean) };
}

test('update repo <registered> returns the named controller-path skip with no Git process', t => {
    const f = fixture(t);
    const { value, git } = run(f, `
        const { updateRepoResult } = await source('cli/commands/repoAgentCommands.js');
        const results = {};
        for (const name of ['robo', 'Library', 'legacy']) results[name] = await updateRepoResult(name);
        finish(results);
    `);
    assert.deepEqual(git, []);
    for (const [name, result] of Object.entries(value)) {
        assert.equal(result.record.outcome, 'skipped', name);
        assert.equal(result.record.code, CODE, name);
        assert.equal(result.record.attempted, false, name);
        assert.equal(result.record.id, name);
        assert.equal(result.record.details.management, 'controller', name);
        assert.equal(result.record.details.checkout.path, path.join(f.root, name === 'legacy' ? 'legacy' : name), name);
        // The skip is reported, never a success: no repository counted as updated.
        assert.equal(result.status, 'complete-with-skips', name);
        assert.deepEqual([result.totals.changed, result.totals.unchanged, result.totals.skipped], [0, 0, 1], name);
    }
});

test('the generic update entries route a registered path to the same skip before any Git process', t => {
    const f = fixture(t);
    const { value, git } = run(f, `
        const repos = await source('cli/utils/repos.js');
        const verified = await source('cli/utils/git/verifiedUpdate.js');
        const root = process.env.PLOINKY_WORKSPACE_ROOT;
        const trap = () => { throw new Error('unexpected git or lock'); };
        const results = {
            registered: repos.updateRegisteredRepository('robo', { checkoutOptions: { exec: trap, acquireLock: trap } }),
            registeredLegacyCopy: repos.updateRegisteredRepository('legacy', { checkoutOptions: { exec: trap, acquireLock: trap } }),
            workspace: repos.updateWorkspaceRepository(root + '/robo', { id: 'robo-workspace', aliases: ['alias'], checkoutOptions: { exec: trap, acquireLock: trap } }),
            routed: repos.updateControllerRepository(root + '/Library', { aliases: ['x'] }),
            skills: null,
            verified: verified.updateCheckoutFastForward({ repoPath: root + '/robo', phase: 'workspace-repository', exec: trap, acquireLock: trap }),
        };
        try { repos.updateControllerRepository(root + '/plain'); results.unregisteredRouted = 'returned'; }
        catch (error) { results.unregisteredRouted = error.message; }
        try { repos.updateRepo('robo'); results.skills = 'returned'; }
        catch (error) { results.skills = { code: error.record?.code, outcome: error.record?.outcome }; }
        finish(results);
    `);
    assert.deepEqual(git, []);
    for (const key of ['registered', 'registeredLegacyCopy', 'workspace', 'routed', 'verified']) {
        assert.equal(value[key].outcome, 'skipped', key);
        assert.equal(value[key].code, CODE, key);
        assert.equal(value[key].attempted, false, key);
    }
    assert.equal(value.registeredLegacyCopy.phase, 'registered-repository');
    assert.equal(value.workspace.phase, 'workspace-repository');
    assert.equal(value.workspace.id, 'robo-workspace');
    assert.deepEqual(value.workspace.details.aliases, ['alias']);
    // The skills-manifest refresh sees a skip, never a verified update.
    assert.deepEqual(value.skills, { code: CODE, outcome: 'skipped' });
    assert.match(value.unregisteredRouted, /is not a registered editable checkout/u);
});

test('the update command routes update repo <registered> and the unregistered checkout keeps the generic path', t => {
    const f = fixture(t);
    const { value, git } = run(f, `
        const { runUpdateCommand } = await source('cli/commands/updateCommand.js');
        const registered = await runUpdateCommand(['repo', 'robo']);
        const afterRegistered = fs.readFileSync(process.env.GIT_SHIM_LOG, 'utf8');
        const unregistered = await runUpdateCommand(['repo', 'plain']);
        finish({ registered: { status: registered.status, records: registered.records.map(r => [r.phase, r.id, r.outcome, r.code]), exitCode: registered.exitCode },
            afterRegistered, unregistered: unregistered.records.map(r => [r.phase, r.id, r.outcome, r.code]) });
    `);
    assert.equal(value.afterRegistered, '', 'update repo <registered> created a Git process');
    assert.deepEqual(value.registered.records, [['registered-repository', 'robo', 'skipped', CODE]]);
    // AC0a-6: an explicit named skip. `complete-with-skips` exits 0 only because
    // the skip is a named record (decideUpdateStatus); it is never a bare success.
    assert.equal(value.registered.status, 'complete-with-skips');
    assert.equal(value.registered.exitCode, 0);
    // Control: the unregistered checkout still reaches Git (the shim fails it).
    assert.ok(git.length >= 1, 'negative control: the unregistered checkout creates Git processes');
    assert.ok(git.every(line => line.includes(path.join(f.root, 'plain'))), git.join('\n'));
    const plain = value.unregistered.find(([, id]) => id === 'plain');
    assert.ok(plain, 'the unregistered checkout has an update record');
    assert.notEqual(plain[3], CODE);
});

test('update (all repositories) routes every registered checkout to the controller path and leaves the rest generic', t => {
    const f = fixture(t);
    // Discovery also finds a registered checkout that is not an agent repository.
    fs.mkdirSync(path.join(f.root, 'group/nested'), { recursive: true });
    fs.mkdirSync(path.join(f.root, 'group/nested/.git'));
    const entries = JSON.parse(fs.readFileSync(path.join(f.root, '.ploinky/data/editable-repos.json'), 'utf8'));
    entries.entries.push({ name: 'nested', path: 'group/nested', origin: 'https://github.com/example/nested.git',
        branch: 'main', management: 'controller', robotEditable: true, state: 'active' });
    fs.writeFileSync(path.join(f.root, '.ploinky/data/editable-repos.json'), JSON.stringify(entries));
    const { value, git } = run(f, `
        const { updateAllRepos } = await source('cli/commands/repoAgentCommands.js');
        const result = await updateAllRepos(undefined, { hostManagedSelfUpdate: true });
        finish(result.records.filter(r => /repository$/u.test(r.phase)).map(r => [r.phase, r.id, r.outcome, r.code, r.details?.checkout?.path || null]));
    `);
    for (const name of ['robo', 'Library', 'legacy', 'group/nested']) {
        const records = value.filter(([, , , , checkout]) => checkout === path.join(f.root, name));
        assert.equal(records.length, 1, `${name}: exactly one record, found ${JSON.stringify(value)}`);
        assert.deepEqual([records[0][2], records[0][3]], ['skipped', CODE], name);
    }
    assert.equal(git.some(line => ['robo', 'Library', 'legacy', 'group'].some(name => line.includes(path.join(f.root, name)))), false, git.join('\n'));
    // Every Git process of the run stayed inside the fixture, and the unregistered checkout still reaches Git (control).
    assert.ok(git.every(line => line.includes(f.root)), git.join('\n'));
    assert.ok(git.some(line => line.includes(path.join(f.root, 'plain'))), 'the unregistered checkout creates Git processes');
    const plain = value.find(([, id]) => id === 'plain');
    assert.ok(plain, 'the unregistered checkout has an update record');
    assert.notEqual(plain[3], CODE);
});

// M12: a discovered registered checkout takes the controller route
// (`updateControllerRepository`), never the generic workspace route, even
// though both end in the same skip record today. A loader hook substitutes a
// spy for `cli/utils/repos.js` that re-exports the one real module instance.
test('update (all repositories) sends a discovered registered checkout through updateControllerRepository only', t => {
    const f = fixture(t);
    // Agent repositories are registered operations; the generic loop only sees
    // discovered checkouts that are not, such as this registered one.
    fs.mkdirSync(path.join(f.root, 'group/nested/.git'), { recursive: true });
    const registry = JSON.parse(fs.readFileSync(path.join(f.root, '.ploinky/data/editable-repos.json'), 'utf8'));
    registry.entries.push({ name: 'nested', path: 'group/nested', origin: 'https://github.com/example/nested.git',
        branch: 'main', management: 'controller', robotEditable: true, state: 'active' });
    fs.writeFileSync(path.join(f.root, '.ploinky/data/editable-repos.json'), JSON.stringify(registry));
    const realRepos = url('cli/utils/repos.js');
    const spy = path.join(f.base, 'reposSpy.mjs');
    fs.writeFileSync(spy, `
        import fs from 'node:fs';
        import * as real from ${JSON.stringify(`${realRepos}?real`)};
        export * from ${JSON.stringify(`${realRepos}?real`)};
        const log = (route, target) => fs.appendFileSync(process.env.ROUTE_LOG, JSON.stringify([route, String(target)]) + '\\n');
        export function updateControllerRepository(target, options) { log('controller', target); return real.updateControllerRepository(target, options); }
        export function updateWorkspaceRepository(target, options) { log('workspace', target); return real.updateWorkspaceRepository(target, options); }
    `);
    const hooks = path.join(f.base, 'reposSpyHooks.mjs');
    fs.writeFileSync(hooks, `
        export async function resolve(specifier, context, next) {
            const resolved = await next(specifier, context);
            if (resolved.url === ${JSON.stringify(realRepos)} && !String(context.parentURL || '').endsWith('reposSpy.mjs')) {
                return { ...resolved, url: ${JSON.stringify(pathToFileURL(spy).href)} };
            }
            return resolved;
        }
    `);
    const register = path.join(f.base, 'reposSpyRegister.mjs');
    fs.writeFileSync(register, `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(hooks).href)});\n`);
    const routeLog = path.join(f.base, 'routes.log');
    fs.writeFileSync(routeLog, '');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const resultFile = path.join(f.base, 'result.json');
    const result = spawnSync(process.execPath, ['--import', register, ...(!process.env.PLOINKY_AGENTLIB_DIR
        ? ['--import', path.join(sourceRoot, 'tests/helpers/agentlibTestContract.mjs')] : []),
    '--input-type=module', '-e', `
        import fs from 'node:fs';
        const { updateAllRepos } = await import(${JSON.stringify(url('cli/commands/repoAgentCommands.js'))});
        const result = await updateAllRepos(undefined, { hostManagedSelfUpdate: true });
        fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify(result.records.filter(r => /repository$/u.test(r.phase)).map(r => [r.id, r.outcome, r.code])));
    `], { cwd: f.root, encoding: 'utf8', env: { ...env, HOME: path.join(f.base, 'home'), ROUTE_LOG: routeLog, RESULT_FILE: resultFile,
        PATH: `${f.shim}${path.delimiter}${process.env.PATH}`, GIT_SHIM_LOG: f.log, PLOINKY_WORKSPACE_ROOT: f.root,
        GIT_CEILING_DIRECTORIES: f.base, GIT_TERMINAL_PROMPT: '0' } });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const routes = fs.readFileSync(routeLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    const byTarget = new Map(routes.map(([route, target]) => [target, route]));
    for (const [route, target] of routes) assert.equal(byTarget.get(target), route, 'one route per checkout');
    assert.equal(routes.some(([route, target]) => route === 'workspace' && ['robo', 'Library', 'legacy', 'group'].some(name => target.startsWith(path.join(f.root, name)))), false, JSON.stringify(routes));
    // The spy sees the controller route (it intercepts), and the mutation that
    // forces the generic route would log `workspace` for this checkout.
    assert.ok(routes.some(([route, target]) => route === 'controller' && target === path.join(f.root, 'group/nested')), JSON.stringify(routes));
    assert.deepEqual(fs.readFileSync(f.log, 'utf8').split('\n').filter(line => line.includes(path.join(f.root, 'group'))), []);
});
