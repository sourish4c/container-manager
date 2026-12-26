import { bus } from './bus.js';
import { digestTick } from './digest.js';
import type { DB } from './db.js';
import { getHost } from './poller.js';
import { decrypt } from './crypto.js';
import { headDigest, parseRef, pickScope, refKey, RegistryError, type RegistryCreds } from './registry.js';
import type { SshPool } from './ssh.js';

export type UpdateState = 'up-to-date' | 'update-available' | 'recreate-needed' | 'pinned' | 'local' | 'unknown';

/**
 * One image as the host reports it. `digests` holds every repo digest `docker image ls --digests` prints for the
 * ref: Docker lists a tag more than once when a re-pull moved the manifest but the platform image stayed the same,
 * so a single digest is not enough to tell whether the tag still points at what is pulled.
 */
export interface LocalImage { digests: string[]; id: string }

export function decide(a: { ref: string; localDigests: string[]; localId: string | null; containerImageId: string | null; remoteDigest: string | null; remoteError: string | null; missing?: string }): { state: UpdateState; error: string | null } {
  const r = parseRef(a.ref);
  // `repo@sha256:...` is fixed by the user. `repo:tag@sha256:...` is what an update leaves behind (the new digest pinned in
  // a pod template), so it still follows its tag: the pinned digest is compared with what the registry serves now.
  if (r.digest && !r.tag) return { state: 'pinned', error: null };
  if (/^[a-f0-9]{12,64}$/.test(a.ref) || a.ref.startsWith('sha256:')) return { state: 'pinned', error: null };
  if (r.registry === 'localhost' || r.registry.startsWith('localhost:')) return { state: 'local', error: null };
  if (!a.localId) return { state: 'unknown', error: a.missing ?? 'image not found on host' };
  if (!a.localDigests.length) return { state: 'local', error: null }; // built locally, never pulled from a registry
  if (a.remoteError || !a.remoteDigest) return { state: 'unknown', error: a.remoteError ?? 'no registry answer' };
  if (r.digest) return { state: r.digest === a.remoteDigest ? 'up-to-date' : 'update-available', error: null };
  // The tag may be listed with several digests (a re-pull that kept the same platform image); any of them is this image.
  if (!a.localDigests.includes(a.remoteDigest)) return { state: 'update-available', error: null };
  if (a.containerImageId && a.localId !== a.containerImageId) return { state: 'recreate-needed', error: null };
  return { state: 'up-to-date', error: null };
}

/**
 * Parses `docker image ls --digests --no-trunc --format '{{json .}}'`, one JSON object per line. A ref appears once per
 * repo digest, so the digests are collected into a list instead of letting the last line win.
 */
export function parseLocalImages(stdout: string): Map<string, LocalImage> {
  const out = new Map<string, LocalImage>();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as { Repository: string; Tag: string; Digest: string; ID: string };
      if (!j.Repository || !j.Tag || j.Repository === '<none>' || j.Tag === '<none>' || !j.ID) continue;
      const key = refKey(parseRef(`${j.Repository}:${j.Tag}`));
      const digest = j.Digest && j.Digest !== '<none>' ? j.Digest : null;
      const prev = out.get(key);
      if (!prev) out.set(key, { id: j.ID, digests: digest ? [digest] : [] });
      else if (digest && prev.id === j.ID && !prev.digests.includes(digest)) prev.digests.push(digest);
    } catch { /* skip a line that is not one of ours */ }
  }
  return out;
}

/** `registry/repo` (no tag): how a workload's image and a cluster's stored digest are matched up. */
const repoOf = (ref: string): string => { const r = parseRef(ref); return `${r.registry}/${r.repo}`; };

export interface RefState { state: UpdateState; checkedAt: number; error: string | null }

/**
 * One state for a workload, from the states of the images in its pod template.
 *
 * A workload is only as up to date as its worst image: an update for any of them means a rollout would pick something
 * new up, and an unknown one means the answer is incomplete. Returns null when none of its images has been checked.
 */
export function workloadUpdateState(images: string[], byRef: Map<string, RefState>): RefState | null {
  const rank: Record<UpdateState, number> = { 'recreate-needed': 5, 'update-available': 4, unknown: 3, pinned: 2, local: 1, 'up-to-date': 0 };
  let best: RefState | null = null;
  for (const img of images) {
    const r = byRef.get(img);
    if (!r) continue;
    if (!best || rank[r.state] > rank[best.state]) best = r;
  }
  return best;
}

interface RunState { fetched: Map<string, { digest: string | null; error: string | null }>; limited: Set<string> }
const OK_TTL = 30 * 60000, ERR_TTL = 10 * 60000;

export class Updates {
  private running = false;
  private stopped = false;
  private timers: NodeJS.Timeout[] = [];
  private tasks = new Set<Promise<unknown>>();
  constructor(private db: DB, private pool: SshPool) {}

  start(): void {
    this.stopped = false;
    const track = (p: Promise<unknown>) => { this.tasks.add(p); void p.then(() => this.tasks.delete(p), () => this.tasks.delete(p)); };
    const digestTimer = setInterval(() => { const p = digestTick(this.db); track(p); void p.catch(() => undefined); }, 60000);
    const firstCheck = setTimeout(() => { const p = this.checkAll(); track(p); void p.catch(() => undefined); }, 90000);
    const checkTimer = setInterval(() => { const p = this.checkAll(); track(p); void p.catch(() => undefined); }, 12 * 3600000);
    for (const t of [digestTimer, firstCheck, checkTimer]) t.unref?.();
    this.timers.push(digestTimer, firstCheck, checkTimer);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) { clearTimeout(t); clearInterval(t); }
    this.timers = [];
  }

  /** Wait for an update check or digest tick already in flight (used by graceful shutdown). */
  async drain(): Promise<void> {
    this.stop();
    await Promise.allSettled([...this.tasks]);
  }

  isRunning(): boolean { return this.running; }

  private creds(registry: string, repo: string): RegistryCreds | undefined {
    const rows = this.db.prepare('SELECT scope, username, secret_enc FROM registry_creds WHERE registry = ?').all(registry) as { scope: string; username: string; secret_enc: string }[];
    const r = pickScope(rows, repo);
    if (!r) return undefined;
    try { return { username: r.username, password: decrypt(r.secret_enc) }; } catch { return undefined; }
  }

  /** One lookup per image per run (hosts share images) and no further calls to a registry that already answered 429. */
  private async remote(ref: string, force: boolean, run: RunState): Promise<{ digest: string | null; error: string | null }> {
    const p = parseRef(ref);
    const key = refKey(p);
    const done = run.fetched.get(key);
    if (done) return done;
    if (run.limited.has(p.registry)) return { digest: null, error: 'registry rate limit reached, try later' };
    const res = await this.remoteUncached(ref, force);
    run.fetched.set(key, res);
    if (res.error?.includes('rate limit')) run.limited.add(p.registry);
    return res;
  }

  private async remoteUncached(ref: string, force: boolean): Promise<{ digest: string | null; error: string | null }> {
    const key = refKey(parseRef(ref));
    const c = this.db.prepare('SELECT digest, error, checked_at FROM registry_cache WHERE key = ?').get(key) as { digest: string | null; error: string | null; checked_at: number } | undefined;
    if (c && !force && Date.now() - c.checked_at < (c.digest ? OK_TTL : ERR_TTL)) return { digest: c.digest, error: c.error };
    let digest: string | null = null, error: string | null = null;
    try { const p = parseRef(ref); digest = await headDigest(p, this.creds(p.registry, p.repo)); }
    catch (e) { error = e instanceof RegistryError ? e.message : `lookup failed: ${(e as Error).message}`.slice(0, 160); }
    this.db.prepare('INSERT INTO registry_cache(key, digest, error, checked_at) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET digest=excluded.digest, error=excluded.error, checked_at=excluded.checked_at')
      .run(key, digest, error, Date.now());
    return { digest, error };
  }

  private async localImages(hostId: string): Promise<Map<string, LocalImage>> {
    const h = getHost(this.db, hostId);
    if (!h) return new Map();
    const r = await this.pool.get(h).exec("docker image ls --digests --no-trunc --format '{{json .}}'", 40000);
    if (r.code !== 0) throw new Error((r.stderr || 'docker image ls failed').trim().slice(0, 200));
    return parseLocalImages(r.stdout);
  }

  /**
   * Check the images a cluster runs, against the digests its nodes have stored.
   *
   * There is no `docker image ls` to ask on a cluster, so the local side comes from the nodes' `status.images`, which
   * contain the tag's index digest (the same value the registry reports). A workload is only as up to date as its worst
   * image, and the per-image rows land in `image_status` under the cluster's host id so the UI reads one table.
   */
  private async checkKube(h: { id: string }, force: boolean, run: RunState): Promise<{ checked: number; updates: number; unknown: number }> {
    const sum = { checked: 0, updates: 0, unknown: 0 };
    const rows = this.db.prepare('SELECT images FROM kube_workloads WHERE host_id = ?').all(h.id) as { images: string }[];
    const refs = new Set<string>();
    for (const r of rows) { try { for (const i of JSON.parse(r.images) as string[]) if (i) refs.add(i); } catch { /* skip a bad row */ } }
    const digests = new Map<string, string[]>();
    for (const r of this.db.prepare('SELECT repo, digest FROM kube_images WHERE host_id = ?').all(h.id) as { repo: string; digest: string }[]) {
      digests.set(r.repo, [...(digests.get(r.repo) ?? []), r.digest]);
    }
    const list = [...refs];
    const results = new Map<string, { digest: string | null; error: string | null }>();
    let i = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (i < list.length) {
        const ref = list[i++]!;
        const p = parseRef(ref);
        if ((p.digest && !p.tag) || p.registry.startsWith('localhost')) continue;
        results.set(ref, await this.remote(ref, force, run));
      }
    }));
    const now = Date.now();
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM image_status WHERE host_id = ?').run(h.id);
      for (const ref of list) {
        const local = digests.get(repoOf(ref)) ?? [];
        const rem = results.get(ref);
        const d = decide({ ref, localDigests: local, localId: local.length ? 'pulled' : null, containerImageId: null, remoteDigest: rem?.digest ?? null, remoteError: rem?.error ?? null, missing: 'image not found on any node' });
        this.db.prepare('INSERT INTO image_status(host_id, ref, state, local_digest, remote_digest, error, checked_at) VALUES(?,?,?,?,?,?,?)')
          .run(h.id, ref, d.state, local[0] ?? null, rem?.digest ?? null, d.error, now);
        sum.checked++;
        if (d.state === 'update-available') sum.updates++; else if (d.state === 'unknown') sum.unknown++;
      }
    })();
    return sum;
  }

  /** Check every image a host runs (containers on a Docker host, workload images on a cluster). Never pulls or changes anything. */
  async checkAll(hostId?: string, force = false): Promise<{ checked: number; updates: number; recreate: number; unknown: number }> {
    if (this.stopped || this.running) return { checked: 0, updates: 0, recreate: 0, unknown: 0 };
    this.running = true; bus.changed('updates');
    const sum = { checked: 0, updates: 0, recreate: 0, unknown: 0 };
    const run: RunState = { fetched: new Map(), limited: new Set() };
    try {
      const hosts = (hostId ? [getHost(this.db, hostId)] : this.db.prepare("SELECT * FROM hosts WHERE status = 'online' AND orchestrator IN ('docker', 'kubernetes')").all()).filter(Boolean) as { id: string; orchestrator: string }[];
      for (const h of hosts) {
        if (h.orchestrator === 'kubernetes') {
          const k = await this.checkKube(h, force, run);
          sum.checked += k.checked; sum.updates += k.updates; sum.unknown += k.unknown;
          continue;
        }
        let local: Map<string, LocalImage>;
        try { local = await this.localImages(h.id); } catch { continue; }
        const rows = this.db.prepare('SELECT image, image_id FROM containers WHERE host_id = ?').all(h.id) as { image: string; image_id: string | null }[];
        const byRef = new Map<string, string | null>();
        for (const r of rows) if (!byRef.has(r.image)) byRef.set(r.image, r.image_id);
        const refs = [...byRef.keys()];
        const results = new Map<string, { digest: string | null; error: string | null }>();
        let i = 0;
        await Promise.all(Array.from({ length: 4 }, async () => {
          while (i < refs.length) {
            const ref = refs[i++]!;
            const p = parseRef(ref);
            if ((p.digest && !p.tag) || p.registry.startsWith('localhost')) continue;
            const l = local.get(refKey(p));
            if (!l?.digests.length) continue;
            results.set(ref, await this.remote(ref, force, run));
          }
        }));
        const now = Date.now();
        const tx = this.db.transaction(() => {
          this.db.prepare('DELETE FROM image_status WHERE host_id = ?').run(h.id);
          for (const ref of refs) {
            const l = local.get(refKey(parseRef(ref)));
            const rem = results.get(ref);
            const d = decide({ ref, localDigests: l?.digests ?? [], localId: l?.id ?? null, containerImageId: byRef.get(ref) ?? null, remoteDigest: rem?.digest ?? null, remoteError: rem?.error ?? null });
            this.db.prepare('INSERT INTO image_status(host_id, ref, state, local_digest, remote_digest, error, checked_at) VALUES(?,?,?,?,?,?,?)')
              .run(h.id, ref, d.state, l?.digests[0] ?? null, rem?.digest ?? null, d.error, now);
            sum.checked++;
            if (d.state === 'update-available') sum.updates++; else if (d.state === 'recreate-needed') sum.recreate++; else if (d.state === 'unknown') sum.unknown++;
          }
        });
        tx();
      }
    } finally { this.running = false; bus.changed('updates'); }
    return sum;
  }
}
