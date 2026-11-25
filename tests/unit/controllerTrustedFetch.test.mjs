import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPrivateStore } from '../../cli/utils/editableRepos/privateStore.mjs';
import {
    DEFAULT_TRUSTED_HOSTS, TRUSTED_HOSTS_VAR, UPSTREAM_REF, fetchUpstream, lsRemoteUpstream, resolveTrustedHosts,
    validateTrustedOrigin,
} from '../../cli/utils/editableRepos/trustedFetch.mjs';

// AC0a-7 (trusted destinations) adapted to r4.2. No test contacts GitHub or any
// external host: `https://github.com/...` is reached only through a local
// CONNECT proxy that terminates TLS with a per-run test CA and serves a local
// bare repository through `git http-backend`. The routing arguments are added
// by an injected runner, and a child_process guard refuses any network git
// process that lacks them, so a broken seam fails instead of reaching GitHub.

const SENTINEL = 'ploinky-sentinel-token-7f3c9a1e5d';
const USERNAME = 'x-access-token';
const BASIC = Buffer.from(`${USERNAME}:${SENTINEL}`).toString('base64');
const credentials = { host: 'github.com', username: USERNAME, token: SENTINEL };

const spawned = [];
const realExecFile = childProcess.execFile;
const realExecFileSync = childProcess.execFileSync;
let routeMarker = null;
function record(file, args, options) {
    const entry = { file, args: [...(args || [])], env: { ...(options?.env || {}) }, cwd: options?.cwd };
    spawned.push(entry);
    const network = entry.args.includes('fetch') || entry.args.includes('ls-remote') || entry.args.includes('clone');
    if (file === 'git' && network && !entry.args.some(arg => routeMarker && arg === routeMarker)) {
        throw new Error('test_guard_unrouted_network_git');
    }
}
childProcess.execFile = function execFileSpy(file, args, options, callback) {
    record(file, args, options);
    return realExecFile.call(this, file, args, options, callback);
};
childProcess.execFileSync = function execFileSyncSpy(file, args, options) {
    record(file, args, options);
    return realExecFileSync.call(this, file, args, options);
};
const realSpawn = childProcess.spawn;
childProcess.spawn = function spawnSpy(file, args, options) {
    record(file, args, options);
    return realSpawn.call(this, file, args, options);
};
syncBuiltinESMExports();

function fixtureEnv(home) {
    return { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
}

// A per-run test CA and a leaf for the fake hosts, encoded here in DER so the
// suite needs no openssl binary (the Linux test image has none).
const der = {
    tlv: (tag, ...parts) => {
        const body = Buffer.concat(parts);
        const length = body.length < 128 ? Buffer.from([body.length])
            : Buffer.concat([Buffer.from([0x80 | Math.ceil(body.length.toString(16).length / 2)]),
                Buffer.from(body.length.toString(16).padStart(Math.ceil(body.length.toString(16).length / 2) * 2, '0'), 'hex')]);
        return Buffer.concat([Buffer.from([tag]), length, body]);
    },
    oid: value => {
        const [first, second, ...rest] = value.split('.').map(Number);
        const bytes = [first * 40 + second];
        for (const part of rest) {
            const chunk = [part & 0x7f];
            for (let rest7 = part >> 7; rest7 > 0; rest7 >>= 7) chunk.unshift((rest7 & 0x7f) | 0x80);
            bytes.push(...chunk);
        }
        return der.tlv(0x06, Buffer.from(bytes));
    },
};
const seq = (...parts) => der.tlv(0x30, ...parts);
const name = cn => seq(der.tlv(0x31, seq(der.oid('2.5.4.3'), der.tlv(0x0c, Buffer.from(cn)))));
const utcTime = date => der.tlv(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/gu, '').slice(2, 14)}Z`));
const extension = (oid, value, critical = false) => seq(der.oid(oid),
    ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), der.tlv(0x04, value));

function certificate({ subject, issuer, publicKey, signingKey, serial, ca, hosts, issuerKeyId }) {
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const keyId = createHash('sha1').update(spki).digest();
    const algorithm = seq(der.oid('1.2.840.10045.4.3.2'));
    const extensions = [
        extension('2.5.29.19', ca ? seq(Buffer.from([0x01, 0x01, 0xff])) : seq(), true),
        extension('2.5.29.15', der.tlv(0x03, ca ? Buffer.from([0x01, 0x06]) : Buffer.from([0x07, 0x80])), true),
        extension('2.5.29.14', der.tlv(0x04, keyId)),
        extension('2.5.29.35', seq(der.tlv(0x80, issuerKeyId || keyId))),
        ...(hosts ? [extension('2.5.29.17', seq(...hosts.map(host => der.tlv(0x82, Buffer.from(host))))),
            extension('2.5.29.37', seq(der.oid('1.3.6.1.5.5.7.3.1')))] : []),
    ];
    const now = Date.now();
    const tbs = seq(der.tlv(0xa0, der.tlv(0x02, Buffer.from([2]))), der.tlv(0x02, Buffer.from([serial])), algorithm,
        name(issuer), seq(utcTime(new Date(now - 3600e3)), utcTime(new Date(now + 2 * 86400e3))), name(subject), spki,
        der.tlv(0xa3, seq(...extensions)));
    const signature = sign('sha256', tbs, signingKey);
    const body = seq(tbs, algorithm, der.tlv(0x03, Buffer.from([0]), signature)).toString('base64');
    return { pem: `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/gu).join('\n')}\n-----END CERTIFICATE-----\n`, keyId };
}

function makeCertificates(dir) {
    const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const leafKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ca = certificate({ subject: 'ploinky-test-ca', issuer: 'ploinky-test-ca', publicKey: caKeys.publicKey,
        signingKey: caKeys.privateKey, serial: 1, ca: true });
    const leaf = certificate({ subject: 'github.com', issuer: 'ploinky-test-ca', publicKey: leafKeys.publicKey,
        signingKey: caKeys.privateKey, serial: 2, ca: false, hosts: ['github.com', 'evil.example', 'gitlab.example'],
        issuerKeyId: ca.keyId });
    fs.writeFileSync(path.join(dir, 'ca.pem'), ca.pem);
    return { ca: path.join(dir, 'ca.pem'), key: leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: leaf.pem };
}

async function startFakeGitHub({ projectRoot, certs, home }) {
    const requests = [];
    const connects = [];
    const redirects = new Map();
    const failures = new Set();
    // Requests under a stalled prefix are accepted and never answered.
    const stalls = new Set();
    const stalled = [];
    const origin = http.createServer((req, res) => {
        const url = new URL(req.url, `https://${req.headers.host}`);
        requests.push({ host: req.headers.host, path: url.pathname, authorization: req.headers.authorization || null });
        if ([...stalls].some(prefix => url.pathname.startsWith(prefix))) {
            const record = { path: url.pathname, closed: false };
            stalled.push(record);
            req.socket.on('close', () => { record.closed = true; });
            return;
        }
        for (const [prefix, location] of redirects) {
            if (url.pathname.startsWith(prefix)) { res.writeHead(301, { location }); res.end(); return; }
        }
        if ([...failures].some(prefix => url.pathname.startsWith(prefix))) {
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end(`server failure echo: ${req.headers.authorization || ''}`);
            return;
        }
        const child = realSpawn('git', ['http-backend'], { env: {
            PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_PROJECT_ROOT: path.join(projectRoot, req.headers.host), GIT_HTTP_EXPORT_ALL: '1',
            PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method,
            CONTENT_TYPE: req.headers['content-type'] || '', GIT_PROTOCOL: req.headers['git-protocol'] || '',
            HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '', REMOTE_ADDR: '127.0.0.1',
        } });
        req.pipe(child.stdin);
        child.stdin.on('error', () => {});
        const chunks = [];
        child.stdout.on('data', chunk => chunks.push(chunk));
        child.stderr.resume();
        child.on('close', () => {
            const data = Buffer.concat(chunks);
            const split = data.indexOf('\r\n\r\n');
            if (split < 0) { res.writeHead(500); res.end(); return; }
            let status = 200;
            const headers = {};
            for (const line of data.subarray(0, split).toString('latin1').split('\r\n')) {
                const colon = line.indexOf(':');
                const name = line.slice(0, colon).trim();
                const value = line.slice(colon + 1).trim();
                if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
                else headers[name] = value;
            }
            res.writeHead(status, headers);
            res.end(data.subarray(split + 4));
        });
    });
    const sockets = new Set();
    const proxy = http.createServer((req, res) => { requests.push({ proxyRequest: req.url }); res.writeHead(405); res.end(); });
    proxy.on('connect', (req, socket) => {
        connects.push(req.url);
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        origin.emit('connection', new tls.TLSSocket(socket, { isServer: true, key: certs.key, cert: certs.cert }));
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    return {
        proxyUrl: `http://127.0.0.1:${proxy.address().port}`, requests, connects, redirects, failures, stalls, stalled,
        close: () => new Promise(resolve => {
            for (const socket of sockets) socket.destroy();
            proxy.close(resolve);
        }),
    };
}

async function world(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-fetch-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'fixture-home');
    fs.mkdirSync(home);
    const env = fixtureEnv(home);
    const certs = makeCertificates(fs.mkdirSync(path.join(root, 'certs'), { recursive: true }));
    const work = path.join(root, 'work');
    const files = {
        'top': 'top', 'agents/alpha/in': 'alpha', 'agents/alpha/deep/nested': 'deep', 'agents/beta/out': 'beta',
        'data/campaign.csv': 'campaign', 'agents/alpha/.roboteam/state': 'robot',
    };
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
        fs.writeFileSync(path.join(work, name), content);
    }
    const git = (cwd, ...args) => realExecFileSync('git', ['-C', cwd, ...args], { env, stdio: 'pipe' });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'add', '--all');
    git(work, 'commit', '-qm', 'fixture');
    const commit = git(work, 'rev-parse', 'HEAD').toString().trim();
    const projectRoot = path.join(root, 'served');
    for (const host of ['github.com', 'evil.example', 'gitlab.example']) {
        const bare = path.join(projectRoot, host, 'o', 'r.git');
        fs.mkdirSync(path.dirname(bare), { recursive: true });
        realExecFileSync('git', ['clone', '-q', '--bare', work, bare], { env, stdio: 'pipe' });
        git(bare, 'config', 'uploadpack.allowFilter', 'true');
        git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    }
    const blobOid = name => git(work, 'rev-parse', `HEAD:${name}`).toString().trim();
    const fake = await startFakeGitHub({ projectRoot, certs, home });
    t.after(() => fake.close());
    routeMarker = `http.proxy=${fake.proxyUrl}`;
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace);
    // Tests reach the fake only through the store's test transport.
    const transport = { proxy: fake.proxyUrl, caFile: certs.ca };
    const storeFor = (name, extra = {}) => createPrivateStore(name, { workspaceRoot: workspace,
        testTransport: { ...transport, ...extra } });
    const store = storeFor('repo');
    const storeGit = args => realExecFileSync('git', [`--git-dir=${store.directory}`, ...args],
        { env: { ...env, GIT_NO_LAZY_FETCH: '1' }, stdio: 'pipe' }).toString();
    return { root, env, work, commit, blobOid, fake, store, storeFor, storeGit, workspace };
}

const entry = (extra = {}) => ({ name: 'repo', origin: 'https://github.com/o/r.git', branch: 'main', ...extra });

function storeBytes(directory) {
    const found = [];
    const walk = dir => {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, item.name);
            if (item.isDirectory()) walk(full);
            else if (item.isFile()) found.push(fs.readFileSync(full));
        }
    };
    walk(directory);
    return Buffer.concat(found);
}

function assertNoSecret(value, where) {
    const text = Buffer.isBuffer(value) ? value.toString('latin1') : String(value);
    assert.equal(text.includes(SENTINEL), false, `${where} contains the literal token`);
    assert.equal(text.includes(BASIC), false, `${where} contains the Basic credential`);
}

async function captureOutput(fn) {
    const chunks = [];
    const originals = { out: process.stdout.write, err: process.stderr.write, log: console.log, error: console.error,
        warn: console.warn };
    // The test runner's own protocol is written as Buffers; pass it through.
    const capture = original => function write(chunk, ...rest) {
        if (typeof chunk !== 'string') return original.call(this, chunk, ...rest);
        chunks.push(chunk);
        return true;
    };
    process.stdout.write = capture(originals.out);
    process.stderr.write = capture(originals.err);
    console.log = (...args) => chunks.push(args.join(' '));
    console.error = (...args) => chunks.push(args.join(' '));
    console.warn = (...args) => chunks.push(args.join(' '));
    try { return { result: await fn(), output: chunks.join('') }; }
    catch (error) { return { error, output: chunks.join('') }; }
    finally {
        process.stdout.write = originals.out;
        process.stderr.write = originals.err;
        console.log = originals.log;
        console.error = originals.error;
        console.warn = originals.warn;
    }
}

test('trusted hosts come from PLOINKY_TRUSTED_GIT_HOSTS with github.com as default', async () => {
    const asked = [];
    assert.deepEqual(await resolveTrustedHosts({ resolveVar: name => { asked.push(name); return ''; } }), ['github.com']);
    assert.deepEqual(asked, [TRUSTED_HOSTS_VAR]);
    assert.deepEqual(DEFAULT_TRUSTED_HOSTS, ['github.com']);
    assert.deepEqual(await resolveTrustedHosts({ resolveVar: () => 'GitHub.com, gitlab.example  github.com' }),
        ['github.com', 'gitlab.example']);
    for (const bad of ['https://github.com', 'github.com/o', 'github.com:443', 'user@github.com', '-github.com']) {
        await assert.rejects(resolveTrustedHosts({ resolveVar: () => bad }), /invalid_trusted_hosts/, bad);
    }
});

test('untrusted origins are refused before any git process starts', async t => {
    const w = await world(t);
    const refusedOrigins = [
        'http://github.com/o/r.git', 'ssh://git@github.com/o/r.git', 'git@github.com:o/r.git', 'git://github.com/o/r.git',
        'ssh://git@evil.example/o/r.git', 'git@evil.example:o/r.git', 'file:///tmp/o/r.git', `file://${w.work}`, w.work, 'ext::sh -c touch% /tmp/pwned', 'https://evil.example/o/r.git',
        'https://github.com.evil.example/o/r.git', 'https://github.com:8443/o/r.git', 'https://user:pw@github.com/o/r.git',
        `https://${USERNAME}@github.com/o/r.git`, 'https://github.com/o/r.git?x=1', 'https://github.com/o/r.git#frag',
        'https://github.com/o/r.git/extra', 'https://github.com/o/../r.git', 'https://GitHub.com/o/r.git',
        'https://github.com/o/%72.git', 'https://github.com//o/r.git', ' https://github.com/o/r.git', '',
    ];
    for (const origin of refusedOrigins) {
        assert.throws(() => validateTrustedOrigin(origin, ['github.com']), /untrusted_origin/, origin);
        const before = spawned.length;
        await assert.rejects(fetchUpstream(w.store, entry({ origin }), { credentials,
            trustedHosts: ['github.com'] }), /untrusted_origin/, origin);
        await assert.rejects(lsRemoteUpstream(w.store, entry({ origin }), { credentials,
            trustedHosts: ['github.com'] }), /untrusted_origin/, origin);
        assert.equal(spawned.length, before, `no process for ${origin}`);
    }
    assert.equal(validateTrustedOrigin('https://github.com/o/r.git', ['github.com']), 'https://github.com/o/r.git');
    assert.equal(validateTrustedOrigin('https://github.com/o/r', ['github.com']), 'https://github.com/o/r');
    // A host is trusted only when configured: evil.example is refused by default.
    await assert.rejects(fetchUpstream(w.store, entry({ origin: 'https://evil.example/o/r.git' }), {
        credentials, resolveVar: () => '' }), /untrusted_origin/);
    await assert.rejects(fetchUpstream(w.store, entry({ branch: 'main..x' }), { credentials,
        trustedHosts: ['github.com'] }), /invalid_upstream_branch/);
    assert.equal(w.fake.requests.length, 0);
    assert.deepEqual(w.fake.connects, []);
});

test('file transport and redirects are refused by the store itself', async t => {
    const w = await world(t);
    w.store.init();
    const served = path.join(w.root, 'served', 'github.com', 'o', 'r.git');
    routeMarker = 'fetch';
    for (const source of [`file://${served}`, served]) {
        await assert.rejects(w.store.runAsync(['fetch', '--no-write-fetch-head', source,
            `+refs/heads/main:${UPSTREAM_REF}`]), /private_store_git_failed/, source);
    }
    assert.equal(w.storeGit(['cat-file', '--batch-all-objects', '--batch-check']).trim(), '');
    routeMarker = `http.proxy=${w.fake.proxyUrl}`;

    for (const location of ['https://evil.example/o/r.git/info/refs?service=git-upload-pack',
        'https://github.com/other/r.git/info/refs?service=git-upload-pack']) {
        w.fake.redirects.clear();
        w.fake.redirects.set('/o/r.git', location);
        const requestCount = w.fake.requests.length;
        const { error, output } = await captureOutput(() => fetchUpstream(w.store, entry(), { credentials, trustedHosts: ['github.com'] }));
        assert.equal(error?.message, 'trusted_fetch_failed', location);
        const newRequests = w.fake.requests.slice(requestCount);
        assert.ok(newRequests.length >= 1);
        assert.ok(newRequests.every(item => item.host === 'github.com' && item.path.startsWith('/o/r.git/')), location);
        assert.deepEqual([...new Set(w.fake.connects)], ['github.com:443']);
        assertNoSecret(`${error.message}\n${error.stack}\n${JSON.stringify(error)}\n${output}`, 'redirect error');
        await assert.rejects(lsRemoteUpstream(w.store, entry(), { credentials,
            trustedHosts: ['github.com'] }), /trusted_ls_remote_failed/);
    }
    assert.equal(w.storeGit(['cat-file', '--batch-all-objects', '--batch-check']).trim(), '');

    // TLS is verified: the same route with a CA that did not sign the server
    // certificate is refused before any request reaches the origin.
    w.fake.redirects.clear();
    const impostorDir = fs.mkdtempSync(path.join(w.root, 'impostor-'));
    const impostor = makeCertificates(impostorDir);
    const requestCount = w.fake.requests.length;
    const wrongCa = w.storeFor('repo', { caFile: impostor.ca });
    await assert.rejects(fetchUpstream(wrongCa, entry(), { credentials, trustedHosts: ['github.com'] }),
        /trusted_fetch_failed/);
    assert.equal(w.fake.requests.length, requestCount);
    assert.equal((await fetchUpstream(w.store, entry(), { credentials,
        trustedHosts: ['github.com'] })).commit, w.commit, 'positive control after the refusals');
});

test('the credential header goes only to the registered GitHub URL and the token is never exposed', async t => {
    const w = await world(t);
    const { result, output } = await captureOutput(async () => {
        const remote = await lsRemoteUpstream(w.store, entry(), { credentials,
            trustedHosts: ['github.com'] });
        const fetched = await fetchUpstream(w.store, entry(), { credentials,
            trustedHosts: ['github.com'] });
        return { remote, fetched };
    });
    assert.equal(result?.remote?.commit, w.commit, 'ls-remote reports the registered branch');
    assert.equal(result.fetched.commit, w.commit);
    assert.equal(w.storeGit(['rev-parse', UPSTREAM_REF]).trim(), w.commit);
    assert.ok(w.fake.requests.length >= 3);
    for (const request of w.fake.requests) {
        assert.equal(request.host, 'github.com');
        assert.ok(request.path.startsWith('/o/r.git/'), request.path);
        assert.equal(request.authorization, `Basic ${BASIC}`, 'positive control: the header reached the origin');
    }
    const storeSpawns = spawned.filter(item => item.file === 'git' && item.args.includes(`--git-dir=${w.store.directory}`));
    const network = storeSpawns.filter(item => item.args.includes('fetch') || item.args.includes('ls-remote'));
    assert.equal(network.length, 2);
    for (const item of network) {
        assert.equal(item.env.GIT_CONFIG_COUNT, '1');
        assert.equal(item.env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
        assert.ok(item.args.includes('remote.upstream.url=https://github.com/o/r.git'));
    }
    for (const item of storeSpawns.filter(spawn => !network.includes(spawn))) {
        assert.deepEqual(Object.keys(item.env).filter(key => key.startsWith('GIT_CONFIG_')).sort(),
            ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'], `no credential env for ${item.args.join(' ')}`);
    }
    for (const item of spawned) assertNoSecret(item.args.join('\0'), `argv ${item.args.join(' ')}`);
    assertNoSecret(output, 'captured output');
    assertNoSecret(JSON.stringify(result), 'result');
    assertNoSecret(storeBytes(path.join(w.workspace, '.ploinky')), 'private store files');
    assert.equal(fs.readFileSync(path.join(w.store.directory, 'config'), 'utf8').includes('github.com'), false);

    // A failing server that echoes the header into its body leaks nothing.
    w.fake.failures.add('/o/r.git');
    const failed = await captureOutput(() => fetchUpstream(w.store, entry(), { credentials,
        trustedHosts: ['github.com'] }));
    assert.equal(failed.error?.message, 'trusted_fetch_failed');
    assertNoSecret(`${failed.error.stack}\n${JSON.stringify(failed.error)}\n${failed.output}`, 'failure error');
    w.fake.failures.clear();

    // A trusted host other than the credentials' host gets no header at all.
    const other = w.storeFor('other');
    const count = w.fake.requests.length;
    const otherResult = await fetchUpstream(other, entry({ origin: 'https://gitlab.example/o/r.git' }), {
        credentials, trustedHosts: ['github.com', 'gitlab.example'] });
    assert.equal(otherResult.commit, w.commit);
    const otherRequests = w.fake.requests.slice(count);
    assert.ok(otherRequests.length >= 2);
    assert.ok(otherRequests.every(item => item.host === 'gitlab.example' && item.authorization === null));
    const otherNetwork = spawned.filter(item => item.args.includes(`--git-dir=${other.directory}`)
        && item.args.includes('fetch'));
    assert.ok(otherNetwork.length >= 1);
    for (const item of otherNetwork) assert.equal(item.env.GIT_CONFIG_COUNT, undefined);

    // Default wiring: without the option, credentials are read from this
    // workspace only; it has no credentials file, so no header is sent.
    const plain = w.storeFor('plain');
    const plainCount = w.fake.requests.length;
    assert.equal((await fetchUpstream(plain, entry(), { trustedHosts: ['github.com'] })).commit, w.commit);
    assert.ok(w.fake.requests.slice(plainCount).every(item => item.host === 'github.com' && item.authorization === null));
    for (const item of spawned.filter(spawn => spawn.args.includes(`--git-dir=${plain.directory}`))) {
        assert.equal(item.env.GIT_CONFIG_COUNT, undefined);
    }
});

test('a registry entry\'s checkout path never reaches a git process', async t => {
    const w = await world(t);
    fs.mkdirSync(path.join(w.work, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(w.work, '.git', 'hooks', 'reference-transaction'),
        `#!/bin/sh\ntouch '${path.join(w.root, 'marker-hook')}'\n`, { mode: 0o755 });
    const registered = entry({ path: w.work, management: 'controller', robotEditable: true, state: 'active',
        sparse: ['agents/alpha'] });
    const first = spawned.length;
    await lsRemoteUpstream(w.store, registered, { credentials, trustedHosts: ['github.com'] });
    await fetchUpstream(w.store, registered, { credentials, trustedHosts: ['github.com'] });
    const during = spawned.slice(first);
    assert.ok(during.length >= 4);
    for (const item of during) {
        // Exact path or a path below it; `<root>/workspace` merely shares the prefix.
        const names = value => String(value) === w.work || String(value).includes(`${w.work}${path.sep}`);
        assert.equal([...item.args, item.cwd || '', ...Object.values(item.env)].some(names), false, item.args.join(' '));
    }
    assert.equal(fs.existsSync(path.join(w.root, 'marker-hook')), false);
});

test('the upstream ref moves only after every cone blob is in the store', async t => {
    const w = await world(t);
    const sparseEntry = entry({ sparse: ['agents/alpha'] });
    await fetchUpstream(w.store, sparseEntry, { credentials, trustedHosts: ['github.com'] });
    assert.equal(w.storeGit(['rev-parse', UPSTREAM_REF]).trim(), w.commit);
    fs.writeFileSync(path.join(w.work, 'agents', 'alpha', 'in'), 'alpha second');
    realExecFileSync('git', ['-C', w.work, 'commit', '-qam', 'second'], { env: w.env, stdio: 'pipe' });
    const second = realExecFileSync('git', ['-C', w.work, 'rev-parse', 'HEAD'], { env: w.env }).toString().trim();
    realExecFileSync('git', ['-C', w.work, 'push', '-q', path.join(w.root, 'served', 'github.com', 'o', 'r.git'), 'main'],
        { env: w.env, stdio: 'pipe' });
    const failBlobs = w.storeFor('repo', { intercept: args => (args.includes('--stdin')
        ? Promise.reject(new Error('trusted_fetch_failed')) : undefined) });
    await assert.rejects(fetchUpstream(failBlobs, sparseEntry, { credentials,
        trustedHosts: ['github.com'] }), /trusted_fetch_failed/);
    assert.equal(w.storeGit(['rev-parse', UPSTREAM_REF]).trim(), w.commit, 'a failed blob fetch leaves the ref');
    const done = await fetchUpstream(w.store, sparseEntry, { credentials, trustedHosts: ['github.com'] });
    assert.equal(done.commit, second);
    assert.equal(w.storeGit(['rev-parse', UPSTREAM_REF]).trim(), second);
    w.storeGit(['cat-file', '-e', realExecFileSync('git', ['-C', w.work, 'rev-parse', 'HEAD:agents/alpha/in'],
        { env: w.env }).toString().trim()]);
});

test('trusted hosts resolve through the workspace variable store', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-hosts-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
    const moduleUrl = file => pathToFileURL(path.join(sourceRoot, file)).href;
    const run = (workspace, body) => {
        fs.mkdirSync(path.join(workspace, '.ploinky'), { recursive: true });
        fs.mkdirSync(path.join(root, 'home'), { recursive: true });
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')
            && !key.startsWith('PLOINKY_') || key === 'PLOINKY_TEST_AGENTLIB_DIR' || key === 'PLOINKY_AGENTLIB_DIR'));
        const result = spawnSync(process.execPath, [...(!process.env.PLOINKY_AGENTLIB_DIR
            ? ['--import', path.join(sourceRoot, 'tests/helpers/agentlibTestContract.mjs')] : []),
        '--input-type=module', '-e', body], { cwd: workspace, encoding: 'utf8', env: { ...env, HOME: path.join(root, 'home'),
            PLOINKY_WORKSPACE_ROOT: workspace, PLOINKY_MASTER_KEY: '5'.repeat(64) } });
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
        return JSON.parse(result.stdout.trim().split('\n').at(-1));
    };
    const resolve = `const { resolveTrustedHosts } = await import(${JSON.stringify(moduleUrl('cli/utils/editableRepos/trustedFetch.mjs'))});`;
    const set = `const { setSecretValue } = await import(${JSON.stringify(moduleUrl('cli/utils/security/encryptedSecretsFile.js'))});`;
    assert.deepEqual(run(path.join(root, 'unset'), `${resolve}\nconsole.log(JSON.stringify(await resolveTrustedHosts()));`),
        ['github.com']);
    assert.deepEqual(run(path.join(root, 'set'), `${set}\nsetSecretValue('HOSTS_ALIAS', 'gitlab.example, GitHub.com');\n`
        + `setSecretValue(${JSON.stringify(TRUSTED_HOSTS_VAR)}, '$HOSTS_ALIAS');\n${resolve}\n`
        + 'console.log(JSON.stringify(await resolveTrustedHosts()));'), ['gitlab.example', 'github.com']);
    assert.deepEqual(run(path.join(root, 'bad'), `${set}\nsetSecretValue(${JSON.stringify(TRUSTED_HOSTS_VAR)}, 'https://evil.example');\n`
        + `${resolve}\nconsole.log(JSON.stringify(await resolveTrustedHosts().catch(error => error.message)));`),
        'invalid_trusted_hosts');
});

test('a hostile parent environment cannot redirect or trace the credentialed fetch', async t => {
    const w = await world(t);
    const traces = path.join(w.root, 'traces');
    fs.mkdirSync(traces);
    const hostileHome = path.join(w.root, 'hostile-home');
    fs.mkdirSync(hostileHome);
    fs.writeFileSync(path.join(hostileHome, '.gitconfig'),
        `[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n[http]\n\tsslVerify = false\n`);
    const hostile = {
        HOME: hostileHome, GIT_TRACE: path.join(traces, 'trace'), GIT_TRACE_CURL: path.join(traces, 'curl'),
        GIT_TRACE_PACKET: path.join(traces, 'packet'), GIT_CURL_VERBOSE: '1', GIT_SSL_NO_VERIFY: '1',
        HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
        GIT_CONFIG_PARAMETERS: "'url.https://evil.example/.insteadof'='https://github.com/'",
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'X-Hostile: 1',
        GIT_ASKPASS: '/bin/false', XDG_CONFIG_HOME: hostileHome,
    };
    const saved = Object.fromEntries(Object.keys(hostile).map(key => [key, process.env[key]]));
    Object.assign(process.env, hostile);
    let result;
    try {
        result = await fetchUpstream(w.store, entry(), { credentials, trustedHosts: ['github.com'] });
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
    assert.equal(result.commit, w.commit);
    assert.deepEqual(fs.readdirSync(traces), []);
    assert.deepEqual([...new Set(w.fake.connects)], ['github.com:443']);
    assert.ok(w.fake.requests.every(item => item.host === 'github.com'));
    for (const item of spawned.filter(spawn => spawn.args.includes(`--git-dir=${w.store.directory}`))) {
        assert.equal(item.env.HOME, path.join(w.workspace, '.ploinky/data/agent-updates/store/home'));
        for (const key of Object.keys(hostile)) {
            if (key === 'HOME' || key === 'GIT_CONFIG_COUNT' || key === 'GIT_CONFIG_KEY_0' || key === 'GIT_CONFIG_VALUE_0') continue;
            assert.equal(item.env[key], undefined, key);
        }
        assert.notEqual(item.env.GIT_CONFIG_VALUE_0, 'X-Hostile: 1');
    }
});

test('a sparse fetch brings only the blobs inside the cone', async t => {
    const w = await world(t);
    const sparseEntry = entry({ sparse: ['agents/alpha'], excludes: ['data'] });
    const result = await fetchUpstream(w.store, sparseEntry, { credentials,
        trustedHosts: ['github.com'] });
    assert.equal(result.commit, w.commit);
    const blobs = w.storeGit(['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)'])
        .trim().split('\n').filter(line => line.endsWith(' blob')).map(line => line.split(' ')[0]).sort();
    const cone = ['top', 'agents/alpha/in', 'agents/alpha/deep/nested'].map(w.blobOid).sort();
    assert.deepEqual(blobs, cone);
    assert.equal(result.blobs, cone.length);
    const requests = w.fake.requests.length;
    for (const name of ['agents/beta/out', 'data/campaign.csv', 'agents/alpha/.roboteam/state']) {
        assert.throws(() => w.storeGit(['cat-file', '-e', w.blobOid(name)]), undefined, name);
        assert.throws(() => w.store.run(['cat-file', '-e', w.blobOid(name)]), /private_store_git_failed/, name);
    }
    assert.equal(w.fake.requests.length, requests, 'reading an out-of-cone blob never fetches it');
    const tree = w.store.projectTree(result.commit, { sparse: ['agents/alpha'], excludes: ['data'] });
    assert.deepEqual(w.storeGit(['ls-tree', '-r', '--name-only', tree.projectedTree]).trim().split('\n').sort(),
        ['agents/alpha/deep/nested', 'agents/alpha/in', 'top']);
    const again = await fetchUpstream(w.store, sparseEntry, { credentials,
        trustedHosts: ['github.com'] });
    assert.equal(again.commit, w.commit);
    const blobFetches = spawned.filter(item => item.args.includes(`--git-dir=${w.store.directory}`)
        && item.args.includes('--stdin'));
    assert.equal(blobFetches.length, 1, 'the second fetch finds every cone blob present');

    const full = w.storeFor('full');
    await fetchUpstream(full, entry(), { credentials, trustedHosts: ['github.com'] });
    const fullBlobs = realExecFileSync('git', [`--git-dir=${full.directory}`, 'cat-file', '--batch-all-objects',
        '--batch-check=%(objecttype)'], { env: w.env }).toString().trim().split('\n').filter(type => type === 'blob');
    assert.equal(fullBlobs.length, 6);

    // A later full fetch into the partial store completes every blob.
    const completed = await fetchUpstream(w.store, entry(), { credentials,
        trustedHosts: ['github.com'] });
    assert.equal(completed.blobs, 6);
    assert.equal(w.storeGit(['cat-file', '--batch-all-objects', '--batch-check=%(objecttype)']).trim().split('\n')
        .filter(type => type === 'blob').length, 6);
});

test('a planted store configuration refuses the fetch before the network', async t => {
    const w = await world(t);
    w.store.init();
    const config = path.join(w.store.directory, 'config');
    const original = fs.readFileSync(config);
    for (const planted of ['[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n',
        `[http]\n\tproxy = http://127.0.0.1:9\n\tsslVerify = false\n`, '[remote "upstream"]\n\turl = https://evil.example/o/r.git\n',
        '[credential]\n\thelper = !touch /tmp/ploinky-helper-marker\n']) {
        fs.writeFileSync(config, Buffer.concat([original, Buffer.from(planted)]));
        const count = w.fake.connects.length;
        await assert.rejects(fetchUpstream(w.store, entry(), { credentials,
            trustedHosts: ['github.com'] }), /private_store_tampered/, planted);
        assert.equal(w.fake.connects.length, count, planted);
    }
    fs.writeFileSync(config, original);
    assert.equal((await fetchUpstream(w.store, entry(), { credentials,
        trustedHosts: ['github.com'] })).commit, w.commit);
});

test('the store runner accepts only credential config entries as extra environment', async t => {
    const w = await world(t);
    w.store.init();
    for (const key of ['GIT_DIR', 'GIT_SSL_NO_VERIFY', 'HTTPS_PROXY', 'GIT_TRACE_CURL', 'GIT_ALLOW_PROTOCOL']) {
        await assert.rejects(w.store.runAsync(['rev-parse', '--git-dir'], { extraEnv: { [key]: '1' } }),
            /invalid_private_store_env/, key);
    }
});

test('routing, TLS and URL-rewriting settings are refused through every production entry point', async t => {
    const w = await world(t);
    w.store.init();
    const hostile = [['-c', 'http.sslVerify=false'], ['-c', 'url.https://evil.example/.insteadOf=https://github.com/'],
        ['-c', `http.proxy=${w.fake.proxyUrl}`], ['-c', 'http.https://github.com/.proxy=http://127.0.0.1:9'],
        ['-c', `http.sslCAInfo=${path.join(w.root, 'certs', 'ca.pem')}`], ['-c', 'http.lowSpeedTime=999999'],
        ['-c', 'transfer.fsckObjects=false'], ['-c', 'http.extraHeader=X-Hostile: 1']];
    const header = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${BASIC}` };
    const hostileEnv = [
        { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.sslVerify', GIT_CONFIG_VALUE_0: 'false' },
        { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.https://evil.example/.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/' },
        { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.proxy', GIT_CONFIG_VALUE_0: w.fake.proxyUrl },
        { ...header, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'http.sslVerify', GIT_CONFIG_VALUE_1: 'false' },
        { ...header, GIT_CONFIG_VALUE_0: 'X-Other: 1' }, { ...header, GIT_SSL_NO_VERIFY: '1' },
        { ...header, GIT_CONFIG_KEY_0: 'http.https://evil.example/.extraheader' },
    ];
    const before = spawned.length;
    const lsRemote = ['ls-remote', 'https://github.com/o/r.git'];
    for (const config of hostile) {
        assert.throws(() => w.store.run([...config, 'rev-parse', 'HEAD']), /invalid_private_store_args/, config[1]);
        await assert.rejects(w.store.runAsync([...config, ...lsRemote]), /invalid_private_store_args/, config[1]);
        assert.throws(() => w.store.spawn([...config, 'fast-import']), /invalid_private_store_args/, config[1]);
    }
    for (const extraEnv of hostileEnv) {
        await assert.rejects(w.store.runAsync(lsRemote, { extraEnv }), /invalid_private_store_env/, JSON.stringify(extraEnv));
    }
    // The exact header is accepted only for a network command.
    await assert.rejects(w.store.runAsync(['rev-parse', 'HEAD'], { extraEnv: header }), /invalid_private_store_env/);
    // Network commands go only through runAsync, with its fixed limits.
    assert.throws(() => w.store.run(lsRemote), /invalid_private_store_args/);
    assert.throws(() => w.store.spawn(['fetch', 'https://github.com/o/r.git']), /invalid_private_store_args/);
    for (const options of [{ runGit: () => Promise.resolve(Buffer.alloc(0)) }, { gitConfig: ['-c', 'http.sslVerify=false'] },
        { proxy: w.fake.proxyUrl }, { extraEnv: header }, { testTransport: { proxy: w.fake.proxyUrl } }]) {
        const key = Object.keys(options)[0];
        await assert.rejects(fetchUpstream(w.store, entry(), { ...options, credentials, trustedHosts: ['github.com'] }),
            /invalid_fetch_options/, key);
        await assert.rejects(lsRemoteUpstream(w.store, entry(), { ...options, credentials, trustedHosts: ['github.com'] }),
            /invalid_fetch_options/, key);
    }
    assert.equal(spawned.length, before, 'nothing above started a process');
    for (const transport of [{ proxy: 'http://evil.example:8080' }, { proxy: 'http://127.0.0.1:9/x' },
        { sslVerify: false }, { caFile: 'relative.pem' }, { timeoutMs: 0 }, { intercept: 'yes' }]) {
        assert.throws(() => createPrivateStore('x', { workspaceRoot: w.workspace, testTransport: transport }),
            /invalid_private_store/, JSON.stringify(transport));
    }
    assert.throws(() => createPrivateStore('x', { workspaceRoot: w.workspace, gitConfig: ['-c', 'http.sslVerify=false'] }),
        /invalid_private_store/);
    // Positive control: the fixed settings are on the network process, with the test route after them.
    await fetchUpstream(w.store, entry(), { credentials, trustedHosts: ['github.com'] });
    const fetchArgs = spawned.filter(item => item.args.includes(`--git-dir=${w.store.directory}`)
        && item.args.includes('fetch')).at(-1).args;
    for (const setting of ['transfer.fsckObjects=true', 'fetch.fsckObjects=true', 'http.lowSpeedLimit=1000',
        'http.lowSpeedTime=60', 'http.followRedirects=false']) assert.ok(fetchArgs.includes(setting), setting);
    assert.ok(fetchArgs.indexOf(`http.proxy=${w.fake.proxyUrl}`) > fetchArgs.indexOf('http.lowSpeedTime=60'));
});

test('a blob fetch that returns without the blobs leaves the upstream ref unmoved', async t => {
    const w = await world(t);
    const sparseEntry = entry({ sparse: ['agents/alpha'] });
    const silent = w.storeFor('repo', { intercept: args => (args.includes('--stdin') ? Buffer.alloc(0) : undefined) });
    await assert.rejects(fetchUpstream(silent, sparseEntry, { credentials, trustedHosts: ['github.com'] }),
        /trusted_fetch_incomplete/);
    assert.throws(() => w.storeGit(['rev-parse', '--verify', UPSTREAM_REF]), undefined, 'no upstream ref on a first fetch');
    await fetchUpstream(w.store, sparseEntry, { credentials, trustedHosts: ['github.com'] });
    fs.writeFileSync(path.join(w.work, 'agents', 'alpha', 'in'), 'alpha changed');
    realExecFileSync('git', ['-C', w.work, 'commit', '-qam', 'second'], { env: w.env, stdio: 'pipe' });
    realExecFileSync('git', ['-C', w.work, 'push', '-q', path.join(w.root, 'served', 'github.com', 'o', 'r.git'), 'main'],
        { env: w.env, stdio: 'pipe' });
    await assert.rejects(fetchUpstream(silent, sparseEntry, { credentials, trustedHosts: ['github.com'] }),
        /trusted_fetch_incomplete/);
    assert.equal(w.storeGit(['rev-parse', UPSTREAM_REF]).trim(), w.commit, 'the earlier complete commit stays');
});

test('a fetched tree with a .git case variant is refused by fsck', async t => {
    const w = await world(t);
    for (const [name, inner] of [['.GIT', 'config'], ['.Git', 'hooks']]) {
        const repo = `evil-${name.slice(1).toLowerCase()}-${inner}`;
        const bare = path.join(w.root, 'served', 'github.com', 'o', `${repo}.git`);
        const git = (args, input) => realExecFileSync('git', [`--git-dir=${bare}`, ...args],
            { env: w.env, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
        realExecFileSync('git', ['init', '-q', '--bare', bare], { env: w.env, stdio: 'pipe' });
        git(['config', 'uploadpack.allowFilter', 'true']);
        git(['config', 'uploadpack.allowAnySHA1InWant', 'true']);
        const blob = git(['hash-object', '-w', '--stdin'], '#!/bin/sh\n');
        const leaf = inner === 'hooks'
            ? git(['mktree'], `100755 blob ${blob}\tpost-checkout\n`) : null;
        const innerTree = leaf ? `040000 tree ${leaf}\t${inner}\n` : `100644 blob ${blob}\t${inner}\n`;
        const dotgit = git(['mktree'], innerTree);
        const top = git(['mktree'], `040000 tree ${dotgit}\t${name}\n100644 blob ${blob}\tok\n`);
        git(['update-ref', 'refs/heads/main', git(['commit-tree', top, '-m', 'evil'])]);
        for (const sparse of [undefined, ['agents']]) {
            const store = w.storeFor(`${repo}-${sparse ? 'sparse' : 'full'}`);
            await assert.rejects(fetchUpstream(store, entry({ origin: `https://github.com/o/${repo}.git`, sparse }),
                { credentials, trustedHosts: ['github.com'] }), /trusted_fetch_failed/, `${name}/${inner} ${sparse}`);
            assert.throws(() => realExecFileSync('git', [`--git-dir=${store.directory}`, 'rev-parse', '--verify',
                'refs/ploinky/fetching'], { env: w.env, stdio: 'pipe' }), undefined, 'no ref names the refused commit');
            assert.equal(realExecFileSync('git', [`--git-dir=${store.directory}`, 'cat-file', '--batch-all-objects',
                '--batch-check'], { env: w.env }).toString().trim(), '', 'no object from the refused pack is kept');
            store.verify();
        }
    }
    // Control: the same route fetches a clean repository.
    assert.equal((await fetchUpstream(w.store, entry(), { credentials, trustedHosts: ['github.com'] })).commit, w.commit);
});

test('a stalled server is abandoned by the low-speed limit and by the overall timeout', async t => {
    const w = await world(t);
    w.fake.stalls.add('/o/r.git/');
    const slow = w.storeFor('slow', { lowSpeedTime: 1, timeoutMs: 120000 });
    let started = Date.now();
    await assert.rejects(lsRemoteUpstream(slow, entry(), { credentials, trustedHosts: ['github.com'] }),
        /trusted_ls_remote_failed/);
    assert.ok(Date.now() - started < 20000, `low-speed abort took ${Date.now() - started} ms`);
    const capped = w.storeFor('capped', { lowSpeedTime: 600, timeoutMs: 1500 });
    started = Date.now();
    await assert.rejects(fetchUpstream(capped, entry(), { credentials, trustedHosts: ['github.com'] }),
        /private_store_git_timeout/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1400 && elapsed < 15000, `overall timeout took ${elapsed} ms`);
    // The process group was ended: the stalled connection of git-remote-https closes.
    const deadline = Date.now() + 8000;
    while (w.fake.stalled.some(item => !item.closed) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(w.fake.stalled.length >= 2);
    assert.deepEqual(w.fake.stalled.filter(item => !item.closed), []);
    capped.verify();
    w.fake.stalls.clear();
    assert.equal((await fetchUpstream(capped, entry(), { credentials, trustedHosts: ['github.com'] })).commit, w.commit);
});
