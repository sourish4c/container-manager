/** Restore a stack or volume snapshot onto a Docker host. Explicit and conservative: overwrite requires replace. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import type { DB } from './db.js';
import type { HostRow, SshPool, SshSession } from './ssh.js';
import type { Poller } from './poller.js';
import type { Monitor } from './monitor.js';
import type { Progress } from './jobs.js';
import { composeCmd } from './docker.js';
import { sq } from './util.js';
import { getTargetRow, downloadObjectToFile } from './backup-targets.js';
import { getKeyRow, keyMaterialById } from './backup-keys.js';
import { decryptFile } from './backup-crypto.js';
import { readManifestFromArchive, type SnapshotManifest } from './backup-import.js';
import { safeSlug, isProtectedPath, isWithin } from './backup-plan.js';
import { composeRestoreRisk, normalizeHostPath } from './backup-safety.js';

export interface RestoreOptions { hostId: string; dir?: string; replace?: boolean }
export interface RestoreResult { message: string; warnings: string[] }

const safeHome = async (s: SshSession): Promise<string> => {
  const r = await s.exec('printf %s "$HOME"', 10000);
  const home = r.stdout.trim();
  if (r.code !== 0 || !home.startsWith('/')) throw new Error('Could not find the SSH user\'s home directory on the destination host.');
  return home.replace(/\/+$/, '');
};

async function resolveDir(s: SshSession, raw: string): Promise<string> {
  const absolute = raw.startsWith('~/') ? `${await safeHome(s)}/${raw.slice(2)}` : raw;
  if (!absolute.startsWith('/')) throw new Error('Restore folder must be absolute or start with ~/');
  const normalized = normalizeHostPath(absolute);
  if (!normalized || normalized === '/') throw new Error('Restore folder must not contain .., control characters or point at /.');
  return normalized;
}

async function exists(s: SshSession, p: string): Promise<boolean> {
  const r = await s.exec(`test -e ${sq(p)} && echo yes || true`, 10000);
  return r.stdout.trim() === 'yes';
}

/** Downloads a snapshot and removes target encryption so restore can use plain tar contents. */
async function fetchPlain(db: DB, pool: SshPool, row: any, dir: string): Promise<string> {
  const target = getTargetRow(db, row.target_id);
  if (!target) throw new Error('The target for this snapshot no longer exists.');
  const stored = path.join(dir, path.posix.basename(row.object_key));
  await downloadObjectToFile(db, pool, target, row.object_key, stored);
  if (!row.key_id) return stored;
  const key = getKeyRow(db, row.key_id);
  if (!key) throw new Error('The backup key for this snapshot no longer exists.');
  const plain = path.join(dir, 'archive.tar.gz');
  await decryptFile(stored, plain, keyMaterialById(db, key.id));
  return plain;
}


/** Restores a stack/volume snapshot. The caller wraps this in a JobStore job. */
export async function executeRestore(db: DB, pool: SshPool, poller: Poller, monitor: Monitor, args: { snapshotId: string; hostId: string; dir?: string; replace?: boolean; actor: string; p: Progress }): Promise<RestoreResult> {
  const { p, snapshotId, hostId, replace, actor } = args;
  const row = db.prepare('SELECT * FROM backup_snapshots WHERE id = ?').get(snapshotId) as any;
  if (!row) throw new Error('Backup snapshot not found.');
  const host = db.prepare('SELECT * FROM hosts WHERE id = ?').get(hostId) as HostRow | undefined;
  if (!host) throw new Error('Destination host not found.');
  if (host.conn_type === 'kubeconfig' || host.orchestrator === 'kubernetes') throw new Error('Snapshots can only be restored onto a Docker host reached over SSH.');
  if (row.source_kind === 'container') throw new Error('Automatic restore is available for stack and volume snapshots. A container snapshot has no compose file; restore it manually from its archive.');
  const s = pool.get(host);
  const home = await safeHome(s);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bk-restore-'));
  const workDir = `${home}/container-manager-restore/${crypto.randomBytes(6).toString('hex')}`;
  const warnings: string[] = [];
  try {
    p.step('Reading the snapshot manifest');
    const plain = await fetchPlain(db, pool, row, tmpDir);
    const manifest = await readManifestFromArchive(plain);
    if (manifest.source.kind !== 'stack' && manifest.source.kind !== 'volume') throw new Error('This snapshot cannot be restored automatically.');
    const imported = row.origin === 'import';

    p.step('Uploading the snapshot to the destination host');
    const mk = await s.exec(`mkdir -p ${sq(workDir)} && chmod 700 ${sq(workDir)}`, 20000);
    if (mk.code !== 0) throw new Error(`Could not create ${workDir} on ${host.name}.`);
    await s.putFile(plain, `${workDir}/snapshot.tar.gz`);
    const extract = await s.exec(`tar -xzf ${sq(`${workDir}/snapshot.tar.gz`)} -C ${sq(workDir)}`, 600000);
    if (extract.code !== 0) throw new Error(`Could not unpack the snapshot: ${(extract.stderr || 'failed').slice(0, 200)}`);

    if (manifest.source.kind === 'volume') {
      p.step(`Restoring volume ${manifest.source.name}`);
      const v = manifest.volumes?.find(x => x.type === 'volume' && x.name === manifest.source.name);
      if (!v || !v.file) throw new Error('The volume archive is missing from this snapshot.');
      await restoreVolume(s, v, workDir, replace);
      p.step('Refreshing host state');
      await poller.pollHost(host.id).catch(() => undefined);
      monitor.logEvent(host.id, 'action', manifest.source.name, `volume ${manifest.source.name} restored from snapshot by ${actor} (UI)`, { actor, category: 'backup' });
      return { message: `Volume ${manifest.source.name} restored on ${host.name}`, warnings };
    }

    const stackName = manifest.source.name;
    const originalDir = manifest.stackFolder?.path ? normalizeHostPath(manifest.stackFolder.path) ?? undefined : undefined;
    const managedDir = `${home}/container-manager-stacks/${safeSlug(stackName)}`;
    const dir = args.dir ? await resolveDir(s, args.dir) : (!imported && host.id === row.host_id && originalDir && !isProtectedPath(originalDir) ? originalDir : managedDir);
    const restoreDir = normalizeHostPath(dir);
    if (!restoreDir) throw new Error('That restore folder is an unsafe path.');
    if (isProtectedPath(restoreDir)) throw new Error('That restore folder is a protected system path.');
    const dirExists = await exists(s, restoreDir);
    if (dirExists && !replace) throw new Error(`${restoreDir} already exists. Enable Replace to overwrite the stack folder.`);
    const compose = composeCmd(host.compose_binary);
    const folderFile = `${workDir}/stack/stack-folder.tar`;
    if (!(await exists(s, folderFile))) throw new Error('The archive has no stack folder; a stack cannot be recreated without its compose files.');

    // Validate the Compose project in a throwaway copy before stopping the old stack or writing to the target folder.
    const probeDir = `${workDir}/stack-probe`;
    const probeExtract = await s.exec(`mkdir -p ${sq(probeDir)} && chmod 700 ${sq(probeDir)} && tar -xf ${sq(folderFile)} -C ${sq(probeDir)}`, 600000);
    if (probeExtract.code !== 0) throw new Error(`Could not inspect the restored stack folder: ${(probeExtract.stderr || 'failed').slice(0, 200)}`);
    p.step('Validating the restored Compose file');
    const cfg = await s.exec(`cd ${sq(probeDir)} && ${compose} -p ${sq(stackName)} config`, 60000);
    if (cfg.code !== 0) throw new Error(`The restored Compose file is not valid: ${(cfg.stderr || cfg.stdout || 'failed').slice(-240)}`);
    let project: unknown;
    try { project = parse(cfg.stdout); } catch { throw new Error('The restored Compose file did not produce readable configuration.'); }
    const risk = composeRestoreRisk(project, { imported, allowedRoot: probeDir, finalRoot: restoreDir });
    if (risk) throw new Error(`Restored stack refused: ${risk}`);

    if (dirExists && replace) {
      p.step('Stopping the stack being replaced');
      await s.exec(`cd ${sq(restoreDir)} && ${compose} -p ${sq(stackName)} down --remove-orphans 2>&1`, 300000).catch(() => null);
    }
    p.step('Restoring the stack folder');
    const mkdir = await s.exec(`mkdir -p ${sq(restoreDir)}`, 20000);
    if (mkdir.code !== 0) throw new Error(`Could not create ${restoreDir} on ${host.name}.`);
    const untar = await s.exec(`tar -xf ${sq(folderFile)} -C ${sq(restoreDir)}`, 600000);
    if (untar.code !== 0) throw new Error(`Could not restore the stack folder: ${(untar.stderr || 'failed').slice(0, 200)}`);

    p.step('Restoring volumes and bind mounts');
    for (const v of manifest.volumes ?? []) {
      if (!v.file) continue;
      if (v.type === 'volume') await restoreVolume(s, v, workDir, replace);
      else await restoreBind(s, v, workDir, replace, warnings, p, imported, restoreDir);
    }

    p.step('Starting the restored stack');
    const up = await s.exec(`cd ${sq(restoreDir)} && ${compose} -p ${sq(stackName)} up -d 2>&1`, 900000);
    if (up.code !== 0) throw new Error(`Could not start the restored stack: ${(up.stdout || up.stderr || 'failed').slice(-300)}`);

    // Database dumps need the containers to be up. The service name is in the manifest.
    for (const d of manifest.databases ?? []) {
      if (!d.file) continue;
      p.step(`Restoring database ${d.service}`);
      const found = await waitService(s, compose, stackName, d.service);
      if (!found) { warnings.push(`Database container for ${d.service} did not start; restore its dump from ${d.file} manually.`); continue; }
      if (!d.file.startsWith('db/') || d.file.split('/').length !== 2 || d.file.includes('..')) { warnings.push(`Database dump ${d.file} has an unsafe path.`); continue; }
      const file = `${workDir}/${d.file}`;
      if (!(await exists(s, file))) { warnings.push(`Database dump ${d.file} is missing from the archive.`); continue; }
      let cmd: string;
      if (d.engine === 'postgres') cmd = `docker exec -i ${sq(found)} sh -c ${sq('PGPASSWORD="${POSTGRES_PASSWORD:-}" psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"')} < ${sq(file)} 2>&1`;
      else if (d.engine === 'mysql' || d.engine === 'mariadb') cmd = `docker exec -i ${sq(found)} sh -c ${sq('if [ -n "$MARIADB_ROOT_PASSWORD" ]; then export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"; elif [ -n "$MYSQL_ROOT_PASSWORD" ]; then export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; fi; mysql -uroot')} < ${sq(file)} 2>&1`;
      else if (d.engine === 'redis') {
        const vol = (manifest.volumes ?? []).find(v => v.type === 'volume' && (v.usedBy ?? []).includes(d.service));
        if (!vol) { warnings.push(`Redis dump ${d.file} could not be placed automatically: no volume recorded for ${d.service}.`); continue; }
        const cp = await s.exec(`docker run --rm -v ${sq(vol.name)}:/dest -v ${sq(file)}:/src.rdb:ro alpine cp /src.rdb /dest/dump.rdb`, 120000);
        if (cp.code !== 0) { warnings.push(`Could not copy the Redis dump into ${vol.name}.`); continue; }
        await s.exec(`cd ${sq(restoreDir)} && ${compose} -p ${sq(stackName)} restart ${sq(d.service)} 2>&1`, 300000).catch(() => null);
        continue;
      } else { warnings.push(`Unsupported database engine ${d.engine}; restore ${d.file} manually.`); continue; }
      const res = await s.exec(cmd, 900000);
      if (res.code !== 0) warnings.push(`Database restore for ${d.service} failed: ${(res.stdout || res.stderr || '').trim().slice(-180)}`);
    }

    p.step('Refreshing host state');
    await poller.pollHost(host.id).catch(() => undefined);
    monitor.logEvent(host.id, 'action', stackName, `stack ${stackName} restored from snapshot by ${actor} (UI)`, { actor, category: 'backup' });
    return { message: `Stack ${stackName} restored to ${restoreDir} on ${host.name}${warnings.length ? ` with ${warnings.length} warning(s)` : ''}`, warnings };
  } finally {
    await s.exec(`rm -rf -- ${sq(workDir)}`, 30000).catch(() => undefined);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function restoreVolume(s: SshSession, v: NonNullable<SnapshotManifest['volumes']>[number], workDir: string, replace: boolean | undefined): Promise<void> {
  if (!v.file || !v.file.startsWith('volumes/') || v.file.split('/').length !== 2 || v.file.includes('..')) throw new Error('The volume archive path is invalid.');
  const existsVol = await s.exec(`docker volume inspect ${sq(v.name)} >/dev/null 2>&1 && echo yes || true`, 15000);
  const present = existsVol.stdout.trim() === 'yes';
  if (present && !replace) throw new Error(`Volume ${v.name} already exists. Enable Replace to write into it.`);
  if (!present) {
    const create = await s.exec(`docker volume create ${sq(v.name)}`, 60000);
    if (create.code !== 0) throw new Error(`Could not create volume ${v.name}: ${(create.stderr || 'failed').slice(0, 160)}`);
  }
  const res = await s.exec(`docker run --rm -v ${sq(v.name)}:/dest -v ${sq(`${workDir}/${v.file}`)}:/src.tar:ro alpine tar -xf /src.tar -C /dest`, 900000);
  if (res.code !== 0) throw new Error(`Could not restore volume ${v.name}: ${(res.stderr || res.stdout || 'failed').slice(-220)}`);
}

async function restoreBind(s: SshSession, v: NonNullable<SnapshotManifest['volumes']>[number], workDir: string, replace: boolean | undefined, warnings: string[], p: Progress, imported: boolean, stackDir: string): Promise<void> {
  const target = normalizeHostPath(v.source || v.name);
  if (!target || isProtectedPath(target)) { warnings.push(`Bind mount ${v.source || v.name} was not restored automatically (protected or unsafe path).`); return; }
  if (imported && !isWithin(target, stackDir)) { warnings.push(`Bind mount ${target} was skipped because imported restores stay inside the restored stack folder.`); return; }
  if (!v.file || !v.file.startsWith('binds/') || v.file.split('/').length !== 2 || v.file.includes('..')) throw new Error('The bind archive path is invalid.');
  const present = await exists(s, target);
  if (present && !replace) throw new Error(`Bind mount ${target} already exists. Enable Replace to overwrite it.`);
  const listing = await s.exec(`tar -tf ${sq(`${workDir}/${v.file}`)} 2>/dev/null | head -1`, 30000);
  const single = listing.stdout.trim() !== '' && listing.stdout.trim() !== './' && !listing.stdout.trim().startsWith('./');
  p.step(`Restoring bind mount ${target}`);
  if (single) {
    const parent = path.posix.dirname(target);
    await s.exec(`mkdir -p ${sq(parent)}`, 20000);
    const res = await s.exec(`tar -xf ${sq(`${workDir}/${v.file}`)} -C ${sq(parent)}`, 900000);
    if (res.code !== 0) throw new Error(`Could not restore bind mount ${target}: ${(res.stderr || 'failed').slice(0, 160)}`);
  } else {
    await s.exec(`mkdir -p ${sq(target)}`, 20000);
    const res = await s.exec(`tar -xf ${sq(`${workDir}/${v.file}`)} -C ${sq(target)}`, 900000);
    if (res.code !== 0) throw new Error(`Could not restore bind mount ${target}: ${(res.stderr || 'failed').slice(0, 160)}`);
  }
}

async function waitService(s: SshSession, compose: string, stack: string, service: string): Promise<string | null> {
  for (let i = 0; i < 20; i++) {
    const r = await s.exec(`${compose} -p ${sq(stack)} ps -q ${sq(service)} 2>/dev/null`, 15000).catch(() => null);
    const cid = r?.stdout.trim();
    if (cid) return cid;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  return null;
}
