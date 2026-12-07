import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';

// config.js fixes the workspace root when it is first imported, so the
// fixture workspace is selected before the Router modules load.
const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ploinky-protected-files-')));
process.env.PLOINKY_WORKSPACE_ROOT = workspace;
const { serveWorkspaceFileRequest } = await import('../../cli/server/static/index.js');

test.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

const SENTINEL = `protected-${process.pid}-${Date.now()}`;

function write(relativePath, content = SENTINEL) {
    const target = path.join(workspace, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
}

function link(relativePath, target) {
    const source = path.join(workspace, relativePath);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.symlinkSync(target, source);
}

write('.ploinky/routing.json', JSON.stringify({ routes: {}, marker: SENTINEL }));
write('.ploinky/agents.json');
write('.data/dpu-data/master-key');
write('.ploinky/data/.secrets');
write('.ploinky/data/router-key');
write('.ploinky/repos/repo/agent/manifest.json', '{}');
write('.ploinky/repos/repo/agent/IDE-plugins/plugin/main.js', 'export const plugin = true;\n');
write('.ploinky/repos/repo/agent/IDE-plugins/plugin/deploy.secrets');
write('.ploinky/repos/repo/agent/master-key');
write('.ploinky/repos/repo/agent/.data/state.json');
write('.ploinky/repos/repo/README.md', '# Repository\n');
write('.data/userPersistoAgent/users.json');
write('.data/agents/shared/blob.bin');
write('.data/site/index.html');
write('docs/readme.md', '# Ordinary\n');
write('docs/app.secrets');
write('docs/master-key');
write('.env', `PLOINKY_MASTER_KEY=${SENTINEL}\n`);
write('projects/site/.env');
write('projects/site/.data/cache.json');
write('projects/site/.ploinky/data/state.json');
write('.ploinky-notes/notes.txt', 'notes\n');
link('docs/key-link', '../.ploinky/data/router-key');
link('docs/state-link', '../.ploinky');
link('docs/data-link', '../.data/userPersistoAgent');
link('docs/site-link', '../.data/site');
link('docs/ghost-link', '../.data/userPersistoAgent/missing.json');
link('docs/repo-link', '../.ploinky/repos/repo');
link('.ploinky/repos/escape', '../data');

function streamingResponse({ binary = false } = {}) {
    const res = new PassThrough();
    res.statusCode = null;
    res.headers = null;
    res.writeHead = (statusCode, headers = {}) => {
        res.statusCode = statusCode;
        res.headers = headers;
        res.headersSent = true;
    };
    res.bodyText = '';
    res.chunks = [];
    if (!binary) res.setEncoding('utf8');
    res.on('data', (chunk) => {
        if (binary) res.chunks.push(chunk);
        else res.bodyText += chunk;
    });
    res.done = new Promise((resolve, reject) => {
        res.on('end', resolve);
        res.on('error', reject);
    });
    return res;
}

async function request(url, method = 'GET', options = {}) {
    const req = { method, url, headers: { host: '127.0.0.1:8080' } };
    const res = streamingResponse(options);
    assert.equal(await serveWorkspaceFileRequest(req, res), true, url);
    await res.done;
    return res;
}

function withDownload(url) {
    return `${url}${url.includes('?') ? '&' : '?'}download=1`;
}

// Explorer's Download action (`?download=1`) must refuse exactly what the
// preview refuses, so every denial is checked on both surfaces.
async function assertDenied(url, method = 'GET') {
    for (const target of [url, withDownload(url)]) {
        const res = await request(target, method);
        assert.equal(res.statusCode, 403, `${method} ${target}`);
        assert.equal(res.bodyText, 'Access denied', `${method} ${target}`);
        assert.ok(!res.bodyText.includes(SENTINEL), `${method} ${target} leaked protected bytes`);
    }
}

async function assertServed(url, body) {
    const res = await request(url);
    assert.equal(res.statusCode, 200, url);
    assert.equal(res.bodyText, body, url);
}

async function assertDownloaded(url, body) {
    const res = await request(withDownload(url));
    assert.equal(res.statusCode, 200, url);
    assert.match(res.headers['Content-Disposition'], /^attachment;/, url);
    assert.equal(res.bodyText, body, url);
}

// Every protected class is checked next to the two surfaces that must keep
// working, on preview and download: an ordinary workspace file and an agent
// asset under .ploinky/repos.
async function assertPositiveControls() {
    await assertServed('/workspace-files/docs/readme.md', '# Ordinary\n');
    await assertServed('/workspace-files/.ploinky/repos/repo/agent/IDE-plugins/plugin/main.js',
        'export const plugin = true;\n');
    await assertDownloaded('/workspace-files/docs/readme.md', '# Ordinary\n');
    await assertDownloaded('/workspace-files/.ploinky/repos/repo/agent/IDE-plugins/plugin/main.js',
        'export const plugin = true;\n');
}

test('controller state under .ploinky is refused, including the master key and the secret store', async (t) => {
    await assertPositiveControls();
    for (const target of [
        '.data/dpu-data/master-key',
        '.ploinky/data/.secrets',
        '.ploinky/data/router-key',
        '.ploinky/agents.json',
        '.ploinky/routing.json',
        '.ploinky/data/missing-file',
        '.ploinky/data',
        '.ploinky',
    ]) {
        await t.test(target, () => assertDenied(`/workspace-files/${target}`));
    }
    await t.test('HEAD .data/dpu-data/master-key', () => assertDenied('/workspace-files/.data/dpu-data/master-key', 'HEAD'));
});

test('agent private data under .data is refused, including blobs and directory indexes', async (t) => {
    await assertPositiveControls();
    for (const target of [
        '.data/userPersistoAgent/users.json',
        '.data/agents/shared/blob.bin',
        '.data/site/',
        '.data/site/index.html',
        '.data/userPersistoAgent/missing.json',
        'projects/site/.data/cache.json',
    ]) {
        await t.test(target, () => assertDenied(`/workspace-files/${target}`));
    }
});

test('secret stores, master keys and .env files are refused anywhere in the workspace', async (t) => {
    await assertPositiveControls();
    for (const target of [
        'docs/app.secrets',
        'docs/master-key',
        'docs/missing.secrets',
        '.env',
        '.ENV',
        'projects/site/.env',
        '.ploinky/repos/repo/agent/IDE-plugins/plugin/deploy.secrets',
        '.ploinky/repos/repo/agent/master-key',
        '.ploinky/repos/repo/agent/.data/state.json',
        'projects/site/.ploinky/data/state.json',
    ]) {
        await t.test(target, () => assertDenied(`/workspace-files/${target}`));
    }
});

test('repository checkouts and similarly named ordinary paths stay readable', async () => {
    await assertPositiveControls();
    await assertServed('/workspace-files/.ploinky/repos/repo/README.md', '# Repository\n');
    await assertServed('/workspace-files/docs/repo-link/README.md', '# Repository\n');
    await assertServed('/workspace-files/.ploinky-notes/notes.txt', 'notes\n');
    const missing = await request('/workspace-files/docs/missing.md');
    assert.equal(missing.statusCode, 404);
});

test('a symlink inside the workspace cannot reach a protected entry', async (t) => {
    await assertPositiveControls();
    for (const target of [
        'docs/key-link',
        'docs/state-link/agents.json',
        'docs/state-link/data/router-key',
        'docs/data-link/users.json',
        'docs/site-link/',
        '.ploinky/repos/escape/router-key',
        // A dangling link answers 403 whether or not its protected target
        // exists, so the status cannot reveal private file names.
        'docs/ghost-link',
        'docs/data-link/missing.json',
    ]) {
        await t.test(target, () => assertDenied(`/workspace-files/${target}`));
    }
});

test('encoded, doubled, dotted and trailing spellings of a protected path are refused', async (t) => {
    await assertPositiveControls();
    for (const url of [
        '/workspace-files/%2eploinky/data/master-key',
        '/workspace-files/%2Eploinky/data/master-key',
        '/workspace-files/.%70loinky/data/master-key',
        '/workspace-files/.ploinky%2Fdata%2Fmaster-key',
        '/workspace-files/.ploinky%2fdata%2f.secrets',
        '/workspace-files/.ploinky%5Cdata%5Crouter-key',
        '/workspace-files//.ploinky//data//master-key',
        '/workspace-files/./.ploinky/./data/./master-key',
        '/workspace-files/docs/%2e%2e/.data/dpu-data/master-key',
        '/workspace-files/docs/%2e/../.data/userPersistoAgent/users.json',
        '/workspace-files/.data/dpu-data/master-key/',
        '/workspace-files/.data/dpu-data/master-key.',
        '/workspace-files/.ploinky/data/.',
        '/workspace-files/.data./userPersistoAgent/users.json',
        '/workspace-files/%2Edata/userPersistoAgent/users.json',
    ]) {
        await t.test(url, () => assertDenied(url));
    }
    // Double encoding names a literal `%2e…` entry, which does not exist.
    await t.test('/workspace-files/%252eploinky/data/master-key', async () => {
        const doubled = await request('/workspace-files/%252eploinky/data/master-key');
        assert.notEqual(doubled.statusCode, 200);
        assert.ok(!doubled.bodyText.includes(SENTINEL));
    });
});

test('case and Unicode variants that a folding filesystem resolves are refused', async (t) => {
    await assertPositiveControls();
    for (const url of [
        '/workspace-files/.PLOINKY/DATA/MASTER-KEY',
        '/workspace-files/.Ploinky/data/router-key',
        '/workspace-files/.ploinky/data/.SECRETS',
        '/workspace-files/.DATA/userPersistoAgent/users.json',
        '/workspace-files/docs/APP.Secrets',
        '/workspace-files/docs/Master-Key',
        // U+212A KELVIN SIGN and U+017F LATIN SMALL LETTER LONG S fold to k and s.
        '/workspace-files/.ploin%E2%84%AAy/data/router-key',
        '/workspace-files/.ploinky/data/ma%C5%BFter-key',
        '/workspace-files/.ploinky/data/.%C5%BFecrets',
    ]) {
        await t.test(url, () => assertDenied(url));
    }
});

function swapToProtectedDuringOpen(target, protectedTarget, { restoreAfterOpen }) {
    const originalOpen = fs.promises.open;
    fs.promises.open = async (filePath, ...rest) => {
        if (filePath !== target) return originalOpen(filePath, ...rest);
        fs.rmSync(target);
        fs.symlinkSync(protectedTarget, target);
        try {
            return await originalOpen(filePath, ...rest);
        } finally {
            if (restoreAfterOpen) {
                fs.rmSync(target);
                fs.writeFileSync(target, 'benign\n');
            }
        }
    };
    return () => { fs.promises.open = originalOpen; };
}

test('a symlink swapped in between classification and open is refused', async (t) => {
    await assertPositiveControls();
    const target = path.join(workspace, 'docs', 'swap.txt');
    const protectedTarget = path.join(workspace, '.ploinky', 'data', 'router-key');
    t.after(() => fs.rmSync(target, { force: true }));
    for (const restoreAfterOpen of [false, true]) {
        await t.test(`restore after open: ${restoreAfterOpen}`, async () => {
            fs.rmSync(target, { force: true });
            fs.writeFileSync(target, 'benign\n');
            const restore = swapToProtectedDuringOpen(target, protectedTarget, { restoreAfterOpen });
            try {
                await assertDenied('/workspace-files/docs/swap.txt');
            } finally {
                restore();
            }
        });
    }
    fs.rmSync(target, { force: true });
    fs.writeFileSync(target, 'benign\n');
    await assertServed('/workspace-files/docs/swap.txt', 'benign\n');
});

// A writer that flips the path in step with the Router can make every path
// lookup after the open report the benign file while the open itself reached
// the protected one. Only a check bound to the opened descriptor holds.
test('path lookups after the open cannot vouch for a file the open did not reach', async (t) => {
    await assertPositiveControls();
    const target = path.join(workspace, 'docs', 'flip.txt');
    const protectedTarget = path.join(workspace, '.ploinky', 'data', 'router-key');
    const { realpath: originalRealpath, stat: originalStat } = fs.promises;
    fs.rmSync(target, { force: true });
    fs.writeFileSync(target, 'benign\n');
    const restoreOpen = swapToProtectedDuringOpen(target, protectedTarget, { restoreAfterOpen: true });
    let opened = false;
    fs.promises.realpath = async (value, ...rest) => {
        if (value === target && opened) return target;
        return originalRealpath(value, ...rest);
    };
    fs.promises.stat = async (value, ...rest) => {
        if (value === target && opened) return originalStat(protectedTarget, ...rest);
        return originalStat(value, ...rest);
    };
    const openDuringSwap = fs.promises.open;
    fs.promises.open = async (...args) => {
        try {
            return await openDuringSwap(...args);
        } finally {
            if (args[0] === target) opened = true;
        }
    };
    t.after(() => {
        restoreOpen();
        fs.promises.realpath = originalRealpath;
        fs.promises.stat = originalStat;
        fs.rmSync(target, { force: true });
    });
    await assertDenied('/workspace-files/docs/flip.txt');
});

// Simulates a filesystem whose name matching ignores U+200C (as HFS+ does), so
// `.plo\u200Cinky` opens the workspace's own `.ploinky`: no name rule matches
// it, and only the file-identity check refuses it.
test('a top-level entry that the filesystem resolves to .ploinky is refused by identity', async (t) => {
    await assertPositiveControls();
    const alias = path.join(workspace, '.plo\u200Cinky');
    write('.plo\u200Cinky/agents.json');
    const originalStat = fs.promises.stat;
    fs.promises.stat = (value, ...rest) => originalStat(value === alias ? path.join(workspace, '.ploinky') : value, ...rest);
    t.after(() => {
        fs.promises.stat = originalStat;
        fs.rmSync(alias, { recursive: true, force: true });
    });
    await assertDenied('/workspace-files/.plo%E2%80%8Cinky/agents.json');
});

// A12 / N18: the Box host state directory (`.ploinky-box`) is never served, as
// an exact folded path component at any depth, whether or not the entry
// exists. Names that merely start or end with it stay servable.
test('the Box host state directory is refused in every spelling and at any depth; look-alike names are served', async (t) => {
    await assertPositiveControls();
    write('.ploinky-box/workspace.json', JSON.stringify({ marker: SENTINEL }));
    write('.ploinky-box/x');
    write('.ploinky-box/quarantine/1/x');
    write('.ploinky-box/locks/workspace.lock/owner.json');
    write('projects/site/.ploinky-box/x');
    write('.ploinky-box-mcp-sdk.json', '{"sdk":true}\n');
    write('docs/x.ploinky-box', 'suffix\n');
    write('.ploinky-boxes/y', 'plural\n');
    link('docs/host-state-link', '../.ploinky-box');
    t.after(() => {
        for (const entry of ['.ploinky-box', 'projects/site/.ploinky-box', '.ploinky-box-mcp-sdk.json', 'docs/x.ploinky-box',
            '.ploinky-boxes', 'docs/host-state-link']) {
            fs.rmSync(path.join(workspace, entry), { recursive: true, force: true });
        }
    });
    for (const target of [
        '.ploinky-box/x',
        '.PLOINKY-BOX/x',
        // U+212A KELVIN SIGN folds to k.
        '.ploin%E2%84%AAy-box/x',
        '.ploinky-box/quarantine/1/x',
        '.ploinky-box/workspace.json',
        '.ploinky-box/locks/workspace.lock/owner.json',
        '.ploinky-box/missing',
        '.ploinky-box',
        '.ploinky-box/',
        '.ploinky-box./x',
        '.Ploinky-Box%20/x',
        'projects/site/.ploinky-box/x',
        'docs/../.ploinky-box/x',
        '%2Eploinky-box/x',
        'docs/host-state-link/workspace.json',
    ]) {
        await t.test(target, () => assertDenied(`/workspace-files/${target}`));
    }
    await t.test('HEAD .ploinky-box/workspace.json', () => assertDenied('/workspace-files/.ploinky-box/workspace.json', 'HEAD'));
    await assertServed('/workspace-files/.ploinky-box-mcp-sdk.json', '{"sdk":true}\n');
    await assertServed('/workspace-files/docs/x.ploinky-box', 'suffix\n');
    await assertServed('/workspace-files/.ploinky-boxes/y', 'plural\n');
});

test('a top-level entry that the filesystem resolves to .ploinky-box is refused by identity', async (t) => {
    await assertPositiveControls();
    write('.ploinky-box/workspace.json');
    const alias = path.join(workspace, '.plo‌inky-box');
    write('.plo‌inky-box/workspace.json');
    const originalStat = fs.promises.stat;
    fs.promises.stat = (value, ...rest) => originalStat(value === alias ? path.join(workspace, '.ploinky-box') : value, ...rest);
    t.after(() => {
        fs.promises.stat = originalStat;
        fs.rmSync(alias, { recursive: true, force: true });
        fs.rmSync(path.join(workspace, '.ploinky-box'), { recursive: true, force: true });
    });
    await assertDenied('/workspace-files/.plo%E2%80%8Cinky-box/workspace.json');
});

// The Router and the host-state guards share one fold (NFKC, then lower case):
// U+017F LATIN SMALL LETTER LONG S reaches protected names outside `.ploinky`.
test('long-s spellings of protected names are refused outside the controller root too', async (t) => {
    await assertPositiveControls();
    for (const url of [
        '/workspace-files/docs/ma%C5%BFter-key',
        '/workspace-files/docs/.%C5%BFecrets',
        '/workspace-files/docs/app.%C5%BFecrets',
    ]) {
        await t.test(url, () => assertDenied(url));
    }
});

// A folder download is a ZIP of the folder's ordinary entries: no protected
// entry below it, in any spelling, and no symlink is followed. ZIP entry names
// are stored uncompressed, so the archive bytes name every entry it holds.
test('folder downloads leave out every protected entry and keep repository source', async (t) => {
    await assertPositiveControls();
    write('projects/site/page.html', 'page\n');
    write('projects/site/Master-Key');
    write('projects/site/.ploinky-box/x');
    write('projects/site/.Data/cache.json');
    t.after(() => {
        for (const entry of ['projects/site/page.html', 'projects/site/Master-Key', 'projects/site/.ploinky-box', 'projects/site/.Data']) {
            fs.rmSync(path.join(workspace, entry), { recursive: true, force: true });
        }
    });
    for (const [folder, kept, refused] of [
        ['.ploinky/repos/repo',
            ['repo/README.md', 'repo/agent/manifest.json', 'repo/agent/IDE-plugins/plugin/main.js'],
            ['deploy.secrets', 'master-key', '.data', 'state.json']],
        ['docs',
            ['docs/readme.md'],
            ['app.secrets', 'master-key', 'key-link', 'state-link', 'data-link', 'site-link', 'repo-link', 'router-key']],
        ['projects',
            ['projects/site/page.html'],
            ['.env', '.data', '.Data', '.ploinky', 'Master-Key', 'master-key', 'cache.json', 'state.json']],
    ]) {
        await t.test(folder, async () => {
            const res = await request(withDownload(`/workspace-files/${folder}`), 'GET', { binary: true });
            assert.equal(res.statusCode, 200, folder);
            assert.equal(res.headers['Content-Type'], 'application/zip', folder);
            const archive = Buffer.concat(res.chunks);
            for (const name of kept) assert.ok(archive.includes(Buffer.from(name)), `${folder} keeps ${name}`);
            for (const name of refused) assert.ok(!archive.includes(Buffer.from(name)), `${folder} leaves out ${name}`);
        });
    }
});

// A writer that swaps a folder on the path in step with the Router: realpath
// sees the real folder, lstat and open see a symlink into `.ploinky/data`.
// Neither a download nor a folder ZIP may return the protected bytes; only an
// open bound to the classified path in every component holds.
test('a folder on the path swapped for a symlink cannot leak through a download or a folder ZIP', async (t) => {
    await assertPositiveControls();
    const folder = path.join(workspace, 'docs', 'flipdir');
    const parked = path.join(workspace, 'docs', 'flipdir.real');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'router-key'), 'benign\n');
    const toFolder = () => {
        if (fs.lstatSync(folder).isSymbolicLink()) {
            fs.unlinkSync(folder);
            fs.renameSync(parked, folder);
        }
    };
    const toLink = () => {
        if (!fs.lstatSync(folder).isSymbolicLink()) {
            fs.renameSync(folder, parked);
            fs.symlinkSync(path.join(workspace, '.ploinky', 'data'), folder);
        }
    };
    const below = (value) => typeof value === 'string' && value.startsWith(folder + path.sep);
    const original = { realpath: fs.promises.realpath, lstat: fs.promises.lstat, open: fs.promises.open };
    let armed = false;
    fs.promises.realpath = async (value, ...rest) => { if (armed && below(value)) toFolder(); return original.realpath(value, ...rest); };
    fs.promises.lstat = async (value, ...rest) => { if (armed && below(value)) toLink(); return original.lstat(value, ...rest); };
    fs.promises.open = async (value, ...rest) => { if (armed && below(value)) toLink(); return original.open(value, ...rest); };
    t.after(() => {
        armed = false;
        Object.assign(fs.promises, original);
        toFolder();
        fs.rmSync(folder, { recursive: true, force: true });
        fs.rmSync(parked, { recursive: true, force: true });
    });
    // Positive control: unarmed, the same requests serve the benign file.
    await assertDownloaded('/workspace-files/docs/flipdir/router-key', 'benign\n');
    armed = true;
    try {
        await assertDenied('/workspace-files/docs/flipdir/router-key');
        toFolder();
        const res = streamingResponse({ binary: true });
        assert.equal(await serveWorkspaceFileRequest({ method: 'GET', url: '/workspace-files/docs/flipdir?download=1',
            headers: { host: '127.0.0.1:8080' } }, res), true);
        const outcome = await res.done.then(() => 'complete', () => 'aborted');
        const archive = Buffer.concat(res.chunks);
        // Inflate every deflated local entry: the protected bytes are never in the archive.
        for (let offset = 0; offset + 30 < archive.length; offset += 1) {
            if (archive.readUInt32LE(offset) !== 0x04034b50 || archive.readUInt16LE(offset + 8) !== 8) continue;
            const data = offset + 30 + archive.readUInt16LE(offset + 26) + archive.readUInt16LE(offset + 28);
            let body = '';
            try {
                body = zlib.inflateRawSync(archive.subarray(data), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString();
            } catch (_) { }
            assert.ok(!body.includes(SENTINEL), 'the folder ZIP leaked protected bytes');
        }
        assert.ok(!archive.includes(Buffer.from(SENTINEL)), 'the folder ZIP leaked protected bytes');
        assert.equal(outcome, 'aborted', 'the folder ZIP must fail rather than complete through the swapped folder');
    } finally {
        armed = false;
        toFolder();
    }
});
