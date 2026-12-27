# Stacks and containers: editing and deploying

The Compose editor with its validation, diff and history; deploying a new stack from a file or a URL; creating a single container; and the notes attached to stacks, containers and pods.

[Back to the README](../README.md)

## Editing compose files

Open **Compose** on a stack card to read and edit the compose file on the host.

- Only the files named by the stack's own Compose labels can be edited, never arbitrary paths. `.env` files are not shown, and file contents are shown as stored, secrets included.
- **Diff view**: a line diff of your edit against the file on the host, with removed lines in red and added lines in green.
- **Validate** runs `docker compose config` on your edit without writing anything. **Save** writes it. **Save and redeploy** also runs `docker compose up -d`, which recreates services whose configuration changed. For the stack containing this Container Manager instance, **Save and redeploy** is disabled with a self-update warning (HTTP `409`, `self_update_blocked`); Validate and Save remain allowed, and the file applies only on the next external `docker compose up -d`.
- **Version history**: the first save also stores the text it replaced ("Before first edit"), and every successful save or redeploy stores the saved text in the database. The last 100 versions per file are kept. **Load into editor** puts an old version in the editor; you still validate and save it yourself.
- Before replacing a file, the editor validates the new content, keeps a single backup beside it (`<file>.cm-bak`) and keeps the file's owner and mode. If the redeploy fails, the previous file is restored and the previous configuration is brought back up.
- If the file changed on the host after you opened it, the save is refused so you do not overwrite someone else's edit. Reload and apply your change again.
- The SSH user must be able to write the file and create files in its folder. Files up to 256 KB are supported. Edits and redeploys are recorded in the event log (content is not logged).

## Deploying a new stack

The **New stack** button on the Stacks page writes a new compose file on a host and starts it. The existing editor still changes stacks that already exist.

- **Bring the file with you**: **Upload file** reads a `.yml`/`.yaml` in the browser (256 KB, nothing is sent until you validate), or paste a URL and **Load from URL**. A GitHub `blob` link is rewritten to its raw file, `http` and `https` both work for a LAN file server, and `file:`/`ftp:` and link-local addresses (`169.254.x.x`, cloud metadata) are refused, at most two redirects are followed with the same checks, and the timeout is 8 seconds. The URL and the content are never logged.
- **Ports panel**: every published port the file declares is checked against the host's containers from the last poll - green free, amber reserved by a stopped container, red held by a running one (the same meanings as the Ports page). A conflicting port gets a **Use <port>** button that rewrites only that number in the file, leaving quotes, comments and the container port untouched. Six free ports are suggested by the same logic the Ports page uses; clicking one copies it. A conflict is a warning, not a block.
- **Validate** runs `docker compose config -q` on the host in a throwaway directory, so nothing is created. **Create and start** runs as a job: check the host, write `docker-compose.yml` and `.env` under `~/container-manager-stacks/<name>/` (mode 700, `.env` 600), validate in place, then `docker compose -p <name> up -d` with the real output streamed to the progress window. If the file does not validate the directory is removed again; if it validates but does not start, the files stay so you can fix and retry.
- The new file is recorded in the stack's compose history as "Created", so it is immediately editable and revertable, and the deploy is written to the event log with the actor.
- Names must be lowercase letters, digits, dashes or underscores (up to 63 characters) and the directory must not exist. Nothing is ever deleted by this feature. Creating a stack or container that reuses this Container Manager instance's own Compose project or container name is refused with `409` / `self_update_blocked` (the form warns before submitting) because Compose could otherwise recreate the running app.

## Deploying a single container

**New container** on the Containers page creates one container from an image, outside any existing stack.

- Host, image, name, ports (`host:container` per line, `/udp` allowed), restart policy, an optional existing network (`host` for host networking), an optional command override, and **image pull policy**: only if missing, always (`docker compose pull` first) or never.
- **Host folders (mounts)**: one row per bind mount - host folder, container path, `ro` - with "Create the host folders if they do not exist (mode 700)". This is where the container's data, config and logs live. `/`, `/proc`, `/sys`, `/dev`, the Docker socket and the app's own data directory are refused.
- Environment is `KEY=VALUE` per line. **Values are masked in the job log and never written to the audit log**; the audit entry records the name, image and mounts (env is not a secret store anyway: `docker inspect` shows it to anyone who can use Docker on the host).
- The ports panel is the same one the stack dialog and the Ports page use (free, reserved by a stopped container, held by a running one, six free ports to copy, `Use <port>` to rewrite the conflicting mapping).
- The dialog shows the equivalent `docker run` with values masked, but the container is created as a **one-service compose project named after it** - so it appears in Stacks and can be edited, updated and recreated later like any other stack. That is a deliberate choice: a bare `docker run` container cannot be managed afterwards.
- **From a Dockerfile**: give a build directory anywhere on the host and either a **Git repository** (cloned with `git clone --depth 1`, branch/tag and optional subfolder; an existing checkout is used as-is or updated with `git pull --ff-only` when you tick the box) or an **existing folder** that already holds the code. The Dockerfile is either the one in the folder or one you paste/upload, which is written as `Dockerfile.container-manager` next to the code so the repository's own file is untouched. Build args are supported, and "run the new image when the build finishes" starts it through the same path as *From an image*.
- The **Check** button reports what the dialog cannot know without the host: whether `git` is installed, whether the directory exists and is a checkout, whether a Dockerfile is in the folder, and **whether the SSH user can create each folder** (`/srv` is root-owned on many systems, so the check warns instead of failing after the job starts).
- Building runs arbitrary `RUN` steps on the host as the SSH user, so it is session-only and audited (`image <tag> built by <actor> from <dir>`); build-arg values are masked in the job log.
- All endpoints are session-only; a failed validate leaves nothing behind.

## Tags

Stacks and containers can each carry their own tags. Use the **Tags** button on a stack card or the container detail panel, and filter the Stacks and Containers pages with the stack/container tag dropdown. Tags follow the stack or container name across recreates and updates; see [Tags](tags.md).

## Notes

The **Notes** page (`#/notes`) holds every note. The same section appears on a stack card, in a container's panel, in a pod's log window, in a workload's notes dialog and next to a host.

- Plain text (Markdown is not rendered), with tags and pin-to-top.
- Scopes: `global`, `host`, `stack`, `workload` and `container`; anything but `global` needs a target. Notes are limited to 100,000 characters and 20 tags.
- **Notes are anchored where they survive a recreate.** A container that belongs to a Compose stack shows its stack's notes, and a pod shows its Deployment, StatefulSet or DaemonSet's notes, so an image update, a `docker compose up -d`, a restart or a rollout does not lose them. Only a standalone container (no stack) and a pod with no controller fall back to the container and the host respectively.
- A note whose stack, workload, container or host is no longer there is kept and marked **target gone** on the Notes page, with a filter for them; delete it when you are sure. Removing a host deletes the notes that belonged to it. Notes are in the database backup.
- Notes written before v0.18.1 as container or pod notes are moved once at first start: a container in a stack becomes a stack note, a pod with a controller becomes a workload note, and the rest move to the host or stay on the standalone container. The content records where the note came from.

Related: [Updating containers](updates.md#updating-containers), [Ports and networks](map.md).
