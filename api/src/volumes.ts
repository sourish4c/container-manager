import type { HostRow, SshPool } from './ssh.js';
import type { Progress } from './jobs.js';
import { ActionError } from './actions.js';
import { sq, stripTrailingSlashes } from './util.js';
import { NOOP_SELF_GUARD, SELF_GUARD_CODE, SELF_PAUSE_MESSAGE, type SelfGuard } from './self.js';

export interface VolumeInfo {
  name: string;
  source: string;
  destination: string;
  rw: boolean;
  type: 'volume' | 'bind';
}

/** Archives live in this folder under the SSH user's home directory, which that user can always write. */
export const BACKUP_SUBDIR = 'container-manager-backups';
/** Archives kept per container. Older ones are deleted after each new backup. */
export const KEEP_BACKUPS = 5;
export const BACKUP_FILE_RE = /^[A-Za-z0-9_-]+-vol-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.tar\.gz$/;

export const safeContainerName = (n: string) => n.replace(/[^a-zA-Z0-9_-]/g, '_');

/** The value to pass to `docker run -v` for a mount (the volume name, or the host path of a bind mount). */
export const mountTarget = (v: VolumeInfo): string => (v.type === 'volume' ? v.name : v.source);

/** Last path segment of a host path, used as the name a single-file bind mount is archived under. */
export const mountBasename = (p: string): string => stripTrailingSlashes(p).split('/').pop() || 'source';

/**
 * How one mount is presented to the archiving container. A directory (or a named volume) is mounted at
 * `/source` and archived as `.`; a bind mount of a single file has to be mounted at `/source/<name>`,
 * because `-C /source .` cannot descend into a file.
 */
export function archiveSpec(target: string, sourceIsFile: boolean): { mount: string; tarPath: string } {
  if (!sourceIsFile) return { mount: `${target}:/source:ro`, tarPath: '.' };
  const name = mountBasename(target);
  return { mount: `${target}:/source/${name}:ro`, tarPath: name };
}

/** Refuses anything that is not one of the container's own mounts, so a request cannot archive an arbitrary host path. */
export function resolveMount(mounts: VolumeInfo[], target: string): VolumeInfo {
  const m = mounts.find(v => mountTarget(v) === target);
  if (!m) throw new ActionError('That is not a volume or bind mount of this container', 400);
  return m;
}

export function parseMounts(json: string): VolumeInfo[] {
  let mounts: any[] = [];
  try { const j = JSON.parse(json.trim() || '[]'); mounts = Array.isArray(j) ? j : []; } catch { mounts = []; }
  return mounts.map((m: any) => ({
    name: m.Name || m.Source,
    source: m.Source,
    destination: m.Destination,
    rw: m.RW !== false,
    type: m.Type === 'volume' ? 'volume' : 'bind',
  }));
}

export class VolumeManager {
  constructor(private pool: SshPool, private selfGuard: SelfGuard = NOOP_SELF_GUARD) {}

  /** Absolute path of the archive folder on the host: `<home of the SSH user>/container-manager-backups`. */
  async backupDir(h: HostRow): Promise<string> {
    const r = await this.pool.get(h).exec('printf %s "$HOME"', 10000);
    const home = r.stdout.trim();
    if (r.code !== 0 || !home.startsWith('/')) throw new ActionError('Could not find the SSH user\'s home directory on the host', 500);
    return `${home.replace(/\/+$/, '')}/${BACKUP_SUBDIR}`;
  }

  async listVolumes(h: HostRow, containerId: string): Promise<VolumeInfo[]> {
    const s = this.pool.get(h);
    const r = await s.exec(`docker inspect --format '{{json .Mounts}}' ${sq(containerId)}`, 20000);
    if (r.code !== 0) throw new Error(r.stderr || 'Failed to inspect container mounts');
    return parseMounts(r.stdout);
  }

  /** Returns the mount to back up, or throws a 400 when `target` is not one of this container's mounts. */
  async assertMount(h: HostRow, containerId: string, target: string): Promise<VolumeInfo> {
    return resolveMount(await this.listVolumes(h, containerId), target);
  }

  async backupVolume(h: HostRow, containerName: string, volumeTarget: string, pauseContainer: boolean, p: Progress, containerId?: string): Promise<string> {
    if (pauseContainer && containerId && this.selfGuard.isSelf(containerId)) throw new ActionError(SELF_PAUSE_MESSAGE, 409, SELF_GUARD_CODE);
    const s = this.pool.get(h);
    const dateStr = new Date().toISOString().replace(/[:.]/g, '-');
    const safeName = safeContainerName(containerName);
    const filename = `${safeName}-vol-${dateStr}.tar.gz`;
    const dir = await this.backupDir(h);
    const remotePath = `${dir}/${filename}`;

    p.step('Preparing backup target on host');
    const mk = await s.exec(`mkdir -p ${sq(dir)} && chmod 700 ${sq(dir)}`, 15000);
    if (mk.code !== 0) throw new Error(`Cannot create ${dir} on the host (${(mk.stderr || 'failed').trim().slice(0, 150)})`);

    let wasPaused = false;
    if (pauseContainer) {
      p.step(`Pausing container ${containerName}`);
      p.log(`docker pause ${containerName}`);
      const pr = await s.exec(`docker pause ${sq(containerName)}`, 20000);
      if (pr.code === 0) wasPaused = true;
      else p.log(`Warning: Failed to pause container (${pr.stderr.trim()}), proceeding with live backup`);
    }

    try {
      p.step(`Archiving volume ${volumeTarget}`);
      // A bind mount whose source is a single file cannot be archived with `-C /source .`. Named volumes
      // never start with '/', so an absolute target is the only case worth a host check.
      const probe = volumeTarget.startsWith('/') ? await s.exec(`test -f ${sq(volumeTarget)} && echo file`, 10000) : undefined;
      const spec = archiveSpec(volumeTarget, probe?.stdout.trim() === 'file');
      if (spec.tarPath !== '.') p.log(`${volumeTarget} is a single file; archiving it as ${spec.tarPath}`);
      p.log(`Compressing to ${remotePath}`);
      const res = await s.exec(`docker run --rm -v ${sq(spec.mount)} -v ${sq(`${dir}:/dest`)} alpine tar -czf ${sq(`/dest/${filename}`)} -C /source ${sq(spec.tarPath)}`, 300000);
      if (res.code !== 0) {
        await s.exec(`rm -f -- ${sq(remotePath)}`, 10000).catch(() => undefined); // a failed tar can leave a partial archive
        throw new Error(`tar archive failed: ${(res.stderr || res.stdout).slice(-300)}`);
      }
      const sizeRes = await s.exec(`stat -c %s ${sq(remotePath)} 2>/dev/null || echo 0`, 10000);
      const sizeMB = ((parseInt(sizeRes.stdout.trim(), 10) || 0) / (1024 * 1024)).toFixed(2);
      p.log(`Backup completed: ${filename} (${sizeMB} MB)`);

      p.step('Removing older archives');
      const pat = `${safeName}-vol-????-??-??T??-??-??-???Z.tar.gz`;
      const pr = await s.exec(`cd ${sq(dir)} && ls -1t -- ${pat} 2>/dev/null | tail -n +${KEEP_BACKUPS + 1} | xargs -r rm -f --`, 20000);
      p.log(pr.code === 0 ? `Keeping the last ${KEEP_BACKUPS} archives for ${containerName}` : 'Could not remove older archives');
      return `Backup created successfully at ${remotePath} (${sizeMB} MB)`;
    } finally {
      if (wasPaused) {
        p.step(`Unpausing container ${containerName}`);
        await s.exec(`docker unpause ${sq(containerName)}`, 20000).catch(() => undefined);
      }
    }
  }

  async listBackups(h: HostRow): Promise<Array<{ filename: string; size: string; date: string }>> {
    const s = this.pool.get(h);
    const res = await s.exec(`ls -lht ${sq(await this.backupDir(h))} 2>/dev/null | awk 'NR>1 {print $9 "|" $5 "|" $6 " " $7 " " $8}'`, 15000);
    if (res.code !== 0 || !res.stdout.trim()) return [];
    return res.stdout.trim().split('\n').map(line => {
      const [filename, size, date] = line.split('|');
      return { filename: filename?.trim() || '', size: size?.trim() || '', date: date?.trim() || '' };
    }).filter(x => BACKUP_FILE_RE.test(x.filename));
  }

  async removeBackup(h: HostRow, filename: string): Promise<void> {
    if (!BACKUP_FILE_RE.test(filename)) throw new ActionError('Not a backup file name', 400);
    const r = await this.pool.get(h).exec(`rm -f -- ${sq(`${await this.backupDir(h)}/${filename}`)}`, 15000);
    if (r.code !== 0) throw new ActionError(`Could not delete the archive: ${r.stderr.trim().slice(0, 150)}`, 500);
  }
}
