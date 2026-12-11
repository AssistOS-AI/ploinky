import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import test from 'node:test';

import { readAgentCleanupProcessIdentity } from '../../cli/server/webtty/agentProcessIdentity.mjs';

test('cleanup proves a real process exit between proc reads without touching a sibling process', {
    skip: process.platform !== 'linux', timeout: 5000,
}, async () => {
    const children = [];
    async function child() {
        const process = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
        const exited = once(process, 'exit');
        children.push({ process, exited });
        await once(process, 'spawn');
        return { process, exited };
    }
    try {
        const login = await child();
        const peer = await child();
        const reads = [];
        const identity = await readAgentCleanupProcessIdentity(login.process.pid, { fsApi: {
            async open(file, flags) {
                reads.push(file);
                return fs.open(file, flags);
            },
            async readlink(file) {
                login.process.kill('SIGTERM');
                await login.exited;
                return fs.readlink(file);
            },
        } });
        assert.equal(identity, null);
        assert.equal(reads.filter(file => file.endsWith('/stat')).length, 2);
        assert.equal(peer.process.exitCode, null);
        assert.equal(peer.process.signalCode, null);
        assert.equal(process.kill(peer.process.pid, 0), true);
    } finally {
        for (const { process, exited } of children) {
            if (process.exitCode === null && process.signalCode === null) process.kill('SIGTERM');
            await exited;
        }
    }
});
