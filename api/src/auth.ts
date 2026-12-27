import crypto from 'node:crypto';
import { config } from './config.js';
import { getSetting, setSetting, type DB } from './db.js';
import { hashPassword, parseStoredPassword, verifyPasswordHash, type StoredPassword } from './password.js';

export { COOKIE, SESSION_TTL_MS, createSession, deleteOtherSessions, deleteSession, readSession } from './sessions.js';
export type { SessionInfo } from './sessions.js';

/** Where the password hash lives. The generated secret file is only the bootstrap for a fresh database. */
export const PASSWORD_SETTING = 'admin_password';

let bootstrapHash: Promise<Buffer> | null = null;
// Async scrypt keeps the event loop free while a password is hashed.
const scrypt = (pw: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => crypto.scrypt(pw, salt, 32, (e, k) => (e ? reject(e) : resolve(k))));
const bootstrapSalt = crypto.randomBytes(16);

export function storedPassword(db: DB): StoredPassword | null {
  return parseStoredPassword(getSetting<unknown>(db, PASSWORD_SETTING, null));
}

export function passwordInfo(db: DB): { source: 'generated' | 'settings'; changedAt: number | null } {
  const stored = storedPassword(db);
  return stored ? { source: 'settings', changedAt: stored.changedAt } : { source: 'generated', changedAt: null };
}

export async function verifyPassword(db: DB, pw: string): Promise<boolean> {
  const stored = storedPassword(db);
  if (stored) return verifyPasswordHash(pw, stored);
  // No password set from the UI yet: compare against the generated file, hashed in memory with a per-process salt.
  bootstrapHash ??= scrypt(config.adminPassword ?? '', bootstrapSalt);
  const given = await scrypt(pw, bootstrapSalt);
  return crypto.timingSafeEqual(await bootstrapHash, given);
}

export async function changePassword(db: DB, next: string): Promise<number> {
  const stored = await hashPassword(next);
  setSetting(db, PASSWORD_SETTING, stored);
  return stored.changedAt;
}

const attempts = new Map<string, { n: number; first: number }>();
const WINDOW_MS = 15 * 60000, MAX_FAILS = 5;
/** One wording for every rate-limited response, so the window and the text cannot drift apart. */
export const RATE_LIMIT_MSG = 'Too many attempts. Try again in 15 minutes.';
export function loginBlocked(ip: string, now = Date.now()): boolean {
  const a = attempts.get(ip);
  if (!a) return false;
  if (now - a.first > WINDOW_MS) { attempts.delete(ip); return false; }
  return a.n >= MAX_FAILS;
}
export function loginFailed(ip: string, now = Date.now()): void {
  const a = attempts.get(ip);
  if (!a || now - a.first > WINDOW_MS) attempts.set(ip, { n: 1, first: now });
  else a.n++;
}
export function loginOk(ip: string): void { attempts.delete(ip); }
/** Drop expired login-attempt windows; called periodically so rotating source IPs cannot grow the map forever. */
export function pruneLoginAttempts(now = Date.now()): number {
  let removed = 0;
  for (const [ip, a] of attempts) if (now - a.first > WINDOW_MS) { attempts.delete(ip); removed++; }
  return removed;
}
