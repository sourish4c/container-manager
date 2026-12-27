/** Schedule automations: validation, persistence, serializers and run history. */
import crypto from 'node:crypto';
import type { DB } from './db.js';
import { nextRunAt, validateSchedule, type BackupSchedule } from './schedule.js';
import { SAFE_NAME_RE } from './util.js';
import { NOOP_SELF_GUARD, type SelfGuard } from './self.js';

export type AutomationAction = 'start' | 'stop' | 'restart' | 'update';
export type AutomationTargetKind = 'stack' | 'container';
export interface AutomationTarget { kind: AutomationTargetKind; name: string }
export type AutomationScheduleKind = Exclude<BackupSchedule['kind'], 'manual'>;
export type AutomationRunTrigger = 'schedule' | 'manual';
export type AutomationRunStatus = 'running' | 'succeeded' | 'partial' | 'failed' | 'skipped';
export type AutomationTargetResultStatus = 'succeeded' | 'failed' | 'skipped';

export const AUTOMATION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/;
export const AUTOMATION_ACTIONS: AutomationAction[] = ['start', 'stop', 'restart', 'update'];
export const AUTOMATION_TARGET_KINDS: AutomationTargetKind[] = ['stack', 'container'];
export const AUTOMATION_SCHEDULE_KINDS: AutomationScheduleKind[] = ['hourly', 'daily', 'weekly', 'cron'];
export const AUTOMATION_MAX_TARGETS = 50;
export const AUTOMATION_MAX_MESSAGE = 300;
export const AUTOMATION_KEEP_RUNS = 1000;
export const AUTOMATION_RETENTION_MS = 90 * 24 * 3600 * 1000;

export interface AutomationRow {
  id: string; name: string; enabled: number; trigger_kind: string; host_id: string; targets: string;
  action: AutomationAction; update_recreate: number;
  schedule_kind: string; schedule_cron: string | null; interval_hours: number; schedule_hour: number; schedule_minute: number; schedule_weekday: number;
  next_run_at: number | null; last_run_at: number | null; last_run_status: string | null;
  created_by: string | null; created_at: number; updated_at: number;
}

export interface AutomationRunRow {
  id: string; automation_id: string | null; automation_name: string; trigger: AutomationRunTrigger;
  host_id: string; host_name: string; targets: string; action: AutomationAction; update_recreate: number;
  results: string; status: AutomationRunStatus; started_at: number; finished_at: number | null;
  duration_ms: number | null; error: string | null; actor: string | null;
}

export interface AutomationTargetResult { kind: AutomationTargetKind; name: string; status: AutomationTargetResultStatus; message: string }
export interface AutomationScheduleInput { kind: string; intervalHours?: unknown; hour?: unknown; minute?: unknown; weekday?: unknown; cron?: unknown }

export interface AutomationInputData {
  name: string; enabled: boolean; hostId: string; targets: AutomationTarget[];
  action: AutomationAction; updateRecreate: boolean; schedule: BackupSchedule; nextRunAt: number | null;
}

export interface AutomationInputResult { problem?: string; data?: AutomationInputData }

const parseJsonArray = (raw: string): unknown[] => {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
};

export function parseTargets(raw: string): AutomationTarget[] {
  const out: AutomationTarget[] = [];
  for (const x of parseJsonArray(raw)) {
    if (!x || typeof x !== 'object') continue;
    const kind = (x as any).kind;
    const name = (x as any).name;
    if ((kind === 'stack' || kind === 'container') && typeof name === 'string' && name) out.push({ kind, name });
  }
  return out;
}

export function parseRunResults(raw: string): AutomationTargetResult[] {
  return parseJsonArray(raw).flatMap((x): AutomationTargetResult[] => {
    if (!x || typeof x !== 'object') return [];
    const kind = (x as any).kind, name = (x as any).name, status = (x as any).status;
    if ((kind !== 'stack' && kind !== 'container') || typeof name !== 'string') return [];
    if (status !== 'succeeded' && status !== 'failed' && status !== 'skipped') return [];
    return [{ kind, name, status, message: typeof (x as any).message === 'string' ? (x as any).message.slice(0, AUTOMATION_MAX_MESSAGE) : '' }];
  });
}

export function scheduleOfRow(row: Pick<AutomationRow, 'schedule_kind' | 'schedule_cron' | 'interval_hours' | 'schedule_hour' | 'schedule_minute' | 'schedule_weekday'>): BackupSchedule {
  return {
    kind: row.schedule_kind as BackupSchedule['kind'],
    cron: row.schedule_cron ?? undefined,
    intervalHours: row.interval_hours,
    hour: row.schedule_hour,
    minute: row.schedule_minute,
    weekday: row.schedule_weekday,
  };
}

function sameSchedule(a: BackupSchedule, b: BackupSchedule): boolean {
  return a.kind === b.kind && (a.cron ?? '') === (b.cron ?? '') && (a.intervalHours ?? 6) === (b.intervalHours ?? 6) &&
    (a.hour ?? 2) === (b.hour ?? 2) && (a.minute ?? 0) === (b.minute ?? 0) && (a.weekday ?? 0) === (b.weekday ?? 0);
}

export function isAutomationAction(v: unknown): v is AutomationAction {
  return typeof v === 'string' && (AUTOMATION_ACTIONS as string[]).includes(v);
}

export function isValidTargetName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && SAFE_NAME_RE.test(name);
}

/** Validate a schedule for automation use: no manual schedule, must have a finite next occurrence. */
export function validateAutomationSchedule(input: unknown, now = new Date()): { schedule?: BackupSchedule; nextRunAt?: number; problem?: string } {
  if (!input || typeof input !== 'object') return { problem: 'Schedule is required.' };
  const kind = (input as any).kind;
  if (typeof kind !== 'string' || !(AUTOMATION_SCHEDULE_KINDS as string[]).includes(kind)) {
    return { problem: 'Schedule kind must be hourly, daily, weekly or cron.' };
  }
  const inputObj = input as AutomationScheduleInput;
  if (kind === 'cron' && typeof inputObj.cron !== 'string') return { problem: 'Cron expression is required.' };
  for (const f of ['intervalHours', 'hour', 'minute', 'weekday'] as const) {
    if (inputObj[f] !== undefined && inputObj[f] !== null && (typeof inputObj[f] === 'boolean' || (typeof inputObj[f] === 'string' && inputObj[f].trim() !== ''))) {
      // Number strings are rejected here; the UI sends numbers.
      return { problem: `${f} must be a number.` };
    }
  }
  const res = validateSchedule(input);
  if (res.problem) return { problem: res.problem };
  if (res.schedule.kind === 'manual') return { problem: 'Schedule kind must be hourly, daily, weekly or cron.' };
  const next = nextRunAt(res.schedule, now);
  if (next === null || !Number.isFinite(next)) return { problem: 'Schedule never fires; check the cron expression.' };
  return { schedule: res.schedule, nextRunAt: next };
}

export function previewAutomationSchedule(input: unknown, now = new Date()): { ok: true; schedule: BackupSchedule; nextRunAt: number; timezone: string } | { ok: false; problem: string } {
  const v = validateAutomationSchedule(input, now);
  if (v.problem || !v.schedule || v.nextRunAt == null) return { ok: false, problem: v.problem ?? 'Schedule is invalid.' };
  return { ok: true, schedule: v.schedule, nextRunAt: v.nextRunAt, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function hostSaveProblem(db: DB, hostId: string): string | null {
  const h = db.prepare('SELECT id, orchestrator, conn_type FROM hosts WHERE id = ?').get(hostId) as { id: string; orchestrator: string; conn_type: string } | undefined;
  if (!h) return 'Host not found.';
  if (h.orchestrator !== 'docker') return 'Automations can only target Docker hosts in V1.';
  if (h.conn_type !== 'ssh') return 'Automations need a Docker host reached over SSH.';
  return null;
}

/** Check that a target list has no exact duplicates and no stack/member overlap. */
export function targetOverlapProblem(db: DB, hostId: string, targets: AutomationTarget[]): string | null {
  const seen = new Set<string>();
  for (const t of targets) {
    const key = `${t.kind}:${t.name}`;
    if (seen.has(key)) return `Duplicate target: ${t.kind} "${t.name}".`;
    seen.add(key);
  }
  const stackNames = targets.filter(t => t.kind === 'stack').map(t => t.name);
  if (!stackNames.length) return null;
  for (const stack of stackNames) {
    const memberNames = (db.prepare('SELECT name FROM containers WHERE host_id = ? AND stack = ?').all(hostId, stack) as { name: string }[]).map(r => r.name);
    for (const t of targets) {
      if (t.kind === 'container' && memberNames.includes(t.name)) {
        return `Container "${t.name}" is part of selected stack "${stack}"; pick the stack or the container, not both.`;
      }
    }
  }
  return null;
}

export function selfTargetProblem(db: DB, hostId: string, targets: AutomationTarget[], selfGuard: SelfGuard = NOOP_SELF_GUARD): string | null {
  if (!selfGuard.active) return null;
  for (const t of targets) {
    if (t.kind === 'stack') {
      const rows = db.prepare('SELECT container_id FROM containers WHERE host_id = ? AND stack = ?').all(hostId, t.name) as { container_id: string }[];
      if (rows.some(r => selfGuard.isSelf(r.container_id))) return `Stack "${t.name}" contains this Container Manager instance and cannot be automated.`;
    } else {
      const rows = db.prepare('SELECT container_id FROM containers WHERE host_id = ? AND name = ?').all(hostId, t.name) as { container_id: string }[];
      if (rows.some(r => selfGuard.isSelf(r.container_id))) return `Container "${t.name}" is this Container Manager instance and cannot be automated.`;
    }
  }
  return null;
}

function targetExistsProblem(db: DB, hostId: string, action: AutomationAction, targets: AutomationTarget[], selfGuard: SelfGuard): string | null {
  const selfProblem = selfTargetProblem(db, hostId, targets, selfGuard);
  if (selfProblem) return selfProblem;
  for (const t of targets) {
    if (t.kind === 'stack') {
      const row = db.prepare('SELECT 1 FROM containers WHERE host_id = ? AND stack = ? LIMIT 1').get(hostId, t.name);
      if (!row) return `Stack "${t.name}" was not found on that host.`;
      continue;
    }
    const rows = db.prepare('SELECT id, stack FROM containers WHERE host_id = ? AND name = ?').all(hostId, t.name) as { id: string; stack: string | null }[];
    if (!rows.length) return `Container "${t.name}" was not found on that host.`;
    if (rows.length > 1) return `Container "${t.name}" is ambiguous on that host; refresh the host and try again.`;
    if (action === 'update' && rows[0]!.stack) return `Container "${t.name}" is part of stack "${rows[0]!.stack}"; select the stack for update instead.`;
  }
  return null;
}

export function parseAutomationInput(db: DB, body: any, existing?: AutomationRow, now = new Date(), selfGuard: SelfGuard = NOOP_SELF_GUARD): AutomationInputResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { problem: 'Invalid request body' };
  const name = String(body.name ?? existing?.name ?? '').trim();
  if (!name || !AUTOMATION_NAME_RE.test(name)) return { problem: 'Automation name: letters, digits, dot, dash or underscore (max 60), no spaces.' };
  const dup = db.prepare('SELECT id FROM automations WHERE lower(name) = lower(?)').get(name) as { id: string } | undefined;
  if (dup && dup.id !== existing?.id) return { problem: 'An automation with that name already exists.' };

  const hostId = String(body.hostId ?? existing?.host_id ?? '');
  if (!hostId) return { problem: 'Pick a Docker host.' };
  const hostProblem = hostSaveProblem(db, hostId);
  if (hostProblem) return { problem: hostProblem };

  const actionRaw = body.action ?? existing?.action;
  if (!isAutomationAction(actionRaw)) return { problem: 'Action must be start, stop, restart or update.' };
  const action = actionRaw;

  const enabledRaw = body.enabled ?? (existing ? !!existing.enabled : true);
  if (typeof enabledRaw !== 'boolean') return { problem: 'enabled must be true or false.' };
  const enabled = enabledRaw;

  const recreateRaw = body.updateRecreate ?? (existing ? !!existing.update_recreate : false);
  if (typeof recreateRaw !== 'boolean') return { problem: 'updateRecreate must be true or false.' };
  const updateRecreate = recreateRaw;

  const rawTargets = body.targets ?? (existing ? parseTargets(existing.targets) : []);
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) return { problem: 'Pick at least one stack or container target.' };
  if (rawTargets.length > AUTOMATION_MAX_TARGETS) return { problem: `A rule can target at most ${AUTOMATION_MAX_TARGETS} stacks or containers.` };
  const targets: AutomationTarget[] = [];
  for (const raw of rawTargets) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { problem: 'Each target must be {kind, name}.' };
    const kind = (raw as any).kind;
    const tname = (raw as any).name;
    if (kind !== 'stack' && kind !== 'container') return { problem: 'Target kind must be stack or container.' };
    if (!isValidTargetName(tname)) return { problem: `Invalid ${kind} name "${String(tname ?? '')}".` };
    targets.push({ kind, name: tname });
  }
  if (updateRecreate && action !== 'update') return { problem: 'Recreate only applies to the update action.' };
  if (updateRecreate && action === 'update' && !targets.some(t => t.kind === 'stack')) return { problem: 'Recreate requires at least one stack target.' };
  // A disabled rule may keep targets that vanished or changed membership so an administrator can still
  // pause/edit it; creating or enabling a rule requires every target to be valid right now.
  if (!existing || enabled) {
    const overlap = targetOverlapProblem(db, hostId, targets);
    if (overlap) return { problem: overlap };
    const targetProblem = targetExistsProblem(db, hostId, action, targets, selfGuard);
    if (targetProblem) return { problem: targetProblem };
  }

  const scheduleInput = body.schedule ?? (existing ? scheduleOfRow(existing) : undefined);
  const sched = validateAutomationSchedule(scheduleInput, now);
  if (sched.problem || !sched.schedule || sched.nextRunAt == null) return { problem: sched.problem ?? 'Schedule is invalid.' };
  const schedule = sched.schedule;

  let next: number | null = null;
  if (enabled) {
    const unchanged = existing && !!existing.enabled && sameSchedule(schedule, scheduleOfRow(existing)) && existing.next_run_at != null;
    next = unchanged ? existing!.next_run_at : sched.nextRunAt;
  }

  return { data: { name, enabled, hostId, targets, action, updateRecreate, schedule, nextRunAt: next } };
}

export function listAutomationRows(db: DB): AutomationRow[] {
  return db.prepare('SELECT * FROM automations ORDER BY name COLLATE NOCASE, id').all() as AutomationRow[];
}
export function getAutomationRow(db: DB, id: string): AutomationRow | undefined {
  return db.prepare('SELECT * FROM automations WHERE id = ?').get(id) as AutomationRow | undefined;
}

export function serializeAutomation(db: DB, row: AutomationRow) {
  const host = db.prepare('SELECT id, name, status FROM hosts WHERE id = ?').get(row.host_id) as { id: string; name: string; status: string } | undefined;
  return {
    id: row.id, name: row.name, enabled: !!row.enabled, triggerKind: 'schedule' as const,
    hostId: row.host_id, hostName: host?.name ?? null, hostStatus: host?.status ?? null, hostMissing: !host,
    targets: parseTargets(row.targets), action: row.action, updateRecreate: !!row.update_recreate,
    schedule: scheduleOfRow(row), nextRunAt: row.enabled ? row.next_run_at : null,
    lastRunAt: row.last_run_at, lastRunStatus: row.last_run_status,
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function createAutomationRow(db: DB, data: AutomationInputData, actor: string, now = Date.now()): AutomationRow {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO automations(id, name, enabled, trigger_kind, host_id, targets, action, update_recreate,
    schedule_kind, schedule_cron, interval_hours, schedule_hour, schedule_minute, schedule_weekday,
    next_run_at, last_run_at, last_run_status, created_by, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)`).run(
    id, data.name, data.enabled ? 1 : 0, 'schedule', data.hostId, JSON.stringify(data.targets), data.action, data.updateRecreate ? 1 : 0,
    data.schedule.kind, data.schedule.cron ?? null, data.schedule.intervalHours ?? 6, data.schedule.hour ?? 2, data.schedule.minute ?? 0, data.schedule.weekday ?? 0,
    data.nextRunAt, actor, now, now,
  );
  return getAutomationRow(db, id)!;
}

export function updateAutomationRow(db: DB, id: string, data: AutomationInputData, now = Date.now()): AutomationRow {
  db.prepare(`UPDATE automations SET name = ?, enabled = ?, host_id = ?, targets = ?, action = ?, update_recreate = ?,
    schedule_kind = ?, schedule_cron = ?, interval_hours = ?, schedule_hour = ?, schedule_minute = ?, schedule_weekday = ?,
    next_run_at = ?, updated_at = ? WHERE id = ?`).run(
    data.name, data.enabled ? 1 : 0, data.hostId, JSON.stringify(data.targets), data.action, data.updateRecreate ? 1 : 0,
    data.schedule.kind, data.schedule.cron ?? null, data.schedule.intervalHours ?? 6, data.schedule.hour ?? 2, data.schedule.minute ?? 0, data.schedule.weekday ?? 0,
    data.nextRunAt, now, id,
  );
  return getAutomationRow(db, id)!;
}

export function deleteAutomationRow(db: DB, id: string): void {
  db.prepare('DELETE FROM automations WHERE id = ?').run(id);
}

/** Remove every rule owned by a removed host; run history stays as an audit snapshot. */
export function deleteAutomationsForHost(db: DB, hostId: string): number {
  return db.prepare('DELETE FROM automations WHERE host_id = ?').run(hostId).changes;
}

export function serializeAutomationRun(row: AutomationRunRow) {
  return {
    id: row.id, automationId: row.automation_id, automationName: row.automation_name, trigger: row.trigger,
    hostId: row.host_id, hostName: row.host_name, targets: parseTargets(row.targets), action: row.action,
    updateRecreate: !!row.update_recreate, results: parseRunResults(row.results), status: row.status,
    startedAt: row.started_at, finishedAt: row.finished_at,
    durationMs: row.duration_ms ?? (row.finished_at != null ? Math.max(0, row.finished_at - row.started_at) : null),
    error: row.error, actor: row.actor,
  };
}

export interface AutomationRunQuery { automationId?: string; status?: AutomationRunStatus; limit?: number; before?: string }
export interface ParsedRunQuery { problem?: string; automationId?: string; status?: AutomationRunStatus; limit: number; before?: { at: number; id: string } }

export function parseRunQuery(q: any): ParsedRunQuery {
  const limitRaw = q?.limit === undefined || q?.limit === '' ? 100 : Number(q.limit);
  if (!Number.isInteger(limitRaw) || limitRaw < 1) return { problem: 'limit must be a positive integer.', limit: 100 };
  const limit = Math.min(500, limitRaw);
  const statuses = ['running', 'succeeded', 'partial', 'failed', 'skipped'];
  let status: AutomationRunStatus | undefined;
  if (q?.status !== undefined && q?.status !== '') {
    if (!statuses.includes(String(q.status))) return { problem: `status must be one of: ${statuses.join(', ')}.`, limit };
    status = String(q.status) as AutomationRunStatus;
  }
  const automationId = q?.automationId ? String(q.automationId) : undefined;
  let before: { at: number; id: string } | undefined;
  if (q?.before !== undefined && q?.before !== '') {
    const m = /^(\d+):([A-Za-z0-9-]+)$/.exec(String(q.before));
    if (!m) return { problem: 'before must be a run cursor from the previous page.', limit };
    before = { at: Number(m[1]), id: m[2]! };
  }
  return { automationId, status, limit, before };
}

export function listAutomationRuns(db: DB, q: ParsedRunQuery) {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.automationId) { where.push('automation_id = ?'); args.push(q.automationId); }
  if (q.status) { where.push('status = ?'); args.push(q.status); }
  if (q.before) { where.push('(started_at < ? OR (started_at = ? AND id < ?))'); args.push(q.before.at, q.before.at, q.before.id); }
  const sql = `SELECT * FROM automation_runs${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, id DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...args, q.limit + 1) as AutomationRunRow[];
  const hasMore = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    runs: page.map(serializeAutomationRun),
    hasMore,
    nextBefore: hasMore && last ? `${last.started_at}:${last.id}` : null,
  };
}

/** Guarded for hand-built test schemas that only create a subset of tables. */
export function recoverInterruptedAutomationRuns(db: DB, now = Date.now()): number {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'automation_runs'").get();
  if (!has) return 0;
  const rows = db.prepare("SELECT id, automation_id, started_at FROM automation_runs WHERE status = 'running'").all() as { id: string; automation_id: string | null; started_at: number }[];
  if (!rows.length) return 0;
  db.transaction(() => {
    for (const r of rows) {
      db.prepare("UPDATE automation_runs SET status = 'failed', finished_at = COALESCE(finished_at, ?), duration_ms = COALESCE(duration_ms, ?), error = COALESCE(error, 'Interrupted by an app restart') WHERE id = ?")
        .run(now, Math.max(0, now - r.started_at), r.id);
      if (r.automation_id) db.prepare("UPDATE automations SET last_run_status = 'failed' WHERE id = ? AND last_run_status = 'running'").run(r.automation_id);
    }
  })();
  return rows.length;
}

export function pruneAutomationRuns(db: DB, now = Date.now()): number {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'automation_runs'").get();
  if (!has) return 0;
  let removed = 0;
  db.transaction(() => {
    removed += db.prepare("DELETE FROM automation_runs WHERE status != 'running' AND started_at < ?").run(now - AUTOMATION_RETENTION_MS).changes;
    const extra = db.prepare("SELECT id FROM automation_runs WHERE status != 'running' ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?").all(AUTOMATION_KEEP_RUNS) as { id: string }[];
    for (const r of extra) removed += db.prepare('DELETE FROM automation_runs WHERE id = ?').run(r.id).changes;
  })();
  return removed;
}
