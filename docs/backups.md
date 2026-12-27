# Backups: stacks, containers and volumes

The **Backups** page under **Operations** is the backup centre: it inventories every stack, standalone container
and named volume, stores portable snapshots on a target you choose, runs scheduled plans, keeps a run history and
manages storage targets.

[Back to the README](../README.md)

## Overview widget and Needs attention

The application **Overview** page has a **Backups** card between **Image updates** and **Top resource users**: it
shows the five newest snapshots (source, kind, host, plan or manual, target, size, status and age) with an
**All backups** link. A failed backup run also appears in the **Needs attention** card on Overview and links to
the Backups overview.

## Overview and manual backups

- **Overview** lists stacks, standalone containers and named volumes with their kind, last backup, plan, target,
  size and number of snapshots. Filters cover **All**, **With backups**, **Unprotected**, **Failing** and **Stale**
  (no successful snapshot for 30 days). Each row has **Back up** and **Snapshots** actions.
- **Back up** is also on every **stack** card (next to Restart / Compose / Notes / Update / Stop), on every
  **container** row and in the container panel header. Each opens the backup dialog for that source.
- The backup dialog shows what can be included:
  - **Named volumes** (deduplicated across a stack, with the services that use them) and **anonymous volumes**.
  - **Bind mounts** outside the stack folder, unchecked by default; mounts inside the stack folder are covered by
    **Stack folder**. Docker sockets and system paths (`/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`,
    `/var/lib/docker`, `/var/run/docker.sock`, …) are rejected server-side and cannot be selected. Set
    `CM_BACKUP_ALLOW_ROOT=true` to allow `/root` (including folders under it) for stack folders, bind mounts,
    backup targets and restores; the other protected paths stay blocked.
  - **Stack folder**: the Compose working directory with `docker-compose.yml`, `.env` and local data, checked by
    default for stacks.
  - **Container configuration**: raw `docker inspect` JSON per container (image, image ID/digest, ports, networks,
    mounts, restart policy, labels, command/entrypoint and environment). It is stored inside the snapshot and is
    never returned by the API or written to logs.
  - **Database dumps** for detected services: PostgreSQL (`pg_dump`), MySQL/MariaDB (`mysqldump`/`mariadb-dump`)
    and Redis (`SAVE` + `dump.rdb`). Dumps use the container's own environment for credentials, so passwords never
    appear in the command line or logs. **Also copy raw database data** is checked by default for complete
    restore; uncheck it to keep only the dump. MongoDB and unknown database images are listed as raw-volume only.
- **Consistency**: **Pause containers while archiving** (default, brief `docker pause` around raw archives, always
  unpaused afterwards) or **Live (no pause)**. For stacks with databases there is also **Pause other services
  while dumping databases**. Container Manager never pauses its own container: snapshots touching this instance
  (its stack, container or a volume it mounts) run live with a warning in the run, and the UI forces the pause options
  off. Arbitrary shell hooks are not supported.

## Snapshot contents and restore

A snapshot is one `.tar.gz` archive:

- `manifest.json` — source, host, options, images/digests, volumes and destinations, database files and file map.
- `volumes/` and `binds/` — one tar archive per selected volume or bind mount.
- `stack/stack-folder.tar` — the Compose folder, when selected.
- `db/` — SQL dumps (`*.sql`) or a Redis RDB file (`*.rdb`).
- `config/` — `*.inspect.json` per container (contains environment values; keep the archive private).
- `RESTORE.md` — restore outline written for every snapshot.

The archive is self-contained and does not need Container Manager to restore. On the same or another host:

1. Extract the archive and restore `stack/stack-folder.tar` into the stack directory if present.
2. Create each named volume and extract its `volumes/*.tar` into it with a temporary Alpine container (the exact
   command is in `RESTORE.md`).
3. Start the Compose stack and restore database dumps (`psql`/`mysql` from `db/*.sql`, or the Redis RDB file as
   `dump.rdb` into the Redis data directory).
4. Extract external `binds/*.tar` archives to their host paths from `manifest.json`.

Snapshots are **unencrypted unless you select a backup key** ([Encryption keys](#encryption-keys)); volume data,
database dumps and config files may contain secrets. Store the target securely. Manual snapshots keep the newest
**5 per source** automatically.

## Targets

**Backups > Targets** manages where snapshots are stored. Add, edit, delete and **Test** each target; the first
target becomes the default and any target can be marked default.

| Type | What it needs | Notes |
|---|---|---|
| **Local folder** | An SSH Docker host and a folder on it (absolute or `~/…`, default `~/container-manager-backups`) | Written directly on that host like a stack directory; the host must match the backup source. |
| **SFTP over SSH** | Host, port, user, remote folder and either the shared Container Manager SSH key or a password | Uses the same SSH key/authorization as adding a host. The host key fingerprint is pinned on first successful connection and checked afterwards. |
| **SMB / NAS** | Server, share, optional subfolder, username (and optional domain) and password | The app image includes `smbclient`; uploads run with a mode-600 temporary auth file, so the password is not on the command line. |
| **S3-compatible** | Endpoint URL, region, bucket, optional prefix, access key id, secret access key (and optional session token), path-style or virtual-host addressing | Requests are signed with SigV4 in the app; single-PUT uploads up to 5 GB, and link-local/loopback endpoints are refused. See [S3-compatible targets](#s3-compatible-targets). |

Target credentials are encrypted in SQLite with the app encryption key and are never returned by the API. **Test**
writes and removes a probe file (creates the folder/share subfolder if needed) and records the last result.

## Protected paths

Backups and restores refuse protected system paths by default: `/`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`,
`/etc`, `/var/lib/docker` and the Docker sockets. This applies to stack folders, bind mounts, local backup targets
and restore destinations.

Set `CM_BACKUP_ALLOW_ROOT=true` in the container environment to remove `/root` from the protected list, so stacks
and data under `/root` (for example `/root/AppData/...`) can be archived and restored. The bundled compose files
pass this variable through from the host environment or `.env`:

```yaml
      CM_BACKUP_ALLOW_ROOT: "true"
```

All other protected paths remain blocked. The default is `false`.

## Plans, schedules and retention

**Plans** create scheduled or manual backups of any number of stacks, containers and volumes:

- **Schedule**: Manual, **Daily** at HH:MM, **Weekly** on a weekday at HH:MM, **Every N hours** at a chosen
  minute, or a five-field cron expression ([Cron schedules](#cron-schedules)), in the server's timezone (`TZ`).
  Missed runs while the app was down are not backfilled; the next future slot runs.
- **Retention**: `latest / daily / weekly / monthly` buckets, default **3L 7D 4W 6M**. After a successful run the
  newest snapshots are kept plus one per distinct day, week and month up to each count. Manual snapshots keep the
  last 5 per source.
- **What plans include**: named/anonymous volumes, stack folder, container configuration, database dumps (and raw
  DB data), pause containers and pause other services during dumps. Plans apply the options to every selected item.
- **Run now** starts a plan immediately; **Runs** lists every manual, scheduled and retried run with status
  (`Succeeded`, `With warnings`, `Failed`, `Running`), contents, target, size, duration, warnings and log. A failed
  or warning run can be retried. Runs left running by an app restart are marked failed on the next start.

The scheduler ticks every minute in the API process and runs one backup job at a time; a second attempt while one
is running is refused with `409`. Snapshots are built in `~/container-manager-backups/.work/<run-id>/` on the source
host, streamed to the target, and the staging folder is removed in every outcome. Make sure that host has temporary
disk space for the uncompressed staging copy plus the final archive.

## API

The backup centre is session-only (API tokens cannot reach `/api/backups/...`, since snapshots and targets contain
secrets). See [docs/api.md](api.md) for the endpoint list and every response field; all changes are written to the
audit log under the `backup` category.

## Encryption keys

**Targets > Backup keys** creates optional app-managed AES-256-GCM keys. The key material is random, stored in
SQLite encrypted with `CM_ENCRYPTION_KEY`, and only its short fingerprint is shown by the API. Select a key for a
manual backup (in the backup dialog) or a plan; the archive is encrypted while streaming to the target
(`.tar.gz.cmenc`) and downloaded decrypted through the app. Losing `secrets/encryption_key` or the key record makes
encrypted snapshots unreadable, so keep `data/` and `secrets/` together. Keys cannot be deleted while a plan or
snapshot uses them. Passphrase-protected keys are not part of this version.

## S3-compatible targets

Add an **S3-compatible** target with endpoint URL, region, bucket, optional prefix, access key id, secret access
key (and optional session token), and path-style/VirtualHost addressing. Requests are signed with SigV4 in the app
(`node:crypto` + `fetch`); uploads use single PUT up to 5 GB. Endpoint hostnames are resolved and link-local,
metadata and loopback addresses are refused; redirects are not followed. Credentials are encrypted at rest and never
returned by the API. Uploads over 5 GB are refused with a clear error.

## Cron schedules

Plans can use a five-field cron expression (`minute hour day-of-month month day-of-week`) in addition to Manual,
Daily, Weekly and Every N hours. Lists, ranges and steps are supported (for example `*/30 1-5 * * 1-5`); day-of-week
accepts 0–7 with Sunday as 0. Expressions run in the server timezone and show the computed next run.

Temporary staging for chunked imports, snapshot downloads/restores and host archives lives under the data volume (`<CM_DATA_DIR>/tmp`, `/data/tmp` in the image), not the container `/tmp` tmpfs. Abandoned imports expire after two idle hours and are swept; stale staging directories older than 24 hours are pruned on startup.

## Import, verification and retention badges

- **Import** in the Backups tab uploads a Container Manager `.tar.gz` snapshot in 4 MB chunks, validates its
  manifest, uploads it to a chosen target and records a snapshot with an import run. It appears in Backups and can
  be restored like any other stack/volume snapshot.
- **Verify** (shield button on a snapshot row) downloads the archive, decrypts it if needed, compares its SHA-256
  with the recorded checksum and marks it **Verified** (or **Verify failed** with the reason). Downloads also verify
  the checksum before streaming, but only Verify records the result.
- **Retention badges** (`L`, `D`, `W`, `M`) show which plan retention bucket a snapshot occupies: latest, daily,
  weekly or monthly.

## Restore

A snapshot's **Restore** button (stack and volume snapshots) uploads it to a chosen Docker SSH host and runs as a
job:

- **Stack**: extracts the compose folder (default: the original folder when restoring to the same host, otherwise
  `~/container-manager-stacks/<name>`), restores selected named volumes and bind mounts, starts the stack with
  Compose and runs PostgreSQL/MySQL/MariaDB dumps (Redis RDB is copied into its volume). An existing folder, volume
  or bind mount requires **Replace**; without it restore stops before writing. Bind mounts outside the stack folder
  are restored to their recorded host paths on normal snapshots; imported snapshots stay inside the restored stack
  folder and skip other bind mounts with a warning. Before a restored stack starts, its Compose file is validated and
  refused if it asks for privileged mode, host namespaces, added capabilities, host devices, system or Docker-socket
  mounts, or an image build during an imported restore. Imported snapshots also refuse `secrets`/`configs` files
  and `env_file` references outside the stack folder, symlinks that resolve out of it, external secrets/configs, and
  external, fixed-name or already existing named volumes not included in the snapshot manifest. Replace stages the
  new stack folder and volumes first, keeps the previous stack folder and old volume/bind copies until the stack
  starts, and restores all of them if a later step fails.
- **Volume**: creates the named volume (or requires Replace if it exists) and extracts its archive.
- **Container** snapshots do not carry a Compose file and are not restored automatically; download the archive and
  follow `RESTORE.md`.
- Restores that would target this Container Manager instance's own stack, its Compose folder/bind paths or a volume it mounts on the destination host are refused with `409` / `self_update_blocked` before staging or stopping anything; restoring a self snapshot to a different host without self is allowed. The same check is repeated against the archive's real manifest before any write. Restore always writes an audit event; destructive/sensitive routes stay session-only. Test restores on a throwaway stack first.

## Not in this version

- Passphrase-protected backup keys (app-managed keys are supported above).
- S3 multipart uploads over 5 GB.
- Automatic restore of container snapshots, and archive import into a running stack without stopping it.
- Pre/post shell hooks.

## Tags and filtering

Plans, targets and snapshots each have a **Tags** button and show their tags as chips. The Plans,
Backups and Targets tabs have a tag filter kept in the URL as `?itemTag=`, combined with search and
type filters. Plan and target dialogs also accept tags when creating or editing. Tags are stored per
entity and removed when the plan, target or snapshot is deleted; see [Tags](tags.md#backup-tags).

