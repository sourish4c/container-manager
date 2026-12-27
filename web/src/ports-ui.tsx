import { Fragment, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { HostFilter, useHostFilter } from './filters';
import { usePanel } from './hooks';
import { PAGE_SIZES, PageSize, pageByGroups, rangeLabel } from './paging';
import { Pager, useListSize, useLocalPage } from './paging-ui';
import { ErrorNotice, Icon, useToast } from './ui';


import type { Conflict, FreePortsResponse, HostPortData, PortContainer, PortEntry, PortsResponse } from './types';
function FindFreePortSection({ hostId }: { hostId: string }) {
  const toast = useToast();
  const [from, setFrom] = useState(8000);
  const [proto, setProto] = useState<'tcp' | 'udp' | 'sctp'>('tcp');
  const [loading, setLoading] = useState(false);
  const [suggested, setSuggested] = useState<number[] | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const onFind = () => {
    setLoading(true);
    api<FreePortsResponse>(`/api/ports/free?hostId=${encodeURIComponent(hostId)}&from=${from}&proto=${proto}&count=5`)
      .then(res => {
        setSuggested(res.ports);
        setNote(res.note);
      })
      .catch(err => {
        toast((err as Error).message);
      })
      .finally(() => {
        setLoading(false);
      });
  };

  return (
    <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>Find a free port:</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="muted" style={{ fontSize: 12 }}>From:</span>
          <input
            type="number"
            className="input"
            aria-label="Starting port"
            value={from}
            min={1}
            max={65535}
            onChange={e => setFrom(Number(e.target.value))}
            style={{ width: 80, height: 28, fontSize: 13, padding: '2px 6px' }}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="muted" style={{ fontSize: 12 }}>Protocol:</span>
          <select
            className="input"
            aria-label="Protocol"
            value={proto}
            onChange={e => setProto(e.target.value as any)}
            style={{ height: 28, fontSize: 13, padding: '2px 6px' }}
          >
            <option value="tcp">TCP</option>
            <option value="udp">UDP</option>
            <option value="sctp">SCTP</option>
          </select>
        </div>
        <button
          type="button"
          className="btn sm"
          disabled={loading}
          onClick={onFind}
          style={{ height: 28 }}
        >
          {loading ? 'Finding...' : 'Suggest ports'}
        </button>
      </div>

      {suggested !== null && (
        <div style={{ marginTop: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="muted" style={{ fontSize: 12 }}>Suggested:</span>
            {suggested.length === 0 ? (
              <span className="muted" style={{ fontSize: 12 }}>No free ports found in this range.</span>
            ) : (
              suggested.map(p => (
                <span key={p} className="badge blue mono" style={{ fontSize: 12 }}>
                  {p}
                </span>
              ))
            )}
          </div>
          {note && <div className="sub" style={{ marginTop: 4, fontSize: 11 }}>{note}</div>}
        </div>
      )}
    </div>
  );
}

function HostPortsCard({
  h,
  ft,
  size,
  resetKey,
  panel,
}: {
  h: HostPortData;
  ft: string;
  size: PageSize;
  resetKey: string;
  panel: ReturnType<typeof usePanel>;
}) {
  const conflictLookup = new Map<string, string>();
  for (const c of h.conflicts) {
    conflictLookup.set(`${c.proto}:${c.hostPort}`, c.explanation);
  }

  const filteredPorts = h.ports.filter(p => {
    if (!ft) return true;
    return (
      String(p.hostPort).includes(ft) ||
      String(p.containerPort).includes(ft) ||
      p.container.name.toLowerCase().includes(ft) ||
      (p.container.stack && p.container.stack.toLowerCase().includes(ft))
    );
  });

  // Group pages so same proto:hostPort is never split across pages
  const pages = pageByGroups(filteredPorts, p => `${p.proto}:${p.hostPort}`, size);
  const totalPages = Math.max(1, pages.length);
  const [page, setPage] = useLocalPage(totalPages, 1, resetKey);
  const currentSlice = pages[page - 1] ?? [];
  const rangeText = rangeLabel(page, size, filteredPorts.length);

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-h">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon n="server" s={16} />
          <h2>{h.hostName}</h2>
        </div>
        <div className="spacer" />
        <span className="muted" style={{ fontSize: 13 }}>
          {filteredPorts.length !== h.ports.length
            ? `${filteredPorts.length} of ${h.ports.length} port${h.ports.length === 1 ? '' : 's'} in use`
            : `${h.ports.length} port${h.ports.length === 1 ? '' : 's'} in use`}
        </span>
      </div>

      {filteredPorts.length === 0 ? (
        <div className="empty">
          {h.ports.length === 0
            ? 'No published ports on this host.'
            : 'No ports match the filter.'}
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 100 }}>Port</th>
                  <th style={{ width: 80 }}>Protocol</th>
                  <th>Bound To</th>
                  <th>Container</th>
                  <th style={{ width: 120 }}>Container Port</th>
                  <th>Stack</th>
                  <th style={{ width: 150 }}>State</th>
                </tr>
              </thead>
              <tbody>
                {currentSlice.map((p, idx) => {
                  const conflictKey = `${p.proto}:${p.hostPort}`;
                  const explanation = conflictLookup.get(conflictKey);
                  const isConflict = Boolean(explanation);

                  // Because whole groups are kept intact on the same page,
                  // checking next element in currentSlice is identical to checking full filtered list.
                  const next = currentSlice[idx + 1];
                  const lastOfGroup = !next || `${next.proto}:${next.hostPort}` !== conflictKey;

                  return (
                    <Fragment key={`${p.hostPort}-${p.proto}-${p.container.id}-${idx}`}>
                      <tr style={isConflict ? { borderLeft: '3px solid var(--red)' } : undefined}>
                        <td className="mono" style={{ fontWeight: 600 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {isConflict && (
                              <span title={explanation} style={{ color: 'var(--red)', display: 'inline-flex' }}>
                                <Icon n="bell" s={14} />
                              </span>
                            )}
                            <span>{p.hostPort}</span>
                          </div>
                        </td>
                        <td>
                          <span className="badge gray" style={{ textTransform: 'uppercase', fontSize: 11 }}>
                            {p.proto}
                          </span>
                        </td>
                        <td className="mono muted" style={{ fontSize: 12 }}>
                          {p.hostIp ? p.hostIp : 'all interfaces'}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="link"
                            onClick={() => panel.open(p.container.id)}
                            style={{
                              background: 'none',
                              border: 'none',
                              padding: 0,
                              cursor: 'pointer',
                              color: 'var(--accent)',
                              fontWeight: 500,
                              textAlign: 'left',
                            }}
                          >
                            {p.container.name}
                          </button>
                        </td>
                        <td className="mono muted" style={{ fontSize: 12 }}>
                          {p.containerPort}
                        </td>
                        <td>
                          {p.container.stack ? (
                            <span className="badge gray">{p.container.stack}</span>
                          ) : (
                            <span className="muted">-</span>
                          )}
                        </td>
                        <td>
                          {p.active ? (
                            <span className="badge green">in use</span>
                          ) : (
                            <span className="badge gray">configured, not running</span>
                          )}
                        </td>
                      </tr>
                      {isConflict && lastOfGroup && (
                        <tr style={{ borderLeft: '3px solid var(--red)' }}>
                          <td colSpan={7} style={{ color: 'var(--red)', fontSize: 13, background: 'var(--red-soft)' }}>
                            {explanation}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="page-toolbar" style={{ margin: '12px 14px 0', justifyContent: 'space-between' }}>
              <span className="sub page-range-label">{rangeText}</span>
              <Pager page={page} pages={totalPages} onPage={setPage} />
            </div>
          )}
        </>
      )}

      <FindFreePortSection hostId={h.hostId} />
    </div>
  );
}

export function PortsPage() {
  const hf = useHostFilter('docker');
  const panel = usePanel();
  const [sp, setSp] = useSearchParams();
  const filterText = sp.get('q') ?? '';
  const setFilterText = (value: string) => {
    const n = new URLSearchParams(sp);
    if (value) n.set('q', value); else n.delete('q');
    setSp(n, { replace: true });
  };
  const [size, setSize] = useListSize();

  const q = useQuery<PortsResponse>({
    queryKey: ['ports', hf.hostId ?? 'all', hf.tag ?? ''],
    queryFn: () => {
      const p = new URLSearchParams();
      if (hf.hostId) p.set('hostId', hf.hostId);
      if (hf.tag) p.set('tag', hf.tag);
      return api<PortsResponse>(`/api/ports?${p.toString()}`);
    },
    refetchInterval: 120000,
  });

  const hosts = q.data?.hosts ?? [];
  const conflictCount = q.data?.conflictCount ?? 0;
  const ft = filterText.toLowerCase().trim();
  const resetKey = `${hf.hostId}:${hf.tag}:${ft}`;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Ports in Use</h1>
          <p>Host ports published by running containers and reserved by configured containers.</p>
        </div>
        <div className="spacer" />
        <HostFilter f={hf} />
      </div>

      {/* Top Banner */}
      {q.data && (
        <div
          className={conflictCount > 0 ? 'notice' : 'card'}
          style={{
            marginBottom: 16,
            padding: '10px 16px',
            borderColor: conflictCount > 0 ? 'var(--red)' : 'var(--green)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <Icon n={conflictCount > 0 ? 'bell' : 'check'} s={18} />
          <div>
            <b>{conflictCount > 0 ? `${conflictCount} port conflict${conflictCount === 1 ? '' : 's'} detected` : 'No port conflicts'}</b>
            <span className="sub" style={{ display: 'block', fontSize: 12 }}>
              {conflictCount > 0
                ? 'Two or more containers share overlapping host addresses on the same port and protocol.'
                : 'All container port bindings on monitored Docker hosts are mutually exclusive.'}
            </span>
          </div>
        </div>
      )}

      {/* Filter box & Shared Rows-per-page selector */}
      <div className="row" style={{ marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <input
          type="text"
          className="input"
          placeholder="Filter by port, container name or stack..."
          aria-label="Filter ports"
          value={filterText}
          onChange={e => setFilterText(e.target.value)}
          style={{ flex: 1, minWidth: 240 }}
        />
        <label className="page-toolbar-label" style={{ flexShrink: 0 }}>
          <span className="sub">Rows per page:</span>
          <select
            className="input sm"
            style={{ width: 'auto', height: 32, padding: '0 8px', fontSize: 13 }}
            aria-label="Rows per page"
            value={size}
            onChange={e => setSize(Number(e.target.value) as PageSize)}
          >
            {PAGE_SIZES.map(s => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
      </div>

      {q.isError ? (
        <ErrorNotice message={(q.error as Error | null)?.message} onRetry={() => void q.refetch()} />
      ) : hosts.length === 0 ? (
        <div className="card">
          <div className="empty">
            {q.isLoading ? 'Loading ports...' : 'No Docker hosts found.'}
          </div>
        </div>
      ) : (
        hosts.map(h => (
          <HostPortsCard
            key={h.hostId}
            h={h}
            ft={ft}
            size={size}
            resetKey={resetKey}
            panel={panel}
          />
        ))
      )}
    </>
  );
}
