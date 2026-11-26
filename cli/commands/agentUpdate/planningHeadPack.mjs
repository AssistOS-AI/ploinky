import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { planningError } from './planningSnapshots.mjs';

// Match the existing live capture's file size bound and allow the zlib envelope.
export const MAX_GIT_OBJECT_BYTES = 256 * 1024 * 1024;
export const MAX_GIT_ENCODED_BYTES = MAX_GIT_OBJECT_BYTES + MAX_GIT_OBJECT_BYTES / 1024;
const MAX_PACK_BYTES = 4 * 1024 * 1024 * 1024;
const SHA_BYTES = 20;
const FANOUT_BYTES = 256 * 4;
const MAGIC_V2 = 0xff744f63;
const types = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' };
const fail = () => planningError('checkout_objects_uninspectable');
export const validGitOid = /^[a-f0-9]{40}$/u;

export function verifyGitObject(type, bytes, oid) {
    const hash = createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
    if (hash !== oid) throw fail();
    return { type, bytes };
}

function inflate(bytes, limit) {
    if (bytes.length > MAX_GIT_ENCODED_BYTES) throw fail();
    try {
        const { buffer, engine } = inflateSync(bytes, { maxOutputLength: limit, info: true });
        if (engine.bytesWritten !== bytes.length) throw fail();
        return buffer;
    } catch { throw fail(); }
}

export function decodeLooseObject(compressed, oid) {
    const raw = inflate(compressed, MAX_GIT_OBJECT_BYTES + 32);
    const nul = raw.indexOf(0);
    if (nul < 0 || nul > 31) throw fail();
    const header = /^(commit|tree|blob|tag) (0|[1-9][0-9]{0,8})$/u.exec(raw.subarray(0, nul).toString('latin1'));
    const bytes = raw.subarray(nul + 1);
    if (!header || bytes.length > MAX_GIT_OBJECT_BYTES || bytes.length !== Number(header[2])) throw fail();
    return verifyGitObject(header[1], bytes, oid);
}

function layoutForIndex(bytes) {
    const v2 = bytes.readUInt32BE(0) === MAGIC_V2;
    if (v2 && bytes.readUInt32BE(4) !== 2) throw fail();
    const start = v2 ? 8 : 0;
    const names = start + FANOUT_BYTES;
    const count = bytes.readUInt32BE(names - 4);
    const offsets = names + count * (SHA_BYTES + 4);
    const extended = offsets + count * 4;
    const trailer = bytes.length - 2 * SHA_BYTES;
    if ((!v2 && offsets !== trailer) || (v2 && (extended > trailer || (trailer - extended) % 8))) throw fail();
    return { v2, start, count, names, offsets, extended, trailer };
}

export function parseGitPackIndex(bytes, packName) {
    if (bytes.length < FANOUT_BYTES + 2 * SHA_BYTES) throw fail();
    const { v2, start, count, names, offsets, extended, trailer } = layoutForIndex(bytes);
    const packHash = bytes.subarray(trailer, trailer + SHA_BYTES);
    const indexHash = createHash('sha1').update(bytes.subarray(0, -SHA_BYTES)).digest();
    if (!indexHash.equals(bytes.subarray(-SHA_BYTES)) || packName !== `pack-${packHash.toString('hex')}`) throw fail();

    const oidAt = i => {
        const at = v2 ? names + i * SHA_BYTES : names + i * (SHA_BYTES + 4) + 4;
        return bytes.subarray(at, at + SHA_BYTES);
    };
    const offsetAt = i => {
        if (!v2) return bytes.readUInt32BE(names + i * (SHA_BYTES + 4));
        const small = bytes.readUInt32BE(offsets + i * 4);
        if (small < 0x80000000) return small;
        const at = extended + (small - 0x80000000) * 8;
        if (at + 8 > trailer) throw fail();
        return Number(bytes.readBigUInt64BE(at));
    };
    const fileOrder = new BigUint64Array(count);
    let last = Buffer.alloc(0);
    let bucket = 0;
    for (let i = 0; i < count; i++) {
        const oid = oidAt(i);
        if (Buffer.compare(last, oid) >= 0) throw fail();
        while (bucket < oid[0]) {
            if (bytes.readUInt32BE(start + 4 * bucket++) !== i) throw fail();
        }
        const offset = offsetAt(i);
        if (offset < 12 || offset >= MAX_PACK_BYTES) throw fail();
        fileOrder[i] = (BigInt(offset) << 32n) | BigInt(i);
        last = oid;
    }
    while (bucket < 256) if (bytes.readUInt32BE(start + 4 * bucket++) !== count) throw fail();
    fileOrder.sort();
    for (let i = 0; i < count; i++) {
        if (i === 0 ? fileOrder[i] >> 32n !== 12n : fileOrder[i] >> 32n === fileOrder[i - 1] >> 32n) throw fail();
    }
    function findOid(oid) {
        const key = Buffer.from(oid, 'hex');
        let low = key[0] ? bytes.readUInt32BE(start + 4 * (key[0] - 1)) : 0;
        let high = bytes.readUInt32BE(start + 4 * key[0]);
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            const compared = Buffer.compare(oidAt(middle), key);
            if (!compared) return offsetAt(middle);
            if (compared < 0) low = middle + 1;
            else high = middle;
        }
        return null;
    }
    function findOffset(offset, end) {
        let low = 0;
        let high = count;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            const here = Number(fileOrder[middle] >> 32n);
            if (here === offset) {
                const next = middle + 1 === count ? end : Number(fileOrder[middle + 1] >> 32n);
                if (next <= offset || next > end) throw fail();
                return { oid: oidAt(Number(fileOrder[middle] & 0xffffffffn)).toString('hex'), next };
            }
            if (here < offset) low = middle + 1;
            else high = middle;
        }
        throw fail();
    }
    return { count, packHash, findOid, findOffset };
}

function cursor(bytes) {
    let offset = 0;
    return {
        next() {
            if (offset >= bytes.length) throw fail();
            return bytes[offset++];
        },
        take(count) {
            if (offset + count > bytes.length) throw fail();
            const data = bytes.subarray(offset, offset + count);
            offset += count;
            return data;
        },
        get offset() { return offset; },
    };
}

function readSize(input, byte = input.next(), size = byte & 127, place = 128) {
    while (byte & 128) {
        if (place > MAX_GIT_OBJECT_BYTES) throw fail();
        byte = input.next();
        size += (byte & 127) * place;
        place *= 128;
    }
    if (size > MAX_GIT_OBJECT_BYTES) throw fail();
    return size;
}

function deltaObject(base, data, budget) {
    const input = cursor(data);
    if (readSize(input) !== base.bytes.length) throw fail();
    const targetSize = readSize(input);
    budget(targetSize);
    const target = Buffer.allocUnsafe(targetSize);
    let written = 0;
    while (input.offset < data.length) {
        const opcode = input.next();
        if (!opcode) throw fail();
        let content;
        if (opcode & 128) {
            let offset = 0;
            let size = 0;
            for (let i = 0; i < 4; i++) if (opcode & (1 << i)) offset += input.next() * 256 ** i;
            for (let i = 0; i < 3; i++) if (opcode & (16 << i)) size += input.next() * 256 ** i;
            size ||= 0x10000;
            if (offset + size > base.bytes.length) throw fail();
            content = base.bytes.subarray(offset, offset + size);
        } else {
            content = input.take(opcode);
        }
        if (written + content.length > targetSize) throw fail();
        content.copy(target, written);
        written += content.length;
    }
    if (written !== targetSize) throw fail();
    return target;
}

function baseOffset(input, offset) {
    let byte = input.next();
    let distance = byte & 127;
    while (byte & 128) {
        byte = input.next();
        distance = (distance + 1) * 128 + (byte & 127);
        if (distance >= offset) throw fail();
    }
    if (!distance || offset - distance < 12) throw fail();
    return offset - distance;
}

export function readGitPackObject(pack, index, offset, readReference, budget, depth = 0) {
    if (depth > 256 || pack.size < 12 + SHA_BYTES || pack.size > MAX_PACK_BYTES) throw fail();
    const end = pack.size - SHA_BYTES;
    const header = pack.read(0, 12);
    if (header.toString('latin1', 0, 4) !== 'PACK' || ![2, 3].includes(header.readUInt32BE(4))
        || header.readUInt32BE(8) !== index.count || !pack.read(end, SHA_BYTES).equals(index.packHash)) throw fail();
    const { oid, next } = index.findOffset(offset, end);
    const input = cursor(pack.read(offset, Math.min(next - offset, 32)));
    const first = input.next();
    const typeCode = (first >> 4) & 7;
    const size = readSize(input, first, first & 15, 16);
    let base;
    if (typeCode === 6) {
        base = readGitPackObject(pack, index, baseOffset(input, offset), readReference, budget, depth + 1);
    } else if (typeCode === 7) {
        base = readReference(input.take(SHA_BYTES).toString('hex'), depth + 1);
    } else if (!types[typeCode]) throw fail();
    budget(size);
    const length = next - offset - input.offset;
    if (length <= 0 || length > MAX_GIT_ENCODED_BYTES) throw fail();
    const data = inflate(pack.read(offset + input.offset, length), Math.max(size, 1));
    if (data.length !== size) throw fail();
    const result = base ? deltaObject(base, data, budget) : data;
    return verifyGitObject(base?.type || types[typeCode], result, oid);
}
