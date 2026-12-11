import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { config } from '../src/config.js';
import { encrypt } from '../src/crypto.js';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';

beforeAll(() => { config.encryptionKey = 'test-key-registry'; });
afterEach(() => vi.unstubAllGlobals());

const app = async () => {
  const db = openDb(':memory:');
  const server = fastify();
  await server.register(cookie);
  await registerRoutes(server, { db, dataDir: '/tmp' } as never);
  db.prepare('INSERT INTO registry_creds(registry, username, secret_enc, updated_at) VALUES(?,?,?,?)').run('reg.example', 'bot', encrypt('s3cret'), 1);
  return { server, db, cookies: { cm_session: createSession(db).token } };
};

describe('POST /api/registries/:registry/test', () => {
  it('re-verifies the stored login with the stored password and changes nothing', async () => {
    const seen: (string | null)[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => {
      const a = new Headers(init?.headers).get('authorization'); seen.push(a);
      return a ? new Response('{}', { status: 200 }) : new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="r"' } });
    }));
    const { server, db, cookies } = await app();
    const before = db.prepare('SELECT * FROM registry_creds').all();
    const res = await server.inject({ method: 'POST', url: '/api/registries/reg.example/test', cookies, headers: { 'x-cm-csrf': '1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, registry: 'reg.example' });
    expect(seen).toContain(`Basic ${Buffer.from('bot:s3cret').toString('base64')}`);
    expect(db.prepare('SELECT * FROM registry_creds').all()).toEqual(before);
    await server.close();
  });

  it('reports rejected credentials as a 400 without echoing the password', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => new Response('', { status: 401, headers: new Headers(init?.headers).get('authorization') ? {} : { 'www-authenticate': 'Basic realm="r"' } })));
    const { server, cookies } = await app();
    const res = await server.inject({ method: 'POST', url: '/api/registries/reg.example/test', cookies, headers: { 'x-cm-csrf': '1' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/rejected/);
    expect(res.body).not.toContain('s3cret');
    await server.close();
  });

  it('answers 404 for a registry with no saved login, and 401 without a session', async () => {
    const { server, cookies } = await app();
    expect((await server.inject({ method: 'POST', url: '/api/registries/other.example/test', cookies, headers: { 'x-cm-csrf': '1' } })).statusCode).toBe(404);
    expect((await server.inject({ method: 'POST', url: '/api/registries/reg.example/test' })).statusCode).toBe(401);
    await server.close();
  });

  it('says so when the stored secret cannot be decrypted with this key', async () => {
    const { server, db, cookies } = await app();
    db.prepare("UPDATE registry_creds SET secret_enc = 'v1.AAAA.AAAA.AAAA'").run();
    const res = await server.inject({ method: 'POST', url: '/api/registries/reg.example/test', cookies, headers: { 'x-cm-csrf': '1' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/cannot be decrypted/);
    await server.close();
  });
});
