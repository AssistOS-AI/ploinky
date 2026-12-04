import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const lifecycle = new URL('../../cli/server/utils/processLifecycle.js', import.meta.url);

test('SIGTERM persists server_stop with the bound port before the process exits', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-port-'));
    const child = spawn(process.execPath, ['--input-type=module', '--eval', `
        import http from 'node:http';
        import { setupProcessLifecycle } from ${JSON.stringify(lifecycle.href)};
        const server = http.createServer();
        server.listen(0, '127.0.0.1', () => {
            setupProcessLifecycle(server, {}, { clear() {} });
            process.send(server.address().port);
        });
    `], { cwd: root, env: { PLOINKY_WORKSPACE_ROOT: root }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(child, 'exit');
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await exited;
        }
        fs.rmSync(root, { recursive: true, force: true });
    });
    const [port] = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(5000) }),
        exited.then(() => { throw new Error('Child exited before reporting its port'); }),
    ]);
    assert.ok(Number.isInteger(port) && port > 0);
    const stopped = once(child, 'exit', { signal: AbortSignal.timeout(12000) });
    assert.ok(child.kill('SIGTERM'));
    assert.deepEqual(await stopped, [0, null]);

    const records = fs.readFileSync(path.join(root, '.ploinky/logs/router.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const stops = records.filter(entry => entry.type === 'server_stop');
    assert.equal(stops.length, 1, 'Expected one server_stop record after exit');
    assert.deepEqual([stops[0].pid, stops[0].signal, stops[0].port], [child.pid, 'SIGTERM', port]);
});
