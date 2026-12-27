# Image updates: checks, and applying one

How the registry comparison works, what an *update available* badge means, and what the two update buttons actually do - with the automatic rollback behind them.

[Back to the README](../README.md)

## The registry check

- Runs 90 seconds after startup, then every 12 hours, and on demand from the **Check for updates** button.
- Uses a read-only `HEAD` request per image tag against the registry (anonymous token flow). Results are cached for 30 minutes and shared across hosts.
- Private images need credentials: add them under **Settings, Private registry** with **Add registry** (Docker Hub, ghcr.io or any registry that uses token or Basic auth). Each registry has its own login, and a registry can hold several: give each one a **scope** (an organisation or path such as `acme` or `acme/team`) and an image uses the most specific login whose scope contains its repository, falling back to the login with no scope. **Test** re-verifies a saved login against its registry (it proves the registry accepts the login, not that it can read a particular organisation) and **Update** changes the username or token (leave the token blank to keep the saved one). They are verified against the registry before saving, stored encrypted and used only for these checks, so use a read-only token. Docker pulls on your hosts still use each host's own `docker login`.
- Images that cannot be checked, and registries that rate-limit, show as `unknown` with the reason, never as "up to date".
- Optional **daily Slack digest** of containers that have an update (Settings, Image update digest). Nothing is posted on days with no updates.
- It compares the tag you run. `postgres:16` is checked against newer builds of `16`, not against `17`.
- A tag that `docker image ls` lists with more than one repo digest (Docker keeps the previous manifest digest when a re-pull resolves to the same platform image) counts as up to date as soon as the registry serves any of them.
- Compose stack members get a badge and an **Update (n)** button on the Stacks page. You decide when to run it.
- **Kubernetes workloads too.** A cluster has no `docker image ls` to ask, so the local side comes from the digest each
  node stores for the repository (`status.images`, the tag's index digest, the same value the registry returns), and the
  workload's images are the ones in its pod template. A workload shows **update available** when any of its images is
  behind, and the Workloads page has an **Updates** filter. Use the workload's **Update** button to apply it: the job
  restarts the workload when the tag is re-pulled (`Always` pull policy and no digest), or pins the new digest as
  `repo:tag@sha256:…` otherwise, then waits for the rollout and re-checks the image. See
  [Updating a Kubernetes workload](kubernetes.md#updating-a-kubernetes-workload).

## Updating Container Manager itself

Container Manager cannot update its own container from inside itself: stopping the container would kill the process midway through the recreate and leave the old container stopped. The container (and its Compose stack) is marked **This instance**; **Restart**, **Stop**, **Update image**, stack lifecycle actions and Compose **Save and redeploy** are refused for it, while **Validate**/**Save** in the Compose editor and live backups stay available. The update-available badge stays visible so you know an upgrade is waiting.

Attempting a self-update shows a **Self-update blocked** warning with error `HTTP 409 · self_update_blocked` and a copyable host-side upgrade command. From the host:

- Published image: `docker compose -f docker-compose.ghcr.yml pull && docker compose -f docker-compose.ghcr.yml up -d` (or `docker compose pull && docker compose up -d` for your own compose file)
- Source checkout: `scripts/deploy-remote.sh` (or `git pull --ff-only && docker compose up -d --build`)
- Another Container Manager instance managing this host can update it safely, because the updater is not the container being replaced.

The API returns `409` with `{"error": "...", "code": "self_update_blocked"}` for self mutations. Detection uses the container hostname / `/proc/self/mountinfo`; set `CM_SELF_CONTAINER_ID` (12–64 hex chars) only when your deployment overrides the hostname or hides container paths. Kubernetes-deployed Container Manager and host-run binaries are outside this Docker guardrail; host shell, container terminal and direct SSH remain administrative escape hatches.

## Updating containers

Both update buttons (a container's **Update image** and a stack's **Update**) run as background jobs and open a progress window: a checklist of steps (pull, recreate, verify, refresh), the live output of `docker pull` or `docker compose pull/up`, and the elapsed time. You can hide the window and the update keeps running; the result also appears as a toast and in Events. When an update finishes, the *update available* badge is re-checked straight away (using the cached registry answer), so it clears without waiting for the next scheduled check.

**Update image** (standalone containers only):
1. Reads the container's config with `docker inspect` and pulls the image.
2. If the pulled image is identical, it stops with "already up to date".
3. Otherwise it stops the old container, renames it, creates a new one from the new image with the original settings, reconnects extra networks and starts it.
4. After five seconds it checks the new container is still running. If not, it removes it, restores the old one and reports the failure. If it is healthy, the old container is removed.

**Update stack** (Compose projects):
1. `docker compose pull` for the stack, skipping services that are built on the host instead of pulled (`--ignore-buildable`; older Compose versions fall back to `--ignore-pull-failures` and then to a plain pull).
2. `docker compose up -d` in the stack's working directory. Then the update status is re-checked, so the badge clears straight away.

The button reflects what the stack needs:

| Button | When | What runs |
|---|---|---|
| **Update** | nothing is pending | `pull` + `up -d` |
| **Updates (n)** | n services have a newer image in the registry | `pull` + `up -d` |
| **Update & Recreate** | a service's newer image is already on the host but the container still runs the old one (`recreate needed`) | `pull` (a failure is logged, not fatal — the image is already there) + `up -d --force-recreate <only the stale services>` |

`Update & Recreate` is the fix for a container that would otherwise stay on its old image forever: `docker compose up -d` alone does not recreate a container when only the image tag moved. Services that already run the right image are not restarted, so a stack with one stale service restarts that service only.

Only settings that differ from the image defaults are carried over, so new image defaults still apply. It refuses, before touching anything, containers that use legacy links, `volumes-from`, another container's network namespace, GPU requests, a non-default runtime, anonymous volumes or an image pinned by ID. Compose members are never recreated individually, because that would orphan them from their stack. Use **Update stack** instead.

Related: [Updating a Kubernetes workload](kubernetes.md#updating-a-kubernetes-workload), [Registry credentials](#the-registry-check).
