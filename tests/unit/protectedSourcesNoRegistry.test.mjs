import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// M0c with no registry (today's QA and bizanso.com): hooks run, provider
// commands run and the SSO module loads exactly as before, and no Git process
// is started by the M0c checks (the M0a spawn-trace pattern of
// controllerGitSpawnTrace.test.mjs). A preload wraps spawn, spawnSync, exec,
// execSync, execFile and execFileSync and records every Git invocation. A
// control step in each scenario runs `git --version` itself, so an empty trace
// can only mean the checks started nothing.

const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const url = file => pathToFileURL(path.join(sourceRoot, file)).href;

const PRELOAD = `
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const traceFile = process.env.TRACE_FILE;
const isGit = (first, shell) => {
    if (shell) return String(first).split(/\\s+/u).some(part => path.basename(part) === 'git');
    return path.basename(String(first)) === 'git';
};
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
    const original = childProcess[name];
    childProcess[name] = function traced(first, ...rest) {
        const shell = name === 'exec' || name === 'execSync';
        if (isGit(first, shell)) {
            fs.appendFileSync(traceFile, JSON.stringify({ fn: name, command: String(first), args: Array.isArray(rest[0]) ? rest[0].map(String) : [] }) + '\\n');
        }
        return original.call(this, first, ...rest);
    };
}
syncBuiltinESMExports();
`;

const SCENARIO = `
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const root = process.env.PLOINKY_WORKSPACE_ROOT;
const out = {};
const marker = name => path.join(process.env.MARKERS, name);
const lifecycle = await import(process.env.SOURCE + 'cli/utils/runtime/lifecycleHooks.js');
const providers = await import(process.env.SOURCE + 'cli/sandbox/startupConfigProviders.js');
const { createGenericAuthBridge } = await import(process.env.SOURCE + 'cli/server/auth/genericAuthBridge.js');

const repoDir = path.join(root, '.ploinky/repos/plain');
const pre = lifecycle.runPreContainerLifecycle('agent', 'plain', path.join(repoDir, 'agent'), 'default');
out.preinstall = { success: pre.success, errors: pre.errors, ran: fs.existsSync(marker('pre')) };

const calls = [];
const result = await providers.applyStartupConfigProviders({
    providers: [{ repoName: 'plain', shortAgentName: 'cfg', agentPath: path.join(repoDir, 'agent'), profileName: 'default',
        manifest: { providesConfig: { command: 'provider', outputs: [] } }, profileConfig: null }],
    workspaceRoot: root, runProviderCommand: ({ command }) => { calls.push(command); return { version: 1, values: [] }; },
});
out.providers = { calls, count: result.providers.length };

const login = await createGenericAuthBridge().beginLogin({ baseUrl: 'http://127.0.0.1:8080' });
out.sso = { redirect: Boolean(login.redirectUrl), loaded: fs.existsSync(marker('sso')) };

// Control: the trace records a Git process that is really started.
execFileSync('git', ['--version'], { stdio: 'ignore' });
fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify(out));
`;

const VERIFY = `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const { runEditableRepoCommand, collectProtectedFacts } = await import(process.env.SOURCE + 'cli/commands/editableRepoCommands.js');
const lines = [];
const code = await runEditableRepoCommand(['verify-protected', '--json'], { write: text => lines.push(text), collect: collectProtectedFacts });
execFileSync('git', ['--version'], { stdio: 'ignore' });
fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify({ code, rows: JSON.parse(lines.join('')).principals }));
`;

function fixture(t, { sources = true } = {}) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-no-registry-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const root = path.join(base, 'ws');
    const markers = path.join(base, 'markers');
    fs.mkdirSync(path.join(root, '.ploinky/data'), { recursive: true });
    fs.mkdirSync(markers);
    fs.mkdirSync(path.join(base, 'home'));
    fs.mkdirSync(path.join(base, 'tmp'));
    fs.writeFileSync(path.join(base, 'preload.mjs'), PRELOAD);
    const agent = path.join(root, '.ploinky/repos/plain/agent');
    fs.mkdirSync(path.join(agent, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(agent, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(agent, 'scripts/pre.sh'), `#!/bin/sh\necho ran > "${path.join(markers, 'pre')}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(agent, 'manifest.json'), JSON.stringify({ ssoProvider: true,
        'link-install': ['https://github.com/example/Library.git'], profiles: { default: { preinstall: 'scripts/pre.sh' } } }));
    fs.writeFileSync(path.join(agent, 'runtime/index.mjs'), `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(path.join(markers, 'sso'))}, 'loaded\\n');
export function resolveProviderConfig() { return { issuerBaseUrl: 'https://fake.test', clientId: 'c' }; }
export function createProvider() {
    return { async sso_begin_login() { return { authorizationUrl: 'https://fake.test/auth', providerState: 'S', expiresAt: Date.now() + 60000 }; } };
}
`);
    // `plain` has a recorded source URL and no root checkout of that name, so agent resolution
    // reads the origin of every root checkout that holds agents: Git is spawned for them, and a
    // guard that resolved the agent before consulting the registry would add a second pass.
    for (const name of sources ? ['rootone', 'roottwo'] : []) {
        fs.mkdirSync(path.join(root, name, '.git'), { recursive: true });
        fs.writeFileSync(path.join(root, name, '.git/config'), `[remote "origin"]\n\turl = https://github.com/example/${name}.git\n`);
        fs.mkdirSync(path.join(root, name, 'agent'));
        fs.writeFileSync(path.join(root, name, 'agent/manifest.json'), '{}');
    }
    if (sources) {
        fs.writeFileSync(path.join(root, '.ploinky/repo_sources.json'), JSON.stringify({
            plain: { url: 'https://github.com/example/plain.git' } }));
    }
    fs.writeFileSync(path.join(root, '.ploinky/agents.json'), JSON.stringify({ _config: {
        static: { agent: 'plain/agent', port: 8080 }, sso: { enabled: true, providerAgent: 'plain/agent' } } }));
    return { base, root, markers };
}

function run(f, body) {
    const traceFile = path.join(f.base, 'trace.jsonl');
    const resultFile = path.join(f.base, 'result.json');
    fs.writeFileSync(traceFile, '');
    const result = spawnSync(process.execPath, ['--import', path.join(f.base, 'preload.mjs'),
        ...(!process.env.PLOINKY_AGENTLIB_DIR ? ['--import', path.join(sourceRoot, 'tests/helpers/agentlibTestContract.mjs')] : []),
        '--input-type=module', '-e', body], { cwd: f.root, encoding: 'utf8', env: {
        ...process.env, HOME: path.join(f.base, 'home'), TMPDIR: path.join(f.base, 'tmp'), PLOINKY_WORKSPACE_ROOT: f.root,
        PLOINKY_MASTER_KEY: '5'.repeat(64), GIT_TERMINAL_PROMPT: '0', TRACE_FILE: traceFile, RESULT_FILE: resultFile,
        MARKERS: f.markers, SOURCE: url('') } });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const trace = fs.readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { trace, value: JSON.parse(fs.readFileSync(resultFile, 'utf8')) };
}

// Git invocations by directory and arguments, so an extra resolution pass shows up as a count.
const tally = trace => trace.reduce((counts, entry) => {
    const key = entry.args[0] === '-C' ? `${path.basename(entry.args[1])} ${entry.args.slice(2).join(' ')}` : entry.args.join(' ');
    return { ...counts, [key]: (counts[key] || 0) + 1 };
}, {});

// With a recorded source URL, existing agent resolution reads the origin of each root checkout
// that holds agents (`git config`): 5 reads per checkout in this scenario on ef0b903d. The M0c
// guards must add none, which a guard that resolved the agent before the registry would.
const READS = 'remote.origin.url';

test('no registry: hooks, provider commands and the SSO module behave as before with the same Git reads', t => {
    const f = fixture(t);
    assert.equal(fs.existsSync(path.join(f.root, '.ploinky/data/editable-repos.json')), false);
    const { trace, value } = run(f, SCENARIO);
    assert.deepEqual(value.preinstall, { success: true, errors: [], ran: true });
    assert.deepEqual(value.providers, { calls: ['provider'], count: 1 });
    assert.deepEqual(value.sso, { redirect: true, loaded: true });
    assert.deepEqual(tally(trace), {
        [`rootone config --get ${READS}`]: 5, [`roottwo config --get ${READS}`]: 5, '--version': 1 },
    'the same 10 origin reads as before M0c, plus the control Git process');
});

test('no registry: verify-protected lists every principal clear and starts no Git process', t => {
    const f = fixture(t, { sources: false });
    const { trace, value } = run(f, VERIFY);
    assert.equal(value.code, 0);
    assert.deepEqual(value.rows.filter(row => row.editableOverlap || row.robotEditable || row.management !== null), []);
    assert.deepEqual(value.rows.map(row => row.kind), ['static-agent', 'sso-provider', 'link-install', 'managed-repo', 'agentlib', 'ploinky']);
    assert.deepEqual(tally(trace), { '--version': 1 }, 'only the control Git process was started');
});
