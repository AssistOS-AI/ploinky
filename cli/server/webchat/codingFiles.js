import { createUploader } from './upload.js';
import { buildAttachmentUploadHeaders } from './network.js';
import { createWorkspacePathsProvider } from './autocompleteProviders/workspacePaths.js';
import { createAutocompleteState } from './autocompleteState.js';
import { createComposerMentionHighlighter } from './composerMentionHighlights.js';

export function createCodingFiles({ composer, input, sessionId, refreshProof }) {
    const el = id => document.getElementById(id);
    const endpoint = operation => `/webtty/coding-sessions/${encodeURIComponent(sessionId())}/${operation}`;
    const state = createAutocompleteState();
    const highlighter = createComposerMentionHighlighter({ cmdInput: input });
    const provider = createWorkspacePathsProvider({ state,
        toEndpoint: suffix => endpoint(suffix.replace(/^suggestions\/files/u, 'files')) });
    const button = el('attachmentBtn'), menu = el('attachmentMenu');
    button.closest('.wa-attachment-container').hidden = false;
    button.title = 'Add files'; button.setAttribute('aria-label', 'Add files');
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
    menu.setAttribute('role', 'menu');
    new MutationObserver(() => button.setAttribute('aria-expanded', String(menu.classList.contains('show'))))
        .observe(menu, { attributes: true, attributeFilter: ['class'] });
    for (const id of ['uploadFileBtn', 'uploadFolderBtn']) el(id).setAttribute('role', 'menuitem');
    menu.addEventListener('keydown', event => {
        if (event.key === 'Escape') { menu.classList.remove('show'); button.focus(); }
    });
    el('uploadFileBtn').querySelector('span').textContent = 'Upload files';
    el('uploadFolderBtn').querySelector('span').textContent = 'Upload folder';
    el('cameraActionBtn').hidden = true;
    const uploader = createUploader({ attachmentBtn: button, attachmentMenu: menu,
        uploadFileBtn: el('uploadFileBtn'), uploadFolderBtn: el('uploadFolderBtn'),
        fileUploadInput: el('fileUploadInput'), folderUploadInput: el('folderUploadInput'),
        filePreviewContainer: el('filePreviewContainer'), attachmentContainer: button.parentElement,
    }, { composer, fixedDestination: '' });
    const uploaded = new WeakMap();
    async function upload(selection, retry = true) {
        if (uploaded.has(selection.selectionId)) return uploaded.get(selection.selectionId);
        const response = await fetch(endpoint('uploads'), { method: 'POST', credentials: 'same-origin',
            headers: buildAttachmentUploadHeaders(selection), body: selection.file });
        const result = await response.json();
        if (response.status === 403 && result.error === 'browser_csrf_invalid' && retry) {
            await refreshProof(); return upload(selection, false);
        }
        if (!response.ok || !result.ok) throw new Error(result.error === 'target_exists'
            ? `A file named ${selection.relativePath} already exists. Rename your file or remove the attachment.`
            : `Could not upload ${selection.relativePath}: ${result.error || 'request failed'}`);
        if (typeof result.relativePath !== 'string' || !result.relativePath) throw new Error('Invalid upload response.');
        uploaded.set(selection.selectionId, result.relativePath);
        provider.refresh();
        return result.relativePath;
    }
    input.addEventListener('keydown', event => { if (event.key === 'Escape') menu.classList.remove('show'); });
    return {
        provider,
        hasFiles: uploader.hasFiles,
        onInputChange() {
            // The shared composer temporarily clears a submitting draft, then restores it on failure.
            if (!input.disabled) state.pruneByText(input.value);
            highlighter.pruneByText(input.value);
            for (const reference of state.snapshot()) {
                const token = `@${reference.path}`;
                if (input.value.includes(token)) highlighter.addToken(token);
            }
        },
        onSelectionApplied({ suggestion, next }) {
            highlighter.recordSelection(next?.value || '', next?.cursor ?? 0, { final: suggestion?.keepMenuOpen !== true });
        },
        setEnabled(available) {
            button.disabled = !available;
            if (!available) menu.classList.remove('show');
        },
        async prepare(text) {
            state.pruneByText(text);
            const references = state.snapshot().map(row => row.path);
            const selections = uploader.getSelectedFiles();
            selections.forEach(selection => selection.revokePreview?.());
            // Upload in order so a folder cannot flood the server with concurrent writes.
            for (const selection of selections) references.push(await upload(selection));
            const paths = [...new Set(references)];
            return { text: paths.length ? `${text.trim()}\n\nReferenced files, relative to the current working directory:\n${paths.map(value => `- ${JSON.stringify(value)}`).join('\n')}`.trim() : text,
                accept() { uploader.clearFiles(selections); state.clear(); highlighter.clear(); } };
        },
    };
}
