import assert from 'node:assert/strict';
import test from 'node:test';
import { requireCodingSurface } from '../../cli/server/webtty/codingSessionPresentation.mjs';

const session = () => ({ id: 's'.repeat(32), cwdRelative: 'project', codingNativeSessionId: 'original',
    profile: { provider: 'provider', id: 'robot.default.agent.p-00000000-0000-0000-0000-000000000000' } });
for (const source of ['terminal', 'webchat']) {
    test(`exclusive ${source} sessions refuse the other view without stopping or starting a process`, async () => {
        const active = session(), calls = [];
        const manager = { homeProfiles: { callCodingSession: async request => {
            calls.push(request); return { ok: true, surface: source, simultaneousViews: false };
        } } };
        await requireCodingSurface(manager, {}, {}, active, source);
        const destination = source === 'terminal' ? 'webchat' : 'terminal';
        await assert.rejects(requireCodingSurface(manager, {}, {}, active, destination), error => {
            assert.equal(error.code, 'CODING_SESSIONS_INTERFACE_CONFLICT');
            assert.equal(error.conflict.terminalId, active.id);
            assert.equal(error.conflict.surface, source);
            assert.equal(error.conflict.link.conversation, 'original');
            return true;
        });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].operation, 'presentation');
        assert.deepEqual(calls[0].body, { robot: 'robot', codingAgent: 'agent', directory: 'project', observationId: '00000000-0000-0000-0000-000000000000' });
    });
}
test('native adapters supporting both views allow either interface on the same process', async () => {
    const active = session();
    const manager = { homeProfiles: { callCodingSession: async () => ({ ok: true, surface: 'terminal', simultaneousViews: true }) } };
    await requireCodingSurface(manager, {}, {}, active, 'webchat');
    await requireCodingSurface(manager, {}, {}, active, 'terminal');
});
test('missing or malformed provider capabilities never grant an interface or enter the cache', async () => {
    for (const result of [{}, { ok: true, surface: 'other', simultaneousViews: true }, { ok: true, surface: 'terminal' }]) {
        const active = session();
        await assert.rejects(requireCodingSurface({ homeProfiles: { callCodingSession: async () => result } }, {}, {}, active, 'webchat'));
        assert.equal(active.codingPresentation, undefined);
    }
});
