# Contributing

Thanks for taking the time. This is a small project with one maintainer, so the most useful
contributions are bug reports with a reproduction, and small, focused pull requests.

## Getting set up

You need Node.js 22 or newer and Docker if you want to run the app.

```bash
cd api && npm ci
cd ../web && npm ci
```

Run the stack locally:

```bash
# terminal 1: API on :3100 (SQLite file and secrets under ./data and ./secrets)
cd api && npm run dev

# terminal 2: Vite dev server on :5173, proxying /api to :3100
cd web && npm run dev
```

The full deployment shape (one image, secrets, `docker compose up -d --build`) is in the
[README](README.md). Two compose files ship on purpose: `docker-compose.yml` builds from source,
`docker-compose.ghcr.yml` pulls the published image. They must keep the same hardening, secrets and
environment - `api/test/compose.test.ts` fails otherwise, so add a setting to both or to neither.

## Before you open a pull request

Run the same four commands the CI runs:

```bash
cd api && npx tsc -p tsconfig.json --noEmit && npx vitest run && npm run build
cd ../web && npx tsc --noEmit && npm run build
```

The `vite build` chunk-size warning is expected; do not silence it by changing code.

CI runs those four checks, plus two scanners that need no local command: **CodeQL** (JavaScript/TypeScript, on
every pull request, with findings annotated on the changed lines) and the **OpenSSF Scorecard** (weekly, on the
default branch). A pull request that introduces a CodeQL finding is expected to clear it or explain why it is
a false positive.

## Repository layout

```text
api/    Fastify + TypeScript backend (better-sqlite3, ssh2), unit tests with Vitest
web/    React + Vite + TypeScript frontend (TanStack Query, React Router)
demo/   Static HTML mockup of the UI with sample data, no backend needed
site/   The project page published to GitHub Pages (plain HTML and CSS, no build step)
scripts/init-secrets.sh   Generates the secrets used by docker-compose.yml
scripts/build-pages.sh    Assembles the Pages artifact: the page, the screenshots and the demo
scripts/deploy-remote.sh  Maintainer helper: rsync, build and restart on a remote host
```

## Backend modules

Layout of the backend: `ssh.ts` (connections), `auth-gate.ts` and `tokens.ts` (login and API-token gate), `password.ts` and `sessions.ts` (admin credentials and database-backed sessions), `audit.ts` (audit categories, event migration, CSV), `ports.ts` (port map and conflicts), `networks.ts` (network discovery), `gc.ts` and `kube-gc.ts` (clean-up for hosts and clusters), `jobs.ts` (progress for long actions), `backup.ts` (database backup and restore), `version.ts` (build info and update check), `terminal.ts` (web terminal helpers), `volumes.ts` (volume backup), `notes.ts` and `compose-history.ts` (notes and compose versions), `overview.ts` (dashboard queries), `kube.ts` (Kubernetes transports, parsing and alert rules), `compose.ts` and `stackargs.ts` (compose editor and its arguments), `onboard.ts` (host setup and install jobs), `tags.ts` (tag rules), `docker.ts` (CLI and event parsing), `poller.ts` (polling and event watchers), `monitor.ts` (incident reconciliation and Slack), `actions.ts` and `runargs.ts` (start/stop/update and recreate), `registry.ts` and `updates.ts` (update checks and registry credentials), `digest.ts` (daily update digest), `webhooks.ts` and `delivery-queue.ts` (notification webhooks and the bounded outbound queue), `automations.ts`, `automation-engine.ts` and `schedule.ts` (schedule rules, scheduler/runner and cron maths), `mutes.ts` (maintenance windows), `history.ts` (CPU and memory history), `routes.ts` (HTTP API).

## Documentation

The README is the front page: what the project is, how to install it and how it is configured. The detail
lives in `docs/`, one guide per task (`docs/hosts.md`, `docs/updates.md`, `docs/kubernetes.md`, ...) and the
index in `docs/README.md`. When a change alters behaviour:

- update the guide that owns it and add a line to `docs/README.md` if it is a new guide,
- keep the feature bullet in the README true, and link it to the guide rather than repeating detail,
- update `docs/api.md` when an endpoint is added, removed or changed,
- update `DEPLOY.md` when the install, upgrade or troubleshooting path changes.

Anchors matter: the README, `DEPLOY.md` and the project page link into these guides. If a heading moves,
grep for its old anchor.

## The rules that matter

- **Dependency upgrades** arrive as Dependabot pull requests (see `.github/dependabot.yml`): weekly for
  `api` and `web` grouped by minor and patch, monthly for Actions. An upgrade is welcome once CI is green
  and the four local commands pass; a native module (`better-sqlite3`) or a major framework bump also needs
  one manual run against a real host before it merges. Dependabot does not add a *new* dependency - the
  rule below still holds.
- **No new dependencies.** `node:crypto`, SQL and hand-written code cover what the app needs. A pull
  request that adds one will be asked to remove it.
- **One concern per file.** A new backend file is added to the layout list in `README.md`.
- **HTTP routes live in `api/src/routes.ts`**, inside `registerRoutes`. Validate request bodies and
  user-supplied identifiers, bind SQL parameters, escape shell arguments with `sq()`.
- **Tests cover rules and the HTTP surface**, not the UI: `app.inject()` against a Fastify instance,
  `openDb(':memory:')` for a database. A new endpoint or a new refusal needs a test, and the negative
  case matters as much as the positive one. No React test tooling.
- **Never log or return secrets**: host passwords, kubeconfigs, webhook URLs, registry credentials,
  environment values, terminal input and output.
- **Style:** two spaces, single quotes, semicolons, `type: module`, `.js` extensions on local imports.
  Match the file you are editing; unrelated reformatting makes a diff unreviewable.
- **The UI** goes through `web/src/api.ts` (`api<T>()`), shared components in `ui.tsx` and
  `components.tsx`, colours from the CSS variables in `styles.css`. Every page must work at 1280 px,
  below 640 px and in both themes.
- **Audit and tokens:** an admin action logs an audit event with the actor and a category; an endpoint
  that runs commands or writes files is session-only (see `SESSION_ONLY_RULES` in `api/src/tokens.ts`).

## Releases

Releases are cut by the maintainer. The long form is in the repository's release notes; the parts a
contributor needs: a release raises `version` in both `package.json` files and both lockfiles, adds a
`CHANGELOG.md` section, and is tagged `vX.Y.Z`, which is what builds and publishes the image.

```bash
scripts/release-checksums.sh vX.Y.Z          # source archive, image digests, SHA256SUMS
```

The script reads the image digests from ghcr, so it runs after the tag's CI job is green; attach the three
files to the release so a download can be verified.

## Commits and pull requests

- One logical change per commit. Subject in the imperative with a scope prefix: `feat(api)`,
  `feat(web)`, `fix(api)`, `docs`, `test`.
- Branch from `main`, keep `main` green, open a pull request against `main`.
- The pull request body says what changed, which commands you ran with their counts, what you
  verified by hand, and what you could not verify. "Tests pass" alone is not enough.
- Sign off your commits (`git commit -s`): the project uses the
  [Developer Certificate of Origin](https://developercertificate.org/) instead of a CLA.

## Reports

- Bugs: use the issue template. Include the version from `/api/version` or the footer, the host OS
  and Docker version, and the relevant log lines **with secrets redacted**.
- Security: do not open an issue. See [SECURITY.md](SECURITY.md).

## The site and the demo

The project page in `site/` is published to GitHub Pages by `.github/workflows/pages.yml`, and the
demo in `demo/index.html` is published beside it. Both use synthetic data only (`host-01`, `nas-01`,
`media-01`, `10.0.0.x`, public images); never add a real host name, address or screenshot of a real
installation. Preview the site with:

```bash
sh scripts/build-pages.sh /tmp/pages && python3 -m http.server -d /tmp/pages 8099
```
