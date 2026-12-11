import { readdir, readFile } from 'node:fs/promises';

// Linux ps uses lifetime CPU and statm's resident pages. Ignore processes that
// disappear or are inaccessible during a snapshot, as ps does.
export async function linuxProcessSnapshot({ ticks, pageSize, procRoot = '/proc', read = readFile, list = readdir }) {
  if (!(ticks > 0) || !(pageSize > 0)) throw new Error('invalid process accounting units');
  const [names, uptimeText] = await Promise.all([list(procRoot), read(`${procRoot}/uptime`, 'utf8')]);
  const uptime = Number(String(uptimeText).split(/\s+/)[0]);
  if (!Number.isFinite(uptime) || uptime <= 0) throw new Error('invalid process uptime');
  const pids = names.filter((name) => /^\d+$/.test(name));
  const rows = [];
  for (let offset = 0; offset < pids.length; offset += 32) {
    const batch = await Promise.all(pids.slice(offset, offset + 32).map(async (pid) => {
      try {
        return await Promise.all([read(`${procRoot}/${pid}/stat`, 'utf8'), read(`${procRoot}/${pid}/statm`, 'utf8')]);
      } catch (error) {
        if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return null;
        throw error;
      }
    }));
    for (const pair of batch) {
      if (!pair) continue;
      const [stat, statm] = pair;
      const end = stat.lastIndexOf(')');
      const pid = Number(stat.slice(0, stat.indexOf(' ')));
      const fields = stat.slice(end + 2).trim().split(/\s+/);
      const [ppid, user, system, started] = [fields[1], fields[11], fields[12], fields[19]].map(Number);
      const rss = Number(statm.trim().split(/\s+/)[1]);
      if (end < 0 || !Number.isInteger(pid) || ![ppid, user, system, started, rss].every(Number.isFinite)) {
        throw new Error('invalid process accounting');
      }
      const elapsed = uptime - started / ticks;
      const cpu = elapsed > 0 ? Math.floor(((user + system) / ticks / elapsed) * 1000) / 10 : 0;
      rows.push(`${pid} ${ppid} ${cpu} ${rss * pageSize / 1024}`);
    }
  }
  return rows.join('\n');
}
