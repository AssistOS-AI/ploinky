import fs from 'node:fs';
import { resolveAgentRepositoryName } from '../../utils/agentRepositorySource.mjs';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'node:util';
import path from 'path';
import { debugLog } from '../../utils/utils.js';
import { probeContainerRuntime, loadAgentsMap } from './common.js';
import { NETWORK_LABELS } from '../networkIdentity.js';

const execFileAsync = promisify(execFile);
const defaultExecFileAsync = execFileAsync;
const LIST_ARGS = Object.freeze(['ps', '--format', '{{.Names}}']);
const LIST_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const INSPECT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
// A hung engine must not hold an inventory forever: the child is killed (SIGKILL) at the limit and the read counts as a failure.
const ENGINE_READ_TIMEOUT_MS = 5000;
const ENGINE_READ_KILL_SIGNAL = 'SIGKILL';

function parseAgentInfoFromMounts(mounts = []) {
    let repoName = '-';
    let agentName = '-';
    for (const mount of mounts) {
        if (mount.Destination === '/code' && mount.Source) {
            const source = path.resolve(mount.Source);
            const agentRoot = path.basename(source) === 'code' ? path.dirname(source) : source;
            if (fs.existsSync(path.join(agentRoot, 'manifest.json'))) {
                repoName = resolveAgentRepositoryName(agentRoot);
                agentName = path.basename(agentRoot);
                break;
            }
            const parts = mount.Source.split(path.sep).filter(Boolean);
            const reposIdx = parts.lastIndexOf('repos');
            if (reposIdx !== -1 && reposIdx + 2 < parts.length) {
                repoName = parts[reposIdx + 1];
                agentName = parts[reposIdx + 2];
                break;
            }
        }
    }
    return { repoName, agentName };
}

function formatPortBindings(bindings = {}, defaultContainerPort = '') {
    const results = [];
    for (const [containerSpec, hostEntries] of Object.entries(bindings || {})) {
        const containerPort = parseInt(containerSpec, 10) || parseInt(containerSpec.split('/')[0], 10) || defaultContainerPort;
        if (Array.isArray(hostEntries)) {
            for (const entry of hostEntries) {
                if (!entry) continue;
                results.push({
                    hostIp: entry.HostIp || '127.0.0.1',
                    hostPort: entry.HostPort || '',
                    containerPort
                });
            }
        }
    }
    return results;
}

function getAgentsRegistry() {
    return loadAgentsMap();
}

function parseLiveContainerNames(stdout) {
    return String(stdout || '')
        .split(/\r?\n/)
        .map((name) => name.trim().replace(/^\//, ''))
        .filter((name) => name.startsWith('ploinky_'));
}

// Only project bind arguments from the original Podman create command. Stop at the first positional image;
// values of unrelated flags (especially environment variables) and the image command are never retained.
export function originalPodmanBinds(command, image) {
    if (!Array.isArray(command) || command.length < 3 || command.some((item) => typeof item !== 'string')
        || path.basename(command[0]) !== 'podman'
        || typeof image !== 'string' || !image || image.startsWith('-')) return null;
    const operation = command[1] === '--cgroup-manager=cgroupfs' ? 2 : 1;
    if (!['create', 'run'].includes(command[operation])) return null;
    const valued = new Set(['--name', '--label', '-w', '--workdir', '-e', '--env', '-p', '--publish',
        '--network', '--network-alias', '--add-host', '--entrypoint', '--cap-add', '--device', '--security-opt',
        '--memory', '--memory-swap', '--cpus', '--cpuset-cpus', '--cpuset-mems', '--pids-limit', '--shm-size',
        '--ipc', '--platform', '--user', '--userns', '--cgroups', '--cgroupns', '--cgroup-parent']);
    const standalone = new Set(['--init', '-d', '--detach', '--no-hosts', '--hosts-file=none']);
    const binds = [];
    const targets = new Set();
    for (let index = operation + 1; index < command.length; index += 1) {
        const arg = command[index];
        if (arg === '-v' || arg === '--volume') {
            const value = command[++index];
            if (typeof value !== 'string') return null;
            const parts = value.split(':');
            if (parts.length < 2 || parts.length > 3) return null;
            const [source, target, rawModes] = parts;
            if (!path.posix.isAbsolute(source) || path.posix.normalize(source) !== source
                || !path.posix.isAbsolute(target) || path.posix.normalize(target) !== target || targets.has(target)) return null;
            const modes = rawModes === undefined ? [] : rawModes.split(',');
            if (modes.some((mode) => !['z', 'ro', 'rw'].includes(mode)) || new Set(modes).size !== modes.length
                || (modes.includes('ro') && modes.includes('rw'))) return null;
            targets.add(target);
            binds.push({ source, target, readOnly: modes.includes('ro') });
        } else if (standalone.has(arg)) {
            continue;
        } else if (valued.has(arg)) {
            if (++index >= command.length || !command[index] || command[index].startsWith('-')) return null;
        } else if (arg.startsWith('--') && arg.includes('=')) {
            const equals = arg.indexOf('=');
            const flag = arg.slice(0, equals);
            if ((!valued.has(flag) && flag !== '--image-volume') || !arg.slice(equals + 1)) return null;
            if (flag === '--image-volume' && arg.slice(equals + 1) !== 'ignore') return null;
        } else if (arg.startsWith('-')) {
            return null;
        } else {
            return arg === image && binds.length ? binds : null;
        }
    }
    return null;
}

function projectInspectedContainer(data, fallbackName = '', runtime = '', omitMountLookup = false) {
    if (!data || typeof data !== 'object') return null;
    const containerName = String(data.Name || fallbackName || '').replace(/^\//, '');
    if (!containerName) return null;
    const mounts = Array.isArray(data.Mounts) ? data.Mounts : [];
    const envPairs = Array.isArray(data.Config?.Env) ? data.Config.Env : [];
    const env = envPairs.map((entry) => {
        const value = String(entry || '');
        const idx = value.indexOf('=');
        const key = idx === -1 ? value : value.slice(0, idx);
        return { name: key, value: idx === -1 ? '' : value.slice(idx + 1) };
    });
    let agentName = env.find((entry) => entry.name === 'AGENT_NAME')?.value || '-';
    const principal = env.find(entry => entry.name === 'PLOINKY_AGENT_ID')?.value
        || env.find(entry => entry.name === 'PLOINKY_AGENT_PRINCIPAL')?.value || '';
    const match = /^agent:([^/]+)\/([^/]+)$/.exec(principal);
    const { repoName, agentName: mountAgent } = match
        ? { repoName: match[1], agentName: match[2] }
        : (omitMountLookup ? { repoName: '-', agentName: '-' } : parseAgentInfoFromMounts(mounts));
    if (match) agentName = match[2];
    if (agentName === '-' && mountAgent && mountAgent !== '-') agentName = mountAgent;
    const labels = data.Config?.Labels || data.Labels || {};
    const ownershipLabels = Object.fromEntries([
        NETWORK_LABELS.managed, NETWORK_LABELS.resource, NETWORK_LABELS.schema, NETWORK_LABELS.workspace,
        NETWORK_LABELS.contract, NETWORK_LABELS.instanceId, NETWORK_LABELS.enableGeneration,
    ]
        .filter((key) => Object.hasOwn(labels, key)).map((key) => [key, labels[key]]));
    const configCommand = data.Config?.CreateCommand;
    const topCommand = data.CreateCommand;
    const command = configCommand ?? topCommand;
    const originalBinds = configCommand && topCommand && JSON.stringify(configCommand) !== JSON.stringify(topCommand)
        ? null : originalPodmanBinds(command, data.Config?.Image);
    return {
        containerName,
        containerId: String(data.Id || '').trim().toLowerCase(),
        agentName,
        repoName,
        containerImage: data.Config?.Image || '-',
        createdAt: data.Created || '-',
        projectPath: data.Config?.WorkingDir || '-',
        state: {
            status: data.State?.Status || '-',
            running: Boolean(data.State?.Running),
            pid: data.State?.Pid || 0,
        },
        config: {
            binds: mounts.map((mount) => ({ source: mount.Source, target: mount.Destination })),
            env,
            ports: formatPortBindings(data.NetworkSettings?.Ports || {}),
        },
        // The resolved image the container runs (inspect `Image`), and every mount with its read-only bit.
        imageId: typeof data.Image === 'string' ? data.Image : '',
        mergedDir: typeof data.GraphDriver?.Data?.MergedDir === 'string' ? data.GraphDriver.Data.MergedDir : '',
        runtime,
        ownership: { labels: ownershipLabels, init: data.HostConfig?.Init === true },
        graphDriver: { name: data.GraphDriver?.Name || '', upperDir: data.GraphDriver?.Data?.UpperDir || '',
            workDir: data.GraphDriver?.Data?.WorkDir || '' },
        mountsProven: Array.isArray(data.Mounts) && data.Mounts.length > 0
            && data.Mounts.every((mount) => mount?.Type === 'bind' && typeof mount.RW === 'boolean'),
        originalBinds,
        mounts: mounts.map((mount) => ({ source: mount.Source, target: mount.Destination, readOnly: mount.RW === false })),
    };
}

function projectInspectOutput(stdout, names, runtime, omitMountLookup = false) {
    const parsed = JSON.parse(String(stdout || ''));
    if (!Array.isArray(parsed)) return [];
    return parsed
        .map((data, index) => projectInspectedContainer(data, names[index], runtime, omitMountLookup))
        .filter(Boolean);
}

function collectLiveAgentContainers() {
    const runtime = probeContainerRuntime();
    if (!runtime) return [];
    try {
        const names = parseLiveContainerNames(execFileSync(runtime, LIST_ARGS, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            maxBuffer: LIST_MAX_BUFFER_BYTES,
        }));
        if (!names.length) return [];
        const stdout = execFileSync(runtime, ['inspect', ...names], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            maxBuffer: INSPECT_MAX_BUFFER_BYTES,
        });
        return projectInspectOutput(stdout, names, runtime);
    } catch (_) {
        return [];
    }
}

// The live containers, or a REJECTION when the engine could not be read: a reader that must tell "no container is running" from "the
// engine could not be asked" (the workspace metrics monitor) uses this one. With no container runtime at all the answer is an empty list.
async function collectLiveAgentContainersStrictAsync({ runtime = probeContainerRuntime(), execFileAsync = defaultExecFileAsync,
    omitMountLookup = false } = {}) {
    if (!runtime) return [];
    let names;
    try {
        const { stdout = '' } = await execFileAsync(runtime, LIST_ARGS, {
            encoding: 'utf8',
            maxBuffer: LIST_MAX_BUFFER_BYTES,
            timeout: ENGINE_READ_TIMEOUT_MS,
            killSignal: ENGINE_READ_KILL_SIGNAL,
        });
        names = parseLiveContainerNames(stdout);
    } catch (error) {
        throw Object.assign(new Error(`the container list could not be read: ${error?.message || error}`), { code: 'ENGINE_READ_FAILED', cause: error });
    }
    if (!names.length) return [];
    try {
        const { stdout = '' } = await execFileAsync(runtime, ['inspect', ...names], {
            encoding: 'utf8',
            maxBuffer: INSPECT_MAX_BUFFER_BYTES,
            timeout: ENGINE_READ_TIMEOUT_MS,
            killSignal: ENGINE_READ_KILL_SIGNAL,
        });
        const projected = projectInspectOutput(stdout, names, runtime, omitMountLookup);
        return projected;
    } catch (error) {
        throw Object.assign(new Error(`the containers could not be inspected: ${error?.message || error}`), { code: 'ENGINE_READ_FAILED', cause: error });
    }
}

// The long-standing callers' form: any failure reads as "no live container".
async function collectLiveAgentContainersAsync() {
    try {
        return await collectLiveAgentContainersStrictAsync();
    } catch (error) {
        debugLog(`collectLiveAgentContainersAsync: ${error?.message || error}`);
        return [];
    }
}

export {
    collectLiveAgentContainers,
    collectLiveAgentContainersAsync,
    collectLiveAgentContainersStrictAsync,
    formatPortBindings,
    getAgentsRegistry,
    parseAgentInfoFromMounts
};
