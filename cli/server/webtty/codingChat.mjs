import { browserPrincipal } from './authLease.mjs';
import { requireCodingSurface } from './codingSessionPresentation.mjs';
import { resolveCodingChatLink } from './codingChatLink.mjs';
import { openCodingLogin } from './codingChatLogin.mjs';
import { resolveCodingChatHeader } from './codingChatHeader.mjs';

const fail = message => Object.assign(new Error(message), { code: 'CODING_SESSIONS_CHAT' });
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const eventId = event => `${event.sessionId}:${event.turnId}:${event.messageId ? `message:${event.messageId}` : event.type}`;
const validTimestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
function trimHistory(state) {
    while (state.messages.length > 200 || state.messages.reduce((total, row) => total + row.text.length, 0) > 480_000) {
        state.messages.shift(); state.truncated = true;
    }
}

export function mergeChatEvents(state, events) {
    for (const event of events) {
        if (!event || !['prompt', 'answer', 'error', 'cancelled', 'text-delta', 'text-snapshot'].includes(event.type)
            || ![event.sessionId, event.turnId].every(validId)
            || event.messageId !== undefined && !validId(event.messageId)
            || !['error', 'cancelled'].includes(event.type) && (typeof event.text !== 'string' || Buffer.byteLength(event.text) > 65536)) continue;
        if (event.type === 'cancelled') {
            if (state.pending?.sessionId === event.sessionId && state.pending?.turnId === event.turnId) state.pending = null;
            continue;
        }
        const id = eventId(event);
        const previous = state.messages.find(message => message.id === id);
        const timestamp = previous?.timestamp || (event.type === 'prompt' && state.submittedText?.trim() === event.text.trim()
            ? state.submittedAt : null) || (validTimestamp(event.timestamp) ? event.timestamp : null)
            || (state.initialized ? Date.now() : null);
        const timing = timestamp ? { timestamp } : {};
        if (['text-delta', 'text-snapshot'].includes(event.type)) {
            if (!event.messageId || !Number.isSafeInteger(event.sequence) || event.sequence < 1
                || state.pending?.sessionId !== event.sessionId || state.pending?.turnId !== event.turnId
                || previous?.final || event.sequence <= (previous?.sequence || 0)) continue;
            const text = event.type === 'text-snapshot' ? event.text : (previous?.text || '') + event.text;
            if (Buffer.byteLength(text) > 65536) continue;
            if (previous) Object.assign(previous, { text, sequence: event.sequence });
            else state.messages.push({ id, role: 'assistant', text, sequence: event.sequence, ...timing });
            trimHistory(state);
            continue;
        }
        if (previous?.final) continue;
        if (event.type === 'prompt') {
            state.pending = event;
            if (state.submittedText?.trim() === event.text.trim()) {
                state.awaitingObservation = false;
                state.submittedText = null;
            }
        } else if (state.pending?.sessionId === event.sessionId && state.pending?.turnId === event.turnId) state.pending = null;
        const message = { id, role: event.type === 'prompt' ? 'user' : 'assistant', final: true, ...timing,
            text: event.type === 'error' ? 'The agent reported an error. Open the terminal for details.' : event.text };
        if (previous) Object.assign(previous, message);
        else state.messages.push(message);
        trimHistory(state);
    }
}

export async function codingChat({ manager, req, routePlan, body, dir, provider, api }) {
    try {
        return await activeCodingChat({ manager, req, routePlan, body, dir, provider, api });
    } catch (error) {
        if (body.action !== 'chat-state' || !manager.listLiveSessions) throw error;
        // The authorized live-session list retains scoped close outcomes. It
        // also revalidates authentication and route binding after a racing exit.
        const { sessions } = await manager.listLiveSessions({ req, routePlan });
        const ended = sessions.find(row => row.id === body.id && row.cwd === dir
            && row.profileProvider === provider && row.status === 'exited'
            && ['pending', 'proven', 'unconfirmed'].includes(row.closure));
        if (!ended) throw error;
        return { ok: true, canControl: false, busy: false, messages: [],
            termination: { reason: ended.exitReason, closure: ended.closure } };
    }
}

async function activeCodingChat({ manager, req, routePlan, body, dir, provider, api }) {
    const authorize = async () => {
        const session = await manager.authorize(req, routePlan, body.id, ['chat-state', 'chat-models', 'chat-model-state', 'chat-usage'].includes(body.action) ? 'watch' : 'input');
        if (!session || session.cwdRelative !== dir || session.profile?.provider !== provider) throw fail('This coding session is unavailable. Reopen it from Coding sessions.');
        return session;
    };
    const session = await authorize();
    await requireCodingSurface(manager, req, routePlan, session, 'webchat');
    const profile = session.profile.id.match(/^([A-Za-z0-9_-]+)\.default\.([A-Za-z0-9_-]+)\.p-([a-f0-9-]{36})$/u);
    if (!profile) throw fail('This terminal has no chat observation channel. Reopen the saved session to use WebChat.');
    if (body.action === 'chat-login') return openCodingLogin({ manager, req, routePlan, profile, dir, provider, api, authorize });
    const state = session.codingChat ||= { cursor: 0, pending: null, messages: [], awaitingObservation: false };
    const control = async request => {
        if (state.capabilities?.sessionControl !== 'protocol') return { supported: false };
        await authorize();
        const result = await api('control', { robot: profile[1], codingAgent: profile[2], directory: dir,
            observationId: profile[3], request });
        await authorize();
        if (result.ok !== true || typeof result.supported !== 'boolean') {
            throw fail(result.message || 'The agent did not confirm the request. Check the session before retrying.');
        }
        return result;
    };
    if (['chat-models', 'chat-model-set', 'chat-model-state', 'chat-usage'].includes(body.action)) {
        if (body.action === 'chat-model-set' && (state.pending || state.awaitingObservation)) {
            throw fail('Wait for the current turn to finish before changing model.');
        }
        await authorize();
        const result = await api('models', { robot: profile[1], codingAgent: profile[2], directory: dir,
            observationId: profile[3], request: body.action === 'chat-usage' ? { action: 'usage' } : body.action === 'chat-model-state' ? { action: 'status' } : body.action === 'chat-models'
                ? { action: 'list', query: body.query, offset: body.offset } : { action: 'set', model: body.model,
                    ...(Object.hasOwn(body, 'effort') ? { effort: body.effort } : {}) } });
        await authorize();
        if (result.ok !== true) throw fail(result.message || 'The agent could not complete the model request.');
        if (body.action === 'chat-model-set' && result.model !== body.model) throw fail('Model change was not confirmed.');
        return result;
    }
    if (body.action === 'chat-state') {
        // Share an in-flight read across viewers; each response still revalidates its own caller.
        if (!state.reading) state.reading = (async () => {
            const refreshHistoryTimes = state.historyLoaded && !state.historyTimingChecked
                && state.messages.some(row => row.id.startsWith('history:') && !validTimestamp(row.timestamp));
            const result = await api('chat', { robot: profile[1], codingAgent: profile[2], directory: dir,
                observationId: profile[3], cursor: state.cursor,
                pending: state.pending ? { type: state.pending.type, sessionId: state.pending.sessionId,
                    turnId: state.pending.turnId, text: state.pending.text } : null, history: !state.historyLoaded || refreshHistoryTimes });
            if (!Number.isSafeInteger(result.cursor) || result.cursor < state.cursor || result.cursor > 65 * 1024 * 1024
                || !Array.isArray(result.events)) throw fail('Invalid chat observation response.');
            if (!state.historyLoaded) {
                const history = result.history;
                if (history?.status === 'loaded' && Array.isArray(history.messages) && history.messages.length <= 200
                    && history.messages.every(row => validId(row?.id) && ['user', 'assistant'].includes(row.role)
                        && typeof row.text === 'string' && Buffer.byteLength(row.text) <= 65536)) {
                    state.messages.unshift(...history.messages.map(row => ({ id: `history:${row.id}`, role: row.role, text: row.text, final: true,
                        ...(validTimestamp(row.timestamp) ? { timestamp: row.timestamp } : {}) })));
                    state.truncated ||= history.truncated === true;
                    state.historyStatus = 'loaded';
                    trimHistory(state);
                } else state.historyStatus = 'unavailable';
                state.historyLoaded = true;
                state.historyTimingChecked = true;
            } else if (refreshHistoryTimes) {
                if (result.history?.status === 'loaded' && Array.isArray(result.history.messages)) {
                    for (const row of result.history.messages.slice(0, 200)) {
                        if (!validTimestamp(row?.timestamp)) continue;
                        const saved = state.messages.find(message => message.id === `history:${row.id}`
                            && message.role === row.role && message.text === row.text);
                        if (saved && !validTimestamp(saved.timestamp)) saved.timestamp = row.timestamp;
                    }
                }
                state.historyTimingChecked = true;
            }
            mergeChatEvents(state, result.events);
            state.cursor = result.cursor;
            state.capabilities = result.capabilities;
            state.initialized = true;
            state.link = await resolveCodingChatLink({ manager, session, state, profile, dir, api, events: result.events });
            await resolveCodingChatHeader({ session, state, profile, dir, api });
        })().finally(() => { state.reading = null; });
        await state.reading;
        await authorize();
        const lease = manager.auth.createLease(req);
        const canControl = manager.controls(session, browserPrincipal(lease.mode, lease.userId));
        return { ok: true, canControl, messages: state.messages, busy: Boolean(state.pending || state.awaitingObservation),
            awaitingObservation: state.awaitingObservation, truncated: state.truncated === true,
            codingAgent: profile[2], robot: profile[1], robotName: state.robotName, title: state.title || '', createdAt: state.createdAt,
            capabilities: state.capabilities, historyStatus: state.historyStatus,
            link: state.link };
    }
    if (body.action === 'chat-interrupt') {
        // A stop racing a send must reach the native process after that send was admitted.
        if (state.sending) await state.sending.catch(() => {});
        const pending = state.pending, submittedText = state.submittedText;
        const result = await control({ action: 'interrupt' });
        if (result.supported) {
            if (result.stoppedConfirmed === true && state.delivery === 'native' && state.submittedText === submittedText) {
                state.awaitingObservation = false; state.submittedText = null;
            }
            if (result.stoppedConfirmed === true && state.pending === pending) state.pending = null;
            return { ok: true, interruptRequested: true, stoppedConfirmed: result.stoppedConfirmed === true };
        }
        if (session.codingInterruptInput !== '\u001b') throw fail('Stop is unavailable here. Open the terminal.');
        await manager.input(session, session.codingInterruptInput, req);
        // Cancellation is requested, never inferred from a successfully written key.
        return { ok: true, interruptRequested: true, stoppedConfirmed: false };
    }
    if (state.reading) await state.reading;
    if (!state.initialized) throw fail('Load the conversation before sending a message.');
    if (body.text.trimStart().startsWith('/')) throw fail('Use Open terminal for native commands, model selection and provider login.');
    if (state.awaitingObservation) throw fail('Waiting for the previous message to reach the agent. Open the terminal if it needs your attention.');
    await authorize();
    const input = `\u001b[200~${body.text}\u001b[201~\r`;
    // Mark before delivery: a lost response must not invite automatic duplicate submission.
    state.awaitingObservation = true;
    state.submittedText = body.text;
    state.submittedAt = Date.now();
    state.delivery = 'native';
    state.sending = control({ action: 'send', text: body.text });
    let result;
    try { result = await state.sending; }
    finally { state.sending = null; }
    if (result.supported) {
        if (result.submitted !== true) throw fail('The agent did not acknowledge the message.');
        manager.codingTimers?.userInput(session, input);
        manager.codingMetadata?.used(session, req, manager.codingTimers?.records?.get(session.id)?.nativeId, false);
        manager.touch?.(session);
        return { ok: true, submitted: true };
    }
    state.delivery = 'terminal';
    manager.codingTimers?.userInput(session, input);
    await manager.input(session, input, req);
    return { ok: true, submitted: true };
}
