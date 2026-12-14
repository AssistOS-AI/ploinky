import { createComposer } from './composer.js';
import { showCodingConflict, showTerminalConflict } from './codingSessionConflict.js';
import { createMessages } from './messages.js';
import { createSidePanel } from './sidePanel.js';
import { createHeaderMenu, createResponsiveHeaderActions } from './headerMenu.js';
import { initMessageToolbar } from './messageToolbar.js';
import { createComposerAutocomplete } from './composerAutocomplete.js';
import { createCodingModelsProvider } from './autocompleteProviders/codingModels.js';
import { createCodingModelPicker } from './codingModelPicker.js';
import { createCodingModelStatus } from './codingModelStatus.js';
import { createCodingUsage, renderHeaderUsage } from './codingUsage.js';
import { createCodingFiles } from './codingFiles.js';
import { codingSessionTitle } from './codingSessionTitle.js';
import { codingChatLink, codingChatOpenRequest, codingChatUrl, codingChatLinkFromUrl } from './codingChatLink.js';

const el = id => document.getElementById(id);
const params = new URLSearchParams(location.hash.slice(1));
let attach = params.get('attach');
let sessionId = params.get('session') || '';
const query = new URLSearchParams(location.search);
const dir = query.get('dir') ?? params.get('dir') ?? '';
let savedLink = codingChatLinkFromUrl(new URL(location.href));
// Single-use credentials never survive navigation, reload or copied URLs.
if (attach) history.replaceState(null, '', `${location.pathname}${location.search}`);
let stopped = false;
let terminalEnded = false;
let capabilities = null;
let polling = false;
let pollTimer;
let busy = false;
let agentBusy = false;
const pendingMessages = [];
let canControl = false;
let modelChanging = false;
let loginOpening = false;
const shown = new Map();
let defaultNotice = '';

const notice = document.createElement('p');
notice.className = 'coding-chat-notice coding-chat-notice-warning';
notice.setAttribute('role', 'status');
notice.textContent = defaultNotice;
el('chatArea').prepend(notice);
el('titleBar').textContent = 'Coding session';
document.body.dataset.chatMode = 'coding';
const header = document.querySelector('.wa-header');
const robotLabel = document.createElement('span');
robotLabel.id = 'codingRobot'; robotLabel.className = 'coding-header-label'; robotLabel.hidden = true;
const agentLabel = document.createElement('span');
agentLabel.id = 'codingAgent'; agentLabel.className = 'coding-header-label'; agentLabel.hidden = true;
const runtimeDetails = document.createElement('div');
runtimeDetails.className = 'coding-header-runtime';
runtimeDetails.append(el('runtimeModel'));
document.querySelector('.wa-header-info').replaceChildren(robotLabel, agentLabel, el('titleBar'), document.querySelector('.wa-header-location'));
header.insertBefore(runtimeDetails, document.querySelector('.wa-header-presence'));
runtimeDetails.append(document.querySelector('.wa-header-presence'));
new ResizeObserver(() => document.body.style.setProperty('--wa-header-height', `${header.getBoundingClientRect().height}px`)).observe(header);
el('headerWorkdir').textContent = dir || 'Workspace root';
el('headerWorkdir').title = `Working folder: ${dir || 'Workspace root'}`;
el('headerWorkdir').setAttribute('aria-label', el('headerWorkdir').title);
el('headerWorkdir').href = `/#file-exp/${dir.split('/').map(encodeURIComponent).join('/')}`;
el('logoutBtn').hidden = true;
el('cmd').placeholder = 'Message the coding agent';
el('cmd').setAttribute('aria-label', 'Message the coding agent');
const terminalButton = el('sessionsBtn');
terminalButton.textContent = 'Open terminal';
terminalButton.title = 'Open the same session in its native terminal';
terminalButton.disabled = true;

const themeSelect = el('themeSelect');
try { themeSelect.value = localStorage.getItem('webchat_theme') || 'explorer'; } catch { /* Optional preference. */ }
function theme() {
    document.body.dataset.theme = ['light', 'dark', 'obsidian'].includes(themeSelect.value) ? themeSelect.value : 'explorer';
    try { localStorage.setItem('webchat_theme', document.body.dataset.theme); } catch { /* Optional preference. */ }
}
theme();
themeSelect.addEventListener('change', theme);
createHeaderMenu({ button: el('settingsBtn'), panel: el('settingsPanel') });
createResponsiveHeaderActions({
    actions: [terminalButton], desktopContainer: el('headerActions'),
    mobileContainer: el('settingsActionSlot'), mobileSection: el('settingsMobileActions'),
});
let codingFiles;
const composer = createComposer({ cmdInput: el('cmd'), sendBtn: el('send'), cancelBtn: el('cancelBtn') },
    { purgeTriggerRe: /$a/u, onAvailabilityChange: available => codingFiles?.setEnabled(available) });
const sidePanel = createSidePanel({
    chatContainer: el('chatContainer'), chatArea: el('chatArea'), sidePanel: el('sidePanel'),
    sidePanelContent: el('sidePanelContent'), sidePanelClose: el('sidePanelClose'),
    sidePanelTitle: document.querySelector('.wa-side-panel-title'), sidePanelResizer: el('sidePanelResizer'),
}, { markdown: window.webchatMarkdown });
const messages = createMessages({ chatList: el('chatList'), typingIndicator: el('typingIndicator'), historyGate: el('historyGate') },
    { markdown: window.webchatMarkdown, sidePanel, initialViewMoreLineLimit: 100000 });
initMessageToolbar(el('chatList'), composer);

function status(text, error = false) {
    el('statusText').textContent = text;
    el('headerAvatar').className = `wa-header-avatar ${error ? 'offline' : 'online'}`;
}
function updateActivity() {
    if (terminalEnded || stopped) return;
    busy = agentBusy || pendingMessages.length > 0;
    composer.setProcessingState(busy && canControl);
    modelPicker.setEnabled(canControl && !busy && !loginOpening);
    if (busy) messages.showTypingIndicator(); else messages.hideTypingIndicator();
}
async function request(url, body, retryProof = true, timeout = 20000) {
    const response = await fetch(url, { method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(timeout),
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const result = await response.json();
    if (response.status === 403 && result.error === 'browser_csrf_invalid' && retryProof) {
        await request('/webtty/live-sessions', null, false);
        return request(url, body, false, timeout);
    }
    if (!response.ok || result.ok === false) {
        const error = new Error(result.message || (response.status === 401 ? 'Sign in again, then reopen this coding session.'
            : response.status === 403 ? 'You no longer have permission to use this session.'
                : body?.action === 'chat-login' ? 'Could not open the sign-in terminal. Try Sign in required again.'
                    : ['chat-models', 'chat-model-state', 'chat-model-set'].includes(body?.action) ? 'Model controls are temporarily unavailable. Try again shortly.'
                    : 'The session is unavailable. Reopen it from Coding sessions.'));
        error.status = response.status;
        error.code = result.error; error.conflict = result.conflict;
        throw error;
    }
    return result;
}
const api = (action, values = {}) => request('/webtty/coding-sessions', { action, dir, id: sessionId, ...values });
const usageLabel = document.createElement('span');
usageLabel.id = 'codingUsageSummary';
usageLabel.className = 'coding-usage-summary';
usageLabel.hidden = true;
el('runtimeModel').after(usageLabel);
const mobileDetails = document.createElement('div');
mobileDetails.className = 'coding-header-mobile-details';
const mobileUsage = document.createElement('div');
mobileUsage.className = 'coding-header-mobile-usage';
header.append(mobileDetails, mobileUsage);
const headerLocation = document.querySelector('.wa-header-location');
const headerPresence = document.querySelector('.wa-header-presence');
const mobileHeader = matchMedia('(max-width: 640px)');
function arrangeHeader() {
    if (mobileHeader.matches) {
        mobileDetails.append(headerLocation, el('runtimeModel'));
        mobileUsage.append(usageLabel, headerPresence);
    } else {
        document.querySelector('.wa-header-info').append(headerLocation);
        runtimeDetails.append(el('runtimeModel'), usageLabel, headerPresence);
    }
}
mobileHeader.addEventListener('change', arrangeHeader);
arrangeHeader();
const usage = createCodingUsage({ api, onState: result => {
    renderHeaderUsage(usageLabel, result);
    if (/^\/status\s*$/u.test(el('cmd').value)) autocomplete.renderSuggestions();
} });
let usageModel;
const modelStatus = createCodingModelStatus({ api, onState: state => {
    if (usageModel !== state.current) { usageModel = state.current; usage.invalidate(); }
    el('runtimeModel').textContent = state.current ? `${state.current}${state.effort ? ` · ${state.effort}` : ''}` : '';
    el('runtimeModel').title = el('runtimeModel').textContent;
    el('runtimeModel').hidden = !state.current;
    modelPicker.setState(state);
} });
const modelProvider = createCodingModelsProvider({ api });
codingFiles = createCodingFiles({ composer, input: el('cmd'), sessionId: () => sessionId,
    refreshProof: () => request('/webtty/live-sessions', null, false) });
const autocomplete = createComposerAutocomplete({ cmdInput: el('cmd') }, {
    providers: [modelProvider, usage.provider, codingFiles.provider], positionStrategy: 'viewport',
    onSelectionApplied: codingFiles.onSelectionApplied,
});
const modelPicker = createCodingModelPicker({
    composer: document.querySelector('.wa-composer-main'), input: el('cmd'), provider: modelProvider,
    onSelect: changeModel, onLogin: openLogin, onOpen: () => {
        autocomplete.hide();
        void modelStatus.refresh(true);
    },
});
el('cmd').addEventListener('keydown', event => autocomplete.handleKeydown(event), true);
el('cmd').addEventListener('input', () => {
    codingFiles.onInputChange();
    autocomplete.onInputChange();
});

async function poll() {
    if (stopped || terminalEnded || polling) return;
    polling = true;
    clearTimeout(pollTimer);
    try {
        const state = await api('chat-state');
        if (state.termination) {
            showTermination(state.termination);
            return;
        }
        const link = codingChatLink(state.link);
        if (link) {
            savedLink = link;
            history.replaceState(null, '', codingChatUrl(link));
        }
        capabilities = state.capabilities;
        const nextNotice = state.historyStatus === 'unavailable' ? 'Saved history could not be loaded. Open terminal to view it.'
            : state.truncated ? 'Showing the most recent messages from this conversation.' : '';
        if (notice.textContent === defaultNotice) notice.textContent = nextNotice;
        defaultNotice = nextNotice;
        if (state.truncated) {
            const retained = new Set(state.messages.map(message => message.id));
            el('chatList').querySelectorAll('[data-message-id]').forEach(node => {
                if (!retained.has(node.dataset.messageId)) { shown.delete(node.dataset.messageId); node.remove(); }
            });
        }
        robotLabel.textContent = state.robotName || state.robot || savedLink?.robot || '';
        robotLabel.title = robotLabel.textContent; robotLabel.hidden = !robotLabel.textContent;
        agentLabel.textContent = state.codingAgent || '';
        agentLabel.title = agentLabel.textContent; agentLabel.hidden = !agentLabel.textContent;
        el('titleBar').textContent = codingSessionTitle(state);
        el('titleBar').title = el('titleBar').textContent;
        for (const message of state.messages) {
            // Native intermediate messages can contain no displayable text.
            if (message.role === 'assistant' && !message.text.trim()) {
                if (shown.has(message.id)) {
                    [...el('chatList').children].find(node => node.dataset.messageId === message.id)?.remove();
                    shown.delete(message.id);
                }
                continue;
            }
            messages.setMessageTimestamp(message.id, message.timestamp);
            if (shown.get(message.id) === message.text) continue;
            if (shown.has(message.id) && message.role === 'assistant') {
                messages.replaceServerMsg(message.id, message.text);
                shown.set(message.id, message.text);
                continue;
            }
            if (message.role === 'user') {
                const index = pendingMessages.findIndex(pending => pending.text.trim() === message.text.trim());
                if (index >= 0) {
                    const [pending] = pendingMessages.splice(index, 1);
                    pending.observed = true;
                    pending.delivery.remove();
                }
            }
            shown.set(message.id, message.text);
            const options = { messageId: message.id, forceNew: true, timestamp: message.timestamp ?? null };
            if (message.role === 'user') messages.addClientMsg(message.text, options);
            else messages.addServerMsg(message.text, options);
        }
        agentBusy = state.busy;
        canControl = state.canControl !== false;
        composer.setReadyState(canControl && !modelChanging);
        updateActivity();
        if (!modelChanging && !document.hidden) void modelStatus.refresh();
        if (!document.hidden) void usage.refresh();
        if (state.canControl === false) notice.textContent = 'Read-only session. Only its owner can send messages.';
        status(state.awaitingObservation ? 'Waiting for agent' : busy ? 'Working' : 'Connected');
        terminalButton.disabled = false;
        el('connBanner').classList.remove('show');
    } catch (error) {
        canControl = false;
        modelPicker.setEnabled(false);
        composer.setReadyState(false);
        status('Disconnected', true);
        el('bannerText').textContent = error.message;
        el('connBanner').classList.add('show', 'error');
        if ([400, 401, 403, 404, 409].includes(error.status)) stopped = true;
        handleConflict(error);
    } finally {
        polling = false;
        if (!stopped) pollTimer = setTimeout(poll, document.hidden ? 5000 : busy ? 500 : 1500);
    }
}

function showTermination({ reason, closure }) {
    busy = false;
    canControl = false;
    modelPicker.setEnabled(false);
    modelStatus.invalidate();
    usage.invalidate();
    composer.setProcessingState(false);
    composer.setReadyState(false);
    messages.hideTypingIndicator();
    autocomplete.hide();
    terminalButton.disabled = true;
    el('connBanner').classList.remove('show', 'error');
    if (closure === 'pending') {
        status('Closing');
        notice.textContent = '';
        return;
    }
    terminalEnded = true;
    stopped = true;
    if (closure !== 'proven') {
        status('Cleanup incomplete', true);
        notice.textContent = 'The session could not be fully closed. Check Coding sessions for its cleanup status.';
        return;
    }
    const timerMessages = {
        timer_no_work: 'The session was closed automatically by the timer after the agent confirmed that the task was complete.',
        timer_delivery_error: 'The session was closed by the timer because its completion check could not be sent.',
        timer_response_timeout: 'The session was closed by the timer because the agent did not answer its completion check within 10 minutes.',
        timer_agent_error: 'The session was closed by the timer because an error occurred while checking whether the task was complete.',
    };
    status(reason === 'timer_no_work' ? 'Completed' : 'Closed', Object.hasOwn(timerMessages, reason) && reason !== 'timer_no_work');
    notice.textContent = timerMessages[reason] || 'The session was closed.';
}

function commandHelp(text) {
    const name = text.trim().split(/\s/u)[0].slice(1);
    const command = capabilities?.commands?.find(entry => entry.name === name || entry.nativeCommand === `/${name}`);
    const textHelp = name === 'model' || command?.name === 'model' ? 'Use /model to browse models, or /model <id> [effort|default] to select one.'
        : name === 'help' ? 'Use /model to choose a model and /status to view usage limits. Open terminal for approvals and provider login.'
        : command ? `${command.name === 'login' ? 'Provider login' : 'Model selection'} uses the native interface.${command.nativeCommand ? ` Open the terminal and run ${command.nativeCommand}.` : capabilities?.terminalMode === 'simplified' ? ' Run the original agent CLI to configure it, then reopen the session.' : ' Open the terminal to configure it.'}`
            : 'Native slash commands run in the terminal. Use Open terminal; /model lists available models and /login shows setup guidance.';
    if (name === 'help') messages.addServerMsg(textHelp);
    else notice.textContent = textHelp;
}
async function changeModel(model, effort) {
    if (!canControl || busy || modelChanging) return false;
    modelChanging = true;
    composer.setReadyState(false);
    // Discard catalog reads started before this mutation, including their current-model value.
    modelProvider.refresh();
    modelStatus.invalidate();
    try {
        const result = await api('chat-model-set', { model, ...(effort !== undefined ? { effort } : {}) });
        modelStatus.setModel(result.model, result.effort);
        notice.textContent = defaultNotice;
        modelProvider.refresh(); autocomplete.hide();
        return true;
    } catch (error) { notice.textContent = error.message; return false; }
    finally {
        modelChanging = false;
        composer.setReadyState(canControl);
    }
}
composer.setSendHandler(async text => {
    if (!text.trim() && !codingFiles.hasFiles()) return false;
    if (text.trimStart().startsWith('/') && codingFiles.hasFiles()) {
        notice.textContent = 'Send the attachments with a message, or remove them before using a command.'; return false;
    }
    if (/^\/status\s*$/u.test(text)) { autocomplete.onInputChange(); return false; }
    const modelCommand = /^\/model(?:\s+(\S+)(?:\s+([A-Za-z0-9_-]+))?)?\s*$/u.exec(text.trim());
    if (modelCommand) {
        if (!modelCommand[1]) { autocomplete.onInputChange(); return false; }
        const [, model, effort] = modelCommand;
        if (!effort) {
            await modelProvider.requestSuggestions(`/model ${model} `);
            if (modelProvider.findModel(model)?.efforts?.length) {
                composer.setValue(`/model ${model} `); autocomplete.onInputChange(); return false;
            }
        }
        return changeModel(model, effort === 'default' ? null : effort);
    }
    if (text.trimStart().startsWith('/')) { commandHelp(text); return true; }
    if (new TextEncoder().encode(text).length > 12000) { notice.textContent = 'The message is too long (maximum 12 KB).'; return false; }
    let prepared;
    try { prepared = await codingFiles.prepare(text); }
    catch (error) { notice.textContent = error.message; return false; }
    if (new TextEncoder().encode(prepared.text).length > 12000) {
        notice.textContent = 'The message and file references are too long (maximum 12 KB).'; return false;
    }
    const pending = { text: prepared.text, observed: false,
        delivery: messages.addClientMsg(prepared.text, { pending: true }) };
    pendingMessages.push(pending);
    notice.textContent = defaultNotice;
    updateActivity();
    status('Working');
    try {
        await api('chat-send', { text: prepared.text });
        prepared.accept();
        pending.delivery.markSent();
        void poll();
        return true;
    } catch (error) {
        if (pending.observed) { prepared.accept(); return true; }
        const index = pendingMessages.indexOf(pending);
        if (index >= 0) pendingMessages.splice(index, 1);
        pending.delivery.remove();
        updateActivity();
        if (!terminalEnded && !stopped) status(busy ? 'Working' : 'Connected');
        notice.textContent = `${error.message} Check the terminal before sending again; delivery may have occurred.`;
        return false;
    }
});
composer.setCancelHandler(async () => {
    const cancelling = [...pendingMessages];
    try {
        const result = await api('chat-interrupt');
        await poll();
        if (result.stoppedConfirmed) {
            for (const pending of cancelling) {
                const index = pendingMessages.indexOf(pending);
                if (index >= 0) { pendingMessages.splice(index, 1); pending.delivery.remove(); }
            }
            updateActivity();
        }
        notice.textContent = defaultNotice;
        if (!result.stoppedConfirmed) status('Stopping');
    }
    catch (error) { notice.textContent = error.message; }
});
async function openLogin() {
    if (!canControl || loginOpening || terminalEnded) return;
    const popup = window.open('about:blank', '_blank');
    if (!popup) { notice.textContent = 'Allow popups to open the login terminal.'; return; }
    popup.opener = null;
    popup.document.title = 'Signing in';
    popup.document.body.textContent = 'Opening the coding agent for sign-in…';
    loginOpening = true;
    modelPicker.setEnabled(false);
    try {
        const result = await request('/webtty/coding-sessions', { action: 'chat-login', dir, id: sessionId }, true, 150000);
        if (popup.closed) {
            if (/^[A-Za-z0-9_-]{32}$/u.test(result.terminalId || '')) {
                await fetch(`/webtty/live-sessions/${result.terminalId}`, { method: 'DELETE', credentials: 'same-origin' });
            }
            return;
        }
        if (!/^[A-Za-z0-9_-]{32}$/u.test(result.attach || '')) throw new Error('Invalid login terminal handoff.');
        popup.location.replace(`/webtty/#attach=${encodeURIComponent(result.attach)}`);
        notice.textContent = defaultNotice;
    } catch (error) { popup.close(); notice.textContent = error.message; }
    finally { loginOpening = false; modelPicker.setEnabled(canControl && !busy && !terminalEnded); }
}
terminalButton.addEventListener('click', async () => {
    const popup = window.open('about:blank', '_blank');
    if (!popup) { notice.textContent = 'Allow popups to open the terminal.'; return; }
    popup.opener = null;
    try {
        const handoff = await request(`/webtty/live-sessions/${encodeURIComponent(sessionId)}/attach-tokens`, {});
        if (!/^[A-Za-z0-9_-]{32}$/u.test(handoff.attach || '')) throw new Error('Invalid terminal handoff.');
        popup.location.replace(`/webtty/#attach=${encodeURIComponent(handoff.attach)}`);
    } catch (error) {
        popup.close(); notice.textContent = error.message;
        showTerminalConflict({ error, notice, request, link: savedLink, navigate: url => location.assign(url) });
    }
});
window.addEventListener('pagehide', () => { stopped = true; modelStatus.invalidate(); usage.invalidate(); clearTimeout(pollTimer); });
window.addEventListener('pageshow', event => { if (event.persisted && !terminalEnded) { stopped = false; void poll(); } });
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { if (!terminalEnded && sessionId && !modelChanging) void modelStatus.refresh(true); void poll(); }
});
window.addEventListener('focus', () => { if (!terminalEnded && canControl && !modelChanging) void modelStatus.refresh(true); });

async function start() {
    status('Connecting');
    let token = attach;
    attach = null;
    if (!token && savedLink) {
        const deadline = Date.now() + 120000;
        while (!stopped) {
            const readiness = await request('/webtty/coding-sessions/readiness');
            if (readiness.ready === true) break;
            if (Date.now() >= deadline) throw new Error('Coding-session services are still preparing. Refresh this page to try again.');
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (stopped) return;
        // A resume may prepare the agent after a cold start. Never retry a launch
        // after an ambiguous response; refreshing reuses any running conversation.
        const result = await request('/webtty/coding-sessions', codingChatOpenRequest(savedLink), true, 150000);
        token = result.attach;
    } else if (!token && (params.has('conversation') || params.has('pair') || query.has('sessionId'))) {
        throw new Error('This coding-session link is incomplete or invalid.');
    }
    if (token) {
        if (!/^[A-Za-z0-9_-]{32}$/u.test(token)) throw new Error('Invalid session handoff.');
        const result = await request('/webtty/attachments', { attach: token, cols: 120, rows: 36 });
        sessionId = result.session.id;
        // This view does not consume the terminal stream. Release it without stopping the process.
        if (result.session.role === 'owner') {
            await request(`/webtty/sessions/${sessionId}/close-intents`, { view: result.view.id, policy: 'keep' });
        }
    }
    if (!/^[A-Za-z0-9_-]{32}$/u.test(sessionId)) throw new Error('Open a session from Coding sessions → Open in WebChat.');
    history.replaceState(null, '', savedLink ? codingChatUrl(savedLink)
        : `${location.pathname}${location.search}#${new URLSearchParams({ session: sessionId, dir })}`);
    notice.textContent = defaultNotice;
    await poll();
}
async function openSession() {
    try { stopped = false; await start(); }
    catch (error) {
        status(error.code === 'CODING_SESSIONS_INTERFACE_CONFLICT' ? 'Open in Terminal' : 'Unavailable', true);
        notice.textContent = error.message;
        handleConflict(error);
    }
}
function handleConflict(error) {
    if (error.code !== 'CODING_SESSIONS_INTERFACE_CONFLICT') return;
    savedLink ||= codingChatLink(error.conflict?.link);
    if (!savedLink) return;
    history.replaceState(null, '', codingChatUrl(savedLink));
    showCodingConflict({ error, notice, request, dir, reopen: openSession });
}
void openSession();
