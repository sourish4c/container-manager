import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from './api';
import { HostFilter, useHostFilter } from './filters';
import { AUDIT_CATEGORIES as CATEGORIES, type AuditCategory } from './audit-categories';
import { ago, clock, Icon, useToast } from './ui';
import type { EventRow } from './types';

type Category = AuditCategory;

const TIME_RANGES: { label: string; hours?: number }[] = [
  { label: 'All time' },
  { label: 'Last 24 hours', hours: 24 },
  { label: 'Last 7 days', hours: 24 * 7 },
  { label: 'Last 30 days', hours: 24 * 30 },
  { label: 'Last 90 days', hours: 24 * 90 },
  { label: 'Last 180 days', hours: 24 * 180 },
];

export function AuditPage() {
  const hf = useHostFilter();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();

  const catParam = sp.get('cat') ?? '';
  const selectedCats = useMemo(
    () => catParam.split(',').filter((c): c is Category => (CATEGORIES as readonly string[]).includes(c)),
    [catParam],
  );
  const actorRaw = sp.get('actor') ?? 'all';
  const selectedActor = actorRaw || 'all';
  const rangeRaw = Number(sp.get('range') ?? 0);
  const rangeIndex = Number.isInteger(rangeRaw) && rangeRaw >= 0 && rangeRaw < TIME_RANGES.length ? rangeRaw : 0;
  const search = sp.get('q') ?? '';

  const patchParams = (changes: Record<string, string | undefined>) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(changes)) {
      if (v) n.set(k, v); else n.delete(k);
    }
    setSp(n, { replace: true });
  };
  const setSelectedCats = (cats: Category[]) => patchParams({ cat: cats.join(',') });
  const toggleCategory = (cat: Category) => {
    setSelectedCats(selectedCats.includes(cat) ? selectedCats.filter(c => c !== cat) : [...selectedCats, cat]);
  };
  const setSelectedActor = (value: string) => patchParams({ actor: value === 'all' ? '' : value });
  const setRangeIndex = (value: number) => patchParams({ range: value === 0 ? '' : String(value) });
  const setSearch = (value: string) => patchParams({ q: value });

  const [actors, setActors] = useState<string[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const eventsReq = useRef(0);
  const actorsReq = useRef(0);

  const loadActors = () => {
    const req = ++actorsReq.current;
    api<string[]>('/api/audit/actors')
      .then(list => { if (req === actorsReq.current) setActors(list); })
      .catch(() => undefined);
  };
  useEffect(() => { loadActors(); }, []);

  const buildParams = (beforeId?: number) => {
    const params = new URLSearchParams();
    params.set('audit', '1');
    params.set('limit', '50');

    if (hf.hostId) params.set('hostId', hf.hostId);
    if (hf.tag) params.set('tag', hf.tag);

    if (selectedCats.length > 0) {
      params.set('category', selectedCats.join(','));
    }
    if (selectedActor !== 'all') {
      params.set('actor', selectedActor);
    }
    const r = TIME_RANGES[rangeIndex];
    if (r.hours) {
      params.set('from', String(Date.now() - r.hours * 3600000));
    }
    if (search.trim()) {
      params.set('q', search.trim());
    }
    if (beforeId) {
      params.set('before', String(beforeId));
    }
    return params;
  };

  const fetchEvents = (reset = true) => {
    const req = ++eventsReq.current;
    const beforeId = reset ? undefined : events[events.length - 1]?.id;
    const params = buildParams(beforeId);

    setLoading(true);
    api<EventRow[]>(`/api/events?${params.toString()}`)
      .then(rows => {
        if (req !== eventsReq.current) return;
        if (reset) {
          setEvents(rows);
          loadActors();
        } else {
          setEvents(prev => [...prev, ...rows]);
        }
        setHasMore(rows.length === 50);
      })
      .catch(err => {
        if (req === eventsReq.current) toast((err as Error).message);
      })
      .finally(() => {
        if (req === eventsReq.current) setLoading(false);
      });
  };

  // Trigger query on filter change; a newer request invalidates an older one.
  useEffect(() => {
    fetchEvents(true);
  }, [hf.hostId, hf.tag, catParam, selectedActor, rangeIndex, search]);

  const exportUrl = useMemo(() => {
    const params = buildParams();
    params.delete('limit');
    params.delete('before');
    return `/api/events/export.csv?${params.toString()}`;
  }, [hf.hostId, hf.tag, catParam, selectedActor, rangeIndex, search]);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Audit Log</h1>
          <p>User actions, configuration edits, power events and credentials. Kept for 180 days.</p>
        </div>
        <div className="spacer" />
        <a href={exportUrl} download className="btn" style={{ textDecoration: 'none' }} title="Export the current view to CSV (up to 50,000 events)">
          <Icon n="download" s={14} />Export CSV
        </a>
      </div>

      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
        <HostFilter f={hf} />
        <div className="search" style={{ flex: '1 1 200px', minWidth: 160, maxWidth: 280 }}>
          <Icon n="search" s={14} />
          <input placeholder="Search audit events" aria-label="Search audit events" value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        {/* the two selects wrap together, so a narrow window gets two tidy lines instead of one orphan */}
        <div className="row" style={{ gap: 10 }}>
          <select className="input" style={{ width: 150 }} aria-label="Filter by actor" value={selectedActor} onChange={e => setSelectedActor(e.target.value)}>
            <option value="all">All actors</option>
            {actors.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
          <select className="input" style={{ width: 150 }} aria-label="Time range" value={rangeIndex} onChange={e => setRangeIndex(Number(e.target.value))}>
            {TIME_RANGES.map((r, i) => <option key={r.label} value={i}>{r.label}</option>)}
          </select>
        </div>
      </div>

      <div className="row" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
        <div className="chips" role="group" aria-label="Categories">
          <button type="button" className={`chip ${selectedCats.length === 0 ? 'on' : ''}`} aria-pressed={selectedCats.length === 0} onClick={() => setSelectedCats([])}>All</button>
          {CATEGORIES.map(cat => {
            const active = selectedCats.includes(cat);
            return (
              <button key={cat} type="button" className={`chip ${active ? 'on' : ''}`} aria-pressed={active} onClick={() => toggleCategory(cat)} style={{ textTransform: 'capitalize' }}>{cat}</button>
            );
          })}
        </div>
      </div>

      <div className="card">
        {events.length === 0 ? (
          <div className="empty">
            {loading ? 'Loading audit events…' : 'No audit events match the current filter.'}
          </div>
        ) : (
          <>
            <div className="tbl-wrap">
              <table>
                <thead>
                  <tr>
                    <th style={{ width: 140 }}>Time</th>
                    <th>Host</th>
                    <th>Category</th>
                    <th>Actor</th>
                    <th>Target</th>
                    <th>Action / Message</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map(e => {
                    const isFailed = e.type === 'action-failed';
                    return (
                      <tr key={e.id}>
                        <td className="mono muted" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                          <span title={new Date(e.ts).toISOString()}>{clock(e.ts)}</span>
                          <span className="sub" style={{ display: 'block', fontSize: 11 }}>
                            {ago(e.ts)}
                          </span>
                        </td>
                        <td>
                          {e.hostName ? (
                            <span className="badge gray">{e.hostName}</span>
                          ) : (
                            <span className="muted">-</span>
                          )}
                        </td>
                        <td>
                          {e.category ? (
                            <span className="badge gray" style={{ textTransform: 'capitalize' }}>
                              {e.category}
                            </span>
                          ) : (
                            <span className="muted">-</span>
                          )}
                        </td>
                        <td>
                          {e.actor ? (
                            <span className="badge blue mono">
                              {e.actor}
                            </span>
                          ) : (
                            <span className="muted">-</span>
                          )}
                        </td>
                        <td className="name" style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {e.target || <span className="muted">-</span>}
                        </td>
                        <td>
                          {isFailed && (
                            <span className="badge red" style={{ marginRight: 6 }}>
                              failed
                            </span>
                          )}
                          <span>{e.message}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="pager-bottom" style={{ paddingBottom: 14 }}>
              <span className="sub">{`${events.length} event${events.length === 1 ? '' : 's'}${hasMore ? ' loaded' : ''}`}</span>
              {hasMore && (
                <button type="button" className="btn" disabled={loading} onClick={() => fetchEvents(false)}>
                  {loading ? 'Loading…' : 'Load more'}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}
