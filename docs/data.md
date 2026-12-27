# Backups: volumes and the database

Archiving a container mount to the host and getting it back, the application database backup/restore, and the
full stack/container backup centre (see [Backups](backups.md)).

[Back to the README](../README.md)

## Volume backups

The **Volumes** tab in a container's panel lists its mounts and has a **Backup** button on each. For complete
stack/container snapshots with compose files, configuration, database dumps, schedules and SFTP/SMB targets, use
the **Backups** page ([backups guide](backups.md)); the per-mount archives below stay available.

- Runs `docker run --rm -v <volume>:/source:ro -v ~/container-manager-backups:/dest alpine tar -czf ...` on the host as a job with progress. A bind mount whose source is a single file (for example a mounted `nginx.conf`) is mounted at `/source/<name>` and archived by that name, so the archive contains the file rather than a directory. The `alpine` image must be available or pullable on the host.
- By default the container is paused during the archive for consistency, and unpaused afterwards. **Container Manager never pauses its own container**: the pause toggle is disabled for self, and `POST /api/containers/:id/volumes/backup` with `pause: true` on self returns `409` / `self_update_blocked`; a live backup (`pause: false` or omitted) remains allowed.
- Only the container's own volumes and bind mounts can be backed up. A request for any other path or volume is refused.
- Archives are written to `container-manager-backups` in the SSH user's home directory on the host (mode 700), so no root access is needed. The last 5 archives per container are kept; older ones are removed after each backup.
- The tab lists the archives with **Download** (streamed from the host through the app) and **Delete**. Backups, downloads and deletes are written to the event log.
- An archive holds everything in the volume, secrets and private keys included. The folder is mode 700, but treat downloaded archives like the data they contain.
- A backup is not part of the database backup. Restoring a volume is manual.

## Backup and restore

Everything the app knows (hosts, incidents, events, history, settings, mutes) is one SQLite file. **Settings > Backup and restore** has:

- **Download backup**: a consistent copy, made with SQLite's online backup, so the app keeps running.
- **Automatic daily copies**: written to `data/backups/cm-YYYY-MM-DD.sqlite` once a day, the last 7 are kept, and each can be downloaded from the same card.
- **Restore from file**: upload a backup. The restore request is written to the audit log of the database being replaced, so the entry survives in the `pre-restore-*.sqlite` safety copy, not in the restored data. The file is checked first (it must be a SQLite database with this app's tables, pass an integrity check, and its stored secrets must open with this installation's encryption key). A safety copy of the current database is saved to `data/backups/pre-restore-*.sqlite` (the last 3 are kept), then the app restarts on the restored data. The container's `restart: unless-stopped` policy does the restart; outside Docker, start the app again by hand. Database restore is the one intentional self-restart and is not blocked by the self-protection guardrail, so keep a restart policy on the container.

Secrets stored in the database (host passwords, kubeconfigs, registry credentials) are encrypted with `secrets/encryption_key`. A backup without that key cannot decrypt them, so keep a copy of the whole `secrets/` folder next to your backups, in a safe place. Restoring a backup from a different installation is refused for the same reason.

Related: [Security model](security.md), [Deploying](https://github.com/sourish4c/container-manager/blob/main/DEPLOY.md).
