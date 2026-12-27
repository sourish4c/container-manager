import type { DB } from './db.js';

export type Category =
  | 'terminal'
  | 'backup'
  | 'update'
  | 'edit'
  | 'cleanup'
  | 'power'
  | 'mute'
  | 'token'
  | 'auth'
  | 'webhook'
  | 'automation';

export const CATEGORIES: Category[] = [
  'terminal',
  'backup',
  'update',
  'edit',
  'cleanup',
  'power',
  'mute',
  'token',
  'auth',
  'webhook',
  'automation',
];

export function actorFromMessage(message: string): string | null {
  if (!message) return null;
  // Match "by (\S+) \((?:UI|API|web|token|Automation)\)" or "by (\S+) failed" or "by (\S+):" or "by (\S+),"
  const m1 = /by\s+(\S+)\s+\((?:UI|API|web|token|Automation)\)/i.exec(message);
  if (m1) return m1[1];
  const m2 = /by\s+(\S+)\s+failed/i.exec(message);
  if (m2) return m2[1];
  const m3 = /by\s+(\S+)(?::|\s|,|$)/i.exec(message);
  if (m3) return m3[1];
  return null;
}

export function classify(message: string, type?: string): Category | null {
  if (type === 'mute' || type === 'unmute') return 'mute';
  if (!message) return null;

  // login events
  if (/^successful login/i.test(message) || /^login by /i.test(message) || /^failed login/i.test(message)) {
    return 'auth';
  }
  if (/^token created/i.test(message) || /^token revoked/i.test(message) || /^api token /i.test(message)) {
    return 'token';
  }
  if (/^webhook /i.test(message)) return 'webhook';
  if (/^automation /i.test(message)) return 'automation';

  // terminal
  if (/^terminal (.*)opened by /i.test(message) || /^terminal closed/i.test(message) || /^terminal /i.test(message)) {
    return 'terminal';
  }

  // backup
  if (/^volume backup /i.test(message) || /^database backup /i.test(message) || /^database restore /i.test(message)) {
    return 'backup';
  }

  // cleanup
  if (/^(?:cluster )?cleanup by /i.test(message) || /^(?:kube )?gc started by /i.test(message)) {
    return 'cleanup';
  }

  // update
  if (/^(?:stack )?(?:pull and )?update/i.test(message)) {
    return 'update';
  }

  // edit
  if (
    /^host settings changed/i.test(message) ||
    /^cluster settings changed/i.test(message) ||
    /^pinned SSH host key reset/i.test(message) ||
    /^compose edit /i.test(message) ||
    /^stack (?:compose )?edited/i.test(message) ||
    /^host tag /i.test(message) ||
    /^stack redeployed by .* after compose edit/i.test(message) ||
    /^onboarding script written /i.test(message) ||
    /^alert settings changed/i.test(message) ||
    /^registry credentials changed/i.test(message) ||
    /^env edited by /i.test(message)
  ) {
    return 'edit';
  }

  // power
  if (
    /^(?:restart|start|stop) by /i.test(message) ||
    /^stack (?:restart|start|stop) by /i.test(message) ||
    /^(?:deployment|statefulset|daemonset) restart .* by /i.test(message) ||
    /^scale .* by /i.test(message) ||
    /^pod deleted by /i.test(message)
  ) {
    return 'power';
  }

  if (type === 'mute' || type === 'unmute' || /muted for /i.test(message) || /mute removed/i.test(message)) {
    return 'mute';
  }

  // Has "by <actor>" pattern? Check if it fits other actions
  if (actorFromMessage(message)) {
    // If it has by <actor>, but didn't match the specific prefixes above, check substrings
    if (/\b(restart|start|stop|scale|pod deleted)\b/i.test(message)) return 'power';
    if (/\b(update|pull)\b/i.test(message)) return 'update';
    if (/\b(cleanup|gc)\b/i.test(message)) return 'cleanup';
    if (/\b(backup|restore)\b/i.test(message)) return 'backup';
    if (/\b(compose|settings|onboard|env)\b/i.test(message)) return 'edit';
  }

  return null;
}

export function migrateEvents(db: DB): void {
  const cols = (db.prepare("SELECT name FROM pragma_table_info('events')").all() as { name: string }[]).map(c => c.name);
  if (!cols.includes('actor')) {
    db.exec('ALTER TABLE events ADD COLUMN actor TEXT');
  }
  if (!cols.includes('category')) {
    db.exec('ALTER TABLE events ADD COLUMN category TEXT');
  }

  db.exec('CREATE INDEX IF NOT EXISTS idx_events_category_ts ON events(category, ts)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_actor_ts ON events(actor, ts)');

  // Backfill existing rows where category IS NULL AND type IN ('action','action-failed','mute','unmute')
  const rows = db.prepare(`
    SELECT id, type, message FROM events
    WHERE category IS NULL AND type IN ('action', 'action-failed', 'mute', 'unmute')
  `).all() as { id: number; type: string; message: string }[];

  if (rows.length > 0) {
    db.transaction(() => {
      const stmt = db.prepare('UPDATE events SET actor = ?, category = ? WHERE id = ?');
      for (const r of rows) {
        const cat = classify(r.message, r.type);
        if (!cat) continue;
        const actor = actorFromMessage(r.message);
        stmt.run(actor, cat, r.id);
      }
    })();
  }

  // An early build stored the pseudo host id 'local' on login and token events; those events belong to no host.
  db.prepare("UPDATE events SET host_id = NULL WHERE host_id = 'local'").run();

  // Rows from before tokens existed that name no actor in their text (for example "host settings changed") were made by
  // the single admin session. Without an actor they would not show in the audit view. Idempotent: only touches rows with no actor.
  db.prepare(`
    UPDATE events SET actor = 'admin'
    WHERE actor IS NULL AND category IS NOT NULL AND type IN ('action', 'action-failed', 'mute', 'unmute')
  `).run();
}

export interface CsvEventRow {
  id: number;
  time_utc: string;
  host: string;
  category: string;
  actor: string;
  type: string;
  target: string;
  message: string;
}

/** RFC 4180 CSV serializer with formula injection guard and CRLF line endings. */
export function toCsv(rows: CsvEventRow[]): string {
  const headers = ['id', 'time_utc', 'host', 'category', 'actor', 'type', 'target', 'message'];
  const lines: string[] = [headers.join(',')];

  const escapeCell = (val: any): string => {
    let s = val === null || val === undefined ? '' : String(val);

    // Formula injection guard: if starts with =, +, -, @, \t, \r, prepend single quote '
    if (/^[=+\-@\t\r]/.test(s)) {
      s = `'${s}`;
    }

    // Quote if contains comma, double-quote, or newline
    if (/[",\r\n]/.test(s)) {
      s = `"${s.replace(/"/g, '""')}"`;
    }

    return s;
  };

  for (const r of rows) {
    const row = [
      escapeCell(r.id),
      escapeCell(r.time_utc),
      escapeCell(r.host),
      escapeCell(r.category),
      escapeCell(r.actor),
      escapeCell(r.type),
      escapeCell(r.target),
      escapeCell(r.message),
    ];
    lines.push(row.join(','));
  }

  return lines.join('\r\n') + '\r\n';
}
