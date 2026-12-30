# Container Manager

<img src="site/logo.svg" alt="" width="64" height="64" align="right">

<p>
<a href="https://github.com/sourish4c/container-manager/actions/workflows/ci.yml"><img src="https://github.com/sourish4c/container-manager/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<a href="https://github.com/sourish4c/container-manager/releases"><img src="https://img.shields.io/github/v/release/sourish4c/container-manager?label=release" alt="Latest release"></a>
<img src="https://img.shields.io/badge/node-%E2%89%A522-informational" alt="Node.js 22 or newer">
<a href="LICENSE"><img src="https://img.shields.io/github/license/sourish4c/container-manager" alt="MIT licence"></a>
<a href="https://securityscorecards.dev/viewer/?uri=github.com/sourish4c/container-manager"><img src="https://api.securityscorecards.dev/projects/github.com/sourish4c/container-manager/badge" alt="OpenSSF Scorecard"></a>
</p>

**Container Manager is a self-hosted dashboard for Docker hosts and Kubernetes clusters.** It connects
to the machines you already run over SSH, discovers every container, Compose stack and workload, and
keeps them under control from one web page: start and stop, edit a Compose file, apply an image update,
watch for failures, back up a volume, open a shell, and read back who did what.

Built for a homelab or a small team: **one admin login, one SQLite file, one container**, and nothing
installed on the hosts it manages. It only needs SSH access to them.

- Website and demo: **[sourish4c.github.io/container-manager](https://sourish4c.github.io/container-manager/)**
  (the [demo](https://sourish4c.github.io/container-manager/demo/) runs with sample data and no backend)
- Instagram: **[@container.manager](https://www.instagram.com/container.manager/)**
- Container image: `ghcr.io/sourish4c/container-manager:latest` (amd64 and arm64)
- New to it? **[DEPLOY.md](DEPLOY.md)** is the step-by-step deployment runbook, written for a human or an AI agent

> **Status:** The core workflows work end to end against real hosts (discovery, actions, Slack alerts,
> image update checks and workload updates have all been run on live Docker hosts and a live k3s cluster).
> It is young software: read [Limitations](#limitations) and the [security model](docs/security.md) before
> exposing it beyond a trusted network.

![Overview page of Container Manager, light theme](docs/overview-light.png)

<details><summary>More screenshots</summary>

<img src="docs/hosts-light.png" alt="Hosts page with disk, uptime and polling status per host" width="922" height="620" loading="lazy">

<img src="docs/stacks-light.png" alt="Stacks page with services, volumes and published ports" width="922" height="490" loading="lazy">

<img src="docs/containers-light.png" alt="Containers page with state, health, host and image per container" width="922" height="490" loading="lazy">

<img src="docs/networks-light.png" alt="Networks page with driver, subnet and attached containers" width="922" height="486" loading="lazy">

<img src="docs/ports-light.png" alt="Ports map with conflict detection" width="922" height="490" loading="lazy">

<img src="docs/clusters-light.png" alt="Clusters page with nodes, workloads and resource use" width="922" height="620" loading="lazy">

<img src="docs/workloads-light.png" alt="Workloads page grouped by namespace, with pods and rollout actions" width="922" height="490" loading="lazy">

<img src="docs/audit-light.png" alt="Audit log filtered by category" width="922" height="481" loading="lazy">

<img src="docs/backups-light.png" alt="Backups page with snapshot history, status, encryption, verification and retention badges" width="922" height="490" loading="lazy">

<img src="docs/backups-targets-light.png" alt="Backup targets and encryption keys: local folder, SFTP, SMB and S3-compatible storage" width="922" height="620" loading="lazy">

<img src="docs/overview-dark.png" alt="Overview page, dark theme" width="922" height="490" loading="lazy">

</details>

[![Watch the 78 second overview video](docs/promo-poster.png)](https://sourish4c.github.io/container-manager/docs/promo-video.mp4)

**[Watch the 78 second overview video](https://sourish4c.github.io/container-manager/docs/promo-video.mp4)**: several hosts, image updates, backups,
Kubernetes, alerts and the audit log, on the demo's sample data.

## Contents

[Overview video](https://sourish4c.github.io/container-manager/docs/promo-video.mp4) · [Features](#features) · [Documentation](#documentation) · [How it works](#how-it-works) ·
[Requirements](#requirements) · [Quick start](#quick-start) · [Configuration](#configuration) ·
[Limitations](#limitations) · [Contributing](#contributing) · [License](#license)

## Features

Docker hosts and Kubernetes clusters are managed in the same app, with the same actions, alerts and
audit trail. The full detail for each of these is one click away in [Documentation](#documentation).

**Discovery and inventory**

- Add hosts with an SSH keypair or a password; a new Debian or Ubuntu machine without Docker can be set
  up for you ([hosts guide](docs/hosts.md#adding-a-host-that-has-no-docker)).
- Every container on every host, grouped into Compose stacks or standalone, with image, state, health,
  ports, volumes, networks, restart count and policy, CPU and memory, live logs and a redacted environment.
- Docker Swarm hosts are detected and skipped. Kubernetes clusters are first-class citizens
  ([Kubernetes guide](docs/kubernetes.md)).
- Global search (`/`) across Docker containers, Kubernetes workloads and pods by name, image, stack,
  namespace or host.
- Tags on hosts, stacks, containers, Kubernetes workloads and backups, with container role suggestions (`db`, `app`, `proxy`, ...), tag editors and tag filters kept in the URL, so a filtered view can be bookmarked ([tags](docs/tags.md)).
- 7 days of history with 1h, 6h, 24h and 7d ranges: CPU and memory per container, load and memory per host
  (load is the 1-minute load average divided by cores).
- Footer with the version, commit and build date, and an *Update available* dot driven by `CM_UPDATE_URL`.

**Overview dashboard**

- **Needs attention**: one list of everything not fine right now (unreachable hosts, stopped or unhealthy
  containers, down stacks, failing workloads, nodes not ready), worst first, each linking to the page that
  fixes it. Containers inside an unhealthy stack are folded into the stack.
- Clickable stat cards (Docker hosts and Kubernetes clusters counted separately, so they match their pages),
  an **Image updates** card with *Check for updates*, **Top resource users**, a **Restarts** leaderboard, a
  **Fleet trend** chart, per-host disk and 7-day uptime, a strip of active mutes, and quick actions
  (Add host, Add cluster, Poll all).
- Update rows lead to the page that applies the update: a container in a Compose project opens Stacks with
  that stack focused and the host filtered, a container outside Compose opens Containers filtered to its host.
- Open incidents link to the affected stack, container, host, cluster or workload, so a degraded stack opens
  on Stacks with that host and stack focused.

**Managing containers and stacks**

- Start, stop and restart a container, or a whole stack, with every destructive action confirmed.
- **Update image** for a standalone container: pull, recreate with the same configuration, health-check,
  and roll back automatically if the new container does not come up
  ([updates guide](docs/updates.md#updating-containers)).
- **Compose editor** with validation (`docker compose config`), a diff before saving, redeploy, and a
  history of saved versions you can load back
  ([stacks guide](docs/containers-and-stacks.md#editing-compose-files)).
- Deploy a **new stack** from an uploaded file or a URL, or create a **single container** from an image
  or a Dockerfile, as a job with live progress
  ([deploying](docs/containers-and-stacks.md#deploying-a-new-stack)).
- **App catalog**: install a curated stack or single container in one dialog. The template is
  rendered with the values you type, checked for port conflicts and for host access (privileged, the
  Docker socket), and created as a normal stack you can edit afterwards. **Add app** saves your own
  stack, container or Dockerfile build recipe to the catalog, with variables picked up from `${VAR}`
  references and the `.env` text; any template can be removed from the catalog, and removed built-ins
  come back from the Removed chip ([catalog](docs/app-catalog.md)).
- **Image update checks** against the registry for containers and Kubernetes workloads, with per-registry
  and per-organisation credentials, a 30-minute cache and an optional daily digest
  ([image updates](docs/updates.md#the-registry-check)).
- **Clean up** dangling images, build cache, stopped containers and unused volumes on a host, or failed
  pods, old ReplicaSets and unused node images on a cluster, with everything in use protected
  ([clean-up](docs/hosts.md#cleaning-up-docker-hosts)).
- **Notes** with tags and pinning, attached to a stack, a workload, a host or a standalone container, or kept
  global. They follow the stack or the workload, so a recreate or a rollout does not lose them
  ([notes](docs/containers-and-stacks.md#notes)).

**Kubernetes**

- Clusters over SSH (k3s included) or by kubeconfig, with nodes, workloads, pods and pod logs
  ([Kubernetes](docs/kubernetes.md)).
- Restart a workload, scale it, delete a pod, or apply an image update to one workload - restarted or
  pinned to the new digest, whichever the pull policy requires
  ([workload updates](docs/kubernetes.md#updating-a-kubernetes-workload)).
- Cluster alerts for workloads that are down, pods that crash loop, nodes that are not ready, and a
  cluster that stops answering.

**Monitoring and alerts**

- Slack alerts for a container that stopped unexpectedly, a restart loop, a stack down or degraded, an
  unhealthy healthcheck, a host unreachable, a disk above 85%, and a service restarted outside the UI -
  with recovery messages, reminders, mutes and maintenance windows
  ([alerts](docs/alerts.md)).
- Up to two extra **webhook** endpoints beside Slack, each with its own alert-type filter: custom JSON,
  or ready-made Slack, Discord, ntfy and Gotify payloads. URLs and headers are stored encrypted
  ([webhooks](docs/alerts.md#additional-webhooks)).

**Access, audit and API**

- A **container terminal** and a **host shell** in the browser, both session-only and both audited
  ([terminals](docs/access.md#the-container-terminal)).
- Scoped **API tokens** (`read` or `write`, optional expiry) for scripts and CI: `write` can run container,
  stack and workload actions, notes, mutes, update checks and volume-backup creation (`POST /api/containers/:id/volumes/backup`), while session-only routes
  (tokens/auth, webhooks, automations, hosts/clusters and deploys, catalog/compose edits, registry settings, backup centre and
  database/archive downloads, terminals and cleanup removals) require a browser login ([API tokens](docs/access.md#api-tokens)).
- **Audit log** with actor, category, host, date range, free-text search and CSV export
  ([audit view](docs/access.md#audit-view)).
- Full **HTTP API** - the UI is a client of it ([API reference](docs/api.md), and an
  [OpenAPI 3.1 description](openapi.yaml) for clients and agents).

**Interface**

- Live updates over Server-Sent Events, light and dark theme, a collapsible sidebar (icon-only items keep
  tooltips, accessible names and group dividers), and an in-app **Help** page with the user guide, the REST
  reference and curl examples.

**Data and views**

- **Self-protection:** Container Manager detects its own container and refuses to stop, restart, update or recreate itself (including its Compose stack, restores, pause-for-volume-backup, GC removal, name collisions and automation targets) with HTTP `409` and error code `self_update_blocked`. The container and stack show a **This instance** badge; attempting **Update** (or viewing the container panel) shows a **Self-update blocked** warning with a copyable host-side upgrade command, and the update-available badge stays visible. Upgrade it from the host with `docker compose pull && docker compose up -d` (or `scripts/deploy-remote.sh` for a source build) or from another Container Manager instance ([updates](docs/updates.md#updating-container-manager-itself)).
- **Schedule automations**: start, stop, restart or update one or more stacks and containers on a Docker
  host on hourly, daily, weekly or cron schedules, with per-target results, run history and audit
  ([automations](docs/automations.md)).
- **Backup centre**: portable snapshots of stacks, containers and named volumes (compose folder, volumes,
  container config, database dumps) with a manual restore outline, scheduled plans (`Daily`, `Weekly`,
  `Every N hours` or cron) and retention (`3L 7D 4W 6M` for plans, 5 manual per source), run history,
  optional AES-256-GCM encryption keys, local folder/SFTP/SMB/NAS/S3-compatible targets, chunked archive
  import, checksum verification, retention badges and automatic stack/volume restore
  ([backups](docs/backups.md)).
- Per-mount **volume backups** archived to the host and downloadable from the container panel, plus
  **database backup and restore** with automatic daily copies ([data](docs/data.md)).
- **Ports map** across the fleet with conflict detection and a free-port finder, and **Docker networks**
  with subnets, flags and what is attached ([ports and networks](docs/map.md)).
- Paginated tables (20, 50 or 100 rows) that remember your choice, volume labels next to ports, stack
  links, and the host address under the host name ([list views](docs/map.md#lists-and-pagination)).

## Documentation

| Guide | What it answers |
|---|---|
| [Deploying](DEPLOY.md) | Step by step: prerequisites, install, first host, verification, upgrade, rollback, troubleshooting |
| [Hosts](docs/hosts.md) | Adding a machine without Docker, editing a host, resetting its key, cleaning up junk |
| [Tags](docs/tags.md) | Tagging hosts, stacks, containers, workloads and backups, role suggestions, and filtering by tag |
| [Stacks and containers](docs/containers-and-stacks.md) | Compose editor and history, new stacks, single containers, notes |
| [Backup centre](docs/backups.md) | Portable stack, container and volume snapshots, database dumps, plans and cron schedules, retention, runs, local/SFTP/SMB/S3 targets, encryption, import, verification and automatic restore |
| [Automations](docs/automations.md) | Scheduled start, stop, restart and update actions for stacks and containers, run history and audit |
| [Image updates](docs/updates.md) | How update checks work, what the badges mean, what the update buttons do |
| [Kubernetes](docs/kubernetes.md) | Clusters, workloads, pod logs, cluster clean-up, workload image updates |
| [Alerts](docs/alerts.md) | What fires an alert, mutes, maintenance windows, Slack and webhooks |
| [Access and audit](docs/access.md) | Terminals, API tokens, password and sessions, the audit log |
| [Volume and database backups](docs/data.md) | Volume archives on the host, the app database backup and restore, and daily copies |
| [Ports, networks and lists](docs/map.md) | Port map and conflicts, Docker networks, paging and table columns |
| [HTTP API](docs/api.md) | Every endpoint, with its parameters; the machine-readable [openapi.yaml](openapi.yaml) has all 139 operations |
| [Security model](docs/security.md) | What the app can reach, what is stored where, how to expose it safely |
| [Reverse proxy](docs/reverse-proxy.md) | Caddy, nginx and Traefik examples, and the settings a proxy needs |

Contributors start at [CONTRIBUTING.md](CONTRIBUTING.md); the policy for reporting a vulnerability is in
[SECURITY.md](SECURITY.md).

## How it works

```mermaid
flowchart LR
  UI[React UI] -- HTTP + SSE --> API[Fastify API]
  subgraph App container
    API --> DB[(SQLite)]
    API --> Poller[Poller + event watchers]
    API --> Monitor[Incident monitor]
    API --> Updates[Update checker]
  end
  Poller -- SSH: docker CLI + docker events --> H1[Docker host 1]
  Poller -- SSH --> H2[Docker host 2]
  Monitor -- webhook --> Slack
  Updates -- HTTPS HEAD --> Registries[(Registries)]
```

- **Connector:** one persistent SSH connection per host. The app runs `docker inspect`, `docker stats` and `docker events` there. It does not need the Docker socket to be exposed or forwarded.
- **State:** the poller refreshes each host every 20 seconds (configurable, with a little jitter) and immediately after a Docker event. While a host's `docker events` stream is connected, full polls slow to once a minute, because events already push changes. `docker stats` runs at most once a minute, which matches how often history is stored. State lives in SQLite (WAL mode, `synchronous=NORMAL`).
- **Monitor:** after every change it recomputes which incidents *should* be open from current state and reconciles with the incidents table. That makes alerts idempotent and self-healing.
- **Secrets:** the SSH private key is read from a mounted file and never stored in the database. Host passwords and the Slack webhook are encrypted at rest with AES-256-GCM.

## Requirements

**Where Container Manager runs**

- Docker with the Compose plugin.
- Network access to your hosts on their SSH port, and to your Slack webhook and image registries (HTTPS) if you use those features.

**Hosts you manage**

- Linux with `sshd` and Docker Engine. Developed and tested against Ubuntu hosts running Docker Engine 29.x with Compose v2.x. Other recent versions should work but are untested.
- An SSH user that can run `docker` without `sudo` (member of the `docker` group).
- Docker Compose v2 (`docker compose`) or v1 (`docker-compose`) if you want stack updates. Compose files must be readable by that SSH user at the paths recorded in the container labels.

**Resources for the app container**

- 1 vCPU, 1 GB RAM and 2 GB disk is enough for a homelab of a few hosts: the image is 277 MB, and the
  app itself uses roughly 50 MB of RAM for 2 hosts, 1 cluster and about 30 containers.
- Port 3100 free, or changed in `docker-compose.yml`. Node.js is not needed on the machine - it is built
  inside the image.

## Quick start

The published image is multi-arch (linux/amd64 and linux/arm64) and needs no build:

```bash
mkdir container-manager && cd container-manager

# 1. Fetch the compose file and the secret generator (encryption key, admin password, SSH keypair)
curl -fsSLO https://raw.githubusercontent.com/sourish4c/container-manager/main/docker-compose.ghcr.yml
curl -fsSLO https://raw.githubusercontent.com/sourish4c/container-manager/main/scripts/init-secrets.sh
bash init-secrets.sh

# 2. Pull and start
docker compose -f docker-compose.ghcr.yml up -d

# 3. Open http://localhost:3100 and sign in with the password in secrets/admin_password
```

Pin a release with `CM_TAG=<version> docker compose -f docker-compose.ghcr.yml up -d`. The container runs as
`${CM_UID:-1000}:${CM_GID:-1000}` so it matches the owner of `secrets/` and `data/`. `init-secrets.sh` handles
the common cases: as root it gives both folders to uid/gid 1000, and for a non-1000 user it writes matching
`CM_UID`/`CM_GID` values to `.env`. To override, set `CM_UID` and `CM_GID` in `.env` and chown `secrets/` and
`data/` to the same values.

`docker-compose.ghcr.yml` and `docker-compose.yml` carry the same hardening (read-only root, `cap_drop: ALL`,
384 MB memory limit, the four secrets); a test fails if they drift.

Release assets are signed: every release carries a `SHA256SUMS` with a keyless signature from the release
workflow and a provenance attestation per asset. [SECURITY.md](SECURITY.md#verifying-a-release) has the two
commands that check them.

### Build from source

Use this for a local build or to run code you have changed:

```bash
git clone https://github.com/sourish4c/container-manager.git
cd container-manager
scripts/init-secrets.sh
docker compose up -d --build
```

The first build takes a few minutes; `docker compose logs -f` shows progress. [DEPLOY.md](DEPLOY.md) has
either path with the checks to run at each step, the headless API path, the upgrade and rollback procedure
and a troubleshooting table. Just want to look? The [demo](https://sourish4c.github.io/container-manager/demo/)
runs the real interface on synthetic data with no backend.

### Add your first host

1. In the UI choose **Add host**. The dialog shows the public key from `secrets/id_ed25519.pub`.
2. Append that key to `~/.ssh/authorized_keys` of the SSH user on the host:
   ```bash
   echo 'ssh-ed25519 AAAA... container-manager' >> ~/.ssh/authorized_keys
   ```
3. Fill in name, address, user and port, then click **Test connection**. It checks SSH, Docker access and Compose, and tells you what is missing.
4. Click **Add host**. The first poll takes about 20 seconds.

You can also use password authentication for a host. The key is the safer choice.
A machine that has no Docker yet can be set up from the same dialog: see
[Adding a host that has no Docker](docs/hosts.md#adding-a-host-that-has-no-docker).

### Set up Slack alerts

1. Create an [incoming webhook](https://api.slack.com/messaging/webhooks) in Slack.
2. In **Settings** paste the webhook URL and click **Send test**.
3. Adjust which alert types are on and the thresholds.

Only `https://hooks.slack.com/...` URLs are accepted. The webhook is stored encrypted and is never sent back to the browser.
What fires an alert, what does not, and how mutes and maintenance windows suppress it:
[Monitoring and alerts](docs/alerts.md).

## Configuration

All settings are environment variables. Any secret can also be supplied as a file by adding `_FILE` (for example `CM_ADMIN_PASSWORD_FILE`), which is how the bundled compose file passes them.

| Variable | Default | Purpose |
|---|---|---|
| `CM_ENCRYPTION_KEY` / `_FILE` | required | Key material for encrypting host passwords and the Slack webhook |
| `CM_ADMIN_PASSWORD` / `_FILE` | required | The single admin password |
| `CM_SSH_KEY_FILE` | `/run/secrets/cm_ssh_key` | Private key used for key-based host logins |
| `CM_SSH_PUB_FILE` | `/run/secrets/cm_ssh_key.pub` | Public key shown in the Add host dialog |
| `CM_SLACK_WEBHOOK` / `_FILE` | none | Default webhook. A webhook saved in the UI takes precedence |
| `CM_PORT` / `CM_BIND` | `3100` / `0.0.0.0` | Listen port and address |
| `CM_DATA_DIR` | `./data` (`/data` in the image) | SQLite database location; temporary backup staging is kept under `<dir>/tmp` |
| `CM_POLL_INTERVAL_SEC` | `20` | Per-host poll interval |
| `CM_COOKIE_SECURE` | `false` | Set `true` when served over HTTPS |
| `CM_TRUST_PROXY` | `false` | Set `true` behind a reverse proxy so client IPs are real (login rate limiting) |
| `CM_BACKUP_ALLOW_ROOT` | `false` | Set `true` to allow backups and restores under `/root`; other protected system paths stay blocked |
| `CM_SELF_CONTAINER_ID` | none | Optional 12–64 hex container-ID override for self-protection when the container hostname or mountinfo cannot be detected (custom hostname/non-standard runtime). Invalid values are ignored with a warning; the value goes stale if the container is recreated externally, so leave unset normally |
| `CM_PUBLIC_URL` | none | Base URL used for links in Slack messages |
| `CM_PROJECT_URL` | none | The project's own website, shown as *Website* in **Settings > About**. The repository, releases, image and security links are derived from `CM_UPDATE_URL` |
| `CM_UPDATE_URL` | none | Feed for the footer's "Update available" dot, checked by the server every 6 h and by the UI every 30 min. GitHub: `https://api.github.com/repos/OWNER/REPO/releases/latest`. Gitea: `http://HOST:3000/api/v1/repos/OWNER/REPO/tags`. The app version is `version` in `api/package.json`; bump it, add a `CHANGELOG.md` entry and push a matching `vX.Y.Z` tag to release. The footer re-checks every 30 minutes, and **Settings > About** has a *Check now* button and links to the release and the changelog |
| `TZ` | `UTC` | Time zone of the container. The daily update digest is sent at this zone's local hour |
| `LOG_LEVEL` | `info` | Fastify/pino log level |

Alert thresholds (restart-loop count and window, reminder interval) and per-rule on/off switches are set in the UI and stored in the database.

Behind a reverse proxy, set `CM_COOKIE_SECURE=true` and `CM_TRUST_PROXY=true`; [docs/reverse-proxy.md](docs/reverse-proxy.md)
has working Caddy, nginx and Traefik examples and the four things a proxy has to get right (websockets, the
event stream, long requests and the client address).

The admin password lives in the settings table once it has been set from the UI. `secrets/admin_password`
is the bootstrap for a database that has no hash yet; `/run/secrets/*` is read-only in the container, so
the app can never write it. To recover a forgotten password, delete that settings row and restart, and the
file applies again.

## Limitations

- Docker hosts and Kubernetes clusters. Swarm hosts are detected and skipped. Kubernetes support is
  monitoring, pod logs, restart, scale, delete pod, clean-up, image update checks and one workload update
  at a time. There are no per-pod history charts and no bulk update across a cluster.
- Docker can be installed on a new Debian or Ubuntu host ([hosts guide](docs/hosts.md)); other
  distributions need Docker and the `docker` group membership set up first.
- Kubernetes node images are cleaned only on a node you reach over SSH, and need `crictl` (k3s ships it).
  Kubeconfig-only clusters get object clean-up only.
- Single admin user, SQLite, no TLS of its own. It is meant for a trusted network, behind your own proxy.
- "Load" on the host cards is the 1-minute load average divided by core count, not CPU utilisation.
- History is one sample per minute, kept for 7 days.
- Registry credentials are used for update checks only, not for pulling.
- The **Update image** rollback has been exercised against a real failing update (a broken image that
  exits at start): the original container was restored on its original image. Still try updates on a
  non-critical container first.
- Recreating a container rebuilds its settings from `docker inspect`; unusual options outside the
  supported set are refused or may not carry over, so check critical services after updating them.
- **Container Manager cannot update its own container from inside itself.** The UI and API refuse self-mutations with `409` (`self_update_blocked`) to avoid stopping the process midway through a recreate; upgrade it from the host outside the container. Database restore (`Settings > Backup and restore`) is the one intentional self-restart and relies on `restart: unless-stopped`. Host shell/container terminal/SSH remain administrative escape hatches, not blocked by the guardrail.
- **Cluster changes are deliberate:** workloads can be restarted, scaled, updated (restarted or
  pinned to the new digest) and individual pods deleted. There is no general YAML editing and no
  deleting of workloads.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the development setup, the
four checks CI runs, the house rules and how to update these docs. Bug reports go through the issue
template; please do not open a public issue for a security problem - see [SECURITY.md](SECURITY.md),
which also describes the [security model](docs/security.md) in detail.

## License

[MIT](LICENSE) © Sourish Bhattacharya
