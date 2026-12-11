// Test fixture standing in for `podman unshare`: it runs the fake helper as its own child
// with the same standard streams, so killing this process leaves the helper running.
// Usage: node workspaceProcessesReaderWrapper.mjs <fake-helper> <scenario> [request-log-path]
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, process.argv.slice(2), { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 1));
