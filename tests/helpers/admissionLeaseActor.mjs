import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { createWorkspaceMutationLease, releaseWorkspaceMutationLease } from '../../cli/utils/runtime/maintenanceLocks.js';

// A separate execution thread is needed to hold the real lease between its
// exclusive write and its synchronous admission check while the test publishes.
const { active, overlaps, gate } = workerData;
const leaseBit = 1;
fs.fsyncSync = () => {}; // Ordering test; keep real exclusive creates, reads, renames and unlinks.

// These two identities are constant for this live worker. Sample each once
// on macOS instead of launching ps and sysctl in each of the 1,000 schedules.
if (process.platform === 'darwin') {
    const exec = childProcess.execFileSync;
    const samples = new Map();
    for (const [cmd, argv] of [
        ['/bin/ps', ['-p', String(process.pid), '-o', 'lstart=']],
        ['/usr/sbin/sysctl', ['-n', 'kern.boottime']],
    ]) {
        let result = '';
        try { result = exec(cmd, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1_000 }); } catch {}
        samples.set(JSON.stringify([cmd, argv]), result);
    }
    childProcess.execFileSync = (cmd, argv, options) => samples.get(JSON.stringify([cmd, argv])) ?? exec(cmd, argv, options);
    syncBuiltinESMExports();
}

function untilPublished() {
    if (Atomics.wait(gate, 0, 0, 10_000) === 'timed-out') throw new Error('reservation publisher did not resume the writer');
}

parentPort.on('message', ({ pause, delay, hold }) => {
    if (delay) Atomics.wait(gate, 0, 0, delay);
    let lease;
    try {
        lease = createWorkspaceMutationLease({
            operation: 'agent-enable',
            afterLeaseWrite() {
                if (pause === 'written') {
                    parentPort.postMessage('written');
                    untilPublished();
                }
            },
        });
    } catch (error) {
        if (error.code !== 'PLOINKY_WORKSPACE_MUTATION_RESERVED') throw error;
        parentPort.postMessage('refused');
        return;
    }
    try {
        if (Atomics.or(active, 0, leaseBit)) Atomics.add(overlaps, 0, 1);
        if (pause === 'entered') {
            parentPort.postMessage('entered');
            untilPublished();
        } else if (hold) {
            Atomics.wait(gate, 0, 0, hold);
        }
    } finally {
        Atomics.and(active, 0, ~leaseBit);
        if (!releaseWorkspaceMutationLease(lease)) throw new Error('worker lost its workspace lease');
    }
    parentPort.postMessage('released');
});
parentPort.postMessage('ready');
