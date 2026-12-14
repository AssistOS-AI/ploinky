const fail = message => Object.assign(new Error(message), { code: 'CODING_SESSIONS_PRESENTATION' });

// Only the signed provider can describe the immutable execution mode of a launch.
// The cache belongs to this process instance; clients cannot register or overwrite it.
export async function requireCodingSurface(manager, req, routePlan, session, surface) {
    if (!['terminal', 'webchat'].includes(surface)) throw fail('Invalid coding session interface.');
    const profile = session.profile?.id?.match(/^([A-Za-z0-9_-]+)\.default\.([A-Za-z0-9_-]+)\.p-([a-f0-9-]{36})$/u);
    if (!profile) return;
    if (!session.codingPresentation) {
        const result = await manager.homeProfiles.callCodingSession({ req, routePlan,
            providerName: session.profile.provider, operation: 'presentation', body: {
                robot: profile[1], codingAgent: profile[2], directory: session.cwdRelative, observationId: profile[3],
            } });
        if (result?.ok !== true || !['terminal', 'webchat'].includes(result.surface)
            || typeof result.simultaneousViews !== 'boolean') throw fail('The coding agent did not confirm its session interface.');
        session.codingPresentation = Object.freeze({ surface: result.surface, simultaneousViews: result.simultaneousViews });
    }
    const current = session.codingPresentation;
    if (current.simultaneousViews || current.surface === surface) return;
    const source = current.surface === 'terminal' ? 'Terminal' : 'WebChat';
    const destination = surface === 'terminal' ? 'Terminal' : 'WebChat';
    throw Object.assign(new Error(`This conversation is already open in ${source}. Kill its session in ${source} or Explorer → Live Sessions, then reopen it in ${destination}. Closing the tab or detaching does not stop the session.`), {
        code: 'CODING_SESSIONS_INTERFACE_CONFLICT', conflict: { terminalId: session.id, surface: current.surface,
            link: { conversation: session.codingNativeSessionId || `pending-${profile[3]}`,
                robot: profile[1], agent: profile[2], dir: session.cwdRelative } },
    });
}

export function codingSurfaceError(error) {
    return { ok: false, error: error.code, message: error.message,
        ...(error.code === 'CODING_SESSIONS_INTERFACE_CONFLICT' && /^[A-Za-z0-9_-]{32}$/u.test(error.conflict?.terminalId || '')
            && ['terminal', 'webchat'].includes(error.conflict?.surface) ? { conflict: error.conflict } : {}) };
}
