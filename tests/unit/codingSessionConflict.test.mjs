import assert from 'node:assert/strict';
import test from 'node:test';
import { showCodingConflict, showTerminalConflict } from '../../cli/server/webchat/codingSessionConflict.js';

class Element {
    children = []; listeners = new Map();
    append(...items) { this.children.push(...items); }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    async click() { return this.listeners.get('click')?.(); }
    showModal() { this.open = true; }
    close() { this.open = false; this.listeners.get('close')?.(); }
    focus() { this.focused = true; }
    remove() { this.removed = true; }
}
function fixture(t) {
    const previous = globalThis.document;
    const body = new Element();
    globalThis.document = { body, createElement: () => new Element() };
    t.after(() => { globalThis.document = previous; });
    const notice = new Element(), calls = [], popups = [];
    const openWindow = () => {
        const popup = { closed: false, close() { this.closed = true; },
            location: { replace: url => calls.push(url) } };
        popups.push(popup); return popup;
    };
    const error = { code: 'CODING_SESSIONS_INTERFACE_CONFLICT', message: 'Already open in Terminal.',
        conflict: { terminalId: 's'.repeat(32), surface: 'terminal' } };
    const show = request => showCodingConflict({ error, notice, dir: 'project', request,
        reopen: async () => calls.push('reopen') });
    return { body, notice, calls, error, show, openWindow, popups };
}
test('Kill it requires confirmation and only reopens after the exact session stop succeeds', async t => {
    const f = fixture(t);
    let release;
    assert.equal(f.show(async (...args) => { f.calls.push(args); await new Promise(resolve => { release = resolve; }); }), true);
    assert.deepEqual(f.calls, []);
    await f.notice.children[0].click();
    const dialog = f.body.children[0];
    assert.equal(dialog.open, true);
    const [cancel, confirm] = dialog.children[2].children;
    assert.equal(cancel.focused, true);
    const clicking = confirm.click();
    assert.deepEqual(f.calls[0][1], { action: 'kill', dir: 'project', id: 's'.repeat(32) });
    assert.equal(f.calls.includes('reopen'), false);
    release(); await clicking;
    assert.equal(f.calls.at(-1), 'reopen');
    assert.equal(dialog.removed, true);
});
test('cancel and rejected stops never relaunch or stop another session', async t => {
    const f = fixture(t);
    f.show(async () => { throw new Error('Stop unconfirmed'); });
    await f.notice.children[0].click();
    const first = f.body.children[0];
    await first.children[2].children[0].click();
    assert.equal(first.removed, true);
    assert.deepEqual(f.calls, []);
    await f.notice.children[0].click();
    await f.body.children[1].children[2].children[1].click();
    assert.equal(f.notice.textContent, 'Stop unconfirmed');
    assert.deepEqual(f.calls, []);
});

test('WebChat stops on one click without a dialog before resuming the same conversation in Terminal', async t => {
    const f = fixture(t), token = 'a'.repeat(32);
    f.error.conflict.surface = 'webchat';
    f.error.conflict.link = { conversation: 'native-session', robot: 'default', agent: 'kiro', dir: 'project' };
    let release;
    assert.equal(showTerminalConflict({ error: f.error, notice: f.notice,
        request: async (_url, body) => {
            f.calls.push(body);
            if (body.action === 'kill') await new Promise(resolve => { release = resolve; });
            return { ok: true, attach: token };
        }, openWindow: f.openWindow }), true);
    assert.equal(f.notice.children[0].textContent, 'Kill current session and open in Terminal');
    assert.deepEqual(f.calls, []);
    const switching = f.notice.children[0].click();
    assert.equal(f.body.children.length, 0);
    assert.equal(f.popups.length, 1, 'the terminal tab opens during the click, before stopping');
    await f.notice.children[0].click();
    assert.deepEqual(f.calls, [{ action: 'kill', dir: 'project', id: 's'.repeat(32) }]);
    release(); await switching;
    assert.deepEqual(f.calls.slice(1), [
        { action: 'launch', surface: 'terminal', dir: 'project', robot: 'default', codingAgent: 'kiro', resume: 'native-session' },
        `/webtty/#attach=${token}`,
    ]);
});

test('direct terminal switch preserves the selected supervised role', async t => {
    const f = fixture(t);
    f.error.conflict.surface = 'webchat';
    showTerminalConflict({ error: f.error, notice: f.notice,
        link: { pair: 'pair-id', role: 'worker', dir: 'project' },
        request: async (_url, body) => { f.calls.push(body); return { attach: 'b'.repeat(32) }; }, openWindow: f.openWindow });
    assert.deepEqual(f.calls, []);
    await f.notice.children[0].click();
    assert.deepEqual(f.calls[1], { action: 'open-role', surface: 'terminal', dir: 'project', id: 'pair-id', role: 'worker' });
});

test('terminal switch does not launch after failed cleanup or navigate with an invalid handoff', async t => {
    const f = fixture(t);
    f.error.conflict.surface = 'webchat';
    const link = { conversation: 'native-session', robot: 'default', agent: 'kiro', dir: 'project' };
    for (const failStop of [true, false]) {
        const calls = [];
        showTerminalConflict({ error: f.error, notice: f.notice, link,
            request: async (_url, body) => {
                calls.push(body.action);
                if (failStop) throw new Error('Stop unconfirmed');
                return { attach: 'invalid' };
            }, openWindow: () => ({ close() {}, location: { replace: () => assert.fail('Must not navigate') } }) });
        await f.notice.children.at(-1).click();
        assert.deepEqual(calls, failStop ? ['kill'] : ['kill', 'launch']);
        assert.equal(f.notice.textContent, failStop ? 'Stop unconfirmed' : 'Invalid terminal handoff.');
    }
});
