/** Protection for the Container Manager instance's own container and Compose stack. */
import fs from 'node:fs';
import os from 'node:os';
import type { DB } from './db.js';
import { normalizeHostPath } from './util.js';

export const SELF_GUARD_CODE = 'self_update_blocked';
export const SELF_ACTION_MESSAGE = 'Container Manager cannot manage its own container from inside itself. Upgrade it from the host instead (docker compose pull && docker compose up -d, or scripts/deploy-remote.sh for a local source build), or use another Container Manager instance.';
export const SELF_RESTORE_MESSAGE = "This restore targets Container Manager's own stack or volume. Restore it from the host outside Container Manager.";
export const SELF_PAUSE_MESSAGE = 'Container Manager cannot pause its own container for a backup. Run the backup without pausing.';
export const SELF_CREATE_MESSAGE = 'That stack or container name belongs to this Container Manager instance; choose a different name.';

export type SelfDetectSource = 'env' | 'mountinfo' | 'hostname' | 'none';
export interface SelfDetection { id: string | null; source: SelfDetectSource; warning?: string }
export interface SelfGuard {
  id: string | null;
  source: SelfDetectSource;
  warning?: string;
  active: boolean;
  isSelf(containerId: unknown): boolean;
  rememberedRows?: SelfRow[];
}
export interface SelfRow {
  id: string; host_id: string; container_id: string; name: string; stack: string | null;
  working_dir?: string | null; config_files?: string | null; volumes?: string | null;
  restart_policy?: string | null;
}
export interface SelfMetadata {
  hostId: string; containerIds: string[]; names: string[]; stacks: string[];
  workingDirs: string[]; configPaths: string[]; namedVolumes: string[]; bindSources: string[];
}
export interface SelfSources { env?: Record<string, string | undefined>; hostname?: string; mountinfo?: string | null }

const HEX_ID_RE = /^[a-f0-9]{12,64}$/;
const MIN_ID_LEN = 12;

export function normalizeSelfId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim().toLowerCase();
  return HEX_ID_RE.test(id) ? id : null;
}

function decodeMountinfo(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

/** Extract 64-char Docker/Podman container ids from mountinfo path roots. */
export function parseMountinfoSelfIds(mountinfo: string): string[] {
  const ids = new Set<string>();
  for (const line of mountinfo.split('\n')) {
    if (!line.includes('containers')) continue;
    const decoded = decodeMountinfo(line);
    const re = /(?:^|[/\s])containers\/([a-f0-9]{64})\/(?:userdata\/)?(?:hosts|hostname|resolv\.conf)(?=$|[/\s])/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(decoded))) ids.add(m[1]!.toLowerCase());
  }
  return [...ids];
}

export function detectSelfId(sources: SelfSources = {}): SelfDetection {
  const env = sources.env ?? process.env;
  const hostname = sources.hostname ?? os.hostname();
  let warning: string | undefined;
  const rawEnv = env.CM_SELF_CONTAINER_ID;
  if (rawEnv !== undefined && rawEnv.trim() !== '') {
    const envId = normalizeSelfId(rawEnv);
    if (envId) return { id: envId, source: 'env' };
    warning = 'Ignoring invalid CM_SELF_CONTAINER_ID (expected 12-64 hex characters); falling back to auto-detection.';
  }
  let mountinfo = sources.mountinfo;
  if (mountinfo === undefined) {
    try { mountinfo = fs.readFileSync('/proc/self/mountinfo', 'utf8'); }
    catch { mountinfo = null; }
  }
  const hostId = normalizeSelfId(hostname);
  if (mountinfo) {
    const ids = parseMountinfoSelfIds(mountinfo);
    const chosen = ids.length === 1 ? ids[0] : hostId ? ids.find(id => id.startsWith(hostId) || hostId.startsWith(id)) : undefined;
    if (chosen) return { id: chosen, source: 'mountinfo', ...(warning ? { warning } : {}) };
    if (ids.length > 1) warning = `${warning ? `${warning} ` : ''}Multiple container ids found in /proc/self/mountinfo; not guessing.`.trim();
  }
  if (hostId) return { id: hostId, source: 'hostname', ...(warning ? { warning } : {}) };
  return { id: null, source: 'none', ...(warning ? { warning } : {}) };
}

export function detectSelfGuard(): SelfGuard {
  return createSelfGuard(detectSelfId());
}

export function createSelfGuard(input?: SelfDetection | string | null): SelfGuard {
  let id: string | null; let source: SelfDetectSource = 'none'; let warning: string | undefined;
  if (typeof input === 'string') id = normalizeSelfId(input);
  else if (input && typeof input === 'object') { id = normalizeSelfId(input.id); source = input.source; warning = input.warning; }
  else id = null;
  if (!id) source = 'none';
  return {
    id, source, warning, active: !!id,
    isSelf(containerId: unknown): boolean { return selfIdMatches(id, containerId); },
  };
}

export const NOOP_SELF_GUARD: SelfGuard = createSelfGuard({ id: null, source: 'none' });

/** Symmetric prefix match: 12-char hostname ids match 64-char container/container-id prefixes and vice versa. */
export function selfIdMatches(a: unknown, b: unknown): boolean {
  const x = normalizeSelfId(a), y = normalizeSelfId(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const short = x.length <= y.length ? x : y, long = x.length <= y.length ? y : x;
  return short.length >= MIN_ID_LEN && long.startsWith(short);
}

export function parseContainerVolumes(raw: unknown): { volumes: string[]; binds: string[] } {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { list = []; }
  }
  const volumes: string[] = [], binds: string[] = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string' || !item) continue;
    const source = item.split(':')[0] ?? '';
    if (!source) continue;
    if (source.startsWith('/')) binds.push(normalizeHostPath(source) ?? source);
    else if (source.length > 0) volumes.push(source);
  }
  return { volumes: [...new Set(volumes)], binds: [...new Set(binds)] };
}

function metaOf(rows: SelfRow[], hostId?: string): SelfMetadata {
  const filtered = hostId ? rows.filter(r => r.host_id === hostId) : rows;
  const names = new Set<string>(), stacks = new Set<string>(), dirs = new Set<string>(), configs = new Set<string>(), volumes = new Set<string>(), binds = new Set<string>();
  for (const r of filtered) {
    names.add(r.name);
    if (r.stack) stacks.add(r.stack);
    if (r.working_dir && r.working_dir.startsWith('/')) { const n = normalizeHostPath(r.working_dir); if (n) dirs.add(n); }
    for (const p of String(r.config_files ?? '').split(',').map(x => x.trim()).filter(Boolean)) {
      const n = normalizeHostPath(p); if (n) configs.add(n);
    }
    const m = parseContainerVolumes(r.volumes);
    m.volumes.forEach(v => volumes.add(v));
    m.binds.forEach(v => binds.add(v));
  }
  return { hostId: hostId ?? '', containerIds: filtered.map(r => r.container_id), names: [...names], stacks: [...stacks], workingDirs: [...dirs], configPaths: [...configs], namedVolumes: [...volumes], bindSources: [...binds] };
}

/** Self rows from the last poll; remember the first observed metadata so host deletion/poll gaps don't lose name checks. */
export function selfRows(db: DB, guard: SelfGuard, hostId?: string): SelfRow[] {
  if (!guard.active) return [];
  let rows: SelfRow[] = [];
  try {
    const all = (hostId ? db.prepare('SELECT * FROM containers WHERE host_id = ?').all(hostId) : db.prepare('SELECT * FROM containers').all()) as SelfRow[];
    rows = all.filter(r => guard.isSelf(r.container_id));
  } catch { rows = []; }
  if (rows.length) {
    const cached = guard.rememberedRows ?? [];
    const merged = new Map(cached.map(r => [`${r.host_id}/${r.container_id}`, r]));
    for (const r of rows) merged.set(`${r.host_id}/${r.container_id}`, r);
    guard.rememberedRows = [...merged.values()];
    return rows;
  }
  if (guard.rememberedRows?.length) return hostId ? guard.rememberedRows.filter(r => r.host_id === hostId) : guard.rememberedRows;
  return [];
}

export function selfMetadata(db: DB, guard: SelfGuard, hostId: string): SelfMetadata {
  return metaOf(selfRows(db, guard, hostId), hostId);
}

export function isSelfContainerRow(guard: SelfGuard, row: { container_id?: string | null } | undefined | null): boolean {
  return !!row && guard.isSelf(row.container_id);
}

export function isSelfStack(db: DB, guard: SelfGuard, hostId: string, stack: string): boolean {
  return selfRows(db, guard, hostId).some(r => r.stack === stack);
}

export function isSelfContainer(db: DB, guard: SelfGuard, hostId: string, name: string): boolean {
  return selfRows(db, guard, hostId).some(r => r.name === name);
}

export function selfStackNames(db: DB, guard: SelfGuard, hostId: string): string[] {
  return [...new Set(selfRows(db, guard, hostId).map(r => r.stack).filter((x): x is string => !!x))];
}

export function selfContainerNames(db: DB, guard: SelfGuard, hostId: string): string[] {
  return [...new Set(selfRows(db, guard, hostId).map(r => r.name))];
}

export function pathsOverlap(a: string, b: string): boolean {
  const x = normalizeHostPath(a), y = normalizeHostPath(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

export function nameCollisionProblem(db: DB, guard: SelfGuard, hostId: string, name: string): string | null {
  if (!guard.active) return null;
  if (selfStackNames(db, guard, hostId).includes(name) || selfContainerNames(db, guard, hostId).includes(name)) return SELF_CREATE_MESSAGE;
  return null;
}

export function selfMetadataForAudit(guard: SelfGuard): { active: boolean; source: SelfDetectSource } {
  return { active: guard.active, source: guard.source };
}

export interface RestoreSnapshotLike {
  source_kind?: string; source_name?: string; host_id?: string;
  manifest?: string | { source?: { kind?: string; name?: string }; stackFolder?: string | { path?: string | null } | null; volumes?: Array<{ type?: string; name?: string; source?: string; file?: string | null }> } | null;
}
function parseManifestLike(raw: RestoreSnapshotLike['manifest']): { source?: { kind?: string; name?: string }; stackFolder?: string | { path?: string | null } | null; volumes?: Array<{ type?: string; name?: string; source?: string; file?: string | null }> } | null {
  if (!raw) return null;
  if (typeof raw === 'string') { try { return JSON.parse(raw); } catch { return null; } }
  return raw;
}

function restoreProblemFor(meta: SelfMetadata, manifest: NonNullable<ReturnType<typeof parseManifestLike>>, dir?: string | null): string | null {
  if (!meta.containerIds.length) return null;
  const source = manifest.source ?? {};
  const stackFolderPath = typeof manifest.stackFolder === 'string' ? manifest.stackFolder : manifest.stackFolder?.path ?? null;
  if (source.kind === 'stack' && source.name) {
    if (meta.stacks.includes(source.name)) return SELF_RESTORE_MESSAGE;
    if (dir) {
      for (const p of [...meta.workingDirs, ...meta.configPaths, ...meta.bindSources]) if (pathsOverlap(dir, p)) return SELF_RESTORE_MESSAGE;
    }
    if (stackFolderPath) for (const p of [...meta.workingDirs, ...meta.configPaths, ...meta.bindSources]) if (pathsOverlap(stackFolderPath, p)) return SELF_RESTORE_MESSAGE;
  }
  for (const v of manifest.volumes ?? []) {
    if (!v || !v.file) continue;
    if (v.type === 'volume' && v.name && meta.namedVolumes.includes(v.name)) return SELF_RESTORE_MESSAGE;
    if (v.type !== 'volume' && (v.source || v.name)) {
      const target = normalizeHostPath(v.source || v.name || '');
      if (target) for (const p of [...meta.bindSources, ...meta.workingDirs, ...meta.configPaths]) if (pathsOverlap(target, p)) return SELF_RESTORE_MESSAGE;
    }
  }
  if (source.kind === 'volume' && source.name && meta.namedVolumes.includes(source.name)) return SELF_RESTORE_MESSAGE;
  if (dir) for (const p of [...meta.workingDirs, ...meta.configPaths, ...meta.bindSources]) if (pathsOverlap(dir, p)) return SELF_RESTORE_MESSAGE;
  return null;
}

/** Stored-manifest route preflight; manifest is the summary in backup_snapshots. */
export function restoreSelfProblem(db: DB, guard: SelfGuard, row: RestoreSnapshotLike, destinationHostId: string, dir?: string | null): string | null {
  if (!guard.active) return null;
  const meta = selfMetadata(db, guard, destinationHostId);
  if (!meta.containerIds.length) return null;
  const manifest = parseManifestLike(row.manifest) ?? {};
  const sourceKind = row.source_kind ?? manifest.source?.kind;
  const sourceName = row.source_name ?? manifest.source?.name;
  if (sourceKind === 'container') return null;
  return restoreProblemFor(meta, {
    ...manifest,
    source: { kind: sourceKind, name: sourceName },
  }, dir ?? null);
}

/** Full manifest check inside executeRestore, after the real manifest is read and before upload/stop. */
export function restoreManifestSelfProblem(db: DB, guard: SelfGuard, manifest: { source: { kind: string; name: string }; stackFolder?: { path?: string | null } | string | null; volumes?: Array<{ type?: string; name?: string; source?: string; file?: string | null }> }, destinationHostId: string, dir?: string | null): string | null {
  if (!guard.active) return null;
  return restoreProblemFor(selfMetadata(db, guard, destinationHostId), manifest, dir ?? null);
}
