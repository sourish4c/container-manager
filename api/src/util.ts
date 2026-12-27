export const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;
export const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** Accepts the repository URL forms the build dialog supports and rejects credentials. */
export function repoUrlProblem(raw: string): string | null {
  const url = raw.trim();
  if (!/^(https?:\/\/|ssh:\/\/|git@)/.test(url)) return 'The repository URL must start with https://, http://, ssh:// or git@';
  if (/^(https?|ssh):\/\//.test(url)) {
    let u: URL;
    try { u = new URL(url); } catch { return 'The repository URL is not valid'; }
    if (u.password || ((u.protocol === 'http:' || u.protocol === 'https:') && u.username)) return 'The repository URL must not contain credentials';
  }
  return null;
}

/** Removes trailing `/` characters without a backtracking regular expression. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

/** Masks a password embedded in a URL before it can reach a job log or recipe. Linear scan; no backtracking regex. */
export function maskRepoUrl(raw: string): string {
  let schemeAt = -1;
  for (let i = raw.indexOf('://'); i > 0; i = raw.indexOf('://', i + 1)) {
    let s = i;
    while (s > 0) {
      const code = raw.charCodeAt(s - 1);
      const ok = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 43 || code === 45 || code === 46;
      if (!ok) break;
      s--;
    }
    if (s < i) {
      const first = raw.charCodeAt(s);
      if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) { schemeAt = s; break; }
    }
  }
  if (schemeAt < 0) return raw;
  const authStart = raw.indexOf('://', schemeAt) + 3;
  let authEnd = authStart;
  while (authEnd < raw.length) {
    const c = raw[authEnd]!;
    if (c === '/' || c === '?' || c === '#' || /\s/.test(c)) break;
    authEnd++;
  }
  const auth = raw.slice(authStart, authEnd);
  const at = auth.indexOf('@');
  if (at <= 0) return raw;
  const colon = auth.indexOf(':');
  if (colon <= 0 || colon >= at) return raw;
  const password = auth.slice(colon + 1, at);
  if (!password) return raw;
  return `${raw.slice(0, authStart)}${auth.slice(0, colon)}:***${raw.slice(authStart + at)}`;
}

/** Collapse // and /./ and reject traversal segments or control characters in host paths. */
export function normalizeHostPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 400 || /[\r\n\0\t]/.test(raw) || !raw.startsWith('/')) return null;
  const out: string[] = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    out.push(part);
  }
  return `/${out.join('/')}`;
}

const SECRET_KEY_RE = /(pass(word)?|secret|token|api[_-]?key|private|credential|auth|dsn|signing|encryption|access[_-]?key|(^|_)key($|_))/i;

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
    .replace(/(pass(?:word)?|secret|token|api[_-]?key|key|private|credential|auth|dsn)(["']?\s*[:=]\s*["']?)([^\s"',;]+)/gi, '$1$2redacted')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1redacted')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, '$1redacted@');
}

export function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

export function viaOf(actor: string): 'API' | 'UI' | 'Automation' {
  if (actor.startsWith('automation:')) return 'Automation';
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
