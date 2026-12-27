import { ActionError } from './actions.js';
import type { DB } from './db.js';
import * as dk from './docker.js';
import { bus } from './bus.js';
import { NO_PROGRESS, type Progress } from './jobs.js';
import type { Monitor } from './monitor.js';
import type { Poller } from './poller.js';
import { getHost } from './poller.js';
import type { HostRow, SshPool, SshSession } from './ssh.js';
import { parseBytes, sq, viaOf } from './util.js';
import { NOOP_SELF_GUARD, SELF_ACTION_MESSAGE, SELF_GUARD_CODE, type SelfGuard } from './self.js';

/**
 * Docker host garbage collector: finds images, containers, volumes and build cache that nothing uses, and removes
 * exactly the items the user picked. Nothing is forced, and everything is re-checked on the host right before removal.
 */

export type GcKind = 'image' | 'container' | 'volume' | 'cache' | 'pod' | 'job' | 'replicaset';
export type GcGroup = 'dangling-image' | 'build-cache' | 'stopped-container' | 'unused-image' | 'unused-volume'
  | 'failed-pod' | 'finished-job' | 'old-replicaset' | 'node-dangling-image' | 'node-unused-image';
export const GC_GROUPS: GcGroup[] = ['dangling-image', 'build-cache', 'stopped-container', 'unused-image', 'unused-volume', 'failed-pod', 'finished-job', 'old-replicaset', 'node-dangling-image', 'node-unused-image'];
export type GcRisk = 'low' | 'medium' | 'high';

export interface GcItem {
  kind: GcKind; id: string; name: string; group: GcGroup; risk: GcRisk; preselected: boolean;
  size: number | null; /** ms since epoch, when known */ createdAt: number | null; reason: string;
  /** Tags of an image; removed one by one so an image with several tags goes only when the last tag goes. */
  refs?: string[]; detail?: string; anonymous?: boolean; /** Kubernetes objects: identity checked again right before deletion. */ uid?: string;
}
export interface GcScan {
  hostId: string; scannedAt: number; items: GcItem[]; minContainerAgeDays: number;
  totals: Record<GcGroup, { count: number; size: number }>; disk: dk.DiskInfo | null; notes: string[];
}

export const MIN_CONTAINER_AGE_DAYS = 7;
const DAY = 86400000;
export const itemKey = (i: { kind: GcKind; id: string }) => `${i.kind}:${i.id}`;

/* ---------- raw data from the host ---------- */
export interface RawContainer { id: string; name: string; image: string; state: string; finished: string; created: string; restart: string; project: string; mounts: { Type?: string; Name?: string }[] }
export interface RawImage { ID: string; Repository: string; Tag: string; Size: string; CreatedAt: string }
export interface RawVolume { name: string; links: number | null; size: number | null }
export interface RawCache { size: number; inUse: boolean }
export interface RawScan { containers: RawContainer[]; images: RawImage[]; volumes: RawVolume[]; cache: RawCache[] | null; notes: string[] }

const INSPECT_FORMAT = '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},"state":{{json .State.Status}},"finished":{{json .State.FinishedAt}},"created":{{json .Created}},"restart":{{json .HostConfig.RestartPolicy.Name}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"mounts":{{json .Mounts}}}';

export function parseInspectLines(out: string): RawContainer[] {
  const res: RawContainer[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const j = JSON.parse(line) as RawContainer;
      if (typeof j.id === 'string' && typeof j.image === 'string') res.push({ ...j, name: String(j.name ?? '').replace(/^\//, ''), mounts: Array.isArray(j.mounts) ? j.mounts : [] });
    } catch { /* skip */ }
  }
  return res;
}

export function parseImageLines(out: string): RawImage[] {
  const res: RawImage[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try { const j = JSON.parse(line) as RawImage; if (j.ID) res.push(j); } catch { /* skip */ }
  }
  return res;
}

/** `docker system df -v --format '{{json .}}'`: one JSON object (newer Docker) with Volumes and BuildCache. */
export function parseDfVerbose(out: string): { volumes: RawVolume[]; cache: RawCache[] | null } | null {
  let j: any;
  const text = out.trim();
  try { j = JSON.parse(text); } catch {
    try { j = JSON.parse(text.split('\n').find(l => l.trim().startsWith('{')) ?? ''); } catch { return null; }
  }
  if (!j || typeof j !== 'object' || !Array.isArray(j.Volumes)) return null;
  const volumes: RawVolume[] = j.Volumes.filter((v: any) => v && typeof v.Name === 'string').map((v: any) => ({
    name: v.Name, links: v.Links === undefined || v.Links === '' ? null : Number(v.Links), size: v.Size ? parseBytes(String(v.Size)) : null,
  }));
  const cache: RawCache[] | null = Array.isArray(j.BuildCache)
    ? j.BuildCache.map((c: any) => ({ size: parseBytes(String(c.Size ?? '0B')), inUse: c.InUse === true || c.InUse === 'true' }))
    : null;
  return { volumes, cache };
}

export function parseVolumeLines(out: string): RawVolume[] {
  const res: RawVolume[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try { const j = JSON.parse(line) as { Name?: string }; if (j.Name) res.push({ name: j.Name, links: null, size: null }); } catch { /* skip */ }
  }
  return res;
}

const toMs = (s: string | undefined): number | null => {
  if (!s || s.startsWith('0001-')) return null;
  const t = Date.parse(s.replace(/ \+0000 UTC$/, 'Z').replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T').replace(/ [+-]\d{4} \w+$/, ''));
  return Number.isFinite(t) ? t : null;
};

const ANON_VOLUME = /^[a-f0-9]{64}$/;

/* ---------- what is junk ---------- */
export function classify(raw: RawScan, now = Date.now(), minAgeDays = MIN_CONTAINER_AGE_DAYS, selfGuard: SelfGuard = NOOP_SELF_GUARD): GcItem[] {
  const items: GcItem[] = [];
  const usedImages = new Set(raw.containers.map(c => c.image));
  const usedVolumes = new Set(raw.containers.flatMap(c => c.mounts.filter(m => m.Type === 'volume' && m.Name).map(m => m.Name as string)));

  // Images: group the rows by image id (one image can carry several tags).
  const byId = new Map<string, { rows: RawImage[] }>();
  for (const r of raw.images) (byId.get(r.ID) ?? byId.set(r.ID, { rows: [] }).get(r.ID)!).rows.push(r);
  for (const [id, { rows }] of byId) {
    if (usedImages.has(id)) continue;
    const tags = rows.filter(r => r.Repository !== '<none>' && r.Tag !== '<none>').map(r => `${r.Repository}:${r.Tag}`);
    const first = rows[0]!;
    const base = { kind: 'image' as const, id, size: first.Size ? parseBytes(first.Size.replace(/\s/g, '')) : null, createdAt: toMs(first.CreatedAt) };
    if (!tags.length) {
      items.push({ ...base, name: id.replace(/^sha256:/, '').slice(0, 12), group: 'dangling-image', risk: 'low', preselected: true, reason: 'Untagged and not used by any container.' });
    } else {
      items.push({ ...base, name: tags[0]!, refs: tags, group: 'unused-image', risk: 'medium', preselected: false,
        reason: 'No container uses it. It has to be pulled again if you need it later.', detail: tags.length > 1 ? `${tags.length} tags: ${tags.join(', ')}` : undefined });
    }
  }

  // Stopped containers.
  for (const c of raw.containers) {
    if (selfGuard.isSelf(c.id)) continue;
    if (!['exited', 'created', 'dead'].includes(c.state)) continue;
    const since = toMs(c.finished) ?? toMs(c.created);
    const ageDays = since ? (now - since) / DAY : null;
    const keepsRestarting = !!c.restart && c.restart !== 'no';
    const old = ageDays !== null && ageDays >= minAgeDays;
    const why: string[] = [];
    if (c.project) why.push(`part of stack ${c.project}`);
    if (keepsRestarting) why.push(`restart policy ${c.restart}`);
    if (!old) why.push(ageDays === null ? 'age unknown' : `stopped ${ageDays < 1 ? 'less than a day' : `${Math.floor(ageDays)} d`} ago`);
    items.push({
      kind: 'container', id: c.id, name: c.name, group: 'stopped-container', size: null, createdAt: since,
      risk: c.project || keepsRestarting ? 'medium' : 'low', preselected: !c.project && !keepsRestarting && old,
      reason: why.length ? `Stopped. Kept unticked: ${why.join(', ')}.` : `Stopped for ${Math.floor(ageDays ?? 0)} days, no stack, no restart policy.`,
      detail: c.project ? `stack ${c.project}` : undefined,
    });
  }

  // Volumes: only those no container (running or stopped) refers to. Never pre-ticked: a volume is data.
  for (const v of raw.volumes) {
    if (usedVolumes.has(v.name)) continue;
    if (v.links !== null && v.links > 0) continue;
    const anonymous = ANON_VOLUME.test(v.name);
    items.push({
      kind: 'volume', id: v.name, name: anonymous ? `${v.name.slice(0, 12)} (anonymous)` : v.name, group: 'unused-volume', size: v.size, createdAt: null,
      risk: anonymous ? 'medium' : 'high', preselected: false, anonymous,
      reason: anonymous ? 'Anonymous volume left behind by a removed container. It may still hold data.' : 'Named volume that no container uses. This is data: make sure you do not need it.',
    });
  }

  // Build cache: a single group item.
  if (raw.cache) {
    const free = raw.cache.filter(c => !c.inUse).reduce((a, c) => a + c.size, 0);
    if (free > 0) items.push({ kind: 'cache', id: 'build-cache', name: 'Build cache', group: 'build-cache', size: free, createdAt: null, risk: 'low', preselected: true, reason: 'Layers cached by docker build. The next build just takes longer.' });
  }
  return items;
}

export function totalsOf(items: GcItem[]): GcScan['totals'] {
  const t = Object.fromEntries(GC_GROUPS.map(g => [g, { count: 0, size: 0 }])) as GcScan['totals'];
  for (const i of items) { t[i.group].count++; t[i.group].size += i.size ?? 0; }
  return t;
}

/* ---------- talking to the host ---------- */
export async function collectRaw(s: SshSession): Promise<RawScan> {
  const notes: string[] = [];
  const ins = await s.exec(`docker ps -aq --no-trunc | xargs -r docker inspect --format ${sq(INSPECT_FORMAT)}`, 60000);
  if (ins.code !== 0) throw new Error(`docker inspect failed: ${(ins.stderr || ins.stdout).trim().slice(-200)}`);
  const img = await s.exec("docker image ls -a --no-trunc --format '{{json .}}'", 60000);
  if (img.code !== 0) throw new Error(`docker image ls failed: ${(img.stderr || img.stdout).trim().slice(-200)}`);
  let volumes: RawVolume[] = [], cache: RawCache[] | null = null;
  const df = await s.exec("docker system df -v --format '{{json .}}'", 180000);
  const parsed = df.code === 0 ? parseDfVerbose(df.stdout) : null;
  if (parsed) { volumes = parsed.volumes; cache = parsed.cache; }
  else {
    notes.push('This Docker version cannot report volume sizes, so volumes show without a size and build cache is not offered.');
    const v = await s.exec("docker volume ls --format '{{json .}}'", 30000);
    if (v.code === 0) volumes = parseVolumeLines(v.stdout);
  }
  return { containers: parseInspectLines(ins.stdout), images: parseImageLines(img.stdout), volumes, cache, notes };
}

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,254}$/;
const HEX_ID_RE = /^(sha256:)?[a-f0-9]{12,64}$/;
const VOL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;

export interface GcResult { key: string; name: string; ok: boolean; error?: string }

export class Gc {
  private cache = new Map<string, GcScan>();
  private busy = new Set<string>();
  constructor(private db: DB, private pool: SshPool, private poller: Poller, private monitor: Monitor, private selfGuard: SelfGuard = NOOP_SELF_GUARD) {}

  /** Route preflight: refuse explicit self container ids before a job is created. */
  assertItemsAllowed(hostId: string, items: { kind: GcKind; id: string }[], actor: string): void {
    if (items.some(i => i.kind === 'container' && this.selfGuard.isSelf(i.id))) {
      this.monitor.logEvent(hostId, 'action-failed', 'cleanup', `cleanup by ${actor} (${viaOf(actor)}) blocked: ${SELF_ACTION_MESSAGE}`.slice(0, 300), { actor, category: 'cleanup' });
      throw new GcError(SELF_ACTION_MESSAGE, 409, SELF_GUARD_CODE);
    }
  }

  private session(hostId: string): { h: HostRow; s: SshSession } {
    const h = getHost(this.db, hostId);
    if (!h) throw new GcError('Host not found', 404);
    if (h.orchestrator !== 'docker') throw new GcError('Clean-up is only available for Docker hosts', 409);
    if (h.status === 'offline') throw new GcError('Host is offline', 409);
    return { h, s: this.pool.get(h) };
  }

  private async build(hostId: string): Promise<GcScan> {
    const { h, s } = this.session(hostId);
    const raw = await collectRaw(s);
    const items = classify(raw, Date.now(), MIN_CONTAINER_AGE_DAYS, this.selfGuard);
    const disk = await dk.hostDisk(s, h.docker_root).catch(() => null);
    return { hostId, scannedAt: Date.now(), items, minContainerAgeDays: MIN_CONTAINER_AGE_DAYS, totals: totalsOf(items), disk, notes: raw.notes };
  }

  async scan(hostId: string, refresh = false): Promise<GcScan> {
    const hit = this.cache.get(hostId);
    if (hit && !refresh && Date.now() - hit.scannedAt < 5 * 60000) return hit;
    const scan = await this.build(hostId);
    this.cache.set(hostId, scan);
    return scan;
  }

  /** Removes the picked items. The list is re-scanned first and only items that are still junk are touched. */
  async run(hostId: string, picked: { kind: GcKind; id: string }[], actor: string, p: Progress = NO_PROGRESS): Promise<string> {
    if (!picked.length) throw new GcError('Nothing selected');
    if (picked.length > 500) throw new GcError('Too many items selected at once (500 max)');
    if (picked.some(i => i.kind === 'container' && this.selfGuard.isSelf(i.id))) this.assertItemsAllowed(hostId, picked, actor);
    if (this.busy.has(hostId)) throw new GcError('A clean-up is already running on this host', 409);
    this.busy.add(hostId);
    try {
      const { h, s } = this.session(hostId);
      p.step('Re-checking what is safe to remove');
      const before = await dk.hostDisk(s, h.docker_root).catch(() => null);
      const fresh = new Map((await this.build(hostId)).items.map(i => [itemKey(i), i]));
      const results: GcResult[] = [];
      const todo: GcItem[] = [];
      for (const pk of picked) {
        const it = fresh.get(itemKey(pk));
        if (it) todo.push(it);
        else { results.push({ key: itemKey(pk), name: pk.id.slice(0, 40), ok: false, error: 'no longer eligible (in use, already gone, or changed)' }); p.log(`skip ${pk.kind} ${pk.id.slice(0, 40)}: no longer eligible`); }
      }
      const order: GcKind[] = ['container', 'image', 'volume', 'cache']; // containers first so their images become removable
      const label: Partial<Record<GcKind, string>> = { container: 'Removing stopped containers', image: 'Removing images', volume: 'Removing volumes', cache: 'Clearing build cache' };
      for (const kind of order) {
        const group = todo.filter(i => i.kind === kind);
        if (!group.length) continue;
        p.step(label[kind] ?? kind);
        for (const it of group) results.push(await this.remove(s, it, p));
      }
      p.step('Measuring the result');
      const after = await dk.hostDisk(s, h.docker_root).catch(() => null);
      const df = await dk.dockerDf(s).catch(() => null);
      this.db.prepare('UPDATE hosts SET disk_pct = COALESCE(?, disk_pct), disk_used = COALESCE(?, disk_used), disk_total = COALESCE(?, disk_total), disk_mount = COALESCE(?, disk_mount), docker_df = COALESCE(?, docker_df) WHERE id = ?')
        .run(after?.pct ?? null, after?.used ?? null, after?.total ?? null, after?.mount ?? null, df ? JSON.stringify(df) : null, hostId);
      this.cache.delete(hostId);
      await this.poller.pollHost(hostId);
      bus.changed();

      const ok = results.filter(r => r.ok).length, bad = results.filter(r => !r.ok);
      const freed = before && after ? Math.max(0, before.used - after.used) : null;
      const summary = `removed ${ok} of ${results.length} item${results.length === 1 ? '' : 's'}${freed !== null ? `, disk used dropped by ${fmt(freed)}` : ''}${before && after ? ` (${before.pct}% to ${after.pct}%)` : ''}`;
      this.monitor.logEvent(hostId, 'action', 'cleanup', `cleanup by ${actor} (${viaOf(actor)}): ${summary}${bad.length ? `; ${bad.length} failed: ${bad.map(b => `${b.name} (${b.error})`).join('; ')}`.slice(0, 300) : ''}`, {
        actor,
        category: 'cleanup',
      });
      if (!ok) throw new GcError(`Nothing was removed. ${bad.map(b => `${b.name}: ${b.error}`).join('; ').slice(0, 300)}`, 500);
      return `Cleanup done: ${summary}${bad.length ? `. ${bad.length} item${bad.length === 1 ? '' : 's'} could not be removed, see the log.` : '.'}`;
    } finally { this.busy.delete(hostId); }
  }

  private async remove(s: SshSession, it: GcItem, p: Progress): Promise<GcResult> {
    const key = itemKey(it);
    const run = async (cmd: string, t = 120000): Promise<string | null> => {
      const r = await s.exec(cmd, t);
      if (r.code === 0) return null;
      return ((r.stderr || r.stdout).trim().split('\n')[0] ?? 'failed').replace(/^Error response from daemon: /, '').slice(0, 200);
    };
    let err: string | null = null;
    if (it.kind === 'container') {
      if (!HEX_ID_RE.test(it.id)) err = 'invalid id';
      else err = await run(`docker rm ${sq(it.id)}`); // no -f (a running container is refused) and no -v (volumes stay and are listed on the next scan)
    } else if (it.kind === 'image') {
      const refs = it.refs?.length ? it.refs : [it.id];
      for (const r of refs) {
        if (!(it.refs?.length ? REF_RE.test(r) : HEX_ID_RE.test(r))) { err = 'invalid reference'; break; }
        err = await run(`docker rmi ${sq(r)}`); // no -f: an image that is still in use is refused
        if (err) break;
      }
    } else if (it.kind === 'volume') {
      err = VOL_RE.test(it.id) ? await run(`docker volume rm ${sq(it.id)}`) : 'invalid name'; // refused while any container uses it
    } else {
      const r = await s.exec('docker builder prune -f', 300000);
      err = r.code === 0 ? null : (r.stderr || r.stdout).trim().split('\n')[0]?.slice(0, 200) ?? 'failed';
      if (!err) p.log((r.stdout.trim().split('\n').pop() ?? '').slice(0, 200));
    }
    p.log(err ? `FAILED ${it.kind} ${it.name}: ${err}` : `removed ${it.kind} ${it.name}${it.size ? ` (${fmt(it.size)})` : ''}`);
    return { key, name: it.name, ok: !err, error: err ?? undefined };
  }
}

export class GcError extends ActionError {}

const fmt = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} kB`);
