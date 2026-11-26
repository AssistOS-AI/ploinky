import fs from 'node:fs';
import path from 'node:path';
import { currentUid, readPrivateFile } from '../../../ploinky-box/privateStateFiles.mjs';
import { retentionOptions } from './retentionDirectories.mjs';

const stageName = /^stage-(0|[1-9]\d*)-[a-f0-9]{12}$/u;

export function isWriterStageName(name) {
    return stageName.test(name);
}

function exactIdentityPart(key, value, context) {
    if (typeof value !== 'number' || !/^[012]$/u.test(key)) return value;
    if (/^\d{1,21}$/u.test(context?.source || '')) return BigInt(context.source);
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : value;
}

function readStageReceipts(directory) {
    const bytes = readPrivateFile(fs, path.join(directory, 'journal.jsonl'), 128 * 1024 * 1024,
        'retired writer journal', retentionOptions);
    if (!bytes?.length || bytes.at(-1) !== 10) throw new Error('Incomplete retired writer journal');
    const receipts = new Map();
    const names = new Set();
    const lines = bytes.toString('utf8').slice(0, -1).split('\n');
    for (const [index, line] of lines.entries()) {
        const record = JSON.parse(line, exactIdentityPart);
        if (!record || typeof record.event !== 'string' || (index === 0 && record.event !== 'prepared')) {
            throw new Error('Invalid retired writer journal');
        }
        const stage = stageName.exec(record.staged || '');
        if (!stage) continue;
        if (record.event === 'removed') {
            receipts.delete(record.staged);
        } else if (record.event === 'created') {
            const identity = record.identity;
            if (String(record.index) !== stage[1] || !['temp', 'restore'].includes(record.step)
                || names.has(record.staged) || !Array.isArray(identity) || identity.length !== 3
                || typeof identity[0] !== 'bigint' || typeof identity[1] !== 'bigint'
                || typeof identity[2] !== 'bigint') {
                throw new Error('Invalid retired writer stage identity');
            }
            names.add(record.staged);
            receipts.set(record.staged, identity);
        }
    }
    return receipts;
}

export function verifyRetirableWriterStages() {
    const receiptsByDirectory = new Map();
    return (directory, name, stat, level) => {
        if (level !== 2 || !isWriterStageName(name)) return undefined;
        const uid = currentUid();
        const fileModes = [0o600, 0o644, 0o755];
        if (uid === null || stat.uid !== BigInt(uid) || stat.nlink !== 1n) return false;
        if (!stat.isSymbolicLink() && (!stat.isFile() || !fileModes.includes(Number(stat.mode & 0o7777n)))) return false;
        const parent = fs.statSync(directory, { bigint: true });
        // A descriptor pathname can be reused between writer directories.
        const key = `${parent.dev}:${parent.ino}`;
        if (!receiptsByDirectory.has(key)) receiptsByDirectory.set(key, readStageReceipts(directory));
        const identity = receiptsByDirectory.get(key).get(name);
        return !!identity && identity[0] === stat.dev && identity[1] === stat.ino
            && identity[2] === stat.birthtimeNs;
    };
}
