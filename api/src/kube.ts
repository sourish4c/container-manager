import http from 'node:http';
import https from 'node:https';
import { parse as parseYaml } from 'yaml';
import type { Desired } from './monitor.js';
import type { SshSession } from './ssh.js';
import { parseRef } from './registry.js';
import { sq } from './util.js';

export class KubeError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/* ---------- workloads we know about ---------- */
export type WorkloadKind = 'Deployment' | 'StatefulSet' | 'DaemonSet';
export const KINDS: Record<WorkloadKind, { plural: string; cli: string; scalable: boolean }> = {
  Deployment: { plural: 'deployments', cli: 'deployment', scalable: true },
  StatefulSet: { plural: 'statefulsets', cli: 'statefulset', scalable: true },
  DaemonSet: { plural: 'daemonsets', cli: 'daemonset', scalable: false },
};
export const isKind = (k: string): k is WorkloadKind => k in KINDS;
export const DNS_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/* ---------- transports ---------- */
export interface KubeTransport {
  getJson(path: string): Promise<any>;
  getText(path: string): Promise<string>;
  mergePatch(kind: WorkloadKind, ns: string, name: string, body: object): Promise<void>;
  /** A strategic merge patch: lists merge by key instead of being replaced, which is how one container's image is changed. */
  strategicPatch(kind: WorkloadKind, ns: string, name: string, body: object): Promise<void>;
  /** The live object with the pod template (a merge patch cannot tell us the pull policy). */
  getWorkload(kind: WorkloadKind, ns: string, name: string): Promise<any>;
  /** Delete one pod. Its controller (ReplicaSet, StatefulSet, DaemonSet, Job) creates a fresh one, which starts with a restart count of 0. */
  deletePod(ns: string, name: string): Promise<void>;
  /** Clean-up only: delete a finished pod, a finished job or an old ReplicaSet, provided it still has the uid we saw. */
  deleteObject(kind: CleanKind, ns: string, name: string, uid: string): Promise<void>;
}

export type CleanKind = 'pod' | 'job' | 'replicaset';
export const CLEAN_KINDS: Record<CleanKind, { api: string; cli: string }> = {
  pod: { api: '/api/v1/namespaces/{ns}/pods/{name}', cli: 'pod' },
  job: { api: '/apis/batch/v1/namespaces/{ns}/jobs/{name}', cli: 'job' },
  replicaset: { api: '/apis/apps/v1/namespaces/{ns}/replicasets/{name}', cli: 'replicaset' },
};
const UID_RE = /^[A-Za-z0-9-]{8,64}$/;
function checkClean(kind: string, ns: string, name: string, uid: string): CleanKind {
  if (!(kind in CLEAN_KINDS)) throw new KubeError('Cannot delete this kind of object');
  if (!DNS_RE.test(ns) || !DNS_RE.test(name) || !UID_RE.test(uid)) throw new KubeError('Invalid name');
  return kind as CleanKind;
}

const PATH_RE = /^\/(?:apis?\/[A-Za-z0-9/_.\-?=&%,:+]*|version)$/;
const checkPath = (p: string): string => { if (!PATH_RE.test(p)) throw new KubeError('Invalid API path'); return p; };

/** kubectl invocations we are willing to use over SSH. k3s keeps its kubeconfig readable by root only, hence the sudo variants. */
export const KUBE_CMDS = ['kubectl', 'k3s kubectl', 'sudo -n k3s kubectl', 'sudo -n kubectl'] as const;
export type KubeCmd = (typeof KUBE_CMDS)[number];
export const isKubeCmd = (c: string | null | undefined): c is KubeCmd => !!c && (KUBE_CMDS as readonly string[]).includes(c);

const clip = (s: string, n = 300) => s.trim().replace(/\s+/g, ' ').slice(0, n);

/** Owners whose controller creates a replacement when a pod is deleted. A bare pod (no owner) is gone for good. */
export const RECREATING_OWNERS = new Set(['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet', 'Job']);

export class SshKube implements KubeTransport {
  constructor(private s: SshSession, private cmd: KubeCmd) {}

  private async raw(path: string, timeout = 45000): Promise<string> {
    const r = await this.s.exec(`${this.cmd} get --raw ${sq(checkPath(path))}`, timeout);
    if (r.code !== 0) throw new KubeError(clip(r.stderr || r.stdout) || 'kubectl failed', 502);
    return r.stdout;
  }
  async getJson(path: string): Promise<any> { try { return JSON.parse(await this.raw(path)); } catch (e) { if (e instanceof KubeError) throw e; throw new KubeError('Unexpected answer from kubectl', 502); } }
  getText(path: string): Promise<string> { return this.raw(path, 30000); }
  async mergePatch(kind: WorkloadKind, ns: string, name: string, body: object): Promise<void> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(name)) throw new KubeError('Invalid name');
    const r = await this.s.exec(`${this.cmd} patch ${KINDS[kind].cli} ${sq(name)} -n ${sq(ns)} --type merge -p ${sq(JSON.stringify(body))}`, 45000);
    if (r.code !== 0) throw new KubeError(clip(r.stderr || r.stdout) || 'kubectl patch failed', 502);
  }
  async strategicPatch(kind: WorkloadKind, ns: string, name: string, body: object): Promise<void> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(name)) throw new KubeError('Invalid name');
    const r = await this.s.exec(`${this.cmd} patch ${KINDS[kind].cli} ${sq(name)} -n ${sq(ns)} --type strategic -p ${sq(JSON.stringify(body))}`, 45000);
    if (r.code !== 0) throw new KubeError(clip(r.stderr || r.stdout) || 'kubectl patch failed', 502);
  }
  async getWorkload(kind: WorkloadKind, ns: string, name: string): Promise<any> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(name)) throw new KubeError('Invalid name');
    return this.getJson(`/apis/apps/v1/namespaces/${ns}/${KINDS[kind].plural}/${name}`);
  }
  async deletePod(ns: string, name: string): Promise<void> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(name)) throw new KubeError('Invalid name');
    const r = await this.s.exec(`${this.cmd} delete pod ${sq(name)} -n ${sq(ns)} --wait=false`, 45000);
    if (r.code !== 0) throw new KubeError(clip(r.stderr || r.stdout) || 'kubectl delete failed', 502);
  }
  async deleteObject(kind: CleanKind, ns: string, name: string, uid: string): Promise<void> {
    checkClean(kind, ns, name, uid);
    const live = await this.getJson(CLEAN_KINDS[kind].api.replace('{ns}', ns).replace('{name}', name)); // gone or replaced objects fail here
    if (live?.metadata?.uid !== uid) throw new KubeError('The object was replaced since the scan', 409);
    const r = await this.s.exec(`${this.cmd} delete ${CLEAN_KINDS[kind].cli} ${sq(name)} -n ${sq(ns)} --wait=false --cascade=background`, 45000);
    if (r.code !== 0) throw new KubeError(clip(r.stderr || r.stdout) || 'kubectl delete failed', 502);
  }
}

/** Find which kubectl command works for the SSH user. Returns the command and the cluster version. */
export async function detectKubeCmd(s: SshSession): Promise<{ cmd: KubeCmd; version: string }> {
  let firstErr = '';
  for (const cmd of KUBE_CMDS) {
    try {
      const r = await s.exec(`${cmd} get --raw /version`, 20000);
      if (r.code === 0) {
        const v = JSON.parse(r.stdout) as { gitVersion?: string };
        return { cmd, version: v.gitVersion ?? 'unknown' };
      }
      const msg = clip(r.stderr || r.stdout);
      if (!firstErr && !/not found|no such file|a password is required|not allowed|command not found/i.test(msg)) firstErr = msg;
    } catch (e) { if (!firstErr) firstErr = (e as Error).message; }
  }
  throw new KubeError(firstErr || 'kubectl is not usable by this SSH user (tried kubectl, k3s kubectl and their sudo variants). Passwordless sudo or a readable kubeconfig is needed.', 502);
}

/* ---------- kubeconfig (fallback when there is no SSH) ---------- */
export interface KubeConn { server: URL; ca?: Buffer; cert?: Buffer; key?: Buffer; token?: string; basic?: string; insecure: boolean }
export const MAX_KUBECONFIG_BYTES = 200 * 1024;

const b64 = (v: unknown): Buffer | undefined => (typeof v === 'string' && v ? Buffer.from(v, 'base64') : undefined);

export function parseKubeconfig(text: string): KubeConn {
  if (typeof text !== 'string' || !text.trim()) throw new KubeError('Paste or upload a kubeconfig.');
  if (Buffer.byteLength(text) > MAX_KUBECONFIG_BYTES) throw new KubeError('Kubeconfig is too large.');
  let doc: any;
  try { doc = parseYaml(text); } catch (e) { throw new KubeError(`Kubeconfig is not valid YAML: ${clip((e as Error).message, 120)}`); }
  if (!doc || typeof doc !== 'object') throw new KubeError('Kubeconfig is empty or malformed.');
  const ctxName = doc['current-context'] ?? doc.contexts?.[0]?.name;
  const ctx = (doc.contexts ?? []).find((c: any) => c.name === ctxName)?.context ?? doc.contexts?.[0]?.context;
  if (!ctx) throw new KubeError('Kubeconfig has no context. Export it with: kubectl config view --raw --minify --flatten');
  const cluster = (doc.clusters ?? []).find((c: any) => c.name === ctx.cluster)?.cluster;
  const user = (doc.users ?? []).find((u: any) => u.name === ctx.user)?.user ?? {};
  if (!cluster?.server) throw new KubeError('Kubeconfig cluster has no server address.');
  let server: URL;
  try { server = new URL(cluster.server); } catch { throw new KubeError('Kubeconfig server address is not a valid URL.'); }
  if (server.protocol !== 'https:' && server.protocol !== 'http:') throw new KubeError('Kubeconfig server must be http(s).');
  if (user.exec || user['auth-provider']) throw new KubeError('Kubeconfigs that run a login plugin (exec or auth-provider, for example EKS or GKE) are not supported. Use a service-account token or client certificate, or connect over SSH instead.');
  if (cluster['certificate-authority'] || user['client-certificate'] || user['client-key'] || user.tokenFile) {
    throw new KubeError('The kubeconfig points at local files. Export it with the certificates embedded: kubectl config view --raw --minify --flatten');
  }
  const conn: KubeConn = {
    server, insecure: cluster['insecure-skip-tls-verify'] === true,
    ca: b64(cluster['certificate-authority-data']), cert: b64(user['client-certificate-data']), key: b64(user['client-key-data']),
    token: typeof user.token === 'string' && user.token ? user.token : undefined,
    basic: user.username && user.password ? Buffer.from(`${user.username}:${user.password}`).toString('base64') : undefined,
  };
  if ((conn.cert && !conn.key) || (!conn.cert && conn.key)) throw new KubeError('Kubeconfig has only one of client certificate and client key.');
  return conn;
}

export class ApiKube implements KubeTransport {
  constructor(private c: KubeConn, private timeoutMs = 30000) {}

  private request(method: string, path: string, body?: string, contentType?: string): Promise<string> {
    const c = this.c;
    const mod = c.server.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (c.token) headers.authorization = `Bearer ${c.token}`;
    else if (c.basic) headers.authorization = `Basic ${c.basic}`;
    if (body !== undefined) { headers['content-type'] = contentType ?? 'application/json'; headers['content-length'] = String(Buffer.byteLength(body)); }
    return new Promise((resolve, reject) => {
      const req = mod.request({
        hostname: c.server.hostname, port: c.server.port || (c.server.protocol === 'https:' ? 443 : 80), path: `${c.server.pathname.replace(/\/$/, '')}${path}`, method, headers,
        ...(c.server.protocol === 'https:' ? { ca: c.ca, cert: c.cert, key: c.key, rejectUnauthorized: !c.insecure } : {}),
        timeout: this.timeoutMs,
      }, res => {
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (d: Buffer) => { size += d.length; if (size > 64 * 1024 * 1024) { req.destroy(new KubeError('Kubernetes answer is too large', 502)); return; } chunks.push(d); });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) >= 400) {
            let msg = text;
            try { msg = (JSON.parse(text) as { message?: string }).message ?? text; } catch { /* keep raw */ }
            return reject(new KubeError(`${res.statusCode}: ${clip(msg, 200)}`, res.statusCode === 401 || res.statusCode === 403 ? 403 : 502));
          }
          resolve(text);
        });
      });
      req.on('timeout', () => req.destroy(new KubeError('Kubernetes API timed out', 504)));
      req.on('error', e => reject(e instanceof KubeError ? e : new KubeError(`Cannot reach the Kubernetes API: ${clip(e.message, 160)}`, 502)));
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
  async getJson(path: string): Promise<any> { return JSON.parse(await this.request('GET', checkPath(path))); }
  getText(path: string): Promise<string> { return this.request('GET', checkPath(path)); }
  async deletePod(ns: string, name: string): Promise<void> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(name)) throw new KubeError('Invalid name');
    await this.request('DELETE', `/api/v1/namespaces/${ns}/pods/${name}`);
  }
  async deleteObject(kind: CleanKind, ns: string, name: string, uid: string): Promise<void> {
    checkClean(kind, ns, name, uid);
    // The uid precondition makes the API server refuse the delete if the object was replaced since the scan.
    await this.request('DELETE', CLEAN_KINDS[kind].api.replace('{ns}', ns).replace('{name}', name),
      JSON.stringify({ kind: 'DeleteOptions', apiVersion: 'v1', preconditions: { uid }, propagationPolicy: 'Background' }));
  }
  async mergePatch(kind: WorkloadKind, ns: string, name: string, body: object): Promise<void> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(name)) throw new KubeError('Invalid name');
    await this.request('PATCH', `/apis/apps/v1/namespaces/${ns}/${KINDS[kind].plural}/${name}`, JSON.stringify(body), 'application/merge-patch+json');
  }
  async strategicPatch(kind: WorkloadKind, ns: string, name: string, body: object): Promise<void> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(name)) throw new KubeError('Invalid name');
    await this.request('PATCH', `/apis/apps/v1/namespaces/${ns}/${KINDS[kind].plural}/${name}`, JSON.stringify(body), 'application/strategic-merge-patch+json');
  }
  async getWorkload(kind: WorkloadKind, ns: string, name: string): Promise<any> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(name)) throw new KubeError('Invalid name');
    return this.getJson(`/apis/apps/v1/namespaces/${ns}/${KINDS[kind].plural}/${name}`);
  }
}

/* ---------- normalized model ---------- */
export interface KNode { name: string; ready: boolean; reason: string; roles: string[]; version: string; pressure: string[]; created: number }
export interface KContainer { name: string; image: string; ready: boolean; restarts: number; state: string; reason: string }
export interface KPod {
  ns: string; name: string; ownerKind: string | null; owner: string | null; node: string; phase: string;
  readyN: number; totalN: number; restarts: number; reason: string; containers: KContainer[]; created: number;
  /** From metrics-server when available: CPU in cores, memory in bytes. */
  cpu?: number; mem?: number;
}
export type WStatus = 'healthy' | 'degraded' | 'down' | 'scaled-down';
export interface KWorkload { ns: string; kind: WorkloadKind; name: string; desired: number; ready: number; updated: number; available: number; images: string[]; created: number; status: WStatus }

const ts = (s: unknown): number => { const t = Date.parse(String(s ?? '')); return Number.isFinite(t) ? t : 0; };

export function normalizeNodes(json: any): KNode[] {
  return (json?.items ?? []).map((n: any): KNode => {
    const conds: any[] = n.status?.conditions ?? [];
    const ready = conds.find(c => c.type === 'Ready');
    const labels = n.metadata?.labels ?? {};
    return {
      name: String(n.metadata?.name ?? ''), ready: ready?.status === 'True', reason: ready && ready.status !== 'True' ? String(ready.reason ?? 'NotReady') : '',
      roles: Object.keys(labels).filter(k => k.startsWith('node-role.kubernetes.io/')).map(k => k.split('/')[1] ?? '').filter(Boolean),
      version: String(n.status?.nodeInfo?.kubeletVersion ?? ''),
      pressure: conds.filter(c => /Pressure$/.test(c.type) && c.status === 'True').map(c => String(c.type)),
      created: ts(n.metadata?.creationTimestamp),
    };
  }).filter((n: KNode) => n.name);
}

/** `registry/repo` without the tag: the form both a workload's image ref and a node's stored image name share. */
export const repoKey = (ref: string): string => { const r = parseRef(ref); return `${r.registry}/${r.repo}`; };

/**
 * The digest each repository is stored under on the cluster, from `status.images[].names` (`repo@sha256:...`).
 *
 * This is the digest containerd resolved for the tag, which is the same value the registry reports as
 * `Docker-Content-Digest`, so it compares directly with a registry HEAD. A pod's `imageID` cannot be used: for a
 * multi-arch image it is the platform manifest, not the tag's index digest. Several nodes can hold different digests
 * for one repository while a rollout is in progress, and a tag-only name carries no digest, so the result is a list.
 */
export function nodeImageDigests(json: any): { repo: string; digest: string }[] {
  const out: { repo: string; digest: string }[] = [], seen = new Set<string>();
  for (const n of json?.items ?? []) {
    for (const img of n.status?.images ?? []) {
      for (const name of img.names ?? []) {
        const m = /^(.+)@(sha256:[a-f0-9]{64})$/.exec(String(name));
        if (!m) continue;
        const repo = repoKey(m[1]!);
        if (seen.has(`${repo}|${m[2]}`)) continue;
        seen.add(`${repo}|${m[2]}`);
        out.push({ repo, digest: m[2]! });
      }
    }
  }
  return out;
}

const BAD_WAITING = new Set(['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'CreateContainerError', 'InvalidImageName', 'RunContainerError']);
export const CRASH_REASONS = new Set(['CrashLoopBackOff', 'OOMKilled', 'Error', 'RunContainerError']);
export const isBadReason = (r: string): boolean => BAD_WAITING.has(r) || r === 'OOMKilled' || r === 'Evicted';

/** Strip the pod-template hash that ReplicaSets add, to find the owning Deployment. */
export const deploymentOf = (rsName: string): string => rsName.replace(/-[a-z0-9]{5,10}$/, '');

export function normalizePods(json: any): KPod[] {
  return (json?.items ?? []).map((p: any): KPod => {
    const spec: any[] = p.spec?.containers ?? [];
    const cstat: any[] = p.status?.containerStatuses ?? [];
    const containers: KContainer[] = spec.map(c => {
      const st = cstat.find(s => s.name === c.name);
      const w = st?.state?.waiting, t = st?.state?.terminated;
      return {
        name: String(c.name), image: String(c.image ?? ''), ready: !!st?.ready, restarts: Number(st?.restartCount ?? 0),
        state: st?.state?.running ? 'running' : w ? 'waiting' : t ? 'terminated' : 'unknown',
        reason: String(w?.reason ?? t?.reason ?? (st?.lastState?.terminated?.reason && !st?.ready ? st.lastState.terminated.reason : '')),
      };
    });
    let reason = String(p.status?.reason ?? p.status?.phase ?? '');
    const initWait = (p.status?.initContainerStatuses ?? []).find((s: any) => s.state?.waiting?.reason && s.state.waiting.reason !== 'PodInitializing');
    if (initWait) reason = `Init:${initWait.state.waiting.reason}`;
    else {
      const bad = containers.find(c => c.reason && c.state !== 'running');
      if (bad) reason = bad.reason;
    }
    if (p.metadata?.deletionTimestamp) reason = 'Terminating';
    const o = (p.metadata?.ownerReferences ?? [])[0];
    let ownerKind: string | null = o?.kind ?? null, owner: string | null = o?.name ?? null;
    if (ownerKind === 'ReplicaSet' && owner) { ownerKind = 'Deployment'; owner = deploymentOf(owner); }
    return {
      ns: String(p.metadata?.namespace ?? ''), name: String(p.metadata?.name ?? ''), ownerKind, owner, node: String(p.spec?.nodeName ?? ''),
      phase: String(p.status?.phase ?? ''), readyN: containers.filter(c => c.ready).length, totalN: containers.length,
      restarts: containers.reduce((a, c) => a + c.restarts, 0), reason, containers, created: ts(p.metadata?.creationTimestamp),
    };
  }).filter((p: KPod) => p.name);
}

export function workloadStatus(desired: number, ready: number): WStatus {
  if (desired <= 0) return 'scaled-down';
  if (ready >= desired) return 'healthy';
  return ready === 0 ? 'down' : 'degraded';
}

export function normalizeWorkloads(kind: WorkloadKind, json: any): KWorkload[] {
  return (json?.items ?? []).map((w: any): KWorkload => {
    const st = w.status ?? {};
    const ds = kind === 'DaemonSet';
    const desired = Number(ds ? st.desiredNumberScheduled ?? 0 : w.spec?.replicas ?? 1);
    const ready = Number(ds ? st.numberReady ?? 0 : st.readyReplicas ?? 0);
    return {
      ns: String(w.metadata?.namespace ?? ''), kind, name: String(w.metadata?.name ?? ''), desired, ready,
      updated: Number(ds ? st.updatedNumberScheduled ?? 0 : st.updatedReplicas ?? 0), available: Number(ds ? st.numberAvailable ?? 0 : st.availableReplicas ?? 0),
      images: [...new Set<string>((w.spec?.template?.spec?.containers ?? []).map((c: any) => String(c.image ?? '')))].filter(Boolean),
      created: ts(w.metadata?.creationTimestamp), status: workloadStatus(desired, ready),
    };
  }).filter((w: KWorkload) => w.name);
}

/* ---------- applying an image update ---------- */
export interface TemplateContainer { name: string; image: string; pullPolicy: string }

/** The containers of a live workload's pod template, with the policy the kubelet will actually use. */
export function templateContainers(workload: any): TemplateContainer[] {
  return (workload?.spec?.template?.spec?.containers ?? []).map((c: any) => {
    const image = String(c?.image ?? '');
    const tag = parseRef(image).tag;
    return { name: String(c?.name ?? ''), image, pullPolicy: String(c?.imagePullPolicy ?? (tag === 'latest' ? 'Always' : 'IfNotPresent')) };
  }).filter((c: TemplateContainer) => c.name && c.image);
}

/**
 * How a newer image actually reaches a workload.
 *
 * A rollout restart recreates the pods, but the kubelet only re-pulls when the reference has no digest and the policy is
 * Always (the default for `:latest`). Otherwise the node keeps serving its cached layers for that tag, so the image string
 * itself has to change: the new digest is pinned in the template (`repo:tag@sha256:...`), which works under any policy and
 * leaves the tag readable. A workload scaled to 0 has no pod to re-pull, so it is pinned as well: the image is fetched
 * when it scales up.
 */
export function updateStrategy(c: TemplateContainer, replicas: number): 'restart' | 'pin' {
  const r = parseRef(c.image);
  if (r.digest) return 'pin';
  if (replicas <= 0) return 'pin';
  return c.pullPolicy === 'Always' ? 'restart' : 'pin';
}

/** `repo:tag@sha256:...` for a container, dropping any digest the reference already carries (a second one is not a valid
 *  image name; the kubelet answers InvalidImageName and the old pod keeps serving). */
export function pinnedImage(image: string, digest: string): string {
  const at = image.indexOf('@');
  return `${at >= 0 ? image.slice(0, at) : image}@${digest}`;
}

/** The strategic merge patch that pins one container's new digest, keeping its tag in front of the digest. */
export function pinImagePatch(container: TemplateContainer, digest: string): object {
  return { spec: { template: { spec: { containers: [{ name: container.name, image: pinnedImage(container.image, digest) }] } } } };
}

/**
 * Where a rollout stands, from the workload's own status.
 *
 * The old pods must be gone, not just outnumbered: a pod that cannot start (an unparseable image name, a failed pull) leaves
 * the previous replica serving, and a check that only looked at ready pods would call that a finished rollout. So the total
 * replica count has to be back down to the desired one, nothing may be unavailable, and the generation must have been seen.
 */
export function rolloutState(kind: WorkloadKind, live: any): { done: boolean; ready: number; desired: number } {
  const st = live?.status ?? {};
  if (kind === 'DaemonSet') {
    const desired = Number(st.desiredNumberScheduled ?? 0), ready = Number(st.numberReady ?? 0), updated = Number(st.updatedNumberScheduled ?? 0);
    const extra = Number(st.numberUnavailable ?? 0) === 0;
    return { done: desired > 0 && ready >= desired && updated >= desired && extra, ready, desired };
  }
  const desired = Number(live?.spec?.replicas ?? 0), ready = Number(st.readyReplicas ?? 0), updated = Number(st.updatedReplicas ?? 0);
  const total = Number(st.replicas ?? 0), unavailable = Number(st.unavailableReplicas ?? 0);
  // observedGeneration lags while the controller is still working through the change, so it has to catch up too.
  const seen = Number(st.observedGeneration ?? 0) >= Number(live?.metadata?.generation ?? 0);
  return { done: seen && updated >= desired && ready >= desired && total === desired && unavailable === 0, ready, desired };
}

/* ---------- usage from metrics-server ---------- */
/** "250m" -> 0.25 cores, "1500000n" -> 0.0015, "2" -> 2. */
export function parseCpu(q: unknown): number {
  const m = /^(\d+(?:\.\d+)?)(n|u|m)?$/.exec(String(q ?? '').trim());
  if (!m) return 0;
  const div: Record<string, number> = { n: 1e9, u: 1e6, m: 1e3 };
  return Number(m[1]) / (div[m[2] ?? ''] ?? 1);
}
/** "8126792Ki" -> bytes. Binary (Ki, Mi, Gi, Ti) and decimal (k, M, G, T) suffixes, or plain bytes. */
export function parseMem(q: unknown): number {
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(String(q ?? '').trim());
  if (!m) return 0;
  const f: Record<string, number> = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, k: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  return Number(m[1]) * (f[m[2] ?? ''] ?? 1);
}
/** Cluster CPU and memory use in percent: summed node usage over summed allocatable. Null when metrics-server has nothing. */
export function clusterUsage(nodesJson: any, metricsJson: any): { cpu: number; mem: number } | null {
  const alloc = (nodesJson?.items ?? []).map((n: any) => ({ cpu: parseCpu(n.status?.allocatable?.cpu), mem: parseMem(n.status?.allocatable?.memory) }));
  const used = (metricsJson?.items ?? []).map((n: any) => ({ cpu: parseCpu(n.usage?.cpu), mem: parseMem(n.usage?.memory) }));
  const ac = alloc.reduce((a: number, n: any) => a + n.cpu, 0), am = alloc.reduce((a: number, n: any) => a + n.mem, 0);
  if (!used.length || !ac || !am) return null;
  const uc = used.reduce((a: number, n: any) => a + n.cpu, 0), um = used.reduce((a: number, n: any) => a + n.mem, 0);
  return { cpu: Math.min(100, Math.round((uc / ac) * 100)), mem: Math.min(100, Math.round((um / am) * 100)) };
}

/** Per-pod CPU (cores) and memory (bytes) from `metrics.k8s.io/v1beta1/pods`, keyed by namespace/name. */
export function podUsage(metricsJson: any): Map<string, { cpu: number; mem: number }> {
  const out = new Map<string, { cpu: number; mem: number }>();
  for (const p of metricsJson?.items ?? []) {
    const cs: any[] = p.containers ?? [];
    out.set(`${p.metadata?.namespace}/${p.metadata?.name}`, { cpu: cs.reduce((a, c) => a + parseCpu(c.usage?.cpu), 0), mem: cs.reduce((a, c) => a + parseMem(c.usage?.memory), 0) });
  }
  return out;
}

export const nodeBad = (n: { ready: boolean; pressure: string[] }): boolean => !n.ready || n.pressure.length > 0;
export const podBad = (p: { reason: string; ownerKind: string | null }): boolean => isBadReason(p.reason) && (p.ownerKind === null || p.ownerKind === 'Job');

/* ---------- alert rules ---------- */
export const KUBE_GRACE_MS = 3 * 60000;
export interface KubeRows {
  hostId: string; hostName: string;
  nodes: (KNode & { badSince: number | null })[];
  workloads: (KWorkload & { badSince: number | null })[];
  pods: (KPod & { badSince: number | null })[];
}

/** Incidents Kubernetes state should have open now. Rollouts and flapping are absorbed by a grace period. */
export function computeKubeDesired(k: KubeRows, now: number, graceMs = KUBE_GRACE_MS): Desired[] {
  const out: Desired[] = [];
  const base = { hostId: k.hostId, hostName: k.hostName, rule: 'kube' as const, noLogs: true };
  const old = (since: number | null) => since !== null && now - since >= graceMs;

  for (const n of k.nodes) {
    if (!old(n.badSince)) continue;
    if (!n.ready) out.push({ ...base, key: `knode|${k.hostId}|${n.name}`, severity: 'critical', type: 'Node not ready', target: n.name, stack: null, summary: `Node ${n.name} is not Ready${n.reason ? ` (${n.reason})` : ''}.` });
    else out.push({ ...base, key: `knode-pressure|${k.hostId}|${n.name}`, severity: 'warning', type: 'Node under pressure', target: n.name, stack: null, summary: `Node ${n.name} reports ${n.pressure.join(', ')}.` });
  }

  const podsByOwner = new Map<string, (KPod & { badSince: number | null })[]>();
  for (const p of k.pods) {
    if (!p.owner) continue;
    const key = `${p.ns}/${p.ownerKind}/${p.owner}`;
    (podsByOwner.get(key) ?? podsByOwner.set(key, []).get(key)!).push(p);
  }
  for (const w of k.workloads) {
    if ((w.status !== 'down' && w.status !== 'degraded') || !old(w.badSince)) continue;
    const pods = (podsByOwner.get(`${w.ns}/${w.kind}/${w.name}`) ?? []).filter(p => p.readyN < p.totalN || p.reason !== 'Running');
    const detail = pods.slice(0, 3).map(p => `${p.name} ${p.reason || p.phase}${p.restarts ? ` (restarts ${p.restarts})` : ''}`).join('; ');
    const down = w.status === 'down';
    out.push({
      ...base, key: `kwl|${k.hostId}|${w.ns}|${w.kind}|${w.name}`, severity: down ? 'critical' : 'warning', type: down ? 'Workload down' : 'Workload degraded',
      target: `${w.ns}/${w.name}`, stack: w.ns, summary: `${w.kind} ${w.name}: ${w.ready} of ${w.desired} ready.${detail ? ` ${detail}.` : ''}`,
    });
  }
  for (const p of k.pods) {
    if (!podBad(p) || !old(p.badSince)) continue;
    out.push({
      ...base, key: `kpod|${k.hostId}|${p.ns}|${p.name}`, severity: CRASH_REASONS.has(p.reason) ? 'critical' : 'warning', type: 'Pod failing',
      target: `${p.ns}/${p.name}`, stack: p.ns, summary: `Pod ${p.name} is ${p.reason}${p.restarts ? ` (restarts ${p.restarts})` : ''}${p.ownerKind ? ` (${p.ownerKind} ${p.owner})` : ''}.`,
    });
  }
  return out;
}
