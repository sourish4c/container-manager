import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { useAppState } from './hooks';
import { Modal, useToast } from './ui';
import { mergeTagInput } from './role-tags';

export type EntityTagKind = 'stack' | 'container' | 'workload' | 'backup_plan' | 'backup_target' | 'backup_snapshot';

/** Edit the tags of one stack, container or Kubernetes workload. */
export function TagEditor({ kind, id, title, tags, suggestions = [], roleSuggestions = [], onClose }: {
  kind: EntityTagKind; id: string; title: string; tags: string[]; suggestions?: string[]; roleSuggestions?: string[]; onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const state = useAppState().data;
  const [value, setValue] = useState(tags.join(', '));
  const [err, setErr] = useState('');
  const save = useMutation({
    mutationFn: (tags: string | string[]) => api<{ tags: string[] }>('/api/tags', { method: 'PUT', body: { kind, id, tags } }),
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
    const next = mergeTagInput(value, [t]);
    setValue(next); setErr('');
  };
  const missingRole = roleSuggestions.filter(t => !current.has(t));
  const applyRoleSuggestions = () => {
    const next = mergeTagInput(value, roleSuggestions);
    setValue(next); setErr('');
    save.mutate(next);
  };
  return createPortal(
    <Modal
      title={title}
      onClose={onClose}
      footer={<>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={save.isPending} onClick={() => save.mutate(value)}>{save.isPending ? 'Saving...' : 'Save tags'}</button>
      </>}
    >
      <div className="field">
        <label htmlFor="tag-input">Tags (comma separated)</label>
        <input id="tag-input" className="input" value={value} onChange={e => { setValue(e.target.value); setErr(''); }} placeholder="prod, web, critical" autoFocus autoComplete="off" />
        <span className="sub">Lowercase letters, digits, dot, dash, underscore or colon. Up to 8 tags, 24 characters each. Leave empty to remove all tags.</span>
      </div>
      {roleSuggestions.length > 0 && (
        <div className="field">
          <span className="sub">Suggested for this container</span>
          <div className="row" style={{ marginTop: 4, flexWrap: 'wrap' }}>
            {roleSuggestions.map(t => <button key={t} type="button" className="chip" onClick={() => add(t)}>{current.has(t) ? t : `+ ${t}`}</button>)}
            <button type="button" className="btn sm" disabled={save.isPending || missingRole.length === 0} onClick={applyRoleSuggestions} title="Save the suggested tags together with the current ones through PUT /api/tags">
              {save.isPending ? 'Saving...' : missingRole.length ? 'Apply suggested tags' : 'Suggested tags applied'}
            </button>
          </div>
        </div>
      )}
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
