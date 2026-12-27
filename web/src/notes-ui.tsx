import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from './api';
import type { NoteItem } from './types';
import { ErrorNotice, Icon, useConfirm, useToast } from './ui';

export function useNotes(scope?: string, targetId?: string | null) {
  return useQuery({
    queryKey: ['notes', scope, targetId],
    queryFn: () => {
      const sp = new URLSearchParams();
      if (scope) sp.set('scope', scope);
      if (targetId !== undefined && targetId !== null) sp.set('targetId', targetId);
      return api<NoteItem[]>(`/api/notes?${sp.toString()}`);
    },
  });
}

export function NoteEditor({
  note,
  defaultScope = 'global',
  defaultTargetId = null,
  onClose,
  onSaved,
}: {
  note?: NoteItem | null;
  defaultScope?: string;
  defaultTargetId?: string | null;
  onClose?: () => void;
  onSaved?: (n: NoteItem) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [title, setTitle] = useState(note?.title ?? '');
  const [content, setContent] = useState(note?.content ?? '');
  const [tagsInput, setTagsInput] = useState(note?.tags.join(', ') ?? '');
  const [pinned, setPinned] = useState(note?.pinned ?? false);

  const saveMut = useMutation({
    mutationFn: () => {
      const tags = tagsInput
        .split(',')
        .map(t => t.trim())
        .filter(Boolean);
      if (note) {
        return api<NoteItem>(`/api/notes/${note.id}`, {
          method: 'PUT',
          body: { title, content, tags, pinned },
        });
      }
      return api<NoteItem>('/api/notes', {
        method: 'POST',
        body: {
          title,
          content,
          tags,
          pinned,
          scope: defaultScope,
          targetId: defaultTargetId,
        },
      });
    },
    onSuccess: (saved) => {
      toast(note ? 'Note updated' : 'Note created');
      qc.invalidateQueries({ queryKey: ['notes'] });
      onSaved?.(saved);
      onClose?.();
    },
    onError: (err: Error) => toast(err.message),
  });

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-h">
        <h2>{note ? 'Edit note' : 'New note'}</h2>
        <div className="spacer" />
        <button
          type="button"
          className={`chip ${pinned ? 'on' : ''}`}
          onClick={() => setPinned(!pinned)}
          style={{ height: 26, fontSize: 12 }}
        >
          {pinned ? 'Pinned' : 'Pin note'}
        </button>
      </div>
      <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="field" style={{ margin: 0 }}>
          <label htmlFor="note-title">Title</label>
          <input
            id="note-title"
            className="input"
            placeholder="e.g. Production Database Failover Procedure"
            value={title}
            onChange={e => setTitle(e.target.value)}
          />
        </div>

        <div className="field" style={{ margin: 0 }}>
          <label htmlFor="note-content">Content</label>
          <textarea
            id="note-content"
            className="editor"
            placeholder="Operational notes, commands, instructions, or credentials reference..."
            style={{ minHeight: 160, maxHeight: 380, resize: 'vertical' }}
            value={content}
            onChange={e => setContent(e.target.value)}
          />
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 200 }}>
            <input
              className="input"
              placeholder="Tags (comma separated, e.g. runbook, redis, prod)"
              aria-label="Note tags"
              style={{ fontSize: 12.5 }}
              value={tagsInput}
              onChange={e => setTagsInput(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
            {onClose && (
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              disabled={!title.trim() || saveMut.isPending}
              onClick={() => saveMut.mutate()}
            >
              {saveMut.isPending ? 'Saving...' : note ? 'Save changes' : 'Create note'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

const SCOPE_TONE: Record<string, string> = { global: 'plain', host: 'gray', stack: 'blue', workload: 'green', container: 'accent' };

/** What a note hangs off: `stack: plex`, `workload: jellyfin/Deployment/plex`, or `target gone`. */
function NoteTargetBadge({ note }: { note: NoteItem }) {
  const scope = note.scope || 'global';
  const parts = (note.targetId ?? '').split('/');
  const label =
    scope === 'global' || !note.targetId ? 'global'
      : scope === 'stack' ? `stack: ${parts.slice(1).join('/')}`
        : scope === 'workload' ? `workload: ${parts.slice(2).join('/')}`
          : scope === 'container' ? `container: ${parts.slice(1).join('/')}`
            : scope === 'host' ? 'host' : `${scope}: ${note.targetId}`;
  return (
    <>
      <span className={`badge ${SCOPE_TONE[scope] ?? 'gray'}`} style={{ flex: 'none', height: 18, fontSize: 11 }} title={note.targetId ?? ''}>{label}</span>
      {note.orphaned && (
        <span className="badge red" style={{ flex: 'none', height: 18, fontSize: 11 }} title="The stack, workload, container or host this note points at is no longer there. The note is kept until you delete it.">target gone</span>
      )}
    </>
  );
}

export function NoteCard({
  note,
  onEdit,
}: {
  note: NoteItem;
  onEdit?: (n: NoteItem) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();

  const delMut = useMutation({
    mutationFn: () => api(`/api/notes/${note.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast('Note deleted');
      qc.invalidateQueries({ queryKey: ['notes'] });
    },
    onError: (err: Error) => toast(err.message),
  });

  const getScopeBadge = () => <NoteTargetBadge note={note} />;

  return (
    <div className="card note-card" style={{ display: 'flex', flexDirection: 'column' }}>
      <div className="card-h" style={{ padding: '9px 14px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
          {note.pinned && <span className="badge amber" style={{ flex: 'none', height: 18, fontSize: 11 }}>pinned</span>}
          {getScopeBadge()}
          <h2 style={{ fontSize: 13.5, margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {note.title}
          </h2>
        </div>
        <div style={{ display: 'flex', gap: 4, flex: 'none', marginLeft: 8 }}>
          {onEdit && (
            <button className="btn sm icon" onClick={() => onEdit(note)} title="Edit note" aria-label="Edit note">
              <Icon n="gear" s={13} />
            </button>
          )}
          <button
            className="btn sm icon danger"
            disabled={delMut.isPending}
            onClick={async () => {
              if (await confirm({ title: 'Delete note', danger: true, ok: 'Delete', body: <>
                Delete <b>{note.title}</b>? This cannot be undone.
              </> })) delMut.mutate();
            }}
            title="Delete note"
            aria-label="Delete note"
          >
            <Icon n="x" s={13} />
          </button>
        </div>
      </div>

      <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, padding: '12px 14px' }}>
        {note.content && (
          <div
            style={{
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              background: 'var(--sunken)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              padding: '10px 12px',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              fontSize: 12,
              lineHeight: 1.55,
              maxHeight: 220,
              overflowY: 'auto',
              flex: 1,
            }}
          >
            {note.content}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 'auto', paddingTop: 2 }}>
          {note.tags.length > 0 ? (
            <div className="tags">
              {note.tags.map(t => (
                <span key={t} className="tag">
                  #{t}
                </span>
              ))}
            </div>
          ) : (
            <div />
          )}
          <span className="sub" style={{ fontSize: 11, flex: 'none' }}>
            {new Date(note.updatedAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}
          </span>
        </div>
      </div>
    </div>
  );
}

const NOTE_SCOPES = ['all', 'global', 'host', 'stack', 'workload', 'container', 'orphaned'] as const;
type NoteScopeFilter = (typeof NOTE_SCOPES)[number];

export function GlobalNotesPage() {
  const [sp, setSp] = useSearchParams();
  const q = sp.get('q') ?? '';
  const scopeRaw = sp.get('scope');
  const scopeFilter: NoteScopeFilter = NOTE_SCOPES.includes(scopeRaw as NoteScopeFilter) ? (scopeRaw as NoteScopeFilter) : 'all';
  const patchParams = (changes: Record<string, string | undefined>) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(changes)) { if (v) n.set(k, v); else n.delete(k); }
    setSp(n, { replace: true });
  };
  const setQ = (value: string) => patchParams({ q: value });
  const setScopeFilter = (value: NoteScopeFilter) => patchParams({ scope: value === 'all' ? '' : value });
  const [editingNote, setEditingNote] = useState<NoteItem | null | undefined>(undefined);
  const notesQ = useNotes();
  const notes = notesQ.data ?? [];
  const isLoading = notesQ.isLoading;

  const counts = {
    all: notes.length,
    global: notes.filter(n => n.scope === 'global' || !n.scope).length,
    host: notes.filter(n => n.scope === 'host').length,
    stack: notes.filter(n => n.scope === 'stack').length,
    workload: notes.filter(n => n.scope === 'workload').length,
    container: notes.filter(n => n.scope === 'container').length,
    orphaned: notes.filter(n => n.orphaned).length,
  };

  const filtered = notes.filter(n => {
    if (scopeFilter === 'orphaned') { if (!n.orphaned) return false; }
    else if (scopeFilter !== 'all') {
      if (scopeFilter === 'global' && n.scope && n.scope !== 'global') return false;
      if (scopeFilter !== 'global' && n.scope !== scopeFilter) return false;
    }
    if (!q) return true;
    const s = q.toLowerCase();
    return (
      n.title.toLowerCase().includes(s) ||
      n.content.toLowerCase().includes(s) ||
      (n.targetId && n.targetId.toLowerCase().includes(s)) ||
      n.tags.some(t => t.toLowerCase().includes(s))
    );
  });

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Notes & Knowledge</h1>
          <p>Runbooks and reminders, kept where they outlive a container: a stack, a workload, a host or one standalone container.</p>
        </div>
        <div className="spacer" />
        {editingNote === undefined && (
          <button className="btn primary" onClick={() => setEditingNote(null)}>
            <Icon n="plus" s={14} /> New note
          </button>
        )}
      </div>

      {editingNote !== undefined && (
        <NoteEditor
          note={editingNote}
          defaultScope="global"
          onClose={() => setEditingNote(undefined)}
          onSaved={() => setEditingNote(undefined)}
        />
      )}

      <div className="row" style={{ marginBottom: 14, gap: 12, flexWrap: 'wrap' }}>
        <div className="chips">
          <button
            type="button"
            className={`chip ${scopeFilter === 'all' ? 'on' : ''}`}
            onClick={() => setScopeFilter('all')}
          >
            All ({counts.all})
          </button>
          <button
            type="button"
            className={`chip ${scopeFilter === 'global' ? 'on' : ''}`}
            onClick={() => setScopeFilter('global')}
          >
            Global ({counts.global})
          </button>
          <button
            type="button"
            className={`chip ${scopeFilter === 'host' ? 'on' : ''}`}
            onClick={() => setScopeFilter('host')}
          >
            Hosts ({counts.host})
          </button>
          <button
            type="button"
            className={`chip ${scopeFilter === 'stack' ? 'on' : ''}`}
            onClick={() => setScopeFilter('stack')}
          >
            Stacks ({counts.stack})
          </button>
          <button
            type="button"
            className={`chip ${scopeFilter === 'workload' ? 'on' : ''}`}
            onClick={() => setScopeFilter('workload')}
          >
            Workloads ({counts.workload})
          </button>
          <button
            type="button"
            className={`chip ${scopeFilter === 'container' ? 'on' : ''}`}
            onClick={() => setScopeFilter('container')}
          >
            Containers ({counts.container})
          </button>
          {counts.orphaned > 0 && (
            <button
              type="button"
              className={`chip ${scopeFilter === 'orphaned' ? 'on' : ''}`}
              onClick={() => setScopeFilter('orphaned')}
              title="Notes whose stack, workload, container or host is gone"
            >
              Target gone ({counts.orphaned})
            </button>
          )}
        </div>

        <div className="spacer" />

        <div className="search" style={{ width: 300 }}>
          <Icon n="search" s={14} />
          <input
            placeholder="Search notes, tags, targets..."
            aria-label="Search notes"
            value={q}
            onChange={e => setQ(e.target.value)}
          />
        </div>
      </div>

      {notesQ.isError ? (
        <ErrorNotice message={(notesQ.error as Error | null)?.message} onRetry={() => void notesQ.refetch()} />
      ) : isLoading ? (
        <div className="card"><div className="empty">Loading notes...</div></div>
      ) : filtered.length === 0 ? (
        <div className="card">
          <div className="empty">
            {q || scopeFilter !== 'all' ? 'No notes match your filter.' : 'No notes recorded yet.'}
            {!q && scopeFilter === 'all' && (
              <div style={{ marginTop: 10 }}>
                <button className="btn primary" onClick={() => setEditingNote(null)}>
                  Create your first note
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: 14 }}>
          {filtered.map(n => (
            <NoteCard key={n.id} note={n} onEdit={note => setEditingNote(note)} />
          ))}
        </div>
      )}
    </>
  );
}

export function ScopedNotesSection({ scope, targetId, hint }: { scope: string; targetId: string; hint?: string }) {
  const { data: notes = [] } = useNotes(scope, targetId);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<NoteItem | null>(null);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
        <div className="name" style={{ fontSize: 13 }}>Notes ({notes.length})</div>
        {!adding && !editing && (
          <button className="btn sm" onClick={() => setAdding(true)}>
            <Icon n="plus" s={12} /> Add note
          </button>
        )}
      </div>
      {hint && <div className="sub" style={{ marginTop: -4 }}>{hint}</div>}

      {adding && (
        <NoteEditor
          defaultScope={scope}
          defaultTargetId={targetId}
          onClose={() => setAdding(false)}
          onSaved={() => setAdding(false)}
        />
      )}

      {editing && (
        <NoteEditor
          note={editing}
          defaultScope={scope}
          defaultTargetId={targetId}
          onClose={() => setEditing(null)}
          onSaved={() => setEditing(null)}
        />
      )}

      {notes.length === 0 && !adding ? (
        <div className="empty" style={{ padding: 18, border: '1px dashed var(--border)', borderRadius: 10 }}>
          No notes for this {scope}. Add runbooks, passwords or reminders.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {notes.map(n => (
            <NoteCard key={n.id} note={n} onEdit={note => setEditing(note)} />
          ))}
        </div>
      )}
    </div>
  );
}
