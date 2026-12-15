import test from 'node:test';
import assert from 'node:assert/strict';
import { createResourceSampler } from '../../cli/server/workspaceProcesses/resourceSampler.mjs';
import { validatePolicyRequest } from '../../cli/server/workspaceProcesses/inventory.mjs';
import { createProcfs } from '../../cli/server/workspaceProcesses/procfs.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const program = (pid, owner = 'a') => ({ pid, start: pid, startStack: '0', gen: 1, ready: true, readerLabel: owner });

test('policy validates and canonicalizes disk metrics while preserving legacy shape', () => {
    assert.deepEqual(validatePolicyRequest({ revision: 1, off: [] }), { revision: 1, off: [], scanPrivateHome: [] });
    assert.deepEqual(validatePolicyRequest({ revision: 1, off: [], diskMetrics: ['openFiles', 'io', 'io'] }).diskMetrics, ['io', 'openFiles']);
    for (const diskMetrics of [null, 'io', ['bad'], [1]]) assert.equal(validatePolicyRequest({ revision: 1, off: [], diskMetrics }), null);
});

test('boot identity is hashed and uptime is in boot milliseconds', () => {
    const fs = { readFileSync: (path) => path.endsWith('uptime') ? '123.45 0' : 'kernel-id' };
    const boot = createProcfs({ fs }).readBootInfo();
    assert.equal(boot.sampledBootMs, 123450);
    assert.match(boot.bootId, /^[0-9a-f]{64}$/);
    assert.notEqual(boot.bootId, 'kernel-id');
});

test('disk reads are opt-in, bounded, guarded and expire', async () => {
    let policy = { diskMetrics: [] };
    let bootMs = 1000;
    const pending = [];
    const reader = { sampleDisk(request, guard, { onDispatch }) {
        onDispatch();
        return new Promise((resolve) => pending.push({ request, guard, resolve }));
    } };
    const resource = createResourceSampler({ reader, procfs: { readBootInfo: () => ({ sampledBootMs: bootMs }) },
        getPolicy: () => policy, isCurrent: (p) => !p.off });
    const list = [...Array(20)].map((_, i) => program(i + 1));
    resource.schedule(list, bootMs);
    await flush();
    assert.equal(pending.length, 0);
    policy = { diskMetrics: ['io'] };
    resource.schedule(list, bootMs);
    await flush();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].request.processes.length, 16);
    resource.schedule(list, bootMs);
    await flush();
    assert.equal(pending.length, 1);
    pending[0].resolve(pending[0].request.processes.map(() => ({ io: { status: 'ok', readBytes: '5', writeBytes: '7' } })));
    await flush();
    assert.deepEqual(resource.result(list[0], 'io', policy, bootMs), { status: 'ok', readBytes: '5', writeBytes: '7', sampledBootMs: 1000 });
    assert.deepEqual(resource.result(list[0], 'io', policy, 31001), { status: 'waiting' });
    resource.schedule(list, bootMs);
    await flush();
    assert.equal(pending[1].request.processes[0].pid, 17);
    list[16].gen++;
    assert.equal(pending[1].guard(), true);
    resource.close();
    assert.equal(pending[1].guard(), false);
    pending[1].resolve([]);
});

test('usage keeps the first five fields and appends boot metadata with opt-in disk results', async () => {
    const { createRig } = await import('./workspaceProcessesKit.test.mjs');
    const rig = createRig();
    const readFile = rig.proc.fs.readFileSync;
    rig.proc.fs.readFileSync = (path) => path === '/proc/uptime' ? `${rig.clock.now() / 1000} 0`
        : path === '/proc/sys/kernel/random/boot_id' ? 'test-boot' : readFile(path);
    const requests = [];
    rig.reader.sampleDisk = async (request) => {
        requests.push(request);
        return request.processes.map(() => ({ io: { status: 'ok', readBytes: '9007199254740993', writeBytes: '8' } }));
    };
    rig.inventory.setPolicy({ revision: 1, off: [], diskMetrics: ['io'] }, { setBy: 'test' });
    await rig.open();
    const first = rig.of('usage').flatMap((record) => record.samples).find((sample) => sample[0] === 5);
    assert.equal(first.length, 6);
    assert.equal(first[5].v, 1);
    assert.deepEqual(first[5].io, { status: 'waiting' });
    await rig.tick(10_000);
    const later = rig.of('usage').flatMap((record) => record.samples).filter((sample) => sample[0] === 5).at(-1);
    assert.equal(later[5].io.readBytes, '9007199254740993');
    assert.equal(later[5].io.sampledBootMs, 1_000_000);
    assert.ok(requests.length > 0);
    rig.inventory.close();
});

test('two held owners bound concurrency and policy changes discard late results', async () => {
    let policy = { diskMetrics: ['io'] };
    const pending = [];
    const reader = { sampleDisk(request, guard, { onDispatch }) {
        onDispatch();
        return new Promise((resolve) => pending.push({ request, guard, resolve }));
    } };
    const resource = createResourceSampler({ reader, procfs: { readBootInfo: () => ({ sampledBootMs: 100 }) },
        getPolicy: () => policy, isCurrent: () => true });
    const progs = [program(1, 'a'), program(2, 'b'), program(3, 'c')];
    resource.schedule(progs, 100);
    await flush();
    assert.equal(pending.length, 2);
    resource.schedule(progs, 100);
    await flush();
    assert.equal(pending.length, 2);
    policy = { diskMetrics: ['io'] };
    assert.equal(pending[0].guard(), false);
    pending[0].resolve([{ io: { status: 'ok', readBytes: '1', writeBytes: '2' } }]);
    await flush();
    assert.deepEqual(resource.result(progs[0], 'io', policy, 100), { status: 'waiting' });
    resource.schedule(progs, 100);
    await flush();
    assert.equal(pending.length, 3);
    resource.close();
    pending.slice(1).forEach((item) => item.resolve([]));
});

test('drains many owners and batches fairly while preserving results for unchanged peers', async () => {
    const policy = { diskMetrics: ['io', 'openFiles'] };
    const held = [];
    let bootMs = 100;
    const reader = { sampleDisk(request, guard, { onDispatch }) {
        onDispatch();
        return new Promise((resolve) => held.push({ request, guard, resolve }));
    } };
    const resource = createResourceSampler({ reader, procfs: { readBootInfo: () => ({ sampledBootMs: bootMs }) },
        getPolicy: () => policy, isCurrent: () => true });
    const progs = Array.from({ length: 4 }, (_, owner) => Array.from({ length: 40 }, (_, i) => program(owner * 100 + i + 1, `${owner}`))).flat();
    resource.schedule(progs, 100);
    await flush();
    assert.deepEqual(held.map((item) => item.request.owner), ['0', '1']);
    progs[0].gen++;
    assert.equal(held[0].guard(), true);
    for (let index = 0; index < 12; index++) {
        const item = held[index];
        assert.ok(item);
        assert.ok(item.request.processes.length <= 16);
        item.resolve(item.request.processes.map(() => ({ io: { status: 'ok', readBytes: '1', writeBytes: '2' },
            openFiles: { status: 'ok', allocatedBytes: '3', examinedFds: 1, uniqueFiles: 1 } })));
        await flush();
    }
    assert.equal(held.length, 12);
    assert.deepEqual(held.slice(0, 4).map((item) => item.request.owner), ['0', '1', '2', '3']);
    assert.equal(resource.result(progs[0], 'io', policy, 100).status, 'waiting');
    assert.equal(resource.result(progs[1], 'io', policy, 100).status, 'ok');
    assert.equal(resource.result(progs.at(-1), 'openFiles', policy, 100).status, 'ok');
    bootMs = 10_100;
    resource.schedule(progs.slice(1), bootMs);
    await flush();
    assert.equal(held.at(-1).request.io, true);
    assert.equal(held.at(-1).request.openFiles, false);
    resource.close();
    held.slice(12).forEach((item) => item.resolve([]));
});
