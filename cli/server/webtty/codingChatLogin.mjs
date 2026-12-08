import { findHomeProfileProvider } from './homeProfileProvider.mjs';

const loginError = message => Object.assign(new Error(message), { code: 'CODING_SESSIONS_LOGIN' });

// Login uses the provider's plain native-agent profile, never a conversation launch.
export async function openCodingLogin({ manager, req, routePlan, profile, dir, provider, api, authorize }) {
    try { return await openLogin({ manager, req, routePlan, profile, dir, provider, api, authorize }); }
    catch (error) {
        if (error.code === 'CODING_SESSIONS_LOGIN' || error.code === 'CODING_SESSIONS_CHAT'
            || ['WEBTTY_AUTH_INVALID', 'WEBTTY_AUTH_SESSION_REQUIRED', 'WEBTTY_ADMIN_REQUIRED', 'WEBTTY_OWNER_REQUIRED'].includes(error.code)) throw error;
        throw loginError(error.category === 'timeout'
            ? 'The sign-in terminal is still preparing. Wait a moment and try Sign in required again.'
            : 'Could not open the sign-in terminal. Try Sign in required again.');
    }
}

async function openLogin({ manager, req, routePlan, profile, dir, provider, api, authorize }) {
    const owner = findHomeProfileProvider(routePlan.snapshot, provider);
    if (!owner) throw loginError('The sign-in terminal provider is unavailable. Try again when it is ready.');
    const prepared = await api('login', { robot: profile[1], codingAgent: profile[2], directory: dir });
    await authorize();
    const expected = `${profile[1]}.default.${profile[2]}`;
    if (prepared?.ok !== true || prepared.id !== expected || typeof prepared.root !== 'string' || !prepared.root) {
        throw loginError('The agent could not prepare its sign-in terminal. Try again.');
    }
    const discovery = await manager.discoverTargets({ req, routePlan, directory: prepared.root,
        profile: { provider, id: expected } });
    const targets = discovery.targets.filter(row => row.kind === 'agent' && row.access === 'rw'
        && row.detail === `${owner.repoName}/${owner.agentName}` && row.launch);
    let created;
    try {
        if (targets.length !== 1 || discovery.profile?.provider !== provider || discovery.profile?.id !== expected
            || discovery.directory !== prepared.root) throw loginError('No unique sign-in terminal is available for this robot. Try again.');
        await authorize();
        created = await manager.create({ req, routePlan, launch: targets[0].launch, cols: 120, rows: 36, closePolicy: 'stop' });
        const login = manager.sessions.get(created.id);
        // Plain robot profiles also serve ordinary terminals. This launch is
        // only for authentication and must never submit a session-timer prompt.
        manager.codingTimers?.ended?.(login);
        delete login.codingTimer;
        login.stopOnClose = true;
        manager.armPendingStop(login, login.views.get(created.view.id).seq);
        await authorize();
        return { ok: true, terminalId: created.id, ...(await manager.createAttachToken({ req, routePlan, id: created.id })) };
    } catch (error) {
        if (created) await manager.closeAuthorized(req, routePlan, created.id).catch(() => {});
        throw error;
    } finally { await manager.cancelTargetDiscovery({ req, routePlan, id: discovery.id }).catch(() => {}); }
}
