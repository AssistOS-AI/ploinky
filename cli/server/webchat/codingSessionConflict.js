import { codingChatLink, codingChatOpenRequest } from './codingChatLink.js';

export function showCodingConflict({ error, notice, request, dir, reopen, destination = 'webchat',
    beforeStop = () => {}, onFailure = () => {} }) {
    if (!['webchat', 'terminal'].includes(destination)) return false;
    const source = destination === 'terminal' ? 'webchat' : 'terminal';
    if (error.code !== 'CODING_SESSIONS_INTERFACE_CONFLICT'
        || error.conflict?.surface !== source || !/^[A-Za-z0-9_-]{32}$/u.test(error.conflict?.terminalId || '')) return false;
    const sourceTitle = source === 'terminal' ? 'Terminal' : 'WebChat';
    const destinationTitle = destination === 'terminal' ? 'Terminal' : 'WebChat';
    const id = error.conflict.terminalId;
    notice.textContent = `This conversation is already open in ${sourceTitle}. `;
    const kill = document.createElement('button');
    kill.type = 'button'; kill.className = 'coding-session-kill-link';
    kill.textContent = destination === 'terminal' ? 'Kill current session and open in Terminal' : 'Kill it';
    notice.append(kill);
    if (destination === 'terminal') {
        kill.addEventListener('click', async () => {
            if (kill.disabled) return;
            kill.disabled = true;
            try {
                beforeStop();
                await request('/webtty/coding-sessions', { action: 'kill', dir, id }, true, 150000);
                await reopen();
            } catch (failure) { onFailure(); notice.textContent = failure.message; }
        });
        return true;
    }
    kill.addEventListener('click', () => {
        const dialog = document.createElement('dialog');
        dialog.className = 'coding-session-confirm';
        const title = document.createElement('h2'); title.textContent = `Stop the ${sourceTitle} session?`;
        const text = document.createElement('p');
        text.textContent = `This interrupts any work in progress. The saved conversation will reopen in ${destinationTitle}.`;
        const actions = document.createElement('div');
        const cancel = document.createElement('button'); cancel.textContent = 'Cancel'; cancel.type = 'button';
        const confirm = document.createElement('button');
        confirm.textContent = destination === 'terminal' ? 'Kill and open in Terminal' : 'Kill and open here'; confirm.type = 'button';
        actions.append(cancel, confirm); dialog.append(title, text, actions); document.body.append(dialog);
        cancel.addEventListener('click', () => dialog.close());
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        confirm.addEventListener('click', async () => {
            confirm.disabled = true; cancel.disabled = true; kill.disabled = true;
            dialog.addEventListener('cancel', event => event.preventDefault(), { once: true });
            try {
                await request('/webtty/coding-sessions', { action: 'kill', dir, id }, true, 150000);
                dialog.close();
                await reopen();
            } catch (failure) {
                dialog.close(); notice.textContent = failure.message;
            }
        }, { once: true });
        dialog.showModal(); cancel.focus();
    });
    return true;
}

export function showTerminalConflict({ error, notice, request, link, openWindow, onOpened = () => {} }) {
    const saved = codingChatLink(link) || codingChatLink(error.conflict?.link);
    if (!saved) return false;
    let popup;
    return showCodingConflict({ error, notice, request, dir: saved.dir, destination: 'terminal',
        beforeStop: () => { popup = openWindow(); },
        onFailure: () => popup?.close(),
        reopen: async () => {
            if (popup.closed) throw new Error('The terminal tab was closed. Open the conversation from Coding sessions.');
            const handoff = await request('/webtty/coding-sessions', {
                ...codingChatOpenRequest(saved), surface: 'terminal',
            }, true, 150000);
            if (!/^[A-Za-z0-9_-]{32}$/u.test(handoff.attach || '')) throw new Error('Invalid terminal handoff.');
            popup.location.replace(`/webtty/#attach=${encodeURIComponent(handoff.attach)}`);
            onOpened();
        },
    });
}

export function createCodingTerminal({ button, request, sessionId, link, capabilities,
    documentRef = document, windowRef = window }) {
    const container = documentRef.createElement('div');
    container.className = 'coding-terminal-action';
    button.before(container);
    container.append(button);
    // Keep the mobile menu and its anchor visible while the conflict is displayed.
    button.removeAttribute('data-menu-action');
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', 'codingTerminalNotice');
    const panel = documentRef.createElement('div');
    panel.id = 'codingTerminalNotice';
    panel.className = 'coding-terminal-notice';
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Open terminal');
    const notice = documentRef.createElement('p');
    notice.setAttribute('role', 'status');
    panel.append(notice);
    container.append(panel);
    let opening = false;
    function close(restoreFocus = false) {
        panel.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        if (restoreFocus) button.focus();
    }
    function show() {
        panel.hidden = false;
        button.setAttribute('aria-expanded', 'true');
    }
    function openWindow() {
        const popup = windowRef.open('about:blank', '_blank');
        if (!popup) throw new Error('Allow popups to open the terminal.');
        popup.opener = null;
        popup.document.title = 'Opening terminal';
        popup.document.body.textContent = 'Opening the coding agent in Terminal…';
        return popup;
    }
    async function open(event) {
        event.preventDefault();
        if (opening) return;
        if (!panel.hidden) { close(); return; }
        opening = true;
        let popup;
        try {
            // An exclusive WebChat session cannot be attached in Terminal. Ask the server for
            // the conflict without first opening and closing an empty tab.
            if (capabilities()?.simultaneousViews !== false) popup = openWindow();
            const handoff = await request(`/webtty/live-sessions/${encodeURIComponent(sessionId())}/attach-tokens`, {});
            if (!/^[A-Za-z0-9_-]{32}$/u.test(handoff.attach || '')) throw new Error('Invalid terminal handoff.');
            popup ||= openWindow();
            if (!popup.closed) popup.location.replace(`/webtty/#attach=${encodeURIComponent(handoff.attach)}`);
        } catch (error) {
            popup?.close();
            notice.textContent = error.message;
            showTerminalConflict({ error, notice, request, link: link(), openWindow, onOpened: () => close() });
            show();
        } finally { opening = false; }
    }
    button.addEventListener('click', open);
    documentRef.addEventListener('pointerdown', event => {
        if (!container.contains(event.target)) close();
    });
    documentRef.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !panel.hidden) close(true);
    });
    return { container, close };
}
