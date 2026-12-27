# Deploying Container Manager

A step-by-step runbook for installing Container Manager on a Docker host, whether you are a person at a
terminal or an AI agent following instructions. Every step has the command, the answer to expect and a
stop condition. The reference documentation is in the [README](README.md); the guides are in
[`docs/`](docs/).

- **What is deployed:** one container serving the web UI and its JSON API on port `3100`, with a SQLite
  database in a volume mounted at `/data` and secrets in `secrets/`.
- **What is needed:** Docker Engine 24+ with the Compose v2 plugin, 1 vCPU, 1 GB RAM, 2 GB disk, port 3100
  free, outbound HTTPS.
- **Time:** about 5 minutes on a machine that can build a 277 MB image, less if you pull the published one.
- **Nothing is installed on the hosts it manages.** They only need SSH.

## 1. Preconditions

Run these first and stop if any answer is not what is shown.

```bash
docker --version                  # Docker version 24.0.0 or newer
docker compose version            # Docker Compose version v2.20.0 or newer
ss -ltn | grep -q ':3100 ' && echo "PORT BUSY" || echo "port 3100 free"
awk '/MemTotal/ {print $2/1024 " MB"}' /proc/meminfo    # 900 MB or more
grep -q '^docker:' /etc/group && echo "docker group present"
```

Also check **outbound HTTPS** (needed for image pulls and update checks):

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' https://ghcr.io/v2/     # 401 is success here, it means reachable
```

Stop and report if the Docker version is older than 24, if port 3100 is in use, or if `docker compose`
is not installed. Do not install packages unless you were asked to.

## 2. Install

Choose **A** (the published image, no build) or **B** (build from source, for code you changed).

### A. Published image

```bash
mkdir container-manager && cd container-manager
curl -fsSLO https://raw.githubusercontent.com/sourish4c/container-manager/main/docker-compose.ghcr.yml
curl -fsSLO https://raw.githubusercontent.com/sourish4c/container-manager/main/scripts/init-secrets.sh
bash init-secrets.sh                      # creates secrets/: encryption key, admin password, SSH keypair
docker compose -f docker-compose.ghcr.yml up -d
```

Path A uses `docker compose -f docker-compose.ghcr.yml` for the rest of this runbook; path B uses `docker compose`
without `-f`. Pin a release on path A with `CM_TAG=<version>` in front of the command (put it in `.env` to keep it
pinned). `docker compose -f docker-compose.ghcr.yml pull` re-fetches the image without touching the data directory.

### B. Build from source

```bash
git clone https://github.com/sourish4c/container-manager.git
cd container-manager
scripts/init-secrets.sh
CM_COMMIT=$(git rev-parse --short HEAD) CM_BUILD_DATE=$(git log -1 --format=%cs) docker compose up -d --build
# first build takes 2-4 minutes; the two variables put the commit and date in the footer
```

`scripts/init-secrets.sh` is safe to re-run: it keeps existing files. It writes `secrets/encryption_key`,
`secrets/admin_password` and `secrets/id_ed25519` (`0600`), with `secrets/` mode `700`.
Both compose files run the container as `${CM_UID:-1000}:${CM_GID:-1000}`; the script chowns `data/` and
`secrets/` to 1000:1000 when run as root, and writes `CM_UID`/`CM_GID` to `.env` for a non-1000 user.

## 3. Wait for it to be healthy

```bash
for i in $(seq 1 30); do curl -fsS http://127.0.0.1:3100/api/health && break; sleep 2; done
# {"ok":true}
# path A:
docker compose -f docker-compose.ghcr.yml ps   # State: running, Health: healthy
# path B:
# docker compose ps
```

`/api/health` is open and answers `{"ok":true}`. `/api/state` must answer **401** without a session - that
is the check that authentication is on, not a failure:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3100/api/state      # 401
```

Stop if the container is restarting, or if `/api/health` never answers: read `docker compose -f docker-compose.ghcr.yml logs --tail 50`
(path A) or `docker compose logs --tail 50` (path B) and go to [Troubleshooting](#troubleshooting).

## 4. Sign in and add the first host

The admin password is in `secrets/admin_password`. **Do not print it into a transcript, a log or a report**;
read it into a variable and use it.

In a browser: open `http://<server>:3100`, sign in, then **Hosts -> Add host**, and paste the public key
from `secrets/id_ed25519.pub` into `~/.ssh/authorized_keys` on each machine you want to manage.

Without a browser, the same thing through the API:

```bash
BASE=http://127.0.0.1:3100
PW=$(cat secrets/admin_password)

# sign in (the session is the cookie, CSRF is a fixed header)
curl -s -c /tmp/cm.jar -H 'content-type: application/json' -H 'x-cm-csrf: 1' \
     -d "{\"password\":\"$PW\"}" "$BASE/api/login"

# what the app can see right now
curl -s -b /tmp/cm.jar "$BASE/api/state" | head -c 400

# add a host: authMethod is "sharedKey" (the app's keypair) or "password" (with "password": "..." for one connection)
curl -s -b /tmp/cm.jar -H 'content-type: application/json' -H 'x-cm-csrf: 1' \
     -d '{"name":"host-01","address":"10.0.0.11","sshPort":22,"sshUser":"ubuntu","authMethod":"sharedKey"}' \
     "$BASE/api/hosts"

# poll it immediately instead of waiting for the interval
curl -s -b /tmp/cm.jar -X POST -H 'x-cm-csrf: 1' "$BASE/api/hosts/<hostId>/refresh" >/dev/null
curl -s -b /tmp/cm.jar "$BASE/api/state" | grep -o '"containers":\[[^]]*' | head -c 300

# keep /tmp/cm.jar for the verification below, then delete it: the session cookie is a credential
```

The SSH public key to install on the target host:

```bash
cat secrets/id_ed25519.pub              # append it to ~/.ssh/authorized_keys on the host
```

## 5. Verification (report all of these)

| Check | Command | Expected |
|---|---|---|
| Health | `curl -s $BASE/api/health` | `{"ok":true}` |
| Auth is on | `curl -s -o /dev/null -w '%{http_code}' $BASE/api/state` | `401` |
| Version | `curl -s -b /tmp/cm.jar $BASE/api/version` | `build.version` equals `version` in `api/package.json`, `build.commit` matches the deployed code |
| Container | `docker compose -f docker-compose.ghcr.yml ps` (path A) or `docker compose ps` (path B) | `running`, `healthy` |
| Host polled | `/api/state` | the new host is `online` with its containers (about 20 s) |
| Persistence | `docker compose -f docker-compose.ghcr.yml restart` (path A) or `docker compose restart` (path B), then `curl -s -b /tmp/cm.jar $BASE/api/state` | the host is still there |

`/api/version` needs the session cookie; `/api/health` does not. Delete the cookie file when the checks are
done: `rm -f /tmp/cm.jar`.

Close the report with: the version, the commit (`CM_COMMIT` in the footer or `/api/version`), the host
that was added, and anything you could not verify.

## 6. Put it behind a proxy (optional but recommended)

The app has no TLS of its own. For anything beyond a trusted LAN, terminate TLS in Caddy, nginx or Traefik
and set `CM_COOKIE_SECURE=true` and `CM_TRUST_PROXY=true`. Both compose files pass these, `CM_PUBLIC_URL`,
`CM_POLL_INTERVAL_SEC`, `LOG_LEVEL`, `CM_BACKUP_ALLOW_ROOT` and `CM_SELF_CONTAINER_ID` through from the host environment or `.env`
(`docker-compose.yml` for path B, `docker-compose.ghcr.yml` for path A), so put them in `.env` or the
shell environment, or edit the `environment:` block.

Caddy example:

```caddyfile
cm.example.com {
    reverse_proxy 127.0.0.1:3100
}
```

Binding `127.0.0.1:3100` instead of `0.0.0.0` in the installed compose file keeps the port off the network.

## 7. Upgrade

Back up **both** `data/` and `secrets/` first: without `secrets/` the encrypted host credentials in the
database cannot be decrypted.

```bash
docker run --rm -v "$PWD/data:/data" -v "$PWD/backups:/backups" alpine \
  tar czf /backups/container-manager-$(date +%F).tar.gz -C /data .
tar czf secrets-$(date +%F).tar.gz secrets/            # keep this off the server too
```

### Path A — published image

```bash
# Pin a version with CM_TAG=<version>, or omit it to follow latest.
docker compose -f docker-compose.ghcr.yml pull
docker compose -f docker-compose.ghcr.yml up -d
curl -s http://127.0.0.1:3100/api/health               # {"ok":true}
```

### Path B — build from source

```bash
git pull --ff-only
docker compose up -d --build
curl -s http://127.0.0.1:3100/api/health               # {"ok":true}
```

A database created by an older release is migrated automatically on start; the migration is idempotent.
Check the footer: the version must match the release you pulled or built.

## 8. Roll back

### Path A — published image

```bash
CM_TAG=<version> docker compose -f docker-compose.ghcr.yml pull   # the version you want to return to
CM_TAG=<version> docker compose -f docker-compose.ghcr.yml up -d
```

### Path B — build from source

```bash
git fetch --tags
git switch --detach vX.Y.Z        # the version you want to return to
docker compose up -d --build
```

The database is not downgraded automatically: if the newer release migrated it, restore the backup taken
in step 7 before starting the older image.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Container restarts, log says `CM_ENCRYPTION_KEY_FILE` missing | `secrets/` not generated or not mounted | run `scripts/init-secrets.sh`, then `docker compose up -d` |
| `permission denied` reading `secrets/*` or writing `data/` | container `CM_UID:CM_GID` differs from the folder owner | run `scripts/init-secrets.sh` as root, or set `CM_UID`/`CM_GID` in `.env` and `chown -R` both folders to match |
| `bind: address already in use` | something else holds 3100 | change the host port in `docker-compose.yml` |
| Host shows `unreachable` after adding | key not installed, wrong user, firewall | `ssh -i secrets/id_ed25519 <user>@<address> docker ps` from the app machine |
| Host shows `unreachable` although SSH works | user is not in the `docker` group | `sudo usermod -aG docker <user>` and reconnect |
| Kubernetes cluster not detected | no `kubectl`/`k3s` for the SSH user | give the user passwordless sudo, or add the cluster by kubeconfig |
| Update checks show `unknown` | registry rate limit or private image | add registry credentials in **Settings**, or wait; the reason is shown in the UI |
| Login loop after a deploy | `CM_COOKIE_SECURE=true` without HTTPS | set it back to `false` or reach the app over TLS |
| UI shows no **This instance** badge; self-protection inactive | own container ID could not be detected (custom hostname/non-standard runtime) | set `CM_SELF_CONTAINER_ID` to the 12–64 hex container ID from `docker inspect --format '{{.Id}}' <container>` on the host (in `.env`) and restart |
| Backup says `Protected system path` for a stack under `/root` | `/root` is protected by default | set `CM_BACKUP_ALLOW_ROOT=true` in the environment or `.env` and restart; other system paths stay blocked |
| Disk filling up | logs and backups | the app prunes what it can; back up `data/backups` and remove old archives |

## Hard rules

Whatever runs this guide - a person or an agent - must respect these:

1. **Never print a secret.** `secrets/admin_password`, `secrets/encryption_key`, `secrets/id_ed25519`,
   API tokens and webhook URLs stay out of logs, transcripts, issue reports and
   screenshots. Read them into variables.
2. **Never run `docker compose down -v`**, and never delete `data/` or `secrets/`: that is the database and
   the keys to it.
3. **Never prune on a managed host.** Container Manager protects what is in use, and the clean-up actions
   in its UI are the supported way to reclaim space. `docker system prune -a` on someone's host is not.
4. **Never expose port 3100 to the internet** without a TLS proxy and `CM_COOKIE_SECURE=true`.
5. **Stop and report** when a precondition fails or a verification does not match. Do not improvise a
   different architecture (Kubernetes deployment, external database, host networking) unless you were
   asked for it.

## Deploying to a remote host

The repository ships `scripts/deploy-remote.sh` for the maintainer's own flow: it rsyncs the working tree
to a Docker host, generates `secrets/` there on first run, builds the image on that host and restarts the
stack.

```bash
CM_DEPLOY_HOST=my-docker-host CM_DEPLOY_DIR=/opt/container-manager scripts/deploy-remote.sh
CM_DEPLOY_HOST=my-docker-host scripts/deploy-remote.sh logs
```

That host has no `.git`, so what it builds is exactly the working tree at deploy time; deploy from a
clean, up-to-date `main`.

## For AI agents

Machine-readable orientation, so an agent does not have to infer it:

```text
repository:     https://github.com/sourish4c/container-manager
image:          ghcr.io/sourish4c/container-manager:{latest, <version>, <major.minor>}   (linux/amd64, linux/arm64)
port:           3100/http
health:         GET /api/health                 -> {"ok":true}                     (no auth)
auth:           GET /api/state                  -> 401 without a session           (check that it is on)
login:          POST /api/login                 {"password": "<secrets/admin_password>"}  -> session cookie
csrf:           every non-GET needs the header   x-cm-csrf: 1
state:          GET /api/state                  hosts, containers, stacks, incidents
version:        GET /api/version                build.version, build.commit, build.date
secrets:        secrets/{encryption_key,admin_password,id_ed25519,id_ed25519.pub}
data:           ./data  (SQLite, backups)   - back up together with ./secrets
compose:        docker-compose.yml at the repository root
commands:       scripts/init-secrets.sh  then  docker compose up -d --build
```

Definition of done for an agent: the six verification rows in section 5 pass, the version is reported, and
the report names the host that was added and anything left unverified.
