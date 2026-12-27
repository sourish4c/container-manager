/** Import a snapshot archive produced by Container Manager: validate its manifest and publish it to a target. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DB } from './db.js';
import type { SshPool } from './ssh.js';
import { getTargetRow, uploadLocalFile } from './backup-targets.js';
import { safeSlug, snapshotFilename, snapshotObjectKey } from './backup-plan.js';
import { sha256File } from './backup-crypto.js';
import { validateSnapshotManifest } from './backup-safety.js';
import { makeTempDir } from './temp-dir.js';

const execFileP = promisify(execFile);

export interface SnapshotManifest {
  schema: number; id?: string; createdAt?: string; hostName?: string; hostId?: string;
  source: { kind: 'stack' | 'container' | 'volume'; hostId?: string; name: string };
  stackFolder?: { path?: string; included?: boolean } | null;
  containers?: Array<{ name: string; service?: string; image?: string; digest?: string }>;
  volumes?: Array<{ type: string; name: string; source?: string; destination?: string; usedBy?: string[]; file?: string | null }>;
  databases?: Array<{ service: string; container?: string; engine: string; file?: string | null }>;
  files?: Record<string, string[]>;
  warnings?: string[];
  encryption?: { name: string; fingerprint: string } | null;
}

/** Reads manifest.json from a Container Manager .tar.gz archive using the system tar (present in the app image). */
export async function readManifestFromArchive(file: string): Promise<SnapshotManifest> {
  let listing = '';
  try {
    const r = await execFileP('tar', ['-tzf', file], { maxBuffer: 16 * 1024 * 1024 });
    listing = r.stdout;
  } catch (e) {
    throw new Error(`Not a Container Manager snapshot archive: ${(e as Error).message.slice(0, 160)}`);
  }
  for (const raw of listing.split('\n')) {
    const entry = raw.replace(/\/+$/, '');
    if (!entry || entry === '.') continue;
    if (entry.startsWith('/') || entry.split('/').includes('..') || /[\r\n\0]/.test(entry)) {
      throw new Error('The snapshot archive contains an unsafe path.');
    }
  }
  let out = '';
  try {
    const r = await execFileP('tar', ['-xOzf', file, 'manifest.json'], { maxBuffer: 2 * 1024 * 1024 });
    out = r.stdout;
  } catch (e) {
    throw new Error(`Not a Container Manager snapshot archive: ${(e as Error).message.slice(0, 160)}`);
  }
  let manifest: SnapshotManifest;
  try { manifest = JSON.parse(out) as SnapshotManifest; } catch { throw new Error('The snapshot manifest is not valid JSON.'); }
  const problem = validateSnapshotManifest(manifest);
  if (problem) throw new Error(problem);
  return manifest;
}

/** Validates and uploads an already-received archive, then records a snapshot and an import run. */
export async function importArchive(db: DB, pool: SshPool, args: { file: string; targetId: string; originalName: string; actor: string }): Promise<{ snapshotId: string; runId: string }> {
  const target = getTargetRow(db, args.targetId);
  if (!target) throw new Error('Backup target not found.');
  const manifest = await readManifestFromArchive(args.file);
  const stat = fs.statSync(args.file);
  if (!stat.size) throw new Error('The uploaded archive is empty.');
  const hostName = String(manifest.hostName ?? 'imported');
  const filename = snapshotFilename(manifest.source.kind, manifest.source.name);
  const objectKey = snapshotObjectKey(hostName, filename);
  const checksum = await sha256File(args.file);
  await uploadLocalFile(db, pool, target, args.file, objectKey);
  const now = Date.now();
  const runId = crypto.randomUUID();
  const snapshotId = crypto.randomUUID();
  const hostId = String(manifest.hostId ?? manifest.source.hostId ?? 'imported');
  const contents = [{ kind: manifest.source.kind, hostId, hostName, name: manifest.source.name }];
  const summary = {
    containerCount: manifest.containers?.length ?? 0,
    containers: manifest.containers ?? [],
    volumes: (manifest.volumes ?? []).map(v => ({ type: v.type, name: v.name, destination: v.destination, file: v.file })),
    stackFolder: manifest.stackFolder?.path ?? null,
    databases: (manifest.databases ?? []).map(d => ({ service: d.service, engine: d.engine, file: d.file })),
    files: manifest.files ?? {},
    hasConfig: !!manifest.files?.config?.length,
  };
  db.transaction(() => {
    db.prepare(`INSERT INTO backup_runs(id, plan_id, trigger, target_id, contents, status, started_at, finished_at, size_bytes, snapshot_ids, warnings, error, log, actor)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(runId, null, 'import', target.id, JSON.stringify(contents), 'succeeded', now - 1, now, stat.size, JSON.stringify([snapshotId]), JSON.stringify(manifest.warnings ?? []), null, JSON.stringify([`Imported ${args.originalName}`]), args.actor);
    db.prepare(`INSERT INTO backup_snapshots(id, target_id, run_id, plan_id, key_id, origin, source_kind, host_id, host_name, source_name, object_key, created_at, finished_at, status, size_bytes, checksum, manifest, warnings)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(snapshotId, target.id, runId, null, null, 'import', manifest.source.kind, hostId, hostName, manifest.source.name, objectKey, now - 1, now, 'succeeded', stat.size, checksum, JSON.stringify(summary), JSON.stringify(manifest.warnings ?? []));
  })();
  return { snapshotId, runId };
}

export const IMPORT_CHUNK_BYTES = 4 * 1024 * 1024;

/** Creates the temp file used by the chunked upload; caller removes the directory. */
export function importTempFile(): { dir: string; file: string } {
  const dir = makeTempDir('cm-bk-import-');
  return { dir, file: path.join(dir, `${safeSlug(crypto.randomUUID())}.tar.gz`) };
}

export const IMPORT_IDLE_TTL_MS = 2 * 3600_000;

export interface ImportSession {
  id: string; file: string; dir: string; targetId: string; actor: string; offset: number; createdAt: number; updatedAt: number;
}

/** In-process chunked import sessions; abandoned uploads expire after an idle TTL and are swept. */
export class ImportSessions {
  private readonly sessions = new Map<string, ImportSession>();
  constructor(private readonly ttlMs = IMPORT_IDLE_TTL_MS) {}

  create(targetId: string, actor: string, now = Date.now()): ImportSession {
    this.sweep(now);
    const tmp = importTempFile();
    const s: ImportSession = {
      id: crypto.randomUUID(), file: tmp.file, dir: tmp.dir, targetId, actor, offset: 0, createdAt: now, updatedAt: now,
    };
    this.sessions.set(s.id, s);
    return s;
  }

  get(id: string, now = Date.now()): ImportSession | undefined {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (now - s.updatedAt > this.ttlMs) { this.remove(id); return undefined; }
    return s;
  }

  remove(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  sweep(now = Date.now()): number {
    let removed = 0;
    for (const [id, s] of [...this.sessions]) {
      if (now - s.updatedAt <= this.ttlMs) continue;
      this.sessions.delete(id);
      fs.rmSync(s.dir, { recursive: true, force: true });
      removed++;
    }
    return removed;
  }

  clear(): void {
    for (const id of [...this.sessions.keys()]) this.remove(id);
  }
}
