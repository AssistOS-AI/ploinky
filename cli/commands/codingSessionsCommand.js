import fs from 'node:fs';
import { showCodingInterfaceConflict } from './codingSessionInterface.mjs';
import { waitForCodingSessionReadiness } from './codingSessionReadiness.mjs';
import { chooseSessionOption } from './codingSessionOptions.mjs';
import { editCodingTimer } from './codingTimerScreen.mjs';
import path from 'node:path';

import { listCodingSessionProviders } from '../utils/codingSessionProviders.mjs';
import { ListMenu } from '../utils/codingSessionsMenu.mjs';
import { RELAY_EXIT_REASONS, relayStatus, supervisionTabs, nextSessionTab } from '../utils/supervisionFlow.mjs';
import { storePath } from '../utils/supervisedSessions.mjs';
import {
    LocalRouterClient, RELAY_KEY_LABELS, RouterRequestError, TerminalRelay, terminalDimensions,
} from '../utils/webttyCliClient.mjs';
import { createSupervisedScreen } from './supervisedSessionsScreen.js';

// `ploinky cs` (`ploinky coding-sessions`): a menu of the coding sessions an
// enabled agent provides in the caller's folder. The folder list comes first:
// attach a running terminal, resume a saved conversation, or choose New and
// then select a robot and coding agent.
// Shift+Tab switches to supervised sessions, where one coding agent supervises
// another through two files in the folder.
// The Router owns every terminal, so sessions are also listed in Live
// Sessions. Leaving a terminal in any way detaches it and it keeps running;
// Ctrl+] detaches back to the menu. Exiting the agent, or a kill from the menu
// or Live Sessions, ends it.

const PAIR_REFRESH_MS = 5_000;
const SESSION_REFRESH_MS = 2_000;

export function codingSessionsError(message, code = 'PLOINKY_CODING_SESSIONS_FAILED') {
    return Object.assign(new Error(message), { code });
}

function selectProvider(providers) {
    if (!providers.length) {
        throw codingSessionsError('No enabled agent in this workspace provides coding sessions. Start the workspace that '
            + 'includes one (for example `ploinky start explorer`) and retry.', 'PLOINKY_CODING_SESSIONS_PROVIDER_MISSING');
    }
    if (providers.length > 1) {
        throw codingSessionsError(`Several enabled agents provide coding sessions: `
            + `${providers.map(provider => `${provider.repo}/${provider.agent}`).join(', ')}.`, 'PLOINKY_CODING_SESSIONS_PROVIDER_AMBIGUOUS');
    }
    return providers[0];
}

// The folder is the host launch folder, passed into the Box by the host command.
export function workspaceRelativeDirectory(workspaceRoot, directory, { realpath = fs.realpathSync } = {}) {
    const root = realpath(workspaceRoot);
    const selected = realpath(directory);
    const relative = path.relative(root, selected);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw codingSessionsError(`${selected} is outside the workspace ${root}.`, 'PLOINKY_CODING_SESSIONS_DIRECTORY');
    }
    return relative.split(path.sep).join('/');
}

export function describeFailure(error, provider) {
    if (error?.body?.error === 'terminal_profile_unavailable') {
        return `The terminal profile from ${provider.agent} is unavailable. Refresh the session list and retry; if it persists, check the service status.`;
    }
    if (typeof error?.body?.error === 'string' && error.body.error.startsWith('CODING_SESSIONS_')
        && typeof error.body.message === 'string' && error.body.message.trim()) return error.body.message;
    if (!(error instanceof RouterRequestError)) {
        if (['ECONNREFUSED', 'ECONNRESET', 'ROUTER_TIMEOUT'].includes(error?.code)) {
            return 'The Ploinky Router is not reachable. Start the workspace (`ploinky start`) and retry.';
        }
        return error?.message || String(error);
    }
    if ([502, 503, 504].includes(error.status)) {
        return `${provider.agent} is not running or not ready (${error.message}). Start the workspace and retry.`;
    }
    return error.message;
}

// `<robot>.<environment>.<coding agent>[.r-<id>|.n-<id>|.p-<launch-id>]`: the profile names the
// robot, the coding agent and, when known, the native conversation.
export function parseSessionProfile(profileId) {
    const parts = typeof profileId === 'string' ? profileId.split('.') : [];
    if (parts.length < 3 || parts.length > 4) return null;
    const conversation = parts[3]?.match(/^([rnp])-([A-Za-z0-9_-]+)$/u);
    if (parts.length === 4 && !conversation) return null;
    return { robotId: parts[0], codingAgent: parts[2], nativeSessionId: conversation && conversation[1] !== 'p' ? conversation[2] : null };
}

export function codingSessionApi(client, provider) {
    return (route, body) => client.json('POST', `${provider.api}/${route}`, body);
}

// The running terminals of this provider for the robot's coding agent in the folder.
export async function listLiveSessions(client, provider, { robotId, codingAgent, directory }) {
    const listed = await client.json('GET', '/webtty/live-sessions');
    return (Array.isArray(listed?.sessions) ? listed.sessions : []).filter((row) => {
        if (row?.source !== 'webtty' || row.status === 'exited' || row.profileProvider !== provider.agent) return false;
        const profile = parseSessionProfile(row.profileId);
        return profile?.robotId === robotId && profile.codingAgent === codingAgent && row.cwd === directory;
    }).map(row => ({ ...row, nativeSessionId: row.nativeSessionId || parseSessionProfile(row.profileId).nativeSessionId }));
}

function unavailableTerminalMessage(detail, directory, rows) {
    const where = directory || 'the workspace root';
    const reasons = new Set(rows.map(row => row.unavailable).filter(Boolean));
    if (reasons.has('quarantined')) {
        return `${detail} is quarantined because an earlier terminal on it could not be proven cleaned up. `
            + 'Restart the workspace (`ploinky restart`) to recover it, then retry.';
    }
    if (reasons.has('home-unreachable')) return `${detail} cannot see the robot home folder.`;
    if (reasons.has('home-read-only')) return `${detail} can only read the robot home folder.`;
    return rows.length
        ? `${detail} cannot open a writable terminal in ${where}.`
        : `${detail} cannot reach ${where}; run this from a project folder in the workspace.`;
}

// Opens the launched profile as a new terminal that outlives this view.
export async function openSessionTerminal(client, provider, launched, { directory, output }) {
    if (typeof launched?.profile !== 'string' || !launched.profile) {
        throw codingSessionsError(`${provider.agent} did not return a terminal profile.`);
    }
    const discovery = (await client.json('POST', '/webtty/target-discoveries', {
        dir: directory,
        profile: { provider: provider.agent, id: launched.profile },
    }))?.discovery;
    const detail = `${provider.repo}/${provider.agent}`;
    const rows = Array.isArray(discovery?.targets)
        ? discovery.targets.filter(target => target.kind === 'agent' && target.detail === detail) : [];
    const writable = rows.filter(target => target.access === 'rw' && typeof target.launch === 'string');
    if (writable.length !== 1) {
        if (discovery?.id) await client.json('DELETE', `/webtty/target-discoveries/${discovery.id}`).catch(() => {});
        throw codingSessionsError(unavailableTerminalMessage(detail, directory, rows));
    }
    const created = await client.json('POST', '/webtty/sessions', {
        launch: writable[0].launch,
        ...terminalDimensions(output),
        closePolicy: 'keep',
    });
    try {
        await client.json('POST', '/webtty/coding-sessions', { action: 'register-timer', dir: directory, id: created.session.id,
            launch: { nativeSessionId: launched.nativeSessionId || null, historyBefore: launched.historyBefore ?? null, interruptInput: launched.interruptInput || null } });
    } catch (error) { await client.json('DELETE', `/webtty/sessions/${created.session.id}`).catch(() => {}); throw error; }
    return { sessionId: created.session.id, viewId: created.view.id };
}

// Attaches a new view to a running terminal; the view then takes its size.
export async function attachSessionTerminal(client, row, { output }) {
    const token = await client.json('POST', `/webtty/live-sessions/${encodeURIComponent(row.id)}/attach-tokens`, {});
    const attached = await client.json('POST', '/webtty/attachments', { attach: token.attach, ...terminalDimensions(output) });
    return { sessionId: attached.session.id, viewId: attached.view.id };
}

function ago(timestamp, now) {
    const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
    return `${Math.round(seconds / 86400)}d ago`;
}

// The session list: a new session first, then the running terminals, then the
// earlier conversations that no running terminal holds.
export function sessionItems({ live, history, now = Date.now() }) {
    const titles = new Map(history.map(session => [session.id, session.title]));
    const running = new Set(live.map(row => row.nativeSessionId).filter(Boolean));
    return [
        { kind: 'new', label: '+ New session' },
        ...live.map(row => ({
            kind: 'live', row,
            label: `● ${titles.get(row.nativeSessionId) || (row.nativeSessionId ? row.nativeSessionId : 'new session')}`,
            detail: `${row.status}${row.viewerCount ? ` · ${row.viewerCount} view${row.viewerCount === 1 ? '' : 's'}` : ''} · ${ago(row.lastActivityAt, now)}`,
        })),
        ...history.filter(session => !running.has(session.id)).map(session => ({
            kind: 'history', session, label: `  ${codingSessionTitle(session)}`, detail: ago(session.updatedAt, now), dim: false,
        })),
    ];
}

export function codingSessionTitle(entry) {
    const title = String(entry.title || '').trim();
    if (title && title !== entry.id && title !== 'Untitled conversation' && title !== 'new session') return title;
    const timestamp = entry.createdAt || entry.startedAt || entry.updatedAt;
    if (!Number.isFinite(timestamp) || timestamp <= 0) return 'New session';
    const date = new Date(timestamp);
    return `${new Intl.DateTimeFormat('ro-RO', { day: 'numeric', month: 'long' }).format(date)} ${new Intl.DateTimeFormat('ro-RO', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)}`;
}

export function folderSessionItems({ running = [], sessions = [] }, now = Date.now()) {
    return [
        { kind: 'new', label: '+ New session' },
        ...running.filter(row => row.status !== 'exited' || ['pending', 'unconfirmed'].includes(row.closure)).map(row => ({ kind: row.status === 'exited' ? 'closing' : 'live', row,
            label: row.status === 'exited' ? `[${row.closure === 'unconfirmed' ? 'Cleanup unconfirmed' : 'Closing'}] ${codingSessionTitle(row)}` : `● ${codingSessionTitle(row)}`,
            detail: `robot: ${row.robotName || row.robotId} · ${row.codingAgent} · ${row.status} · ${ago(row.lastActivityAt, now)}` })),
        ...sessions.map(session => ({ kind: 'history', session,
            label: `  ${codingSessionTitle(session)}`,
            detail: `robot: ${session.robotName || session.robotId} · ${session.codingAgent} · ${ago(session.updatedAt, now)}` })),
    ];
}

function sessionItemKey(item) {
    if (item.kind === 'new') return 'new';
    const row = item.row || item.session;
    const native = item.session?.id || item.row?.nativeSessionId;
    return JSON.stringify([row.robotId, row.codingAgent, native ? 'conversation' : 'process', native || row.id]);
}

export async function runCodingSessionsCommand({
    env = process.env,
    input = process.stdin,
    output = process.stdout,
    errorOutput = process.stderr,
    routerPort,
    mintSessionToken,
    listProviders = listCodingSessionProviders,
    createClient = options => new LocalRouterClient(options),
    createRelay = options => new TerminalRelay(options),
    createMenu = options => new ListMenu(options),
    pairRefreshMs = PAIR_REFRESH_MS,
    sessionRefreshMs = SESSION_REFRESH_MS,
    now = () => Date.now(),
} = {}) {
    const workspaceRoot = env.PLOINKY_WORKSPACE_ROOT;
    const provider = selectProvider(listProviders(workspaceRoot));
    if (!input.isTTY || !output.isTTY) {
        throw codingSessionsError('Coding sessions need an interactive terminal.', 'PLOINKY_CODING_SESSIONS_TTY');
    }
    const directory = workspaceRelativeDirectory(workspaceRoot, env.PLOINKY_SKILL_SCOPE || process.cwd());
    if (!mintSessionToken) {
        const { mintSessionJwt } = await import('../server/auth/localService.js');
        mintSessionToken = sid => mintSessionJwt({
            id: 'local:admin', username: 'admin', name: 'Local CLI', email: '', roles: ['user', 'admin'],
        }, 1, { channel: 'cli', sid });
    }
    if (!routerPort) routerPort = (await import('../sandbox/routerPort.js')).resolvePersistedRouterPort();
    const client = createClient({ port: routerPort, mintSessionToken });
    const providerApi = codingSessionApi(client, provider);
    const api = (operation, body) => providerApi(operation, operation === 'launch' ? { ...body, surface: 'terminal' } : body);
    const menu = createMenu({ input, output });
    const folder = directory || 'workspace root';
    // The absolute folder the agents and the courier both see.
    const folderPath = directory ? path.join(workspaceRoot, ...directory.split('/')) : workspaceRoot;
    const keyHelp = `${RELAY_KEY_LABELS.detach} detach`;
    const failure = error => describeFailure(error, provider);

    let mode = 'coding';
    let level = 'sessions';
    let robot = null;
    let codingAgent = null;
    let status = '';
    const remembered = { robots: null, agents: null, sessions: 0 };
    const openTerminal = launched => openSessionTerminal(client, provider, launched, { directory, output });
    const supervised = createSupervisedScreen({
        menu, client, api, directory, folder, folderPath,
        openTerminal,
        attachTerminal: attachSessionTerminal,
        createRelay,
        input,
        output,
        errorOutput,
        storeFile: () => storePath(workspaceRoot),
        now,
        refreshMs: pairRefreshMs,
    });
    const supervisedState = {
        level: 'pairs',
        status: '',
        draft: { supervisor: {}, worker: {} },
        remembered: { pairs: 0, roles: 0 },
        supervised: '',
    };

    try {
        if (!await waitForCodingSessionReadiness({ client, menu, folder })) return 0;
        while (true) {
            if (mode === 'supervised') {
                const outcome = await supervised.screen(supervisedState);
                if (outcome.mode) {
                    mode = outcome.mode;
                    level = 'sessions';
                }
                if (outcome.quit) return 0;
                continue;
            }
            if (mode === 'archived') {
                const header = { ...supervisionTabs(mode), title: [`Archived sessions — ${folder}`] };
                let items = [];
                try {
                    const result = await menu.busy(header, () => client.json('POST', '/webtty/coding-sessions', { action: 'archived', dir: directory }));
                    items = result.sessions.map(entry => ({ entry,
                        label: entry.kind === 'pair' ? entry.roles.map(role => `${role.role}: ${role.robotName || role.robotId} · ${role.codingAgent}`).join(' → ') : codingSessionTitle(entry),
                        detail: entry.kind === 'pair' ? 'Supervised session' : `${entry.robotName || entry.robotId} · ${entry.codingAgent}` }));
                } catch (error) { status = failure(error); }
                const choice = await menu.select({ ...header, items, status,
                    help: '↑/↓ select · Enter options · o options · r refresh · Shift+Tab coding · q quit' }, { actions: { o: 'options', r: 'refresh' } });
                status = '';
                if (choice.action === 'tab') { mode = nextSessionTab(mode, choice.direction); level = 'sessions'; continue; }
                if (['quit', 'back'].includes(choice.action)) return 0;
                if (!['enter', 'options'].includes(choice.action) || !items[choice.index]) continue;
                const item = items[choice.index];
                const option = await chooseSessionOption(menu, item.label, { archived: true });
                if (option === 'quit') return 0;
                if (option === 'restore') {
                    try { await client.json('POST', '/webtty/coding-sessions', { action: 'restore', dir: directory, id: item.entry.archiveId }); status = 'Session restored. Open it from its session tab.'; }
                    catch (error) { status = failure(error); }
                }
                continue;
            }
            if (level === 'robots') {
                const header = { ...supervisionTabs(mode), title: [`Coding sessions — ${folder}`, 'Choose a robot'] };
                let robots;
                try { robots = (await menu.busy(header, () => api('robots', {}))).robots || []; }
                catch (error) { throw codingSessionsError(failure(error)); }
                if (!robots.length) throw codingSessionsError('No robot exists yet: create one in RoboTeam.');
                const items = robots.map(entry => ({ label: entry.name, detail: entry.default ? 'default' : entry.id, entry }));
                const previous = robots.findIndex(entry => entry.id === remembered.robots);
                const selected = previous >= 0 ? previous : Math.max(0, robots.findIndex(entry => entry.default));
                const choice = await menu.select({ ...header, items, status,
                    help: '↑/↓ select · Enter choose · Backspace sessions · Shift+Tab supervised · q quit' }, { selected });
                status = '';
                if (choice.action === 'tab') { mode = nextSessionTab(mode, choice.direction); supervisedState.level = 'pairs'; continue; }
                if (choice.action === 'back') { level = 'sessions'; continue; }
                if (choice.action !== 'enter') return 0;
                robot = items[choice.index].entry;
                remembered.robots = robot.id;
                level = 'agents';
                continue;
            }
            if (level === 'agents') {
                const header = { ...supervisionTabs(mode), title: [`Coding sessions — ${folder}`,
                    `Robot ${robot.name} › choose a coding agent`] };
                let listed;
                try { listed = await menu.busy(header, () => api('agents', { robot: robot.id })); }
                catch (error) { status = failure(error); level = 'robots'; continue; }
                const names = listed.codingAgents || [];
                if (!names.length) { status = `Robot ${robot.name} has no coding agent enabled.`; level = 'robots'; continue; }
                const items = names.map(name => ({ label: name, detail: name === listed.active ? 'active' : '' }));
                const preferred = remembered.agents && names.includes(remembered.agents) ? remembered.agents : listed.active;
                const choice = await menu.select({ ...header, items, status,
                    help: '↑/↓ select · Enter choose · Backspace robots · Shift+Tab supervised · q quit' },
                { selected: Math.max(0, names.indexOf(preferred)) });
                status = '';
                if (choice.action === 'tab') { mode = nextSessionTab(mode, choice.direction); supervisedState.level = 'pairs'; continue; }
                if (choice.action === 'quit') return 0;
                if (choice.action === 'back') { level = 'robots'; continue; }
                codingAgent = names[choice.index];
                remembered.agents = codingAgent;
                remembered.sessions = 0;
                level = 'launch';
            }
            const header = { ...supervisionTabs(mode), title: [`Coding sessions — ${folder}`, 'Choose a session'] };
            let item = { kind: 'new' };
            if (level !== 'launch') {
                let items;
                const load = async () => {
                    const result = await client.json('POST', '/webtty/coding-sessions', { action: 'overview', dir: directory });
                    const recent = result.timerClosures?.[0];
                    return { items: folderSessionItems(result, now()),
                        ...(recent && !status ? { status: `Last timer stop: ${recent.reason.replaceAll('_', ' ')}${recent.state === 'cleanup_failed' ? '; cleanup could not be confirmed' : ''}.` } : {}) };
                };
                try {
                    const result = await menu.busy(header, load);
                    items = result.items;
                    status = result.status || status;
                } catch (error) { status = failure(error); items = [{ kind: 'new', label: '+ New session' }]; }
                const view = { ...header, items, status,
                    help: `↑/↓ select · Enter open · n new · o options · r refresh · Shift+Tab supervised · q quit · in a session: ${keyHelp}` };
                const choice = await menu.select(view, { selected: remembered.sessions, itemKey: sessionItemKey,
                    refreshMs: sessionRefreshMs, load, actions: { n: 'new', o: 'options', t: 'timer', k: 'kill', delete: 'kill', r: 'refresh' } });
                status = '';
                remembered.sessions = choice.index;
                if (choice.action === 'tab') { mode = nextSessionTab(mode, choice.direction); supervisedState.level = 'pairs'; continue; }
                if (choice.action === 'quit' || choice.action === 'back') return 0;
                if (choice.action === 'refresh') continue;
                item = choice.action === 'new' ? items[0] : choice.item || items[choice.index];
                if (!item) continue;
                if (item.kind === 'closing') {
                    status = item.row.closure === 'unconfirmed'
                        ? 'The process exited, but cleanup is unconfirmed. Check Live Sessions.'
                        : 'The process exited. Waiting for cleanup to finish…';
                    continue;
                }
                if (choice.action === 'options') {
                    if (!['live', 'history'].includes(item?.kind)) { status = 'Select a session to see its options.'; continue; }
                    choice.action = await chooseSessionOption(menu, item.label, { running: item.kind === 'live' });
                    if (choice.action === 'quit') return 0;
                    if (!['timer', 'kill', 'archive'].includes(choice.action)) continue;
                }
                if (choice.action === 'archive') {
                    if (!await menu.confirm({ ...view, items: [item], selected: 0 }, 'Archive this session? Its running process will stop.')) continue;
                    const target = item.kind === 'live' ? { id: item.row.id }
                        : { id: item.session.id, robot: item.session.robotId, codingAgent: item.session.codingAgent };
                    try { await client.json('POST', '/webtty/coding-sessions', { action: 'archive', dir: directory, ...target }); status = 'Session archived.'; }
                    catch (error) { status = failure(error); }
                    continue;
                }
                if (choice.action === 'timer') {
                    if (!['live', 'history'].includes(item?.kind)) { status = 'Select a coding session to configure its timer.'; continue; }
                    const target = item.kind === 'live' ? { id: item.row.id }
                        : { id: item.session.id, robot: item.session.robotId, codingAgent: item.session.codingAgent };
                    try { if (await editCodingTimer({ menu, client, directory, ...target })) status = 'Timer settings saved.'; }
                    catch (error) { status = failure(error); }
                    continue;
                }
                if (choice.action === 'kill') {
                    if (item.kind !== 'live') { status = 'Only a running session can be killed.'; continue; }
                    if (!await menu.confirm({ ...view, items: [item], selected: 0 }, `Kill ${item.label.slice(2)}? Its conversation stays resumable.`)) continue;
                    try {
                        const result = await client.json('POST', '/webtty/coding-sessions', { action: 'kill', dir: directory, id: item.row.id });
                        status = result.alreadyStopped ? 'Session already closed.' : 'Session killed.';
                    }
                    catch (error) { status = failure(error); }
                    continue;
                }
                if (item.kind === 'new') { level = 'robots'; continue; }
                const entry = item.row || item.session;
                robot = { id: entry.robotId, name: entry.robotName || entry.robotId };
                codingAgent = entry.codingAgent;
            }
            level = 'sessions';
            let terminal;
            try {
                terminal = await menu.busy({ ...header, status: item.kind === 'live' ? 'Attaching…' : 'Starting…' }, async () => {
                    if (item.kind === 'live') return attachSessionTerminal(client, item.row, { output });
                    const handoff = await client.json('POST', '/webtty/coding-sessions', { action: 'launch', surface: 'terminal',
                        dir: directory, robot: robot.id, codingAgent, resume: item.kind === 'history' ? item.session.id : null });
                    const attached = await client.json('POST', '/webtty/attachments', { attach: handoff.attach, ...terminalDimensions(output) });
                    return { sessionId: attached.session.id, viewId: attached.view.id };
                });
            } catch (error) {
                await showCodingInterfaceConflict(menu, error);
                status = failure(error); continue;
            }
            menu.close();
            errorOutput.write(`\r\n${codingAgent} for robot ${robot.name} in ${folder}. ${keyHelp}; `
                + 'it is also in Explorer > Live Sessions.\r\n');
            const result = await createRelay({ client, ...terminal, input, output }).run();
            if (RELAY_EXIT_REASONS.includes(result.reason)) return 0;
            status = result.error || relayStatus(result.reason);
        }
    } finally {
        menu.close();
        supervised.stop();
    }
}
