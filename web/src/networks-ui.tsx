import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api } from './api';
import { StackTag } from './components';
import { HostFilter, useHostFilter } from './filters';
import { usePanel } from './hooks';
import { PAGE_SIZES, PageSize, rangeLabel, sliceFor } from './paging';
import { Pager, useListSize, useLocalPage } from './paging-ui';
import { ago, CopyValue, ErrorNotice, Icon, isoDay } from './ui';

import type { HostNetworkData, NetContainer, NetworkRow, NetworksResponse } from './types';
function Flags({ n }: { n: NetworkRow }) {
  const flags: string[] = [];
  if (n.isDefault) flags.push('default');
  if (n.internal) flags.push('internal');
  if (n.attachable) flags.push('attachable');
  if (n.ipv6) flags.push('ipv6');
  if (n.ingress) flags.push('ingress');
  if (!flags.length) return <span className="faint">-</span>;
  return <span className="tags">{flags.map(f => <span key={f} className="badge plain">{f}</span>)}</span>;
}

function HostNetworksCard({ h, ft, size, resetKey, panel }: {
  h: HostNetworkData;
  ft: string;
  size: PageSize;
  resetKey: string;
  panel: ReturnType<typeof usePanel>;
}) {
  const rows = h.networks.filter(n => {
    if (!ft) return true;
    return n.name.toLowerCase().includes(ft) || n.driver.toLowerCase().includes(ft) || n.scope.toLowerCase().includes(ft)
      || n.subnet.toLowerCase().includes(ft) || (n.composeProject ?? '').toLowerCase().includes(ft)
      || n.containers.some(c => c.name.toLowerCase().includes(ft));
  });
  const [page, setPage] = useLocalPage(rows.length, size, resetKey);
  const current = sliceFor(rows, page, size);
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const unused = rows.filter(n => n.unused).length;
  const rangeText = rangeLabel(page, size, rows.length);

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-h">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon n="server" s={16} />
          <h2>{h.hostName}</h2>
        </div>
        <div className="spacer" />
        <span className="muted" style={{ fontSize: 13 }}>
          {rows.length !== h.networks.length
            ? `${rows.length} of ${h.networks.length} network${h.networks.length === 1 ? '' : 's'}`
            : `${rows.length} network${rows.length === 1 ? '' : 's'}`}
          {unused > 0 && ` · ${unused} unused`}
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="empty">{h.networks.length ? 'No networks match the filter.' : 'No networks reported by Docker yet.'}</div>
      ) : (
        <>
          <div className="table-wrap"><table className="table">
            <thead>
              <tr>
                <th>Network</th>
                <th style={{ width: 92 }}>Driver</th>
                <th style={{ width: 78 }}>Scope</th>
                <th style={{ width: 150 }}>Subnet</th>
                <th style={{ width: 130 }}>Gateway</th>
                <th>Containers</th>
                <th style={{ width: 170 }}>Flags</th>
                <th style={{ width: 116 }}>Created</th>
              </tr>
            </thead>
            <tbody>{current.map(n => (
              <tr key={n.id}>
                <td>
                  <div className="name">{n.name}</div>
                  <div className="sub">{n.composeProject ? <StackTag hostId={h.hostId} name={n.composeProject} /> : n.isDefault ? 'created by Docker' : 'user defined'}</div>
                </td>
                <td>{n.driver}</td>
                <td>{n.scope}</td>
                <td className="mono">{n.subnet}{n.subnet && n.subnet !== '-' ? <CopyValue value={n.subnet} label={`Copy the subnet of ${n.name}`} /> : null}</td>
                <td className="mono">{n.gateway}{n.gateway && n.gateway !== '-' ? <CopyValue value={n.gateway} label={`Copy the gateway of ${n.name}`} /> : null}</td>
                <td>{n.containers.length === 0 ? (n.unused ? <span className="badge amber">unused</span> : <span className="faint">-</span>) : (
                  <span className="vbadges">
                    {n.containers.slice(0, 2).map(c => (
                      <button key={c.id} className="badge plain vpill" title={c.stack ? `${c.name} · ${c.stack}` : c.name} onClick={() => panel.open(c.id)}>{c.name}</button>
                    ))}
                    {n.containers.length > 2 && <span className="badge plain vpill vmore" title={n.containers.map(c => c.name).join('\n')}>+{n.containers.length - 2}</span>}
                  </span>
                )}</td>
                <td><Flags n={n} /></td>
                <td className="nowrap muted">{isoDay(n.created)}</td>
              </tr>
            ))}</tbody>
          </table></div>
          {pages > 1 && (
            <div className="page-toolbar" style={{ margin: '12px 14px 0', justifyContent: 'space-between' }}>
              <span className="sub page-range-label">{rangeText}</span>
              <Pager page={page} pages={pages} onPage={setPage} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function NetworksPage() {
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

  const q = useQuery<NetworksResponse>({
    queryKey: ['networks', hf.hostId ?? 'all', hf.tag ?? ''],
    queryFn: () => {
      const p = new URLSearchParams();
      if (hf.hostId) p.set('hostId', hf.hostId);
      if (hf.tag) p.set('tag', hf.tag);
      return api<NetworksResponse>(`/api/networks?${p.toString()}`);
    },
    refetchInterval: 120000, // the server rescans each host every 5 minutes
  });

  const hosts = q.data?.hosts ?? [];
  const ft = filterText.toLowerCase().trim();
  const resetKey = `${hf.hostId}:${hf.tag}:${ft}`;
  const scanned = hosts.flatMap(h => h.networks).reduce<number>((min, n) => (min === 0 ? n.scannedAt : Math.min(min, n.scannedAt)), 0);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Networks</h1>
          <p>{q.data ? `${q.data.networkCount} network${q.data.networkCount === 1 ? '' : 's'} across ${hosts.length} docker host${hosts.length === 1 ? '' : 's'}` : 'Docker networks per host.'}
            {scanned > 0 && <> · scanned {ago(scanned)}</>}</p>
        </div>
        <div className="spacer" />
        <HostFilter f={hf} />
      </div>

      {q.data && (
        <div
          className={q.data.unusedCount > 0 ? 'notice' : 'card'}
          style={{
            marginBottom: 16,
            padding: '10px 16px',
            borderColor: q.data.unusedCount > 0 ? 'var(--amber)' : 'var(--green)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <Icon n={q.data.unusedCount > 0 ? 'bell' : 'check'} s={18} />
          <div>
            <b>{q.data.unusedCount > 0 ? `${q.data.unusedCount} unused network${q.data.unusedCount === 1 ? '' : 's'}` : 'No unused networks'}</b>
            <span className="sub" style={{ display: 'block', fontSize: 12 }}>
              {q.data.unusedCount > 0
                ? 'Nothing is attached to them. Docker\'s own bridge, host and none are never counted.'
                : 'Every network on the monitored Docker hosts has a container attached.'}
            </span>
          </div>
        </div>
      )}

      <div className="row" style={{ marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <input
          type="text"
          className="input"
          placeholder="Filter by network, driver, subnet, stack or container..."
          value={filterText}
          onChange={e => setFilterText(e.target.value)}
          style={{ flex: 1, minWidth: 240 }}
          aria-label="Filter networks"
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
            {PAGE_SIZES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
      </div>

      {q.isError ? <ErrorNotice message={(q.error as Error | null)?.message} onRetry={() => void q.refetch()} />
        : q.isLoading ? <div className="card"><div className="empty">Loading networks...</div></div>
        : hosts.length === 0 ? <div className="card"><div className="empty">No Docker hosts found. Add a host to list its networks.</div></div>
        : hosts.map(h => <HostNetworksCard key={h.hostId} h={h} ft={ft} size={size} resetKey={resetKey} panel={panel} />)}
    </>
  );
}
