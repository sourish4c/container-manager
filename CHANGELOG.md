# Changelog

## 0.34.6

- **Clickable incidents:** incident rows on the Overview and Alerts pages now open the affected stack, container, host, cluster or workload. A degraded or down stack opens Stacks focused on that host and stack; Kubernetes incidents open the cluster or Workloads with namespace and search filters; host and disk incidents open the host; container incidents open Containers filtered to that host and container. Resolve still works from Alerts.
- **Image build fix:** updated the pinned `smbclient` package to the current Debian bookworm security version (`2:4.17.12+dfsg-0+deb12u5`) so the amd64/arm64 image build resolves its dependencies again.
- No API changes; 616 tests in 37 files.

## 0.34.4

- **Stack self-warning polish:** removed the always-visible **Self-update blocked** notice from the Container Manager stack card; the warning now appears only when the stack's **Update** button is pressed (blocked-update modal). The **Contains this instance** badge and disabled lifecycle buttons remain visible, matching the container panel behaviour.
- No API changes; 613 tests in 37 files.

## 0.34.3

- **Self-protection guardrail:** Container Manager now detects its own container and refuses destructive actions against itself and its Compose stack with `409` and error code `self_update_blocked`, instead of stopping itself and leaving the UI offline. This covers start/stop/restart/update, Compose save-and-redeploy, backup restores of self stacks/volumes, pausing for volume backups, GC removal, stack/container/catalog name collisions and automation targets. Validate/save-only Compose edits and live backups remain allowed.
- **Backup safety:** backups never pause Container Manager itself even when `pause`/`pauseOthers` is selected; live backups continue with a warning. Restores check the destination host, manifest volumes/binds and resolved stack folder before stopping or writing anything.
- **UI:** the self container and stack show a **This instance** badge and an inline **Self-update blocked** warning with HTTP 409 / `self_update_blocked`, a copyable host-side upgrade command and a warning modal when Update is attempted. Lifecycle buttons are disabled, Compose **Save and redeploy** is disabled while Save/Validate stay usable, automation/backup/restore/GC/name-collision surfaces show self warnings, and the update-available badge remains visible.
- **API/config:** additive `self: boolean` on containers and stacks in `GET /api/state`; optional `CM_SELF_CONTAINER_ID` override (12-64 hex chars) for custom hostnames/runtimes, also passed through both compose files; host GC POST is session-only as documented. No new API endpoints (139 operations / 117 paths).
- No API shape changes beyond additive fields; 613 tests in 37 files.

## 0.34.2

- **Brand logo:** added a new inline SVG 7-cube isometric logo using the app colour theme (coral top/left faces and charcoal right faces) for the sidebar, login card, project page and demo. Regenerated the favicon, Apple touch icon and PWA icons from the new SVG, and the logo is inline SVG rather than an image element so it behaves like the previous icon.
- **Compact sidebar:** tightened navigation rows and group labels to 25 px, item gaps to 3 px, icon/label gap to 9 px and brand header vertical padding to 15 px; the full menu fits without scrolling on a 700 px viewport.
- No API shape changes; 598 tests in 36 files.

## 0.34.1

- **Security scanning cleanup:** replaced backtracking trailing-slash and URL-masking regular expressions with linear helpers; added a containment guard before serving downloaded backup files; built generated Compose documents with null-prototype maps and guarded dynamic demo page lookup; fixed the About page's GHCR host check; rate-limited the public onboarding callback to 60 attempts per IP per 5 minutes.
- **Code hygiene:** removed unused imports, variables and dead helpers across API, web, tests and demo; added regression tests for safe long paths, URL masking, prototype-key inputs, onboarding limiter and database backup download.
- No API shape changes; 598 tests in 36 files.

## 0.34.0

- **Schedule automations (V1):** new Automations page under Operations and session-only API for scheduling `start`, `stop`, `restart` or `update` actions for one or more stacks and containers on one Docker host. Rules support hourly, daily, weekly and five-field cron schedules in the server timezone, a single shared action per rule (stack update with optional recreate), a server-backed next-run preview and a manual Run now action.
- **Safe multi-target execution:** preflight checks the host, every target, action eligibility, duplicates and stack/member overlap before changing anything; targets run sequentially through the existing Actions code with shared stack/member locks, per-target results and `succeeded`/`partial`/`failed`/`skipped` run statuses. Run history is paginated, retained for 90 days or 1000 runs, kept when a rule or host is deleted, and recovered as failed after interruption.
- **Concurrency and audit:** one active automation run per host with a global cap of four runs, atomic next-run advancement, skipped overlap records, update-status refresh after update runs, host deletion cleanup, and a new `automation` audit category with `automation:<rule name>` action actors.
- **Docs and contracts:** new `docs/automations.md` guide, API/Help/OpenAPI/site/demo updates and full session-only token policy updates. Additive API endpoints only; 594 tests in 36 files.

## 0.33.7

- **Restore safety:** imported stack restores now refuse `secrets`/`configs` files and `env_file` references outside the restored stack folder, symlinks that resolve out of it, external secrets/configs, and external, fixed-name or already-existing named volumes that are not in the snapshot manifest. Replaced volumes and bind mounts keep their old copies until the whole stack restore commits, and roll back together if a later step or Compose start fails.
- **Network guards:** registry credentials/token endpoints, image digest lookups and S3 requests resolve hostnames and refuse loopback, link-local and metadata answers; registry and S3 requests no longer follow redirects.
- **Import limits:** `PUT /api/backups/import/:id` now has a route-level 4 MB body limit matching the advertised chunk size (the global raw-body parser is 4 MB too), and writes chunks asynchronously instead of blocking the event loop.
- **In-app Help and deployment docs:** the Help REST table lists every backup plan/target/snapshot/import operation and method, with an exact method+path parity test; the published-image rollback guide passes `CM_TAG` to both `pull` and `up -d`.
- **Polish:** aligned `@types/node` with Node 22; manual `workflow_dispatch` release notes print the actual signing ref; the poller will not restart watchers after shutdown starts; stack card expand/collapse is a separate button from its action buttons; catalog, notes, incidents, events and About query failures show retry notices; structured `x-onboard-token` header parameter in OpenAPI; the onboarding callback docs name the required header; a real server boot/static/shutdown test; trimmed public docs/site/GitHub files from the Docker build context and remote deploy sync; misplaced JSDoc in `ui.tsx` moved.
- No API shape changes; 574 tests in 35 files.

## 0.33.6

- **Frontend polish:** replaced undefined CSS variables with theme classes/tokens; host-detail stack group rows span all columns; the multiline port-template action only appears for a single usable line; “Use free port” shows the port it will choose; database backup files use a distinct query key; audit fetches ignore stale responses and refresh actors; debounced stack/container checks ignore stale replies; job progress stops polling on error; Ports, Networks, Audit, Notes and Catalog filters persist in the URL; the search combobox exposes its active option; Help tabs support keyboard arrows and consistent method badges, and the token example is labelled.
- **Backend and resource hygiene:** the daily digest retries later the same day after an hour-boundary failure; webhook failure counts update atomically under concurrency; snapshot downloads verify the checksum without marking it verified (only Verify records it); expired tokens no longer count toward the 25-token cap; login-attempt, token-touch and per-host poller caches are pruned; the unused `CM_SESSION_SECRET` requirement/generation was removed; a real hostname was removed from a test fixture.
- **Release, packaging and docs:** OpenAPI marks `/api/session` and the onboarding callback as public; release dispatch input reaches the shell through an environment variable; the deploy helper detects untracked/dirty files and quotes the install directory safely; the Docker healthcheck follows `CM_PORT` and apt packages are pinned; fixed sleeps in tests were replaced with deterministic waits and workflow/script/shutdown coverage was added; README requirements/status, site install headings/API wording/sitemap contact, DEPLOY verification count, and backup/digest wording were corrected.
- No API shape changes; 564 tests in 35 files.

## 0.33.5

- **HTTP limits and security headers:** 413 and 415 client errors no longer become 500; the JSON body limit is 4 MB so a 256 KB compose file plus `.env` fits after JSON escaping; responses send Content-Security-Policy, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy` and HSTS. The theme bootstrap moved to `/theme.js` so the script policy is self-only.
- **Backup staging:** temporary files for imports, snapshot downloads/restores, SMB auth files and archive uploads live under `<CM_DATA_DIR>/tmp` on the data volume instead of the container `/tmp` tmpfs; abandoned chunked imports expire after two idle hours and are swept every five minutes, and stale staging directories older than 24 hours are pruned at startup.
- **Graceful shutdown:** SIGTERM/SIGINT now stops pollers, update checks, monitor timers and daily backup timers, stops accepting HTTP, clears route timers and drains active jobs, onboarding, polls, update checks and notification deliveries for up to 20 seconds before closing SSH and SQLite; both compose files allow a 30 s stop grace period.
- **Packaging, deployment and docs:** both compose files pass through `CM_POLL_INTERVAL_SEC`, `CM_COOKIE_SECURE`, `CM_TRUST_PROXY` and `LOG_LEVEL`; `.dockerignore` excludes `.deploy.env` and private local notes while `LICENSE` is included in the image; the Pages workflow triggers on `openapi.yaml`; `DEPLOY.md` source builds export `CM_COMMIT`/`CM_BUILD_DATE`; docs describe the exact API-token session-only policy (including write tokens creating volume backups) and the `scripts/init-secrets.sh` password bootstrap.
- No API shape changes; 556 tests in 35 files.

## 0.33.4

- **Frontend reliability and accessibility:** every copy action now reports clipboard failure instead of claiming success (including the one-time API token); Help's blank icons and missing `/api/about` method cell are fixed; Slack-only alert wording now covers webhooks and only warns when no channel is configured; SSE refreshes notes; Kubernetes, Ports, Networks, Volumes and initial load failures show an error with retry instead of an empty or endless loading screen; clipboard, switches, icon buttons, form controls, tabs and clickable rows/cards have accessible names and keyboard handling; note deletion uses the shared confirm dialog; container Check results reset when name, image, ports or mounts change.
- **Docs, site and demo:** the demo matches v0.33.4 with the three missing curated templates, declared backup host and the v0.33.0 dialog/chip/settings styling; in-app Help covers the catalog, backup centre, webhooks and Kubernetes updates/cleanup; `docs/backups.md` lists S3 targets; `site/llms.txt` lists every guide with distinct labels; docs point at Clean up instead of `docker system prune`; backup guide labels and proxy setting counts are corrected.
- No API shape changes; 542 tests in 34 files.

## 0.33.3

- **Security and data safety:** normalize host paths before protected-path checks (backup targets, mounts, build dirs and catalog findings); reject IPv4-mapped/IPv6 link-local and metadata targets, resolve hosts for webhooks/compose/S3, pin registry token realms to HTTPS with safe hosts, and cap streamed compose downloads; redact `*_KEY` secrets in env/log output; restore preflights targets, stages volumes/binds, clears stale data and rolls back replaced stack folders/volumes; audit manual incident resolves, note changes and install onboarding; make Kubernetes cleanup/pod deletion and onboarding logs session-only; accept synchronous Kubernetes workload updates; keep disabled backup plans disabled on partial PUT; reject malformed note updates; honor catalog Dockerfile paths; reject credentials in `ssh://` build URLs and mask them in logs/recipes; pin release verification to workflow@tag and restrict dispatch to main.
- No API shape changes; 539 tests in 34 files.

## 0.33.2

- **Restore and shutdown safety:** shutdown closes active SSE and terminal WebSocket connections so database restore restarts immediately. Restored Compose files are validated before stopping or writing to the destination, dangerous services (privileged, host namespaces, added capabilities, host devices, system/Docker-socket binds, imported builds) are refused, imported snapshots stay inside the restored stack folder, and manifest/archive paths reject traversal.
- **Install ownership:** both compose files run as `${CM_UID:-1000}:${CM_GID:-1000}`; `init-secrets.sh` handles root and non-1000 users (writing `CM_UID`/`CM_GID` to `.env` when needed), and `deploy-remote.sh` matches the remote UID/GID.
- **Alerts and release integrity:** no Slack retry/event-log flood when no webhook is configured; image publishing and release workflow require full `vMAJOR.MINOR.PATCH` tags.
- **UI fixes:** editing a backup plan preserves bind mounts, database dumps and volume keys; the Add app/template editor round-trips read-only `:ro` mounts correctly.
- No API shape changes; 533 tests in 34 files.

## 0.33.1

- **Frontend fixes:** the container terminal **Reconnect** button now opens a fresh connection; Escape closes only the top-most dialog/confirm instead of also closing the container panel underneath; pausing container logs keeps the displayed buffer.
- **Public docs, API reference and demo:** corrected Kubernetes workload update and Scale wording in `docs/updates.md`, `docs/kubernetes.md` and README; updated `docs/backups.md` encryption and cron claims; fixed published-image upgrade, rollback and verification commands in DEPLOY; removed the unimplemented Helm chart screen from the demo; corrected OpenAPI backup-centre response/async metadata; completed the in-app Help API table and aligned its methods and parameters.
- No API shape changes; tests now include OpenAPI backup-response/async and Help endpoint coverage assertions.

## 0.33.0

- **Clearer modal dialogs.** Dark-theme dialogs now use the sidebar background (`#09090b`) with a lighter border (`#5c5c68`) so Add host and other dialogs stand out from the page; light-theme dialogs use white with a stronger border.
- **Visible filter and tab buttons.** In dark theme, every chip-style filter and tab button (Backups sections, filters across pages and Settings section buttons) now has the `#f4806e` orange border; active chips keep their filled state and border. In light theme, chip and Settings buttons keep their original styling.
- **Settings section buttons aligned.** The Settings section bar now uses the same button styling as filter/tab chips on the other pages in both themes. No API changes.

## 0.32.0

- **Allow `/root` backups with `CM_BACKUP_ALLOW_ROOT=true`.** Setting the environment variable removes `/root` (and paths under it) from the backup protected-path list, so stack folders, bind mounts, local backup targets and restores under `/root` can be used. The other protected paths (`/`, `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/var/lib/docker` and Docker sockets) remain blocked. Default is `false`.
- Compose files pass `CM_BACKUP_ALLOW_ROOT` through from the host environment; docs and tests updated. No API changes.

## 0.31.5

- **Fix the Uptime column on Stacks and Containers.** Removed the redundant **Tags** button from container table rows, where it overflowed into the Uptime column and hid the container's status text. Tags are still shown as chips under the name and remain editable from the container detail panel (and from the stack card for stacks). No API changes.

## 0.31.4

- **Catalog refresh.** Removed **Welcome to Docker** from the curated catalog and added four new app
  templates: **Homepage** (start page/dashboard), **MySQL 8.4 LTS** (generated database and root
  passwords), **Home Assistant** (home automation hub) and **Memos** (Markdown memo app). Catalog now
  ships 15 curated templates; docs and demo updated.
- No API changes.

## 0.31.3

- **WordPress in the app catalog.** Added a curated **WordPress** stack template (category Web) with
  MariaDB 11, persistent `./wordpress` and `./db` folders, generated database and root passwords, a
  healthcheck-gated database dependency, configurable web port, database name/user and timezone.
- Docs (`docs/app-catalog.md` template count) and demo catalog card updated; no API changes.

## 0.31.2

- **Documentation and in-app Help consistency pass.** Updated the tags guide, README documentation
  index, API reference, site API page, in-app Help capability list and demo About card to describe
  tags consistently across hosts, stacks, containers, Kubernetes workloads and backups (including
  role suggestions and filters). No API or behaviour changes.

## 0.31.1

- **Backup tags (Phase 2 of entity tags).** Backup plans, targets and snapshots now have a **Tags**
  button, tag chips and a tag filter on the Plans, Backups and Targets tabs (`?itemTag=`, combined
  with search and type filters). New/Edit plan and Add/Edit target dialogs include an optional tags
  field.
- **API (additions only):** `PUT /api/tags` accepts `backup_plan`, `backup_target` and
  `backup_snapshot` UUIDs; backup plan, target and snapshot responses include `tags`; plan/target
  create/edit bodies accept optional `tags`. Deleting a plan, target or snapshot (or retention
  pruning a snapshot) removes its tag row.
- Docs updated (`docs/tags.md`, `docs/backups.md`, API/site/Help/OpenAPI); no existing API shape changed.

## 0.31.0

- **Container role tag suggestions.** The container tag editor now suggests a role tag from the
  container name, image and compose service — `db`, `cache`, `proxy`, `media`, `monitoring`, `auth`,
  `storage`, `network`, `worker` or `app`. **Apply suggested tags** merges the suggestion with the
  existing tags and saves through `PUT /api/tags` in one step; clicking a suggestion still adds it to
  the input for manual editing. Suggestions are never applied automatically.
- Docs updated (`docs/tags.md` and README); no API shape changes.

## 0.30.1

- **Wider detail panel and dialogs.** The container detail side panel now uses 720 px (previously 520 px)
  so actions, charts and details have more room. Default dialogs widen to 560 px, medium dialogs to 760 px
  and wide dialogs to 1040 px; the demo mockup matches.

## 0.30.0

- **Tags for stacks, containers and Kubernetes workloads.** Every stack card, container row/detail
  panel and workload row now has a **Tags** button and shows its tags as chips. Tags accept lowercase
  letters, digits, dot, dash, underscore or colon, up to 8 tags of 24 characters, and survive
  container recreates, stack updates and workload rollouts. Tags are stored per entity (independent
  of host tags).
- **Tag filters.** Stacks, Containers, Workloads and each cluster page have an entity-tag dropdown,
  kept in the URL as `?itemTag=`, alongside the existing host/status/namespace/search filters.
- **API (additions only):** `PUT /api/tags` sets tags for one stack, container or workload
  (session-only); `GET /api/state` includes `tags` on stacks and containers, and `GET /api/kube` /
  `GET /api/kube/:hostId` include `tags` on workloads. Removing a host removes the tags of its
  stacks, containers and workloads; edits are audited.
- **Focus fix included:** dialog and terminal focus no longer jumps back to the top when live state
  updates re-render the parent (deployed from main since v0.29.1).
- Upgrade note: a new `entity_tags` table is created at start-up; no existing table is rebuilt.
- Not in this version: backup plan/target/snapshot tags and remaining entity tags (Phase 2).

## 0.29.1

- **Sign out returns to the login screen.** The top-bar sign-out button now updates the session query before
  clearing the other cached queries, so the login form appears immediately instead of leaving the old page mounted
  until a reload.

## 0.29.0

- **Backup encryption.** Optional app-managed AES-256-GCM keys (`Targets > Backup keys`) can be selected per
  manual backup or plan. Archives are encrypted while streaming to the target and downloaded decrypted through
  the app; key material is protected by `CM_ENCRYPTION_KEY` and never returned by the API.
- **S3-compatible targets.** Add an S3 target with endpoint, region, bucket, prefix, access key, secret (and optional
  session token) and path-style addressing; SigV4 signing is built in with `node:crypto` and `fetch`. Single PUT up
  to 5 GB; link-local and loopback endpoints are refused.
- **Cron schedules.** Plans accept five-field cron expressions in addition to Manual, Daily, Weekly and Every N
  hours, with next-run calculation and validation.
- **Chunked import and automatic restore.** The Backups tab has **Import** for upload of a Container Manager
  `.tar.gz` in 4 MB chunks. Stack and volume snapshots expose **Restore** to a chosen Docker SSH host with an
  explicit **Replace** gate; compose folders, volumes, bind mounts and PostgreSQL/MySQL/MariaDB/Redis dumps are
  restored and the stack is started as a job. Container snapshots remain manual (`RESTORE.md`).
- **Verification and retention badges.** Snapshots can be checksum-verified (on download or with the shield action)
  and show **Verified**/key/imported/`L D W M` retention badges; the Backups list has a wider action column and the
  plan dialog has a **Retention** heading.
- **Files and images.** Rebuilt the demo mockup with the Backups page, backup widget in Overview, failed backup in
  the open incidents/attention list, refreshed all README/site screenshots, added `docs/backups-light.png` and
  `docs/backups-targets-light.png`, refreshed `site/og.png`, and added the screenshots to the project page.
- API (additions only): `/api/backups/keys`, `/api/backups/snapshots/:id/verify`,
  `/api/backups/snapshots/:id/restore`, `/api/backups/import` (+ chunk/finish). All backup routes remain session-only.
- Upgrade note: new table `backup_keys` and additive columns on `backup_plans`/`backup_snapshots` are created at
  start-up; no existing table is rebuilt.
- Not in this version: passphrase-protected keys, S3 multipart over 5 GB, automatic restore of container snapshots,
  pre/post shell hooks.

## 0.28.0

- **Backup centre.** A new **Backups** page under **Operations** with **Overview**, **Backups**, **Plans**,
  **Runs** and **Targets** tabs, plus **Back up** buttons on stack cards, container tables and the container
  detail panel.
- **Portable snapshots.** One archive per stack, container or named volume containing `manifest.json`,
  `RESTORE.md`, the Compose stack folder, selected volumes and bind mounts, container configuration, and
  database dumps for detected PostgreSQL, MySQL/MariaDB and Redis services (raw database volumes can also be
  copied). Snapshots can be downloaded through the app and restored on the same or another host without the
  database; manual snapshots keep the newest 5 per source.
- **Scheduled plans and runs.** Plans run manually or on a **Daily**, **Weekly** or **Every N hours** schedule
  with `3L 7D 4W 6M` retention buckets by default, pause containers while archiving and optionally pause other
  services during database dumps. Every attempt is recorded in **Runs** with status, size, warnings, logs and
  retry; runs interrupted by a restart are marked failed.
- **Storage targets.** **Local folder** on an SSH host, **SFTP over SSH** (shared key or password, host-key
  pinning) and **SMB / NAS** (credentials encrypted at rest; the app image now includes `smbclient`). Targets can
  be tested, edited, removed and marked default.
- **Overview integration.** The Overview page shows the latest five snapshots between Image updates and Top
  resource users, and a failed backup appears in **Needs attention**.
- API (additions only): `GET /api/backups/overview`, `/api/backups/inspect`, `/api/backups/snapshots` (with
  `limit`), `/api/backups/snapshots/:id/download`, `/api/backups/plans`, `/api/backups/runs`,
  `/api/backups/targets` and their session-only mutations. Snapshots and target credentials are session-only.
- Upgrade note: five new tables (`backup_targets`, `backup_plans`, `backup_runs`, `backup_snapshots`) are
  created at start-up; no existing table changes.
- Not in this version: encryption keys, S3-compatible targets, cron schedules, archive import and automatic
  restore, and shell hooks (planned for a later release).

## 0.27.2

- **Icon-only sidebar is readable.** When the menu is collapsed (or in the compact layout below 900 px), hovering
  or focusing any icon shows its name in a floating label, every link keeps an accessible name, and the group
  headings become separators between sections. Alerts includes the open count in its label; Notes and API & Help
  have their own icons.
- **Narrower creation dialogs.** New stack, New container and Add app no longer stretch across the page. In the
  New container dialog the ports field spans the full width and the restart, image pull and network controls sit
  in one aligned row.

## 0.27.1

- **Any template can be removed from the catalog.** Built-in templates now have the same remove button as custom
  ones: a built-in is hidden instead of deleted, and a **Removed (N)** chip lists the hidden templates with a
  **Restore** button. A removed built-in cannot be installed or previewed until it is restored. Stacks already
  installed from a removed template are not touched.
- API (additions only): `DELETE /api/catalog/templates/:id` hides a built-in template (custom templates are
  deleted as before) and `POST /api/catalog/templates/:id/restore` brings a removed built-in back; both are
  session-only and audited. `GET /api/catalog` returns a `hidden` array of removed built-ins.
- Upgrade note: a new table, `catalog_hidden`, is created at start-up; no existing table changes.

## 0.27.0

- **App catalog.** A new **Catalog** page under the **Operations** menu group (renamed from Knowledge) installs a
  curated set of apps on a Docker host in one dialog: Compose stacks, single containers and Dockerfile builds.
  Every template is rendered with the values you type, checked against the port map (with a one-click move to a
  free port), scanned for host access (privileged mode, host namespaces, extra capabilities, devices, sensitive
  bind mounts and the Docker socket) and installed as a normal stack you can edit afterwards. Eleven templates ship
  with the image and every install records the template id and version.
- **Add app to the catalog.** Save your own Compose stack, single container or Dockerfile build as a template with a
  name, category, icon and description. Variables are detected from `${VAR}` references and the `.env` text and
  can be edited (label, type, default, required, generated, help). Custom templates can be edited, duplicated and
  deleted, and any built-in template can be duplicated into your own catalog. They live in the SQLite database
  next to the shipped list. Password variables never store a default value.
- The theme switcher and **Sign out** moved from the sidebar footer to the top bar, after **Add host**.
- API (additions only): `GET /api/catalog`, `POST /api/catalog/preview`, `GET /api/catalog/:id`,
  `POST /api/catalog/extract`, `POST /api/catalog/templates`, `PUT`/`DELETE /api/catalog/templates/:id` and
  `POST /api/hosts/:hostId/catalog/install`. Template changes and installs are session-only.
- Upgrade note: two new tables, `catalog_templates` and `catalog_installs`, are created at start-up; no existing
  table changes.

## 0.26.0

- **Private registries are managed from Settings.** The Private registry section lists every saved login with
  **Test**, **Update** and **Remove**, an **Add registry** dialog and an empty state. **Test** re-verifies the stored
  login against its registry without changing anything; **Update** changes the username or token, and a blank token
  keeps the saved one.
- **Several logins for one registry.** A login can carry a **scope**, an organisation or path such as `acme` or
  `acme/team`, so one registry can hold more than one account. An image uses the most specific login whose scope
  contains its repository and falls back to the login with no scope. Existing logins keep working unchanged: the
  stored table is rebuilt once at startup and every old login becomes the one with no scope.
- API (additions only): `POST /api/registries/:registry/test` (session-only), an optional `scope` on
  `PUT /api/registries`, `scope` in `GET /api/registries`, and `?scope=` on `DELETE` and the test route.
- Upgrade note: after this release the `registry_creds` table has a `scope` column. A database copied back to an
  older release keeps working only while no registry holds more than one login.

## 0.25.4

- The page name is printed once. It was in the top bar and again as the page heading; the bar now carries only a
  back link on a host or cluster detail page, and every page keeps its single heading and description.
- The security policy points at GitHub's private vulnerability reporting rather than an email address; the code of
  conduct sends reports to a contact form, which takes an anonymous report; and the project page's footer links
  Discussions and a new contact page instead of an address.
- Documentation screenshots regenerated from the demo.

## 0.25.3

- The sidebar groups by task again: **Overview** sits on its own at the top, then Docker, Clusters, and a
  **Monitor** group holding Alerts, Events and Audit, above Knowledge. The three pages that answer "what
  happened" are next to each other instead of above the hosts they describe, and the menu reads top to bottom as
  overview, the things you manage, then what you read about them.
- The demo's sidebar shows the same grouping, and the API & Help item has its icon back (it rendered as
  "undefined" in the demo, and so in every screenshot taken from it).
- Documentation screenshots regenerated from the demo.

## 0.25.2

- The settings section bar now sits flush under the top bar. It was pinned one content padding below it, so a strip
  of the page showed through above the pills while scrolling, and the side gutters let cards appear beside them.
  The bar reaches the edges of the scroller and nothing slides under it.
- The About card takes half the width, like every other card in its grid.
- The bar's highlight follows the bar's real height, so a wrapped pill row (narrow windows) still marks the right
  section.

## 0.25.1

Two fixes found while checking 0.25.0 on a live instance:

- The section bar marked the wrong section after a long scroll or a click on a chip: it now measures each
  section against the scroll position instead of relying on an observer, which only reports what changed.
- The About card repeated its own "About" title under the section heading, and carried an API reference row
  the design left out. Both are gone; the status badge keeps its place in the header.

## 0.25.0

Settings, reorganised, and an About card that says where the project lives.

- **Settings is grouped by what you came to do**: *Alerts and notifications* (Slack, webhooks, alert types,
  thresholds, the daily digest), *Access* (password, API tokens), *Data* (backup and restore), *Private
  registry* (the credentials the update checks use) and *About*. A sticky section bar follows the scroll and
  each section carries a one-line description. Save changes now sits at the end of the alerts section it
  applies to.
- **About** shows the build and update status as before, then the project links - repository, website,
  documentation, container image and security policy - and a short block about this instance: Node version,
  uptime, data directory with the database size and daily copies, the configured public URL, the poll
  interval and the timezone. That is what a bug report needs, without a round trip.
- **`GET /api/about`** is the endpoint behind it: the build, the project links and the instance facts.
- **`CM_PROJECT_URL`** adds the project's website to those links. The repository, releases, image and
  security links need no configuration: they are derived from the URL in `CM_UPDATE_URL`.
- The Alert types list and the thresholds now share a row, with alert types at half width, so the alerting
  section fits on one screen.

## 0.24.1

Dependency maintenance, including the security work the advisories asked for. No application behaviour
changed.

- `@fastify/static` 10.1.8 to **11.0.0**, which clears the three moderate advisories in the publishing
  audit (`glob`/`minimatch` denial of service and path bypass). v11 stops serving dotfiles by default; the
  app never served any, and a container run confirmed the UI, the fingerprinted assets and their immutable
  cache headers behave as before.
- `better-sqlite3` 13.0.3 to 13.2.0, `@fastify/websocket` 11.3.6 to 11.3.7, `@types/node` 26.6.6 to
  26.6.11 - checked by building the image and starting it against a fresh `data/` directory, because a
  native module mismatch only appears there, never in CI.
- `vite` 8.3.5 to 8.4.0, `@tanstack/react-query` 5.105 to 5.108, `react-router-dom` 7.18.5 to 7.18.7,
  `@vitejs/plugin-react` 6.2 to 6.3, `@types/react` 19.3.3.
- CI actions: `checkout` and `setup-node` to v7, `setup-qemu` and `setup-buildx` to v4, `metadata` to v6,
  `login` to v4, `build-push` to v7.
- `.github/dependabot.yml` keeps this flowing: weekly npm per package grouped by minor and patch, monthly
  Actions, and major bumps of the native `better-sqlite3` left out on purpose.

## 0.24.0

The first public release. The project is on GitHub at
[sourish4c/container-manager](https://github.com/sourish4c/container-manager), with the product page and
the demo published from it.

- **Project page**: `site/` is a hand-written page (no build step, no dependency) with the feature tour,
  screenshots, install steps and the honest deployment notes, published to GitHub Pages by
  `.github/workflows/pages.yml`. The demo in `demo/` is published next to it at `/demo/`, and the
  screenshots in `docs/` were retaken from the demo, so the tables now show the host address.
- **Public repository scaffolding**: `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue and
  pull-request templates, and the CI workflow (types, tests, build, then the image).
- **Image publishing**: on a `v*` tag the CI builds `linux/amd64` and `linux/arm64` and pushes
  `ghcr.io/sourish4c/container-manager:{version, major.minor, latest}`. Pull requests build amd64 and
  never push. A Docker Hub mirror runs only when its two repository variables/secrets exist.
- `deploy.sh` moved to `scripts/deploy-remote.sh` (a maintainer helper; normal installs use
  `docker compose up -d --build`), `site/` is excluded from the deploy and from the image, and a test
  guards the page against absolute URLs and against the private host names.

## 0.23.1

- Fixes found by the first live workload update. Pinning the new digest on a template that already carried one wrote `repo:tag@sha256:old@sha256:new`, which the kubelet rejects as `InvalidImageName`; the existing digest is replaced now.
- The rollout was called finished while the previous pod was still serving: the readiness count was satisfied by the old pod and nothing checked that the extra pod had gone. A rollout now counts as finished only when the total replica count is back to the desired one and nothing is unavailable, and the job re-checks the image afterwards - a workload still behind at that point fails the job with that sentence instead of reporting success.

## 0.23.0

- Kubernetes: a workload with a newer image now has an **Update** button that applies it. It restarts the pods when the node re-pulls the tag anyway (`:latest`, or pull policy `Always`) and otherwise pins the new digest in the pod template (`repo:tag@sha256:…`), which is the only way a cached tag is actually fetched. The job waits for the rollout, re-polls the cluster, re-runs the image check and only then clears the badge; a timeout or a rollout that keeps the old digest is reported, not hidden.
- A reference of the form `repo:tag@sha256:…` now follows its tag in the update check instead of counting as pinned, so a workload updated this way keeps reporting later updates. `repo@sha256:…` (no tag) is still pinned.

## 0.22.2

- Workloads: the **Updates** filter no longer lists pods without a controller underneath the matching workloads; it shows only the workloads whose images are behind.

## 0.22.1

- Workloads: the **Updates** filter opens the namespace cards, so the workloads with a newer image are visible instead of hidden behind a collapsed header.
- Cluster image checks say "image not found on any node" instead of "image not found on host" when no node holds the image (a workload scaled to 0, for example).

## 0.22.0

- Kubernetes: image update checks for workloads. The images in each Deployment, StatefulSet and DaemonSet pod template are compared with the registry, using the digest the nodes have stored for the tag, so no new access to the nodes is needed. A workload is marked **update available** when any of its images is behind; the Workloads page gains an **Updates** filter and the Overview's *Image updates* card now lists workloads as well as containers, linking to the workload. Nothing is rolled out automatically.

## 0.21.9

- Copy buttons work on the addresses this app is usually opened on. `navigator.clipboard` only exists in a secure context, so over plain http (a LAN address, which is how the app is reached) every copy failed with "Copy failed, select the value manually". A hidden-textarea fallback handles it, and the older copy buttons (public key, compose file, API token, Help snippets, port chips) use the same helper.

## 0.21.8

- Stacks: a card's header now carries the host's address next to the name, like the member table below it.
- Every address in the UI has a copy button: the container tables, stack card headers, the Hosts and Clusters lists, the host page and the container panel. It copies the value, confirms in a toast, is reachable by keyboard and never opens the row or card it sits in.

## 0.21.7

- Stacks: the card header keeps its single "host · n/m services running" line. The header only aligns to the table columns on windows wide enough for that line (1470 px with the sidebar open, 1340 px collapsed, raised from 1438/1308 by the wider Host column); below it, it stays a plain flex row.

## 0.21.6

- Containers and Stacks: the Host column is wide enough for the address to stay on one line (a 15-character address fits, and a longer one wraps at its separators instead of mid-number). The stack card header's column alignment breakpoints move with it.

## 0.21.5

- Containers and Stacks: the Host column shows the host's address in smaller type under its name, so the address for a quick SSH is on screen instead of one page away. The host page's grouped table is unchanged.

## 0.21.4

- Overview: an update row now opens the page that can actually apply it. A container that belongs to a compose project opens the Stacks page with that stack focused (and the host filtered); a container without a compose project opens the Containers page filtered to its updates. The link under the list and the *N updates available* link on the *Containers running* card follow the same rule.

## 0.21.3

- Cosmetic: in a build-and-run job the step "Starting the container from the new image" now sits where it happens, before "Creating the host folders", instead of being appended at the end of the list.

## 0.21.2

- Fixed **build and run**: the run part of a Dockerfile build was validated before the freshly built tag was filled in, so the request was rejected with "An image is required" and the dialog stayed open. The tag is now used as the image and the pull policy is `never`, since the image was just built locally.
- Tests: 390 in 25 files (was 389).

## 0.21.1

- **Build an image from a Dockerfile** in the New container dialog: pick a build directory anywhere on the host, then either clone a Git repository into it (branch/tag, optional subfolder, `git pull --ff-only` when it already is a checkout) or use an **existing folder** that holds the code. The Dockerfile is the folder's own or one you paste/upload, written as `Dockerfile.container-manager` so the repository's file is never overwritten. Build args are supported, and "run the new image when the build finishes" starts it through the same path as *From an image*.
- The **Check** button now also reports what only the host knows: `git` present, the directory state, a Dockerfile in the folder, and **whether the SSH user can create each folder** - `/srv` is root-owned on many systems, which used to surface only when the job failed at the mkdir step.
- Building executes arbitrary `RUN` steps on the host, so it is session-only, audited (`image <tag> built by <actor> from <dir>`), and build-arg values are masked in the job log.
- New session-only endpoints `POST /api/hosts/:id/images` and `/images/check`.
- Tests: 389 in 25 files (was 382).

## 0.21.0

- **New container** on the Containers page: create a single container from an image with a name, ports, restart policy, an existing network or host networking, a command override and **image pull policy** (only if missing / always / never).
- **Host folders (mounts)** per container - host folder, container path, `ro` - with "create the folders if they do not exist (mode 700)", so data, config and logs live where you choose. `/`, `/proc`, `/sys`, `/dev`, the Docker socket and the app's own data directory are refused.
- The container is created as a **one-service compose project named after it**, so it appears in Stacks and stays editable, updatable and recreatable; a bare `docker run` container could not be managed afterwards. The dialog still shows the equivalent `docker run` as a preview.
- Environment values are masked in the job log and never written to the audit log; the audit entry records the container name, the image and the mounts. The ports panel is the same one the stack dialog uses, with conflict warnings and a one-click replacement.
- New session-only endpoints `POST /api/hosts/:id/containers` and `/containers/check`. Building an image from a Dockerfile follows in 0.21.1.
- Tests: 382 in 25 files (was 373).

## 0.20.0

- **Deploy a new compose stack.** **New stack** on the Stacks page writes a `docker-compose.yml` (and optional `.env`) under `~/container-manager-stacks/<name>/` on a Docker host and starts it with `docker compose -p <name> up -d` as a job with the real output. The file is validated with `docker compose config -q` before anything starts; a file that does not validate leaves no directory behind, and a stack that validates but does not start keeps its files so you can fix and retry.
- **Bring your own file**: upload a `.yml` from the browser, paste a URL (GitHub `blob` links are rewritten to the raw file; `http` and `https` both work, `file:`/`ftp:` and link-local addresses are refused), or type it. The server fetches the URL; the URL and the content are never logged.
- **Ports panel** in the dialog: every published port is checked against the host's containers (free, reserved by a stopped container, or held by a running one, the same meanings as the Ports page), six free ports are suggested, and a conflicting port has a **Use <port>** button that rewrites only that number in the file. Conflicts are warnings, not blocks.
- Session-only endpoints `POST /api/hosts/:id/stacks`, `/stacks/validate`, `/stacks/ports` and `POST /api/compose/fetch`; the deploy is written to the event log with the actor and the new file is recorded in the stack's compose history as "Created".
- Tests: 373 in 24 files (was 355).

## 0.19.4

- The Audit page's event count sits in the footer next to **Load more**, where the other paged lists show their counts, instead of after the category chips. At 1071 px the chips filled the row and pushed the count onto a line of its own.

## 0.19.3

- The **Audit** page uses the same layout as the rest of the app. Title and description on the left with **Export CSV** on the right, a filter row of host, tag, search, actor and time that wraps in pairs on a narrow window, categories as chips with an **All** chip and an event count, and the table in the shared card. Before, the filters sat inside the page head and in a card with no padding, the two selects used a class that does not exist (so they rendered as native controls), and the category toggles were buttons instead of the app's chips.
- The demo mockup's Audit page follows the same layout and `docs/audit-light.png` is retaken from it.

## 0.19.2

- Both terminals now write one `opened` line and exactly one close, with how the session ended (`exit N` or `window closed`). Closing the container terminal panel or the host Cli dialog before the shell finished starting used to leave a lone `opened` (container) or a lone `closed` (host); it now writes a single `not opened (window closed)` line instead. Behaviour change for the container terminal, whose audit trail was incomplete in the same way and now matches the host shell. Shell code, sockets and UI are unchanged.
- Tests: 355 in 23 files (was 352).

## 0.19.1

- The host shell's audit trail is complete now: closing the dialog before the shell exits used to leave only the "opened" entry, because the socket closed first and the shell's own exit callback bailed out. A session writes "opened" once the channel really exists and "closed" exactly once, with `exit N` or `window closed`.

## 0.19.0

- **Host shell (CLI).** A **Cli** button on every host and cluster page, between Mute and Clean up, opens the SSH user's login shell on the machine itself, so `docker`, `crictl`, `kubectl` and `systemctl` can be run straight from the UI. It asks for confirmation first, works on Docker hosts and on Kubernetes nodes reached over SSH, and appears disabled with a tooltip on a cluster added through a kubeconfig, which has no SSH connection.
- The shell is session-cookie only and never reachable with an API token, opening and closing are written to the event log, and keystrokes and output are never stored. New websocket `GET /api/hosts/:id/terminal` with the same resize protocol as the container terminal, which is unchanged.
- Tests: 352 in 23 files (was 351).

## 0.18.2

UI only, no API change.

- A stack's notes moved from the bottom of its expanded service table to a **Notes** button in the stack header, between Compose and Update. It opens in a wide dialog and carries a count when the stack has notes.
- Each workload row on a cluster got the same **Notes** button next to Restart and Scale, for the Deployment, StatefulSet or DaemonSet's notes.
- The stack header's action row wraps instead of pushing the row sideways on a narrow window.

## 0.18.1

Notes moved to where they outlive a container.

- **Notes hang off a stack or a workload now.** A container in a Compose stack shows its stack's notes and a pod shows the notes of the Deployment, StatefulSet or DaemonSet behind it, so `docker compose up -d`, an image update, a restart or a rollout keeps them. A standalone container keeps its own notes and a pod with no controller falls back to the cluster's.
- `POST /api/notes` accepts `scope` `global`, `host`, `stack`, `workload` or `container` and rejects `pod` with a message saying where notes live now. This is a deliberate break for scripts that created container- or pod-scoped notes; the UI is unaffected.
- Notes written before this release are moved once on the first start: a container note becomes a stack note when the container has a stack, a pod note becomes a workload note when the pod has a controller, and the rest move to the host or stay on the standalone container. The content records where the note came from.
- A note whose target has gone is kept and returned with `orphaned: true` by `GET /api/notes` and `GET /api/notes/:id`, marked **target gone** on the Notes page with its own filter. Nothing is deleted automatically; removing a host removes the notes that belonged to it.
- Stack cards and each workload gained a Notes section (the workload one in a dialog), so a note can be written where it belongs.
- Tests: 351 in 23 files (was 348).

## 0.18.0

A cleanup release from an independent review. No feature is removed and no response shape changes, but three long-standing rough edges are gone.

- **Audit trail completed**: adding or removing a host or cluster, downloading a database backup or a daily copy, requesting a restore (recorded in the pre-restore safety copy, since the restored database replaces the log), changing alert settings and setting or removing registry credentials now write an event with actor and category. Removing a host keeps its audit rows instead of deleting them with its Docker events.
- **API tokens**: the daily digest (`POST /api/updates/digest`) and deleting a volume archive join the session-only list, where the archive download already was.
- **Compose redeploy as a job**: `PUT /api/stacks/:host/:name/compose` accepts `async: true` for `mode: "redeploy"` and answers `202 {jobId}` with the same progress window as container updates. The synchronous call is unchanged.
- **One error path, one message**: route handlers throw through `bad()` instead of writing error bodies directly, and the rate-limit sentence is defined once next to the login window. Dead exports and eight `eslint-disable` comments for a linter this repository does not have are gone.
- **One source for lists that cross the wire**: alert rules, audit categories, history ranges and the default webhook payload template no longer have hand-kept copies on both sides; a consistency test fails when they drift, and the webhook dialog starts from the server's template.
- **Web tidy-up**: every API response shape is in `web/src/types.ts`, the two raw `fetch` calls (health probe, backup upload) go through `api.ts`, modals focus their first control and trap Tab, and the last hard-coded colours are variables.
- **Compose history** returns all 100 kept versions instead of 50.
- **Docs and demo**: README and PLAN corrected against the code, the Help page's REST table filled in, and `demo/index.html` rebuilt for the current UI (Clusters, Workloads, Networks, Ports, Audit) with synthetic data; the screenshots are retaken from it in both themes.
- Tests: 348 in 23 files (was 339).

## 0.17.5

- The audit trail now records the actions that were missing from it: adding or removing a host or cluster, downloading a database backup or a daily copy, requesting a restore (recorded in the safety copy, since the restored database replaces the log), changing alert settings, and setting or removing registry credentials. The messages read `... by <actor> (<via>)` like the rest, and no secret or webhook URL is ever written.
- Removing a host no longer destroys its audit history. Docker events and alerts for that host still go with it, but rows with an actor are kept for the normal 180 days; the host column is empty for them because the host row is gone, and the target still carries the name.
- Compose version history returns all 100 versions that are kept per file. It was capped at 50 rows, so versions 51 to 100 existed in the database but could not be reached from the editor.
- Two more endpoints are session-only, so an API token cannot reach them: sending the daily update digest (`POST /api/updates/digest`, like the Slack test) and deleting a volume archive (downloading one was already refused).
- Tests: 343 (was 339).

## 0.17.4

- Volume backup of a bind mount that is a single file (a mounted `nginx.conf`, for example) now works. It used to fail with `tar: can't change directory to '/source': Not a directory`, because the file was mounted at `/source` and archived as a directory. The file is now mounted at `/source/<name>` and archived by that name, so the archive contains the file itself. Directory bind mounts and named volumes produce the same archive as before.
- The container detail panel closes when you navigate to another page, instead of staying open over the page you moved to.
- The Audit page has a **Last 180 days** time range, matching how long audit rows are kept, so the oldest entries no longer need *All time* to be seen.
- Tests: 339 (was 337), covering the archive command shape for a file bind mount and a named volume.

## 0.17.3

- Dark theme: the page background is a shade lighter (`#1a1a1f` to `#202027`), so the empty space below the cards no longer reads as black. The hover shade moves with it (`#1d1d21` to `#26262d`), so secondary buttons and clickable rows still lighten under the cursor instead of going darker than the new background. Nothing else changes: cards, borders, text, accents, the sidebar and the light theme keep their values, and the static mockup in `demo/` carries the same two tokens.

## 0.17.2

- Notification delivery no longer runs inside the monitor's reconciliation pass. Alerts are queued (4 at a time, up to 100 waiting, oldest dropped and logged when full), so a webhook or Slack endpoint that hangs for its full 10 second timeout cannot delay the next poll, and a burst of incidents cannot open hundreds of connections at once.
- A webhook that fails 5 times in a row is paused for 15 minutes instead of being retried on every alert: the card shows `paused` with the reason, one event is written instead of thirty, and a successful manual test clears the pause immediately. The consecutive-failure count is shown next to `failed`.
- The daily image-update digest is no longer lost when a channel is down at the configured hour: the day is marked as done only after the digest went out (or there was nothing to report), and a failed send is retried every 5 minutes for the rest of the hour.
- Wordings: a muted incident now logs "(muted, no alert)" instead of "(muted, no Slack alert)", and the Alert types card says that those switches are the master list for Slack and every webhook.

## 0.17.1

- Fix recovery messages never reaching a webhook: a recovery is sent without an alert type of its own (an incident can change type while it is open), and the webhook filter rejected anything without one, so the *Recovery messages* switch on a webhook had no effect while Slack received recoveries normally. Recoveries now follow that switch, exactly like Slack.
- Tests: the filter cases now use the real recovery shape (`rule: null`, phase `resolved`), plus three delivery tests (recovery delivered when enabled, silent when not, open-then-recover on the same webhook).

## 0.17.0

- Up to two extra notification webhooks besides Slack, under **Settings > Webhooks**. Each one has its own name, URL, optional headers, *Enabled* switch and alert-type filter that mirrors the Slack rules, so a monitoring platform can get only the alerts it cares about (and optionally the daily update digest).
- Formats: custom JSON with placeholders, Slack-compatible attachments (also Mattermost and Rocket.Chat), Discord, ntfy and Gotify. A custom template is validated when it is saved and rendered per event, with values escaped so quotes and newlines in log lines cannot produce invalid JSON.
- URLs and headers are encrypted with the app key and never returned (masked URL, header names only). `http://` works for LAN receivers; link-local `169.254.x.x`, credentials in the URL and redirects are refused.
- Delivery runs in parallel with Slack, one `POST` with a 10 second timeout and no retries; failures are recorded per webhook and in Events, and an incident counts as notified when any channel delivered, which also stops the retry loop when Slack is switched off but webhooks are on.
- New `GET/POST /api/webhooks`, `PUT`/`DELETE /api/webhooks/:id` and `POST /api/webhooks/:id/test`, all session-only.

## 0.16.0

- Change the admin password from **Settings > Password**: current password, new password twice, minimum 12 characters. Until now the password was generated at first start into `secrets/admin_password` and the only way to change it was editing that file and restarting, because Compose mounts it read-only and the hash was cached in memory.
- The password is now a salted scrypt hash in the settings table, with the generated file kept as the bootstrap for a fresh database. Wrong current password counts against the existing per-IP login limit and is written to the audit log; the card shows whether the password is still the generated one or when it last changed.
- Sessions are database rows now (cookie `<id>.<secret>`, only the SHA-256 of the secret stored), so **Log out** revokes the cookie instead of just clearing it in the browser. A password change signs out every other session and keeps the current one; **Sign out other sessions** does the same without changing the password.
- Fix the dead space on the Settings page: the API tokens, About and the new Password card were siblings of the tall Backup card, so the grid row stretched and left a hole between them. They are one stacked column now.
- `POST /api/auth/password` and `DELETE /api/auth/sessions`, both session-only; `GET /api/settings` also reports the password source.
- Fix creating an API token from the UI: the request body was stringified twice, so the server saw a string instead of an object and refused it with "Invalid request body". The same mistake would have broken the new password form.

## 0.15.2

- Fix the update badge that would not clear: when a tag is listed with more than one repo digest (Docker keeps the previous manifest digest when a re-pull resolves to the same platform image), the check compared only the last line of `docker image ls`, so a freshly pulled image still looked out of date and the stack kept saying "1 update" after a successful update. All digests of a tag are kept now, and the tag counts as up to date when the registry serves any of them.
- `parseLocalImages` is a pure function with tests for the multi-digest, untagged and junk cases.

## 0.15.1

- Fix the stack update checklist: the recreate step was reported under a label with the service names appended, so the window showed "Recreating services" twice, one of them marked as skipped (`–`). The plan and the action now share one constant, with a test to keep them in step, and the service names go to the log line.

## 0.15.0

- "Update & Recreate" for stacks that show `recreate needed`: the button replaces `Update` (or `Updates (n)`) and force-recreates only the services whose container still runs an older image than their tag points at, so a stack is never left on a stale image. Services that are up to date are not restarted.
- Stack updates now pull with `--ignore-buildable`, so a stack with a locally built service no longer fails at the pull step ("denied: requested access to the resource is denied"); older Compose versions fall back to `--ignore-pull-failures` and then a plain pull. When recreating, a failed pull is logged instead of aborting, because the image is already on the host.
- New optional `"recreate": true` on `POST /api/stacks/:host/:name/action`.

## 0.14.0

- Networks page: every Docker network on every Docker host, one card per host, with driver, scope, subnet, gateway, flags, the owning Compose stack and the containers attached to it (click one to open its panel).
- `unused` flags a network nothing is attached to; Docker's own `bridge`, `host` and `none` stay visible, marked `default`, and are never counted as unused.
- Filters: host, tag and free text; 20, 50 or 100 rows per page per host card. Networks are rescanned every 5 minutes.
- New `GET /api/networks`. Read-only: the app never creates or removes a network.

## 0.13.0

- Volumes column in the container tables (host page, Containers page and stack cards): up to two mounts per container as short labels (a volume's name, or the folder a bind mount comes from), `+N` for the rest, the full `source:dest` list on hover. Long host paths no longer stretch the table. The mount list was already collected, so this is a UI change only.
- Stack tags in those tables, and the `Stack: name` group headers on a host page, are links: they open the Stacks page filtered to that stack with its card expanded, plus a chip that clears the filter.

## 0.12.0

- List pagination: Containers, Stacks, and Ports pages now offer client-side pagination with selectable page sizes of 20, 50, and 100 rows per page (default 20).
- State and bookmarking: selected page size is stored across visits in `localStorage` (`cm-page-size`), and the active page and size are reflected in the URL for bookmarking.
- Context-aware pagination: Stacks pages whole stack cards preserving open/closed state; Ports pages port entries per host card and never splits entries with the same protocol and port across page boundaries.
- Resilient page clamping: filter and search changes reset the active page to 1, while live data updates preserve the current page and clamp safely if the list shrinks.

## 0.11.0

- **Security fix (affects 0.10.0 and earlier):** the login check looked at the raw request URL, so a percent-encoded path such as `/%61pi/state` skipped it and the API answered without a login. The check now uses the decoded path and the matched route, and the same applies to the token session-only list. Anyone running an older build should upgrade; the API was reachable by anyone who could reach the port.
- API tokens: scoped bearer tokens (`cmt_...`) with read or write permissions, optional expiry, SHA-256 storage at rest, constant-time verification, and rate limiting on failed attempts. Sensitive administration routes (managing tokens, database backup/restore, terminals, host/compose editing) remain session-only.
- Audit view: dedicated audit log with filtering by actor, category chips (terminal, backup, update, edit, cleanup, power, mute, token, auth), time range, host filter, free-text search, and CSV export (up to 50,000 events) protected against formula injection.
- Retention: audit log events (`actor IS NOT NULL`) are retained for 180 days; standard operational events are retained for 30 days.
- Pre-token events that name no actor (such as "host settings changed") are attributed to the admin so they show in the audit view; login and token events no longer carry a pseudo host id; blocked login attempts are no longer written to the event log.
- Ports in use: per-host port map showing host bindings of running containers and reservations of stopped containers, conflict detection (`will-fail-to-start`, `latent`, `duplicate-active`), and a port suggester for finding free host ports.

## 0.10.0

- Container web terminal (WebSocket shell into a running container). Opening and closing a terminal is written to the event log; it needs a running container and only accepts `/bin/sh` or `/bin/bash`.
- Volume backup from the container panel: only the container's own volumes and bind mounts can be archived. Archives are written to `~/container-manager-backups` on the host (the SSH user's home, so no root is needed), the last 5 per container are kept, and they can be downloaded or deleted from the Volumes tab. Progress shows in the job window.
- Compose editor: a real line diff (removed lines now show), and a version history that also keeps the text a first edit replaced (last 100 versions per file).
- Notes on containers and pods and a global Notes page, with input checks (scope, size, tags) and tag search.
- In-app API and Help page.
- Container listing uses `docker ps -aq | xargs -r docker inspect`, so very large hosts cannot hit the argument-length limit.
- At most 5 hosts are polled at the same time, oldest due first.

## 0.9.0

- Clean up for Kubernetes clusters: failed pods, finished jobs, old ReplicaSets and unused images on the node (k3s over SSH). Images used by any workload, including ones scaled to zero, are never offered. Objects are deleted only if they still have the identity the scan saw.

## 0.8.0

- Clean up for Docker hosts: a trash button on each host lists dangling images, build cache, stopped containers, unused images and unused volumes with sizes, and removes the ones you pick. Volumes are never pre-ticked and need a typed confirmation. Everything is re-checked on the host before removal and nothing is forced.
- The progress window shows steps that did not run as skipped.

## 0.7.0

- Update image and stack Update now show live progress: steps, the output of the pull and recreate, elapsed time, and the result. The window can be hidden while the update continues.
- Fix: after a successful update the "update available" badge stayed until the next scheduled check. It is now re-checked right after the update.

## 0.6.1

- The search box is now visible on narrow and mobile screens (it was hidden below 900px), and its results fill the width.

## 0.6.0

- The top-bar search now finds Kubernetes workloads and pods as well as Docker containers, in a results dropdown (arrow keys and Enter work). The Workloads page filters by the search and shows a clearable chip.

## 0.5.1

- Restore no longer leaves temporary SQLite files in the data folder.

## 0.5.0

- Disk almost full alert: fires when the fullest of `/` and the Docker data directory reaches the threshold (default 85%, configurable 50-99 in Settings). Critical from 95%. Clears once usage is 3 points below the threshold.
- Backup and restore of the database in Settings: download a consistent backup, automatic daily copies (last 7 kept), and restore from an uploaded file with validation, a safety copy and an automatic restart.
- Update check: the footer and a new Settings > About card re-check the release feed every 30 minutes (and on tab focus), with a Check now button and links to the release and this changelog.

## 0.4.0

- Footer with the version, commit and build date, and an update-available dot.
- Overview shows Docker hosts and Kubernetes clusters as separate cards.
- Narrower sidebar and a Kubernetes icon for Clusters.
- Kubernetes: monitoring, workloads and clusters pages, restart, scale and delete pod, alerts for workloads, pods and nodes.
- Docker host onboarding (install Docker and Compose, or write `~/add-host.sh`), host tags and filters, compose file editor, registry credentials, mutes and maintenance windows, daily update digest, 7-day CPU and memory history.
