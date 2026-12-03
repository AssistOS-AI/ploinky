// Native answer parsing belongs to the provider's coding-agent library. This transport never interprets PTY
// bytes or native storage. Every callback is tied to the active timer generation and immutable route lease.
export async function prepareTimerObservation(manager, record, prompt, current, onAnswer, onError) {
    const { session, routePlan } = record;
    const [robot, , codingAgent, launch = ''] = session.profile.id.split('.');
    const observationId = launch.startsWith('p-') ? launch.slice(2) : null;
    if (!observationId) throw new Error('Reopen this coding session to enable native answer observation');
    const call = (cursor, text) => {
        if (!current() || !routePlan.lease.isCurrent() || routePlan.lease.commit() !== true
            || session.closed || session.closing || manager.sessions.get(session.id) !== session) {
            throw new Error('Native observation session is no longer available');
        }
        return manager.homeProfiles.callCodingSession({ req: record.identity, routePlan,
            providerName: session.profile.provider, operation: 'observe', body: {
                robot, codingAgent, directory: session.cwdRelative, observationId, cursor, prompt: text,
            } });
    };
    const { cursor } = await call(null, null);
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Native observation is unavailable');
    let handle;
    let cancelled = false;
    const stop = () => { cancelled = true; clearTimeout(handle); };
    const poll = async () => {
        if (cancelled || !current()) return;
        try {
            const result = await call(cursor, prompt);
            if (cancelled || !current()) return;
            if (result.error) { stop(); onError(); return; }
            if (['YES', 'NO'].includes(result.answer)) {
                stop();
                if (typeof result.nativeSessionId === 'string') manager.codingTimers.bind(record, result.nativeSessionId, false);
                onAnswer(result.answer); return;
            }
        } catch { if (!cancelled && current()) { stop(); onError(); } return; }
        handle = setTimeout(poll, 1000); handle.unref?.();
    };
    return { stop, start() { if (!cancelled && current()) void poll(); } };
}
