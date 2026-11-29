/**
 * Docker networks, read with `docker network inspect`.
 *
 * The Networks page shows one row per network with the fields below; nothing here talks to ssh or
 * the database, so the parsing is unit tested on its own (api/test/networks.test.ts).
 */
export interface NetworkSubnet {
  subnet: string;
  gateway: string | null;
}

export interface NetworkSnapshot {
  /** Docker network id (the long hash). Falls back to the name when Docker does not report one. */
  id: string;
  name: string;
  /** bridge, overlay, host, null, macvlan, ipvlan … */
  driver: string;
  /** local, swarm or global. */
  scope: string;
  created: string | null;
  /** One entry per address pool; a macvlan network can have several. */
  subnets: NetworkSubnet[];
  internal: boolean;
  attachable: boolean;
  ingress: boolean;
  ipv6: boolean;
  /** Set by Compose (`com.docker.compose.project`); the stack that owns the network. */
  composeProject: string | null;
}

/** Networks Docker creates itself. They are shown on the page, marked as defaults. */
export const DEFAULT_NETWORKS = ['bridge', 'host', 'none', 'ingress'];

export function isDefaultNetwork(name: string): boolean {
  return DEFAULT_NETWORKS.includes(name);
}

/**
 * Normalizes the output of `docker network inspect` (an array of objects).
 * Unknown or malformed entries are skipped; missing fields get a safe default.
 * Custom networks sort first, then the defaults, each group by name.
 */
export function parseNetworks(raw: unknown): NetworkSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: NetworkSnapshot[] = [];
  for (const item of raw as Record<string, any>[]) {
    const name = typeof item?.Name === 'string' ? item.Name.trim() : '';
    if (!name) continue;
    const pool = Array.isArray(item?.IPAM?.Config) ? item.IPAM.Config : [];
    const subnets: NetworkSubnet[] = [];
    for (const c of pool as Record<string, any>[]) {
      if (!c || typeof c.Subnet !== 'string' || !c.Subnet) continue;
      subnets.push({ subnet: c.Subnet, gateway: typeof c.Gateway === 'string' && c.Gateway ? c.Gateway : null });
    }
    const labels = item?.Labels && typeof item.Labels === 'object' ? (item.Labels as Record<string, unknown>) : {};
    const project = labels['com.docker.compose.project'];
    out.push({
      id: typeof item?.Id === 'string' && item.Id ? item.Id : name,
      name,
      driver: typeof item?.Driver === 'string' && item.Driver ? item.Driver : 'unknown',
      scope: typeof item?.Scope === 'string' && item.Scope ? item.Scope : 'local',
      created: typeof item?.Created === 'string' && item.Created ? item.Created : null,
      subnets,
      internal: item?.Internal === true,
      attachable: item?.Attachable === true,
      ingress: item?.Ingress === true,
      ipv6: item?.EnableIPv6 === true,
      composeProject: typeof project === 'string' && project ? project : null,
    });
  }
  return out.sort((a, b) => Number(isDefaultNetwork(a.name)) - Number(isDefaultNetwork(b.name)) || a.name.localeCompare(b.name));
}

/** "172.18.0.0/16" for one pool, "172.18.0.0/16, fd00::/64" for several, "-" when Docker reports none. */
export function subnetLabel(subnets: NetworkSubnet[]): string {
  return subnets.length ? subnets.map(s => s.subnet).join(', ') : '-';
}

/** The first gateway Docker reports, or "-". */
export function gatewayLabel(subnets: NetworkSubnet[]): string {
  const gw = subnets.find(s => s.gateway)?.gateway;
  return gw ?? '-';
}
