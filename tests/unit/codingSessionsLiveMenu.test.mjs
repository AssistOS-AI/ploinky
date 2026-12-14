import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { ListMenu } from '../../cli/utils/codingSessionsMenu.mjs';
import { folderSessionItems } from '../../cli/commands/codingSessionsCommand.js';

function fixture(t) {
    const input = new EventEmitter(), output = new EventEmitter(), rendered = [];
    Object.assign(input, { resume() {}, pause() {} });
    Object.assign(output, { columns: 120, rows: 20, write: text => { rendered.push(text); output.emit('draw', text); } });
    const menu = new ListMenu({ input, output });
    const watchdog = setTimeout(() => input.emit('data', Buffer.from('q')), 2000);
    t.after(() => { clearTimeout(watchdog); menu.close(); });
    return { input, output, rendered, menu };
}

test('only running processes get a live dot; exited processes show cleanup or saved history', () => {
    const row = { id: 'terminal', robotId: 'default', codingAgent: 'kiro', title: 'Task', status: 'detached' };
    assert.match(folderSessionItems({ running: [row] })[1].label, /^● /u);
    for (const closure of ['pending', 'unconfirmed']) {
        const item = folderSessionItems({ running: [{ ...row, status: 'exited', closure }] })[1];
        assert.equal(item.kind, 'closing');
        assert.doesNotMatch(item.label, /●/u);
    }
    const items = folderSessionItems({ running: [{ ...row, status: 'exited', closure: 'proven' }],
        sessions: [{ id: 'native', title: 'Task', robotId: 'default', codingAgent: 'kiro' }] });
    assert.deepEqual(items.map(item => item.kind), ['new', 'history']);
    assert.doesNotMatch(items[1].label, /●/u);
});

test('refresh preserves the selected conversation across reordering and returns its current stopped item', async t => {
    const f = fixture(t);
    const initial = [{ key: 'new', label: '+ New session' }, { key: 'a', label: '● A', kind: 'live' }];
    const saved = { key: 'a', label: 'Saved A', kind: 'history' };
    f.output.on('draw', text => {
        if (text.includes('Saved A')) setImmediate(() => f.input.emit('data', Buffer.from('k')));
    });
    const result = await f.menu.select({ items: initial }, { selected: 1, itemKey: item => item.key,
        actions: { k: 'kill' }, refreshMs: 1, load: async () => ({ items: [initial[0], { key: 'b', label: '● B' }, saved] }) });
    assert.equal(result.action, 'kill');
    assert.equal(result.index, 2);
    assert.equal(result.item, saved);
    assert.equal(result.item.kind, 'history');
});

test('when the selected process disappears, refresh selects New rather than a different process', async t => {
    const f = fixture(t);
    const fresh = { key: 'new', label: '+ New session' };
    f.output.on('draw', text => {
        if (text.includes('Updated B')) setImmediate(() => f.input.emit('data', Buffer.from('k')));
    });
    const result = await f.menu.select({ items: [fresh, { key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
        { selected: 1, itemKey: item => item.key, actions: { k: 'kill' }, refreshMs: 1,
            load: async () => ({ items: [fresh, { key: 'b', label: 'Updated B' }] }) });
    assert.equal(result.index, 0);
    assert.equal(result.item, fresh);
});

test('a late refresh cannot change the item selected for an action', async t => {
    const f = fixture(t), selected = { key: 'a', label: 'A' };
    let release, entered;
    const loading = new Promise(resolve => { entered = resolve; });
    const selection = f.menu.select({ items: [selected] }, { itemKey: item => item.key, actions: { k: 'kill' }, refreshMs: 1,
        load: () => { entered(); return new Promise(resolve => { release = resolve; }); } });
    await loading;
    f.input.emit('data', Buffer.from('k'));
    const result = await selection;
    const count = f.rendered.length;
    release({ items: [{ key: 'b', label: 'B' }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(result.item, selected);
    assert.equal(f.rendered.length, count);
    assert.equal(f.input.listenerCount('data'), 0);
});
