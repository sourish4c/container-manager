# Ports, networks and the list views

The fleet-wide port map with its conflict detection and free-port finder, the Docker networks per host, and how paging, columns and stack links behave in the tables.

[Back to the README](../README.md)

## Ports in use

The **Ports** page (`#/ports`) gives a fleet-wide overview of host port bindings across all Docker hosts:

- Lists all published ports for running containers and configured port bindings for stopped containers.
- Merges the IPv4 (`0.0.0.0`) and IPv6 (`::`) bindings of one port into a single row ("all interfaces"); bindings to a specific address are shown with that address.
- **Conflict analysis**: a conflict can only exist between a running and a stopped container, or between stopped ones, because two running containers cannot hold the same port.
  - `will-fail-to-start`: a stopped container is configured for a host port that a running container holds.
  - `latent`: two stopped containers want the same port; whichever starts first wins.
  - `duplicate-active`: two running containers claim one port (stale data; should not happen).
- Click any container tag in the ports table to immediately open its detail panel.
- **Find a free port**: suggests the next free ports at or above a number you choose, for tcp or udp. Only ports used by containers known to Container Manager are checked; other services listening on the host are not.

## Networks

The **Networks** page (`#/networks`) lists the Docker networks of every Docker host, one card per host:

- Per network: name, the Compose project that owns it (a link to that stack), driver (`bridge`, `overlay`, `host`, `null`, `macvlan`, …), scope, the subnet and gateway Docker allocated, flags (`default`, `internal`, `attachable`, `ipv6`, `ingress`), and when it was created. A macvlan or dual-stack network shows every address pool, comma separated.
- **Attached containers** are listed as capsules and open the container panel. Attachments are read from the live container snapshot, not from the network scan, so a container that stops disappears from its network straight away.
- `unused` marks a network with nothing attached. Docker's own `bridge`, `host` and `none` are shown with a `default` flag and are never counted as unused. The Networks page is read-only; use the host's **Clean up** dialog ([host clean-up](hosts.md#cleaning-up-docker-hosts)) to review and remove unused resources, or remove a network explicitly on the host. The app never removes networks from this page.
- **Filters**: host and tag (kept in the URL, like the other pages) and a free-text box that matches the name, driver, scope, subnet, stack or an attached container. Rows per page: 20, 50 or 100, per host card, remembered in `localStorage` like the other lists.
- Networks are rescanned every 5 minutes; the page also shows when the scan ran. Kubernetes clusters are not included, they have no Docker networks.
- Read-only. Creating, connecting and removing networks is done with `docker`/Compose on the host.

## Lists and pagination

The **Containers**, **Stacks** and **Ports** pages feature a client-side rows-per-page selector with options of **20**, **50** and **100** rows (default **20**), and responsive pagination controls. The **Networks** page paginates each host card with the same sizes:

- **What counts as a row**:
  - Containers: one container row.
  - Stacks: one whole stack card (stack members are never split across pages).
  - Ports: port rows paginated separately per host card with a single shared page-size selector, and rows sharing the same protocol and host port are never split across pages.
- **State and URL**: Page size is stored in `localStorage` (`cm-page-size`) across pages and kept in the URL (`?size=...`). On Containers and Stacks the page is in the URL too (`?page=...`), so a filtered view can be bookmarked; on Ports and Networks each host card keeps its own page in component state while its filters stay in the URL.
- **Filter and live updates**: Changing filters, state chips, or search queries resets the view to page 1; real-time background refreshes and server-sent events never reset the page, clamping automatically if the list shrinks.

## Volumes, stack links and host addresses in the tables

- **Volumes column**: the container tables on a host page, the Containers page and each stack card show up to two mounts per container as short labels, and `+N` for the rest. A named volume shows its name, a bind mount shows the last folder of its host path, and an anonymous volume shows the first 12 characters of its id. Hover the cell for the full `source:dest` list. `none` means the container has no mounts.
- **Stack links**: a stack tag in any of those tables, and the `Stack: name` group header on a host page, opens `#/stacks?host=...&stack=...`. The Stacks page then shows only that stack, expanded, with a `Stack: name` chip that clears the filter; the filter resets the page like the other filters. The host comes along because two hosts can run a stack with the same name.
- **Host column**: on the Containers page and in each stack card's member table the host is shown with its SSH address
  under the name in smaller monospace type (`nas-01` / `10.0.0.11`), so the box to reach is on screen without opening the
  host page. A stack card's header shows the same address next to the host name. The address is the one the host was added
  with, which for a kubeconfig host is the address of the API server.
- **Copy the address**: a small copy button next to each address (container tables, stack card headers, the Hosts and
  Clusters lists, the host page and the container panel) puts it on the clipboard and says so in a toast. It is a real
  button with a label, so it works from the keyboard, and it does not open the row or the card it sits in.
- The container panel's **Volumes** tab still has the full list with backup, download and delete.
- **Column widths are fixed**, so a long image name, mount list or wide badge wraps or is shortened instead of squeezing the container name. The table fills the card (collapsing the sidebar gives the extra space to the container column), and scrolls sideways inside its card when the window is too narrow for the columns. A stack card's status and update badges sit in the same columns as the member table below them.

Related: [Stacks and containers](containers-and-stacks.md), [Deploying a new stack](containers-and-stacks.md#deploying-a-new-stack).
