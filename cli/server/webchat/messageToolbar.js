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

    const LONG_PRESS_DURATION_MS = 430;
    const LONG_PRESS_MOVE_TOLERANCE = 10;
    let longPressTimerId = null;
    let longPressBubble = null;
    let longPressStartX = 0;
    let longPressStartY = 0;
    let suppressNextBubbleClick = false;
    let visibleMenuBubble = null;

    const clearLongPressTimer = () => {
        if (longPressTimerId) {
            window.clearTimeout(longPressTimerId);
            longPressTimerId = null;
        }
        longPressBubble = null;
    };

    const hideVisibleMenu = () => {
        if (!visibleMenuBubble) {
            return;
        }
        const menu = visibleMenuBubble.querySelector('.wa-context-menu');
        if (menu) {
            delete menu.dataset.align;
        }
        visibleMenuBubble.classList.remove('wa-context-menu-visible');
        visibleMenuBubble = null;
    };

    const updateMenuPlacement = (bubble) => {
        if (!bubble) {
            return;
        }
        const menu = bubble.querySelector('.wa-context-menu');
        if (!menu) {
            return;
        }

        delete menu.dataset.align;
        const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0;
        if (!viewportWidth) {
            return;
        }

        const rect = menu.getBoundingClientRect();
        const edgePadding = 10;
        if (rect.left < edgePadding) {
            menu.dataset.align = 'left';
            return;
        }
        if (rect.right > viewportWidth - edgePadding) {
            menu.dataset.align = 'right';
        }
    };

    const scheduleMenuPlacement = (bubble) => {
        if (!bubble) {
            return;
        }
        const run = () => updateMenuPlacement(bubble);
        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(run);
        } else {
            window.setTimeout(run, 0);
        }
    };

    const showMenuForBubble = (bubble) => {
        if (!bubble) {
            return;
        }
        if (visibleMenuBubble && visibleMenuBubble !== bubble) {
            visibleMenuBubble.classList.remove('wa-context-menu-visible');
        }
        bubble.classList.add('wa-context-menu-visible');
        visibleMenuBubble = bubble;
        scheduleMenuPlacement(bubble);
    };

    const bindLongPressMenu = (bubble) => {
        if (!bubble || bubble.dataset.longPressMenuBound === 'true') {
            return;
        }
        bubble.dataset.longPressMenuBound = 'true';

        bubble.addEventListener('pointerdown', (event) => {
            if (event.pointerType !== 'touch' && event.pointerType !== 'pen') {
                return;
            }
            if (event.button !== 0) {
                return;
            }
            if (event.target?.closest('.wa-context-menu')) {
                return;
            }

            clearLongPressTimer();
            longPressBubble = bubble;
            longPressStartX = Number.isFinite(event.clientX) ? event.clientX : 0;
            longPressStartY = Number.isFinite(event.clientY) ? event.clientY : 0;

            longPressTimerId = window.setTimeout(() => {
                longPressTimerId = null;
                suppressNextBubbleClick = true;
                showMenuForBubble(bubble);
            }, LONG_PRESS_DURATION_MS);
        });

        bubble.addEventListener('pointermove', (event) => {
            if (!longPressTimerId || longPressBubble !== bubble) {
                return;
            }
            const currentX = Number.isFinite(event.clientX) ? event.clientX : 0;
            const currentY = Number.isFinite(event.clientY) ? event.clientY : 0;
            const movedX = Math.abs(currentX - longPressStartX);
            const movedY = Math.abs(currentY - longPressStartY);
            if (movedX > LONG_PRESS_MOVE_TOLERANCE || movedY > LONG_PRESS_MOVE_TOLERANCE) {
                clearLongPressTimer();
            }
        });

        bubble.addEventListener('pointerup', () => {
            clearLongPressTimer();
        });

        bubble.addEventListener('pointercancel', () => {
            clearLongPressTimer();
        });

        bubble.addEventListener('contextmenu', (event) => {
            if (window.matchMedia('(hover: none), (pointer: coarse)').matches) {
                event.preventDefault();
            }
        });

        bubble.addEventListener('click', (event) => {
            if (!suppressNextBubbleClick) {
                return;
            }
            suppressNextBubbleClick = false;
            event.preventDefault();
            event.stopPropagation();
        });

        bubble.addEventListener('mouseenter', () => {
            scheduleMenuPlacement(bubble);
        });

        bubble.addEventListener('focusin', () => {
            scheduleMenuPlacement(bubble);
        });
    };

    const attachMenuToBubble = (bubble) => {
        if (!bubble) {
            return;
        }
        const message = bubble.closest('.wa-message');
        if (message && message.classList.contains('wa-typing')) {
            return;
        }

        let menu = bubble.querySelector('.wa-context-menu');
        if (!menu) {
            menu = document.createElement('div');
            menu.className = 'wa-context-menu wa-context-menu-compact';
            menu.innerHTML = `
                <button type="button" data-action="copy" title="Copy">Copy</button>
                ${message?.classList.contains('out') ? '<button type="button" data-action="insert" title="Insert into prompt">Insert</button>' : ''}
            `;
            menu.addEventListener('click', (event) => {
                const btn = event.target?.closest('button[data-action]');
                if (!btn) {
                    return;
                }
                const action = btn.dataset.action;
                void handleAction(action, bubble);
                hideVisibleMenu();
            });
            bubble.appendChild(menu);
        }

        bindLongPressMenu(bubble);
    };

    document.addEventListener('pointerdown', (event) => {
        if (!visibleMenuBubble) {
            return;
        }
        const target = event.target;
        if (!(target instanceof Element)) {
            hideVisibleMenu();
            return;
        }
        if (target.closest('.wa-context-menu')) {
            return;
        }
        if (target.closest('.wa-message-bubble') === visibleMenuBubble) {
            return;
        }
        hideVisibleMenu();
    }, true);

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            hideVisibleMenu();
        }
    });

    window.addEventListener('resize', () => {
        if (visibleMenuBubble) {
            updateMenuPlacement(visibleMenuBubble);
        }
    });

    chatList.addEventListener('scroll', () => {
        hideVisibleMenu();
    }, { passive: true });

    const attachToExisting = () => {
        const bubbles = chatList.querySelectorAll('.wa-message-bubble');
        bubbles.forEach((bubble) => attachMenuToBubble(bubble));
    };

    const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            mutation.addedNodes?.forEach((node) => {
                if (!(node instanceof Element)) {
                    return;
                }
                if (node.classList.contains('wa-message-bubble')) {
                    attachMenuToBubble(node);
                    return;
                }
                const nested = node.querySelectorAll?.('.wa-message-bubble');
                if (nested && nested.length) {
                    nested.forEach((bubble) => attachMenuToBubble(bubble));
                }
            });
        }
    });

    attachToExisting();
    observer.observe(chatList, { childList: true, subtree: true });
}

