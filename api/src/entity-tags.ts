import type { DB } from './db.js';
import { parseTags } from './tags.js';

/** Entity kinds that can carry tags. Hosts and Kubernetes clusters keep their tags in hosts.tags. */
export const ENTITY_TAG_KINDS = ['stack', 'container', 'workload', 'backup_plan', 'backup_target', 'backup_snapshot'] as const;
export type EntityTagKind = (typeof ENTITY_TAG_KINDS)[number];

const SEGMENT = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,252}';
const TWO_SEGMENTS = new RegExp(`^${SEGMENT}/${SEGMENT}$`);
const WORKLOAD_ID = new RegExp(`^${SEGMENT}/${SEGMENT}/(Deployment|StatefulSet|DaemonSet)/${SEGMENT}$`);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BACKUP_KINDS = new Set<EntityTagKind>(['backup_plan', 'backup_target', 'backup_snapshot']);

/** Stable IDs match the note targets: hostId/stack, hostId/container and hostId/ns/Kind/name. */
export function validEntityTagId(kind: EntityTagKind, id: string): boolean {
  if (typeof id !== 'string' || id.length > 1024) return false;
  if (kind === 'stack' || kind === 'container') return TWO_SEGMENTS.test(id);
  if (kind === 'workload') return WORKLOAD_ID.test(id);
  if (BACKUP_KINDS.has(kind)) return UUID_RE.test(id);
  return false;
}

export function tagsByKind(db: DB, kind: EntityTagKind): Map<string, string[]> {
  const rows = db.prepare('SELECT entity_id, tags FROM entity_tags WHERE entity_kind = ?').all(kind) as { entity_id: string; tags: string }[];
  return new Map(rows.map(r => [r.entity_id, parseTags(r.tags)]));
}

export function getEntityTags(db: DB, kind: EntityTagKind, id: string): string[] {
  const row = db.prepare('SELECT tags FROM entity_tags WHERE entity_kind = ? AND entity_id = ?').get(kind, id) as { tags: string } | undefined;
  return parseTags(row?.tags);
}

export function setEntityTags(db: DB, kind: EntityTagKind, id: string, tags: string[]): string[] {
  if (!tags.length) {
    db.prepare('DELETE FROM entity_tags WHERE entity_kind = ? AND entity_id = ?').run(kind, id);
    return [];
  }
  db.prepare(`INSERT INTO entity_tags(entity_kind, entity_id, tags, updated_at) VALUES(?,?,?,?)
    ON CONFLICT(entity_kind, entity_id) DO UPDATE SET tags = excluded.tags, updated_at = excluded.updated_at`)
    .run(kind, id, JSON.stringify(tags), Date.now());
  return tags;
}

/** Remove the tag row for one entity (used when a backup plan, target or snapshot is deleted). */
export function deleteEntityTag(db: DB, kind: EntityTagKind, id: string): number {
  return db.prepare('DELETE FROM entity_tags WHERE entity_kind = ? AND entity_id = ?').run(kind, id).changes;
}

/** Tags for a host's stacks, containers and workloads go with the host. */
export function deleteEntityTagsForHost(db: DB, hostId: string): number {
  const prefix = `${hostId}/`;
  return db.prepare(`DELETE FROM entity_tags WHERE entity_kind IN ('stack', 'container', 'workload')
    AND substr(entity_id, 1, length(?)) = ?`).run(prefix, prefix).changes;
}

/** Audit context for a tag edit: the host (when it still exists) and a readable target name. */
export function entityTagTarget(db: DB, kind: EntityTagKind, id: string): { hostId: string | null; target: string; label: string } {
  if (kind === 'backup_plan') {
    const row = db.prepare('SELECT name FROM backup_plans WHERE id = ?').get(id) as { name: string } | undefined;
    const name = row?.name ?? id;
    return { hostId: null, target: name, label: `backup plan ${name}` };
  }
  if (kind === 'backup_target') {
    const row = db.prepare('SELECT name FROM backup_targets WHERE id = ?').get(id) as { name: string } | undefined;
    const name = row?.name ?? id;
    return { hostId: null, target: name, label: `backup target ${name}` };
  }
  if (kind === 'backup_snapshot') {
    const row = db.prepare('SELECT source_name, host_id FROM backup_snapshots WHERE id = ?').get(id) as { source_name: string; host_id: string } | undefined;
    const name = row?.source_name ?? id;
    const hostId = row?.host_id && db.prepare('SELECT 1 FROM hosts WHERE id = ?').get(row.host_id) ? row.host_id : null;
    return { hostId, target: name, label: `backup snapshot ${name}` };
  }
  const parts = id.split('/');
  const hostId = parts[0] && (db.prepare('SELECT 1 FROM hosts WHERE id = ?').get(parts[0])) ? parts[0] : null;
  if (kind === 'workload') {
    const ns = parts[1] ?? '';
    const workloadKind = parts[2] ?? '';
    const name = parts[3] ?? id;
    return { hostId, target: name, label: `${workloadKind} ${ns}/${name}` };
  }
  const name = parts[1] ?? id;
  return { hostId, target: name, label: `${kind} ${name}` };
}
