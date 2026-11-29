import { ActionError } from './actions.js';
import { bus } from './bus.js';
import type { DB } from './db.js';
import * as dk from './docker.js';
import { itemKey, totalsOf, type GcItem, type GcResult, type GcScan } from './gc.js';
import { NO_PROGRESS, type Progress } from './jobs.js';
import { DNS_RE, isKubeCmd, KubeError, type CleanKind, type KubeCmd, type KubeTransport } from './kube.js';
import type { Monitor } from './monitor.js';
import type { Poller } from './poller.js';
import { getHost } from './poller.js';
import { parseRef, refKey } from './registry.js';
import type { HostRow, SshPool, SshSession } from './ssh.js';
import { sq, viaOf } from './util.js';

/**
 * Kubernetes clean-up. Two kinds of junk:
 *  - cluster objects (any distribution, through the API): failed pods, finished jobs, old ReplicaSets. Tidy, frees almost no disk.
 *  - images on the SSH node (k3s, through crictl): this is where the disk space is.
 * An image counts as in use when ANY pod, workload template, CronJob or container on the node refers to it, so the images of
 * workloads that are scaled to zero (KEDA) are never offered.
 */

export const OBJECT_MIN_AGE_H = 24;
const HOUR = 3600000;
const SYSTEM_NS = new Set(['kube-system', 'kube-public', 'kube-node-lease']);

export interface CrictlImage { id: string; repoTags: string[]; repoDigests: string[]; size: number; /** Pinned images are exempt from the kubelet's own cleanup, so they are exempt from ours. */ pinned?: boolean }
export interface KubeRaw {
  pods: any[]; jobs: any[]; replicasets: any[]; deployments: any[]; statefulsets: any[]; daemonsets: any[]; cronjobs: any[];
  /** null when the node cannot be inspected (kubeconfig cluster, no crictl). */
  node: null | { images: CrictlImage[]; containerRefs: string[]; sandboxImage: string | null };
  notes: string[];
}

const ts = (s: unknown): number | null => { const t = Date.parse(String(s ?? '')); return Number.isFinite(t) ? t : null; };
const ownerOf = (o: any): { kind: string; name: string } | null => { const r = (o?.metadata?.ownerReferences ?? [])[0]; return r ? { kind: String(r.kind), name: String(r.name) } : null; };

/** Every image name a pod spec or pod template mentions. */
function specImages(spec: any): string[] {
  const out: string[] = [];
  for (const k of ['containers', 'initContainers', 'ephemeralContainers']) for (const c of spec?.[k] ?? []) if (c?.image) out.push(String(c.image));
  return out;
}

export function usedImageRefs(raw: KubeRaw): string[] {
  const refs: string[] = [];
  for (const p of raw.pods) refs.push(...specImages(p.spec), ...(p.status?.containerStatuses ?? []).flatMap((s: any) => [s.image, s.imageID]), ...(p.status?.initContainerStatuses ?? []).flatMap((s: any) => [s.image, s.imageID]));
  for (const w of [...raw.deployments, ...raw.statefulsets, ...raw.daemonsets, ...raw.replicasets, ...raw.jobs]) refs.push(...specImages(w.spec?.template?.spec));
  for (const c of raw.cronjobs) refs.push(...specImages(c.spec?.jobTemplate?.spec?.template?.spec));
  if (raw.node) refs.push(...raw.node.containerRefs, ...(raw.node.sandboxImage ? [raw.node.sandboxImage] : []));
  return refs.filter((r): r is string => typeof r === 'string' && r.length > 0);
}

const ID_RE = /^(?:sha256:)?[a-f0-9]{64}$/;
const normId = (s: string) => (s.startsWith('sha256:') ? s : `sha256:${s}`);
const digestOf = (ref: string): string | null => { const m = /@(sha256:[a-f0-9]{64})/.exec(ref); return m ? m[1]! : null; };

export function classifyKube(raw: KubeRaw, now = Date.now(), minAgeH = OBJECT_MIN_AGE_H): GcItem[] {
  const items: GcItem[] = [];
  const old = (t: number | null) => t !== null && now - t >= minAgeH * HOUR;
  const ago = (t: number | null) => (t === null ? 'age unknown' : now - t < HOUR ? 'less than an hour ago' : now - t < 48 * HOUR ? `${Math.floor((now - t) / HOUR)} h ago` : `${Math.floor((now - t) / (24 * HOUR))} d ago`);

  // Failed or evicted pods and orphaned finished pods. Pods of a Job go with the Job.
  for (const p of raw.pods) {
    const ns = String(p.metadata?.namespace ?? ''), name = String(p.metadata?.name ?? '');
    if (!name || SYSTEM_NS.has(ns)) continue;
    const phase = String(p.status?.phase ?? '');
    const owner = ownerOf(p);
    if (owner?.kind === 'Job') continue;
    if (!(phase === 'Failed' || (phase === 'Succeeded' && !owner))) continue;
    if (p.metadata?.deletionTimestamp) continue;
    const since = ts(p.status?.startTime) ?? ts(p.metadata?.creationTimestamp);
    const why = String(p.status?.reason ?? (phase === 'Succeeded' ? 'Completed' : 'Failed'));
    items.push({
      kind: 'pod', id: `${ns}/${name}`, name: `${ns}/${name}`, group: 'failed-pod', risk: 'low', preselected: old(since), size: null, createdAt: since, uid: String(p.metadata?.uid ?? ''),
      reason: `${why}${owner ? `, was owned by ${owner.kind} ${owner.name}` : ', no owner'}. It will not run again${old(since) ? '.' : `. Kept unticked: started ${ago(since)}.`}`,
    });
  }

  // Finished jobs that nothing will clean up by itself.
  for (const j of raw.jobs) {
    const ns = String(j.metadata?.namespace ?? ''), name = String(j.metadata?.name ?? '');
    if (!name || SYSTEM_NS.has(ns)) continue;
    const conds: any[] = j.status?.conditions ?? [];
    const done = conds.find(c => (c.type === 'Complete' || c.type === 'Failed') && c.status === 'True');
    if (!done || (j.status?.active ?? 0) > 0) continue;
    if (j.spec?.ttlSecondsAfterFinished !== undefined) continue; // cleans itself up
    const owner = ownerOf(j);
    if (owner && owner.kind !== 'CronJob') continue; // owned by something we do not understand (for example a KEDA ScaledJob)
    const finished = ts(j.status?.completionTime) ?? ts(done.lastTransitionTime);
    const failed = done.type === 'Failed';
    items.push({
      kind: 'job', id: `${ns}/${name}`, name: `${ns}/${name}`, group: 'finished-job', size: null, createdAt: finished, uid: String(j.metadata?.uid ?? ''),
      risk: owner ? 'medium' : 'low', preselected: !owner && old(finished),
      reason: owner ? `${failed ? 'Failed' : 'Completed'}. Created by CronJob ${owner.name}, which prunes its own history. Kept unticked.`
        : `${failed ? 'Failed' : 'Completed'} ${ago(finished)}, no owner and no TTL. Its pods go with it${old(finished) ? '.' : '. Kept unticked: too recent.'}`,
    });
  }

  // Old ReplicaSets: zero replicas, and never the newest revision of a Deployment (a scaled-to-zero Deployment keeps its only one).
  const newest = new Map<string, number>();
  const rev = (r: any) => Number(r.metadata?.annotations?.['deployment.kubernetes.io/revision'] ?? 0);
  for (const r of raw.replicasets) { const o = ownerOf(r); if (o?.kind === 'Deployment') { const k = `${r.metadata?.namespace}/${o.name}`; newest.set(k, Math.max(newest.get(k) ?? 0, rev(r))); } }
  for (const r of raw.replicasets) {
    const ns = String(r.metadata?.namespace ?? ''), name = String(r.metadata?.name ?? '');
    const o = ownerOf(r);
    if (!name || SYSTEM_NS.has(ns) || o?.kind !== 'Deployment') continue;
    if ((r.spec?.replicas ?? 0) !== 0 || (r.status?.replicas ?? 0) !== 0) continue;
    if (rev(r) >= (newest.get(`${ns}/${o.name}`) ?? 0)) continue;
    items.push({
      kind: 'replicaset', id: `${ns}/${name}`, name: `${ns}/${name}`, group: 'old-replicaset', risk: 'medium', preselected: false, size: null, createdAt: ts(r.metadata?.creationTimestamp), uid: String(r.metadata?.uid ?? ''),
      reason: `Old revision ${rev(r)} of Deployment ${o.name}, kept for rollback. Removing it means you cannot roll back to it.`,
    });
  }

  // Node images nothing refers to.
  if (raw.node) {
    const keys = new Set<string>(), digests = new Set<string>(), ids = new Set<string>();
    for (const ref of usedImageRefs(raw)) {
      if (ID_RE.test(ref)) { ids.add(normId(ref)); continue; }
      const d = digestOf(ref); if (d) digests.add(d);
      const base = ref.replace(/^[a-z0-9.-]+\/\/+/i, ''); // a docker-pullable:// or containerd:// style prefix
      try { const p = parseRef(base); if (p.tag) keys.add(refKey(p)); } catch { /* not a reference */ }
    }
    for (const img of raw.node.images) {
      const used = ids.has(normId(img.id)) || img.repoDigests.some(d => { const x = digestOf(d); return !!x && digests.has(x); })
        || img.repoTags.some(t => keys.has(refKey(parseRef(t)))) || img.repoTags.some(t => /(^|\/)(mirrored-)?pause:/.test(t));
      if (used || img.pinned) continue;
      const tagged = img.repoTags.length > 0;
      items.push({
        kind: 'image', id: normId(img.id), name: tagged ? img.repoTags[0]! : normId(img.id).slice(7, 19), size: img.size || null, createdAt: null,
        group: tagged ? 'node-unused-image' : 'node-dangling-image', risk: tagged ? 'medium' : 'low', preselected: !tagged, refs: tagged ? img.repoTags : undefined,
        reason: tagged ? 'No pod, workload or CronJob refers to it. It is pulled again if something needs it later.' : 'Untagged and no pod, workload or container refers to it.',
        detail: tagged && img.repoTags.length > 1 ? `${img.repoTags.length} tags: ${img.repoTags.join(', ')}` : undefined,
      });
    }
  }
  return items;
}

/* ---------- the node: crictl ---------- */
/** The crictl command that belongs with the working kubectl command. */
export function crictlFor(cmd: KubeCmd): string {
  return cmd.replace(/\bkubectl$/, 'crictl');
}

export function parseCrictlImages(out: string): CrictlImage[] {
  let j: any;
  try { j = JSON.parse(out); } catch { return []; }
  return (j?.images ?? []).filter((i: any) => typeof i?.id === 'string').map((i: any): CrictlImage => ({
    id: String(i.id), repoTags: Array.isArray(i.repoTags) ? i.repoTags.map(String) : [], repoDigests: Array.isArray(i.repoDigests) ? i.repoDigests.map(String) : [], size: Number(i.size) || 0, pinned: i.pinned === true,
  }));
}

export function parseCrictlContainers(out: string): string[] {
  let j: any;
  try { j = JSON.parse(out); } catch { return []; }
  return (j?.containers ?? []).flatMap((c: any) => [c?.image?.image, c?.imageRef, c?.image?.userSpecifiedImage]).filter((s: unknown): s is string => typeof s === 'string' && s.length > 0);
}

async function readNode(s: SshSession, cmd: KubeCmd, notes: string[]): Promise<KubeRaw['node']> {
  const c = crictlFor(cmd);
  const images = await s.exec(`${c} images -o json`, 90000);
  if (images.code !== 0) { notes.push(`Node images are not available: ${(images.stderr || images.stdout).trim().split('\n')[0]?.slice(0, 160) || 'crictl failed'}. The cluster objects below still work.`); return null; }
  const ps = await s.exec(`${c} ps -a -o json`, 90000);
  if (ps.code !== 0) { notes.push('Node images are hidden because the containers on the node could not be listed, so in-use images cannot be told apart.'); return null; }
  let sandboxImage: string | null = null;
  const info = await s.exec(`${c} info -o json`, 60000).catch(() => null);
  if (info && info.code === 0) { try { sandboxImage = JSON.parse(info.stdout)?.config?.sandboxImage ?? null; } catch { /* optional */ } }
  return { images: parseCrictlImages(images.stdout), containerRefs: parseCrictlContainers(ps.stdout), sandboxImage };
}

export async function collectKube(t: KubeTransport, ssh: { s: SshSession; cmd: KubeCmd } | null): Promise<KubeRaw> {
  const notes: string[] = [];
  const list = async (path: string, what: string): Promise<any[]> => {
    try { return (await t.getJson(path))?.items ?? []; } catch (e) { notes.push(`Could not list ${what}: ${(e as Error).message.slice(0, 100)}`); return []; }
  };
  const [pods, jobs, replicasets, deployments, statefulsets, daemonsets, cronjobs] = await Promise.all([
    list('/api/v1/pods', 'pods'), list('/apis/batch/v1/jobs', 'jobs'), list('/apis/apps/v1/replicasets', 'ReplicaSets'),
    list('/apis/apps/v1/deployments', 'Deployments'), list('/apis/apps/v1/statefulsets', 'StatefulSets'), list('/apis/apps/v1/daemonsets', 'DaemonSets'), list('/apis/batch/v1/cronjobs', 'CronJobs'),
  ]);
  let node: KubeRaw['node'] = null;
  if (ssh) node = await readNode(ssh.s, ssh.cmd, notes).catch(e => { notes.push(`Node images are not available: ${(e as Error).message.slice(0, 120)}`); return null; });
  else notes.push('This cluster is connected by kubeconfig, so node images cannot be cleaned (the app has no shell on the node).');
  return { pods, jobs, replicasets, deployments, statefulsets, daemonsets, cronjobs, node, notes };
}

/* ---------- scan and run ---------- */
export class KubeGc {
  private cache = new Map<string, GcScan>();
  private busy = new Set<string>();
  constructor(private db: DB, private pool: SshPool, private poller: Poller, private monitor: Monitor) {}

  private host(hostId: string): HostRow {
    const h = getHost(this.db, hostId);
    if (!h) throw new ActionError('Cluster not found', 404);
    if (h.orchestrator !== 'kubernetes') throw new ActionError('This host is not a Kubernetes cluster', 409);
    if (h.status === 'offline') throw new ActionError('Cluster is offline', 409);
    return h;
  }

  private ssh(h: HostRow): { s: SshSession; cmd: KubeCmd } | null {
    if (h.conn_type === 'kubeconfig' || !isKubeCmd(h.kube_cmd)) return null;
    return { s: this.pool.get(h), cmd: h.kube_cmd };
  }

  private async build(hostId: string): Promise<{ scan: GcScan; ssh: ReturnType<KubeGc['ssh']> }> {
    const h = this.host(hostId);
    const t = await this.poller.kubeTransport(h);
    const ssh = this.ssh(h);
    const raw = await collectKube(t, ssh);
    const items = classifyKube(raw);
    const disk = ssh ? await dk.hostDisk(ssh.s).catch(() => null) : null;
    const totals = totalsOf(items);
    return { scan: { hostId, scannedAt: Date.now(), items, minContainerAgeDays: OBJECT_MIN_AGE_H / 24, totals, disk, notes: raw.notes }, ssh };
  }

  async scan(hostId: string, refresh = false): Promise<GcScan> {
    const hit = this.cache.get(hostId);
    if (hit && !refresh && Date.now() - hit.scannedAt < 5 * 60000) return hit;
    const { scan } = await this.build(hostId);
    this.cache.set(hostId, scan);
    return scan;
  }

  async run(hostId: string, picked: { kind: string; id: string }[], actor: string, p: Progress = NO_PROGRESS): Promise<string> {
    if (!picked.length) throw new ActionError('Nothing selected');
    if (picked.length > 500) throw new ActionError('Too many items selected at once (500 max)');
    if (this.busy.has(hostId)) throw new ActionError('A clean-up is already running on this cluster', 409);
    this.busy.add(hostId);
    try {
      const h = this.host(hostId);
      const t = await this.poller.kubeTransport(h);
      p.step('Re-checking what is safe to remove');
      const before = this.ssh(h) ? await dk.hostDisk(this.ssh(h)!.s).catch(() => null) : null;
      const { scan, ssh } = await this.build(hostId);
      const fresh = new Map(scan.items.map(i => [itemKey(i), i]));
      const results: GcResult[] = [];
      const todo: GcItem[] = [];
      for (const pk of picked) {
        const it = fresh.get(itemKey(pk as any));
        if (it) todo.push(it);
        else { results.push({ key: itemKey(pk as any), name: pk.id.slice(0, 60), ok: false, error: 'no longer eligible (in use, already gone, or changed)' }); p.log(`skip ${pk.kind} ${pk.id.slice(0, 60)}: no longer eligible`); }
      }
      const order: [GcItem['kind'], string][] = [['job', 'Deleting finished jobs'], ['pod', 'Deleting failed pods'], ['replicaset', 'Deleting old ReplicaSets'], ['image', 'Removing node images']];
      for (const [kind, label] of order) {
        const group = todo.filter(i => i.kind === kind);
        if (!group.length) continue;
        p.step(label);
        for (const it of group) results.push(kind === 'image' ? await this.removeImage(ssh, it, p) : await this.removeObject(t, it, p));
      }
      p.step('Measuring the result');
      const after = ssh ? await dk.hostDisk(ssh.s).catch(() => null) : null;
      if (after) this.db.prepare('UPDATE hosts SET disk_pct = ?, disk_used = ?, disk_total = ?, disk_mount = ? WHERE id = ?').run(after.pct, after.used, after.total, after.mount, hostId);
      this.cache.delete(hostId);
      await this.poller.pollHost(hostId);
      bus.changed();

      const ok = results.filter(r => r.ok).length, bad = results.filter(r => !r.ok);
      const freed = before && after ? Math.max(0, before.used - after.used) : null;
      const summary = `removed ${ok} of ${results.length} item${results.length === 1 ? '' : 's'}${freed !== null ? `, node disk used dropped by ${fmt(freed)}` : ''}${before && after ? ` (${before.pct}% to ${after.pct}%)` : ''}`;
      this.monitor.logEvent(hostId, 'action', 'cleanup', `cluster cleanup by ${actor} (${viaOf(actor)}): ${summary}${bad.length ? `; ${bad.length} failed: ${bad.map(b => `${b.name} (${b.error})`).join('; ')}`.slice(0, 300) : ''}`, {
        actor,
        category: 'cleanup',
      });
      if (!ok) throw new ActionError(`Nothing was removed. ${bad.map(b => `${b.name}: ${b.error}`).join('; ').slice(0, 300)}`, 500);
      return `Cleanup done: ${summary}${bad.length ? `. ${bad.length} item${bad.length === 1 ? '' : 's'} could not be removed, see the log.` : '.'}`;
    } finally { this.busy.delete(hostId); }
  }

  private async removeObject(t: KubeTransport, it: GcItem, p: Progress): Promise<GcResult> {
    const [ns, name] = it.id.split('/') as [string, string];
    let err: string | null = null;
    try {
      if (!DNS_RE.test(ns ?? '') || !DNS_RE.test(name ?? '')) throw new KubeError('invalid name');
      await t.deleteObject(it.kind as CleanKind, ns, name, it.uid ?? '');
    } catch (e) { err = (e as Error).message.replace(/\s+/g, ' ').slice(0, 200); }
    p.log(err ? `FAILED ${it.kind} ${it.name}: ${err}` : `deleted ${it.kind} ${it.name}`);
    return { key: itemKey(it), name: it.name, ok: !err, error: err ?? undefined };
  }

  private async removeImage(ssh: { s: SshSession; cmd: KubeCmd } | null, it: GcItem, p: Progress): Promise<GcResult> {
    let err: string | null = null;
    if (!ssh) err = 'node access is not available';
    else if (!ID_RE.test(it.id)) err = 'invalid image id';
    else {
      const r = await ssh.s.exec(`${crictlFor(ssh.cmd)} rmi ${sq(it.id)}`, 120000); // crictl refuses an image a container still uses
      if (r.code !== 0) err = ((r.stderr || r.stdout).trim().split('\n').pop() ?? 'failed').replace(/^.*rpc error: code = \w+ desc = /, '').slice(0, 200);
    }
    p.log(err ? `FAILED image ${it.name}: ${err}` : `removed image ${it.name}${it.size ? ` (${fmt(it.size)})` : ''}`);
    return { key: itemKey(it), name: it.name, ok: !err, error: err ?? undefined };
  }
}

const fmt = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} kB`);
