const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(value);

export function codingChatLink(value) {
    if (!value || typeof value.dir !== 'string' || value.dir.length > 4096
        || /[\u0000-\u001f\u007f\\]/u.test(value.dir) || value.dir.startsWith('/')
        || value.dir.split('/').some(part => part === '.' || part === '..')) return null;
    if (identifier(value.conversation) && identifier(value.robot) && identifier(value.agent) && !value.pair) {
        return { conversation: value.conversation, robot: value.robot, agent: value.agent, dir: value.dir };
    }
    if (identifier(value.pair) && ['supervisor', 'worker'].includes(value.role) && !value.conversation) {
        return { pair: value.pair, role: value.role, dir: value.dir };
    }
    return null;
}

export function codingChatOpenRequest(link) {
    return link.pair ? { action: 'open-role', surface: 'webchat', dir: link.dir, id: link.pair, role: link.role }
        : { action: 'launch', surface: 'webchat', dir: link.dir, robot: link.robot, codingAgent: link.agent, resume: link.conversation };
}

export function codingChatUrl(link) {
    return `/webchat?${new URLSearchParams({ mode: 'coding', dir: link.dir,
        sessionId: link.pair || link.conversation,
        ...(link.pair ? { role: link.role } : { robot: link.robot, codingAgent: link.agent }),
    })}`;
}

export function codingChatLinkFromUrl(url) {
    const query = url.searchParams;
    if (query.get('mode') !== 'coding') return codingChatLink(Object.fromEntries(new URLSearchParams(url.hash.slice(1))));
    const dir = query.get('dir') || '';
    return codingChatLink(query.has('role')
        ? { pair: query.get('sessionId'), role: query.get('role'), dir }
        : { conversation: query.get('sessionId'), robot: query.get('robot'), agent: query.get('codingAgent'), dir });
}
