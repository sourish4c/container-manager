import crypto from 'node:crypto';
import { decrypt, encrypt } from './crypto.js';
import { resolvedHostProblem, urlHostProblem } from './network-guard.js';
import type { DB } from './db.js';
import { slackBody, type SlackMessage } from './slack.js';

/**
 * Extra notification endpoints besides Slack. A webhook stores an encrypted URL (and optional encrypted
 * headers), a payload format, a JSON template for the `custom` format, and which alert types it receives.
 */

export const MAX_WEBHOOKS = 2;
export const MAX_TEMPLATE_BYTES = 8192;
/** After this many consecutive failures an endpoint is paused for PAUSE_MS, so a dead webhook stops slowing every alert. */
export const FAILURE_THRESHOLD = 5;
export const PAUSE_MS = 15 * 60 * 1000;
export const MAX_HEADERS_BYTES = 4096;
export const MAX_HEADERS = 10;
export const SEND_TIMEOUT_MS = 10000;

export const FORMATS = ['custom', 'slack', 'discord', 'ntfy', 'gotify'] as const;
export type WebhookFormat = (typeof FORMATS)[number];

/** Alert types, matching the Slack rule toggles. `recovered` gates the "resolved" follow-up. */
export const ALERT_RULE_KEYS = ['disk', 'stopped', 'restarted', 'loop', 'stack', 'health', 'host', 'kube', 'recovered'] as const;
export type AlertRuleKey = (typeof ALERT_RULE_KEYS)[number];

export interface NotifyEvent {
  /** What happened. `test` comes from the Test button, `digest` from the daily update summary. */
  phase: 'open' | 'remind' | 'resolved' | 'digest' | 'test';
  /** Alert type key, null for digest and test. */
  rule: AlertRuleKey | null;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  type: string;
  target: string;
  host: string;
  stack: string | null;
  summary: string;
  logs: string;
  incidentId: number | null;
  url: string | null;
}

export interface WebhookRow {
  id: string;
  name: string;
  url_enc: string;
  headers_enc: string | null;
  format: WebhookFormat;
  template: string;
  rules: string;
  digest: number;
  enabled: number;
  created_at: number;
  last_sent_at: number | null;
  last_status: number | null;
  last_error: string | null;
  fail_count: number;
  paused_until: number | null;
}

export interface WebhookInput {
  name: string;
  url?: string;
  headers?: string;
  format: WebhookFormat;
  template: string;
  rules: AlertRuleKey[];
  digest: boolean;
  enabled: boolean;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const mask = (url: string): string => {
  try {
    const u = new URL(url);
    const tail = u.pathname.length > 4 ? u.pathname.slice(-4) : '';
    return `${u.protocol}//${u.host}/…${tail}`;
  } catch { return '…'; }
};

/* ---------- validation ---------- */

export function urlProblem(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'Enter a full URL, including http:// or https://'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http:// and https:// URLs are supported';
  if (u.username || u.password) return 'Do not put credentials in the URL; use a header instead';
  // Cloud metadata endpoints and link-local addresses must never be reachable through a template.
  return urlHostProblem(u.hostname, { allowLoopback: true });
}

export interface ParsedHeaders { headers: Record<string, string>; error?: string }

/** One "Name: value" per line. Rejects header injection and anything that is not a plain header line. */
export function parseHeaders(text: string): ParsedHeaders {
  const headers: Record<string, string> = {};
  if (text.includes('\r')) return { headers, error: 'Header values cannot contain line breaks' };
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length > MAX_HEADERS) return { headers, error: `At most ${MAX_HEADERS} headers` };
  if (Buffer.byteLength(text, 'utf8') > MAX_HEADERS_BYTES) return { headers, error: `Headers are limited to ${MAX_HEADERS_BYTES} bytes` };
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i <= 0) return { headers, error: `"${line.slice(0, 30)}" is not a "Name: value" header` };
    const name = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) return { headers, error: `"${name}" is not a valid header name` };
    if (/[\r\n]/.test(value)) return { headers, error: 'Header values cannot contain line breaks' };
    if (name.toLowerCase() === 'content-type') return { headers, error: 'The content type is set for you (application/json)' };
    headers[name] = value;
  }
  return { headers };
}

export function normalizeRules(value: unknown): AlertRuleKey[] {
  const list = Array.isArray(value) ? value : [];
  return ALERT_RULE_KEYS.filter(k => list.includes(k));
}

/* ---------- payloads ---------- */

/** Values a template can use. Strings are escaped so they are safe inside a JSON string literal. */
export function templateValues(e: NotifyEvent, now = Date.now()): Record<string, string> {
  return {
    event: e.phase,
    severity: e.severity,
    title: e.title,
    type: e.type,
    target: e.target,
    host: e.host,
    stack: e.stack ?? '',
    summary: e.summary,
    logs: e.logs,
    incident: e.incidentId === null ? '' : `INC-${e.incidentId}`,
    incidentNumeric: e.incidentId === null ? '' : String(e.incidentId),
    timestamp: new Date(now).toISOString(),
    epoch: String(Math.floor(now / 1000)),
    url: e.url ?? '',
  };
}

const escapeJsonString = (v: string) => JSON.stringify(v).slice(1, -1);

/** Replaces {{name}} inside the template. Unknown placeholders are left alone so a typo stays visible. */
export function renderTemplate(template: string, e: NotifyEvent, now = Date.now()): string {
  const values = templateValues(e, now);
  return template.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (whole, key: string) => (key in values ? escapeJsonString(values[key]!) : whole));
}

export const DEFAULT_TEMPLATE = `{
  "title": "{{title}}",
  "message": "{{summary}}",
  "severity": "{{severity}}",
  "event": "{{event}}",
  "host": "{{host}}",
  "target": "{{target}}",
  "incident": "{{incident}}",
  "time": "{{timestamp}}",
  "url": "{{url}}"
}`;

const SAMPLE: NotifyEvent = {
  phase: 'open', rule: 'stopped', severity: 'critical', title: 'Container stopped: caddy',
  type: 'Container stopped', target: 'caddy', host: 'host-01', stack: 'proxy',
  summary: 'Container caddy exited with exit 1.', logs: 'line one\nline "two"', incidentId: 1, url: 'http://host/#/alerts',
};

/** Returns an error message when the template would not produce valid JSON, else null. */
export function templateProblem(template: string): string | null {
  if (!template.trim()) return 'A payload template is required';
  if (Buffer.byteLength(template, 'utf8') > MAX_TEMPLATE_BYTES) return `The template is limited to ${MAX_TEMPLATE_BYTES} bytes`;
  try { JSON.parse(renderTemplate(template, SAMPLE)); } catch (e) { return `The template does not render valid JSON: ${(e as Error).message}`; }
  return null;
}

const discordColor = (e: NotifyEvent) => (e.phase === 'resolved' ? 0x22c55e : e.severity === 'critical' ? 0xef4444 : e.severity === 'warning' ? 0xf59e0b : 0x9ca3af);
const ntfyPriority = (e: NotifyEvent) => (e.severity === 'critical' ? 5 : e.severity === 'warning' ? 4 : 3);

export function toSlackMessage(e: NotifyEvent): SlackMessage {
  const color = e.phase === 'resolved' ? 'good' : e.severity === 'critical' ? 'danger' : e.severity === 'warning' ? 'warning' : '#9ca3af';
  const fields: SlackMessage['fields'] = [{ title: 'Host', value: e.host || '-', short: true }];
  if (e.stack) fields.push({ title: /^(Workload|Pod|Node)/.test(e.type) ? 'Namespace' : 'Stack', value: e.stack, short: true });
  fields.push({ title: 'Target', value: e.target, short: true });
  if (e.incidentId !== null) fields.push({ title: 'Incident', value: `INC-${e.incidentId}`, short: true });
  const text = e.logs && e.phase !== 'resolved' && e.phase !== 'digest' ? `${e.summary}\n\`\`\`${e.logs}\`\`\`` : e.summary;
  return { color, title: e.title, fields, text, link: e.url ?? undefined };
}

/** The request body for one webhook, as JSON text. */
export function webhookBody(w: Pick<WebhookRow, 'format' | 'template'>, e: NotifyEvent, now = Date.now()): string {
  switch (w.format) {
    case 'slack':
      return JSON.stringify(slackBody(toSlackMessage(e)));
    case 'discord': {
      const description = e.logs && e.phase !== 'resolved' ? `${e.summary}\n\`\`\`\n${e.logs}\n\`\`\`` : e.summary;
      return JSON.stringify({
        content: e.phase === 'test' ? 'Container Manager: test message' : e.title,
        embeds: [{
          title: e.type, description, color: discordColor(e),
          timestamp: new Date(now).toISOString(),
          footer: { text: 'Container Manager' },
          fields: [{ name: 'Host', value: e.host || '-', inline: true }, { name: 'Target', value: e.target, inline: true }],
        }],
      });
    }
    case 'ntfy':
      return JSON.stringify({
        title: e.title, message: e.logs ? `${e.summary}\n${e.logs}` : e.summary,
        priority: ntfyPriority(e), tags: [e.severity === 'critical' ? 'rotating_light' : e.severity === 'warning' ? 'warning' : 'information_source'],
      });
    case 'gotify':
      return JSON.stringify({ title: e.title, message: e.logs ? `${e.summary}\n${e.logs}` : e.summary, priority: e.severity === 'critical' ? 8 : e.severity === 'warning' ? 5 : 2 });
    default:
      return renderTemplate(w.template, e, now);
  }
}

export function eventMatches(w: Pick<WebhookRow, 'rules' | 'digest'>, e: NotifyEvent): boolean {
  if (e.phase === 'test') return true;
  if (e.phase === 'digest') return !!w.digest;
  const rules = parseRules(w.rules);
  // Recoveries carry no alert type of their own (an incident can change type while open), so they follow
  // the same switch as Slack: "Recovery messages".
  if (e.phase === 'resolved') return rules.includes('recovered');
  if (!e.rule) return false;
  return rules.includes(e.rule);
}

function parseRules(raw: string): AlertRuleKey[] {
  try { return normalizeRules(JSON.parse(raw)); } catch { return []; }
}

/* ---------- storage ---------- */

export const loadWebhooks = (db: DB): WebhookRow[] => db.prepare('SELECT * FROM webhooks ORDER BY created_at').all() as WebhookRow[];

export function getWebhookRow(db: DB, id: string): WebhookRow | undefined {
  return db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as WebhookRow | undefined;
}

export interface WebhookView {
  id: string; name: string; urlHint: string; format: WebhookFormat; template: string;
  rules: AlertRuleKey[]; digest: boolean; enabled: boolean; createdAt: number;
  lastSentAt: number | null; lastStatus: number | null; lastError: string | null; headerNames: string[];
  failCount: number; pausedUntil: number | null;
}

export function serializeWebhook(row: WebhookRow): WebhookView {
  let headerNames: string[] = [];
  if (row.headers_enc) { try { headerNames = Object.keys(JSON.parse(decrypt(row.headers_enc)) as Record<string, string>); } catch { /* unreadable, treat as empty */ } }
  let urlHint = '…';
  try { urlHint = mask(decrypt(row.url_enc)); } catch { /* unreadable */ }
  return {
    id: row.id, name: row.name, urlHint, format: row.format, template: row.template,
    rules: parseRules(row.rules), digest: !!row.digest, enabled: !!row.enabled, createdAt: row.created_at,
    lastSentAt: row.last_sent_at, lastStatus: row.last_status, lastError: row.last_error, headerNames,
    failCount: row.fail_count ?? 0, pausedUntil: row.paused_until ?? null,
  };
}

/** Throws on bad input; the caller maps it to a 400. */
export class WebhookError extends Error {}

export function validateWebhookInput(input: WebhookInput, existing?: WebhookRow): void {
  const name = input.name?.trim() ?? '';
  if (!name) throw new WebhookError('Enter a name');
  if (name.length > 60) throw new WebhookError('The name is limited to 60 characters');
  if (!FORMATS.includes(input.format)) throw new WebhookError('Unknown format');
  if (!existing && !input.url?.trim()) throw new WebhookError('Enter the webhook URL');
  if (input.url?.trim()) {
    const problem = urlProblem(input.url.trim());
    if (problem) throw new WebhookError(problem);
  }
  if (input.format === 'custom') {
    const problem = templateProblem(input.template ?? '');
    if (problem) throw new WebhookError(problem);
  }
  if (input.headers !== undefined && input.headers.trim()) {
    const parsed = parseHeaders(input.headers);
    if (parsed.error) throw new WebhookError(parsed.error);
  }
}

export function createWebhook(db: DB, input: WebhookInput): WebhookRow {
  validateWebhookInput(input);
  if (loadWebhooks(db).length >= MAX_WEBHOOKS) throw new WebhookError(`At most ${MAX_WEBHOOKS} webhooks can be configured`);
  const id = crypto.randomUUID();
  const headers = input.headers?.trim() ? parseHeaders(input.headers).headers : null;
  db.prepare(`INSERT INTO webhooks(id, name, url_enc, headers_enc, format, template, rules, digest, enabled, created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    id, input.name.trim(), encrypt(input.url!.trim()), headers && Object.keys(headers).length ? encrypt(JSON.stringify(headers)) : null,
    input.format, input.format === 'custom' ? input.template : '', JSON.stringify(normalizeRules(input.rules)),
    input.digest ? 1 : 0, input.enabled ? 1 : 0, Date.now(),
  );
  return getWebhookRow(db, id)!;
}

export function updateWebhook(db: DB, id: string, input: WebhookInput): WebhookRow {
  const row = getWebhookRow(db, id);
  if (!row) throw new WebhookError('Webhook not found');
  validateWebhookInput(input, row);
  const url = input.url?.trim() ? encrypt(input.url.trim()) : row.url_enc;
  const headers = input.headers === undefined ? row.headers_enc
    : input.headers.trim() ? encrypt(JSON.stringify(parseHeaders(input.headers).headers)) : null;
  db.prepare('UPDATE webhooks SET name = ?, url_enc = ?, headers_enc = ?, format = ?, template = ?, rules = ?, digest = ?, enabled = ? WHERE id = ?')
    .run(input.name.trim(), url, headers, input.format, input.format === 'custom' ? input.template : '',
      JSON.stringify(normalizeRules(input.rules)), input.digest ? 1 : 0, input.enabled ? 1 : 0, id);
  return getWebhookRow(db, id)!;
}

export function deleteWebhook(db: DB, id: string): boolean {
  return db.prepare('DELETE FROM webhooks WHERE id = ?').run(id).changes > 0;
}

export interface SendResult { ok: boolean; status?: number; error?: string }

export async function sendWebhook(db: DB, row: WebhookRow, e: NotifyEvent): Promise<SendResult> {
  let url: string;
  let headers: Record<string, string> = {};
  try {
    url = decrypt(row.url_enc);
    if (row.headers_enc) headers = JSON.parse(decrypt(row.headers_enc)) as Record<string, string>;
  } catch { return finish(db, row, { ok: false, error: 'Stored URL could not be decrypted (was CM_ENCRYPTION_KEY changed?)' }); }
  const problem = urlProblem(url);
  if (problem) return finish(db, row, { ok: false, error: problem });
  const resolved = await resolvedHostProblem(new URL(url).hostname, { allowLoopback: true });
  if (resolved) return finish(db, row, { ok: false, error: resolved });
  try {
    const body = webhookBody(row, e);
    const r = await fetch(url, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body,
      redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!r.ok) return finish(db, row, { ok: false, status: r.status, error: `responded ${r.status}` });
    return finish(db, row, { ok: true, status: r.status });
  } catch (err) {
    return finish(db, row, { ok: false, error: (err as Error).message });
  }
}

/** Records the outcome and keeps the consecutive-failure count that drives the cool-down. */
function finish(db: DB, row: WebhookRow, res: SendResult, now = Date.now()): SendResult {
  if (res.ok) {
    db.prepare("UPDATE webhooks SET last_sent_at = ?, last_status = ?, last_error = NULL, fail_count = 0, paused_until = NULL WHERE id = ?")
      .run(now, res.status ?? null, row.id);
    return res;
  }
  // Read the current count inside the write transaction so two concurrent failures cannot both write the same count.
  db.transaction(() => {
    const cur = db.prepare('SELECT fail_count FROM webhooks WHERE id = ?').get(row.id) as { fail_count: number } | undefined;
    if (!cur) return;
    const fails = (cur.fail_count ?? 0) + 1;
    const pauseUntil = fails >= FAILURE_THRESHOLD ? now + PAUSE_MS : null;
    db.prepare('UPDATE webhooks SET last_status = ?, last_error = ?, fail_count = ?, paused_until = COALESCE(?, paused_until) WHERE id = ?')
      .run(res.status ?? null, res.error ?? 'send failed', fails, pauseUntil, row.id);
  })();
  return res;
}

export interface FanoutResult { sent: number; failed: { name: string; error: string }[]; matched: number; skipped: number; paused: { name: string; until: number }[] }

/** True while a failing endpoint is in its cool-down window. Manual tests ignore it. */
export const isPaused = (row: Pick<WebhookRow, 'paused_until'>, now = Date.now()): boolean => (row.paused_until ?? 0) > now;

/** Sends to every enabled webhook whose alert types match. Never throws. */
export async function sendWebhooks(db: DB, e: NotifyEvent, now = Date.now()): Promise<FanoutResult> {
  const matches = loadWebhooks(db).filter(w => w.enabled && eventMatches(w, e));
  const paused = matches.filter(w => isPaused(w, now));
  const targets = matches.filter(w => !isPaused(w, now));
  const results = await Promise.all(targets.map(async w => ({ w, r: await sendWebhook(db, w, e) })));
  return {
    matched: matches.length,
    skipped: paused.length,
    paused: paused.map(w => ({ name: w.name, until: w.paused_until! })),
    sent: results.filter(x => x.r.ok).length,
    failed: results.filter(x => !x.r.ok).map(x => ({ name: x.w.name, error: x.r.error ?? 'send failed' })),
  };
}

export const sampleEvent = (): NotifyEvent => ({ ...SAMPLE, phase: 'test', severity: 'info', rule: null, incidentId: null, title: 'Container Manager: test message', type: 'Test message', summary: 'This is a test notification from Container Manager.', logs: '' });
