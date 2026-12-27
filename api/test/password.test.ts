import cookie from '@fastify/cookie';
import fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createToken } from '../src/tokens.js';
import {
  countSessions,
  createSession,
  deleteOtherSessions,
  deleteSession,
  parseSessionToken,
  pruneSessions,
  readSession,
  SESSION_TTL_MS,
} from '../src/sessions.js';
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, parseStoredPassword, passwordProblems, verifyPasswordHash } from '../src/password.js';
import { changePassword, loginBlocked, loginFailed, loginOk, passwordInfo, PASSWORD_SETTING, pruneLoginAttempts, storedPassword, verifyPassword } from '../src/auth.js';

describe('password policy', () => {
  it('rejects empty and short passwords, accepts the minimum length', () => {
    expect(passwordProblems('')).toEqual(['Enter a new password.']);
    expect(passwordProblems('short')).toEqual([`Use at least ${MIN_PASSWORD_LENGTH} characters.`]);
    expect(passwordProblems('x'.repeat(MIN_PASSWORD_LENGTH - 1))).toHaveLength(1);
    expect(passwordProblems('x'.repeat(MIN_PASSWORD_LENGTH))).toEqual([]);
    expect(passwordProblems('correct horse battery staple')).toEqual([]);
  });

  it('rejects an over-long password, a NUL character and an unchanged password', () => {
    expect(passwordProblems('x'.repeat(MAX_PASSWORD_LENGTH + 1))).toEqual([`Use at most ${MAX_PASSWORD_LENGTH} characters.`]);
    expect(passwordProblems(`abc\0defghijklmn`)).toEqual(['The password cannot contain a NUL character.']);
    expect(passwordProblems('same-password-1', 'same-password-1')).toEqual(['The new password must differ from the current one.']);
    expect(passwordProblems('same-password-2', 'same-password-1')).toEqual([]);
  });
});

describe('password hashing', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const stored = await hashPassword('a-long-enough-secret');
    expect(stored.hash).not.toContain('a-long-enough-secret');
    expect(await verifyPasswordHash('a-long-enough-secret', stored)).toBe(true);
    expect(await verifyPasswordHash('a-long-enough-secreT', stored)).toBe(false);
    expect(await verifyPasswordHash('', stored)).toBe(false);
  });

  it('salts every hash, so the same password never produces the same value', async () => {
    const a = await hashPassword('a-long-enough-secret');
    const b = await hashPassword('a-long-enough-secret');
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
    expect(await verifyPasswordHash('a-long-enough-secret', a)).toBe(true);
    expect(await verifyPasswordHash('a-long-enough-secret', b)).toBe(true);
  });

  it('parseStoredPassword ignores junk instead of throwing', () => {
    expect(parseStoredPassword(null)).toBeNull();
    expect(parseStoredPassword('admin')).toBeNull();
    expect(parseStoredPassword({})).toBeNull();
    expect(parseStoredPassword({ salt: 'x', hash: 'y', changedAt: 1 })).toBeNull(); // wrong byte lengths
    expect(parseStoredPassword({ salt: 'x', hash: 'y' })).toBeNull(); // no timestamp
    expect(parseStoredPassword({ salt: 'x', hash: 'y', changedAt: Number.NaN })).toBeNull();
  });

  it('round-trips through JSON the way the settings table stores it', async () => {
    const stored = await hashPassword('a-long-enough-secret', 1700000000000);
    const parsed = parseStoredPassword(JSON.parse(JSON.stringify(stored)));
    expect(parsed).toEqual(stored);
    expect(await verifyPasswordHash('a-long-enough-secret', parsed!)).toBe(true);
  });
});

describe('session cookie format', () => {
  const id = '6f1a3c2e-1b4d-4f6a-9c3e-2b8d7a5f0c11';
  const secret = 's'.repeat(43);

  it('parses <id>.<secret>', () => {
    expect(parseSessionToken(`${id}.${secret}`)).toEqual({ id, secret });
  });

  it('rejects malformed values without touching the database', () => {
    expect(parseSessionToken(undefined)).toBeNull();
    expect(parseSessionToken('')).toBeNull();
    expect(parseSessionToken('no-dot')).toBeNull();
    expect(parseSessionToken(`${id}.`)).toBeNull();
    expect(parseSessionToken(`.${secret}`)).toBeNull();
    expect(parseSessionToken(`not-a-uuid.${secret}`)).toBeNull();
    expect(parseSessionToken(`${id}.tooshort`)).toBeNull();
  });
});

describe('sessions in the database', () => {
  it('creates a session that reads back, and refuses a tampered secret', () => {
    const db = openDb(':memory:');
    const { token } = createSession(db);
    const info = readSession(db, token);
    expect(info?.user).toBe('admin');
    expect(info?.expiresAt).toBeGreaterThan(Date.now());

    const [id, secret] = token.split('.');
    expect(readSession(db, `${id}.${secret!.slice(0, -1)}x`)).toBeNull(); // wrong secret, right id
    expect(readSession(db, `${crypto.randomUUID()}.${secret}`)).toBeNull(); // right secret, no row
    expect(parseSessionToken(token)).not.toBeNull();
    expect(countSessions(db)).toBe(1);
  });

  it('expires a session and prunes it', () => {
    const db = openDb(':memory:');
    const { token } = createSession(db);
    const later = Date.now() + SESSION_TTL_MS + 1000;
    expect(readSession(db, token, later)).toBeNull();
    expect(countSessions(db)).toBe(0);
    expect(pruneSessions(db)).toBe(0);
  });

  it('deleteSession removes only the matching cookie; deleteOtherSessions keeps one', () => {
    const db = openDb(':memory:');
    const a = createSession(db), b = createSession(db), c = createSession(db);
    expect(deleteSession(db, 'garbage')).toBe(0);
    expect(countSessions(db)).toBe(3);
    expect(deleteSession(db, b.token)).toBe(1);
    expect(readSession(db, b.token)).toBeNull();
    expect(deleteOtherSessions(db, readSession(db, a.token)!.id)).toBe(1); // c goes, a stays
    expect(readSession(db, a.token)).not.toBeNull();
    expect(countSessions(db)).toBe(1);
  });
});

describe('password storage in settings', () => {
  it('starts empty, then the stored hash wins over the bootstrap secret', async () => {
    const db = openDb(':memory:');
    expect(storedPassword(db)).toBeNull();
    expect(passwordInfo(db)).toEqual({ source: 'generated', changedAt: null });

    const changedAt = await changePassword(db, 'a-long-enough-secret');
    expect(passwordInfo(db)).toEqual({ source: 'settings', changedAt });
    expect(await verifyPassword(db, 'a-long-enough-secret')).toBe(true);
    expect(await verifyPassword(db, 'a-long-enough-secreT')).toBe(false);
    expect(await verifyPassword(db, '')).toBe(false);

    // The raw setting is a hash object, never the password.
    const raw = db.prepare('SELECT value FROM settings WHERE key = ?').get(PASSWORD_SETTING) as { value: string };
    expect(raw.value).not.toContain('a-long-enough-secret');
  });

  it('a corrupted setting falls back to the generated password instead of locking everyone out', () => {
    const db = openDb(':memory:');
    db.prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run(PASSWORD_SETTING, '"not-an-object"');
    expect(storedPassword(db)).toBeNull();
    expect(passwordInfo(db).source).toBe('generated');
  });
});

/* ---------- HTTP: the password endpoint ---------- */
describe('password HTTP endpoints', () => {
  const makeApp = async () => {
    const db = openDb(':memory:');
    const app = fastify();
    await app.register(cookie);
    registerRoutes(app, {
      db, pool: {} as never, poller: {} as never, monitor: { logEvent() {}, schedule() {} } as never,
      actions: {} as never, updates: {} as never, history: {} as never, gc: {} as never, kubeGc: {} as never, volumes: {} as never,
    });
    return { app, db };
  };
  const change = (app: Awaited<ReturnType<typeof makeApp>>['app'], cookie: string, body: unknown) =>
    app.inject({ method: 'POST', url: '/api/auth/password', headers: { cookie, 'x-cm-csrf': '1' }, payload: body as never });

  it('needs a login session, not an API token', async () => {
    const { app, db } = await makeApp();
    expect((await change(app, '', { current: 'x', next: 'a-long-enough-secret' })).statusCode).toBe(401);

    const token = createToken(db, { name: 'deploy', scope: 'write', expiresInDays: 30 });
    const res = await app.inject({
      method: 'POST', url: '/api/auth/password',
      headers: { authorization: `Bearer ${token.token}`, 'x-cm-csrf': '1' },
      payload: { current: 'x', next: 'a-long-enough-secret' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/login session/);
  });

  it('rejects a wrong current password, an unchanged one and a short one', async () => {
    const { app, db } = await makeApp();
    const cookie = `cm_session=${createSession(db).token}`;

    const wrong = await change(app, cookie, { current: 'nope', next: 'a-long-enough-secret' });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error).toMatch(/current password is wrong/i);

    const missing = await change(app, cookie, { next: 'a-long-enough-secret' });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/current password/i);

    await changePassword(db, 'current-password-1');
    const same = await change(app, cookie, { current: 'current-password-1', next: 'current-password-1' });
    expect(same.statusCode).toBe(400);
    expect(same.json().error).toMatch(/differ/i);

    const short = await change(app, cookie, { current: 'current-password-1', next: 'short' });
    expect(short.statusCode).toBe(400);
    expect(short.json().error).toMatch(new RegExp(String(MIN_PASSWORD_LENGTH)));
    expect(await verifyPassword(db, 'current-password-1')).toBe(true); // nothing changed on a rejection
  });

  it('changes the password, keeps the calling session and signs out the others', async () => {
    const { app, db } = await makeApp();
    const mine = createSession(db).token;
    const other = createSession(db).token;
    const cookie = `cm_session=${mine}`;
    await changePassword(db, 'old-password-1234');

    const res = await change(app, cookie, { current: 'old-password-1234', next: 'brand-new-password' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, revoked: 1 });

    expect(await verifyPassword(db, 'brand-new-password')).toBe(true);
    expect(await verifyPassword(db, 'old-password-1234')).toBe(false);
    expect(readSession(db, mine)).not.toBeNull();
    expect(readSession(db, other)).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie } })).statusCode).toBe(200);
  });

  it('signs out other sessions on request, and reports where the password comes from', async () => {
    const { app, db } = await makeApp();
    const mine = createSession(db).token;
    createSession(db); createSession(db);
    const headers = { cookie: `cm_session=${mine}`, 'x-cm-csrf': '1' };

    const before = await app.inject({ method: 'GET', url: '/api/settings', headers });
    expect(before.json().password).toEqual({ source: 'generated', changedAt: null });

    const res = await app.inject({ method: 'DELETE', url: '/api/auth/sessions', headers });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, revoked: 2 });
    expect(countSessions(db)).toBe(1);
    expect(readSession(db, mine)).not.toBeNull();

    await changePassword(db, 'another-long-secret');
    const again = await app.inject({ method: 'DELETE', url: '/api/auth/sessions', headers });
    expect(again.json()).toEqual({ ok: true, revoked: 0 }); // no-op, no error
    const after = await app.inject({ method: 'GET', url: '/api/settings', headers });
    expect(after.json().password.source).toBe('settings');
    expect(after.json().password.changedAt).toBeGreaterThan(0);
  });

  it('logout deletes the session row, so the cookie cannot be replayed', async () => {
    const { app, db } = await makeApp();
    const token = createSession(db).token;
    const headers = { cookie: `cm_session=${token}`, 'x-cm-csrf': '1' };
    expect((await app.inject({ method: 'GET', url: '/api/settings', headers })).statusCode).toBe(200);

    const out = await app.inject({ method: 'POST', url: '/api/logout', headers });
    expect(out.statusCode).toBe(200);
    expect(readSession(db, token)).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/settings', headers })).statusCode).toBe(401);
  });

  it('a tampered cookie is rejected, and login issues a working one', async () => {
    const { app, db } = await makeApp();
    const { token } = createSession(db);
    const [id, secret] = token.split('.');
    expect((await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie: `cm_session=${id}.${secret}x` } })).statusCode).toBe(401);

    await changePassword(db, 'a-long-enough-secret');
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'a-long-enough-secret' } });
    expect(login.statusCode).toBe(200);
    const setCookie = String(login.headers['set-cookie']);
    const issued = /cm_session=([^;]+)/.exec(setCookie)?.[1] ?? '';
    expect(readSession(db, issued)).not.toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/session', headers: { cookie: `cm_session=${issued}` } })).json()).toEqual({ authenticated: true });
  });
});


describe('login attempt map', () => {
  it('prunes expired IP windows and stops blocking once the window has passed', () => {
    const ip = '203.0.113.77';
    const t0 = 1_000_000;
    try {
      for (let i = 0; i < 5; i++) loginFailed(ip, t0 + i);
      expect(loginBlocked(ip, t0 + 10)).toBe(true);
      expect(pruneLoginAttempts(t0 + 16 * 60_000)).toBeGreaterThanOrEqual(1);
      expect(loginBlocked(ip, t0 + 16 * 60_000)).toBe(false);
    } finally { loginOk(ip); }
  });
});
