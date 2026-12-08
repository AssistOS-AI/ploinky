// Uses the shared Copilot menu; catalogs remain owned by the active native session.
export function createCodingModelsProvider({ api, onCurrent = () => {} }) {
    let state = null;
    const queryFor = value => /^\/model(?:\s+(.*))?$/u.exec(value)?.[1]?.trim() ?? (value === '/model' ? '' : null);
    async function load(target, offset) {
        if (target.loading) return target.loading;
        target.error = null;
        target.loading = (async () => {
            try {
                const result = await api('chat-models', { query: target.query, offset });
                if (!Array.isArray(result.models) || result.models.length > 24
                    || result.nextOffset !== null && (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset)) {
                    throw new Error('Invalid model catalog response.');
                }
                target.rows.push(...result.models);
                target.next = result.nextOffset;
                target.loaded = true;
                if (state === target) onCurrent(result.current);
            } catch (error) { target.error = error.message; }
            finally { target.loading = null; }
        })();
        return target.loading;
    }
    return {
        trigger: '/', groupLabel: 'Coding session',
        async requestSuggestions(value) {
            const query = queryFor(value);
            if (query === null) return;
            if (!state || state.query !== query) state = { query, rows: [], next: null, loaded: false, loading: null };
            const target = state;
            // Coalesce typing before asking the native process; stale replies cannot replace another query.
            await new Promise(resolve => setTimeout(resolve, 150));
            if (target !== state || target.loaded) return;
            return load(target, 0);
        },
        async requestMore(value) {
            const query = queryFor(value), target = state;
            if (target?.query !== query || target.next === null || target.loading || target.error) return false;
            await load(target, target.next);
            return true;
        },
        getSuggestions(value) {
            const query = queryFor(value);
            if (query === null) return ['model', 'help', 'login'].filter(name => name.startsWith(value.slice(1))).map(name => ({
                label: `/${name}`, description: name === 'model' ? 'Choose a model' : 'Show guidance',
                insertText: `/${name}${name === 'model' ? '' : ' '}`, keepMenuOpen: name === 'model'
            }));
            const target = state?.query === query ? state : null;
            const rows = (target?.rows || []).map(model => ({ label: model.label || model.id,
                description: model.id, modelId: model.id, insertText: `/model ${model.id} `, keepMenuOpen: false }));
            if (target?.error) rows.push({ label: target.error, disabled: true });
            else if (!target?.loaded || target.loading) rows.push({ label: 'Loading models…', disabled: true, loading: true });
            else if (!rows.length) rows.push({ label: 'No matching models', disabled: true });
            return rows;
        },
        applySelection(_value, suggestion) {
            return { value: suggestion.insertText, cursor: suggestion.insertText.length };
        },
        refresh() { state = null; }
    };
}
