/**
 * Audit categories, in the order the Audit page shows their chips. The server keeps the same list in
 * `api/src/audit.ts`; `api/test/consistency.test.ts` fails when the two drift apart.
 */
export const AUDIT_CATEGORIES = [
  'terminal',
  'backup',
  'update',
  'edit',
  'cleanup',
  'power',
  'mute',
  'token',
  'auth',
  'webhook',
  'automation',
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];
