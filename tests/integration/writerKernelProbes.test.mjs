import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Kernel probes P1-P10 for the controller writer's by-name protocol (AC-5). Each probe runs in its own Python
// process and prints expected and actual; an unavailable probe is reported as skipped, never as passed. The
// filesystems are the test TMPDIR (a guest-native volume in the Linux runner), a tmpfs at /probe-tmpfs and a
// writable virtiofs share at /share-rw, each only when present.
const PROBES = fileURLToPath(new URL('./writerKernelProbes.py', import.meta.url));
const LINUX = process.platform === 'linux';
const BASES = [['tmpdir', os.tmpdir()], ['tmpfs', '/probe-tmpfs'], ['virtiofs', '/share-rw']];
const PLAN = {
    p1: ['tmpdir', 'tmpfs', 'virtiofs'], 'p1-negative': ['tmpdir'], p2: ['tmpdir', 'tmpfs', 'virtiofs'],
    p3: ['tmpdir', 'tmpfs', 'virtiofs'], p4: ['tmpdir', 'tmpfs', 'virtiofs'], p5: ['tmpdir', 'tmpfs'],
    p6: ['tmpdir', 'tmpfs'], p7: ['tmpdir'], p8: ['tmpdir', 'tmpfs', 'virtiofs'], p9: ['tmpdir', 'tmpfs'],
    p10: ['tmpdir', 'tmpfs', 'virtiofs'], 'p10-design': ['tmpdir', 'tmpfs', 'virtiofs'], env: ['tmpdir'],
};
const CLASSIFY = [os.tmpdir(), '/probe-tmpfs', '/share-rw', '/candidate', '/'];

function runProbe(probe, base) {
    const work = fs.mkdtempSync(path.join(base, 'writer-probe-'));
    try {
        const extra = probe === 'p7' ? CLASSIFY.filter(dir => fs.existsSync(dir)) : [];
        const result = spawnSync('/usr/bin/python3', ['-I', '-S', PROBES, probe, work, ...extra],
            { encoding: 'utf8', timeout: 120000 });
        const line = result.stdout.trim().split('\n').pop();
        let report;
        try {
            report = JSON.parse(line);
        } catch {
            assert.fail(`probe ${probe} printed no report: exit ${result.status} ${result.stderr.slice(-1500)}`);
        }
        return { status: result.status, report };
    } finally {
        removeTree(work);
    }
}

// Overlay work directories are left mode 000 by the kernel; make every directory writable before removing.
function removeTree(dir) {
    const open = target => {
        const info = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!info?.isDirectory()) return;
        fs.chmodSync(target, 0o700);
        for (const name of fs.readdirSync(target)) open(path.join(target, name));
    };
    try {
        open(dir);
    } catch { /* removal below reports what remains */ }
    fs.rmSync(dir, { recursive: true, force: true });
}

// Amendments r4: P10 as originally worded (reopen through /proc/self/fd after the unlink) is a documented negative on
// virtiofs. It is reported under its own name, asserts the observed ENOENT there and success elsewhere, and is never
// the pass criterion for I9; the RETIRE-order probe (p10-design) is.
const EXPECTED_NEGATIVE = { p10: 'virtiofs' };

function title(probe, kind) {
    if (EXPECTED_NEGATIVE[probe] === kind) return `kernel probe ${probe} (original wording; expected negative: reopen after unlink fails with ENOENT) on ${kind}`;
    if (probe === 'p10-design') return `kernel probe p10-design (I9 pass criterion: retained rfd, RETIRE order) on ${kind}`;
    return `kernel probe ${probe} on ${kind}`;
}

for (const [probe, kinds] of Object.entries(PLAN)) {
    for (const kind of kinds) {
        test(title(probe, kind), t => {
            if (!LINUX) return t.skip('Linux only');
            const base = BASES.find(([name]) => name === kind)[1];
            if (!fs.existsSync(base)) return t.skip(`${base} is not mounted in this environment`);
            const { status, report } = runProbe(probe, base);
            t.diagnostic(JSON.stringify(report));
            if (report.status === 'unavailable') return t.skip(`unavailable: ${JSON.stringify(report.actual).slice(0, 300)}`);
            if (EXPECTED_NEGATIVE[probe] === kind) {
                // Recorded behaviour, not a pass of I9: the reopen fails, the descriptor opened before the unlink reads.
                assert.equal(report.status, 'fail', JSON.stringify(report));
                assert.equal(status, 1);
                assert.equal(report.actual.reopenAfterUnlink, 'No such file or directory', JSON.stringify(report));
                assert.equal(report.actual.earlierFdSeesWrite, true);
                assert.equal(report.actual.earlierFdSeesStore, true);
                return;
            }
            assert.equal(report.status, 'pass', JSON.stringify(report));
            assert.equal(status, 0);
            if (probe === 'p1-negative') assert.ok(report.actual.minSlack < 0, 'the negative control must see a shortfall');
        });
    }
}
