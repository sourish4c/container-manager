import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { addMute, isMuted, listMutes, removeMute, type Mute } from '../src/mutes.js';
import { History } from '../src/history.js';
import { collectUpdates } from '../src/digest.js';
import { headDigest, normalizeRegistry, parseRef, testCreds } from '../src/registry.js';

const mute = (o: Partial<Mute>): Mute => ({ id: 1, scope: 'host', hostId: 'h1', target: null, reason: '', startsAt: 0, endsAt: 1000, createdAt: 0, ...o });
const subj = (o: Partial<{ hostId: string; target: string; stack: string | null; type: string }> = {}) => ({ hostId: 'h1', target: 'web', stack: null, type: 'Container stopped', ...o });

describe('isMuted', () => {
  it('host mute covers everything on that host only', () => {
    expect(isMuted([mute({})], subj(), 500)).toBe(true);
    expect(isMuted([mute({})], subj({ type: 'Host unreachable', target: 'h1' }), 500)).toBe(true);
    expect(isMuted([mute({})], subj({ hostId: 'h2' }), 500)).toBe(false);
  });
  it('respects the time window', () => {
    expect(isMuted([mute({ startsAt: 100 })], subj(), 50)).toBe(false);
    expect(isMuted([mute({})], subj(), 1000)).toBe(false);
  });
  it('stack mute covers members and stack incidents', () => {
    const m = [mute({ scope: 'stack', target: 'media' })];
    expect(isMuted(m, subj({ stack: 'media' }), 1)).toBe(true);
    expect(isMuted(m, subj({ stack: 'media', target: 'media', type: 'Stack down' }), 1)).toBe(true);
    expect(isMuted(m, subj({ stack: 'other' }), 1)).toBe(false);
    expect(isMuted(m, subj(), 1)).toBe(false);
  });
  it('container mute covers only that container, not stack-level incidents', () => {
    const m = [mute({ scope: 'container', target: 'web' })];
    expect(isMuted(m, subj(), 1)).toBe(true);
    expect(isMuted(m, subj({ target: 'db' }), 1)).toBe(false);
    expect(isMuted(m, subj({ target: 'web', stack: 'web', type: 'Stack degraded' }), 1)).toBe(false);
  });
});

describe('mutes table', () => {
  it('add, list active, remove', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO hosts(id,name,address,ssh_user,status,created_at) VALUES('h1','a','10.0.0.1','u','online',1)").run();
    const now = Date.now();
    const id = addMute(db, { scope: 'host', hostId: 'h1', target: null, reason: 'patching', startsAt: now, endsAt: now + 60000 });
    addMute(db, { scope: 'host', hostId: 'h1', target: null, reason: 'old', startsAt: now - 9000, endsAt: now - 1000 });
    const l = listMutes(db, now);
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ id, hostName: 'a', reason: 'patching' });
    expect(removeMute(db, id)?.reason).toBe('patching');
    expect(listMutes(db, now)).toHaveLength(0);
    db.prepare("DELETE FROM hosts WHERE id='h1'").run();
  });
});

describe('History', () => {
  it('stores at most one sample a minute and buckets queries', () => {
    const db = openDb(':memory:');
    const h = new History(db);
    const t0 = 1_700_000_000_000;
    h.record('c', 'h1/web', 10, 100, t0);
    h.record('c', 'h1/web', 99, 999, t0 + 10_000); // too soon, dropped
    h.record('c', 'h1/web', 30, 300, t0 + 60_000);
    expect((db.prepare('SELECT COUNT(*) n FROM metrics').get() as { n: number }).n).toBe(2);
    const pts = h.query('c', 'h1/web', '1h', 240, t0 + 120_000);
    expect(pts.map(p => p.cpu)).toEqual([10, 30]);
    expect(h.query('c', 'h1/other', '1h', 240, t0 + 120_000)).toEqual([]);
    h.prune(t0 + 8 * 86400_000);
    expect((db.prepare('SELECT COUNT(*) n FROM metrics').get() as { n: number }).n).toBe(0);
  });
  it('averages inside a bucket for long ranges', () => {
    const db = openDb(':memory:');
    const h = new History(db);
    const t0 = 1_700_000_040_000;
    for (let i = 0; i < 4; i++) h.record('h', 'h1', 10 * (i + 1), 50, t0 + i * 60_000);
    const pts = h.query('h', 'h1', '7d', 240, t0 + 300_000);
    expect(pts.length).toBeLessThanOrEqual(2);
    expect(pts.length).toBeGreaterThan(0);
    expect(pts.reduce((a, p) => a + p.cpu, 0) / pts.length).toBeGreaterThan(10);
  });
});

describe('metrics migration', () => {
  it('moves old per-row kind/ref samples into series + compact table and drops write-only tables', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-mig-'));
    const file = path.join(dir, 'old.sqlite');
    const old = new Database(file);
    old.exec(`CREATE TABLE metrics (ts INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, cpu REAL NOT NULL, mem REAL NOT NULL);
      CREATE INDEX idx_metrics ON metrics(kind, ref, ts);
      CREATE TABLE poll_history (id INTEGER PRIMARY KEY, host_id TEXT);
      CREATE TABLE image_digest_seen (id INTEGER PRIMARY KEY, host_id TEXT);`);
    const ins = old.prepare('INSERT INTO metrics VALUES(?,?,?,?,?)');
    const now = Date.now();
    for (let i = 0; i < 5; i++) { ins.run(now - (5 - i) * 60000, 'c', 'h1/web', i, 100 + i); ins.run(now - (5 - i) * 60000, 'h', 'h1', i * 2, 50); }
    old.close();
    const db = openDb(file);
    const cols = (db.prepare("SELECT name FROM pragma_table_info('metrics')").all() as { name: string }[]).map(c => c.name);
    expect(cols).toEqual(['sid', 'ts', 'cpu', 'mem']);
    expect((db.prepare('SELECT COUNT(*) n FROM series').get() as { n: number }).n).toBe(2);
    const pts = new History(db).query('c', 'h1/web', '1h', 240, now, 1);
    expect(pts.map(p => p.cpu)).toEqual([0, 1, 2, 3, 4]);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('metrics_old','poll_history','image_digest_seen')").get()).toBeUndefined();
    db.close();
    expect(() => openDb(file).close()).not.toThrow(); // idempotent on a second start
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('forgetHost removes a host and its container series; prune drops empty series', () => {
    const db = openDb(':memory:');
    const h = new History(db);
    const now = Date.now();
    h.record('c', 'h1/web', 1, 1, now); h.record('c', 'h2/web', 1, 1, now); h.record('h', 'h1', 1, 1, now);
    h.forgetHost('h1');
    expect((db.prepare('SELECT ref FROM series').all() as { ref: string }[]).map(r => r.ref)).toEqual(['h2/web']);
    expect((db.prepare('SELECT COUNT(*) n FROM metrics').get() as { n: number }).n).toBe(1);
    h.prune(now + 8 * 86400000);
    expect((db.prepare('SELECT COUNT(*) n FROM series').get() as { n: number }).n).toBe(0);
  });
});

describe('History resolution', () => {
  it('step overrides auto bucketing', () => {
    const db = openDb(':memory:');
    const h = new History(db);
    const t0 = 1_700_000_040_000;
    for (let i = 0; i < 10; i++) h.record('c', 'h1/web', i * 10, 100, t0 + i * 60_000);
    const now = t0 + 11 * 60_000;
    expect(h.query('c', 'h1/web', '24h', 240, now, 1)).toHaveLength(10);
    const five = h.query('c', 'h1/web', '24h', 240, now, 5);
    expect(five.length).toBeLessThanOrEqual(3);
    expect(five.length).toBeGreaterThan(1);
  });
});

describe('digest', () => {
  it('lists only containers with an update, grouped by host', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO hosts(id,name,address,ssh_user,status,created_at) VALUES('h1','a','10.0.0.1','u','online',1)").run();
    const ins = db.prepare("INSERT INTO containers(id,host_id,container_id,name,image,state,updated_at) VALUES(?,?,?,?,?,'running',1)");
    ins.run('h1/1', 'h1', '1', 'web', 'nginx:1'); ins.run('h1/2', 'h1', '2', 'db', 'postgres:16');
    const st = db.prepare('INSERT INTO image_status(host_id, ref, state, checked_at) VALUES(?,?,?,1)');
    st.run('h1', 'nginx:1', 'update-available'); st.run('h1', 'postgres:16', 'up-to-date');
    expect(collectUpdates(db)).toEqual([{ host: 'a', items: [{ name: 'web', image: 'nginx:1', stack: null, state: 'update-available' }] }]);
  });
});

describe('registry credentials', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('normalizes registry names', () => {
    expect(normalizeRegistry('https://GHCR.io/')).toBe('ghcr.io');
    expect(normalizeRegistry('index.docker.io')).toBe('docker.io');
    expect(normalizeRegistry('registry.example.com:5000/path')).toBe('registry.example.com:5000');
  });
  it('sends Basic auth to the token endpoint and Bearer to the registry', async () => {
    const calls: { url: string; auth: string | null; method: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: URL | string, init?: RequestInit) => {
      const url = String(u); const auth = new Headers(init?.headers).get('authorization');
      calls.push({ url, auth, method: init?.method ?? 'GET' });
      if (url.startsWith('https://auth.example/token')) return auth?.startsWith('Basic ') ? new Response(JSON.stringify({ token: 'T' })) : new Response('', { status: 401 });
      if (auth === 'Bearer T') return new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:abc' } });
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://auth.example/token",service="r"' } });
    }));
    expect(await headDigest(parseRef('reg.example/team/app:1'), { username: 'u', password: 'p' })).toBe('sha256:abc');
    expect(calls.find(c => c.url.startsWith('https://auth.example'))?.auth).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
  });
  it('reports private image without creds and rejected creds with wrong ones', async () => {
    vi.stubGlobal('fetch', vi.fn(async (u: URL | string) => String(u).startsWith('https://auth.example')
      ? new Response('', { status: 401 })
      : new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://auth.example/token",service="r"' } })));
    await expect(headDigest(parseRef('reg.example/team/app:1'))).rejects.toThrow(/needs credentials/);
    await expect(headDigest(parseRef('reg.example/team/app:1'), { username: 'u', password: 'bad' })).rejects.toThrow(/rejected/);
    await expect(testCreds('reg.example', { username: 'u', password: 'bad' })).rejects.toThrow(/rejected/);
  });
});

import { normalizeTags, parseTags } from '../src/tags.js';
describe('tags', () => {
  it('normalizes lists and comma-separated text', () => {
    expect(normalizeTags('Prod, media ,PROD,,basement')).toEqual(['prod', 'media', 'basement']);
    expect(normalizeTags(['a', 'B'])).toEqual(['a', 'b']);
    expect(normalizeTags(undefined)).toEqual([]);
    expect(normalizeTags('')).toEqual([]);
  });
  it('rejects bad tags and too many', () => {
    expect(() => normalizeTags('has space')).toThrow(/Invalid tag/);
    expect(() => normalizeTags('-lead')).toThrow();
    expect(() => normalizeTags('x'.repeat(25))).toThrow();
    expect(() => normalizeTags('a,b,c,d,e,f,g,h,i')).toThrow(/At most/);
    expect(() => normalizeTags(5)).toThrow();
    expect(() => normalizeTags([1])).toThrow();
  });
  it('reads stored tags defensively', () => {
    expect(parseTags('["a","b"]')).toEqual(['a', 'b']);
    expect(parseTags('nope')).toEqual([]);
    expect(parseTags(null)).toEqual([]);
    expect(parseTags('{"a":1}')).toEqual([]);
  });
});

import { parseDf, parseDockerDf } from '../src/docker.js';
import { podUsage } from '../src/kube.js';
import { availability, crashes } from '../src/overview.js';

describe('disk parsing', () => {
  it('reports the fullest filesystem from df -P -B1', () => {
    const out = 'Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000000 40000000000 60000000000 40% /\n/dev/sdb1 1000000000000 900000000000 100000000000 90% /var/lib/docker\n';
    expect(parseDf(out)).toEqual({ pct: 90, used: 900000000000, total: 1000000000000, mount: '/var/lib/docker' });
  });
  it('handles mount points with spaces, bad rows and empty output', () => {
    expect(parseDf('H\n/dev/x 100 50 50 50% /mnt/my disk\n')).toMatchObject({ pct: 50, mount: '/mnt/my disk' });
    expect(parseDf('H\nbroken line\n')).toBeNull();
    expect(parseDf('')).toBeNull();
  });
});

describe('docker system df parsing', () => {
  it('reads sizes and reclaimable space', () => {
    const out = [
      '{"Type":"Images","Size":"12.3GB","Reclaimable":"4.5GB (36%)"}', '{"Type":"Containers","Size":"250MB","Reclaimable":"0B (0%)"}',
      '{"Type":"Local Volumes","Size":"3.2GB","Reclaimable":"1GB (31%)"}', '{"Type":"Build Cache","Size":"0B","Reclaimable":"0B"}',
    ].join('\n');
    const d = parseDockerDf(out)!;
    expect(d.images).toBe(12.3e9); expect(d.imagesReclaimable).toBe(4.5e9); expect(d.containers).toBe(250e6);
    expect(d.volumes).toBe(3.2e9); expect(d.volumesReclaimable).toBe(1e9); expect(d.buildCache).toBe(0);
    expect(parseDockerDf('nonsense')).toBeNull();
  });
});

describe('pod usage', () => {
  it('sums container usage per pod', () => {
    const m = podUsage({ items: [{ metadata: { namespace: 'apps', name: 'web-1' }, containers: [{ usage: { cpu: '100m', memory: '100Mi' } }, { usage: { cpu: '50m', memory: '28Mi' } }] }] });
    expect(m.get('apps/web-1')!.cpu).toBeCloseTo(0.15);
    expect(m.get('apps/web-1')!.mem).toBe(128 * 1024 * 1024);
    expect(podUsage(null).size).toBe(0);
  });
});

describe('fleet history', () => {
  it('averages host series across hosts and ignores container series', () => {
    const db = openDb(':memory:');
    const h = new History(db);
    const t0 = 1_700_000_040_000;
    h.record('h', 'a', 10, 40, t0); h.record('h', 'b', 30, 60, t0); h.record('c', 'a/web', 99, 99, t0);
    const pts = h.fleet('1h', 240, t0 + 60_000);
    expect(pts).toHaveLength(1);
    expect(pts[0]).toMatchObject({ cpu: 20, mem: 50 });
  });
});

describe('overview queries', () => {
  const setup = () => {
    const db = openDb(':memory:');
    const now = 1_800_000_000_000;
    const ins = db.prepare("INSERT INTO hosts(id,name,address,ssh_user,status,created_at) VALUES(?,?,'10.0.0.1','u','online',?)");
    ins.run('a', 'alpha', now - 10 * 86400000); ins.run('b', 'beta', now - 2 * 3600000); ins.run('c', 'gamma', now - 60000);
    return { db, now };
  };
  it('counts crashes in the last 24 hours, most frequent first', () => {
    const { db, now } = setup();
    const ev = db.prepare("INSERT INTO events(ts, host_id, type, target, message) VALUES(?,?,?,?,'')");
    for (let i = 0; i < 3; i++) ev.run(now - i * 1000, 'a', 'die', 'web');
    ev.run(now - 1000, 'a', 'die', 'db'); ev.run(now - 2 * 86400000, 'a', 'die', 'old'); ev.run(now - 1000, 'a', 'start', 'web');
    expect(crashes(db, now).map(c => [c.name, c.count])).toEqual([['web', 3], ['db', 1]]);
  });
  it('computes availability from host-unreachable incidents, clipped to the window', () => {
    const { db, now } = setup();
    const inc = db.prepare("INSERT INTO incidents(key, severity, type, target, host_id, host_name, summary, state, opened_at, resolved_at) VALUES(?,?,?,?,?,?,'', ?, ?, ?)");
    inc.run('k1', 'critical', 'Host unreachable', 'alpha', 'a', 'alpha', 'resolved', now - 3 * 86400000, now - 3 * 86400000 + 3600000); // 1 h down
    inc.run('k2', 'critical', 'Host unreachable', 'beta', 'b', 'beta', 'open', now - 3600000, null); // down for the last hour of a 2 h life
    inc.run('k3', 'warning', 'Container stopped', 'web', 'a', 'alpha', 'open', now - 1000, null); // other incident types do not count
    const r = Object.fromEntries(availability(db, now).map(x => [x.hostName, x]));
    expect(r.alpha!.pct).toBeCloseTo(100 * (1 - 3600000 / (7 * 86400000)), 1);
    expect(r.beta!.pct).toBe(50);
    expect(r.gamma!.pct).toBeNull(); // under 10 minutes of history
  });
});

describe('JobStore', () => {
  it('tracks steps, strips terminal noise and finishes', async () => {
    const { JobStore } = await import('../src/jobs.js');
    const store = new JobStore();
    const job = store.start('t', ['a', 'b', 'c'], async p => { p.step('a'); p.log('\u001b[32mpulling\u001b[0m\rlayer 1\n\nlayer 2'); p.step('b'); return 'ok'; });
    await new Promise(r => setTimeout(r, 20));
    expect(job.status).toBe('done');
    expect(job.message).toBe('ok');
    expect(job.steps.map(s => s.state)).toEqual(['done', 'done', 'skipped']);
    expect(job.lines).toEqual(['pulling', 'layer 1', 'layer 2']);
    expect(store.get(job.id)).toBe(job);
  });
  it('marks the running step failed and keeps the error', async () => {
    const { JobStore } = await import('../src/jobs.js');
    const job = new JobStore().start('t', ['a', 'b'], async p => { p.step('a'); p.step('x'); throw new Error('boom'); });
    await new Promise(r => setTimeout(r, 20));
    expect(job.status).toBe('failed');
    expect(job.error).toBe('boom');
    expect(job.steps.map(s => `${s.label}:${s.state}`)).toEqual(['a:done', 'b:pending', 'x:failed']);
  });
});
