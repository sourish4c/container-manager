import crypto from 'node:crypto';
import type { DB } from './db.js';

export interface NoteRow {
  id: string;
  scope: string; // 'global' | 'container' | 'pod' | 'workload' | 'host'
  target_id: string | null;
  title: string;
  content: string;
  tags: string; // JSON array
  pinned: number;
  created_at: number;
  updated_at: number;
}

export interface NoteItem {
  id: string;
  scope: string;
  targetId: string | null;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  /** True when the stack, workload, container or host the note points at is not in the last snapshot. */
  orphaned: boolean;
}

/** Kubernetes kinds a note can hang off; a pod owned by anything else (Job, bare pod) falls back to its host. */
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);

function serializeNote(row: NoteRow): NoteItem {
  let tags: string[] = [];
  try { tags = JSON.parse(row.tags || '[]'); } catch { tags = []; }
  return {
    id: row.id,
    scope: row.scope,
    targetId: row.target_id,
    title: row.title,
    content: row.content,
    tags,
    pinned: row.pinned === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    orphaned: false,
  };
}

export function listNotes(db: DB, filter?: { scope?: string; targetId?: string; q?: string }): NoteItem[] {
  let sql = 'SELECT * FROM notes WHERE 1=1';
  const params: unknown[] = [];
  if (filter?.scope) {
    sql += ' AND scope = ?';
    params.push(filter.scope);
  }
  if (filter?.targetId !== undefined) {
    if (filter.targetId === null) {
      sql += ' AND target_id IS NULL';
    } else {
      sql += ' AND target_id = ?';
      params.push(filter.targetId);
    }
  }
  if (filter?.q) {
    sql += ' AND (title LIKE ? OR content LIKE ? OR tags LIKE ?)';
    params.push(`%${filter.q}%`, `%${filter.q}%`, `%${filter.q}%`);
  }
  sql += ' ORDER BY pinned DESC, updated_at DESC';
  const rows = db.prepare(sql).all(...params) as NoteRow[];
  return rows.map(serializeNote);
}

export function getNote(db: DB, id: string): NoteItem | null {
  const row = db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as NoteRow | undefined;
  return row ? serializeNote(row) : null;
}

export function createNote(db: DB, data: { scope: string; targetId?: string | null; title: string; content?: string; tags?: string[]; pinned?: boolean }): NoteItem {
  const id = crypto.randomUUID();
  const now = Date.now();
  const scope = data.scope || 'global';
  const targetId = data.targetId || null;
  const title = (data.title || 'Untitled').trim().slice(0, 150);
  const content = data.content || '';
  const tagsJson = JSON.stringify(data.tags || []);
  const pinned = data.pinned ? 1 : 0;

  db.prepare(`
    INSERT INTO notes (id, scope, target_id, title, content, tags, pinned, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, scope, targetId, title, content, tagsJson, pinned, now, now);

  return getNote(db, id)!;
}

export function updateNote(db: DB, id: string, data: { title?: string; content?: string; tags?: string[]; pinned?: boolean; scope?: string; targetId?: string | null }): NoteItem | null {
  const cur = db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as NoteRow | undefined;
  if (!cur) return null;

  const now = Date.now();
  const title = data.title !== undefined ? data.title.trim().slice(0, 150) : cur.title;
  const content = data.content !== undefined ? data.content : cur.content;
  const tagsJson = data.tags !== undefined ? JSON.stringify(data.tags) : cur.tags;
  const pinned = data.pinned !== undefined ? (data.pinned ? 1 : 0) : cur.pinned;
  const scope = data.scope !== undefined ? data.scope : cur.scope;
  const targetId = data.targetId !== undefined ? data.targetId : cur.target_id;

  db.prepare(`
    UPDATE notes SET scope = ?, target_id = ?, title = ?, content = ?, tags = ?, pinned = ?, updated_at = ?
    WHERE id = ?
  `).run(scope, targetId, title, content, tagsJson, pinned, now, id);

  return getNote(db, id);
}

export function deleteNote(db: DB, id: string): boolean {
  const r = db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  return r.changes > 0;
}

export const NOTE_SCOPES = ['global', 'host', 'stack', 'workload', 'container'] as const;
export const MAX_NOTE_CHARS = 100_000;

/** Returns a message when a create or update body is not acceptable, otherwise null. Fields left out of an update are not checked. */
export function checkNote(b: { scope?: unknown; targetId?: unknown; title?: unknown; content?: unknown; tags?: unknown }, creating: boolean): string | null {
  if (creating || b.scope !== undefined) {
    if (typeof b.scope !== 'string' || !(NOTE_SCOPES as readonly string[]).includes(b.scope)) return `scope must be one of: ${NOTE_SCOPES.join(', ')}`;
    if (b.scope !== 'global' && (typeof b.targetId !== 'string' || !b.targetId.trim())) return 'targetId is required for a host, stack, workload or container note';
  }
  if (b.targetId !== undefined && b.targetId !== null && (typeof b.targetId !== 'string' || b.targetId.length > 300 || /[\r\n\0]/.test(b.targetId))) return 'targetId must be text';
  if (creating || b.title !== undefined) { if (typeof b.title !== 'string' || !b.title.trim()) return 'Title is required'; }
  if (b.content !== undefined && (typeof b.content !== 'string' || b.content.length > MAX_NOTE_CHARS)) return `content must be text of at most ${MAX_NOTE_CHARS} characters`;
  if (b.tags !== undefined && (!Array.isArray(b.tags) || b.tags.length > 20 || b.tags.some(t => typeof t !== 'string' || t.length > 40))) return 'tags must be up to 20 short strings';
  return null;
}

/* ---- targets and orphans ---- */

/**
 * Every target that still exists in the last polled snapshot, as `scope:targetId`.
 * A note whose key is absent points at a stack, workload, container or host that is gone.
 */
export function liveTargets(db: DB): Set<string> {
  const live = new Set<string>();
  for (const r of db.prepare('SELECT id FROM hosts').all() as { id: string }[]) live.add(`host:${r.id}`);
  for (const r of db.prepare('SELECT host_id, name FROM containers').all() as { host_id: string; name: string }[]) live.add(`container:${r.host_id}/${r.name}`);
  for (const r of db.prepare("SELECT DISTINCT host_id, stack FROM containers WHERE stack IS NOT NULL AND stack <> ''").all() as { host_id: string; stack: string }[]) live.add(`stack:${r.host_id}/${r.stack}`);
  for (const r of db.prepare('SELECT host_id, ns, kind, name FROM kube_workloads').all() as { host_id: string; ns: string; kind: string; name: string }[]) live.add(`workload:${r.host_id}/${r.ns}/${r.kind}/${r.name}`);
  return live;
}

/** Flags notes whose target is gone. Global notes are never orphaned. */
export function markOrphans(db: DB, notes: NoteItem[]): NoteItem[] {
  const live = liveTargets(db);
  return notes.map(n => (n.scope === 'global' ? n : { ...n, orphaned: !live.has(`${n.scope}:${n.targetId ?? ''}`) }));
}

/** Removes the notes that belong to a host (its own, its stacks, workloads and containers). */
export function deleteNotesForHost(db: DB, hostId: string): number {
  const own = db.prepare("DELETE FROM notes WHERE scope = 'host' AND target_id = ?").run(hostId);
  const scoped = db.prepare("DELETE FROM notes WHERE scope IN ('stack', 'workload', 'container') AND target_id LIKE ?").run(`${hostId}/%`);
  return own.changes + scoped.changes;
}

/* ---- migration from the old per-container and per-pod notes ---- */

function movedFrom(scope: string, target: string): string {
  return `Moved from ${scope} ${target} when notes became per stack, workload and host.\n\n`;
}

/**
 * Re-anchors notes written before v0.18.1: a pod note becomes a workload note when the pod has a
 * controller, a container note becomes a stack note when the container belongs to a stack. Notes
 * that cannot move up (bare pod, standalone container) are retargeted to the host for a pod or kept
 * on the container. Idempotent: a moved row no longer matches the scopes scanned here.
 */
export function migrateNoteScopes(db: DB): number {
  const rows = db.prepare("SELECT * FROM notes WHERE scope IN ('pod', 'container')").all() as NoteRow[];
  const update = db.prepare('UPDATE notes SET scope = ?, target_id = ?, content = ? WHERE id = ?');
  const moved = db.transaction(() => {
    let n = 0;
    for (const r of rows) {
      const target = r.target_id ?? '';
      const parts = target.split('/');
      const hostId = parts[0];
      if (!hostId) continue;
      let scope = r.scope;
      let next = target;
      if (r.scope === 'pod') {
        const pod = parts.length === 3
          ? db.prepare('SELECT owner, owner_kind FROM kube_pods WHERE host_id = ? AND ns = ? AND name = ?').get(hostId, parts[1], parts[2]) as { owner: string | null; owner_kind: string | null } | undefined
          : undefined;
        if (pod?.owner && pod.owner_kind && WORKLOAD_KINDS.has(pod.owner_kind)) {
          scope = 'workload';
          next = `${hostId}/${parts[1]}/${pod.owner_kind}/${pod.owner}`;
        } else {
          scope = 'host';
          next = hostId;
        }
      } else if (parts.length >= 2) {
        const c = db.prepare('SELECT stack FROM containers WHERE host_id = ? AND name = ?').get(hostId, parts.slice(1).join('/')) as { stack: string | null } | undefined;
        if (!c?.stack) continue; // standalone container keeps its own scope
        scope = 'stack';
        next = `${hostId}/${c.stack}`;
      }
      if (scope === r.scope) continue;
      update.run(scope, next, movedFrom(r.scope, target) + r.content, r.id);
      n++;
    }
    return n;
  })();
  return moved;
}
