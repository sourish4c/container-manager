# App catalog

The **Catalog** page installs a curated set of applications on a Docker host in one dialog. Every
template is a plain recipe, and an install ends up as an ordinary stack: it appears on **Stacks**, can be
edited in the Compose editor, shows its ports on the Ports page and can be backed up like anything else.

The 15 curated templates ship inside the image and are not fetched from the internet. Anything you add
with **Add app** is saved in the app's SQLite database (table `catalog_templates`) and appears next to
them with a **custom** badge.

## What a template can be

| Kind | What is created | Where the recipe lives |
|---|---|---|
| **Stack** | A Compose project written to `container-manager-stacks/<name>/` | `compose` text with `${VAR}` references |
| **Container** | A one-service Compose project, the same shape the New container dialog creates | `image`, `ports`, mounts, restart policy |
| **Build** | `git clone` into `container-manager-builds/<name>`, `docker build`, then the built image started as a one-service stack | `repo`, `ref`, `dockerfile`, build arguments |

A **Build** template needs `git` on the host, exactly like the Dockerfile tab of the New container dialog.
The curated list ships stacks and single containers; Dockerfile build recipes are available through
**Add app**.

## The install dialog

1. **Host and stack name.** Only Docker hosts are offered; a Kubernetes cluster cannot take a Docker
   stack. The name becomes the Compose project name and the directory name, so lowercase letters,
   digits, dashes and underscores only.
2. **Variables.** Each template declares its variables, their defaults and a one-line explanation. They
   are written to the stack's `.env` file (mode 600 on the host); the compose file refers to them as
   `${NAME}`, so they stay editable afterwards. Passwords marked as generated start as a random value and
   never appear in the job log or the audit trail.
3. **Port check.** The rendered compose file is checked with the same port map the Ports page uses. A
   conflict is shown with the container holding the port, and a template with a port variable offers
   one click to move to a free port.
4. **Preview.** The exact compose file, the `.env` entries (secrets masked) and, for a Build template, the
   clone and `docker build` commands.
5. **Install** starts a job. The progress window shows each step: write the files, `docker compose config`
   validates, `docker compose up -d`, then the host is polled.

If the compose file does not validate, the half-written directory is removed again, so a retry starts
clean. A name that already exists on the host is refused, as it is in the New stack dialog.

## The safety check

Third-party compose can ask for more access than an ordinary application needs, and this app can reach
the Docker host. Every rendered template is scanned before it is shown and before it is installed:

- `privileged: true`, host networking, host PID/IPC/user namespaces
- extra capabilities or passed-through host devices
- bind mounts of `/`, `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `/var/run` and the Docker socket
- `build:` in a compose file (reported as information, not as a risk)

A template with any of these is marked **needs confirm** on its card, and the install button stays
disabled until the confirmation checkbox is ticked. The server enforces the same rule: installing such a
template without `acceptRisky: true` answers `409`.

The single-container deploy path refuses a Docker socket mount outright (as it always has). A template
that needs the socket is therefore written as a stack, where the scan can ask for confirmation instead.

## Adding your own apps

**Add app** on the Catalog page opens the same three kinds of recipe and saves them to the catalog
without deploying anything:

1. **Recipe** — Compose stack (write, upload a file or fetch a URL, plus a `.env` field), Single container
   (image, ports, mounts, environment, restart policy) or Dockerfile build (repository, branch,
   subfolder, Dockerfile, build arguments and the container that runs afterwards).
2. **Details** — display name, category, one-line description, icon (from the built-in set), project
   page and notes.
3. **Variables** — detected from the recipe and shown as editable rows:
   - `${NAME}` and `${NAME:-default}` (and plain `$NAME`) in the compose file, ports, mounts or image,
     plus the keys of the `.env` text; a stack only takes its `.env` keys into account when the compose
     file uses `env_file`.
   - The default comes from `.env` or the inline `:-` fallback. A key ending in `PORT` with a number
     becomes a **port** variable, a value starting with `/` a **path**, and names containing `password`,
     `secret`, `token` or `api_key` a **password**.
   - Rows are editable: label, type, default, required, generated, help text. Rows for keys that are no
     longer referenced disappear, rows you edited keep their edits.
   - **Password variables never store a default.** If the `.env` text had a value, the row starts as
     *generated* instead; the server refuses a password variable with a non-empty default.
4. **Save to catalog** — the recipe is validated with the same rules as the bundled templates
   (`templateProblem`, compose YAML shape, build specification) and written to the database.

A **Single container** or **Dockerfile** recipe offers "Ask for the port when installing": it turns a
literal `8080:80` into `${PORT}:80` and adds a `PORT` variable.

On each card:

- **Duplicate** copies any template (built-in or custom) into a new custom entry — the easy way to tweak
  a curated one.
- **Edit** changes a custom template; built-in ones cannot be edited or deleted (the API answers `400`).
- **Delete / Remove** takes any template out of the catalog. A custom template is deleted; a built-in one is
  hidden instead and appears under the **Removed (N)** chip with a **Restore** button. A removed built-in cannot
  be installed or previewed until it is restored. Stacks already installed from a template are never touched.

If the name is taken, the id gets a suffix (`-2`, `-3`, ...); a built-in id is refused. Add, edit, remove and
restore are session-only and written to the audit log (`catalog template "..." added|edited|deleted|removed|restored`).

## What is recorded

An install writes one row to `catalog_installs`: the host, the stack name, the template id and version,
and a hash of the variable values (`values_hash`, a SHA-256 of the names and values, never a value
itself). The audit log gets the usual stack or container event with the template id in the message.

That row is what a later version can use to say "this stack came from template X" without storing the
passwords.

## Limits

- **One root.** Stacks are created under `container-manager-stacks/<name>` in the SSH user's home,
  like every other stack this app creates. A template cannot choose `/opt/stacks`.
- **No remote list.** The curated templates are compiled into the API (`api/src/catalog-data.ts`), so
  those change with a release. User templates live in SQLite and can be added from the UI; remote
  template sources (a URL serving a Portainer-format list) are not part of this version.
- **No updates.** The catalog installs; it does not re-render an existing stack when a template changes.

## Adding a template

Add an entry to `api/src/catalog-data.ts` and run the tests:

```bash
cd api && npx vitest run test/catalog.test.ts
```

The suite checks the whole bundled list: unique ids, every template renders with its defaults, and the
build specifications are valid. A template that asks for the Docker socket or a host path should say so
in its `notes`, because the dialog will ask the user to confirm it.
