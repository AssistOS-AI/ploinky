import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { assertWorkspaceMutationLease, retainWorkspaceMutationLeaseForRecovery, withWorkspaceMutationLease } from '../utils/runtime/maintenanceLocks.js';
import { syncInstalledRepository } from '../utils/repositorySync.mjs';

// The Box uses the supervised, contained repository worker. On a native
// Router, keep synchronous Git off the request loop and hold the workspace
// lease through thread exit, including if the HTTP response closes.
export async function runNativeMarketplaceSync(operation, authorize) {
    return withWorkspaceMutationLease({
        operation: `marketplace-repository:${randomUUID()}`, requireQuiescenceOnOwnerDeath: true,
    }, async lease => {
        if (await authorize() !== true) throw Object.assign(new Error('Repository admission changed.'), { code: 'EDGE_GENERATION_CHANGED' });
        assertWorkspaceMutationLease(lease);
        return new Promise((resolve, reject) => {
            const worker = new Worker(new URL(import.meta.url), {
                workerData: { operation, nativeSync: true }, stdout: true, stderr: true, execArgv: [],
            });
            worker.stdout.resume();
            worker.stderr.resume();
            let result;
            let failed = false;
            worker.once('message', value => { result = value; });
            worker.once('error', () => { failed = true; });
            worker.once('exit', code => {
                if (code === 0 && !failed && result) return resolve(result);
                retainWorkspaceMutationLeaseForRecovery(lease, 'Repository sync worker stopped without a result.');
                reject(Object.assign(new Error('Repository sync interrupted.'), { code: 'PLOINKY_MARKETPLACE_REPOSITORY_RECOVERY_REQUIRED' }));
            });
        });
    });
}

if (!isMainThread && workerData?.operation?.action === 'sync_code' && workerData?.nativeSync === true) {
    parentPort.postMessage(await syncInstalledRepository(workerData.operation));
}
