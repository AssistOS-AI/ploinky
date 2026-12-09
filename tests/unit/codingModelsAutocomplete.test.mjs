import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodingModelsProvider, modelEffortSuggestions } from '../../cli/server/webchat/autocompleteProviders/codingModels.js';

test('model completions reuse the Copilot argument menu only for supported efforts', async () => {
    const models = [{ id: 'vendor/reasoner', efforts: ['low', 'high'] }, { id: 'vendor/plain' }];
    const provider = createCodingModelsProvider({ api: async (_action, { query }) => ({
        models: models.filter(row => row.id.includes(query)), nextOffset: null }) });
    await provider.requestSuggestions('/model');
    const [reasoning, plain] = provider.getSuggestions('/model');
    assert.equal(reasoning.keepMenuOpen, true);
    assert.equal(plain.keepMenuOpen, false);
    assert.deepEqual(provider.getSuggestions('/model vendor/reasoner ').map(row => row.effort), [null, 'low', 'high']);
    assert.equal(provider.getSuggestions('/model vendor/reasoner h')[0].insertText, '/model vendor/reasoner high ');
    assert.deepEqual(provider.getSuggestions('/model vendor/plain '), []);
    provider.refresh();
    await provider.requestSuggestions('/model vendor/reasoner ');
    assert.equal(provider.getSuggestions('/model vendor/reasoner ').length, 3);
    assert.equal(modelEffortSuggestions(models[0])[0].effort, null);
});

test('typing coalesces catalog requests, appends pages, and ignores stale search replies', async () => {
    const calls = [], pending = new Map();
    const provider = createCodingModelsProvider({ api: (_action, input) => {
        calls.push(input); return new Promise(resolve => pending.set(`${input.query}:${input.offset}`, resolve));
    } });
    const first = provider.requestSuggestions('/model');
    await new Promise(resolve => setTimeout(resolve, 180));
    const second = provider.requestSuggestions('/model needle');
    await new Promise(resolve => setTimeout(resolve, 180));
    pending.get('needle:0')({ models: [{ id: 'needle-1' }], nextOffset: 24 }); await second;
    pending.get(':0')({ models: [{ id: 'stale' }], nextOffset: null }); await first;
    assert.deepEqual(provider.getSuggestions('/model needle').map(row => row.description), ['needle-1']);
    const more = provider.requestMore('/model needle');
    pending.get('needle:24')({ models: [{ id: 'needle-2' }], nextOffset: null }); await more;
    assert.deepEqual(provider.getSuggestions('/model needle').map(row => row.description), ['needle-1', 'needle-2']);
    await provider.requestMore('/model needle'); assert.equal(calls.length, 3);
    const typing1 = provider.requestSuggestions('/model n');
    const typing2 = provider.requestSuggestions('/model ne');
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(calls.at(-1).query, 'ne'); assert.equal(calls.some(call => call.query === 'n'), false);
    pending.get('ne:0')({ models: [], nextOffset: null }); await Promise.all([typing1, typing2]);
    assert.equal(provider.getSuggestions('/model ne')[0].label, 'No matching models');
});

test('model loading errors remain visible and selection completes the command without submitting it', async () => {
    const provider = createCodingModelsProvider({ api: async () => { throw new Error('Session unavailable'); } });
    await provider.requestSuggestions('/model');
    assert.equal(provider.getSuggestions('/model')[0].label, 'Session unavailable');
    assert.equal(provider.getSuggestions('/model')[0].disabled, true);
    assert.deepEqual(provider.applySelection('/model', { insertText: '/model vendor/id ' }), { value: '/model vendor/id ', cursor: 17 });
});
