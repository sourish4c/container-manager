import { readFileSync } from 'node:fs';

/** Build info: version from package.json, commit and date passed in at build time. */
export interface BuildInfo { version: string; commit: string; date: string }

export function buildInfo(): BuildInfo {
  let version = '0.0.0';
  try { version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || version; } catch { /* keep default */ }
  return { version, commit: process.env.CM_COMMIT || 'dev', date: process.env.CM_BUILD_DATE || '' };
}

export function parseSemver(s: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(s.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `latest` is a higher version than `current`. Unparseable input never reports an update. */
export function isNewer(latest: string, current: string): boolean {
  const a = parseSemver(latest), b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** Accepts a GitHub "latest release" object, or a list of tags/releases (GitHub or Gitea); returns the highest version found. */
export function latestFrom(json: unknown): { tag: string; url?: string } | null {
  const items: any[] = Array.isArray(json) ? json : json && typeof json === 'object' ? [json] : [];
  let best: { tag: string; url?: string } | null = null;
  for (const it of items) {
    const tag = String(it?.tag_name ?? it?.name ?? '');
    if (!parseSemver(tag)) continue;
    if (!best || isNewer(tag, best.tag)) best = { tag, url: typeof it?.html_url === 'string' ? it.html_url : undefined };
  }
  return best;
}

/** Works out web links from the update feed URL (GitHub API or Gitea API). Unknown shapes give no links. */
export function repoLinks(feed: string): { tagUrl: (tag: string) => string; changelog: string } | null {
  try {
    const u = new URL(feed);
    let m = /^\/repos\/([^/]+)\/([^/]+)\//.exec(u.pathname);
    if (u.hostname === 'api.github.com' && m) {
      const base = `https://github.com/${m[1]}/${m[2]}`;
      return { tagUrl: t => `${base}/releases/tag/${encodeURIComponent(t)}`, changelog: `${base}/blob/main/CHANGELOG.md` };
    }
    m = /^\/api\/v1\/repos\/([^/]+)\/([^/]+)\//.exec(u.pathname);
    if (m) {
      const base = `${u.origin}/${m[1]}/${m[2]}`;
      return { tagUrl: t => `${base}/src/tag/${encodeURIComponent(t)}`, changelog: `${base}/src/branch/main/CHANGELOG.md` };
    }
  } catch { /* not a URL */ }
  return null;
}

/** The project's own web presence, when the update feed is a GitHub or Gitea repository. */
export interface ProjectLinks {
  repo: string; site: string | null; docs: string; api: string | null; image: string | null;
  releases: string; changelog: string; issues: string | null; discussions: string | null;
  license: string | null; security: string | null;
}

/**
 * Derives the project links from the update feed, so the About card needs no configuration for them.
 * `homepage` is CM_PROJECT_URL: nothing in the feed knows where the project site lives. A GitHub feed gives the
 * full set; a Gitea feed gives what Gitea has (no discussions, no ghcr image).
 */
export function projectLinks(feed: string, homepage = ''): ProjectLinks | null {
  const site = homepage && /^https:\/\/[^\s]+$/.test(homepage) ? homepage : null;
  try {
    const u = new URL(feed);
    let m = /^\/repos\/([^/]+)\/([^/]+)\//.exec(u.pathname);
    if (u.hostname === 'api.github.com' && m) {
      const owner = m[1], name = m[2];
      const base = `https://github.com/${owner}/${name}`;
      return {
        repo: base, site, docs: `${base}/tree/main/docs`, api: site ? `${site.replace(/\/+$/, '')}/api.html` : null,
        image: `ghcr.io/${owner}/${name}`, releases: `${base}/releases`, changelog: `${base}/blob/main/CHANGELOG.md`,
        issues: `${base}/issues`, discussions: `${base}/discussions`, license: `${base}/blob/main/LICENSE`,
        security: `${base}/blob/main/SECURITY.md`,
      };
    }
    m = /^\/api\/v1\/repos\/([^/]+)\/([^/]+)\//.exec(u.pathname);
    if (m) {
      const base = `${u.origin}/${m[1]}/${m[2]}`;
      return {
        repo: base, site, docs: `${base}/src/branch/main/docs`, api: site ? `${site.replace(/\/+$/, '')}/api.html` : null,
        image: null, releases: `${base}/tags`, changelog: `${base}/src/branch/main/CHANGELOG.md`,
        issues: `${base}/issues`, discussions: null, license: `${base}/src/branch/main/LICENSE`, security: `${base}/src/branch/main/SECURITY.md`,
      };
    }
  } catch { /* not a URL */ }
  return null;
}

export class UpdateCheck {
  private latest: { tag: string; url?: string } | null = null;
  private checkedAt = 0;
  private links: ReturnType<typeof repoLinks>;
  constructor(private url: string, private current: string, private fetchFn: typeof fetch = fetch) { this.links = repoLinks(url); }
  get enabled() { return !!this.url; }
  /** `force` is the manual button: still limited to one network call per 30 s. */
  async refresh(force = false): Promise<void> {
    if (!this.url) return;
    if (force && Date.now() - this.checkedAt < 30_000) return;
    this.checkedAt = Date.now();
    try {
      const r = await this.fetchFn(this.url, { headers: { accept: 'application/json', 'user-agent': 'container-manager' }, signal: AbortSignal.timeout(8000) });
      if (r.ok) this.latest = latestFrom(await r.json());
    } catch { /* offline or blocked: keep the last answer */ }
  }
  status() {
    const available = !!this.latest && isNewer(this.latest.tag, this.current);
    const base = { enabled: this.enabled, checkedAt: this.checkedAt || null, changelogUrl: this.links?.changelog ?? null, latest: this.latest?.tag ?? null };
    return available
      ? { ...base, updateAvailable: true, releaseUrl: this.latest!.url ?? this.links?.tagUrl(this.latest!.tag) ?? null }
      : { ...base, updateAvailable: false, releaseUrl: null };
  }
}
