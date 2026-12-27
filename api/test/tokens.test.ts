import { describe, expect, it } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../src/db.js';
import {
  createToken,
  findActiveByToken,
  hashToken,
  listTokens,
  newToken,
  parseBearer,
  revokeToken,
  tokenAllowed,
  tokenStatus,
  touchLastUsed,
  validateTokenInput,
} from '../src/tokens.js';
import { registerAuthGate } from '../src/auth-gate.js';
import { createSession } from '../src/auth.js';

describe('tokens pure helpers', () => {
  it('newToken format and uniqueness, hashToken stable, plain token not derivable', () => {
    const t1 = newToken();
    const t2 = newToken();
    expect(t1.token).toMatch(/^cmt_[A-Za-z0-9_-]{43}$/);
    expect(t2.token).toMatch(/^cmt_[A-Za-z0-9_-]{43}$/);
    expect(t1.token).not.toBe(t2.token);
    expect(t1.prefix).toBe(t1.token.slice(4, 12));

    const h1 = hashToken(t1.token);
    expect(h1).toHaveLength(64);
    expect(hashToken(t1.token)).toBe(h1);
    expect(t1.hash).toBe(h1);
    // SHA256 one-way: cannot derive plain token
    expect(h1).not.toContain(t1.token);
  });

  it('parseBearer extracts token', () => {
    expect(parseBearer(undefined)).toBeNull();
    expect(parseBearer('')).toBeNull();
    expect(parseBearer('Basic abc')).toBeNull();
    expect(parseBearer('Bearer cmt_12345')).toBe('cmt_12345');
    expect(parseBearer('bearer cmt_abc')).toBe('cmt_abc');
  });

  it('validateTokenInput checks limits, duplicates, and token caps', () => {
    const existing = [{ name: 'ci-bot' }];
    expect(validateTokenInput(null, existing)).toMatch(/Invalid/);
    expect(validateTokenInput({ name: '', scope: 'read' }, existing)).toMatch(/between 1 and 60/);
    expect(validateTokenInput({ name: 'a'.repeat(61), scope: 'read' }, existing)).toMatch(/between 1 and 60/);
    expect(validateTokenInput({ name: 'ci-bot', scope: 'read' }, existing)).toMatch(/already exists/i);
    expect(validateTokenInput({ name: 'CI-BOT', scope: 'read' }, existing)).toMatch(/already exists/i);
    expect(validateTokenInput({ name: 'valid_name-1.0', scope: 'invalid' }, existing)).toMatch(/Scope/);
    expect(validateTokenInput({ name: 'valid', scope: 'read', expiresInDays: 0 }, existing)).toMatch(/expiresInDays/);
    expect(validateTokenInput({ name: 'valid', scope: 'read', expiresInDays: 366 }, existing)).toMatch(/expiresInDays/);
    expect(validateTokenInput({ name: 'valid', scope: 'read', expiresInDays: 90 }, existing)).toBeNull();
    expect(validateTokenInput({ name: 'valid', scope: 'read', expiresInDays: null }, existing)).toBeNull();

    // 25 token cap
    const twentyFive = Array.from({ length: 25 }, (_, i) => ({ name: `tok-${i}` }));
    expect(validateTokenInput({ name: 'extra', scope: 'read' }, twentyFive)).toMatch(/Maximum limit of 25/);
  });

  it('tokenStatus handles active, expired, and revoked', () => {
    const now = 1000000;
    expect(tokenStatus({ expires_at: null, revoked_at: null }, now)).toBe('active');
    expect(tokenStatus({ expires_at: now + 5000, revoked_at: null }, now)).toBe('active');
    expect(tokenStatus({ expires_at: now, revoked_at: null }, now)).toBe('expired');
    expect(tokenStatus({ expires_at: now - 10, revoked_at: null }, now)).toBe('expired');
    expect(tokenStatus({ expires_at: null, revoked_at: now - 10 }, now)).toBe('revoked');
    // revoked takes precedence
    expect(tokenStatus({ expires_at: now - 100, revoked_at: now - 50 }, now)).toBe('revoked');
  });

  it('tokenAllowed verifies session-only endpoints and scope rules', () => {
    // Session-only: rejected for both read and write tokens
    const sessionOnly = [
      ['GET', '/api/tokens'],
      ['POST', '/api/tokens'],
      ['DELETE', '/api/tokens/xyz'],
      ['POST', '/api/restore'],
      ['GET', '/api/backup'],
      ['GET', '/api/backups'],
      ['DELETE', '/api/backups/b1.sqlite'],
      ['GET', '/api/containers/c1/terminal'],
      ['GET', '/api/hosts/h1/terminal'],
      ['POST', '/api/hosts/h1/stacks'],
      ['POST', '/api/hosts/h1/stacks/validate'],
      ['POST', '/api/hosts/h1/stacks/ports'],
      ['POST', '/api/compose/fetch'],
      ['GET', '/api/containers/c1/volumes/backups/v1.tar.gz'],
      ['DELETE', '/api/containers/c1/volumes/backups/v1.tar.gz'],
      ['PUT', '/api/settings'],
      ['PUT', '/api/tags'],
      ['POST', '/api/settings/slack-test'],
      ['POST', '/api/updates/digest'],
      ['POST', '/api/hosts'],
      ['POST', '/api/hosts/onboard'],
      ['GET', '/api/hosts/onboard/job1'],
      ['POST', '/api/kube/h1/gc'],
      ['POST', '/api/hosts/h1/gc'],
      ['DELETE', '/api/kube/h1/pods/apps/pod-1'],
      ['PUT', '/api/hosts/h1'],
      ['DELETE', '/api/hosts/h1'],
      ['PUT', '/api/registries'],
      ['DELETE', '/api/registries/reg1'],
      ['POST', '/api/registries/reg1/test'],
      ['GET', '/api/stacks/h1/mystack/compose'],
      ['PUT', '/api/stacks/h1/mystack/compose'],
    ];

    for (const [m, url] of sessionOnly) {
      expect(tokenAllowed(m, url, 'read')).toEqual({ allowed: false, reason: 'session-only' });
      expect(tokenAllowed(m, url, 'write')).toEqual({ allowed: false, reason: 'session-only' });
    }

    // Allowed endpoints
    // read tokens: allowed on GET/HEAD, rejected on POST/PUT/DELETE
    expect(tokenAllowed('GET', '/api/state', 'read')).toEqual({ allowed: true });
    expect(tokenAllowed('HEAD', '/api/state', 'read')).toEqual({ allowed: true });
    expect(tokenAllowed('GET', '/api/events', 'read')).toEqual({ allowed: true });
    expect(tokenAllowed('POST', '/api/containers/c1/action', 'read')).toEqual({ allowed: false, reason: 'read-only' });
    expect(tokenAllowed('POST', '/api/stacks/h1/mystack/action', 'read')).toEqual({ allowed: false, reason: 'read-only' });

    // write tokens: allowed on standard mutations
    expect(tokenAllowed('GET', '/api/state', 'write')).toEqual({ allowed: true });
    expect(tokenAllowed('POST', '/api/containers/c1/action', 'write')).toEqual({ allowed: true });
    expect(tokenAllowed('POST', '/api/stacks/h1/mystack/action', 'write')).toEqual({ allowed: true });
    expect(tokenAllowed('DELETE', '/api/containers/c1/volumes/backups/v1.tar.gz', 'write')).toEqual({ allowed: false, reason: 'session-only' });
    expect(tokenAllowed('POST', '/api/containers/c1/volumes/backup', 'write')).toEqual({ allowed: true });
    expect(tokenAllowed('POST', '/api/containers/c1/volumes/backup', 'read')).toEqual({ allowed: false, reason: 'read-only' });
    expect(tokenAllowed('GET', '/api/events', 'write')).toEqual({ allowed: true });
  });
});

describe('token db operations and throttle', () => {
  it('creates, lists, revokes and touches tokens', () => {
    const db = openDb(':memory:');
    const created = createToken(db, { name: 'deploy-key', scope: 'write', expiresInDays: 30 });
    expect(created.token).toMatch(/^cmt_/);
    expect(created.name).toBe('deploy-key');
    expect(created.scope).toBe('write');
    expect(created.status).toBe('active');

    // Never returns hash
    expect((created as any).hash).toBeUndefined();

    // List tokens
    const list = listTokens(db);
    expect(list).toHaveLength(1);
    expect((list[0] as any).hash).toBeUndefined();
    expect(list[0]!.name).toBe('deploy-key');

    // findActiveByToken
    const found = findActiveByToken(db, created.token);
    expect(found).not.toBeNull();
    expect(found!.id).toBe(created.id);

    // Throttle touchLastUsed: writes once, not again inside 60s, then again after
    const t0 = 1000000;
    expect(touchLastUsed(db, created.id, t0)).toBe(true);
    expect(touchLastUsed(db, created.id, t0 + 10000)).toBe(false);
    expect(touchLastUsed(db, created.id, t0 + 60001)).toBe(true);

    // Expired tokens do not count against the 25 active-token cap.
    const expDb = openDb(':memory:');
    const seeded = Array.from({ length: 25 }, (_, i) => createToken(expDb, { name: `exp-${i}`, scope: 'read', expiresInDays: 1 }));
    expDb.prepare('UPDATE api_tokens SET expires_at = ? WHERE id IN (' + seeded.map(() => '?').join(',') + ')').run(Date.now() - 1000, ...seeded.map(t => t.id));
    expect(createToken(expDb, { name: 'replacement', scope: 'read' }).status).toBe('active');

    // Revoke
    expect(revokeToken(db, created.id)).toBe(true);
    expect(findActiveByToken(db, created.token)).toBeNull();
    expect(listTokens(db)[0]!.status).toBe('revoked');
    // Idempotent
    expect(revokeToken(db, created.id)).toBe(true);
    expect(revokeToken(db, 'nonexistent')).toBe(false);
  });
});

describe('auth-gate integration via app.inject', () => {
  function makeApp() {
    const db = openDb(':memory:');
    const app = fastify();
    app.register(cookie);
    registerAuthGate(app, db);

    app.get('/api/health', async () => ({ ok: true }));
    app.get('/api/state', async req => ({ actor: req.actor }));
    app.post('/api/containers/:id/action', async req => ({ actor: req.actor, ok: true }));
    app.get('/api/tokens', async () => ({ ok: true }));
    app.post('/api/tokens', async () => ({ ok: true }));

    return { app, db };
  }

  it('valid read token on GET passes and sets req.actor', async () => {
    const { app, db } = makeApp();
    const t = createToken(db, { name: 'ci-reader', scope: 'read' });

    const res = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { authorization: `Bearer ${t.token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ actor: 'token:ci-reader' });
  });

  it('read token on POST gets 403 read-only', async () => {
    const { app, db } = makeApp();
    const t = createToken(db, { name: 'ci-reader', scope: 'read' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/containers/c1/action',
      headers: { authorization: `Bearer ${t.token}` },
      payload: { action: 'restart' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'this token is read-only' });
  });

  it('write token on /api/tokens gets 403 session-only', async () => {
    const { app, db } = makeApp();
    const t = createToken(db, { name: 'deployer', scope: 'write' });

    const res = await app.inject({
      method: 'GET',
      url: '/api/tokens',
      headers: { authorization: `Bearer ${t.token}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'this endpoint needs a login session' });
  });

  it('write token on allowed POST passes and needs no x-cm-csrf header', async () => {
    const { app, db } = makeApp();
    const t = createToken(db, { name: 'deployer', scope: 'write' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/containers/c1/action',
      headers: { authorization: `Bearer ${t.token}` },
      payload: { action: 'restart' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ actor: 'token:deployer', ok: true });
  });

  it('revoked, expired, and wrong tokens get 401', async () => {
    const { app, db } = makeApp();
    const t = createToken(db, { name: 'rev', scope: 'read' });
    revokeToken(db, t.id);

    const r1 = await app.inject({ method: 'GET', url: '/api/state', headers: { authorization: `Bearer ${t.token}` } });
    expect(r1.statusCode).toBe(401);

    const exp = createToken(db, { name: 'exp', scope: 'read', expiresInDays: 1 });
    db.prepare('UPDATE api_tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, exp.id);

    const r2 = await app.inject({ method: 'GET', url: '/api/state', headers: { authorization: `Bearer ${exp.token}` } });
    expect(r2.statusCode).toBe(401);

    const r3 = await app.inject({ method: 'GET', url: '/api/state', headers: { authorization: 'Bearer cmt_invalidbogustoken' } });
    expect(r3.statusCode).toBe(401);
  });

  it('cookie without csrf header on POST gets 403', async () => {
    const { app, db } = makeApp();
    const sessionCookie = `cm_session=${createSession(db).token}`;

    const r1 = await app.inject({
      method: 'POST',
      url: '/api/containers/c1/action',
      headers: { cookie: sessionCookie },
      payload: { action: 'restart' },
    });
    expect(r1.statusCode).toBe(403);
    expect(r1.json()).toEqual({ error: 'missing csrf header' });

    const r2 = await app.inject({
      method: 'POST',
      url: '/api/containers/c1/action',
      headers: { cookie: sessionCookie, 'x-cm-csrf': '1' },
      payload: { action: 'restart' },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toEqual({ actor: 'admin', ok: true });
  });

  it('/api/health stays open', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('6 bad tokens from one IP leads to 429 rate limit', async () => {
    const { app } = makeApp();
    const remoteAddress = '192.0.2.42';

    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/state',
        remoteAddress,
        headers: { authorization: `Bearer cmt_bogus${i}` },
      });
      expect(res.statusCode).toBe(401);
    }

    const blocked = await app.inject({
      method: 'GET',
      url: '/api/state',
      remoteAddress,
      headers: { authorization: 'Bearer cmt_bogus6' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: expect.stringMatching(/Too many attempts/) });
  });
});
