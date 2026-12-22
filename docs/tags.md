# Tags: hosts, stacks, containers, workloads and backups

Tags group and filter the things you manage. Hosts and Kubernetes clusters have had tags since early
releases; stacks, containers, Kubernetes workloads, backup plans, targets and snapshots can be tagged
too.

[Back to the README](../README.md)

## Where to edit tags

- **Hosts and Kubernetes clusters:** **Add host** / **Edit host** has a comma-separated **Tags** field.
- **Stacks:** each stack card shows its tags and has a **Tags** button in its actions.
- **Containers:** each container row and the container detail panel show tags; use the **Tags** button in the container detail panel to edit them.
- **Kubernetes workloads:** each workload row has a **Tags** button next to **Notes**, on both the
  cluster page and the Workloads page.
- **Backups:** backup plans, targets and snapshots each have a **Tags** button in their row; plan and
  target dialogs also accept tags when creating or editing.

The tag editor accepts a comma-separated list. Existing tags from hosts, stacks, containers, workloads
and backups are offered as one-click suggestions. Tags are:

- lowercase letters, digits, dot, dash, underscore or colon;
- at most 24 characters each, at most 8 tags per item;
- stored per entity, so editing a stack's tags does not change its containers' tags.

## Filtering

- **Hosts** and **Clusters** have the existing host tag filter.
- **Stacks** have a **stack tags** filter; **Containers** have a **container tags** filter; the
  **Workloads** page and each cluster page have a **workload tags** filter.
- The selected entity tag is kept in the URL as `?itemTag=` and combines with the host, status,
  namespace and search filters. The existing `?tag=` host tag filter is unchanged.
- The filter options come from the tags currently known in the browser; a tag whose last use was
  removed disappears from the dropdown.

## Suggested role tags for containers

The container tag editor suggests one role tag from the container name, image and compose service:

| Suggested tag | Examples |
|---|---|
| `db` | postgres, mysql, mariadb, mongo, clickhouse, `*-db` |
| `cache` | redis, valkey, memcached |
| `proxy` | nginx, traefik, caddy, haproxy, cloudflared |
| `media` | jellyfin, plex, sonarr, radarr, immich, navidrome |
| `monitoring` | prometheus, grafana, loki, exporters |
| `auth` | authelia, authentik, keycloak, vaultwarden |
| `storage` | filebrowser, minio, nextcloud, syncthing |
| `network` | pihole, adguard, wireguard, tailscale |
| `worker` | workers, runners, queue consumers |
| `app` | anything that does not match a role above |

The suggestion is shown in the editor with **Apply suggested tags**, which merges the suggestion with
the existing tags and saves through `PUT /api/tags` in one step. Clicking a suggestion adds it to the
input so you can edit it before pressing **Save tags**. Suggestions are never applied automatically.

## How tags are stored and kept

Tags for stacks, containers, workloads, backup plans, targets and snapshots live in the `entity_tags`
table in the same SQLite database. The target IDs match notes for the first three, so a tag follows the
thing it names:

- stack: `<hostId>/<stackName>`
- container: `<hostId>/<containerName>`
- workload: `<hostId>/<namespace>/<Kind>/<name>`
- backup plan, target or snapshot: the entity UUID

Tags survive a container recreate, a stack update or a workload rollout. If a stack, container or
workload disappears temporarily, its tag row is kept so the tags return when the same name appears
again. Removing a host deletes the tags for its stacks, containers and workloads; deleting a backup
plan, target or snapshot (or pruning a snapshot) removes its tag row. Tag edits are written to the
audit log with the actor and the `edit` category.

## Backup tags

Each backup plan, target and snapshot has a **Tags** button and shows its tags as chips; the Plans,
Backups and Targets tabs each have a tag filter using the same `?itemTag=` URL parameter. The
New/Edit plan and Add/Edit target dialogs also include an optional **Tags** field. Tags are independent
per entity (a snapshot does not automatically inherit its plan's tags), and are removed when the plan,
target or snapshot is deleted or pruned by retention.

## API

`PUT /api/tags` sets tags for one entity. It is session-only and needs `x-cm-csrf: 1`, like other
edits.

```bash
curl -s -X PUT http://<HOST>:3100/api/tags \
  -b cookies.txt -H 'content-type: application/json' -H 'x-cm-csrf: 1' \
  -d '{"kind":"stack","id":"<hostId>/media","tags":"prod, media"}'
# {"kind":"stack","id":"<hostId>/media","tags":["prod","media"]}
```

`kind` is `stack`, `container`, `workload`, `backup_plan`, `backup_target` or `backup_snapshot`; `tags` may be a comma-separated string or an array. Backup IDs are UUIDs.
An empty list removes the tags. `GET /api/state` includes `tags` on every stack and container, `GET /api/kube` / `GET /api/kube/:hostId` include `tags` on every workload, and the backup plans, targets and snapshots endpoints include `tags` on each item.

Related: [Hosts](hosts.md), [Stacks and containers](containers-and-stacks.md), [Kubernetes](kubernetes.md), [Backups](backups.md), [HTTP API](api.md).
