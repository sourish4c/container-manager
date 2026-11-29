import crypto from 'node:crypto';
import type { DB } from './db.js';

/**
 * Login sessions live in the database, so logout and a password change can actually revoke a cookie.
 * The cookie is "<id>.<secret>"; only the SHA-256 of the secret is stored, so a database copy cannot be replayed.
 */

export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const COOKIE = 'cm_session';
const TOUCH_MS = 60 * 1000; // last_seen_at is written at most once a minute per session

export interface SessionRow {
  id: string;
  user: string;
  hash: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

export interface SessionInfo {
  id: string;
  user: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

const hashSecret = (secret: string) => crypto.createHash('sha256').update(secret).digest('hex');

export function parseSessionToken(token: string | undefined): { id: string; secret: string } | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const id = token.slice(0, dot);
  const secret = token.slice(dot + 1);
  if (!/^[0-9a-f-]{36}$/.test(id) || !/^[A-Za-z0-9_-]{32,}$/.test(secret)) return null;
  return { id, secret };
}

export function createSession(db: DB, user = 'admin', now = Date.now()): { token: string; expiresAt: number } {
  const id = crypto.randomUUID();
  const secret = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now + SESSION_TTL_MS;
  db.prepare('INSERT INTO sessions(id, user, hash, created_at, last_seen_at, expires_at) VALUES(?,?,?,?,?,?)')
    .run(id, user, hashSecret(secret), now, now, expiresAt);
  pruneSessions(db, now);
  return { token: `${id}.${secret}`, expiresAt };
}

export function readSession(db: DB, token: string | undefined, now = Date.now()): SessionInfo | null {
  const parsed = parseSessionToken(token);
  if (!parsed) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(parsed.id) as SessionRow | undefined;
  if (!row) return null;
  if (row.expires_at <= now) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.id);
    return null;
  }
  const expected = Buffer.from(row.hash, 'hex');
  const given = Buffer.from(hashSecret(parsed.secret), 'hex');
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  if (now - row.last_seen_at > TOUCH_MS) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now, row.id);
  return { id: row.id, user: row.user, createdAt: row.created_at, lastSeenAt: now, expiresAt: row.expires_at };
}

/** Deletes the session behind this cookie, but only if the secret checks out. */
export function deleteSession(db: DB, token: string | undefined): number {
  const s = readSession(db, token);
  if (!s) return 0;
  return db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id).changes;
}

export function deleteOtherSessions(db: DB, keepId: string): number {
  return db.prepare('DELETE FROM sessions WHERE id <> ?').run(keepId).changes;
}

export function pruneSessions(db: DB, now = Date.now()): number {
  return db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now).changes;
}

export function countSessions(db: DB): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number };
  return row.n;
}
