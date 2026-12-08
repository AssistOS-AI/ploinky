import fs from 'node:fs';
import path from 'node:path';
import { readStore, storePath } from '../../utils/supervisedSessions.mjs';

const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(value);

// Links name saved conversations, never an attach credential or a terminal process.
export async function resolveCodingChatLink({ manager, session, state, profile, dir, api, events }) {
    if (state.link && !state.linkPending) return state.link;
    if (manager.workspaceRoot) {
        const root = path.join(manager.workspaceRoot, '.ploinky');
        const file = storePath(manager.workspaceRoot);
        try {
            if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root
                || !fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) return null;
            for (const pair of readStore(file).sessions) {
                if (pair.folder !== path.resolve(manager.workspaceRoot, dir)) continue;
                for (const role of ['supervisor', 'worker']) {
                    if (pair[role].terminalId === session.id) return { pair: pair.id, role, dir };
                }
            }
        } catch (error) { if (error.code !== 'ENOENT') return null; }
    }
    const record = manager.codingTimers?.records?.get(session.id);
    let nativeId = record?.nativeId || session.codingNativeSessionId;
    // Agents that allocate their own ID report it through ALA observations.
    // Confirm it against that robot's native catalog before publishing a link.
    state.linkCandidates ||= new Set();
    for (const event of events) {
        if (['prompt', 'answer', 'text-delta', 'text-snapshot'].includes(event?.type)
            && identifier(event.sessionId) && state.linkCandidates.size < 8) state.linkCandidates.add(event.sessionId);
    }
    if (!nativeId && state.linkCandidates.size && Date.now() >= (state.nextLinkCheck || 0)) {
        state.nextLinkCheck = Date.now() + 5000;
        try {
            const history = await api('history', { robot: profile[1], codingAgent: profile[2], directory: dir });
            const matches = (history.sessions || []).filter(row => state.linkCandidates.has(row.id));
            if (matches.length === 1) {
                nativeId = matches[0].id;
                session.codingNativeSessionId = nativeId;
                if (record) manager.codingTimers.bind(record, nativeId);
            }
        } catch { /* Retry once the native catalog becomes available. */ }
    }
    if (!nativeId && Date.now() >= (state.nextDraftCheck || 0)) {
        state.nextDraftCheck = Date.now() + 5000;
        try {
            const index = await api('index', { directory: dir });
            const saved = index.sessions?.find(row => row.robotId === profile[1] && row.codingAgent === profile[2]
                && row.launchIds?.includes(profile[3]));
            if (identifier(saved?.id)) {
                state.linkPending = saved.nativePending === true;
                if (!state.linkPending) {
                    session.codingNativeSessionId = saved.id;
                    if (record) manager.codingTimers.bind(record, saved.id);
                }
                return { conversation: saved.id, robot: profile[1], agent: profile[2], dir };
            }
        } catch { /* Retry once the service-owned launch record becomes available. */ }
    }
    if (identifier(nativeId)) {
        state.linkPending = false;
        return { conversation: nativeId, robot: profile[1], agent: profile[2], dir };
    }
    return state.link || null;
}
