import { modelEffortSuggestions } from './autocompleteProviders/codingModels.js';

// Shares the native catalog and pagination contract with /model, without editing the draft.
export function createCodingModelPicker({ composer, input, provider, onSelect, onOpen, onLogin }) {
    const button = document.createElement('button');
    button.id = 'codingModelButton';
    button.type = 'button';
    button.className = 'coding-model-button';
    button.disabled = true;
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', 'codingModelPicker');
    const label = document.createElement('span');
    const arrow = document.createElement('span');
    arrow.className = 'coding-model-arrow';
    arrow.textContent = '⌄';
    arrow.setAttribute('aria-hidden', 'true');
    button.append(label, arrow);
    composer.insertBefore(button, document.getElementById('send'));
    const panel = document.createElement('div');
    panel.id = 'codingModelPicker';
    panel.className = 'coding-model-picker';
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Choose a model');
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Search models';
    search.setAttribute('role', 'combobox');
    search.setAttribute('aria-label', 'Search models');
    search.setAttribute('aria-autocomplete', 'list');
    search.setAttribute('aria-controls', 'codingModelOptions');
    search.setAttribute('aria-expanded', 'true');
    const list = document.createElement('div');
    list.id = 'codingModelOptions';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Coding agent models');
    panel.append(search, list);
    const back = document.createElement('button');
    back.type = 'button'; back.className = 'coding-model-back'; back.textContent = '← Models'; back.hidden = true;
    panel.prepend(back);
    document.body.append(panel);
    let current = '', rows = [], active = -1, generation = 0, selecting = false, allowed = false, loading = false;
    let authenticationRequired = false;
    let effortModel = null, currentEffort = null;
    const query = () => `/model ${search.value.trim()}`;

    function setState({ current: model, effort = null, modelState, refreshing = false }) {
        const waiting = refreshing || modelState === 'loading';
        current = modelState === 'ready' ? model : '';
        currentEffort = effort;
        authenticationRequired = modelState === 'authentication-required';
        const labels = { 'agent-default': 'Agent default', loading: 'Loading model…',
            unavailable: 'Model unavailable', 'authentication-required': 'Sign in required' };
        label.textContent = current ? `${current}${effort ? ` · ${effort}` : ''}` : labels[modelState] || labels.unavailable;
        button.title = authenticationRequired ? 'Sign in required. Open a temporary login terminal'
            : current ? `Current model: ${label.textContent}. Change model` : label.textContent;
        button.setAttribute('aria-label', button.title);
        button.classList.toggle('is-login', authenticationRequired);
        button.setAttribute('aria-busy', String(waiting));
        arrow.hidden = authenticationRequired;
        if (authenticationRequired) { close(); button.removeAttribute('aria-haspopup'); }
        else button.setAttribute('aria-haspopup', 'dialog');
    }
    function close(restoreFocus = false) {
        generation += 1;
        panel.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        if (restoreFocus) button.focus();
    }
    function position() {
        if (panel.hidden) return;
        const viewport = window.visualViewport;
        const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
        const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
        const anchor = button.getBoundingClientRect();
        const panelWidth = Math.min(360, width - 24);
        panel.style.width = `${panelWidth}px`;
        panel.style.left = `${Math.max(left + 12, Math.min(anchor.right - panelWidth, left + width - panelWidth - 12))}px`;
        const bottom = Math.min(composer.getBoundingClientRect().top - 8, top + height - 12);
        panel.style.bottom = `${innerHeight - bottom}px`;
        panel.style.maxHeight = `${Math.max(0, bottom - top - 12)}px`;
    }
    function highlight(scroll = true) {
        [...list.children].forEach((node, index) => node.classList.toggle('is-active', index === active));
        if (active >= 0) {
            search.setAttribute('aria-activedescendant', list.children[active].id);
            if (scroll) list.children[active].scrollIntoView({ block: 'nearest' });
        } else search.removeAttribute('aria-activedescendant');
    }
    async function select(row) {
        if (row.disabled || selecting || !allowed) return;
        if (!effortModel && row.efforts?.length) {
            effortModel = { id: row.modelId, efforts: row.efforts };
            back.hidden = false;
            search.value = ''; search.placeholder = 'Choose effort'; search.setAttribute('aria-label', 'Choose effort');
            active = -1; render(); search.focus(); return;
        }
        selecting = true;
        button.disabled = true;
        search.disabled = true;
        list.setAttribute('aria-busy', 'true');
        let selected = false;
        try {
            selected = await onSelect(row.modelId, row.effort);
            if (selected) close();
        }
        finally {
            selecting = false;
            button.disabled = !allowed;
            search.disabled = false;
            list.removeAttribute('aria-busy');
            if (selected) button.focus();
            else if (!panel.hidden) search.focus();
        }
    }
    function render() {
        const scroll = list.scrollTop;
        rows = effortModel ? modelEffortSuggestions(effortModel, search.value).map(row => ({ ...row,
            label: row.effort || 'Default effort' })) : provider.getSuggestions(query());
        list.replaceChildren(...rows.map((row, index) => {
            const option = document.createElement('div');
            option.id = `codingModelOption-${index}`;
            option.setAttribute('role', 'option');
            option.setAttribute('aria-selected', String(Boolean(current && row.modelId === current
                && (!effortModel || row.effort === currentEffort))));
            option.setAttribute('aria-disabled', String(Boolean(row.disabled)));
            const name = document.createElement('span');
            name.textContent = row.label;
            option.append(name);
            if (row.description && row.description !== row.label) {
                const description = document.createElement('small');
                description.textContent = row.description;
                option.append(description);
            }
            option.addEventListener('mousedown', event => event.preventDefault());
            option.addEventListener('click', () => void select(row));
            return option;
        }));
        list.scrollTop = scroll;
        highlight(false);
    }
    async function load(more = false) {
        if (effortModel) { render(); return; }
        if (more && (loading || panel.hidden || selecting)) return;
        const version = ++generation;
        loading = true;
        const pending = more ? provider.requestMore(query()) : provider.requestSuggestions(query());
        if (!more) render();
        const changed = await pending;
        if (version === generation) {
            loading = false;
            if (!panel.hidden && (!more || changed)) render();
        }
    }
    button.addEventListener('click', () => {
        if (authenticationRequired) { onLogin(); return; }
        if (!panel.hidden) { close(); return; }
        onOpen();
        provider.refresh();
        effortModel = null; back.hidden = true;
        search.placeholder = 'Search models'; search.setAttribute('aria-label', 'Search models');
        search.value = '';
        active = -1;
        panel.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        position();
        search.focus();
        void load();
    });
    search.addEventListener('input', () => { active = -1; list.scrollTop = 0; void load(); });
    back.addEventListener('click', () => {
        effortModel = null; back.hidden = true; active = -1; search.value = '';
        search.placeholder = 'Search models'; search.setAttribute('aria-label', 'Search models');
        search.focus(); void load();
    });
    search.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const indices = rows.flatMap((row, index) => row.disabled ? [] : [index]);
            if (!indices.length) return;
            const index = indices.indexOf(active), step = event.key === 'ArrowDown' ? 1 : -1;
            active = indices[(index + step + indices.length) % indices.length];
            highlight();
        } else if (event.key === 'Enter') {
            event.preventDefault();
            if (active >= 0) void select(rows[active]);
        }
    });
    panel.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    });
    list.addEventListener('scroll', () => {
        if (list.scrollHeight - list.scrollTop - list.clientHeight < 48) void load(true);
    });
    document.addEventListener('pointerdown', event => {
        if (!panel.contains(event.target) && !button.contains(event.target)) close();
    });
    document.addEventListener('focusin', event => {
        if (!panel.contains(event.target) && event.target !== button) close();
    });
    input.addEventListener('focus', () => close());
    window.addEventListener('resize', position);
    window.visualViewport?.addEventListener('resize', position);
    window.visualViewport?.addEventListener('scroll', position);
    setState({ modelState: 'loading' });
    return { setState, close, setEnabled(enabled) {
        allowed = enabled;
        button.disabled = !enabled || selecting;
        if (!enabled) close();
    } };
}
