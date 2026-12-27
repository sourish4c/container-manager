# Security

## Supported versions

Only the latest release receives fixes. The version is shown in the footer, at `/api/version`, and in
`api/package.json`; the changelog lists what changed.

## How the app is meant to be deployed

Container Manager is designed for **a trusted network**: a homelab LAN, a VPN, or a private tailnet.

- **One administrator.** There is a single admin password, no roles and no per-user permissions. Every
  session is that administrator.
- **No TLS in the app.** Put it behind your own reverse proxy (Caddy, nginx, Traefik) if it must be
  reachable over an untrusted network, and set `CM_COOKIE_SECURE=true` and `CM_TRUST_PROXY=true`.
- **SSH is the trust boundary.** The app acts on your hosts with the SSH key you mount into it; that
  key can do whatever the login user can do. Point it at a dedicated user if you care about the blast
  radius.
- **Secrets are files on the host.** `secrets/` holds the encryption key, the bootstrap admin password
  and the SSH private key. Back it up with `data/`: a backup of the database alone cannot decrypt stored
  passwords, kubeconfigs or registry credentials.
- **API tokens** are scoped (`read` or `write`). `read` is GET/HEAD only; `write` can run normal actions
  (container/stack/workload actions, notes, mutes, update checks and volume-backup creation via `POST /api/containers/:id/volumes/backup`) but both are refused
  on session-only routes: token/auth changes, webhooks, host/cluster/onboarding/deploy/catalog/compose/registry/
  settings/tag writes, cleanup removals and pod deletion, the backup centre and database backup/restore, automations
  (`/api/automations/...`), volume archive download/delete, and terminals. Treat a token like the admin password.

Exposing the app directly to the internet, multi-tenant use, and running it as an unprivileged
sandbox for untrusted users are out of scope.

## Reporting a vulnerability

Report it through GitHub's private vulnerability reporting on this repository:
**Security → Report a vulnerability**. Please do not open a public issue.

Include the version, how the app is deployed, and the smallest reproduction you have. You can expect
an acknowledgement within a few days and a fix or a written explanation as soon as practical; a
coordinated disclosure date will be agreed with you before anything is published.

## Out of scope

- Anything that requires an attacker to already have the admin password, an API token, the SSH private
  key, or access to the host's filesystem.
- Findings that only apply to a deployment deliberately exposed to the internet without TLS.
- Denial of service by an authenticated administrator (the app runs commands on your behalf by design).

## Verifying a release

Every release carries `SHA256SUMS` signed by the release workflow of this repository (keyless, bound to the run
through GitHub's OIDC identity), plus a build provenance attestation for each asset:

```bash
# Replace vX.Y.Z with the release tag being verified.
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity "https://github.com/sourish4c/container-manager/.github/workflows/release.yml@refs/tags/vX.Y.Z" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com SHA256SUMS
sha256sum --check SHA256SUMS
```

The bundle carries the signature, the signing certificate and the transparency-log entry in one file. Pin the
full identity (workflow plus tag), not a prefix regexp: an older release re-signed manually from the default
branch uses `@refs/heads/main` in place of `@refs/tags/vX.Y.Z`.

The container image is built by the same workflow run that the tag points at; `container-manager-<version>-image-digests.txt`
records the digest an image tag resolved to, per platform and on the multi-arch index.
