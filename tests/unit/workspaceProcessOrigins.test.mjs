import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { captureWorkspaceProcessOrigins, captureWorkspaceProcessRoot, credentialBind, monitorProvenanceFor, mountOriginFromTable } from '../../cli/sandbox/docker/workspaceProcessOrigins.mjs';

test('finalization preserves only provenance from the exact started container', () => {
    const config = { workspaceProcessOrigins: { version: 1 }, workspaceProcessCredentialMount: null };
    const started = { containerId: 'new-id', registryRecord: { containerId: 'new-id', config } };
    const result = monitorProvenanceFor(started);
    assert.deepEqual(result, config);
    assert.notEqual(result.workspaceProcessOrigins, config.workspaceProcessOrigins);
    assert.deepEqual(monitorProvenanceFor({ ...started, containerId: 'replacement-id' }), {});
    assert.deepEqual(monitorProvenanceFor({ containerId: 'new-id' }), {});
    assert.deepEqual(monitorProvenanceFor({ ...started, registryRecord: { containerId: 'new-id', config: {} } }), {});
    assert.deepEqual(monitorProvenanceFor({ ...started, registryRecord: { containerId: 'new-id', config: {
        workspaceProcessOrigins: null,
    } } }), { workspaceProcessOrigins: null });
});

test('credential alias is resolved once for the launch bind and saved source identity', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-origin-')));
    try {
        const source = path.join(root, 'physical');
        const alias = path.join(root, 'alias');
        fs.mkdirSync(source);
        fs.symlinkSync(source, alias);
        const plan = { hostPath: alias, containerPath: '/custom/secret' };
        const arg = credentialBind(plan, 'podman');
        assert.equal(arg, `${source}:/custom/secret:z`);
        const table = () => Buffer.from('10 1 1:2 / / rw - ext4 /dev/x rw\n');
        const evidence = captureWorkspaceProcessOrigins(root, [{ source: plan.hostPath, destination: plan.containerPath, rw: true }], { readMountTable: table });
        assert.equal(evidence.binds[0].source, source);
        assert.equal(evidence.binds[0].physicalSource, source);
        assert.deepEqual(evidence.binds[0].bindIdentity, { dev: String(fs.statSync(source, { bigint: true }).dev),
            ino: String(fs.statSync(source, { bigint: true }).ino) });
        assert.equal(evidence.protectedSource, path.join(root, '.data/dpu-data/git-credentials'));
        assert.equal(captureWorkspaceProcessOrigins(root, [{ source: path.join(root, 'missing'), destination: '/x', rw: false }], { readMountTable: table }), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('launch source origin uses longest unambiguous mount and preserves escaped bytes', () => {
    const table = Buffer.from('1 0 1:2 / / rw - ext4 /dev/x rw\n2 1 3:4 /sub /space\\040here rw - xfs /dev/y rw\n');
    const origin = mountOriginFromTable(table, '/space here/file');
    assert.deepEqual(origin, { deviceId: '3:4', rootB64: Buffer.from('/sub/file').toString('base64'),
        fsTypeB64: Buffer.from('xfs').toString('base64') });
    assert.equal(mountOriginFromTable(Buffer.concat([table, table]), '/space here/file'), null);
});

test('root identity requires the same inspected ID, PID and process start throughout capture', () => {
    const fields = Array(26).fill('0');
    fields[0] = 'S'; fields[19] = '23'; fields[25] = '1';
    const stat = `12 (init) ${fields.join(' ')}`;
    let changed = false;
    const files = { readFileSync: () => stat, statSync: () => ({ dev: 7n, ino: 9n }) };
    const spawn = () => ({ status: 0, stdout: JSON.stringify([{ Id: changed ? 'other' : 'abc', State: { Running: true, Pid: 12 } }]) });
    assert.deepEqual(captureWorkspaceProcessRoot('podman', 'abc', { spawn, files }), { dev: '7', ino: '9' });
    let calls = 0;
    assert.equal(captureWorkspaceProcessRoot('podman', 'abc', { files, spawn: (...args) => { calls += 1; changed = calls > 1; return spawn(...args); } }), null);
    changed = false;
    let reads = 0;
    assert.equal(captureWorkspaceProcessRoot('podman', 'abc', { spawn, files: { ...files,
        readFileSync() { reads += 1; return reads > 1 ? stat.replace(' 23 ', ' 24 ') : stat; } } }), null);
});
