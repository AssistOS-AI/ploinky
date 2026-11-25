import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runWriterOperation } from '../../cli/utils/editableRepos/writer.mjs';

const data = value => Buffer.from(value).toString('base64');
const file = value => ({ type: 'file', data: data(value), mode: 0o644 });

test('writer uses Linux fd-relative helper or refuses the platform', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-writer-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const checkout = path.join(root, 'checkout');
    const operationStore = path.join(root, 'protected');
    fs.mkdirSync(checkout);
    fs.mkdirSync(operationStore);
    fs.writeFileSync(path.join(checkout, 'file'), 'old');
    const args = { workspace: root, checkout, operationStore, request: { version: 1, operationId: 'a'.repeat(32), kind: 'apply',
        path: data('file'), before: file('old'), after: file('new') } };
    if (process.platform !== 'linux') {
        assert.throws(() => runWriterOperation(args), /writer_requires_linux/);
        assert.equal(fs.readFileSync(path.join(checkout, 'file'), 'utf8'), 'old');
        return;
    }
    const result = runWriterOperation(args);
    assert.deepEqual(result, { exit: 0, code: 'applied' });
    assert.equal(fs.readFileSync(path.join(checkout, 'file'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(operationStore, 'a'.repeat(32), 'backup'), 'utf8'), 'old');
});

test('explicit recovery retains the before-image while a parent is missing, then restores it', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-recover-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const checkout = path.join(root, 'checkout');
    const operationStore = path.join(root, 'protected');
    const operationId = 'b'.repeat(32);
    const op = path.join(operationStore, operationId);
    fs.mkdirSync(checkout);
    fs.mkdirSync(op, { recursive: true });
    const original = { version: 1, operationId, kind: 'apply', checkoutPath: data('checkout'), path: data('missing/file'),
        before: { ...file('original'), mode: 0o755, actualMode: 0o751 }, after: file('new') };
    fs.writeFileSync(path.join(op, 'request.json'), JSON.stringify(original));
    fs.writeFileSync(path.join(op, 'before.json'), JSON.stringify(original.before));
    fs.writeFileSync(path.join(op, 'journal.jsonl'), `${JSON.stringify({ event: 'recovery_required' })}\n`);
    const args = { workspace: root, checkout, operationStore, request: { version: 1, operationId, kind: 'recover' } };
    if (process.platform !== 'linux') {
        assert.throws(() => runWriterOperation(args), /writer_requires_linux/);
        return;
    }
    for (let count = 0; count < 2; count++) {
        assert.equal(runWriterOperation(args).undo, 'incomplete');
        assert.equal(JSON.parse(fs.readFileSync(path.join(op, 'before.json'))).data, data('original'));
    }
    fs.rmdirSync(checkout);
    assert.equal(runWriterOperation(args).undo, 'incomplete');
    fs.mkdirSync(checkout);
    fs.mkdirSync(path.join(checkout, 'missing'));
    assert.deepEqual(runWriterOperation(args), { exit: 0, code: 'recovered' });
    const restored = path.join(checkout, 'missing', 'file');
    assert.equal(fs.readFileSync(restored, 'utf8'), 'original');
    assert.equal(fs.statSync(restored).mode & 0o777, 0o751);
});

test('writer preserves a foreign temporary name and leaves a recovery record', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-foreign-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const checkout = path.join(root, 'checkout');
    const operationStore = path.join(root, 'protected');
    fs.mkdirSync(checkout);
    fs.mkdirSync(operationStore);
    fs.writeFileSync(path.join(checkout, 'file'), 'old');
    const operationId = 'c'.repeat(32);
    const foreign = path.join(checkout, `.ploinky-tmp-${operationId}`);
    fs.writeFileSync(foreign, 'foreign');
    const args = { workspace: root, checkout, operationStore, request: { version: 1, operationId, kind: 'apply',
        path: data('file'), before: file('old'), after: file('new') } };
    if (process.platform !== 'linux') {
        assert.throws(() => runWriterOperation(args), /writer_requires_linux/);
        return;
    }
    const result = runWriterOperation(args);
    assert.equal(result.exit, 4);
    assert.equal(result.undo, 'unverified');
    assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
    assert.equal(fs.readFileSync(path.join(checkout, 'file'), 'utf8'), 'old');
    assert.ok(fs.existsSync(path.join(operationStore, operationId, 'before.json')));
});
