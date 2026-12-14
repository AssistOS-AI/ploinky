// Poll only the read-only readiness endpoint. Never retry a session launch.
export async function waitForCodingSessionReadiness({ client, menu, folder, refreshMs = 1000 }) {
    const header = { title: [`Coding sessions — ${folder}`], items: [], help: 'Waiting automatically · q quit' };
    const read = async () => {
        try {
            const state = await client.json('GET', '/webtty/coding-sessions/readiness');
            if (state?.ok !== true || typeof state.ready !== 'boolean') throw new Error('Invalid coding-session readiness response.');
            return state;
        } catch (error) {
            if ([502, 503, 504].includes(error.status) || ['ECONNREFUSED', 'ECONNRESET', 'ROUTER_TIMEOUT'].includes(error.code)) {
                return { ready: false, message: 'Waiting for the Ploinky Router and coding-session services…' };
            }
            throw error;
        }
    };
    const initial = await menu.busy({ ...header, status: 'Checking coding-session services…' }, read);
    if (initial.ready) return true;
    const controller = new AbortController();
    let ready = false, failure;
    await menu.select({ ...header, status: initial.message || 'Preparing coding-session services…' }, {
        signal: controller.signal, refreshMs,
        load: async () => {
            try {
                const state = await read();
                ready = state.ready;
                if (ready) controller.abort();
                return { status: state.message || 'Preparing coding-session services…' };
            } catch (error) { failure = error; controller.abort(); }
        },
    });
    if (failure) throw failure;
    return ready;
}
