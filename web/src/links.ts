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
