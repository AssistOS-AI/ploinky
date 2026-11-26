import fs from 'node:fs';
import path from 'node:path';
import {
    assertPrivateDirectoryIfPresent, ensurePrivateDirectory, fsyncDirectory,
    readPrivateFile, writePrivateFileAtomically,
} from '../../../ploinky-box/privateStateFiles.mjs';

const options = { subject: 'agent update', stateError: (message, cause) => new Error(message, { cause }) };
const validName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const validOperation = /^[0-9a-f]{32}$/u;

function privateWriterEvent(event) {
    if (!event || typeof event !== 'object') return false;
    const staged = /^stage-(0|[1-9][0-9]*)-[a-f0-9]{12}$/u.exec(event.staged || '');
    if (event.event === 'created') return Boolean(staged && event.step === 'temp' && Number(staged[1]) === event.index);
    if (event.event === 'removed') return Boolean(staged) || /^probe-[abc]$/u.test(event.staged || '');
    return ['recovery_attempt', 'path_settled', 'recovery_complete'].includes(event.event)
        && !event.unresolved?.length && !event.unacknowledged?.length && !event.residual?.length;
}

export function operationStore(workspaceRoot, opId) {
    if (!validOperation.test(opId)) throw new Error('invalid_operation_id');
    const root = path.join(workspaceRoot, '.ploinky', 'data');
    const area = path.join(root, 'agent-updates');
    const operations = path.join(area, 'operations');
    const directory = path.join(operations, opId);
    const writers = path.join(directory, 'writers');
    const file = path.join(directory, 'journal.json');
    const parents = [path.dirname(root), root, area, operations, directory];
    function present(directories) {
        return directories.every(dir => assertPrivateDirectoryIfPresent(fs, dir, options));
    }
    function check() {
        if (!present([...parents, writers])) throw new Error('update_operation_missing');
    }
    function persist(target, object) {
        const parent = path.dirname(target);
        writePrivateFileAtomically(fs, parent, target, JSON.stringify(object), check, options);
        fsyncDirectory(fs, parent);
    }
    return {
        writers,
        initialize({ resumeEmpty = false } = {}) {
            for (const dir of [path.dirname(root), root]) {
                if (!assertPrivateDirectoryIfPresent(fs, dir, options)) throw new Error('update_state_missing');
            }
            for (const dir of [area, operations]) ensurePrivateDirectory(fs, dir, options);
            if (resumeEmpty) ensurePrivateDirectory(fs, directory, options);
            else fs.mkdirSync(directory, { mode: 0o700 });
            fsyncDirectory(fs, operations);
            ensurePrivateDirectory(fs, writers, options);
        },
        write(record) { check(); persist(file, record); },
        load({ allowMissing = false } = {}) {
            if (!present(parents)) {
                if (allowMissing) return null;
                throw new Error('update_operation_missing');
            }
            const bytes = readPrivateFile(fs, file, Number.MAX_SAFE_INTEGER, 'operation journal', options);
            if (bytes === null) {
                const initialFiles = fs.readdirSync(directory).every(name => name === 'writers'
                    || /^\.journal\.json\.[0-9a-f-]{36}\.tmp$/u.test(name));
                if (allowMissing && initialFiles && (!present([writers]) || !fs.readdirSync(writers).length)) return null;
                throw new Error('update_operation_missing');
            }
            check();
            return JSON.parse(bytes);
        },
        writerDisposition(operationId) {
            if (!validOperation.test(operationId)) throw new Error('invalid_writer_id');
            check();
            const writer = path.join(writers, operationId);
            if (!present([writer])) return 'absent';
            // Private staging is durable before the first live placement intent.
            // Unrecognized or torn sequences go to the writer's full recovery.
            const bytes = readPrivateFile(fs, path.join(writer, 'journal.jsonl'), 128 * 1024 * 1024, 'writer journal', options);
            if (!bytes?.length || bytes.at(-1) !== 10) return 'unknown';
            let events;
            try { events = bytes.toString('utf8').slice(0, -1).split('\n').map(line => JSON.parse(line)); }
            catch { return 'unknown'; }
            if (events.some(e => e?.event === 'complete' || e?.event === 'refused')) return 'finished';
            if (events.length === 1 && events[0]?.event === 'recovery_complete' && events[0].reason === 'no_effects') return 'private';
            if (events[0]?.event !== 'prepared' || !Array.isArray(events[0].paths) || !events[0].paths.length) return 'unknown';
            return events.slice(1).every(privateWriterEvent) ? 'private' : 'unknown';
        },
        saveLegacyPatch(bytes) {
            check();
            const filename = path.join(directory, 'failed.patch');
            const existing = readPrivateFile(fs, filename, Number.MAX_SAFE_INTEGER, 'failed patch', options);
            if (existing) {
                if (!existing.equals(bytes)) throw new Error('recovery_patch_changed');
                return;
            }
            writePrivateFileAtomically(fs, directory, filename, bytes, check, options);
            fsyncDirectory(fs, directory);
        },
        baseline(repo, record) {
            if (!validName.test(repo)) throw new Error('invalid_repository');
            check();
            const parent = path.join(area, 'baselines');
            ensurePrivateDirectory(fs, parent, options);
            persist(path.join(parent, repo + '.json'), record);
        },
    };
}
