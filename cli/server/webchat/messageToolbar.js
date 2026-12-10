export function relativeMessageTime(timestamp, now = Date.now()) {
    const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
    if (seconds < 60) return 'just now';
    for (const [unit, length] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
        const count = Math.floor(seconds / length);
        if (count) return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
    }
}

export function initMessageToolbar(chatList, composer) {
    if (!chatList || !composer) {
        return;
    }

    const getBubbleText = (bubble) => {
        if (!bubble) {
            return '';
        }
        const fromDataset = typeof bubble.dataset.fullText === 'string' ? bubble.dataset.fullText : '';
        const fallback = bubble.textContent || '';
        return (fromDataset || fallback || '').trim();
    };

    const copyText = async (text) => {
        const value = (text || '').trim();
        if (!value) {
            return;
        }
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(value);
            } else {
                throw new Error('Clipboard unavailable');
            }
        } catch (_) {
            try {
                const textarea = document.createElement('textarea');
                textarea.value = value;
                textarea.style.position = 'fixed';
                textarea.style.left = '-9999px';
                document.body.appendChild(textarea);
                textarea.focus();
                textarea.select();
                document.execCommand('copy');
                textarea.remove();
            } catch (_) {
                // ignore copy failures
            }
        }
    };

    const handleAction = async (action, bubble) => {
        const text = getBubbleText(bubble);
        if (action === 'copy') {
            await copyText(text);
            return;
        }
        if (action === 'insert') {
            if (text && bubble.closest('.wa-message.out')) {
                composer.setValue(text);
                composer.focus();
            }
            return;
        }
    };

    const updateTime = bubble => {
        const time = bubble.closest('.wa-message')?.querySelector('.wa-context-menu time');
        const timestamp = Number(bubble.dataset.timestamp);
        if (!time || !Number.isFinite(new Date(timestamp).getTime()) || timestamp <= 0) return;
        time.hidden = false;
        time.dateTime = new Date(timestamp).toISOString();
        time.dataset.timestamp = String(timestamp);
        time.title = new Date(timestamp).toLocaleString();
        time.textContent = relativeMessageTime(timestamp);
    };
    const attachMenuToBubble = (bubble) => {
        const message = bubble.closest('.wa-message');
        if (!message || message.classList.contains('wa-typing') || message.querySelector('.wa-context-menu')) return;
        const menu = document.createElement('div');
        menu.className = 'wa-context-menu wa-context-menu-compact';
        menu.setAttribute('role', 'group');
        menu.setAttribute('aria-label', 'Message actions');
        const icon = path => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
        const copyIcon = icon('<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3"/>');
        const insertIcon = icon('<path d="M12 3v12m-5-5 5 5 5-5M4 13v5a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-5"/>');
        menu.innerHTML = `<button type="button" data-action="copy" title="Copy" aria-label="Copy">${copyIcon}</button>`
            + (message.classList.contains('out') ? `<button type="button" data-action="insert" title="Insert" aria-label="Insert">${insertIcon}</button>` : '');
        menu.addEventListener('click', event => {
            const button = event.target.closest('button[data-action]');
            if (button) void handleAction(button.dataset.action, bubble);
        });
        const timeNode = bubble.querySelector('.wa-message-time');
        if (timeNode) {
            for (const node of [...timeNode.childNodes]) if (node.nodeType === 3) node.remove();
            const time = document.createElement('time');
            time.hidden = true;
            timeNode.prepend(time);
            menu.appendChild(timeNode);
        }
        message.appendChild(menu);
        updateTime(bubble);
        if (message.classList.contains('out')) message.tabIndex = 0;
        if (message.classList.contains('out')) bubble.addEventListener('click', event => {
            if (!window.matchMedia('(hover: none)').matches || event.target.closest('a,button')) return;
            const open = !message.classList.contains('is-actions-open');
            chatList.querySelectorAll('.is-actions-open').forEach(node => node.classList.remove('is-actions-open'));
            message.classList.toggle('is-actions-open', open);
        });
    };
    const attach = node => {
        if (!(node instanceof Element)) return;
        if (node.matches('.wa-message-bubble')) attachMenuToBubble(node);
        else node.querySelectorAll('.wa-message-bubble').forEach(attachMenuToBubble);
    };
    attach(chatList);
    new MutationObserver(mutations => {
        for (const mutation of mutations) {
            if (mutation.type === 'attributes') {
                if (mutation.target.matches('.wa-message-bubble')) updateTime(mutation.target);
            }
            else mutation.addedNodes.forEach(attach);
        }
    }).observe(chatList, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-timestamp'] });
    const refresh = () => {
        for (const time of chatList.querySelectorAll('time[data-timestamp]')) {
            const label = relativeMessageTime(Number(time.dataset.timestamp));
            if (time.textContent !== label) time.textContent = label;
        }
    };
    const timer = window.setInterval(refresh, 15000);
    window.addEventListener('pagehide', event => { if (!event.persisted) window.clearInterval(timer); });
}
