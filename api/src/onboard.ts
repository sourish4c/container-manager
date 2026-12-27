import crypto from 'node:crypto';
import * as dk from './docker.js';
import { SshSession, type Target } from './ssh.js';
import { sq } from './util.js';

/* ---------- probe ---------- */
export const PROBE_SCRIPT = `export LC_ALL=C
echo "uid=$(id -u)"; echo "user=$(id -un)"; echo "home=$HOME"
if [ "$(id -u)" = 0 ]; then echo priv=root
elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then echo priv=sudo
else echo priv=none; fi
if [ -r /etc/os-release ]; then . /etc/os-release; fi
echo "os_id=\${ID:-}"; echo "os_like=\${ID_LIKE:-}"; echo "codename=\${UBUNTU_CODENAME:-\${VERSION_CODENAME:-}}"; echo "os_name=\${PRETTY_NAME:-}"
echo "arch=$(dpkg --print-architecture 2>/dev/null || true)"
if command -v docker >/dev/null 2>&1; then
  echo docker=yes
  o=$(docker info 2>&1); rc=$?
  if [ $rc -eq 0 ]; then echo docker_ok=yes; elif echo "$o" | grep -qi 'permission denied'; then echo docker_ok=perm; else echo docker_ok=no; fi
  if docker compose version >/dev/null 2>&1; then echo compose=v2; elif command -v docker-compose >/dev/null 2>&1; then echo compose=v1; else echo compose=no; fi
else
  echo docker=no; echo docker_ok=no; echo compose=no
fi
if command -v pveversion >/dev/null 2>&1 || [ -d /etc/pve ]; then echo hypervisor=proxmox; fi
command -v apt-get >/dev/null 2>&1 && echo apt=yes
exit 0
`;

export interface Probe {
  uid: number; user: string; home: string; priv: 'root' | 'sudo' | 'none';
  osId: string; osLike: string; codename: string; osName: string; arch: string;
  docker: boolean; dockerOk: 'yes' | 'perm' | 'no'; compose: 'v2' | 'v1' | 'no';
  hypervisor: string | null; apt: boolean;
}

export function parseProbe(out: string): Probe {
  const kv = new Map<string, string>();
  for (const line of out.split('\n')) { const i = line.indexOf('='); if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim()); }
  const g = (k: string) => kv.get(k) ?? '';
  const priv = g('priv');
  return {
    uid: Number(g('uid') || -1), user: g('user'), home: g('home'),
    priv: priv === 'root' || priv === 'sudo' ? priv : 'none',
    osId: g('os_id').toLowerCase(), osLike: g('os_like').toLowerCase(), codename: g('codename'), osName: g('os_name'), arch: g('arch'),
    docker: g('docker') === 'yes', dockerOk: g('docker_ok') === 'yes' ? 'yes' : g('docker_ok') === 'perm' ? 'perm' : 'no',
    compose: g('compose') === 'v2' ? 'v2' : g('compose') === 'v1' ? 'v1' : 'no',
    hypervisor: g('hypervisor') || null, apt: g('apt') === 'yes',
  };
}

/* ---------- plan ---------- */
export type OnboardAction = 'none' | 'install' | 'start' | 'group' | 'compose';
export interface Plan {
  action: OnboardAction; privilege: Probe['priv']; os: string; user: string; home: string;
  distro: 'ubuntu' | 'debian' | null; blocker: string | null; steps: string[];
  canAutoInstall: boolean; canPrepareScript: boolean; script: string | null;
}

const SAFE_WORD = /^[a-z0-9][a-z0-9.+-]*$/i;
const ARCHES = new Set(['amd64', 'arm64', 'armhf']);

export function distroOf(p: Probe): 'ubuntu' | 'debian' | null {
  if (!p.apt) return null;
  if (p.osId === 'ubuntu' || p.osLike.split(/\s+/).includes('ubuntu')) return 'ubuntu';
  if (p.osId === 'debian' || p.osLike.split(/\s+/).includes('debian')) return 'debian';
  return null;
}

export function makePlan(p: Probe): Plan {
  const distro = distroOf(p);
  let action: OnboardAction = 'none';
  if (!p.docker) action = 'install';
  else if (p.dockerOk === 'perm') action = 'group';
  else if (p.dockerOk === 'no') action = 'start';
  else if (p.compose === 'no') action = 'compose';

  let blocker: string | null = null;
  if (action !== 'none') {
    if (!distro) blocker = `Automatic setup supports Debian and Ubuntu (apt) only. This host reports ${p.osName || p.osId || 'an unknown OS'}. Install Docker by hand, then add the host.`;
    else if (!p.codename || !SAFE_WORD.test(p.codename)) blocker = 'Could not determine the OS release codename, so the Docker apt repository cannot be configured.';
    else if (p.arch && !ARCHES.has(p.arch)) blocker = `Docker's apt repository does not support the ${p.arch} architecture.`;
    else if (action === 'install' && p.hypervisor) blocker = 'This looks like a Proxmox hypervisor host. Installing Docker on a hypervisor is not recommended and is refused. Run Docker in a VM or LXC container and add that instead.';
  }

  const steps: string[] = [];
  if (action === 'install') steps.push('Add the official Docker apt repository and signing key', 'Install docker-ce, docker-ce-cli, containerd.io, docker-buildx-plugin and docker-compose-plugin');
  if (action === 'compose') steps.push('Install the Docker Compose plugin (docker-compose-plugin from the Docker apt repository)');
  if (action === 'install' || action === 'start') steps.push('Enable and start the docker service');
  if (action !== 'none') steps.push(`Add the user "${p.user}" to the docker group (effectively root on this host)`);

  const ok = action !== 'none' && !blocker;
  const base = { action, privilege: p.priv, os: p.osName || p.osId, user: p.user, home: p.home, distro, blocker, steps };
  return { ...base, canAutoInstall: ok && p.priv !== 'none', canPrepareScript: ok, script: ok ? buildScript({ distro: distro!, codename: p.codename, user: p.user }) : null };
}

/* ---------- script ---------- */
export interface ScriptOpts {
  distro: 'ubuntu' | 'debian'; codename: string; user: string;
  /** Standalone file mode: also take the target user from SUDO_USER and tell the app when finished. */
  file?: { appUrl: string; hostId: string; token: string };
}

/**
 * One idempotent root script used both for the in-app install and the standalone add-host.sh.
 * It only does what is missing. CM_DRY_RUN=1 prints the commands instead of running them,
 * CM_DRY_FORCE=1 (with dry run) pretends nothing is installed so every branch is shown.
 */
export function buildScript(o: ScriptOpts): string {
  if (!/^[a-z0-9]+$/.test(o.distro) || !SAFE_WORD.test(o.codename) || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$/.test(o.user)) throw new Error('unsafe script parameter');
  const target = o.file ? `\${SUDO_USER:-${sq(o.user)}}` : sq(o.user);
  const callback = o.file ? `
APP_URL=${sq(o.file.appUrl)}; HOST_ID=${sq(o.file.hostId)}; ONBOARD_TOKEN=${sq(o.file.token)}
if command -v curl >/dev/null 2>&1; then
  log "Telling Container Manager this host is ready"
  if [ "$DRY" = 1 ]; then echo "+ curl -X POST $APP_URL/api/onboard/$HOST_ID"; else
    curl -fsS -m 15 -X POST -H 'x-cm-csrf: 1' -H "x-onboard-token: $ONBOARD_TOKEN" "$APP_URL/api/onboard/$HOST_ID" >/dev/null && echo "Container Manager notified, the host will show online shortly." || echo "Could not reach Container Manager at $APP_URL (it will find the host on its next poll)."
  fi
fi` : '';
  return `#!/usr/bin/env bash
# Generated by Container Manager. Prepares this host to be managed: installs Docker Engine and the Compose plugin
# from Docker's official apt repository if they are missing, starts the service and lets the SSH user run docker.
# Safe to run more than once. Run as root:  sudo bash "$0"
set -euo pipefail
DISTRO=${sq(o.distro)}
CODENAME=${sq(o.codename)}
TARGET_USER=${target}
DRY=\${CM_DRY_RUN:-0}
FORCE=\${CM_DRY_FORCE:-0}
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
log() { printf '\\n==> %s\\n' "$*"; }
run() { if [ "$DRY" = 1 ]; then echo "+ $*"; else "$@"; fi; }
have() { [ "$DRY" = 1 ] && [ "$FORCE" = 1 ] && return 1; "$@" >/dev/null 2>&1; }

if [ "$DRY" != 1 ] && [ "$(id -u)" -ne 0 ]; then echo "This script must run as root: sudo bash $0" >&2; exit 1; fi
if [ "$DRY" != 1 ] && { command -v pveversion >/dev/null 2>&1 || [ -d /etc/pve ]; } && ! have command -v docker; then
  echo "Refusing to install Docker on a Proxmox hypervisor. Use a VM or LXC container." >&2; exit 1
fi
if ! id "$TARGET_USER" >/dev/null 2>&1; then echo "User $TARGET_USER does not exist on this host." >&2; exit 1; fi

add_repo() {
  if [ -f /etc/apt/sources.list.d/docker.list ] && [ "$FORCE" != 1 ]; then return 0; fi
  log "Adding the Docker apt repository ($DISTRO $CODENAME)"
  run apt-get update -y
  run apt-get install -y ca-certificates curl gnupg
  run install -m 0755 -d /etc/apt/keyrings
  run curl -fsSL "https://download.docker.com/linux/$DISTRO/gpg" -o /etc/apt/keyrings/docker.asc
  run chmod a+r /etc/apt/keyrings/docker.asc
  ARCH=$(dpkg --print-architecture 2>/dev/null || { [ "$DRY" = 1 ] && echo amd64; })
  LINE="deb [arch=$ARCH signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$DISTRO $CODENAME stable"
  if [ "$DRY" = 1 ]; then echo "+ write /etc/apt/sources.list.d/docker.list: $LINE"; else echo "$LINE" > /etc/apt/sources.list.d/docker.list; fi
  run apt-get update -y
}

if ! have command -v docker; then
  add_repo
  log "Installing Docker Engine and the Compose plugin"
  run apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
elif ! have docker compose version; then
  add_repo
  log "Installing the Docker Compose plugin"
  run apt-get install -y docker-compose-plugin || run apt-get install -y docker-compose-v2
fi

log "Enabling the docker service"
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then run systemctl enable --now docker
else run service docker start || echo "Could not start docker with service; start it by hand."; fi

log "Letting $TARGET_USER run docker"
if [ "$DRY" = 1 ]; then echo "+ groupadd docker (if missing); usermod -aG docker $TARGET_USER"; else
  getent group docker >/dev/null || groupadd docker
  usermod -aG docker "$TARGET_USER"
fi

log "Result"
if [ "$DRY" = 1 ]; then echo "(dry run: nothing was changed)"; else
  docker --version
  docker compose version || echo "docker compose is not available"
  echo "$TARGET_USER is now in the docker group. New SSH sessions pick this up."
fi${callback}
echo; echo "Done."
`;
}

/* ---------- install job ---------- */
export interface Job { id: string; status: 'running' | 'done' | 'failed'; lines: string[]; error?: string; hostId?: string; createdAt: number; address: string }
const MAX_LINES = 3000;
const MAX_MS = 20 * 60000;

export type AddHostFn = (hostKey: string | null) => string;

export class OnboardJobs {
  private jobs = new Map<string, Job>();
  private active = new Set<Promise<void>>();

  get(id: string): Job | undefined { return this.jobs.get(id); }

  running(address: string): boolean { return [...this.jobs.values()].some(j => j.status === 'running' && j.address === address); }

  start(target: Target, addHost: AddHostFn): Job {
    for (const [id, j] of this.jobs) if (j.status !== 'running' && Date.now() - j.createdAt > 3600000) this.jobs.delete(id);
    const job: Job = { id: crypto.randomUUID(), status: 'running', lines: [], createdAt: Date.now(), address: `${target.address}:${target.port}` };
    this.jobs.set(job.id, job);
    const work = this.run(job, target, addHost);
    this.active.add(work);
    void work.then(() => this.active.delete(work), () => this.active.delete(work));
    return job;
  }

  /** Resolves when every install job has finished (used by graceful shutdown). */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }

  private say(job: Job, text: string): void {
    for (const l of text.split(/\r?\n/)) if (l.length && job.lines.length < MAX_LINES) job.lines.push(l.slice(0, 500));
  }

  private async run(job: Job, target: Target, addHost: AddHostFn): Promise<void> {
    let fp: string | null = null;
    const t1: Target = { ...target, onKeySeen: f => { fp = f; } };
    const s = new SshSession(t1);
    try {
      this.say(job, '==> Connecting and checking the host');
      const probe = parseProbe((await s.exec('bash -s', 30000, PROBE_SCRIPT)).stdout);
      const plan = makePlan(probe);
      if (!plan.canAutoInstall || !plan.script) throw new Error(plan.blocker ?? (plan.privilege === 'none' ? 'No root or passwordless sudo.' : 'Nothing to install.'));
      this.say(job, `Host: ${plan.os} (${probe.arch}), user ${plan.user}, privileges: ${plan.privilege}`);
      this.say(job, `Plan: ${plan.steps.join('; ')}`);

      const up = await s.exec('f=$(mktemp /tmp/cm-onboard.XXXXXX) && cat > "$f" && chmod 700 "$f" && echo "$f"', 20000, plan.script);
      const file = up.stdout.trim();
      if (up.code !== 0 || !/^\/tmp\/cm-onboard\.[A-Za-z0-9]+$/.test(file)) throw new Error('Could not upload the install script to the host.');
      const sudo = probe.priv === 'root' ? '' : 'sudo -n ';
      let code: number | null = null;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { this.say(job, 'Timed out after 20 minutes, stopping.'); handle?.close(); }, MAX_MS);
        let handle: { close(): void } | undefined;
        void s.stream(`${sudo}bash ${sq(file)} </dev/null 2>&1; rc=$?; rm -f ${sq(file)}; exit $rc`,
          chunk => this.say(job, chunk), (c, err) => { code = c; if (err) this.say(job, err.message); clearTimeout(timer); resolve(); }).then(h => { handle = h; });
      });
      if (code !== 0) throw new Error(`The install script exited with code ${code}. See the log above.`);

      this.say(job, '\n==> Verifying with a fresh SSH session (so the docker group applies)');
      s.close();
      const v = new SshSession({ ...target, pinnedKey: fp });
      try {
        const d = await dk.detect(v);
        if (!d.ok) throw new Error(`Docker is installed but not usable by ${probe.user}: ${d.error ?? 'unknown error'}`);
        this.say(job, `Docker ${d.version}, compose ${d.compose ?? 'missing'}`);
      } finally { v.close(); }
      job.hostId = addHost(fp);
      this.say(job, '==> Host added. The first poll is running.');
      job.status = 'done';
    } catch (e) {
      job.error = (e as Error).message;
      this.say(job, `ERROR: ${job.error}`);
      job.status = 'failed';
    } finally { s.close(); }
  }
}

export const newToken = (): { token: string; hash: string } => {
  const token = crypto.randomBytes(24).toString('base64url');
  return { token, hash: crypto.createHash('sha256').update(token).digest('hex') };
};
export const tokenMatches = (token: string, hash: string | null): boolean => {
  if (!hash || !token) return false;
  const a = Buffer.from(crypto.createHash('sha256').update(token).digest('hex'));
  const b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Public onboarding callbacks are token-authenticated but still cheap to brute-force/DoS; bound each IP.
const ONBOARD_WINDOW_MS = 5 * 60_000;
const ONBOARD_MAX_ATTEMPTS = 60;
const onboardAttempts = new Map<string, { n: number; first: number }>();
export function onboardBlocked(ip: string, now = Date.now()): boolean {
  const a = onboardAttempts.get(ip);
  if (!a) return false;
  if (now - a.first > ONBOARD_WINDOW_MS) { onboardAttempts.delete(ip); return false; }
  return a.n >= ONBOARD_MAX_ATTEMPTS;
}
export function onboardAttempt(ip: string, now = Date.now()): void {
  const a = onboardAttempts.get(ip);
  if (!a || now - a.first > ONBOARD_WINDOW_MS) {
    onboardAttempts.set(ip, { n: 1, first: now });
    if (onboardAttempts.size > 1000) for (const [key, val] of onboardAttempts) if (now - val.first > ONBOARD_WINDOW_MS) onboardAttempts.delete(key);
  } else a.n++;
}
