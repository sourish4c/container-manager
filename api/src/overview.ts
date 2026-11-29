import type { DB } from './db.js';

const DAY = 86400000;

/** Containers that exited most often in the last 24 hours (docker `die` events, UI-initiated stops are not logged as events). */
export function crashes(db: DB, now = Date.now()) {
  return (db.prepare(`SELECT e.host_id, h.name host_name, e.target, COUNT(*) n, MAX(e.ts) last FROM events e JOIN hosts h ON h.id = e.host_id
    WHERE e.type = 'die' AND e.ts > ? GROUP BY e.host_id, e.target ORDER BY n DESC, last DESC LIMIT 8`).all(now - DAY) as { host_id: string; host_name: string; target: string; n: number; last: number }[])
    .map(r => ({ hostId: r.host_id, hostName: r.host_name, name: r.target, count: r.n, lastAt: r.last }));
}

/**
 * Availability over the last 7 days (or since the host was added) from 'Host unreachable' incidents.
 * Those open after three failed polls, so brief blips are not counted. Null until there are 10 minutes of history.
 */
export function availability(db: DB, now = Date.now()) {
  return (db.prepare('SELECT id, name, created_at FROM hosts ORDER BY name').all() as { id: string; name: string; created_at: number }[]).map(h => {
    const windowStart = Math.max(now - 7 * DAY, h.created_at), window = now - windowStart;
    const inc = db.prepare("SELECT opened_at, resolved_at FROM incidents WHERE host_id = ? AND type = 'Host unreachable' AND COALESCE(resolved_at, ?) > ?").all(h.id, now, windowStart) as { opened_at: number; resolved_at: number | null }[];
    const down = inc.reduce((a, i) => a + Math.max(0, (i.resolved_at ?? now) - Math.max(i.opened_at, windowStart)), 0);
    return { hostId: h.id, hostName: h.name, windowMs: window, downMs: Math.min(down, window), incidents: inc.length, pct: window < 600000 ? null : Math.round((1 - Math.min(down, window) / window) * 10000) / 100 };
  });
}
