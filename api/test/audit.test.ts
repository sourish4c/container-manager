import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { actorFromMessage, classify, migrateEvents, toCsv } from '../src/audit.js';
import { openDb } from '../src/db.js';
import { pruneEvents } from '../src/poller.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';

describe('audit helpers', () => {
  describe('classify & actorFromMessage', () => {
    it('classifies terminal events', () => {
      const msg = 'terminal (bash) opened by admin (via web)';
      expect(actorFromMessage(msg)).toBe('admin');
      expect(classify(msg, 'action')).toBe('terminal');

      const closed = 'terminal closed (exit 0)';
      expect(actorFromMessage(closed)).toBe(null);
      expect(classify(closed, 'action')).toBe('terminal');
    });

    it('classifies backup events', () => {
      const b1 = 'volume backup of myvol started by token:ci (via token)';
      expect(actorFromMessage(b1)).toBe('token:ci');
      expect(classify(b1, 'action')).toBe('backup');

      const b2 = 'volume backup downloaded by admin (via web)';
      expect(actorFromMessage(b2)).toBe('admin');
      expect(classify(b2, 'action')).toBe('backup');

      const b3 = 'volume backup deleted by admin (via web)';
      expect(actorFromMessage(b3)).toBe('admin');
      expect(classify(b3, 'action')).toBe('backup');
    });

    it('classifies update events', () => {
      const u1 = 'pull and update started by admin (via web)';
      expect(actorFromMessage(u1)).toBe('admin');
      expect(classify(u1, 'action')).toBe('update');

      const u2 = 'stack pull and update started by token:deploy (via token)';
      expect(actorFromMessage(u2)).toBe('token:deploy');
      expect(classify(u2, 'action')).toBe('update');
    });

    it('classifies edit events', () => {
      const e1 = 'env edited by admin (via web)';
      expect(actorFromMessage(e1)).toBe('admin');
      expect(classify(e1, 'action')).toBe('edit');

      const e2 = 'stack compose edited by admin (via web)';
      expect(actorFromMessage(e2)).toBe('admin');
      expect(classify(e2, 'action')).toBe('edit');

      const e3 = 'host tag updated by admin (via web)';
      expect(actorFromMessage(e3)).toBe('admin');
      expect(classify(e3, 'action')).toBe('edit');

      const e4 = 'registry credentials changed by admin (via web)';
      expect(actorFromMessage(e4)).toBe('admin');
      expect(classify(e4, 'action')).toBe('edit');
    });

    it('classifies cleanup events', () => {
      const c1 = 'gc started by admin (via web)';
      expect(actorFromMessage(c1)).toBe('admin');
      expect(classify(c1, 'action')).toBe('cleanup');

      const c2 = 'kube gc started by admin (via web)';
      expect(actorFromMessage(c2)).toBe('admin');
      expect(classify(c2, 'action')).toBe('cleanup');
    });

    it('classifies power events', () => {
      const p1 = 'restart by admin (via web)';
      expect(actorFromMessage(p1)).toBe('admin');
      expect(classify(p1, 'action')).toBe('power');

      const p2 = 'start by token:ops (via token)';
      expect(actorFromMessage(p2)).toBe('token:ops');
      expect(classify(p2, 'action')).toBe('power');

      const p3 = 'stop by admin (via web)';
      expect(actorFromMessage(p3)).toBe('admin');
      expect(classify(p3, 'action')).toBe('power');

      const p4 = 'stack restart by admin (via web)';
      expect(actorFromMessage(p4)).toBe('admin');
      expect(classify(p4, 'action')).toBe('power');

      const p5 = 'deployment restart prod-api by admin (via web)';
      expect(actorFromMessage(p5)).toBe('admin');
      expect(classify(p5, 'action')).toBe('power');

      const p6 = 'scale prod-api to 3 by admin (via web)';
      expect(actorFromMessage(p6)).toBe('admin');
      expect(classify(p6, 'action')).toBe('power');

      const p7 = 'pod deleted by admin (via web)';
      expect(actorFromMessage(p7)).toBe('admin');
      expect(classify(p7, 'action')).toBe('power');
    });

    it('classifies mute events', () => {
      const m1 = 'host muted for 60 min: maintenance';
      expect(classify(m1, 'mute')).toBe('mute');

      const m2 = 'host mute removed';
      expect(classify(m2, 'unmute')).toBe('mute');
    });

    it('classifies token and auth events', () => {
      const t1 = "API token 'deploy' created by admin (via web)";
      expect(actorFromMessage(t1)).toBe('admin');
      expect(classify(t1, 'action')).toBe('token');

      const a1 = 'successful login from 127.0.0.1';
      expect(classify(a1, 'action')).toBe('auth');
    });

    it('returns null category and null actor for system / negative messages', () => {
      expect(classify('container exited with code 137 (OOM)', 'exit')).toBe(null);
      expect(actorFromMessage('container exited with code 137 (OOM)')).toBe(null);
      expect(classify('disk usage 85%', 'alert')).toBe(null);
      expect(actorFromMessage('disk usage 85%')).toBe(null);
    });
  });

  describe('migrateEvents backfill & idempotency', () => {
    it('creates missing columns and backfills existing events', () => {
      const db = new Database(':memory:');
      db.exec(`
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          host_id TEXT,
          type TEXT NOT NULL,
          target TEXT,
          message TEXT NOT NULL
        );
        INSERT INTO events (ts, host_id, type, target, message) VALUES
          (1000, 'h1', 'action', 'web', 'restart by admin (via web)'),
          (2000, 'h1', 'exit', 'web', 'container died'),
          (3000, 'h1', 'mute', 'web', 'container muted for 30 min');
      `);

      // Run migration
      migrateEvents(db);

      const rows = db.prepare('SELECT id, actor, category FROM events ORDER BY id ASC').all() as any[];
      expect(rows).toEqual([
        { id: 1, actor: 'admin', category: 'power' },
        { id: 2, actor: null, category: null },
        { id: 3, actor: 'admin', category: 'mute' }, // before tokens existed only the admin session could mute
      ]);

      // Verify idempotency (re-running should not crash or change data)
      expect(() => migrateEvents(db)).not.toThrow();
    });
  });

  describe('toCsv generation & security', () => {
    it('formats empty rows with header only', () => {
      const csv = toCsv([]);
      expect(csv).toBe('id,time_utc,host,category,actor,type,target,message\r\n');
    });

    it('escapes fields with commas, quotes, and newlines', () => {
      const csv = toCsv([
        {
          id: 1,
          time_utc: '2026-04-18T10:00:00.000Z',
          host: 'prod-host',
          category: 'edit',
          actor: 'admin',
          type: 'action',
          target: 'my,target',
          message: 'line 1\nline 2 with "quotes"',
        },
      ]);

      const expected =
        'id,time_utc,host,category,actor,type,target,message\r\n' +
        '1,2026-04-18T10:00:00.000Z,prod-host,edit,admin,action,"my,target","line 1\nline 2 with ""quotes"""\r\n';
      expect(csv).toBe(expected);
    });

    it('guards against formula injection (=, +, -, @, \\t, \\r)', () => {
      const csv = toCsv([
        {
          id: 1,
          time_utc: '2026-04-18T10:00:00.000Z',
          host: '=cmd|/c calc',
          category: '+SUM(1,2)',
          actor: '-malicious',
          type: '@dangerous',
          target: '\tindented',
          message: '\rcarriage',
        },
      ]);

      expect(csv).toContain("'=cmd|/c calc");
      expect(csv).toContain("'+SUM(1,2)");
      expect(csv).toContain("'-malicious");
      expect(csv).toContain("'@dangerous");
      expect(csv).toContain("'\tindented");
      expect(csv).toContain("'\rcarriage");
    });
  });

  describe('retention rules (pruneEvents)', () => {
    it('prunes non-actor events older than 30d, but keeps actor audit events for 180d', () => {
      const db = new Database(':memory:');
      db.exec(`
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          host_id TEXT,
          type TEXT NOT NULL,
          target TEXT,
          message TEXT NOT NULL,
          actor TEXT,
          category TEXT
        );
      `);

      const now = Date.now();
      const day = 86400000;

      // 1. Non-actor event 10 days old -> KEEP
      // 2. Non-actor event 35 days old -> DELETE (>30d)
      // 3. Actor audit event 45 days old -> KEEP (<180d)
      // 4. Actor audit event 190 days old -> DELETE (>180d)
      db.prepare(`
        INSERT INTO events (id, ts, host_id, type, target, message, actor, category) VALUES
          (1, ?, 'h1', 'exit', 'c1', 'exit code 0', NULL, NULL),
          (2, ?, 'h1', 'exit', 'c2', 'exit code 1', NULL, NULL),
          (3, ?, 'h1', 'action', 'c3', 'restart by admin', 'admin', 'power'),
          (4, ?, 'h1', 'action', 'c4', 'restart by admin', 'admin', 'power')
      `).run(
        now - 10 * day,
        now - 35 * day,
        now - 45 * day,
        now - 190 * day
      );

      pruneEvents(db, now);

      const remainingIds = (db.prepare('SELECT id FROM events ORDER BY id ASC').all() as any[]).map(r => r.id);
      expect(remainingIds).toEqual([1, 3]);
    });
  });
});

describe('audit HTTP endpoints', () => {
  let app: FastifyInstance;
  let db: Database.Database;

  let authHeaders: { cookie: string };

  beforeEach(async () => {
    db = new Database(':memory:');
    // Schema
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user TEXT NOT NULL DEFAULT 'admin',
        hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE hosts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        ip TEXT NOT NULL,
        user TEXT NOT NULL,
        port INTEGER NOT NULL,
        auth_type TEXT NOT NULL,
        key_name TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        docker_version TEXT,
        compose_version TEXT,
        status TEXT NOT NULL DEFAULT 'unknown',
        last_seen INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        host_id TEXT,
        type TEXT NOT NULL,
        target TEXT,
        message TEXT NOT NULL,
        actor TEXT,
        category TEXT
      );
      CREATE TABLE api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        last_used_at INTEGER,
        revoked_at INTEGER
      );
      CREATE TABLE incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fingerprint TEXT NOT NULL,
        host_id TEXT,
        host_name TEXT,
        target TEXT,
        stack TEXT,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open',
        opened_at INTEGER NOT NULL,
        resolved_at INTEGER,
        last_seen INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        notified_at INTEGER
      );
      CREATE TABLE notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        body TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        author TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE mutes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        host_id TEXT NOT NULL,
        target TEXT,
        reason TEXT,
        starts_at INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    db.prepare('INSERT INTO hosts (id, name, ip, user, port, auth_type, key_name, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'h1', 'prod-box', '1.1.1.1', 'root', 22, 'key', 'k1', JSON.stringify(['prod', 'api']), Date.now()
    );

    // Insert events for querying
    const now = 1776510000000;
    db.prepare(`
      INSERT INTO events (id, ts, host_id, type, target, message, actor, category) VALUES
        (1, ?, 'h1', 'action', 'web', 'restart by admin (via web)', 'admin', 'power'),
        (2, ?, 'h1', 'action', 'web', 'pull and update started by token:ci (via token)', 'token:ci', 'update'),
        (3, ?, 'h1', 'action', 'api', 'env edited by admin (via web)', 'admin', 'edit'),
        (4, ?, 'h1', 'exit', 'db', 'container exited with code 1', NULL, NULL),
        (5, ?, 'h1', 'action', 'web', 'gc started by token:ops (via token)', 'token:ops', 'cleanup')
    `).run(
      now - 5000,
      now - 4000,
      now - 3000,
      now - 2000,
      now - 1000
    );

    // Mock minimal dependencies
    const pool = { get: () => ({}) } as any;
    const poller = { getHost: (id: string) => ({ id, name: 'prod-box' }) } as any;
    const monitor = { logEvent: () => {}, schedule: () => {} } as any;
    const actions = {} as any;
    const updates = {} as any;
    const history = {} as any;
    const gc = {} as any;
    const kubeGc = {} as any;
    const volumes = {} as any;

    app = fastify();
    await app.register(cookie);
    registerRoutes(app, { db, pool, poller, monitor, actions, updates, history, gc, kubeGc, volumes });
    authHeaders = { cookie: `cm_session=${createSession(db).token}` };
  });

  it('GET /api/audit/actors returns sorted distinct non-null actors', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/audit/actors',
      headers: authHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(['admin', 'token:ci', 'token:ops']);
  });

  it('GET /api/events with audit=1 filters to actor IS NOT NULL', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/events?audit=1',
      headers: authHeaders,
    });

    expect(res.statusCode).toBe(200);
    const events = res.json();
    expect(events.length).toBe(4);
    expect(events.every((e: any) => e.actor !== null)).toBe(true);
    expect(events.some((e: any) => e.id === 4)).toBe(false); // event 4 had NULL actor
  });

  it('GET /api/events filters by category (single and multi-value comma-separated)', async () => {
    // Single category
    const res1 = await app.inject({
      method: 'GET',
      url: '/api/events?category=power',
      headers: authHeaders,
    });
    expect(res1.statusCode).toBe(200);
    const ev1 = res1.json();
    expect(ev1.length).toBe(1);
    expect(ev1[0].category).toBe('power');

    // Multi-category
    const res2 = await app.inject({
      method: 'GET',
      url: '/api/events?category=power,update',
      headers: authHeaders,
    });
    expect(res2.statusCode).toBe(200);
    const ev2 = res2.json();
    expect(ev2.length).toBe(2);
    expect(ev2.map((e: any) => e.category).sort()).toEqual(['power', 'update']);
  });

  it('GET /api/events filters by actor', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/events?actor=admin',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    const ev = res.json();
    expect(ev.length).toBe(2);
    expect(ev.every((e: any) => e.actor === 'admin')).toBe(true);
  });

  it('GET /api/events filters by free-text search (q) with LIKE escaping', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/events?q=env+edited',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    const ev = res.json();
    expect(ev.length).toBe(1);
    expect(ev[0].id).toBe(3);
  });

  it('GET /api/events supports pagination with before', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/events?before=3&limit=2',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    const ev = res.json();
    expect(ev.length).toBe(2);
    expect(ev[0].id).toBe(2);
    expect(ev[1].id).toBe(1);
  });

  it('GET /api/events/export.csv returns CSV with proper content-type and headers', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/events/export.csv?audit=1',
      headers: authHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment; filename="audit-events-');
    const body = res.body;
    expect(body.startsWith('id,time_utc,host,category,actor,type,target,message\r\n')).toBe(true);
    expect(body).toContain('admin');
    expect(body).toContain('power');
    expect(body).not.toContain('container exited with code 1');
  });
});

/* ---------- audit events written by the routes themselves ---------- */
describe('routes write audit events and keep them when a host is removed', () => {
  /** A monitor that writes real event rows, so the route-level audit trail can be asserted on. */
  const makeApp = async () => {
    const db = openDb(':memory:');
    const monitor = {
      logEvent: (hostId: string | null, type: string, target: string, message = '', meta?: { actor?: string; category?: string }) => {
        db.prepare('INSERT INTO events (ts, host_id, type, target, message, actor, category) VALUES (?,?,?,?,?,?,?)')
          .run(Date.now(), hostId, type, target, message, meta?.actor ?? null, meta?.category ?? null);
      },
      schedule: () => {},
    };
    const app = fastify();
    await app.register(cookie);
    registerRoutes(app, {
      db, pool: {} as never,
      poller: { forget() {}, pollHost: async () => undefined } as never,
      monitor: monitor as never,
      actions: {} as never, updates: {} as never,
      history: { forgetHost() {} } as never,
      gc: {} as never, kubeGc: {} as never, volumes: {} as never,
    });
    return { db, app, auth: { cookie: `cm_session=${createSession(db).token}`, 'x-cm-csrf': '1' } };
  };
  const addHost = (app: any, auth: any, name = 'box') =>
    app.inject({ method: 'POST', url: '/api/hosts', headers: auth, payload: { name, address: '10.0.0.9', sshPort: 22, sshUser: 'ops', authMethod: 'sharedKey' } });

  it('records host add and host remove with an actor and a category', async () => {
    const { db, app, auth } = await makeApp();
    const added = await addHost(app, auth, 'newbox');
    expect(added.statusCode).toBe(201);
    const id = added.json().id as string;

    const added$ = db.prepare("SELECT * FROM events WHERE type = 'action' AND target = 'newbox'").get() as any;
    expect(added$).toMatchObject({ actor: 'admin', category: 'edit', host_id: id });
    expect(added$.message).toContain('host added by admin');

    const removed = await app.inject({ method: 'DELETE', url: `/api/hosts/${id}`, headers: auth });
    expect(removed.statusCode).toBe(200);
    const removed$ = db.prepare("SELECT * FROM events WHERE message LIKE 'host removed by%'").get() as any;
    expect(removed$).toMatchObject({ actor: 'admin', category: 'edit', target: 'newbox' });
  });

  it('keeps the audit rows of a removed host but drops its docker events and alerts', async () => {
    const { db, app, auth } = await makeApp();
    const id = (await addHost(app, auth, 'gonebox')).json().id as string;
    const insert = db.prepare('INSERT INTO events (ts, host_id, type, target, message, actor, category) VALUES (?,?,?,?,?,?,?)');
    const seed = (type: string, message: string, actor: string | null, category: string | null) =>
      Number(insert.run(Date.now(), id, type, 'caddy', message, actor, category).lastInsertRowid);
    const dockerDie = seed('die', 'container died with exit code 1', null, null);
    const terminalOpen = seed('action', 'terminal (bash) opened by admin (UI)', 'admin', 'terminal');

    expect((await app.inject({ method: 'DELETE', url: `/api/hosts/${id}`, headers: auth })).statusCode).toBe(200);

    const left = db.prepare('SELECT id FROM events WHERE host_id = ? OR target = ?').all(id, 'gonebox') as { id: number }[];
    const ids = left.map(r => r.id);
    expect(ids).not.toContain(dockerDie); // docker noise goes with the host
    expect(ids).toContain(terminalOpen); // an administrator's actions are kept for 180 days
    expect(db.prepare("SELECT COUNT(*) n FROM events WHERE message LIKE 'host removed by%' AND host_id = ?").get(id)).toEqual({ n: 1 });
  });

  it('records alert settings changes with an actor and a category', async () => {
    const { db, app, auth } = await makeApp();
    const res = await app.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { diskPct: 90 } });
    expect(res.statusCode).toBe(200);
    const row = db.prepare("SELECT * FROM events WHERE target = 'alerts'").get() as any;
    expect(row).toMatchObject({ actor: 'admin', category: 'edit' });
    expect(row.message).toBe('alert settings changed by admin (UI)'); // fixed text, never the payload
  });
});
