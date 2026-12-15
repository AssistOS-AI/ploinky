import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { marketplaceLifecycleRows, marketplaceSyncRow, routerInventoryBaseline } from './router-inventory.mjs';
import { assertRouterReferenceMaps, routerSourceReferenceErrors } from './router-source-references.mjs';

// The reviewed registry entries of the Marketplace handler, checked against the
// checkout bytes of that one file. Unlike the full drift check, this does not
// depend on any other Router source file.

const FILE = 'cli/server/authHandlers/marketplaceRoutes.js';
const readSource = file => fs.readFileSync(new URL(`../../../${file}`, import.meta.url));
const bytes = readSource(FILE);
const sha256 = createHash('sha256').update(bytes).digest('hex');

test('the two Restart and Reinstall rows resolve against the checkout bytes', () => {
    const rows = marketplaceLifecycleRows(readSource);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => row.id), ['marketplace-restart_agent.post', 'marketplace-reinstall_agent.post']);
    const lines = bytes.toString('utf8').split('\n');
    for (const row of rows) {
        assert.equal(row.sourceBlobSha256, sha256, row.id);
        const [file, line] = row.source.split(':');
        assert.equal(file, FILE, row.id);
        assert.equal(lines[Number(line) - 1]?.trim(), row.anchor, row.id);
    }
});

test('every registered row of the Marketplace handler matches the reviewed blob of the checkout bytes', () => {
    const rows = routerInventoryBaseline.filter(row => row.source.split(':')[0] === FILE);
    assert.equal(rows.length, 6);
    for (const row of rows) assert.deepEqual(routerSourceReferenceErrors(row, bytes), [], row.id);
});

test('the reviewed registry keeps every prior obligation and anchor', () => {
    assert.equal(assertRouterReferenceMaps(), true);
});

test('Sync Code is a browser administrator repository action bound to the reviewed dispatch', () => {
    const row = marketplaceSyncRow(readSource);
    assert.deepEqual([row.id, row.method, row.path, row.body], ['marketplace-sync_code.post', 'POST', '/api/marketplace/repos', { action: 'sync_code' }]);
    assert.deepEqual(row.expected, { anonymous: 'deny', selfRegistered: 'deny', user: 'deny', admin: 'allow' });
    assert.equal(row.sourceBlobSha256, sha256);
    const [file, line] = row.source.split(':');
    assert.equal(file, FILE);
    assert.equal(bytes.toString().split('\n')[Number(line) - 1].trim(), row.anchor);
    assert.throws(() => marketplaceSyncRow(() => Buffer.concat([bytes, Buffer.from('\n')])), /UNREVIEWED_MARKETPLACE_SYNC_SOURCE/);
});
