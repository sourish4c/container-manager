import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from './api';
import { useAppState, usePanel } from './hooks';
import type { KubeAll, KubeData } from './types';
import { Icon } from './ui';

export const useKubeAll = (enabled = true) => useQuery({ queryKey: ['kube', 'all'], queryFn: () => api<KubeAll>('/api/kube'), refetchInterval: 120000, enabled });

const MAX_PER_GROUP = 6;
interface Hit { key: string; kind: 'Container' | 'Workload' | 'Pod'; title: string; sub: string; go: () => void }

/** Top-bar search over Docker containers, Kubernetes workloads and pods. */
export function GlobalSearch() {
  const loc = useLocation(); const nav = useNavigate(); const panel = usePanel();
  const st = useAppState();
  const hasKube = !!st.data?.hosts.some(h => h.orchestrator === 'kubernetes');
  const kube = useKubeAll(hasKube);
  const [text, setText] = useState(() => new URLSearchParams(loc.search).get('q') ?? '');
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const q = text.trim().toLowerCase();

  // Keep the box in step with the page's own ?q (for example after "clear" on the Workloads page).
  useEffect(() => { setText(new URLSearchParams(loc.search).get('q') ?? ''); }, [loc.search]);
  useEffect(() => {
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, []);

  const { hits, totals } = useMemo(() => {
    const out: Hit[] = [];
    if (!q) return { hits: out, totals: { c: 0, w: 0, p: 0 } };
    const hostName = new Map((st.data?.hosts ?? []).map(h => [h.id, h.name]));
    const cs = (st.data?.containers ?? []).filter(c => [c.name, c.image, c.stack ?? '', c.hostName].some(s => s.toLowerCase().includes(q)));
    const ws: Hit[] = [], ps: Hit[] = [];
    for (const cl of kube.data?.clusters ?? []) {
      const host = hostName.get(cl.hostId) ?? cl.hostId;
      for (const w of cl.workloads) {
        if ([w.name, w.ns, ...w.images].some(s => s.toLowerCase().includes(q))) {
          ws.push({ key: `w|${cl.hostId}|${w.ns}|${w.name}`, kind: 'Workload', title: w.name, sub: `${w.kind} · ${w.ns} · ${host} · ${w.ready}/${w.desired} ready`, go: () => nav(`/workloads?q=${encodeURIComponent(w.name)}`) });
        }
      }
      for (const p of cl.pods) {
        if ([p.name, p.ns, p.owner ?? ''].some(s => s.toLowerCase().includes(q))) {
          ps.push({ key: `p|${cl.hostId}|${p.ns}|${p.name}`, kind: 'Pod', title: p.name, sub: `${p.ns} · ${host} · ${p.reason}${p.restarts ? ` · ${p.restarts} restarts` : ''}`, go: () => nav(`/workloads?q=${encodeURIComponent(p.name)}`) });
        }
      }
    }
    for (const c of cs.slice(0, MAX_PER_GROUP)) out.push({ key: `c|${c.id}`, kind: 'Container', title: c.name, sub: `${c.image} · ${c.hostName} · ${c.state}`, go: () => panel.open(c.id) });
    out.push(...ws.slice(0, MAX_PER_GROUP), ...ps.slice(0, MAX_PER_GROUP));
    return { hits: out, totals: { c: cs.length, w: ws.length, p: ps.length } };
  }, [q, st.data, kube.data, nav, panel]);

  useEffect(() => setSel(0), [q]);

  // On the Containers and Workloads pages the box also filters the page itself, keeping its other filters.
  const live = (v: string) => {
    if (loc.pathname !== '/containers' && loc.pathname !== '/workloads') return;
    const n = new URLSearchParams(loc.search);
    if (v.trim()) n.set('q', v); else n.delete('q');
    nav(`${loc.pathname}${n.toString() ? `?${n}` : ''}`, { replace: true });
  };

  const pick = (h: Hit) => { setOpen(false); h.go(); };
  /** Enter with nothing highlighted opens the full list for whatever matched most. */
  const seeAll = () => {
    setOpen(false);
    const enc = encodeURIComponent(text.trim());
    nav(totals.c || !(totals.w + totals.p) ? `/containers?q=${enc}` : `/workloads?q=${enc}`);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setSel(s => Math.min(s + 1, hits.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(s => Math.max(s - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (open && hits[sel] && q) pick(hits[sel]!); else if (q) seeAll(); }
    else if (e.key === 'Escape') { setOpen(false); (e.target as HTMLInputElement).blur(); }
  };

  const groups: Hit['kind'][] = ['Container', 'Workload', 'Pod'];
  const more = { Container: totals.c, Workload: totals.w, Pod: totals.p };
  return (
    <div className="search" ref={box}>
      <Icon n="search" s={14} />
      <input id="q" role="combobox" aria-haspopup="listbox" aria-expanded={open && !!q} aria-controls={open && q ? 'q-list' : undefined} aria-activedescendant={open && q && hits[sel] ? `q-opt-${sel}` : undefined} aria-autocomplete="list" autoComplete="off" placeholder="Search containers, workloads, pods" aria-label="Search containers, workloads and pods"
        value={text} onChange={e => { setText(e.target.value); setOpen(true); live(e.target.value); }} onFocus={() => setOpen(true)} onKeyDown={onKey} />
      <span className="kbd">/</span>
      {open && q && (
        <div className="search-pop" id="q-list" role="listbox">
          {!hits.length ? <div className="search-empty">No containers, workloads or pods match "{text.trim()}".</div> : groups.map(g => {
            const items = hits.filter(h => h.kind === g);
            if (!items.length) return null;
            return (
              <div key={g}>
                <div className="search-h">{g === 'Pod' ? 'Pods' : `${g}s`}{more[g] > items.length ? <span className="faint"> · showing {items.length} of {more[g]}</span> : null}</div>
                {items.map(h => {
                  const idx = hits.indexOf(h);
                  return (
                    <div key={h.key} id={`q-opt-${idx}`} role="option" aria-selected={hits[sel] === h} className={`search-row ${hits[sel] === h ? 'on' : ''}`} onMouseEnter={() => setSel(idx)} onMouseDown={e => { e.preventDefault(); pick(h); }}>
                      <div className="name">{h.title}</div><div className="sub">{h.sub}</div>
                    </div>
                  );
                })}
              </div>
            );
          })}
          {hits.length > 0 && <div className="search-foot">Enter opens the highlighted result. <a onMouseDown={e => { e.preventDefault(); seeAll(); }}>See all</a></div>}
        </div>
      )}
    </div>
  );
}
