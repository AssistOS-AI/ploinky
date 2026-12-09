import { savedSessionMatchesLive } from './codingSessionMetadata.mjs';

const label = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 512) : '';

export async function resolveCodingChatHeader({ session, state, profile, dir, api }) {
    if (Date.now() < (state.nextHeaderRead || 0)) return;
    state.nextHeaderRead = Date.now() + 15000;
    const [robots, index] = await Promise.allSettled([api('robots', {}), api('index', { directory: dir })]);
    const robot = robots.status === 'fulfilled' && robots.value.robots?.find(row => row.id === profile[1]);
    const saved = index.status === 'fulfilled' && index.value.sessions?.find(row => savedSessionMatchesLive(row, {
        profileId: session.profile.id, nativeSessionId: session.codingNativeSessionId || state.link?.conversation,
    }));
    state.robotName = label(robot?.name) || label(saved?.robotName) || state.robotName || profile[1];
    if (saved) state.title = saved.title !== saved.id ? label(saved.title) : '';
    state.createdAt = saved?.createdAt || state.createdAt || session.createdAt;
}
