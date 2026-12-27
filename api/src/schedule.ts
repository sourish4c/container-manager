/** Pure schedule parsing and next-run helpers shared by backups and automations. */

export type ScheduleKind = 'manual' | 'hourly' | 'daily' | 'weekly' | 'cron';
export interface BackupSchedule { kind: ScheduleKind; intervalHours?: number; hour?: number; minute?: number; weekday?: number; cron?: string }

export interface CronSpec { minutes: Set<number>; hours: Set<number>; dom: Set<number>; months: Set<number>; dow: Set<number>; domRestricted: boolean; dowRestricted: boolean; source: string }

function cronField(raw: string, min: number, max: number, label: string): { set?: Set<number>; problem?: string } {
  const set = new Set<number>();
  for (const item of raw.split(',')) {
    if (!item) return { problem: `Empty ${label} field.` };
    const stepSplit = item.split('/');
    if (stepSplit.length > 2) return { problem: `Invalid ${label} field: ${item}` };
    const step = stepSplit[1] === undefined ? 1 : Number(stepSplit[1]);
    if (!Number.isInteger(step) || step < 1) return { problem: `Invalid step in ${label}.` };
    const range = stepSplit[0]!;
    let lo: number, hi: number;
    if (range === '*' || range === '?') { lo = min; hi = max; }
    else if (/^\d+$/.test(range)) { lo = hi = Number(range); }
    else if (/^(\d+)-(\d+)$/.test(range)) { const m = /^(\d+)-(\d+)$/.exec(range)!; lo = Number(m[1]); hi = Number(m[2]); }
    else return { problem: `Invalid ${label} field: ${item}` };
    if (lo < min || hi > max || lo > hi) return { problem: `${label} value out of range: ${item}` };
    for (let n = lo; n <= hi; n += step) set.add(n);
  }
  return { set };
}

/** Parses a five-field cron expression: minute hour day-of-month month day-of-week. */
export function parseCron(expr: string): { spec?: CronSpec; problem?: string } {
  const raw = String(expr ?? '').trim();
  if (!raw) return { problem: 'Cron expression is required.' };
  const fields = raw.split(/\s+/);
  if (fields.length !== 5) return { problem: 'Cron expression needs five fields: minute hour day-of-month month day-of-week.' };
  const [m, h, dom, mon, dow] = fields;
  const min = cronField(m!, 0, 59, 'minute');
  const hr = cronField(h!, 0, 23, 'hour');
  const day = cronField(dom!, 1, 31, 'day-of-month');
  const month = cronField(mon!, 1, 12, 'month');
  const weekday = cronField(dow!, 0, 7, 'day-of-week');
  for (const f of [min, hr, day, month, weekday]) if (f.problem) return { problem: f.problem };
  if (weekday.set!.has(7)) { weekday.set!.delete(7); weekday.set!.add(0); }
  return { spec: { minutes: min.set!, hours: hr.set!, dom: day.set!, months: month.set!, dow: weekday.set!, domRestricted: dom !== '*', dowRestricted: dow !== '*', source: raw } };
}

export function cronMatches(spec: CronSpec, d: Date): boolean {
  if (!spec.minutes.has(d.getMinutes()) || !spec.hours.has(d.getHours()) || !spec.months.has(d.getMonth() + 1)) return false;
  const domOk = spec.dom.has(d.getDate());
  const dowOk = spec.dow.has(d.getDay());
  if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk;
  if (spec.domRestricted) return domOk;
  if (spec.dowRestricted) return dowOk;
  return true;
}

export function nextCronRun(expr: string, after: Date): { at: number | null; problem?: string } {
  const p = parseCron(expr);
  if (!p.spec) return { at: null, problem: p.problem };
  const d = new Date(after); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
  const end = after.getTime() + 5 * 366 * 86400000;
  while (d.getTime() <= end) {
    if (cronMatches(p.spec, d)) return { at: d.getTime() };
    d.setMinutes(d.getMinutes() + 1);
  }
  return { at: null, problem: 'Cron expression never fires in the next five years.' };
}

export function validateSchedule(input: any): { schedule: BackupSchedule; problem?: string } {
  const kind = input?.kind ?? 'manual';
  if (!['manual', 'hourly', 'daily', 'weekly', 'cron'].includes(kind)) return { schedule: { kind: 'manual' }, problem: 'Schedule kind must be manual, hourly, daily, weekly or cron.' };
  if (kind === 'cron') {
    const cron = String(input?.cron ?? '').trim();
    const p = parseCron(cron);
    if (p.problem) return { schedule: { kind }, problem: p.problem };
    return { schedule: { kind, cron } };
  }
  const hour = Number(input?.hour ?? 2);
  const minute = Number(input?.minute ?? 0);
  const weekday = Number(input?.weekday ?? 0);
  const intervalHours = Number(input?.intervalHours ?? 6);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return { schedule: { kind }, problem: 'Minute must be 0 to 59.' };
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return { schedule: { kind }, problem: 'Hour must be 0 to 23.' };
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return { schedule: { kind }, problem: 'Weekday must be 0 (Sunday) to 6 (Saturday).' };
  if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 168) return { schedule: { kind }, problem: 'Interval must be 1 to 168 hours.' };
  return { schedule: { kind, hour, minute, weekday, intervalHours } };
}

/**
 * Next scheduled run strictly after `after`, in the server's local timezone (the same zone the settings
 * page reports). Manual schedules never run on their own.
 */
export function nextRunAt(schedule: BackupSchedule, after: Date): number | null {
  if (schedule.kind === 'manual') return null;
  if (schedule.kind === 'cron') return nextCronRun(schedule.cron ?? '', after).at;
  const hour = schedule.hour ?? 2;
  const minute = schedule.minute ?? 0;
  if (schedule.kind === 'daily') {
    const d = new Date(after); d.setHours(hour, minute, 0, 0);
    if (d.getTime() <= after.getTime()) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  if (schedule.kind === 'weekly') {
    const want = schedule.weekday ?? 0;
    const d = new Date(after); d.setHours(hour, minute, 0, 0);
    let add = (want - d.getDay() + 7) % 7;
    if (add === 0 && d.getTime() <= after.getTime()) add = 7;
    d.setDate(d.getDate() + add);
    return d.getTime();
  }
  // hourly: every N hours at the given minute, anchored at local midnight. Using elapsed intervals
  // also makes N > 24 (for example every 48 hours or every week) behave as documented.
  const interval = schedule.intervalHours ?? 6;
  const step = interval * 3600_000;
  const anchor = new Date(2000, 0, 1, 0, minute, 0, 0).getTime();
  let k = Math.floor((after.getTime() - anchor) / step) + 1;
  let t = anchor + k * step;
  while (t <= after.getTime()) t = anchor + (++k) * step;
  return t;
}
