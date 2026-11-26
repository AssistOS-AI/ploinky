import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

let readHead;
test.beforeEach(async () => {
    ({ readCheckoutHeadSnapshot: readHead } = await import('../../cli/commands/agentUpdate/planningHeadRead.mjs'));
});

const hash = bytes => createHash('sha1').update(bytes).digest();
const int32 = value => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
};

function object(type, bytes) {
    const data = Buffer.from(bytes);
    const raw = Buffer.concat([Buffer.from(`${type} ${data.length}\0`), data]);
    return { type, data, oid: hash(raw).toString('hex'), encoded: deflateSync(raw) };
}

function tree(entries) {
    return object('tree', Buffer.concat(entries.map(([mode, name, child]) =>
        Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(child.oid, 'hex')]))));
}

function sample() {
    const base = object('blob', '{"container":"base"}');
    const modified = object('blob', '{"container":"next"}');
    const manifest = object('blob', '{"container":"last"}');
    const executable = object('blob', 'fixture script');
    const excluded = tree([['100644', 'ignored', executable]]);
    const liveAgent = tree([['100644', 'manifest.json', manifest], ['40000', 'node_modules', excluded],
        ['100755', 'script', executable]]);
    const expectedAgent = tree([['100644', 'manifest.json', manifest], ['100755', 'script', executable]]);
    const source = tree([['40000', '.roboteam', excluded], ['40000', 'alpha', liveAgent]]);
    const expected = tree([['40000', 'alpha', expectedAgent]]);
    const commit = object('commit', `tree ${source.oid}\nauthor Test <test@example.invalid> 1 +0000\n`
        + 'committer Test <test@example.invalid> 1 +0000\n\nFixture\n');
    return { base, modified, manifest, executable, excluded, liveAgent, source, expected, commit,
        entry: { path: '/fixture', agentFolders: ['alpha'] } };
}

function packHeader(type, size) {
    let first = type * 16 + size % 16;
    size = Math.floor(size / 16);
    const bytes = [];
    while (size) {
        bytes.push(first | 128);
        first = size % 128;
        size = Math.floor(size / 128);
    }
    return Buffer.from([...bytes, first]);
}

function offsetDistance(distance) {
    const bytes = [distance % 128];
    while (distance >= 128) {
        distance = Math.floor(distance / 128) - 1;
        bytes.unshift(128 + distance % 128);
    }
    return Buffer.from(bytes);
}

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function packedFixture(records, { indexVersion = 2 } = {}) {
    const actual = [];
    const offsets = new Map();
    const types = { commit: 1, tree: 2, blob: 3 };
    let offset = 12;
    for (const { data, oid, type, delta } of records) {
        const chunks = [];
        let bytes = data;
        if (delta) {
            const { base, style, patch } = delta;
            bytes = Buffer.concat([Buffer.from([base.data.length, data.length]), patch]);
            chunks.push(packHeader(style, bytes.length));
            const distance = offset - offsets.get(base.oid);
            chunks.push(style === 6 ? offsetDistance(distance) : Buffer.from(base.oid, 'hex'));
        } else chunks.push(packHeader(types[type], bytes.length));
        const encoded = Buffer.concat([...chunks, deflateSync(bytes)]);
        offsets.set(oid, offset);
        actual.push({ oid, offset, encoded });
        offset += encoded.length;
    }
    const pack = Buffer.concat([Buffer.from('PACK'), int32(2), int32(actual.length), ...actual.map(item => item.encoded)]);
    const checksum = hash(pack);
    const packName = `pack-${checksum.toString('hex')}`;
    const order = [...actual].sort((a, b) => a.oid.localeCompare(b.oid));
    const fanout = Array.from({ length: 256 }, (_, byte) => int32(order.filter(item => parseInt(item.oid.slice(0, 2), 16) <= byte).length));
    const names = order.map(item => Buffer.from(item.oid, 'hex'));
    const packedIndex = indexVersion === 2
        ? [Buffer.from([0xff, 0x74, 0x4f, 0x63]), int32(2), ...fanout, ...names,
            ...order.map(item => int32(crc32(item.encoded))), ...order.map(item => int32(item.offset))]
        : [...fanout, ...order.flatMap((item, index) => [int32(item.offset), names[index]])];
    const index = Buffer.concat([...packedIndex, checksum]);
    return { name: packName, pack: Buffer.concat([pack, checksum]), index: Buffer.concat([index, hash(index)]) };
}

function filesFor({ loose = [], packed = [] }) {
    return (_checkout, fn) => fn({
        readLoose: oid => loose.find(item => item.oid === oid)?.encoded || null,
        listPacks: () => packed.map(item => item.name),
        readIndex: name => packed.find(item => item.name === name).index,
        withPack: (name, read) => {
            const { pack } = packed.find(item => item.name === name);
            return read({ size: pack.length, read: (offset, length) => pack.subarray(offset, offset + length) });
        },
    });
}

function assertProjection(source, snapshot) {
    assert.equal(snapshot.commit, source.commit.oid);
    assert.equal(snapshot.projectedTree, source.expected.oid);
    assert.deepEqual(snapshot.entries.map(item => [String(item.path), item.mode]), [
        ['alpha/manifest.json', '100644'], ['alpha/script', '100755'],
    ]);
    assert.deepEqual(snapshot.readBlob(snapshot.entries[0]), source.manifest.data);
}

test('cold loose HEAD produces the canonical projection from verified bytes', () => {
    const source = sample();
    const loose = [source.commit, source.source, source.liveAgent, source.manifest];
    assertProjection(source, readHead(source.entry, source.commit.oid, filesFor({ loose })));
    loose[0] = { ...source.commit, encoded: source.manifest.encoded };
    assert.throws(() => readHead(source.entry, source.commit.oid, filesFor({ loose })), { code: 'checkout_objects_uninspectable' });
});

test('cold packed HEAD resolves verified OFS_DELTA and REF_DELTA chain in v1 and v2 indices', () => {
    const source = sample();
    const patch = word => Buffer.concat([Buffer.from([0x90, 14, 4]), Buffer.from(word), Buffer.from([0x91, 18, 2])]);
    const modified = { ...source.modified, delta: { base: source.base, style: 7, patch: patch('next') } };
    const manifest = { ...source.manifest, delta: { base: modified, style: 6, patch: patch('last') } };
    for (const indexVersion of [1, 2]) {
        const packed = [packedFixture([source.base, modified, source.commit, source.source, source.liveAgent,
            manifest, source.executable], { indexVersion })];
        assertProjection(source, readHead(source.entry, source.commit.oid, filesFor({ packed })));
    }
});

test('cold packed HEAD refuses forged object bytes and malformed pack indices', () => {
    const source = sample();
    const forged = { ...source.manifest, data: source.modified.data };
    const pack = packedFixture([source.commit, source.source, source.liveAgent, forged]);
    const snapshot = readHead(source.entry, source.commit.oid, filesFor({ packed: [pack] }));
    assert.throws(() => snapshot.readBlob(snapshot.entries[0]), { code: 'checkout_objects_uninspectable' });
    pack.index[10] ^= 1;
    assert.throws(() => readHead(source.entry, source.commit.oid, filesFor({ packed: [pack] })), { code: 'checkout_objects_uninspectable' });
});

test('filesystem HEAD reader requires pinned descriptor paths and refuses alternates', t => {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-cold-head-'));
    t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
    const source = sample();
    const entry = { ...source.entry, path: checkout };
    const objects = path.join(checkout, '.git', 'objects');
    const packDir = path.join(objects, 'pack');
    fs.mkdirSync(packDir, { recursive: true });
    const pack = packedFixture([source.commit, source.source, source.liveAgent, source.manifest]);
    fs.writeFileSync(path.join(packDir, `${pack.name}.pack`), pack.pack);
    fs.writeFileSync(path.join(packDir, `${pack.name}.idx`), pack.index);
    if (process.platform !== 'linux') {
        assert.throws(() => readHead(entry, source.commit.oid), { code: 'capture_requires_linux' });
        return;
    }
    const inventory = () => Object.fromEntries(fs.readdirSync(checkout, { recursive: true, withFileTypes: true })
        .filter(item => item.isFile()).map(item => {
            const file = path.join(item.parentPath, item.name);
            return [path.relative(checkout, file), hash(fs.readFileSync(file)).toString('hex')];
        }));
    const before = inventory();
    assertProjection(source, readHead(entry, source.commit.oid));
    assert.deepEqual(inventory(), before);
    fs.mkdirSync(path.join(objects, 'info'));
    fs.symlinkSync(path.join(checkout, 'unused'), path.join(objects, 'info', 'alternates'));
    assert.throws(() => readHead(entry, source.commit.oid), { code: 'checkout_metadata_uninspectable' });
});
