import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { describe, expect, it, vi } from 'vitest';

// Must run before the modules below are imported: config.ts reads the environment once.
vi.hoisted(() => { process.env.CM_ENCRYPTION_KEY = 'test-encryption-key-for-webhook-tests'; });
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';
import { createToken } from '../src/tokens.js';
import {
  createWebhook, DEFAULT_TEMPLATE, deleteWebhook, eventMatches, loadWebhooks, MAX_WEBHOOKS, normalizeRules, parseHeaders,
  renderTemplate, sampleEvent, serializeWebhook, templateProblem, updateWebhook, urlProblem, webhookBody,
  type NotifyEvent, type WebhookRow,
} from '../src/webhooks.js';

const DEFAULT = `{"title": "{{title}}", "host": "{{host}}", "incident": "{{incident}}", "event": "{{event}}", "severity": "{{severity}}"}`;

const event = (patch: Partial<NotifyEvent> = {}): NotifyEvent => ({
  phase: 'open', rule: 'stopped', severity: 'critical', title: 'Container stopped: caddy',
  type: 'Container stopped', target: 'caddy', host: 'host-01', stack: 'proxy',
  summary: 'caddy exited with exit 1', logs: 'line one\nline two', incidentId: 42,
  url: 'http://host/#/alerts', ...patch,
});

const row = (patch: Partial<WebhookRow> = {}): WebhookRow => ({
  id: 'w1', name: 'test', url_enc: '', headers_enc: null, format: 'custom', template: '{}',
  rules: '["stopped"]', digest: 0, enabled: 1, created_at: 0, last_sent_at: null, last_status: null, last_error: null, ...patch,
});

describe('webhook URL validation', () => {
  it('accepts http and https, including LAN and loopback receivers', () => {
    expect(urlProblem('https://hooks.example.com/services/x')).toBeNull();
    expect(urlProblem('http://192.168.1.10:8080/notify')).toBeNull();
    expect(urlProblem('http://localhost:9000/hook')).toBeNull();
    expect(urlProblem('http://ntfy.lan/alerts')).toBeNull();
  });

  it('rejects other schemes, credentials and link-local metadata', () => {
    expect(urlProblem('ftp://example.com')).toMatch(/http/);
    expect(urlProblem('javascript:alert(1)')).toMatch(/http/);
    expect(urlProblem('not a url')).toMatch(/full URL/);
    expect(urlProblem('https://user:pass@example.com/hook')).toMatch(/credentials/);
    expect(urlProblem('http://169.254.169.254/latest/meta-data')).toMatch(/Link-local/);
    expect(urlProblem('http://[fe80::1]/hook')).toMatch(/Link-local/);
    expect(urlProblem('http://[::ffff:169.254.169.254]/latest')).toMatch(/Link-local/);
    expect(urlProblem('http://[fd00:ec2::254]/latest')).toMatch(/Link-local/);
    expect(urlProblem('http://metadata.google.internal/computeMetadata/v1/')).toMatch(/Link-local/);
  });
});

describe('custom headers', () => {
  it('parses "Name: value" lines', () => {
    const r = parseHeaders('Authorization: Bearer abc\nX-Route: alerts');
    expect(r.error).toBeUndefined();
    expect(r.headers).toEqual({ Authorization: 'Bearer abc', 'X-Route': 'alerts' });
  });

  it('rejects malformed names, injected line breaks and a custom content type', () => {
    expect(parseHeaders('no colon here').error).toMatch(/Name: value/);
    expect(parseHeaders(': empty').error).toMatch(/Name: value/);
    expect(parseHeaders('Bad Name: x').error).toMatch(/valid header name/);
    expect(parseHeaders('X-Test: a\r\nX-Other: b').error).toMatch(/line breaks|Name: value/);
    expect(parseHeaders('content-type: text/plain').error).toMatch(/content type/i);
    expect(parseHeaders(Array.from({ length: 12 }, (_, i) => `X-${i}: v`).join('\n')).error).toMatch(/At most/);
  });
});

describe('payload templates', () => {
  it('escapes values so quotes, backslashes and newlines stay valid JSON', () => {
    const out = renderTemplate('{"m": "{{summary}}", "l": "{{logs}}"}', event({ summary: 'say "hi" \\ now', logs: 'a\nb\tc' }));
    expect(() => JSON.parse(out)).not.toThrow();
    expect(JSON.parse(out)).toEqual({ m: 'say "hi" \\ now', l: 'a\nb\tc' });
  });

  it('renders the documented placeholders, including numbers without quotes', () => {
    const out = JSON.parse(renderTemplate(DEFAULT, event())) as Record<string, unknown>;
    expect(out.host).toBe('host-01');
    expect(out.incident).toBe('INC-42');
    expect(out.event).toBe('open');
    expect(out.severity).toBe('critical');
    expect(typeof JSON.parse(renderTemplate('{"n": {{incidentNumeric}}, "e": {{epoch}}}', event())).n).toBe('number');
  });

  it('leaves unknown placeholders visible and handles the digest event', () => {
    expect(renderTemplate('{"x": "{{nope}}"}', event())).toBe('{"x": "{{nope}}"}');
    const digest = JSON.parse(renderTemplate(DEFAULT, event({ phase: 'digest', rule: null, incidentId: null }))) as Record<string, string>;
    expect(digest.event).toBe('digest');
    expect(digest.incident).toBe('');
  });

  it('validates the default template and refuses invalid JSON', () => {
    expect(templateProblem(DEFAULT)).toBeNull();
    expect(templateProblem('')).toMatch(/required/);
    expect(templateProblem('{"a": "{{summary}}"')).toMatch(/valid JSON/);
    expect(templateProblem('{"a": 1} trailing')).toMatch(/valid JSON/);
    expect(templateProblem('x'.repeat(9000))).toMatch(/limited/);
  });
});

describe('payload formats', () => {
  it('custom uses the template', () => {
    const body = JSON.parse(webhookBody({ format: 'custom', template: '{"t": "{{title}}"}' }, event())) as { t: string };
    expect(body.t).toBe('Container stopped: caddy');
  });

  it('slack reuses the Slack attachments shape', () => {
    const body = JSON.parse(webhookBody({ format: 'slack', template: '' }, event())) as any;
    expect(body.attachments[0].title).toBe('Container stopped: caddy');
    expect(body.attachments[0].color).toBe('danger');
    expect(body.attachments[0].footer).toBe('Container Manager');
  });

  it('discord, ntfy and gotify produce their own shapes', () => {
    const discord = JSON.parse(webhookBody({ format: 'discord', template: '' }, event())) as any;
    expect(discord.content).toContain('caddy');
    expect(discord.embeds[0].color).toBe(0xef4444);
    expect(discord.embeds[0].fields[0]).toEqual({ name: 'Host', value: 'host-01', inline: true });

    const ntfy = JSON.parse(webhookBody({ format: 'ntfy', template: '' }, event())) as any;
    expect(ntfy.title).toBe('Container stopped: caddy');
    expect(ntfy.priority).toBe(5);
    expect(ntfy.message).toContain('line one');

    const gotify = JSON.parse(webhookBody({ format: 'gotify', template: '' }, event())) as any;
    expect(gotify.priority).toBe(8);
    expect(gotify.title).toBe('Container stopped: caddy');
  });

  it('uses resolved colours for recoveries', () => {
    const e = event({ phase: 'resolved' });
    expect((JSON.parse(webhookBody({ format: 'slack', template: '' }, e)) as any).attachments[0].color).toBe('good');
    expect((JSON.parse(webhookBody({ format: 'discord', template: '' }, e)) as any).embeds[0].color).toBe(0x22c55e);
    expect((JSON.parse(webhookBody({ format: 'slack', template: '' }, e)) as any).attachments[0].text).not.toContain('```');
  });
});

describe('event filtering by alert type', () => {
  it('matches the configured alert types, test always, digest by its own flag', () => {
    expect(eventMatches(row({ rules: '["stopped"]' }), event())).toBe(true);
    expect(eventMatches(row({ rules: '["disk","loop"]' }), event())).toBe(false);
    expect(eventMatches(row({ rules: '[]' }), event())).toBe(false);
    expect(eventMatches(row({ rules: '[]' }), event({ phase: 'test' }))).toBe(true);
    expect(eventMatches(row({ digest: 0 }), event({ phase: 'digest', rule: null }))).toBe(false);
    expect(eventMatches(row({ digest: 1 }), event({ phase: 'digest', rule: null }))).toBe(true);
    // Recoveries arrive with rule: null (see monitor.notify) and follow "Recovery messages".
    expect(eventMatches(row({ rules: '["recovered"]' }), event({ phase: 'resolved', rule: null }))).toBe(true);
    expect(eventMatches(row({ rules: '["stopped"]' }), event({ phase: 'resolved', rule: null }))).toBe(false);
    expect(eventMatches(row({ rules: [] }), event({ phase: 'resolved', rule: null }))).toBe(false);
  });

  it('normalizes rule lists to known keys, in a stable order', () => {
    expect(normalizeRules(['kube', 'bogus', 'disk', 'disk'])).toEqual(['disk', 'kube']);
    expect(normalizeRules('nope')).toEqual([]);
  });
});

describe('webhook storage', () => {
  const input = (patch: Record<string, unknown> = {}) => ({
    name: 'Grafana', url: 'http://192.168.1.10:8080/hook', format: 'custom' as const,
    template: DEFAULT, rules: ['stopped'] as const, digest: false, enabled: true, ...patch,
  });

  it('creates, masks and updates a webhook', () => {
    const db = openDb(':memory:');
    const created = createWebhook(db, { ...input(), rules: ['stopped', 'disk'] });
    const view = serializeWebhook(created);
    expect(view.name).toBe('Grafana');
    expect(view.urlHint).toMatch(/^http:\/\/192\.168\.1\.10:8080\/…/);
    expect(view.urlHint).not.toContain('192.168.1.10/hook');
    expect(view.rules).toEqual(['disk', 'stopped']);
    expect(view.template).toBe(DEFAULT);

    // blank URL keeps the stored one
    const updated = updateWebhook(db, created.id, { ...input(), name: 'Grafana 2', url: '', enabled: false });
    expect(serializeWebhook(updated)).toMatchObject({ name: 'Grafana 2', enabled: false });
    expect(serializeWebhook(updated).urlHint).toBe(view.urlHint);
    expect(deleteWebhook(db, created.id)).toBe(true);
    expect(loadWebhooks(db)).toHaveLength(0);
  });

  it('enforces the cap, the name and the template', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < MAX_WEBHOOKS; i++) createWebhook(db, input({ name: `hook ${i}`, url: `http://h${i}.lan/hook` }));
    expect(() => createWebhook(db, input({ name: 'one too many', url: 'http://x.lan/hook' }))).toThrow(/At most 2/);
    expect(() => createWebhook(db, input({ name: '' }))).toThrow(/Enter a name/);
    expect(() => createWebhook(db, input({ template: '{"a":' }))).toThrow(/valid JSON/);
    expect(() => createWebhook(db, input({ url: 'ftp://x' }))).toThrow(/http/);
  });

  it('stores headers encrypted and only exposes their names', () => {
    const db = openDb(':memory:');
    const created = createWebhook(db, input({ headers: 'Authorization: Bearer super-secret' }) as never);
    expect(created.headers_enc).not.toContain('super-secret');
    const view = serializeWebhook(created);
    expect(view.headerNames).toEqual(['Authorization']);
    expect(JSON.stringify(view)).not.toContain('super-secret');
  });
});

describe('webhook HTTP endpoints', () => {
  const makeApp = async () => {
    const db = openDb(':memory:');
    const app = fastify();
    await app.register(cookie);
    registerRoutes(app, {
      db, pool: {} as never, poller: {} as never, monitor: { logEvent() {}, schedule() {} } as never,
      actions: {} as never, updates: {} as never, history: {} as never, gc: {} as never, kubeGc: {} as never, volumes: {} as never,
    });
    const headers = { cookie: `cm_session=${createSession(db).token}`, 'x-cm-csrf': '1' };
    return { app, db, headers };
  };

  it('creates, lists, rejects a third one and deletes', async () => {
    const { app, headers } = await makeApp();
    const body = { name: 'Grafana', url: 'http://10.0.0.5:8080/hook', format: 'custom', template: DEFAULT, rules: ['stopped'], digest: false, enabled: true };
    const a = await app.inject({ method: 'POST', url: '/api/webhooks', headers, payload: body });
    expect(a.statusCode).toBe(201);
    expect(a.json().urlHint).toContain('10.0.0.5');
    expect((await app.inject({ method: 'POST', url: '/api/webhooks', headers, payload: { ...body, name: 'b', url: 'http://10.0.0.6/hook' } })).statusCode).toBe(201);
    const third = await app.inject({ method: 'POST', url: '/api/webhooks', headers, payload: { ...body, name: 'c', url: 'http://10.0.0.7/hook' } });
    expect(third.statusCode).toBe(400);
    expect(third.json().error).toMatch(/At most 2/);

    const list = await app.inject({ method: 'GET', url: '/api/webhooks', headers });
    expect(list.json()).toMatchObject({ max: 2, items: [{ name: 'Grafana' }, { name: 'b' }] });
    // The browser starts a new webhook from the server's template instead of keeping its own copy.
    expect(list.json().defaultTemplate).toBe(DEFAULT_TEMPLATE);
    expect(DEFAULT_TEMPLATE).toContain('{{summary}}');
    expect((await app.inject({ method: 'PUT', url: `/api/webhooks/${a.json().id}`, headers, payload: { ...body, name: 'Grafana alerts', url: '' } })).json().name).toBe('Grafana alerts');
    expect((await app.inject({ method: 'DELETE', url: `/api/webhooks/${a.json().id}`, headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/webhooks', headers })).json().items).toHaveLength(1);
  });

  it('is session-only and needs CSRF', async () => {
    const { app, db } = await makeApp();
    const token = createToken(db, { name: 'ci', scope: 'write', expiresInDays: 30 });
    const bearer = await app.inject({ method: 'POST', url: '/api/webhooks', headers: { authorization: `Bearer ${token.token}`, 'x-cm-csrf': '1' }, payload: { name: 'x', url: 'http://x.lan/h', format: 'custom', template: DEFAULT } });
    expect(bearer.statusCode).toBe(403);
    expect(bearer.json().error).toMatch(/login session/);

    const session = `cm_session=${createSession(db).token}`;
    const noCsrf = await app.inject({ method: 'POST', url: '/api/webhooks', headers: { cookie: session }, payload: { name: 'x', url: 'http://x.lan/h', format: 'custom', template: DEFAULT } });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error).toMatch(/csrf/i);
  });

  it('returns 404 for unknown ids and reports a failing test delivery', async () => {
    const { app, headers } = await makeApp();
    expect((await app.inject({ method: 'DELETE', url: '/api/webhooks/nope', headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/webhooks/nope/test', headers })).statusCode).toBe(404);
    // 127.0.0.1 on a closed port fails fast and the error is reported, not thrown
    const created = (await app.inject({ method: 'POST', url: '/api/webhooks', headers, payload: { name: 'dead', url: 'http://127.0.0.1:9/hook', format: 'custom', template: DEFAULT, enabled: true } })).json();
    const test = await app.inject({ method: 'POST', url: `/api/webhooks/${created.id}/test`, headers });
    expect(test.statusCode).toBe(502);
    const after = (await app.inject({ method: 'GET', url: '/api/webhooks', headers })).json().items[0];
    expect(after.lastError).toBeTruthy();
    expect(after.lastSentAt).toBeNull();
  });

  it('a test delivery reaches a real receiver with the preset payload', async () => {
    const { app, db, headers } = await makeApp();
    const received: { body: string; headers: Record<string, string | string[] | undefined> }[] = [];
    const receiver = fastify();
    receiver.post('/hook', async (req, reply) => { received.push({ body: JSON.stringify(req.body), headers: req.headers }); return { ok: true }; });
    const port = await receiver.listen({ port: 0, host: '127.0.0.1' });
    try {
      const created = (await app.inject({
        method: 'POST', url: '/api/webhooks', headers,
        payload: { name: 'ntfy', url: `${port}/hook`, format: 'ntfy', rules: ['stopped'], digest: false, enabled: true, headers: 'X-Route: alerts' },
      })).json();
      const test = await app.inject({ method: 'POST', url: `/api/webhooks/${created.id}/test`, headers });
      expect(test.statusCode).toBe(200);
      expect(received).toHaveLength(1);
      expect(JSON.parse(received[0]!.body)).toMatchObject({ title: 'Container Manager: test message', priority: 3 });
      expect(received[0]!.headers['x-route']).toBe('alerts');
      expect(received[0]!.headers['content-type']).toMatch(/application\/json/);
      expect((await app.inject({ method: 'GET', url: '/api/webhooks', headers })).json().items[0].lastStatus).toBe(200);
    } finally { await receiver.close(); }
    void db;
  });

  it('sample event is a valid test notification', () => {
    const e = sampleEvent();
    expect(e.phase).toBe('test');
    expect(() => JSON.parse(webhookBody({ format: 'custom', template: DEFAULT }, e))).not.toThrow();
    expect(eventMatches(row({ rules: '[]' }), e)).toBe(true);
  });
});


describe('fan-out to receivers', () => {
  const receiverApp = async () => {
    const got: any[] = [];
    const app = fastify();
    app.post('/a', async (req) => { got.push(req.body); return { ok: true }; });
    app.post('/b', async (req) => { got.push(req.body); return { ok: true }; });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    return { app, got, url };
  };

  it('sends only to enabled webhooks whose alert types match, and records the result', async () => {
    const { sendWebhooks, createWebhook } = await import('../src/webhooks.js');
    const { app, got, url } = await receiverApp();
    const db = openDb(':memory:');
    try {
      createWebhook(db, { name: 'stopped', url: `${url}/a`, format: 'custom', template: '{"t": "{{title}}"}', rules: ['stopped'], digest: false, enabled: true });
      // The cap is 2, so the second webhook is both disabled and for another alert type:
      // it must not receive anything, and must not even be attempted.
      const off = createWebhook(db, { name: 'disk only, off', url: `${url}/b`, format: 'custom', template: '{"t": "{{title}}"}', rules: ['disk'], digest: false, enabled: false });

      const r = await sendWebhooks(db, event({ rule: 'stopped' }));
      expect(r).toMatchObject({ matched: 1, sent: 1, failed: [] });
      expect(got).toHaveLength(1);
      expect(got[0]).toEqual({ t: 'Container stopped: caddy' });

      const view = serializeWebhook(loadWebhooks(db).find(w => w.id === off.id)!);
      expect(view.lastSentAt).toBeNull(); // disabled, never attempted

      const digest = await sendWebhooks(db, event({ phase: 'digest', rule: null }));
      expect(digest).toMatchObject({ matched: 0, sent: 0 });
    } finally { await app.close(); }
  });

  it('counts a failed delivery without throwing, and keeps the last error', async () => {
    const { sendWebhooks, createWebhook } = await import('../src/webhooks.js');
    const db = openDb(':memory:');
    createWebhook(db, { name: 'dead', url: 'http://127.0.0.1:9/hook', format: 'custom', template: '{"t": "{{title}}"}', rules: ['stopped'], digest: false, enabled: true });
    const r = await sendWebhooks(db, event({ rule: 'stopped' }));
    expect(r).toMatchObject({ matched: 1, sent: 0 });
    expect(r.failed[0]!.name).toBe('dead');
    const view = serializeWebhook(loadWebhooks(db)[0]!);
    expect(view.lastError).toBeTruthy();
    expect(view.lastSentAt).toBeNull();
  });
});

describe('recovery messages reach webhooks', () => {
  const makeReceiver = async () => {
    const got: any[] = [];
    const app = fastify();
    app.post('/hook', async (req) => { got.push(req.body); return { ok: true }; });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    return { app, got, url };
  };
  // The exact shape monitor.notify() builds for a recovery: no rule, phase resolved.
  const recovery = (patch: Partial<NotifyEvent> = {}) => event({ phase: 'resolved', rule: null, title: 'Recovered: Container stopped: caddy', ...patch });

  it('delivers the recovery when the webhook has Recovery messages enabled', async () => {
    const { sendWebhooks, createWebhook } = await import('../src/webhooks.js');
    const { app, got, url } = await makeReceiver();
    const db = openDb(':memory:');
    try {
      createWebhook(db, { name: 'recoveries', url: `${url}/hook`, format: 'custom', template: '{"t": "{{title}}", "e": "{{event}}"}', rules: ['stopped', 'recovered'], digest: false, enabled: true });
      const r = await sendWebhooks(db, recovery());
      expect(r).toMatchObject({ matched: 1, sent: 1, failed: [] });
      expect(got[0]).toEqual({ t: 'Recovered: Container stopped: caddy', e: 'resolved' });
    } finally { await app.close(); }
  });

  it('stays silent when the webhook only subscribes to the alert type', async () => {
    const { sendWebhooks, createWebhook } = await import('../src/webhooks.js');
    const { app, got, url } = await makeReceiver();
    const db = openDb(':memory:');
    try {
      createWebhook(db, { name: 'alerts only', url: `${url}/hook`, format: 'custom', template: '{"t": "{{title}}"}', rules: ['stopped'], digest: false, enabled: true });
      const r = await sendWebhooks(db, recovery());
      expect(r).toMatchObject({ matched: 0, sent: 0 });
      expect(got).toHaveLength(0);
    } finally { await app.close(); }
  });

  it('opens on the alert type and closes on the recovery for the same webhook', async () => {
    const { sendWebhooks, createWebhook } = await import('../src/webhooks.js');
    const { app, got, url } = await makeReceiver();
    const db = openDb(':memory:');
    try {
      createWebhook(db, { name: 'both', url: `${url}/hook`, format: 'ntfy', rules: ['stopped', 'recovered'], digest: false, enabled: true });
      await sendWebhooks(db, event({ phase: 'open', rule: 'stopped' }));
      await sendWebhooks(db, recovery());
      expect(got).toHaveLength(2);
      expect(got[0].title).toContain('Container stopped');
      expect(got[1].title).toBe('Recovered: Container stopped: caddy'); // ntfy uses the title field
    } finally { await app.close(); }
  });
});

describe('circuit breaker', () => {
  it('pauses an endpoint after consecutive failures, skips it, and resumes on a successful manual test', async () => {
    const { sendWebhooks, createWebhook, FAILURE_THRESHOLD, isPaused, PAUSE_MS, sendWebhook, loadWebhooks } = await import('../src/webhooks.js');
    const db = openDb(':memory:');
    let answer: 'fail' | 'ok' = 'fail';
    const app = fastify();
    app.post('/hook', async (_req, reply) => reply.code(answer === 'fail' ? 500 : 200).send({ ok: answer === 'ok' }));
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      createWebhook(db, { name: 'flaky', url: `${url}/hook`, format: 'custom', template: '{"t": "{{title}}"}', rules: ['stopped'], digest: false, enabled: true });
      for (let i = 0; i < FAILURE_THRESHOLD; i++) {
        const r = await sendWebhooks(db, event({ rule: 'stopped' }));
        expect(r.failed).toHaveLength(1);
      }
      const pausedRow = loadWebhooks(db)[0]!;
      expect(pausedRow.fail_count).toBe(FAILURE_THRESHOLD);
      expect(isPaused(pausedRow)).toBe(true);
      expect(pausedRow.paused_until).toBeGreaterThan(Date.now() + PAUSE_MS - 5000);

      // While paused it is not attempted at all, and it says so instead of failing again.
      const skipped = await sendWebhooks(db, event({ rule: 'stopped' }));
      expect(skipped).toMatchObject({ matched: 1, sent: 0, skipped: 1 });
      expect(skipped.paused[0]!.name).toBe('flaky');

      // A manual test still goes through and clears the pause on success.
      answer = 'ok';
      expect((await sendWebhook(db, loadWebhooks(db)[0]!, sampleEvent())).ok).toBe(true);
      const recovered = loadWebhooks(db)[0]!;
      expect(recovered.fail_count).toBe(0);
      expect(isPaused(recovered)).toBe(false);
      expect((await sendWebhooks(db, event({ rule: 'stopped' }))).sent).toBe(1);
    } finally { await app.close(); }
  });

  it('counts concurrent failures without losing increments', async () => {
    const { sendWebhooks, createWebhook, loadWebhooks } = await import('../src/webhooks.js');
    const db = openDb(':memory:');
    const app = fastify();
    app.post('/hook', async (_req, reply) => reply.code(500).send({ ok: false }));
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      createWebhook(db, { name: 'racy', url: `${url}/hook`, format: 'custom', template: '{"t": "{{title}}"}', rules: ['stopped'], digest: false, enabled: true });
      await Promise.all([sendWebhooks(db, event({ rule: 'stopped' })), sendWebhooks(db, event({ rule: 'stopped' }))]);
      expect(loadWebhooks(db)[0]!.fail_count).toBe(2);
    } finally { await app.close(); }
  });

  it('exposes the failure count and pause in the serialized view', async () => {
    const { createWebhook, serializeWebhook } = await import('../src/webhooks.js');
    const db = openDb(':memory:');
    const created = createWebhook(db, { name: 'view', url: 'http://127.0.0.1:9/h', format: 'custom', template: '{"t":"{{title}}"}', rules: [], digest: false, enabled: true });
    expect(serializeWebhook(created)).toMatchObject({ failCount: 0, pausedUntil: null });
  });
});
