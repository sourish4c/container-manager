import { describe, expect, it } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { config, MAX_JSON_BODY_BYTES } from '../src/config.js';
import { JobStore } from '../src/jobs.js';
import { SHUTDOWN_DRAIN_MS, drainWithin } from '../src/shutdown.js';
import { makeTempDir, pruneTempRoot } from '../src/temp-dir.js';
import { Poller } from '../src/poller.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

async function makeRoutesApp(bodyLimit = MAX_JSON_BODY_BYTES) {
  const db = openDb(':memory:');
  const app = fastify({ bodyLimit });
  await app.register(cookie);
  registerRoutes(app, {
    db, pool: {}, poller: {}, actions: {}, updates: {}, history: {}, gc: {}, kubeGc: {}, volumes: {},
    monitor: { logEvent: () => undefined, schedule: () => undefined },
  } as never);
  return { app, db };
}

describe('HTTP safety limits and headers', () => {
  it('returns 413 and 415 as client errors instead of 500', async () => {
    const { app, db } = await makeRoutesApp(512);
    try {
      const tooLarge = await app.inject({ method: 'POST', url: '/api/login', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ password: 'x'.repeat(2000) }) });
      expect(tooLarge.statusCode).toBe(413);
      expect(tooLarge.json().error).toMatch(/too large/i);
      const unsupported = await app.inject({ method: 'POST', url: '/api/login', headers: { 'content-type': 'application/xml' }, payload: '<x/>' });
      expect(unsupported.statusCode).toBe(415);
      expect(unsupported.json().error).toMatch(/unsupported media type/i);
    } finally { await app.close(); db.close(); }
  });

  it('leaves enough JSON headroom for an escaped 256 KB compose file and .env', () => {
    expect(MAX_JSON_BODY_BYTES).toBeGreaterThanOrEqual(6 * 2 * 256 * 1024);
  });

  it('sends security headers on API responses', async () => {
    const { app, db } = await makeRoutesApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/health' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['strict-transport-security']).toContain('max-age=31536000');
      expect(res.headers['permissions-policy']).toContain('camera=()');
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    } finally { await app.close(); db.close(); }
  });

  it('keeps the CSP script policy self-only by loading the theme bootstrap from a file', () => {
    const index = fs.readFileSync(join(root, 'web/index.html'), 'utf8');
    expect(index).toContain('<script src="/theme.js"></script>');
    expect(index).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(fs.existsSync(join(root, 'web/public/theme.js'))).toBe(true);
  });
});

describe('temporary staging on the data volume', () => {
  it('creates temp directories under the configured temp root and prunes old leftovers', () => {
    const previous = config.tmpDir;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-runtime-test-'));
    try {
      config.tmpDir = dir;
      const oldDir = makeTempDir('old-');
      const newDir = makeTempDir('new-');
      expect(oldDir.startsWith(dir)).toBe(true);
      const past = new Date(Date.now() - 48 * 3600_000);
      fs.utimesSync(oldDir, past, past);
      expect(pruneTempRoot(24 * 3600_000)).toBe(1);
      expect(fs.existsSync(oldDir)).toBe(false);
      expect(fs.existsSync(newDir)).toBe(true);
    } finally {
      config.tmpDir = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('graceful shutdown draining', () => {
  it('JobStore.drain waits for active jobs and drainWithin bounds the wait', async () => {
    const jobs = new JobStore();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    jobs.start('slow job', ['working'], async () => { await gate; return 'done'; });
    expect(jobs.activeCount).toBe(1);
    const drained = jobs.drain();
    expect(jobs.activeCount).toBe(1);
    release();
    await drained;
    expect(jobs.activeCount).toBe(0);
    expect(await drainWithin(Promise.resolve('ok'), 100)).toBe(true);
    expect(await drainWithin(new Promise<void>(() => undefined), 10)).toBe(false);
    expect(SHUTDOWN_DRAIN_MS).toBeGreaterThanOrEqual(15_000);
  });

  it('server shutdown stops timers and drains jobs, polls, updates and notifications before closing SSH', () => {
    const server = fs.readFileSync(join(root, 'api/src/server.ts'), 'utf8');
    for (const token of ['poller.stop()', 'updates.stop()', 'monitor.stop()', 'poller.drain()', 'updates.drain()', 'monitor.drain()', 'SHUTDOWN_DRAIN_MS', 'clearInterval(monitorTick)', 'clearInterval(loginPruneTick)', 'pool.closeAll()', 'bus.stop()']) {
      expect(server).toContain(token);
    }
    const routes = fs.readFileSync(join(root, 'api/src/routes.ts'), 'utf8');
    for (const token of ['clearInterval(updateCheckTimer)', 'clearInterval(backupTimer)', 'clearInterval(automationTimer)', 'automationEngine.stop()', 'clearInterval(importSweepTimer)', 'jobs.drain()', 'onboardJobs.drain()', 'automationEngine.drain()']) {
      expect(routes).toContain(token);
    }
  });
});


describe('poller per-host maps', () => {
  it('forget clears every per-host cache and transport client', () => {
    const db = openDb(':memory:');
    const dropped: string[] = [];
    const poller = new Poller(db, { drop: (id: string) => dropped.push(id) } as never, { logEvent() {}, schedule() {} } as never);
    const maps = poller as unknown as {
      detectedAt: Map<string, number>; statsAt: Map<string, number>; dfAt: Map<string, number>;
      netAt: Map<string, number>; apiClients: Map<string, unknown>;
    };
    for (const m of [maps.detectedAt, maps.statsAt, maps.dfAt, maps.netAt]) m.set('h1', 1);
    maps.apiClients.set('h1', { client: {} });
    poller.forget('h1');
    for (const m of [maps.detectedAt, maps.statsAt, maps.dfAt, maps.netAt, maps.apiClients]) expect(m.has('h1')).toBe(false);
    expect(dropped).toEqual(['h1']);
    db.close();
  });
});

describe('poller shutdown guard', () => {
  it('does not start polling or watchers after stop()', async () => {
    const db = { prepare: () => { throw new Error('database must not be read after stop'); } };
    const poller = new Poller(db as never, {} as never, { logEvent() {}, schedule() {} } as never);
    poller.stop();
    await poller.pollHost('h1');
    expect((poller as unknown as { watchers: Map<string, unknown> }).watchers.size).toBe(0);
    expect((poller as unknown as { inFlight: Set<string> }).inFlight.size).toBe(0);
  });
});

describe('real server boot and shutdown', () => {
  it('serves static files with security headers and exits cleanly on SIGTERM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-server-test-'));
    const web = path.join(dir, 'web');
    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>Container Manager</title>');
    fs.writeFileSync(path.join(dir, 'ssh_key'), 'test-key');
    fs.writeFileSync(path.join(dir, 'ssh_key.pub'), 'ssh-ed25519 AAAA test');
    const child = spawn(join(root, 'api', 'node_modules', '.bin', 'tsx'), ['src/server.ts'], {
      cwd: join(root, 'api'),
      env: {
        ...process.env,
        CM_DATA_DIR: dir,
        CM_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
        CM_ADMIN_PASSWORD: 'test-password',
        CM_SSH_KEY_FILE: path.join(dir, 'ssh_key'),
        CM_SSH_PUB_FILE: path.join(dir, 'ssh_key.pub'),
        CM_WEB_DIR: web,
        CM_PORT: '0',
        CM_BIND: '127.0.0.1',
        LOG_LEVEL: 'info',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code));
    });
    try {
      const address = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`server did not start: ${output.slice(-600)}`)), 10000);
        const onData = (chunk: Buffer) => {
          output += chunk.toString('utf8');
          const m = output.match(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/);
          if (m) { clearTimeout(timer); resolve(m[1]!); }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
      });
      const health = await fetch(`${address}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });
      expect((await fetch(`${address}/api/state`)).status).toBe(401);
      const page = await fetch(`${address}/`);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(await page.text()).toContain('<title>Container Manager</title>');
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await exited.catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
