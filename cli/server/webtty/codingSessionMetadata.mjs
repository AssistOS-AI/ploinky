import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { timerKey } from './codingTimerStore.mjs';

export const conversationKey = (provider, dir, entry) => timerKey(provider, dir, entry.robotId, entry.codingAgent, entry.id);
export const pairMetadataKey = (provider, dir, id) => timerKey('pair', provider, dir, id);
export const savedSessionHasId = (entry, id) => entry.id === id || entry.aliases?.includes(id);
export function savedSessionMatchesLive(entry, row) {
    const [robot, , agent, suffix = ''] = (row.profileId || '').split('.');
    return robot === entry.robotId && agent === entry.codingAgent
        && (savedSessionHasId(entry, row.nativeSessionId) || /^[rn]-/u.test(suffix) && savedSessionHasId(entry, suffix.slice(2))
            || suffix.startsWith('p-') && entry.launchIds?.includes(suffix.slice(2)));
}
const cleanName = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 128) : '';

// Archive snapshots survive catalog loss and Router restarts. Reads never create state.
export class CodingSessionMetadata {
    constructor(workspaceRoot) {
        this.root = path.join(workspaceRoot, '.ploinky');
        this.file = path.join(this.root, 'coding-session-metadata.json');
    }
    read() {
        let fd;
        try {
            if (!fs.lstatSync(this.root).isDirectory() || fs.realpathSync(this.root) !== this.root) throw new Error('Invalid coding session state directory');
            fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('Invalid coding session metadata file');
            const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
            if (value?.version !== 1 || !value.entries || typeof value.entries !== 'object' || Array.isArray(value.entries)) throw new Error('Invalid coding session metadata');
            return value.entries;
        } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
        finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    update(change) {
        const entries = this.read();
        change(entries);
        fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
        if (fs.realpathSync(this.root) !== this.root) throw new Error('Invalid coding session state directory');
        const temporary = `${this.file}.${randomUUID()}.tmp`;
        try {
            fs.writeFileSync(temporary, JSON.stringify({ version: 1, entries }), { mode: 0o600, flag: 'wx' });
            fs.renameSync(temporary, this.file);
        } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    }
    put(key, patch) { this.update(entries => { entries[key] = { ...entries[key], ...patch }; }); }
    sessionKey(session, nativeId = null) {
        const [robotId, , codingAgent, suffix = ''] = session.profile.id.split('.');
        return conversationKey(session.profile.provider, session.cwdRelative, {
            robotId, codingAgent, id: nativeId || session.codingSessionId || (/^[rn]-/u.test(suffix) ? suffix.slice(2) : session.id),
        });
    }
    used(session, req, nativeId = null, force = true) {
        const name = cleanName(req?.user?.displayName) || cleanName(req?.user?.name) || cleanName(req?.user?.username);
        if (!session?.profile || session.profile.id.split('.').length < 3 || !name) return;
        if (!force && session.lastUsedBy === name) return;
        session.lastUsedBy = name;
        session.lastUsedAt = Date.now();
        this.put(this.sessionKey(session, nativeId || session.codingNativeSessionId), { lastUsedBy: name, lastUsedAt: session.lastUsedAt });
    }
    bind(session, nativeId) {
        const from = this.sessionKey(session), to = this.sessionKey(session, nativeId);
        if (from === to) return;
        this.update(entries => {
            const previous = entries[from];
            if (!previous) return;
            const current = entries[to] || {};
            entries[to] = { ...previous, ...current,
                ...(previous.lastUsedAt > (current.lastUsedAt || 0) ? { lastUsedBy: previous.lastUsedBy, lastUsedAt: previous.lastUsedAt } : {}),
                ...(previous.archivedAt ? { archivedAt: previous.archivedAt,
                    snapshot: { ...previous.snapshot, id: nativeId, resumable: true } } : {}),
            };
            delete entries[from];
        });
    }
}
