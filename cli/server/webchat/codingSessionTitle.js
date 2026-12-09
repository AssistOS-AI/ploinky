// Keep the temporary title consistent with Explorer's session list, in the viewer's timezone.
export function codingSessionTitle(entry) {
    const title = String(entry.title || '').trim();
    if (title && title !== entry.id && !/^(untitled conversation|new session)$/iu.test(title)) return title;
    const timestamp = entry.createdAt || entry.startedAt || entry.updatedAt;
    if (!Number.isFinite(timestamp) || timestamp <= 0) return 'New session';
    const date = new Date(timestamp);
    return `${new Intl.DateTimeFormat('ro-RO', { day: 'numeric', month: 'long' }).format(date)} ${new Intl.DateTimeFormat('ro-RO', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)}`;
}
