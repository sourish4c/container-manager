import { config } from './config.js';
import type { DB } from './db.js';
import * as dk from './docker.js';
import type { Monitor } from './monitor.js';
import { bus } from './bus.js';
import { decrypt } from './crypto.js';
import { ApiKube, clusterUsage, podUsage, detectKubeCmd, isKubeCmd, nodeImageDigests, normalizeNodes, normalizePods, normalizeWorkloads, nodeBad, parseKubeconfig, podBad, SshKube, type KNode, type KPod, type KubeCmd, type KubeTransport, type KWorkload } from './kube.js';
import { purgeMutes } from './mutes.js';
import type { HostRow, SshPool, SshSession, StreamHandle } from './ssh.js';
import type { History } from './history.js';

const MAX_BACKOFF_SEC = 300;
const OFFLINE_AFTER = 3;
const SKIP_RECHECK_SEC = 300;
const STATS_EVERY_MS = 55000; // history stores one sample a minute, so sampling docker stats more often is wasted work
const NETWORKS_EVERY_MS = 5 * 60000; // networks change when a stack is created or removed, not between polls
const MAX_CONCURRENT_POLLS = 5; // cap on simultaneous host polls (each may open an SSH session)
const CONNECTED_POLL_SEC = 60; // docker events push changes while the stream is up, so full polls can be rarer

export const getHost = (db: DB, id: string): HostRow | undefined => db.prepare('SELECT * FROM hosts WHERE id = ?').get(id) as HostRow | undefined;

export class Poller {
  private statsAt = new Map<string, number>();
  private dfAt = new Map<string, number>();
  private netAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight = new Set<string>();
  private pendingPolls = new Set<Promise<void>>();
  private watcherRuns = new Set<Promise<void>>();
  private detectedAt = new Map<string, number>();
  private watchers = new Map<string, { handle?: StreamHandle; retry?: NodeJS.Timeout; stopped: boolean; since: number; fails: number; connected: boolean; seen: Set<string> }>();

  constructor(private db: DB, private pool: SshPool, private monitor: Monitor, private history?: History) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => this.tick(), 2000);
    this.timer.unref?.();
    this.tick();
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), 6 * 3600 * 1000);
    this.pruneTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = null;
    for (const id of [...this.watchers.keys()]) this.stopWatcher(id);
  }

  /** Wait for in-flight host polls and stopped watcher loops (used by graceful shutdown). */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.pendingPolls, ...this.watcherRuns]);
  }

  /** Next poll delay with +-10% jitter; slower while the docker events stream is connected. */
  private nextInterval(hostId: string): number {
    const sec = this.streamConnected(hostId) ? Math.max(config.pollIntervalSec, CONNECTED_POLL_SEC) : config.pollIntervalSec;
    return Math.round(sec * 1000 * (0.9 + Math.random() * 0.2));
  }

  streamConnected(hostId: string): boolean { return this.watchers.get(hostId)?.connected ?? false; }

  pollSoon(hostId: string, delayMs = 1000): void {
    this.db.prepare('UPDATE hosts SET next_poll_at = MIN(COALESCE(next_poll_at, ?), ?) WHERE id = ?').run(Date.now() + delayMs, Date.now() + delayMs, hostId);
  }

  forget(hostId: string): void { this.stopWatcher(hostId); this.detectedAt.delete(hostId); this.statsAt.delete(hostId); this.dfAt.delete(hostId); this.netAt.delete(hostId); this.apiClients.delete(hostId); this.pool.drop(hostId); }

  private tick(): void {
    if (this.stopped) return;
    // Oldest-due first, at most MAX_CONCURRENT_POLLS at a time so a burst of due hosts does not open a burst of SSH handshakes. The rest stay due and start on a later tick.
    const due = this.db.prepare('SELECT id FROM hosts WHERE next_poll_at IS NULL OR next_poll_at <= ? ORDER BY COALESCE(next_poll_at, 0)').all(Date.now()) as { id: string }[];
    for (const { id } of due) {
      if (this.inFlight.size >= MAX_CONCURRENT_POLLS) break;
      if (!this.inFlight.has(id)) void this.pollHost(id);
    }
  }

  async pollHost(id: string): Promise<void> {
    if (this.stopped || this.inFlight.has(id)) return;
    this.inFlight.add(id);
    const work = this.pollHostOnce(id).finally(() => {
      this.inFlight.delete(id);
      this.monitor.schedule();
      bus.changed();
    });
    this.pendingPolls.add(work);
    try { await work; } finally { this.pendingPolls.delete(work); }
  }

  private async pollHostOnce(id: string): Promise<void> {
    const h0 = getHost(this.db, id);
    if (!h0) return;
    const finish = (_ok: boolean, _err?: string) => { /* poll outcomes live on the host row (status, last_error) */ };
    try {
      if (h0.conn_type === 'kubeconfig') { await this.pollKube(h0, null); return; }
      const s = this.pool.get(h0);
      const lastDetect = this.detectedAt.get(id) ?? 0;
      let compose = h0.compose_binary, version = h0.docker_version, orch = h0.orchestrator;
      let rootDir: string | null = null;
      if (!lastDetect || Date.now() - lastDetect > 10 * 60000 || h0.status !== 'online') {
        const d = await dk.detect(s);
        this.detectedAt.set(id, Date.now());
        compose = d.compose; version = d.version; orch = d.orchestrator; rootDir = d.rootDir ?? null;
        if (!d.ok && d.orchestrator !== 'kubernetes') {
          const skipped = d.orchestrator !== 'docker';
          this.stopWatcher(id);
          this.pool.drop(id); // a long-lived session keeps stale group membership: reconnect so a fixed docker group is picked up
          this.db.prepare('DELETE FROM containers WHERE host_id = ?').run(id);
          this.db.prepare(`UPDATE hosts SET status = ?, orchestrator = ?, docker_version = ?, compose_binary = ?, consecutive_failures = 0, last_error = ?, last_polled_at = ?, next_poll_at = ? WHERE id = ?`)
            .run(skipped ? 'online' : 'error', d.orchestrator, d.version, d.compose, d.error ?? null, Date.now(), Date.now() + (skipped ? SKIP_RECHECK_SEC : 60) * 1000, id);
          finish(skipped, d.error);
          this.monitor.schedule(); bus.changed();
          return;
        }
      }
      if (orch === 'kubernetes') { await this.pollKube(h0, s); return; }
      const wantStats = Date.now() - (this.statsAt.get(id) ?? 0) >= STATS_EVERY_MS;
      const wantDf = Date.now() - (this.dfAt.get(id) ?? 0) >= 10 * 60000; // `docker system df` walks every image and volume, so it runs rarely
      const wantNet = Date.now() - (this.netAt.get(id) ?? 0) >= NETWORKS_EVERY_MS;
      const [snaps, stats, load, disk, ddf, nets] = await Promise.all([
        dk.listContainers(s),
        wantStats ? dk.stats(s).catch(() => new Map<string, dk.Stat>()) : Promise.resolve(new Map<string, dk.Stat>()),
        wantStats ? dk.hostLoad(s).catch(() => null) : Promise.resolve(null),
        wantStats ? dk.hostDisk(s, rootDir ?? h0.docker_root).catch(() => null) : Promise.resolve(null),
        wantDf ? dk.dockerDf(s).catch(() => null) : Promise.resolve(null),
        wantNet ? dk.listNetworks(s).catch(() => null) : Promise.resolve(null),
      ]);
      if (wantDf) this.dfAt.set(id, Date.now());
      if (wantNet && nets) { this.netAt.set(id, Date.now()); this.applyNetworks(id, nets); }
      if (wantStats) this.statsAt.set(id, Date.now());
      this.apply(h0, snaps, stats);
      if (load) this.history?.record('h', id, load.cpu, load.mem);
      this.db.prepare(`UPDATE hosts SET status = 'online', orchestrator = ?, docker_version = ?, compose_binary = ?, consecutive_failures = 0, last_error = NULL,
        last_polled_at = ?, next_poll_at = ?, host_cpu = ?, host_mem = ?, docker_root = COALESCE(?, docker_root),
        disk_pct = COALESCE(?, disk_pct), disk_used = COALESCE(?, disk_used), disk_total = COALESCE(?, disk_total), disk_mount = COALESCE(?, disk_mount), docker_df = COALESCE(?, docker_df) WHERE id = ?`)
        .run(orch, version, compose, Date.now(), Date.now() + this.nextInterval(id), wantStats ? load?.cpu ?? null : h0.host_cpu, wantStats ? load?.mem ?? null : h0.host_mem, rootDir,
          disk?.pct ?? null, disk?.used ?? null, disk?.total ?? null, disk?.mount ?? null, ddf ? JSON.stringify(ddf) : null, id);
      if (h0.onboard_cmd) this.db.prepare('UPDATE hosts SET onboard_token_hash = NULL, onboard_cmd = NULL WHERE id = ?').run(id); // onboarding finished
      if (!this.stopped) this.ensureWatcher(id);
      finish(true);
    } catch (e) {
      const msg = (e as Error).message || 'unknown error';
      const fails = h0.consecutive_failures + 1;
      const backoff = Math.min(config.pollIntervalSec * 2 ** (fails - 1), MAX_BACKOFF_SEC);
      this.detectedAt.delete(id);
      this.db.prepare('UPDATE hosts SET consecutive_failures = ?, last_error = ?, last_polled_at = ?, next_poll_at = ?, status = ? WHERE id = ?')
        .run(fails, `${msg} (retry in ${backoff}s)`, Date.now(), Date.now() + backoff * 1000, fails >= OFFLINE_AFTER ? 'offline' : h0.status === 'unknown' ? 'unknown' : h0.status, id);
      if (fails >= OFFLINE_AFTER) this.stopWatcher(id);
      this.pool.drop(id);
      finish(false, msg);
    }
  }

  /* ---- kubernetes ---- */
  private apiClients = new Map<string, { key: string; client: ApiKube }>();

  /** Transport for a cluster host: its kubeconfig (API) or kubectl over its SSH session. */
  async kubeTransport(h: HostRow, s?: SshSession | null): Promise<KubeTransport> {
    if (h.conn_type === 'kubeconfig') {
      if (!h.secret_enc) throw new Error('No kubeconfig stored for this cluster');
      const hit = this.apiClients.get(h.id);
      if (hit && hit.key === h.secret_enc) return hit.client;
      const client = new ApiKube(parseKubeconfig(decrypt(h.secret_enc)));
      this.apiClients.set(h.id, { key: h.secret_enc, client });
      return client;
    }
    const ses = s ?? this.pool.get(h);
    let cmd: KubeCmd;
    if (isKubeCmd(h.kube_cmd)) cmd = h.kube_cmd;
    else {
      cmd = (await detectKubeCmd(ses)).cmd;
      this.db.prepare('UPDATE hosts SET kube_cmd = ? WHERE id = ?').run(cmd, h.id);
    }
    return new SshKube(ses, cmd);
  }

  private async pollKube(h: HostRow, s: SshSession | null): Promise<void> {
    let nodes: KNode[], pods: KPod[], workloads: KWorkload[], usage: { cpu: number; mem: number } | null = null;
    let disk: dk.DiskInfo | null = null, images: { repo: string; digest: string }[] = [];
    try {
      const t = await this.kubeTransport(h, s);
      const [n, p, d, st, ds, metrics, podMetrics] = await Promise.all([
        t.getJson('/api/v1/nodes'), t.getJson('/api/v1/pods'),
        t.getJson('/apis/apps/v1/deployments'), t.getJson('/apis/apps/v1/statefulsets'), t.getJson('/apis/apps/v1/daemonsets'),
        t.getJson('/apis/metrics.k8s.io/v1beta1/nodes').catch(() => null), // optional: needs metrics-server and permission
        t.getJson('/apis/metrics.k8s.io/v1beta1/pods').catch(() => null),
      ]);
      usage = clusterUsage(n, metrics);
      nodes = normalizeNodes(n); pods = normalizePods(p); images = nodeImageDigests(n);
      const pu = podUsage(podMetrics);
      for (const pod of pods) { const u = pu.get(`${pod.ns}/${pod.name}`); pod.cpu = u?.cpu ?? 0; pod.mem = u?.mem ?? 0; }
      if (s && Date.now() - (this.statsAt.get(h.id) ?? 0) >= STATS_EVERY_MS) { disk = await dk.hostDisk(s).catch(() => null); this.statsAt.set(h.id, Date.now()); }
      workloads = [...normalizeWorkloads('Deployment', d), ...normalizeWorkloads('StatefulSet', st), ...normalizeWorkloads('DaemonSet', ds)];
    } catch (e) {
      if (h.conn_type !== 'kubeconfig') this.db.prepare('UPDATE hosts SET kube_cmd = NULL WHERE id = ?').run(h.id); // re-detect next time
      throw e;
    }
    this.applyKube(h, nodes, workloads, pods, images);
    const sec = Math.max(config.pollIntervalSec, 30);
    this.db.prepare(`UPDATE hosts SET status = 'online', orchestrator = 'kubernetes', docker_version = ?, compose_binary = NULL, consecutive_failures = 0, last_error = NULL,
      last_polled_at = ?, next_poll_at = ?, host_cpu = ?, host_mem = ?,
      disk_pct = COALESCE(?, disk_pct), disk_used = COALESCE(?, disk_used), disk_total = COALESCE(?, disk_total), disk_mount = COALESCE(?, disk_mount) WHERE id = ?`)
      .run(nodes[0]?.version ?? null, Date.now(), Date.now() + Math.round(sec * 1000 * (0.9 + Math.random() * 0.2)), usage?.cpu ?? null, usage?.mem ?? null,
        disk?.pct ?? null, disk?.used ?? null, disk?.total ?? null, disk?.mount ?? null, h.id);
    if (usage) this.history?.record('h', h.id, usage.cpu, usage.mem);
  }

  /** Replace the stored snapshot, remembering since when each object has been unhealthy (alerts use a grace period). */
  private applyKube(h: HostRow, nodes: KNode[], workloads: KWorkload[], pods: KPod[], images: { repo: string; digest: string }[]): void {
    const now = Date.now();
    const since = (table: string, keyCols: string) => new Map((this.db.prepare(`SELECT ${keyCols} k, bad_since b FROM ${table} WHERE host_id = ? AND bad_since IS NOT NULL`).all(h.id) as { k: string; b: number }[]).map(r => [r.k, r.b]));
    const nPrev = since('kube_nodes', 'name'), wPrev = since('kube_workloads', "ns || '/' || kind || '/' || name"), pPrev = since('kube_pods', "ns || '/' || name");
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM kube_nodes WHERE host_id = ?').run(h.id);
      this.db.prepare('DELETE FROM kube_workloads WHERE host_id = ?').run(h.id);
      this.db.prepare('DELETE FROM kube_pods WHERE host_id = ?').run(h.id);
      this.db.prepare('DELETE FROM kube_images WHERE host_id = ?').run(h.id);
      const iI = this.db.prepare('INSERT OR REPLACE INTO kube_images(host_id, repo, digest) VALUES(?,?,?)');
      for (const i of images) iI.run(h.id, i.repo, i.digest);
      const iN = this.db.prepare('INSERT INTO kube_nodes(host_id, name, ready, reason, roles, version, pressure, created, bad_since) VALUES(?,?,?,?,?,?,?,?,?)');
      for (const n of nodes) iN.run(h.id, n.name, n.ready ? 1 : 0, n.reason, JSON.stringify(n.roles), n.version, JSON.stringify(n.pressure), n.created, nodeBad(n) ? nPrev.get(n.name) ?? now : null);
      const iW = this.db.prepare('INSERT INTO kube_workloads(host_id, ns, kind, name, desired, ready, updated, available, images, created, status, bad_since) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
      for (const w of workloads) iW.run(h.id, w.ns, w.kind, w.name, w.desired, w.ready, w.updated, w.available, JSON.stringify(w.images), w.created, w.status, w.status === 'down' || w.status === 'degraded' ? wPrev.get(`${w.ns}/${w.kind}/${w.name}`) ?? now : null);
      const iP = this.db.prepare('INSERT INTO kube_pods(host_id, ns, name, owner_kind, owner, node, phase, ready_n, total_n, restarts, reason, containers, created, bad_since, cpu, mem) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
      for (const p of pods) iP.run(h.id, p.ns, p.name, p.ownerKind, p.owner, p.node, p.phase, p.readyN, p.totalN, p.restarts, p.reason, JSON.stringify(p.containers), p.created, podBad(p) ? pPrev.get(`${p.ns}/${p.name}`) ?? now : null, p.cpu ?? 0, Math.round(p.mem ?? 0));
    });
    tx();
  }

  /** Replace a host's network snapshot. Runs every five minutes, so it is a plain delete-and-insert. */
  private applyNetworks(hostId: string, nets: dk.NetworkSnapshot[]): void {
    const at = Date.now();
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM networks WHERE host_id = ?').run(hostId);
      const ins = this.db.prepare(`INSERT INTO networks(id, host_id, network_id, name, driver, scope, created, subnets, internal, attachable, ingress, ipv6, compose_project, scanned_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const n of nets) {
        ins.run(`${hostId}/${n.id}`, hostId, n.id, n.name, n.driver, n.scope, n.created, JSON.stringify(n.subnets),
          n.internal ? 1 : 0, n.attachable ? 1 : 0, n.ingress ? 1 : 0, n.ipv6 ? 1 : 0, n.composeProject, at);
      }
    });
    tx();
  }

  private apply(h: HostRow, snaps: dk.Snapshot[], stats: Map<string, dk.Stat>): void {
    const now = Date.now();
    const prevRows = this.db.prepare('SELECT * FROM containers WHERE host_id = ?').all(h.id) as any[];
    const prevById = new Map(prevRows.map(r => [r.container_id, r]));
    const seen = new Set<string>();
    const upsert = this.db.prepare(`INSERT INTO containers(id, host_id, container_id, name, image, image_id, state, status_text, health, exit_code, oom_killed, restart_count, restart_policy,
        started_at, finished_at, created_at_docker, ports, port_map, volumes, networks, stack, service, working_dir, config_files, cpu, mem_bytes, mem_limit, last_running_at, manual_stop, updated_at)
      VALUES(@id,@host_id,@container_id,@name,@image,@image_id,@state,@status_text,@health,@exit_code,@oom_killed,@restart_count,@restart_policy,
        @started_at,@finished_at,@created_at_docker,@ports,@port_map,@volumes,@networks,@stack,@service,@working_dir,@config_files,@cpu,@mem_bytes,@mem_limit,@last_running_at,@manual_stop,@updated_at)
      ON CONFLICT(host_id, container_id) DO UPDATE SET name=excluded.name, image=excluded.image, image_id=excluded.image_id, state=excluded.state, status_text=excluded.status_text,
        health=excluded.health, exit_code=excluded.exit_code, oom_killed=excluded.oom_killed, restart_count=excluded.restart_count, restart_policy=excluded.restart_policy,
        started_at=excluded.started_at, finished_at=excluded.finished_at, ports=excluded.ports, port_map=excluded.port_map, volumes=excluded.volumes, networks=excluded.networks, stack=excluded.stack,
        service=excluded.service, working_dir=excluded.working_dir, config_files=excluded.config_files, cpu=excluded.cpu, mem_bytes=excluded.mem_bytes, mem_limit=excluded.mem_limit,
        last_running_at=excluded.last_running_at, manual_stop=excluded.manual_stop, updated_at=excluded.updated_at`);
    const notices: [string, string][] = [];
    const tx = this.db.transaction(() => {
      for (const s of snaps) {
        seen.add(s.containerId);
        const prev = prevById.get(s.containerId);
        const st = stats.get(s.containerId.slice(0, 12));
        const running = s.state === 'running';
        const id = `${h.id}/${s.containerId.slice(0, 12)}`;
        let manualStop = prev?.manual_stop ?? 0;
        if (running) manualStop = 0;
        if (prev && prev.state === 'running' && !running && s.state !== 'restarting' && !this.streamConnected(h.id) && !this.monitor.isExpected(h.id, s.name)) {
          this.monitor.logEvent(h.id, 'die', s.name, `exit ${s.exitCode}${s.oomKilled ? ' (OOM)' : ''} (seen by poll)`);
        }
        if (prev && s.restartCount > prev.restart_count && !this.monitor.isExpected(h.id, s.name)) {
          if (!this.streamConnected(h.id)) this.monitor.logEvent(h.id, 'die', s.name, `exit ${s.exitCode}, restart count ${s.restartCount} (seen by poll)`);
          notices.push([s.name, `Restarted by Docker (restart count ${s.restartCount}).`]);
        }
        upsert.run({
          id, host_id: h.id, container_id: s.containerId, name: s.name, image: s.image, image_id: s.imageId, state: s.state, status_text: s.statusText,
          health: s.health, exit_code: s.exitCode, oom_killed: s.oomKilled ? 1 : 0, restart_count: s.restartCount, restart_policy: s.restartPolicy,
          started_at: s.startedAt, finished_at: s.finishedAt, created_at_docker: s.createdAt, ports: JSON.stringify(s.ports), port_map: JSON.stringify(s.portMap ?? []), volumes: JSON.stringify(s.volumes),
          networks: JSON.stringify(s.networks), stack: s.stack, service: s.service, working_dir: s.workingDir, config_files: s.configFiles,
          cpu: st?.cpu ?? (running ? prev?.cpu ?? 0 : 0), mem_bytes: st?.memBytes ?? (running ? prev?.mem_bytes ?? 0 : 0), mem_limit: st?.memLimit ?? (running ? prev?.mem_limit ?? 0 : 0),
          last_running_at: running ? now : prev?.last_running_at ?? null, manual_stop: manualStop, updated_at: now,
        });
        if (st) this.history?.record('c', `${h.id}/${s.name}`, st.cpu, st.memBytes, now);
      }
      for (const r of prevRows) if (!seen.has(r.container_id)) this.db.prepare('DELETE FROM containers WHERE id = ?').run(r.id);
    });
    tx();
    for (const [name, summary] of notices) void this.monitor.noticeRestarted(h.id, h.name, name, summary);
  }

  /* ---- docker events watchers ---- */
  private ensureWatcher(hostId: string): void {
    if (this.stopped) return;
    const w = this.watchers.get(hostId);
    if (w && !w.stopped) return;
    this.watchers.set(hostId, { stopped: false, since: Math.floor(Date.now() / 1000), fails: 0, connected: false, seen: new Set() });
    this.trackWatcher(hostId);
  }

  private trackWatcher(hostId: string): void {
    const run = this.runWatcher(hostId);
    this.watcherRuns.add(run);
    void run.then(() => this.watcherRuns.delete(run), () => this.watcherRuns.delete(run));
  }

  private stopWatcher(hostId: string): void {
    const w = this.watchers.get(hostId);
    if (!w) return;
    w.stopped = true; w.connected = false;
    if (w.retry) clearTimeout(w.retry);
    w.retry = undefined;
    try { w.handle?.close(); } catch { /* ignore */ }
    this.watchers.delete(hostId);
  }

  private async runWatcher(hostId: string): Promise<void> {
    const w = this.watchers.get(hostId);
    if (!w || w.stopped) return;
    const h = getHost(this.db, hostId);
    if (!h) return this.stopWatcher(hostId);
    let ended = false;
    const done = new Promise<void>(resolve => {
      dk.eventsStream(this.pool.get(h), w.since, e => {
        // `--since` is inclusive: after a reconnect the last second is replayed, so remember what we saw in it.
        const sec = Math.floor(e.time);
        const key = `${e.time}|${e.id}|${e.action}|${e.detail}`;
        if (sec < w.since || (sec === w.since && w.seen.has(key))) return;
        if (sec > w.since) { w.since = sec; w.seen.clear(); }
        w.seen.add(key);
        w.connected = true; w.fails = 0;
        this.monitor.onDockerEvent({ id: h.id, name: h.name }, e);
        if (['die', 'start', 'restart', 'oom', 'health_status'].includes(e.action)) this.pollSoon(h.id, 1500);
      }, () => { ended = true; resolve(); }).then(handle => {
        if (w.stopped) { try { handle.close(); } catch { /* ignore */ } if (!ended) { ended = true; resolve(); } return; }
        w.handle = handle; if (!ended) w.connected = true;
      }).catch(() => resolve());
    });
    await done;
    w.connected = false;
    if (w.stopped) return;
    w.fails++;
    const delay = Math.min(5000 * 2 ** Math.min(w.fails, 5), 60000);
    w.retry = setTimeout(() => {
      w.retry = undefined;
      if (this.watchers.get(hostId) === w && !w.stopped) this.trackWatcher(hostId);
    }, delay);
    w.retry.unref?.();
  }

  private prune(): void {
    pruneEvents(this.db);
    const cut30 = Date.now() - 30 * 86400000;
    this.db.prepare("DELETE FROM incidents WHERE state = 'resolved' AND resolved_at < ?").run(cut30);
    this.history?.prune();
    purgeMutes(this.db);
  }
}

export function pruneEvents(db: DB, now = Date.now()): void {
  const cut30 = now - 30 * 86400000;
  const cut180 = now - 180 * 86400000;
  // Keep events without actor for 30 days; keep audit events (actor IS NOT NULL) for 180 days
  db.prepare('DELETE FROM events WHERE (actor IS NULL AND ts < ?) OR (actor IS NOT NULL AND ts < ?)').run(cut30, cut180);
}
