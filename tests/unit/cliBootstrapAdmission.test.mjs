import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { BOX_MARKER_CONTENT, BOX_MARKER_PATH } from '../../ploinky-box/constants.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-bootstrap-admission-'));
const anchor = path.join(root, '.ploinky');
const data = path.join(anchor, 'data');
const install = path.join(root, 'install');
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(install, 'node_modules', 'mcp-sdk'), { recursive: true });
process.env.PLOINKY_WORKSPACE_ROOT = root;
process.env.PLOINKY_ROOT = install;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { runCoreCli } = await import('../../cli/main.js');
const { readCurrentIdentity } = await import('../../cli/utils/runtime/admission/state.mjs');
const { isInsideBox } = await import('../../ploinky-box/lib/boxMarker.mjs');
const { acquireReservation, markReservationRecoveryIfForeign } = await import('../../cli/utils/runtime/mutationAdmission.mjs');

function observe(t) {
    const warnings = t.mock.method(console, 'warn', () => {});
    const output = t.mock.method(console, 'log', () => {});
    return {
        warnings,
        showsProfile: () => output.mock.calls.some(call => String(call.arguments[0]).startsWith('Current profile:')),
        assertSkipped(code) {
            assert.equal(warnings.mock.callCount(), 1);
            assert.match(warnings.mock.calls[0].arguments[0], new RegExp(code));
            assert.equal(fs.existsSync(path.join(anchor, 'ploinky_history')), false);
        },
    };
}

test('an ordinary command warns once and continues after the bootstrap admission deadline', async t => {
    const observed = observe(t);
    const lock = path.join(data, 'admission.lock');
    const record = JSON.stringify({ ...readCurrentIdentity(), boxGeneration: null, nonce: '1'.repeat(32) });
    fs.writeFileSync(lock, record, { flag: 'wx', mode: 0o600 });
    t.after(() => fs.unlinkSync(lock));
    await runCoreCli(['profile', 'show']);
    observed.assertSkipped('PLOINKY_ADMISSION_LOCK_TIMEOUT');
    assert.equal(observed.showsProfile(), true);
    assert.equal(fs.readFileSync(lock, 'utf8'), record);
});

test('an in-Box root reader warns once and continues when the workspace belongs to the Box user', async t => {
    const marker = path.join(root, 'box-marker');
    fs.writeFileSync(marker, BOX_MARKER_CONTENT);
    const stat = fs.lstatSync;
    const read = fs.readFileSync;
    t.mock.method(process, 'getuid', () => 0);
    t.mock.method(fs, 'lstatSync', (target, ...args) => {
        const observed = stat(target === BOX_MARKER_PATH ? marker : target, ...args);
        if (target === anchor || target === data) observed.uid = 1000;
        return observed;
    });
    t.mock.method(fs, 'readFileSync', (target, ...args) => read(target === BOX_MARKER_PATH ? marker : target, ...args));
    assert.equal(isInsideBox(), true);
    const observed = observe(t);
    await assert.rejects(runCoreCli(['profile', 'show'], { agentLibBranchPolicy: { fallback: 'fail', branch: 'pinned' } }),
        { code: 'PLOINKY_ADMISSION_STATE_INVALID' });
    assert.equal(observed.warnings.mock.callCount(), 0);
    assert.equal(observed.showsProfile(), false);
    await runCoreCli(['profile', 'show']);
    observed.assertSkipped('PLOINKY_ADMISSION_STATE_INVALID');
    assert.equal(observed.showsProfile(), true);
    assert.equal(fs.existsSync(path.join(data, 'admission.lock')), false);
});

test('bootstrap leaves reads available and profile writes fenced by a reservation or recovery barrier', async t => {
    const observed = observe(t);
    await acquireReservation({ kind: 'workflow', runId: 'bootstrap-barrier' });
    for (const reason of ['reserved', 'recovery-required']) {
        if (reason === 'recovery-required') markReservationRecoveryIfForeign({ reason: 'stop' });
        await runCoreCli(['profile', 'show']);
        await assert.rejects(runCoreCli(['profile', 'default']), { code: 'PLOINKY_WORKSPACE_MUTATION_RESERVED', reason });
        assert.equal(observed.warnings.mock.callCount(), 0);
        assert.equal(observed.showsProfile(), true);
        assert.equal(fs.existsSync(path.join(anchor, 'profile')), false);
    }
});
