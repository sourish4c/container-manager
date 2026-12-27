import { getSetting, setSetting, type DB } from './db.js';
import { bus } from './bus.js';
import { getWebhook, sendSlack } from './slack.js';
import { sendWebhooks, toSlackMessage, type AlertRuleKey, type NotifyEvent } from './webhooks.js';
import { DeliveryQueue } from './delivery-queue.js';
import { config } from './config.js';
import { computeKubeDesired, type KubeRows } from './kube.js';
import { isMuted, listMutes } from './mutes.js';
import { redactLog, viaOf } from './util.js';
import type { DockerEvent } from './docker.js';
import type { Category } from './audit.js';

export interface Rules { stopped: boolean; restarted: boolean; loop: boolean; stack: boolean; health: boolean; host: boolean; recovered: boolean; kube: boolean; disk: boolean }
export interface AlertSettings { slack: boolean; rules: Rules; loopN: number; loopMin: number; remindMin: number; diskPct: number }

export const DEFAULT_ALERTS: AlertSettings = {
  slack: true, loopN: 3, loopMin: 5, remindMin: 30, diskPct: 85,
  rules: { stopped: true, restarted: true, loop: true, stack: true, health: true, host: true, recovered: true, kube: true, disk: true },
};

export const loadAlerts = (db: DB): AlertSettings => {
  const s = getSetting<Partial<AlertSettings>>(db, 'alerts', {});
  return { ...DEFAULT_ALERTS, ...s, rules: { ...DEFAULT_ALERTS.rules, ...(s.rules ?? {}) } };
};
export const saveAlerts = (db: DB, a: AlertSettings): void => setSetting(db, 'alerts', a);

export interface HostLite { id: string; name: string; status: string; orchestrator: string; last_error: string | null; disk_pct?: number | null; disk_mount?: string | null }
export interface ContainerLite {
  host_id: string; name: string; state: string; exit_code: number; oom_killed: number; restart_policy: string | null;
  health: string | null; stack: string | null; last_running_at: number | null; manual_stop: number;
}
export type Severity = 'critical' | 'warning' | 'info';
export interface Desired {
  key: string; severity: Severity; type: string; target: string; hostId: string; hostName: string; stack: string | null;
  summary: string; rule: keyof Rules;
  /** Kubernetes incidents carry no docker logs. */
  noLogs?: boolean;
}

export const isFailed = (c: ContainerLite): boolean =>
  c.last_running_at != null && !c.manual_stop && (c.state === 'exited' || c.state === 'dead') &&
  !(c.exit_code === 0 && (!c.restart_policy || c.restart_policy === 'no'));

const exitText = (c: ContainerLite) => `exit ${c.exit_code}${c.oom_killed ? ', OOM killed' : ''}`;

/** An open disk incident stays open until usage drops this many points below the threshold, so a host hovering at the line does not flap. */
export const DISK_HYSTERESIS = 3;

export function computeDesired(hosts: HostLite[], containers: ContainerLite[], loopCounts: Map<string, number>, a: AlertSettings, openKeys: ReadonlySet<string> = new Set()): Desired[] {
  const out: Desired[] = [];
  const hostName = new Map(hosts.map(h => [h.id, h.name]));
  for (const h of hosts) {
    if (h.status === 'offline' && (h.orchestrator === 'docker' || h.orchestrator === 'kubernetes')) {
      out.push({ key: `host|${h.id}|${h.name}`, severity: 'critical', type: 'Host unreachable', target: h.name, hostId: h.id, hostName: h.name, stack: null, rule: 'host', summary: h.last_error ?? 'Host unreachable over SSH.' });
    }
  }
  for (const h of hosts) {
    if (h.status !== 'online' || h.disk_pct == null || (h.orchestrator !== 'docker' && h.orchestrator !== 'kubernetes')) continue;
    const key = `disk|${h.id}`;
    if (h.disk_pct < a.diskPct - (openKeys.has(key) ? DISK_HYSTERESIS : 0)) continue;
    out.push({ key, severity: h.disk_pct >= 95 ? 'critical' : 'warning', type: 'Disk almost full', target: h.name, hostId: h.id, hostName: h.name, stack: null, rule: 'disk', noLogs: true,
      summary: `${h.disk_pct}% used${h.disk_mount ? ` on ${h.disk_mount}` : ''} (alert at ${a.diskPct}%).` });
  }
  const online = new Set(hosts.filter(h => h.status === 'online').map(h => h.id));
  const byStack = new Map<string, ContainerLite[]>();
  for (const c of containers) {
    if (!online.has(c.host_id)) continue;
    if (c.stack) { const k = `${c.host_id}|${c.stack}`; (byStack.get(k) ?? byStack.set(k, []).get(k)!).push(c); }
  }
  const covered = new Set<ContainerLite>();
  for (const [k, members] of byStack) {
    if (members.length < 2) continue;
    const [hostId, stack] = k.split('|') as [string, string];
    const failed = members.filter(isFailed);
    if (!failed.length) continue;
    members.forEach(m => covered.add(m));
    const down = failed.length === members.length;
    out.push({
      key: `${down ? 'stack-down' : 'stack-degraded'}|${hostId}|${stack}`, severity: down ? 'critical' : 'warning',
      type: down ? 'Stack down' : 'Stack degraded', target: stack, hostId, hostName: hostName.get(hostId) ?? hostId, stack, rule: 'stack',
      summary: down ? `All ${members.length} services stopped: ${members.map(m => m.name).join(', ')}.`
        : `${failed.length} of ${members.length} services not running: ${failed.map(m => `${m.name} (${exitText(m)})`).join(', ')}.`,
    });
  }
  for (const c of containers) {
    if (!online.has(c.host_id)) continue;
    const base = { target: c.name, hostId: c.host_id, hostName: hostName.get(c.host_id) ?? c.host_id, stack: c.stack };
    const loops = loopCounts.get(`${c.host_id}|${c.name}`) ?? 0;
    if (loops >= a.loopN && !c.manual_stop) {
      out.push({ ...base, key: `loop|${c.host_id}|${c.name}`, severity: 'critical', type: 'Restart loop', rule: 'loop',
        summary: `${loops} restarts in the last ${a.loopMin} min. Last ${exitText(c)}.` });
    } else if (!covered.has(c) && isFailed(c)) {
      out.push({ ...base, key: `stopped|${c.host_id}|${c.name}`, severity: c.exit_code !== 0 ? 'critical' : 'warning', type: 'Container stopped', rule: 'stopped',
        summary: `Stopped unexpectedly (${exitText(c)}).` });
    }
    if (c.health === 'unhealthy' && c.state === 'running') {
      out.push({ ...base, key: `health|${c.host_id}|${c.name}`, severity: 'critical', type: 'Unhealthy', rule: 'health', summary: 'Healthcheck is failing.' });
    }
  }
  return out;
}

interface IncidentRow {
  id: number; key: string; severity: Severity; type: string; target: string; host_id: string | null; host_name: string | null;
  stack: string | null; summary: string; state: string; opened_at: number; last_notified_at: number | null; notified: number;
}

export type LogFetcher = (hostId: string, container: string, n: number) => Promise<string>;

export class Monitor {
  private expected = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private lastAttempt = new Map<number, number>();
  private running = false;
  private evaluation: Promise<void> | null = null;
  private stopped = false;
  private silenced = new Set<string>(); // manually resolved while the condition still holds
  constructor(private db: DB, private fetchLogs: LogFetcher) {}

  expect(hostId: string, name: string, ms = 90000): void { this.expected.set(`${hostId}|${name}`, Date.now() + ms); }
  isExpected(hostId: string, name: string): boolean {
    const t = this.expected.get(`${hostId}|${name}`);
    if (t && t > Date.now()) return true;
    if (t) this.expected.delete(`${hostId}|${name}`);
    return false;
  }

  logEvent(hostId: string | null, type: string, target: string, message = '', meta?: { actor?: string; category?: Category }): void {
    this.db.prepare('INSERT INTO events(ts, host_id, type, target, message, actor, category) VALUES(?,?,?,?,?,?,?)')
      .run(Date.now(), hostId, type, target, message, meta?.actor ?? null, meta?.category ?? null);
    bus.changed('events');
  }

  onDockerEvent(host: { id: string; name: string }, e: DockerEvent): void {
    if (!e.name) return;
    const keep = ['die', 'oom', 'restart', 'start', 'health_status'];
    if (!keep.includes(e.action)) return;
    const expected = this.isExpected(host.id, e.name);
    if (expected && e.action !== 'start') return; // UI-initiated: already logged as an action
    if (e.action === 'health_status') return this.logEvent(host.id, 'health', e.name, e.detail);
    if (e.action === 'die') this.logEvent(host.id, 'die', e.name, `exit ${e.exitCode ?? '?'}${e.signal ? ` (signal ${e.signal})` : ''}`);
    else if (e.action === 'oom') this.logEvent(host.id, 'oom', e.name, 'killed by the kernel OOM killer');
    else if (e.action === 'start') this.logEvent(host.id, 'start', e.name, '');
    else if (e.action === 'restart') { this.logEvent(host.id, 'restart', e.name, 'restart event'); void this.noticeRestarted(host.id, host.name, e.name, 'Restarted outside the UI.'); }
    this.schedule();
  }

  /** One-shot info notice (opens and resolves immediately), coalesced per container for 2 minutes. */
  async noticeRestarted(hostId: string, hostName: string, name: string, summary: string): Promise<void> {
    if (this.isExpected(hostId, name)) return;
    const key = `restarted|${hostId}|${name}`;
    const recent = this.db.prepare('SELECT id FROM incidents WHERE key = ? AND opened_at > ?').get(key, Date.now() - 120000);
    if (recent) return;
    const loop = this.db.prepare("SELECT id FROM incidents WHERE key = ? AND state = 'open'").get(`loop|${hostId}|${name}`);
    if (loop) return;
    const stack = (this.db.prepare('SELECT stack FROM containers WHERE host_id = ? AND name = ?').get(hostId, name) as { stack: string | null } | undefined)?.stack ?? null;
    const now = Date.now();
    const r = this.db.prepare(`INSERT INTO incidents(key, severity, type, target, host_id, host_name, stack, summary, state, opened_at, resolved_at, resolved_by)
      VALUES(?,?,?,?,?,?,?,?,'resolved',?,?,'auto')`).run(key, 'info', 'Container restarted', name, hostId, hostName, stack, summary, now, now);
    const a = loadAlerts(this.db);
    if (this.anyChannel(a) && a.rules.restarted && !isMuted(listMutes(this.db), { hostId, target: name, stack, type: 'Container restarted' })) {
      this.notify({ id: Number(r.lastInsertRowid), hostId, severity: 'info', type: 'Container restarted', target: name, hostName, stack, summary }, 'open', false, 'restarted');
    }
    bus.changed('incidents');
  }

  /** Resolves when every queued notification has been attempted. Used by tests and shutdown. */
  async settle(): Promise<void> { await this.delivery.idle(); }

  /** Stop scheduling evaluation; an evaluation already running is awaited by drain(). */
  stop(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  schedule(delayMs = 2000): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.evaluate(); }, delayMs);
    this.timer.unref?.();
  }

  async evaluate(): Promise<void> {
    if (this.running) { this.schedule(1000); return; }
    this.running = true;
    const run = this.reconcile().catch(e => { console.error('monitor evaluate failed', e); }).finally(() => {
      this.running = false;
      this.evaluation = null;
    });
    this.evaluation = run;
    await run;
  }

  /** Stop the timer and wait for an in-flight evaluation and notification deliveries. */
  async drain(): Promise<void> {
    this.stop();
    if (this.evaluation) await this.evaluation;
    await this.delivery.idle();
  }

  private async reconcile(): Promise<void> {
    for (const [key, expires] of this.expected) if (expires <= Date.now()) this.expected.delete(key);
    const a = loadAlerts(this.db);
    const hosts = this.db.prepare('SELECT id, name, status, orchestrator, last_error, disk_pct, disk_mount FROM hosts').all() as HostLite[];
    const containers = this.db.prepare('SELECT host_id, name, state, exit_code, oom_killed, restart_policy, health, stack, last_running_at, manual_stop FROM containers').all() as ContainerLite[];
    const since = Date.now() - a.loopMin * 60000;
    const counts = new Map<string, number>();
    for (const r of this.db.prepare("SELECT host_id, target, COUNT(*) c FROM events WHERE type = 'die' AND ts > ? GROUP BY host_id, target").all(since) as { host_id: string; target: string; c: number }[]) {
      counts.set(`${r.host_id}|${r.target}`, r.c);
    }
    const mutes = listMutes(this.db);
    const open = this.db.prepare("SELECT * FROM incidents WHERE state = 'open'").all() as IncidentRow[];
    const desired = [...computeDesired(hosts, containers, counts, a, new Set(open.map(i => i.key))), ...this.kubeDesired(hosts)];
    const openByKey = new Map(open.map(i => [i.key, i]));
    const want = new Set(desired.map(d => d.key));
    let changed = false;

    for (const k of [...this.silenced]) if (!want.has(k)) this.silenced.delete(k);
    for (const d of desired) {
      if (this.silenced.has(d.key)) continue;
      const ex = openByKey.get(d.key);
      const muted = isMuted(mutes, d);
      const enabled = this.anyChannel(a) && a.rules[d.rule] && !muted;
      if (!ex) {
        const r = this.db.prepare(`INSERT INTO incidents(key, severity, type, target, host_id, host_name, stack, summary, state, opened_at) VALUES(?,?,?,?,?,?,?,?, 'open', ?)`)
          .run(d.key, d.severity, d.type, d.target, d.hostId, d.hostName, d.stack, d.summary, Date.now());
        changed = true;
        this.logEvent(d.hostId, 'incident', d.target, `${d.type}: ${d.summary}${muted ? ' (muted, no alert)' : ''}`);
        if (enabled) this.tryNotify(Number(r.lastInsertRowid), d, 'open');
        continue;
      }
      if (ex.summary !== d.summary || ex.severity !== d.severity) { this.db.prepare('UPDATE incidents SET summary = ?, severity = ? WHERE id = ?').run(d.summary, d.severity, ex.id); changed = true; }
      if (enabled) {
        if (!ex.notified) this.tryNotify(ex.id, d, 'open');
        else if (a.remindMin > 0 && (ex.last_notified_at ?? 0) + a.remindMin * 60000 < Date.now()) this.tryNotify(ex.id, d, 'remind');
      }
    }
    for (const i of open) {
      if (want.has(i.key)) continue;
      this.db.prepare("UPDATE incidents SET state = 'resolved', resolved_at = ?, resolved_by = 'auto' WHERE id = ?").run(Date.now(), i.id);
      changed = true;
      this.logEvent(i.host_id, 'recovered', i.target, `${i.type} resolved`);
      if (i.notified && a.rules.recovered && this.anyChannel(a)) {
        this.notify({ id: i.id, hostId: i.host_id ?? undefined, severity: i.severity, type: i.type, target: i.target, hostName: i.host_name ?? '', stack: i.stack, summary: i.summary }, 'resolved', false, null);
      }
    }
    // The notify throttle only needs the last minute; keep the map from growing forever.
    for (const [id, t] of this.lastAttempt) if (Date.now() - t > 600000) this.lastAttempt.delete(id);
    if (changed) bus.changed('incidents');
  }

  /** Kubernetes incidents for every online cluster host, from the stored snapshot. */
  private kubeDesired(hosts: HostLite[]): Desired[] {
    const out: Desired[] = [];
    for (const h of hosts) {
      if (h.orchestrator !== 'kubernetes' || h.status !== 'online') continue;
      const rows: KubeRows = {
        hostId: h.id, hostName: h.name,
        nodes: (this.db.prepare('SELECT * FROM kube_nodes WHERE host_id = ?').all(h.id) as any[]).map(r => ({ name: r.name, ready: !!r.ready, reason: r.reason, roles: JSON.parse(r.roles), version: r.version, pressure: JSON.parse(r.pressure), created: r.created, badSince: r.bad_since })),
        workloads: (this.db.prepare('SELECT * FROM kube_workloads WHERE host_id = ?').all(h.id) as any[]).map(r => ({ ns: r.ns, kind: r.kind, name: r.name, desired: r.desired, ready: r.ready, updated: r.updated, available: r.available, images: JSON.parse(r.images), created: r.created, status: r.status, badSince: r.bad_since })),
        pods: (this.db.prepare('SELECT * FROM kube_pods WHERE host_id = ?').all(h.id) as any[]).map(r => ({ ns: r.ns, name: r.name, ownerKind: r.owner_kind, owner: r.owner, node: r.node, phase: r.phase, readyN: r.ready_n, totalN: r.total_n, restarts: r.restarts, reason: r.reason, containers: JSON.parse(r.containers), created: r.created, badSince: r.bad_since })),
      };
      out.push(...computeKubeDesired(rows, Date.now()));
    }
    return out;
  }

  /** True when at least one channel would actually deliver: Slack is on with a webhook, or any webhook is enabled. */
  private anyChannel(a: AlertSettings): boolean {
    if (a.slack && getWebhook(this.db)) return true;
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM webhooks WHERE enabled = 1').get() as { n: number };
    return row.n > 0;
  }

  /**
   * Delivery runs off the reconciliation path: a dead endpoint can take its full timeout without delaying
   * the next pass, and a burst of alerts is capped at a few concurrent sends.
   */
  private readonly delivery = new DeliveryQueue({
    concurrency: 4,
    capacity: 100,
    onDrop: waiting => this.logEvent(null, 'alert-failed', 'notifications', `delivery queue full (${waiting} waiting), the oldest notification was dropped`),
  });

  private tryNotify(id: number, d: Desired, kind: 'open' | 'remind'): void {
    const last = this.lastAttempt.get(id) ?? 0;
    if (Date.now() - last < 60000) return;
    this.lastAttempt.set(id, Date.now());
    this.notify({ id, hostId: d.hostId, severity: d.severity, type: d.type, target: d.target, hostName: d.hostName, stack: d.stack, summary: d.summary },
      kind, d.type !== 'Host unreachable' && d.type !== 'Stack down' && d.type !== 'Stack degraded' && !d.noLogs, d.rule);
  }

  /** Queues one notification. Returns immediately; the result is recorded when the delivery finishes. */
  private notify(i: { id: number; hostId?: string; severity: Severity; type: string; target: string; hostName: string; stack: string | null; summary: string },
    kind: 'open' | 'remind' | 'resolved', withLogs: boolean, rule: AlertRuleKey | null): void {
    this.delivery.push(async () => {
      const r = await this.deliver(i, kind, withLogs, rule);
      if (!r.delivered) return;
      if (kind !== 'resolved') this.db.prepare('UPDATE incidents SET notified = 1, last_notified_at = ? WHERE id = ?').run(Date.now(), i.id);
      this.logEvent(i.hostId ?? null, 'alert', i.target, `${i.type} sent to ${r.channels.join(' and ')}`);
      bus.changed('incidents');
    });
  }

  private async deliver(i: { id: number; severity: Severity; type: string; target: string; hostName: string; stack: string | null; summary: string },
    kind: 'open' | 'remind' | 'resolved', withLogs: boolean, rule: AlertRuleKey | null): Promise<{ delivered: boolean; channels: string[] }> {
    const prefix = kind === 'resolved' ? 'Recovered: ' : kind === 'remind' ? 'Still open: ' : '';
    let logs = '';
    if (withLogs && kind !== 'resolved') {
      try {
        const host = this.db.prepare('SELECT id FROM hosts WHERE name = ?').get(i.hostName) as { id: string } | undefined;
        if (host) {
          const raw = await this.fetchLogs(host.id, i.target, 5);
          logs = raw.split('\n').filter(Boolean).slice(-5).map(l => redactLog(l.slice(0, 220))).join('\n');
        }
      } catch { /* logs are best effort */ }
    }
    const e: NotifyEvent = {
      phase: kind, rule, severity: i.severity, title: `${prefix}${i.type}: ${i.target}`,
      type: i.type, target: i.target, host: i.hostName, stack: i.stack, summary: i.summary, logs,
      incidentId: i.id, url: config.publicUrl ? `${config.publicUrl}/#/alerts` : null,
    };
    const a = loadAlerts(this.db);
    const slackOn = a.slack && !!getWebhook(this.db);
    const [slack, hooks] = await Promise.all([
      slackOn ? sendSlack(this.db, toSlackMessage(e)) : Promise.resolve({ ok: false, error: 'Slack alerts are switched off' }),
      sendWebhooks(this.db, e),
    ]);
    if (!slack.ok && slackOn) this.logEvent(null, 'alert-failed', i.target, slack.error ?? 'Slack send failed');
    for (const f of hooks.failed) this.logEvent(null, 'alert-failed', i.target, `webhook ${f.name}: ${f.error}`);
    for (const w of hooks.paused) this.logEvent(null, 'alert-failed', i.target, `webhook ${w.name} is paused until ${new Date(w.until).toISOString()} after repeated failures`);
    const channels: string[] = [];
    if (slack.ok) channels.push('Slack');
    if (hooks.sent) channels.push(`${hooks.sent} webhook${hooks.sent === 1 ? '' : 's'}`);
    return { delivered: channels.length > 0, channels };
  }

  resolveManually(id: number, actor = 'admin'): boolean {
    const row = this.db.prepare("SELECT key, host_id, target, type FROM incidents WHERE id = ? AND state = 'open'").get(id) as { key: string; host_id: string | null; target: string | null; type: string | null } | undefined;
    if (row) this.silenced.add(row.key);
    const r = this.db.prepare("UPDATE incidents SET state = 'resolved', resolved_at = ?, resolved_by = ? WHERE id = ? AND state = 'open'").run(Date.now(), actor, id);
    if (r.changes) {
      if (row) this.logEvent(row.host_id ?? null, 'action', row.target ?? '', `incident${row.type ? ` (${row.type})` : ''} resolved manually by ${actor} (${viaOf(actor)})`, { actor, category: 'edit' });
      bus.changed('incidents');
    }
    return r.changes > 0;
  }
}
