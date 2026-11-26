import fs from 'node:fs';
import path from 'node:path';
import { PLOINKY_WORKSPACE_ROOT } from '../../utils/config.js';
import * as admission from '../../utils/runtime/mutationAdmission.mjs';
import { createPrivateStore } from '../../utils/editableRepos/privateStore.mjs';
import { fsyncDirectory, writePrivateFileAtomically } from '../../../ploinky-box/privateStateFiles.mjs';
import {
    privateRecord, removeRetiredDirectory, retentionOptions, sameStat, setPrivateFileTime, withUpdateDirectory,
} from './retentionDirectories.mjs';
import { isWriterStageName, verifyRetirableWriterStages } from './retentionWriterStages.mjs';

const day = 24 * 60 * 60 * 1000;
const historyAge = 7 * day;
const idPattern = /^[0-9a-f]{32}$/u;
const repoPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const operationRef = /^refs\/ploinky\/operations\/([0-9a-f]{32})\/(?:candidate|target)$/u;
const oid = /^[0-9a-f]{40}$/u;
const retired = /^\.expired-[0-9a-f]{32}$/u;
const staged = /^\.staged-([0-9a-f]{32})$/u;
const settledExits = new Set([0, 1, 3, 5]);
const namedOutcomes = new Set([
    'succeeded', 'released', 'rolled-back', 'activated-unproven', 'running', 'recovery-required', 'none', 'preview',
]);
const previewFiles = new Set(['record.json', 'review.txt', 'changes.patch']);
const stagingTemporary = /^\.(?:record\.json|review\.txt|changes\.patch)\.[a-f0-9-]{36}\.tmp$/u;
const operationTemporary = /^\.journal\.json\.[a-f0-9-]{36}\.tmp$/u;

function retentionAuthority(workspaceRoot) {
    if (workspaceRoot === PLOINKY_WORKSPACE_ROOT) return admission;
    return admission.createMutationAdmission({ dataDir: path.join(workspaceRoot, '.ploinky/data') });
}

function attempt(run) {
    try { return run(); }
    catch { return null; } // Cleanup is opportunistic. Refused artifacts remain intact.
}

function privateDirectory(root, parts, fn) {
    return withUpdateDirectory(root, parts, fn) ?? undefined;
}

function retire(directory, id, source = id) {
    const target = path.join(directory, '.expired-' + id);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) return;
    fs.renameSync(path.join(directory, source), target);
    fsyncDirectory(fs, directory);
}

function preparedReport(root, id) {
    return privateDirectory(root, ['prepared', id], directory => {
        const record = privateRecord(directory, 'record.json', 16 * 1024 * 1024);
        if (record?.value?.preparedId !== id || !repoPattern.test(record.value.repo || '')) return null;
        const extras = fs.readdirSync(directory);
        if (extras.length !== previewFiles.size || !extras.every(name => {
            const stat = fs.lstatSync(path.join(directory, name));
            return previewFiles.has(name) && stat.isFile() && stat.nlink === 1 && stat.uid === record.stat.uid
                && stat.dev === record.stat.dev && (stat.mode & 0o077) === 0;
        })) return null;
        return { id, repo: record.value.repo, mtime: record.mtime, stat: record.stat };
    });
}

function previewArtifact(name) {
    return previewFiles.has(name) || stagingTemporary.test(name);
}

function retireAbandonedPreview(root, name, authority, now) {
    const id = staged.exec(name)?.[1] ?? name;
    const observed = withUpdateDirectory(root, ['prepared', name], directory => {
        const stat = fs.statSync(directory);
        if (now - stat.mtimeMs <= day) return null;
        const children = fs.readdirSync(directory);
        if (children.length === previewFiles.size && children.every(child => previewFiles.has(child)) && name === id) return null;
        if (!children.every(child => previewArtifact(child) && now - fs.lstatSync(path.join(directory, child)).mtimeMs > day)) {
            return null;
        }
        const record = privateRecord(directory, 'record.json', 16 * 1024 * 1024);
        if (record && (record.value?.preparedId !== id || !repoPattern.test(record.value.repo || ''))) return null;
        return stat;
    });
    if (!observed) return;
    privateDirectory(root, ['prepared'], parent => {
        removeRetiredDirectory(parent, name, { allowed: previewArtifact, dryRun: true });
        authority.withAgentUpdateRetentionLock(protectedId => {
            if (protectedId === id) return;
            const current = fs.lstatSync(path.join(parent, name), { throwIfNoEntry: false });
            if (current && sameStat(observed, current) && observed.ctimeMs === current.ctimeMs
                && observed.mtimeMs === current.mtimeMs) retire(parent, id, name);
        }, { requireQuiescent: true });
    });
}

export function sweepPreparedPreviews(workspaceRoot, {
    withAuthority = retentionAuthority(workspaceRoot), now = Date.now(),
} = {}) {
    attempt(() => {
        const previews = privateDirectory(workspaceRoot, ['prepared'], parent => fs.readdirSync(parent));
        if (!previews) return;
        const reports = previews.filter(id => idPattern.test(id)).map(id => attempt(() => preparedReport(workspaceRoot, id))).filter(Boolean)
            .sort((left, right) => right.mtime - left.mtime || right.id.localeCompare(left.id));
        const retained = new Map();
        for (const report of reports) {
            const previous = retained.get(report.repo) ?? 0;
            if (now - report.mtime <= day && previous < 20) {
                retained.set(report.repo, previous + 1);
                continue;
            }
            attempt(() => withAuthority.withAgentUpdateRetentionLock(protectedId => {
                if (report.id === protectedId) return;
                privateDirectory(workspaceRoot, ['prepared'], parent => {
                    const unchanged = withUpdateDirectory(workspaceRoot, ['prepared', report.id], directory => {
                        const stat = fs.lstatSync(path.join(directory, 'record.json'), { throwIfNoEntry: false });
                        return stat && sameStat(stat, report.stat) && stat.ctimeMs === report.stat.ctimeMs;
                    });
                    if (unchanged) retire(parent, report.id);
                });
            }));
        }
        // New previews never publish an incomplete report. Older producers
        // wrote into the final ID directly while their mutation claim was held.
        const complete = new Set(reports.map(report => report.id));
        for (const name of previews) {
            if (staged.test(name) || (idPattern.test(name) && !complete.has(name))) {
                attempt(() => retireAbandonedPreview(workspaceRoot, name, withAuthority, now));
            }
        }
    });
    removeExpiredPreviews(workspaceRoot);
}

export function publishPreparedPreview(workspaceRoot, preparedId, {
    withAuthority = retentionAuthority(workspaceRoot), now = Date.now(),
} = {}) {
    if (!idPattern.test(preparedId || '')) throw new Error('Invalid prepared preview ID');
    withAuthority.withAgentUpdateRetentionLock(() => {
        privateDirectory(workspaceRoot, ['prepared'], parent => {
            const destination = path.join(parent, preparedId);
            if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('Prepared preview already exists');
            const publication = privateRecord(parent, '.last-published.json', 128);
            const previous = publication ? publication.value?.mtime : 0;
            if (!Number.isSafeInteger(previous)) throw new Error('Invalid prepared preview publication time');
            const mtime = Math.max(now, previous + 1);
            if (!Number.isSafeInteger(mtime)) throw new Error('Invalid prepared preview publication time');
            const stage = '.staged-' + preparedId;
            const ready = withUpdateDirectory(workspaceRoot, ['prepared', stage], directory => {
                setPrivateFileTime(path.join(directory, 'record.json'), mtime);
                return true;
            });
            if (!ready) throw new Error('Prepared preview staging directory disappeared');
            writePrivateFileAtomically(fs, parent, path.join(parent, '.last-published.json'), JSON.stringify({ mtime }),
                () => {}, retentionOptions);
            fs.renameSync(path.join(parent, stage), destination);
            fsyncDirectory(fs, parent);
        });
    });
    sweepPreparedPreviews(workspaceRoot, { withAuthority, now });
}

function removeExpiredPreviews(workspaceRoot) {
    attempt(() => privateDirectory(workspaceRoot, ['prepared'], parent => {
        for (const name of fs.readdirSync(parent).filter(name => retired.test(name))) {
            attempt(() => removeRetiredDirectory(parent, name, { allowed: previewArtifact }));
        }
    }));
}

function terminalReceipt(result) {
    if (!result || result.recoveryId !== undefined || result.ok !== (result.exit === 0)) return false;
    switch (result.exit) {
        case 0: return result.outcome === 'released' || result.outcome === 'succeeded';
        case 1: return typeof result.outcome === 'string' && /^[a-z][a-z0-9_-]{0,127}$/iu.test(result.outcome)
            && !namedOutcomes.has(result.outcome);
        case 3: return result.outcome === 'rolled-back';
        case 5: return result.outcome === 'activated-unproven';
        default: return false;
    }
}

function journalStatus(root, opId) {
    const status = privateDirectory(root, ['operations', opId], directory => {
        const record = privateRecord(directory, 'journal.json', 32 * 1024 * 1024);
        if (!record) {
            if (fs.readdirSync(directory).some(name => name !== 'writers' && !operationTemporary.test(name))) {
                throw new Error('Uninspectable agent update journal');
            }
            const writersEmpty = withUpdateDirectory(root, ['operations', opId, 'writers'],
                writers => fs.readdirSync(writers).length === 0);
            if (writersEmpty === false) throw new Error('Uninspectable agent update journal');
            return { status: 'uninitialized', mtime: fs.statSync(directory).mtimeMs };
        }
        const { value, mtime } = record;
        if (value?.opId !== opId) throw new Error('Agent update journal identity mismatch');
        // Older undo code retained dependency intents after a verified rollback.
        // The terminal receipt is published only after undo proves the restore.
        const dependencySettled = value.terminal?.exit === 3 || (!value.pendingDependency && !value.pendingIdentity);
        const terminal = terminalReceipt(value.terminal)
            && !value.pendingWriter && dependencySettled && !value.hostEvidence;
        const patch = fs.lstatSync(path.join(directory, 'failed.patch'), { throwIfNoEntry: false });
        return { status: terminal ? 'terminal' : 'unfinished', mtime, patch: Boolean(patch),
            record: value, stat: record.stat, directoryStat: fs.statSync(directory) };
    });
    return status ?? { status: 'absent' };
}

export function inspectAgentUpdateRetentionOperation(workspaceRoot, opId, { snapshot = false } = {}) {
    if (!idPattern.test(opId || '')) throw new Error('Invalid agent update operation ID');
    const observed = journalStatus(workspaceRoot, opId);
    const status = observed.status === 'uninitialized' ? 'unfinished' : observed.status;
    if (!snapshot) return status;
    return { status, revalidate: () => {
        const current = withUpdateDirectory(workspaceRoot, ['operations', opId], directory => {
            if (observed.status !== 'terminal' || !sameStat(observed.directoryStat, fs.statSync(directory))) return false;
            const stat = fs.lstatSync(path.join(directory, 'journal.json'), { throwIfNoEntry: false });
            return Boolean(stat && sameStat(observed.stat, stat) && observed.stat.ctimeMs === stat.ctimeMs);
        });
        return observed.status === 'absent' ? current === null : current === true;
    } };
}

function protectRefs(record, protectedIds) {
    for (const value of [record, ...Object.values(record.otherSources || {})]) {
        if (!value || typeof value !== 'object') throw new Error('Invalid agent update source retention record');
        if (value.snapshotRef !== undefined && value.snapshotRef !== null && typeof value.snapshotRef !== 'string') {
            throw new Error('Invalid agent update source snapshot ref');
        }
        const ref = operationRef.exec(value.snapshotRef || '');
        if (ref) protectedIds.add(ref[1]);
        if (idPattern.test(value.opId || '')) protectedIds.add(value.opId);
    }
}

function protectReceipts(root, protectedIds) {
    for (const family of ['baselines', 'deployed']) {
        privateDirectory(root, [family], parent => {
            for (const file of fs.readdirSync(parent)) {
                if (!file.endsWith('.json') || !repoPattern.test(file.slice(0, -5))) continue;
                const metadata = privateRecord(parent, file, 32 * 1024 * 1024);
                if (!metadata || !metadata.value || !oid.test(metadata.value.projectedTree || metadata.value.tree || '')) {
                    throw new Error('Invalid agent update reference record');
                }
                protectRefs(metadata.value, protectedIds);
            }
        });
    }
}

function protectRouterOperations(root, protectedIds) {
    privateDirectory(root, ['router-operations'], parent => {
        const ids = new Set(fs.readdirSync(parent).map(name =>
            /^([0-9a-f]{32})\.(?:request|worker|result)\.json$/u.exec(name)?.[1]).filter(Boolean));
        for (const id of ids) {
            const terminal = attempt(() => privateRecord(parent, id + '.result.json', 4 * 1024 * 1024)?.value);
            const result = terminal?.result;
            if (terminal?.operationId !== id || !settledExits.has(result?.exit) || result.ok !== (result.exit === 0)
                || !result.outcome || result.outcome === 'running' || result.recoveryId !== undefined
                || (result.operationId !== undefined && result.operationId !== id)) protectedIds.add(id);
        }
    });
}

function writerArtifact(name, stat, level) {
    if (level === 0) return (name === 'writers' && stat.isDirectory())
        || (stat.isFile() && (name === 'journal.json' || operationTemporary.test(name)));
    if (level === 1) return idPattern.test(name) && stat.isDirectory();
    return stat.isFile() || (stat.isSymbolicLink() && isWriterStageName(name));
}

function inspectOperationDirectory(parent, id, { dryRun = false } = {}) {
    return attempt(() => {
        removeRetiredDirectory(parent, id, {
            depth: 2, allowed: writerArtifact, verifyLeaf: verifyRetirableWriterStages(), dryRun,
        });
        return true;
    });
}

function oldHistory(journal, now) {
    return Boolean((journal?.status === 'terminal' || journal?.status === 'uninitialized') && now - journal.mtime > historyAge);
}

function canSweep(authority, opId) {
    const reservation = authority.showReservation();
    return reservation?.kind === 'agent-update' && reservation.opId === opId && reservation.phase === 'acquired';
}

export function sweepAgentUpdateHistory(workspaceRoot, {
    opId, withAuthority = retentionAuthority(workspaceRoot), now = Date.now(),
} = {}) {
    // The freshly acquired reservation is exclusive and drained all source
    // and preview claims. Older operation refs may have no companion journal.
    if (!idPattern.test(opId || '') || !attempt(() => canSweep(withAuthority, opId))) return;
    attempt(() => {
        const keep = new Set([opId]);
        protectReceipts(workspaceRoot, keep);
        protectRouterOperations(workspaceRoot, keep);
        const journals = new Map();
        privateDirectory(workspaceRoot, ['operations'], parent => {
            for (const id of fs.readdirSync(parent).filter(name => idPattern.test(name))) {
                const journal = journalStatus(workspaceRoot, id);
                journals.set(id, journal);
                if (keep.has(id) || !oldHistory(journal, now) || journal.patch
                    || !inspectOperationDirectory(parent, id, { dryRun: true })) {
                    keep.add(id);
                }
            }
        });
        for (const id of keep) {
            const record = journals.get(id)?.record;
            if (record) protectRefs(record, keep);
        }
        privateDirectory(workspaceRoot, ['store'], parent => {
            for (const name of fs.readdirSync(parent)) {
                if (!name.endsWith('.git') || !repoPattern.test(name.slice(0, -4))) continue;
                attempt(() => {
                    const store = createPrivateStore(name.slice(0, -4), { workspaceRoot });
                    const listing = store.run(['for-each-ref', '--format=%(refname) %(objectname) %(symref)',
                        'refs/ploinky/operations/']).toString().trimEnd().split('\n');
                    for (const line of listing) {
                        const [ref, hash, target] = line.split(' ');
                        const id = operationRef.exec(ref)?.[1];
                        if (!id || keep.has(id) || !oid.test(hash || '') || target || !canSweep(withAuthority, opId)) continue;
                        store.run(['update-ref', '--no-deref', '-d', ref, hash]);
                    }
                });
            }
        });
        privateDirectory(workspaceRoot, ['operations'], parent => {
            for (const [id, journal] of journals) {
                if (keep.has(id) || !oldHistory(journal, now) || journal.patch || !canSweep(withAuthority, opId)) continue;
                attempt(() => retire(parent, id));
            }
            for (const name of fs.readdirSync(parent).filter(name => retired.test(name))) {
                if (!canSweep(withAuthority, opId)) return;
                inspectOperationDirectory(parent, name);
            }
        });
    });
}

export function retirePreviewCapture(preparation) {
    const { store, id, projectedTree } = preparation?.previewCapture || {};
    if (!store || !idPattern.test(id || '')) return;
    attempt(() => {
        const ref = `refs/ploinky/operations/${id}/candidate`;
        const listing = store.run(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref]).toString().trimEnd();
        const [name, hash, target] = listing.split(' ');
        if (name !== ref || target || !oid.test(hash || '')) return;
        if (projectedTree && store.run(['rev-parse', hash + '^{tree}']).toString().trim() !== projectedTree) return;
        store.run(['update-ref', '--no-deref', '-d', ref, hash]);
    });
}
