/** Restore a stack or volume snapshot onto a Docker host. Explicit and conservative: overwrite requires replace. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { DB } from './db.js';
import { ActionError } from './actions.js';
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
import { composeInputRisk, composeNamedVolumeRefs, composeRestoreRisk, normalizeHostPath } from './backup-safety.js';
import { makeTempDir } from './temp-dir.js';
import { NOOP_SELF_GUARD, SELF_GUARD_CODE, SELF_RESTORE_MESSAGE, restoreManifestSelfProblem, type SelfGuard } from './self.js';

export interface RestoreOptions { hostId: string; dir?: string; replace?: boolean }
export interface RestoreResult { message: string; warnings: string[] }
export interface RestoreUndo { rollback(): Promise<void>; commit(): Promise<void> }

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

async function volumeExists(s: SshSession, name: string): Promise<boolean> {
  const r = await s.exec(`docker volume inspect ${sq(name)} >/dev/null 2>&1 && echo yes || true`, 15000);
  return r.stdout.trim() === 'yes';
}

/** Refuse every replace conflict before stopping a stack or writing any restored data. */
async function preflightRestoreTargets(s: SshSession, manifest: SnapshotManifest, replace: boolean | undefined, imported: boolean, stackDir: string): Promise<void> {
  for (const v of manifest.volumes ?? []) {
    if (!v.file) continue;
    if (v.type === 'volume') {
      if (await volumeExists(s, v.name) && !replace) throw new Error(`Volume ${v.name} already exists. Enable Replace to write into it.`);
    } else {
      const target = normalizeHostPath(v.source || v.name);
      if (!target || isProtectedPath(target) || (imported && !isWithin(target, stackDir))) continue;
      if (await exists(s, target) && !replace) throw new Error(`Bind mount ${target} already exists. Enable Replace to overwrite it.`);
    }
  }
}

/** An imported stack folder must not carry symlinks that resolve outside its own root (binds, env_file, app data). */
export async function rejectEscapingSymlinks(s: SshSession, root: string, label: string): Promise<void> {
  const script = 'root=$(readlink -f -- "$1" 2>/dev/null || printf %s "$1"); shift; for link do real=$(readlink -f -- "$link" 2>/dev/null || true); case "$real" in "$root"|"$root"/*) ;; *) printf "%s\\n" "$link"; exit 1;; esac; done';
  const r = await s.exec(`find ${sq(root)} -type l -exec sh -c ${sq(script)} sh ${sq(root)} {} +`, 120000);
  if (r.code !== 0) {
    const bad = (r.stdout || r.stderr || '').trim().split('\n')[0]?.slice(0, 180);
    throw new Error(`The restored ${label} contains a symlink that escapes its folder${bad ? `: ${bad}` : ''}.`);
  }
}

async function rollbackRestores(s: SshSession, undos: RestoreUndo[]): Promise<void> {
  for (const undo of [...undos].reverse()) await undo.rollback().catch(() => undefined);
  undos.length = 0;
}

async function commitRestores(undos: RestoreUndo[]): Promise<void> {
  for (const undo of undos) await undo.commit().catch(() => undefined);
  undos.length = 0;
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
export async function executeRestore(db: DB, pool: SshPool, poller: Poller, monitor: Monitor, args: { snapshotId: string; hostId: string; dir?: string; replace?: boolean; actor: string; p: Progress; selfGuard?: SelfGuard }): Promise<RestoreResult> {
  const { p, snapshotId, hostId, replace, actor } = args;
  const selfGuard = args.selfGuard ?? NOOP_SELF_GUARD;
  const row = db.prepare('SELECT * FROM backup_snapshots WHERE id = ?').get(snapshotId) as any;
  if (!row) throw new Error('Backup snapshot not found.');
  const host = db.prepare('SELECT * FROM hosts WHERE id = ?').get(hostId) as HostRow | undefined;
  if (!host) throw new Error('Destination host not found.');
  if (host.conn_type === 'kubeconfig' || host.orchestrator === 'kubernetes') throw new Error('Snapshots can only be restored onto a Docker host reached over SSH.');
  if (row.source_kind === 'container') throw new Error('Automatic restore is available for stack and volume snapshots. A container snapshot has no compose file; restore it manually from its archive.');
  const s = pool.get(host);
  const home = await safeHome(s);
  const tmpDir = makeTempDir('cm-bk-restore-');
  const workDir = `${home}/container-manager-restore/${crypto.randomBytes(6).toString('hex')}`;
  const warnings: string[] = [];
  try {
    p.step('Reading the snapshot manifest');
    const plain = await fetchPlain(db, pool, row, tmpDir);
    const manifest = await readManifestFromArchive(plain);
    if (manifest.source.kind !== 'stack' && manifest.source.kind !== 'volume') throw new Error('This snapshot cannot be restored automatically.');
    const imported = row.origin === 'import';
    const requestedDir = args.dir ? await resolveDir(s, args.dir) : undefined;
    if (restoreManifestSelfProblem(db, selfGuard, manifest, host.id, requestedDir)) throw new ActionError(SELF_RESTORE_MESSAGE, 409, SELF_GUARD_CODE);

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
      const undo = await restoreVolume(s, v, workDir, replace);
      await commitRestores([undo]);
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
    if (imported) await rejectEscapingSymlinks(s, probeDir, 'stack folder');
    p.step('Validating the restored Compose file');
    // Inspect the raw input first: this keeps env_file paths visible and avoids reading host files while rendering.
    const rawCfg = await s.exec(`cd ${sq(probeDir)} && ${compose} -p ${sq(stackName)} config --no-normalize --no-path-resolution --no-interpolate --no-env-resolution`, 60000);
    if (rawCfg.code !== 0) throw new Error(`The restored Compose file is not valid: ${(rawCfg.stderr || rawCfg.stdout || 'failed').slice(-240)}`);
    let rawProject: unknown;
    try { rawProject = parse(rawCfg.stdout); } catch { throw new Error('The restored Compose file did not produce readable raw configuration.'); }
    const inputRisk = composeInputRisk(rawProject, { imported, allowedRoot: probeDir, finalRoot: restoreDir });
    if (inputRisk) throw new Error(`Restored stack refused: ${inputRisk}`);
    const cfg = await s.exec(`cd ${sq(probeDir)} && ${compose} -p ${sq(stackName)} config`, 60000);
    if (cfg.code !== 0) throw new Error(`The restored Compose file is not valid: ${(cfg.stderr || cfg.stdout || 'failed').slice(-240)}`);
    let project: unknown;
    try { project = parse(cfg.stdout); } catch { throw new Error('The restored Compose file did not produce readable configuration.'); }
    const manifestVolumes = (manifest.volumes ?? []).filter(v => v.type === 'volume' && v.file && v.name).map(v => v.name);
    const existingVolumes: string[] = [];
    if (imported) {
      for (const ref of composeNamedVolumeRefs(project)) {
        if (!manifestVolumes.includes(ref.name) && await volumeExists(s, ref.name)) existingVolumes.push(ref.name);
      }
    }
    const risk = composeRestoreRisk(project, { imported, allowedRoot: probeDir, finalRoot: restoreDir, rawConfig: rawProject, manifestVolumes, existingVolumes });
    if (risk) throw new Error(`Restored stack refused: ${risk}`);
    await preflightRestoreTargets(s, manifest, replace, imported, restoreDir);

    let stackBackup: string | null = null;
    let stackCreated = false;
    let stoppedOld = false;
    let startedNew = false;
    const undos: RestoreUndo[] = [];
    try {
      if (dirExists && replace) {
        p.step('Stopping the stack being replaced');
        await s.exec(`cd ${sq(restoreDir)} && ${compose} -p ${sq(stackName)} down --remove-orphans 2>&1`, 300000).catch(() => null);
        stoppedOld = true;
        stackBackup = `${restoreDir}.cm-old-${crypto.randomBytes(4).toString('hex')}`;
        const mvOld = await s.exec(`mv -- ${sq(restoreDir)} ${sq(stackBackup)}`, 60000);
        if (mvOld.code !== 0) throw new Error(`Could not preserve the existing stack folder: ${(mvOld.stderr || 'failed').slice(0, 160)}`);
      }
      p.step('Restoring the stack folder');
      const mkdir = await s.exec(`mkdir -p ${sq(restoreDir)}`, 20000);
      if (mkdir.code !== 0) throw new Error(`Could not create ${restoreDir} on ${host.name}.`);
      stackCreated = !dirExists;
      const untar = await s.exec(`tar -xf ${sq(folderFile)} -C ${sq(restoreDir)}`, 600000);
      if (untar.code !== 0) throw new Error(`Could not restore the stack folder: ${(untar.stderr || 'failed').slice(0, 200)}`);
      if (imported) await rejectEscapingSymlinks(s, restoreDir, 'restored stack folder');

      p.step('Restoring volumes and bind mounts');
      for (const v of manifest.volumes ?? []) {
        if (!v.file) continue;
        if (v.type === 'volume') undos.push(await restoreVolume(s, v, workDir, replace));
        else {
          const undo = await restoreBind(s, v, workDir, replace, warnings, p, imported, restoreDir);
          if (undo) undos.push(undo);
        }
      }

      p.step('Starting the restored stack');
      const up = await s.exec(`cd ${sq(restoreDir)} && ${compose} -p ${sq(stackName)} up -d 2>&1`, 900000);
      if (up.code !== 0) throw new Error(`Could not start the restored stack: ${(up.stdout || up.stderr || 'failed').slice(-300)}`);
      startedNew = true;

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

      await commitRestores(undos);
      if (stackBackup) await s.exec(`rm -rf -- ${sq(stackBackup)}`, 120000).catch(() => undefined);
      stackBackup = null;
      p.step('Refreshing host state');
      await poller.pollHost(host.id).catch(() => undefined);
      monitor.logEvent(host.id, 'action', stackName, `stack ${stackName} restored from snapshot by ${actor} (UI)`, { actor, category: 'backup' });
      return { message: `Stack ${stackName} restored to ${restoreDir} on ${host.name}${warnings.length ? ` with ${warnings.length} warning(s)` : ''}`, warnings };
    } catch (err) {
      if (startedNew) await s.exec(`cd ${sq(restoreDir)} && ${compose} -p ${sq(stackName)} down --remove-orphans 2>&1`, 300000).catch(() => undefined);
      await rollbackRestores(s, undos);
      if (stackBackup) {
        await s.exec(`rm -rf -- ${sq(restoreDir)}`, 120000).catch(() => undefined);
        const restored = await s.exec(`mv -- ${sq(stackBackup)} ${sq(restoreDir)}`, 60000).catch(() => null);
        if (restored?.code === 0 && stoppedOld) await s.exec(`cd ${sq(restoreDir)} && ${compose} -p ${sq(stackName)} up -d 2>&1`, 300000).catch(() => undefined);
        stackBackup = null;
      } else if (stackCreated) {
        await s.exec(`rm -rf -- ${sq(restoreDir)}`, 120000).catch(() => undefined);
      }
      throw err;
    }
  } finally {
    await s.exec(`rm -rf -- ${sq(workDir)}`, 30000).catch(() => undefined);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function clearVolume(s: SshSession, name: string): Promise<void> {
  const r = await s.exec(`docker run --rm -v ${sq(name)}:/dest alpine sh -c 'find /dest -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +'`, 900000);
  if (r.code !== 0) throw new Error(`Could not clear volume ${name}: ${(r.stderr || r.stdout || 'failed').slice(-180)}`);
}

async function copyVolume(s: SshSession, from: string, to: string): Promise<void> {
  const r = await s.exec(`docker run --rm -v ${sq(from)}:/from:ro -v ${sq(to)}:/to alpine sh -c 'tar -cf - -C /from . | tar -xf - -C /to'`, 900000);
  if (r.code !== 0) throw new Error(`Could not copy volume ${from} to ${to}: ${(r.stderr || r.stdout || 'failed').slice(-180)}`);
}

/** Restores one named volume and returns an undo handle; the old copy is kept until the whole restore commits. */
export async function restoreVolume(s: SshSession, v: NonNullable<SnapshotManifest['volumes']>[number], workDir: string, replace: boolean | undefined): Promise<RestoreUndo> {
  if (!v.file || !v.file.startsWith('volumes/') || v.file.split('/').length !== 2 || v.file.includes('..')) throw new Error('The volume archive path is invalid.');
  const present = await volumeExists(s, v.name);
  if (present && !replace) throw new Error(`Volume ${v.name} already exists. Enable Replace to write into it.`);
  const suffix = crypto.randomBytes(6).toString('hex');
  const newVol = `cm-restore-new-${suffix}`;
  const oldVol = `cm-restore-old-${suffix}`;
  let createdNew = false;
  let createdOld = false;
  let keepOld = false;
  try {
    const createNew = await s.exec(`docker volume create ${sq(newVol)}`, 60000);
    if (createNew.code !== 0) throw new Error(`Could not create staging volume for ${v.name}: ${(createNew.stderr || 'failed').slice(0, 160)}`);
    createdNew = true;
    const extracted = await s.exec(`docker run --rm -v ${sq(newVol)}:/dest -v ${sq(`${workDir}/${v.file}`)}:/src.tar:ro alpine tar -xf /src.tar -C /dest`, 900000);
    if (extracted.code !== 0) throw new Error(`Could not restore volume ${v.name}: ${(extracted.stderr || extracted.stdout || 'failed').slice(-220)}`);
    if (present) {
      const createOld = await s.exec(`docker volume create ${sq(oldVol)}`, 60000);
      if (createOld.code !== 0) throw new Error(`Could not stage the old volume for ${v.name}: ${(createOld.stderr || 'failed').slice(0, 160)}`);
      createdOld = true;
      await copyVolume(s, v.name, oldVol);
      await clearVolume(s, v.name);
      try { await copyVolume(s, newVol, v.name); }
      catch (err) {
        await clearVolume(s, v.name).catch(() => undefined);
        await copyVolume(s, oldVol, v.name).catch(() => undefined);
        throw err;
      }
      keepOld = true;
      return {
        rollback: async () => {
          await clearVolume(s, v.name).catch(() => undefined);
          await copyVolume(s, oldVol, v.name).catch(() => undefined);
          await s.exec(`docker volume rm ${sq(oldVol)}`, 60000).catch(() => undefined);
        },
        commit: async () => { await s.exec(`docker volume rm ${sq(oldVol)}`, 60000).catch(() => undefined); },
      };
    }
    const create = await s.exec(`docker volume create ${sq(v.name)}`, 60000);
    if (create.code !== 0) throw new Error(`Could not create volume ${v.name}: ${(create.stderr || 'failed').slice(0, 160)}`);
    try { await copyVolume(s, newVol, v.name); }
    catch (err) {
      await s.exec(`docker volume rm ${sq(v.name)}`, 60000).catch(() => undefined);
      throw err;
    }
    return {
      rollback: async () => { await s.exec(`docker volume rm ${sq(v.name)}`, 60000).catch(() => undefined); },
      commit: async () => undefined,
    };
  } finally {
    if (createdNew) await s.exec(`docker volume rm ${sq(newVol)}`, 60000).catch(() => undefined);
    if (createdOld && !keepOld) await s.exec(`docker volume rm ${sq(oldVol)}`, 60000).catch(() => undefined);
  }
}

/** Restores one bind mount and returns an undo handle; the old path stays in place until the whole restore commits. */
export async function restoreBind(s: SshSession, v: NonNullable<SnapshotManifest['volumes']>[number], workDir: string, replace: boolean | undefined, warnings: string[], p: Progress, imported: boolean, stackDir: string): Promise<RestoreUndo | null> {
  const target = normalizeHostPath(v.source || v.name);
  if (!target || isProtectedPath(target)) { warnings.push(`Bind mount ${v.source || v.name} was not restored automatically (protected or unsafe path).`); return null; }
  if (imported && !isWithin(target, stackDir)) { warnings.push(`Bind mount ${target} was skipped because imported restores stay inside the restored stack folder.`); return null; }
  if (!v.file || !v.file.startsWith('binds/') || v.file.split('/').length !== 2 || v.file.includes('..')) throw new Error('The bind archive path is invalid.');
  const present = await exists(s, target);
  if (present && !replace) throw new Error(`Bind mount ${target} already exists. Enable Replace to overwrite it.`);
  const archive = `${workDir}/${v.file}`;
  const listing = await s.exec(`tar -tf ${sq(archive)} 2>/dev/null | head -1`, 30000);
  const entry = listing.stdout.trim();
  const single = entry !== '' && entry !== './' && !entry.startsWith('./');
  p.step(`Restoring bind mount ${target}`);
  const suffix = crypto.randomBytes(4).toString('hex');
  const backup = `${target}.cm-old-${suffix}`;
  const stage = `${workDir}/bind-stage-${suffix}`;
  let movedOld = false;
  try {
    if (present) {
      const moved = await s.exec(`mv -- ${sq(target)} ${sq(backup)}`, 60000);
      if (moved.code !== 0) throw new Error(`Could not preserve bind mount ${target}: ${(moved.stderr || 'failed').slice(0, 160)}`);
      movedOld = true;
    }
    if (single) {
      const cleanEntry = entry.replace(/^\.\//, '');
      if (!cleanEntry || cleanEntry.startsWith('/') || cleanEntry.split('/').includes('..')) throw new Error('The bind archive contains an unsafe entry.');
      const mk = await s.exec(`mkdir -p ${sq(stage)} ${sq(path.posix.dirname(target))}`, 20000);
      if (mk.code !== 0) throw new Error(`Could not create the staging folder for ${target}.`);
      const extract = await s.exec(`tar -xf ${sq(archive)} -C ${sq(stage)}`, 900000);
      if (extract.code !== 0) throw new Error(`Could not restore bind mount ${target}: ${(extract.stderr || 'failed').slice(0, 160)}`);
      const move = await s.exec(`mv -- ${sq(`${stage}/${cleanEntry}`)} ${sq(target)}`, 60000);
      if (move.code !== 0) throw new Error(`Could not place bind mount ${target}: ${(move.stderr || 'failed').slice(0, 160)}`);
    } else {
      const mk = await s.exec(`mkdir -p ${sq(target)}`, 20000);
      if (mk.code !== 0) throw new Error(`Could not create bind mount ${target}: ${(mk.stderr || 'failed').slice(0, 160)}`);
      const extract = await s.exec(`tar -xf ${sq(archive)} -C ${sq(target)}`, 900000);
      if (extract.code !== 0) throw new Error(`Could not restore bind mount ${target}: ${(extract.stderr || 'failed').slice(0, 160)}`);
    }
    return {
      rollback: async () => {
        if (present) {
          await s.exec(`rm -rf -- ${sq(target)}`, 60000).catch(() => undefined);
          await s.exec(`mv -- ${sq(backup)} ${sq(target)}`, 60000).catch(() => undefined);
        } else await s.exec(`rm -rf -- ${sq(target)}`, 60000).catch(() => undefined);
      },
      commit: async () => {
        if (present) await s.exec(`rm -rf -- ${sq(backup)}`, 60000).catch(() => undefined);
      },
    };
  } catch (err) {
    if (movedOld) {
      await s.exec(`rm -rf -- ${sq(target)}`, 60000).catch(() => undefined);
      await s.exec(`mv -- ${sq(backup)} ${sq(target)}`, 60000).catch(() => undefined);
    } else if (!present) {
      await s.exec(`rm -rf -- ${sq(target)}`, 60000).catch(() => undefined);
    }
    throw err;
  } finally {
    await s.exec(`rm -rf -- ${sq(stage)}`, 30000).catch(() => undefined);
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
