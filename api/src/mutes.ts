import type { DB } from './db.js';

export type MuteScope = 'host' | 'stack' | 'container';
export interface Mute { id: number; scope: MuteScope; hostId: string; hostName?: string; target: string | null; reason: string; startsAt: number; endsAt: number; createdAt: number }
export interface MuteSubject { hostId: string; target: string; stack: string | null; type: string }

/** Does an active mute cover this incident? Host mutes cover everything on the host, stack mutes every incident in the stack, container mutes only that container. */
export function isMuted(mutes: Mute[], d: MuteSubject, now = Date.now()): boolean {
  const stackLevel = d.type === 'Stack down' || d.type === 'Stack degraded';
  for (const m of mutes) {
    if (now < m.startsAt || now >= m.endsAt || m.hostId !== d.hostId) continue;
    if (m.scope === 'host') return true;
    if (m.scope === 'stack' && d.stack === m.target) return true;
    if (m.scope === 'container' && !stackLevel && d.type !== 'Host unreachable' && d.target === m.target) return true;
  }
  return false;
}

interface Row { id: number; scope: MuteScope; host_id: string; host_name: string | null; target: string | null; reason: string; starts_at: number; ends_at: number; created_at: number }
const map = (r: Row): Mute => ({ id: r.id, scope: r.scope, hostId: r.host_id, hostName: r.host_name ?? undefined, target: r.target, reason: r.reason, startsAt: r.starts_at, endsAt: r.ends_at, createdAt: r.created_at });

/** Mutes that have not ended yet (active or scheduled). */
export function listMutes(db: DB, now = Date.now()): Mute[] {
  return (db.prepare('SELECT m.*, h.name host_name FROM mutes m LEFT JOIN hosts h ON h.id = m.host_id WHERE m.ends_at > ? ORDER BY m.ends_at').all(now) as Row[]).map(map);
}

export function addMute(db: DB, m: { scope: MuteScope; hostId: string; target: string | null; reason: string; startsAt: number; endsAt: number }): number {
  const r = db.prepare('INSERT INTO mutes(scope, host_id, target, reason, starts_at, ends_at, created_at) VALUES(?,?,?,?,?,?,?)')
    .run(m.scope, m.hostId, m.target, m.reason, m.startsAt, m.endsAt, Date.now());
  return Number(r.lastInsertRowid);
}

export const removeMute = (db: DB, id: number): Mute | null => {
  const r = db.prepare('SELECT m.*, h.name host_name FROM mutes m LEFT JOIN hosts h ON h.id = m.host_id WHERE m.id = ?').get(id) as Row | undefined;
  if (!r) return null;
  db.prepare('DELETE FROM mutes WHERE id = ?').run(id);
  return map(r);
};

export const purgeMutes = (db: DB, now = Date.now()): void => { db.prepare('DELETE FROM mutes WHERE ends_at < ?').run(now - 86400000); };
