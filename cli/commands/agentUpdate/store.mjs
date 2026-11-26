import fs from 'node:fs';
import path from 'node:path';
import {
    assertPrivateDirectoryIfPresent, ensurePrivateDirectory, fsyncDirectory,
    readPrivateFile, writePrivateFileAtomically,
} from '../../../ploinky-box/privateStateFiles.mjs';

const options = { subject: 'agent update', stateError: (message, cause) => new Error(message, { cause }) };
const validName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const validOperation = /^[0-9a-f]{32}$/u;

export function operationStore(workspaceRoot, opId) {
    if (!validOperation.test(opId)) throw new Error('invalid_operation_id');
    const root = path.join(workspaceRoot, '.ploinky', 'data');
    const area = path.join(root, 'agent-updates');
    const operations = path.join(area, 'operations');
    const directory = path.join(operations, opId);
    const writers = path.join(directory, 'writers');
    const file = path.join(directory, 'journal.json');
    function check() {
        for (const dir of [path.dirname(root), root, area, operations, directory, writers]) {
            if (!assertPrivateDirectoryIfPresent(fs, dir, options)) throw new Error('update_operation_missing');
        }
    }
    function persist(target, object) {
        const parent = path.dirname(target);
        writePrivateFileAtomically(fs, parent, target, JSON.stringify(object), check, options);
        fsyncDirectory(fs, parent);
    }
    return {
        writers,
        initialize() {
            for (const dir of [path.dirname(root), root]) {
                if (!assertPrivateDirectoryIfPresent(fs, dir, options)) throw new Error('update_state_missing');
            }
            for (const dir of [area, operations]) ensurePrivateDirectory(fs, dir, options);
            fs.mkdirSync(directory, { mode: 0o700 });
            fsyncDirectory(fs, operations);
            ensurePrivateDirectory(fs, writers, options);
        },
        write(record) { check(); persist(file, record); },
        load() {
            check();
            const bytes = readPrivateFile(fs, file, Number.MAX_SAFE_INTEGER, 'operation journal', options);
            if (!bytes) throw new Error('update_operation_missing');
            return JSON.parse(bytes);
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
