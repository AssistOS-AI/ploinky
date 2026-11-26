import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { fsyncDirectory, writePrivateFileAtomically } from '../../../ploinky-box/privateStateFiles.mjs';
import { planningError } from './planningSnapshots.mjs';
import { publishPreparedPreview } from './retention.mjs';
import { retentionOptions, withUpdateDirectory } from './retentionDirectories.mjs';

const maxChangedPaths = 500;

function previewTrees({ reference, live, candidate }) {
    return [(reference || live).projectedTree, candidate.projectedTree];
}

function displayPath(bytes) {
    if (isUtf8(bytes)) {
        const name = bytes.toString('utf8');
        // Disambiguate a literal quoted filename from the byte notation below.
        return name.startsWith('"') && name.endsWith('"') ? JSON.stringify(name) : name;
    }
    // A JSON string cannot carry arbitrary Git path bytes. Use a Git-style
    // quoted name to preserve the bytes of a non-UTF-8 filename.
    return '"' + bytes.toString('latin1').replace(/[^ -~]|["\\]/gu,
        character => '\\' + character.charCodeAt(0).toString(8).padStart(3, '0')) + '"';
}

function previewChangedPaths(preparation) {
    const { store, candidate, noWrite } = preparation;
    if (!store || !candidate) return { changedPathsUnavailable: true };
    const trees = previewTrees(preparation);
    if (noWrite) {
        if (!fs.lstatSync(store.directory, { throwIfNoEntry: false })) return { changedPathsUnavailable: true };
        const types = store.run(['cat-file', '--batch-check=%(objecttype)'], trees.join('\n') + '\n');
        if (types.toString('ascii') !== 'tree\ntree\n') return { changedPathsUnavailable: true };
    }
    const names = store.run(['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
        ...trees, '--']);
    const changedPaths = [];
    let offset = 0;
    while (offset < names.length && changedPaths.length < maxChangedPaths) {
        // With renames disabled each record is one status letter, NUL, path, NUL.
        const status = String.fromCharCode(names[offset]);
        const end = names.indexOf(0, offset + 2);
        if (!['A', 'M', 'D', 'T'].includes(status) || names[offset + 1] !== 0 || end <= offset + 2) {
            throw planningError('invalid_preview_diff');
        }
        changedPaths.push({ path: displayPath(names.subarray(offset + 2, end)), status });
        offset = end + 1;
    }
    return { changedPaths, changedPathsTruncated: offset < names.length };
}

export function previewAgentUpdate(preparation, { includeChangedPaths = true } = {}) {
    const { plan, repo, agent, candidate, checkout, noWrite, reference } = preparation;
    const { boundInputs, ...display } = plan;
    const referenceUnavailable = noWrite && checkout?.commit && !reference;
    return { ...display, repo, agent, projectedTree: candidate?.projectedTree, rollbackAvailable: Boolean(preparation.rollback),
        revision: candidate?.commit || checkout?.commit,
        images: boundInputs?.images, ...(noWrite ? { preparedId: null } : {}),
        ...(includeChangedPaths ? previewChangedPaths(preparation) : {}),
        ...(referenceUnavailable ? { referenceUnavailable: 'head_not_in_private_store' } : {}) };
}

export function persistPreview(preparation, options) {
    if (preparation.noWrite) throw planningError('preview_write_forbidden');
    const display = previewAgentUpdate(preparation);
    if (!preparation.store) return { ...display, preparedId: null };
    const { store, workspaceRoot } = preparation;
    const patch = store.run(['diff', '--binary', '--no-ext-diff', '--no-textconv', ...previewTrees(preparation), '--']);
    const preparedId = randomBytes(16).toString('hex');
    const payload = { ...display, preparedId };
    const json = JSON.stringify(payload, null, 2) + '\n';
    const stage = '.staged-' + preparedId;
    const created = withUpdateDirectory(workspaceRoot, ['prepared'], parent => {
        // Staging is exclusive and complete before the admission lock makes it visible.
        fs.mkdirSync(path.join(parent, stage), { mode: 0o700 });
        return true;
    }, { createLeaf: true });
    if (!created) throw planningError('update_state_missing');
    const ready = withUpdateDirectory(workspaceRoot, ['prepared', stage], directory => {
        for (const [file, bytes] of [['review.txt', json], ['changes.patch', patch], ['record.json', json]]) {
            writePrivateFileAtomically(fs, directory, path.join(directory, file), bytes, () => {}, retentionOptions);
        }
        fsyncDirectory(fs, directory);
        return true;
    });
    if (!ready) throw planningError('update_state_missing');
    publishPreparedPreview(workspaceRoot, preparedId, options);
    return payload;
}
