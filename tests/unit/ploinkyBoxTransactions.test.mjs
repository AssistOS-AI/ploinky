import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { imageSourceIdentity } from '../../agentlib/contract.mjs';
import { normalizeBoxAgentLib } from '../../ploinky-box/contract/agentlib.mjs';

import {
    BOX_IMAGE_REFERENCE,
    BOX_LABELS,
    BOX_READY_LINE,
    BOX_ROUTER_HEALTH_SOCKET,
    BOX_TMPFS,
    BOX_USERNS,
} from '../../ploinky-box/constants.mjs';
import {
    BOX_SOURCE_MISMATCH,
    normalizeContainerRuntime,
    validateContainerConfiguration,
} from '../../ploinky-box/contract/container.mjs';
import { IMAGE_CONTRACT } from '../../ploinky-box/contract/image.mjs';
import { buildWorkspaceIdentity } from '../../ploinky-box/identity.mjs';
import {
    nestedPodmanSeccompProfileContract,
    nestedPodmanSeccompProfilePath,
} from '../../ploinky-box/seccomp.mjs';
import {
    ensureWorkspaceDataPaths,
    inspectWorkspaceDataPaths,
} from '../../ploinky-box/workspace-data.mjs';
import {
    captureContainerLogBaseline,
    containerCreateArgs,
    readContainerIdFromCidfile,
    startContainerAndWaitReady,
    waitForReadyLine,
} from '../../ploinky-box/lifecycle/container.mjs';
import { reconcileBoxContainer } from '../../ploinky-box/lifecycle/transactions.mjs';
import { createBoxSupervisor as createSupervisor } from '../../ploinky-box/supervisor.mjs';
import { assertExistingImageDependencies, DEPENDENCY_MARKER_NAME } from '../../ploinky-box/entrypoint/install-dependencies.mjs';
import { hardwareStorePaths, initializeStore, readStoreSnapshot, setAgentLimits, assertGateOffStoreEmpty } from '../../cli/sandbox/hardwareLimits/store.mjs';
import {
    agentLibFixture,
    agentLibFixtureEnv,
    boxImageIdFixtureEnv,
    agentLibFixtureLabels,
    agentLibFixtureMounts,
} from '../helpers/agentlibFixture.mjs';
import { withFakeBoxReservation, hostStateFixtureMounts, PERMISSIVE_HOST_STATE_GUARD, quiescentEngine } from '../helpers/hostStateFixture.mjs';

const createBoxSupervisor = withFakeBoxReservation(createSupervisor);

const DATA_FINGERPRINTS = Object.freeze({
    dependencies: 'd'.repeat(64),
    images: 'f'.repeat(64),
});
const TMPFS_CREATE_ARGUMENT = `${BOX_TMPFS.destination}:${BOX_TMPFS.options.join(',')}`;
const TMPFS_INSPECTED_OPTIONS = Object.freeze([
    ...BOX_TMPFS.options.filter((option) => option !== 'notmpcopyup'),
    'rprivate',
].sort());
const EMPTY_LOG_BASELINE = Object.freeze({ stdout: '', stderr: '' });

function storedLogs(text) {
    return text.replace(/^(.+)$/gm, '2026-09-15T09:00:00.000000000Z $1');
}

function fixture(t) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-box-transaction-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    // The checkout (`root`) and the workspace are siblings: a workspace inside
    // the invoking checkout is refused (D6).
    const root = path.join(base, 'checkout');
    const workspace = path.join(base, 'workspace');
    const lockPath = path.join(root, 'lock');
    fs.mkdirSync(root);
    fs.mkdirSync(workspace);
    fs.mkdirSync(path.join(workspace, '.ploinky'));
    fs.mkdirSync(lockPath);
    const seccompProfile = nestedPodmanSeccompProfilePath(root);
    fs.mkdirSync(path.dirname(seccompProfile), { recursive: true });
    fs.copyFileSync(
        new URL('../../ploinky-box/seccomp/podman-nested-pid-fallback.json', import.meta.url),
        seccompProfile,
    );
    const identity = buildWorkspaceIdentity(workspace, { markerFound: true });
    const lock = {
        path: lockPath,
        assertHeld(instance) { assert.equal(instance, identity.instance); },
    };
    // Every Box now carries the direct-mounted achillesAgentLib source as part
    // of its immutable contract, so the fixture selects one for the workspace.
    const agentLib = agentLibFixture(identity.workspaceRoot);
    return { root, base, identity, lock, agentLib };
}

function dataDirectoriesExist(identity) {
    return Object.values(identity.dataPaths).every((target) => fs.existsSync(target));
}

function containerHandle({
    identity,
    repositoryRoot,
    imageId,
    imageRef,
    hostPort,
    mediaHostPort = 7882,
    // The in-Box media listener: N:N for a current Box, 7882 for a legacy one.
    mediaContainerPort = mediaHostPort,
    // 'auto' derives the variable a current Box carries; the fake engine passes
    // what the create arguments actually requested (a string, or null).
    boxMediaPortEnv = 'auto',
    id,
    running = true,
    dataFingerprints = DATA_FINGERPRINTS,
    agentLib,
    // PLOINKY_REPOS_SOURCE as the Box environment records it (null: unset).
    reposSourceEnv = null,
}) {
    const mediaEnv = boxMediaPortEnv === 'auto'
        ? (Number(mediaContainerPort) === 7882 ? null : String(mediaContainerPort))
        : boxMediaPortEnv;
    return {
        id,
        labels: {
            ...agentLibFixtureLabels(agentLib),
            'io.buildah.version': '1.43.1',
            [BOX_LABELS.pathHash]: identity.pathHash,
            [BOX_LABELS.role]: 'box',
            [BOX_LABELS.imageRef]: imageRef,
            [BOX_LABELS.routerHostPort]: String(hostPort),
            [BOX_LABELS.mediaHostPort]: String(mediaHostPort),
            [BOX_LABELS.seccompFingerprint]: nestedPodmanSeccompProfileContract(repositoryRoot).fingerprint,
            [BOX_LABELS.dependenciesFingerprint]: dataFingerprints.dependencies,
            [BOX_LABELS.imagesFingerprint]: dataFingerprints.images,
        },
        runtime: {
            complete: true,
            imageId,
            configuredImage: imageId,
            user: 'podman',
            workingDir: identity.workspaceRoot,
            createCommand: [
                'podman', 'container', 'create',
                '--init',
                '--userns', BOX_USERNS,
                '--device', '/dev/fuse', '--device', '/dev/net/tun',
                '--tmpfs', TMPFS_CREATE_ARGUMENT,
            ],
            environment: {
                ...IMAGE_CONTRACT.environment,
                PLOINKY_WORKSPACE_ROOT: identity.workspaceRoot,
                ...agentLibFixtureEnv(agentLib),
                ...boxImageIdFixtureEnv(imageId),
                PLOINKY_PRIVATE_BIND: '0.0.0.0',
                PLOINKY_PUBLIC_BIND: '0.0.0.0',
                PLOINKY_PUBLIC_AUTHORITY: `127.0.0.1:${hostPort}`,
                PLOINKY_ROUTER_HEALTH_SOCKET: BOX_ROUTER_HEALTH_SOCKET,
                ...(mediaEnv === null ? {} : { PLOINKY_BOX_MEDIA_PORT: mediaEnv }),
                ...(reposSourceEnv === null ? {} : { PLOINKY_REPOS_SOURCE: reposSourceEnv }),
                HOSTNAME: id.slice(0, 12),
            },
            publications: [
                { containerPort: String(mediaContainerPort), protocol: 'udp', hostIp: '0.0.0.0', hostPort: String(mediaHostPort) },
                { containerPort: '8080', protocol: 'tcp', hostIp: '127.0.0.1', hostPort: String(hostPort) },
            ],
            running,
            status: running ? 'running' : 'exited',
            init: true,
            usernsMode: 'private',
            privileged: false,
            securityOptions: [
                'label=disable',
                'unmask=ALL',
                `seccomp=${nestedPodmanSeccompProfilePath(repositoryRoot)}`,
            ],
            devices: [
                { hostPath: '/dev/fuse', containerPath: '/dev/fuse', permissions: 'rwm' },
                { hostPath: '/dev/net/tun', containerPath: '/dev/net/tun', permissions: 'rwm' },
            ],
            tmpfs: [{ destination: BOX_TMPFS.destination, options: [...TMPFS_INSPECTED_OPTIONS] }],
            mounts: [
                { type: 'bind', name: '', source: identity.dataPaths.images, destination: '/home/podman/.local/share/ploinky-images', rw: true },
                { type: 'bind', name: '', source: repositoryRoot, destination: '/opt/ploinky', rw: false },
                { type: 'bind', name: '', source: identity.dataPaths.dependencies, destination: '/opt/ploinky/node_modules', rw: true },
                { type: 'bind', name: '', source: identity.workspaceRoot, destination: identity.workspaceRoot, rw: true },
                ...hostStateFixtureMounts(identity.workspaceRoot, repositoryRoot),
                ...agentLibFixtureMounts(agentLib, identity.workspaceRoot),
            ],
        },
    };
}

test('container validation ignores inherited image labels but rejects unknown ownership labels', (t) => {
    const state = fixture(t);
    const handle = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
        id: 'b'.repeat(64),
    });
    const desired = {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
    };
    assert.doesNotThrow(() => validateContainerConfiguration(handle, desired));
    handle.labels['io.assistos.ploinky-box.unexpected'] = '1';
    assert.throws(
        () => validateContainerConfiguration(handle, desired),
        /label set is incompatible/,
    );
});

test('Podman Machine validation tolerates its omitted device inspection only', (t) => {
    const state = fixture(t);
    const handle = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
        id: 'b'.repeat(64),
    });
    handle.runtime.devices = [];
    const desired = {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
    };
    handle.runtime.createCommand = [
        'podman', 'container', 'create',
        '--userns', BOX_USERNS,
    ];
    assert.throws(
        () => validateContainerConfiguration(handle, desired),
        /device set is incompatible/,
    );
    handle.runtime.createCommand = [
        'podman', 'container', 'create',
        '--userns', BOX_USERNS,
        '--device', '/dev/fuse', '--device', '/dev/net/tun',
        '--tmpfs', TMPFS_CREATE_ARGUMENT,
    ];
    assert.doesNotThrow(() => validateContainerConfiguration(handle, {
        ...desired,
        hostKind: 'podman-machine',
    }));
});

test('native device mismatch reports normalized observed and expected devices', (t) => {
    const state = fixture(t);
    const handle = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
        id: 'b'.repeat(64),
    });
    handle.runtime.devices = [];
    handle.runtime.createCommand = [
        'podman', 'container', 'create',
        '--userns', BOX_USERNS,
    ];

    assert.throws(
        () => validateContainerConfiguration(handle, {
            identity: state.identity,
            agentLib: state.agentLib,
            repositoryRoot: state.root,
            imageId: 'a'.repeat(64),
            imageRef: 'runtime',
            hostPort: 19090,
        }),
        /observed=\[\] recorded=\[\] expected=\[\"\/dev\/fuse\",\"\/dev\/net\/tun\"\] hostKind=native-linux/,
    );
});

test('omitted device inspection requires the exact recorded device arguments', (t) => {
    const state = fixture(t);
    const handle = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
        id: 'b'.repeat(64),
    });
    handle.runtime.devices = [];
    const desired = {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
    };

    assert.doesNotThrow(() => validateContainerConfiguration(handle, desired));
    handle.runtime.createCommand.push('--device', '/dev/kvm');
    assert.throws(
        () => validateContainerConfiguration(handle, desired),
        /device set is incompatible/,
    );
});

test('Box container argv disables outer SELinux label confinement on every supported host', (t) => {
    const state = fixture(t);
    for (const hostKind of ['native-linux', 'podman-machine']) {
        const args = containerCreateArgs({
            identity: state.identity,
            dataFingerprints: DATA_FINGERPRINTS,
            agentLib: state.agentLib,
            imageId: 'a'.repeat(64),
            imageRef: 'runtime',
            hostPort: 19090,
            repositoryRoot: state.root,
            cidfile: path.join(state.root, 'candidate.cid'),
            hostKind,
        });
        assert.deepEqual(args.flatMap((value, index) => (
            value === '--security-opt' ? [args[index + 1]] : []
        )), [
            'unmask=ALL',
            'label=disable',
            `seccomp=${nestedPodmanSeccompProfilePath(state.root)}`,
        ]);
        assert.equal(args.includes('--privileged'), false);
    }
});

test('Box validation preserves seccomp path case while normalizing option keywords', (t) => {
    const state = fixture(t);
    const handle = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
        id: 'b'.repeat(64),
    });
    const desired = {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
    };

    handle.runtime.securityOptions = handle.runtime.securityOptions.map((option) => (
        option.startsWith('seccomp=') ? option : option.toUpperCase()
    ));
    assert.doesNotThrow(() => validateContainerConfiguration(handle, desired));

    handle.runtime.securityOptions = handle.runtime.securityOptions.map((option) => (
        option.startsWith('seccomp=')
            ? `seccomp=${option.slice('seccomp='.length).toUpperCase()}`
            : option
    ));
    assert.throws(
        () => validateContainerConfiguration(handle, desired),
        /security options are incompatible/,
    );
});

function harness(state, {
    initial = null,
    candidateImage = 'c'.repeat(64),
    failPreflight = false,
    failPull = false,
    failCreate = false,
    failCandidateReady = false,
    failBaselineCapture = false,
    corruptCidfile = false,
    failLocalStop = false,
    realDataPaths = false,
} = {}) {
    const calls = [];
    let current = initial;
    let createCount = 0;
    const runner = {
        run(command, args) {
            calls.push(['run', command, ...args]);
            if (args[0] === 'container' && args[1] === 'create') {
                if (failCreate) throw new Error('create race');
                createCount += 1;
                const cid = createCount === 1 ? 'a'.repeat(64) : 'b'.repeat(64);
                const cidfile = args[args.indexOf('--cidfile') + 1];
                fs.writeFileSync(cidfile, corruptCidfile && createCount === 1 ? 'corrupt\n' : `${cid}\n`, { mode: 0o600 });
                const imageId = args.at(-1);
                const imageRefLabel = args.find((value) => value.startsWith(`${BOX_LABELS.imageRef}=`));
                const portLabel = args.find((value) => value.startsWith(`${BOX_LABELS.routerHostPort}=`));
                const mediaPortLabel = args.find((value) => value.startsWith(`${BOX_LABELS.mediaHostPort}=`));
                const dependenciesLabel = args.find((value) => (
                    value.startsWith(`${BOX_LABELS.dependenciesFingerprint}=`)
                ));
                const imagesLabel = args.find((value) => (
                    value.startsWith(`${BOX_LABELS.imagesFingerprint}=`)
                ));
                current = containerHandle({
                    identity: state.identity,
                    agentLib: state.agentLib,
                    repositoryRoot: state.root,
                    imageId,
                    imageRef: imageRefLabel.slice(imageRefLabel.indexOf('=') + 1),
                    hostPort: Number(portLabel.slice(portLabel.indexOf('=') + 1)),
                    mediaHostPort: Number(mediaPortLabel.slice(mediaPortLabel.indexOf('=') + 1)),
                    mediaContainerPort: Number(args[args.indexOf('--publish', args.indexOf('--publish') + 1) + 1]
                        .split(':')[2].split('/')[0]),
                    boxMediaPortEnv: (args.find((value) => value.startsWith('PLOINKY_BOX_MEDIA_PORT='))
                        ?? '').slice('PLOINKY_BOX_MEDIA_PORT='.length) || null,
                    reposSourceEnv: (args.find((value) => value.startsWith('PLOINKY_REPOS_SOURCE='))
                        ?? '').slice('PLOINKY_REPOS_SOURCE='.length) || null,
                    id: cid,
                    running: false,
                    dataFingerprints: {
                        dependencies: dependenciesLabel.slice(dependenciesLabel.indexOf('=') + 1),
                        images: imagesLabel.slice(imagesLabel.indexOf('=') + 1),
                    },
                });
                if (args.includes('--network')) {
                    current.runtime.createCommand.push('--network', args[args.indexOf('--network') + 1]);
                    current.runtime.networkMode = 'pasta';
                }
            }
            if (args[0] === 'container' && args[1] === 'start') current.runtime.running = true;
            if (args[0] === 'container' && args[1] === 'stop') current.runtime.running = false;
            if (args[0] === 'container' && args[1] === 'rm') current = null;
        },
        async stream(command, args) {
            calls.push(['stream', command, ...args]);
            if (args[0] === 'pull' && failPull) {
                return { ok: false, status: 125, stdout: '', stderr: 'pull failed' };
            }
            return { ok: true, status: 0, stdout: 'pull complete\n', stderr: '' };
        },
        query(command, args) {
            calls.push(['query', command, ...args]);
            return { ok: true, stdout: `${BOX_READY_LINE}\n`, stderr: '' };
        },
    };
    const seams = {
        async preflight() {
            calls.push(['seam', 'preflight']);
            if (failPreflight) throw new Error('port conflict');
        },
        validateImage() {
            calls.push(['seam', 'validate-image']);
            return { immutableId: candidateImage };
        },
        validateExistingImage(engine, imageId, imageRef) {
            calls.push(['seam', 'validate-existing-image', engine, imageId, imageRef]);
            return { immutableId: imageId };
        },
        removeContainer(engine, id, selectedRunner) {
            selectedRunner.run(engine.name, ['container', 'rm', '-f', id]);
        },
        stopPloinkyLocal(engine, id, _runner, options) {
            calls.push(['seam', 'stop-ploinky-local', engine.name, id, options?.workspaceRoot]);
            if (failLocalStop) throw new Error('ploinky-local stop failed');
        },
        async startAndWaitReady(engine, id, selectedRunner) {
            calls.push(['seam', 'capture-logs', id]);
            if (failBaselineCapture) throw new Error('log baseline unavailable');
            selectedRunner.run(engine.name, ['container', 'start', id]);
            calls.push(['seam', 'wait-ready', id]);
            if (failCandidateReady && id === 'a'.repeat(64)) throw new Error('ready timeout');
        },
        discover() {
            calls.push(['seam', 'discover']);
            return current ? { state: 'owned', handles: { container: current } } : { state: 'absent', handles: null };
        },
        token(kind) { return kind === 'candidate' ? '1'.repeat(24) : '2'.repeat(24); },
        quiescence({ excludeContainerIds = [] } = {}) {
            calls.push(['seam', excludeContainerIds.length ? 'pre-stop-scan' : 'quiescence']);
            return quiescentEngine();
        },
    };
    if (!realDataPaths) {
        seams.ensureDataPaths = () => {
            calls.push(['seam', 'ensure-data-paths']);
            return {
                paths: state.identity.dataPaths,
                fingerprints: DATA_FINGERPRINTS,
                created: [],
            };
        };
        seams.inspectDataPaths = () => ({
            paths: state.identity.dataPaths,
            fingerprints: DATA_FINGERPRINTS,
        });
        seams.revalidateDataPaths = () => {
            calls.push(['seam', 'revalidate-data-paths']);
            return { paths: state.identity.dataPaths, fingerprints: DATA_FINGERPRINTS };
        };
    }
    return { runner, seams, calls, current: () => current };
}

function assertNoEngineVolumeCommand(calls) {
    assert.equal(calls.some((call) => call.includes('volume')), false);
}

for (const [name, failDuringReconcile] of [['G.first-enable-rollback-policy', false], ['G.first-enable-reconcile-failure-policy', true]]) {
    test(name, async (t) => {
        const state = fixture(t);
        const paths = hardwareStorePaths({ identity: state.identity });
        initializeStore({ paths, identity: state.identity });
        const installPolicy = () => setAgentLimits({
            paths, identity: state.identity, expectedToken: readStoreSnapshot({ paths, identity: state.identity }).token,
            agentRef: 'demo/worker', limits: { cpus: 1 }, installedRefs: new Set(['demo/worker']),
            capabilities: { gate: 'on', controllers: ['cpu'] }, envelope: { cpus: 8, memoryBytes: 8 * 1024 ** 3 },
        });
        const old = containerHandle({ identity: state.identity, agentLib: state.agentLib, repositoryRoot: state.root, imageId: 'd'.repeat(64), imageRef: BOX_IMAGE_REFERENCE, hostPort: 18080, id: 'e'.repeat(64) });
        const h = harness(state, { initial: old, failCandidateReady: failDuringReconcile });
        const ready = h.seams.startAndWaitReady;
        if (failDuringReconcile) h.seams.startAndWaitReady = async (...args) => { installPolicy(); return ready(...args); };
        let checks = 0;
        const args = {
            identity: state.identity, agentLib: state.agentLib, ownership: { state: 'owned', handles: { container: old } },
            engine: { name: 'podman', identity: 'engine' }, runner: h.runner, lock: state.lock, repositoryRoot: state.root, explicitPort: 19090,
            assertGateOffRestore: () => {
                checks++;
                assert.equal(h.current(), null, 'candidate writers are gone before reading policy');
                return assertGateOffStoreEmpty({ paths, identity: state.identity });
            },
        };
        if (failDuringReconcile) await assert.rejects(reconcileBoxContainer(args, h.seams), /agents have stored hardware limits/);
        else {
            const prepared = await reconcileBoxContainer(args, h.seams);
            installPolicy();
            await assert.rejects(prepared.rollback(), /agents have stored hardware limits/);
        }
        assert.equal(checks, 1, 'both restoration paths invoke the shared guard');
        assert.equal(h.current(), null, 'a gate-off Box was not restored');
        assert.equal(h.calls.filter((call) => call.includes('create')).length, 1);
        assert.equal(readStoreSnapshot({ paths, identity: state.identity }).agents.size, 1, 'saved policy survives');
        assert.equal(fs.existsSync(paths.barrierPath), false, 'first enable has no downgrade barrier');
    });
}

function imageAgentLibFixture(supplyingImageId = `sha256:${'f'.repeat(64)}`) {
    return normalizeBoxAgentLib({
        sourceDir: '/opt/ploinky-agentlib', sourceRelativePath: 'image', mode: 'image', supplyingImageId,
        sourceId: imageSourceIdentity(supplyingImageId),
    });
}

for (const imageIdPrefix of ['', 'sha256:']) {
    test(`image bundle creates and reuses a Box with ${imageIdPrefix || 'bare'} engine IDs without host AgentLib mounts`, async t => {
        const state = fixture(t);
        fs.rmSync(state.agentLib.sourceDir, { recursive: true });
        state.agentLib = imageAgentLibFixture();
        const candidateImage = state.agentLib.supplyingImageId.replace(/^sha256:/, imageIdPrefix);
        const h = harness(state, { candidateImage });
        h.seams.probeAgentLib = (_engine, id, _runner, ...rest) => {
            assert.equal(id, candidateImage);
            assert.deepEqual(rest, [], 'the probe takes no expected commit or fingerprint');
            return { supplyingImageId: state.agentLib.supplyingImageId };
        };
        const result = await reconcileBoxContainer(reconciliationArguments(state, h, null), h.seams);
        assert.equal(result.action, 'created');
        const created = h.current();
        // Source, workspace, host state mask and the two data binds.
        assert.equal(created.runtime.mounts.length, 5);
        assert.equal(created.runtime.environment.PLOINKY_AGENTLIB_MODE, 'image');
        assert.equal(created.runtime.environment.PLOINKY_BOX_IMAGE_ID, state.agentLib.supplyingImageId,
            'the outer image ID is set once at creation, in canonical form');
        assert.equal(Object.hasOwn(created.runtime.environment, 'PLOINKY_AGENTLIB_FINGERPRINT'), false);
        assert.equal(Object.hasOwn(created.runtime.environment, 'PLOINKY_AGENTLIB_COMMIT'), false);
        assert.equal(Object.hasOwn(created.labels, 'io.assistos.ploinky-box.agentlib-fingerprint'), false);
        const callsBefore = h.calls.length;
        const reused = await reconcileBoxContainer(reconciliationArguments(state, h, created), h.seams);
        assert.equal(reused.action, 'reused');
        assert.equal(h.calls.slice(callsBefore).some(call => call.includes('pull') || call.includes('create')), false);
        const desired = {
            identity: state.identity, agentLib: state.agentLib, repositoryRoot: state.root,
            imageId: candidateImage, imageRef: BOX_IMAGE_REFERENCE, hostPort: 8080,
        };
        created.runtime.mounts.push({ type: 'bind', source: '/tmp/fake', destination: '/opt/ploinky-agentlib', rw: false });
        assert.throws(() => validateContainerConfiguration(created, desired), /mount set is incompatible/);
    });
}

test('X1 an image source creates the Box once and is then reused; no revision reaches its labels or environment', async t => {
    const state = fixture(t);
    fs.rmSync(state.agentLib.sourceDir, { recursive: true });
    state.agentLib = imageAgentLibFixture();
    const h = harness(state, { candidateImage: state.agentLib.supplyingImageId });
    const probed = [];
    h.seams.probeAgentLib = (_engine, id) => {
        probed.push(id);
        return { supplyingImageId: state.agentLib.supplyingImageId };
    };
    const result = await reconcileBoxContainer(reconciliationArguments(state, h, null), h.seams);
    assert.equal(result.action, 'created');
    assert.deepEqual(probed, [state.agentLib.supplyingImageId]);
    const create = h.calls.find(call => call[0] === 'run' && call[2] === 'container' && call[3] === 'create');
    assert.equal(create.some(value => /agentlib-commit|PLOINKY_AGENTLIB_COMMIT|agentlib-fingerprint|PLOINKY_AGENTLIB_FINGERPRINT/.test(value)), false);
    assert.ok(create.includes(`PLOINKY_BOX_IMAGE_ID=${state.agentLib.supplyingImageId}`));
    const created = h.current();
    assert.equal(created.runtime.environment.PLOINKY_BOX_IMAGE_ID, state.agentLib.supplyingImageId);
    const callsBefore = h.calls.length;
    const reused = await reconcileBoxContainer(reconciliationArguments(state, h, created), h.seams);
    assert.equal(reused.action, 'reused');
    assert.equal(h.calls.slice(callsBefore).some(call => call.includes('pull') || call.includes('create')), false);
});

test('an image change after source selection preserves the old Box', async t => {
    const state = fixture(t);
    const initial = lifecycleContainer(state);
    fs.rmSync(state.agentLib.sourceDir, { recursive: true });
    state.agentLib = imageAgentLibFixture();
    const h = harness(state, { initial, candidateImage: `sha256:${'1'.repeat(64)}` });
    await assert.rejects(reconcileBoxContainer(reconciliationArguments(state, h, initial), h.seams),
        /image changed after AchillesAgentLib selection/);
    assert.equal(h.current(), initial);
    assert.equal(h.calls.some(call => call.includes('stop') || call.includes('rm') || call.includes('create')), false);
});

test('failed image-bundle replacement restores the old image without host source access', async t => {
    const state = fixture(t);
    fs.rmSync(state.agentLib.sourceDir, { recursive: true });
    state.agentLib = imageAgentLibFixture();
    const initial = containerHandle({
        identity: state.identity, agentLib: state.agentLib, repositoryRoot: state.root,
        imageId: state.agentLib.supplyingImageId, imageRef: BOX_IMAGE_REFERENCE, hostPort: 8080,
        id: 'e'.repeat(64),
    });
    const h = harness(state, { initial, candidateImage: state.agentLib.supplyingImageId, failCandidateReady: true });
    let probes = 0;
    h.seams.probeAgentLib = () => { probes += 1; return { supplyingImageId: state.agentLib.supplyingImageId }; };
    await assert.rejects(reconcileBoxContainer(reconciliationArguments(state, h, initial, true), h.seams), /ready timeout/);
    assert.equal(h.current().runtime.imageId, initial.runtime.imageId);
    assert.equal(h.current().labels[BOX_LABELS.routerHostPort], '8080');
    // Source, workspace, host state mask and the two data binds.
    assert.equal(h.current().runtime.mounts.length, 5);
    assert.equal(probes, 3);
});

test('container argv is exact, unprivileged, and ends with immutable image ID', (t) => {
    const state = fixture(t);
    const cidfile = path.join(state.lock.path, 'candidate.cid');
    const args = containerCreateArgs({
        identity: state.identity,
        dataFingerprints: DATA_FINGERPRINTS,
        agentLib: state.agentLib,
        imageId: 'a'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 19090,
        mediaHostPort: 17891,
        repositoryRoot: state.root,
        cidfile,
    });
    assert.equal(args.at(-1), 'a'.repeat(64));
    assert.equal(args.filter((value) => value === '--init').length, 1);
    assert.equal(args.includes('--privileged'), false);
    assert.equal(args.some((value) => value.includes('docker.sock') || value.includes('podman.sock')), false);
    assert.equal(args.filter((value) => value === '--publish').length, 2);
    assert.equal(args.includes('127.0.0.1:19090:8080/tcp'), true);
    assert.equal(args.includes('0.0.0.0:17891:17891/udp'), true);
    assert.equal(args.includes('PLOINKY_BOX_MEDIA_PORT=17891'), true);
    assert.equal(args.includes(`${BOX_LABELS.mediaHostPort}=17891`), true);
    assert.equal(args.includes(
        `${BOX_LABELS.seccompFingerprint}=${nestedPodmanSeccompProfileContract(state.root).fingerprint}`,
    ), true);
    assert.equal(args.includes('unmask=ALL'), true);
    assert.equal(args.includes('label=disable'), true);
    assert.equal(args.includes(`seccomp=${nestedPodmanSeccompProfilePath(state.root)}`), true);
    assert.equal(args.includes(`PLOINKY_ROUTER_HEALTH_SOCKET=${BOX_ROUTER_HEALTH_SOCKET}`), true);
    assert.equal(args.includes('/dev/fuse'), true);
    assert.equal(args.includes('/dev/net/tun'), true);
    assert.deepEqual(args.slice(args.indexOf('--userns'), args.indexOf('--userns') + 2), [
        '--userns', BOX_USERNS,
    ]);
    assert.equal(args.filter((value) => value.endsWith(':U')).length, 0);
    const workspaceRoot = state.identity.workspaceRoot;
    assert.equal(args.includes(`${workspaceRoot}:${workspaceRoot}`), true);
    assert.equal(args.some((value) => value === `${workspaceRoot}:${workspaceRoot}:U`), false);
    // The immutable image has no workspace path: the created Box receives the
    // selected root as its working directory and reserved environment.
    assert.deepEqual(args.flatMap((value, index) => (value === '--workdir' ? [args[index + 1]] : [])), [
        workspaceRoot,
    ]);
    assert.deepEqual(args.filter((value) => value.startsWith('PLOINKY_WORKSPACE_ROOT=')), [
        `PLOINKY_WORKSPACE_ROOT=${workspaceRoot}`,
    ]);
    assert.equal(args.some((value) => /(?:^|:)\/workspace(?:\/|:|$)/.test(value)), false);

    // Exactly seven durable binds and one transient tmpfs, with no named volume.
    // The host state mask follows the workspace bind it covers. The two
    // achillesAgentLib binds come last and are both read-only: the stable
    // runtime path, then the shadow over the writable workspace alias that
    // would otherwise leave the same inode writable.
    const mountArgs = args.flatMap((value, index) => (
        value === '--volume' ? [args[index + 1]] : []
    ));
    assert.deepEqual(mountArgs, [
        `${state.root}:/opt/ploinky:ro`,
        `${workspaceRoot}:${workspaceRoot}`,
        `${workspaceRoot}/.ploinky-box/empty:${workspaceRoot}/.ploinky-box:ro`,
        `${state.identity.dataPaths.dependencies}:/opt/ploinky/node_modules`,
        `${state.identity.dataPaths.images}:/home/podman/.local/share/ploinky-images`,
        `${state.agentLib.sourceDir}:/opt/ploinky-agentlib:ro`,
        `${state.agentLib.sourceDir}:${workspaceRoot}/achillesAgentLib:ro`,
    ]);
    assert.ok(
        mountArgs.indexOf(`${workspaceRoot}:${workspaceRoot}`)
        < mountArgs.indexOf(`${state.agentLib.sourceDir}:${workspaceRoot}/achillesAgentLib:ro`),
        'the alias shadow must be applied after the writable workspace bind',
    );
    assert.equal(args.includes(`PLOINKY_AGENTLIB_DIR=/opt/ploinky-agentlib`), true);
    assert.equal(args.includes(`PLOINKY_AGENTLIB_MODE=local`), true);
    assert.equal(args.includes(`PLOINKY_AGENTLIB_FINGERPRINT=${state.agentLib.fingerprint}`), true);
    // The engine-observed outer image ID is set once, independent of the Achilles mode.
    assert.equal(args.filter((value) => value.startsWith('PLOINKY_BOX_IMAGE_ID=')).length, 1);
    assert.equal(args.includes(`PLOINKY_BOX_IMAGE_ID=sha256:${'a'.repeat(64)}`), true);
    for (const mount of mountArgs) {
        assert.equal(path.isAbsolute(mount.split(':')[0]), true);
        assert.equal(mount.includes(state.identity.instance), false);
    }
    const tmpfsArgs = args.flatMap((value, index) => (
        value === '--tmpfs' ? [args[index + 1]] : []
    ));
    assert.deepEqual(tmpfsArgs, [TMPFS_CREATE_ARGUMENT]);
    const [destination, ...optionParts] = tmpfsArgs[0].split(':');
    assert.equal(destination, BOX_TMPFS.destination);
    assert.deepEqual(optionParts.join(':').split(',').sort(), [...BOX_TMPFS.options].sort());
});

test('Podman tmpfs inspection is normalized independently from its create record', () => {
    const runtime = normalizeContainerRuntime({
        Config: {
            Env: [],
            CreateCommand: [
                'podman', 'container', 'create', '--tmpfs', TMPFS_CREATE_ARGUMENT, 'image-id',
            ],
        },
        HostConfig: {
            Tmpfs: {
                '/tmp': 'rw,exec,nosuid,nodev,mode=1777,rprivate',
            },
        },
        State: { Status: 'created', Running: false },
        Mounts: [],
    });
    assert.deepEqual(runtime.tmpfs, [{
        destination: BOX_TMPFS.destination,
        options: [...TMPFS_INSPECTED_OPTIONS],
    }]);
});

test('container validation accepts only the exact transient tmpfs contract', (t) => {
    const state = fixture(t);
    const desired = {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
    };
    const exact = () => containerHandle({ ...desired, id: 'b'.repeat(64) });
    assert.doesNotThrow(() => validateContainerConfiguration(exact(), desired));

    const cases = [
        ['no tmpfs', (handle) => { handle.runtime.tmpfs = []; }],
        ['noexec semantics', (handle) => {
            handle.runtime.tmpfs[0].options = handle.runtime.tmpfs[0].options
                .filter((option) => option !== 'exec').concat('noexec').sort();
        }],
        ['missing mode', (handle) => {
            handle.runtime.tmpfs[0].options = handle.runtime.tmpfs[0].options
                .filter((option) => option !== 'mode=1777');
        }],
        ['missing notmpcopyup', (handle) => {
            handle.runtime.createCommand[handle.runtime.createCommand.indexOf(TMPFS_CREATE_ARGUMENT)] =
                '/tmp:rw,exec,nosuid,nodev,mode=1777';
        }],
        ['extra option', (handle) => {
            handle.runtime.tmpfs[0].options.push('size=64m');
            handle.runtime.tmpfs[0].options.sort();
        }],
        ['runroot child', (handle) => {
            handle.runtime.tmpfs[0].destination = '/tmp/storage-run-1000';
            handle.runtime.createCommand[handle.runtime.createCommand.indexOf(TMPFS_CREATE_ARGUMENT)] =
                TMPFS_CREATE_ARGUMENT.replace('/tmp:', '/tmp/storage-run-1000:');
        }],
        ['second tmpfs', (handle) => {
            handle.runtime.tmpfs.push({
                destination: '/var/tmp',
                options: [...TMPFS_INSPECTED_OPTIONS],
            });
        }],
        ['duplicate option', (handle) => {
            handle.runtime.tmpfs[0].options.push('rw');
        }],
        ['create-command disagreement', (handle) => {
            handle.runtime.createCommand[handle.runtime.createCommand.indexOf(TMPFS_CREATE_ARGUMENT)] =
                `${TMPFS_CREATE_ARGUMENT},size=64m`;
        }],
    ];
    for (const [name, mutate] of cases) {
        const handle = exact();
        mutate(handle);
        assert.throws(
            () => validateContainerConfiguration(handle, desired),
            /tmpfs set is incompatible/,
            name,
        );
    }

    const representedInMounts = exact();
    representedInMounts.runtime.mounts.push({
        type: 'tmpfs', name: '', source: '', destination: '/tmp', rw: true,
    });
    assert.doesNotThrow(() => validateContainerConfiguration(representedInMounts, desired));
});

test('container validation rejects retired named-volume mounts and user-namespace drift', (t) => {
    const state = fixture(t);
    const desired = {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
    };
    // A Box created by the retired design is never adopted; the operator is
    // told to destroy it, and the guidance must not name a removed flag.
    for (const destination of [
        state.identity.workspaceRoot,
        '/opt/ploinky/node_modules',
        '/home/podman/.local/share/ploinky-images',
    ]) {
        const retiredMount = containerHandle({ ...desired, id: 'b'.repeat(64) });
        retiredMount.runtime.mounts = retiredMount.runtime.mounts.map((mount) => (
            mount.destination === destination
                ? {
                    type: 'volume',
                    name: `${state.identity.instance}-workspace`,
                    source: '',
                    destination,
                    rw: true,
                }
                : mount
        ));
        assert.throws(
            () => validateContainerConfiguration(retiredMount, desired),
            (error) => error.message.includes(`mount ${destination} is incompatible`)
                && /ploinky destroy/.test(error.message)
                && !/--delete-volumes/.test(error.message),
        );
    }

    const wrongSource = containerHandle({ ...desired, id: 'b'.repeat(64) });
    wrongSource.runtime.mounts = wrongSource.runtime.mounts.map((mount) => (
        mount.destination === '/opt/ploinky/node_modules'
            ? { ...mount, source: '/somewhere/else' }
            : mount
    ));
    assert.throws(
        () => validateContainerConfiguration(wrongSource, desired),
        /mount \/opt\/ploinky\/node_modules is incompatible/,
    );

    const changedUserns = containerHandle({
        ...desired,
        id: 'c'.repeat(64),
    });
    changedUserns.runtime.createCommand = changedUserns.runtime.createCommand.filter((value) => (
        value !== '--userns' && value !== BOX_USERNS
    ));
    assert.throws(
        () => validateContainerConfiguration(changedUserns, desired),
        (error) => /user namespace is incompatible/.test(error.message)
            && /ploinky destroy/.test(error.message),
    );
});

test('container validation rejects a Box that cannot reap orphaned children', (t) => {
    const state = fixture(t);
    const handle = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
    });
    handle.runtime.init = false;

    assert.throws(() => validateContainerConfiguration(handle, {
        identity: state.identity,
        hostPort: 8080,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        repositoryRoot: state.root,
    }), /init state is incompatible/);
});

test('initial transaction preflights before pull, workspace data, and container creation', async (t) => {
    const state = fixture(t);
    const h = harness(state);
    const result = await reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'absent', handles: null },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
        explicitPort: 19090,
        explicitMediaPort: 17891,
    }, h.seams);
    assert.equal(result.action, 'created');
    assert.equal(result.mediaHostPort, 17891);
    assert.equal(h.calls.some((call) => call.includes('0.0.0.0:17891:17891/udp')), true);
    assert.equal(h.calls.some((call) => call.includes('PLOINKY_BOX_MEDIA_PORT=17891')), true);
    const flat = h.calls.map((call) => call.join(' '));
    assert.ok(flat.findIndex((value) => value.includes('preflight')) < flat.findIndex((value) => value.includes('stream podman pull')));
    assert.ok(flat.findIndex((value) => value.includes('stream podman pull')) < flat.findIndex((value) => value.includes('ensure-data-paths')));
    assert.ok(flat.findIndex((value) => value.includes('ensure-data-paths')) < flat.findIndex((value) => value.includes('revalidate-data-paths')));
    assert.ok(flat.findIndex((value) => value.includes('revalidate-data-paths')) < flat.findIndex((value) => value.includes('container create')));
    assert.ok(flat.findIndex((value) => value.includes('container create')) < flat.findIndex((value) => value.includes('capture-logs')));
    assert.ok(flat.findIndex((value) => value.includes('capture-logs')) < flat.findIndex((value) => value.includes('container start')));
    assert.ok(flat.findIndex((value) => value.includes('container start')) < flat.findIndex((value) => value.includes('wait-ready')));
    assert.ok(flat.findIndex((value) => value.includes('wait-ready')) < flat.findLastIndex((value) => value.includes('discover')));
    assertNoEngineVolumeCommand(h.calls);
});

test('a real create materializes the workspace data directories before the container', async (t) => {
    const state = fixture(t);
    const h = harness(state, { realDataPaths: true });

    const result = await reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'absent', handles: null },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
    }, h.seams);

    assert.equal(result.action, 'created');
    assert.equal(dataDirectoriesExist(state.identity), true);
    assertNoEngineVolumeCommand(h.calls);
});

test('validated reuse retains the exact workspace data bind sources without engine volume commands', async (t) => {
    const state = fixture(t);
    const data = ensureWorkspaceDataPaths({ identity: state.identity, lock: state.lock });
    const current = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
        dataFingerprints: data.fingerprints,
    });
    const h = harness(state, { initial: current, realDataPaths: true });
    const result = await reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: current } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
    }, h.seams);
    assert.equal(result.action, 'reused');
    assert.equal(h.calls.some((call) => call.includes('validate-existing-image')), true);
    assert.equal(h.calls.some((call) => call.includes('pull')), false);
    assert.equal(h.calls.some((call) => call.includes('capture-logs')), false);
    assert.equal(h.calls.some((call) => call.join(' ').includes('container start')), false);
    assert.equal(dataDirectoriesExist(state.identity), true);
    assertNoEngineVolumeCommand(h.calls);
});

test('stopped reuse captures logs before start and validates the same running ID', async (t) => {
    const state = fixture(t);
    const current = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
        running: false,
    });
    const h = harness(state, { initial: current });
    const result = await reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: current } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
    }, h.seams);
    assert.equal(result.action, 'reused');
    assert.equal(result.ownership.handles.container.id, current.id);
    assert.equal(result.ownership.handles.container.runtime.running, true);
    const events = h.calls.map((call) => call.join(' '));
    const revalidate = events.findIndex((value) => value.includes('revalidate-data-paths'));
    const capture = events.findIndex((value) => value.includes('capture-logs'));
    const start = events.findIndex((value) => value.includes('container start'));
    const wait = events.findIndex((value) => value.includes('wait-ready'));
    const discover = events.findLastIndex((value) => value.includes('discover'));
    assert.ok(revalidate >= 0 && revalidate < capture);
    assert.ok(capture < start && start < wait && wait < discover);
    assert.equal(events.some((value) => value.includes('pull')), false);
    assert.equal(events.some((value) => value.includes('container create')), false);
    assert.equal(events.some((value) => value.includes('container rm')), false);
});

test('a stale seccomp fingerprint is rejected before stopped Box reuse or start', (t) => {
    const state = fixture(t);
    const current = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
        running: false,
    });
    current.labels[BOX_LABELS.seccompFingerprint] = '0'.repeat(64);
    assert.throws(() => validateContainerConfiguration(current, {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
    }), /label set is incompatible/);
    assert.equal(current.runtime.running, false);
    assert.equal(current.runtime.status, 'exited');
});

function otherCheckout(state) {
    const root = path.join(state.root, 'other-checkout');
    const profile = nestedPodmanSeccompProfilePath(root);
    fs.mkdirSync(path.dirname(profile), { recursive: true });
    fs.copyFileSync(
        new URL('../../ploinky-box/seccomp/podman-nested-pid-fallback.json', import.meta.url),
        profile,
    );
    return root;
}

test('a Box created by another Ploinky checkout is named before any other contract comparison', (t) => {
    const state = fixture(t);
    const creator = otherCheckout(state);
    const handle = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: creator,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
    });
    const desired = {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
    };
    assert.throws(() => validateContainerConfiguration(handle, desired), (error) => {
        assert.equal(error.code, BOX_SOURCE_MISMATCH);
        assert.ok(error.message.includes(`runs Ploinky from ${creator},`), error.message);
        assert.ok(error.message.includes(`this command runs Ploinky from ${state.root}.`), error.message);
        assert.ok(error.message.includes(path.join(creator, 'bin', 'ploinky')), error.message);
        assert.match(error.message, /'ploinky stop' and 'ploinky destroy' here/);
        assert.doesNotMatch(error.message, /security options|mount set/);
        return true;
    });
    // The creating checkout still admits its own Box unchanged.
    assert.doesNotThrow(() => validateContainerConfiguration(handle, { ...desired, repositoryRoot: creator }));
});

test('the creating checkout still rejects a foreign seccomp profile path', (t) => {
    const state = fixture(t);
    const foreign = otherCheckout(state);
    const handle = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
    });
    handle.runtime.securityOptions = handle.runtime.securityOptions.map((option) => (
        option.startsWith('seccomp=') ? `seccomp=${nestedPodmanSeccompProfilePath(foreign)}` : option
    ));
    assert.throws(() => validateContainerConfiguration(handle, {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
    }), (error) => {
        assert.equal(error.code, 'PLOINKY_BOX_PUBLICATION_INCOMPATIBLE');
        assert.match(error.message, /security options are incompatible; back up any Box-only data/);
        return true;
    });
});

test('reconciliation from another checkout mutates no container, image or data', async (t) => {
    // Running or stopped, and with a candidate image ('c') that differs from
    // the Box's ('d'), the source check refuses before any reuse or
    // replacement decision, so an update preflight refusal changes no outcome.
    for (const running of [true, false]) {
        const state = fixture(t);
        const creator = otherCheckout(state);
        const current = containerHandle({
            identity: state.identity,
            agentLib: state.agentLib,
            repositoryRoot: creator,
            imageId: 'd'.repeat(64),
            imageRef: BOX_IMAGE_REFERENCE,
            hostPort: 8080,
            id: 'e'.repeat(64),
            running,
        });
        const h = harness(state, { initial: current });
        await assert.rejects(() => reconcileBoxContainer({
            identity: state.identity,
            agentLib: state.agentLib,
            ownership: { state: 'owned', handles: { container: current } },
            engine: { name: 'podman', identity: 'engine' },
            runner: h.runner,
            lock: state.lock,
            repositoryRoot: state.root,
            imageRef: BOX_IMAGE_REFERENCE,
        }, h.seams), (error) => error.code === BOX_SOURCE_MISMATCH);
        assert.equal(current.runtime.running, running);
        for (const verb of ['container stop', 'container rm', 'container create', 'container start']) {
            assert.equal(h.calls.some((call) => call.join(' ').includes(verb)), false, `${running}: ${verb}`);
        }
        assert.equal(h.calls.some((call) => call.includes('pull')), false);
        assert.equal(h.calls.some((call) => call.join(' ').includes('stop-ploinky-local')), false);
    }
});

test('stopped reuse baseline failure mutates no container or image state', async (t) => {
    const state = fixture(t);
    const current = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
        running: false,
    });
    const h = harness(state, { initial: current, failBaselineCapture: true });
    await assert.rejects(() => reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: current } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
    }, h.seams), /log baseline unavailable/);
    assert.equal(current.runtime.running, false);
    assert.equal(h.calls.some((call) => call.join(' ').includes('container start')), false);
    assert.equal(h.calls.some((call) => call.includes('pull')), false);
    assert.equal(h.calls.some((call) => call.join(' ').includes('container rm')), false);
    assert.equal(h.calls.some((call) => call.join(' ').includes('container create')), false);
});

test('final stopped rediscovery rejects reconciliation after readiness', async (t) => {
    const state = fixture(t);
    const current = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
        running: false,
    });
    const h = harness(state, { initial: current });
    const discover = h.seams.discover;
    h.seams.discover = () => {
        const result = discover();
        result.handles.container.runtime.running = false;
        result.handles.container.runtime.status = 'exited';
        return result;
    };
    await assert.rejects(() => reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: current } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
    }, h.seams), /not running after readiness/);
});

test('a replaced live bind source forces outer-container replacement', async (t) => {
    const state = fixture(t);
    const original = ensureWorkspaceDataPaths({ identity: state.identity, lock: state.lock });
    const current = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
        dataFingerprints: original.fingerprints,
    });
    const displaced = path.join(state.root, 'displaced-dependencies');
    fs.renameSync(state.identity.dataPaths.dependencies, displaced);
    fs.mkdirSync(state.identity.dataPaths.dependencies);
    const replacementState = inspectWorkspaceDataPaths({ identity: state.identity });
    assert.notEqual(
        replacementState.fingerprints.dependencies,
        original.fingerprints.dependencies,
    );

    const h = harness(state, { initial: current, realDataPaths: true });
    const options = {
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: current } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
    };
    // N1: while the Box runs, a replaced data path is never recreated in
    // place; only a command that recreates the Box quiescently (restart) may.
    await assert.rejects(reconcileBoxContainer(options, h.seams), { code: 'PLOINKY_BOX_DATA_PATH_MISSING' });
    assert.equal(h.calls.some((call) => call[0] === 'run'), false, 'nothing was mutated');
    const result = await reconcileBoxContainer({ ...options, recoverDataPaths: true }, h.seams);

    assert.equal(result.action, 'replaced');
    // Scan while the old Box runs, stop it, prove quiescence, then remove it
    // and create the new one.
    const order = h.calls.map((call) => call.join(' '));
    const at = (needle) => {
        const index = order.findIndex((entry) => entry.includes(needle));
        assert.ok(index >= 0, `${needle} happened`);
        return index;
    };
    assert.ok(at('seam pre-stop-scan') < at('container stop'));
    assert.ok(at('container stop') < at('seam quiescence'));
    assert.ok(at('seam quiescence') < at('container rm -f'));
    assert.ok(at('container rm -f') < at('container create'));
    assert.notEqual(result.ownership.handles.container.id, current.id);
    assert.equal(
        h.current().labels[BOX_LABELS.dependenciesFingerprint],
        replacementState.fingerprints.dependencies,
    );
    assert.equal(h.calls.some((call) => call.join(' ').includes('container rm -f')), true);
    assert.equal(h.calls.some((call) => call.join(' ').includes('container create')), true);
});

test('an incompatible owned WebTTY native runtime hard-cuts before any engine mutation', async (t) => {
    const state = fixture(t);
    const current = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
        running: false,
    });
    const h = harness(state, { initial: current });
    h.seams.validateExistingImage = () => {
        const error = new Error(
            `WebTTY native contract mismatch for ${'d'.repeat(64)}; build or pull a compatible runtime image and recreate the Box`,
        );
        error.code = 'PLOINKY_BOX_WEBTTY_NATIVE_CONTRACT_INVALID';
        throw error;
    };
    await assert.rejects(() => reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: {
            state: 'owned',
            handles: { container: current },
        },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
    }, h.seams), (error) => (
        error.code === 'PLOINKY_BOX_WEBTTY_NATIVE_CONTRACT_INVALID'
            && /compatible runtime image and recreate the Box/i.test(error.message)
    ));
    assert.deepEqual(h.calls, []);
});

test('preflight and pull failures create no workspace data and no container', async (t) => {
    for (const scenario of [{ failPreflight: true }, { failPull: true }]) {
        const state = fixture(t);
        const h = harness(state, { ...scenario, realDataPaths: true });
        await assert.rejects(() => reconcileBoxContainer({
            identity: state.identity,
            agentLib: state.agentLib,
            ownership: { state: 'absent', handles: null },
            engine: { name: 'podman', identity: 'engine' },
            runner: h.runner,
            lock: state.lock,
            repositoryRoot: state.root,
        }, h.seams));
        assert.equal(fs.existsSync(state.identity.boxDataRoot), false);
        assert.equal(h.calls.some((call) => call.includes('create')), false);
        assertNoEngineVolumeCommand(h.calls);
    }
});

test('create races and ready timeouts remove the candidate but retain workspace data', async (t) => {
    for (const scenario of [{ failCreate: true }, { failCandidateReady: true }]) {
        const state = fixture(t);
        const h = harness(state, { ...scenario, realDataPaths: true });
        await assert.rejects(() => reconcileBoxContainer({
            identity: state.identity,
            agentLib: state.agentLib,
            ownership: { state: 'absent', handles: null },
            engine: { name: 'podman', identity: 'engine' },
            runner: h.runner,
            lock: state.lock,
            repositoryRoot: state.root,
        }, h.seams), /transaction failed/);
        // Durable workspace state is never rolled back by a failed attempt.
        assert.equal(dataDirectoriesExist(state.identity), true);
        assertNoEngineVolumeCommand(h.calls);
        if (scenario.failCandidateReady) {
            assert.equal(h.calls.some((call) => call.join(' ').includes('container rm -f')), true);
        }
    }
});

test('replacement failure removes the candidate and restores the validated old image', async (t) => {
    const state = fixture(t);
    const oldImage = 'd'.repeat(64);
    const old = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: oldImage,
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 18080,
        mediaHostPort: 17880,
        id: 'e'.repeat(64),
    });
    const h = harness(state, { initial: old, failCandidateReady: true });
    await assert.rejects(() => reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: old } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
        explicitPort: 19090,
        explicitMediaPort: 17891,
    }, h.seams), /transaction failed/);
    assert.equal(h.current().runtime.imageId, oldImage);
    assert.equal(h.current().runtime.running, true);
    assert.equal(h.current().labels[BOX_LABELS.mediaHostPort], '17880');
    assert.equal(h.current().runtime.publications.some((entry) => (
        entry.protocol === 'udp' && entry.hostPort === '17880'
    )), true);
    assertNoEngineVolumeCommand(h.calls);
    const removals = h.calls.filter((call) => call.join(' ').includes('container rm -f'));
    assert.equal(removals.length, 2);
});

test('successful replacement gracefully stops core before stopping and removing the old Box', async (t) => {
    const state = fixture(t);
    const old = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 18080,
        id: 'e'.repeat(64),
    });
    const h = harness(state, { initial: old });
    const result = await reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: old } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
        explicitPort: 19090,
    }, h.seams);
    assert.equal(result.action, 'replaced');
    const events = h.calls.map((call) => call.join(' '));
    const graceful = events.findIndex((value) => value.includes('seam stop-ploinky-local'));
    assert.equal(h.calls[graceful].at(-1), state.identity.workspaceRoot,
        'the graceful inner stop runs from the selected workspace root');
    const outerStop = events.findIndex((value) => value.includes('container stop --time 30'));
    const removal = events.findIndex((value) => value.includes('container rm -f'));
    const creation = events.findIndex((value) => value.includes('container create'));
    assert.ok(graceful >= 0 && graceful < outerStop);
    assert.ok(outerStop < removal && removal < creation);
    assertNoEngineVolumeCommand(h.calls);
});

test('ploinky-local replacement stop failure preserves the old same-image Box without candidate cleanup', async (t) => {
    const state = fixture(t);
    const oldImage = 'd'.repeat(64);
    const old = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: oldImage,
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 18080,
        id: 'e'.repeat(64),
    });
    const h = harness(state, {
        initial: old,
        candidateImage: oldImage,
        failLocalStop: true,
    });
    await assert.rejects(() => reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: old } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
        explicitPort: 19090,
    }, h.seams), (error) => (
        /Box container transaction failed/.test(error.message)
            && /ploinky-local stop failed/.test(error.cause?.message || '')
    ));
    assert.equal(h.current(), old);
    assert.equal(old.runtime.running, true);
    assert.equal(h.calls.some((call) => call.join(' ').includes('container stop --time 30')), false);
    assert.equal(h.calls.some((call) => call.join(' ').includes('container rm -f')), false);
    assert.equal(h.calls.some((call) => call.join(' ').includes('container create')), false);
    assertNoEngineVolumeCommand(h.calls);
});

test('missing or corrupt cidfiles are fail-closed primitives', (t) => {
    const state = fixture(t);
    const missing = path.join(state.root, 'missing.cid');
    assert.throws(() => readContainerIdFromCidfile(missing), /missing/);
    const corrupt = path.join(state.root, 'corrupt.cid');
    fs.writeFileSync(corrupt, 'not-an-id\n');
    assert.throws(() => readContainerIdFromCidfile(corrupt), /corrupt/);
});

test('container start captures an immutable cumulative-log baseline before mutation', async () => {
    const calls = [];
    let started = false;
    const runner = {
        query(_command, args) {
            calls.push(['query', ...args]);
            if (args[1] === 'logs') {
                return started
                    ? { ok: true, stdout: storedLogs(`historical\n${BOX_READY_LINE}\n`), stderr: storedLogs('old stderr\n') }
                    : { ok: true, stdout: storedLogs('historical\n'), stderr: storedLogs('old stderr\n') };
            }
            return { ok: true, stdout: 'running\n', stderr: '' };
        },
        run(_command, args) {
            calls.push(['run', ...args]);
            started = true;
        },
    };
    const baseline = captureContainerLogBaseline(
        { name: 'podman' },
        'a'.repeat(64),
        runner,
    );
    assert.deepEqual(baseline, { stdout: storedLogs('historical\n'), stderr: storedLogs('old stderr\n'), diagnostics: '' });
    assert.equal(Object.isFrozen(baseline), true);

    calls.length = 0;
    started = false;
    await startContainerAndWaitReady({ name: 'podman' }, 'a'.repeat(64), runner, {
        stdout: { write() {} },
        stderr: { write() {} },
        intervalMs: 0,
        delay: async () => {},
    });
    assert.deepEqual(calls.map((call) => call.slice(0, 3)), [
        ['query', 'container', 'logs'],
        ['run', 'container', 'start'],
        ['query', 'container', 'logs'],
        ['query', 'container', 'inspect'],
    ]);

    let startCalled = false;
    const failedRunner = {
        query() { return { ok: false, stdout: '', stderr: 'log driver unavailable' }; },
        run() { startCalled = true; },
    };
    await assert.rejects(
        () => startContainerAndWaitReady(
            { name: 'podman' }, 'b'.repeat(64), failedRunner,
        ),
        /capture Box container logs before start/,
    );
    assert.equal(startCalled, false);
    assert.throws(
        () => captureContainerLogBaseline({ name: 'podman' }, 'not-an-id', runner),
        /immutable container ID/,
    );
});

test('historical readiness cannot hide a current-boot runroot failure', async () => {
    const baseline = Object.freeze({
        stdout: storedLogs(`[ploinky-box] first boot\n${BOX_READY_LINE}\n`),
        stderr: '',
    });
    const runner = {
        query(_command, args) {
            if (args[1] === 'logs') {
                return {
                    ok: true,
                    stdout: baseline.stdout,
                    stderr: storedLogs('[ploinky-box] SELF-CHECK FAILED: EACCES, Permission denied: /tmp/storage-run-1000\n'),
                };
            }
            return { ok: true, stdout: 'exited\n', stderr: '' };
        },
    };
    await assert.rejects(
        () => waitForReadyLine({ name: 'podman' }, 'a'.repeat(64), runner, {
            logBaseline: baseline,
            stdout: { write() {} },
            stderr: { write() {} },
        }),
        (error) => /EACCES.*storage-run-1000/.test(error.message)
            && !error.message.includes('first boot'),
    );
});

test('only fresh ready output is streamed and accepted while the Box is running', async () => {
    const baseline = Object.freeze({
        stdout: storedLogs(`old output\n${BOX_READY_LINE}\n`),
        stderr: storedLogs('old diagnostic\n'),
    });
    const stdout = { value: '', write(chunk) { this.value += String(chunk); } };
    const stderr = { value: '', write(chunk) { this.value += String(chunk); } };
    let logReads = 0;
    const runner = {
        query(_command, args) {
            if (args[1] === 'logs') {
                logReads += 1;
                return logReads === 1
                    ? { ok: true, ...baseline }
                    : {
                        ok: true,
                        stdout: baseline.stdout + storedLogs(`current boot\n${BOX_READY_LINE}\n`),
                        stderr: baseline.stderr + storedLogs('current diagnostic\n'),
                    };
            }
            return { ok: true, stdout: 'running\n', stderr: '' };
        },
    };
    await waitForReadyLine({ name: 'podman' }, 'a'.repeat(64), runner, {
        logBaseline: baseline,
        stdout,
        stderr,
        intervalMs: 0,
        delay: async () => {},
    });
    assert.equal(stdout.value, `current boot\n${BOX_READY_LINE}\n`);
    assert.equal(stderr.value, 'current diagnostic\n');
    assert.equal(logReads, 2);
});

test('a fresh ready marker never overrides a terminal state from the same poll', async () => {
    const runner = {
        query(_command, args) {
            if (args[1] === 'logs') {
                return { ok: true, stdout: storedLogs(`${BOX_READY_LINE}\n`), stderr: storedLogs('boot exited\n') };
            }
            return { ok: true, stdout: 'exited\n', stderr: '' };
        },
    };
    await assert.rejects(
        () => waitForReadyLine({ name: 'podman' }, 'a'.repeat(64), runner, {
            logBaseline: EMPTY_LOG_BASELINE,
            stdout: { write() {} },
            stderr: { write() {} },
        }),
        /entered exited.*boot exited/,
    );
});

test('readiness fails closed when either cumulative log stream drifts', async () => {
    for (const stream of ['stdout', 'stderr']) {
        const baseline = { stdout: storedLogs('stdout-before\n'), stderr: storedLogs('stderr-before\n') };
        const current = { ...baseline, [stream]: storedLogs(`${stream}-different\n`) };
        const runner = {
            query(_command, args) {
                if (args[1] === 'logs') return { ok: true, ...current };
                return { ok: true, stdout: 'running\n', stderr: '' };
            },
        };
        await assert.rejects(
            () => waitForReadyLine({ name: 'podman' }, 'a'.repeat(64), runner, {
                logBaseline: baseline,
                stdout: { write() {} },
                stderr: { write() {} },
            }),
            new RegExp(`${stream} log history drifted`),
        );
    }
});

test('readiness cannot succeed without a running-state proof', async () => {
    const runner = {
        query(_command, args) {
            if (args[1] === 'logs') {
                return { ok: true, stdout: storedLogs(`${BOX_READY_LINE}\n`), stderr: '' };
            }
            return { ok: false, stdout: '', stderr: 'inspect unavailable' };
        },
    };
    await assert.rejects(
        () => waitForReadyLine({ name: 'podman' }, 'a'.repeat(64), runner, {
            logBaseline: EMPTY_LOG_BASELINE,
            stdout: { write() {} },
            stderr: { write() {} },
            timeoutMs: 0,
            intervalMs: 0,
            delay: async () => {},
        }),
        /Timed out waiting for exact ready line/,
    );
});

test('readiness failure rereads bounded container self-check diagnostics after exit', async () => {
    let logReads = 0;
    const runner = {
        query(_command, args) {
            if (args[1] === 'logs') {
                logReads += 1;
                if (logReads === 1) {
                    return { ok: true, stdout: '', stderr: '' };
                }
                return {
                    ok: true,
                    stdout: '',
                    stderr: storedLogs('[ploinky-box] SELF-CHECK FAILED: inner runtime is unavailable\n'),
                };
            }
            return { ok: true, stdout: 'exited\n', stderr: '' };
        },
    };
    await assert.rejects(
        () => waitForReadyLine({ name: 'podman' }, 'a'.repeat(64), runner, {
            logBaseline: EMPTY_LOG_BASELINE,
        }),
        /container logs: \[ploinky-box\] SELF-CHECK FAILED: inner runtime is unavailable/,
    );
    assert.equal(logReads, 2);
});

test('readiness explains legacy TUN self-check failures as an access problem', async () => {
    const runner = {
        query(_command, args) {
            if (args[1] === 'logs') {
                return {
                    ok: true,
                    stdout: '',
                    stderr: storedLogs('[ploinky-box] SELF-CHECK FAILED: /dev/net/tun not present\n'),
                };
            }
            return { ok: true, stdout: 'exited\n', stderr: '' };
        },
    };
    await assert.rejects(
        () => waitForReadyLine({ name: 'podman' }, 'a'.repeat(64), runner, {
            logBaseline: EMPTY_LOG_BASELINE,
            stdout: { write() {} },
            stderr: { write() {} },
        }),
        /must exist on the host and be accessible inside the Box for nested networking.*label=disable/,
    );
});

test('readiness streams each Box log line once before readiness', async () => {
    const stdout = { value: '', write(chunk) { this.value += String(chunk); } };
    const stderr = { value: '', write(chunk) { this.value += String(chunk); } };
    let logReads = 0;
    const runner = {
        query(_command, args) {
            if (args[1] === 'logs') {
                logReads += 1;
                return logReads === 1
                    ? { ok: true, stdout: storedLogs('[ploinky-box] Starting runtime self-checks\n'), stderr: '' }
                    : {
                        ok: true,
                        stdout: storedLogs(`[ploinky-box] Starting runtime self-checks\n${BOX_READY_LINE}\n`),
                        stderr: storedLogs('[ploinky-box] diagnostic\n'),
                    };
            }
            return { ok: true, stdout: 'running\n', stderr: '' };
        },
    };
    await waitForReadyLine({ name: 'podman' }, 'a'.repeat(64), runner, {
        logBaseline: EMPTY_LOG_BASELINE,
        stdout,
        stderr,
        intervalMs: 0,
        delay: async () => {},
    });
    assert.equal(stdout.value, `[ploinky-box] Starting runtime self-checks\n${BOX_READY_LINE}\n`);
    assert.equal(stderr.value, '[ploinky-box] diagnostic\n');
});

test('a corrupt cidfile can recover only through rediscovered immutable image identity', async (t) => {
    const state = fixture(t);
    const h = harness(state, { corruptCidfile: true });
    const result = await reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'absent', handles: null },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
    }, h.seams);
    assert.equal(result.action, 'created');
    assert.equal(result.ownership.handles.container.id, 'a'.repeat(64));
});

function retainedStartLock(state) {
    const running = path.join(state.identity.workspaceRoot, '.ploinky', 'running');
    fs.mkdirSync(running, { recursive: true, mode: 0o700 });
    const lockPath = path.join(running, 'workspace-start.json');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, expiresAt: 1 }), { mode: 0o600 });
    const marker = path.join(running, 'no-wait', 'worker.current.json');
    fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
    fs.writeFileSync(marker, 'preserve marker', { mode: 0o600 });
    const preparationPath = path.join(state.identity.workspaceRoot, '.ploinky', 'data', 'edge-routing', 'preparation-lease.json');
    fs.mkdirSync(path.dirname(preparationPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(preparationPath, 'abandoned edge preparation', { mode: 0o600 });
    return { lockPath, marker, preparationPath };
}

function reconciliationArguments(state, h, initial, replacement = false) {
    return {
        identity: state.identity, agentLib: state.agentLib,
        ownership: initial ? { state: 'owned', handles: { container: initial } } : { state: 'absent', handles: null },
        engine: { name: 'podman', identity: 'engine' }, runner: h.runner, lock: state.lock,
        repositoryRoot: state.root, ...(replacement ? { explicitPort: 19090 } : {}),
        stderr: { write() {} },
    };
}

function lifecycleContainer(state, running = true) {
    return containerHandle({
        identity: state.identity, agentLib: state.agentLib, repositoryRoot: state.root,
        imageId: 'd'.repeat(64), imageRef: BOX_IMAGE_REFERENCE, hostPort: 8080,
        id: 'e'.repeat(64), running,
    });
}

test('native pasta migration replaces a legacy Box, verifies IPv4 mode, and then reuses it', async (t) => {
    const state = fixture(t);
    const initial = lifecycleContainer(state);
    initial.runtime.networkMode = 'pasta';
    const h = harness(state, { initial });
    const engine = { name: 'podman', identity: 'engine', hostKind: 'native-linux', rootlessNetworkCmd: 'pasta' };
    const args = { ...reconciliationArguments(state, h, initial), engine, imagePolicy: 'preserve' };
    const migrated = await reconcileBoxContainer(args, h.seams);
    assert.equal(migrated.action, 'replaced');
    assert.notEqual(migrated.containerId, initial.id);
    assert.equal(h.current().runtime.networkMode, 'pasta');
    assert.ok(h.current().runtime.createCommand.includes('pasta:--ipv4-only'));
    migrated.finalize();
    const callsBefore = h.calls.length;
    const reused = await reconcileBoxContainer({
        ...args, ownership: { state: 'owned', handles: { container: h.current() } },
    }, h.seams);
    assert.equal(reused.action, 'reused');
    assert.equal(h.calls.slice(callsBefore).some((call) => call.includes('create') || call.includes('stop')), false);
});

test('PLOINKY_REPOS_SOURCE is Box environment: a change replaces the Box, unset keeps it, an invalid value is refused', async (t) => {
    const state = fixture(t);
    const initial = lifecycleContainer(state);
    const h = harness(state, { initial });
    const args = { ...reconciliationArguments(state, h, initial), imagePolicy: 'preserve', env: {} };
    const replaced = await reconcileBoxContainer({ ...args, reposSource: 'prod' }, h.seams);
    assert.equal(replaced.action, 'replaced');
    const create = h.calls.find((call) => call.includes('create'));
    assert.ok(create.includes('PLOINKY_REPOS_SOURCE=prod'));
    assert.equal(h.current().runtime.environment.PLOINKY_REPOS_SOURCE, 'prod');
    replaced.finalize();
    const owned = () => ({ state: 'owned', handles: { container: h.current() } });
    // Unset keeps the Box's own source; an explicit equal source reuses it.
    for (const reposSource of [undefined, 'prod']) {
        const reused = await reconcileBoxContainer({ ...args, ownership: owned(), reposSource }, h.seams);
        assert.equal(reused.action, 'reused');
    }
    // A targeted command never replaces the Box to change the source.
    await assert.rejects(reconcileBoxContainer({
        ...args, ownership: owned(), reposSource: 'dev', allowReplacement: false,
    }, h.seams), /cannot be reused/);
    // An invalid recorded value is an incompatible Box, never 'dev'.
    const tampered = structuredClone(h.current());
    tampered.runtime.environment.PLOINKY_REPOS_SOURCE = 'dev';
    await assert.rejects(reconcileBoxContainer({
        ...args, ownership: { state: 'owned', handles: { container: tampered } },
    }, h.seams), /PLOINKY_REPOS_SOURCE is invalid/);
});

test('a new Box takes PLOINKY_REPOS_SOURCE from the environment and a failed switch restores the old source', async (t) => {
    const state = fixture(t);
    const created = harness(state);
    const fresh = await reconcileBoxContainer({
        ...reconciliationArguments(state, created, null), imagePolicy: 'preserve',
        env: { PLOINKY_REPOS_SOURCE: 'prod' },
    }, created.seams);
    assert.equal(fresh.action, 'created');
    assert.equal(created.current().runtime.environment.PLOINKY_REPOS_SOURCE, 'prod');

    const initial = lifecycleContainer(state);
    const h = harness(state, { initial, failCandidateReady: true });
    await assert.rejects(reconcileBoxContainer({
        ...reconciliationArguments(state, h, initial), imagePolicy: 'preserve', env: {}, reposSource: 'prod',
    }, h.seams), /ready timeout/);
    const creates = h.calls.filter((call) => call.includes('create'));
    assert.equal(creates.length, 2);
    assert.ok(creates[0].includes('PLOINKY_REPOS_SOURCE=prod'));
    assert.equal(creates[1].some((value) => String(value).startsWith('PLOINKY_REPOS_SOURCE=')), false);
    assert.equal(Object.hasOwn(h.current().runtime.environment, 'PLOINKY_REPOS_SOURCE'), false);
});

test('a failed native pasta migration restores the exact legacy network contract', async (t) => {
    const state = fixture(t);
    const initial = lifecycleContainer(state);
    initial.runtime.networkMode = 'pasta';
    const h = harness(state, { initial, failCandidateReady: true });
    await assert.rejects(reconcileBoxContainer({
        ...reconciliationArguments(state, h, initial), imagePolicy: 'preserve',
        engine: { name: 'podman', identity: 'engine', hostKind: 'native-linux', rootlessNetworkCmd: 'pasta' },
    }, h.seams), /ready timeout/);
    const creates = h.calls.filter((call) => call.includes('create'));
    assert.equal(creates.length, 2);
    assert.ok(creates[0].includes('pasta:--ipv4-only'));
    assert.equal(creates[1].includes('--network'), false);
    assert.equal(h.current().runtime.imageId, initial.runtime.imageId);
    assert.equal(h.current().runtime.running, true);
});

test('fresh creation, stopped reuse and replacement retire only the quiescent inner lease before start', async (t) => {
    for (const scenario of ['fresh', 'stopped', 'replacement', 'running']) {
        const state = fixture(t);
        const initial = scenario === 'fresh' ? null : lifecycleContainer(state, scenario !== 'stopped');
        const h = harness(state, { initial });
        const { lockPath, marker, preparationPath } = retainedStartLock(state);
        const start = h.seams.startAndWaitReady;
        h.seams.startAndWaitReady = async (...args) => {
            assert.equal(fs.existsSync(lockPath), false, scenario);
            assert.equal(fs.existsSync(preparationPath), false, scenario);
            return start(...args);
        };
        await reconcileBoxContainer(reconciliationArguments(state, h, initial, scenario === 'replacement'), h.seams);
        assert.equal(fs.existsSync(lockPath), scenario === 'running', scenario);
        assert.equal(fs.existsSync(preparationPath), scenario === 'running', scenario);
        assert.equal(fs.readFileSync(marker, 'utf8'), 'preserve marker');
    }
});

test('failed candidate readiness and explicit rollback retire candidate leases before restoring the old Box', async (t) => {
    for (const failCandidateReady of [true, false]) {
        const state = fixture(t);
        const initial = lifecycleContainer(state);
        const h = harness(state, { initial, failCandidateReady });
        const { lockPath, marker, preparationPath } = retainedStartLock(state);
        const start = h.seams.startAndWaitReady;
        let starts = 0;
        h.seams.startAndWaitReady = async (...args) => {
            assert.equal(fs.existsSync(lockPath), false);
            assert.equal(fs.existsSync(preparationPath), false);
            starts += 1;
            if (starts === 1) fs.writeFileSync(lockPath, 'candidate lease', { mode: 0o600 });
            if (starts === 1) fs.writeFileSync(preparationPath, 'candidate lease', { mode: 0o600 });
            return start(...args);
        };
        const run = () => reconcileBoxContainer(reconciliationArguments(state, h, initial, true), h.seams);
        if (failCandidateReady) await assert.rejects(run, /ready timeout/);
        else await (await run()).rollback();
        assert.equal(starts, 2);
        assert.equal(fs.existsSync(lockPath), false);
        assert.equal(fs.existsSync(preparationPath), false);
        assert.equal(fs.readFileSync(marker, 'utf8'), 'preserve marker');
    }
});

test('stopped reuse refuses cleanup when exact Box identity or stopped state changed', async (t) => {
    for (const change of ['running', 'different-id', 'foreign', 'absent', 'engine']) {
        const state = fixture(t);
        const initial = lifecycleContainer(state, false);
        const h = harness(state, { initial });
        const { lockPath, preparationPath } = retainedStartLock(state);
        h.seams.discover = () => {
            const observed = structuredClone(initial);
            if (change === 'running') observed.runtime.running = true;
            if (change === 'different-id') observed.id = 'f'.repeat(64);
            return ['foreign', 'absent'].includes(change)
                ? { state: change } : { state: 'owned', handles: { container: observed },
                    ...(change === 'engine' ? { engine: { name: 'podman', identity: 'other' } } : {}) };
        };
        await assert.rejects(() => reconcileBoxContainer(reconciliationArguments(state, h, initial), h.seams), /stopped state changed/);
        assert.equal(fs.existsSync(lockPath), true);
        assert.equal(fs.existsSync(preparationPath), true);
        assert.equal(h.calls.some((call) => call.includes('start')), false);
    }
});

test('fresh creation fails closed if a Box appears before cleanup without removing it', async (t) => {
    const state = fixture(t);
    const h = harness(state);
    const { lockPath, preparationPath } = retainedStartLock(state);
    const unexpected = lifecycleContainer(state);
    unexpected.runtime.imageId = 'c'.repeat(64);
    h.seams.discover = () => ({ state: 'owned', handles: { container: unexpected } });
    await assert.rejects(() => reconcileBoxContainer(reconciliationArguments(state, h, null), h.seams), /must be absent/);
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(fs.existsSync(preparationPath), true);
    assert.equal(h.calls.some((call) => call.includes('rm') || call.includes('create')), false);
});

test('failed old Box stop or removal preserves its lease and performs no new create', async (t) => {
    for (const failure of ['stop', 'remove']) {
        const state = fixture(t);
        const initial = lifecycleContainer(state);
        const h = harness(state, { initial, failLocalStop: failure === 'stop' });
        if (failure === 'remove') h.seams.removeContainer = () => { throw new Error('remove failed'); };
        const { lockPath, preparationPath } = retainedStartLock(state);
        await assert.rejects(() => reconcileBoxContainer(reconciliationArguments(state, h, initial, true), h.seams));
        assert.equal(fs.existsSync(lockPath), true);
        assert.equal(fs.existsSync(preparationPath), true);
        assert.equal(h.calls.some((call) => call.includes('create')), false);
    }
});

test('failed candidate removal prevents lease cleanup and old Box restoration', async (t) => {
    const state = fixture(t);
    const initial = lifecycleContainer(state);
    const h = harness(state, { initial });
    const { lockPath, preparationPath } = retainedStartLock(state);
    const result = await reconcileBoxContainer(reconciliationArguments(state, h, initial, true), h.seams);
    fs.writeFileSync(lockPath, 'live candidate lease', { mode: 0o600 });
    fs.writeFileSync(preparationPath, 'live candidate lease', { mode: 0o600 });
    // Dependencies are captured at reconcile time; fail the underlying removal.
    const run = h.runner.run;
    h.runner.run = (command, args) => {
        if (args[1] === 'rm') throw new Error('remove failed');
        return run(command, args);
    };
    await assert.rejects(() => result.rollback(), /candidate removal/);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), 'live candidate lease');
    assert.equal(h.calls.filter((call) => call.includes('create')).length, 1);
});

test('absence from another engine or with a retained handle cannot authorize lease cleanup', async (t) => {
    for (const mismatch of ['engine', 'handle']) {
        const state = fixture(t);
        const h = harness(state);
        const { lockPath, preparationPath } = retainedStartLock(state);
        h.seams.discover = () => ({
            state: 'absent',
            ...(mismatch === 'engine' ? { engine: { name: 'podman', identity: 'other' } }
                : { handles: { container: lifecycleContainer(state) } }),
        });
        await assert.rejects(() => reconcileBoxContainer(reconciliationArguments(state, h, null), h.seams), /must be absent/);
        assert.equal(fs.existsSync(lockPath), true);
        assert.equal(fs.existsSync(preparationPath), true);
        assert.equal(h.calls.some((call) => call.includes('rm') || call.includes('create')), false);
    }
});

function sameWorkspaceDesired(state) {
    return {
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'a'.repeat(64),
        imageRef: 'runtime',
        hostPort: 19090,
    };
}

test('admission requires the exact same-path workspace bind, working directory, and root', (t) => {
    const state = fixture(t);
    const desired = sameWorkspaceDesired(state);
    const root = state.identity.workspaceRoot;
    const exact = () => containerHandle({ ...desired, id: 'b'.repeat(64) });
    assert.doesNotThrow(() => validateContainerConfiguration(exact(), desired));

    const replaceWorkspaceMount = (handle, replacement) => {
        handle.runtime.mounts = handle.runtime.mounts.flatMap((mount) => (
            mount.destination === root ? replacement(mount) : [mount]
        ));
    };
    const otherRoot = path.join(state.root, 'other-workspace');
    fs.mkdirSync(otherRoot);
    const cases = [
        ['stale fixed-path layout', /environment allowlist is incompatible/, (handle) => {
            handle.runtime.environment.PLOINKY_WORKSPACE_ROOT = '/workspace';
            handle.runtime.workingDir = '/workspace';
            replaceWorkspaceMount(handle, (mount) => [{ ...mount, destination: '/workspace' }]);
        }],
        ['stale fixed-path bind with current environment', /mount .* is incompatible/, (handle) => {
            replaceWorkspaceMount(handle, (mount) => [{ ...mount, destination: '/workspace' }]);
        }],
        ['additional fixed-path grant', /mount set is incompatible/, (handle) => {
            handle.runtime.mounts.push({ type: 'bind', name: '', source: root, destination: '/workspace', rw: true });
        }],
        ['another workspace root', /environment allowlist is incompatible/, (handle) => {
            handle.runtime.environment.PLOINKY_WORKSPACE_ROOT = otherRoot;
            handle.runtime.workingDir = otherRoot;
            replaceWorkspaceMount(handle, (mount) => [{ ...mount, source: otherRoot, destination: otherRoot }]);
        }],
        ['bind source differs from its destination', /mount .* is incompatible/, (handle) => {
            replaceWorkspaceMount(handle, (mount) => [{ ...mount, source: otherRoot }]);
        }],
        ['read-only workspace bind', /mount .* is incompatible/, (handle) => {
            replaceWorkspaceMount(handle, (mount) => [{ ...mount, rw: false }]);
        }],
        ['missing workspace bind', /mount set is incompatible/, (handle) => {
            replaceWorkspaceMount(handle, () => []);
        }],
        ['missing workspace root environment', /environment allowlist is incompatible/, (handle) => {
            delete handle.runtime.environment.PLOINKY_WORKSPACE_ROOT;
        }],
        ['neutral image working directory', /working directory is not its workspace root/, (handle) => {
            handle.runtime.workingDir = '/';
        }],
        ['working directory below the root', /working directory is not its workspace root/, (handle) => {
            handle.runtime.workingDir = path.join(root, 'nested');
        }],
    ];
    for (const [name, pattern, mutate] of cases) {
        const handle = exact();
        mutate(handle);
        assert.throws(() => validateContainerConfiguration(handle, desired), pattern, name);
    }
    assert.throws(() => validateContainerConfiguration(exact(), {
        ...desired,
        identity: buildWorkspaceIdentity(otherRoot, { markerFound: true }),
    }), /incompatible/, 'a Box is never admitted for another workspace identity');
});

test('the AgentLib alias shadow follows the selected workspace root', (t) => {
    const state = fixture(t);
    const desired = sameWorkspaceDesired(state);
    const handle = containerHandle({ ...desired, id: 'b'.repeat(64) });
    const root = state.identity.workspaceRoot;
    const alias = handle.runtime.mounts.find((mount) => mount.destination === `${root}/achillesAgentLib`);
    assert.deepEqual(alias, {
        type: 'bind', name: '', source: state.agentLib.sourceDir, destination: `${root}/achillesAgentLib`, rw: false,
    });
    assert.doesNotThrow(() => validateContainerConfiguration(handle, desired));
    // A writable alias, or one left at the retired fixed path, is a bypass.
    const writable = containerHandle({ ...desired, id: 'b'.repeat(64) });
    writable.runtime.mounts = writable.runtime.mounts.map((mount) => (
        mount.destination === alias.destination ? { ...mount, rw: true } : mount
    ));
    assert.throws(() => validateContainerConfiguration(writable, desired), /mount .*achillesAgentLib is incompatible/);
    const retired = containerHandle({ ...desired, id: 'b'.repeat(64) });
    retired.runtime.mounts = retired.runtime.mounts.map((mount) => (
        mount.destination === alias.destination ? { ...mount, destination: '/workspace/achillesAgentLib' } : mount
    ));
    assert.throws(() => validateContainerConfiguration(retired, desired), /mount .*achillesAgentLib is incompatible/);
});

test('an unmountable workspace root is rejected before any engine, image, or data mutation', async (t) => {
    const state = fixture(t);
    const initial = lifecycleContainer(state);
    const colonWorkspace = path.join(state.root, 'pro:ject');
    fs.mkdirSync(path.join(colonWorkspace, '.ploinky'), { recursive: true });
    const colonState = {
        ...state,
        identity: buildWorkspaceIdentity(colonWorkspace, { markerFound: true }),
    };
    colonState.lock = { ...state.lock, assertHeld(instance) { assert.equal(instance, colonState.identity.instance); } };
    const h = harness(colonState, { initial, realDataPaths: true });
    await assert.rejects(
        reconcileBoxContainer(reconciliationArguments(colonState, h, initial, true), h.seams),
        (error) => error.code === 'PLOINKY_BOX_WORKSPACE_ROOT_INVALID' && /contains ':'/.test(error.message),
    );
    assert.deepEqual(h.calls, []);
    assert.equal(h.current(), initial);
    assert.equal(dataDirectoriesExist(colonState.identity), false);
    assert.throws(() => containerCreateArgs({
        identity: colonState.identity,
        dataFingerprints: DATA_FINGERPRINTS,
        agentLib: state.agentLib,
        imageId: 'a'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 19090,
        repositoryRoot: state.root,
        cidfile: path.join(state.lock.path, 'candidate.cid'),
    }), /contains ':'/);
});

test('create arguments carry spaces, Unicode, metacharacters, and symlink selections as exact values', (t) => {
    const state = fixture(t);
    const unusual = path.join(state.base, "proiect ăîș $(touch owned);'\"&|*");
    const target = path.join(state.base, 'canonical project');
    const link = path.join(state.base, 'selected link');
    fs.mkdirSync(path.join(unusual, '.ploinky'), { recursive: true });
    fs.mkdirSync(path.join(target, '.ploinky'), { recursive: true });
    fs.symlinkSync(target, link, 'dir');
    for (const selected of [unusual, link]) {
        const identity = buildWorkspaceIdentity(selected, { markerFound: true });
        const canonical = fs.realpathSync(selected);
        const agentLib = agentLibFixture(canonical);
        assert.equal(agentLib.sourceDir, path.join(canonical, 'achillesAgentLib'));
        const args = containerCreateArgs({
            identity,
            dataFingerprints: DATA_FINGERPRINTS,
            agentLib,
            imageId: 'a'.repeat(64),
            imageRef: BOX_IMAGE_REFERENCE,
            hostPort: 19090,
            repositoryRoot: state.root,
            cidfile: path.join(state.lock.path, 'candidate.cid'),
        });
        assert.equal(args.filter((value) => value === `${selected}:${selected}`).length, 1);
        assert.equal(args[args.indexOf('--workdir') + 1], selected);
        assert.equal(args.includes(`PLOINKY_WORKSPACE_ROOT=${selected}`), true);
        // Containment was proven on the canonical source; the alias keeps the
        // selected spelling that the Box actually mounts.
        assert.equal(args.includes(`${agentLib.sourceDir}:${selected}/achillesAgentLib:ro`), true);
        const handle = containerHandle({
            identity, agentLib, repositoryRoot: state.root, imageId: 'a'.repeat(64),
            imageRef: 'runtime', hostPort: 19090, id: 'b'.repeat(64),
        });
        assert.doesNotThrow(() => validateContainerConfiguration(handle, {
            identity, agentLib, repositoryRoot: state.root, imageId: 'a'.repeat(64), imageRef: 'runtime', hostPort: 19090,
        }));
    }
    assert.equal(fs.existsSync(path.join(state.base, 'owned')), false);
    assert.equal(fs.existsSync('owned'), false);
});

test('two workspaces render independent identities and same-path binds', (t) => {
    const state = fixture(t);
    const first = path.join(state.base, 'project');
    const second = path.join(state.base, 'project-other');
    const identities = [first, second].map((root) => {
        fs.mkdirSync(path.join(root, '.ploinky'), { recursive: true });
        return buildWorkspaceIdentity(root, { markerFound: true });
    });
    assert.notEqual(identities[0].instance, identities[1].instance);
    assert.notEqual(identities[0].pathHash, identities[1].pathHash);
    const rendered = identities.map((identity) => containerCreateArgs({
        identity,
        dataFingerprints: DATA_FINGERPRINTS,
        agentLib: agentLibFixture(identity.workspaceRoot),
        imageId: 'a'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 19090,
        repositoryRoot: state.root,
        cidfile: path.join(state.lock.path, 'candidate.cid'),
    }));
    assert.equal(rendered[0].includes(`${first}:${first}`), true);
    assert.equal(rendered[0].some((value) => value.includes(second)), false);
    assert.equal(rendered[1].includes(`${second}:${second}`), true);
    assert.equal(rendered[1].some((value) => value.startsWith(`${first}:`) || value === `PLOINKY_WORKSPACE_ROOT=${first}`), false);
});

test('a Box that needs replacement is refused before any mutation when replacement is not allowed', async (t) => {
    const state = fixture(t);
    const old = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 18080,
        mediaHostPort: 17880,
        id: 'e'.repeat(64),
    });
    const h = harness(state, { initial: old });
    await assert.rejects(() => reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: old } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
        // A different publication requires replacement.
        explicitPort: 19090,
        allowReplacement: false,
    }, h.seams), { code: 'PLOINKY_BOX_REPLACEMENT_REFUSED' });
    assert.equal(h.current(), old);
    assert.equal(h.current().runtime.running, true);
    for (const forbidden of ['preflight', 'stop-ploinky-local', 'container rm', 'container create', 'container stop', ' pull']) {
        assert.equal(h.calls.some(call => call.join(' ').includes(forbidden)), false, forbidden);
    }
});

test('required existing identity rejects absent, substituted and changed wiring before mutations', async t => {
    for (const scenario of ['absent', 'substituted', 'publication', 'image']) {
        const state = fixture(t);
        const current = containerHandle({ identity: state.identity, agentLib: state.agentLib,
            repositoryRoot: state.root, imageId: 'd'.repeat(64), imageRef: BOX_IMAGE_REFERENCE,
            hostPort: 8080, id: 'e'.repeat(64) });
        const h = harness(state, { initial: scenario === 'absent' ? null : current });
        const discover = h.seams.discover;
        h.seams.discover = () => ({ ...discover(), engine: { name: 'podman', identity: 'engine' } });
        const options = { identity: state.identity, agentLib: state.agentLib,
            ownership: { state: scenario === 'absent' ? 'absent' : 'owned', handles: { container: current } },
            engine: { name: 'podman', identity: 'engine' }, runner: h.runner, lock: state.lock,
            repositoryRoot: state.root, requireExistingContainerId: 'e'.repeat(64) };
        if (scenario === 'substituted') options.requireExistingContainerId = 'f'.repeat(64);
        if (scenario === 'publication') options.explicitPort = 19090;
        if (scenario === 'image') options.imageRef = 'other-image';
        await assert.rejects(reconcileBoxContainer(options, h.seams), scenario === 'publication' || scenario === 'image'
            ? { code: 'PLOINKY_BOX_REPLACEMENT_REFUSED' } : /Required existing Box identity/);
        for (const forbidden of ['preflight', 'stop-ploinky-local', 'container rm', 'container create', 'container stop', 'pull']) {
            assert.equal(h.calls.some(call => call.join(' ').includes(forbidden)), false, `${scenario}: ${forbidden}`);
        }
    }
});

test('guarded native start reuses the same stopped Box and validates dependencies without follow-on rewiring', async t => {
    const state = fixture(t);
    const current = containerHandle({ identity: state.identity, agentLib: state.agentLib,
        repositoryRoot: state.root, imageId: 'd'.repeat(64), imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080, id: 'e'.repeat(64), running: false });
    const h = harness(state, { initial: current });
    const discover = () => ({ ...h.seams.discover(), engine: { name: 'podman', identity: 'engine' } });
    let dependencyChecks = 0;
    h.seams.verifyExistingDependencies = () => { dependencyChecks++; };
    h.seams.discover = (() => { const original = h.seams.discover; return () => ({ ...original(), engine: { name: 'podman', identity: 'engine' } }); })();
    let starts = 0;
    let gpuScans = 0;
    const supervisor = createBoxSupervisor({ hostStateGuard: PERMISSIVE_HOST_STATE_GUARD,
        repositoryRoot: state.root, launchCwd: state.identity.workspaceRoot,
        env: {}, platform: 'linux', resolveIdentity: () => state.identity, discover,
        lockManager: { async acquire() { return { ...state.lock, release() {} }; } }, runner: h.runner,
        updateHostState: { read() { return null; }, write() {}, remove() {} },
        selectAgentLib: async () => ({ selection: state.agentLib }),
        reconcile: options => reconcileBoxContainer(options, h.seams),
        readEdgeDesired: () => null, resolveHostReachableIpv4: async () => '', captureCoreStartArgv: () => null,
        startCore: async () => { starts++; }, healthCheck: async () => {},
        revalidateAgentLibSource() {}, commitAgentLibSelection() {},
        // A failure thrown here would be swallowed by the GPU re-check, so the call is counted instead.
        scanGpuAgents() { gpuScans++; return []; },
    });
    const result = await supervisor.runStartTransaction(['start'], { requireExistingContainerId: current.id });
    assert.equal(gpuScans, 0, 'guarded resume must not discover new GPU declarations');
    assert.equal(result.containerId, current.id);
    assert.equal(starts, 1);
    assert.equal(dependencyChecks, 2);
    assert.equal(h.calls.some(call => call.some(value => String(value).includes('prepareImageDependencies({readOnly:true'))), true);
    for (const forbidden of ['container create', 'container rm', 'pull']) {
        assert.equal(h.calls.some(call => call.join(' ').includes(forbidden)), false, forbidden);
    }
});

test('guarded stopped reuse refuses dependency repair before any container start, including a last-moment cache change', async t => {
    for (const fault of ['missing', 'corrupt', 'forbidden', 'late-change']) {
        const state = fixture(t);
        const root = state.identity.dataPaths.dependencies;
        fs.mkdirSync(path.join(root, 'mcp-sdk'), { recursive: true });
        fs.writeFileSync(path.join(root, 'mcp-sdk/package.json'), JSON.stringify({ name: '@modelcontextprotocol/sdk',
            version: '1.0.0', exports: { '.': './index.mjs' } }));
        fs.writeFileSync(path.join(root, 'mcp-sdk/index.mjs'), 'export {};');
        const marker = path.join(root, DEPENDENCY_MARKER_NAME);
        fs.writeFileSync(marker, JSON.stringify({ schema: 'ploinky.box.dependencies/v2',
            providedLibraries: { 'mcp-sdk': { kind: 'image', library: 'mcp-sdk', supplyingImageId: `sha256:${'d'.repeat(64)}` } } }));
        if (fault === 'missing') fs.unlinkSync(marker);
        if (fault === 'corrupt') fs.writeFileSync(marker, '{');
        if (fault === 'forbidden') fs.mkdirSync(path.join(root, 'achillesAgentLib'));
        const current = containerHandle({ identity: state.identity, agentLib: state.agentLib,
            repositoryRoot: state.root, imageId: 'd'.repeat(64), imageRef: BOX_IMAGE_REFERENCE,
            hostPort: 8080, id: 'e'.repeat(64), running: false });
        const h = harness(state, { initial: current });
        const discover = h.seams.discover;
        h.seams.discover = () => ({ ...discover(), engine: { name: 'podman', identity: 'engine' } });
        if (fault === 'late-change') {
            let checks = 0;
            h.seams.verifyExistingDependencies = options => {
                if (++checks === 2) fs.writeFileSync(marker, '{');
                return assertExistingImageDependencies(options);
            };
        }
        await assert.rejects(reconcileBoxContainer({ identity: state.identity, agentLib: state.agentLib,
            ownership: { state: 'owned', handles: { container: current } }, engine: { name: 'podman', identity: 'engine' },
            runner: h.runner, lock: state.lock, repositoryRoot: state.root, requireExistingContainerId: current.id,
        }, h.seams), /dependencies require repair|forbidden Box-installed/);
        assert.equal(current.runtime.running, false);
        assert.equal(h.calls.some(call => call.join(' ').includes('container start')), false);
        assert.equal(h.calls.some(call => call[0] === 'run' || call[0] === 'stream'), false);
    }
});

test('replacement validation is non-settling while finalization ends rollback authority', async (t) => {
    for (const settle of [false, true]) {
        const state = fixture(t);
        const old = containerHandle({
            identity: state.identity,
            agentLib: state.agentLib,
            repositoryRoot: state.root,
            imageId: 'd'.repeat(64),
            imageRef: BOX_IMAGE_REFERENCE,
            hostPort: 18080,
            mediaHostPort: 17880,
            id: 'e'.repeat(64),
        });
        const h = harness(state, { initial: old });
        const result = await reconcileBoxContainer({
            identity: state.identity,
            agentLib: state.agentLib,
            ownership: { state: 'owned', handles: { container: old } },
            engine: { name: 'podman', identity: 'engine' },
            runner: h.runner,
            lock: state.lock,
            repositoryRoot: state.root,
            explicitPort: 19090,
        }, h.seams);
        assert.equal(result.action, 'replaced');
        result.validate();
        result.validate();
        if (settle) {
            result.finalize();
            assert.throws(() => result.validate(), /already settled/);
            assert.deepEqual(await result.rollback(), { action: 'already-settled' });
        } else {
            const rolledBack = await result.rollback();
            assert.equal(rolledBack.action, 'restored');
            assert.equal(h.current().runtime.imageId, 'd'.repeat(64));
        }
    }
});

test('reused Boxes expose the same exact-ownership validation without settling', async (t) => {
    const state = fixture(t);
    const current = containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 8080,
        id: 'e'.repeat(64),
    });
    const h = harness(state, { initial: current });
    const result = await reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: current } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
        allowReplacement: false,
    }, h.seams);
    assert.equal(result.action, 'reused');
    result.validate();
    h.current().runtime.running = false;
    assert.throws(() => result.validate());
});

test('an owned legacy N:7882 Box is replaced without an explicit media port, and targeted commands refuse it', async (t) => {
    const legacyBox = (state) => containerHandle({
        identity: state.identity,
        agentLib: state.agentLib,
        repositoryRoot: state.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 18080,
        mediaHostPort: 17891,
        mediaContainerPort: 7882,
        id: 'e'.repeat(64),
    });
    const reconcile = (state, h, old, extra = {}) => reconcileBoxContainer({
        identity: state.identity,
        agentLib: state.agentLib,
        ownership: { state: 'owned', handles: { container: old } },
        engine: { name: 'podman', identity: 'engine' },
        runner: h.runner,
        lock: state.lock,
        repositoryRoot: state.root,
        explicitMediaPort: undefined,
        ...extra,
    }, h.seams);

    const state = fixture(t);
    const old = legacyBox(state);
    const h = harness(state, { initial: old });
    const result = await reconcile(state, h, old);
    assert.equal(result.action, 'replaced');
    assert.equal(result.mediaHostPort, 17891);
    const create = h.calls.find((call) => call.join(' ').includes('container create'));
    assert.equal(create.includes('0.0.0.0:17891:17891/udp'), true);
    assert.equal(create.includes('PLOINKY_BOX_MEDIA_PORT=17891'), true);
    assert.equal(create.includes('0.0.0.0:17891:7882/udp'), false);
    assert.equal(h.current().runtime.environment.PLOINKY_BOX_MEDIA_PORT, '17891');

    // A targeted command never replaces: the legacy Box is refused untouched.
    const targetedState = fixture(t);
    const targetedOld = legacyBox(targetedState);
    const targeted = harness(targetedState, { initial: targetedOld });
    await assert.rejects(
        () => reconcile(targetedState, targeted, targetedOld, { allowReplacement: false }),
        { code: 'PLOINKY_BOX_REPLACEMENT_REFUSED' },
    );
    assert.equal(targeted.current(), targetedOld);
    assert.equal(targeted.calls.some((call) => call.join(' ').includes('container create')), false);

    // A current N:N Box with the variable stays reusable, with no explicit port.
    const currentState = fixture(t);
    const current = containerHandle({
        identity: currentState.identity,
        agentLib: currentState.agentLib,
        repositoryRoot: currentState.root,
        imageId: 'd'.repeat(64),
        imageRef: BOX_IMAGE_REFERENCE,
        hostPort: 18080,
        mediaHostPort: 17891,
        id: 'e'.repeat(64),
    });
    const reuse = harness(currentState, { initial: current });
    const reused = await reconcile(currentState, reuse, current, { imagePolicy: 'preserve' });
    assert.equal(reused.action, 'reused');
    assert.equal(reuse.calls.some((call) => call.join(' ').includes('container create')), false);
});
