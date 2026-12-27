# Schedule automations

Automations run a predefined stack or container action on a schedule. V1 supports **schedule triggers only**. Event and webhook triggers are planned for a later release and are not available in this version.

## What a rule does

A rule belongs to one Docker host and can target one or more stacks and/or containers on that host:

- Mixed stack and container targets are allowed; a rule always applies **one action** to every selected target.
- Supported actions: `start`, `stop`, `restart`, `update`. For `update`, a stack can also enable **recreate** to force-recreate services even when their image tag has not changed.
- Container `update` targets must be standalone containers. A container that belongs to a compose stack must be updated through its stack target instead.
- Targets cannot be this Container Manager instance or a stack containing it. The API returns `400` with a self-target validation error; existing rules that already target self are marked **Self target blocked**, cannot be enabled or run manually (`409` / `self_update_blocked`), fail scheduled preflight with every target skipped, and can still be edited to remove the self target or deleted.
- Selecting both a stack and one of its member containers is rejected, because the stack target already covers the member.
- A rule can hold at most 50 targets. Target names are validated by the server.

A disabled rule stays in the list and can still be tested with **Run now**; its schedule and webhook/event triggers (future V2) do not fire while disabled.

## Schedules

Rules support:

- **Every N hours** at a chosen minute, measured from local midnight. N can be 1 to 168 hours; values above 24 (for example every 48 hours or every week) work as elapsed intervals anchored at midnight.
- **Daily** at a chosen hour and minute.
- **Weekly** on a chosen weekday at a chosen hour and minute.
- **Cron**: a five-field expression (`minute hour day-of-month month day-of-week`), with lists, ranges and steps. A cron expression that cannot fire in the next five years is rejected.

Times use the server/container timezone (`TZ`), the same timezone the Settings page reports. The new-rule dialog asks the server for a next-run preview and shows the timezone; the browser's own timezone is not used for schedule calculations. As with backup plans, behavior around daylight-saving transitions follows the server's local clock.

The scheduler runs every minute. An enabled rule is due when its stored `next_run_at` is at or before the current time. The next run is advanced before the run starts, so a restart cannot execute the same occurrence twice. If the app was down through several occurrences, it runs once after startup and computes the next future occurrence. Overlapping occurrences of the same rule are recorded as **skipped** and the schedule continues. A disabled rule stores no next run and is not selected.

## Running and results

A run first **preflights** the host and every selected target without touching them:

- the host must still exist, be a Docker SSH host and be online;
- every target must still exist, be valid for the action, and not have become an update-ineligible stack member;
- target names and duplicate/overlap checks are repeated.

If preflight fails, the run is recorded as failed with every target marked skipped, and no action starts. After preflight, targets run sequentially through the existing container and stack action code. One target failing does not stop the remaining targets:

- all targets succeed -> `succeeded`
- some succeed and some fail -> `partial`
- all fail or preflight fails -> `failed`
- own schedule overlap -> `skipped`

Per-target results and messages are stored as the run proceeds, so a server shutdown during a long update preserves the results recorded so far. A run interrupted by shutdown or a crash is marked failed on the next startup with an explanation. The progress window shows the preflight step, one step per target and, for update rules, a final update-status refresh. A multi-target run may take longer than the server's 20-second graceful shutdown budget; in that case the remaining actions are abandoned and the run is recovered as failed.

**Run now** starts the rule immediately from the UI. It works on disabled rules and does not advance or change the rule's next scheduled run. It is unavailable while the same rule or another automation run is active on the same host.

The scheduler allows one active automation run per host and at most four active automation runs globally. A scheduled occurrence blocked by another rule on the same host stays due and is started on a later tick; an occurrence blocked only by the same rule being active is recorded as skipped.

## Audit and run history

- Rule create/edit/delete and manual starts are written to the audit log with the acting user and category **Automation**.
- Target actions are written by the existing container/stack action code under actor `automation:<rule name>` with their usual Power/Update categories.
- Rule names can contain letters, digits, dot, dash and underscore (no spaces) and are unique case-insensitively.
- Run history lists newest runs first, can be filtered by rule and status, and keeps per-target results. Deleting a rule keeps its run history with the rule name snapshot; deleting a host removes that host's rules but keeps run history.
- Finished runs are retained for 90 days and the newest 1000 runs are kept; running rows are never pruned.
- Messages and errors in run history are redacted and truncated; secrets and compose/environment contents are not stored.

## API

All automation routes are session-only and require the CSRF header for non-GET requests; API tokens (read or write) are refused, the same as the backup centre. The endpoints are:

- `GET /api/automations` — list rules with host name/status, targets, schedule and last/next run.
- `POST /api/automations` — create a rule. Body: `{name, enabled, hostId, targets: [{kind, name}], action, updateRecreate, schedule}`.
- `POST /api/automations/preview` — validate a schedule and return `{ok, schedule, nextRunAt, timezone}` without saving.
- `PUT /api/automations/:id` — edit a rule; omitted fields are merged from the existing rule.
- `DELETE /api/automations/:id` — delete a rule; history is kept.
- `POST /api/automations/:id/run` — manual **Run now**; returns `202 {ok, jobId, runId}`; poll `GET /api/jobs/:id` for progress. An existing rule targeting this instance is refused synchronously with `409` and `code: "self_update_blocked"` before a run is created.
- `GET /api/automations/runs?automationId=&status=&limit=&before=` — run history envelope `{runs, hasMore, nextBefore}`. `limit` is clamped to 1–500 (default 100); pass the previous page's `nextBefore` as `before` for the next page.

Example create request:

```bash
curl -X POST http://<HOST>:3100/api/automations \
  -b cookies.txt -H 'x-cm-csrf: 1' -H 'Content-Type: application/json' \
  -d '{
    "name": "Nightly-restart",
    "enabled": true,
    "hostId": "<HOST_ID>",
    "targets": [{"kind":"stack","name":"app"},{"kind":"container","name":"worker"}],
    "action": "restart",
    "updateRecreate": false,
    "schedule": {"kind":"daily","hour":2,"minute":30,"weekday":1,"intervalHours":6,"cron":"0 2 * * *"}
  }'
```

## Not in V1

- Event triggers (container/stack lifecycle, update available, backup results) and cooldown-based event loop protection.
- Inbound webhook URLs, per-rule webhook secrets and rotation.
- Triggering an automation by API token. Existing write-scope tokens can still call the container and stack action endpoints directly; automation configuration and manual runs stay session-only.
