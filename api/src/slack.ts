import { config } from './config.js';
import { decrypt, encrypt } from './crypto.js';
import { getSetting, setSetting, type DB } from './db.js';

export interface SlackMessage {
  color: 'danger' | 'warning' | 'good' | '#9ca3af';
  title: string;
  fields: { title: string; value: string; short?: boolean }[];
  text?: string;
  link?: string;
}

export function getWebhook(db: DB): string | undefined {
  const enc = getSetting<string | null>(db, 'slackWebhookEnc', null);
  if (enc) { try { return decrypt(enc); } catch { /* fallthrough */ } }
  return config.slackWebhookDefault;
}

export function setWebhook(db: DB, url: string): void {
  setSetting(db, 'slackWebhookEnc', encrypt(url));
}

export function validWebhook(url: string): boolean {
  try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'hooks.slack.com'; } catch { return false; }
}

/** The Slack attachments payload, also accepted by Mattermost and Rocket.Chat incoming webhooks. */
export function slackBody(m: SlackMessage): unknown {
  return {
    attachments: [{
      color: m.color, fallback: m.title, title: m.title, title_link: m.link || undefined,
      text: m.text, fields: m.fields, footer: 'Container Manager', ts: Math.floor(Date.now() / 1000), mrkdwn_in: ['text'],
    }],
  };
}

export async function sendSlack(db: DB, m: SlackMessage): Promise<{ ok: boolean; error?: string }> {
  const url = getWebhook(db);
  if (!url) return { ok: false, error: 'No Slack webhook configured' };
  if (!validWebhook(url)) return { ok: false, error: 'Webhook must be an https://hooks.slack.com URL' };
  const body = slackBody(m);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    if (!r.ok) return { ok: false, error: `Slack responded ${r.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
