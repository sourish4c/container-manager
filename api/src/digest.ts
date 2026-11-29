import { getSetting, setSetting, type DB } from './db.js';
import { config } from './config.js';
import { sendSlack } from './slack.js';
import { sendWebhooks, type NotifyEvent } from './webhooks.js';

export interface DigestSettings { enabled: boolean; hour: number }
export const loadDigest = (db: DB): DigestSettings => ({ enabled: false, hour: 9, ...getSetting<Partial<DigestSettings>>(db, 'digest', {}) });
export const saveDigest = (db: DB, d: DigestSettings): void => setSetting(db, 'digest', d);

export interface DigestItem { name: string; image: string; stack: string | null; state: string }
export function collectUpdates(db: DB): { host: string; items: DigestItem[] }[] {
  const rows = db.prepare(`SELECT h.name host, c.name, c.image, c.stack, s.state FROM containers c
    JOIN hosts h ON h.id = c.host_id JOIN image_status s ON s.host_id = c.host_id AND s.ref = c.image
    WHERE s.state IN ('update-available', 'recreate-needed') ORDER BY h.name, c.name`).all() as (DigestItem & { host: string })[];
  const by = new Map<string, DigestItem[]>();
  for (const r of rows) (by.get(r.host) ?? by.set(r.host, []).get(r.host)!).push({ name: r.name, image: r.image, stack: r.stack, state: r.state });
  return [...by].map(([host, items]) => ({ host, items }));
}

export async function sendDigest(db: DB): Promise<{ sent: boolean; count: number; error?: string }> {
  const groups = collectUpdates(db);
  const count = groups.reduce((n, g) => n + g.items.length, 0);
  if (!count) return { sent: false, count };
  const line = (i: DigestItem) => `- ${i.name} (${i.image})${i.state === 'recreate-needed' ? ', new image already pulled, recreate needed' : ''}${i.stack ? `, stack ${i.stack}` : ''}`;
  const summary = groups.map(g => `${g.host}: ${g.items.map(i => i.name).join(', ')}`).join('; ');
  const text = groups.map(g => `*${g.host}*\n${g.items.slice(0, 15).map(line).join('\n')}${g.items.length > 15 ? `\n...and ${g.items.length - 15} more` : ''}`).join('\n\n');
  const title = `Image updates available: ${count} container${count === 1 ? '' : 's'}`;
  const url = config.publicUrl ? `${config.publicUrl}/#/containers?state=updates` : null;
  const message = { color: '#9ca3af' as const, title, text, fields: [], link: url ?? undefined };
  const event: NotifyEvent = {
    phase: 'digest', rule: null, severity: 'info', title, type: 'Image updates', target: `${count} container${count === 1 ? '' : 's'}`,
    host: groups.map(g => g.host).join(', '), stack: null, summary, logs: '', incidentId: null, url,
  };
  const [slack, hooks] = await Promise.all([sendSlack(db, message), sendWebhooks(db, event)]);
  const sent = slack.ok || hooks.sent > 0;
  return { sent, count, error: sent ? undefined : hooks.failed[0]?.error ?? slack.error };
}

let sending = false;
let lastFailure = 0;
const RETRY_MS = 5 * 60000;

/** Test hook: forget the in-process retry state. */
export function resetDigestState(): void { sending = false; lastFailure = 0; }

/**
 * Called every minute. The day is only marked as done once the digest actually went out (or there was
 * nothing to report), so a Slack or webhook outage at the configured hour is retried every few minutes
 * instead of losing the day.
 */
export async function digestTick(db: DB, now = new Date(), send: (db: DB) => Promise<{ sent: boolean; count: number; error?: string }> = sendDigest): Promise<'sent' | 'empty' | 'failed' | 'skipped'> {
  const d = loadDigest(db);
  if (!d.enabled || now.getHours() !== d.hour) return 'skipped';
  const day = now.toDateString();
  if (getSetting<string>(db, 'digestLastDay', '') === day) return 'skipped';
  if (sending || now.getTime() - lastFailure < RETRY_MS) return 'skipped';
  sending = true;
  try {
    const r = await send(db);
    if (r.sent || r.count === 0) {
      setSetting(db, 'digestLastDay', day);
      lastFailure = 0;
      return r.sent ? 'sent' : 'empty';
    }
    lastFailure = now.getTime();
    return 'failed';
  } catch {
    lastFailure = now.getTime();
    return 'failed';
  } finally {
    sending = false;
  }
}
