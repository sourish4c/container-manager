import { useSearchParams } from 'react-router-dom';
import { useAppState } from './hooks';

export interface HostFilterState {
  hostId: string; tag: string; tags: string[];
  /** Host ids that pass the filter, or null when nothing is filtered. */
  allowed: Set<string> | null;
  active: boolean;
  set: (k: 'host' | 'tag', v: string) => void;
  hosts: { id: string; name: string }[];
}

/** Host and tag filter kept in the URL (?host=...&tag=...). A tag narrows the host list; a host outside the tag is ignored. */
export function useHostFilter(orchestrator?: 'docker' | 'kubernetes' | 'non-kubernetes'): HostFilterState {
  const st = useAppState();
  const [sp, setSp] = useSearchParams();
  const all = (st.data?.hosts ?? []).filter(h => !orchestrator || (orchestrator === 'non-kubernetes' ? h.orchestrator !== 'kubernetes' : h.orchestrator === orchestrator));
  const tag = sp.get('tag') ?? '';
  const tags = [...new Set(all.flatMap(h => h.tags))].sort();
  const visible = tag ? all.filter(h => h.tags.includes(tag)) : all;
  let hostId = sp.get('host') ?? '';
  if (hostId && !visible.some(h => h.id === hostId)) hostId = '';
  const allowed = hostId ? new Set([hostId]) : tag ? new Set(visible.map(h => h.id)) : null;
  const set = (k: 'host' | 'tag', v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v); else n.delete(k);
    setSp(n, { replace: true });
  };
  return { hostId, tag, tags, allowed, active: !!(hostId || tag), set, hosts: visible.map(h => ({ id: h.id, name: h.name })) };
}

export function HostFilter({ f, hideHost }: { f: HostFilterState; hideHost?: boolean }) {
  return (
    <>
      {!hideHost && (
        <select className="input" style={{ width: 180 }} aria-label="Filter by host" value={f.hostId} onChange={e => f.set('host', e.target.value)}>
          <option value="">All hosts</option>
          {f.hosts.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
        </select>
      )}
      {f.tags.length > 0 && (
        <select className="input" style={{ width: 160 }} aria-label="Filter by tag" value={f.tag} onChange={e => f.set('tag', e.target.value)}>
          <option value="">All tags</option>
          {f.tags.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      )}
    </>
  );
}

export function TagChips({ tags }: { tags: string[] }) {
  return tags.length ? <>{tags.map(t => <span key={t} className="tag">{t}</span>)}</> : null;
}

/** Entity-tag filter kept in the URL (?itemTag=...), independent of the host tag filter. */
export function useItemTag(): [string, (tag: string) => void] {
  const [sp, setSp] = useSearchParams();
  const tag = sp.get('itemTag') ?? '';
  const set = (v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set('itemTag', v); else n.delete('itemTag');
    setSp(n, { replace: true });
  };
  return [tag, set];
}

export function ItemTagFilter({ tags, value, onChange, label }: { tags: string[]; value: string; onChange: (v: string) => void; label: string }) {
  const options = value && !tags.includes(value) ? [...tags, value].sort() : tags;
  if (!options.length) return null;
  return (
    <select className="input" style={{ width: 170 }} aria-label={`Filter by ${label}`} value={value} onChange={e => onChange(e.target.value)}>
      <option value="">All {label}</option>
      {options.map(t => <option key={t} value={t}>{t}</option>)}
    </select>
  );
}
