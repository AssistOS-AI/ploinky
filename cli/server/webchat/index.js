import { initMessageToolbar } from './messageToolbar.js';
import { initDom, buildLogoutConfirmationUrl } from './domSetup.js';
import { createSidePanel } from './sidePanel.js';
import { createMessages } from './messages.js';
import { createComposer } from './composer.js';
import { createNetwork } from './network.js';
import { createUploader } from './upload.js';
import { createComposerAutocomplete } from './composerAutocomplete.js';
import { createSlashCommandsProvider } from './autocompleteProviders/slashCommands.js';
import { createWorkspacePathsProvider } from './autocompleteProviders/workspacePaths.js';
import { createAutocompleteState } from './autocompleteState.js';
import { createComposerMentionHighlighter } from './composerMentionHighlights.js';
import { createSessionController } from './sessions.js';
import { createTaskController } from './tasks.js';
import { createInteractionPrompt } from './interactionPrompt.js';
import { createWorkspaceFileIndex } from './workspaceFileIndex.js';
import { createHeaderMenu, createResponsiveHeaderActions } from './headerMenu.js';
import { createSessionSettingsController } from './sessionSettings.js';

const PURGE_TRIGGER_RE = /\bpurge\b/i;
const EDITABLE_TAGS = ['INPUT', 'TEXTAREA', 'SELECT', 'OPTION'];

const dom = initDom();
const {
    TAB_ID,
    PAGE_INSTANCE_ID,
    dlog,
    markdown,
    basePath,
    authRouteKey,
    workspaceBase,
    workspaceRoot,
    toEndpoint,
    showBanner,
    hideBanner,
    elements
} = dom;

const {
    chatList,
    typingIndicator,
    chatContainer,
    chatArea,
    sidePanel,
    sidePanelContent,
    sidePanelClose,
    sidePanelTitle,
    sidePanelResizer,
    statusEl,
    statusDot,
    cmdInput,
    sendBtn,
    settingsBtn,
    headerActions,
    settingsPanel,
    settingsMobileActions,
    settingsActionSlot,
    logoutBtn,
    attachmentBtn,
    attachmentMenu,
    uploadFileBtn,
    uploadFolderBtn,
    cameraActionBtn,
    fileUploadInput,
    folderUploadInput,
    filePreviewContainer,
    attachmentContainer,
    cancelBtn,
    sessionsBtn,
    historyGate,
    sessionDialog,
    sessionDialogClose,
    sessionList,
    sessionListLoading,
    tasksBtn,
    tasksBadge,
    tasksDialog,
    tasksDialogClose,
    tasksList,
    taskDetail,
    taskToast,
    taskToastText,
    taskToastClose,
    interactionPrompt,
    interactionPromptTitle,
    interactionPromptMessage,
    interactionPromptDetail,
    interactionPromptInputRow,
    interactionPromptInput,
    interactionPromptSubmit,
    interactionPromptCancel,
    interactionPromptOptions
} = elements;

const workspaceFileIndex = createWorkspaceFileIndex();
const sessionSettingsController = createSessionSettingsController({ link: elements.sessionSettingsLink });

let network = null;

const sidePanelApi = createSidePanel({
    chatContainer,
    chatArea,
    sidePanel,
    sidePanelContent,
    sidePanelClose,
    sidePanelTitle,
    sidePanelResizer
}, {
    markdown,
    workspaceBase,
    workspaceRoot,
    webchatBasePath: basePath,
    workspaceFileIndex,
    sendQuickCommand: (command) => network?.sendQuickCommand(command) || false,
    sendInteractionResponse: (interactionId, optionId, response, cancelled) => cancelled
        ? network?.sendInteractionCancel(interactionId)
        : network?.sendInteractionResponse(interactionId, optionId, response),
});

let sessionController = null;
let modelCatalogSessionKey = '';
let taskController = null;
let interactionController = null;
let composerAutocomplete = null;
taskController = createTaskController({
    toEndpoint,
    sendQuickCommand: (command) => network?.sendQuickCommand(command) || false,
    elements: {
        tasksBtn,
        tasksBadge,
        tasksDialog,
        tasksDialogClose,
        tasksList,
        taskDetail,
        taskToast,
        taskToastText,
        taskToastClose,
    },
    showBanner,
});

const messages = createMessages({
    chatList,
    typingIndicator,
    historyGate
}, {
    markdown,
    workspaceBase,
    workspaceRoot,
    webchatBasePath: basePath,
    workspaceFileIndex,
    initialViewMoreLineLimit: 1000,
    sidePanel: sidePanelApi,
    taskController,
    onQuickCommand: null,
    onTypingStateChange: (typing) => {
        composer.setProcessingState(Boolean(typing));
    }
});

sidePanelApi.bindLinkDelegation(chatList);

dlog('Initializing network for agent:', dom.agentName);
network = createNetwork({
    TAB_ID,
    PAGE_INSTANCE_ID,
    toEndpoint,
    dlog,
    showBanner,
    hideBanner,
    statusEl,
    statusDot,
    agentName: dom.agentName
}, {
    addClientMsg: messages.addClientMsg,
    addClientAttachment: messages.addClientAttachment,
    addServerMsg: messages.addServerMsg,
    addProgressEvent: messages.addProgressEvent,
    showTypingIndicator: messages.showTypingIndicator,
    hideTypingIndicator: messages.hideTypingIndicator,
    markUserInputSent: messages.markUserInputSent,
    addRemoteUserMessage: (message, payload) => sessionController?.addRemoteUserMessage(message, payload),
    onSessionState: (payload) => {
        sessionController?.handleSessionState(payload);
        const selected = sessionController?.getCurrentSession()?.sessionId;
        sessionSettingsController.handleSessionState(payload, selected);
        if (selected && selected === payload.summary?.sessionId) {
            const key = `${selected}:${payload.session?.engine?.backend || ''}`;
            if (key !== modelCatalogSessionKey) {
                modelCatalogSessionKey = key;
                void composerAutocomplete?.refresh().catch((error) => dlog(error));
            }
        }
    },
    onTaskUpdate: (payload, { visibleCommand = '' } = {}) => {
        taskController?.handleUpdate(payload);
        sidePanelApi.postTaskUpdate(payload);
        messages.associateTask(payload);
        if (payload?.event === 'list' && /^\/tasks(?:\s|$)/.test(visibleCommand)) {
            taskController?.open({ refresh: false });
        }
    },
    onRuntimeState: (state) => {
        dom.setRuntimeModel(state?.model, state?.effort);
        dom.setRuntimeRobot(state?.robotName);
    },
    onWorkspaceFiles: (update) => {
        if (!workspaceFileIndex.applyUpdate(update)) return;
        messages.refreshWorkspaceFileLinks();
        sidePanelApi.refreshWorkspaceFileLinks();
    },
    onInteractionRequest: (interaction) => {
        if (interaction?.targetTaskId) {
            sidePanelApi.postTaskInteraction(interaction);
            return;
        }
        interactionController?.show(interaction);
    },
    onInteractionResolved: (resolution) => {
        sidePanelApi.postTaskInteractionResolved(resolution);
        interactionController?.resolve(resolution);
    },
    onInputReadinessChange: (ready) => composer.setReadyState(ready),
    onConnected: () => taskController?.refresh().catch(() => {})
});

sessionController = createSessionController({
    elements: {
        sessionsBtn,
        historyGate,
        chatList,
        sessionDialog,
        sessionDialogClose,
        sessionList,
        sessionListLoading
    },
    messages,
    network,
    showBanner,
    hideBanner
});

const composer = createComposer({
    cmdInput,
    sendBtn,
    cancelBtn
}, {
    purgeTriggerRe: PURGE_TRIGGER_RE,
    onAvailabilityChange: (available) => {
        attachmentBtn?.toggleAttribute?.('disabled', !available);
        if (!available) {
            attachmentMenu?.classList.remove('show');
            composerAutocomplete?.hide?.();
        }
    },
});

interactionController = createInteractionPrompt({
    root: interactionPrompt,
    title: interactionPromptTitle,
    message: interactionPromptMessage,
    detail: interactionPromptDetail,
    inputRow: interactionPromptInputRow,
    input: interactionPromptInput,
    submitButton: interactionPromptSubmit,
    cancelButton: interactionPromptCancel,
    options: interactionPromptOptions,
}, {
    onSubmit: (interactionId, optionId, response) => network.sendInteractionResponse(interactionId, optionId, response),
    onCancel: (interactionId) => network.sendInteractionCancel(interactionId),
    onActiveChange: (active) => {
        composer.setInteractionState(active);
        if (active) composerAutocomplete?.hide?.();
    },
});

const autocompleteState = createAutocompleteState();
const mentionHighlighter = createComposerMentionHighlighter({ cmdInput });

const slashProvider = createSlashCommandsProvider({
    agentName: dom.agentName,
    getCatalogArguments: () => {
        const sessionId = sessionController?.getCurrentSession()?.sessionId;
        return sessionId ? { sessionId } : {};
    },
    dlog
});
const workspacePathsProvider = createWorkspacePathsProvider({
    basePath,
    toEndpoint,
    state: autocompleteState,
    dlog
});

composerAutocomplete = createComposerAutocomplete({
    cmdInput
}, {
    providers: [slashProvider, workspacePathsProvider],
    onSelectionApplied: ({ suggestion, next }) => {
        mentionHighlighter.recordSelection(next?.value || '', next?.cursor ?? 0, {
            final: suggestion?.keepMenuOpen !== true
        });
    },
    dlog
});

if (cmdInput) {
    cmdInput.addEventListener('keydown', (event) => {
        if (composerAutocomplete.handleKeydown(event)) return;
    }, true);
    cmdInput.addEventListener('input', () => {
        autocompleteState.pruneByText(cmdInput.value || '');
        mentionHighlighter.pruneByText(cmdInput.value || '');
        composerAutocomplete.onInputChange();
    });
}

const uploader = createUploader({
    attachmentBtn,
    attachmentMenu,
    uploadFileBtn,
    uploadFolderBtn,
    cameraActionBtn,
    fileUploadInput,
    folderUploadInput,
    filePreviewContainer,
    attachmentContainer
}, { composer, toEndpoint });

function refocusComposerAfterIcon(btn) {
    if (!btn) {
        return;
    }
    btn.addEventListener('click', () => {
        setTimeout(() => composer.focus(), 0);
    });
}


refocusComposerAfterIcon(attachmentBtn);
initMessageToolbar(chatList, composer);
createHeaderMenu({ button: settingsBtn, panel: settingsPanel });
createResponsiveHeaderActions({
    actions: [sessionsBtn, logoutBtn],
    desktopContainer: headerActions,
    mobileContainer: settingsActionSlot,
    mobileSection: settingsMobileActions,
});

function handleLogout() {
    if (!logoutBtn) return;
    // The Router's confirmed POST owns logout. Opening its GET must not clear
    // the chat session or stop its connection before the user chooses Sign out.
    window.location.href = buildLogoutConfirmationUrl(window.location.href, toEndpoint('logout'), { authRouteKey });
}

if (logoutBtn) {
    logoutBtn.addEventListener('click', handleLogout);
}

composer.setSendHandler(async (cmdText, { isCurrentDraft }) => {
    const cmd = cmdText.trim();
    const fileSelections = uploader.getSelectedFiles();
    autocompleteState.pruneByText(cmdText || '');
    const references = autocompleteState.snapshot();

    if (!fileSelections.length && !cmd) return false;
    const accepted = fileSelections.length
        ? await network.sendAttachments(fileSelections, cmd, { references })
        : await network.sendCommand(cmd, { references });
    if (!accepted) return false;
    if (fileSelections.length) uploader.clearFiles(fileSelections);
    if (isCurrentDraft()) {
        autocompleteState.clear();
        mentionHighlighter.clear();
    }
    return true;
});

composer.setCancelHandler(() => {
    network.sendControl('\x1b');
});

messages.setQuickCommandHandler((command) => {
    if (!command || typeof command !== 'string' || !composer.canSubmit()) {
        return false;
    }
    // Route quick actions through the same path as user typing + Send.
    composer.setValue(command);
    return composer.submit();
});

const isEditableTarget = (target) => {
    if (!target) {
        return false;
    }
    if (target.isContentEditable) {
        return true;
    }
    const tag = target.tagName;
    if (!tag) {
        return false;
    }
    return EDITABLE_TAGS.includes(tag);
};

document.addEventListener('keydown', (event) => {
    if (!composer || !cmdInput) {
        return;
    }
    if (event.defaultPrevented) {
        return;
    }
    if (document.activeElement === cmdInput) {
        return;
    }
    const activeEl = document.activeElement;
    if (isEditableTarget(activeEl) && activeEl !== cmdInput) {
        return;
    }
    if (isEditableTarget(event.target) && event.target !== cmdInput) {
        return;
    }
    const handled = typeof composer.typeFromKeyEvent === 'function'
        ? composer.typeFromKeyEvent(event)
        : false;
    if (handled) {
        event.preventDefault();
    }
});

(() => {
    sessionController.bootstrap();
    composerAutocomplete.refresh();
    network.start();
})();
