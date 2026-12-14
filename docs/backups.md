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
    `/var/lib/docker`, `/var/run/docker.sock`, …) are rejected server-side and cannot be selected.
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
  while dumping databases**. Arbitrary shell hooks are not supported.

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

Snapshots are **not encrypted** in this version; volume data, database dumps and config files may contain secrets.
Store the target securely. Manual snapshots keep the newest **5 per source** automatically.

## Targets

**Backups > Targets** manages where snapshots are stored. Add, edit, delete and **Test** each target; the first
target becomes the default and any target can be marked default.

| Type | What it needs | Notes |
|---|---|---|
| **Local folder** | An SSH Docker host and a folder on it (absolute or `~/…`, default `~/container-manager-backups`) | Written directly on that host like a stack directory; the host must match the backup source. |
| **SFTP over SSH** | Host, port, user, remote folder and either the shared Container Manager SSH key or a password | Uses the same SSH key/authorization as adding a host. The host key fingerprint is pinned on first successful connection and checked afterwards. |
| **SMB / NAS** | Server, share, optional subfolder, username (and optional domain) and password | The app image includes `smbclient`; uploads run with a mode-600 temporary auth file, so the password is not on the command line. |

Target credentials are encrypted in SQLite with the app encryption key and are never returned by the API. **Test**
writes and removes a probe file (creates the folder/share subfolder if needed) and records the last result.

## Plans, schedules and retention

**Plans** create scheduled or manual backups of any number of stacks, containers and volumes:

- **Schedule**: Manual, **Daily** at HH:MM, **Weekly** on a weekday at HH:MM, or **Every N hours** at a chosen
  minute, in the server's timezone (`TZ`). Cron expressions are not supported yet. Missed runs while the app was
  down are not backfilled; the next future slot runs.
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

## Not in this version

- Backup encryption keys and passphrase-protected backups (planned next).
- S3-compatible targets (planned next).
- Cron expression schedules (planned next).
- Import of an external archive and automated restore from the UI; restore is manual with `RESTORE.md`.
- Pre/post shell hooks.
