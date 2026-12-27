/** Inspect backup sources and execute a portable stack/container/volume snapshot as a job. */
import crypto from 'node:crypto';
import { ActionError } from './actions.js';
import type { DB } from './db.js';
import type { HostRow, SshPool, SshSession } from './ssh.js';
import { sq } from './util.js';
import type { Progress } from './jobs.js';
import { archiveSpec, mountBasename, mountTarget } from './volumes.js';
import {
  buildVolumeEntries, DEFAULT_OPTIONS, detectDb, isProtectedPath, safeSlug, snapshotFilename, snapshotObjectKey, type BackupOptions, type BackupSource,
  type DbInfo, type MountRecord, type VolumeEntry,
} from './backup-plan.js';
import { getTargetRow, getDefaultTarget, listTargetRows, serializeTarget, targetCompatibleWithHost, uploadArchive, type TargetRow } from './backup-targets.js';
import { getKeyRow } from './backup-keys.js';
import { NOOP_SELF_GUARD, type SelfGuard } from './self.js';

export interface InspectedContainer { name: string; service: string; containerId: string; image: string; digest: string; state: string; mounts: MountRecord[]; envKeys: string[]; labels: Record<string, string>; rawInspect?: any }

export interface StackFolderState { path: string; exists: boolean; usable: boolean; reason?: string }

export interface InspectedDatabase extends DbInfo { containerId: string; volumeKeys: string[]; mountTargets: string[] }

export interface SourceInspection {
  source: BackupSource; hostId: string; hostName: string; sourceKey: string;
  containers: Array<{ name: string; service: string; image: string; digest: string; state: string }>;
  stackFolder: StackFolderState | null;
  volumes: VolumeEntry[];
  databases: InspectedDatabase[];
  targets: ReturnType<typeof serializeTarget>[];
  defaultTargetId: string | null;
  running: string[];
}

function hostOf(db: DB, id: string): HostRow {
  const h = db.prepare('SELECT * FROM hosts WHERE id = ?').get(id) as HostRow | undefined;
  if (!h) throw new ActionError('Host not found', 404);
  return h;
}

function sourceRows(db: DB, source: BackupSource): any[] {
  if (source.kind === 'stack') return db.prepare('SELECT * FROM containers WHERE host_id = ? AND stack = ? ORDER BY service, name').all(source.hostId, source.name) as any[];
  if (source.kind === 'container') {
    const r = db.prepare('SELECT * FROM containers WHERE host_id = ? AND name = ?').get(source.hostId, source.name) as any;
    return r ? [r] : [];
  }
  // volume: any container on the host that mounts a named volume with that name
  const rows = db.prepare('SELECT * FROM containers WHERE host_id = ?').all(source.hostId) as any[];
  return rows.filter(r => {
    try { return (JSON.parse(r.volumes) as string[]).some(v => v.split(':')[0] === source.name); } catch { return false; }
  });
}

export async function inspectSource(db: DB, pool: SshPool, source: BackupSource): Promise<SourceInspection> {
  const host = hostOf(db, source.hostId);
  if (host.conn_type === 'kubeconfig') throw new ActionError('Backups are only for Docker hosts reached over SSH.', 400);
  const rows = sourceRows(db, source);
  if (!rows.length) throw new ActionError(source.kind === 'stack' ? 'That stack was not found on the host.' : source.kind === 'container' ? 'Container not found.' : 'Named volume not found on this host.', 404);
  const s = pool.get(host);
  const containers: InspectedContainer[] = [];
  for (const row of rows) {
    let j: any;
    const res = await s.exec(`docker inspect ${sq(row.container_id)}`, 30000);
    if (res.code !== 0) throw new ActionError(`Could not inspect ${row.name} on ${host.name}: ${(res.stderr || `exit ${res.code}`).trim().slice(0, 160)}`, 400);
    try { const arr = JSON.parse(res.stdout); j = Array.isArray(arr) ? arr[0] : arr; } catch { throw new ActionError(`Unexpected docker inspect output for ${row.name}`, 500); }
    if (!j) throw new ActionError(`Could not inspect ${row.name}`, 404);
    const service = row.service || row.name;
    const mounts: MountRecord[] = (j.Mounts ?? []).map((m: any) => ({
      type: m.Type === 'volume' ? 'volume' as const : 'bind' as const,
      name: m.Name || m.Source || '', source: m.Source || '', destination: m.Destination || '', rw: m.RW !== false, service,
    }));
    containers.push({
      name: row.name, service, containerId: row.container_id, image: j.Config?.Image || row.image,
      digest: String(j.Image || row.image_id || ''), state: row.state,
      mounts, envKeys: (j.Config?.Env ?? []).map((e: string) => e.split('=')[0] ?? '').filter(Boolean),
      labels: j.Config?.Labels ?? {}, rawInspect: j,
    });
  }
  const workingDir = String(rows.find(r => r.working_dir)?.working_dir ?? '').trim();
  let stackFolder: StackFolderState | null = null;
  if (source.kind === 'stack' && workingDir) {
    if (!workingDir.startsWith('/') || isProtectedPath(workingDir)) stackFolder = { path: workingDir, exists: false, usable: false, reason: 'Protected system path' };
    else {
      const test = await s.exec(`test -d ${sq(workingDir)} && echo ok`, 10000);
      stackFolder = { path: workingDir, exists: test.stdout.trim() === 'ok', usable: test.stdout.trim() === 'ok' };
      if (stackFolder.exists && isProtectedPath(workingDir)) stackFolder = { ...stackFolder, usable: false, reason: 'Protected system path' };
    }
  }
  const allMounts = containers.flatMap(c => c.mounts);
  let volumes = buildVolumeEntries(allMounts, stackFolder?.usable ? stackFolder.path : null);
  if (source.kind === 'volume') {
    volumes = volumes.filter(v => v.key === `volume:${source.name}`).map(v => ({ ...v, defaultSelected: true }));
    if (!volumes.length) throw new ActionError('Named volume not found on this host.', 404);
  }
  const databases: InspectedDatabase[] = [];
  for (const c of containers) {
    const det = detectDb(c.image, c.envKeys);
    if (!det) continue;
    let supported = det.supported;
    let reason = det.reason;
    if (supported && c.state !== 'running') { supported = false; reason = 'Container is not running; the raw volume is copied instead.'; }
    if (supported) {
      const probe = await s.exec(`docker exec ${sq(c.containerId)} sh -c ${sq(det.engine === 'postgres' ? 'command -v pg_dump >/dev/null 2>&1' : det.engine === 'redis' ? 'command -v redis-cli >/dev/null 2>&1' : '(command -v mariadb-dump || command -v mysqldump) >/dev/null 2>&1')}`, 15000);
      if (probe.code !== 0) { supported = false; reason = det.engine === 'postgres' ? 'pg_dump is not available inside this container.' : det.engine === 'redis' ? 'redis-cli is not available inside this container.' : 'mysqldump/mariadb-dump is not available inside this container.'; }
    }
    const cMountKeys = buildVolumeEntries(c.mounts, stackFolder?.usable ? stackFolder.path : null).map(v => v.key);
    databases.push({ service: c.service, container: c.name, engine: det.engine, image: c.image, supported, reason, containerId: c.containerId, volumeKeys: cMountKeys, mountTargets: c.mounts.map(m => mountTarget({ name: m.name, source: m.source, destination: m.destination, rw: m.rw, type: m.type })) });
  }
  const targets = listTargetRows(db).filter(t => targetCompatibleWithHost(t, host.id)).map(t => serializeTarget(t, db));
  const def = getDefaultTarget(db, host.id);
  return {
    source, hostId: host.id, hostName: host.name,
    sourceKey: `${source.hostId}:${source.kind}:${source.name}`,
    containers: containers.map(c => ({ name: c.name, service: c.service, image: c.image, digest: c.digest, state: c.state })),
    stackFolder, volumes, databases, targets,
    defaultTargetId: def && targetCompatibleWithHost(def, host.id) ? def.id : (targets[0]?.id ?? null),
    running: containers.filter(c => c.state === 'running').map(c => c.containerId),
  };
}

function writeHostFile(s: SshSession, remote: string, content: string): Promise<void> {
  return s.exec(`printf '%s' ${sq(content)} > ${sq(remote)} && chmod 600 ${sq(remote)}`, 20000).then(r => { if (r.code !== 0) throw new Error(`Could not write ${remote}: ${(r.stderr || 'failed').trim().slice(0, 120)}`); });
}

function restoreGuide(manifest: any): string {
  const lines = [
    '# Container Manager backup — restore notes', '',
    `Created: ${manifest.createdAt}`, `Source: ${manifest.source.kind} "${manifest.source.name}" from host "${manifest.hostName}"`, '',
    'The archive is self-contained and does not need Container Manager to restore. Copy it to the target machine and extract it:',
    '',
    '```sh', 'tar -xzf <archive>.tar.gz', '```', '',
    '## What is inside', '',
    '- `manifest.json` — this backup description, images/digests, ports, mounts and file map',
    '- `volumes/` and `binds/` — one tar archive per Docker volume or bind mount',
    '- `stack/stack-folder.tar` — the Compose project folder (compose file, .env and local data)',
    '- `db/` — database dumps (PostgreSQL/MySQL dumps are SQL; Redis is an RDB file)',
    '- `config/` — `docker inspect` JSON for each container (contains environment values and must be kept private)', '',
    '## Restore outline', '',
    '1. On the destination host, create the stack directory and extract `stack/stack-folder.tar` into it (if present).',
    '2. Recreate named volumes with `docker volume create <name>` and extract each archive from `volumes/` into it:',
    '   `docker run --rm -v <name>:/dest -v "$PWD/volumes/<file>.tar":/src.tar:ro alpine sh -c "tar -xf /src.tar -C /dest"`.',
    "3. Restore database dumps into the new database container (for SQL: `docker exec -i <db> sh -c \"psql -U $POSTGRES_USER $POSTGRES_DB\" < db/<file>.sql` or `mysql -uroot < db/<file>.sql`; for Redis copy the RDB file as `dump.rdb` into the Redis data volume before starting).",
    '4. Review `config/*.inspect.json` for ports, networks, environment and image references, or start the original Compose stack from the extracted folder with `docker compose up -d`.',
    '5. Restore bind mounts by extracting `binds/` archives to the host paths recorded in `manifest.json`.',
    '', 'The destination host needs the Docker images listed in `manifest.json`. Secrets inside volumes and config are not encrypted; store this archive securely.',
  ];
  return `${lines.join('\n')}\n`;
}

async function dumpDatabase(s: SshSession, c: InspectedContainer, engine: DbInfo['engine'], outPath: string, errPath: string, p: Progress): Promise<{ ok: boolean; warning?: string }> {
  let script = '';
  if (engine === 'postgres') {
    script = 'PGPASSWORD="${POSTGRES_PASSWORD:-}" pg_dump -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}" --clean --if-exists';
  } else if (engine === 'mariadb' || engine === 'mysql') {
    script = 'if [ -n "$MARIADB_ROOT_PASSWORD" ]; then export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"; elif [ -n "$MYSQL_ROOT_PASSWORD" ]; then export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; fi; if command -v mariadb-dump >/dev/null 2>&1; then D=mariadb-dump; else D=mysqldump; fi; "$D" -uroot --single-transaction --routines --triggers --all-databases';
  } else if (engine === 'redis') {
    script = 'if [ -n "$REDIS_PASSWORD" ]; then export REDISCLI_AUTH="$REDIS_PASSWORD"; fi; redis-cli --no-auth-warning SAVE >/dev/null 2>&1 || exit 1; DIR=$(redis-cli --no-auth-warning CONFIG GET dir | sed -n 2p); [ -n "$DIR" ] || exit 1; cat "$DIR/dump.rdb"';
  } else return { ok: false, warning: `Unsupported database engine ${engine}.` };
  p.step(`Dumping ${c.service}`);
  p.log(`Database dump: ${c.service} (${engine})`);
  const cmd = `docker exec ${sq(c.containerId)} sh -c ${sq(script)} > ${sq(outPath)} 2> ${sq(errPath)}`;
  const r = await s.exec(cmd, 600000);
  if (r.code !== 0) {
    let detail = '';
    try { const e = await s.exec(`head -c 300 ${sq(errPath)} 2>/dev/null`, 10000); detail = e.stdout.trim().replace(/\s+/g, ' ').slice(0, 180); } catch { /* ignore */ }
    await s.exec(`rm -f -- ${sq(outPath)} ${sq(errPath)}`, 10000).catch(() => undefined);
    return { ok: false, warning: `Database dump for ${c.service} failed${detail ? `: ${detail}` : ''}` };
  }
  await s.exec(`rm -f -- ${sq(errPath)} && chmod 600 ${sq(outPath)}`, 10000).catch(() => undefined);
  return { ok: true };
}

export interface RunSourceResult { snapshotId: string; warnings: string[]; sizeBytes: number }

export interface ExecuteArgs {
  runId: string; planId: string | null; source: BackupSource; options: BackupOptions; targetId: string | null; keyId?: string | null; p: Progress; actor: string; selfGuard?: SelfGuard;
}

/** Runs one source backup and records a snapshot. The caller owns the run row's final status. */
export async function executeSourceBackup(db: DB, pool: SshPool, args: ExecuteArgs): Promise<RunSourceResult> {
  const { source, runId, planId, p } = args;
  const selfGuard = args.selfGuard ?? NOOP_SELF_GUARD;
  const host = hostOf(db, source.hostId);
  const s = pool.get(host);
  const targetId = args.targetId || getDefaultTarget(db, host.id)?.id || '';
  const target = getTargetRow(db, targetId);
  if (!target) throw new Error('Pick a backup target first.');
  if (!targetCompatibleWithHost(target, host.id)) throw new Error('This local folder target is for a different host.');
  const inspection = await inspectSource(db, pool, source);
  const opts: BackupOptions = { ...DEFAULT_OPTIONS, ...args.options };
  const key = args.keyId ? getKeyRow(db, args.keyId) : undefined;
  if (args.keyId && !key) throw new Error('The selected backup key no longer exists.');
  const warnings: string[] = [];

  // Resolve selected items against the inspection result, never trusting arbitrary paths from the browser.
  const dbByName = new Map(inspection.databases.map(d => [d.service, d]));
  const requestedDbs = opts.dbDumps ? (Array.isArray(opts.dbs) ? (opts.dbs.map(n => dbByName.get(n)).filter(Boolean) as InspectedDatabase[]) : inspection.databases) : [];
  const dumpedDbs: InspectedDatabase[] = [];
  for (const d of requestedDbs) {
    if (!d.supported) warnings.push(`${d.service}: ${d.reason ?? 'database dump is not supported; the raw volume is used.'}`);
    else dumpedDbs.push(d);
  }
  const dropRawServices = new Set(opts.dbRaw ? [] : dumpedDbs.map(d => d.service));
  const selectedVolumes: VolumeEntry[] = [];
  const explicitKeys = Array.isArray(opts.volumeKeys) ? new Set(opts.volumeKeys) : null;
  for (const v of inspection.volumes) {
    const want = explicitKeys
      ? explicitKeys.has(v.key)
      : v.type === 'volume'
        ? (opts.volumes && (v.anonymous ? opts.anonymous : true))
        : opts.binds.includes(v.key);
    if (!want) continue;
    if (!v.selectable) {
      if (v.type === 'bind' && v.excludedReason && !v.insideStackFolder && (explicitKeys?.has(v.key) || opts.binds.includes(v.key))) warnings.push(`Skipped protected bind mount ${v.source}`);
      continue;
    }
    if (dropRawServices.size && v.usedBy.length && v.usedBy.every(sv => dropRawServices.has(sv))) continue;
    selectedVolumes.push(v);
  }
  const includeStackFolder = !!opts.stackFolder && !!inspection.stackFolder?.usable;
  if (opts.stackFolder && inspection.stackFolder && !inspection.stackFolder.usable) warnings.push(`Stack folder skipped: ${inspection.stackFolder.reason ?? 'not available'}.`);
  const includeConfig = opts.config;
  if (!selectedVolumes.length && !dumpedDbs.length && !includeStackFolder && !includeConfig) throw new Error('Select at least one item to back up.');

  const homeRes = await s.exec('printf %s "$HOME"', 10000);
  const home = homeRes.stdout.trim();
  if (homeRes.code !== 0 || !home.startsWith('/')) throw new Error('Could not find the SSH user\'s home directory on the host.');
  const workRoot = `${home.replace(/\/+$/, '')}/container-manager-backups/.work`;
  const staging = `${workRoot}/${runId}-${crypto.randomBytes(3).toString('hex')}`;
  const at = new Date();
  const filenameBase = snapshotFilename(source.kind, source.name, at);
  const filename = key ? `${filenameBase}.cmenc` : filenameBase;
  const archivePath = `${workRoot}/${filename}`;
  const objectKey = snapshotObjectKey(host.name, filename);
  const manifestFiles: Record<string, string[]> = { manifest: ['manifest.json', 'RESTORE.md'], volumes: [], binds: [], stack: [], db: [], config: [] };
  const manifestVolumes: any[] = [];
  const manifestDbs: any[] = [];
  const paused = new Set<string>();
  const dbDumpFiles: Array<{ service: string; engine: string; file: string; ok: boolean }> = [];

  let selfPauseWarned = false;
  const pause = async (ids: string[], label: string) => {
    const safeIds = ids.filter(id => !selfGuard.isSelf(id));
    if (safeIds.length < ids.length && !selfPauseWarned) {
      selfPauseWarned = true;
      const msg = "Container Manager's own container was not paused; its data was archived live.";
      warnings.push(msg);
      p.log(`Warning: ${msg}`);
    }
    for (const id of safeIds) {
      const r = await s.exec(`docker pause ${sq(id)}`, 15000).catch(() => null);
      if (r?.code === 0) paused.add(id);
      else p.log(`Warning: could not pause container for ${label}; continuing live.`);
    }
  };
  const unpauseAll = async () => {
    for (const id of [...paused]) await s.exec(`docker unpause ${sq(id)}`, 15000).catch(() => undefined);
    paused.clear();
  };

  try {
    p.step('Preparing the backup workspace on the host');
    const mk = await s.exec(`mkdir -p ${sq(`${staging}/volumes`)} ${sq(`${staging}/binds`)} ${sq(`${staging}/stack`)} ${sq(`${staging}/db`)} ${sq(`${staging}/config`)} && chmod 700 ${sq(workRoot)} ${sq(staging)}`, 20000);
    if (mk.code !== 0) throw new Error(`Could not create the backup workspace on ${host.name}: ${(mk.stderr || 'failed').trim().slice(0, 160)}`);

    const inspectedByName = new Map((await inspectContainersForRun(s, source, sourceRows(db, source))).map(c => [c.name, c]));

    // 1. Database dumps run first while the database containers are alive.
    if (dumpedDbs.length) {
      const otherIds = inspection.running.filter(id => !dumpedDbs.some(d => d.containerId === id));
      if (opts.pauseOthers && otherIds.length) {
        p.step('Pausing other services during database dumps');
        await pause(otherIds, 'database dump');
      }
      try {
        for (const d of dumpedDbs) {
          const c = inspectedByName.get(d.container);
          if (!c) continue;
          const file = `${d.engine === 'redis' ? 'rdb' : 'sql'}-${safeSlug(d.service)}${d.engine === 'redis' ? '.rdb' : '.sql'}`;
          const r = await dumpDatabase(s, c, d.engine, `${staging}/db/${file}`, `${staging}/db/${file}.err`, p);
          dbDumpFiles.push({ service: d.service, engine: d.engine, file, ok: r.ok });
          manifestDbs.push({ service: d.service, container: d.container, engine: d.engine, image: d.image, file: r.ok ? `db/${file}` : null, rawVolumeAlso: opts.dbRaw, warning: r.warning });
          if (r.ok) manifestFiles.db.push(`db/${file}`);
          else if (r.warning) warnings.push(r.warning);
        }
      } finally {
        if (opts.pauseOthers) await unpauseAll();
      }
    }

    // 2. Pause all running containers around raw archives when requested.
    if (opts.pause && inspection.running.length) {
      p.step('Pausing containers for consistent archives');
      await pause(inspection.running, 'archiving');
    }
    try {
      p.step('Archiving volumes and bind mounts');
      let vi = 0;
      for (const v of selectedVolumes) {
        vi++;
        const dir = v.type === 'volume' ? 'volumes' : 'binds';
        const file = `${v.type === 'volume' ? 'v' : 'b'}${String(vi).padStart(2, '0')}-${safeSlug(v.type === 'volume' ? v.name : mountBasename(v.source)).slice(0, 48)}.tar`;
        const targetValue = v.type === 'volume' ? v.name : v.source;
        const probe = v.type === 'bind' ? await s.exec(`test -f ${sq(targetValue)} && echo file`, 10000) : undefined;
        const spec = archiveSpec(targetValue, probe?.stdout.trim() === 'file');
        p.step(`Archiving ${v.type === 'volume' ? `volume ${v.name}` : `bind ${v.source}`}`);
        p.log(`${v.type === 'volume' ? 'Volume' : 'Bind'}: ${v.type === 'volume' ? v.name : v.source}${spec.tarPath !== '.' ? ` (single file as ${spec.tarPath})` : ''}`);
        const res = await s.exec(`docker run --rm -v ${sq(spec.mount)} -v ${sq(`${staging}/${dir}:/dest`)} alpine tar -cf ${sq(`/dest/${file}`)} -C /source ${sq(spec.tarPath)}`, 600000);
        if (res.code !== 0) throw new Error(`Archiving ${v.name} failed: ${(res.stderr || res.stdout).slice(-220).trim()}`);
        manifestFiles[dir].push(`${dir}/${file}`);
        manifestVolumes.push({ key: v.key, type: v.type, name: v.name, source: v.source, destination: v.destination, usedBy: v.usedBy, anonymous: v.anonymous, file: `${dir}/${file}` });
      }

      if (includeStackFolder && inspection.stackFolder) {
        p.step('Archiving the stack folder');
        p.log(`Stack folder: ${inspection.stackFolder.path}`);
        const res = await s.exec(`tar -cf ${sq(`${staging}/stack/stack-folder.tar`)} -C ${sq(inspection.stackFolder.path)} .`, 600000);
        if (res.code !== 0) throw new Error(`Archiving the stack folder failed: ${(res.stderr || res.stdout).slice(-220).trim()}`);
        manifestFiles.stack.push('stack/stack-folder.tar');
      }

      if (includeConfig) {
        p.step('Capturing container configuration');
        for (const r of sourceRows(db, source)) {
          const file = `config/${safeSlug(r.name)}.inspect.json`;
          const res = await s.exec(`docker inspect ${sq(r.container_id)} > ${sq(`${staging}/${file}`)} && chmod 600 ${sq(`${staging}/${file}`)}`, 30000);
          if (res.code !== 0) throw new Error(`Capturing configuration for ${r.name} failed: ${(res.stderr || 'failed').trim().slice(0, 160)}`);
          manifestFiles.config.push(file);
        }
      }
    } finally {
      if (opts.pause) await unpauseAll();
    }

    // 3. Manifest and restore notes, then one portable outer archive.
    p.step('Writing the manifest and archive');
    const imageList = inspection.containers.map(c => ({ service: c.service, container: c.name, image: c.image, digest: c.digest }));
    const manifest = {
      schema: 1, id: runId, createdAt: at.toISOString(), source, hostId: host.id, hostName: host.name,
      target: { id: target.id, name: target.name, kind: target.kind, location: '' },
      encryption: key ? { name: key.name, fingerprint: key.fingerprint } : null,
      options: { ...opts, binds: selectedVolumes.filter(v => v.type === 'bind').map(v => v.key) },
      stackFolder: inclusionSafeFolder(inspection.stackFolder, includeStackFolder),
      containers: imageList, volumes: manifestVolumes, databases: manifestDbs, files: manifestFiles, warnings,
    };
    await writeHostFile(s, `${staging}/manifest.json`, JSON.stringify(manifest, null, 2));
    await writeHostFile(s, `${staging}/RESTORE.md`, restoreGuide(manifest));
    const tar = await s.exec(`tar -czf ${sq(archivePath)} -C ${sq(staging)} .`, 900000);
    if (tar.code !== 0) { await s.exec(`rm -f -- ${sq(archivePath)}`, 10000).catch(() => undefined); throw new Error(`Creating the backup archive failed: ${(tar.stderr || 'failed').slice(-200).trim()}`); }
    const meta = await s.exec(`stat -c %s ${sq(archivePath)} && sha256sum ${sq(archivePath)} | awk '{print $1}'`, 20000);
    const [sizeLine, checksumLine] = meta.stdout.trim().split('\n');
    const sizeBytes = Number(sizeLine) || 0;
    const checksum = (checksumLine || '').trim();

    p.step(`Uploading to ${target.name}`);
    p.log(`Target: ${target.name} (${target.kind})`);
    await uploadArchive(db, pool, target, host, archivePath, objectKey, key?.id ?? null);

    const snapshotId = crypto.randomUUID();
    const status = warnings.length ? 'with_warnings' : 'succeeded';
    const summary = {
      containerCount: imageList.length, containers: imageList,
      volumes: manifestVolumes.map(v => ({ type: v.type, name: v.name, destination: v.destination, file: v.file })),
      stackFolder: includeStackFolder ? inspection.stackFolder?.path ?? null : null,
      databases: manifestDbs.map(d => ({ service: d.service, engine: d.engine, file: d.file })),
      files: manifestFiles, hasConfig: includeConfig,
    };
    db.transaction(() => {
      db.prepare(`INSERT INTO backup_snapshots(id, target_id, run_id, plan_id, key_id, source_kind, host_id, host_name, source_name, object_key, created_at, finished_at, status, size_bytes, checksum, manifest, warnings, error)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(snapshotId, target.id, runId, planId, key?.id ?? null, source.kind, host.id, host.name, source.name, objectKey, at.getTime(), Date.now(), status, sizeBytes, checksum, JSON.stringify(summary), JSON.stringify(warnings), null);
      const run = db.prepare('SELECT snapshot_ids, size_bytes FROM backup_runs WHERE id = ?').get(runId) as { snapshot_ids: string; size_bytes: number } | undefined;
      if (run) {
        const ids = JSON.parse(run.snapshot_ids || '[]') as string[]; ids.push(snapshotId);
        db.prepare('UPDATE backup_runs SET snapshot_ids = ?, size_bytes = size_bytes + ? WHERE id = ?').run(JSON.stringify(ids), sizeBytes, runId);
      }
    })();
    p.log(`Backup stored: ${filename} (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB)`);
    return { snapshotId, warnings, sizeBytes };
  } finally {
    await unpauseAll();
    await s.exec(`rm -rf -- ${sq(staging)} ${sq(archivePath)}`, 30000).catch(() => undefined);
  }
}

function inclusionSafeFolder(f: StackFolderState | null, included: boolean): any {
  if (!f) return null;
  return { path: f.path, exists: f.exists, included, ...(f.reason ? { reason: f.reason } : {}) };
}

async function inspectContainersForRun(s: SshSession, _source: BackupSource, rows: any[]): Promise<InspectedContainer[]> {
  const out: InspectedContainer[] = [];
  for (const row of rows) {
    const res = await s.exec(`docker inspect ${sq(row.container_id)}`, 30000);
    if (res.code !== 0) continue;
    let j: any;
    try { const arr = JSON.parse(res.stdout); j = Array.isArray(arr) ? arr[0] : arr; } catch { continue; }
    const service = row.service || row.name;
    const mounts: MountRecord[] = (j?.Mounts ?? []).map((m: any) => ({
      type: m.Type === 'volume' ? 'volume' as const : 'bind' as const,
      name: m.Name || m.Source || '', source: m.Source || '', destination: m.Destination || '', rw: m.RW !== false, service,
    }));
    out.push({
      name: row.name, service, containerId: row.container_id, image: j?.Config?.Image || row.image, digest: String(j?.Image || ''),
      state: row.state, mounts, envKeys: (j?.Config?.Env ?? []).map((e: string) => e.split('=')[0] ?? '').filter(Boolean), labels: j?.Config?.Labels ?? {}, rawInspect: j,
    });
  }
  return out;
}

export function sourceDisplayKey(s: BackupSource): string { return `${s.hostId}:${s.kind}:${s.name}`; }
