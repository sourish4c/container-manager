/** Optional at-rest backup encryption keys. Key material is generated here and wrapped with the app key. */
import crypto from 'node:crypto';
import type { DB } from './db.js';
import { encrypt, decrypt } from './crypto.js';

export interface BackupKeyRow { id: string; name: string; key_enc: string; fingerprint: string; created_at: number }
export const KEY_NAME_RE = /^[A-Za-z0-9 ._-]{1,60}$/;

export function listKeyRows(db: DB): BackupKeyRow[] {
  return db.prepare('SELECT * FROM backup_keys ORDER BY name').all() as BackupKeyRow[];
}
export function getKeyRow(db: DB, id: string): BackupKeyRow | undefined {
  return db.prepare('SELECT * FROM backup_keys WHERE id = ?').get(id) as BackupKeyRow | undefined;
}
export function keyMaterial(row: BackupKeyRow): Buffer {
  const raw = decrypt(row.key_enc);
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('The backup key is damaged; create a new key.');
  return key;
}
export function keyMaterialById(db: DB, id: string): Buffer {
  const row = getKeyRow(db, id);
  if (!row) throw new Error('Backup key not found');
  return keyMaterial(row);
}
export function serializeKey(db: DB, row: BackupKeyRow) {
  const plans = (db.prepare('SELECT COUNT(*) n FROM backup_plans WHERE key_id = ?').get(row.id) as { n: number }).n;
  const snapshots = (db.prepare('SELECT COUNT(*) n FROM backup_snapshots WHERE key_id = ?').get(row.id) as { n: number }).n;
  return { id: row.id, name: row.name, fingerprint: row.fingerprint, createdAt: row.created_at, plans, snapshots };
}
export function createKey(db: DB, name: string): BackupKeyRow {
  const clean = name.trim();
  if (!KEY_NAME_RE.test(clean)) throw new Error('Name: letters, digits, spaces, dot, dash, underscore (max 60).');
  if (db.prepare('SELECT 1 FROM backup_keys WHERE name = ?').get(clean)) throw new Error('A backup key with that name already exists.');
  const key = crypto.randomBytes(32);
  const fingerprint = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO backup_keys(id, name, key_enc, fingerprint, created_at) VALUES(?,?,?,?,?)')
    .run(id, clean, encrypt(key.toString('base64')), fingerprint, Date.now());
  return getKeyRow(db, id)!;
}
export function keyInUse(db: DB, id: string): { plans: number; snapshots: number } {
  const plans = (db.prepare('SELECT COUNT(*) n FROM backup_plans WHERE key_id = ?').get(id) as { n: number }).n;
  const snapshots = (db.prepare('SELECT COUNT(*) n FROM backup_snapshots WHERE key_id = ?').get(id) as { n: number }).n;
  return { plans, snapshots };
}
export function deleteKey(db: DB, id: string): void {
  const use = keyInUse(db, id);
  if (use.plans || use.snapshots) throw new Error(`Key is still used by ${use.plans} plan(s) and ${use.snapshots} snapshot(s).`);
  db.prepare('DELETE FROM backup_keys WHERE id = ?').run(id);
}
