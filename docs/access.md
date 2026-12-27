# Terminals, tokens, sessions and the audit log

The container terminal and the host shell, API tokens for scripts and CI, how sessions are stored and revoked, and the audit view that records every change.

[Back to the README](../README.md)

## The container terminal

Open a running container's panel and choose the **Terminal** tab.

- Uses `@xterm/xterm` over a WebSocket (`/api/containers/:id/terminal`). The server opens an SSH session with a pseudo-terminal and runs `docker exec -it <container> /bin/sh` (or `/bin/bash`, chosen in the tab). Resize, colours and `Ctrl+C` work.
- It is a root-equivalent shell on the container, behind the same admin login. The WebSocket uses the session cookie (`SameSite=Strict`); the CSRF header does not apply to it.
- Opening and closing a session is written to the event log (the keystrokes are not): one `opened` line once the shell exists, then one close saying `exit N` or `window closed`. Closing the panel before the shell is ready writes a single `not opened` line. The container must be running, and the shell must exist in the image (distroless images have none).

## Host shell (CLI)

The **Cli** button on a host or cluster page, between **Mute** and **Clean up**, opens a shell on the machine itself over the same SSH connection.

- A confirmation first: it runs as the host's SSH user, which is normally in the `docker` group, so it is effectively root there. Everything typed takes effect immediately.
- It is the user's login shell (`bash -l` when installed, `sh -l` otherwise), so PATH and the profile are what you get when you SSH in. No shell selector: the account's own login shell is the honest choice.
- Works on a Docker host and on a Kubernetes node that is reached over SSH (k3s over SSH), so `docker`, `crictl`, `kubectl` and `systemctl` all work. A cluster added through a **kubeconfig** has no SSH connection, so the button is disabled with an explanation in its tooltip.
- Resize, colours, `Ctrl+C`, `Ctrl+D` and full-screen programs work. There is no idle timeout; closing the dialog disconnects the session.
- Same rules as the container terminal: session cookie only (never an API token), one `opened` and one close line in the event log (or a single `not opened` line if the dialog is closed before the shell is ready), keystrokes and output never stored.

## API tokens

For headless automation, CI/CD, curl scripts, or webhooks, create personal access tokens under **Settings > API tokens**.

- Format: `cmt_` followed by 43 random characters (32 random bytes, base64url). The Settings table shows only the first 8 after `cmt_`.
- Scopes:
  - `read`: Allows GET and HEAD requests across the API.
  - `write`: Mutating requests except the session-only routes below — for example container, stack and Kubernetes workload actions and updates, notes, mutes, incident resolves, update checks and **volume-backup creation** (`POST /api/containers/:id/volumes/backup`).
- Sensitive administration routes are strictly **session-only** (require full UI login) and reject all API tokens:
  - Creating, listing, or revoking tokens (`/api/tokens`), changing the admin password (`/api/auth/password`) and signing out other sessions (`/api/auth/sessions`)
  - Every backup-centre route under `/api/backups/...`, every automation route under `/api/automations/...` (rules, schedule preview, manual Run now and run history), database backup downloads (`GET /api/backup`) and database restore (`/api/restore`)
  - Downloading or deleting a volume archive (`GET`/`DELETE /api/containers/:id/volumes/backups/:file`); creating one with `POST /api/containers/:id/volumes/backup` **is allowed for `write` tokens**
  - Container Web Terminal (`/api/containers/:id/terminal`) and the host shell (`/api/hosts/:id/terminal`)
  - Hosts and clusters: testing, adding, editing, removing, refreshing or resetting a host key, onboarding and its job log, host cleanup removal (`POST /api/hosts/:id/gc`), Kubernetes cleanup removal (`POST /api/kube/:hostId/gc`) and pod deletion (`DELETE /api/kube/:hostId/pods/:ns/:pod`)
  - Deployments and builds: `POST /api/hosts/:hostId/stacks` (including `validate` and `ports`), `POST /api/hosts/:hostId/containers` (including `check`), `POST /api/hosts/:hostId/images` (including `check`), `POST /api/compose/fetch`, catalog template writes and installs (`/api/catalog/templates...`, `/api/hosts/:hostId/catalog/...`), and reading, editing or redeploying stack Compose files (`/api/stacks/:hostId/:name/compose...`)
  - Registry credential writes/tests (`/api/registries`), alert/Slack settings writes (`PUT /api/settings`), the Slack test message (`POST /api/settings/slack-test`), the daily update digest (`POST /api/updates/digest`), webhooks (`/api/webhooks...`) and tag writes (`PUT /api/tags`)
- Stored as SHA-256 hashes in the database (raw token is displayed once at creation and never stored). Verification uses constant-time comparison, and failed attempts count against the same per-IP limit as logins (5 failures per 15 minutes, then 429). Tokens expire if you set an expiry and can be revoked at any time; a revoked token stays in the list.
- The login check and the session-only list work on the decoded request path, so percent-encoded paths cannot bypass them (a flaw of this kind existed up to v0.10.0).
- Usage does not require the `x-cm-csrf: 1` header. Supply the token via HTTP header `Authorization: Bearer cmt_<secret>`.

## Password and sessions

The admin password is generated before the app starts by `scripts/init-secrets.sh` (also run on the deployment host by `scripts/deploy-remote.sh`): it writes 18 random bytes, base64-encoded and stripped of `/+` (22 to 24 characters), to `secrets/admin_password` if the file does not exist, and Compose mounts it as the `cm_admin_password` secret.

Change it in **Settings > Password**: enter the current password, the new one twice, and click *Update password*. The card shows whether the password is still the generated one or when it was last changed.

- Minimum length is 12 characters, maximum 200. The new password must differ from the current one. A wrong current password counts against the same per-IP limit as a failed login (5 per 15 minutes, then 429) and is written to the audit log.
- The password is stored as a scrypt hash with its own random salt in the SQLite settings table, never in the clear and never returned by the API. The generated file is only a bootstrap: once a password is set from the UI, the file is ignored, because `/run/secrets/...` is read-only inside the container. A fresh database (or a restore of one taken before the change) falls back to the file.
- Sessions are rows in the database, and the cookie only carries a random session id plus a secret whose SHA-256 is stored. **Log out** deletes the row, so a copied cookie stops working immediately instead of waiting out its 7 days. Changing the password deletes every other session; this browser stays signed in.
- Forgot the password? Delete the stored hash and restart, and the generated file applies again:

```bash
ssh <HOST> 'docker exec -it container-manager node --input-type=module -e \
  "import D from \"/app/node_modules/better-sqlite3/lib/index.js\"; \
   new D(\"/data/cm.sqlite\").prepare(\"DELETE FROM settings WHERE key=?\").run(\"admin_password\")"'
```

**Sign out other sessions** on the same card revokes them without touching the password.

## Audit View

The **Audit** page (`#/audit`) provides a dedicated log of administrative operations:

- **Actors**: `admin` for the browser session, `token:<name>` for an API token, `automation:<rule name>` for scheduled automation actions, and `anonymous` for failed logins.
- **Categories**: Filter by operational category chips:
  - `terminal`: Shell sessions opened and closed.
  - `backup`: Volume backups started, downloaded or deleted.
  - `update`: Container and Compose stack image updates.
  - `edit`: Compose edits and redeploys, host and cluster settings, SSH key resets.
  - `cleanup`: Docker host and Kubernetes garbage collection jobs.
  - `power`: Container and stack start, stop, and restart actions.
  - `mute`: Maintenance mute windows created or removed.
  - `token`: API token creation and revocation.
  - `auth`: Successful and failed logins (a client that is already blocked is not logged again).
  - `webhook`: Notification webhooks added, changed or removed.
  - `automation`: Schedule automation rules created, edited, deleted, skipped, failed in preflight or completed.
- **Filtering and search**: category chips, actor, host and tag, a time range (all time, 24 hours, 7 days, 30 days, 90 days, 180 days) and free-text search over target, message and actor. Filters are kept in the URL. **Load more** pages through older entries.
- **Retention**: audit events (those with an actor) are kept for **180 days**; routine events for 30 days. Removing a host keeps its audit rows (only its Docker events and alerts go), and events from before v0.11.0 that name no actor are shown as `admin`.
- **CSV export**: **Export CSV** downloads up to 50,000 events matching the filters, with the columns `id,time_utc,host,category,actor,type,target,message`. Cells that start with `=`, `+`, `-` or `@` are prefixed with a quote so spreadsheets do not run them as formulas.

Related: [Security model](security.md), [HTTP API](api.md).
