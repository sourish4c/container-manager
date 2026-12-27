import crypto from 'node:crypto';
import type { DB } from './db.js';

export type TokenScope = 'read' | 'write';
export type TokenStatus = 'active' | 'expired' | 'revoked';

export interface TokenRow {
  id: string;
  name: string;
  prefix: string;
  hash: string;
  scope: TokenScope;
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
}

export interface SerializedToken {
  id: string;
  name: string;
  prefix: string;
  scope: TokenScope;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  status: TokenStatus;
}

const NAME_RE = /^[A-Za-z0-9 ._-]{1,60}$/;
const PREFIX_LEN = 8;
const MAX_ACTIVE_TOKENS = 25;

export function newToken(): { token: string; prefix: string; hash: string } {
  // cmt_ plus 43 characters of base64url from crypto.randomBytes(32)
  const secret = crypto.randomBytes(32).toString('base64url');
  const token = `cmt_${secret}`;
  const prefix = secret.slice(0, PREFIX_LEN);
  const hash = hashToken(token);
  return { token, prefix, hash };
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

export function tokenStatus(t: { expires_at: number | null; revoked_at: number | null }, now = Date.now()): TokenStatus {
  if (t.revoked_at !== null) return 'revoked';
  if (t.expires_at !== null && t.expires_at <= now) return 'expired';
  return 'active';
}

const SESSION_ONLY_RULES: Array<{ method?: string; pattern: RegExp }> = [
  { pattern: /^\/api\/tokens(\/|$)/ },
  { pattern: /^\/api\/restore(\/|$)/ },
  { method: 'GET', pattern: /^\/api\/backup(\/|$)/ },
  { pattern: /^\/api\/backups(\/|$)/ },
  { pattern: /^\/api\/containers\/[^/]+\/terminal(\/|$)/ },
  // A host shell is the same capability as an SSH login: session only, never a token.
  { pattern: /^\/api\/hosts\/[^/]+\/terminal(\/|$)/ },
  // Creating a stack or a container writes files on the host and starts containers: never a token.
  { pattern: /^\/api\/hosts\/[^/]+\/stacks(\/|$)/ },
  { pattern: /^\/api\/hosts\/[^/]+\/containers(\/|$)/ },
  // Installing a catalog template deploys a stack, so it is the same capability.
  { pattern: /^\/api\/hosts\/[^/]+\/catalog(\/|$)/ },
  // Adding, editing or deleting catalog templates changes what the install dialog offers: session only.
  { pattern: /^\/api\/catalog\/templates(\/|$)/ },
  // Building an image runs arbitrary code on the host through the Docker builder.
  { pattern: /^\/api\/hosts\/[^/]+\/images(\/|$)/ },
  { pattern: /^\/api\/compose\/fetch(\/|$)/ },
  { method: 'GET', pattern: /^\/api\/containers\/[^/]+\/volumes\/backups\/[^/]+(\/|$)/ },
  { method: 'DELETE', pattern: /^\/api\/containers\/[^/]+\/volumes\/backups\/[^/]+(\/|$)/ },
  { pattern: /^\/api\/auth(\/|$)/ },
  { pattern: /^\/api\/webhooks(\/|$)/ },
  { pattern: /^\/api\/automations(\/|$)/ },
  { method: 'PUT', pattern: /^\/api\/settings(\/|$)/ },
  { method: 'PUT', pattern: /^\/api\/tags(\/|$)/ },
  { method: 'POST', pattern: /^\/api\/settings\/slack-test(\/|$)/ },
  { method: 'POST', pattern: /^\/api\/updates\/digest(\/|$)/ },
  { method: 'POST', pattern: /^\/api\/hosts(\/|$)/ },
  { pattern: /^\/api\/hosts\/onboard(\/|$)/ },
  { method: 'POST', pattern: /^\/api\/kube\/[^/]+\/gc(\/|$)/ },
  { method: 'POST', pattern: /^\/api\/hosts\/[^/]+\/gc(\/|$)/ },
  { method: 'DELETE', pattern: /^\/api\/kube\/[^/]+\/pods\/[^/]+\/[^/]+(\/|$)/ },
  { method: 'PUT', pattern: /^\/api\/hosts(\/|$)/ },
  { method: 'DELETE', pattern: /^\/api\/hosts(\/|$)/ },
  { method: 'PUT', pattern: /^\/api\/registries(\/|$)/ },
  { method: 'DELETE', pattern: /^\/api\/registries(\/|$)/ },
  { method: 'POST', pattern: /^\/api\/registries(\/|$)/ },
  { method: 'GET', pattern: /^\/api\/stacks\/[^/]+\/[^/]+\/compose(\/|$)/ },
  { method: 'PUT', pattern: /^\/api\/stacks\/[^/]+\/[^/]+\/compose(\/|$)/ },
];

export function tokenAllowed(method: string, url: string, scope: TokenScope): { allowed: boolean; reason?: 'session-only' | 'read-only' } {
  const m = method.toUpperCase();
  const path = url.split('?')[0]!;

  const ruleMethod = m === 'HEAD' ? 'GET' : m; // Fastify answers HEAD with the GET handler, so it is held to the GET rules
  for (const rule of SESSION_ONLY_RULES) {
    if (rule.method && rule.method !== ruleMethod) continue;
    if (rule.pattern.test(path)) {
      return { allowed: false, reason: 'session-only' };
    }
  }

  if (scope === 'read') {
    if (m === 'GET' || m === 'HEAD') {
      return { allowed: true };
    }
    return { allowed: false, reason: 'read-only' };
  }

  return { allowed: true };
}

export function validateTokenInput(input: any, existingNonRevokedTokens: { name: string }[]): string | null {
  if (!input || typeof input !== 'object') return 'Invalid request body';
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || !NAME_RE.test(name)) {
    return 'Token name must be between 1 and 60 characters and contain only letters, numbers, spaces, dots, underscores, or hyphens';
  }

  const nameLower = name.toLowerCase();
  if (existingNonRevokedTokens.some(t => t.name.toLowerCase() === nameLower)) {
    return 'A token with this name already exists';
  }

  if (existingNonRevokedTokens.length >= MAX_ACTIVE_TOKENS) {
    return 'Maximum limit of 25 active tokens reached';
  }

  if (input.scope !== 'read' && input.scope !== 'write') {
    return "Scope must be 'read' or 'write'";
  }

  if (input.expiresInDays !== null && input.expiresInDays !== undefined) {
    const days = Number(input.expiresInDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return 'expiresInDays must be null (never) or an integer between 1 and 365';
    }
  }

  return null;
}

export function serializeToken(row: TokenRow): SerializedToken {
  return {
    id: row.id,
    name: row.name,
    prefix: `cmt_${row.prefix}...`,
    scope: row.scope,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    status: tokenStatus(row),
  };
}

export function listTokens(db: DB): SerializedToken[] {
  const rows = db.prepare('SELECT * FROM api_tokens ORDER BY (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?)) ASC, created_at DESC').all(Date.now()) as TokenRow[];
  return rows.map(serializeToken);
}

export function createToken(db: DB, input: { name: string; scope: TokenScope; expiresInDays?: number | null }): { token: string } & SerializedToken {
  const now = Date.now();
  const active = db.prepare('SELECT name FROM api_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)').all(now) as { name: string }[];
  const err = validateTokenInput(input, active);
  if (err) throw new Error(err);

  const { token, prefix, hash } = newToken();
  const id = crypto.randomUUID();
  const days = input.expiresInDays ? Number(input.expiresInDays) : null;
  const expiresAt = days ? now + days * 24 * 3600 * 1000 : null;

  db.prepare(`
    INSERT INTO api_tokens (id, name, prefix, hash, scope, created_at, last_used_at, expires_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)
  `).run(id, input.name.trim(), prefix, hash, input.scope, now, expiresAt);

  const row: TokenRow = {
    id,
    name: input.name.trim(),
    prefix,
    hash,
    scope: input.scope,
    created_at: now,
    last_used_at: null,
    expires_at: expiresAt,
    revoked_at: null,
  };

  return {
    token,
    ...serializeToken(row),
  };
}

export function revokeToken(db: DB, id: string): boolean {
  const row = db.prepare('SELECT id, revoked_at FROM api_tokens WHERE id = ?').get(id) as { id: string; revoked_at: number | null } | undefined;
  if (!row) return false;
  if (row.revoked_at === null) {
    db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ?').run(Date.now(), id);
  }
  return true;
}

export function findActiveByToken(db: DB, plainToken: string): TokenRow | null {
  const h = hashToken(plainToken);
  const row = db.prepare('SELECT * FROM api_tokens WHERE hash = ?').get(h) as TokenRow | undefined;
  if (!row) return null;
  const expectedHash = Buffer.from(row.hash, 'hex');
  const actualHash = Buffer.from(h, 'hex');
  if (expectedHash.length !== actualHash.length || !crypto.timingSafeEqual(expectedHash, actualHash)) {
    return null;
  }
  if (tokenStatus(row) !== 'active') return null;
  return row;
}

// Throttle last_used_at updates to once per 60 seconds per token
const lastTouched = new Map<string, number>();

export function touchLastUsed(db: DB, tokenId: string, now = Date.now()): boolean {
  for (const [id, ts] of lastTouched) if (id !== tokenId && now - ts > 60_000) lastTouched.delete(id);
  const last = lastTouched.get(tokenId) ?? 0;
  if (now - last < 60_000) return false;
  lastTouched.set(tokenId, now);
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, tokenId);
  return true;
}
