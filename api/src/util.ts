export const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;
export const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

const SECRET_KEY_RE = /(pass(word)?|secret|token|api[_-]?key|private|credential|auth|dsn)/i;

export function redactEnv(env: string[]): string[] {
  return env.map(e => {
    const i = e.indexOf('=');
    if (i < 0) return e;
    return SECRET_KEY_RE.test(e.slice(0, i)) ? `${e.slice(0, i)}=redacted` : e;
  });
}

export function redactLog(line: string): string {
  return line
    .replace(/(authorization["']?\s*[:=]\s*["']?)(?:(Bearer|Basic)\s+)?[^\s"',;]+/gi, (_m, p1: string, p2?: string) => `${p1}${p2 ? p2 + ' ' : ''}redacted`)
    .replace(/(pass(word)?|secret|token|api[_-]?key)(["']?\s*[:=]\s*["']?)([^\s"',;]+)/gi, '$1$3redacted')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1redacted')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, '$1redacted@');
}

export function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

export function viaOf(actor: string): 'API' | 'UI' {
  return actor.startsWith('token:') ? 'API' : 'UI';
}

export function parseBytes(s: string): number {
  const m = /^([\d.]+)\s*([KMGTP]?i?B)?$/i.exec(s.trim());
  if (!m) return 0;
  const n = parseFloat(m[1]!);
  const unit = (m[2] ?? 'B').toLowerCase();
  const pow: Record<string, number> = { b: 0, kb: 1, mb: 2, gb: 3, tb: 4, pb: 5 };
  const bin: Record<string, number> = { kib: 1, mib: 2, gib: 3, tib: 4, pib: 5 };
  if (unit in bin) return Math.round(n * 1024 ** bin[unit]!);
  return Math.round(n * 1000 ** (pow[unit] ?? 0));
}
