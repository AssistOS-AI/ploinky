import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveCodingChatLink } from '../../cli/server/webtty/codingChatLink.mjs';
import { codingChatLink, codingChatOpenRequest, codingChatUrl, codingChatLinkFromUrl } from '../../cli/server/webchat/codingChatLink.js';
import { isCodingChatPage } from '../../cli/server/webtty/codingChatRoute.mjs';
import { writeStore, storePath } from '../../cli/utils/supervisedSessions.mjs';

const profile = ['robot.default.agent.p-observation', 'robot', 'agent'];
const nativeLink = { conversation: 'saved-native-id', robot: 'robot', agent: 'agent', dir: 'project' };

test('saved links resume the exact conversation without putting terminal IDs or credentials in the URL', () => {
    assert.deepEqual(codingChatLink({ ...nativeLink, session: 'temporary', attach: 'credential' }), nativeLink);
    assert.deepEqual(codingChatOpenRequest(nativeLink), {
        action: 'launch', surface: 'webchat', dir: 'project', robot: 'robot', codingAgent: 'agent', resume: 'saved-native-id',
    });
    for (const change of [{ conversation: '' }, { robot: '' }, { agent: '../agent' }, { dir: '../other' }, { pair: 'pair-id' }]) {
        assert.equal(codingChatLink({ ...nativeLink, ...change }), null);
    }
    const pair = { pair: 'saved-pair', role: 'worker', dir: 'project' };
    assert.deepEqual(codingChatLink(pair), pair);
    assert.deepEqual(codingChatOpenRequest(pair), { action: 'open-role', surface: 'webchat', dir: 'project', id: 'saved-pair', role: 'worker' });
    assert.equal(codingChatLink({ ...pair, role: 'other' }), null);
    for (const link of [nativeLink, pair, { ...nativeLink, dir: 'folder with spaces/#&?' }]) {
        const url = new URL(codingChatUrl(link), 'http://localhost:8080');
        assert.equal(url.pathname, '/webchat');
        assert.equal(url.searchParams.get('sessionId'), link.conversation || link.pair);
        assert.equal(isCodingChatPage(url), true);
        assert.deepEqual(codingChatLinkFromUrl(url), link);
    }
    assert.equal(isCodingChatPage(new URL('http://localhost/webchat?dir=project&agent=copilot&sessionId=saved')), false);
    assert.deepEqual(codingChatLinkFromUrl(new URL(`http://localhost/webtty/chat/#${new URLSearchParams(nativeLink)}`)), nativeLink);
});

test('known launch identities produce stable links without catalog reads', async () => {
    const session = { id: 'temporary', codingNativeSessionId: nativeLink.conversation };
    const link = await resolveCodingChatLink({ manager: {}, session, profile, dir: 'project', state: {}, events: [],
        api: () => { throw new Error('No catalog read expected'); } });
    assert.deepEqual(link, nativeLink);
});

test('agent-assigned IDs are confirmed with ALA catalogs and bind the live process for later reuse', async () => {
    const session = { id: 'temporary' }, state = {}, record = { session };
    let bound;
    const manager = { codingTimers: { records: new Map([[session.id, record]]), bind: (target, id) => { bound = [target, id]; } } };
    const input = { manager, session, state, profile, dir: 'project', events: [
        { type: 'prompt', sessionId: nativeLink.conversation }, { type: 'tool', sessionId: 'untrusted' },
    ], api: async (operation, body) => {
        assert.equal(operation, 'history');
        assert.deepEqual(body, { robot: 'robot', codingAgent: 'agent', directory: 'project' });
        return { sessions: [{ id: nativeLink.conversation }] };
    } };
    assert.deepEqual(await resolveCodingChatLink(input), nativeLink);
    assert.deepEqual(bound, [record, nativeLink.conversation]);
    assert.equal(session.codingNativeSessionId, nativeLink.conversation);
    const missing = await resolveCodingChatLink({ ...input, state: {}, session: {}, manager: {}, api: async () => ({ sessions: [] }) });
    assert.equal(missing, null);
    const ambiguous = await resolveCodingChatLink({ ...input, state: {}, session: {}, manager: {},
        events: ['first', 'second'].map(sessionId => ({ type: 'prompt', sessionId })),
        api: async () => ({ sessions: [{ id: 'first' }, { id: 'second' }] }) });
    assert.equal(ambiguous, null);
});

test('supervised links preserve the pair and role instead of relaunching an independent conversation', async t => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-chat-links-'));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspaceRoot, '.ploinky'));
    const role = terminalId => ({ robotId: 'robot', codingAgent: 'agent', terminalId, nativeSessionId: 'saved-native-id' });
    writeStore(storePath(workspaceRoot), { version: 1, sessions: [{ id: 'saved-pair', folder: path.join(workspaceRoot, 'project'),
        supervisor: role('supervisor-terminal'), worker: role('worker-terminal') }] });
    for (const name of ['supervisor', 'worker']) {
        const link = await resolveCodingChatLink({ manager: { workspaceRoot }, session: { id: `${name}-terminal`, codingNativeSessionId: 'saved-native-id' },
            state: {}, profile, dir: 'project', events: [] });
        assert.deepEqual(link, { pair: 'saved-pair', role: name, dir: 'project' });
    }
});

test('an untouched session publishes its durable launch ID without waiting for a native conversation', async () => {
    const observation = '00000000-0000-0000-0000-000000000001';
    const pending = `pending-${observation}`;
    const link = await resolveCodingChatLink({ manager: {}, session: {}, state: {},
        profile: [...profile, observation], dir: 'project', events: [], api: async operation => {
            assert.equal(operation, 'index');
            return { sessions: [{ id: 'other', robotId: 'another-robot', codingAgent: 'agent', launchIds: [observation] },
                { id: pending, robotId: 'robot', codingAgent: 'agent', launchIds: [observation], nativePending: true }] };
        } });
    assert.deepEqual(link, { ...nativeLink, conversation: pending });
    assert.equal(codingChatOpenRequest(link).resume, pending);
});

test('a cached empty-session link still binds the native conversation after its first prompt', async () => {
    const session = { id: 'terminal' }, record = { session };
    const state = { link: { ...nativeLink, conversation: 'pending-launch' }, linkPending: true };
    let bound;
    const manager = { codingTimers: { records: new Map([[session.id, record]]), bind: (_record, id) => { bound = id; } } };
    const result = await resolveCodingChatLink({ manager, session, state, profile, dir: 'project',
        events: [{ type: 'prompt', sessionId: nativeLink.conversation }],
        api: async () => ({ sessions: [{ id: nativeLink.conversation }] }) });
    assert.deepEqual(result, nativeLink);
    assert.equal(bound, nativeLink.conversation);
    assert.equal(state.linkPending, false);
});
