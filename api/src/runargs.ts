/* Rebuild `docker create` arguments from `docker inspect` output (container + its image).
   Only values that differ from the image defaults are passed, so a recreated container picks up
   new image defaults (entrypoint, env, labels) instead of freezing the old ones. */
import { sq } from './util.js';

export class UnsupportedConfig extends Error {}

const eq = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function unsupportedReasons(c: any): string[] {
  const hc = c.HostConfig ?? {};
  const r: string[] = [];
  if (hc.Links?.length) r.push('legacy links');
  if (hc.VolumesFrom?.length) r.push('volumes-from');
  if (String(hc.NetworkMode ?? '').startsWith('container:')) r.push('shared network namespace (container:)');
  if (hc.DeviceRequests?.length) r.push('GPU/device requests');
  if (hc.Runtime && hc.Runtime !== 'runc') r.push(`runtime ${hc.Runtime}`);
  if (hc.UsernsMode) r.push('userns mode');
  if (hc.CgroupnsMode === 'host') r.push('host cgroup namespace');
  const anonHashed = (c.Mounts ?? []).filter((m: any) => m.Type === 'volume' && /^[a-f0-9]{64}$/.test(m.Name ?? ''));
  if (anonHashed.length) r.push('anonymous volumes (data would be orphaned)');
  return r;
}

export function buildCreateArgs(c: any, img: any, name: string): string[] {
  const reasons = unsupportedReasons(c);
  if (reasons.length) throw new UnsupportedConfig(`Cannot safely recreate: ${reasons.join(', ')}`);
  const cfg = c.Config ?? {}, hc = c.HostConfig ?? {}, icfg = img?.Config ?? {};
  const a: string[] = ['--name', name];

  if (cfg.Hostname && !String(c.Id).startsWith(cfg.Hostname)) a.push('--hostname', cfg.Hostname);
  if (cfg.Domainname) a.push('--domainname', cfg.Domainname);
  if (cfg.User && cfg.User !== icfg.User) a.push('--user', cfg.User);
  if (cfg.WorkingDir && cfg.WorkingDir !== icfg.WorkingDir) a.push('--workdir', cfg.WorkingDir);
  if (cfg.Tty) a.push('-t');
  if (cfg.OpenStdin) a.push('-i');
  if (cfg.StopSignal && cfg.StopSignal !== icfg.StopSignal) a.push('--stop-signal', cfg.StopSignal);
  if (cfg.StopTimeout != null && cfg.StopTimeout !== icfg.StopTimeout) a.push('--stop-timeout', String(cfg.StopTimeout));

  const imgEnv = new Set<string>(icfg.Env ?? []);
  for (const e of cfg.Env ?? []) if (!imgEnv.has(e)) a.push('-e', e);
  const imgLabels = icfg.Labels ?? {};
  for (const [k, v] of Object.entries<string>(cfg.Labels ?? {})) if (imgLabels[k] !== v) a.push('-l', `${k}=${v}`);

  for (const [priv, binds] of Object.entries<any>(hc.PortBindings ?? {})) {
    for (const b of binds ?? []) {
      const host = b.HostIp ? `${b.HostIp}:${b.HostPort}` : b.HostPort;
      a.push('-p', host ? `${host}:${priv}` : priv);
    }
  }
  for (const b of hc.Binds ?? []) a.push('-v', b);
  for (const m of c.Mounts ?? []) {
    if (m.Type === 'volume' && !(hc.Binds ?? []).some((b: string) => b.endsWith(`:${m.Destination}`) || b.includes(`:${m.Destination}:`))) {
      a.push('-v', `${m.Name}:${m.Destination}${m.RW === false ? ':ro' : ''}`);
    }
  }
  for (const [p, o] of Object.entries<string>(hc.Tmpfs ?? {})) a.push('--tmpfs', o ? `${p}:${o}` : p);

  const pol = hc.RestartPolicy;
  if (pol?.Name) a.push('--restart', pol.Name === 'on-failure' && pol.MaximumRetryCount ? `on-failure:${pol.MaximumRetryCount}` : pol.Name);

  const nm = hc.NetworkMode && hc.NetworkMode !== 'default' ? hc.NetworkMode : 'bridge';
  a.push('--network', nm);
  const nets: Record<string, any> = c.NetworkSettings?.Networks ?? {};
  const first = Object.keys(nets)[0];
  if (first && nets[first]?.Aliases?.length) {
    for (const al of nets[first].Aliases) if (!String(c.Id).startsWith(al) && al !== cfg.Hostname) a.push('--network-alias', al);
  }
  if (hc.Privileged) a.push('--privileged');
  for (const x of hc.CapAdd ?? []) a.push('--cap-add', x);
  for (const x of hc.CapDrop ?? []) a.push('--cap-drop', x);
  for (const d of hc.Devices ?? []) a.push('--device', `${d.PathOnHost}:${d.PathInContainer}:${d.CgroupPermissions}`);
  for (const x of hc.Dns ?? []) a.push('--dns', x);
  for (const x of hc.DnsSearch ?? []) a.push('--dns-search', x);
  for (const x of hc.ExtraHosts ?? []) a.push('--add-host', x);
  for (const x of hc.GroupAdd ?? []) a.push('--group-add', x);
  for (const x of hc.SecurityOpt ?? []) a.push('--security-opt', x);
  for (const [k, v] of Object.entries<string>(hc.Sysctls ?? {})) a.push('--sysctl', `${k}=${v}`);
  for (const u of hc.Ulimits ?? []) a.push('--ulimit', `${u.Name}=${u.Soft}:${u.Hard}`);
  if (hc.Memory > 0) a.push('--memory', String(hc.Memory));
  if (hc.MemoryReservation > 0) a.push('--memory-reservation', String(hc.MemoryReservation));
  if (hc.NanoCpus > 0) a.push('--cpus', String(hc.NanoCpus / 1e9));
  if (hc.CpuShares > 0 && hc.CpuShares !== 1024) a.push('--cpu-shares', String(hc.CpuShares));
  if (hc.ShmSize > 0 && hc.ShmSize !== 67108864) a.push('--shm-size', String(hc.ShmSize));
  if (hc.PidMode) a.push('--pid', hc.PidMode);
  if (hc.IpcMode && hc.IpcMode !== 'private' && hc.IpcMode !== 'shareable') a.push('--ipc', hc.IpcMode);
  if (hc.ReadonlyRootfs) a.push('--read-only');
  if (hc.Init) a.push('--init');
  if (hc.LogConfig?.Type && hc.LogConfig.Type !== 'json-file') a.push('--log-driver', hc.LogConfig.Type);
  for (const [k, v] of Object.entries<string>(hc.LogConfig?.Config ?? {})) a.push('--log-opt', `${k}=${v}`);

  if (!eq(cfg.Entrypoint, icfg.Entrypoint)) {
    const ep: string[] = cfg.Entrypoint ?? [];
    a.push('--entrypoint', ep.length ? ep[0]! : '');
    a.push('__IMAGE__', ...ep.slice(1), ...(cfg.Cmd ?? []));
    return a;
  }
  a.push('__IMAGE__');
  if (!eq(cfg.Cmd, icfg.Cmd)) a.push(...(cfg.Cmd ?? []));
  return a;
}

export function renderCreate(args: string[], image: string): string {
  return 'docker create ' + args.map(x => x === '__IMAGE__' ? sq(image) : sq(x)).join(' ');
}

/** Extra networks beyond the primary one (connected after create). */
export function extraNetworks(c: any): { name: string; aliases: string[] }[] {
  const nets: Record<string, any> = c.NetworkSettings?.Networks ?? {};
  const keys = Object.keys(nets);
  const primary = c.HostConfig?.NetworkMode && c.HostConfig.NetworkMode !== 'default' ? c.HostConfig.NetworkMode : 'bridge';
  return keys.filter(k => k !== primary).map(k => ({ name: k, aliases: (nets[k]?.Aliases ?? []).filter((x: string) => !String(c.Id).startsWith(x)) }));
}
