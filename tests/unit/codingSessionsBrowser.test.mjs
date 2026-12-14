import '../helpers/isolatedWorkspaceRoot.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { browserCodingSessions, validateCodingSessionRequest, codingSessionReadiness } from '../../cli/server/webtty/codingSessions.mjs';
import { CodingSessionMetadata, conversationKey } from '../../cli/server/webtty/codingSessionMetadata.mjs';
import { readStore, storePath } from '../../cli/utils/supervisedSessions.mjs';

function fixture(t) {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-browser-'));
    fs.mkdirSync(path.join(workspaceRoot, '.ploinky'));
    fs.mkdirSync(path.join(workspaceRoot, 'project'));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    const calls = [], sessions = new Map();
    const base = '/base-agent-additional-server/provider/3001';
    const snapshot = { routing: { routes: { provider: { agent: 'provider', repo: 'repo', container: 'container' } } },
        agents: { container: { type: 'agent', agentName: 'provider', repoName: 'repo' } },
        manifests: { provider: { webtty: { homeProfiles: { version: 1, resolve: `${base}/profiles/resolve` },
            codingSessions: { version: 1, api: `${base}/coding-sessions` } } } } };
    const routePlan = { snapshot, lease: { isCurrent: () => true, commit: () => true } };
    const manager = { workspaceRoot, sessions, codingTimers: { launched: async () => {}, snapshot: () => null, store: { read: () => ({}), get: () => null } }, validatedLease: async () => ({}),
        homeProfiles: { callCodingSession: async ({ operation, body }) => {
            calls.push([operation, body]);
            if (operation === 'robots') return { ok: true, robots: [{ id: 'default', name: 'Default' }] };
            if (operation === 'agents') return { ok: true, codingAgents: ['vibe', 'claude'] };
            if (operation === 'index') return { ok: true, sessions: [], refreshing: false, errors: [] };
            if (operation === 'history') return { ok: true, sessions: [], sessionBindingSupported: true };
            if (operation === 'control-create') return { ok: true, id: randomUUID() };
            if (operation === 'launch') return { ok: true, profile: `${body.robot}.default.${body.codingAgent}`, nativeSessionId: body.resume };
            return { ok: true };
        } },
        authorize: async (_req, _route, id) => sessions.get(id),
        listLiveSessions: async () => ({ sessions: [...sessions.values()] }),
        discoverTargets: async options => { calls.push(['discover', options]); return { id: 'discovery', targets: [
            { kind: 'agent', access: 'rw', detail: 'repo/provider', launch: 'l'.repeat(32) },
        ] }; },
        create: async () => { const id = String(sessions.size + 1).padStart(32, 's');
            const session = { id, status: 'detached', cwd: 'project', view: { id: 'v'.repeat(32) } }; sessions.set(id, session); return session; },
        retainDetachedForSupervision: session => { session.backgroundAdmitted = true; },
        createAttachToken: async ({ id }) => { assert.ok(sessions.has(id)); return { attach: (id.endsWith('2') ? 'b' : 'a').repeat(32), expiresAt: Date.now() + 10000 }; },
        closeAuthorized: async (_req, _route, id) => { sessions.delete(id); return true; },
        supervisedPairs: { register: async (_req, _route, record) => { calls.push(['register', record]); return { ok: true }; } },
    };
    const call = (action, fields = {}) => browserCodingSessions(manager, {}, routePlan, { action, dir: 'project', ...fields });
    return { manager, call, calls, sessions, routePlan, workspaceRoot };
}

test('browser coding requests reject paths, extra authority and malformed plans', () => {
    assert.equal(validateCodingSessionRequest({ action: 'robots', dir: '' }), true);
    for (const body of [{ action: 'robots', dir: '../escape' }, { action: 'robots', dir: '/absolute' },
        { action: 'launch', dir: '', robot: 'default', codingAgent: 'vibe', resume: null, systemPrompt: 'injected' },
        { action: 'create-pair', dir: '', supervisor: {}, worker: {} },
        { action: 'open-role', dir: '', id: 'pair', role: 'both' }]) assert.equal(validateCodingSessionRequest(body), false);
});

test('normal coding launch uses writable provider terminal and returns Live Sessions handoff', async t => {
    const f = fixture(t);
    assert.equal((await f.call('robots')).robots[0].id, 'default');
    const result = await f.call('launch', { robot: 'default', codingAgent: 'vibe', resume: 'original' });
    assert.equal(result.attach, 'a'.repeat(32));
    assert.equal(f.calls.find(([operation]) => operation === 'launch')[1].resume, 'original');
    assert.equal([...f.sessions.values()][0].backgroundAdmitted, true);
    assert.equal(f.calls.find(([operation]) => operation === 'discover')[1].directory, 'project');
});

test('provider-supplied Kiro sessions launch and resume without a core backend registration', async t => {
    const f = fixture(t), original = f.manager.homeProfiles.callCodingSession;
    f.manager.homeProfiles.callCodingSession = async request => request.operation === 'agents'
        ? { ok: true, codingAgents: ['kiro'] } : original(request);
    assert.deepEqual((await f.call('agents', { robot: 'default' })).codingAgents, ['kiro']);
    for (const resume of [null, 'kiro-native-1']) {
        const result = await f.call('launch', { robot: 'default', codingAgent: 'kiro', resume });
        assert.ok(result.attach);
        const body = f.calls.filter(([operation]) => operation === 'launch').at(-1)[1];
        assert.equal(body.codingAgent, 'kiro');
        assert.equal(body.resume, resume);
        assert.equal(body.directory, 'project');
        f.sessions.clear();
    }
});

test('concurrent direct conversation links reuse one process and resume the same native ID after stopping', async t => {
    const f = fixture(t);
    f.manager.codingTimers.launched = async (session, launched) => {
        session.nativeSessionId = launched.nativeSessionId;
        session.profileId = 'default.default.vibe.p-observation';
        session.profileProvider = 'provider';
    };
    const selection = { robot: 'default', codingAgent: 'vibe', resume: 'saved-native-id' };
    const results = await Promise.all([f.call('launch', selection), f.call('launch', selection)]);
    assert.equal(results[0].terminalId, results[1].terminalId);
    assert.equal(f.sessions.size, 1);
    assert.equal(f.calls.filter(([operation]) => operation === 'launch').length, 1);
    f.sessions.clear();
    await f.call('launch', selection);
    assert.deepEqual(f.calls.filter(([operation]) => operation === 'launch').map(([, body]) => body.resume),
        ['saved-native-id', 'saved-native-id']);
});

test('browser pair starts both roles, persists CLI-compatible history and opens supervisor first', async t => {
    const f = fixture(t);
    const config = { supervisor: { robotId: 'default', codingAgent: 'vibe' }, worker: { robotId: 'default', codingAgent: 'vibe' } };
    const result = await f.call('create-pair', config);
    const store = readStore(storePath(f.workspaceRoot));
    assert.equal(f.sessions.size, 2);
    const pair = store.sessions[0];
    assert.equal(result.terminalId, pair.supervisor.terminalId);
    assert.equal(result.worker.terminalId, pair.worker.terminalId);
    assert.ok(result.worker.attach);
    assert.notEqual(result.worker.attach, result.attach);
    assert.notEqual(pair.supervisor.sessionBinding, pair.worker.sessionBinding);
    assert.ok([...f.sessions.values()].every(session => session.backgroundAdmitted));
    assert.equal(f.calls.filter(([operation]) => operation === 'register').length, 1);
    const beforeList = f.calls.length;
    const listed = await f.call('pairs');
    assert.deepEqual(f.calls.slice(beforeList).map(([op]) => op), ['robots', 'index']);
    assert.deepEqual(listed.pairs[0].roles.map(role => role.running), [true, true]);
    assert.equal(JSON.stringify(listed).includes('controlId'), false);
    const attached = await f.call('open-role', { id: pair.id, role: 'worker' });
    assert.equal(attached.terminalId, pair.worker.terminalId);
    const second = await f.call('create-pair', config);
    assert.equal(f.sessions.size, 4);
    assert.notEqual(second.terminalId, result.terminalId);
    assert.notEqual(second.worker.terminalId, result.worker.terminalId);
    const pairs = readStore(storePath(f.workspaceRoot)).sessions;
    assert.equal(pairs.length, 2);
    assert.equal(new Set(pairs.map(item => item.id)).size, 2);
    assert.equal(new Set(pairs.map(item => item.supervisor.controlId)).size, 2);
    assert.deepEqual(pairs.find(item => item.id === pair.id), pair);
    assert.ok((await f.call('pairs')).pairs.every(item => item.roles.every(role => role.running)));
});

test('pair registration failure cleans up both processes and writes no history', async t => {
    const f = fixture(t);
    f.manager.supervisedPairs.register = async () => { throw new Error('registration failed'); };
    await assert.rejects(f.call('create-pair', { supervisor: { robotId: 'a', codingAgent: 'vibe' },
        worker: { robotId: 'b', codingAgent: 'vibe' } }), /registration failed/u);
    assert.equal(f.sessions.size, 0);
    assert.equal(readStore(storePath(f.workspaceRoot)).sessions.length, 0);
    assert.ok(f.calls.some(([operation]) => operation === 'control-close'));
});

test('new ordinary sessions configure timers before handoff and stop on configuration failure', async t => {
    for (const enabled of [true, false]) {
        for (const failConfiguration of [false, true]) {
            const f = fixture(t);
            const timer = { enabled, intervalMinutes: 120, prompt: 'Is your work complete?' };
            const body = { robot: 'default', codingAgent: 'vibe', resume: null, timer };
            let configured = false, handedOff = false;
            f.manager.codingTimers.configure = async (session, settings) => {
                assert.equal(f.sessions.get(session.id), session);
                assert.deepEqual(settings, timer);
                if (failConfiguration) throw new Error('Timer could not be saved');
                configured = true;
            };
            f.manager.createAttachToken = async () => {
                assert.equal(configured, true);
                handedOff = true;
                return { attach: 'a'.repeat(32) };
            };
            assert.equal(validateCodingSessionRequest({ action: 'launch', dir: 'project', ...body }), true);
            if (failConfiguration) {
                await assert.rejects(f.call('launch', body), /Timer could not be saved/);
                assert.equal(f.sessions.size, 0);
                assert.equal(handedOff, false);
            } else {
                assert.ok((await f.call('launch', body)).attach);
                assert.equal(f.sessions.size, 1);
            }
            assert.equal(validateCodingSessionRequest({ action: 'launch', dir: 'project', ...body, resume: 'saved' }), false);
            assert.equal(validateCodingSessionRequest({ action: 'launch', dir: 'project', ...body, timer: { ...timer, intervalMinutes: 0 } }), false);
        }
    }
});

test('pair creation applies timer settings before handoff and cleans up if configuration fails', async t => {
    for (const failConfiguration of [false, true]) {
        const f = fixture(t);
        const timer = { enabled: false, intervalMinutes: 120, prompt: 'Is your work complete?' };
        let configured = false;
        f.manager.codingTimers.configure = async (session, settings) => {
            assert.equal(f.sessions.size, 2);
            assert.equal(session.id, [...f.sessions.keys()][1], 'configure the worker timer');
            assert.deepEqual(settings, timer);
            if (failConfiguration) throw new Error('Timer could not be saved');
            configured = true;
        };
        f.manager.supervisedPairs.remove = async () => {};
        const handoff = f.manager.createAttachToken;
        f.manager.createAttachToken = async input => { assert.equal(configured, true); return handoff(input); };
        const body = { supervisor: { robotId: 'default', codingAgent: 'vibe' }, worker: { robotId: 'default', codingAgent: 'vibe' }, timer };
        if (failConfiguration) {
            await assert.rejects(f.call('create-pair', body), /Timer could not be saved/);
            assert.equal(f.sessions.size, 0);
            assert.equal(readStore(storePath(f.workspaceRoot)).sessions.length, 0);
        } else {
            await f.call('create-pair', body);
            assert.equal(configured, true);
            assert.equal(f.sessions.size, 2);
        }
        assert.equal(validateCodingSessionRequest({ action: 'create-pair', dir: 'project', ...body, timer: { ...timer, intervalMinutes: 0 } }), false);
    }
});

test('generation changes and state symlinks cannot launch a pair', async t => {
    const f = fixture(t);
    fs.symlinkSync(path.join(f.workspaceRoot, 'project'), storePath(f.workspaceRoot));
    await assert.rejects(f.call('pairs'), /Invalid coding session store/u);
    f.routePlan.lease.isCurrent = () => false;
    await assert.rejects(f.call('robots'), /Routing changed/u);
    assert.equal(f.sessions.size, 0);
});

test('resuming an already mapped running native conversation reuses the process', async t => {
    const f = fixture(t);
    const id = 's'.repeat(32);
    f.sessions.set(id, { id, status: 'detached', cwd: 'project', profileProvider: 'provider', profileId: 'default.default.vibe.r-original' });
    const result = await f.call('launch', { robot: 'default', codingAgent: 'vibe', resume: 'original' });
    assert.equal(result.terminalId, id);
    assert.equal(f.calls.some(([operation]) => operation === 'launch'), false);
    assert.equal(f.sessions.size, 1);
});

test('folder overview reads the persistent index and live terminals without scanning catalogs', async t => {
    const f = fixture(t);
    const { timerKey } = await import('../../cli/server/webtty/codingTimerStore.mjs');
    f.manager.codingTimers.store.read = () => ({ [timerKey('provider', 'project', 'a', 'vibe', 'old')]: { settings: { enabled: false, intervalMinutes: 45 } } });
    f.manager.homeProfiles.callCodingSession = async ({ operation }) => {
        if (operation === 'robots') return { robots: [{ id: 'a', name: 'Alpha renamed' }] };
        assert.equal(operation, 'index');
        return { sessions: [{ id: 'saved', title: 'My conversation', robotId: 'a', robotName: 'Alpha', codingAgent: 'vibe' },
            { id: 'old', robotId: 'a', robotName: 'Alpha', codingAgent: 'vibe' }] };
    };
    f.sessions.set('live', { id: 'live', cwd: 'project', status: 'detached', profileProvider: 'provider', profileId: 'a.default.vibe.r-saved', timer: { enabled: true, intervalMinutes: 300 } });
    f.sessions.set('other', { id: 'other', cwd: 'elsewhere', status: 'detached', profileProvider: 'provider', profileId: 'b.default.vibe.r-saved' });
    const result = await f.call('overview');
    assert.deepEqual(result.running.map(row => [row.id, row.robotName, row.codingAgent]), [['live', 'Alpha renamed', 'vibe']]);
    assert.deepEqual(result.sessions.map(row => row.id), ['old']);
    assert.equal(result.running[0].title, 'My conversation');
    assert.deepEqual(result.running[0].timer, { enabled: true, intervalMinutes: 300 });
    assert.deepEqual(result.sessions[0].timer, { enabled: false, intervalMinutes: 45 });
    assert.equal(result.refreshing, false);
});

test('slow catalog reads do not hold the launch mutation queue', async t => {
    const f = fixture(t);
    let release;
    const original = f.manager.homeProfiles.callCodingSession;
    f.manager.homeProfiles.callCodingSession = async args => args.operation === 'history'
        ? new Promise(resolve => { release = () => resolve({ sessions: [] }); }) : original(args);
    const history = f.call('sessions', { robot: 'default', codingAgent: 'vibe' });
    await new Promise(resolve => setImmediate(resolve));
    try {
        const launch = await f.call('launch', { robot: 'default', codingAgent: 'claude', resume: null });
        assert.ok(launch.attach);
    } finally { release(); await history; }
});

test('Kill captures native history, stops only the selected process and retains resumable rows', async t => {
    const f = fixture(t), id = 'k'.repeat(32);
    const indexed = [];
    f.sessions.set(id, { id, cwd: 'project', status: 'detached', profileProvider: 'provider', profileId: 'default.default.omp' });
    const operations = [];
    f.manager.homeProfiles.callCodingSession = async ({ operation, body }) => {
        operations.push(operation);
        if (operation === 'sync-history') {
            assert.deepEqual(body, { robot: 'default', codingAgent: 'omp', directory: 'project' });
            if (!indexed.length) indexed.push({ id: 'native-original', title: 'Work', robotId: 'default', codingAgent: 'omp' });
            return { ok: true };
        }
        if (operation === 'robots') return { robots: [{ id: 'a', name: 'Alpha renamed' }] };
        assert.equal(operation, 'index'); return { ok: true, sessions: indexed };
    };
    const close = f.manager.closeAuthorized;
    f.manager.closeAuthorized = async (...args) => { operations.push('kill'); return close(...args); };
    assert.equal((await f.call('kill', { id })).historySaved, true);
    assert.deepEqual(operations, ['sync-history', 'kill', 'sync-history']);
    const result = await f.call('overview');
    assert.equal(result.running.length, 0);
    assert.equal(result.sessions[0].id, 'native-original');
});

test('catalog failure does not prevent Kill and cannot target another folder', async t => {
    const f = fixture(t), id = 'k'.repeat(32);
    f.sessions.set(id, { id, cwd: 'other', status: 'detached', profileProvider: 'provider', profileId: 'default.default.omp' });
    await assert.rejects(f.call('kill', { id }), /no longer running/);
    f.sessions.get(id).cwd = 'project';
    f.manager.homeProfiles.callCodingSession = async () => { throw new Error('catalog unavailable'); };
    assert.equal((await f.call('kill', { id })).historySaved, false);
    assert.equal(f.sessions.has(id), false);
});

test('Kill accepts an exact proven closure after the menu was rendered, including repeated requests', async t => {
    const f = fixture(t), id = 'k'.repeat(32);
    f.sessions.set(id, { id, cwd: 'project', status: 'exited', closure: 'proven',
        profileProvider: 'provider', profileId: 'default.default.kiro.p-observation' });
    f.manager.closeAuthorized = async () => assert.fail('An already stopped process must not be stopped again');
    for (let attempt = 0; attempt < 2; attempt++) {
        assert.deepEqual(await f.call('kill', { id }), { ok: true, historySaved: true, alreadyStopped: true });
    }
    for (const changes of [{ cwd: 'other' }, { profileProvider: 'another-provider' }]) {
        const original = { ...f.sessions.get(id) };
        Object.assign(f.sessions.get(id), changes);
        await assert.rejects(f.call('kill', { id }), /no longer running/);
        f.sessions.set(id, original);
    }
    f.sessions.delete(id);
    await assert.rejects(f.call('kill', { id }), /no longer running/);
});

test('Kill refuses a retained unconfirmed closure even when close returns successfully', async t => {
    const f = fixture(t), id = 'k'.repeat(32);
    f.sessions.set(id, { id, cwd: 'project', status: 'exited', closure: 'unconfirmed',
        profileProvider: 'provider', profileId: 'default.default.kiro.p-observation' });
    f.manager.closeAuthorized = async () => true;
    await assert.rejects(f.call('kill', { id }), { code: 'CODING_SESSIONS_STOP_UNCONFIRMED' });
});


test('readiness waits for provider preparation without listing robots or launching sessions', async t => {
    const f = fixture(t);
    f.manager.availability = () => ({ ok: false });
    assert.equal((await codingSessionReadiness(f.manager, {}, f.routePlan)).ready, false);
    assert.equal(f.calls.length, 0);
    f.manager.availability = () => ({ ok: true });
    let result = { ok: true, robots: [] };
    f.manager.homeProfiles.callCodingSession = async ({ operation, body }) => {
        assert.equal(operation, 'readiness'); assert.deepEqual(body, {}); return result;
    };
    assert.equal((await codingSessionReadiness(f.manager, {}, f.routePlan)).ready, false);
    for (const phase of ['preparing', 'failed']) {
        result = { ok: true, ready: false, phase, message: 'private error' };
        const waiting = await codingSessionReadiness(f.manager, {}, f.routePlan);
        assert.equal(waiting.ready, false);
        assert.match(waiting.message, /provider/);
        assert.doesNotMatch(waiting.message, /private error/);
    }
    result = { ok: true, ready: true, phase: 'ready' };
    assert.equal((await codingSessionReadiness(f.manager, {}, f.routePlan)).ready, true);
    result = { ready: true };
    assert.equal((await codingSessionReadiness(f.manager, {}, f.routePlan)).ready, false);
    f.manager.homeProfiles.callCodingSession = async () => { throw new Error('Starting'); };
    assert.equal((await codingSessionReadiness(f.manager, {}, f.routePlan)).ready, false);
    f.manager.validatedLease = async () => { throw new Error('Unauthorized'); };
    await assert.rejects(codingSessionReadiness(f.manager, {}, f.routePlan), /Unauthorized/);
});

test('an unsaved role starts fresh in the same pair and subsequently resumes its associated conversation', async t => {
    const f = fixture(t);
    await f.call('create-pair', { supervisor: { robotId: 'a', codingAgent: 'vibe' }, worker: { robotId: 'a', codingAgent: 'vibe' } });
    const pair = readStore(storePath(f.workspaceRoot)).sessions[0];
    f.sessions.clear();
    const before = f.calls.filter(([op]) => op === 'launch').length;
    await f.call('open-role', { id: pair.id, role: 'supervisor' });
    const launches = f.calls.filter(([op]) => op === 'launch');
    assert.equal(launches.length, before + 1);
    assert.equal(launches.at(-1)[1].resume, null);
    let stored = readStore(storePath(f.workspaceRoot));
    assert.equal(stored.sessions.length, 1);
    assert.equal(stored.sessions[0].id, pair.id);
    assert.equal(stored.sessions[0].supervisor.sessionBinding, pair.supervisor.sessionBinding);
    assert.deepEqual(stored.sessions[0].worker, pair.worker);
    f.sessions.clear();
    const original = f.manager.homeProfiles.callCodingSession;
    f.manager.homeProfiles.callCodingSession = async input => input.operation === 'history'
        ? { sessions: [{ id: 'saved-supervisor', sessionBinding: pair.supervisor.sessionBinding }] }
        : original(input);
    await f.call('open-role', { id: pair.id, role: 'supervisor' });
    assert.equal(f.calls.filter(([op]) => op === 'launch').at(-1)[1].resume, 'saved-supervisor');
    stored = readStore(storePath(f.workspaceRoot));
    assert.equal(stored.sessions[0].supervisor.nativeSessionId, 'saved-supervisor');
});

test('supervised lists resolve current robot names instead of saved IDs', async t => {
    const f = fixture(t);
    await f.call('create-pair', { supervisor: { robotId: 'default', codingAgent: 'vibe' }, worker: { robotId: 'default', codingAgent: 'vibe' } });
    const result = await f.call('pairs');
    assert.deepEqual(result.pairs[0].roles.map(role => role.robotName), ['Default', 'Default']);
    assert.deepEqual(result.pairs[0].timer, { enabled: true, intervalMinutes: 30 });
    f.manager.codingTimers.store.get = () => ({ settings: { enabled: false, intervalMinutes: 60 } });
    assert.deepEqual((await f.call('pairs')).pairs[0].timer, { enabled: false, intervalMinutes: 60 });
});

test('pair actions stop both processes or remove only configuration', async t => {
    for (const action of ['kill-pair', 'delete-pair']) {
        const f = fixture(t);
        f.manager.supervisedPairs.remove = async (_req, _route, id) => f.calls.push(['remove-pair', id]);
        await f.call('create-pair', { supervisor: { robotId: 'default', codingAgent: 'vibe' }, worker: { robotId: 'default', codingAgent: 'vibe' } });
        const file = storePath(f.workspaceRoot);
        const pair = readStore(file).sessions[0];
        for (const row of f.sessions.values()) Object.assign(row, { profileProvider: 'provider', profileId: 'default.default.vibe' });
        const before = f.calls.length;
        await f.call(action, { id: pair.id });
        if (action === 'kill-pair') {
            assert.equal(f.sessions.size, 0);
            assert.deepEqual(readStore(file).sessions, [pair]);
            assert.equal(f.calls.slice(before).filter(([op]) => op === 'sync-history').length, 4);
        } else {
            assert.equal(f.sessions.size, 2);
            assert.equal(readStore(file).sessions.length, 0);
            assert.deepEqual(f.calls.slice(before), [['remove-pair', pair.id]]);
        }
        await assert.rejects(f.call('delete-pair', { id: 'unknown-pair' }));
    }
});

test('pair kill refuses terminal IDs outside the selected folder before stopping either role', async t => {
    const f = fixture(t);
    await f.call('create-pair', { supervisor: { robotId: 'default', codingAgent: 'vibe' }, worker: { robotId: 'default', codingAgent: 'vibe' } });
    const pair = readStore(storePath(f.workspaceRoot)).sessions[0];
    for (const row of f.sessions.values()) Object.assign(row, { profileProvider: 'provider', profileId: 'default.default.vibe' });
    f.sessions.get(pair.worker.terminalId).cwd = 'another-folder';
    await assert.rejects(f.call('kill-pair', { id: pair.id }));
    assert.equal(f.sessions.size, 2);
});

test('timer routes validate settings and authorize the selected live process before changing them', async t => {
    const { CodingSessionTimers } = await import('../../cli/server/webtty/codingSessionTimers.mjs');
    const { DEFAULT_TIMER_SETTINGS } = await import('../../cli/utils/codingSessionTimer.mjs');
    const f = fixture(t), id = 't'.repeat(32);
    f.manager.now = Date.now;
    f.manager.codingTimers = new CodingSessionTimers(f.manager);
    t.after(() => f.manager.codingTimers.close());
    const row = { id, profile: { provider: 'provider', id: 'robot.default.agent.r-native' }, cwdRelative: 'project' };
    f.sessions.set(id, row);
    f.manager.codingTimers.register(row, { user: { id: 'admin', roles: ['admin'] } }, f.routePlan);
    let allowed = true;
    f.manager.authorize = async (_req, _route, target, action) => { assert.equal(target, id); assert.equal(action, 'control'); return allowed ? row : null; };
    const settings = { ...DEFAULT_TIMER_SETTINGS, enabled: false, intervalMinutes: 150, prompt: 'Any checks left?' };
    assert.equal((await f.call('get-timer', { id })).timer.intervalMinutes, 30);
    await f.call('set-timer', { id, timer: settings });
    const saved = await f.call('get-timer', { id });
    assert.equal(Object.hasOwn(saved, 'responseInstructions'), false);
    assert.equal(saved.timer.enabled, false); assert.equal(saved.timer.prompt, settings.prompt);
    const launch = { nativeSessionId: 'native', historyBefore: null, interruptInput: '\u001b' };
    await f.call('register-timer', { id, launch });
    assert.equal(row.codingInterruptInput, '\u001b');
    for (const interruptInput of ['\u0003', 'arbitrary input', 27]) {
        assert.equal(validateCodingSessionRequest({ action: 'register-timer', dir: 'project', id, launch: { ...launch, interruptInput } }), false);
    }
    assert.equal(validateCodingSessionRequest({ action: 'register-timer', dir: 'project', id, launch }), true);
    allowed = false;
    await assert.rejects(f.call('register-timer', { id, launch }), /unavailable/);
    await assert.rejects(f.call('set-timer', { id, timer: DEFAULT_TIMER_SETTINGS }), /unavailable/);
    assert.equal(f.manager.codingTimers.snapshot(row).enabled, false);
    assert.equal(validateCodingSessionRequest({ action: 'set-timer', dir: 'project', id, timer: { ...settings, intervalMinutes: 0 } }), false);
    assert.equal(validateCodingSessionRequest({ action: 'set-timer', dir: 'project', id, timer: settings, owner: 'other' }), false);
});

test('saved conversation timers can be edited without launching and are restored on resume', async t => {
    const { CodingSessionTimers } = await import('../../cli/server/webtty/codingSessionTimers.mjs');
    const { DEFAULT_TIMER_SETTINGS } = await import('../../cli/utils/codingSessionTimer.mjs');
    const f = fixture(t);
    f.manager.codingTimers = new CodingSessionTimers(f.manager);
    t.after(() => f.manager.codingTimers.close());
    f.manager.homeProfiles.callCodingSession = async ({ operation, body }) => {
        assert.equal(operation, 'index'); assert.equal(body.directory, 'project');
        return { sessions: [{ id: 'native', robotId: 'robot', codingAgent: 'agent' }] };
    };
    const target = { id: 'native', robot: 'robot', codingAgent: 'agent' };
    const settings = { ...DEFAULT_TIMER_SETTINGS, enabled: false, intervalMinutes: 90, prompt: 'More work?' };
    assert.equal((await f.call('get-timer', target)).timer.intervalMinutes, 30);
    await f.call('set-timer', { ...target, timer: settings });
    assert.equal((await f.call('get-timer', target)).timer.enabled, false);
    assert.equal(f.sessions.size, 0, 'configuring history must not start a process');
    await assert.rejects(f.call('set-timer', { ...target, robot: 'other', timer: settings }), /no longer available/);
    assert.equal(validateCodingSessionRequest({ action: 'get-timer', dir: 'project', id: 'native', robot: 'robot' }), false);
    const row = { id: 'r'.repeat(32), profile: { provider: 'provider', id: 'robot.default.agent.r-native' }, cwdRelative: 'project' };
    f.sessions.set(row.id, row);
    f.manager.codingTimers.register(row, { user: { id: 'admin' } }, f.routePlan);
    assert.equal(f.manager.codingTimers.snapshot(row).enabled, false);
    assert.equal(f.manager.codingTimers.snapshot(row).intervalMinutes, 90);
    f.manager.authorize = async () => null;
    await assert.rejects(f.call('set-timer', { ...target, timer: DEFAULT_TIMER_SETTINGS }), /unavailable/);
    f.manager.authorize = async () => row;
    await f.call('set-timer', { ...target, timer: { ...settings, intervalMinutes: 120 } });
    assert.equal(f.manager.codingTimers.snapshot(row).intervalMinutes, 120);
});


test('archiving a saved conversation is durable, folder scoped and reversible without launching', async t => {
    const f = fixture(t);
    const entry = { id: 'native', robotId: 'default', codingAgent: 'vibe', title: 'Saved work' };
    const original = f.manager.homeProfiles.callCodingSession;
    f.manager.homeProfiles.callCodingSession = async args => args.operation === 'index' ? { sessions: [entry] } : original(args);
    const metadata = new CodingSessionMetadata(f.workspaceRoot);
    metadata.put(conversationKey('provider', 'project', entry), { lastUsedBy: 'Ana Popescu', lastUsedAt: 123 });
    await f.call('archive', { id: entry.id, robot: 'default', codingAgent: 'vibe' });
    assert.deepEqual((await f.call('overview')).sessions, []);
    const archived = (await f.call('archived')).sessions;
    assert.equal(archived.length, 1);
    assert.equal(archived[0].title, 'Saved work');
    assert.equal(archived[0].lastUsedBy, 'Ana Popescu');
    assert.equal(new CodingSessionMetadata(f.workspaceRoot).read()[archived[0].archiveId].archivedAt > 0, true);
    assert.deepEqual((await browserCodingSessions(f.manager, {}, f.routePlan, { action: 'archived', dir: '' })).sessions, []);
    await assert.rejects(browserCodingSessions(f.manager, {}, f.routePlan, { action: 'restore', dir: '', id: archived[0].archiveId }), /unavailable/);
    await assert.rejects(f.call('launch', { robot: 'default', codingAgent: 'vibe', resume: 'native' }), /Restore/);
    await f.call('restore', { id: archived[0].archiveId });
    assert.equal((await f.call('overview')).sessions[0].lastUsedBy, 'Ana Popescu');
    assert.equal((await f.call('archived')).sessions.length, 0);
    assert.equal(f.sessions.size, 0);
    assert.equal(f.calls.some(([op]) => op === 'launch'), false);
});

test('archiving a running conversation stops all matching processes and preserves other sessions', async t => {
    const f = fixture(t);
    const entry = { id: 'native', robotId: 'default', codingAgent: 'vibe', title: 'Running work' };
    const original = f.manager.homeProfiles.callCodingSession;
    f.manager.homeProfiles.callCodingSession = async args => args.operation === 'index' ? { sessions: [entry] } : original(args);
    for (const [prefix, native] of [['a', 'native'], ['b', 'native'], ['c', 'other']]) {
        const id = prefix.repeat(32);
        f.sessions.set(id, { id, status: 'running', cwd: 'project', profileProvider: 'provider', profileId: `default.default.vibe.r-${native}` });
    }
    await f.call('archive', { id: 'a'.repeat(32) });
    assert.deepEqual([...f.sessions.keys()], ['c'.repeat(32)]);
    assert.equal((await f.call('archived')).sessions[0].id, 'native');
    assert.equal((await f.call('overview')).sessions.length, 0);
    assert.equal(f.calls.filter(([op]) => op === 'sync-history').length, 4);
});

test('failed authorization or unproven cleanup cannot mark a running session archived', async t => {
    for (const denied of [true, false]) {
        const f = fixture(t), id = 'a'.repeat(32);
        const session = { id, status: 'running', cwd: 'project', profileProvider: 'provider', profileId: 'default.default.vibe.r-native' };
        f.sessions.set(id, session);
        if (denied) f.manager.authorize = async () => null;
        else f.manager.closeAuthorized = async () => { session.tombstone = { closure: 'unproven' }; f.sessions.delete(id); };
        await assert.rejects(f.call('archive', { id }), denied ? /unavailable/ : /cleanup/);
        assert.equal((await f.call('archived')).sessions.length, 0);
        if (denied) assert.equal(f.sessions.size, 1);
    }
});

test('an unidentified running conversation keeps an archive snapshot without guessing a native ID', async t => {
    const f = fixture(t), id = 'a'.repeat(32);
    f.sessions.set(id, { id, status: 'running', cwd: 'project', profileProvider: 'provider', profileId: 'default.default.vibe.p-launch' });
    await f.call('archive', { id });
    assert.equal(f.sessions.size, 0);
    assert.equal((await f.call('archived')).sessions[0].resumable, false);
});

test('archived supervised pairs leave both active lists and restore without starting roles', async t => {
    const f = fixture(t);
    await f.call('create-pair', { supervisor: { robotId: 'default', codingAgent: 'vibe' }, worker: { robotId: 'default', codingAgent: 'vibe' } });
    const pair = readStore(storePath(f.workspaceRoot)).sessions[0];
    for (const role of ['supervisor', 'worker']) Object.assign(f.sessions.get(pair[role].terminalId), {
        profileProvider: 'provider', profileId: 'default.default.vibe',
    });
    await f.call('archive-pair', { id: pair.id });
    assert.equal(f.sessions.size, 0);
    assert.equal((await f.call('pairs')).pairs.length, 0);
    assert.ok(readStore(storePath(f.workspaceRoot)).sessions[0].archivedAt);
    const [archived] = (await f.call('archived')).sessions;
    assert.equal(archived.kind, 'pair');
    assert.ok(archived.roles.every(role => !role.running));
    assert.equal(JSON.stringify(archived).includes('controlId'), false);
    await f.call('restore', { id: archived.archiveId });
    assert.equal((await f.call('pairs')).pairs.length, 1);
    assert.equal(f.sessions.size, 0);
});

test('archive requests reject injected actors, partial saved identities and invalid IDs', () => {
    for (const body of [
        { action: 'archive', dir: '', id: 'native', robot: 'r' },
        { action: 'archive', dir: '', id: '../x' },
        { action: 'archive', dir: '', id: 'native', user: 'someone' },
        { action: 'restore', dir: '', id: '' },
    ]) assert.equal(validateCodingSessionRequest(body), false);
});


test('archiving resolves a newly saved native ID before stopping its matching processes', async t => {
    const f = fixture(t), id = 'a'.repeat(32);
    const row = { id, status: 'running', cwd: 'project', profileProvider: 'provider', profileId: 'default.default.vibe.p-launch' };
    f.sessions.set(id, row);
    const record = { session: row, nativeId: null };
    f.manager.codingTimers.records = new Map([[id, record]]);
    f.manager.codingTimers.remember = async value => { value.nativeId = 'new-native'; };
    await f.call('archive', { id });
    const [archived] = (await f.call('archived')).sessions;
    assert.equal(f.sessions.size, 0);
    assert.equal(archived.id, 'new-native');
    assert.equal(archived.resumable, true);
});

test('an empty saved launch is deduplicated while running, survives Kill, and can be reopened or archived', async t => {
    const f = fixture(t);
    const observation = '00000000-0000-0000-0000-000000000001';
    const entry = { id: `pending-${observation}`, robotId: 'default', codingAgent: 'omp', title: 'Untitled conversation',
        createdAt: 123, updatedAt: 123, nativePending: true, launchIds: [observation] };
    const api = f.manager.homeProfiles.callCodingSession;
    f.manager.homeProfiles.callCodingSession = async request => request.operation === 'index'
        ? { ok: true, sessions: [entry] } : api(request);
    const id = 'a'.repeat(32);
    f.sessions.set(id, { id, status: 'running', cwd: 'project', profileProvider: 'provider',
        profileId: `default.default.omp.p-${observation}`, nativeSessionId: null });
    assert.equal((await f.call('overview')).sessions.length, 0, 'running row appears once');
    assert.equal((await f.call('launch', { robot: 'default', codingAgent: 'omp', resume: entry.id })).terminalId, id);
    assert.equal(f.calls.some(([op]) => op === 'launch'), false, 'opening the saved ID reuses the process');
    await f.call('kill', { id });
    assert.deepEqual((await f.call('overview')).sessions.map(row => row.id), [entry.id]);
    await f.call('archive', { id: entry.id, robot: 'default', codingAgent: 'omp' });
    const [archived] = (await f.call('archived')).sessions;
    assert.equal(archived.resumable, true);
    assert.equal((await f.call('overview')).sessions.length, 0);
    await f.call('restore', { id: archived.archiveId });
    await f.call('launch', { robot: 'default', codingAgent: 'omp', resume: entry.id });
    assert.equal(f.calls.find(([op]) => op === 'launch')[1].resume, entry.id);
});

test('archiving a running empty launch keeps a restorable record and stops its process', async t => {
    const f = fixture(t);
    const id = 'a'.repeat(32), observation = '00000000-0000-0000-0000-000000000002';
    const entry = { id: `pending-${observation}`, robotId: 'default', codingAgent: 'omp', nativePending: true,
        launchIds: [observation], title: 'Untitled conversation' };
    const api = f.manager.homeProfiles.callCodingSession;
    f.manager.homeProfiles.callCodingSession = async request => request.operation === 'index'
        ? { ok: true, sessions: [entry] } : api(request);
    f.sessions.set(id, { id, cwd: 'project', profileProvider: 'provider', profileId: `default.default.omp.p-${observation}` });
    await f.call('archive', { id });
    assert.equal(f.sessions.size, 0);
    assert.equal((await f.call('overview')).sessions.length, 0);
    const [archived] = (await f.call('archived')).sessions;
    assert.equal(archived.id, entry.id);
    assert.equal(archived.resumable, true);
});

test('a new empty session stays above older saved conversations after Kill, regardless of catalog grouping', async t => {
    const f = fixture(t), observation = '00000000-0000-0000-0000-000000000003';
    const empty = { id: `pending-${observation}`, robotId: 'default', codingAgent: 'opencode',
        nativePending: true, launchIds: [observation], createdAt: 300, title: 'Untitled conversation' };
    const entries = [
        { id: 'old', robotId: 'default', codingAgent: 'vibe', createdAt: 100, updatedAt: 100 },
        { id: 'updated', robotId: 'default', codingAgent: 'codex', createdAt: 10, updatedAt: 200 },
        { id: 'unknown', robotId: 'default', codingAgent: 'omp' }, empty,
    ];
    const api = f.manager.homeProfiles.callCodingSession;
    f.manager.homeProfiles.callCodingSession = async request => request.operation === 'index'
        ? { ok: true, sessions: entries } : api(request);
    const id = 'a'.repeat(32);
    f.sessions.set(id, { id, status: 'running', cwd: 'project', profileProvider: 'provider',
        profileId: `default.default.opencode.p-${observation}`, nativeSessionId: null });
    assert.deepEqual((await f.call('overview')).sessions.map(row => row.id), ['updated', 'old', 'unknown']);
    await f.call('kill', { id });
    const stopped = await f.call('overview');
    assert.equal(stopped.running.length, 0);
    assert.deepEqual(stopped.sessions.map(row => row.id), [empty.id, 'updated', 'old', 'unknown']);
    assert.equal(stopped.sessions[0].nativePending, true);
    assert.deepEqual(entries.map(row => row.id), ['old', 'updated', 'unknown', empty.id], 'listing does not mutate the index');
});

for (const simultaneousViews of [false, true]) test(`concurrent interface opens share one process only when supported (${simultaneousViews})`, async t => {
    const f = fixture(t), original = f.manager.homeProfiles.callCodingSession;
    const observation = '00000000-0000-0000-0000-000000000001';
    let source;
    f.manager.homeProfiles.callCodingSession = async request => {
        if (request.operation === 'presentation') return { ok: true, surface: source, simultaneousViews };
        if (request.operation === 'launch') source = request.body.surface;
        return original(request);
    };
    f.manager.codingTimers.launched = async (session, launch) => Object.assign(session, {
        nativeSessionId: launch.nativeSessionId, codingNativeSessionId: launch.nativeSessionId,
        cwdRelative: 'project', profileProvider: 'provider', profileId: `default.default.agent.p-${observation}`,
        profile: { provider: 'provider', id: `default.default.agent.p-${observation}` },
    });
    const selection = { robot: 'default', codingAgent: 'agent', resume: 'saved' };
    const results = await Promise.allSettled([
        f.call('launch', { ...selection, surface: 'terminal' }),
        f.call('launch', { ...selection, surface: 'webchat' }),
    ]);
    assert.equal(f.calls.filter(([operation]) => operation === 'launch').length, 1);
    assert.equal(f.sessions.size, 1);
    assert.equal(results[0].status, 'fulfilled');
    if (simultaneousViews) {
        assert.equal(results[1].value.terminalId, results[0].value.terminalId);
    } else {
        assert.equal(results[1].reason.code, 'CODING_SESSIONS_INTERFACE_CONFLICT');
        assert.equal(results[1].reason.conflict.terminalId, results[0].value.terminalId);
        await f.call('kill', { id: results[0].value.terminalId });
        await f.call('launch', { ...selection, surface: 'webchat' });
        assert.equal(f.calls.filter(([operation]) => operation === 'launch').length, 2);
        assert.equal(source, 'webchat');
        assert.equal([...f.sessions.values()][0].nativeSessionId, 'saved');
    }
});

test('an unconfirmed kill cannot be reported as a successful interface switch', async t => {
    const f = fixture(t), id = 'x'.repeat(32);
    const session = { id, status: 'running', cwd: 'project', profileProvider: 'provider', profileId: 'default.default.agent.r-native' };
    f.sessions.set(id, session);
    f.manager.closeAuthorized = async () => { session.status = 'exited'; session.closure = 'unconfirmed'; return true; };
    await assert.rejects(f.call('kill', { id }), { code: 'CODING_SESSIONS_STOP_UNCONFIRMED' });
    assert.ok(!f.calls.some(([operation]) => operation === 'launch'));
});

test('a retained unconfirmed closure blocks reopening its native conversation', async t => {
    const f = fixture(t), id = 'x'.repeat(32);
    f.sessions.set(id, { id, status: 'exited', closure: 'unconfirmed', cwd: 'project', profileProvider: 'provider', profileId: 'default.default.agent.r-native' });
    await assert.rejects(f.call('launch', { robot: 'default', codingAgent: 'agent', resume: 'native', surface: 'webchat' }), { code: 'CODING_SESSIONS_STOP_UNCONFIRMED' });
    assert.ok(!f.calls.some(([operation]) => operation === 'launch'));
});
