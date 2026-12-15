// Provider-free Linux fixture. Run inside a disposable container as namespace root with Python 3 and Node.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createProcfs } from '../../../cli/server/workspaceProcesses/procfs.mjs';
import { createReader } from '../../../cli/server/workspaceProcesses/readerClient.mjs';

const helper = fileURLToPath(new URL('../../../cli/server/workspaceProcesses/readerHelper.py', import.meta.url));

test('Linux accounting keeps counters, deduplicates open regular files, counts deleted files and rejects stale identities', async t => {
    assert.equal(process.platform, 'linux');
    assert.equal(process.getuid(), 0);
    const procfs = createProcfs();
    t.after(() => procfs.clearCache());
    const boot = procfs.readBootInfo();
    const { pid, start, startStack } = procfs.readStat(process.pid);
    assert.ok(boot.sampledBootMs / 1000 >= start / 100);
    const owner = 'test/fixture';
    const identity = { pid, start, startStack };
    const reader = createReader({ command: ['/usr/bin/python3', '-I', '-S', helper] });
    t.after(() => reader.stop());
    await reader.start();
    const request = { owner, processes: [identity], io: true, openFiles: true };
    const sample = async () => (await reader.sampleDisk(request))[0];
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'disk-reader-'));
    const file = path.join(directory, 'private-name-never-published');
    const handles = [];
    t.after(async () => {
        await Promise.all(handles.map(handle => handle.close()));
        await fs.rm(directory, { recursive: true, force: true });
    });
    // Node's internal pipes and event descriptors and this socket are not disk files.
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(path.join(directory, 'fixture.sock'), resolve);
    });
    t.after(() => server.close());
    const before = await sample();
    assert.equal(before.io.status, 'ok');
    assert.equal(before.openFiles.status, 'ok');
    const first = await fs.open(file, 'wx+');
    handles.push(first);
    await first.writeFile(Buffer.alloc(2 * 1024 * 1024, 17));
    await first.sync();
    const allocated = (await first.stat()).blocks * 512;
    assert.ok(allocated > 0);
    handles.push(await fs.open(file, 'r'));
    await fs.unlink(file);
    const after = await sample();
    assert.equal(after.io.status, 'ok');
    assert.equal(after.openFiles.status, 'ok');
    assert.ok(BigInt(after.io.writeBytes) > BigInt(before.io.writeBytes));
    assert.equal(BigInt(after.openFiles.allocatedBytes) - BigInt(before.openFiles.allocatedBytes), BigInt(allocated));
    assert.equal(after.openFiles.uniqueFiles, before.openFiles.uniqueFiles + 1);
    assert.equal(JSON.stringify(after).includes(path.basename(file)), false);
    const stale = await reader.sampleDisk({ ...request, processes: [{ ...identity, start: start + 1 }, identity] });
    assert.deepEqual(stale[0], { io: { status: 'unavailable' }, openFiles: { status: 'unavailable' } });
    assert.equal(stale[1].io.status, 'ok');
    for (let i = 0; i < 260; i++) handles.push(await fs.open('/dev/null', 'r'));
    const limited = await sample();
    assert.equal(limited.openFiles.status, 'partial');
    assert.equal(limited.openFiles.examinedFds, 256);
    assert.equal(limited.io.status, 'ok');
    const [ioOnly] = await reader.sampleDisk({ ...request, openFiles: false });
    assert.deepEqual(Object.keys(ioOnly), ['io']);
    assert.equal(ioOnly.io.status, 'ok');
});
