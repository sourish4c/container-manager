/** Pure helpers for the Automations page; tested from api/test with no React tooling. */
import type { Container, Host, Stack } from './types';
import { selfTargetReason } from './self';

export const AUTOMATION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/;
export const AUTOMATION_MAX_TARGETS = 50;
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
export const ACTIONS = ['start', 'stop', 'restart', 'update'] as const;
export type AutomationAction = (typeof ACTIONS)[number];
export type AutomationTargetKind = 'stack' | 'container';
export interface AutomationTarget { kind: AutomationTargetKind; name: string }
export type AutomationScheduleKind = 'hourly' | 'daily' | 'weekly' | 'cron';
export interface AutomationScheduleView { kind: AutomationScheduleKind; intervalHours?: number; hour?: number; minute?: number; weekday?: number; cron?: string }

export const defaultSchedule = (): AutomationScheduleView => ({ kind: 'daily', hour: 2, minute: 0, weekday: 1, intervalHours: 6, cron: '0 2 * * *' });
export const targetKey = (t: AutomationTarget): string => `${t.kind}:${t.name}`;
export const actionLabel = (a: string): string => a ? a.charAt(0).toUpperCase() + a.slice(1) : '';
export const targetKindLabel = (k: string): string => k === 'stack' ? 'Stack' : 'Container';

export function isDockerSshHost(h: Pick<Host, 'orchestrator' | 'connType'>): boolean {
  return h.orchestrator === 'docker' && h.connType === 'ssh';
}

export function scheduleText(s: AutomationScheduleView): string {
  const t = `${String(s.hour ?? 2).padStart(2, '0')}:${String(s.minute ?? 0).padStart(2, '0')}`;
  if (s.kind === 'daily') return `daily ${t}`;
  if (s.kind === 'weekly') return `weekly ${WEEKDAYS[s.weekday ?? 0]} ${t}`;
  if (s.kind === 'cron') return `cron ${s.cron ?? ''}`;
  return `every ${s.intervalHours ?? 6}h at :${String(s.minute ?? 0).padStart(2, '0')}`;
}

export function scheduleProblem(s: AutomationScheduleView): string | null {
  if (s.kind === 'cron') return (s.cron ?? '').trim() ? null : 'Cron expression is required.';
  if (s.kind === 'hourly') {
    const n = Number(s.intervalHours);
    if (!Number.isInteger(n) || n < 1 || n > 168) return 'Interval must be a whole number from 1 to 168 hours.';
    const m = Number(s.minute);
    if (!Number.isInteger(m) || m < 0 || m > 59) return 'Minute must be 0 to 59.';
    return null;
  }
  const m = Number(s.minute);
  if (!Number.isInteger(m) || m < 0 || m > 59) return 'Minute must be 0 to 59.';
  const h = Number(s.hour);
  if (!Number.isInteger(h) || h < 0 || h > 23) return 'Hour must be 0 to 23.';
  if (s.kind === 'weekly') {
    const d = Number(s.weekday);
    if (!Number.isInteger(d) || d < 0 || d > 6) return 'Weekday must be Sunday to Saturday.';
  }
  return null;
}

export interface TargetOption {
  key: string; kind: AutomationTargetKind; name: string; eligible: boolean; reason?: string;
}

/** Options for one host, marking stack-member containers ineligible for update. */
export function targetOptions(hostId: string, stacks: Stack[], containers: Container[], action: AutomationAction): TargetOption[] {
  const out: TargetOption[] = [];
  for (const s of stacks.filter(x => x.hostId === hostId).sort((a, b) => a.name.localeCompare(b.name))) {
    const self = !!s.self;
    out.push({ key: targetKey({ kind: 'stack', name: s.name }), kind: 'stack', name: s.name, eligible: !self, reason: self ? selfTargetReason('stack', s.name) : undefined });
  }
  for (const c of containers.filter(x => x.hostId === hostId).sort((a, b) => a.name.localeCompare(b.name))) {
    if (c.self) {
      out.push({ key: targetKey({ kind: 'container', name: c.name }), kind: 'container', name: c.name, eligible: false, reason: selfTargetReason('container', c.name) });
      continue;
    }
    const blocked = action === 'update' && !!c.stack;
    out.push({
      key: targetKey({ kind: 'container', name: c.name }), kind: 'container', name: c.name,
      eligible: !blocked, reason: blocked ? `Part of stack ${c.stack}; update the stack instead.` : undefined,
    });
  }
  return out;
}

/** Problems with the current selection: missing/ineligible targets and the cap. */
export function targetTouchesSelf(t: AutomationTarget, hostId: string, stacks: Stack[], containers: Container[]): boolean {
  if (t.kind === 'stack') return stacks.some(s => s.hostId === hostId && s.name === t.name && s.self);
  return containers.some(c => c.hostId === hostId && c.name === t.name && c.self);
}

export function targetSelectionProblems(selected: AutomationTarget[], options: TargetOption[], action: AutomationAction): Record<string, string> {
  const byKey = new Map(options.map(o => [o.key, o]));
  const out: Record<string, string> = {};
  for (const t of selected) {
    const key = targetKey(t);
    const o = byKey.get(key);
    if (!o) out[key] = 'Not found on the selected host.';
    else if (!o.eligible) out[key] = o.reason ?? (action === 'update' ? 'This target cannot be updated directly.' : 'Ineligible target.');
  }
  return out;
}

export function formProblem(input: {
  name: string; hostId: string; selected: AutomationTarget[]; options: TargetOption[]; action: AutomationAction; updateRecreate: boolean; schedule: AutomationScheduleView;
}): string | null {
  const name = input.name.trim();
  if (!name) return 'Name is required.';
  if (!AUTOMATION_NAME_RE.test(name)) return 'Name: letters, digits, dot, dash or underscore (max 60), no spaces.';
  if (!input.hostId) return 'Pick a Docker host.';
  if (!input.selected.length) return 'Pick at least one stack or container.';
  if (input.selected.length > AUTOMATION_MAX_TARGETS) return `A rule can target at most ${AUTOMATION_MAX_TARGETS} stacks or containers.`;
  const problems = targetSelectionProblems(input.selected, input.options, input.action);
  const first = Object.values(problems)[0];
  if (first) return first;
  if (input.updateRecreate && input.action !== 'update') return 'Recreate only applies to the update action.';
  if (input.updateRecreate && input.action === 'update' && !input.selected.some(t => t.kind === 'stack')) return 'Recreate requires at least one stack target.';
  return scheduleProblem(input.schedule);
}

export function statusBadgeClass(status: string | null | undefined): string {
  if (status === 'succeeded') return 'green';
  if (status === 'partial') return 'amber';
  if (status === 'failed') return 'red';
  if (status === 'running') return 'accent';
  return 'gray';
}
export const readableStatus = (s: string | null | undefined): string => !s ? 'Never' : s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

export function formatServerTime(ts: number | null | undefined, timezone?: string | null): string {
  if (!ts) return '—';
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  try { return new Intl.DateTimeFormat(undefined, { ...opts, ...(timezone ? { timeZone: timezone } : {}) }).format(new Date(ts)); }
  catch { return new Date(ts).toLocaleString(undefined, opts); }
}

export function relativeFuture(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return '';
  const diff = ts - now;
  if (diff <= 0) return 'due now';
  if (diff < 60_000) return 'in <1 min';
  if (diff < 3_600_000) return `in ${Math.ceil(diff / 60_000)} min`;
  if (diff < 86_400_000) return `in ${Math.round(diff / 3_600_000)} h`;
  return `in ${Math.round(diff / 86_400_000)} d`;
}
