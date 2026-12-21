import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { useAppState } from './hooks';
import { Modal, useToast } from './ui';

export type EntityTagKind = 'stack' | 'container' | 'workload';

/** Edit the tags of one stack, container or Kubernetes workload. */
export function TagEditor({ kind, id, title, tags, suggestions = [], onClose }: {
  kind: EntityTagKind; id: string; title: string; tags: string[]; suggestions?: string[]; onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const state = useAppState().data;
  const [value, setValue] = useState(tags.join(', '));
  const [err, setErr] = useState('');
  const save = useMutation({
    mutationFn: () => api<{ tags: string[] }>('/api/tags', { method: 'PUT', body: { kind, id, tags: value } }),
    onSuccess: r => { toast(`Tags saved: ${r.tags.length ? r.tags.join(', ') : 'none'}`); void qc.invalidateQueries(); onClose(); },
    onError: (e: Error) => setErr(e.message),
  });
  const current = new Set(value.split(',').map(t => t.trim().toLowerCase()).filter(Boolean));
  const known = [...new Set([
    ...(state?.hosts ?? []).flatMap(h => h.tags),
    ...(state?.containers ?? []).flatMap(c => c.tags),
    ...(state?.stacks ?? []).flatMap(s => s.tags),
    ...suggestions,
  ])].filter(t => !current.has(t)).sort();
  const add = (t: string) => {
    const next = value.trim() ? `${value.trim().replace(/,$/, '')}, ${t}` : t;
    setValue(next); setErr('');
  };
  return createPortal(
    <Modal
      title={title}
      onClose={onClose}
      footer={<>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? 'Saving...' : 'Save tags'}</button>
      </>}
    >
      <div className="field">
        <label htmlFor="tag-input">Tags (comma separated)</label>
        <input id="tag-input" className="input" value={value} onChange={e => { setValue(e.target.value); setErr(''); }} placeholder="prod, web, critical" autoFocus autoComplete="off" />
        <span className="sub">Lowercase letters, digits, dot, dash, underscore or colon. Up to 8 tags, 24 characters each. Leave empty to remove all tags.</span>
      </div>
      {known.length > 0 && (
        <div className="field">
          <span className="sub">Existing tags</span>
          <div className="tags" style={{ marginTop: 4 }}>
            {known.slice(0, 24).map(t => <button key={t} type="button" className="chip" onClick={() => add(t)}>+ {t}</button>)}
          </div>
        </div>
      )}
      {err && <div className="err">{err}</div>}
    </Modal>,
    document.body,
  );
}
