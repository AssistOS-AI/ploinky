import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { inspect } from 'node:util';

import { analyzeCommandLine } from '../../cli/server/workspaceProcesses/commandLine.mjs';
import { READER_ERROR_TO_REFUSAL, REFUSAL_STATUS, refusalFromError, validateFileRequest } from '../../cli/server/workspaceProcesses/fileAccess.mjs';
import { createRig, deferred, settle, sha256Of } from './workspaceProcessesKit.test.mjs';

const CODE_MOUNT = { id: 2, point: '/code', fstype: 'tmpfs', readOnly: true };
const HOME_MOUNT = { id: 3, point: '/root', fstype: 'tmpfs', readOnly: false };

async function withProgram() {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/app.js'] });
    rig.reader.setExecutable(150, { content: 'node-binary' });
    rig.reader.setScript(150, '/code/app.js', { content: 'console.log("marker")', mount: CODE_MOUNT });
    await rig.open();
    const id = { pid: 150, start: 1500, gen: 1 };
    return { rig, agent, id, exeHash: sha256Of('node-binary'), scriptHash: sha256Of('console.log("marker")') };
}

async function bytesOf(result) {
    const chunks = [];
    for await (const chunk of result.stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

test('A7/A28: an eligible script and the executable are handed over with the reported fingerprint', async () => {
    const { rig, id, exeHash, scriptHash } = await withProgram();
    const script = await rig.inventory.resolveFile({ id, which: 'script', sha256: scriptHash });
    assert.equal(script.ok, true);
    assert.equal(script.sha256, scriptHash);
    assert.equal(script.size, 'console.log("marker")'.length);
    assert.equal(sha256Of(await bytesOf(script)), scriptHash);
    const exe = await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash });
    assert.equal(sha256Of(await bytesOf(exe)), exeHash);
    await settle();
    assert.equal(rig.inventory.sampler.fingerprints.stats().held > 0, true);
});

test('A28: a script in the private home is fingerprinted but its bytes are refused', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/root/mine.js'] });
    rig.reader.setScript(150, '/root/mine.js', { content: 'private', mount: HOME_MOUNT });
    await rig.open();
    const fingerprint = rig.of('fingerprint').find((record) => record.id.pid === 150 && record.which === 'script');
    assert.equal(fingerprint.sha256, sha256Of('private'));
    const refused = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'script', sha256: fingerprint.sha256 });
    assert.deepEqual([refused.ok, refused.code, refused.status], [false, 'restricted_location', 403]);
});

test('A7: a script the kernel refuses to open is reported as unavailable and no byte is returned', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/etc/outside-link.js'] });
    await rig.open();
    const record = rig.of('fingerprint').find((entry) => entry.id.pid === 150 && entry.which === 'script');
    assert.equal(record.unavailable, 'refused');
    const refused = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'script', sha256: 'a'.repeat(64) });
    assert.equal(refused.ok, false);
});

test('refusals: invalid request, unknown program, a replaced program, a wrong fingerprint', async () => {
    const { rig, id, exeHash } = await withProgram();
    const call = (request) => rig.inventory.resolveFile(request);
    for (const bad of [null, {}, { id, which: 'both', sha256: exeHash }, { id, which: 'exe', sha256: 'XYZ' }, { id: { pid: 'x', start: 1, gen: 1 }, which: 'exe', sha256: exeHash }, { id: { ...id, gen: 0 }, which: 'exe', sha256: exeHash }]) {
        const refused = await call(bad);
        assert.deepEqual([refused.code, refused.status], ['invalid_request', 400], JSON.stringify(bad));
    }
    assert.deepEqual([(await call({ id: { pid: 9999, start: 1, gen: 1 }, which: 'exe', sha256: exeHash })).code], ['unknown_program']);
    assert.equal((await call({ id: { ...id, gen: 2 }, which: 'exe', sha256: exeHash })).code, 'unknown_program');
    assert.equal((await call({ id, which: 'exe', sha256: 'b'.repeat(64) })).code, 'version_changed');
    assert.equal((await call({ id, which: 'exe', sha256: 'b'.repeat(64) })).status, 409);
    rig.proc.update(150, { startStack: '281474402784608', exe: '/tmp/other', args: ['/tmp/other'] });
    await rig.tick(1000);
    assert.equal((await call({ id, which: 'exe', sha256: exeHash })).code, 'version_changed', 'the program was replaced in place');
});

test('A28: a script replaced between its sighting and the request is refused as version changed', async () => {
    const { rig, id, scriptHash } = await withProgram();
    await rig.run(61_000);
    rig.reader.setScript(150, '/code/app.js', { content: 'replaced', mount: CODE_MOUNT });
    const refused = await rig.inventory.resolveFile({ id, which: 'script', sha256: scriptHash });
    assert.equal(refused.code, 'version_changed');
});

test('a held descriptor serves the executable after its program exited; once released the file can no longer be handed over', async () => {
    const { rig, id, exeHash } = await withProgram();
    rig.proc.remove(150);
    await rig.tick(1000);
    const served = await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash });
    assert.equal(served.ok, true);
    assert.equal(sha256Of(await bytesOf(served)), exeHash);
    await rig.run(61_000);
    const late = await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash });
    assert.equal(late.code, 'unknown_program', 'after the holding time the exited program is forgotten as well');
});

test('an expired handle of a running program is opened again and accepted only when it is the same file', async () => {
    const { rig, id, exeHash } = await withProgram();
    await rig.run(61_000);
    const again = await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash });
    assert.equal(again.ok, true);
    await bytesOf(again);
    await rig.run(61_000);
    rig.reader.setExecutable(150, { content: 'node-binary', inode: 99999 });
    assert.equal((await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash })).code, 'version_changed');
});

test('a file past the size limit is refused as too large', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '/code/big.js'] });
    rig.reader.setScript(150, '/code/big.js', { content: 'x', size: 17 * 1024 * 1024, mount: CODE_MOUNT });
    await rig.open();
    const refused = await rig.inventory.resolveFile({ id: { pid: 150, start: 1500, gen: 1 }, which: 'script', sha256: 'c'.repeat(64) });
    assert.deepEqual([refused.code, refused.status], ['too_large', 413]);
});

test('reader errors map to the refusal codes of the hand-over', async () => {
    assert.deepEqual(Object.keys(READER_ERROR_TO_REFUSAL).sort(), ['agent-stalled', 'exited', 'identity-changed', 'not-regular', 'outside-root', 'permission', 'pseudo-fs', 'reader-restarted', 'reader-unavailable', 'timeout', 'too-large', 'untrusted-fs']);
    for (const [code, refusal] of Object.entries(READER_ERROR_TO_REFUSAL)) assert.ok(REFUSAL_STATUS[refusal], code);
    assert.equal(refusalFromError({ code: 'something-new' }), 'reader_unavailable');
    const { rig, id, exeHash } = await withProgram();
    for (const [code, expected] of [['timeout', 'read_timeout'], ['reader-restarted', 'reader_unavailable'], ['permission', 'restricted_location']]) {
        rig.reader.read = async () => { throw Object.assign(new Error(code), { code }); };
        assert.equal((await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash })).code, expected, code);
    }
    assert.equal(validateFileRequest({ id, which: 'exe', sha256: exeHash }).which, 'exe');
});

test('A4: switching the agent off ends a hand-over in progress and releases its handle', async () => {
    const { rig, id, exeHash } = await withProgram();
    const gate = deferred();
    rig.reader.read = async () => new Readable({ read() { gate.promise.then(() => this.push(null)); } });
    const served = await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash });
    assert.equal(served.ok, true);
    const closed = new Promise((resolve) => served.stream.once('close', resolve));
    served.stream.resume();
    rig.inventory.setPolicy({ revision: 2, off: ['repo/alpha'] }, { setBy: 'admin' });
    await rig.tick(1000);
    await closed;
    assert.equal(served.stream.destroyed, true);
    assert.equal((await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash })).code, 'monitoring_off');
    gate.resolve();
});

test('A28 9: a script rewritten in place is refused as version changed; one replaced by renaming is still served from the held handle', async () => {
    const { rig, id, scriptHash } = await withProgram();
    const key = rig.inventory.sampler.findProgram(150, 1500).files.script.handleKey;
    const { handle } = rig.inventory.sampler.fingerprints.heldEntry(key);
    // Same file (same inode), new bytes.
    rig.reader.handles.get(handle).content = Buffer.from('console.log("rewritten")');
    const refused = await rig.inventory.resolveFile({ id, which: 'script', sha256: scriptHash });
    assert.deepEqual([refused.ok, refused.code, refused.status], [false, 'version_changed', 409]);
    assert.equal(rig.reader.calls.some((call) => call.startsWith('read:')), false, 'no byte of it was read');
    rig.reader.handles.get(handle).content = Buffer.from('console.log("marker")');
    const served = await rig.inventory.resolveFile({ id, which: 'script', sha256: scriptHash });
    assert.equal(served.ok, true, 'the same bytes are served');
    assert.equal(sha256Of(await bytesOf(served)), scriptHash);
    // Replaced by renaming: the path now leads to another file, the held handle is still the observed one.
    rig.reader.setScript(150, '/code/app.js', { content: 'another file', mount: CODE_MOUNT });
    const renamed = await rig.inventory.resolveFile({ id, which: 'script', sha256: scriptHash });
    assert.equal(renamed.ok, true);
    assert.equal(sha256Of(await bytesOf(renamed)), scriptHash);
});

test('hand-over 10: an executable rewritten in place after its program exited is refused as version changed, never served with the new bytes', async () => {
    const { rig, id, exeHash } = await withProgram();
    rig.proc.remove(150);
    await rig.tick(1000);
    const key = rig.inventory.sampler.findProgram(150, 1500).files.exe.handleKey;
    const { handle } = rig.inventory.sampler.fingerprints.heldEntry(key);
    rig.reader.handles.get(handle).content = Buffer.from('node-binary-rewritten');
    const refused = await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash });
    assert.deepEqual([refused.ok, refused.code, refused.status], [false, 'version_changed', 409]);
    assert.equal(rig.reader.calls.some((call) => call.startsWith('read:')), false, 'no byte of it was read');
    rig.reader.handles.get(handle).content = Buffer.from('node-binary');
    const served = await rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash });
    assert.equal(served.ok, true, 'the same bytes are served');
    assert.equal(sha256Of(await bytesOf(served)), exeHash);
});

test('hand-over 11: the second hash and the read of a hand-over are not sent for an agent that was switched off meanwhile', async () => {
    const { rig, id, exeHash } = await withProgram();
    const gate = deferred();
    rig.reader.state.gate = gate;
    const pending = rig.inventory.resolveFile({ id, which: 'exe', sha256: exeHash });
    await settle();
    rig.inventory.setPolicy({ revision: 2, off: ['repo/alpha'] }, { setBy: 'admin' });
    gate.resolve();
    const result = await pending;
    assert.deepEqual([result.ok, result.code], [false, 'monitoring_off']);
    assert.equal(rig.reader.calls.some((call) => call.startsWith('read:')), false, 'the file was not read');
});

// ----- opening a script and publishing its path are two decisions -----

const argv = (...words) => Buffer.from(`${words.join('\0')}\0`);
const shown = (value) => `${JSON.stringify(value)}${inspect(value, { showHidden: true, depth: 9 })}`;

test('script path 1: the word after a sensitive word is withheld in the text and is not published as the script path either', () => {
    for (const [canary, words] of [
        ['cnry990secretq', ['python3', '-X', 'token', 'cnry990secretq']],
        ['cnry991secretq', ['node', '--require', 'token', 'cnry991secretq']],
    ]) {
        const result = analyzeCommandLine(argv(...words), { executable: `/usr/bin/${words[0]}` });
        assert.deepEqual({ ...result.script }, { status: 'found', path: null, pathWithheld: true, index: 3 }, words.join(' '));
        assert.equal(shown(result).includes(canary), false, `the canary is in no part of the analysis result of: ${words.join(' ')}`);
    }
});

test('script path 2: a script named like a secret or with a space is opened and fingerprinted, its path withheld; an ordinary path is published as before; a path over 4,096 bytes stays ambiguous', () => {
    const odd = analyzeCommandLine(argv('node', '/tmp/password=x.js'), { executable: '/usr/bin/node' });
    assert.deepEqual({ ...odd.script }, { status: 'found', path: null, pathWithheld: true, index: 1 });
    assert.equal(odd.script.openPath(), '/tmp/password=x.js', 'the core can still open it');
    const spaced = analyzeCommandLine(argv('node', '/tmp/evil script.js'), { executable: '/usr/bin/node' });
    assert.deepEqual({ ...spaced.script }, { status: 'found', path: null, pathWithheld: true, index: 1 });
    for (const [executable, words, canary] of [['/bin/sh', ['sh', 'TOKEN=CNRY27'], 'CNRY27'], ['/usr/bin/deno', ['deno', 'run', 'https://user:CNRY28@host.test/a.ts'], 'CNRY28']]) {
        const secret = analyzeCommandLine(argv(...words), { executable });
        assert.deepEqual([secret.script.status, secret.script.path, secret.script.pathWithheld], ['found', null, true], words.join(' '));
        assert.equal(shown(secret).includes(canary), false, `no part of the analysis of ${words[0]} carries ${canary}`);
    }
    const plain = analyzeCommandLine(argv('node', '/code/app.js'), { executable: '/usr/bin/node' });
    assert.deepEqual({ ...plain.script }, { status: 'found', path: '/code/app.js', index: 1 });
    assert.equal(JSON.stringify(plain.script).includes('pathWithheld'), false);
    const long = analyzeCommandLine(argv('node', `/tmp/${'a'.repeat(5000)}.js`), { executable: '/usr/bin/node' });
    assert.deepEqual({ ...long.script }, { status: 'ambiguous' });
    // The variant for an executable that is merely named "... (deleted)" is decided in the same way.
    const literal = analyzeCommandLine(argv('node', '--require', 'token', 'cnry992secretq'), { executable: '/usr/bin/node', literalExecutable: '/usr/bin/node' });
    assert.deepEqual({ ...literal.scriptLiteral }, { status: 'found', path: null, pathWithheld: true, index: 3 });
    assert.equal(shown(literal).includes('cnry992secretq'), false);
});

test('script path 3: scripts with odd names are opened, fingerprinted, published without their path, and handed over by identity and fingerprint', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    const names = { 150: '/code/password=CNRYPATHA.js', 151: '/code/evil CNRYPATHB script.js', 152: '/code/ok.js' };
    for (const [pid, name] of Object.entries(names)) {
        agent.spawn(Number(pid), { comm: 'node', exe: '/usr/bin/node', args: ['node', name] });
        rig.reader.setScript(Number(pid), name, { content: `script-of-${pid}`, mount: CODE_MOUNT });
    }
    await rig.open();
    await rig.run(2000);
    const programs = rig.of('snapshot').flatMap((part) => part.programs);
    for (const pid of [150, 151]) {
        const program = programs.find((entry) => entry.pid === pid);
        assert.deepEqual([program.script.status, program.script.path, program.script.pathWithheld], ['found', null, true], `script of ${pid}`);
        assert.ok(rig.reader.calls.includes(`openScript:${pid}:${names[pid]}`), 'it was opened');
        const answer = rig.of('fingerprint').find((record) => record.id.pid === pid && record.which === 'script');
        assert.equal(answer.sha256, sha256Of(`script-of-${pid}`), 'and fingerprinted');
        const served = await rig.inventory.resolveFile({ id: { pid, start: pid * 10, gen: 1 }, which: 'script', sha256: answer.sha256 });
        assert.equal(served.ok, true, 'and handed over');
        assert.equal(sha256Of(await bytesOf(served)), answer.sha256);
    }
    const ordinary = programs.find((entry) => entry.pid === 152);
    assert.deepEqual([ordinary.script.path, 'pathWithheld' in ordinary.script], ['/code/ok.js', false]);
    const everything = JSON.stringify(rig.records);
    assert.equal(everything.includes('CNRYPATHA') || everything.includes('CNRYPATHB'), false, 'the withheld paths are in no record');
    assert.equal(rig.of('fingerprint').filter((record) => record.which === 'script' && record.id.pid >= 150).length, 3);
});

test('script path 4: a failure to open or hash a script with a withheld path says the error code only, never the reader\'s message', async () => {
    const rig = createRig();
    rig.inventory.setPolicy({ revision: 1, off: [] }, { setBy: 't' });
    const agent = rig.addAgent('repo/alpha', { firstPid: 100 });
    agent.spawn(150, { comm: 'node', exe: '/usr/bin/node', args: ['node', '--require', 'token', '/code/CNRYMSG.js'] });
    const original = rig.reader.openScript.bind(rig.reader);
    rig.reader.openScript = async (request) => {
        if (request.pid === 150) throw Object.assign(new Error(`cannot open ${request.path}`), { code: 'permission' });
        return original(request);
    };
    await rig.open();
    await rig.run(2000);
    const answer = rig.of('fingerprint').find((record) => record.id.pid === 150 && record.which === 'script');
    assert.equal(answer.unavailable, 'refused');
    assert.equal(answer.reason, 'permission');
    assert.equal(JSON.stringify(rig.records).includes('CNRYMSG'), false);
});

test('script change 1: a script that is renamed within one generation gets its own fingerprint, is published with it and can be handed over', { timeout: 30_000 }, async () => {
    const { rig } = await withProgram();
    rig.reader.setScript(150, '/code/second.js', { content: 'console.log("second")', mount: CODE_MOUNT });
    const id = { pid: 150, start: 1500, gen: 1 };
    rig.proc.update(150, { args: ['node', '/code/second.js'] });
    await rig.run(70_000);
    const answers = rig.of('fingerprint').filter((record) => record.id.pid === 150 && record.which === 'script');
    assert.equal(answers.at(-1).sha256, sha256Of('console.log("second")'), 'the new script was fingerprinted');
    const fresh = rig.subscribe();
    await rig.run(1000);
    const program = fresh.sink.filter((record) => record.t === 'snapshot').flatMap((part) => part.programs).find((entry) => entry.pid === 150);
    assert.deepEqual([program.script.path, program.script.fingerprint?.sha256], ['/code/second.js', sha256Of('console.log("second")')], 'a snapshot publishes the new script with its own fingerprint');
    const served = await rig.inventory.resolveFile({ id, which: 'script', sha256: sha256Of('console.log("second")') });
    assert.equal(served.ok, true, 'and it is handed over');
});
