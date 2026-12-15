// Use a disposable Box image with a fresh /tmp tmpfs, no network and the ordinary Box user.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import {
    MONITOR_LAUNCH_ROOT as root, publishWorkspaceProcessLaunchAttestation as publish,
    readWorkspaceProcessLaunchAttestation as read, retireWorkspaceProcessLaunchAttestation as retire,
} from '../../../cli/sandbox/workspaceProcessLaunchAttestation.mjs';

test('only an exact private launch record survives publication, reading and retirement checks', t => {
    assert.equal(process.platform, 'linux');
    assert.equal(process.getuid(), 1000);
    // Refuse to operate in a running workspace or reuse a previous store.
    assert.equal(process.env.PLOINKY_WORKSPACE_ROOT, undefined);
    assert.equal(fs.existsSync('/run/ploinky/box-transport.json'), false);
    fs.mkdirSync(root, { mode: 0o700 });
    t.after(() => fs.rmdirSync(root));
    const key = {
        containerName: 'ploinky_test', containerId: randomBytes(32).toString('hex'), workspaceHash: 'a'.repeat(12),
        runtime: 'podman', instanceId: 'test-instance', enableGeneration: 'test-generation',
        repoName: 'fixture', agentName: 'test', alias: null,
    };
    const record = {
        ...key, type: 'agent', config: {
            env: ['EXCLUDED_VALUE'], binds: [], workspaceProcessCredentialMount: null,
            workspaceProcessOrigins: {
                version: 1, protectedSource: '/fixture/private',
                protectedOrigin: { deviceId: '0:1', rootB64: 'Lw==', fsTypeB64: 'dG1wZnM=' }, binds: [],
            },
        },
    };
    const file = `${root}/${key.containerId}`;
    assert.equal(publish(key, record), true);
    assert.equal(publish(key, record), true);
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.includes('EXCLUDED_VALUE'), false);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(read(key).containerId, key.containerId);
    const conflict = structuredClone(record);
    conflict.config.workspaceProcessOrigins.protectedSource = '/other';
    assert.equal(publish(key, conflict), false);
    assert.deepEqual(fs.readFileSync(file), bytes);
    for (const change of [{ workspaceHash: 'b'.repeat(12) }, { instanceId: 'other' },
        { repoName: 'foreign' }, { alias: 'another' }, { enableGeneration: 'stale' }]) {
        assert.equal(read({ ...key, ...change }), null);
        assert.equal(retire({ ...key, ...change }), false);
    }
    fs.chmodSync(root, 0o755);
    assert.equal(read(key), null);
    fs.chmodSync(root, 0o700);
    fs.chmodSync(file, 0o644);
    assert.equal(read(key), null);
    fs.chmodSync(file, 0o600);
    fs.linkSync(file, file + '.link');
    assert.equal(read(key), null);
    fs.unlinkSync(file + '.link');
    assert.equal(retire(key), true);
    assert.equal(read(key), null);
    assert.equal(retire(key), false);

    for (const prepare of [
        () => fs.symlinkSync('/dev/null', file),
        () => execFileSync('mkfifo', ['-m', '600', file]),
        () => fs.writeFileSync(file, bytes.subarray(0, 100), { mode: 0o600 }),
        () => fs.writeFileSync(file, Buffer.alloc(256 * 1024 + 1), { mode: 0o600 }),
    ]) {
        prepare();
        assert.equal(read(key), null);
        assert.equal(retire(key), false);
        assert.equal(publish(key, record), false);
        fs.unlinkSync(file);
    }
    assert.deepEqual(fs.readdirSync(root), []);
});
