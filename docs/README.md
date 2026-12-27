# Container Manager documentation

The [README](../README.md) covers what Container Manager is, how to install it and how it is configured.
These guides hold the detail: what each feature does, how the rules behind it work, and the procedure to
follow when something needs attention.

| Guide | What it answers |
|---|---|
| [Deploying](../DEPLOY.md) | Prerequisites, install (published image or from source), first host, verification, upgrade, rollback, troubleshooting, the API path |
| [Hosts](hosts.md) | Adding a machine that has no Docker, editing a host, resetting its key, cleaning up junk |
| [Tags](tags.md) | Tags on hosts, stacks, containers, workloads and backups, role suggestions, the tag editor and tag filters |
| [Stacks and containers](containers-and-stacks.md) | The Compose editor and its history, deploying a new stack, creating a single container, notes |
| [Backup centre](backups.md) | Portable stack/container/volume snapshots, database dumps, plans and cron schedules, retention, runs, local/SFTP/SMB/S3 targets, encryption, import, verification and automatic restore |
| [Automations](automations.md) | Scheduled start, stop, restart and update actions for stacks and containers, run history and audit |
| [App catalog](app-catalog.md) | One-click installs from the curated list (stacks and single containers), custom recipes including Dockerfile builds, the safety check and what lands on the host |
| [Image updates](updates.md) | How the registry comparison works, what the badges mean, what the update buttons do |
| [Kubernetes](kubernetes.md) | Clusters, workloads, pod logs, cluster clean-up, applying a workload image update |
| [Alerts](alerts.md) | What fires an alert, what does not, mutes, maintenance windows, Slack and webhooks |
| [Access and audit](access.md) | Container terminal, host shell, API tokens, password and sessions, the audit log |
| [Volume and database backups](data.md) | Host volume archives, the app database backup and restore, and daily copies |
| [Ports, networks and lists](map.md) | The port map and conflict detection, Docker networks, paging and table columns |
| [HTTP API](api.md) | Every endpoint, what it takes and what it returns |
| [Security model](security.md) | What the app can reach, what it stores and where, how to expose it safely |
| [Reverse proxy](reverse-proxy.md) | Caddy, nginx and Traefik examples, the three `CM_*` variables, and the four things a proxy breaks |

Two more documents sit at the repository root: [CONTRIBUTING.md](../CONTRIBUTING.md) for setting up a
development copy, and [SECURITY.md](../SECURITY.md) for the support policy and how to report a
vulnerability privately.
