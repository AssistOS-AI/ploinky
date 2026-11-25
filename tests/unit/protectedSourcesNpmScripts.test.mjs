import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createCacheStore } from '../../cli/utils/dependencies/store/objectStore.mjs';
import { defaultProbeHostToolchain } from '../../cli/utils/dependencies/store/installContract.mjs';
import { prepareRuntimeDependencies } from '../../cli/utils/dependencies/store/runtimeDependencies.mjs';
import { detectHostRuntimeKey } from '../../cli/utils/dependencies/dependencyRuntimeKey.js';
import { fakeInstaller, fakeLease, makeAgentLib, tempRoot } from './dependencyStoreFixtures.mjs';

// M0c, host-family dependency installs. The bwrap and seatbelt families run
// `npm install` on the host with the agent's package.json (scripts included).
// When the agent's source resolves into a robotEditable checkout, the install
// still happens but npm runs with ignore-scripts, so neither the agent's own
// lifecycle scripts nor those of its dependencies run, and one warning names
// the agent. A non-editable source, and every container install, are unchanged.
// These tests use the real host npm and a local tarball dependency (no network).

const probe = defaultProbeHostToolchain({ env: process.env });
const FAMILY = 'bwrap';
const available = Boolean(probe?.npm?.realpath);

function markerScript(file, text) {
    return `node -e "require('fs').appendFileSync(${JSON.stringify(file).replace(/"/g, "'")}, '${text}\\n')"`;
}

// An agent repository `<root>/repo/agent/code` whose package.json has an own
// preinstall script and a tarball dependency with a postinstall script.
function world(t, { editable }) {
    const root = tempRoot(t, 'depstore-npm-scripts-');
    const markers = path.join(root, 'markers');
    fs.mkdirSync(markers);
    const stage = path.join(root, 'stage', 'package');
    fs.mkdirSync(stage, { recursive: true });
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
        name: 'marker-dep', version: '1.0.0', scripts: { postinstall: markerScript(path.join(markers, 'dependency'), 'dep') } }));
    const tarball = path.join(root, 'marker-dep-1.0.0.tgz');
    assert.equal(spawnSync('tar', ['-czf', tarball, '-C', path.join(root, 'stage'), 'package']).status, 0);
    const agentCodePath = path.join(root, 'repo', 'agent', 'code');
    fs.mkdirSync(agentCodePath, { recursive: true });
    fs.writeFileSync(path.join(agentCodePath, 'package.json'), JSON.stringify({
        name: 'agent', scripts: { preinstall: markerScript(path.join(markers, 'agent'), 'agent') },
        dependencies: { 'marker-dep': `file:${tarball}` } }));
    fs.mkdirSync(path.join(root, 'repo', '.git'));
    fs.mkdirSync(path.join(root, '.ploinky', 'data'), { recursive: true });
    if (editable) {
        fs.writeFileSync(path.join(root, '.ploinky/data/editable-repos.json'), JSON.stringify({ version: 1, entries: [{
            name: 'repo', path: 'repo', origin: 'https://github.com/example/repo.git', branch: 'main',
            management: 'controller', robotEditable: true, state: 'active' }] }));
    }
    const { lease, assertLease } = fakeLease();
    const store = createCacheStore({ depsDir: path.join(root, '.ploinky', 'deps'), workspaceRoot: root, assertLease, checkDiskSpace: () => ({ ok: true }) });
    const deps = {
        store, workspaceRoot: root, memo: null,
        npmConfigSources: () => ({ env: {}, files: [] }),
        readGlobalPackage: () => ({ name: 'ploinky-global-deps', version: '1.0.0', dependencies: {} }),
        agentLibSelection: () => makeAgentLib(root),
        sdkBundle: () => null,
        resolveLease: () => ({ lease, release() {} }),
    };
    const input = { family: FAMILY, runtimeKey: detectHostRuntimeKey(FAMILY), agentCodePath, registration: 'ploinky_repo_agent' };
    return { root, markers, deps, input, agentCodePath };
}

function prepare(w, t) {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    try {
        const result = prepareRuntimeDependencies(w.input, { consumer: { kind: `${FAMILY}-service`, key: `${FAMILY}:x:inst:gen-1`, containerName: 'ploinky_repo_agent', phase: 'creating' } }, w.deps);
        return { result, warnings };
    } finally { console.warn = original; }
}

test('control: a non-editable host-family source runs its own and its dependencies\' npm scripts, with no warning', { skip: !available && 'no host npm' }, t => {
    const w = world(t, { editable: false });
    const { result, warnings } = prepare(w, t);
    assert.equal(result.status, 'built');
    assert.equal(fs.readFileSync(path.join(w.markers, 'agent'), 'utf8'), 'agent\n');
    assert.equal(fs.readFileSync(path.join(w.markers, 'dependency'), 'utf8'), 'dep\n');
    assert.deepEqual(warnings.filter(line => /\[deps\]/.test(line)), []);
});

test('an editable host-family source is installed with ignore-scripts: no marker, the install still completes, one warning names the agent', { skip: !available && 'no host npm' }, t => {
    const w = world(t, { editable: true });
    const { result, warnings } = prepare(w, t);
    assert.equal(result.status, 'built', 'the install is not refused');
    assert.equal(fs.existsSync(path.join(w.markers, 'agent')), false, 'the agent\'s own preinstall must not run');
    assert.equal(fs.existsSync(path.join(w.markers, 'dependency')), false, 'its dependency\'s postinstall must not run');
    assert.equal(fs.existsSync(path.join(result.nodeModulesPath, 'marker-dep', 'package.json')), true, 'the dependency is still installed');
    const named = warnings.filter(line => line.includes('ploinky_repo_agent') && /robot-editable/.test(line));
    assert.equal(named.length, 1, warnings.join('\n'));
});

test('a container-family plan for an editable source keeps the container npm policy', t => {
    // Container installs are unchanged: the plan's policy comes from the image and has no ignoreScripts switch.
    const w = world(t, { editable: true });
    const seen = [];
    const deps = { ...w.deps, probeHostToolchain: () => probe, inspectImage: () => `sha256:${'a'.repeat(64)}`,
        createInstaller: ({ npmPolicy }) => { seen.push(npmPolicy); return fakeInstaller(); } };
    prepareRuntimeDependencies({ family: 'container', runtimeKey: 'container-linux-x64-glibc-node20', engine: 'podman', image: 'node:20',
        agentCodePath: w.agentCodePath, registration: 'ploinky_repo_agent' }, { consumer: { kind: 'container-service', key: 'container:x:inst:gen-1', containerName: 'ploinky_repo_agent', phase: 'creating' } }, deps);
    assert.equal(seen.length >= 1, true);
    assert.equal(seen.every(policy => policy.source === 'image' && policy.ignoreScripts === undefined), true);
});
