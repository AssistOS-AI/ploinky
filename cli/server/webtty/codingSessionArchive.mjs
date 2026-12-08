import { conversationKey, savedSessionHasId, savedSessionMatchesLive } from './codingSessionMetadata.mjs';

const nativeId = row => row.nativeSessionId || row.profileId?.split('.')[3]?.match(/^[rn]-(.+)$/u)?.[1];
const snapshot = entry => Object.fromEntries(['id', 'robotId', 'robotName', 'codingAgent', 'title', 'createdAt', 'updatedAt', 'lastUsedBy', 'lastUsedAt']
    .filter(key => entry[key] !== undefined).map(key => [key, entry[key]]));

export async function archiveConversation({ manager, req, routePlan, body, dir, provider, api, live, metadata, kill }) {
    const saved = 'robot' in body;
    const running = (await live()).filter(row => row.cwd === dir && row.profileProvider === provider);
    const index = await api('index', { directory: dir });
    let entry = saved ? index.sessions?.find(row => row.id === body.id && row.robotId === body.robot && row.codingAgent === body.codingAgent) : null;
    const selected = saved ? null : running.find(row => row.id === body.id);
    if (saved ? !entry : !selected) throw new Error('This coding session is no longer available. Refresh the list.');
    entry ||= index.sessions?.find(row => savedSessionMatchesLive(row, selected));
    const [robotId, , codingAgent] = selected?.profileId?.split('.') || [body.robot, '', body.codingAgent];
    if (!robotId || !codingAgent) throw new Error('Invalid coding session profile.');
    const group = running.filter(row => row.profileId?.split('.')[0] === robotId && row.profileId?.split('.')[2] === codingAgent);
    const records = group.map(row => manager.codingTimers.records?.get(row.id)).filter(Boolean);
    for (const record of records) await manager.codingTimers.remember(record).catch(() => {});
    const resolvedId = row => row && (manager.codingTimers.records?.get(row.id)?.nativeId || nativeId(row)
        || index.sessions?.find(entry => savedSessionMatchesLive(entry, row))?.id);
    let id = entry?.id || resolvedId(selected);
    if (saved && group.some(row => !resolvedId(row))) {
        throw new Error('A running conversation is still being identified. Select its running session to archive it.');
    }
    const targets = running.filter(row => row.id === selected?.id || row.profileId?.startsWith(`${robotId}.default.${codingAgent}.`)
        && id && (resolvedId(row) === id || entry && savedSessionMatchesLive(entry, row)));
    // Validate every process before stopping any of them, including duplicate views of a conversation.
    for (const row of targets) if (!await manager.authorize(req, routePlan, row.id, 'control')) throw new Error('Coding session is unavailable.');
    const stoppedRecords = records.filter(record => targets.some(row => row.id === record.session.id));
    let historySaved = true;
    for (const row of targets) {
        const session = manager.sessions.get(row.id);
        const result = await kill(row.id);
        if (manager.sessions.has(row.id) || session?.tombstone && session.tombstone.closure !== 'proven') throw new Error('Session cleanup could not be confirmed. Refresh and retry.');
        historySaved = historySaved && result.historySaved;
    }
    for (const record of stoppedRecords) await manager.codingTimers.remember(record).catch(() => {});
    id ||= stoppedRecords.find(record => record.nativeId)?.nativeId;
    const refreshed = await api('index', { directory: dir }).catch(() => index);
    entry = refreshed.sessions?.find(row => savedSessionHasId(row, id) && row.robotId === robotId && row.codingAgent === codingAgent) || entry;
    id = entry?.id || id;
    const key = conversationKey(provider, dir, { robotId, codingAgent, id: id || selected.id });
    const lastUse = metadata.read()[key] || {};
    if (!routePlan.lease.isCurrent() || routePlan.lease.commit() !== true) throw new Error('Routing changed. Refresh and retry.');
    metadata.put(key, { provider, directory: dir, archivedAt: Date.now(), kind: 'session',
        snapshot: { ...snapshot(entry || { id: id || selected.id, robotId, codingAgent, createdAt: selected.startedAt || selected.createdAt }),
            lastUsedBy: lastUse.lastUsedBy || selected?.lastUsedBy || selected?.ownerLabel || '',
            resumable: Boolean(id) },
    });
    return { ok: true, historySaved };
}
