import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { assertPrivateDirectoryIfPresent, ensurePrivateDirectory, fsyncDirectory,
    writePrivateFileAtomically } from '../../../ploinky-box/privateStateFiles.mjs';
import { planningError } from './planningSnapshots.mjs';

export function previewAgentUpdate(preparation) {
    const { plan, repo, agent, candidate, checkout, noWrite, reference } = preparation;
    const { boundInputs, ...display } = plan;
    const referenceUnavailable = noWrite && checkout?.commit && !reference;
    return { ...display, repo, agent, projectedTree: candidate?.projectedTree, rollbackAvailable: Boolean(preparation.rollback),
        revision: candidate?.commit || checkout?.commit,
        images: boundInputs?.images, ...(noWrite ? { preparedId: null } : {}),
        ...(referenceUnavailable ? { referenceUnavailable: 'head_not_in_private_store' } : {}) };
}

export function persistPreview(preparation) {
    const display = previewAgentUpdate(preparation);
    if (preparation.noWrite) throw planningError('preview_write_forbidden');
    if (!preparation.store) return { ...display, preparedId: null };
    const { candidate, reference, live, store, workspaceRoot } = preparation;
    const patch = store.run(['diff', '--binary', '--no-ext-diff', '--no-textconv',
        (reference || live).projectedTree, candidate.projectedTree, '--']);
    const preparedId = randomBytes(16).toString('hex');
    const base = path.join(workspaceRoot, '.ploinky');
    const chain = [base, path.join(base, 'data'), path.join(base, 'data/agent-updates'),
        path.join(base, 'data/agent-updates/prepared')];
    const opts = { subject: 'agent update preview', stateError: message => new Error(message) };
    for (const directory of chain.slice(0, 3)) {
        if (!assertPrivateDirectoryIfPresent(fs, directory, opts)) throw planningError('update_state_missing');
    }
    const parent = chain.at(-1);
    ensurePrivateDirectory(fs, parent, opts);
    const directory = path.join(parent, preparedId);
    fs.mkdirSync(directory, { mode: 0o700 });
    fsyncDirectory(fs, parent);
    const check = () => {
        for (const item of [...chain, directory]) {
            if (!assertPrivateDirectoryIfPresent(fs, item, opts)) throw planningError('update_state_missing');
        }
    };
    const payload = { ...display, preparedId };
    const json = JSON.stringify(payload, null, 2) + '\n';
    // The preview ID names only this report, and carries no input binding.
    for (const [file, bytes] of [['record.json', json], ['review.txt', json], ['changes.patch', patch]]) {
        writePrivateFileAtomically(fs, directory, path.join(directory, file), bytes, check, opts);
    }
    fsyncDirectory(fs, directory);
    return payload;
}
