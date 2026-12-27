import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { config } from '../src/config.js';
import { decrypt } from '../src/crypto.js';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';
import { createToken } from '../src/tokens.js';
import { executeSourceBackup, inspectSource } from '../src/backup-engine.js';
import {
  buildVolumeEntries, cleanSubpath, detectDb, isAnonymousVolume, isProtectedPath, isWithin, nextRunAt,
  selectRetention, snapshotFilename, snapshotObjectKey, validateOptions, validateRetention, validateSchedule, validRemotePath, OBJECT_KEY_RE, SNAPSHOT_FILE_RE,
} from '../src/backup-plan.js';
import { smbQuote, smbRemote, smbScript } from '../src/backup-targets.js';
import { backupOverview, serializePlan, createPlanRow, parsePlanInput } from '../src/backup-runs.js';
import { encryptFile, decryptFile, sha256File } from '../src/backup-crypto.js';
import { composeInputRisk, composeNamedVolumeRefs, composeRestoreRisk, normalizeHostPath, validateSnapshotManifest } from '../src/backup-safety.js';
import { IMPORT_CHUNK_BYTES, ImportSessions } from '../src/backup-import.js';
import { rejectEscapingSymlinks, restoreBind, restoreVolume, type RestoreUndo } from '../src/backup-restore.js';
import { canonicalRequest, s3Request, signature, stringToSign, sha256Hex, targetUrl } from '../src/backup-s3.js';
import { parseCron, nextCronRun } from '../src/backup-plan.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import type { SshPool, HostRow } from '../src/ssh.js';

let testTmpRoot = '';
beforeAll(() => {
  config.encryptionKey = 'test-key-backups';
  testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-test-tmp-'));
  config.tmpDir = testTmpRoot;
});
afterAll(() => { fs.rmSync(testTmpRoot, { recursive: true, force: true }); });

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0);

describe('backup planning helpers', () => {
  it('names snapshots safely and matches the stored object key pattern', () => {
    const f = snapshotFilename('stack', 'My App / prod', local(2026, 1, 5, 12, 34));
    expect(f).toMatch(SNAPSHOT_FILE_RE);
    const key = snapshotObjectKey('nas-one', f);
    expect(key).toMatch(OBJECT_KEY_RE);
    expect(key).toBe(`nas-one/${f}`);
    expect(snapshotObjectKey('host with space', f)).toMatch(OBJECT_KEY_RE);
  });

  it('deduplicates mounts, flags anonymous volumes and excludes protected bind mounts', () => {
    const mounts = [
      { type: 'volume' as const, name: 'data', source: '/var/lib/docker/volumes/data', destination: '/data', rw: true, service: 'app' },
      { type: 'volume' as const, name: 'data', source: '/var/lib/docker/volumes/data', destination: '/data', rw: true, service: 'worker' },
      { type: 'volume' as const, name: 'a'.repeat(64), source: '/var/lib/docker/volumes/a', destination: '/tmp', rw: true, service: 'app' },
      { type: 'bind' as const, name: '/srv/app', source: '/srv/app', destination: '/app', rw: true, service: 'app' },
      { type: 'bind' as const, name: '/srv/app/data', source: '/srv/app/data', destination: '/data', rw: true, service: 'app' },
      { type: 'bind' as const, name: '/var/run/docker.sock', source: '/var/run/docker.sock', destination: '/var/run/docker.sock', rw: true, service: 'app' },
      { type: 'bind' as const, name: '/srv/media', source: '/srv/media', destination: '/media', rw: true, service: 'app' },
    ];
    const entries = buildVolumeEntries(mounts, '/srv/app');
    expect(entries.find(e => e.key === 'volume:data')?.usedBy).toEqual(['app', 'worker']);
    expect(entries.find(e => e.key === 'volume:data')?.defaultSelected).toBe(true);
    expect(entries.find(e => e.key === `volume:${'a'.repeat(64)}`)?.anonymous).toBe(true);
    expect(entries.find(e => e.key === 'bind:/srv/app/data')?.selectable).toBe(false);
    expect(entries.find(e => e.key === 'bind:/var/run/docker.sock')?.selectable).toBe(false);
    expect(entries.find(e => e.key === 'bind:/var/run/docker.sock')?.excludedReason).toBe('Protected system path');
    const media = entries.find(e => e.key === 'bind:/srv/media');
    expect(media?.selectable).toBe(true);
    expect(media?.defaultSelected).toBe(false);
    expect(isAnonymousVolume('a'.repeat(64))).toBe(true);
    expect(isAnonymousVolume('data')).toBe(false);
  });

  it('recognises protected paths and containment without treating / as a stack folder', () => {
    expect(isProtectedPath('/')).toBe(true);
    expect(isProtectedPath('/etc/nginx')).toBe(true);
    expect(isProtectedPath('/var/run/docker.sock')).toBe(true);
    expect(isProtectedPath('/var/lib/docker/volumes/x')).toBe(true);
    expect(isProtectedPath('/home/user/app')).toBe(false);
    expect(isProtectedPath('/./root')).toBe(true);
    expect(isProtectedPath('//etc')).toBe(true);
    expect(isProtectedPath('/home/../etc')).toBe(true);
    expect(validRemotePath('/home/../etc')).toBe(false);
    expect(validRemotePath('~/../etc')).toBe(false);
    expect(isWithin('/srv/app/data', '/srv/app')).toBe(true);
    expect(isWithin('/srv/app2', '/srv/app')).toBe(false);
    expect(isWithin('/srv/app', '/')).toBe(false);
  });

  it('allows /root backups only when CM_BACKUP_ALLOW_ROOT is enabled', () => {
    expect(isProtectedPath('/root/proxy')).toBe(true);
    expect(isProtectedPath('/root/proxy', true)).toBe(false);
    expect(isProtectedPath('/root', true)).toBe(false);
    expect(isProtectedPath('/', true)).toBe(true);
    expect(isProtectedPath('/etc/nginx', true)).toBe(true);
    expect(isProtectedPath('/var/lib/docker/volumes/x', true)).toBe(true);
    const previous = config.backupAllowRoot;
    try {
      config.backupAllowRoot = true;
      expect(isProtectedPath('/root/AppData/app')).toBe(false);
      const entries = buildVolumeEntries([
        { type: 'bind' as const, name: '/root/AppData/app/data', source: '/root/AppData/app/data', destination: '/data', rw: true, service: 'app' },
      ], null);
      expect(entries[0]?.selectable).toBe(true);
    } finally {
      config.backupAllowRoot = previous;
    }
  });

  it('detects database engines from images and env keys', () => {
    expect(detectDb('postgres:17', [])?.engine).toBe('postgres');
    expect(detectDb('tensorchord/pgvecto-rs:pg16', ['POSTGRES_DB'])?.engine).toBe('postgres');
    expect(detectDb('mariadb:11', [])?.engine).toBe('mariadb');
    expect(detectDb('mysql:8', [])?.engine).toBe('mysql');
    expect(detectDb('redis:7-alpine', [])?.engine).toBe('redis');
    expect(detectDb('mongo:7', [])?.supported).toBe(false);
    expect(detectDb('nginx:alpine', [])).toBeNull();
  });

  it('computes manual, daily, weekly and hourly next runs', () => {
    expect(nextRunAt({ kind: 'manual' }, local(2026, 1, 5, 1))).toBeNull();
    const before = nextRunAt({ kind: 'daily', hour: 2, minute: 30 }, local(2026, 1, 5, 1))!;
    expect(new Date(before).getTime()).toBe(local(2026, 1, 5, 2, 30).getTime());
    const after = nextRunAt({ kind: 'daily', hour: 2, minute: 30 }, local(2026, 1, 5, 3))!;
    expect(new Date(after).getTime()).toBe(local(2026, 1, 6, 2, 30).getTime());
    const weekly = nextRunAt({ kind: 'weekly', weekday: 1, hour: 2, minute: 0 }, local(2026, 1, 5, 3))!;
    expect(new Date(weekly).getTime()).toBe(local(2026, 1, 12, 2, 0).getTime());
    const hourly = nextRunAt({ kind: 'hourly', intervalHours: 6, minute: 15 }, local(2026, 1, 5, 6, 20))!;
    expect(new Date(hourly).getTime()).toBe(local(2026, 1, 5, 12, 15).getTime());
  });

  it('validates schedules, retention and explicit option selections', () => {
    expect(validateSchedule({ kind: 'cron' }).problem).toMatch(/Cron expression/);
    expect(validateSchedule({ kind: 'daily', hour: 24, minute: 0 }).problem).toMatch(/Hour/);
    expect(validateRetention({ latest: 0, daily: 0, weekly: 0, monthly: 0 }).problem).toMatch(/at least one/);
    expect(validateRetention({ latest: -1 }).problem).toMatch(/whole numbers/);
    expect(validateRetention({ latest: 3, daily: 7, weekly: 4, monthly: 6 }).problem).toBeUndefined();
    expect(validateOptions({ volumeKeys: [], dbs: [] }).options.volumeKeys).toEqual([]);
    expect(validateOptions({}).options.volumeKeys).toBeUndefined();
    expect(validateOptions({ volumeKeys: ['volume:data', 'bad'] }).options.volumeKeys).toEqual(['volume:data']);
  });

  it('keeps the newest snapshots plus daily, weekly and monthly buckets', () => {
    const items = [
      { id: 'newest', createdAt: local(2026, 1, 20, 12).getTime() },
      { id: 'day2', createdAt: local(2026, 1, 19, 12).getTime() },
      { id: 'day1', createdAt: local(2026, 1, 18, 12).getTime() },
      { id: 'week-a', createdAt: local(2026, 1, 13, 12).getTime() },
      { id: 'week-b', createdAt: local(2026, 1, 8, 12).getTime() },
      { id: 'month-a', createdAt: local(2025, 12, 20, 12).getTime() },
      { id: 'old', createdAt: local(2025, 11, 20, 12).getTime() },
    ];
    const { keep, prune } = selectRetention(items, { latest: 1, daily: 2, weekly: 1, monthly: 1 });
    expect(keep).toContain('newest');
    expect(keep).toContain('day2');
    expect(prune).toContain('old');
    expect(prune).toContain('month-a');
    expect(keep.length + prune.length).toBe(items.length);
    // A wider weekly/monthly policy reaches into the older buckets.
    const wide = selectRetention(items, { latest: 1, daily: 0, weekly: 2, monthly: 2 });
    expect(wide.keep).toContain('newest');
    expect(wide.keep).toContain('day1');
    expect(selectRetention(items, { latest: 5, daily: 0, weekly: 0, monthly: 0 }).prune).toEqual(['month-a', 'old']);
  });

  it('normalizes restore paths and refuses traversal', () => {
    expect(normalizeHostPath('/./root')).toBe('/root');
    expect(normalizeHostPath('//etc')).toBe('/etc');
    expect(normalizeHostPath('/home/../etc')).toBeNull();
    expect(normalizeHostPath('/srv/app/')).toBe('/srv/app');
    expect(normalizeHostPath('relative/path')).toBeNull();
  });

  it('validates manifest paths and refuses unsafe snapshot content', () => {
    const safe = {
      schema: 1, source: { kind: 'stack', name: 'media' }, stackFolder: { path: '/srv/media' },
      volumes: [
        { type: 'volume', name: 'media_data', file: 'volumes/v01-media_data.tar' },
        { type: 'bind', name: '/srv/media/uploads', source: '/srv/media/uploads', file: 'binds/b01-uploads.tar' },
      ],
      databases: [{ service: 'db', engine: 'postgres', file: 'db/sql-db.sql' }],
      files: { manifest: ['manifest.json', 'RESTORE.md'], stack: ['stack/stack-folder.tar'], volumes: ['volumes/v01-media_data.tar'] },
    };
    expect(validateSnapshotManifest(safe)).toBeNull();
    expect(validateSnapshotManifest({ ...safe, source: { kind: 'stack', name: '../escape' } })).toMatch(/source name/);
    expect(validateSnapshotManifest({ ...safe, stackFolder: { path: '/srv/../etc' } })).toMatch(/stack folder/);
    expect(validateSnapshotManifest({ ...safe, volumes: [{ type: 'volume', name: 'media_data', file: '../escape/passwd' }] })).toMatch(/volume archive path/);
    expect(validateSnapshotManifest({ ...safe, volumes: [{ type: 'bind', name: 'relative', source: 'relative' }] })).toMatch(/bind mount/);
    expect(validateSnapshotManifest({ ...safe, databases: [{ service: 'db', engine: 'postgres', file: '/etc/passwd' }] })).toMatch(/database dump/);
    expect(validateSnapshotManifest({ ...safe, files: { volumes: ['volumes/../escape'] } })).toMatch(/file path/);
  });

  it('refuses dangerous Compose services on restore', () => {
    const project = (service: any) => ({ services: { web: { image: 'nginx:alpine', ...service } } });
    expect(composeRestoreRisk(project({ volumes: [{ type: 'bind', source: '/srv/stack/data', target: '/data' }] }), { imported: false, allowedRoot: '/srv/stack' })).toBeNull();
    expect(composeRestoreRisk(project({ privileged: true }), { imported: false })).toMatch(/privileged/);
    expect(composeRestoreRisk(project({ network_mode: 'host' }), { imported: false })).toMatch(/host namespace/);
    expect(composeRestoreRisk(project({ volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' }] }), { imported: false })).toMatch(/protected/);
    expect(composeRestoreRisk(project({ volumes: [{ type: 'bind', source: '/home/user/.ssh', target: '/keys' }] }), { imported: true, allowedRoot: '/home/ubuntu/restore/stack' })).toMatch(/outside the restored stack folder/);
    expect(composeRestoreRisk(project({ build: '.' }), { imported: true, allowedRoot: '/home/ubuntu/restore/stack' })).toMatch(/builds an image/);
    expect(composeRestoreRisk(project({ volumes: [{ type: 'bind', source: '/home/ubuntu/restore/stack/data', target: '/data' }] }), { imported: true, allowedRoot: '/home/ubuntu/restore/stack' })).toBeNull();
    expect(composeRestoreRisk(project({ volumes: [{ type: 'bind', source: '/home/ubuntu/final/stack/data', target: '/data' }] }), { imported: true, allowedRoot: '/home/ubuntu/restore/stack', finalRoot: '/home/ubuntu/final/stack' })).toBeNull();
  });

  it('refuses imported Compose files that read host files, external secrets or foreign volumes', () => {
    const imported = { imported: true, allowedRoot: '/home/ubuntu/restore/stack', finalRoot: '/home/ubuntu/final/stack', manifestVolumes: ['proj_data'] };
    const base = (extra: Record<string, any> = {}, top: Record<string, any> = {}) => ({ name: 'proj', services: { web: { image: 'nginx:alpine', ...extra } }, ...top });
    // Top-level secrets/configs file references outside the restored folder (or protected host files) are refused.
    expect(composeRestoreRisk(base({}, { secrets: { key: { file: '/home/ubuntu/outside/key' } } }), imported)).toMatch(/outside the restored stack folder/);
    expect(composeRestoreRisk(base({}, { configs: { cfg: { file: '/etc/hostname' } } }), imported)).toMatch(/protected host path/);
    expect(composeRestoreRisk(base({}, { secrets: { key: { file: '/home/ubuntu/final/stack/key' } } }), imported)).toBeNull();
    expect(composeRestoreRisk(base({}, { secrets: { key: { external: true } } }), imported)).toMatch(/external host resource/);
    expect(composeRestoreRisk(base({}, { configs: { cfg: { environment: 'HOST_CONFIG' } } }), imported)).toMatch(/environment variable/);
    // Raw Compose input keeps env_file visible; paths must stay inside the stack folder and avoid host secrets.
    expect(composeInputRisk({ services: { web: { image: 'nginx', env_file: '/home/ubuntu/outside/env' } } }, imported)).toMatch(/outside the restored stack folder/);
    expect(composeInputRisk({ services: { web: { image: 'nginx', env_file: [{ path: '../outside/env' }] } } }, imported)).toMatch(/escapes the restored stack folder/);
    expect(composeInputRisk({ services: { web: { image: 'nginx', env_file: '/etc/shadow' } } }, imported)).toMatch(/protected host path/);
    expect(composeInputRisk({ services: { web: { image: 'nginx', env_file: './secrets.env' } } }, imported)).toBeNull();
    expect(composeRestoreRisk(base(), { ...imported, rawConfig: { services: { web: { image: 'nginx', env_file: './secrets.env' } } } })).toBeNull();
    // Named volumes: external/fixed names outside the manifest, or any existing volume not in it, are refused.
    expect(composeRestoreRisk(base({ volumes: [{ type: 'volume', source: 'otherstack_db', target: '/db' }] }, { volumes: { otherstack_db: { name: 'otherstack_db', external: true } } }), imported)).toMatch(/external volume otherstack_db/);
    expect(composeRestoreRisk(base({ volumes: [{ type: 'volume', source: 'otherstack_db', target: '/db' }] }, { volumes: { otherstack_db: { name: 'otherstack_db', external: true } } }), { ...imported, manifestVolumes: ['otherstack_db'] })).toBeNull();
    expect(composeRestoreRisk(base({ volumes: [{ type: 'volume', source: 'shared', target: '/shared' }] }, { volumes: { shared: { name: 'media_shared' } } }), imported)).toMatch(/fixed named volume media_shared/);
    expect(composeRestoreRisk(base({ volumes: [{ type: 'volume', source: 'data', target: '/data' }] }, { volumes: { data: { name: 'proj_data' } } }), { ...imported, manifestVolumes: [], existingVolumes: ['proj_data'] })).toMatch(/existing volume proj_data/);
    expect(composeRestoreRisk(base({ volumes: [{ type: 'volume', source: 'data', target: '/data' }] }, { volumes: { data: { name: 'proj_data' } } }), { ...imported, manifestVolumes: [] })).toBeNull();
    expect(composeNamedVolumeRefs(base({ volumes: [{ type: 'volume', source: 'data', target: '/data' }] }, { volumes: { data: { name: 'proj_data' } } }))).toEqual([
      { service: 'web', sourceKey: 'data', name: 'proj_data', external: false, customName: false },
    ]);
  });

  it('rejects symlinks that escape the restored stack folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-symlink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-symlink-out-'));
    try {
      const stack = path.join(dir, 'stack');
      fs.mkdirSync(stack);
      fs.writeFileSync(path.join(stack, 'inside.txt'), 'ok');
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'no');
      fs.symlinkSync(outside, path.join(stack, 'escape'));
      const fakeSsh = {
        exec: async (cmd: string) => {
          const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
          return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
        },
      } as unknown as Parameters<typeof rejectEscapingSymlinks>[0];
      await expect(rejectEscapingSymlinks(fakeSsh, stack, 'stack folder')).rejects.toThrow(/symlink/);
      fs.unlinkSync(path.join(stack, 'escape'));
      fs.symlinkSync('inside.txt', path.join(stack, 'safe'));
      await expect(rejectEscapingSymlinks(fakeSsh, stack, 'stack folder')).resolves.toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('cleans SMB paths and builds safe smbclient commands', () => {
    expect(cleanSubpath('/backups/container manager/')).toBe('backups/container manager');
    expect(cleanSubpath('../escape')).toBeNull();
    expect(cleanSubpath('a//b')).toBe('a/b');
    expect(smbRemote('backups', 'host/snap.tar.gz')).toBe('backups/host/snap.tar.gz');
    expect(smbQuote('/a b/c')).toBe('"/a b/c"');
    expect(() => smbQuote('bad"path')).toThrow(/Invalid SMB path/);
    expect(smbScript(['put "a" "b"', 'rename "b" "c"'])).toBe('put "a" "b"\nrename "b" "c"');
  });
});

describe('phase 2 helpers', () => {
  it('encrypts and decrypts a file, rejects the wrong key and detects tampering', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-crypto-'));
    try {
      const src = path.join(dir, 'in.tar.gz'); const enc = path.join(dir, 'out.cmenc'); const back = path.join(dir, 'back.tar.gz');
      fs.writeFileSync(src, Buffer.from('hello backup data'.repeat(100)));
      const key = crypto.randomBytes(32);
      await encryptFile(src, enc, key);
      expect(fs.readFileSync(enc).subarray(0, 5).toString()).toBe('CMBK1');
      await decryptFile(enc, back, key);
      expect(fs.readFileSync(back)).toEqual(fs.readFileSync(src));
      await expect(decryptFile(enc, path.join(dir, 'bad.tar.gz'), crypto.randomBytes(32))).rejects.toThrow(/decryption failed/);
      const bytes = fs.readFileSync(enc); bytes[bytes.length - 20] ^= 1; fs.writeFileSync(enc, bytes);
      await expect(decryptFile(enc, path.join(dir, 'bad2.tar.gz'), key)).rejects.toThrow(/decryption failed/);
      expect(await sha256File(src)).toHaveLength(64);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('implements the AWS SigV4 example from the S3 documentation', () => {
    const headers = { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9', 'x-amz-content-sha256': sha256Hex(''), 'x-amz-date': '20130524T000000Z' };
    const canonical = canonicalRequest('GET', '/test.txt', '', headers, ['host', 'range', 'x-amz-content-sha256', 'x-amz-date'], headers['x-amz-content-sha256']);
    const sts = stringToSign('20130524T000000Z', '20130524/us-east-1/s3/aws4_request', canonical);
    expect(sts).toContain('7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972');
    expect(signature('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', '20130524', 'us-east-1', sts)).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
    const u = targetUrl({ endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: 'my-bucket', prefix: 'backups', accessKeyId: 'a', secretAccessKey: 'b', pathStyle: true }, 'host/snap.tar.gz');
    expect(u.url.toString()).toBe('https://s3.example.com/my-bucket/backups/host/snap.tar.gz');
    expect(targetUrl({ endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: 'my-bucket', accessKeyId: 'a', secretAccessKey: 'b', pathStyle: false }, 'x').url.host).toBe('my-bucket.s3.example.com');
  });

  it('parses five-field cron expressions and finds the next run', () => {
    const p = parseCron('*/15 2 * * 1-5');
    expect(p.problem).toBeUndefined();
    expect(p.spec).toBeDefined();
    expect(nextCronRun('*/15 2 * * 1-5', local(2026, 1, 5, 2, 1))!.at).toBe(local(2026, 1, 5, 2, 15).getTime());
    expect(nextCronRun('0 2 * * *', local(2026, 1, 5, 3, 0))!.at).toBe(local(2026, 1, 6, 2, 0).getTime());
    expect(parseCron('* * *').problem).toMatch(/five fields/);
    expect(parseCron('61 * * * *').problem).toMatch(/minute/);
    expect(parseCron('0 2 * * 8').problem).toMatch(/day-of-week/);
  });
});

const seedApp = async (opts: { pool?: any } = {}) => {
  const db = openDb(':memory:');
  const server = fastify();
  server.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 64 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  await server.register(cookie);
  const monitor = { logEvent: () => undefined };
  await registerRoutes(server, {
    db, dataDir: '/tmp', monitor,
    actions: {}, updates: {}, history: {}, gc: {}, kubeGc: {}, poller: {},
    pool: opts.pool ?? { get: () => ({ exec: async () => ({ code: 0, stdout: '', stderr: '' }) }) },
  } as never);
  db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, conn_type, created_at) VALUES('h1','nas-one','10.0.0.11','ubuntu','docker','ssh',1)").run();
  db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, volumes, stack, service, working_dir, updated_at) VALUES('h1/web','h1','cid-web','web','nginx:alpine','running','[]','media','web','/srv/media',1)").run();
  db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, volumes, stack, updated_at) VALUES('h1/db','h1','cid-db','media-db','postgres:17','running','[\"media_pgdata:/var/lib/postgresql/data\",\"/srv/media/uploads:/uploads\"]',NULL,1)").run();
  return { server, db, cookies: { cm_session: createSession(db).token }, monitor };
};

const H = { 'x-cm-csrf': '1' };

describe('backup targets API', () => {
  it('creates, masks, updates and tests local, SFTP and SMB targets', async () => {
    const execCalls: string[] = [];
    const pool = { get: () => ({ exec: async (cmd: string) => { execCalls.push(cmd); return { code: 0, stdout: cmd.includes('printf %s "$HOME"') ? '/home/ubuntu' : 'ok', stderr: '' }; } }) };
    const { server, db, cookies } = await seedApp({ pool });
    const localRes = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Host folder', kind: 'local', hostId: 'h1', path: '~/cm-backups' } });
    expect(localRes.statusCode).toBe(201);
    expect(localRes.json()).toMatchObject({ name: 'Host folder', kind: 'local', hostName: 'nas-one', isDefault: true, hasSecret: false, location: 'nas-one:~/cm-backups' });

    const sftpRes = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'SFTP box', kind: 'sftp', host: 'backup.example.com', port: 2222, username: 'backup', authMethod: 'password', path: '/srv/backups', password: 'sftp-secret' } });
    expect(sftpRes.statusCode).toBe(201);
    expect(sftpRes.body).not.toContain('sftp-secret');
    expect(sftpRes.json()).toMatchObject({ kind: 'sftp', hasSecret: true, host: 'backup.example.com', port: 2222, authMethod: 'password' });
    const sftpRow = db.prepare("SELECT secret_enc FROM backup_targets WHERE name = 'SFTP box'").get() as { secret_enc: string };
    expect(sftpRow.secret_enc).not.toContain('sftp-secret');

    // A blank password on update keeps the saved secret.
    const upd = await server.inject({ method: 'PUT', url: `/api/backups/targets/${sftpRes.json().id}`, cookies, headers: H, payload: { name: 'SFTP box', kind: 'sftp', host: 'backup.example.com', port: 2222, username: 'backup', authMethod: 'password', path: '/srv/backups2', password: '' } });
    expect(upd.statusCode).toBe(200);
    expect(decrypt((db.prepare('SELECT secret_enc FROM backup_targets WHERE name = ?').get('SFTP box') as { secret_enc: string }).secret_enc)).toBe(decrypt(sftpRow.secret_enc));

    const smbRes = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'NAS share', kind: 'smb', server: 'nas.example.com', share: 'backups', subfolder: 'container-manager', username: 'backup', password: 'smb-secret', isDefault: true } });
    expect(smbRes.statusCode).toBe(201);
    expect(smbRes.json()).toMatchObject({ kind: 'smb', location: '//nas.example.com/backups/container-manager', hasSecret: true, isDefault: true });
    expect(smbRes.body).not.toContain('smb-secret');
    expect((db.prepare("SELECT secret_enc FROM backup_targets WHERE name = 'NAS share'").get() as { secret_enc: string }).secret_enc).not.toContain('smb-secret');

    const list = await server.inject({ method: 'GET', url: '/api/backups/targets', cookies });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(3);
    expect(list.body).not.toMatch(/sftp-secret|smb-secret/);
    expect(list.json().filter((t: any) => t.isDefault)).toHaveLength(1);

    // Test runs the driver against the fake SSH host and stores the result.
    const test = await server.inject({ method: 'POST', url: `/api/backups/targets/${localRes.json().id}/test`, cookies, headers: H });
    expect(test.statusCode).toBe(200);
    expect(test.json().ok).toBe(true);
    expect(execCalls.some(c => c.includes('mkdir -p') && c.includes('/home/ubuntu/cm-backups/nas-one'))).toBe(true);
    expect((db.prepare('SELECT last_test_ok FROM backup_targets WHERE id = ?').get(localRes.json().id) as { last_test_ok: number }).last_test_ok).toBe(1);
    await server.close();
  });

  it('rejects unsafe target input and refuses session-only routes to API tokens', async () => {
    const { server, db, cookies } = await seedApp();
    expect((await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Root', kind: 'local', hostId: 'h1', path: '/' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Rel', kind: 'local', hostId: 'h1', path: 'relative' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Bad', kind: 'smb', server: 'nas', share: 'b', username: 'u' } })).statusCode).toBe(400);
    const writer = createToken(db, { name: 'ci', scope: 'write' }).token;
    expect((await server.inject({ method: 'GET', url: '/api/backups/overview', headers: { authorization: `Bearer ${writer}` } })).statusCode).toBe(403);
    expect((await server.inject({ method: 'POST', url: '/api/backups/run', headers: { authorization: `Bearer ${writer}` }, payload: {} })).statusCode).toBe(403);
    expect((await server.inject({ method: 'GET', url: '/api/backups/overview' })).statusCode).toBe(401);
    await server.close();
  });
});

describe('phase 2 API additions', () => {
  it('creates encryption keys, refuses deleting one in use, and accepts S3 targets', async () => {
    const { server, cookies } = await seedApp();
    const k = await server.inject({ method: 'POST', url: '/api/backups/keys', cookies, headers: H, payload: { name: 'Lab key' } });
    expect(k.statusCode, k.body).toBe(201);
    expect(k.json()).toMatchObject({ name: 'Lab key', plans: 0, snapshots: 0 });
    expect(k.json().fingerprint).toHaveLength(16);
    const t = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'S3 bucket', kind: 's3', endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: 'backups', prefix: 'cm', accessKeyId: 'AKIATEST', secretAccessKey: 'secret-key', pathStyle: true } });
    expect(t.statusCode, t.body).toBe(201);
    expect(t.json()).toMatchObject({ kind: 's3', bucket: 'backups', prefix: 'cm', accessKeyId: 'AKIATEST', pathStyle: true, hasSecret: true, location: 'backups/cm @ https://s3.example.com' });
    expect(t.body).not.toContain('secret-key');
    const plan = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: { name: 'Encrypted', targetId: t.json().id, keyId: k.json().id, items: [{ kind: 'container', hostId: 'h1', name: 'web' }], schedule: { kind: 'cron', cron: '*/30 1 * * 1-5' }, retention: { latest: 3, daily: 7, weekly: 4, monthly: 6 } } });
    expect(plan.statusCode, plan.body).toBe(201);
    expect(plan.json().schedule).toMatchObject({ kind: 'cron', cron: '*/30 1 * * 1-5' });
    expect(plan.json().keyId).toBe(k.json().id);
    expect(plan.json().keyName).toBe('Lab key');
    expect(plan.json().nextRunAt).toBeGreaterThan(Date.now());
    const delKey = await server.inject({ method: 'DELETE', url: `/api/backups/keys/${k.json().id}`, cookies, headers: H });
    expect(delKey.statusCode).toBe(400);
    expect((await server.inject({ method: 'DELETE', url: `/api/backups/plans/${plan.json().id}`, cookies, headers: H })).statusCode).toBe(200);
    expect((await server.inject({ method: 'DELETE', url: `/api/backups/keys/${k.json().id}`, cookies, headers: H })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url: '/api/backups/keys', cookies })).json()).toEqual([]);
    await server.close();
  });

  it('imports a snapshot archive in chunks and records it in Backups', async () => {
    const pool = { get: () => ({
      exec: async (cmd: string) => ({ code: 0, stdout: cmd.includes('printf %s "$HOME"') ? '/home/ubuntu' : '', stderr: '' }),
      putFile: async () => undefined,
    }) };
    const { server, cookies } = await seedApp({ pool });
    const t = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local', kind: 'local', hostId: 'h1', path: '/backups' } });
    expect(t.statusCode, t.body).toBe(201);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-import-test-'));
    try {
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ schema: 1, hostName: 'nas-one', source: { kind: 'stack', hostId: 'h1', name: 'media' }, files: { stack: ['stack/stack-folder.tar'], volumes: [], db: [], config: [] }, containers: [], volumes: [], databases: [] }));
      const archive = path.join(dir, 'snap.tar.gz');
      execFileSync('tar', ['-czf', archive, '-C', dir, 'manifest.json']);
      const bytes = fs.readFileSync(archive);
      const start = await server.inject({ method: 'POST', url: '/api/backups/import', cookies, headers: H, payload: { filename: 'snap.tar.gz', targetId: t.json().id } });
      expect(start.statusCode, start.body).toBe(201);
      const { importId } = start.json();
      const tooLarge = await server.inject({ method: 'PUT', url: `/api/backups/import/${importId}?offset=0`, cookies, headers: { ...H, 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(IMPORT_CHUNK_BYTES + 1, 1) });
      expect(tooLarge.statusCode).toBe(413);
      const chunk = bytes.subarray(0, Math.ceil(bytes.length / 2));
      const rest = bytes.subarray(chunk.length);
      const up1 = await server.inject({ method: 'PUT', url: `/api/backups/import/${importId}?offset=0`, cookies, headers: { ...H, 'content-type': 'application/octet-stream' }, payload: chunk });
      expect(up1.statusCode, up1.body).toBe(200);
      const up2 = await server.inject({ method: 'PUT', url: `/api/backups/import/${importId}?offset=${chunk.length}`, cookies, headers: { ...H, 'content-type': 'application/octet-stream' }, payload: rest });
      expect(up2.statusCode, up2.body).toBe(200);
      const fin = await server.inject({ method: 'POST', url: `/api/backups/import/${importId}/finish`, cookies, headers: H, payload: {} });
      expect(fin.statusCode, fin.body).toBe(201);
      expect(fin.json().snapshotId).toBeTruthy();
      const snaps = await server.inject({ method: 'GET', url: '/api/backups/snapshots', cookies });
      expect(snaps.json()[0]).toMatchObject({ sourceName: 'media', origin: 'import', targetName: 'Local' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    await server.close();
  });

  it('keeps a disabled backup plan disabled on partial updates', async () => {
    const { server, cookies } = await seedApp();
    const target = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local', kind: 'local', hostId: 'h1', path: '/backups' } });
    const created = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: { name: 'Paused plan', targetId: target.json().id, items: [{ kind: 'container', hostId: 'h1', name: 'web' }], schedule: { kind: 'manual' }, enabled: false } });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().enabled).toBe(false);
    const updated = await server.inject({ method: 'PUT', url: `/api/backups/plans/${created.json().id}`, cookies, headers: H, payload: { schedule: { kind: 'hourly', intervalHours: 2, minute: 0 } } });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().enabled).toBe(false);
    await server.close();
  });

  it('downloads a database backup from the configured temp root', async () => {
    const { server, cookies } = await seedApp();
    try {
      const res = await server.inject({ method: 'GET', url: '/api/backup', cookies });
      expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
      expect(res.headers['content-type']).toContain('application/vnd.sqlite3');
      expect(res.rawPayload.length).toBeGreaterThan(0);
    } finally { await server.close(); }
  });

  it('closes a live SSE stream before server shutdown resolves', async () => {
    const { server, cookies } = await seedApp();
    const address = await server.listen({ port: 0, host: '127.0.0.1' });
    const ac = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await fetch(`${address}/api/stream`, { headers: { cookie }, signal: ac.signal });
      expect(res.status).toBe(200);
      reader = res.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      const closed = server.close().then(() => true);
      const done = await Promise.race([closed, new Promise<boolean>(r => setTimeout(() => r(false), 1500))]);
      expect(done).toBe(true);
      ac.abort();
      await reader.cancel().catch(() => undefined);
    } finally {
      ac.abort();
      await server.close().catch(() => undefined);
    }
  });

  it('validates S3 and cron input', async () => {
    const { server, db, cookies } = await seedApp();
    const target = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local', kind: 'local', hostId: 'h1', path: '/backups' } });
    const badCron = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: { name: 'Bad cron', targetId: target.json().id, items: [{ kind: 'stack', hostId: 'h1', name: 'media' }], schedule: { kind: 'cron', cron: '* * *' } } });
    expect(badCron.statusCode).toBe(400);
    expect(badCron.json().error).toMatch(/five fields/);
    expect((await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Bad S3', kind: 's3', endpoint: 'http://169.254.169.254', region: 'us-east-1', bucket: 'backups', accessKeyId: 'AKIATEST', secretAccessKey: 'x' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Bad S3 v6', kind: 's3', endpoint: 'http://[::ffff:169.254.169.254]', region: 'us-east-1', bucket: 'backups', accessKeyId: 'AKIATEST', secretAccessKey: 'x' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Bad S3 loopback', kind: 's3', endpoint: 'http://[::1]', region: 'us-east-1', bucket: 'backups', accessKeyId: 'AKIATEST', secretAccessKey: 'x' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Bad bucket', kind: 's3', endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: 'Bad_Bucket', accessKeyId: 'AKIATEST', secretAccessKey: 'x' } })).statusCode).toBe(400);
    db.close();
    await server.close();
  });
});

describe('backup plans and overview API', () => {
  it('creates and validates a plan, computes next_run_at and refuses a local target on another host', async () => {
    const { server, db, cookies } = await seedApp();
    db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, conn_type, created_at) VALUES('h2','other','10.0.0.12','ubuntu','docker','ssh',1)").run();
    const t1 = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local h1', kind: 'local', hostId: 'h1', path: '/backups' } });
    const t2 = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local h2', kind: 'local', hostId: 'h2', path: '/backups' } });
    expect(t2.statusCode, t2.body).toBe(201);
    expect(t1.statusCode).toBe(201);

    const bad = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: { name: 'Across hosts', targetId: t2.json().id, items: [{ kind: 'container', hostId: 'h1', name: 'web' }], schedule: { kind: 'manual' } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/only works for host/i);

    const good = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: {
      name: 'Nightly media', targetId: t1.json().id,
      items: [{ kind: 'stack', hostId: 'h1', name: 'media' }, { kind: 'volume', hostId: 'h1', name: 'media_pgdata' }],
      schedule: { kind: 'daily', hour: 2, minute: 30 }, retention: { latest: 3, daily: 7, weekly: 4, monthly: 6 },
    } });
    expect(good.statusCode, good.body).toBe(201);
    expect(good.json().schedule).toMatchObject({ kind: 'daily', hour: 2, minute: 30 });
    expect(good.json().retentionLabel).toBe('3L 7D 4W 6M');
    expect(good.json().nextRunAt).toBeGreaterThan(Date.now());
    expect(good.json().items).toHaveLength(2);

    const noItems = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: { name: 'Empty', targetId: t1.json().id, items: [], schedule: { kind: 'manual' } } });
    expect(noItems.statusCode).toBe(400);
    const badRet = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: { name: 'Zero', targetId: t1.json().id, items: [{ kind: 'stack', hostId: 'h1', name: 'media' }], retention: { latest: 0, daily: 0, weekly: 0, monthly: 0 } } });
    expect(badRet.statusCode).toBe(400);

    const list = await server.inject({ method: 'GET', url: '/api/backups/plans', cookies });
    expect(list.json()).toHaveLength(1);
    const updated = await server.inject({ method: 'PUT', url: `/api/backups/plans/${good.json().id}`, cookies, headers: H, payload: { name: 'Nightly media', targetId: t1.json().id, items: [{ kind: 'stack', hostId: 'h1', name: 'media' }], schedule: { kind: 'hourly', intervalHours: 6, minute: 15 }, retention: { latest: 1, daily: 2, weekly: 1, monthly: 0 } } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().schedule.kind).toBe('hourly');
    expect(updated.json().retentionLabel).toBe('1L 2D 1W 0M');

    // A target used by a plan cannot be deleted.
    const delTarget = await server.inject({ method: 'DELETE', url: `/api/backups/targets/${t1.json().id}`, cookies, headers: H });
    expect(delTarget.statusCode).toBe(400);
    expect((await server.inject({ method: 'DELETE', url: `/api/backups/plans/${good.json().id}`, cookies, headers: H })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url: '/api/backups/plans', cookies })).json()).toEqual([]);
    await server.close();
  });

  it('lists the backup inventory with state, plans, counts and snapshots', async () => {
    const { server, db, cookies } = await seedApp();
    const t = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local', kind: 'local', hostId: 'h1', path: '/backups' } });
    expect(t.statusCode, t.body).toBe(201);
    const tid = t.json().id as string;
    const planRes = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: { name: 'Media plan', targetId: tid, items: [{ kind: 'stack', hostId: 'h1', name: 'media' }], schedule: { kind: 'manual' } } });
    expect(planRes.statusCode, planRes.body).toBe(201);
    db.prepare(`INSERT INTO backup_snapshots(id, target_id, run_id, plan_id, source_kind, host_id, host_name, source_name, object_key, created_at, finished_at, status, size_bytes, manifest)
      VALUES('s1', ?, 'r1', ?, 'stack', 'h1', 'nas-one', 'media', 'nas-one/snap-stack-media-2026-01-05T12-00-00-000Z-abcdef12.tar.gz', ?, ?, 'succeeded', 1024, '{}')`).run(tid, planRes.json().id, Date.now() - 1000, Date.now() - 500);
    const ov = await server.inject({ method: 'GET', url: '/api/backups/overview', cookies });
    expect(ov.statusCode).toBe(200);
    const body = ov.json();
    expect(body.counts).toMatchObject({ snapshots: 1, plans: 1, targets: 1, all: 3, withBackups: 1, unprotected: 2, failing: 0 });
    const media = body.overview.find((x: any) => x.kind === 'stack' && x.name === 'media');
    expect(media).toMatchObject({ backupCount: 1, state: 'protected', targetName: 'Local', planNames: ['Media plan'], lastSize: 1024 });
    expect(body.overview.find((x: any) => x.kind === 'container' && x.name === 'media-db')?.state).toBe('unprotected');
    expect(body.overview.find((x: any) => x.kind === 'volume' && x.name === 'media_pgdata')?.backupCount).toBe(0);

    const snaps = await server.inject({ method: 'GET', url: '/api/backups/snapshots', cookies });
    expect(snaps.json()).toHaveLength(1);
    expect(snaps.json()[0]).toMatchObject({ id: 's1', sourceName: 'media', targetName: 'Local', planName: 'Media plan', checksum: null });

    // Missing source/host validation happens before SSH is touched.
    expect((await server.inject({ method: 'GET', url: '/api/backups/inspect?hostId=h1&kind=stack&name=missing', cookies })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: '/api/backups/inspect?hostId=nope&kind=stack&name=media', cookies })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: '/api/backups/inspect?hostId=h1&kind=bogus&name=media', cookies })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/api/backups/run', cookies, headers: H, payload: { kind: 'stack', hostId: 'h1', name: 'missing' } })).statusCode).toBe(404);
    await server.close();
  });

  it('inspects a stack over SSH and finds volumes, bind mounts, stack folder and database engine', async () => {
    const { db, server } = await seedApp();
    db.prepare("UPDATE containers SET stack = 'media', service = 'db', working_dir = '/srv/media' WHERE id = 'h1/db'").run();
    const inspect = (name: string, image: string, mounts: any[], env: string[] = []) => JSON.stringify([{ Name: `/${name}`, Image: 'sha256:abc', State: { Running: true }, Config: { Image: image, Env: env, Labels: { 'project.working_dir': '/srv/media' } }, Mounts: mounts }]);
    const fakeSsh = {
      exec: async (cmd: string) => {
        if (cmd.startsWith('docker inspect')) {
          if (cmd.includes('cid-web')) return { code: 0, stdout: inspect('web', 'nginx:alpine', [{ Type: 'volume', Name: 'media_data', Source: '/var/lib/docker/volumes/media_data/_data', Destination: '/var/www', RW: true }, { Type: 'bind', Source: '/srv/media/uploads', Destination: '/uploads', RW: true }]), stderr: '' };
          if (cmd.includes('cid-db')) return { code: 0, stdout: inspect('media-db', 'postgres:17', [{ Type: 'volume', Name: 'media_pgdata', Source: '/var/lib/docker/volumes/media_pgdata/_data', Destination: '/var/lib/postgresql/data', RW: true }], ['POSTGRES_PASSWORD=x']), stderr: '' };
        }
        if (cmd.startsWith('test -d')) return { code: 0, stdout: 'ok', stderr: '' };
        if (cmd.startsWith('docker exec')) return { code: 0, stdout: 'ok', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    } as any;
    const res = await inspectSource(db, { get: () => fakeSsh } as unknown as SshPool, { kind: 'stack', hostId: 'h1', name: 'media' });
    expect(res.stackFolder).toMatchObject({ path: '/srv/media', exists: true, usable: true });
    expect(res.volumes.find(v => v.key === 'volume:media_data')?.usedBy).toEqual(['web']);
    expect(res.volumes.find(v => v.key === 'volume:media_pgdata')?.usedBy).toEqual(['db']);
    expect(res.volumes.find(v => v.key === 'bind:/srv/media/uploads')?.insideStackFolder).toBe(true);
    expect(res.databases).toMatchObject([{ service: 'db', engine: 'postgres', supported: true }]);
    await server.close();
  });

  it('serializes plan rows and refuses a target still holding snapshots', async () => {
    const { server, db, cookies } = await seedApp();
    const t = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local', kind: 'local', hostId: 'h1', path: '/backups' } });
    expect(t.statusCode, t.body).toBe(201);
    const tid = t.json().id as string;
    db.prepare(`INSERT INTO backup_snapshots(id, target_id, run_id, source_kind, host_id, host_name, source_name, object_key, created_at, status, size_bytes, manifest)
      VALUES('s2', ?, 'r2', 'container', 'h1', 'nas-one', 'media-db', 'nas-one/snap-container-media-db-2026-01-05T12-00-00-000Z-abcdef12.tar.gz', 1, 'succeeded', 5, '{}')`).run(tid);
    const del = await server.inject({ method: 'DELETE', url: `/api/backups/targets/${tid}`, cookies, headers: H });
    expect(del.statusCode).toBe(400);
    expect(del.json().error).toMatch(/still has backups/);
    const p = parsePlanInput(db, { name: 'Test', targetId: tid, items: [{ kind: 'container', hostId: 'h1', name: 'web' }], schedule: { kind: 'manual' } });
    const row = createPlanRow(db, p.data!, 'admin');
    expect(serializePlan(db, row).targetName).toBe('Local');
    expect(backupOverview(db).counts.snapshots).toBe(1);
    await server.close();
  });
});

describe('backup execution', () => {
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const fakePool = (dbDumpCode = 0) => {
    const cmds: string[] = [];
    const inspect = (name: string, image: string, env: string[], mounts: any[]) => JSON.stringify([{ Name: `/${name}`, Image: 'sha256:abc', State: { Running: true }, Config: { Image: image, Env: env, Labels: { 'project.working_dir': '/srv/media' } }, Mounts: mounts }]);
    const session = {
      exec: async (cmd: string) => {
        cmds.push(cmd);
        if (cmd.includes('printf %s "$HOME"')) return ok('/home/ubuntu');
        if (cmd.startsWith('docker inspect') && cmd.includes('cid-web')) return ok(inspect('web', 'nginx:alpine', [], [{ Type: 'volume', Name: 'media_data', Source: '/var/lib/docker/volumes/media_data/_data', Destination: '/var/www', RW: true }]));
        if (cmd.startsWith('docker inspect') && cmd.includes('cid-db')) return ok(inspect('media-db', 'postgres:17', ['POSTGRES_PASSWORD=secret'], [{ Type: 'volume', Name: 'media_pgdata', Source: '/var/lib/docker/volumes/media_pgdata/_data', Destination: '/var/lib/postgresql/data', RW: true }]));
        if (cmd.startsWith('test -d')) return ok('ok');
        if (cmd.includes('command -v pg_dump')) return ok('pg_dump');
        if (cmd.startsWith('docker exec') && cmd.includes('PGPASSWORD')) return dbDumpCode === 0 ? ok('') : { code: dbDumpCode, stdout: '', stderr: 'dump failed\n' };
        if (cmd.startsWith('docker pause') || cmd.startsWith('docker unpause')) return ok('');
        if (cmd.startsWith('stat -c %s')) return ok(`1234\n${'a'.repeat(64)}\n`);
        return ok('');
      },
    };
    return { cmds, pool: { get: () => session } as unknown as SshPool };
  };
  const setup = async () => {
    const app = await seedApp();
    app.db.prepare("UPDATE containers SET stack = 'media', service = 'db', working_dir = '/srv/media' WHERE id = 'h1/db'").run();
    const t = await app.server.inject({ method: 'POST', url: '/api/backups/targets', cookies: app.cookies, headers: H, payload: { name: 'Local', kind: 'local', hostId: 'h1', path: '/backups' } });
    expect(t.statusCode, t.body).toBe(201);
    return { ...app, targetId: t.json().id as string };
  };
  const insertRun = (db: any, id: string, targetId: string) => {
    db.prepare("INSERT INTO backup_runs(id, plan_id, trigger, target_id, contents, status, started_at, actor) VALUES(?,?,?,?,?,?,?,?)").run(id, null, 'manual', targetId, '[]', 'running', Date.now(), 'admin');
  };

  it('builds a complete stack snapshot with stack folder, volumes, config and a database dump', async () => {
    const { db, targetId, server } = await setup();
    const { pool, cmds } = fakePool();
    insertRun(db, 'run1', targetId);
    const r = await executeSourceBackup(db, pool, {
      runId: 'run1', planId: null, source: { kind: 'stack', hostId: 'h1', name: 'media' }, targetId,
      options: validateOptions({ volumeKeys: ['volume:media_data', 'volume:media_pgdata'], stackFolder: true, config: true, dbDumps: true, dbRaw: true, dbs: ['db'], pause: true }).options,
      p: { step: () => undefined, log: () => undefined }, actor: 'admin',
    });
    expect(r.warnings).toEqual([]);
    expect(r.sizeBytes).toBe(1234);
    const snap = db.prepare("SELECT * FROM backup_snapshots WHERE id = ?").get(r.snapshotId) as any;
    expect(snap).toMatchObject({ source_kind: 'stack', host_id: 'h1', host_name: 'nas-one', source_name: 'media', status: 'succeeded', size_bytes: 1234, checksum: 'a'.repeat(64) });
    const manifest = JSON.parse(snap.manifest);
    expect(manifest.volumes.map((v: any) => v.name).sort()).toEqual(['media_data', 'media_pgdata']);
    expect(manifest.databases).toEqual([{ service: 'db', engine: 'postgres', file: 'db/sql-db.sql' }]);
    expect(manifest.stackFolder).toBe('/srv/media');
    expect(manifest.hasConfig).toBe(true);
    expect(cmds.some(c => c.startsWith('docker run --rm') && c.includes('/volumes:'))).toBe(true);
    expect(cmds.some(c => c.startsWith('tar -cf') && c.includes('/stack/stack-folder.tar'))).toBe(true);
    expect(cmds.some(c => c.includes('docker exec') && c.includes('pg_dump'))).toBe(true);
    expect(cmds.some(c => c.includes('docker pause'))).toBe(true);
    expect(cmds.some(c => c.includes('docker unpause'))).toBe(true);
    expect(cmds.some(c => c.includes('cp --') && c.includes('/backups/nas-one/snap-stack-media-'))).toBe(true);
    expect(cmds.some(c => c.startsWith('rm -rf --') && c.includes('/.work/run1-'))).toBe(true);
    expect(cmds.join('\n')).not.toContain('secret');
    await server.close();
  });

  it('skips raw database volume data when the dump is chosen without raw copy', async () => {
    const { db, targetId, server } = await setup();
    const { pool } = fakePool();
    insertRun(db, 'run2', targetId);
    const r = await executeSourceBackup(db, pool, {
      runId: 'run2', planId: null, source: { kind: 'stack', hostId: 'h1', name: 'media' }, targetId,
      options: validateOptions({ volumeKeys: ['volume:media_data', 'volume:media_pgdata'], stackFolder: false, config: false, dbDumps: true, dbRaw: false, dbs: ['db'], pause: false }).options,
      p: { step: () => undefined, log: () => undefined }, actor: 'admin',
    });
    const manifest = JSON.parse((db.prepare('SELECT manifest FROM backup_snapshots WHERE id = ?').get(r.snapshotId) as any).manifest);
    expect(manifest.volumes.map((v: any) => v.name)).toEqual(['media_data']);
    expect(manifest.databases).toEqual([{ service: 'db', engine: 'postgres', file: 'db/sql-db.sql' }]);
    expect(manifest.stackFolder).toBeNull();
    expect(manifest.hasConfig).toBe(false);
    await server.close();
  });

  it('finishes with a warning when a database dump fails', async () => {
    const { db, targetId, server } = await setup();
    const { pool } = fakePool(1);
    insertRun(db, 'run3', targetId);
    const r = await executeSourceBackup(db, pool, {
      runId: 'run3', planId: null, source: { kind: 'stack', hostId: 'h1', name: 'media' }, targetId,
      options: validateOptions({ volumeKeys: ['volume:media_data', 'volume:media_pgdata'], stackFolder: false, config: true, dbDumps: true, dbRaw: true, dbs: ['db'], pause: false }).options,
      p: { step: () => undefined, log: () => undefined }, actor: 'admin',
    });
    expect(r.warnings[0]).toMatch(/Database dump for db failed/);
    const snap = db.prepare('SELECT status, warnings FROM backup_snapshots WHERE id = ?').get(r.snapshotId) as any;
    expect(snap.status).toBe('with_warnings');
    expect(JSON.parse(snap.warnings)[0]).toMatch(/Database dump for db failed/);
    await server.close();
  });
});


describe('backup import sessions', () => {
  it('expires abandoned imports after the idle TTL and removes their temp directories', () => {
    const store = new ImportSessions(1000);
    const first = store.create('target-1', 'admin', 1000);
    expect(first.file.startsWith(config.tmpDir)).toBe(true);
    expect(fs.existsSync(first.dir)).toBe(true);
    expect(store.sweep(1500)).toBe(0);
    expect(store.get(first.id, 1500)).toBe(first);
    expect(store.sweep(2001)).toBe(1);
    expect(fs.existsSync(first.dir)).toBe(false);
    expect(store.get(first.id, 2001)).toBeUndefined();

    const second = store.create('target-2', 'admin', 5000);
    expect(store.get(second.id, 6001)).toBeUndefined();
    expect(fs.existsSync(second.dir)).toBe(false);
  });
});


describe('snapshot download', () => {
  it('streams the archive after verifying its checksum without recording verification', async () => {
    const cryptoMod = await import('node:crypto');
    const payload = Buffer.from('snapshot-bytes');
    const checksum = cryptoMod.createHash('sha256').update(payload).digest('hex');
    const pool = {
      get: () => ({
        exec: async (cmd: string) => {
          if (cmd.includes('stat -c %s')) return { code: 0, stdout: String(payload.length), stderr: '' };
          return { code: 0, stdout: '', stderr: '' };
        },
        streamBinary: async (_cmd: string, onData: (b: Buffer) => void, onClose: (code: number) => void) => {
          onData(payload);
          onClose(0);
          return { close() {} };
        },
      }),
    };
    const { server, db, cookies } = await seedApp({ pool });
    try {
      const t = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local', kind: 'local', hostId: 'h1', path: '/backups' } });
      expect(t.statusCode, t.body).toBe(201);
      db.prepare(`INSERT INTO backup_snapshots(id, target_id, run_id, source_kind, host_id, host_name, source_name, object_key, created_at, finished_at, status, size_bytes, checksum, manifest)
        VALUES('dl1', ?, 'r1', 'stack', 'h1', 'nas-one', 'media', 'nas-one/snap-stack-media-2026-01-05T12-00-00-000Z-abcdef12.tar.gz', ?, ?, 'succeeded', ?, ?, '{}')`)
        .run(t.json().id, Date.now() - 1000, Date.now() - 500, payload.length, checksum);
      const res = await server.inject({ method: 'GET', url: '/api/backups/snapshots/dl1/download', cookies });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.rawPayload.equals(payload)).toBe(true);
      const row = db.prepare('SELECT verified_at, verify_error FROM backup_snapshots WHERE id = ?').get('dl1') as { verified_at: number | null; verify_error: string | null };
      expect(row).toEqual({ verified_at: null, verify_error: null });
    } finally { await server.close(); }
  });
});

describe('restore rollback across resources and S3 guards', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps old volumes until commit and rolls back earlier volumes on a later failure', async () => {
    const vols = new Map<string, string[]>([['v1', ['old1']], ['v2', ['old2']]]);
    const callVolume = (cmd: string) => {
      let m = cmd.match(/^docker volume inspect '([^']+)'/);
      if (m) return { code: 0, stdout: vols.has(m[1]!) ? 'yes\n' : '', stderr: '' };
      m = cmd.match(/^docker volume create '([^']+)'/);
      if (m) { vols.set(m[1]!, []); return { code: 0, stdout: '', stderr: '' }; }
      m = cmd.match(/^docker run --rm -v '([^']+)':\/dest -v '([^']+)':\/src\.tar:ro alpine tar -xf \/src\.tar -C \/dest/);
      if (m) { vols.set(m[1]!, [`new:${m[2]}`]); return { code: 0, stdout: '', stderr: '' }; }
      m = cmd.match(/^docker run --rm -v '([^']+)':\/from:ro -v '([^']+)':\/to /);
      if (m) {
        if (m[2] === 'v2' && m[1]!.startsWith('cm-restore-new-')) return { code: 1, stdout: '', stderr: 'simulated copy failure' };
        if (!vols.has(m[1]!)) return { code: 1, stdout: '', stderr: 'missing source volume' };
        vols.set(m[2]!, [...vols.get(m[1]!)!]);
        return { code: 0, stdout: '', stderr: '' };
      }
      m = cmd.match(/^docker run --rm -v '([^']+)':\/dest alpine sh -c 'find \/dest/);
      if (m) { vols.set(m[1]!, []); return { code: 0, stdout: '', stderr: '' }; }
      m = cmd.match(/^docker volume rm '([^']+)'/);
      if (m) { const had = vols.delete(m[1]!); return { code: had ? 0 : 1, stdout: '', stderr: had ? '' : 'no such volume' }; }
      return { code: 1, stdout: '', stderr: `unexpected command: ${cmd}` };
    };
    const fakeSsh = { exec: async (cmd: string) => callVolume(cmd) } as unknown as Parameters<typeof restoreVolume>[0];
    const u1 = await restoreVolume(fakeSsh, { type: 'volume', name: 'v1', file: 'volumes/v1.tar' } as never, '/work', true);
    expect(vols.get('v1')).toEqual(['new:/work/volumes/v1.tar']);
    const old1 = [...vols.keys()].find(k => k.startsWith('cm-restore-old-'))!;
    expect(vols.get(old1)).toEqual(['old1']);
    const undos: RestoreUndo[] = [u1];
    await expect(restoreVolume(fakeSsh, { type: 'volume', name: 'v2', file: 'volumes/v2.tar' } as never, '/work', true)).rejects.toThrow(/Could not copy volume .* to v2/);
    expect(vols.get('v2')).toEqual(['old2']);
    expect(vols.get('v1')).toEqual(['new:/work/volumes/v1.tar']);
    for (const undo of [...undos].reverse()) await undo.rollback();
    expect(vols.get('v1')).toEqual(['old1']);
    expect([...vols.keys()].filter(k => k.startsWith('cm-restore-'))).toEqual([]);
    vols.set('v3', ['old3']);
    const u3 = await restoreVolume(fakeSsh, { type: 'volume', name: 'v3', file: 'volumes/v3.tar' } as never, '/work', true);
    expect(vols.get('v3')).toEqual(['new:/work/volumes/v3.tar']);
    const old3 = [...vols.keys()].find(k => k.startsWith('cm-restore-old-') && k !== old1)!;
    await u3.commit();
    expect(vols.has(old3)).toBe(false);
    expect(vols.get('v3')).toEqual(['new:/work/volumes/v3.tar']);
  });

  it('keeps old bind contents until commit and restores them on rollback', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bind-'));
    try {
      const work = path.join(dir, 'work');
      fs.mkdirSync(path.join(work, 'binds'), { recursive: true });
      const src = path.join(work, 'src');
      fs.mkdirSync(src);
      fs.writeFileSync(path.join(src, 'new.txt'), 'new');
      execFileSync('tar', ['-cf', path.join(work, 'binds', 'b1.tar'), '-C', src, '.']);
      const target = path.join(dir, 'target');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'old.txt'), 'old');
      const fakeSsh = {
        exec: async (cmd: string) => {
          const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
          return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
        },
      } as unknown as Parameters<typeof restoreBind>[0];
      const v = { type: 'bind', name: target, source: target, file: 'binds/b1.tar' } as never;
      const p = { step() {}, log() {} } as never;
      const undo = await restoreBind(fakeSsh, v, work, true, [], p, false, dir);
      expect(undo).not.toBeNull();
      expect(fs.readFileSync(path.join(target, 'new.txt'), 'utf8')).toBe('new');
      expect(fs.existsSync(path.join(target, 'old.txt'))).toBe(false);
      expect(fs.readdirSync(dir).filter(n => n.startsWith('target.cm-old-'))).toHaveLength(1);
      await undo!.rollback();
      expect(fs.readFileSync(path.join(target, 'old.txt'), 'utf8')).toBe('old');
      expect(fs.existsSync(path.join(target, 'new.txt'))).toBe(false);
      expect(fs.readdirSync(dir).filter(n => n.startsWith('target.cm-old-'))).toEqual([]);
      const undo2 = await restoreBind(fakeSsh, v, work, true, [], p, false, dir);
      expect(undo2).not.toBeNull();
      await undo2!.commit();
      expect(fs.readdirSync(dir).filter(n => n.startsWith('target.cm-old-'))).toEqual([]);
      expect(fs.readFileSync(path.join(target, 'new.txt'), 'utf8')).toBe('new');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses metadata S3 endpoints and disables redirects on requests', async () => {
    const cfg = { endpoint: 'https://169.254.169.254', region: 'us-east-1', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' };
    await expect(s3Request(cfg, 'GET', 'x')).rejects.toThrow(/refused/);
    let redirect: RequestRedirect | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      redirect = init?.redirect;
      return new Response('', { status: 200 });
    }));
    await s3Request({ ...cfg, endpoint: 'https://203.0.113.10' }, 'GET', 'x');
    expect(redirect).toBe('error');
  });
});
