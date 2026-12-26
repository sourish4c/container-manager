/** Backup targets: SQLite records plus local-folder (SSH host), SFTP over SSH and SMB/NAS drivers. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client, type SFTPWrapper, type ConnectConfig } from 'ssh2';
import type { DB } from './db.js';
import { decrypt, encrypt } from './crypto.js';
import { loadSharedKey, type HostRow, type SshPool } from './ssh.js';
import { config } from './config.js';
import { sq } from './util.js';
import { HOST_RE, SMB_SHARE_RE, SMB_USER_RE, TARGET_NAME_RE, USER_RE, cleanSubpath, isProtectedPath, safeSlug, validRemotePath } from './backup-plan.js';
import { urlHostProblem } from './network-guard.js';
import { s3Delete, s3GetFile, s3PutFile, s3Test, type S3Config } from './backup-s3.js';
import { encryptFile } from './backup-crypto.js';
import { keyMaterialById } from './backup-keys.js';
import { getEntityTags } from './entity-tags.js';

const execFileP = promisify(execFile);

export type TargetKind = 'local' | 'sftp' | 'smb' | 's3';
export interface TargetRow {
  id: string; name: string; kind: TargetKind; host_id: string | null; config: string; secret_enc: string | null;
  is_default: number; last_test_at: number | null; last_test_ok: number | null; last_test_error: string | null;
  created_at: number; updated_at: number;
}
interface LocalConfig { hostId?: string; path?: string }
interface SftpConfig { host?: string; port?: number; username?: string; authMethod?: 'sharedKey' | 'password'; path?: string; hostKey?: string }
interface SmbConfig { server?: string; share?: string; subfolder?: string; username?: string; domain?: string }
interface S3TargetConfig { endpoint?: string; region?: string; bucket?: string; prefix?: string; accessKeyId?: string; pathStyle?: boolean }

const cfg = <T>(row: TargetRow): T => { try { return JSON.parse(row.config) as T; } catch { return {} as T; } };
const secretOf = (row: TargetRow): Record<string, string> => {
  if (!row.secret_enc) return {};
  try { return JSON.parse(decrypt(row.secret_enc)) as Record<string, string>; } catch { return {}; }
};

export function getTargetRow(db: DB, id: string): TargetRow | undefined {
  return db.prepare('SELECT * FROM backup_targets WHERE id = ?').get(id) as TargetRow | undefined;
}
export function listTargetRows(db: DB): TargetRow[] {
  return db.prepare('SELECT * FROM backup_targets ORDER BY is_default DESC, name').all() as TargetRow[];
}
export function targetHost(row: TargetRow, db: DB): HostRow | undefined {
  const c = cfg<LocalConfig>(row);
  return c.hostId ? db.prepare('SELECT * FROM hosts WHERE id = ?').get(c.hostId) as HostRow | undefined : undefined;
}

export function targetLocation(row: TargetRow, db: DB): string {
  const c = cfg<any>(row);
  if (row.kind === 'local') {
    const h = targetHost(row, db);
    return `${h?.name ?? c.hostId ?? 'host'}:${c.path ?? ''}`;
  }
  if (row.kind === 'sftp') return `${c.username ?? 'user'}@${c.host ?? 'host'}:${c.port ?? 22}${c.path ?? ''}`;
  if (row.kind === 's3') return `${c.bucket ?? 'bucket'}${c.prefix ? `/${c.prefix}` : ''} @ ${c.endpoint ?? 'S3'}`;
  return `//${c.server ?? 'server'}/${c.share ?? 'share'}${c.subfolder ? `/${c.subfolder}` : ''}`;
}

export function serializeTarget(row: TargetRow, db: DB) {
  const c = cfg<any>(row);
  const h = row.kind === 'local' ? targetHost(row, db) : undefined;
  return {
    id: row.id, name: row.name, kind: row.kind, location: targetLocation(row, db),
    hostId: row.kind === 'local' ? c.hostId ?? null : null,
    hostName: h?.name ?? null,
    path: c.path ?? null,
    host: row.kind === 'sftp' ? c.host ?? null : null,
    port: row.kind === 'sftp' ? c.port ?? 22 : null,
    username: c.username ?? null,
    authMethod: row.kind === 'sftp' ? c.authMethod ?? 'sharedKey' : null,
    hostKey: row.kind === 'sftp' && c.hostKey ? `SHA256:${c.hostKey}` : null,
    server: row.kind === 'smb' ? c.server ?? null : null,
    share: row.kind === 'smb' ? c.share ?? null : null,
    subfolder: row.kind === 'smb' ? c.subfolder ?? '' : null,
    domain: row.kind === 'smb' ? c.domain ?? '' : null,
    endpoint: row.kind === 's3' ? c.endpoint ?? null : null,
    region: row.kind === 's3' ? c.region ?? null : null,
    bucket: row.kind === 's3' ? c.bucket ?? null : null,
    prefix: row.kind === 's3' ? c.prefix ?? '' : null,
    accessKeyId: row.kind === 's3' ? c.accessKeyId ?? null : null,
    pathStyle: row.kind === 's3' ? c.pathStyle !== false : null,
    hasSecret: !!row.secret_enc,
    isDefault: !!row.is_default,
    lastTestAt: row.last_test_at, lastTestOk: row.last_test_ok == null ? null : !!row.last_test_ok, lastTestError: row.last_test_error,
    tags: getEntityTags(db, 'backup_target', row.id),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export interface TargetInputResult { problem?: string; data?: { name: string; kind: TargetKind; hostId: string | null; config: Record<string, unknown>; secret: Record<string, string>; isDefault: boolean } }

export function parseTargetInput(db: DB, body: any, existing?: TargetRow): TargetInputResult {
  const name = String(body?.name ?? existing?.name ?? '').trim();
  if (!name || !TARGET_NAME_RE.test(name)) return { problem: 'Name: letters, digits, spaces, dot, dash, underscore (max 60).' };
  const dup = db.prepare('SELECT id FROM backup_targets WHERE name = ?').get(name) as { id: string } | undefined;
  if (dup && dup.id !== existing?.id) return { problem: 'A target with that name already exists.' };
  const kind = String(body?.kind ?? existing?.kind ?? '') as TargetKind;
  if (!['local', 'sftp', 'smb', 's3'].includes(kind)) return { problem: 'Target type must be local, sftp, smb or s3.' };
  if (existing && existing.kind !== kind) return { problem: 'The target type cannot be changed; add a new target instead.' };
  const isDefault = body?.isDefault === true;
  const oldSecret = existing ? secretOf(existing) : {};
  const oldCfg = existing ? cfg<any>(existing) : {};

  if (kind === 'local') {
    const hostId = String(body?.hostId ?? oldCfg.hostId ?? '');
    const host = db.prepare('SELECT id FROM hosts WHERE id = ?').get(hostId);
    if (!host) return { problem: 'Pick the SSH host where the backup folder lives.' };
    const p = String(body?.path ?? oldCfg.path ?? '~/container-manager-backups').trim();
    if (!validRemotePath(p) || isProtectedPath(p)) return { problem: 'Folder must be an absolute path or start with ~/ (not a protected system path).' };
    return { data: { name, kind, hostId, config: { hostId, path: p }, secret: {}, isDefault } };
  }
  if (kind === 'sftp') {
    const host = String(body?.host ?? oldCfg.host ?? '').trim();
    if (!HOST_RE.test(host)) return { problem: 'Invalid SFTP host.' };
    const port = Number(body?.port ?? oldCfg.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { problem: 'Invalid SSH port.' };
    const username = String(body?.username ?? oldCfg.username ?? '').trim();
    if (!USER_RE.test(username)) return { problem: 'Invalid SFTP user.' };
    const remotePath = String(body?.path ?? oldCfg.path ?? '').trim();
    if (!validRemotePath(remotePath)) return { problem: 'SFTP path must be absolute or start with ~/.' };
    const authMethod = body?.authMethod === 'password' ? 'password' : body?.authMethod === 'sharedKey' ? 'sharedKey' : oldCfg.authMethod ?? 'sharedKey';
    const pw = typeof body?.password === 'string' && body.password !== '' ? body.password : oldSecret.password ?? '';
    if (authMethod === 'password' && !pw) return { problem: 'Password is required for password auth.' };
    // Changing the server or port invalidates a previously pinned host key.
    const moved = existing && (oldCfg.host !== host || Number(oldCfg.port ?? 22) !== port);
    const hostKey = moved ? '' : typeof body?.hostKey === 'string' ? body.hostKey.replace(/^SHA256:/, '').trim() : oldCfg.hostKey ?? '';
    return { data: { name, kind, hostId: null, config: { host, port, username, authMethod, path: remotePath, hostKey }, secret: authMethod === 'password' ? { password: pw } : {}, isDefault } };
  }
  if (kind === 's3') {
    const endpoint = String(body?.endpoint ?? oldCfg.endpoint ?? '').trim();
    let url: URL;
    try { url = new URL(endpoint); } catch { return { problem: 'Endpoint must be an http(s) URL.' }; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return { problem: 'S3 endpoint must use http or https.' };
    if (url.username || url.password) return { problem: 'S3 endpoint must not contain credentials.' };
    if (urlHostProblem(url.hostname, { allowLoopback: false })) return { problem: 'S3 endpoint cannot be a link-local/loopback or metadata address.' };
    const region = String(body?.region ?? oldCfg.region ?? 'us-east-1').trim();
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(region)) return { problem: 'Invalid S3 region.' };
    const bucket = String(body?.bucket ?? oldCfg.bucket ?? '').trim();
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return { problem: 'Invalid S3 bucket name.' };
    const prefix = cleanSubpath(String(body?.prefix ?? oldCfg.prefix ?? ''));
    if (prefix === null) return { problem: 'Invalid S3 prefix.' };
    const accessKeyId = String(body?.accessKeyId ?? oldCfg.accessKeyId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{3,128}$/.test(accessKeyId)) return { problem: 'Invalid S3 access key id.' };
    const secretAccessKey = typeof body?.secretAccessKey === 'string' && body.secretAccessKey !== '' ? body.secretAccessKey : oldSecret.secretAccessKey ?? '';
    if (!secretAccessKey || /[\r\n\0]/.test(secretAccessKey)) return { problem: 'S3 secret access key is required.' };
    const sessionToken = typeof body?.sessionToken === 'string' && body.sessionToken !== '' ? body.sessionToken : oldSecret.sessionToken ?? '';
    const pathStyle = body?.pathStyle === undefined ? oldCfg.pathStyle !== false : body.pathStyle !== false;
    return { data: { name, kind, hostId: null, config: { endpoint, region, bucket, prefix, accessKeyId, pathStyle }, secret: { secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }, isDefault } };
  }
  const server = String(body?.server ?? oldCfg.server ?? '').trim();
  if (!HOST_RE.test(server)) return { problem: 'Invalid SMB server name or address.' };
  const share = String(body?.share ?? oldCfg.share ?? '').trim();
  if (!SMB_SHARE_RE.test(share)) return { problem: 'Invalid SMB share name.' };
  const subfolder = cleanSubpath(String(body?.subfolder ?? oldCfg.subfolder ?? ''));
  if (subfolder === null) return { problem: 'Invalid SMB subfolder.' };
  const username = String(body?.username ?? oldCfg.username ?? '').trim();
  if (!SMB_USER_RE.test(username)) return { problem: 'Invalid SMB username.' };
  const domain = String(body?.domain ?? oldCfg.domain ?? '').trim();
  if (domain && !/^[A-Za-z0-9_.-]{1,60}$/.test(domain)) return { problem: 'Invalid SMB domain.' };
  const pw = typeof body?.password === 'string' && body.password !== '' ? body.password : oldSecret.password ?? '';
  if (/[\r\n\0]/.test(pw)) return { problem: 'Password cannot contain line breaks.' };
  if (!pw) return { problem: 'Password is required for the SMB share.' };
  return { data: { name, kind, hostId: null, config: { server, share, subfolder, username, domain }, secret: { password: pw }, isDefault } };
}

export function createTarget(db: DB, data: NonNullable<TargetInputResult['data']>): TargetRow {
  const now = Date.now();
  const id = crypto.randomUUID();
  const count = (db.prepare('SELECT COUNT(*) n FROM backup_targets').get() as { n: number }).n;
  const makeDefault = data.isDefault || count === 0;
  db.transaction(() => {
    if (makeDefault) db.prepare('UPDATE backup_targets SET is_default = 0').run();
    db.prepare(`INSERT INTO backup_targets(id, name, kind, host_id, config, secret_enc, is_default, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id, data.name, data.kind, data.hostId, JSON.stringify(data.config), Object.keys(data.secret).length ? encrypt(JSON.stringify(data.secret)) : null, makeDefault ? 1 : 0, now, now);
  })();
  return getTargetRow(db, id)!;
}

export function updateTarget(db: DB, id: string, data: NonNullable<TargetInputResult['data']>): TargetRow {
  const old = getTargetRow(db, id);
  if (!old) throw new Error('Target not found');
  db.transaction(() => {
    if (data.isDefault) db.prepare('UPDATE backup_targets SET is_default = 0').run();
    db.prepare(`UPDATE backup_targets SET name = ?, host_id = ?, config = ?, secret_enc = ?, is_default = ?, updated_at = ? WHERE id = ?`)
      .run(data.name, data.hostId, JSON.stringify(data.config), Object.keys(data.secret).length ? encrypt(JSON.stringify(data.secret)) : null, data.isDefault || !!old.is_default ? 1 : 0, Date.now(), id);
  })();
  return getTargetRow(db, id)!;
}

export function deleteTargetRow(db: DB, id: string): void {
  db.prepare('DELETE FROM backup_targets WHERE id = ?').run(id);
}

export function getDefaultTarget(db: DB, hostId?: string): TargetRow | undefined {
  const all = listTargetRows(db);
  const compatible = all.filter(t => t.kind !== 'local' || cfg<LocalConfig>(t).hostId === hostId);
  return compatible.find(t => !!t.is_default) ?? compatible[0] ?? all[0];
}

export function targetCompatibleWithHost(target: TargetRow, hostId: string): boolean {
  return target.kind !== 'local' || cfg<LocalConfig>(target).hostId === hostId;
}

/* ---- shared SSH streaming helpers ---- */

/** Streams a file on a managed host into a local temp file (used before uploading to remote targets). */
async function fetchHostFileToLocal(pool: SshPool, host: HostRow, remotePath: string, dest: string): Promise<void> {
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  const done = new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => { if (settled) return; settled = true; err ? reject(err) : resolve(); };
    out.on('error', finish);
    out.on('finish', () => finish());
    void pool.get(host).streamBinary(`cat -- ${sq(remotePath)}`, chunk => { out.write(chunk); }, (code, err) => {
      if (err) finish(err);
      else if (code !== 0) finish(new Error(`Could not read ${remotePath} on the host (exit ${code})`));
      else out.end();
    }).catch(e => finish(e as Error));
  });
  await done;
}

async function checkHostWritable(pool: SshPool, host: HostRow, dir: string): Promise<void> {
  const s = pool.get(host);
  const mk = await s.exec(`mkdir -p ${sq(dir)} && chmod 700 ${sq(dir)} 2>/dev/null || mkdir -p ${sq(dir)}`, 20000);
  if (mk.code !== 0) throw new Error(`Cannot create ${dir} on ${host.name}: ${(mk.stderr || 'failed').trim().slice(0, 160)}`);
  const test = await s.exec(`touch ${sq(`${dir}/.cm-write-test-${crypto.randomBytes(4).toString('hex')}`)} && echo ok`, 10000);
  if (test.code !== 0) throw new Error(`Folder ${dir} is not writable on ${host.name}`);
  await s.exec(`rm -f ${sq(dir)}/.cm-write-test-*`, 10000).catch(() => undefined);
}

async function resolveLocalPath(pool: SshPool, host: HostRow, raw: string): Promise<string> {
  const p = raw.trim();
  if (p.startsWith('~/')) {
    const r = await pool.get(host).exec('printf %s "$HOME"', 10000);
    const home = r.stdout.trim();
    if (r.code !== 0 || !home.startsWith('/')) throw new Error('Could not find the SSH user\'s home directory on the host');
    return `${home.replace(/\/+$/, '')}/${p.slice(2)}`.replace(/\/+$/, '');
  }
  if (!p.startsWith('/')) throw new Error('Folder must be absolute or start with ~/.');
  return p.replace(/\/+$/, '') || '/';
}

/* ---- local folder target ---- */
async function localRoot(db: DB, pool: SshPool, row: TargetRow): Promise<{ host: HostRow; dir: string }> {
  const host = targetHost(row, db);
  if (!host) throw new Error('The host for this local folder target no longer exists.');
  const c = cfg<LocalConfig>(row);
  if (!c.path) throw new Error('Target folder is missing.');
  const resolved = await resolveLocalPath(pool, host, c.path);
  if (isProtectedPath(resolved)) throw new Error('That folder is a protected system path.');
  return { host, dir: resolved };
}

export async function localObjectPath(db: DB, pool: SshPool, row: TargetRow, objectKey: string): Promise<string> {
  const { dir } = await localRoot(db, pool, row);
  return `${dir}/${objectKey}`;
}

/* ---- SFTP target ---- */
function sftpConfig(row: TargetRow): { conn: ConnectConfig; path: string; hostKey: string | null } {
  const c = cfg<SftpConfig>(row);
  const secret = secretOf(row);
  if (!c.host || !c.username || !c.path) throw new Error('The SFTP target is incomplete.');
  const conn: ConnectConfig = { host: c.host, port: c.port ?? 22, username: c.username, readyTimeout: 10000, hostHash: 'sha256' };
  if (c.authMethod === 'password') conn.password = secret.password;
  else conn.privateKey = loadSharedKey();
  return { conn, path: c.path, hostKey: c.hostKey || null };
}

async function sftpConnect(db: DB, row: TargetRow): Promise<{ client: Client; sftp: SFTPWrapper; home: string }> {
  const { conn, hostKey } = sftpConfig(row);
  let mismatch = false;
  let seen: string | null = null;
  conn.hostVerifier = (fp: string) => {
    if (hostKey && hostKey !== fp) { mismatch = true; return false; }
    if (!hostKey) seen = fp;
    return true;
  };
  const client = await new Promise<Client>((resolve, reject) => {
    const c = new Client();
    c.once('ready', () => resolve(c));
    c.once('error', e => { reject(mismatch ? new Error('SFTP host key changed: it does not match the saved fingerprint.') : e); });
    try { c.connect(conn); } catch (e) { reject(e as Error); }
  });
  if (seen) {
    const c = cfg<SftpConfig>(row);
    db.prepare('UPDATE backup_targets SET config = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...c, hostKey: seen }), Date.now(), row.id);
  }
  const sftp = await new Promise<SFTPWrapper>((resolve, reject) => client.sftp((err, s) => err ? reject(err) : resolve(s)));
  let home = '';
  try { home = await sftpCall<string>(sftp, 'realpath', '.'); } catch { /* optional */ }
  return { client, sftp, home };
}

function sftpCall<T>(sftp: SFTPWrapper, method: string, ...args: any[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    (sftp as any)[method](...args, (err: Error | undefined | null, result: T) => err ? reject(err) : resolve(result));
  });
}

async function sftpMkdirp(sftp: SFTPWrapper, dir: string): Promise<void> {
  const parts = dir.replace(/^\/+/, '').split('/').filter(Boolean);
  let cur = dir.startsWith('/') ? '' : '';
  for (const part of parts) {
    cur += `/${part}`;
    try { await sftpCall(sftp, 'stat', cur); }
    catch {
      try { await sftpCall(sftp, 'mkdir', cur); } catch (e) { /* raced with another connection; verify below */ try { await sftpCall(sftp, 'stat', cur); } catch { throw e; } }
    }
  }
}

function sftpFullPath(c: SftpConfig, objectKey: string, home: string): string {
  let base = c.path ?? '';
  if (base.startsWith('~/')) {
    const root = home && home.startsWith('/') ? home.replace(/\/+$/, '') : `/home/${c.username}`;
    base = base.length > 1 ? `${root}/${base.slice(2)}` : root;
  }
  const full = `${base.replace(/\/+$/, '')}/${objectKey}`.replace(/\/+/g, '/');
  return objectKey ? full : full.replace(/\/+$/, '');
}

async function sfptFullPath(c: SftpConfig, objectKey: string, home: string): Promise<string> { return sftpFullPath(c, objectKey, home); }

async function sftpUploadLocal(db: DB, row: TargetRow, localFile: string, objectKey: string): Promise<void> {
  const { client, sftp, home } = await sftpConnect(db, row);
  try {
    const c = cfg<SftpConfig>(row);
    const full = await sfptFullPath(c, objectKey, home);
    await sftpMkdirp(sftp, path.posix.dirname(full));
    const part = `${full}.part`;
    await new Promise<void>((resolve, reject) => sftp.fastPut(localFile, part, err => err ? reject(err) : resolve()));
    try { await sftpCall(sftp, 'rename', part, full); }
    catch (e) { await sftpCall(sftp, 'unlink', part).catch(() => undefined); throw e; }
  } finally { client.end(); }
}

/* ---- SMB target (smbclient CLI in the app image) ---- */
function smbAuthFile(row: TargetRow, tmpDir: string): string {
  const c = cfg<SmbConfig>(row);
  const s = secretOf(row);
  const file = path.join(tmpDir, 'smb.auth');
  const lines = [`username = ${c.username ?? ''}`, `password = ${s.password ?? ''}`];
  if (c.domain) lines.push(`domain = ${c.domain}`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  return file;
}

export function smbQuote(p: string): string {
  if (/["\r\n\0]/.test(p)) throw new Error('Invalid SMB path');
  return `"${p}"`;
}

export function smbRemote(subfolder: string | undefined, objectKey: string): string {
  return [subfolder, objectKey].filter(Boolean).join('/').replace(/\/+/g, '/');
}

export function smbScript(lines: string[]): string { return lines.join('\n'); }

async function smbRun(row: TargetRow, script: string, timeout = 300000): Promise<{ stdout: string; stderr: string }> {
  const c = cfg<SmbConfig>(row);
  if (!c.server || !c.share) throw new Error('The SMB target is incomplete.');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-smb-'));
  try {
    const auth = smbAuthFile(row, tmp);
    const url = `//${c.server}/${c.share}`;
    try {
      return await execFileP('smbclient', [url, '-A', auth, '-c', script], { timeout, maxBuffer: 2 * 1024 * 1024 });
    } catch (e: any) {
      if (e?.code === 'ENOENT') throw new Error('smbclient is not installed in the app image (rebuild the image after this release).');
      const out = `${e?.stdout ?? ''}\n${e?.stderr ?? ''}`.trim().slice(-300);
      throw new Error(out || e?.message || 'smbclient failed');
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

async function smbEnsureDir(row: TargetRow, dir: string): Promise<void> {
  if (!dir) return;
  const parts = dir.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    try { await smbRun(row, smbScript([`ls ${smbQuote(cur)}`]), 60000); }
    catch {
      try { await smbRun(row, smbScript([`mkdir ${smbQuote(cur)}`]), 60000); } catch { /* already exists or no permission; upload will tell */ }
    }
  }
}

async function smbUploadLocal(row: TargetRow, localFile: string, objectKey: string): Promise<void> {
  const c = cfg<SmbConfig>(row);
  const remote = smbRemote(c.subfolder, objectKey);
  const dir = remote.includes('/') ? remote.slice(0, remote.lastIndexOf('/')) : '';
  await smbEnsureDir(row, dir);
  const part = `${remote}.part`;
  await smbRun(row, smbScript([`put ${smbQuote(localFile)} ${smbQuote(part)}`]));
  try { await smbRun(row, smbScript([`rename ${smbQuote(part)} ${smbQuote(remote)}`]), 60000); }
  catch (e) { await smbRun(row, smbScript([`del ${smbQuote(part)}`]), 60000).catch(() => undefined); throw e; }
}

function s3TargetConfig(row: TargetRow): S3Config {
  const c = cfg<S3TargetConfig>(row);
  const secret = secretOf(row);
  if (!c.endpoint || !c.bucket || !c.accessKeyId || !secret.secretAccessKey) throw new Error('The S3 target is incomplete.');
  return { endpoint: c.endpoint, region: c.region ?? 'us-east-1', bucket: c.bucket, prefix: c.prefix ?? '', accessKeyId: c.accessKeyId, secretAccessKey: secret.secretAccessKey, sessionToken: secret.sessionToken, pathStyle: c.pathStyle !== false };
}

/* ---- test / upload / download / delete across drivers ---- */

export async function testTarget(db: DB, pool: SshPool, row: TargetRow): Promise<{ ok: boolean; detail: string }> {
  let detail = '';
  try {
    if (row.kind === 'local') {
      const { host, dir } = await localRoot(db, pool, row);
      const targetDir = `${dir}/${safeSlug(host.name)}`;
      if (isProtectedPath(targetDir)) throw new Error('That folder is a protected system path.');
      await checkHostWritable(pool, host, targetDir);
      detail = `Writable folder on ${host.name}: ${targetDir}`;
    } else if (row.kind === 'sftp') {
      const { client, sftp, home } = await sftpConnect(db, row);
      try {
        const c = cfg<SftpConfig>(row);
        const base = await sfptFullPath(c, '', home);
        await sftpMkdirp(sftp, base);
        const probe = `${base.replace(/\/+$/, '')}/.cm-test-${crypto.randomBytes(4).toString('hex')}`;
        const ws = sftp.createWriteStream(probe, { mode: 0o600 });
        await new Promise<void>((resolve, reject) => { ws.on('close', resolve); ws.on('error', reject); ws.end('ok'); });
        await sftpCall(sftp, 'unlink', probe);
        detail = `Wrote a test file in ${base}`;
      } finally { client.end(); }
    } else if (row.kind === 's3') {
      detail = await s3Test(s3TargetConfig(row));
    } else {
      const c = cfg<SmbConfig>(row);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-smb-test-'));
      try {
        const f = path.join(tmp, 'probe.txt');
        fs.writeFileSync(f, 'ok', { mode: 0o600 });
        const probe = smbRemote(c.subfolder, `.cm-test-${crypto.randomBytes(4).toString('hex')}`);
        const dir = probe.includes('/') ? probe.slice(0, probe.lastIndexOf('/')) : '';
        await smbEnsureDir(row, dir);
        await smbRun(row, smbScript([`put ${smbQuote(f)} ${smbQuote(probe)}`]), 60000);
        await smbRun(row, smbScript([`del ${smbQuote(probe)}`]), 60000);
        detail = `Wrote and removed a test file at ${targetLocation(row, db)}`;
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
    db.prepare('UPDATE backup_targets SET last_test_at = ?, last_test_ok = 1, last_test_error = NULL WHERE id = ?').run(Date.now(), row.id);
    return { ok: true, detail };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    db.prepare('UPDATE backup_targets SET last_test_at = ?, last_test_ok = 0, last_test_error = ? WHERE id = ?').run(Date.now(), msg, row.id);
    throw new Error(msg);
  }
}

export async function uploadLocalFile(db: DB, pool: SshPool, row: TargetRow, localFile: string, objectKey: string): Promise<void> {
  if (row.kind === 'local') {
    const { host, dir } = await localRoot(db, pool, row);
    const dest = `${dir}/${objectKey}`;
    const finalDir = path.posix.dirname(dest);
    const s = pool.get(host);
    const mk = await s.exec(`mkdir -p ${sq(finalDir)} && chmod 700 ${sq(finalDir)}`, 20000);
    if (mk.code !== 0) throw new Error(`Cannot create ${finalDir} on ${host.name}`);
    const tmp = `${dest}.part`;
    try { await s.putFile(localFile, tmp); }
    catch (e) { await s.exec(`rm -f -- ${sq(tmp)}`, 10000).catch(() => undefined); throw e; }
    const mv = await s.exec(`mv -- ${sq(tmp)} ${sq(dest)}`, 60000);
    if (mv.code !== 0) { await s.exec(`rm -f -- ${sq(tmp)}`, 10000).catch(() => undefined); throw new Error(`Could not save the archive to ${finalDir}`); }
    return;
  }
  if (row.kind === 'sftp') await sftpUploadLocal(db, row, localFile, objectKey);
  else if (row.kind === 'smb') await smbUploadLocal(row, localFile, objectKey);
  else await s3PutFile(s3TargetConfig(row), localFile, objectKey);
}

/** Moves/streams a freshly built archive on the source host into the target at objectKey. */
export async function uploadArchive(db: DB, pool: SshPool, row: TargetRow, sourceHost: HostRow, hostArchivePath: string, objectKey: string, keyId?: string | null): Promise<void> {
  if (row.kind === 'local' && !keyId) {
    const target = targetHost(row, db);
    if (!target || target.id !== sourceHost.id) throw new Error('A local folder target can only hold backups from its own host.');
    const { host, dir } = await localRoot(db, pool, row);
    const finalDir = `${dir}/${safeSlug(host.name)}`;
    const dest = `${finalDir}/${path.posix.basename(objectKey)}`;
    const s = pool.get(host);
    const mk = await s.exec(`mkdir -p ${sq(finalDir)} && chmod 700 ${sq(finalDir)}`, 20000);
    if (mk.code !== 0) throw new Error(`Cannot create ${finalDir} on ${host.name}`);
    // A copy inside the same SSH session; a temp name keeps a failed move from leaving a partial archive.
    const tmp = `${dest}.part`;
    const mv = await s.exec(`cp -- ${sq(hostArchivePath)} ${sq(tmp)} && mv -- ${sq(tmp)} ${sq(dest)}`, 600000);
    if (mv.code !== 0) { await s.exec(`rm -f -- ${sq(tmp)}`, 10000).catch(() => undefined); throw new Error(`Could not save the archive to ${finalDir}: ${(mv.stderr || 'failed').trim().slice(0, 160)}`); }
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bk-up-'));
  const plainTmp = path.join(tmpDir, 'archive.tar.gz');
  const uploadPath = path.join(tmpDir, keyId ? 'archive.tar.gz.cmenc' : 'archive.tar.gz');
  try {
    await fetchHostFileToLocal(pool, sourceHost, hostArchivePath, plainTmp);
    if (keyId) await encryptFile(plainTmp, uploadPath, keyMaterialById(db, keyId));
    await uploadLocalFile(db, pool, row, keyId ? uploadPath : plainTmp, objectKey);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

/** Writes the object from the target into a local temp file (mode 600) for download streaming. */
export async function downloadObjectToFile(db: DB, pool: SshPool, row: TargetRow, objectKey: string, destFile: string): Promise<void> {
  if (row.kind === 'local') {
    const { host, dir } = await localRoot(db, pool, row);
    const remote = `${dir}/${objectKey}`;
    const s = pool.get(host);
    const check = await s.exec(`test -f ${sq(remote)} && stat -c %s ${sq(remote)}`, 15000);
    if (check.code !== 0) throw new Error('Backup not found in the local target folder');
    const out = fs.createWriteStream(destFile, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const fin = (err?: Error) => { if (done) return; done = true; err ? reject(err) : resolve(); };
      out.on('error', fin); out.on('finish', () => fin());
      void s.streamBinary(`cat -- ${sq(remote)}`, chunk => { out.write(chunk); }, (code, err) => {
        if (err) fin(err); else if (code !== 0) fin(new Error('Could not read the backup archive on the host')); else out.end();
      }).catch(e => fin(e as Error));
    });
    return;
  }
  if (row.kind === 'sftp') {
    const { client, sftp, home } = await sftpConnect(db, row);
    try {
      const c = cfg<SftpConfig>(row);
      const full = await sfptFullPath(c, objectKey, home);
      await new Promise<void>((resolve, reject) => sftp.fastGet(full, destFile, err => err ? reject(err) : resolve()));
    } finally { client.end(); }
    return;
  }
  if (row.kind === 's3') { await s3GetFile(s3TargetConfig(row), objectKey, destFile); return; }
  const c = cfg<SmbConfig>(row);
  const remote = smbRemote(c.subfolder, objectKey);
  await smbRun(row, smbScript([`get ${smbQuote(remote)} ${smbQuote(destFile)}`]));
}

export async function removeObject(db: DB, pool: SshPool, row: TargetRow, objectKey: string): Promise<void> {
  if (row.kind === 'local') {
    const { host, dir } = await localRoot(db, pool, row);
    const remote = `${dir}/${objectKey}`;
    const r = await pool.get(host).exec(`rm -f -- ${sq(remote)}`, 20000);
    if (r.code !== 0) throw new Error(`Could not delete the archive: ${(r.stderr || 'failed').trim().slice(0, 160)}`);
    return;
  }
  if (row.kind === 'sftp') {
    const { client, sftp, home } = await sftpConnect(db, row);
    try {
      const c = cfg<SftpConfig>(row);
      const full = await sfptFullPath(c, objectKey, home);
      await sftpCall(sftp, 'unlink', full);
    } finally { client.end(); }
    return;
  }
  if (row.kind === 's3') { await s3Delete(s3TargetConfig(row), objectKey); return; }
  const c = cfg<SmbConfig>(row);
  const remote = smbRemote(c.subfolder, objectKey);
  await smbRun(row, smbScript([`del ${smbQuote(remote)}`]), 60000);
}

/** Remote archive staging directory on the SSH source host; removed after upload/cleanup. */
export function hostWorkRoot(home: string): string { return `${home.replace(/\/+$/, '')}/container-manager-backups/.work`; }
export const defaultDataDir = () => config.dataDir;
