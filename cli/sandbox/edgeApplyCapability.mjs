import fs from 'node:fs';
import path from 'node:path';
import { parseSealedEdgeSelector, sameSelectorIdentity } from './edgeSelectorRecord.mjs';

const capabilities = new WeakMap();

function currentLock(file) {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1) throw new Error('Invalid edge apply lock');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const after = fs.lstatSync(file);
    if (before.dev !== after.dev || before.ino !== after.ino
        || record.pid !== process.pid || typeof record.lockId !== 'string' || !record.lockId) {
        throw new Error('Edge apply lock ownership changed');
    }
    return { dev: before.dev, ino: before.ino, lockId: record.lockId };
}

export function createEdgeApplyCapability(file) {
    const lock = currentLock(file);
    const capability = Object.freeze({});
    capabilities.set(capability, { file, ...lock });
    return capability;
}

export function revokeEdgeApplyCapability(capability) {
    capabilities.delete(capability);
}

export function hasEdgeApplyCapability(file, capability) {
    const expected = capability && capabilities.get(capability);
    if (!expected || expected.file !== file) return false;
    try {
        const actual = currentLock(file);
        return actual.dev === expected.dev && actual.ino === expected.ino && actual.lockId === expected.lockId;
    } catch (_) { return false; }
}

export function verifyPendingPolicySupersession({ file, pendingSelector, proof } = {}) {
    if (!proof || typeof proof.workspaceRoot !== 'string') return false;
    const edgeDir = path.join(path.resolve(proof.workspaceRoot), '.ploinky', 'data', 'edge-routing');
    if (file !== path.join(path.dirname(edgeDir), 'mcp-prod-gates.json')
        || !hasEdgeApplyCapability(path.join(edgeDir, 'apply.lock'), proof.capability)) return false;
    try {
        const selector = parseSealedEdgeSelector(fs.readFileSync(path.join(edgeDir, 'active.json'), 'utf8'));
        return Boolean(selector && sameSelectorIdentity(selector, proof.predecessor)
            && !sameSelectorIdentity(selector, pendingSelector));
    } catch (_) { return false; }
}
