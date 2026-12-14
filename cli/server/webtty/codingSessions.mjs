import { codingChat } from './codingChat.mjs';
import { requireCodingSurface } from './codingSessionPresentation.mjs';
import fs from 'node:fs';
import { CodingSessionMetadata, conversationKey, pairMetadataKey, savedSessionHasId, savedSessionMatchesLive } from './codingSessionMetadata.mjs';
import { archiveConversation } from './codingSessionArchive.mjs';
import { DEFAULT_TIMER_SETTINGS, timerSettings } from '../../utils/codingSessionTimer.mjs';
import { timerKey } from './codingTimerStore.mjs';
import path from 'node:path';
import { resolveWorkspaceDirectory } from '../../../core-services/webtty/cwd.mjs';
import { codingSessionDeclaration } from '../../utils/codingSessionProviders.mjs';
import { readStore, writeStore, storePath, upsertSession, removeSession } from '../../utils/supervisedSessions.mjs';
import { createSupervisedPair, attachRole, rememberRoleConversations } from '../../utils/supervisionFlow.mjs';
import { findHomeProfileProvider } from './homeProfileProvider.mjs';

const fail = (message, code = 'CODING_SESSIONS_INVALID') => Object.assign(new Error(message), { code });
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(value);
const timerSummary = value => ({ enabled: value?.enabled ?? DEFAULT_TIMER_SETTINGS.enabled,
    intervalMinutes: value?.intervalMinutes ?? DEFAULT_TIMER_SETTINGS.intervalMinutes });
const plan = value => value && Object.keys(value).sort().join(',') === 'codingAgent,robotId'
    && identifier(value.robotId) && identifier(value.codingAgent);
const shapes = {
    'chat-model-state': ['id'], 'chat-login': ['id'], 'chat-usage': ['id'],
    'chat-models': ['id', 'query', 'offset'], 'chat-model-set': ['id', 'model'],
    'chat-state': ['id'], 'chat-send': ['id', 'text'], 'chat-interrupt': ['id'],
    'get-timer': ['id'], 'set-timer': ['id', 'timer'], 'register-timer': ['id', 'launch'],
    archive: ['id'], 'archive-pair': ['id'], 'restore-pair': ['id'], archived: [], restore: ['id'],
    kill: ['id'], overview: [], robots: [], agents: ['robot'], sessions: ['robot', 'codingAgent'],
    launch: ['robot', 'codingAgent', 'resume'], pairs: [],
    'kill-pair': ['id'], 'delete-pair': ['id'], 'create-pair': ['supervisor', 'worker'], 'open-role': ['id', 'role'],
};
export function validateCodingSessionRequest(body) {
    if (!body || !Object.hasOwn(shapes, body.action) || typeof body.dir !== 'string'
        || body.dir.length > 4096 || /[\u0000-\u001f\u007f\\]/u.test(body.dir)
        || body.dir.startsWith('/') || body.dir.split('/').some(part => part === '.' || part === '..')) return false;
    if (body.action.startsWith('chat-') && (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{32}$/u.test(body.id))) return false;
    if (body.action === 'chat-send' && (typeof body.text !== 'string' || !body.text.trim()
        || Buffer.byteLength(body.text) > 12000 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(body.text))) return false;
    if (body.action === 'chat-models' && (typeof body.query !== 'string' || body.query.length > 128
        || /[\u0000-\u001f\u007f]/u.test(body.query) || !Number.isSafeInteger(body.offset) || body.offset < 0 || body.offset > 10000)) return false;
    if (body.action === 'chat-model-set' && (typeof body.model !== 'string' || !body.model || body.model.length > 256
        || /[\s\u0000-\u001f\u007f]/u.test(body.model))) return false;
    const modelEffort = body.action === 'chat-model-set' && Object.hasOwn(body, 'effort');
    const surface = ['launch', 'open-role', 'create-pair'].includes(body.action) && Object.hasOwn(body, 'surface');
    if (surface && !['terminal', 'webchat'].includes(body.surface)) return false;
    if (modelEffort && body.effort !== null && (typeof body.effort !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/u.test(body.effort))) return false;
    const savedIdentity = ['get-timer', 'set-timer', 'archive'].includes(body.action) && ('robot' in body || 'codingAgent' in body);
    const creationTimer = (body.action === 'create-pair' || body.action === 'launch' && body.resume === null) && Object.hasOwn(body, 'timer');
    if (Object.keys(body).sort().join(',') !== ['action', 'dir', ...shapes[body.action], ...(surface ? ['surface'] : []), ...(savedIdentity ? ['robot', 'codingAgent'] : []), ...(creationTimer ? ['timer'] : []), ...(modelEffort ? ['effort'] : [])].sort().join(',')) return false;
    if (['get-timer', 'set-timer', 'register-timer'].includes(body.action) && !identifier(body.id)) return false;
    if (body.action === 'set-timer' || creationTimer) { try { timerSettings(body.timer); } catch { return false; } }
    if (body.action === 'register-timer' && (!body.launch || !['historyBefore,nativeSessionId', 'historyBefore,interruptInput,nativeSessionId'].includes(Object.keys(body.launch).sort().join(','))
        || Object.hasOwn(body.launch, 'interruptInput') && ![null, '\u001b'].includes(body.launch.interruptInput)
        || body.launch.nativeSessionId !== null && !identifier(body.launch.nativeSessionId)
        || body.launch.historyBefore !== null && (!Array.isArray(body.launch.historyBefore) || body.launch.historyBefore.length > 1000
        || !body.launch.historyBefore.every(identifier)))) return false;
    if ('robot' in body && !identifier(body.robot)) return false;
    if ('codingAgent' in body && !identifier(body.codingAgent)) return false;
    if ('resume' in body && body.resume !== null && !identifier(body.resume)) return false;
    if (body.action === 'create-pair' && (!plan(body.supervisor) || !plan(body.worker))) return false;
    if (body.action === 'kill' && (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{32}$/u.test(body.id))) return false;
    if (['archive', 'restore', 'archive-pair', 'restore-pair', 'kill-pair', 'delete-pair'].includes(body.action) && !identifier(body.id)) return false;
    if (body.action === 'open-role' && (!identifier(body.id) || !['supervisor', 'worker'].includes(body.role))) return false;
    return true;
}

// A read-only readiness probe. It does not list histories, create terminals or
// start providers; normal signed provider admission verifies the actual service.
export async function codingSessionReadiness(manager, req, routePlan) {
    await manager.validatedLease(req);
    if (!routePlan.lease.isCurrent() || routePlan.lease.commit() !== true) throw fail('Routing changed.', 'WEBTTY_GENERATION_CHANGED');
    if (!manager.availability().ok) return { ok: true, ready: false, message: 'Waiting for terminal services…' };
    const candidates = Object.entries(routePlan.snapshot.manifests || {}).filter(([key, manifest]) =>
        codingSessionDeclaration(manifest, key) && findHomeProfileProvider(routePlan.snapshot, key));
    if (candidates.length !== 1) return { ok: true, ready: false, message: 'Waiting for the coding-session provider…' };
    const providerName = candidates[0][0];
    try {
        const result = await manager.homeProfiles.callCodingSession({ req, routePlan, providerName: candidates[0][0], operation: 'readiness', body: {} });
        if (result?.ok === true && result.ready === true) return { ok: true, ready: true };
        return { ok: true, ready: false, message: result?.phase === 'failed'
            ? `${providerName}: coding environment preparation failed. Retrying automatically…`
            : `${providerName}: preparing coding agents and their environment…` };
    } catch (error) {
        if (['WEBTTY_AUTH_INVALID', 'WEBTTY_ADMIN_REQUIRED', 'WEBTTY_AUTH_SESSION_REQUIRED'].includes(error.code)) throw error;
        return { ok: true, ready: false, message: `Waiting for the coding-session service (${providerName}) to become available…` };
    }
}

// Both browser and CLI use the same pair store and launch/resume implementation. This endpoint
// is admitted by the administrator-only WebTTY handler, including browser mutation proof.
export function browserCodingSessions(manager, req, routePlan, body) {
    if (['chat-interrupt', 'chat-state', 'chat-models', 'chat-model-state', 'chat-usage', 'overview', 'archived', 'robots', 'agents', 'sessions'].includes(body?.action)) return execute(manager, req, routePlan, body);
    const pending = (manager.codingSessionQueue || Promise.resolve()).then(() => execute(manager, req, routePlan, body));
    manager.codingSessionQueue = pending.catch(() => {});
    return pending;
}

async function execute(manager, req, routePlan, body) {
    if (!validateCodingSessionRequest(body)) throw fail('Invalid coding session request.');
    await manager.validatedLease(req);
    if (!routePlan.lease.isCurrent() || routePlan.lease.commit() !== true) throw fail('Routing changed. Refresh and retry.', 'WEBTTY_GENERATION_CHANGED');
    const directory = resolveWorkspaceDirectory(body.dir, { workspaceRoot: manager.workspaceRoot });
    // Preserve the canonical cwd used by native catalogs, including when the browser selected a symlink.
    const dir = path.relative(directory.workspaceRealPath, directory.absolutePath).split(path.sep).join('/');
    const candidates = Object.entries(routePlan.snapshot.manifests || {})
        .filter(([key, manifest]) => codingSessionDeclaration(manifest, key) && findHomeProfileProvider(routePlan.snapshot, key));
    if (candidates.length !== 1) throw fail('Exactly one enabled coding session provider is required.', 'CODING_SESSIONS_UNAVAILABLE');
    const provider = findHomeProfileProvider(routePlan.snapshot, candidates[0][0]);
    const api = (operation, input) => manager.homeProfiles.callCodingSession({ req, routePlan,
        providerName: candidates[0][0], operation, body: operation === 'launch' ? { ...input, surface: body.surface || 'terminal' } : input });
    if (body.action.startsWith('chat-')) return codingChat({ manager, req, routePlan, body, dir, provider: candidates[0][0], api });
    const live = async () => (await manager.listLiveSessions({ req, routePlan })).sessions.filter(row => row.status !== 'exited'
        || ['pending', 'unconfirmed'].includes(row.closure));
    const metadata = manager.codingMetadata || new CodingSessionMetadata(manager.workspaceRoot);
    const keyOf = entry => conversationKey(candidates[0][0], dir, entry);
    const meta = metadata.read();
    const metadataFor = entry => {
        const records = [entry.id, ...(entry.aliases || [])].map(id => meta[keyOf({ ...entry, id })]).filter(Boolean);
        return records.find(record => record.archivedAt) || records[0];
    };
    const withUser = entry => ({ ...entry, lastUsedBy: metadataFor(entry)?.lastUsedBy || '' });
    if (body.action === 'archived') return { ok: true, sessions: Object.entries(meta)
        .filter(([, entry]) => entry.archivedAt && entry.provider === candidates[0][0] && entry.directory === dir && !entry.parentPairId)
        .map(([archiveId, entry]) => ({ ...entry.snapshot, kind: entry.kind, archiveId, archivedAt: entry.archivedAt,
            lastUsedBy: entry.lastUsedBy || entry.snapshot?.lastUsedBy || '' }))
        .sort((a, b) => b.archivedAt - a.archivedAt) };
    if (body.action === 'restore') {
        const entry = meta[body.id];
        if (!entry?.archivedAt || entry.provider !== candidates[0][0] || entry.directory !== dir) throw fail('Archived session is unavailable.');
        if (entry.snapshot?.resumable === false) throw fail('This process has no identified saved conversation to restore. Its archive record is kept.');
        if (entry.kind === 'pair') return execute(manager, req, routePlan, { action: 'restore-pair', dir, id: entry.snapshot.id });
        metadata.update(entries => {
            delete entries[body.id].archivedAt;
            delete entries[body.id].parentPairId;
        });
        return { ok: true };
    }
    if (body.action === 'archive') return archiveConversation({ manager, req, routePlan, body, dir,
        provider: candidates[0][0], api, live, metadata,
        kill: id => execute(manager, req, routePlan, { action: 'kill', dir, id }),
    });
    if (['get-timer', 'set-timer', 'register-timer'].includes(body.action)) {
        if ('robot' in body) {
            const index = await api('index', { directory: dir });
            if (!index.sessions?.some(entry => entry.id === body.id && entry.robotId === body.robot && entry.codingAgent === body.codingAgent)) {
                throw fail('This saved coding session is no longer available.');
            }
            if (!routePlan.lease.isCurrent() || routePlan.lease.commit() !== true) throw fail('Routing changed.', 'WEBTTY_GENERATION_CHANGED');
            const key = timerKey(candidates[0][0], dir, body.robot, body.codingAgent, body.id);
            const record = [...manager.codingTimers.records.values()].find(entry => entry.key === key);
            if (record) {
                if (!await manager.authorize(req, routePlan, record.session.id, 'control')) throw fail('Timer session is unavailable.');
                const timer = body.action === 'set-timer' ? await manager.codingTimers.configure(record.session, body.timer) : manager.codingTimers.snapshot(record.session);
                return { ok: true, timer, defaults: DEFAULT_TIMER_SETTINGS };
            }
            if (body.action === 'set-timer') manager.codingTimers.store.put(key, { settings: timerSettings(body.timer) });
            const saved = manager.codingTimers.store.get(key);
            return { ok: true, timer: { ...(saved?.settings || DEFAULT_TIMER_SETTINGS), state: 'stopped', reason: saved?.reason || '' }, defaults: DEFAULT_TIMER_SETTINGS };
        }
        const stateRoot = path.join(directory.workspaceRealPath, '.ploinky');
        if (fs.realpathSync(stateRoot) !== stateRoot) throw fail('Invalid workspace state directory.');
        const pairFile = storePath(directory.workspaceRealPath);
        try { if (!fs.lstatSync(pairFile).isFile() || fs.realpathSync(pairFile) !== pairFile) throw fail('Invalid coding session store.'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        const pair = readStore(pairFile).sessions.find(entry => entry.id === body.id && entry.folder === directory.absolutePath);
        const session = manager.sessions.get(pair ? pair.worker.terminalId : body.id);
        if (session) {
            if (session.cwdRelative !== dir || session.profile?.provider !== candidates[0][0]) throw fail('Invalid timer session.');
            if (!await manager.authorize(req, routePlan, session.id, 'control')) throw fail('Timer session is unavailable.');
            if (body.action === 'register-timer') { await manager.codingTimers.launched(session, body.launch); return { ok: true }; }
            const timer = body.action === 'set-timer' ? await manager.codingTimers.configure(session, body.timer) : manager.codingTimers.snapshot(session);
            if (!timer) throw fail('This session has no coding timer.');
            return { ok: true, timer, defaults: DEFAULT_TIMER_SETTINGS };
        }
        if (!pair || body.action === 'register-timer') throw fail('This session is no longer running.');
        const key = timerKey('pair', pair.id);
        if (body.action === 'set-timer') manager.codingTimers.store.put(key, { settings: timerSettings(body.timer) });
        const saved = manager.codingTimers.store.get(key);
        return { ok: true, timer: { ...(saved?.settings || DEFAULT_TIMER_SETTINGS), state: saved?.state || 'stopped', reason: saved?.reason || '' }, defaults: DEFAULT_TIMER_SETTINGS };
    }
    const openTerminal = async launched => {
        const discovery = await manager.discoverTargets({ req, routePlan, directory: dir,
            profile: { provider: candidates[0][0], id: launched.profile } });
        const targets = discovery.targets.filter(row => row.kind === 'agent' && row.access === 'rw'
            && row.detail === `${provider.repoName}/${candidates[0][0]}` && row.launch);
        if (targets.length !== 1) {
            await manager.cancelTargetDiscovery({ req, routePlan, id: discovery.id });
            throw fail('No unambiguous writable terminal is available for this folder.', 'CODING_SESSIONS_UNAVAILABLE');
        }
        const created = await manager.create({ req, routePlan, launch: targets[0].launch, cols: 120, rows: 36, closePolicy: 'keep' });
        // An explicit browser launch should survive while the new tab completes its handoff.
        manager.retainDetachedForSupervision(manager.sessions.get(created.id));
        await manager.codingTimers.launched(manager.sessions.get(created.id), launched);
        return { sessionId: created.id, viewId: created.view.id };
    };
    const handoff = async id => {
        const session = await manager.authorize(req, routePlan, id, 'attach');
        if (!session) throw fail('This coding session is no longer available.');
        await requireCodingSurface(manager, req, routePlan, session, body.surface || 'terminal');
        return { ok: true, terminalId: id, ...(await manager.createAttachToken({ req, routePlan, id, surface: body.surface || 'terminal' })) };
    };
    if (body.action === 'robots') return { ...await api('robots', {}), timerDefaults: DEFAULT_TIMER_SETTINGS };
    if (body.action === 'agents') return api('agents', { robot: body.robot });
    if (body.action === 'overview') {
        const [index, { robots = [] }] = await Promise.all([api('index', { directory: dir }), api('robots', {})]);
        const robotNames = new Map(robots.map(robot => [robot.id, robot.name]));
        const running = (await live()).filter(row => row.cwd === dir && row.profileProvider === candidates[0][0]);
        const recency = entry => Math.max(...[entry.updatedAt, entry.createdAt]
            .map(value => Number.isFinite(value) && value > 0 ? value : 0));
        const sessions = (index.sessions || []).filter(entry => !metadataFor(entry)?.archivedAt
            && !running.some(row => savedSessionMatchesLive(entry, row)))
            .sort((a, b) => recency(b) - recency(a));
        const savedIdentitys = manager.codingTimers.store.read();
        const timerClosures = Object.values(savedIdentitys).filter(entry => entry.directory === dir
            && entry.provider === candidates[0][0] && ['closed', 'cleanup_failed'].includes(entry.state) && entry.reason)
            .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5).map(({ sessionId, state, reason, updatedAt }) => ({ sessionId, state, reason, updatedAt }));
        return { ok: true, timerClosures, sessions: sessions.map(entry => ({ ...withUser(entry), robotName: robotNames.get(entry.robotId) || entry.robotName || entry.robotId,
            timer: timerSummary(savedIdentitys[timerKey(candidates[0][0], dir, entry.robotId, entry.codingAgent, entry.id)]?.settings) })), refreshing: index.refreshing === true, errors: index.errors || [],
            running: running.filter(row => row.profileId?.split('.').length >= 3).map(row => {
                const [robotId, , codingAgent] = row.profileId.split('.');
                const conversation = index.sessions?.find(entry => savedSessionMatchesLive(entry, row));
                const title = conversation?.title !== conversation?.id ? conversation?.title || '' : '';
                const createdAt = conversation?.createdAt || row.startedAt || row.createdAt;
                const session = manager.sessions.get(row.id);
                const lastUsedBy = session?.lastUsedBy || meta[keyOf({ id: conversation?.id || row.nativeSessionId || row.id, robotId, codingAgent })]?.lastUsedBy || row.ownerLabel || '';
                return { ...row, lastUsedBy, timer: timerSummary(row.timer), title, createdAt, robotId, robotName: robotNames.get(robotId) || index.sessions?.find(entry => entry.robotId === robotId)?.robotName || robotId, codingAgent };
            }) };
    }
    if (body.action === 'sessions') {
        const history = await api('history', { robot: body.robot, codingAgent: body.codingAgent, directory: dir });
        const running = (await live()).filter(row => row.cwd === dir && row.profileProvider === candidates[0][0]
            && row.profileId?.split('.')[0] === body.robot && row.profileId?.split('.')[2] === body.codingAgent);
        return { ok: true, running, sessions: (history.sessions || []).filter(entry => !meta[keyOf({ ...entry, robotId: body.robot, codingAgent: body.codingAgent })]?.archivedAt && !running.some(row =>
            (row.nativeSessionId === entry.id || ['r', 'n'].some(prefix => row.profileId.endsWith(`.${prefix}-${entry.id}`))))) };
    }
    if (body.action === 'kill') {
        // A terminal can exit while the confirmation is open. Retained, proven
        // closures make stopping that exact process idempotent, without treating
        // missing processes or unconfirmed cleanup as a successful stop.
        const row = (await manager.listLiveSessions({ req, routePlan })).sessions.find(entry => entry.id === body.id && entry.cwd === dir
            && entry.profileProvider === candidates[0][0]);
        if (!row) throw fail('This coding session is no longer running. Refresh the list.');
        const [robot, , codingAgent] = (row.profileId || '').split('.');
        if (!identifier(robot) || !identifier(codingAgent)) throw fail('Invalid coding session profile.');
        // Capture the native catalog before stopping the process, then reconcile any
        // final files written on exit. Failure to read history must not prevent Kill.
        let historySaved = false;
        const capture = async () => {
            try { await api('sync-history', { robot, codingAgent, directory: dir }); historySaved = true; }
            catch { /* Previously indexed conversations remain available. */ }
        };
        await capture();
        if (row.status === 'exited' && row.closure === 'proven') return { ok: true, historySaved, alreadyStopped: true };
        await manager.closeAuthorized(req, routePlan, body.id);
        await capture();
        const ended = (await manager.listLiveSessions({ req, routePlan })).sessions.find(entry => entry.id === body.id);
        if (ended && (ended.status !== 'exited' || ended.closure !== 'proven')) {
            throw fail('The session has not been confirmed stopped. It cannot be reopened yet.', 'CODING_SESSIONS_STOP_UNCONFIRMED');
        }
        return { ok: true, historySaved };
    }
    if (body.action === 'launch') {
        if (body.resume) {
            const index = await api('index', { directory: dir });
            const entry = index.sessions?.find(row => row.robotId === body.robot && row.codingAgent === body.codingAgent
                && savedSessionHasId(row, body.resume)) || { id: body.resume, robotId: body.robot, codingAgent: body.codingAgent };
            if (metadataFor(entry)?.archivedAt) throw fail('Restore this archived session before opening it.');
            const existing = (await live()).filter(row => row.cwd === dir && row.profileProvider === candidates[0][0]
                && savedSessionMatchesLive(entry, row));
            if (existing.some(row => row.status === 'exited')) {
                throw fail('The previous session has not been confirmed stopped. It cannot be reopened yet.', 'CODING_SESSIONS_STOP_UNCONFIRMED');
            }
            if (existing.length === 1) return handoff(existing[0].id);
            if (existing.length > 1) throw fail('Several terminals use this conversation. Choose a running terminal.');
        }
        const launched = await api('launch', { robot: body.robot, codingAgent: body.codingAgent, directory: dir, resume: body.resume });
        const terminal = await openTerminal(launched);
        try {
            if (body.timer) await manager.codingTimers.configure(manager.sessions.get(terminal.sessionId), body.timer);
        } catch (error) {
            await manager.closeAuthorized(req, routePlan, terminal.sessionId).catch(() => {});
            throw error;
        }
        return handoff(terminal.sessionId);
    }
    // Fail closed for workspace-controlled state indirection before reading or replacing the shared store.
    const stateRoot = path.join(directory.workspaceRealPath, '.ploinky');
    if (!fs.lstatSync(stateRoot).isDirectory() || fs.realpathSync(stateRoot) !== stateRoot) throw fail('Invalid workspace state directory.');
    const file = storePath(directory.workspaceRealPath);
    try { if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw fail('Invalid coding session store.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const save = record => writeStore(file, upsertSession(readStore(file), record));
    let pairs = readStore(file).sessions.filter(pair => pair.folder === directory.absolutePath);
    const running = await live();
    if (body.action === 'pairs') {
        const [{ robots = [] }, index] = await Promise.all([api('robots', {}), api('index', { directory: dir })]);
        const robotNames = new Map(robots.map(robot => [robot.id, robot.name]));
        return { ok: true, pairs: pairs.filter(pair => !pair.archivedAt).map(pair => ({ id: pair.id, createdAt: pair.createdAt, updatedAt: pair.updatedAt,
            timer: timerSummary(manager.codingTimers.snapshot(manager.sessions.get(pair.worker.terminalId)) || manager.codingTimers.store.get(timerKey('pair', pair.id))?.settings),
            roles: ['supervisor', 'worker'].map(role => ({ role, robotId: pair[role].robotId, robotName: robotNames.get(pair[role].robotId) || pair[role].robotName || pair[role].robotId,
                codingAgent: pair[role].codingAgent, terminalId: pair[role].terminalId,
                lastUsedBy: manager.sessions.get(pair[role].terminalId)?.lastUsedBy || meta[keyOf({ id: pair[role].nativeSessionId, robotId: pair[role].robotId, codingAgent: pair[role].codingAgent })]?.lastUsedBy
                    || meta[keyOf({ id: pair[role].terminalId, robotId: pair[role].robotId, codingAgent: pair[role].codingAgent })]?.lastUsedBy || '',
                createdAt: pair.createdAt,
                title: index.sessions?.find(entry => entry.robotId === pair[role].robotId && entry.codingAgent === pair[role].codingAgent
                    && entry.id === pair[role].nativeSessionId && entry.title !== entry.id)?.title || '',
                lastActivityAt: running.find(row => row.id === pair[role].terminalId)?.lastActivityAt,
                running: running.some(row => row.id === pair[role].terminalId),
            })),
        })) };
    }
    const client = { json: async (method, url, input) => {
        if (method === 'POST' && url === '/webtty/supervised-pairs') return manager.supervisedPairs.register(req, routePlan, input);
        if (method === 'DELETE' && /^\/webtty\/sessions\/[A-Za-z0-9_-]{32}$/u.test(url)) {
            return manager.closeAuthorized(req, routePlan, url.split('/').at(-1));
        }
        throw fail('Invalid internal terminal operation.');
    } };
    if (body.action === 'create-pair') {
        const record = await createSupervisedPair({ api, client, openTerminal, directory: dir, folder: directory.absolutePath,
            supervisor: body.supervisor, worker: body.worker });
        try {
            if (body.timer) await manager.codingTimers.configure(manager.sessions.get(record.worker.terminalId), body.timer);
            save(record);
        }
        catch (error) {
            await manager.supervisedPairs.remove(req, routePlan, record.id).catch(() => {});
            for (const role of ['supervisor', 'worker']) await manager.closeAuthorized(req, routePlan, record[role].terminalId).catch(() => {});
            await api('control-close', { id: record.supervisor.controlId }).catch(() => {});
            throw error;
        }
        const supervisor = await handoff(record.supervisor.terminalId);
        const worker = await handoff(record.worker.terminalId);
        return { ...supervisor, worker };
    }
    const pair = pairs.find(value => value.id === body.id);
    if (!pair) throw fail('The supervised session no longer exists.');
    if (body.action === 'restore-pair') {
        const key = pairMetadataKey(candidates[0][0], dir, pair.id);
        metadata.update(entries => {
            for (const [id, entry] of Object.entries(entries)) if (id === key || entry.parentPairId === pair.id
                && entry.provider === candidates[0][0] && entry.directory === dir) {
                delete entry.archivedAt; delete entry.parentPairId;
            }
        });
        delete pair.archivedAt;
        save(pair);
        return { ok: true };
    }
    if (body.action === 'archive-pair') {
        const listed = await execute(manager, req, routePlan, { action: 'pairs', dir });
        const summary = listed.pairs.find(entry => entry.id === pair.id);
        if (!summary) throw fail('This supervised session is already archived.');
        const patch = await rememberRoleConversations({ api, session: pair, directory: dir }).catch(() => ({}));
        Object.assign(pair, patch);
        save(pair);
        const processes = ['supervisor', 'worker'].map(role => manager.sessions.get(pair[role].terminalId)).filter(Boolean);
        const result = await execute(manager, req, routePlan, { action: 'kill-pair', dir, id: pair.id });
        if (processes.some(session => manager.sessions.has(session.id) || session.tombstone && session.tombstone.closure !== 'proven')) throw fail('Session cleanup could not be confirmed. Refresh and retry.');
        Object.assign(pair, await rememberRoleConversations({ api, session: pair, directory: dir }).catch(() => ({})));
        pair.archivedAt = Date.now();
        const key = pairMetadataKey(candidates[0][0], dir, pair.id);
        metadata.put(key, { provider: candidates[0][0], directory: dir, kind: 'pair', archivedAt: pair.archivedAt,
            snapshot: { ...summary, roles: summary.roles.map(role => ({ ...role, running: false })) } });
        for (const role of ['supervisor', 'worker']) {
            const entry = pair[role];
            if (entry.nativeSessionId) metadata.put(keyOf({ ...entry, id: entry.nativeSessionId }), {
                provider: candidates[0][0], directory: dir, kind: 'session', archivedAt: pair.archivedAt,
                parentPairId: pair.id, snapshot: { id: entry.nativeSessionId, robotId: entry.robotId, codingAgent: entry.codingAgent },
            });
        }
        save(pair);
        return result;
    }
    if (pair.archivedAt) throw fail('Restore this archived pair before opening it.');
    if (body.action === 'delete-pair') {
        await manager.supervisedPairs.remove(req, routePlan, pair.id);
        writeStore(file, removeSession(readStore(file), pair.id));
        return { ok: true };
    }
    if (body.action === 'kill-pair') {
        const targets = ['supervisor', 'worker'].map(role => running.find(row => row.id === pair[role].terminalId)).filter(Boolean);
        if (targets.some(row => row.cwd !== dir || row.profileProvider !== candidates[0][0])) throw fail('Invalid supervised session terminal.');
        const outcomes = await Promise.allSettled(targets.map(row => execute(manager, req, routePlan, { action: 'kill', dir, id: row.id })));
        const failure = outcomes.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        return { ok: true, historySaved: outcomes.every(result => result.value.historySaved) };
    }
    const patch = await rememberRoleConversations({ api, session: pair, directory: dir });
    if (Object.keys(patch).length) { Object.assign(pair, patch); save(pair); }
    const result = await attachRole({ client, api, session: pair, role: body.role, directory: dir, live: running,
        openTerminal, attachTerminal: async (_client, row) => ({ sessionId: row.id }) });
    pair[body.role] = result.record;
    save(pair);
    const current = await live();
    if (['supervisor', 'worker'].every(role => current.some(row => row.id === pair[role].terminalId))) {
        await manager.supervisedPairs.register(req, routePlan, { id: pair.id, supervisor: pair.supervisor.terminalId,
            worker: pair.worker.terminalId, controlId: pair.supervisor.controlId, interruptInput: pair.worker.interruptInput });
    }
    return handoff(result.terminal.sessionId);
}
