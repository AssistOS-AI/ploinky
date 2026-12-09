const finite = value => typeof value === 'number' && Number.isFinite(value);
const isStatus = value => /^\/status\s*$/u.test(value);
const percent = value => `${Math.round(value * 10) / 10}% left`;

export function resetDescription(resetsAt, now = Date.now()) {
    if (!finite(resetsAt)) return 'Reset time unavailable';
    if (resetsAt <= now) return 'Reset due; waiting for updated usage';
    const minutes = Math.ceil((resetsAt - now) / 60000);
    const duration = minutes >= 1440 ? `${Math.floor(minutes / 1440)}d ${Math.floor(minutes % 1440 / 60)}h`
        : minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
    return `Resets in ${duration}`;
}

export function headerUsage(result, now = Date.now()) {
    if (result?.usageState !== 'ready' || !finite(result.fetchedAt) || now - result.fetchedAt > 120000) return null;
    const period = result.limits.some(row => row.period === 'weekly' && row.headerEligible === true) ? 'weekly' : 'monthly';
    return result.limits.filter(row => row.period === period && row.headerEligible === true
        && finite(row.remainingPercent) && (row.resetsAt === null || row.resetsAt > now))
        .sort((a, b) => a.remainingPercent - b.remainingPercent)[0] || null;
}

export function createCodingUsage({ api, onState = () => {}, now = Date.now }) {
    let result = null, pending, generation = 0, nextRead = 0;
    const empty = state => ({ usageState: state, limits: [], fetchedAt: now() });
    function invalidate() { generation++; pending = null; result = null; nextRead = 0; onState(null); }
    async function refresh() {
        if (pending) return pending;
        if (now() < nextRead) { onState(result); return; }
        const version = generation;
        pending = (async () => {
            let value;
            try {
                value = await api('chat-usage');
                if (!['ready', 'unsupported', 'unavailable', 'authentication-required'].includes(value.usageState)
                    || !Array.isArray(value.limits) || value.limits.length > 64 || !finite(value.fetchedAt)) throw new Error('Invalid usage');
                if (!value.limits.every(row => typeof row.label === 'string' && row.label.length <= 160
                    && (row.remainingPercent === null || finite(row.remainingPercent) && row.remainingPercent >= 0 && row.remainingPercent <= 100)
                    && (row.resetsAt === null || finite(row.resetsAt)))) throw new Error('Invalid usage limits');
            } catch { value = empty('unavailable'); }
            if (version !== generation) return;
            result = value;
            nextRead = now() + 60000;
            onState(result);
        })();
        if (!result) onState(empty('loading'));
        try { await pending; } finally { if (version === generation) pending = null; }
    }
    const provider = {
        trigger: '/', groupLabel: 'Usage limits',
        requestSuggestions: value => isStatus(value) ? refresh() : undefined,
        getSuggestions(value) {
            if (!isStatus(value)) return value.startsWith('/') && 'status'.startsWith(value.slice(1))
                ? [{ label: '/status', description: 'View usage limits', insertText: '/status', keepMenuOpen: true }] : [];
            if (!result) return [{ label: 'Loading usage limits…', disabled: true, loading: true }];
            const messages = { unsupported: 'This agent or provider does not expose usage limits.',
                unavailable: 'Usage limits are temporarily unavailable.',
                'authentication-required': 'Sign in to view usage limits.' };
            if (!result.limits.length) return [{ label: messages[result.usageState] || 'No usage limits are available.', disabled: true }];
            return [...result.limits.map(row => ({ disabled: true, label: `${row.label} · ${finite(row.remainingPercent) ? percent(row.remainingPercent)
                : finite(row.remaining) ? `${row.remaining} ${row.unit || ''} left` : 'Remaining allowance unavailable'}`,
                description: `${resetDescription(row.resetsAt, now())}${finite(row.resetsAt) ? ` · ${new Date(row.resetsAt).toLocaleString()}` : ''}` })),
            { disabled: true, label: `Updated ${new Date(result.fetchedAt).toLocaleTimeString()}` }];
        },
        applySelection(_value, suggestion) { return { value: suggestion.insertText, cursor: suggestion.insertText.length }; }
    };
    return { refresh, invalidate, provider };
}

export function renderHeaderUsage(element, result) {
    const loading = result?.usageState === 'loading';
    const row = headerUsage(result);
    element.setAttribute('aria-busy', String(loading));
    element.hidden = !loading && !row;
    element.textContent = loading ? 'Loading usage' : row ? `${row.period === 'weekly' ? 'Weekly' : 'Monthly'}: ${percent(row.remainingPercent)} · ${resetDescription(row.resetsAt)}` : '';
    element.title = row ? `${row.label}. Use /status for all limits.` : '';
}
