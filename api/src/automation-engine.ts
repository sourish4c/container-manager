/** Scheduler and runner for schedule automations. All Docker actions go through the existing Actions class. */
import crypto from 'node:crypto';
import type { DB } from './db.js';
import { ActionError, type Actions } from './actions.js';
import type { JobStore, Progress } from './jobs.js';
import type { Monitor } from './monitor.js';
import type { Updates } from './updates.js';
import { bus } from './bus.js';
import { redactLog } from './util.js';
import {
  AUTOMATION_MAX_MESSAGE, AUTOMATION_MAX_TARGETS, parseTargets, getAutomationRow, scheduleOfRow, selfTargetProblem,
  targetOverlapProblem, isValidTargetName, pruneAutomationRuns,
  type AutomationAction, type AutomationRow, type AutomationTarget, type AutomationTargetResult,
} from './automations.js';
import { nextRunAt } from './schedule.js';
import { NOOP_SELF_GUARD, SELF_GUARD_CODE, type SelfGuard } from './self.js';

export const AUTOMATION_MAX_CONCURRENT = 4;

export interface EngineDeps {
  db: DB;
  actions: Actions;
  jobs: JobStore;
  monitor: Monitor;
  updates: Pick<Updates, 'checkAll'>;
  selfGuard?: SelfGuard;
}

interface ResolvedTarget { kind: 'stack' | 'container'; name: string; containerId?: string }

function capMessage(raw: unknown): string {
  const text = String((raw as Error)?.message ?? raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return redactLog(text).slice(0, AUTOMATION_MAX_MESSAGE);
}

export function automationStepLabel(action: AutomationAction, t: Pick<AutomationTarget, 'kind' | 'name'>): string {
  const verb = action.charAt(0).toUpperCase() + action.slice(1);
  return `${verb} ${t.kind} ${t.name}`;
}

export function preflightAutomationTargets(db: DB, rule: { host_id: string; targets: string; action: AutomationAction; update_recreate: number }, selfGuard: SelfGuard = NOOP_SELF_GUARD): { problem?: string; resolved?: ResolvedTarget[] } {
  const host = db.prepare('SELECT id, name, status, orchestrator, conn_type FROM hosts WHERE id = ?').get(rule.host_id) as { id: string; name: string; status: string; orchestrator: string; conn_type: string } | undefined;
  if (!host) return { problem: 'Host no longer exists.' };
  if (host.orchestrator !== 'docker') return { problem: 'Host is not a Docker host.' };
  if (host.conn_type !== 'ssh') return { problem: 'Host is not reached over SSH.' };
  if (host.status !== 'online') return { problem: `Host is ${host.status}; a scheduled run needs the host online.` };
  const targets = parseTargets(rule.targets);
  if (!targets.length || targets.length > AUTOMATION_MAX_TARGETS) return { problem: 'The rule has no valid targets.' };
  for (const t of targets) {
    if (!isValidTargetName(t.name)) return { problem: `Invalid ${t.kind} target name.` };
  }
  const selfProblem = selfTargetProblem(db, rule.host_id, targets, selfGuard);
  if (selfProblem) return { problem: selfProblem };
  const overlap = targetOverlapProblem(db, rule.host_id, targets);
  if (overlap) return { problem: overlap };
  if (rule.update_recreate && rule.action !== 'update') return { problem: 'Recreate only applies to update rules.' };
  if (rule.update_recreate && !targets.some(t => t.kind === 'stack')) return { problem: 'Recreate requires a stack target.' };
  const resolved: ResolvedTarget[] = [];
  for (const t of targets) {
    if (t.kind === 'stack') {
      const rows = db.prepare('SELECT id FROM containers WHERE host_id = ? AND stack = ?').all(rule.host_id, t.name) as { id: string }[];
      if (!rows.length) return { problem: `Stack "${t.name}" was not found on the host.` };
      resolved.push({ kind: 'stack', name: t.name });
    } else {
      const rows = db.prepare('SELECT id, stack FROM containers WHERE host_id = ? AND name = ?').all(rule.host_id, t.name) as { id: string; stack: string | null }[];
      if (!rows.length) return { problem: `Container "${t.name}" was not found on the host.` };
      if (rows.length > 1) return { problem: `Container "${t.name}" is ambiguous on the host; refresh and try again.` };
      if (rule.action === 'update' && rows[0]!.stack) return { problem: `Container "${t.name}" is part of stack "${rows[0]!.stack}"; update the stack instead.` };
      resolved.push({ kind: 'container', name: t.name, containerId: rows[0]!.id });
    }
  }
  return { resolved };
}

export class AutomationEngine {
  private activeRules = new Set<string>();
  private activeHosts = new Set<string>();
  private tasks = new Set<Promise<void>>();
  private running = 0;
  private stopped = false;

  constructor(private d: EngineDeps) {}

  stop(): void { this.stopped = true; }

  async drain(): Promise<void> {
    this.stop();
    await Promise.allSettled([...this.tasks]);
  }

  /** Test hook: clear in-memory reservations after a failed/partial test. */
  resetForTests(): void {
    this.activeRules.clear();
    this.activeHosts.clear();
    this.tasks.clear();
    this.running = 0;
    this.stopped = false;
  }

  isActive(ruleId: string): boolean { return this.activeRules.has(ruleId); }
  isHostActive(hostId: string): boolean { return this.activeHosts.has(hostId); }

  startManual(ruleId: string, actor: string, now = Date.now()): { jobId: string; runId: string } {
    if (this.stopped) throw new ActionError('The server is shutting down.', 503);
    const rule = getAutomationRow(this.d.db, ruleId);
    if (!rule) throw new ActionError('Automation not found', 404);
    if (this.activeRules.has(rule.id)) throw new ActionError('This automation is already running.', 409);
    if (this.activeHosts.has(rule.host_id)) throw new ActionError('Another automation is already running on this host.', 409);
    if (this.running >= AUTOMATION_MAX_CONCURRENT) throw new ActionError('Too many automation runs are active; try again shortly.', 409);
    const selfProblem = selfTargetProblem(this.d.db, rule.host_id, parseTargets(rule.targets), this.d.selfGuard ?? NOOP_SELF_GUARD);
    if (selfProblem) throw new ActionError(selfProblem, 409, SELF_GUARD_CODE);
    return this.launch(rule, 'manual', actor, now);
  }

  /** Called by the 60-second scheduler tick. One active automation run per host, up to a global cap. */
  tick(now = new Date()): { started: number; skipped: number; busy: number } {
    if (this.stopped) return { started: 0, skipped: 0, busy: 0 };
    const due = this.d.db.prepare('SELECT * FROM automations WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC, id ASC LIMIT 100')
      .all(now.getTime()) as AutomationRow[];
    let started = 0, skipped = 0, busy = 0;
    for (const rule of due) {
      if (this.stopped) break;
      if (this.activeRules.has(rule.id)) {
        this.recordSkipped(rule, now.getTime());
        skipped++;
        continue;
      }
      if (this.activeHosts.has(rule.host_id)) { busy++; continue; }
      if (this.running >= AUTOMATION_MAX_CONCURRENT) { busy++; break; }
      const startedRule = this.startScheduled(rule, now.getTime());
      if (startedRule) started++;
      else busy++;
    }
    return { started, skipped, busy };
  }

  private startScheduled(rule: AutomationRow, now: number): boolean {
    try {
      if (this.activeRules.has(rule.id) || this.activeHosts.has(rule.host_id) || this.running >= AUTOMATION_MAX_CONCURRENT) return false;
      this.launch(rule, 'schedule', `automation:${rule.name}`, now);
      return true;
    } catch { return false; }
  }

  private recordSkipped(rule: AutomationRow, now: number): void {
    const schedule = scheduleOfRow(rule);
    const next = nextRunAt(schedule, new Date(now)) ?? now + 3600_000;
    const targets = parseTargets(rule.targets);
    const runId = crypto.randomUUID();
    const hostName = (this.d.db.prepare('SELECT name FROM hosts WHERE id = ?').get(rule.host_id) as { name: string } | undefined)?.name ?? '';
    const message = 'Previous run is still active';
    try {
      this.d.db.transaction(() => {
        this.d.db.prepare(`INSERT INTO automation_runs(id, automation_id, automation_name, trigger, host_id, host_name, targets, action, update_recreate, results, status, started_at, finished_at, duration_ms, error, actor)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          runId, rule.id, rule.name, 'schedule', rule.host_id, hostName, JSON.stringify(targets), rule.action, rule.update_recreate ? 1 : 0,
          '[]', 'skipped', now, now, 0, message, `automation:${rule.name}`,
        );
        this.d.db.prepare("UPDATE automations SET next_run_at = ?, last_run_at = ?, last_run_status = 'skipped' WHERE id = ?").run(next, now, rule.id);
      })();
    } catch { /* best effort */ }
    try {
      this.d.monitor.logEvent(rule.host_id, 'action', rule.name, `automation skipped (schedule): ${message} by automation:${rule.name} (Automation)`, { actor: `automation:${rule.name}`, category: 'automation' });
    } catch { /* audit is best effort */ }
    bus.changed('automations');
  }

  private launch(rule: AutomationRow, trigger: 'schedule' | 'manual', initiator: string, now: number): { jobId: string; runId: string } {
    const db = this.d.db;
    const targets = parseTargets(rule.targets);
    const hostName = (db.prepare('SELECT name FROM hosts WHERE id = ?').get(rule.host_id) as { name: string } | undefined)?.name ?? '';
    const actor = `automation:${rule.name}`;
    const runId = crypto.randomUUID();
    const schedule = scheduleOfRow(rule);
    const next = trigger === 'schedule' ? (nextRunAt(schedule, new Date(now)) ?? now + 3600_000) : rule.next_run_at;
    const initialResults: AutomationTargetResult[] = targets.map(t => ({ kind: t.kind, name: t.name, status: 'skipped', message: 'Not run' }));
    db.transaction(() => {
      db.prepare(`INSERT INTO automation_runs(id, automation_id, automation_name, trigger, host_id, host_name, targets, action, update_recreate, results, status, started_at, finished_at, duration_ms, error, actor)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?)`).run(
        runId, rule.id, rule.name, trigger, rule.host_id, hostName, JSON.stringify(targets), rule.action, rule.update_recreate ? 1 : 0,
        JSON.stringify(initialResults), 'running', now, trigger === 'schedule' ? actor : initiator,
      );
      if (trigger === 'schedule') {
        db.prepare("UPDATE automations SET next_run_at = ?, last_run_at = ?, last_run_status = 'running' WHERE id = ?").run(next, now, rule.id);
      } else {
        db.prepare("UPDATE automations SET last_run_at = ?, last_run_status = 'running' WHERE id = ?").run(now, rule.id);
      }
    })();
    this.activeRules.add(rule.id);
    this.activeHosts.add(rule.host_id);
    this.running++;
    let release!: () => void;
    const task = new Promise<void>(resolve => { release = resolve; });
    this.tasks.add(task);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.release(rule);
      this.tasks.delete(task);
      release();
      bus.changed('automations');
    };
    const steps = ['Preflight targets', ...targets.map(t => automationStepLabel(rule.action, t)), ...(rule.action === 'update' ? ['Refresh update status'] : [])];
    let jobId = '';
    try {
      const job = this.d.jobs.start(`Automation: ${rule.name}`, steps, async (progress) => {
        let results = initialResults.map(r => ({ ...r }));
        let finished = false;
        try {
          progress.step('Preflight targets');
          const pre = preflightAutomationTargets(db, rule, this.d.selfGuard ?? NOOP_SELF_GUARD);
          if (pre.problem) {
            const msg = capMessage(pre.problem);
            results = results.map(r => ({ ...r, status: 'skipped' as const, message: msg }));
            this.finishRun(rule, runId, trigger, initiator, actor, 'failed', results, `Preflight failed: ${msg}`, now);
            finished = true;
            throw new ActionError(`Preflight failed: ${msg}`);
          }
          for (let i = 0; i < targets.length; i++) {
            const t = targets[i]!;
            const label = automationStepLabel(rule.action, t);
            progress.step(label);
            const wrapped: Progress = {
              step: step => progress.step(`${label}: ${step}`),
              log: text => progress.log(`[${t.kind} ${t.name}] ${text}`),
            };
            try {
              let message: string;
              if (t.kind === 'stack') {
                message = await this.d.actions.stack(rule.host_id, t.name, rule.action, actor, wrapped, rule.action === 'update' && !!rule.update_recreate);
              } else {
                const rows = db.prepare('SELECT id, stack FROM containers WHERE host_id = ? AND name = ?').all(rule.host_id, t.name) as { id: string; stack: string | null }[];
                if (!rows.length) throw new Error(`Container "${t.name}" was not found.`);
                if (rows.length > 1) throw new Error(`Container "${t.name}" is ambiguous.`);
                if (rule.action === 'update' && rows[0]!.stack) throw new Error(`Container "${t.name}" is part of stack "${rows[0]!.stack}"; update the stack instead.`);
                message = await this.d.actions.container(rows[0]!.id, rule.action, actor, wrapped);
              }
              results[i] = { kind: t.kind, name: t.name, status: 'succeeded', message: capMessage(message) };
            } catch (e) {
              const msg = capMessage(e);
              results[i] = { kind: t.kind, name: t.name, status: 'failed', message: msg };
              progress.log(`[${t.kind} ${t.name}] failed: ${msg}`);
            }
            // Save progress after every target so a shutdown or crash preserves completed work.
            db.prepare('UPDATE automation_runs SET results = ? WHERE id = ?').run(JSON.stringify(results), runId);
          }
          if (rule.action === 'update' && results.some(r => r.status === 'succeeded')) {
            progress.step('Refresh update status');
            try { await this.d.updates.checkAll(rule.host_id); } catch { /* best effort refresh */ }
          }
          const failed = results.filter(r => r.status === 'failed').length;
          const succeeded = results.filter(r => r.status === 'succeeded').length;
          const status: 'succeeded' | 'partial' | 'failed' = failed === 0 ? 'succeeded' : succeeded === 0 ? 'failed' : 'partial';
          const error = failed ? `${failed} of ${targets.length} target${targets.length === 1 ? '' : 's'} failed` : null;
          this.finishRun(rule, runId, trigger, initiator, actor, status, results, error, now);
          finished = true;
          if (status !== 'succeeded') {
            const first = results.find(r => r.status === 'failed');
            throw new ActionError(`${error}${first ? `: ${first.kind} ${first.name} - ${first.message}` : ''}`.slice(0, 500));
          }
          return `Completed ${succeeded} target${succeeded === 1 ? '' : 's'}`;
        } catch (e) {
          if (!finished) {
            const msg = capMessage(e);
            this.finishRun(rule, runId, trigger, initiator, actor, 'failed', results, msg, now);
          }
          throw e;
        } finally {
          cleanup();
        }
      });
      jobId = job.id;
    } catch (e) {
      cleanup();
      throw e;
    }
    return { jobId, runId };
  }

  private release(rule: AutomationRow): void {
    if (this.activeRules.delete(rule.id)) {
      this.activeHosts.delete(rule.host_id);
      this.running = Math.max(0, this.running - 1);
    }
  }

  private finishRun(rule: AutomationRow, runId: string, trigger: 'schedule' | 'manual', initiator: string, actor: string, status: 'succeeded' | 'partial' | 'failed', results: AutomationTargetResult[], error: string | null, startedAt: number): void {
    const db = this.d.db;
    const finishedAt = Date.now();
    db.transaction(() => {
      db.prepare('UPDATE automation_runs SET status = ?, finished_at = ?, duration_ms = ?, results = ?, error = ? WHERE id = ?')
        .run(status, finishedAt, Math.max(0, finishedAt - startedAt), JSON.stringify(results), error, runId);
      db.prepare('UPDATE automations SET last_run_status = ? WHERE id = ?').run(status, rule.id);
    })();
    const message = `${trigger} run ${status}${error ? `: ${error}` : ` (${results.length} target${results.length === 1 ? '' : 's'})`} by ${actor} (Automation)`;
    try {
      this.d.monitor.logEvent(rule.host_id, status === 'succeeded' ? 'action' : 'action-failed', rule.name, message.slice(0, 400), { actor: trigger === 'manual' ? initiator : actor, category: 'automation' });
    } catch { /* audit is best effort */ }
    try { pruneAutomationRuns(db); } catch { /* pruning is best effort */ }
    bus.changed('automations');
  }
}
