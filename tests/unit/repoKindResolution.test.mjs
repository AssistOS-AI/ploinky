import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const previousRoot = process.env.PLOINKY_WORKSPACE_ROOT;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-kind-')));
process.env.PLOINKY_WORKSPACE_ROOT = root;
const { classifyRepoKind, getSkillRepositoryRecommendations, listRepositorySources, resolveInstalledRepoTarget, resolveRepoKind } = await import('../../cli/utils/repos.js');
const { resolveAgentRepositoryPath } = await import('../../cli/utils/agentRepositorySource.mjs');
const { setAgentRepositoryRegistered } = await import('../../cli/utils/agentRepositoryRegistration.mjs');

const recordKind = (name, kind) => fs.writeFileSync(path.join(root, '.ploinky/repo_sources.json'),
    JSON.stringify({ [name]: { url: `https://example.com/${name}.git`, kind } }));
const checkout = name => {
    const repo = path.join(root, '.ploinky/repos', name);
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'agent'));
    fs.writeFileSync(path.join(repo, 'agent/manifest.json'), '{}');
    return repo;
};
const addSkill = repo => {
    fs.mkdirSync(path.join(repo, 'skills/example'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'skills/example/SKILL.md'), '---\nname: example\ndescription: Example\n---\n');
};
const recommended = name => getSkillRepositoryRecommendations().find(repo => repo.name === name);

test.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.PLOINKY_WORKSPACE_ROOT;
    else process.env.PLOINKY_WORKSPACE_ROOT = previousRoot;
});

test('an installed repository that gains a root skills folder is recommended despite its recorded agents kind', () => {
    const repo = checkout('GainsSkills');
    recordKind('GainsSkills', 'agents');
    assert.equal(recommended('GainsSkills'), undefined);
    addSkill(repo);
    assert.equal(resolveRepoKind('GainsSkills'), 'mixed');
    assert.deepEqual(recommended('GainsSkills').skillSource, { source: repo, origin: 'installed' });
});

test('an installed repository that loses its skills folder is no longer recommended despite its recorded kind', () => {
    checkout('LosesSkills');
    recordKind('LosesSkills', 'mixed');
    assert.equal(resolveRepoKind('LosesSkills'), 'agents');
    assert.equal(recommended('LosesSkills'), undefined);
});

test('a recorded kind applies while the repository has no checkout, and presets stay authoritative', () => {
    recordKind('RemoteOnly', 'skills');
    assert.equal(resolveRepoKind('RemoteOnly'), 'skills');
    assert.equal(recommended('RemoteOnly').skillSource.origin, 'remote');
    assert.equal(resolveRepoKind('DocumentationSkills'), 'skills');
});

test('unregistered no-git workspace repositories classify without throwing in catalog listing while activation path still refuses', () => {
    const agentsOnly = path.join(root, 'NoGitAgentsOnly');
    fs.mkdirSync(path.join(agentsOnly, 'worker'), { recursive: true });
    fs.writeFileSync(path.join(agentsOnly, 'worker/manifest.json'), '{}');

    const mixedNoKind = path.join(root, 'NoGitMixed');
    fs.mkdirSync(path.join(mixedNoKind, 'app'), { recursive: true });
    fs.writeFileSync(path.join(mixedNoKind, 'app/manifest.json'), '{}');
    addSkill(mixedNoKind);

    fs.writeFileSync(path.join(root, '.ploinky/repo_sources.json'), JSON.stringify({
        NoGitAgentsOnly: { url: 'https://example.com/agents-only.git', kind: 'skills' },
        NoGitMixed: { url: 'https://example.com/mixed.git' },
        NoGitDeleted: { url: 'https://example.com/deleted.git', kind: 'agents' },
    }));
    setAgentRepositoryRegistered('NoGitAgentsOnly', false);
    setAgentRepositoryRegistered('NoGitMixed', false);
    setAgentRepositoryRegistered('NoGitDeleted', false);

    assert.equal(classifyRepoKind('NoGitAgentsOnly'), 'agents');
    assert.equal(resolveRepoKind('NoGitAgentsOnly'), 'agents');
    assert.equal(recommended('NoGitAgentsOnly'), undefined);
    assert.equal(resolveRepoKind('NoGitMixed'), 'mixed');
    assert.equal(classifyRepoKind('NoGitDeleted'), 'agents');

    const listed = new Map(listRepositorySources().map(entry => [entry.name, entry]));
    assert.equal(listed.get('NoGitAgentsOnly')?.kind, 'agents');
    assert.equal(listed.get('NoGitMixed')?.kind, 'mixed');
    assert.equal(listed.get('NoGitDeleted')?.kind, 'agents');

    assert.throws(() => resolveAgentRepositoryPath('NoGitAgentsOnly'), /unregistered/);
    assert.throws(() => resolveAgentRepositoryPath('NoGitMixed'), /unregistered/);
    assert.throws(() => resolveInstalledRepoTarget('NoGitAgentsOnly'), /not installed/);
});

test('classification of retained copies stays inside the workspace and follows the selected source mode', t => {
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-repo-kind-'));
    t.after(() => fs.rmSync(external, { recursive: true, force: true }));
    addSkill(external);
    fs.mkdirSync(path.join(external, 'worker'));
    fs.writeFileSync(path.join(external, 'worker/manifest.json'), '{}');
    fs.symlinkSync(external, path.join(root, 'ExternalLink'));
    recordKind('ExternalLink', 'skills');
    setAgentRepositoryRegistered('ExternalLink', false);
    assert.equal(classifyRepoKind('ExternalLink'), 'skills');
    const listed = listRepositorySources().find(entry => entry.name === 'ExternalLink');
    assert.deepEqual([listed.origin, listed.skills], ['remote', []]);
    const copy = path.join(root, 'ModeSource');
    fs.mkdirSync(path.join(copy, 'app'), { recursive: true });
    fs.writeFileSync(path.join(copy, 'app/manifest.json'), '{}');
    fs.symlinkSync(path.join(external, 'skills'), path.join(copy, 'skills'));
    recordKind('ModeSource', 'skills');
    setAgentRepositoryRegistered('ModeSource', false);
    assert.equal(resolveRepoKind('ModeSource'), 'agents');
    const previous = process.env.PLOINKY_REPOS_SOURCE;
    try {
        process.env.PLOINKY_REPOS_SOURCE = 'prod';
        assert.equal(resolveRepoKind('ModeSource'), 'skills');
        fs.symlinkSync(copy, path.join(root, '.ploinky/repos/ModeSource'));
        assert.equal(resolveRepoKind('ModeSource'), 'skills');
        assert.equal(listRepositorySources().find(entry => entry.name === 'ModeSource').origin, 'remote');
    } finally {
        if (previous === undefined) delete process.env.PLOINKY_REPOS_SOURCE;
        else process.env.PLOINKY_REPOS_SOURCE = previous;
    }
});

test('a retained workspace checkout still identifies its recorded alias by origin', () => {
    const name = 'RetainedAlias';
    const checkout = path.join(root, 'retained-local');
    fs.mkdirSync(path.join(checkout, 'worker'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'worker/manifest.json'), '{}');
    execFileSync('git', ['init', '--quiet', checkout]);
    execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://example.com/RetainedAlias.git']);
    recordKind(name, 'skills');
    setAgentRepositoryRegistered(name, false);
    assert.equal(resolveRepoKind(name), 'agents');
    const row = listRepositorySources().find(entry => entry.name === name);
    assert.deepEqual([row.kind, row.origin, row.source], ['agents', 'workspace', checkout]);
    assert.throws(() => resolveAgentRepositoryPath(name), /unregistered/);
});
