import crypto from 'node:crypto';

/** Password policy and hashing. Kept free of database and HTTP concerns so it can be tested directly. */

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;

export interface StoredPassword {
  salt: string; // base64url, 16 random bytes
  hash: string; // base64url, 32 bytes of scrypt output
  changedAt: number;
}

const scrypt = (password: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => crypto.scrypt(password, salt, 32, (e, key) => (e ? reject(e) : resolve(key))));

/** Everything wrong with the candidate password, in the order the form shows it. Empty means acceptable. */
export function passwordProblems(next: string, current?: string): string[] {
  const out: string[] = [];
  if (!next) return ['Enter a new password.'];
  if (next.length < MIN_PASSWORD_LENGTH) out.push(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
  if (next.length > MAX_PASSWORD_LENGTH) out.push(`Use at most ${MAX_PASSWORD_LENGTH} characters.`);
  if (next.includes('\0')) out.push('The password cannot contain a NUL character.');
  if (current !== undefined && next === current) out.push('The new password must differ from the current one.');
  return out;
}

export async function hashPassword(password: string, now = Date.now()): Promise<StoredPassword> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt);
  return { salt: salt.toString('base64url'), hash: hash.toString('base64url'), changedAt: now };
}

/** Accepts whatever came out of the settings table; anything malformed is treated as "no stored password". */
export function parseStoredPassword(value: unknown): StoredPassword | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<StoredPassword>;
  if (typeof v.salt !== 'string' || typeof v.hash !== 'string' || typeof v.changedAt !== 'number' || !Number.isFinite(v.changedAt)) return null;
  const salt = Buffer.from(v.salt, 'base64url');
  const hash = Buffer.from(v.hash, 'base64url');
  if (salt.length !== 16 || hash.length !== 32) return null;
  return { salt: v.salt, hash: v.hash, changedAt: v.changedAt };
}

export async function verifyPasswordHash(password: string, stored: StoredPassword): Promise<boolean> {
  const expected = Buffer.from(stored.hash, 'base64url');
  const given = await scrypt(password, Buffer.from(stored.salt, 'base64url'));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
