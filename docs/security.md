# Security model

What the app can reach, what it stores and where, what is in place today, and how to expose it without handing out root.

[Back to the README](../README.md)

Container Manager holds SSH access to hosts where the SSH user is in the `docker` group, which is effectively root on those hosts. Treat the app, its admin password and the machine it runs on accordingly.

What is in place:

- Single admin password, stored as a salted scrypt hash in the database and compared in constant time; login and password changes are rate limited (5 failures per 15 minutes per IP). The public onboarding callback is limited to 60 requests per IP per 5 minutes.
- Session cookie is `HttpOnly` and `SameSite=Strict`, with a custom CSRF header required on every state-changing request. Sessions are database rows holding only a SHA-256 of the cookie secret: logging out or changing the password revokes them for real, and the idle-free 7-day expiry removes expired rows as it goes.
- Webhook URLs and headers are AES-256-GCM encrypted, never returned by the API, and delivery cannot be aimed at cloud metadata addresses (link-local `169.254.0.0/16` is refused, redirects are not followed).
- Registry credentials, token endpoints and S3-compatible target requests resolve hostnames and refuse loopback, link-local and metadata answers; registry and S3 requests do not follow redirects.
- Scoped API tokens (`cmt_...`) with SHA-256 storage at rest, constant-time verification, per-IP rate limiting on failed token authentication, and session-only gating for administrative operations.
- Audit trail for administrative actions retained for 180 days with actor tracking and formula-injection-safe CSV export.
- Host SSH keys are pinned on first connect (trust on first use); a changed key is rejected, the host page explains why, and you can reset the pin from the UI once you know the change is legitimate.
- Secrets are read from files, host passwords and the webhook are AES-256-GCM encrypted at rest, and nothing secret is returned by the API.
- The container runs as a non-root user with a read-only root filesystem, all capabilities dropped, `no-new-privileges` and a memory limit.
- Responses carry a Content-Security-Policy (self-only scripts, same-origin connections with websockets, inline styles allowed for the UI), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `Strict-Transport-Security`.
- Shell arguments built from container data are single-quote escaped, and container IDs are validated before use.
- Creating a stack writes files and starts containers, and fetching a compose URL makes the server an HTTP client. Both are session-cookie only, and the fetch refuses `file:`/`ftp:`, credentials in the URL, link-local and metadata addresses, re-checks every redirect and caps the answer at 256 KB.
- **Self-protection guardrail:** each Docker deployment detects its own container (hostname/mountinfo, optional `CM_SELF_CONTAINER_ID` override) and refuses mutating its own container or stack with `409` and code `self_update_blocked`: container/stack actions, Compose redeploy, backup restore/pause, GC removal, stack/container/catalog name collisions and automation targets. `GET /api/state` exposes an additive `self` boolean on containers/stacks. Backups of self run live rather than pausing it. This is a safety guardrail, not a security boundary: host shell, container terminal, direct SSH/Docker access and Kubernetes workloads are outside it, and an operator who can change container environment variables already controls the container. Database restore intentionally restarts the app via its restart policy.
- Schedule automations only run whitelisted `start`, `stop`, `restart` or `update` actions through the same stack/container action code and SSH validation. Rules are session-cookie only (no API tokens), targets are resolved from the database and re-checked at preflight, actions on a stack and its member containers share locks, and run history never stores secrets or compose/environment contents. Event and webhook triggers are not part of this release.
- The host shell and the container terminal are session-cookie only (`SameSite=Strict`) and cannot be reached with an API token; opening and closing them is audited, and keystrokes or output are never logged. A host shell runs as the SSH user, which is root-equivalent through the `docker` group: give the app the smallest SSH account that can still do its job.

What is not, and what you should do:

- **No TLS.** Serve it over HTTPS through a reverse proxy (Caddy, Traefik, nginx) and set `CM_COOKIE_SECURE=true` and `CM_TRUST_PROXY=true`. Do not expose it directly to the internet.
- **One shared SSH key without a passphrase**, needed for unattended logins. Authorize it for a dedicated, docker-only user on each host, and consider restricting it in `authorized_keys` with `from="<app-ip>"`.
- **Backup protected paths are enforced by default.** `/root`, `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/var/lib/docker` and the Docker sockets cannot be archived or restored. `CM_BACKUP_ALLOW_ROOT=true` removes only `/root`; enable it only when you understand that snapshots can then contain data from `/root`.
- **No 2FA and a single user.** Put it behind your SSO or VPN if you need more.
- Back up `data/` (SQLite) together with `secrets/` (see *Backup and restore*), and keep `secrets/` out of version control. The provided `.gitignore` already excludes both.

To report a vulnerability, please open a private security advisory on the repository instead of a public issue.

Related: [SECURITY.md](../SECURITY.md) for the policy and how to report a problem, [Password and sessions](access.md#password-and-sessions).

## Exposing it

Put a TLS proxy in front and set `CM_COOKIE_SECURE=true` and `CM_TRUST_PROXY=true`. The proxy has to forward
the websocket `Upgrade` headers for the terminals and leave the Server-Sent Events endpoint unbuffered;
[docs/reverse-proxy.md](reverse-proxy.md) has the working configuration for Caddy, nginx and Traefik.
