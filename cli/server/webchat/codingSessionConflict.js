import { codingChatLink, codingChatOpenRequest } from './codingChatLink.js';

export function showCodingConflict({ error, notice, request, dir, reopen, destination = 'webchat' }) {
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
                await request('/webtty/coding-sessions', { action: 'kill', dir, id }, true, 150000);
                await reopen();
            } catch (failure) { notice.textContent = failure.message; }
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

export function showTerminalConflict({ error, notice, request, link, navigate }) {
    const saved = codingChatLink(link) || codingChatLink(error.conflict?.link);
    if (!saved) return false;
    return showCodingConflict({ error, notice, request, dir: saved.dir, destination: 'terminal',
        reopen: async () => {
            const handoff = await request('/webtty/coding-sessions', {
                ...codingChatOpenRequest(saved), surface: 'terminal',
            }, true, 150000);
            if (!/^[A-Za-z0-9_-]{32}$/u.test(handoff.attach || '')) throw new Error('Invalid terminal handoff.');
            navigate(`/webtty/#attach=${encodeURIComponent(handoff.attach)}`);
        },
    });
}
