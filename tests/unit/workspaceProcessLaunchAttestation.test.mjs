import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMonitorLaunchProjection, readWorkspaceProcessLaunchAttestation, MONITOR_LAUNCH_ROOT } from '../../cli/sandbox/workspaceProcessLaunchAttestation.mjs';

const origin = { deviceId: '1:2', rootB64: 'Lw==', fsTypeB64: 'dG1wZnM=' };
function projection() {
    return { version: 1, containerId: 'a'.repeat(64), containerName: 'ploinky_agent', workspaceHash: 'a'.repeat(12),
        repoName: 'repo', agentName: 'agent', alias: null, instanceId: 'instance', enableGeneration: 'generation', runtime: 'podman',
        config: { workspaceProcessOrigins: { version: 1, protectedSource: '/workspace/credential', protectedOrigin: origin,
            binds: [{ source: '/workspace/code', physicalSource: '/workspace/code', target: '/code', readOnly: true,
                bindIdentity: { dev: '1', ino: '2' }, origin }] }, workspaceProcessCredentialMount: null, binds: [] } };
}
test('projection rejects overlapping sources, foreign identity and unknown fields', () => {
    const p = projection();
    assert.equal(validateMonitorLaunchProjection(p), true);
    p.config.workspaceProcessOrigins.binds[0].physicalSource = '/tmp';
    assert.equal(validateMonitorLaunchProjection(p), false);
    p.config.workspaceProcessOrigins.binds[0].physicalSource = MONITOR_LAUNCH_ROOT + '/child';
    assert.equal(validateMonitorLaunchProjection(p), false);
    p.config.workspaceProcessOrigins.binds[0].physicalSource = '/workspace/code';
    p.containerId = 'bad';
    assert.equal(validateMonitorLaunchProjection(p), false);
    p.containerId = 'a'.repeat(64);
    p.config.env = ['secret'];
    assert.equal(validateMonitorLaunchProjection(p), false);
});
test('origin binds are limited to 1024', () => {
    const p = projection();
    p.config.workspaceProcessOrigins.binds = Array(1024).fill(p.config.workspaceProcessOrigins.binds[0]);
    assert.equal(validateMonitorLaunchProjection(p), true);
    p.config.workspaceProcessOrigins.binds.push(p.config.workspaceProcessOrigins.binds[0]);
    assert.equal(validateMonitorLaunchProjection(p), false);
});
test('reader rejects incomplete identity before opening the store', () => {
    assert.equal(readWorkspaceProcessLaunchAttestation({ containerId: 'a'.repeat(64) }), null);
});
