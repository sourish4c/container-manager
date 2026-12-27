/** Backup plans, runs, overview aggregation, retention pruning and the scheduled tick. */
import crypto from 'node:crypto';
import { ActionError } from './actions.js';
import type { DB } from './db.js';
import type { Monitor } from './monitor.js';
import type { SshPool } from './ssh.js';
import type { JobStore } from './jobs.js';
import { bus } from './bus.js';
import { viaOf } from './util.js';
import { executeSourceBackup } from './backup-engine.js';
import { NOOP_SELF_GUARD, type SelfGuard } from './self.js';
import { getTargetRow, listTargetRows, removeObject } from './backup-targets.js';
import { deleteEntityTag, getEntityTags } from './entity-tags.js';
import {
  DEFAULT_OPTIONS, DEFAULT_RETENTION, KEEP_MANUAL, TARGET_NAME_RE, nextRunAt, retentionTags, selectRetention, sourceKey, validateOptions, validateRetention, validateSchedule, validateSource,
  type BackupOptions, type BackupSchedule, type BackupSource, type RetentionPolicy, type ScheduleKind,
} from './backup-plan.js';

export interface PlanRow {
  id: string; name: string; target_id: string; items: string; options: string;
  schedule_kind: ScheduleKind; interval_hours: number; schedule_hour: number; schedule_minute: number; schedule_weekday: number;
  retention_latest: number; retention_daily: number; retention_weekly: number; retention_monthly: number;
  enabled: number; next_run_at: number | null; last_run_at: number | null; last_run_status: string | null;
  created_by: string | null; created_at: number; updated_at: number; key_id: string | null; schedule_cron: string | null;
}
export interface SnapshotRow {
  id: string; target_id: string; run_id: string; plan_id: string | null; key_id: string | null; origin: string; source_kind: string; host_id: string; host_name: string;
  source_name: string; object_key: string; created_at: number; finished_at: number | null; status: string; size_bytes: number;
  checksum: string | null; verified_at: number | null; verify_error: string | null; manifest: string; warnings: string; error: string | null;
}
interface RunRow {
  id: string; plan_id: string | null; trigger: string; target_id: string; contents: string; status: string; started_at: number;
  finished_at: number | null; size_bytes: number; snapshot_ids: string; warnings: string; error: string | null; log: string; actor: string | null;
}

let active = false;
export const isBackupRunning = (): boolean => active;
/** Test hook: reset the in-process lock. */
export function resetBackupLock(): void { active = false; }

export function scheduleOfRow(row: PlanRow): BackupSchedule {
  return { kind: row.schedule_kind, intervalHours: row.interval_hours, hour: row.schedule_hour, minute: row.schedule_minute, weekday: row.schedule_weekday, cron: row.schedule_cron ?? undefined };
}
export function retentionOfRow(row: PlanRow): RetentionPolicy {
  return { latest: row.retention_latest, daily: row.retention_daily, weekly: row.retention_weekly, monthly: row.retention_monthly };
}
export const parseItems = (row: { items: string }): BackupSource[] => { try { const j = JSON.parse(row.items); return Array.isArray(j) ? j : []; } catch { return []; } };
export const parseOptions = (row: { options: string }): BackupOptions => validateOptions((() => { try { return JSON.parse(row.options); } catch { return {}; } })()).options;

export function listPlanRows(db: DB): PlanRow[] {
  return db.prepare('SELECT * FROM backup_plans ORDER BY name').all() as PlanRow[];
}
export function getPlanRow(db: DB, id: string): PlanRow | undefined {
  return db.prepare('SELECT * FROM backup_plans WHERE id = ?').get(id) as PlanRow | undefined;
}

export function serializePlan(db: DB, row: PlanRow) {
  const target = getTargetRow(db, row.target_id);
  return {
    id: row.id, name: row.name, targetId: row.target_id, targetName: target?.name ?? null,
    items: parseItems(row), options: parseOptions(row),
    keyId: row.key_id ?? null,
    keyName: row.key_id ? (db.prepare('SELECT name FROM backup_keys WHERE id = ?').get(row.key_id) as { name: string } | undefined)?.name ?? null : null,
    schedule: scheduleOfRow(row),
    retention: retentionOfRow(row), retentionLabel: `${row.retention_latest}L ${row.retention_daily}D ${row.retention_weekly}W ${row.retention_monthly}M`,
    enabled: !!row.enabled, nextRunAt: row.next_run_at, lastRunAt: row.last_run_at, lastRunStatus: row.last_run_status,
    tags: getEntityTags(db, 'backup_plan', row.id),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export interface PlanInputResult { problem?: string; data?: { name: string; targetId: string; items: BackupSource[]; options: BackupOptions; schedule: BackupSchedule; retention: RetentionPolicy; enabled: boolean; keyId: string | null } }

export function parsePlanInput(db: DB, body: any, existing?: PlanRow): PlanInputResult {
  const name = String(body?.name ?? existing?.name ?? '').trim();
  if (!name || !TARGET_NAME_RE.test(name)) return { problem: 'Name: letters, digits, spaces, dot, dash, underscore (max 60).' };
  const dup = db.prepare('SELECT id FROM backup_plans WHERE name = ?').get(name) as { id: string } | undefined;
  if (dup && dup.id !== existing?.id) return { problem: 'A plan with that name already exists.' };
  const targetId = String(body?.targetId ?? existing?.target_id ?? '');
  const target = getTargetRow(db, targetId);
  if (!target) return { problem: 'Pick a backup target.' };
  const rawItems = body?.items ?? (existing ? parseItems(existing) : []);
  if (!Array.isArray(rawItems) || rawItems.length === 0) return { problem: 'Pick at least one stack, container or volume.' };
  if (rawItems.length > 40) return { problem: 'A plan can hold at most 40 items.' };
  const items: BackupSource[] = [];
  const seen = new Set<string>();
  for (const raw of rawItems) {
    const v = validateSource(raw);
    if (!v.source) return { problem: v.problem };
    const host = db.prepare('SELECT id, name FROM hosts WHERE id = ?').get(v.source.hostId) as { id: string; name: string } | undefined;
    if (!host) return { problem: `Host not found for ${v.source.name}.` };
    if (target.kind === 'local') {
      const tcfg = (() => { try { return JSON.parse(target.config); } catch { return {}; } })();
      if (tcfg.hostId !== host.id) return { problem: `The local target "${target.name}" only works for host ${tcfg.hostId ?? 'its own host'}; pick a shared target or split the plan.` };
    }
    const key = sourceKey(v.source);
    if (seen.has(key)) continue;
    seen.add(key);
    // Validate that the source exists in the latest snapshot data (cheap, no SSH).
    const exists = sourceExists(db, v.source);
    if (!exists) return { problem: `Backup source ${v.source.kind} "${v.source.name}" was not found on that host.` };
    items.push(v.source);
  }
  const optRes = validateOptions(body?.options ?? (existing ? parseOptions(existing) : DEFAULT_OPTIONS));
  if (optRes.problem) return { problem: optRes.problem };
  const schedRes = validateSchedule(body?.schedule ?? (existing ? scheduleOfRow(existing) : { kind: 'manual' }));
  if (schedRes.problem) return { problem: schedRes.problem };
  const retRes = validateRetention(body?.retention ?? (existing ? retentionOfRow(existing) : DEFAULT_RETENTION));
  if (retRes.problem) return { problem: retRes.problem };
  const keyId = body?.keyId === null ? null : String(body?.keyId ?? existing?.key_id ?? '') || null;
  if (keyId && !db.prepare('SELECT 1 FROM backup_keys WHERE id = ?').get(keyId)) return { problem: 'The selected backup key does not exist.' };
  const enabled = body?.enabled === undefined ? (existing ? !!existing.enabled : true) : body.enabled !== false;
  return { data: { name, targetId, items, options: optRes.options, schedule: schedRes.schedule, retention: retRes.retention, enabled, keyId } };
}

function sourceExists(db: DB, s: BackupSource): boolean {
  if (s.kind === 'stack') return !!db.prepare('SELECT 1 FROM containers WHERE host_id = ? AND stack = ?').get(s.hostId, s.name);
  if (s.kind === 'container') return !!db.prepare('SELECT 1 FROM containers WHERE host_id = ? AND name = ?').get(s.hostId, s.name);
  const rows = db.prepare('SELECT volumes FROM containers WHERE host_id = ?').all(s.hostId) as { volumes: string }[];
  return rows.some(r => { try { return (JSON.parse(r.volumes) as string[]).some(v => v.split(':')[0] === s.name); } catch { return false; } });
}

export function createPlanRow(db: DB, data: NonNullable<PlanInputResult['data']>, actor: string): PlanRow {
  const id = crypto.randomUUID(); const now = Date.now();
  const next = nextRunAt(data.schedule, new Date(now));
  db.prepare(`INSERT INTO backup_plans(id, name, target_id, key_id, items, options, schedule_kind, schedule_cron, interval_hours, schedule_hour, schedule_minute, schedule_weekday,
    retention_latest, retention_daily, retention_weekly, retention_monthly, enabled, next_run_at, created_by, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, data.name, data.targetId, data.keyId, JSON.stringify(data.items), JSON.stringify(data.options), data.schedule.kind, data.schedule.cron ?? null,
    data.schedule.intervalHours ?? 6, data.schedule.hour ?? 2, data.schedule.minute ?? 0, data.schedule.weekday ?? 0,
    data.retention.latest, data.retention.daily, data.retention.weekly, data.retention.monthly, data.enabled ? 1 : 0, next, actor, now, now,
  );
  return getPlanRow(db, id)!;
}
export function updatePlanRow(db: DB, existing: PlanRow, data: NonNullable<PlanInputResult['data']>): PlanRow {
  const now = Date.now();
  const next = nextRunAt(data.schedule, new Date(now));
  db.prepare(`UPDATE backup_plans SET name = ?, target_id = ?, key_id = ?, items = ?, options = ?, schedule_kind = ?, schedule_cron = ?, interval_hours = ?, schedule_hour = ?, schedule_minute = ?, schedule_weekday = ?,
    retention_latest = ?, retention_daily = ?, retention_weekly = ?, retention_monthly = ?, enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?`).run(
    data.name, data.targetId, data.keyId, JSON.stringify(data.items), JSON.stringify(data.options), data.schedule.kind, data.schedule.cron ?? null,
    data.schedule.intervalHours ?? 6, data.schedule.hour ?? 2, data.schedule.minute ?? 0, data.schedule.weekday ?? 0,
    data.retention.latest, data.retention.daily, data.retention.weekly, data.retention.monthly, data.enabled ? 1 : 0, next, now, existing.id,
  );
  return getPlanRow(db, existing.id)!;
}

const parseJson = <T>(s: string | null | undefined, fallback: T): T => { try { return s ? JSON.parse(s) as T : fallback; } catch { return fallback; } };

export function serializeSnapshot(row: SnapshotRow & { target_name?: string | null; target_kind?: string | null; plan_name?: string | null; key_name?: string | null }, tags: string[] = []) {
  return {
    id: row.id, targetId: row.target_id, targetName: row.target_name ?? null, targetKind: row.target_kind ?? null,
    runId: row.run_id, planId: row.plan_id, planName: row.plan_name ?? null,
    keyId: row.key_id ?? null, keyName: row.key_name ?? null, origin: row.origin ?? 'backup',
    verifiedAt: row.verified_at ?? null, verifyError: row.verify_error ?? null,
    sourceKind: row.source_kind, hostId: row.host_id, hostName: row.host_name || row.host_id, sourceName: row.source_name,
    createdAt: row.created_at, finishedAt: row.finished_at, status: row.status, sizeBytes: row.size_bytes,
    checksum: row.checksum, warnings: parseJson<string[]>(row.warnings, []), manifest: parseJson<any>(row.manifest, {}),
    retention: (row as any).retention ?? [], tags,
  };
}
export function listSnapshotRows(db: DB, filter: { hostId?: string; kind?: string; name?: string; targetId?: string; q?: string; planId?: string } = {}): Array<SnapshotRow & { target_name: string | null; target_kind: string | null; plan_name: string | null; key_name: string | null }> {
  const where: string[] = []; const vals: any[] = [];
  if (filter.hostId) { where.push('s.host_id = ?'); vals.push(filter.hostId); }
  if (filter.kind) { where.push('s.source_kind = ?'); vals.push(filter.kind); }
  if (filter.name) { where.push('s.source_name = ?'); vals.push(filter.name); }
  if (filter.targetId) { where.push('s.target_id = ?'); vals.push(filter.targetId); }
  if (filter.planId) { where.push('s.plan_id = ?'); vals.push(filter.planId); }
  let rows = db.prepare(`SELECT s.*, t.name target_name, t.kind target_kind, p.name plan_name, k.name key_name FROM backup_snapshots s
    LEFT JOIN backup_targets t ON t.id = s.target_id LEFT JOIN backup_plans p ON p.id = s.plan_id LEFT JOIN backup_keys k ON k.id = s.key_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY s.created_at DESC LIMIT 500`).all(...vals) as any[];
  if (filter.q) {
    const q = filter.q.toLowerCase();
    rows = rows.filter(r => `${r.source_name} ${r.host_name} ${r.target_name ?? ''} ${r.plan_name ?? ''}`.toLowerCase().includes(q));
  }
  return rows;
}

export function serializeRun(row: RunRow & { plan_name?: string | null; target_name?: string | null }) {
  return {
    id: row.id, planId: row.plan_id, planName: row.plan_name ?? null, trigger: row.trigger, targetId: row.target_id, targetName: row.target_name ?? null,
    contents: parseJson<any[]>(row.contents, []), status: row.status, startedAt: row.started_at, finishedAt: row.finished_at,
    sizeBytes: row.size_bytes, snapshotIds: parseJson<string[]>(row.snapshot_ids, []),
    warnings: parseJson<string[]>(row.warnings, []), error: row.error, log: parseJson<string[]>(row.log, []), actor: row.actor,
  };
}
/** Adds retention bucket labels (L/D/W/M) to snapshots that belong to a plan. */
export function annotateSnapshotRetention(db: DB, rows: Array<SnapshotRow & { retention?: string[] }>) {
  const planIds = [...new Set(rows.map(r => r.plan_id).filter(Boolean))] as string[];
  const labels = new Map<string, string[]>();
  for (const planId of planIds) {
    const plan = getPlanRow(db, planId);
    if (!plan) continue;
    const all = db.prepare('SELECT id, created_at FROM backup_snapshots WHERE plan_id = ?').all(planId) as { id: string; created_at: number }[];
    const tags = retentionTags(all.map(x => ({ id: x.id, createdAt: x.created_at })), retentionOfRow(plan));
    for (const [id, ts] of Object.entries(tags)) labels.set(id, ts);
  }
  for (const r of rows) r.retention = labels.get(r.id) ?? [];
  return rows;
}

export function listRuns(db: DB, limit = 100) {
  const rows = db.prepare(`SELECT r.*, p.name plan_name, t.name target_name FROM backup_runs r
    LEFT JOIN backup_plans p ON p.id = r.plan_id LEFT JOIN backup_targets t ON t.id = r.target_id
    ORDER BY r.started_at DESC LIMIT ?`).all(limit) as any[];
  return rows.map(serializeRun);
}

/** Marks runs left running by a restart as failed so the UI never shows a job that cannot finish. */
export function recoverInterruptedRuns(db: DB): number {
  // Hand-built test databases may predate the backup tables; the real schema always has them.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'backup_runs'").get()) return 0;
  return db.prepare("UPDATE backup_runs SET status = 'failed', finished_at = ?, error = COALESCE(error, 'Interrupted by an app restart') WHERE status = 'running'").run(Date.now()).changes;
}

/** Overview inventory: stacks, standalone containers and named volumes with their backup state. */
export function backupOverview(db: DB, now = Date.now()) {
  const hosts = new Map((db.prepare('SELECT id, name FROM hosts').all() as { id: string; name: string }[]).map(h => [h.id, h.name]));
  const contRows = db.prepare('SELECT host_id, name, stack, volumes FROM containers').all() as { host_id: string; name: string; stack: string | null; volumes: string }[];
  const items = new Map<string, { key: string; kind: 'stack' | 'container' | 'volume'; hostId: string; hostName: string; name: string; usedBy?: string[] }>();
  const add = (s: BackupSource, hostName: string) => {
    const k = sourceKey(s);
    if (!items.has(k)) items.set(k, { key: k, kind: s.kind, hostId: s.hostId, hostName, name: s.name });
    return items.get(k)!;
  };
  for (const r of contRows) {
    const hostName = hosts.get(r.host_id) ?? r.host_id;
    if (r.stack) add({ kind: 'stack', hostId: r.host_id, name: r.stack }, hostName);
    else add({ kind: 'container', hostId: r.host_id, name: r.name }, hostName);
    let vols: string[] = [];
    try { vols = JSON.parse(r.volumes); } catch { vols = []; }
    for (const v of vols) {
      const left = String(v).split(':')[0] ?? '';
      if (!left || left.startsWith('/') || /^[a-f0-9]{64}$/.test(left)) continue;
      const item = add({ kind: 'volume', hostId: r.host_id, name: left }, hostName);
      item.usedBy = [...new Set([...(item.usedBy ?? []), r.name])];
    }
  }
  const plans = listPlanRows(db);
  const planByKey = new Map<string, string[]>();
  for (const plan of plans) for (const s of parseItems(plan)) {
    const k = sourceKey(s); planByKey.set(k, [...(planByKey.get(k) ?? []), plan.name]);
  }
  const targetNames = new Map(listTargetRows(db).map(t => [t.id, t.name]));
  const snaps = db.prepare('SELECT * FROM backup_snapshots ORDER BY created_at DESC').all() as SnapshotRow[];
  const snapByKey = new Map<string, { last: SnapshotRow; count: number }>();
  for (const sn of snaps) {
    const k = sourceKey({ kind: sn.source_kind as any, hostId: sn.host_id, name: sn.source_name });
    const cur = snapByKey.get(k);
    if (!cur) snapByKey.set(k, { last: sn, count: 1 });
    else cur.count++;
  }
  const failedByKey = new Map<string, number>();
  const runs = db.prepare('SELECT id, plan_id, contents, status, started_at FROM backup_runs ORDER BY started_at DESC LIMIT 500').all() as { id: string; plan_id: string | null; contents: string; status: string; started_at: number }[];
  for (const run of runs) {
    if (run.status !== 'failed') continue;
    for (const it of parseJson<any[]>(run.contents, [])) {
      const k = sourceKey({ kind: it.kind, hostId: it.hostId, name: it.name });
      if (!failedByKey.has(k)) failedByKey.set(k, run.started_at);
    }
  }
  const rows = [...items.values()].map(it => {
    const agg = snapByKey.get(it.key);
    const last = agg?.last;
    const lastAt = last?.created_at ?? null;
    const lastFailedAt = failedByKey.get(it.key) ?? null;
    const state = lastFailedAt && (!lastAt || lastFailedAt > lastAt) ? 'failing'
      : !last ? 'unprotected'
      : now - (lastAt ?? 0) > 30 * 86400000 ? 'stale' : 'protected';
    return {
      key: it.key, kind: it.kind, hostId: it.hostId, hostName: it.hostName, name: it.name, usedBy: it.usedBy ?? [],
      lastBackupAt: lastAt, lastStatus: last?.status ?? null,
      planNames: planByKey.get(it.key) ?? [], targetName: last ? (targetNames.get(last.target_id) ?? null) : null,
      lastSize: last?.size_bytes ?? null, backupCount: agg?.count ?? 0, state,
    };
  }).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  return {
    overview: rows,
    counts: {
      snapshots: snaps.length, plans: plans.length,
      runs: (db.prepare('SELECT COUNT(*) n FROM backup_runs').get() as { n: number }).n,
      targets: (db.prepare('SELECT COUNT(*) n FROM backup_targets').get() as { n: number }).n,
      all: rows.length, withBackups: rows.filter(r => r.backupCount > 0).length,
      unprotected: rows.filter(r => r.backupCount === 0).length,
      failing: rows.filter(r => r.state === 'failing').length,
      stale: rows.filter(r => r.state === 'stale').length,
    },
  };
}

async function deleteSnapshotRow(db: DB, pool: SshPool, snap: SnapshotRow): Promise<void> {
  const target = getTargetRow(db, snap.target_id);
  if (target) await removeObject(db, pool, target, snap.object_key);
  db.prepare('DELETE FROM backup_snapshots WHERE id = ?').run(snap.id);
  deleteEntityTag(db, 'backup_snapshot', snap.id);
}

async function pruneWithPolicy(db: DB, pool: SshPool, snapshots: SnapshotRow[], policy: RetentionPolicy): Promise<{ pruned: number; warnings: string[] }> {
  const warnings: string[] = [];
  const { prune } = selectRetention(snapshots.map(s => ({ id: s.id, createdAt: s.created_at })), policy);
  let pruned = 0;
  for (const id of prune) {
    const snap = snapshots.find(s => s.id === id);
    if (!snap) continue;
    try { await deleteSnapshotRow(db, pool, snap); pruned++; }
    catch (e) { warnings.push(`Could not prune snapshot ${snap.source_name}: ${(e as Error).message.slice(0, 120)}`); }
  }
  return { pruned, warnings };
}

export interface RunSource { source: BackupSource; options: BackupOptions; targetId: string | null; keyId?: string | null }
interface StartRunArgs { sources: RunSource[]; plan: PlanRow | null; trigger: 'manual' | 'schedule'; actor: string; title: string; jobs: JobStore; monitor: Monitor; pool: SshPool; selfGuard?: SelfGuard }

function startRun(db: DB, pool: SshPool, jobs: JobStore, monitor: Monitor, args: StartRunArgs): { jobId: string; runId: string } {
  if (active) throw new ActionError('Another backup is running. Wait for it to finish.', 409);
  const { plan, trigger, actor } = args;
  const hostNames = new Map((db.prepare('SELECT id, name FROM hosts').all() as { id: string; name: string }[]).map(h => [h.id, h.name]));
  const targets = new Map(listTargetRows(db).map(t => [t.id, t]));
  const contents = args.sources.map(s => ({ kind: s.source.kind, hostId: s.source.hostId, hostName: hostNames.get(s.source.hostId) ?? s.source.hostId, name: s.source.name }));
  const targetId = plan ? plan.target_id : (args.sources[0]?.targetId ?? '');
  if (!targetId) throw new ActionError('Pick a backup target first.', 400);
  const runId = crypto.randomUUID(); const startedAt = Date.now();
  db.prepare(`INSERT INTO backup_runs(id, plan_id, trigger, target_id, contents, status, started_at, actor) VALUES(?,?,?,?,?,?,?,?)`)
    .run(runId, plan?.id ?? null, trigger, targetId, JSON.stringify(contents), 'running', startedAt, actor);
  const targetName = targets.get(targetId)?.name ?? 'target';
  const lines: string[] = [];
  const warnings: string[] = [];
  let status: 'succeeded' | 'with_warnings' | 'failed' = 'succeeded';
  let error: string | null = null;
  active = true;
  const job = jobs.start(args.title, args.sources.map(s => `Backing up ${s.source.name}`), async p => {
    const wrapper = { step: (l: string) => p.step(l), log: (l: string) => { lines.push(l.slice(0, 300)); if (lines.length > 160) lines.splice(0, lines.length - 160); p.log(l); } };
    let okCount = 0; let failCount = 0;
    try {
      for (const item of args.sources) {
        const itemTargetId = plan ? plan.target_id : (item.targetId ?? targetId);
        try {
          const res = await executeSourceBackup(db, pool, { runId, planId: plan?.id ?? null, source: item.source, options: item.options, targetId: itemTargetId, keyId: item.keyId ?? plan?.key_id ?? null, p: wrapper, actor, selfGuard: args.selfGuard ?? NOOP_SELF_GUARD });
          okCount++;
          warnings.push(...res.warnings.map(w => `${item.source.name}: ${w}`));
          // Retention for this item: plan policy for plans, last 5 for manual snapshots.
          if (plan) {
            const rows = listSnapshotRows(db, { hostId: item.source.hostId, kind: item.source.kind, name: item.source.name, planId: plan.id }).filter(r => r.status !== 'failed') as unknown as SnapshotRow[];
            const pr = await pruneWithPolicy(db, pool, rows, retentionOfRow(plan));
            warnings.push(...pr.warnings);
            if (pr.pruned) wrapper.log(`Pruned ${pr.pruned} older snapshot(s) for ${item.source.name}`);
          } else {
            const rows = db.prepare("SELECT * FROM backup_snapshots WHERE host_id = ? AND source_kind = ? AND source_name = ? AND plan_id IS NULL ORDER BY created_at DESC").all(item.source.hostId, item.source.kind, item.source.name) as SnapshotRow[];
            const pr = await pruneWithPolicy(db, pool, rows, { latest: KEEP_MANUAL, daily: 0, weekly: 0, monthly: 0 });
            warnings.push(...pr.warnings);
            if (pr.pruned) wrapper.log(`Pruned ${pr.pruned} older manual snapshot(s) for ${item.source.name}`);
          }
        } catch (e) {
          failCount++;
          const msg = (e as Error).message;
          wrapper.log(`ERROR ${item.source.name}: ${msg}`);
          warnings.push(`${item.source.name}: ${msg}`);
        }
      }
      status = failCount && !okCount ? 'failed' : failCount || warnings.length ? 'with_warnings' : 'succeeded';
      if (status === 'failed') error = warnings.join('; ').slice(0, 500) || 'Backup failed';
    } catch (e) {
      status = 'failed'; error = (e as Error).message.slice(0, 500);
      throw e;
    } finally {
      const size = (db.prepare('SELECT COALESCE(SUM(size_bytes),0) s FROM backup_snapshots WHERE run_id = ?').get(runId) as { s: number }).s;
      db.prepare('UPDATE backup_runs SET status = ?, finished_at = ?, size_bytes = ?, warnings = ?, error = ?, log = ? WHERE id = ?')
        .run(status, Date.now(), size, JSON.stringify(warnings.slice(0, 100)), error, JSON.stringify(lines), runId);
      if (plan) {
        db.prepare('UPDATE backup_plans SET last_run_at = ?, last_run_status = ? WHERE id = ?').run(Date.now(), status, plan.id);
      }
      const msg = status === 'failed' ? `backup failed: ${error ?? 'see runs'}` : `backup finished (${status.replace('_', ' ')})`;
      try {
        monitor.logEvent(plan ? null : args.sources[0]?.source.hostId ?? null, 'action', plan ? plan.name : args.sources[0]?.source.name ?? 'backup',
          `${msg} to target ${targetName} by ${actor} (${viaOf(actor)})`, { actor, category: 'backup' });
      } catch { /* audit is best effort */ }
    }
    return status === 'failed' ? `Backup failed: ${error ?? 'see runs'}` : `Backup finished: ${okCount} item${okCount === 1 ? '' : 's'} to ${targetName}${warnings.length ? ` with ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}`;
  }, async () => { active = false; bus.changed('backups'); });
  return { jobId: job.id, runId };
}

export function startManualBackup(db: DB, pool: SshPool, jobs: JobStore, monitor: Monitor, args: { source: BackupSource; options: BackupOptions; targetId: string | null; keyId?: string | null; actor: string; hostName: string; selfGuard?: SelfGuard }): { jobId: string; runId: string } {
  return startRun(db, pool, jobs, monitor, {
    sources: [{ source: args.source, options: args.options, targetId: args.targetId, keyId: args.keyId ?? null }], plan: null,
    trigger: 'manual', actor: args.actor, title: `Back up ${args.source.name} on ${args.hostName}`, jobs, monitor, pool, selfGuard: args.selfGuard,
  });
}

export function startPlanRun(db: DB, pool: SshPool, jobs: JobStore, monitor: Monitor, planId: string, trigger: 'manual' | 'schedule', actor: string, selfGuard: SelfGuard = NOOP_SELF_GUARD): { jobId: string; runId: string } {
  const plan = getPlanRow(db, planId);
  if (!plan) throw new ActionError('Plan not found', 404);
  if (plan.schedule_kind !== 'manual' && trigger === 'schedule') {
    const next = nextRunAt(scheduleOfRow(plan), new Date());
    db.prepare('UPDATE backup_plans SET next_run_at = ? WHERE id = ?').run(next, plan.id);
  }
  const options = parseOptions(plan);
  return startRun(db, pool, jobs, monitor, {
    sources: parseItems(plan).map(source => ({ source, options, targetId: plan.target_id, keyId: plan.key_id })),
    plan, trigger, actor, title: `Backup plan ${plan.name}`, jobs, monitor, pool, selfGuard,
  });
}

export async function backupSchedulerTick(db: DB, pool: SshPool, jobs: JobStore, monitor: Monitor, now = new Date(), selfGuard: SelfGuard = NOOP_SELF_GUARD): Promise<'started' | 'busy' | 'idle'> {
  if (active) return 'busy';
  const due = db.prepare("SELECT * FROM backup_plans WHERE enabled = 1 AND schedule_kind != 'manual' AND (next_run_at IS NULL OR next_run_at <= ?) ORDER BY next_run_at LIMIT 1").get(now.getTime()) as PlanRow | undefined;
  if (!due) return 'idle';
  try {
    startPlanRun(db, pool, jobs, monitor, due.id, 'schedule', 'scheduler', selfGuard);
    return 'started';
  } catch (e) {
    const next = nextRunAt(scheduleOfRow(due), new Date(now.getTime() + 1000));
    db.prepare('UPDATE backup_plans SET next_run_at = ?, last_run_at = ?, last_run_status = ? WHERE id = ?').run(next, now.getTime(), 'failed', due.id);
    try { monitor.logEvent(null, 'action', due.name, `scheduled backup could not start: ${(e as Error).message.slice(0, 160)} by scheduler (scheduled)`, { actor: 'scheduler', category: 'backup' }); } catch { /* ignore */ }
    bus.changed('backups');
    return 'idle';
  }
}
