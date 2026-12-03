import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { timerSettings } from '../../utils/codingSessionTimer.mjs';

export const timerKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// Router-private state, shared by browser and CLI. Never follow workspace-controlled state symlinks.
export class CodingTimerStore {
    constructor(workspaceRoot) { this.root = path.join(workspaceRoot, '.ploinky'); this.file = path.join(this.root, 'coding-session-timers.json'); }
    read() {
        if (!fs.existsSync(this.root)) fs.mkdirSync(this.root, { mode: 0o700 });
        if (!fs.lstatSync(this.root).isDirectory() || fs.realpathSync(this.root) !== this.root) throw new Error('Invalid timer state directory');
        let fd;
        try {
            fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Invalid timer state file');
            const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
            if (value?.version !== 1 || !value.entries || typeof value.entries !== 'object' || Array.isArray(value.entries)) throw new Error('Invalid timer state');
            return value.entries;
        } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
        finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    get(key) { const entry = this.read()[key]; return entry ? { ...entry, settings: timerSettings(entry.settings) } : null; }
    put(key, value) {
        if (!/^[a-f0-9]{64}$/u.test(key)) throw new Error('Invalid timer key');
        const entries = this.read();
        entries[key] = { ...value, settings: timerSettings(value.settings), updatedAt: Date.now() };
        const retained = Object.fromEntries(Object.entries(entries).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, 1000));
        const temporary = `${this.file}.${randomUUID()}.tmp`;
        try {
            fs.writeFileSync(temporary, JSON.stringify({ version: 1, entries: retained }), { mode: 0o600, flag: 'wx' });
            fs.renameSync(temporary, this.file);
        } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    }
}
