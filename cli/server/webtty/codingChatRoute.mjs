// Keep Copilot's existing /webchat query protocol separate from native sessions.
export function isCodingChatPage(url) {
    return ['/webchat', '/webchat/', '/webchat/index.html'].includes(url.pathname)
        && url.searchParams.get('mode') === 'coding';
}
