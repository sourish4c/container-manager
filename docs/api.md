# HTTP API reference

Every endpoint, what it takes and what it returns. The UI is a client of this API, so anything the interface does a script can do too.

[Back to the README](../README.md)

## HTTP API

The UI is a client of a JSON API under `/api`. Authenticate with `POST /api/login` (`{"password": "..."}`), then send the session cookie and an `x-cm-csrf: 1` header on non-GET requests.

Scoped API tokens use `Authorization: Bearer cmt_...`: a `read` token can only use GET and HEAD; a `write` token can use normal mutating routes such as container, stack and Kubernetes workload actions/updates, notes, mutes, incident resolves, update checks and **volume-backup creation** (`POST /api/containers/:id/volumes/backup`). Both scopes are refused on the session-only routes marked below — in particular every backup-centre route under `/api/backups/...`, every automation route under `/api/automations/...`, database backup download/restore, volume-archive download/delete, terminals, and the host/cluster/deploy/catalog/compose/registry/settings/tag/webhook/token/auth writes. See [API tokens](access.md#api-tokens) for the full list.

| Endpoint | Purpose |
|---|---|
| `GET /api/health`, `GET /api/session`, `POST /api/login`, `POST /api/logout` | Health (open, no login), session state, and the cookie-session login and logout |
| `GET /api/state` | Hosts, containers (with update status, tags and additive `self` boolean), stacks (with tags and additive `self` boolean), open incident count. Self-targeted mutations return `409` with `{error, code: "self_update_blocked"}` |
| `POST /api/hosts/test`, `POST /api/hosts`, `PUT /api/hosts/:id`, `DELETE /api/hosts/:id` | Test, add, edit and remove hosts (session-only) |
| `POST /api/hosts/onboard`, `GET /api/hosts/onboard/:jobId` | Install Docker on a new host (job with live log; job log is session-only) or write `~/add-host.sh` |
| `POST /api/onboard/:hostId`, `POST /api/hosts/:id/refresh`, `GET /api/ssh/publickey` | Callback the generated setup script uses (requires the `x-onboard-token` header), poll a host now (session-only), and the shared SSH public key shown by the Add-host dialog |
| `GET /api/overview`, `GET /api/history/fleet?range=` | Dashboard extras: crash counts and uptime, fleet CPU and memory trend |
| `GET /api/kube`, `GET /api/kube/:hostId`, `POST /api/kube/:hostId/workloads/:ns/:kind/:name/action`, `DELETE /api/kube/:hostId/pods/:ns/:pod`, `GET /api/kube/:hostId/pods/:ns/:pod/logs` | Cluster snapshot, restart, scale or update a workload (update as a job), delete a pod (session-only), pod logs |
| `GET/PUT /api/stacks/:hostId/:name/compose` | Read and edit (`validate`, `save`, `redeploy`) a stack's compose files (session-only); add `"async": true` to a redeploy to get `202 {jobId}` and follow it in the progress window. Validate/save stay allowed on the self stack; `redeploy` returns `409` / `self_update_blocked` |
| `POST /api/hosts/:id/reset-key`, `GET /api/hosts/:id/history` | Reset the pinned SSH key (session-only), host load and memory history |
| `GET/POST /api/mutes`, `DELETE /api/mutes/:id` | Mutes and maintenance windows |
| `GET/PUT /api/registries`, `DELETE /api/registries/:registry`, `POST /api/registries/:registry/test` | Registry credentials for update checks; the last re-verifies the saved login against its registry (all writes session-only). `PUT` takes an optional `scope` (for example `acme`) so one registry holds several logins; `DELETE` and `POST .../test` take `?scope=` |
| `POST /api/updates/check`, `POST /api/updates/digest` | Run an update check (`{hostId}` optional, one host only); send the daily digest now (session-only) |
| `POST /api/containers/:id/action` | `start`, `stop`, `restart`, `update` (add `"async": true` to `update` to get `202 {jobId}` and follow it). Refused with `409` / `self_update_blocked` for this Container Manager's own container |
| `POST /api/stacks/:hostId/:name/action` | `start`, `stop`, `restart`, `update` (also accepts `"async": true`; add `"recreate": true` to force-recreate the services whose image changed). Refused with `409` / `self_update_blocked` when the stack contains this instance |
| `GET /api/kube/:hostId/gc`, `POST /api/kube/:hostId/gc` | The same for a cluster: scan (failed pods, finished jobs, old ReplicaSets, node images) and remove picked `{kind, id}` items as a job (`POST` is session-only) |
| `GET /api/hosts/:id/gc`, `POST /api/hosts/:id/gc` | Scan a Docker host for junk (`?refresh=1` skips the 5-minute cache; self container excluded) and remove picked `{kind, id}` items as a job (`POST` is session-only; explicit self ID returns `409` / `self_update_blocked`) |
| `GET /api/jobs/:id` | Progress of an async update: steps, output lines, result or error (kept for one hour) |
| `GET /api/containers/:id/volumes`, `/volumes/backups`, `POST /api/containers/:id/volumes/backup`, `GET`/`DELETE /api/containers/:id/volumes/backups/:file` | List mounts, list archives on the host, back up one of the container's mounts as a job (`{volume, pause}`; allowed for `write` tokens), download or delete an archive (`GET`/`DELETE` are session-only). `pause: true` on this Container Manager's own container returns `409` / `self_update_blocked`; live backup stays allowed |
| `GET /api/backups/overview` | Backup inventory: stacks, standalone containers and named volumes with last backup, plan, target, size and protection state (all `/api/backups/...` routes are session-only) |
| `GET /api/backups/inspect` | Inspect a backup source (`?hostId=&kind=&name=`): containers, volumes, bind mounts, stack folder, detected database engines and compatible targets |
| `POST /api/backups/run` | Start a stack, container or volume snapshot as a job (`{kind, hostId, name, targetId, options}`; session-only). Sources touching this instance never pause it; they run live with a warning |
| `GET /api/backups/snapshots` | List snapshots (with tags), newest first (`?hostId=&kind=&name=&targetId=&planId=&q=&limit=`) |
| `POST /api/backups/snapshots/:id/verify` | Download the archive (decrypting it when needed), compare its SHA-256 and record the verification (session-only) |
| `POST /api/backups/snapshots/:id/restore` | Restore a stack or volume snapshot to a Docker host (`{hostId, dir, replace}`; session-only). Target host self stack/volume/folder overlaps return `409` / `self_update_blocked` before a job starts |
| `POST /api/backups/import` | Start a chunked upload of a snapshot archive (`{filename, targetId}` → `{importId, chunkSize}`; session-only) |
| `PUT /api/backups/import/:id` | Append one chunk (`?offset=`, `application/octet-stream`; session-only) |
| `POST /api/backups/import/:id/finish` | Validate the uploaded manifest and create the snapshot record (session-only) |
| `GET /api/backups/keys` | List backup encryption keys (name, fingerprint and usage counts; key material is never returned) |
| `POST /api/backups/keys` | Create an app-managed AES-256-GCM backup key (session-only) |
| `DELETE /api/backups/keys/:id` | Delete a backup key when no plan or snapshot uses it (session-only) |
| `GET /api/backups/snapshots/:id/download` | Download a snapshot archive through the app (session-only) |
| `DELETE /api/backups/snapshots/:id` | Delete a snapshot from its target and its record (session-only) |
| `GET /api/backups/plans` | List backup plans (with tags) and their schedules, retention and last run |
| `POST /api/backups/plans` | Create a backup plan (session-only; optional `tags`) |
| `PUT /api/backups/plans/:id` | Edit a backup plan (session-only; optional `tags`) |
| `DELETE /api/backups/plans/:id` | Delete a backup plan (session-only) |
| `POST /api/backups/plans/:id/run` | Run a backup plan now (session-only) |
| `GET /api/backups/runs` | Backup run history, newest first |
| `GET /api/backups/runs/:id` | One backup run with log, warnings and error |
| `GET /api/backups/targets` | List backup targets (with tags; secrets are never returned) |
| `POST /api/backups/targets` | Add a backup target (session-only; optional `tags`) |
| `PUT /api/backups/targets/:id` | Edit a backup target (session-only; a blank password keeps the saved one; optional `tags`) |
| `DELETE /api/backups/targets/:id` | Delete a backup target (session-only; refused while plans or snapshots use it) |
| `POST /api/backups/targets/:id/test` | Test a target connection and update its last-test state (session-only) |
| `GET /api/automations` | List schedule automation rules with host, targets, action, schedule, next run and last result (session-only) |
| `POST /api/automations` | Create a schedule automation rule (`{name, enabled, hostId, targets, action, updateRecreate, schedule}`; session-only). Targets that are this instance or a stack containing it return `400` validation error |
| `POST /api/automations/preview` | Validate a schedule and return its next run and server timezone without saving (session-only) |
| `PUT /api/automations/:id` | Edit a schedule automation rule; omitted fields keep their saved values (session-only) |
| `DELETE /api/automations/:id` | Delete a schedule automation rule; run history is kept (session-only) |
| `POST /api/automations/:id/run` | Run an automation rule now as a job (`202 {ok, jobId, runId}`; session-only). Existing rule targeting self returns `409` / `self_update_blocked` before a run is created |
| `GET /api/automations/runs` | Automation run history, newest first (`?automationId=&status=&limit=&before=`; returns `{runs, hasMore, nextBefore}`) |
| `GET /api/containers/:id/terminal` | WebSocket shell (`?cols=&rows=&shell=`; session-only) |
| `GET /api/hosts/:id/terminal` | WebSocket shell on the host itself (`?cols=&rows=`; SSH hosts only, session-only) |
| `POST /api/hosts/:hostId/stacks`, `/stacks/validate`, `/stacks/ports` | Create a new compose stack as a job, dry-run its file over SSH, or check its ports without SSH (the dialog calls this while you type; session-only). Stack/container/catalog names colliding with this instance's project/container name return `409` / `self_update_blocked` |
| `POST /api/compose/fetch` | Fetch a compose file from an `http(s)` URL or a GitHub blob link (session-only) |
| `GET /api/catalog`, `POST /api/catalog/preview`, `POST /api/hosts/:hostId/catalog/install` | The built-in and custom templates, a render of one with the dialog's values (no host touched), and the install as a job (`{templateId, name, values, acceptRisky}`; install is session-only) |
| `GET /api/catalog/:id`, `POST /api/catalog/extract` | One template with its full recipe, and the variable suggestions for a recipe being written in the Add app dialog |
| `POST /api/catalog/templates`, `PUT /api/catalog/templates/:id`, `DELETE /api/catalog/templates/:id` | Add, edit and delete a custom template; `DELETE` on a built-in hides it instead (session-only; built-in templates cannot be edited) |
| `POST /api/catalog/templates/:id/restore` | Bring a removed built-in template back to the catalog (session-only) |
| `POST /api/hosts/:hostId/containers`, `/containers/check` | Create a single container as a job (one-service compose project), or check its name, image, ports and folder writability first (session-only) |
| `POST /api/hosts/:hostId/images`, `/images/check` | Build an image from a Dockerfile (clone or pull the code, then `docker build`, optionally run it), or check git, the directory and folder writability first (session-only) |
| `GET/POST /api/notes`, `GET/PUT/DELETE /api/notes/:id` | Notes (`?scope=&targetId=&q=`) |
| `PUT /api/tags` | Set tags for a stack, container, workload, backup plan, backup target or backup snapshot (`{"kind": "stack"|"container"|"workload"|"backup_plan"|"backup_target"|"backup_snapshot", "id": "...", "tags": [...]}`; session-only) |
| `GET /api/stacks/:hostId/:name/compose/history`, `/history/:versionId` | Saved compose versions |
| `GET /api/containers/:id/logs`, `/logs/stream`, `/history?range=&step=`, `/inspect` | Logs, live logs (SSE), 7-day CPU and memory, redacted config |
| `GET /api/incidents`, `POST /api/incidents/:id/resolve` | Incidents |
| `GET /api/events` | Event log (`limit`, `hostId`, `tag`, `audit=1`, `category` (comma list), `actor`, `from` and `to` (epoch ms), `q`, `before` (event id, for paging)) |
| `GET /api/events/export.csv` | CSV export with the same filters (up to 50,000 rows) |
| `GET /api/audit/actors` | List distinct actors in the audit log |
| `GET /api/networks` | Docker networks per host with flags, subnets and attached containers (`hostId`, `tag`) |
| `GET /api/ports` | Port bindings and conflicts per Docker host (`hostId`, `tag`) |
| `GET /api/ports/free` | Suggest free host ports (`hostId` required, `from`, `proto`, `count`) |
| `GET /api/tokens`, `POST /api/tokens`, `DELETE /api/tokens/:id` | API tokens management (session-only) |
| `GET/POST /api/webhooks`, `PUT`/`DELETE /api/webhooks/:id`, `POST /api/webhooks/:id/test` | Extra notification endpoints: list, create (max 2), edit, remove, send a test payload (session-only) |
| `GET/PUT /api/settings`, `POST /api/settings/slack-test` | Alert settings and Slack webhook (`PUT` and the Slack test are session-only; the GET also reports whether the password is generated or set, and when it changed) |
| `POST /api/auth/password`, `DELETE /api/auth/sessions` | Change the admin password (`{"current": "...", "next": "..."}`, signs out the other sessions) and sign out other sessions (session-only) |
| `GET /api/backup`, `GET /api/backups`, `GET /api/backups/:name`, `POST /api/restore` | Download a backup, list and download the daily copies, restore an uploaded database (raw bytes, `application/octet-stream`; all session-only) |
| `GET /api/version`, `POST /api/version/check` | Build info and update status |
| `GET /api/about` | The About card: build, the project links derived from `CM_UPDATE_URL` and `CM_PROJECT_URL`, and facts about this instance (Node version, uptime, data directory, database size, backup count, poll interval, timezone) |
| `GET /api/stream` | Server-Sent Events that tell the UI to refresh |

An OpenAPI 3.1 description of every endpoint below is in [openapi.yaml](../openapi.yaml), generated by
`node scripts/openapi.mjs` from a table that a test compares with `api/src/routes.ts` — a new route without an
entry fails the suite. `node scripts/openapi.mjs --check` says whether the committed file is current.

The API is not versioned and may change between releases.

Related: [API tokens](access.md#api-tokens), [Security model](security.md).
