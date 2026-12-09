import { buildSuggestions } from './slashCommands.js';

// Reuse Copilot's nested command completions for the model -> effort step.
export function modelEffortSuggestions(model, token = '') {
    const efforts = [...new Set((model.efforts || []).filter(value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/u.test(value)))];
    if (!efforts.length) return [];
    return buildSuggestions([{ name: '/model', subCommands: [{ name: model.id, argCompletions: [
        { value: 'default', label: 'Default effort', description: 'Use the native default effort' },
        ...efforts.filter(value => value !== 'default').map(value => ({ value, label: value, description: `Effort: ${value}` })),
    ] }] }], { currentToken: 'model', hasSubToken: true, subToken: `${model.id} ${token}` })
        .map(row => ({ ...row, modelId: model.id, effort: row.insertText.trim().split(/\s/u).at(-1) === 'default'
            ? null : row.insertText.trim().split(/\s/u).at(-1) }));
}

// Uses the shared Copilot menu; catalogs remain owned by the active native session.
export function createCodingModelsProvider({ api, onCurrent = () => {} }) {
    let state = null;
    const effortFor = value => /^\/model\s+(\S+)\s+(.*)$/u.exec(value);
    const queryFor = value => effortFor(value)?.[1] ?? (/^\/model(?:\s+(.*))?$/u.exec(value)?.[1]?.trim() ?? (value === '/model' ? '' : null));
    const findModel = id => state?.rows.find(row => row.id === id);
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
        findModel,
        async requestSuggestions(value) {
            const query = queryFor(value);
            if (query === null) return;
            if (effortFor(value) && findModel(query)) return;
            if (!state || state.query !== query) state = { query, rows: [], next: null, loaded: false, loading: null };
            const target = state;
            // Coalesce typing before asking the native process; stale replies cannot replace another query.
            await new Promise(resolve => setTimeout(resolve, 150));
            if (target !== state || target.loaded) return;
            return load(target, 0);
        },
        async requestMore(value) {
            if (effortFor(value)) return false;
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
            const effort = effortFor(value), model = effort && findModel(effort[1]);
            if (model) return modelEffortSuggestions(model, effort[2]);
            const target = state?.query === query ? state : null;
            const rows = (target?.rows || []).map(model => ({ label: model.label || model.id,
                description: model.id, modelId: model.id, efforts: model.efforts || [],
                insertText: `/model ${model.id} `, keepMenuOpen: Boolean(model.efforts?.length) }));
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
