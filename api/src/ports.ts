import type { PortBinding } from './docker.js';

export interface ContainerInfo {
  id: string;
  name: string;
  stack: string | null;
  state: string;
}

export interface PortEntry {
  proto: 'tcp' | 'udp' | 'sctp';
  hostPort: number;
  hostIp: string;
  container: ContainerInfo;
  containerPort: number;
  active: boolean;
}

export interface Conflict {
  hostId: string;
  proto: 'tcp' | 'udp' | 'sctp';
  hostPort: number;
  kind: 'will-fail-to-start' | 'latent' | 'duplicate-active';
  containers: ContainerInfo[];
  explanation: string;
}


export interface ContainerDbRow {
  id: string;
  host_id: string;
  host_name?: string;
  name: string;
  stack: string | null;
  state: string;
  port_map: string;
}

/**
 * Check if two host IP addresses overlap.
 * An empty string or wildcard (0.0.0.0, ::) overlaps every address.
 * Two different specific addresses (e.g. 127.0.0.1 and 192.168.1.20) do not overlap.
 */
export function ipOverlaps(ip1: string, ip2: string): boolean {
  const isWildcard = (ip: string) => !ip || ip === '0.0.0.0' || ip === '::';
  if (isWildcard(ip1) || isWildcard(ip2)) return true;
  return ip1 === ip2;
}

/**
 * Builds per-host port maps sorted by port, then protocol, then container name.
 */
export function buildPortMap(rows: ContainerDbRow[]): Map<string, { hostName: string; ports: PortEntry[] }> {
  const hosts = new Map<string, { hostName: string; ports: PortEntry[] }>();

  for (const r of rows) {
    if (!hosts.has(r.host_id)) {
      hosts.set(r.host_id, { hostName: r.host_name ?? r.host_id, ports: [] });
    }
    const hostData = hosts.get(r.host_id)!;

    let bindings: PortBinding[] = [];
    try {
      bindings = JSON.parse(r.port_map || '[]');
    } catch {
      bindings = [];
    }

    const container: ContainerInfo = {
      id: r.id,
      name: r.name,
      stack: r.stack,
      state: r.state,
    };

    for (const b of bindings) {
      hostData.ports.push({
        proto: b.proto,
        hostPort: b.hostPort,
        hostIp: b.hostIp,
        container,
        containerPort: b.containerPort,
        active: b.active,
      });
    }
  }

  // Sort each host's ports: port ASC, proto ASC, container name ASC
  for (const h of hosts.values()) {
    h.ports.sort((a, b) => {
      if (a.hostPort !== b.hostPort) return a.hostPort - b.hostPort;
      if (a.proto !== b.proto) return a.proto.localeCompare(b.proto);
      return a.container.name.localeCompare(b.container.name);
    });
  }

  return hosts;
}

/**
 * Find conflicting port entries on a host.
 * Two entries clash when:
 * 1. Same proto and hostPort
 * 2. Host IP addresses overlap
 * 3. Belongs to different containers
 */
export function findConflicts(hostId: string, entries: PortEntry[]): Conflict[] {
  const conflicts: Conflict[] = [];

  // Group by proto:hostPort
  const grouped = new Map<string, PortEntry[]>();
  for (const e of entries) {
    const key = `${e.proto}:${e.hostPort}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(e);
  }

  for (const [key, list] of grouped.entries()) {
    if (list.length < 2) continue;

    // Compare each pair in the group
    const pairClashes: [PortEntry, PortEntry][] = [];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.container.id === b.container.id) continue; // Same container
        if (ipOverlaps(a.hostIp, b.hostIp)) {
          pairClashes.push([a, b]);
        }
      }
    }

    if (pairClashes.length === 0) continue;

    // Distinct containers involved in clashes for this proto:hostPort
    const containerMap = new Map<string, ContainerInfo>();
    let hasActive = false;
    let hasInactive = false;
    let activeCount = 0;

    for (const [a, b] of pairClashes) {
      containerMap.set(a.container.id, a.container);
      containerMap.set(b.container.id, b.container);
    }

    const involvedEntries = list.filter(e => containerMap.has(e.container.id));
    for (const e of involvedEntries) {
      if (e.active) {
        hasActive = true;
        activeCount++;
      } else {
        hasInactive = true;
      }
    }

    const involvedContainers = Array.from(containerMap.values());
    const proto = list[0].proto;
    const hostPort = list[0].hostPort;

    let kind: Conflict['kind'];
    let explanation: string;

    if (hasActive && hasInactive) {
      kind = 'will-fail-to-start';
      const running = involvedEntries.find(e => e.active)?.container.name ?? 'running container';
      const stopped = involvedEntries.find(e => !e.active)?.container.name ?? 'stopped container';
      explanation = `Port ${hostPort}/${proto} is held by running container '${running}'; stopped container '${stopped}' will fail to start.`;
    } else if (!hasActive) {
      kind = 'latent';
      const names = involvedContainers.map(c => `'${c.name}'`).join(' and ');
      explanation = `Port ${hostPort}/${proto} is configured on multiple stopped containers (${names}); whichever starts first will hold the port.`;
    } else {
      kind = 'duplicate-active';
      const names = involvedContainers.map(c => `'${c.name}'`).join(' and ');
      explanation = `Port ${hostPort}/${proto} is reported active on multiple containers (${names}); this may indicate stale inspection data.`;
    }

    conflicts.push({
      hostId,
      proto,
      hostPort,
      kind,
      containers: involvedContainers,
      explanation,
    });
  }

  // Sort conflicts by hostPort ASC, proto ASC
  conflicts.sort((a, b) => {
    if (a.hostPort !== b.hostPort) return a.hostPort - b.hostPort;
    return a.proto.localeCompare(b.proto);
  });

  return conflicts;
}

export interface FreePortsOptions {
  from?: number;
  proto?: 'tcp' | 'udp' | 'sctp';
  count?: number;
  max?: number;
}

export interface FreePortsResult {
  ports: number[];
  note: string;
}

/**
 * Suggest next free ports at or above `from` not used on that host for that protocol.
 */
export function suggestFreePorts(entries: PortEntry[], options: FreePortsOptions = {}): FreePortsResult {
  const from = options.from ?? 8000;
  const proto = options.proto ?? 'tcp';
  const count = options.count ?? 5;
  const max = options.max ?? 65535;

  if (!Number.isInteger(from) || from < 1 || from > 65535) {
    throw new Error('Parameter "from" must be an integer between 1 and 65535.');
  }
  if (!Number.isInteger(count) || count < 1 || count > 20) {
    throw new Error('Parameter "count" must be an integer between 1 and 20.');
  }
  if (!['tcp', 'udp', 'sctp'].includes(proto)) {
    throw new Error('Parameter "proto" must be tcp, udp, or sctp.');
  }

  const used = new Set<number>();
  for (const e of entries) {
    if (e.proto === proto) {
      used.add(e.hostPort);
    }
  }

  const available: number[] = [];
  for (let p = from; p <= max && available.length < count; p++) {
    if (!used.has(p)) {
      available.push(p);
    }
  }

  return {
    ports: available,
    note: 'Only container-managed ports known to Container Manager are checked. Other host services (systemd, ssh, etc.) are not checked.',
  };
}
