import { describe, expect, it } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../src/db.js';
import { registerAuthGate } from '../src/auth-gate.js';
import { createToken, tokenAllowed } from '../src/tokens.js';
import { migrateEvents } from '../src/audit.js';

function makeApp() {
  const db = openDb(':memory:');
  const app = fastify();
  app.register(cookie);
  registerAuthGate(app, db);
  const hit = (name: string) => async () => ({ reached: name });
  app.get('/api/health', hit('health'));
  app.get('/api/state', hit('state'));
  app.get('/api/tokens', hit('tokens'));
  app.post('/api/restore', hit('restore'));
  app.get('/api/backup', hit('backup'));
  app.get('/api/containers/:id/terminal', hit('terminal'));
  app.get('/api/stacks/:h/:n/compose', hit('compose'));
  app.post('/api/hosts', hit('hosts-add'));
  app.get('/api/onboard/:token', hit('onboard'));
  app.get('/index.html', hit('static'));
  return { app, db };
}

describe('percent-encoded paths cannot get around the gate', () => {
  it('no login: every encoding of an API path is refused', async () => {
    const { app } = makeApp();
    for (const url of ['/api/state', '/api/%73tate', '/%61pi/state', '/%61%70%69/state', '/%41pi/state'.replace('%41', '%61'), '/api/%73tate?x=1', '/%61pi/tokens', '/%61pi/backup']) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode, url).toBe(401);
    }
    expect((await app.inject({ method: 'POST', url: '/%61pi/restore' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/%61pi/hosts' })).statusCode).toBe(401);
  });
  it('a malformed escape is a 400, not a way through', async () => {
    const { app } = makeApp();
    expect((await app.inject({ method: 'GET', url: '/api/%E0%A4%A' })).statusCode).toBe(400);
  });
  it('open routes and static files stay open, also when encoded', async () => {
    const { app } = makeApp();
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/%68ealth' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/onboard/abc' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/index.html' })).statusCode).toBe(200);
  });
  it('a write token cannot reach session-only endpoints through an encoded path', async () => {
    const { app, db } = makeApp();
    const h = { authorization: `Bearer ${createToken(db, { name: 'w', scope: 'write' }).token}` };
    for (const [method, url] of [
      ['GET', '/api/tokens'], ['GET', '/api/%74okens'], ['GET', '/api/tok%65ns'], ['POST', '/api/%72estore'], ['GET', '/api/%62ackup'],
      ['GET', '/api/containers/abc/%74erminal'], ['GET', '/api/stacks/h/n/%63ompose'], ['POST', '/api/%68osts'], ['POST', '/%61pi/hosts'],
    ] as const) {
      const r = await app.inject({ method, url, headers: h });
      expect(r.statusCode, `${method} ${url}`).toBe(403);
      expect(r.json().error).toMatch(/login session/);
    }
    expect((await app.inject({ method: 'GET', url: '/api/%73tate', headers: h })).statusCode).toBe(200);
  });
  it('HEAD is held to the GET rules', async () => {
    const { app, db } = makeApp();
    const h = { authorization: `Bearer ${createToken(db, { name: 'r', scope: 'read' }).token}` };
    expect((await app.inject({ method: 'HEAD', url: '/api/backup', headers: h })).statusCode).toBe(403);
    expect(tokenAllowed('HEAD', '/api/backup', 'read')).toEqual({ allowed: false, reason: 'session-only' });
    expect(tokenAllowed('HEAD', '/api/stacks/h/n/compose', 'write')).toEqual({ allowed: false, reason: 'session-only' });
    expect(tokenAllowed('HEAD', '/api/state', 'read')).toEqual({ allowed: true });
  });
});

describe('events migration follow-ups', () => {
  const oldDb = () => {
    const db = openDb(':memory:');
    return db;
  };
  it('gives pre-token action rows without an actor to the admin, once, and clears the pseudo host id', () => {
    const db = oldDb();
    const ins = db.prepare('INSERT INTO events(ts, host_id, type, target, message, actor, category) VALUES(?,?,?,?,?,?,?)');
    ins.run(1, null, 'action', 'web', 'host settings changed', null, 'edit');
    ins.run(2, null, 'action', 'web', 'pinned SSH host key reset; the next connection pins the key it presents', null, null);
    ins.run(3, null, 'die', 'web', 'exit 1', null, null);
    ins.run(4, 'local', 'action', 'login', 'login by 10.0.0.1 succeeded', 'admin', 'auth');
    ins.run(5, null, 'action', 'x', 'something unrelated', null, null);
    migrateEvents(db);
    const rows = db.prepare('SELECT id, actor, category, host_id FROM events ORDER BY id').all();
    expect(rows).toEqual([
      { id: 1, actor: 'admin', category: 'edit', host_id: null },
      { id: 2, actor: 'admin', category: 'edit', host_id: null },
      { id: 3, actor: null, category: null, host_id: null },
      { id: 4, actor: 'admin', category: 'auth', host_id: null },
      { id: 5, actor: null, category: null, host_id: null },
    ]);
    migrateEvents(db);
    expect(db.prepare('SELECT id, actor, category, host_id FROM events ORDER BY id').all()).toEqual(rows);
  });
});
