import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { adoptedMonitorProvenance, captureWorkspaceProcessOrigins, captureWorkspaceProcessRoot, credentialBind, monitorProvenanceFor, mountOriginFromTable } from '../../cli/sandbox/docker/workspaceProcessOrigins.mjs';

test('adoption through finalization retains exact launch provenance or a fail-closed marker', () => {
    const containerId = 'a'.repeat(64);
    const current = { workspaceProcessOrigins: { version: 1 }, workspaceProcessCredentialMount: null };
    const unverified = { workspaceProcessOrigins: null, workspaceProcessCredentialMount: null };
    for (const [original, expected] of [
        [{ containerId, config: current }, current],
        [{ containerId, config: { binds: [] } }, {}],
        [{ containerId, config: unverified }, unverified],
        [{ containerId: 'b'.repeat(64), config: current }, unverified],
        [null, unverified],
    ]) {
        const config = adoptedMonitorProvenance(containerId, original);
        assert.deepEqual(monitorProvenanceFor({ containerId, registryRecord: { containerId, config } }), expected);
    }
});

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

// In a Box the launcher runs outside the rootless engine's user namespace: following /proc/<pid>/root of an agent container is
// refused there (EACCES, seen on a macOS Podman machine on 2026-12-11), while the reader helper reads the root inside it.
test('root identity of a rootless Podman container is read inside the engine namespace, as the reader does', () => {
    const fields = Array(26).fill('0');
    fields[0] = 'S'; fields[19] = '16819960'; fields[25] = '1';
    const stat = `1553 (podman-init) ${fields.join(' ')}`;
    const denied = () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
    const calls = [];
    const engine = (answer, { start = () => stat } = {}) => ({
        files: { readFileSync: start, statSync: denied },
        spawn: (command, args, options) => {
            calls.push({ command, args, options });
            if (args[0] === 'inspect') return { status: 0, stdout: JSON.stringify([{ Id: 'abc', State: { Running: true, Pid: 1553 } }]) };
            return answer;
        },
    });
    assert.deepEqual(captureWorkspaceProcessRoot('podman', 'abc', engine({ status: 0, stdout: '70 96599702\n' })), { dev: '70', ino: '96599702' });
    const unshare = calls.find((call) => call.args[0] !== 'inspect');
    assert.equal(unshare.command, '/usr/bin/podman');
    assert.deepEqual([unshare.args.slice(0, 4), unshare.args.at(-1)], [['unshare', '/usr/bin/python3', '-I', '-S'], '/proc/1553/root']);
    assert.deepEqual(unshare.options.env, {});
    assert.equal(unshare.options.timeout, 10000, 'the namespace read is bounded');
    // EPERM is the same refusal as EACCES.
    const eperm = engine({ status: 0, stdout: '70 96599702\n' });
    eperm.files.statSync = () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); };
    assert.deepEqual(captureWorkspaceProcessRoot('podman', 'abc', eperm), { dev: '70', ino: '96599702' });
    // The engine may be named by its path, as the Box checks do.
    assert.deepEqual(captureWorkspaceProcessRoot('/usr/bin/podman', 'abc', engine({ status: 0, stdout: '70 96599702\n' })), { dev: '70', ino: '96599702' });
    // Anything but one exact answer is no identity.
    for (const answer of [{ status: 1, stdout: '70 96599702\n' }, { status: 0, stdout: '70 96599702' }, { status: 0, stdout: '70\n' },
        { status: 0, stdout: '70 96599702\n71 1\n' }, { status: 0, stdout: '-1 2\n' }, { status: null, stdout: '' }]) {
        assert.equal(captureWorkspaceProcessRoot('podman', 'abc', engine(answer)), null, JSON.stringify(answer));
    }
    // The process must stay the same one around the namespace read.
    let reads = 0;
    assert.equal(captureWorkspaceProcessRoot('podman', 'abc', engine({ status: 0, stdout: '70 96599702\n' },
        { start: () => { reads += 1; return reads > 1 ? stat.replace(' 16819960 ', ' 16819961 ') : stat; } })), null);
    // Only a rootless Podman engine is asked, and only when the kernel refused the link.
    calls.length = 0;
    assert.equal(captureWorkspaceProcessRoot('docker', 'abc', engine({ status: 0, stdout: '70 96599702\n' })), null);
    assert.ok(calls.every((call) => call.args[0] === 'inspect'));
    const gone = engine({ status: 0, stdout: '70 96599702\n' });
    gone.files.statSync = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
    calls.length = 0;
    assert.equal(captureWorkspaceProcessRoot('podman', 'abc', gone), null);
    assert.ok(calls.every((call) => call.args[0] === 'inspect'));
});
