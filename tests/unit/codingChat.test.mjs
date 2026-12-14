import assert from 'node:assert/strict';
import test from 'node:test';
import { codingChat, mergeChatEvents } from '../../cli/server/webtty/codingChat.mjs';
import { validateCodingSessionRequest } from '../../cli/server/webtty/codingSessions.mjs';
import { renderCodingChatPage, CODING_CHAT_ASSETS } from '../../cli/server/webtty/codingChatPage.mjs';

const id = 'a'.repeat(32);
const prompt = { type: 'prompt', sessionId: 'native', turnId: 'turn1', text: 'Hello' };
const answer = { ...prompt, type: 'answer', text: 'Done' };
function fixture() {
    const calls = [];
    const session = { id, codingPresentation: { surface: 'webchat', simultaneousViews: false }, cwdRelative: 'project', codingInterruptInput: '\x1b',
        profile: { provider: 'provider', id: 'robot.default.agent.p-00000000-0000-0000-0000-000000000000' } };
    const manager = { auth: { createLease: () => ({ mode: 'local', userId: 'owner' }) }, controls: () => true, authorize: async (...args) => { calls.push(['authorize', args[3]]); return session; },
        input: async (...args) => { calls.push(['input', ...args]); },
        codingTimers: { userInput: (...args) => calls.push(['timer', ...args]) } };
    let response = { cursor: 100, events: [prompt, answer], capabilities: { history: 'current-launch' } };
    const api = async (operation, body) => { calls.push([operation, body]); return response; };
    const req = { user: { id: 'owner' } }, routePlan = {};
    const call = (action, extra = {}) => codingChat({ manager, req, routePlan, body: { id, action, ...extra }, dir: 'project', provider: 'provider', api });
    return { calls, session, manager, req, routePlan, call, reply: value => { response = value; } };
}

test('usage is a scoped read while the agent is busy and never changes chat history, input or its timer', async () => {
    const f = fixture();
    f.session.codingChat = { pending: prompt, messages: [{ id: 'existing', text: 'Keep me' }] };
    const before = structuredClone(f.session.codingChat);
    f.reply({ ok: true, usageState: 'unsupported', limits: [], fetchedAt: Date.now() });
    assert.equal((await f.call('chat-usage')).usageState, 'unsupported');
    assert.deepEqual(f.session.codingChat, before);
    assert.deepEqual(f.calls.find(([operation]) => operation === 'models')[1], {
        robot: 'robot', codingAgent: 'agent', directory: 'project',
        observationId: '00000000-0000-0000-0000-000000000000', request: { action: 'usage' },
    });
    assert.ok(f.calls.filter(([name]) => name === 'authorize').every(([, mode]) => mode === 'watch'));
    assert.ok(!f.calls.some(([name]) => ['input', 'timer'].includes(name)));
    assert.equal(validateCodingSessionRequest({ action: 'chat-usage', id, dir: 'project' }), true);
    assert.equal(validateCodingSessionRequest({ action: 'chat-usage', id, dir: 'project', robot: 'foreign' }), false);
});

test('usage is discarded if authorization is revoked while reading native limits', async () => {
    const f = fixture(); let count = 0;
    f.reply({ ok: true, usageState: 'ready', limits: [], fetchedAt: Date.now() });
    f.manager.authorize = async () => ++count < 3 ? f.session : null;
    await assert.rejects(f.call('chat-usage'), /unavailable/);
});

test('chat requests reject authority overrides, oversized text and terminal control injection', () => {
    const base = { action: 'chat-send', id, dir: 'project', text: 'hello\nworld\tend' };
    assert.equal(validateCodingSessionRequest(base), true);
    for (const extra of [{ dir: '../private' }, { id: 'foreign' }, { text: '\x1b[201~exit\r' },
        { text: 'a'.repeat(12001) }, { text: '\0' }, { text: '' }, { provider: 'other' }, { cursor: 0 }]) {
        assert.equal(validateCodingSessionRequest({ ...base, ...extra }), false);
    }
});

test('read uses only the authorized terminal identity and survives repeated reads without duplicates', async () => {
    const f = fixture();
    const first = await f.call('chat-state');
    assert.deepEqual(first.messages.map(message => message.text), ['Hello', 'Done']);
    assert.equal(first.busy, false);
    assert.equal((await f.call('chat-state')).messages.length, 2);
    assert.deepEqual(f.calls.find(([operation]) => operation === 'chat')[1], {
        robot: 'robot', codingAgent: 'agent', directory: 'project', observationId: '00000000-0000-0000-0000-000000000000', cursor: 0, pending: null, history: true,
    });
    assert.equal(f.calls.filter(([operation]) => operation === 'authorize').length, 4);
    assert.equal(f.calls.some(([operation]) => operation === 'input'), false);
});

test('chat header uses the matching saved session and robot name, caches reads and refreshes titles', async () => {
    const f = fixture();
    const saved = { id: 'native', robotId: 'robot', codingAgent: 'agent',
        launchIds: ['00000000-0000-0000-0000-000000000000'], title: 'Review project', createdAt: 1800000000000 };
    f.session.createdAt = saved.createdAt + 86400000;
    f.reply({ cursor: 100, events: [], robots: [{ id: 'robot', name: 'My robot' }], sessions: [
        { ...saved, robotId: 'other', title: 'Wrong robot' },
        { ...saved, codingAgent: 'other', title: 'Wrong agent' }, saved,
    ] });
    const first = await f.call('chat-state');
    assert.equal(first.robotName, 'My robot');
    assert.equal(first.title, 'Review project');
    assert.equal(first.createdAt, saved.createdAt, 'use the indexed conversation creation time, not the resumed process time');
    await f.call('chat-state');
    assert.equal(f.calls.filter(([operation]) => operation === 'robots').length, 1);
    f.session.codingChat.nextHeaderRead = 0;
    saved.title = 'Updated title';
    assert.equal((await f.call('chat-state')).title, 'Updated title');
});

test('chat header supplies a stable creation time before a native title exists', async () => {
    const f = fixture();
    f.session.createdAt = 1800000000000;
    assert.equal((await f.call('chat-state')).createdAt, f.session.createdAt);
    f.session.codingChat.nextHeaderRead = 0;
    f.reply({ cursor: 100, events: [], sessions: [{ id: 'native', robotId: 'robot', codingAgent: 'agent',
        launchIds: ['00000000-0000-0000-0000-000000000000'], title: 'Untitled conversation', createdAt: 1700000000000 }] });
    const state = await f.call('chat-state');
    assert.equal(state.createdAt, 1700000000000);
    assert.equal(state.title, 'Untitled conversation');
});

test('messages target the same process, record the user and reset its timer; no duplicate retry', async () => {
    const f = fixture();
    await f.call('chat-state');
    assert.equal((await f.call('chat-send', { text: 'hello\nworld' })).submitted, true);
    const input = f.calls.find(([operation]) => operation === 'input');
    assert.equal(input[1], f.session);
    assert.equal(input[2], '\x1b[200~hello\nworld\x1b[201~\r');
    assert.equal(input[3], f.req);
    assert.ok(f.calls.some(([operation]) => operation === 'timer'));
    await assert.rejects(f.call('chat-send', { text: 'again' }), /previous message/);
    f.reply({ cursor: 200, events: [{ ...prompt, turnId: 'next', text: 'hello\nworld' }] });
    await f.call('chat-state');
    await f.call('chat-send', { text: 'next' });
    assert.equal(f.calls.filter(([operation]) => operation === 'input').length, 2);
});

test('folder/provider mismatches, old profiles and authorization changes fail closed', async () => {
    for (const change of [s => { s.cwdRelative = 'other'; }, s => { s.profile.provider = 'foreign'; },
        s => { s.profile.id = 'robot.default.agent'; }]) {
        const f = fixture(); change(f.session);
        await assert.rejects(f.call('chat-state'));
        assert.equal(f.calls.some(([operation]) => operation === 'chat'), false);
    }
    const f = fixture(); let attempts = 0;
    f.manager.authorize = async () => ++attempts === 1 ? f.session : null;
    await assert.rejects(f.call('chat-state'), /unavailable/);
    const denied = fixture(); denied.manager.authorize = async () => { throw new Error('owner required'); };
    await assert.rejects(denied.call('chat-send', { text: 'hello' }), /owner required/);
    assert.equal(denied.calls.some(([operation]) => operation === 'input'), false);
});

test('completed timer sessions return an authorized close outcome instead of a chat error', async () => {
    for (const closure of ['pending', 'proven', 'unconfirmed']) {
        const f = fixture();
        f.manager.authorize = async () => null;
        f.manager.listLiveSessions = async ({ req, routePlan }) => {
            assert.equal(req, f.req);
            return { sessions: [{ id, cwd: 'project', profileProvider: 'provider', status: 'exited', closure, exitReason: 'timer_no_work' }] };
        };
        assert.deepEqual((await f.call('chat-state')).termination, { closure, reason: 'timer_no_work' });
        await assert.rejects(f.call('chat-send', { text: 'Do not restart the session' }), /unavailable/);
        assert.equal(f.calls.some(([operation]) => operation === 'input'), false);
    }
});

test('close outcomes never cross folder/provider boundaries and revalidate the caller', async () => {
    for (const change of [{ id: 'foreign' }, { cwd: 'other' }, { profileProvider: 'other' }, { status: 'detached' }]) {
        const f = fixture();
        f.manager.authorize = async () => null;
        f.manager.listLiveSessions = async () => ({ sessions: [{ id, cwd: 'project', profileProvider: 'provider',
            status: 'exited', closure: 'proven', exitReason: 'timer_no_work', ...change }] });
        await assert.rejects(f.call('chat-state'), /unavailable/);
    }
    const revoked = fixture();
    revoked.manager.authorize = async () => null;
    revoked.manager.listLiveSessions = async () => { throw new Error('Authentication revoked'); };
    await assert.rejects(revoked.call('chat-state'), /Authentication revoked/);
});

test('an exit while reading provider observations still returns the close outcome', async () => {
    const f = fixture();
    let checks = 0;
    f.manager.authorize = async () => ++checks === 1 ? f.session : null;
    f.manager.listLiveSessions = async () => ({ sessions: [{ id, cwd: 'project', profileProvider: 'provider',
        status: 'exited', closure: 'proven', exitReason: 'timer_no_work' }] });
    const result = await f.call('chat-state');
    assert.equal(result.termination.reason, 'timer_no_work');
    assert.equal(result.canControl, false);
    assert.equal(result.busy, false);
});

test('slash commands cannot become prompts or credentials; interrupt does not claim cancellation', async () => {
    const f = fixture();
    await f.call('chat-state');
    await assert.rejects(f.call('chat-send', { text: '/login secret' }), /Open terminal/);
    assert.equal(f.calls.some(([operation]) => operation === 'input'), false);
    assert.deepEqual(await f.call('chat-interrupt'), { ok: true, interruptRequested: true, stoppedConfirmed: false });
    assert.equal(f.calls.find(([operation]) => operation === 'input')[2], '\x1b');
});

test('native controls send and stop the authorized conversation without terminal keystrokes', async () => {
    const f = fixture();
    f.reply({ cursor: 0, events: [], capabilities: { sessionControl: 'protocol' } });
    await f.call('chat-state');
    f.reply({ ok: true, supported: true, submitted: true });
    assert.equal((await f.call('chat-send', { text: 'List files' })).submitted, true);
    assert.deepEqual(f.calls.find(([operation]) => operation === 'control')[1], {
        robot: 'robot', codingAgent: 'agent', directory: 'project',
        observationId: '00000000-0000-0000-0000-000000000000', request: { action: 'send', text: 'List files' },
    });
    assert.equal(f.session.codingChat.awaitingObservation, true);
    f.reply({ ok: true, supported: true, stoppedConfirmed: false });
    assert.equal((await f.call('chat-interrupt')).stoppedConfirmed, false);
    assert.equal(f.session.codingChat.awaitingObservation, true, 'acknowledgement alone is not completion');
    f.reply({ ok: true, supported: true, stoppedConfirmed: true });
    assert.equal((await f.call('chat-interrupt')).stoppedConfirmed, true);
    assert.equal(f.session.codingChat.awaitingObservation, false);
    assert.ok(!f.calls.some(([operation]) => operation === 'input'));
    assert.equal(f.calls.filter(([operation]) => operation === 'timer').length, 1);
});

test('native input falls back only on explicit unsupported, never after an uncertain failure', async () => {
    for (const supported of [false, undefined]) {
        const f = fixture();
        f.reply({ cursor: 0, events: [], capabilities: { sessionControl: 'protocol' } });
        await f.call('chat-state');
        f.reply(supported === false ? { ok: true, supported } : { ok: false, message: 'Delivery uncertain' });
        if (supported === false) {
            await f.call('chat-send', { text: 'first prompt' });
            assert.equal(f.calls.filter(([operation]) => operation === 'input').length, 1);
        } else {
            await assert.rejects(f.call('chat-send', { text: 'first prompt' }), /Delivery uncertain/);
            assert.ok(!f.calls.some(([operation]) => operation === 'input'));
            await assert.rejects(f.call('chat-send', { text: 'retry' }), /previous message/);
        }
    }
});

test('native cancellation clears only its active turn and adds no error bubble', () => {
    const state = { messages: [], pending: null };
    mergeChatEvents(state, [prompt, { type: 'cancelled', sessionId: 'native', turnId: 'old' }]);
    assert.equal(state.pending, prompt);
    mergeChatEvents(state, [{ type: 'cancelled', sessionId: 'native', turnId: 'turn1' }]);
    assert.equal(state.pending, null);
    assert.equal(state.messages.length, 1);
    assert.equal(state.messages[0].role, 'user');
});

test('cancellation racing native delivery waits for that session send before requesting stop', async () => {
    const f = fixture();
    f.session.codingChat = { initialized: true, messages: [], capabilities: { sessionControl: 'protocol' } };
    let accept;
    const requests = [];
    const api = async (operation, body) => {
        assert.equal(operation, 'control'); requests.push(body.request.action);
        if (body.request.action === 'send') await new Promise(resolve => { accept = resolve; });
        return { ok: true, supported: true, submitted: true, stoppedConfirmed: true };
    };
    const call = (action, text) => codingChat({ ...f, manager: f.manager, body: { id, action, text },
        dir: 'project', provider: 'provider', api });
    const sending = call('chat-send', 'hi');
    await new Promise(resolve => setImmediate(resolve));
    const stopping = call('chat-interrupt');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['send']);
    accept();
    await sending;
    assert.equal((await stopping).stoppedConfirmed, true);
    assert.deepEqual(requests, ['send', 'interrupt']);
    assert.equal(f.session.codingChat.awaitingObservation, false);
});

test('native control requires current input ownership before calling the adapter', async () => {
    const f = fixture();
    f.session.codingChat = { initialized: true, messages: [], capabilities: { sessionControl: 'protocol' } };
    f.manager.authorize = async () => { throw new Error('owner required'); };
    await assert.rejects(f.call('chat-interrupt'), /owner required/);
    await assert.rejects(f.call('chat-send', { text: 'hi' }), /owner required/);
    assert.ok(!f.calls.some(([operation]) => operation === 'control'));
});

test('only final native answers enter bounded history, with turn-aware completion', () => {
    const state = { messages: [], pending: null };
    mergeChatEvents(state, [prompt, { ...answer, turnId: 'other' }, { ...answer, type: 'thinking' }, { ...answer, type: 'tool' }]);
    assert.equal(state.pending, prompt);
    assert.equal(state.messages.length, 2);
    mergeChatEvents(state, [answer, answer]);
    assert.equal(state.pending, null);
    for (let i = 0; i < 250; i++) mergeChatEvents(state, [{ ...answer, turnId: `turn${i}`, text: 'x'.repeat(4000) }]);
    assert.ok(state.messages.length <= 200);
    assert.ok(state.messages.reduce((total, row) => total + row.text.length, 0) <= 480000);
    assert.equal(state.truncated, true);
});

test('native chat renders the shared template without ALA bootstrap or inline executable code', async () => {
    const html = await renderCodingChatPage();
    assert.match(html, /\/webtty\/assets\/chat\/codingChat.js/);
    assert.match(html, /conversation.css/);
    assert.doesNotMatch(html, /__[A-Z_]+__|<script>|\/index.js/);
    for (const name of ['chat/codingChat.js', 'chat/conversation.css', 'chat/logMarkdown.css', 'chat/messageToolbar.js']) assert.ok(CODING_CHAT_ASSETS[name]);
    assert.equal(Object.hasOwn(CODING_CHAT_ASSETS, '../chat.html'), false);
});

test('an unrelated native turn cannot acknowledge the submitted message', () => {
    const state = { messages: [], awaitingObservation: true, submittedText: 'my new message' };
    mergeChatEvents(state, [prompt, answer]);
    assert.equal(state.awaitingObservation, true);
    mergeChatEvents(state, [{ ...prompt, turnId: 'new-turn', text: 'my new message' }]);
    assert.equal(state.awaitingObservation, false);
});

test('message timestamps survive streaming, final reconciliation and repeated observation', () => {
    const state = { messages: [], pending: null };
    const timedPrompt = { ...prompt, timestamp: 1000 };
    const delta = { ...prompt, type: 'text-delta', messageId: 'message', sequence: 1, text: 'Hi', timestamp: 2000 };
    mergeChatEvents(state, [timedPrompt, delta]);
    mergeChatEvents(state, [{ ...delta, sequence: 2, text: ' there', timestamp: 3000 },
        { ...answer, messageId: 'message', timestamp: 4000 }]);
    assert.deepEqual(state.messages.map(message => message.timestamp), [1000, 2000]);
    mergeChatEvents(state, [timedPrompt]);
    assert.deepEqual(state.messages.map(message => message.timestamp), [1000, 2000]);
});

test('read-only administrators see history without gaining input control', async () => {
    const f = fixture(); f.manager.controls = () => false;
    assert.equal((await f.call('chat-state')).canControl, false);
    assert.equal(f.calls.some(([operation]) => operation === 'input'), false);
});

test('streamed fragments update one message before completion, deduplicate sequences and reconcile final text', () => {
    const state = { messages: [], pending: null };
    const delta = { ...prompt, type: 'text-delta', messageId: 'm1', sequence: 1, text: 'Hel' };
    mergeChatEvents(state, [delta]);
    assert.equal(state.messages.length, 0, 'unbound fragments are ignored');
    mergeChatEvents(state, [prompt, delta, delta]);
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1].text, 'Hel');
    assert.equal(state.pending, prompt);
    mergeChatEvents(state, [{ ...delta, sequence: 2, text: 'lo' }]);
    assert.equal(state.messages[1].text, 'Hello');
    mergeChatEvents(state, [{ ...delta, type: 'text-snapshot', sequence: 3, text: 'Hello world' }]);
    assert.equal(state.messages[1].text, 'Hello world');
    mergeChatEvents(state, [{ ...answer, messageId: 'm1', text: 'Final answer' }, { ...delta, sequence: 4, text: 'late' }]);
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1].text, 'Final answer');
    assert.equal(state.pending, null);
});

test('model pages and changes use the authorized launch and never write prompt text', async () => {
    const f = fixture();
    f.reply({ ok: true, models: [{ id: 'vendor/model', label: 'Model' }], nextOffset: null, current: null });
    await f.call('chat-models', { query: 'model', offset: 0 });
    assert.deepEqual(f.calls.find(([operation]) => operation === 'models')[1], {
        robot: 'robot', codingAgent: 'agent', directory: 'project', observationId: '00000000-0000-0000-0000-000000000000',
        request: { action: 'list', query: 'model', offset: 0 },
    });
    assert.ok(f.calls.some(([operation, mode]) => operation === 'authorize' && mode === 'watch'));
    f.reply({ ok: true, model: 'vendor/model' });
    await f.call('chat-model-set', { model: 'vendor/model' });
    assert.ok(f.calls.some(([operation, mode]) => operation === 'authorize' && mode === 'input'));
    assert.equal(f.calls.some(([operation]) => operation === 'input' || operation === 'timer'), false);
    f.reply({ ok: true, model: 'vendor/model', effort: 'high' });
    await f.call('chat-model-set', { model: 'vendor/model', effort: 'high' });
    assert.deepEqual(f.calls.filter(([operation]) => operation === 'models').at(-1)[1].request,
        { action: 'set', model: 'vendor/model', effort: 'high' });
});

test('model changes reject a busy session, lost ownership and missing native confirmation', async () => {
    const f = fixture();
    f.session.codingChat = { pending: prompt };
    await assert.rejects(f.call('chat-model-set', { model: 'model' }), /current turn/);
    assert.equal(f.calls.some(([operation]) => operation === 'models'), false);
    f.session.codingChat.pending = null;
    f.reply({ ok: false, message: 'Native failure' });
    await assert.rejects(f.call('chat-model-set', { model: 'model' }), /Native failure/);
    f.reply({ ok: true, model: 'other' });
    await assert.rejects(f.call('chat-model-set', { model: 'model' }), /not confirmed/);
    f.manager.authorize = async () => { throw new Error('Owner required'); };
    await assert.rejects(f.call('chat-model-set', { model: 'model' }), /Owner required/);
});

test('model request schemas reject control characters, oversized searches and authority overrides', () => {
    const page = { action: 'chat-models', dir: 'project', id, query: '', offset: 0 };
    assert.equal(validateCodingSessionRequest(page), true);
    for (const extra of [{ offset: -1 }, { query: 'x'.repeat(129) }, { query: '\x1b' }, { robot: 'other' }]) {
        assert.equal(validateCodingSessionRequest({ ...page, ...extra }), false);
    }
    const change = { action: 'chat-model-set', dir: 'project', id, model: 'vendor/model' };
    assert.equal(validateCodingSessionRequest(change), true);
    for (const effort of [null, 'high']) assert.equal(validateCodingSessionRequest({ ...change, effort }), true);
    for (const effort of ['', 'bad value', {}, 3, 'a'.repeat(33)]) assert.equal(validateCodingSessionRequest({ ...change, effort }), false);
    for (const model of ['', 'a b', '\x1b', 'x'.repeat(257)]) assert.equal(validateCodingSessionRequest({ ...change, model }), false);
});

test('saved history precedes the live stream, loads once and never creates a pending turn', async () => {
    const f = fixture();
    const history = { status: 'loaded', truncated: false, messages: [
        { id: 'old-user', role: 'user', text: 'Previous question' },
        { id: 'old-answer', role: 'assistant', text: 'Previous answer' },
    ] };
    f.reply({ cursor: 100, events: [prompt, answer], history });
    const result = await f.call('chat-state');
    assert.deepEqual(result.messages.map(row => row.text), ['Previous question', 'Previous answer', 'Hello', 'Done']);
    assert.equal(result.historyStatus, 'loaded'); assert.equal(result.busy, false);
    await f.call('chat-state');
    assert.equal(result.messages.length, 4);
    assert.deepEqual(f.calls.filter(([op]) => op === 'chat').map(([, input]) => input.history), [true, false]);
    f.reply({ cursor: 200, events: [{ ...prompt, turnId: 'live', text: 'Hello' }] });
    assert.equal((await f.call('chat-state')).messages.length, 5, 'identical text in a different turn remains visible');
});

test('cached history without send times is enriched once without duplicating or changing messages', async () => {
    const f = fixture();
    f.session.codingChat = { cursor: 100, pending: null, historyLoaded: true, messages: [
        { id: 'history:old', role: 'user', text: 'Previous question', final: true },
    ] };
    f.reply({ cursor: 100, events: [], history: { status: 'loaded', messages: [
        { id: 'old', role: 'user', text: 'Previous question', timestamp: 1700000000000 },
    ] } });
    assert.equal((await f.call('chat-state')).messages[0].timestamp, 1700000000000);
    assert.equal((await f.call('chat-state')).messages.length, 1);
    assert.deepEqual(f.calls.filter(([operation]) => operation === 'chat').map(([, body]) => body.history), [true, false]);
});

test('unavailable or malformed saved history does not prevent the live stream', async () => {
    for (const history of [{ status: 'unavailable', messages: [] },
        { status: 'loaded', messages: [{ id: 'x', role: 'system', text: 'private' }] }]) {
        const f = fixture(); f.reply({ cursor: 100, events: [prompt, answer], history });
        const result = await f.call('chat-state');
        assert.equal(result.historyStatus, 'unavailable');
        assert.deepEqual(result.messages.map(row => row.text), ['Hello', 'Done']);
    }
});

test('model status uses the authorized session and rejects caller-supplied identities', async () => {
    const f = fixture(); f.reply({ ok: true, current: null, modelState: 'authentication-required' });
    assert.equal((await f.call('chat-model-state')).modelState, 'authentication-required');
    assert.equal(f.calls[0][1], 'watch');
    assert.deepEqual(f.calls.find(([operation]) => operation === 'models')[1].request, { action: 'status' });
    for (const action of ['chat-login', 'chat-model-state']) {
        const body = { action, id, dir: 'project' };
        assert.equal(validateCodingSessionRequest(body), true);
        assert.equal(validateCodingSessionRequest({ ...body, robot: 'foreign' }), false);
        assert.equal(validateCodingSessionRequest({ ...body, codingAgent: 'foreign' }), false);
    }
});

test('login opens an unobserved, temporary profile for the same robot and never starts a coding conversation', async () => {
    const f = fixture(), loginId = 'l'.repeat(32), profile = { provider: 'provider', id: 'robot.default.codex' };
    f.session.profile.id = f.session.profile.id.replace('.agent.', '.codex.');
    f.reply({ ok: true, id: profile.id, root: '.data/robots/robot/terminal' });
    f.routePlan.snapshot = { routing: { routes: { provider: { agent: 'provider', repo: 'repo', container: 'container' } } },
        agents: { container: { type: 'agent', agentName: 'provider', repoName: 'repo' } },
        manifests: { provider: { webtty: { homeProfiles: { version: 1,
            resolve: '/base-agent-additional-server/provider/3001/profiles/resolve' } } } } };
    const login = { views: new Map([['view', { seq: 1 }]]), codingTimer: {} };
    let timerRemoved = false;
    f.manager.codingTimers.ended = target => { assert.equal(target, login); timerRemoved = true; };
    Object.assign(f.manager, {
        sessions: new Map([[loginId, login]]),
        discoverTargets: async input => {
            assert.equal(input.directory, '.data/robots/robot/terminal'); assert.deepEqual(input.profile, profile);
            return { id: 'discovery', directory: input.directory, profile, targets: [
                { kind: 'agent', detail: 'repo/other-agent', access: 'rw', launch: 'other-launch' },
                { kind: 'agent', detail: 'repo/provider', access: 'rw', launch: 'launch' },
            ] };
        },
        create: async input => { assert.equal(input.launch, 'launch'); assert.equal(input.closePolicy, 'stop'); return { id: loginId, view: { id: 'view' } }; },
        armPendingStop: (session, seq) => { assert.equal(session, login); assert.equal(seq, 1); },
        createAttachToken: async ({ id }) => { assert.equal(id, loginId); return { attach: 't'.repeat(32) }; },
        cancelTargetDiscovery: async () => {},
    });
    assert.equal((await f.call('chat-login')).terminalId, loginId);
    assert.equal(login.stopOnClose, true);
    assert.equal(timerRemoved, true);
    assert.equal(login.codingTimer, undefined);
    assert.equal(f.calls[0][1], 'input');
    assert.deepEqual(f.calls.find(([op]) => op === 'login')[1], { robot: 'robot', codingAgent: 'codex', directory: 'project' });
    assert.equal(f.calls.some(([op]) => ['launch', 'input', 'timer'].includes(op)), false);
    f.reply({ ok: true, id: 'other.default.agent', root: '.data/robots/other/terminal' });
    await assert.rejects(f.call('chat-login'), { code: 'CODING_SESSIONS_LOGIN', message: /prepare/ });
    f.reply({ ok: true, id: profile.id, root: '.data/robots/robot/terminal' });
    f.manager.discoverTargets = async () => { throw Object.assign(new Error('private provider error'), { code: 'WEBTTY_PROFILE_UNAVAILABLE' }); };
    await assert.rejects(f.call('chat-login'), { code: 'CODING_SESSIONS_LOGIN', message: 'Could not open the sign-in terminal. Try Sign in required again.' });
    assert.equal((await f.manager.authorize()).id, id, 'login failure does not invalidate the coding session');
});

test('a native-only terminal rejects every WebChat read and control before reaching its adapter', async () => {
    const f = fixture();
    f.session.codingPresentation = { surface: 'terminal', simultaneousViews: false };
    for (const action of ['chat-state', 'chat-send', 'chat-interrupt', 'chat-model-state', 'chat-model-set', 'chat-usage', 'chat-login']) {
        await assert.rejects(f.call(action, { text: 'do not send', model: 'do not change' }), { code: 'CODING_SESSIONS_INTERFACE_CONFLICT' });
    }
    assert.ok(f.calls.every(([operation]) => operation === 'authorize'));
});
