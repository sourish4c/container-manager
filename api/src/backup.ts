import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from './db.js';
import { decrypt } from './crypto.js';

/** Backups are SQLite files made with the online backup API (consistent while the app runs). Secrets inside stay encrypted with CM_ENCRYPTION_KEY. */
export const KEEP_DAILY = 7;
export const MAX_RESTORE_BYTES = 64 * 1024 * 1024;
const PENDING = 'restore.pending.sqlite';
const REQUIRED_TABLES = ['hosts', 'containers', 'incidents', 'events', 'settings'];
const MAGIC = Buffer.from('SQLite format 3\0');

export class BackupError extends Error {}

export const backupDir = (dataDir: string) => path.join(dataDir, 'backups');

export async function writeBackup(db: DB, file: string): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await db.backup(file);
}

export interface BackupFile { name: string; size: number; mtime: number }

export function listBackups(dataDir: string): BackupFile[] {
  const dir = backupDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => /^[\w.-]+\.sqlite$/.test(n)).map(name => {
    const st = fs.statSync(path.join(dir, name));
    return { name, size: st.size, mtime: st.mtimeMs };
  }).sort((a, b) => b.mtime - a.mtime);
}

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Writes today's backup if missing and prunes old daily files. Returns the file name when one was written. */
export async function dailyBackup(db: DB, dataDir: string, now = new Date()): Promise<string | null> {
  const name = `cm-${ymd(now)}.sqlite`;
  const file = path.join(backupDir(dataDir), name);
  let wrote: string | null = null;
  if (!fs.existsSync(file)) {
    const tmp = `${file}.tmp`;
    await writeBackup(db, tmp);
    fs.renameSync(tmp, file);
    wrote = name;
  }
  const daily = listBackups(dataDir).filter(b => /^cm-\d{4}-\d{2}-\d{2}\.sqlite$/.test(b.name)).sort((a, b) => b.name.localeCompare(a.name));
  for (const old of daily.slice(KEEP_DAILY)) fs.rmSync(path.join(backupDir(dataDir), old.name), { force: true });
  return wrote;
}

/** Throws BackupError when the file is not a usable Container Manager database for this installation. */
export function validateBackup(file: string): void {
  const head = Buffer.alloc(16);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
  if (!head.equals(MAGIC)) throw new BackupError('Not a SQLite database file.');
  let db: DB | undefined;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const check = db.pragma('quick_check', { simple: true });
    if (check !== 'ok') throw new BackupError('Database failed its integrity check.');
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name));
    const missing = REQUIRED_TABLES.filter(t => !tables.has(t));
    if (missing.length) throw new BackupError(`Not a Container Manager backup (missing tables: ${missing.join(', ')}).`);
    // Secrets are useless if this installation's encryption key differs from the one that wrote the backup.
    const probes = [
      ...(db.prepare('SELECT secret_enc FROM hosts WHERE secret_enc IS NOT NULL LIMIT 3').all() as { secret_enc: string }[]),
      ...(tables.has('registry_creds') ? db.prepare('SELECT secret_enc FROM registry_creds LIMIT 3').all() as { secret_enc: string }[] : []),
    ];
    for (const p of probes) {
      try { decrypt(p.secret_enc); } catch { throw new BackupError('This backup was made with a different encryption key. Restore it only on an installation that uses the original secrets/encryption_key.'); }
    }
  } catch (e) {
    if (e instanceof BackupError) throw e;
    throw new BackupError('Could not read the file as a SQLite database.');
  } finally {
    db?.close();
    for (const ext of ['-wal', '-shm']) fs.rmSync(`${file}${ext}`, { force: true }); // opening a WAL database leaves sidecar files behind
  }
}

/** Validates an uploaded database and stages it. It replaces the live database on the next start. */
export async function stageRestore(db: DB, dataDir: string, upload: Buffer): Promise<{ safetyCopy: string }> {
  if (!upload.length) throw new BackupError('Empty upload.');
  if (upload.length > MAX_RESTORE_BYTES) throw new BackupError('Backup file is too large.');
  fs.mkdirSync(dataDir, { recursive: true });
  const pending = path.join(dataDir, PENDING);
  const probe = `${pending}.probe`;
  fs.writeFileSync(probe, upload, { mode: 0o600 });
  try { validateBackup(probe); } catch (e) { fs.rmSync(probe, { force: true }); throw e; }
  const safetyCopy = `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`;
  try { await writeBackup(db, path.join(backupDir(dataDir), safetyCopy)); } catch (e) { fs.rmSync(probe, { force: true }); throw e; }
  fs.renameSync(probe, pending);
  const old = listBackups(dataDir).filter(b => b.name.startsWith('pre-restore-')).sort((a, b) => b.name.localeCompare(a.name));
  for (const o of old.slice(3)) fs.rmSync(path.join(backupDir(dataDir), o.name), { force: true });
  return { safetyCopy };
}

/** Call before opening the database: swaps in a staged restore. */
export function applyPendingRestore(dataDir: string, dbName = 'cm.sqlite'): boolean {
  const pending = path.join(dataDir, PENDING);
  if (!fs.existsSync(pending)) return false;
  const target = path.join(dataDir, dbName);
  for (const ext of ['-wal', '-shm', '']) fs.rmSync(`${target}${ext}`, { force: true });
  for (const ext of ['-wal', '-shm']) fs.rmSync(`${pending}${ext}`, { force: true });
  fs.renameSync(pending, target);
  return true;
}
