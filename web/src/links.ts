/** Open the Stacks page focused on one stack on one host. Names repeat across hosts. */
export const stackPath = (hostId: string, name: string): string => `/stacks?${new URLSearchParams({ host: hostId, stack: name }).toString()}`;

/**
 * Where the "update available" rows send the user.
 *
 * A container that belongs to a compose project is pulled and recreated through its stack ("Stack members
 * update through the stack, never one by one"), so those rows open the Stacks page focused on that stack.
 * The host comes along because stack names repeat across hosts and the page filters by host.
 *
 * A container with no compose project is updated on its own, through Update on the container row, so it
 * opens the Containers page already filtered to the updates of that host.
 */
export interface UpdateTarget {
  hostId: string;
  stack: string | null;
}

export function updatePath(c: UpdateTarget): string {
  const host = encodeURIComponent(c.hostId);
  return c.stack ? `/stacks?host=${host}&stack=${encodeURIComponent(c.stack)}` : `/containers?state=updates&host=${host}`;
}

/** The footer link under the update list: the page that holds the complete list, and the words for it. */
export function updatesFooter(list: UpdateTarget[]): { to: string; label: (total: number) => string } {
  if (list.some(c => !c.stack)) return { to: '/containers?state=updates', label: t => (t > 8 ? `All ${t} updates` : 'Open in Containers') };
  return { to: '/stacks', label: t => (t > 8 ? `All ${t} updates` : 'Open in Stacks') };
}

export interface IncidentLinkTarget {
  type: string;
  target: string;
  hostId: string | null;
  stack: string | null;
}

/** Where an incident row leads: the affected stack, container, host or Kubernetes view. */
export function incidentPath(i: IncidentLinkTarget): string | null {
  if (!i.hostId) return null;
  const host = encodeURIComponent(i.hostId);
  if (i.type === 'Stack down' || i.type === 'Stack degraded') {
    const stack = i.stack || i.target;
    return stack ? stackPath(i.hostId, stack) : `/stacks?${new URLSearchParams({ host: i.hostId, status: 'attention' }).toString()}`;
  }
  if (i.type === 'Host unreachable' || i.type === 'Disk almost full') return `/hosts/${host}`;
  if (i.type === 'Node not ready' || i.type === 'Node under pressure') return `/clusters/${host}`;
  if (i.type === 'Workload down' || i.type === 'Workload degraded' || i.type === 'Pod failing') {
    const params = new URLSearchParams({ host: i.hostId });
    if (i.type === 'Workload down' || i.type === 'Workload degraded') params.set('problems', '1');
    if (i.stack) params.set('ns', i.stack);
    const name = i.target.includes('/') ? i.target.slice(i.target.indexOf('/') + 1) : i.target;
    if (name) params.set('q', name);
    return `/workloads?${params.toString()}`;
  }
  if (i.type === 'Container stopped' || i.type === 'Restart loop' || i.type === 'Unhealthy') {
    return `/containers?${new URLSearchParams({ host: i.hostId, q: i.target }).toString()}`;
  }
  return null;
}
