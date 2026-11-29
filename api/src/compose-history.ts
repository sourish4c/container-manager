import crypto from 'node:crypto';
import type { DB } from './db.js';

/** Versions kept per host, stack and file. Older ones are deleted when a new one is recorded. */
export const KEEP_VERSIONS = 100;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Records the text now on the host as the baseline, but only when this file has no history yet. */
export function recordBaseline(db: DB, hostId: string, stack: string, file: string, content: string): void {
  const has = db.prepare('SELECT 1 FROM compose_versions WHERE host_id = ? AND stack = ? AND file_path = ? LIMIT 1').get(hostId, stack, file);
  if (has) return;
  db.prepare('INSERT INTO compose_versions (host_id, stack, file_path, content, sha256, created_at, created_by, comment) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(hostId, stack, file, content, sha(content), Date.now(), 'system', 'Before first edit');
}

/** Records a saved version and prunes this file's history to KEEP_VERSIONS. */
export function recordVersion(db: DB, hostId: string, stack: string, file: string, content: string, actor: string, comment: string): void {
  db.prepare('INSERT INTO compose_versions (host_id, stack, file_path, content, sha256, created_at, created_by, comment) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(hostId, stack, file, content, sha(content), Date.now(), actor, comment);
  db.prepare(`DELETE FROM compose_versions WHERE host_id = ? AND stack = ? AND file_path = ? AND id NOT IN
    (SELECT id FROM compose_versions WHERE host_id = ? AND stack = ? AND file_path = ? ORDER BY id DESC LIMIT ?)`)
    .run(hostId, stack, file, hostId, stack, file, KEEP_VERSIONS);
}
