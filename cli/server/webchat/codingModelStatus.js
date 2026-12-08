const states = new Set(['ready', 'agent-default', 'authentication-required', 'loading', 'unavailable']);
const validModel = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value);

export function createCodingModelStatus({ api, onState, now = Date.now }) {
    let generation = 0, pending = null, nextRead = 0, firstLoading = null;
    function invalidate() { generation += 1; pending = null; nextRead = 0; }
    function setModel(current) {
        if (!validModel(current)) return;
        invalidate();
        nextRead = now() + 15000;
        onState({ current, modelState: 'ready' });
    }
    async function refresh(force = false) {
        if (pending || !force && now() < nextRead) return;
        const version = ++generation;
        pending = (async () => {
            let result;
            try {
                result = await api('chat-model-state');
                if (!states.has(result.modelState) || result.modelState === 'ready' && !validModel(result.current)) throw new Error('Invalid model state');
            } catch { result = { current: null, modelState: 'unavailable' }; }
            if (version !== generation) return;
            if (result.modelState === 'loading') {
                firstLoading ??= now();
                if (now() - firstLoading >= 30000) result.modelState = 'unavailable';
            } else firstLoading = null;
            onState(result);
            nextRead = now() + (result.modelState === 'ready' ? 15000 : 3000);
        })();
        try { await pending; } finally { if (version === generation) pending = null; }
    }
    return { refresh, invalidate, setModel };
}
