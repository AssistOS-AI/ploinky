const states = new Set(['ready', 'agent-default', 'authentication-required', 'loading', 'unavailable']);
const validModel = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value);

export function createCodingModelStatus({ api, onState, now = Date.now }) {
    let generation = 0, pending = null, nextRead = 0;
    let lastState = { current: null, modelState: 'loading' };
    function publish(state) { lastState = state; onState(state); }
    function invalidate() { generation += 1; pending = null; nextRead = 0; }
    function setModel(current, effort) {
        if (!validModel(current)) return;
        invalidate();
        nextRead = now() + 15000;
        publish({ current, modelState: 'ready', ...(effort !== undefined ? { effort } : {}) });
    }
    async function refresh(force = false) {
        if (pending || !force && now() < nextRead) return;
        const version = ++generation;
        onState({ ...lastState, modelState: lastState.modelState === 'unavailable' ? 'loading' : lastState.modelState,
            refreshing: true });
        pending = (async () => {
            let result;
            try {
                result = await api('chat-model-state');
                if (!states.has(result?.modelState) || result.modelState === 'ready' && !validModel(result.current)) throw new Error('Invalid model state');
            } catch (error) {
                const retryable = ['TimeoutError', 'AbortError', 'TypeError'].includes(error?.name)
                    || [408, 429, 502, 503, 504].includes(error?.status);
                result = { current: null, modelState: retryable ? 'loading' : 'unavailable' };
            }
            if (version !== generation) return;
            publish(result);
            nextRead = now() + (result.modelState === 'ready' ? 15000 : 3000);
        })();
        try { await pending; } finally { if (version === generation) pending = null; }
    }
    return { refresh, invalidate, setModel };
}
