import type { DB } from './db.js';

export const RANGES: Record<string, number> = { '1h': 3600e3, '6h': 6 * 3600e3, '24h': 24 * 3600e3, '7d': 7 * 86400e3 };
export const STEPS = [1, 5, 15, 60];
const MIN_GAP = 55000; // one stored sample per series per minute
export const RETENTION_MS = 7 * 86400e3;

export interface Point { t: number; cpu: number; mem: number }

export class History {
  private last = new Map<string, number>();
  private sids = new Map<string, number>();
  constructor(private db: DB) {}

  private sid(kind: string, ref: string): number {
    const k = `${kind}|${ref}`;
    let id = this.sids.get(k);
    if (id === undefined) {
      this.db.prepare('INSERT OR IGNORE INTO series(kind, ref) VALUES(?, ?)').run(kind, ref);
      id = (this.db.prepare('SELECT id FROM series WHERE kind = ? AND ref = ?').get(kind, ref) as { id: number }).id;
      this.sids.set(k, id);
    }
    return id;
  }

  /** kind 'c' = container (ref host_id/name, cpu %, mem bytes), 'h' = host (ref host_id, cpu load %, mem %). */
  record(kind: 'c' | 'h', ref: string, cpu: number, mem: number, now = Date.now()): void {
    const k = `${kind}|${ref}`;
    if (now - (this.last.get(k) ?? 0) < MIN_GAP) return;
    this.last.set(k, now);
    this.db.prepare('INSERT OR REPLACE INTO metrics(sid, ts, cpu, mem) VALUES(?,?,?,?)').run(this.sid(kind, ref), now, cpu, mem);
  }

  query(kind: 'c' | 'h', ref: string, range: string, maxPoints = 240, now = Date.now(), stepMin?: number): Point[] {
    const span = RANGES[range] ?? RANGES['24h']!;
    const bucket = stepMin ? stepMin * 60000 : Math.max(60000, Math.ceil(span / maxPoints / 60000) * 60000);
    return (this.db.prepare(`SELECT (m.ts / CAST(? AS INTEGER)) * CAST(? AS INTEGER) t, AVG(m.cpu) cpu, AVG(m.mem) mem
      FROM metrics m JOIN series s ON s.id = m.sid WHERE s.kind = ? AND s.ref = ? AND m.ts > ? GROUP BY t ORDER BY t`)
      .all(bucket, bucket, kind, ref, now - span) as Point[]).map(p => ({ t: p.t, cpu: Math.round(p.cpu * 10) / 10, mem: Math.round(p.mem) }));
  }

  /** Average of every host's CPU and memory samples per time bucket, for the fleet trend on the Overview. */
  fleet(range: string, maxPoints = 240, now = Date.now()): Point[] {
    const span = RANGES[range] ?? RANGES['24h']!;
    const bucket = Math.max(60000, Math.ceil(span / maxPoints / 60000) * 60000);
    return (this.db.prepare(`SELECT (m.ts / CAST(? AS INTEGER)) * CAST(? AS INTEGER) t, AVG(m.cpu) cpu, AVG(m.mem) mem
      FROM metrics m JOIN series s ON s.id = m.sid WHERE s.kind = 'h' AND m.ts > ? GROUP BY t ORDER BY t`)
      .all(bucket, bucket, now - span) as Point[]).map(p => ({ t: p.t, cpu: Math.round(p.cpu * 10) / 10, mem: Math.round(p.mem) }));
  }

  /** Drop series of removed hosts or containers (cascade deletes their samples). */
  forgetHost(hostId: string): void {
    this.db.prepare("DELETE FROM series WHERE (kind = 'h' AND ref = ?) OR (kind = 'c' AND substr(ref, 1, ?) = ?)").run(hostId, hostId.length + 1, `${hostId}/`);
    this.sids.clear(); this.last.clear();
  }

  prune(now = Date.now()): void {
    this.db.prepare('DELETE FROM metrics WHERE ts < ?').run(now - RETENTION_MS);
    this.db.prepare('DELETE FROM series WHERE NOT EXISTS (SELECT 1 FROM metrics m WHERE m.sid = series.id)').run();
    this.sids.clear();
    if (this.last.size > 5000) this.last.clear();
  }
}
