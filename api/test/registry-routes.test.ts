import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { config } from '../src/config.js';
import { encrypt } from '../src/crypto.js';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';
import { normalizeScope, pickScope } from '../src/registry.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

beforeAll(() => { config.encryptionKey = 'test-key-registry'; });
afterEach(() => vi.unstubAllGlobals());

const app = async () => {
  const db = openDb(':memory:');
  const server = fastify();
  await server.register(cookie);
  await registerRoutes(server, { db, dataDir: '/tmp', monitor: { logEvent: () => undefined } } as never);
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
    expect(res.json()).toEqual({ ok: true, registry: 'reg.example', scope: '' });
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
    // a name that is not a registry host never reaches the network
    const fetchSpy = vi.fn(); vi.stubGlobal('fetch', fetchSpy);
    expect((await server.inject({ method: 'POST', url: '/api/registries/' + encodeURIComponent('a b@evil') + '/test', cookies, headers: { 'x-cm-csrf': '1' } })).statusCode).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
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

const ok200 = () => vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => new Headers(init?.headers).get('authorization')
  ? new Response('{}', { status: 200 }) : new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="r"' } })));
const H = { 'x-cm-csrf': '1' };

describe('registry scopes', () => {
  it('normalizes a scope and refuses anything that is not a path', () => {
    expect(normalizeScope(' /Acme/Team/ ')).toBe('acme/team');
    expect(normalizeScope(undefined)).toBe('');
    expect(() => normalizeScope('acme team')).toThrow(/Invalid scope/);
    expect(() => normalizeScope('a//b')).toThrow();
    expect(() => normalizeScope('../x')).toThrow();
  });

  it('picks the longest matching scope, falls back to the registry-wide login, and never matches a longer name', () => {
    const rows = [{ scope: '', id: 'any' }, { scope: 'acme', id: 'acme' }, { scope: 'acme/team', id: 'team' }];
    expect(pickScope(rows, 'acme/team/app')?.id).toBe('team');
    expect(pickScope(rows, 'acme/other')?.id).toBe('acme');
    expect(pickScope(rows, 'acme')?.id).toBe('acme');
    expect(pickScope(rows, 'acmecorp/app')?.id).toBe('any');
    expect(pickScope(rows, 'other/app')?.id).toBe('any');
    expect(pickScope([{ scope: 'acme', id: 'acme' }], 'other/app')).toBeUndefined();
  });

  it('keeps one login per registry and scope, and answers only for the scope asked', async () => {
    ok200();
    const { server, db, cookies } = await app();
    const put = (body: object) => server.inject({ method: 'PUT', url: '/api/registries', cookies, headers: H, payload: body });
    expect((await put({ registry: 'ghcr.io', scope: 'acme', username: 'a', password: 'pa' })).statusCode).toBe(200);
    expect((await put({ registry: 'ghcr.io', scope: 'beta', username: 'b', password: 'pb' })).statusCode).toBe(200);
    expect((await put({ registry: 'ghcr.io', username: 'any', password: 'pc' })).json()).toMatchObject({ registry: 'ghcr.io', scope: '' });
    expect((await put({ registry: 'ghcr.io', scope: 'bad scope', username: 'x', password: 'y' })).statusCode).toBe(400);
    const list = (await server.inject({ method: 'GET', url: '/api/registries', cookies })).json();
    expect(list.map((r: any) => `${r.registry}|${r.scope}|${r.username}`)).toEqual(['ghcr.io||any', 'ghcr.io|acme|a', 'ghcr.io|beta|b', 'reg.example||bot']);
    expect(JSON.stringify(list)).not.toMatch(/pa|pb|pc|secret/);
    // replacing one scope leaves the others alone
    await put({ registry: 'ghcr.io', scope: 'acme', username: 'a2', password: 'pa2' });
    expect(db.prepare("SELECT username FROM registry_creds WHERE registry='ghcr.io' AND scope='beta'").get()).toEqual({ username: 'b' });
    expect(db.prepare("SELECT username FROM registry_creds WHERE registry='ghcr.io' AND scope='acme'").get()).toEqual({ username: 'a2' });
    await server.close();
  });

  it('tests and deletes the scope named in the query, and 404s on another', async () => {
    ok200();
    const { server, db, cookies } = await app();
    db.prepare("INSERT INTO registry_creds(registry, scope, username, secret_enc, updated_at) VALUES('ghcr.io','acme','a',?,1)").run(encrypt('pa'));
    db.prepare("INSERT INTO registry_creds(registry, scope, username, secret_enc, updated_at) VALUES('ghcr.io','',  'any',?,1)").run(encrypt('pc'));
    expect((await server.inject({ method: 'POST', url: '/api/registries/ghcr.io/test?scope=acme', cookies, headers: H })).json()).toMatchObject({ ok: true, scope: 'acme' });
    expect((await server.inject({ method: 'POST', url: '/api/registries/ghcr.io/test?scope=nope', cookies, headers: H })).statusCode).toBe(404);
    expect((await server.inject({ method: 'DELETE', url: '/api/registries/ghcr.io?scope=acme', cookies, headers: H })).statusCode).toBe(200);
    expect(db.prepare("SELECT scope FROM registry_creds WHERE registry='ghcr.io'").all()).toEqual([{ scope: '' }]);
    expect((await server.inject({ method: 'DELETE', url: '/api/registries/ghcr.io?scope=acme', cookies, headers: H })).statusCode).toBe(404);
    await server.close();
  });

  it('clears cached answers only under the scope that changed', async () => {
    ok200();
    const { server, db, cookies } = await app();
    const ins = db.prepare('INSERT INTO registry_cache(key, digest, error, checked_at) VALUES(?,?,?,?)');
    for (const k of ['ghcr.io/acme/app:1', 'ghcr.io/acmecorp/app:1', 'ghcr.io/other/app:1']) ins.run(k, 'sha256:x', null, 1);
    await server.inject({ method: 'PUT', url: '/api/registries', cookies, headers: H, payload: { registry: 'ghcr.io', scope: 'acme', username: 'a', password: 'p' } });
    expect(db.prepare('SELECT key FROM registry_cache ORDER BY key').all()).toEqual([{ key: 'ghcr.io/acmecorp/app:1' }, { key: 'ghcr.io/other/app:1' }]);
    await server.close();
  });
});

describe('registry_creds migration', () => {
  it('rebuilds a table from an older release once, keeping every login as registry-wide', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-mig-')), 'old.sqlite');
    const old = new Database(file);
    old.exec('CREATE TABLE registry_creds (registry TEXT PRIMARY KEY, username TEXT NOT NULL, secret_enc TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    old.prepare('INSERT INTO registry_creds VALUES(?,?,?,?)').run('ghcr.io', 'u', 'enc', 5);
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = openDb(file);
      expect(db.prepare('SELECT registry, scope, username, secret_enc, updated_at FROM registry_creds').all()).toEqual([{ registry: 'ghcr.io', scope: '', username: 'u', secret_enc: 'enc', updated_at: 5 }]);
      expect(() => db.prepare("INSERT INTO registry_creds VALUES('ghcr.io','acme','x','e',1)").run()).not.toThrow();
      db.prepare("DELETE FROM registry_creds WHERE scope = 'acme'").run();
      db.close();
    }
  });
});
