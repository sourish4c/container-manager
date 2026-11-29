import type { SshSession, StreamHandle } from './ssh.js';
import { CONTAINER_ID_RE, parseBytes, sq } from './util.js';
import { parseNetworks, type NetworkSnapshot } from './networks.js';

export type { NetworkSnapshot } from './networks.js';

export interface Detect {
  ok: boolean;
  orchestrator: 'docker' | 'swarm' | 'kubernetes';
  version: string | null;
  compose: 'v2-plugin' | 'v1-standalone' | null;
  rootDir?: string | null;
  error?: string;
}

export interface PortBinding {
  hostIp: string;
  hostPort: number;
  containerPort: number;
  proto: 'tcp' | 'udp' | 'sctp';
  active: boolean;
}

export interface Snapshot {
  containerId: string; name: string; image: string; imageId: string;
  state: string; statusText: string; health: string | null;
  exitCode: number; oomKilled: boolean; restartCount: number; restartPolicy: string;
  startedAt: string; finishedAt: string; createdAt: string;
  ports: string[]; portMap: PortBinding[]; volumes: string[]; networks: string[];
  stack: string | null; service: string | null; workingDir: string | null; configFiles: string | null;
}

export interface Stat { cpu: number; memBytes: number; memLimit: number }

export interface DockerEvent { time: number; action: string; detail: string; id: string; name: string; exitCode?: number; signal?: string; image?: string }

export async function detect(s: SshSession): Promise<Detect> {
  const has = await s.exec('command -v docker >/dev/null 2>&1 && echo yes || echo no', 15000);
  if (has.stdout.trim() !== 'yes') {
    const k = await s.exec('command -v k3s >/dev/null 2>&1 || command -v kubectl >/dev/null 2>&1 && echo yes || echo no', 15000);
    if (k.stdout.trim().endsWith('yes')) return { ok: false, orchestrator: 'kubernetes', version: null, compose: null, error: 'Kubernetes node, no Docker (skipped in v1)' };
    return { ok: false, orchestrator: 'docker', version: null, compose: null, error: 'docker not installed' };
  }
  const info = await s.exec("docker info --format '{{.ServerVersion}}|{{.Swarm.LocalNodeState}}|{{.DockerRootDir}}'", 20000);
  if (info.code !== 0) return { ok: false, orchestrator: 'docker', version: null, compose: null, error: (info.stderr || info.stdout).trim().slice(0, 300) || 'docker info failed' };
  const [version, swarm, rootDir] = info.stdout.trim().split('|');
  const v2 = await s.exec('docker compose version --short 2>/dev/null', 15000);
  let compose: Detect['compose'] = v2.code === 0 && v2.stdout.trim() ? 'v2-plugin' : null;
  if (!compose) {
    const v1 = await s.exec('docker-compose version --short 2>/dev/null', 15000);
    if (v1.code === 0 && v1.stdout.trim()) compose = 'v1-standalone';
  }
  const orchestrator = swarm === 'active' ? 'swarm' : 'docker';
  return { ok: orchestrator === 'docker', orchestrator, version: version ?? null, compose, rootDir: rootDir || null, error: orchestrator === 'swarm' ? 'Swarm active (skipped in v1)' : undefined };
}

const INSPECT_FMT = '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Config.Image}},"imageId":{{json .Image}},"state":{{json .State}},"restartCount":{{json .RestartCount}},"policy":{{json .HostConfig.RestartPolicy.Name}},"labels":{{json .Config.Labels}},"ports":{{json .NetworkSettings.Ports}},"mounts":{{json .Mounts}},"networks":{{json .NetworkSettings.Networks}},"created":{{json .Created}},"bindings":{{json .HostConfig.PortBindings}}}';

export async function listContainers(s: SshSession): Promise<Snapshot[]> {
  const cmd = `docker ps -aq | xargs -r docker inspect --format ${sq(INSPECT_FMT)}`; // xargs splits very long id lists, so ARG_MAX is never hit; -r skips docker when there are no containers
  const r = await s.exec(cmd, 45000);
  if (r.code !== 0) throw new Error((r.stderr || 'docker inspect failed').trim().slice(0, 300));
  const out: Snapshot[] = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(normalize(JSON.parse(line))); } catch { /* skip malformed line */ }
  }
  return out;
}

export function normalize(j: any): Snapshot {
  const labels: Record<string, string> = j.labels ?? {};
  const st = j.state ?? {};
  const ports = new Set<string>();
  for (const [priv, binds] of Object.entries<any>(j.ports ?? {})) {
    const p = priv.replace(/\/tcp$/, '');
    for (const b of binds ?? []) if (b?.HostPort) ports.add(`${b.HostPort}:${p}`);
  }

  // Build portMap: PortBinding[]
  const portMap: PortBinding[] = [];
  const parseKey = (key: string): { containerPort: number; proto: 'tcp' | 'udp' | 'sctp' } | null => {
    const m = /^(\d+)(?:\/(tcp|udp|sctp))?$/i.exec(key);
    if (!m) return null;
    const cp = parseInt(m[1], 10);
    if (isNaN(cp) || cp < 1 || cp > 65535) return null;
    const pr = (m[2] ? m[2].toLowerCase() : 'tcp') as 'tcp' | 'udp' | 'sctp';
    return { containerPort: cp, proto: pr };
  };

  const cleanIp = (ip: string | undefined): string => {
    if (!ip || ip === '0.0.0.0' || ip === '::') return '';
    return ip;
  };

  // 1. Active entries from NetworkSettings.Ports (j.ports)
  // Docker lists 0.0.0.0 and :: separately for the same port; merge into one entry with hostIp: ''
  for (const [priv, binds] of Object.entries<any>(j.ports ?? {})) {
    const parsed = parseKey(priv);
    if (!parsed) continue;
    const { containerPort, proto } = parsed;

    const seenForPriv = new Map<number, Set<string>>(); // hostPort -> Set of raw hostIps
    for (const b of binds ?? []) {
      const hp = parseInt(b?.HostPort, 10);
      if (isNaN(hp) || hp < 1 || hp > 65535) continue;
      const rawIp = b?.HostIp ?? '';
      if (!seenForPriv.has(hp)) seenForPriv.set(hp, new Set());
      seenForPriv.get(hp)!.add(rawIp);
    }

    for (const [hp, ipSet] of seenForPriv.entries()) {
      // If ipSet contains wildcard 0.0.0.0, ::, or empty, or multiple wildcard variants, merge to ''
      const hasWildcard = ipSet.has('0.0.0.0') || ipSet.has('::') || ipSet.has('');
      if (hasWildcard) {
        portMap.push({
          hostIp: '',
          hostPort: hp,
          containerPort,
          proto,
          active: true,
        });
      }
      for (const ip of ipSet) {
        if (ip !== '0.0.0.0' && ip !== '::' && ip !== '') {
          portMap.push({
            hostIp: ip,
            hostPort: hp,
            containerPort,
            proto,
            active: true,
          });
        }
      }
    }
  }

  // 2. Configured entries from HostConfig.PortBindings (j.bindings)
  for (const [priv, binds] of Object.entries<any>(j.bindings ?? {})) {
    const parsed = parseKey(priv);
    if (!parsed) continue;
    const { containerPort, proto } = parsed;

    const seenForPriv = new Map<number, Set<string>>();
    for (const b of binds ?? []) {
      if (!b?.HostPort || b.HostPort === '0' || b.HostPort === 0) continue;
      const hp = parseInt(b?.HostPort, 10);
      if (isNaN(hp) || hp < 1 || hp > 65535) continue;
      const rawIp = b?.HostIp ?? '';
      if (!seenForPriv.has(hp)) seenForPriv.set(hp, new Set());
      seenForPriv.get(hp)!.add(rawIp);
    }

    for (const [hp, ipSet] of seenForPriv.entries()) {
      const hasWildcard = ipSet.has('0.0.0.0') || ipSet.has('::') || ipSet.has('');
      if (hasWildcard) {
        const normalizedIp = '';
        const existsActive = portMap.some(
          e => e.active && e.hostIp === normalizedIp && e.hostPort === hp && e.containerPort === containerPort && e.proto === proto
        );
        if (!existsActive) {
          portMap.push({
            hostIp: normalizedIp,
            hostPort: hp,
            containerPort,
            proto,
            active: false,
          });
        }
      }
      for (const ip of ipSet) {
        if (ip !== '0.0.0.0' && ip !== '::' && ip !== '') {
          const existsActive = portMap.some(
            e => e.active && e.hostIp === ip && e.hostPort === hp && e.containerPort === containerPort && e.proto === proto
          );
          if (!existsActive) {
            portMap.push({
              hostIp: ip,
              hostPort: hp,
              containerPort,
              proto,
              active: false,
            });
          }
        }
      }
    }
  }

  const volumes = (j.mounts ?? []).map((m: any) => `${m.Type === 'volume' ? m.Name : m.Source}:${m.Destination}${m.RW === false ? ':ro' : ''}`);
  const state: string = st.Status ?? 'unknown';
  return {
    containerId: String(j.id), name: String(j.name ?? '').replace(/^\//, ''), image: String(j.image ?? ''), imageId: String(j.imageId ?? ''),
    state, statusText: describeState(st), health: st.Health?.Status ?? null,
    exitCode: Number(st.ExitCode ?? 0), oomKilled: Boolean(st.OOMKilled), restartCount: Number(j.restartCount ?? 0),
    restartPolicy: String(j.policy ?? ''),
    startedAt: String(st.StartedAt ?? ''), finishedAt: String(st.FinishedAt ?? ''), createdAt: String(j.created ?? ''),
    ports: [...ports], portMap, volumes, networks: Object.keys(j.networks ?? {}),
    stack: labels['com.docker.compose.project'] ?? null, service: labels['com.docker.compose.service'] ?? null,
    workingDir: labels['com.docker.compose.project.working_dir'] ?? null,
    configFiles: labels['com.docker.compose.project.config_files'] ?? null,
  };
}

function describeState(st: any): string {
  const ago = (iso: string) => {
    const t = Date.parse(iso);
    if (!t || t < 0 || iso.startsWith('0001')) return '';
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return `${Math.floor(s / 86400)}d`;
  };
  switch (st.Status) {
    case 'running': return `up ${ago(st.StartedAt)}`;
    case 'restarting': return `restarting (${st.ExitCode}) ${ago(st.FinishedAt)} ago`;
    case 'exited': return `exited (${st.ExitCode}) ${ago(st.FinishedAt)} ago`;
    default: return String(st.Status ?? 'unknown');
  }
}

export async function stats(s: SshSession): Promise<Map<string, Stat>> {
  const r = await s.exec("docker stats --no-stream --format '{{json .}}'", 40000);
  const m = new Map<string, Stat>();
  if (r.code !== 0) return m;
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as { ID: string; CPUPerc: string; MemUsage: string };
      const [used, limit] = j.MemUsage.split('/');
      m.set(j.ID.slice(0, 12), { cpu: parseFloat(j.CPUPerc) || 0, memBytes: parseBytes(used ?? '0'), memLimit: parseBytes(limit ?? '0') });
    } catch { /* ignore */ }
  }
  return m;
}

export interface DiskInfo { pct: number; used: number; total: number; mount: string }

/** Parse `df -P -B1` output and return the fullest filesystem listed. */
export function parseDf(out: string): DiskInfo | null {
  let worst: DiskInfo | null = null;
  for (const line of out.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6) continue;
    const used = Number(f[2]), avail = Number(f[3]);
    if (!Number.isFinite(used) || !Number.isFinite(avail) || used + avail <= 0) continue;
    const d: DiskInfo = { pct: Math.round((used / (used + avail)) * 100), used, total: used + avail, mount: f.slice(5).join(' ') };
    if (!worst || d.pct > worst.pct) worst = d;
  }
  return worst;
}

/** Fullest of / and the Docker data directory (they are often the same filesystem). */
export async function hostDisk(s: SshSession, rootDir?: string | null): Promise<DiskInfo | null> {
  const paths = ['/'];
  if (rootDir && rootDir !== '/' && /^\/[A-Za-z0-9_./-]*$/.test(rootDir)) paths.push(rootDir);
  const r = await s.exec(`df -P -B1 ${paths.map(sq).join(' ')} 2>/dev/null`, 15000); // exit code is non-zero when a path is unreadable, the rows we got are still valid
  return parseDf(r.stdout);
}

export interface DockerDf { images: number; imagesReclaimable: number; containers: number; volumes: number; volumesReclaimable: number; buildCache: number; buildCacheReclaimable: number }

export function parseDockerDf(out: string): DockerDf | null {
  const r: DockerDf = { images: 0, imagesReclaimable: 0, containers: 0, volumes: 0, volumesReclaimable: 0, buildCache: 0, buildCacheReclaimable: 0 };
  let seen = 0;
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as { Type: string; Size: string; Reclaimable: string };
      const size = parseBytes(String(j.Size ?? '0B')), rec = parseBytes(String(j.Reclaimable ?? '0B').split(' ')[0] ?? '0B');
      if (j.Type === 'Images') { r.images = size; r.imagesReclaimable = rec; seen++; }
      else if (j.Type === 'Containers') { r.containers = size; seen++; }
      else if (j.Type === 'Local Volumes') { r.volumes = size; r.volumesReclaimable = rec; seen++; }
      else if (j.Type === 'Build Cache') { r.buildCache = size; r.buildCacheReclaimable = rec; seen++; }
    } catch { /* skip */ }
  }
  return seen ? r : null;
}

/** Every Docker network on the host, for the Networks page. Same xargs pattern as listContainers. */
export async function listNetworks(s: SshSession): Promise<NetworkSnapshot[]> {
  const r = await s.exec('docker network ls -q | xargs -r docker network inspect', 60000);
  if (r.code !== 0) throw new Error((r.stderr || 'docker network inspect failed').trim().slice(0, 300));
  try { return parseNetworks(JSON.parse(r.stdout || '[]')); } catch { return []; }
}

export async function dockerDf(s: SshSession): Promise<DockerDf | null> {
  const r = await s.exec("docker system df --format '{{json .}}'", 60000);
  return r.code === 0 ? parseDockerDf(r.stdout) : null;
}

export async function hostLoad(s: SshSession): Promise<{ cpu: number; mem: number } | null> {
  const r = await s.exec("cat /proc/loadavg; nproc; awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{print t, a}' /proc/meminfo", 15000);
  if (r.code !== 0) return null;
  const [la, np, mem] = r.stdout.trim().split('\n');
  const load1 = parseFloat((la ?? '').split(' ')[0] ?? '0');
  const cores = parseInt(np ?? '1', 10) || 1;
  const [t, a] = (mem ?? '').split(' ').map(Number);
  if (!t) return null;
  return { cpu: Math.min(100, Math.round((load1 / cores) * 100)), mem: Math.round(((t - (a ?? 0)) / t) * 100) };
}

export function assertId(id: string): string {
  if (!CONTAINER_ID_RE.test(id)) throw new Error('invalid container id');
  return id;
}

export async function containerAction(s: SshSession, id: string, action: 'start' | 'stop' | 'restart'): Promise<void> {
  assertId(id);
  const flag = action === 'start' ? '' : '-t 30 ';
  const r = await s.exec(`docker ${action} ${flag}${id}`, 90000);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 400));
}

export async function inspectRaw(s: SshSession, ref: string): Promise<any> {
  const r = await s.exec(`docker inspect ${sq(ref)}`, 20000);
  if (r.code !== 0) throw new Error((r.stderr || 'inspect failed').trim().slice(0, 300));
  return (JSON.parse(r.stdout) as any[])[0];
}

export async function logs(s: SshSession, id: string, tail: number): Promise<string> {
  assertId(id);
  const r = await s.exec(`docker logs --tail ${Math.min(Math.max(tail, 1), 2000)} --timestamps ${id} 2>&1`, 30000);
  return r.stdout;
}

export function logStream(s: SshSession, id: string, tail: number, onData: (c: string) => void, onClose: () => void): Promise<StreamHandle> {
  assertId(id);
  return s.stream(`docker logs -f --tail ${Math.min(Math.max(tail, 0), 500)} --timestamps ${id} 2>&1`, onData, () => onClose());
}

export function eventsStream(s: SshSession, sinceSec: number, onEvent: (e: DockerEvent) => void, onClose: (err?: Error) => void): Promise<StreamHandle> {
  let buf = '';
  const cmd = `docker events --filter type=container --since ${Math.floor(sinceSec)} --format '{{json .}}'`;
  return s.stream(cmd, chunk => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      try {
        const j = JSON.parse(line);
        const a = j.Actor?.Attributes ?? {};
        const raw = String(j.status ?? j.Action ?? '');
        const colon = raw.indexOf(':');
        onEvent({
          time: Number(j.time ?? Date.now() / 1000), action: (colon < 0 ? raw : raw.slice(0, colon)).trim(), detail: colon < 0 ? '' : raw.slice(colon + 1).trim(), id: String(j.id ?? j.Actor?.ID ?? ''),
          name: String(a.name ?? ''), exitCode: a.exitCode !== undefined ? Number(a.exitCode) : undefined, signal: a.signal, image: a.image,
        });
      } catch { /* ignore */ }
    }
  }, (_code, err) => onClose(err));
}

export function composeCmd(binary: string | null): string {
  return binary === 'v1-standalone' ? 'docker-compose' : 'docker compose';
}
