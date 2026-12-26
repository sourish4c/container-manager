/** Pure backup planning helpers: naming, schedule maths, retention, mount safety and database detection. */
import crypto from 'node:crypto';
import { config } from './config.js';
import { normalizeHostPath } from './util.js';

export type BackupSourceKind = 'stack' | 'container' | 'volume';
export interface BackupSource { kind: BackupSourceKind; hostId: string; name: string }

export interface BackupOptions {
  volumes: boolean;
  anonymous: boolean;
  binds: string[];
  /** Explicit dialog selection (volume:* and bind:* keys). Absent on plans uses the booleans above. */
  volumeKeys?: string[];
  stackFolder: boolean;
  config: boolean;
  dbDumps: boolean;
  dbRaw: boolean;
  /** Explicit DB service selection; absent means every detected database. */
  dbs?: string[];
  pause: boolean;
  pauseOthers: boolean;
}

export const DEFAULT_OPTIONS: BackupOptions = {
  volumes: true, anonymous: true, binds: [], stackFolder: true, config: true,
  dbDumps: true, dbRaw: true, pause: true, pauseOthers: false,
};

export type ScheduleKind = 'manual' | 'hourly' | 'daily' | 'weekly' | 'cron';
export interface BackupSchedule { kind: ScheduleKind; intervalHours?: number; hour?: number; minute?: number; weekday?: number; cron?: string }
export interface RetentionPolicy { latest: number; daily: number; weekly: number; monthly: number }
export const DEFAULT_RETENTION: RetentionPolicy = { latest: 3, daily: 7, weekly: 4, monthly: 6 };
/** Manual snapshots kept per source. */
export const KEEP_MANUAL = 5;

export const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
export const TARGET_NAME_RE = /^[A-Za-z0-9 ._-]{1,60}$/;
export const SMB_SHARE_RE = /^[A-Za-z0-9 ._$-]{1,80}$/;
export const SMB_USER_RE = /^[A-Za-z0-9_.@\\-]{1,80}$/;
export const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^[0-9a-fA-F:]+$/;
export const USER_RE = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$/;

/** Target path must be an absolute POSIX path or `~/...`; no control characters or shell-hostile newlines. */
export function validRemotePath(p: string): boolean {
  if (typeof p !== 'string' || !p || p.length > 400 || /[\r\n\0\t]/.test(p)) return false;
  if (p.startsWith('~/')) return p.length === 2 || normalizeHostPath(`/${p.slice(2)}`) !== null;
  return p.startsWith('/') && normalizeHostPath(p) !== null;
}

/** A relative sub-path inside a share/path: no traversal, no leading slash, segments of safe characters. */
export function cleanSubpath(p: string): string | null {
  if (p === undefined || p === null || p === '') return '';
  if (typeof p !== 'string' || p.length > 300 || /[\r\n\0"'\\]/.test(p)) return null;
  const parts = p.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  if (parts.some(x => x === '.' || x === '..' || !/^[A-Za-z0-9 ._-]+$/.test(x))) return null;
  return parts.join('/');
}

export const safeSlug = (s: string): string => s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'item';

export function snapshotFilename(kind: BackupSourceKind, name: string, at = new Date(), id = crypto.randomBytes(4).toString('hex')): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-');
  return `snap-${kind}-${safeSlug(name)}-${stamp}-${id}.tar.gz`;
}

/** Object key stored under a target root: one folder per host and the snapshot filename. */
export const snapshotObjectKey = (hostName: string, filename: string): string => `${safeSlug(hostName)}/${filename}`;
export const SNAPSHOT_FILE_RE = /^snap-(stack|container|volume)-[A-Za-z0-9_-]+-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}\.tar\.gz(\.cmenc)?$/;
export const OBJECT_KEY_RE = /^[A-Za-z0-9_-]{1,60}\/snap-(stack|container|volume)-[A-Za-z0-9_-]+-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}\.tar\.gz(\.cmenc)?$/;

/** Docker sockets and system paths that must never be archived from a bind mount. `/root` can be allowed with CM_BACKUP_ALLOW_ROOT=true. */
const PROTECTED_PATHS = ['/', '/proc', '/sys', '/dev', '/boot', '/root', '/etc', '/var/run/docker.sock', '/run/docker.sock', '/var/lib/docker'];
export function isProtectedPath(p: string, allowRoot = config.backupAllowRoot): boolean {
  if (!p || !p.startsWith('/')) return false;
  const norm = normalizeHostPath(p);
  if (!norm) return true;
  if (norm === '/') return true;
  return PROTECTED_PATHS.some(x => x !== '/' && !(allowRoot && x === '/root') && (norm === x || norm.startsWith(`${x}/`)));
}

export function isWithin(child: string, parent: string): boolean {
  const c = normalizeHostPath(child);
  const p = normalizeHostPath(parent);
  if (!c || !p || p === '/') return false; // never treat the whole filesystem as a stack folder
  return c === p || c.startsWith(`${p}/`);
}

/** Docker creates anonymous volumes with a 64-hex id as their name. */
export const isAnonymousVolume = (name: string): boolean => /^[a-f0-9]{64}$/.test(name);

/** Collect a host's named, non-anonymous volumes from a set of mount records. */
export interface MountRecord {
  type: 'volume' | 'bind';
  name: string;
  source: string;
  destination: string;
  rw: boolean;
  service: string;
}

export interface VolumeEntry {
  key: string;
  type: 'volume' | 'bind';
  name: string;
  source: string;
  destination: string;
  usedBy: string[];
  anonymous: boolean;
  insideStackFolder: boolean;
  selectable: boolean;
  excludedReason?: string;
  defaultSelected: boolean;
}

export interface StackFolderInfo { path: string; exists?: boolean }

/**
 * Turns raw mounts from every container of a stack/container into dialog entries.
 * Named volumes are deduplicated by volume name; binds are deduplicated by host path.
 * Bind mounts inside the stack folder are not offered separately (the stack folder covers them).
 */
export function buildVolumeEntries(mounts: MountRecord[], stackFolder: string | null): VolumeEntry[] {
  const out = new Map<string, VolumeEntry>();
  for (const m of mounts) {
    if (m.type === 'volume') {
      if (!m.name) continue;
      const anonymous = isAnonymousVolume(m.name);
      const key = `volume:${m.name}`;
      const cur = out.get(key);
      if (cur) {
        if (!cur.usedBy.includes(m.service)) cur.usedBy.push(m.service);
        continue;
      }
      out.set(key, {
        key, type: 'volume', name: m.name, source: m.source || m.name, destination: m.destination,
        usedBy: [m.service], anonymous, insideStackFolder: false,
        selectable: true, defaultSelected: true,
      });
    } else {
      const src = m.source;
      if (!src) continue;
      const inside = !!stackFolder && isWithin(src, stackFolder);
      const protectedPath = isProtectedPath(src);
      const key = `bind:${src}`;
      const cur = out.get(key);
      if (cur) { if (!cur.usedBy.includes(m.service)) cur.usedBy.push(m.service); continue; }
      out.set(key, {
        key, type: 'bind', name: src, source: src, destination: m.destination,
        usedBy: [m.service], anonymous: false, insideStackFolder: inside,
        selectable: !inside && !protectedPath,
        excludedReason: protectedPath ? 'Protected system path' : inside ? 'Inside the stack folder' : undefined,
        defaultSelected: false,
      });
    }
  }
  return [...out.values()];
}

export interface DbInfo { service: string; container: string; engine: 'postgres' | 'mysql' | 'mariadb' | 'redis' | 'mongo' | 'other'; image: string; supported: boolean; reason?: string }

export function detectDb(image: string, envKeys: string[]): { engine: DbInfo['engine']; supported: boolean; reason?: string } | null {
  const img = image.toLowerCase();
  const keys = new Set(envKeys.map(k => k.toUpperCase()));
  if (/(^|[/_:])postgres|postgis|timescaledb|cockroach/.test(img) || keys.has('POSTGRES_DB') || keys.has('POSTGRES_PASSWORD')) return { engine: 'postgres', supported: true };
  if (/(^|[/_:])mariadb/.test(img) || keys.has('MARIADB_ROOT_PASSWORD') || keys.has('MARIADB_DATABASE')) return { engine: 'mariadb', supported: true };
  if (/(^|[/_:])mysql|percona/.test(img) || keys.has('MYSQL_ROOT_PASSWORD') || keys.has('MYSQL_DATABASE')) return { engine: 'mysql', supported: true };
  if (/(^|[/_:])redis|valkey/.test(img) || keys.has('REDIS_PASSWORD')) return { engine: 'redis', supported: true };
  if (/(^|[/_:])mongo/.test(img) || keys.has('MONGO_INITDB_ROOT_USERNAME')) return { engine: 'mongo', supported: false, reason: 'MongoDB dumps are not supported in this version; the raw volume is copied instead.' };
  return null;
}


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
  // hourly: every N hours at the given minute, anchored at midnight
  const interval = schedule.intervalHours ?? 6;
  const d = new Date(after); d.setMinutes(minute, 0, 0);
  for (let i = 0; i < 24 * 8; i++) {
    if (d.getHours() % interval === 0 && d.getTime() > after.getTime()) return d.getTime();
    d.setHours(d.getHours() + 1);
  }
  return after.getTime() + interval * 3600_000;
}

export function endOfDay(d: Date): string { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
export function monthKey(d: Date): string { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
/** Monday-based week key, local time. */
export function weekKey(d: Date): string {
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  const day = (x.getDay() + 6) % 7; // Monday = 0
  x.setDate(x.getDate() - day);
  return endOfDay(x);
}

export interface RetentionItem { id: string; createdAt: number }
/** Keeps the newest items in each retention bucket; anything else is pruned. */
export function selectRetention(items: RetentionItem[], policy: RetentionPolicy): { keep: string[]; prune: string[] } {
  const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt);
  const keep = new Set<string>();
  const latest = Math.max(0, policy.latest ?? 0);
  for (const it of sorted.slice(0, latest)) keep.add(it.id);
  const bucket = (keyFn: (d: Date) => string, limit: number) => {
    if (limit <= 0) return;
    const seen = new Map<string, number>();
    for (const it of sorted) {
      const k = keyFn(new Date(it.createdAt));
      const n = seen.get(k) ?? 0;
      if (n < limit) { keep.add(it.id); seen.set(k, n + 1); }
    }
  };
  // Newest N distinct days/weeks/months each contribute one snapshot per bucket; caps limit total buckets kept.
  const byDay = new Map<string, string>(); const byWeek = new Map<string, string>(); const byMonth = new Map<string, string>();
  for (const it of sorted) {
    const d = new Date(it.createdAt);
    for (const [map, key, cap] of [[byDay, endOfDay(d), policy.daily], [byWeek, weekKey(d), policy.weekly], [byMonth, monthKey(d), policy.monthly]] as const) {
      if (cap > 0 && !map.has(key) && map.size < cap) map.set(key, it.id);
    }
  }
  for (const m of [byDay, byWeek, byMonth]) for (const id of m.values()) keep.add(id);
  const keepList = sorted.filter(x => keep.has(x.id)).map(x => x.id);
  const prune = sorted.filter(x => !keep.has(x.id)).map(x => x.id);
  return { keep: keepList, prune };
}

/** Which retention buckets each snapshot occupies: L latest, D daily, W weekly, M monthly. */
export function retentionTags(items: RetentionItem[], policy: RetentionPolicy): Record<string, string[]> {
  const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt);
  const tags = new Map<string, Set<string>>();
  const add = (id: string, tag: string) => { const set = tags.get(id) ?? new Set<string>(); set.add(tag); tags.set(id, set); };
  for (const it of sorted.slice(0, Math.max(0, policy.latest ?? 0))) add(it.id, 'L');
  const buckets = (keyFn: (d: Date) => string, cap: number, tag: string) => {
    const seen = new Set<string>();
    for (const it of sorted) {
      const k = keyFn(new Date(it.createdAt));
      if (seen.has(k)) continue;
      if (seen.size >= cap) break;
      seen.add(k);
      add(it.id, tag);
    }
  };
  buckets(endOfDay, policy.daily ?? 0, 'D');
  buckets(weekKey, policy.weekly ?? 0, 'W');
  buckets(monthKey, policy.monthly ?? 0, 'M');
  return Object.fromEntries([...tags].map(([id, set]) => [id, [...set]]));
}

export function validateRetention(input: any): { retention: RetentionPolicy; problem?: string } {
  const n = (v: any, d: number) => v === undefined ? d : Number(v);
  const r = { latest: n(input?.latest, DEFAULT_RETENTION.latest), daily: n(input?.daily, DEFAULT_RETENTION.daily), weekly: n(input?.weekly, DEFAULT_RETENTION.weekly), monthly: n(input?.monthly, DEFAULT_RETENTION.monthly) };
  if (Object.values(r).some(v => !Number.isInteger(v) || v < 0 || v > 1000)) return { retention: r, problem: 'Retention counts must be whole numbers between 0 and 1000.' };
  if (r.latest + r.daily + r.weekly + r.monthly === 0) return { retention: r, problem: 'Keep at least one snapshot (latest, daily, weekly or monthly).' };
  return { retention: r };
}

export function validateOptions(input: any, defaults: BackupOptions = DEFAULT_OPTIONS): { options: BackupOptions; problem?: string } {
  const b = input && typeof input === 'object' ? input : {};
  const binds = Array.isArray(b.binds) ? b.binds.filter((x: any) => typeof x === 'string' && x.length > 0 && x.length < 500) : [...defaults.binds];
  if (binds.length > 100) return { options: { ...DEFAULT_OPTIONS }, problem: 'Too many bind mounts selected.' };
  const volumeKeys = Array.isArray(b.volumeKeys) ? b.volumeKeys.filter((x: any) => typeof x === 'string' && /^(volume|bind):/.test(x) && x.length < 500).slice(0, 200) : undefined;
  const dbs = Array.isArray(b.dbs) ? b.dbs.filter((x: any) => typeof x === 'string' && x.length > 0 && x.length < 100).slice(0, 40) : undefined;
  const options: BackupOptions = {
    volumes: b.volumes !== false, anonymous: b.anonymous !== false, binds, stackFolder: b.stackFolder !== false,
    config: b.config !== false, dbDumps: b.dbDumps !== false, dbRaw: b.dbRaw !== false,
    pause: b.pause !== false, pauseOthers: b.pauseOthers === true,
  };
  if (volumeKeys !== undefined) options.volumeKeys = volumeKeys;
  if (dbs !== undefined) options.dbs = dbs;
  return { options };
}

export function sourceKey(s: BackupSource): string { return `${s.hostId}:${s.kind}:${s.name}`; }

export function validateSource(input: any): { source?: BackupSource; problem?: string } {
  if (!input || typeof input !== 'object') return { problem: 'A backup source is required.' };
  const kind = input.kind;
  if (!['stack', 'container', 'volume'].includes(kind)) return { problem: 'Source kind must be stack, container or volume.' };
  const hostId = String(input.hostId ?? '');
  const name = String(input.name ?? '');
  if (!hostId) return { problem: 'Host is required.' };
  if (!name || name.length > 120 || /[\r\n\0]/.test(name)) return { problem: 'Source name is invalid.' };
  return { source: { kind, hostId, name } };
}
