import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodingTerminal } from '../../cli/server/webchat/codingSessionConflict.js';

class Element {
    children = []; listeners = new Map(); attributes = new Map();
    append(...items) { this.children.push(...items); }
    before(item) { this.previous = item; }
    set textContent(value) { this.text = value; this.children = []; }
    get textContent() { return this.text || ''; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    contains(target) { return this === target || this.children.some(child => child.contains(target)); }
    focus() { this.focused = true; }
    click() { return this.listeners.get('click')?.({ preventDefault() {} }); }
}
function fixture(t, { simultaneousViews = false, blocked = false } = {}) {
    const previous = globalThis.document;
    const documentRef = Object.assign(new Element(), { createElement: () => new Element() });
    globalThis.document = documentRef;
    t.after(() => { globalThis.document = previous; });
    const button = new Element(), calls = [], popups = [];
    const link = { conversation: 'saved-session', robot: 'robot', agent: 'agent', dir: 'project' };
    const conflict = Object.assign(new Error('Conflict'), { code: 'CODING_SESSIONS_INTERFACE_CONFLICT',
        conflict: { surface: 'webchat', terminalId: 's'.repeat(32), link } });
    const windowRef = { open() {
        if (blocked) return null;
        const popup = { closed: false, document: { body: {} }, close() { this.closed = true; },
            location: { replace(url) { popup.url = url; } } };
        popups.push(popup); return popup;
    }, location: { assign() { assert.fail('WebChat must not navigate'); }, reload() { assert.fail('WebChat must not reload'); } } };
    const controller = createCodingTerminal({ button, documentRef, windowRef,
        sessionId: () => 's'.repeat(32), link: () => link, capabilities: () => ({ simultaneousViews }),
        request: async (url, body) => {
            calls.push({ url, body });
            if (url.endsWith('attach-tokens') && !simultaneousViews) throw conflict;
            return { attach: 't'.repeat(32) };
        } });
    const panel = controller.container.children[1], notice = panel.children[0];
    return { button, calls, popups, controller, panel, notice, documentRef };
}

test('exclusive sessions show the conflict below the button without opening a blank tab', async t => {
    const f = fixture(t);
    await f.button.click();
    assert.equal(f.button.previous, f.controller.container);
    assert.equal(f.panel.hidden, false);
    assert.equal(f.button.attributes.get('aria-expanded'), 'true');
    assert.equal(f.notice.textContent, 'This conversation is already open in WebChat. ');
    assert.equal(f.notice.children[0].textContent, 'Kill current session and open in Terminal');
    assert.equal(f.popups.length, 0);
    assert.equal(f.calls.length, 1);
    await f.notice.children[0].click();
    assert.equal(f.popups.length, 1);
    assert.equal(f.popups[0].opener, null);
    assert.equal(f.popups[0].url, `/webtty/#attach=${'t'.repeat(32)}`);
    assert.equal(f.panel.hidden, true);
    assert.deepEqual(f.calls.slice(1).map(call => call.body), [
        { action: 'kill', dir: 'project', id: 's'.repeat(32) },
        { action: 'launch', surface: 'terminal', dir: 'project', robot: 'robot', codingAgent: 'agent', resume: 'saved-session' },
    ]);
});

test('simultaneous sessions open a separate terminal tab without stopping WebChat', async t => {
    const f = fixture(t, { simultaneousViews: true });
    await f.button.click();
    assert.equal(f.calls.length, 1);
    assert.equal(f.popups[0].url, `/webtty/#attach=${'t'.repeat(32)}`);
    assert.equal(f.panel.hidden, true);
});

test('a blocked terminal popup never kills the current session', async t => {
    const f = fixture(t, { blocked: true });
    await f.button.click();
    await f.notice.children[0].click();
    assert.equal(f.calls.length, 1);
    assert.equal(f.notice.textContent, 'Allow popups to open the terminal.');
});

test('the conflict closes with Escape, an outside click or a second button click', async t => {
    const f = fixture(t);
    await f.button.click();
    f.documentRef.listeners.get('pointerdown')({ target: f.notice.children[0] });
    assert.equal(f.panel.hidden, false);
    f.documentRef.listeners.get('keydown')({ key: 'Escape' });
    assert.equal(f.panel.hidden, true);
    assert.equal(f.button.focused, true);
    await f.button.click();
    await f.button.click();
    assert.equal(f.panel.hidden, true);
    await f.button.click();
    f.documentRef.listeners.get('pointerdown')({ target: new Element() });
    assert.equal(f.panel.hidden, true);
});
