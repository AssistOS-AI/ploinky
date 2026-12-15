import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { routerInventory, routerInventoryHistorical } from './router-inventory.mjs';
import { buildLiveSessionsRouterInventory, assertLiveSessionsRouterInventory } from './router-live-sessions-inventory.mjs';

const bytes = fs.readFileSync(new URL('../../../cli/server/handlers/webtty.js', import.meta.url));

test('current Live Sessions inventory preserves historical checks and explicitly adds five administrator routes', () => {
    assert.equal(routerInventoryHistorical.length, 128);
    assert.equal(routerInventory.length, 139);
    assert.equal(routerInventory.at(-6).id, 'marketplace-sync_code.post');
    const liveSessions = routerInventory.slice(0, -6);
    assert.equal(liveSessions.length, 133);
    assert.equal(assertLiveSessionsRouterInventory(liveSessions, routerInventoryHistorical, bytes), true);
    for (const id of ['webtty-live-sessions.get', 'webtty-attach-token.post', 'webtty-attachment.post',
        'webtty-close-policy.post', 'webtty-close-intents.post']) {
        const row = routerInventory.find(row => row.id === id);
        assert.ok(row);
        const line = Number(row.source.split(':')[1]);
        assert.ok(bytes.toString().split('\n')[line - 1].includes(row.anchor));
        assert.deepEqual(row.expected, { anonymous: 'deny', selfRegistered: 'deny', user: 'deny', admin: 'allow' });
        assert.throws(() => assertLiveSessionsRouterInventory(liveSessions.filter(row => row.id !== id), routerInventoryHistorical, bytes), /LIVE_SESSIONS_CONTRACT_DRIFT/);
        assert.throws(() => assertLiveSessionsRouterInventory(liveSessions.map(row => row.id === id
            ? { ...row, expected: { ...row.expected, user: 'allow' } } : row), routerInventoryHistorical, bytes), /LIVE_SESSIONS_CONTRACT_DRIFT/);
    }
    assert.throws(() => buildLiveSessionsRouterInventory(routerInventoryHistorical.slice(1), bytes), /MISSING_ROUTER_OBLIGATION/);
    assert.throws(() => buildLiveSessionsRouterInventory(routerInventoryHistorical, Buffer.concat([bytes, Buffer.from('\n')])), /UNREVIEWED_LIVE_SESSIONS_SOURCE/);
    for (const id of ['webtty-create.post', 'webtty-stream.get', 'webtty-input.post', 'webtty-resize.post', 'webtty-delete.delete']) {
        assert.throws(() => assertLiveSessionsRouterInventory(liveSessions.map(row => row.id === id ? { ...row, notes: 'weakened' } : row),
            routerInventoryHistorical, bytes), /LIVE_SESSIONS_CONTRACT_DRIFT/);
    }
});

test('canary status admits only the local CLI administrator on the control host', () => {
    const row = routerInventory.at(-5);
    assert.equal(row.id, 'canary-status.get');
    assert.equal(row.method, 'GET');
    assert.equal(row.path, '/api/router/canary/status');
    assert.deepEqual(row.expected, { anonymous: 'deny', selfRegistered: 'deny', user: 'deny', admin: 'deny', localCliAdmin: 'allow' });
    const [file, line] = row.source.split(':');
    assert.equal(file, 'cli/server/RoutingServer.js');
    const source = fs.readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
    assert.equal(source.split('\n')[Number(line) - 1].trim(), row.anchor);
});

test('Marketplace restart and reinstall are administrator rows pinned to the reviewed dispatch', () => {
    const rows = routerInventory.slice(-4, -2);
    assert.deepEqual(rows.map(row => [row.id, row.method, row.path, row.body]), [
        ['marketplace-restart_agent.post', 'POST', '/api/marketplace/agents', { action: 'restart_agent' }],
        ['marketplace-reinstall_agent.post', 'POST', '/api/marketplace/agents', { action: 'reinstall_agent' }],
    ]);
    for (const row of rows) {
        assert.deepEqual(row.expected, { anonymous: 'deny', selfRegistered: 'deny', user: 'deny', admin: 'allow' });
        const [file, line] = row.source.split(':');
        const source = fs.readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
        assert.equal(source.split('\n')[Number(line) - 1].trim(), row.anchor);
    }
});

test('the private process inventory is two private rows pinned to the reviewed planner statement', () => {
    const rows = routerInventory.slice(-2);
    assert.deepEqual(rows.map(row => [row.id, row.method, row.path]), [
        ['private-workspace-processes.get', 'GET', '/api/edge/workspace-processes?follow=1'],
        ['private-workspace-processes.post', 'POST', '/api/edge/workspace-processes'],
    ]);
    for (const row of rows) {
        assert.deepEqual(row.expected, { anonymous: 'deny', selfRegistered: 'deny', user: 'deny', admin: 'deny' });
        assert.match(row.notes, /routerAccess\.workspaceProcesses/);
        const [file, line] = row.source.split(':');
        assert.equal(file, 'cli/server/edgeRoutePlan.js');
        const source = fs.readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
        assert.equal(source.split('\n')[Number(line) - 1].trim(), row.anchor);
    }
    assert.ok(!routerInventoryHistorical.some(row => row.id.startsWith('private-workspace-processes')), 'not part of the reviewed prior inventories');
});
