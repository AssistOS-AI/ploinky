import assert from 'node:assert/strict';
import test from 'node:test';
import { createSyncConsent } from '../../cli/server/authHandlers/marketplaceSyncConsent.mjs';

const request = { action: 'sync_code', name: 'Repo', sourceId: 'a'.repeat(64) };
const preview = { status: 'stash_required', branch: 'main', incoming: 2, fingerprint: 'b'.repeat(64) };

test('only an exact catalog identity can request a sync, with no browser-supplied path, ref, or stash flag', () => {
    const { prepare } = createSyncConsent();
    for (const bad of [{ name: '' }, { name: '../elsewhere' }, { name: '.' }, { name: ' Repo' }, { name: 'a'.repeat(256) },
        { sourceId: '' }, { sourceId: null }, { path: '/tmp' }, { stash: true }, { url: 'https://example.test' },
        { branch: 'other' }, { expectedFingerprint: preview.fingerprint }]) {
        assert.throws(() => prepare({ ...request, ...bad }, 'A'), { code: 'invalid_sync_request' });
    }
    assert.throws(() => prepare(request, null), { status: 403 });
    assert.deepEqual(prepare(request, 'A'), request);
});

test('confirmation binds the caller, exact case-sensitive repository and source, fingerprint and lifetime, once', () => {
    let now = 100;
    const { prepare, finish } = createSyncConsent({ now: () => now, ttlMs: 200, limit: 2 });
    const issue = () => {
        const response = finish(request, 'A', { ...preview, privateValue: 'private' });
        assert.deepEqual(Object.keys(response).sort(), ['branch', 'confirmation', 'incoming', 'name', 'status']);
        return { ...request, confirmation: response.confirmation };
    };
    const first = issue();
    const refused = { code: 'sync_stale_confirmation' };
    assert.throws(() => prepare(first, 'B'), refused);
    assert.throws(() => prepare({ ...first, name: 'repo' }, 'A'), refused);
    assert.throws(() => prepare({ ...first, sourceId: 'c'.repeat(64) }, 'A'), refused);
    assert.deepEqual(prepare(first, 'A'), { ...request, expectedFingerprint: preview.fingerprint, expiresAt: 300 });
    assert.throws(() => prepare(first, 'A'), refused);
    const expired = issue();
    now = 300;
    assert.throws(() => prepare(expired, 'A'), refused);
    const oldest = issue();
    issue();
    issue();
    assert.throws(() => prepare(oldest, 'A'), refused);
});

test('sync responses project only verified outcomes and safe stash recovery information', () => {
    const { finish } = createSyncConsent();
    const privateData = { path: '/private', stderr: 'secret' };
    for (const result of [null, { status: 'success' }, { ...preview, incoming: 0 }, { ...preview, fingerprint: 'fake' }]) {
        assert.throws(() => finish(request, 'A', result), { code: 'sync_update_failed' });
    }
    assert.throws(() => finish(request, 'A', {
        status: 'failed', code: 'RESTORE_CONFLICT', advanced: true, stashId: 'a'.repeat(40), ...privateData,
    }), error => {
        assert.equal(error.code, 'sync_restore_conflict');
        assert.match(error.message, /advanced.*stash.*aaaaaaaaaaaa/);
        assert.doesNotMatch(error.message, /private|secret/);
        return true;
    });
    assert.deepEqual(finish(request, 'A', { status: 'current', ...privateData }), { name: request.name, status: 'current' });
});
