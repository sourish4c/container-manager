/* Read-only registry lookups: ask the registry which manifest digest a tag points at (HEAD request, no layers pulled). */
import { resolvedHostProblem, defaultLookup, urlHostProblem, type HostLookup } from './network-guard.js';
export interface ImageRef { registry: string; repo: string; tag: string | null; digest: string | null }

export function parseRef(input: string): ImageRef {
  let ref = input.trim(), digest: string | null = null;
  const at = ref.indexOf('@');
  if (at >= 0) { digest = ref.slice(at + 1); ref = ref.slice(0, at); }
  const slash = ref.lastIndexOf('/'), colon = ref.lastIndexOf(':');
  const tag = colon > slash ? ref.slice(colon + 1) : null;
  const name = tag ? ref.slice(0, colon) : ref;
  const parts = name.split('/');
  const first = parts[0] ?? '';
  let registry = 'docker.io', repo = name;
  if (parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')) { registry = first.toLowerCase(); repo = parts.slice(1).join('/'); }
  if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') registry = 'docker.io';
  if (registry === 'docker.io' && !repo.includes('/')) repo = `library/${repo}`;
  return { registry, repo, tag: tag ?? (digest ? null : 'latest'), digest };
}

export const refKey = (r: ImageRef): string => `${r.registry}/${r.repo}:${r.tag ?? ''}`;

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export class RegistryError extends Error {}
export interface RegistryCreds { username: string; password: string }

export function normalizeRegistry(input: string): string {
  let r = input.trim().toLowerCase().slice(0, 300);
  if (r.startsWith('http://')) r = r.slice(7); else if (r.startsWith('https://')) r = r.slice(8);
  const cut = r.indexOf('/');
  if (cut >= 0) r = r.slice(0, cut);
  if (r === 'index.docker.io' || r === 'registry-1.docker.io' || r === 'hub.docker.com') r = 'docker.io';
  return r;
}
/** A scope is a path prefix inside a registry (`acme`, `acme/team`); empty means the whole registry. */
export function normalizeScope(input: unknown): string {
  let s = String(input ?? '').trim().toLowerCase().slice(0, 200);
  while (s.startsWith('/')) s = s.slice(1);
  while (s.endsWith('/')) s = s.slice(0, -1);
  if (s && (!/^[a-z0-9._-]+(\/[a-z0-9._-]+)*$/.test(s) || s.split('/').some(x => /^\.+$/.test(x)))) throw new RegistryError('Invalid scope (a path such as acme or acme/team).');
  return s;
}
/** The login for an image repo: the longest scope that is the repo or one of its parents, else the registry-wide one. */
export function pickScope<T extends { scope: string }>(rows: T[], repo: string): T | undefined {
  let best: T | undefined;
  for (const r of rows) {
    if (r.scope && repo !== r.scope && !repo.startsWith(`${r.scope}/`)) continue;
    if (!best || r.scope.length > best.scope.length) best = r;
  }
  return best;
}
const registryHost = (r: string) => (r === 'docker.io' ? 'registry-1.docker.io' : r);
const basic = (c: RegistryCreds) => `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`;

/** Verify credentials against the registry's token endpoint (or Basic auth) without touching any image. */
export async function testCreds(registry: string, creds: RegistryCreds, timeoutMs = 12000, lookup?: HostLookup): Promise<void> {
  const host = registryHost(registry);
  if (await resolvedHostProblem(host, { allowLoopback: false }, lookup ?? defaultLookup)) throw new RegistryError('registry host is not allowed');
  const url = `https://${host}/v2/`;
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (r.ok) return;
  if (r.status !== 401) throw new RegistryError(`registry returned ${r.status}`);
  const wa = r.headers.get('www-authenticate') ?? '';
  const ch = parseChallenge(wa);
  if (!ch) {
    const b = await fetch(url, { headers: { authorization: basic(creds) }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!b.ok) throw new RegistryError(b.status === 401 || b.status === 403 ? 'credentials rejected' : `registry returned ${b.status}`);
    return;
  }
  const tu = await safeTokenRealm(ch.realm, lookup);
  if (ch.service) tu.searchParams.set('service', ch.service);
  const tr = await fetch(tu, { headers: { authorization: basic(creds) }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!tr.ok) throw new RegistryError(tr.status === 401 || tr.status === 403 ? 'credentials rejected' : `token request failed (${tr.status})`);
}

function parseChallenge(h: string): { realm: string; service?: string; scope?: string } | null {
  if (!/^Bearer /i.test(h)) return null;
  const f: Record<string, string> = {};
  for (const m of h.matchAll(/(\w+)="([^"]*)"/g)) f[m[1]!] = m[2]!;
  return f.realm ? { realm: f.realm, service: f.service, scope: f.scope } : null;
}

async function safeTokenRealm(raw: string, lookup?: HostLookup): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new RegistryError('registry returned an invalid token endpoint'); }
  if (u.protocol !== 'https:') throw new RegistryError('registry token endpoint must use https');
  if (u.username || u.password) throw new RegistryError('registry token endpoint must not contain credentials');
  if (urlHostProblem(u.hostname, { allowLoopback: false })) throw new RegistryError('registry token endpoint host is not allowed');
  if (await resolvedHostProblem(u.hostname, { allowLoopback: false }, lookup ?? defaultLookup)) throw new RegistryError('registry token endpoint host is not allowed');
  return u;
}

/** Digest the registry currently serves for ref's tag. Anonymous unless creds are given. */
export async function headDigest(ref: ImageRef, creds?: RegistryCreds, timeoutMs = 12000, lookup?: HostLookup): Promise<string> {
  if (!ref.tag) throw new RegistryError('no tag');
  if (ref.registry === 'localhost' || ref.registry.startsWith('localhost:')) throw new RegistryError('local registry');
  const host = ref.registry === 'docker.io' ? 'registry-1.docker.io' : ref.registry;
  if (await resolvedHostProblem(host, { allowLoopback: false }, lookup ?? defaultLookup)) throw new RegistryError('registry host is not allowed');
  const url = `https://${host}/v2/${ref.repo}/manifests/${ref.tag}`;
  const call = (auth?: string) => fetch(url, { method: 'HEAD', headers: { accept: ACCEPT, ...(auth ? { authorization: auth } : {}) }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  const denied = creds ? 'credentials rejected or no access to this image' : 'private image (needs credentials)';
  let r = await call();
  if (r.status === 401) {
    const wa = r.headers.get('www-authenticate') ?? '';
    const ch = parseChallenge(wa);
    if (ch) {
      const tu = await safeTokenRealm(ch.realm, lookup);
      if (ch.service) tu.searchParams.set('service', ch.service);
      tu.searchParams.set('scope', ch.scope ?? `repository:${ref.repo}:pull`);
      const tr = await fetch(tu, { headers: creds ? { authorization: basic(creds) } : {}, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      if (!tr.ok) throw new RegistryError(tr.status === 401 || tr.status === 403 ? denied : `token request failed (${tr.status})`);
      const tj = (await tr.json()) as { token?: string; access_token?: string };
      const token = tj.token ?? tj.access_token;
      if (!token) throw new RegistryError('no token from registry');
      r = await call(`Bearer ${token}`);
    } else if (creds && /^Basic /i.test(wa)) {
      r = await call(basic(creds));
    } else throw new RegistryError(creds ? 'authentication method not supported' : 'authentication required');
  }
  if (r.status === 401 || r.status === 403) throw new RegistryError(denied);
  if (r.status === 404) throw new RegistryError('tag not found in registry');
  if (r.status === 429) throw new RegistryError('registry rate limit reached, try later');
  if (!r.ok) throw new RegistryError(`registry returned ${r.status}`);
  const d = r.headers.get('docker-content-digest');
  if (!d) throw new RegistryError('registry sent no digest');
  return d;
}
