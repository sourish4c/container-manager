import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from './api';
import { AddHostModal, CheckUpdatesButton, ContainerRows, ContainerTable, EventItem, StackActions } from './components';
import { ScopedNotesSection } from './notes-ui';
import { HostFilter, ItemTagFilter, TagChips, useHostFilter, useItemTag } from './filters';
import { KubeView } from './kube-ui';
import { incidentPath, stackPath, updatesFooter } from './links';
import { AttentionCard, buildAttention, CrashesCard, MutesStrip, QuickActions, TopUsersCard, TrendCard, UpdatesCard } from './overview-ui';
import { DiskCard, HostHistory, HostKeyRow, MuteModal, MutesCard, RegistryCard } from './features';
import { AboutCard, ApiTokensCard, BackupCard, PasswordCard } from './maintenance-ui';
import { BackupWidget } from './backup-ui';
import { WebhooksCard } from './webhooks-ui';
import { ALERT_TYPES } from './rules';
import { GcButton } from './gc-ui';
import { SelfBadge } from './self-ui';
import { HostCliButton } from './terminal-ui';
import { NewStackButton } from './stack-deploy-ui';
import { NewContainerButton } from './container-deploy-ui';
import { useAppState, useBackupOverview, useEvents, useIncidents, useMutes, useOverviewExtras, useSettings } from './hooks';
import { sliceFor, pageCount } from './paging';
import { PageToolbar, Pager, useListSize, useUrlPage } from './paging-ui';
import { hasUpdate, type ClusterList, type DigestResult, type Host, type Incident, type Rules, type Settings, type WebhooksResponse } from './types';
import { ago, CopyValue, ErrorNotice, fmtBytes, hostPath, HostBadge, Icon, OrchBadge, StackBadge, useConfirm, useToast } from './ui';

const Loading = () => <div className="loading">Loading...</div>;

function IncidentItem({ i, onResolve }: { i: Incident; onResolve?: (id: number) => void }) {
  const to = incidentPath(i);
  const sev = <div className={`sev ${i.severity}`} />;
  const main = (
    <div style={{ flex: 1, minWidth: 0 }}>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <span className="mono muted">INC-{i.id}</span><span className="name">{i.type}</span><span className="mono">{i.target}</span>
        {i.hostName && <span className="badge plain">{i.hostName}</span>}
        {i.state === 'open' ? <span className="badge red">open</span> : <span className="badge green">resolved</span>}{i.muted && <span className="badge amber">muted</span>}
      </div>
      <div className="sub">{i.summary}</div>
    </div>
  );
  const meta = (
    <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
      <div className="sub">{ago(i.openedAt)}</div>
      {i.state === 'open' && onResolve ? <button className="btn sm" style={{ marginTop: 4 }} onClick={() => onResolve(i.id)}>Resolve</button>
        : <div className="sub">{i.notified ? 'notification sent' : 'no notification sent'}{i.resolvedBy ? ` · ${i.resolvedBy}` : ''}</div>}
    </div>
  );
  if (!onResolve && to) return <Link to={to} className="list-item attn">{sev}{main}{meta}</Link>;
  return (
    <div className="list-item">
      {sev}
      {to ? <Link to={to} className="incident-link">{main}</Link> : main}
      {meta}
    </div>
  );
}

function HostMetric({ v, warn }: { v: number | null; warn?: boolean }) {
  if (v == null) return <span className="faint">-</span>;
  return <><span className={`bar ${warn && v > 75 ? 'warn' : ''}`}><i style={{ width: `${v}%` }} /></span> <span className="mono muted">{v}%</span></>;
}

export function Overview() {
  const st = useAppState();
  const inc = useIncidents('open');
  const ev = useEvents(8);
  const extras = useOverviewExtras();
  const backupOv = useBackupOverview();
  const nav = useNavigate();
  const kube = useQuery({ queryKey: ['kube', 'all'], queryFn: () => api<ClusterList>('/api/kube'), refetchInterval: 120000 });
  if (!st.data) return st.isError ? <ErrorNotice message={(st.error as Error | null)?.message} onRetry={() => void st.refetch()} /> : <Loading />;
  const { hosts, containers, stacks } = st.data;
  const clusters = kube.data?.clusters ?? [];
  const kWl = clusters.flatMap(c => c.workloads);
  const kActive = kWl.filter(w => w.status !== 'scaled-down');
  const kOk = kActive.filter(w => w.status === 'healthy').length;
  const run = containers.filter(c => c.state === 'running').length;
  const dHosts = hosts.filter(h => h.orchestrator !== 'kubernetes');
  const kHosts = hosts.filter(h => h.orchestrator === 'kubernetes');
  const onl = dHosts.filter(h => h.status === 'online').length;
  const kOnl = kHosts.filter(h => h.status === 'online').length;
  const healthy = stacks.filter(s => s.status === 'healthy').length;
  const open = inc.data ?? [];
  const updaters = containers.filter(hasUpdate);
  const updCount = updaters.length;
  const updTo = updatesFooter(updaters).to;
  const uptime = new Map((extras.data?.availability ?? []).map(a => [a.hostId, a]));
  const attention = buildAttention(st.data, clusters, backupOv.data);
  if (!hosts.length) return (
    <div className="card"><div className="empty">No hosts yet.<div style={{ marginTop: 12 }}><Link className="btn primary" to="/hosts">Add your first host</Link></div></div></div>
  );
  const go = (to: string) => ({ onClick: () => nav(to), onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); nav(to); } }, role: 'link', tabIndex: 0 });
  return (
    <>
      <div className="page-head"><div><h1>Overview</h1><p>Everything across {dHosts.length} host{dHosts.length === 1 ? '' : 's'}{kHosts.length > 0 && <> and {kHosts.length} cluster{kHosts.length === 1 ? '' : 's'}</>}, updated live.</p></div><div className="spacer" /><QuickActions hosts={hosts} /></div>
      <div className={`stats ${kHosts.length ? 'six' : ''}`}>
        <div className="stat click" {...go('/hosts')}><div className="k">Docker hosts online</div><div className="v">{onl}<small> / {dHosts.length}</small></div><div className="s" style={{ color: 'var(--red)' }}>{dHosts.length - onl ? `${dHosts.length - onl} not reachable` : ''}</div></div>
        {kHosts.length > 0 && <div className="stat click" {...go('/clusters')}><div className="k">Kube clusters online</div><div className="v">{kOnl}<small> / {kHosts.length}</small></div><div className="s" style={{ color: 'var(--red)' }}>{kHosts.length - kOnl ? `${kHosts.length - kOnl} not reachable` : ''}</div></div>}
        <div className="stat click" {...go(containers.length - run ? '/containers?state=problem' : '/containers')}><div className="k">Containers running</div><div className="v">{run}<small> / {containers.length}</small></div><div className="s muted">{containers.length - run} not running{updCount ? <> · <span style={{ color: 'var(--accent)' }} title={updTo === '/stacks' ? 'These updates belong to stacks' : 'These updates belong to containers'}>{updCount} updates available</span></> : ''}</div></div>
        <div className="stat click" {...go(stacks.length - healthy ? '/stacks?status=attention' : '/stacks')}><div className="k">Stacks healthy</div><div className="v">{healthy}<small> / {stacks.length}</small></div><div className="s muted">{stacks.length - healthy} need attention</div></div>
        {clusters.length > 0 && <div className="stat click" {...go(kActive.length - kOk > 0 ? '/workloads?problems=1' : '/workloads')}><div className="k">Kubernetes workloads</div><div className="v">{kOk}<small> / {kActive.length}</small></div><div className="s muted">{kActive.length - kOk > 0 ? <span style={{ color: 'var(--red)' }}>{kActive.length - kOk} need attention</span> : 'all healthy'} · {kWl.length - kActive.length} scaled to 0</div></div>}
        <div className="stat click" {...go('/alerts')}><div className="k">Open incidents</div><div className="v" style={{ color: open.length ? 'var(--red)' : undefined }}>{open.length}</div><div className="s muted">{open.filter(i => i.notified).length} notified</div></div>
      </div>
      <MutesStrip />
      <div className="grid two" style={{ gridTemplateColumns: '1.25fr 1fr', alignItems: 'start' }}>
        <div className="grid">
          <AttentionCard items={attention} />
          {open.length > 0 && <div className="card"><div className="card-h"><h2>Open incidents</h2><div className="spacer" /><Link className="muted" to="/alerts" style={{ fontSize: 12 }}>View all</Link></div>
            {open.slice(0, 5).map(i => <IncidentItem key={i.id} i={i} />)}</div>}
          <div className="card"><div className="card-h"><h2>Hosts</h2></div><div className="tbl-wrap"><table>
            <thead><tr><th>Host</th><th>Status</th><th>Containers</th><th>Load</th><th>Memory</th><th>Disk</th><th title="Last 7 days, from unreachable incidents">Uptime</th></tr></thead>
            <tbody>{hosts.map(h => {
              const u = uptime.get(h.id);
              return (
              <tr key={h.id} className="click" tabIndex={0} onClick={() => nav(hostPath(h))} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); nav(hostPath(h)); } }}>
                <td><div className="name">{h.name}</div><div className="sub mono">{h.address}<CopyValue value={h.address} label={`Copy the address of ${h.name}`} /></div></td><td><HostBadge h={h} /></td>
                <td>{h.orchestrator !== 'docker' && h.orchestrator !== 'kubernetes' ? <span className="faint">skipped</span> : h.status !== 'online' ? <span className="faint">unknown</span> : h.orchestrator === 'kubernetes' ? `${h.runningCount} / ${h.containerCount} pods` : `${h.runningCount} / ${h.containerCount}`}</td>
                <td><HostMetric v={h.status === 'online' ? h.cpu : null} /></td><td><HostMetric v={h.status === 'online' ? h.mem : null} warn /></td>
                <td title={h.disk ? `${fmtBytes(h.disk.used)} of ${fmtBytes(h.disk.total)} on ${h.disk.mount}` : undefined}><HostMetric v={h.disk?.pct ?? null} warn /></td>
                <td className="mono" title={u ? `${u.incidents} outage${u.incidents === 1 ? '' : 's'}, ${Math.round(u.downMs / 60000)} min down` : undefined} style={{ color: u?.pct != null && u.pct < 99 ? 'var(--red)' : undefined }}>{u?.pct == null ? <span className="faint">-</span> : `${u.pct.toFixed(u.pct === 100 ? 0 : 2)}%`}</td>
              </tr>); })}</tbody></table></div></div>
          <TrendCard />
          <div className="card"><div className="card-h"><h2>Recent events</h2><div className="spacer" /><Link className="muted" to="/events" style={{ fontSize: 12 }}>View all</Link></div>
            <div className="timeline">{(ev.data ?? []).length ? ev.data!.map(e => <EventItem key={e.id} e={e} />) : <div className="empty">No events yet.</div>}</div></div>
        </div>
        <div className="grid">
          <UpdatesCard containers={containers} clusters={clusters} hosts={hosts} />
          <BackupWidget />
          <TopUsersCard containers={containers} clusters={clusters} hosts={hosts} />
          <CrashesCard extras={extras.data} clusters={clusters} hosts={hosts} />
        </div>
      </div>
    </>
  );
}

export function Hosts() {
  const st = useAppState();
  const [adding, setAdding] = useState(false);
  const nav = useNavigate();
  const hf = useHostFilter('non-kubernetes');
  if (!st.data) return st.isError ? <ErrorNotice message={(st.error as Error | null)?.message} onRetry={() => void st.refetch()} /> : <Loading />;
  const hosts = st.data.hosts.filter(h => h.orchestrator !== 'kubernetes' && (!hf.tag || h.tags.includes(hf.tag)));
  return (
    <>
      <div className="page-head"><div><h1>Hosts</h1><p>Docker hosts reached over SSH. Kubernetes clusters are under Clusters. Swarm hosts are detected and skipped.</p></div><div className="spacer" />
        <HostFilter f={hf} hideHost /><button className="btn primary" onClick={() => setAdding(true)}><Icon n="plus" s={14} />Add host</button></div>
      <div className="card tbl-wrap"><table>
        <thead><tr><th>Host</th><th>Status</th><th>Orchestrator</th><th>Engine</th><th>Containers</th><th>Last poll</th><th /></tr></thead>
        <tbody>{hosts.length ? hosts.map(h => (
          <tr key={h.id} className="click" tabIndex={0} onClick={() => nav(hostPath(h))} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); nav(hostPath(h)); } }}>
            <td><div className="name">{h.name}</div><div className="sub mono">{h.connType === 'kubeconfig' ? `kubeconfig · ${h.address}:${h.sshPort}` : `${h.sshUser}@${h.address}:${h.sshPort}`}</div>{h.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={h.tags} /></div>}</td>
            <td><HostBadge h={h} />{h.onboarding ? <div className="sub">Waiting for setup: run <span className="mono">{h.onboarding.command}</span> on the host</div> : h.lastError && <div className="sub" style={{ color: h.status === 'online' ? undefined : 'var(--red)' }}>{h.lastError}</div>}</td>
            <td><OrchBadge h={h} /></td>
            <td className="mono">{h.dockerVersion ?? '-'}{h.compose ? ` / compose ${h.compose === 'v2-plugin' ? 'v2' : 'v1'}` : ''}</td>
            <td>{(h.orchestrator !== 'docker' && h.orchestrator !== 'kubernetes') || h.status !== 'online' ? <span className="faint">-</span> : h.orchestrator === 'kubernetes' ? `${h.runningCount} of ${h.containerCount} pods ready` : `${h.runningCount} running / ${h.containerCount}`}</td>
            <td className="muted">{ago(h.lastPolledAt)}</td><td className="r" style={{ whiteSpace: 'nowrap' }}><GcButton host={h} compact /> <Icon n="chev" s={14} /></td>
          </tr>)) : <tr><td colSpan={7} className="empty">No Docker hosts yet. Add one to start discovery.</td></tr>}</tbody></table></div>
      {adding && <AddHostModal onClose={() => setAdding(false)} />}
    </>
  );
}

export function HostDetail() {
  const { id } = useParams();
  const loc = useLocation();
  const st = useAppState();
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm(); const nav = useNavigate();
  const refresh = useMutation({ mutationFn: () => api<Host>(`/api/hosts/${id}/refresh`, { method: 'POST' }), onSuccess: () => { void qc.invalidateQueries(); toast('Polled'); }, onError: (e: Error) => toast(e.message) });
  const [editing, setEditing] = useState(false); const [muting, setMuting] = useState(false);
  const mutes = useMutes();
  const isCluster = st.data?.hosts.find(x => x.id === id)?.orchestrator === 'kubernetes';
  const del = useMutation({ mutationFn: () => api(`/api/hosts/${id}`, { method: 'DELETE' }), onSuccess: () => { void qc.invalidateQueries(); toast(isCluster ? 'Cluster removed' : 'Host removed'); nav(isCluster ? '/clusters' : '/hosts'); }, onError: (e: Error) => toast(e.message) });
  if (!st.data) return st.isError ? <ErrorNotice message={(st.error as Error | null)?.message} onRetry={() => void st.refetch()} /> : <Loading />;
  const h = st.data.hosts.find(x => x.id === id);
  if (!h) return <div className="empty">Not found. <Link to={isCluster ? '/clusters' : '/hosts'}>Back</Link> to the list.</div>;
  if (h.orchestrator === 'kubernetes' && loc.pathname.startsWith('/hosts/')) return <Navigate to={`/clusters/${h.id}`} replace />;
  if (h.orchestrator !== 'kubernetes' && loc.pathname.startsWith('/clusters/')) return <Navigate to={`/hosts/${h.id}`} replace />;
  const hostMuted = (mutes.data ?? []).some(m => m.hostId === h.id && m.scope === 'host' && m.startsAt <= Date.now());
  const cs = st.data.containers.filter(c => c.hostId === h.id);
  const groups = new Map<string, typeof cs>();
  cs.forEach(c => (groups.get(c.stack ?? '') ?? groups.set(c.stack ?? '', []).get(c.stack ?? '')!).push(c));
  const keys = [...groups.keys()].sort((a, b) => Number(a === '') - Number(b === '') || a.localeCompare(b));
  let body;
  if (h.orchestrator === 'kubernetes') body = h.status === 'online' ? <KubeView host={h} /> : <div className="card"><div className="empty">{h.status === 'unknown' ? 'First poll pending...' : 'Cluster unreachable.'}<br /><span className="mono">{h.lastError}</span></div></div>;
  else if (h.orchestrator !== 'docker') body = <div className="card"><div className="empty">This host runs {h.orchestrator}. Discovery is skipped.</div></div>;
  else if (h.status === 'offline' || h.status === 'error') body = <div className="card"><div className="empty">{h.status === 'offline' ? 'Host unreachable.' : 'Docker is not usable for the SSH user.'}<br /><span className="mono">{h.lastError}</span></div></div>;
  else if (h.status === 'unknown') body = <div className="card"><div className="empty">First poll pending...</div></div>;
  else body = (
    <div className="card tbl-wrap"><table className="ctable">
      <thead><tr><th>Container</th><th className="c-status">Status</th><th className="c-update">Update</th><th>Stack</th><th>Ports</th><th>Volumes</th><th className="r">Memory</th><th>Uptime</th><th className="r">Actions</th></tr></thead>
      <tbody>{keys.map(k => (
        <FragmentRows key={k || '_'} label={k ? `Stack: ${k}` : 'Standalone'} to={k ? stackPath(h.id, k) : undefined} count={groups.get(k)!.length}><ContainerRows list={groups.get(k)!} showHost={false} /></FragmentRows>))}
        {!cs.length && <tr><td colSpan={9} className="empty">No containers on this host.</td></tr>}</tbody></table></div>
  );
  return (
    <>
      <div className="page-head"><div><h1>{h.name}</h1><p><span className="mono">{h.address}</span><CopyValue value={h.address} label={`Copy the address of ${h.name}`} /> · <OrchBadge h={h} /> · <HostBadge h={h} /> · polled {ago(h.lastPolledAt)}{h.tags.length > 0 && <> · <TagChips tags={h.tags} /></>}{hostMuted && <> · <span className="badge amber">alerts muted</span></>}</p></div><div className="spacer" />
        <button className="btn" onClick={() => setEditing(true)}><Icon n="gear" s={14} />Edit</button>
        <button className="btn" onClick={() => setMuting(true)}><Icon n="bell" s={14} />Mute</button>
        <HostCliButton host={h} />
        <GcButton host={h} />
        <button className="btn" onClick={() => refresh.mutate()} disabled={refresh.isPending}><Icon n="restart" s={14} />Poll now</button>
        <button className="btn danger" onClick={async () => { if (await confirm({ title: 'Remove host', danger: true, ok: 'Remove', body: <>Remove <b>{h.name}</b> from Container Manager? Containers on the host are not touched. History for this host is deleted.</> })) del.mutate(); }}><Icon n="trash" s={14} />Remove</button></div>
      {h.onboarding && <div className="banner">This host is waiting for setup. Run <span className="mono">{h.onboarding.command}</span> on it once (it installs Docker and Compose if they are missing). It turns online by itself, usually within a minute.</div>}
      {h.connType === 'ssh' && <HostKeyRow h={h} />}
      {(h.orchestrator === 'docker' || h.orchestrator === 'kubernetes') && h.status === 'online' && (h.orchestrator === 'docker' || h.cpu != null) && <HostHistory h={h} />}
      <DiskCard h={h} />
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-h"><h2>Notes</h2><span className="sub">{h.orchestrator === 'kubernetes' ? 'Kept on the cluster, so they survive every pod on it.' : 'Kept on the host, so they survive every container on it.'}</span></div>
        <div className="card-b"><ScopedNotesSection scope="host" targetId={h.id} /></div>
      </div>
      {body}
      {editing && <AddHostModal host={h} onClose={() => setEditing(false)} />}
      {muting && <MuteModal onClose={() => setMuting(false)} hostId={h.id} scope="host" />}
    </>
  );
}
function FragmentRows({ label, count, to, children }: { label: string; count: number; to?: string; children: React.ReactNode }) {
  return <><tr className="group-row"><td colSpan={9}>{to ? <Link className="group-link" to={to}>{label}</Link> : label} <span className="faint">({count})</span></td></tr>{children}</>;
}

export function Stacks() {
  const st = useAppState();
  const addrs = new Map((st.data?.hosts ?? []).map(h => [h.id, h.address]));
  const addrOf = (hostId: string) => addrs.get(hostId) ?? '';
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const hf = useHostFilter('docker');
  const [itemTag, setItemTag] = useItemTag();
  const [sp, setSp] = useSearchParams();
  const attention = sp.get('status') === 'attention';
  const setAttention = (v: boolean) => { const n = new URLSearchParams(sp); if (v) n.set('status', 'attention'); else n.delete('status'); setSp(n, { replace: true }); };
  // ?stack= focuses one stack (a stack tag or a group header links here); the host comes along because names repeat across hosts.
  const stackName = sp.get('stack') ?? '';
  const clearStack = () => { const n = new URLSearchParams(sp); n.delete('stack'); setSp(n, { replace: true }); };
  const [size, setSize] = useListSize();

  const allStacks = st.data?.stacks ?? [];
  const stackTagOptions = [...new Set(allStacks.flatMap(s => s.tags))].sort();
  const stacks = allStacks.filter(s => (!hf.allowed || hf.allowed.has(s.hostId)) && (!attention || s.status !== 'healthy') && (!stackName || s.name === stackName) && (!itemTag || s.tags.includes(itemTag)));
  const resetKey = `${hf.hostId}:${hf.tag}:${itemTag}:${attention}:${stackName}`;
  // hooks must run before the loading early-return (hook order must not change between renders)
  const [page, setPage] = useUrlPage(stacks.length, size, resetKey, !!st.data);
  if (!st.data) return st.isError ? <ErrorNotice message={(st.error as Error | null)?.message} onRetry={() => void st.refetch()} /> : <Loading />;
  const { containers } = st.data;
  const slicedStacks = sliceFor(stacks, page, size);
  const totalPages = pageCount(stacks.length, size);

  return (
    <>
      <div className="page-head"><div><h1>Stacks</h1><p>Compose projects grouped by host. Stack members update through the stack, never one by one.</p></div><div className="spacer" /><div className="row" style={{ gap: 10 }}><CheckUpdatesButton /><NewStackButton /></div></div>
      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}><HostFilter f={hf} />
        <ItemTagFilter tags={stackTagOptions} value={itemTag} onChange={setItemTag} label="stack tags" />
        <div className="chips"><button className={`chip ${!attention ? 'on' : ''}`} onClick={() => setAttention(false)}>All</button><button className={`chip ${attention ? 'on' : ''}`} onClick={() => setAttention(true)}>Needs attention</button></div>
        {stackName && <button className="chip on" onClick={clearStack} title="Show every stack again">Stack: {stackName} <Icon n="x" s={12} /></button>}
      </div>
      <PageToolbar total={stacks.length} page={page} size={size} onPage={setPage} onSize={setSize} />
      {!stacks.length ? <div className="card"><div className="empty">{stackName ? <>No stack named <b>{stackName}</b> on this host. <button className="btn sm" onClick={clearStack}>Show all stacks</button></> : hf.active || attention || itemTag ? 'No compose stacks match this filter.' : 'No compose stacks discovered.'}</div></div> : (
        <>
        <div className="grid stacks">{slicedStacks.map(s => {
          const members = containers.filter(c => s.containerIds.includes(c.id));
          const upd = members.filter(hasUpdate).length;
          const isOpen = open[s.key] ?? (stackName !== '' || s.status !== 'healthy' || upd > 0);
          const bodyId = `stack-body-${s.key.replace(/[^A-Za-z0-9_-]/g, '-')}`;
          const toggle = () => setOpen(o => ({ ...o, [s.key]: !isOpen }));
          return (
            <div key={s.key} className="card">
              <div className="card-h stack-h">
                <div className="sh-name">
                  <button type="button" className="sh-toggle" aria-expanded={isOpen} aria-controls={bodyId} aria-label={`${isOpen ? 'Collapse' : 'Expand'} stack ${s.name}`} onClick={toggle}>
                    <span style={{ transform: `rotate(${isOpen ? 90 : 0}deg)`, display: 'inline-flex', transition: '.12s' }}><Icon n="chev" s={14} /></span>
                    <span className="name">{s.name}</span>
                  </button>
                  <div className="sh-meta">
                    {s.self && <div style={{ marginBottom: 3 }}><SelfBadge label="Contains this instance" /></div>}
                    <div className="sub">{s.hostName}{addrOf(s.hostId) && <> <span className="mono">{addrOf(s.hostId)}</span><CopyValue value={addrOf(s.hostId)} label={`Copy the address of ${s.hostName}`} /></>} · {s.running}/{s.total} services running</div>
                    {s.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={s.tags} /></div>}
                  </div>
                </div>
                <div className="sh-status"><StackBadge s={s} /></div>
                <div className="sh-update">{upd > 0 && <span className="badge accent">{upd} update{upd === 1 ? '' : 's'}</span>}</div>
                <div className="sh-actions"><StackActions stackKey={s.key} /></div>
              </div>
              {isOpen && <div id={bodyId} className="tbl-wrap"><table className="ctable">
                <thead><tr><th>Service</th><th className="c-status">Status</th><th className="c-update">Update</th><th className="c-host">Host</th><th>Stack</th><th>Ports</th><th>Volumes</th><th className="r">Memory</th><th>Uptime</th><th className="r">Actions</th></tr></thead>
                <tbody><ContainerRows list={members} showHost /></tbody></table></div>}
            </div>);
        })}</div>
        {totalPages > 1 && (
          <div className="pager-bottom">
            <Pager page={page} pages={totalPages} onPage={setPage} />
          </div>
        )}
        </>
      )}
    </>
  );
}

export function Containers() {
  const st = useAppState();
  const [sp, setSp] = useSearchParams();
  const f = sp.get('state') ?? 'all';
  const q = (sp.get('q') ?? '').toLowerCase();
  const hf = useHostFilter('docker');
  const [itemTag, setItemTag] = useItemTag();
  const [size, setSize] = useListSize();

  const allContainers = st.data?.containers ?? [];
  const containerTagOptions = [...new Set(allContainers.flatMap(c => c.tags))].sort();
  const list = allContainers.filter(c => (!hf.allowed || hf.allowed.has(c.hostId)) && (f === 'all' || (f === 'running' ? c.state === 'running' : f === 'updates' ? hasUpdate(c) : c.state !== 'running')) && (!itemTag || c.tags.includes(itemTag)) && (!q || `${c.name} ${c.image} ${c.stack ?? ''} ${c.hostName} ${c.tags.join(' ')}`.toLowerCase().includes(q)));
  const setF = (v: string) => { const n = new URLSearchParams(sp); n.set('state', v); setSp(n, { replace: true }); };

  const resetKey = `${hf.hostId}:${hf.tag}:${itemTag}:${f}:${q}`;
  // hooks must run before the loading early-return
  const [page, setPage] = useUrlPage(list.length, size, resetKey, !!st.data);
  if (!st.data) return st.isError ? <ErrorNotice message={(st.error as Error | null)?.message} onRetry={() => void st.refetch()} /> : <Loading />;
  const slicedList = sliceFor(list, page, size);
  const totalPages = pageCount(list.length, size);

  return (
    <>
      <div className="page-head"><div><h1>Containers</h1><p>{list.length} of {st.data.containers.length} containers across all docker hosts.</p></div><div className="spacer" /><div className="row" style={{ gap: 10 }}><CheckUpdatesButton /><NewContainerButton /></div></div>
      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
        <HostFilter f={hf} />
        <ItemTagFilter tags={containerTagOptions} value={itemTag} onChange={setItemTag} label="container tags" />
        <div className="chips">
        {[['all', 'All'], ['running', 'Running'], ['problem', 'Not running'], ['updates', 'Updates available']].map(([k, l]) => <button key={k} className={`chip ${f === k ? 'on' : ''}`} onClick={() => setF(k!)}>{l}</button>)}
      </div></div>
      <PageToolbar total={list.length} page={page} size={size} onPage={setPage} onSize={setSize} />
      <ContainerTable list={slicedList} />
      {totalPages > 1 && (
        <div className="pager-bottom">
          <Pager page={page} pages={totalPages} onPage={setPage} />
        </div>
      )}
    </>
  );
}

export function Alerts() {
  const [f, setF] = useState<'open' | 'resolved' | 'all'>('open');
  const inc = useIncidents(f);
  const settings = useSettings();
  const hooks = useQuery({ queryKey: ['webhooks'], queryFn: () => api<WebhooksResponse>('/api/webhooks'), staleTime: 30_000 });
  const qc = useQueryClient(); const toast = useToast();
  const resolve = useMutation({ mutationFn: (id: number) => api(`/api/incidents/${id}/resolve`, { method: 'POST' }), onSuccess: () => { void qc.invalidateQueries(); toast('Incident resolved. It will reopen only after the condition clears and returns.'); }, onError: (e: Error) => toast(e.message) });
  const s = settings.data;
  const enabledHooks = (hooks.data?.items ?? []).filter(w => w.enabled).length;
  const rules: [string, string, string][] = [
    ['Container stopped', 'A container that was running exits without a UI action. One-shot jobs (exit 0, no restart policy) are ignored.', 'Immediately'],
    ['Container restarted', 'Docker restarted it (restart count increased) or a restart happened outside the UI.', 'Once, grouped per 2 min'],
    ['Restart loop', s ? `${s.loopN} crashes within ${s.loopMin} min.` : '', s ? `Once, reminder every ${s.remindMin} min` : ''],
    ['Stack down / degraded', 'All services of a stack (2 or more) stopped, or some of them.', 'Immediately'],
    ['Unhealthy', 'A healthcheck reports unhealthy.', 'Immediately'],
    ['Disk almost full', s ? `A host's Docker disk is ${s.diskPct}% used or more. Clears once it falls below ${s.diskPct - 3}%. Critical from 95%.` : '', s ? `Once, reminder every ${s.remindMin} min` : ''],
    ['Host unreachable', 'Three failed SSH or Kubernetes API polls in a row.', s ? `Once, reminder every ${s.remindMin} min` : ''],
    ['Workload down / degraded (Kubernetes)', 'Fewer ready replicas than wanted for 3 minutes. Workloads scaled to 0 are ignored, so scale-to-zero setups stay quiet.', 'Once, reminder every ' + (s ? s.remindMin : 30) + ' min'],
    ['Pod failing / node not ready (Kubernetes)', 'A pod outside any workload (for example a Job) is crash looping or cannot pull its image, or a node is not Ready or under pressure, for 3 minutes.', 'Once, reminder every ' + (s ? s.remindMin : 30) + ' min'],
  ];
  return (
    <>
      <div className="page-head"><div><h1>Alerts</h1><p>Incidents are opened by the monitor and sent to Slack or any enabled webhook. Recovery posts a follow-up.</p></div><div className="spacer" /><Link className="btn" to="/settings"><Icon n="gear" s={14} />Alert settings</Link></div>
      {s && hooks.isSuccess && !s.slackConfigured && enabledHooks === 0 && <div className="banner">No Slack webhook or enabled webhook channel configured. Incidents are recorded here but nothing is sent. Add a channel in <Link to="/settings">Settings</Link>.</div>}
      <div className="row" style={{ marginBottom: 12 }}><div className="chips">
        {(['open', 'resolved', 'all'] as const).map(k => <button key={k} className={`chip ${f === k ? 'on' : ''}`} onClick={() => setF(k)}>{k[0]!.toUpperCase() + k.slice(1)}</button>)}</div></div>
      {inc.isError ? <ErrorNotice message={(inc.error as Error | null)?.message} onRetry={() => void inc.refetch()} /> : (
        <div className="card" style={{ marginBottom: 14 }}>
          {inc.data?.length ? inc.data.map(i => <IncidentItem key={i.id} i={i} onResolve={id => resolve.mutate(id)} />) : <div className="empty">No incidents.</div>}</div>
      )}
      <MutesCard />
      <div className="card"><div className="card-h"><h2>Detection rules</h2></div><div className="tbl-wrap"><table>
        <thead><tr><th>Rule</th><th>Fires when</th><th>Notification</th></tr></thead>
        <tbody>{rules.map(r => <tr key={r[0]}><td className="name">{r[0]}</td><td className="muted">{r[1]}</td><td>{r[2]}</td></tr>)}</tbody></table></div></div>
    </>
  );
}

export function Events() {
  const hf = useHostFilter();
  const ev = useEvents(200, hf.hostId || undefined, hf.tag || undefined);
  return (
    <>
      <div className="page-head"><div><h1>Events</h1><p>Docker events, alerts and UI actions. Kept for 30 days.</p></div><div className="spacer" />
        <HostFilter f={hf} />
      </div>
      {ev.isError ? <ErrorNotice message={(ev.error as Error | null)?.message} onRetry={() => void ev.refetch()} /> : (
        <div className="card"><div className="timeline">{ev.data?.length ? ev.data.map(e => <EventItem key={e.id} e={e} />) : <div className="empty">{hf.active ? 'No events match this filter.' : 'No events yet.'}</div>}</div></div>
      )}
    </>
  );
}

export function SettingsPage() {
  const q = useSettings();
  const qc = useQueryClient(); const toast = useToast();
  const [draft, setDraft] = useState<Settings | null>(null);
  const [hook, setHook] = useState('');
  useEffect(() => { if (q.data && !draft) setDraft(q.data); }, [q.data, draft]);
  const save = useMutation({
    mutationFn: () => api<Settings>('/api/settings', { method: 'PUT', body: { digest: draft!.digest, slackEnabled: draft!.slackEnabled, rules: draft!.rules, loopN: Number(draft!.loopN), loopMin: Number(draft!.loopMin), remindMin: Number(draft!.remindMin), diskPct: Number(draft!.diskPct), slackWebhook: hook || undefined } }),
    onSuccess: r => { setDraft(r); setHook(''); void qc.invalidateQueries({ queryKey: ['settings'] }); toast('Settings saved'); },
    onError: (e: Error) => toast(e.message),
  });
  const digestNow = useMutation({
    mutationFn: () => api<DigestResult>('/api/updates/digest', { method: 'POST' }),
    onSuccess: r => toast(r.count ? `Digest sent (${r.count} update${r.count === 1 ? '' : 's'})` : 'Nothing to report: no image updates are known. Run Check for updates first.'),
    onError: (e: Error) => toast(`Digest failed: ${e.message}`),
  });
  const test = useMutation({ mutationFn: () => api('/api/settings/slack-test', { method: 'POST' }), onSuccess: () => toast('Test message sent to Slack'), onError: (e: Error) => toast(`Slack test failed: ${e.message}`) });
  if (!draft) return q.isError ? <ErrorNotice message={(q.error as Error | null)?.message} onRetry={() => void q.refetch()} /> : <Loading />;
  const num = (k: 'loopN' | 'loopMin' | 'remindMin' | 'diskPct') => (e: { target: { value: string } }) => setDraft({ ...draft, [k]: e.target.value as unknown as number });
  return (
    <>
      <div className="page-head"><div><h1>Settings</h1><p>Alerts, access to the API, your data, private registries, and this build.</p></div></div>
      <SectionNav items={SECTIONS} />
      <div className="settings-sections">
        <Section id="alerts" title="Alerts and notifications" sub="What gets sent, where it goes, and how quickly.">
          <div className="sec-grid">
            <div className="card"><div className="card-h"><h2>Slack</h2><div className="spacer" />{draft.slackConfigured ? <span className="badge green">configured</span> : <span className="badge gray">not configured</span>}</div><div className="card-b">
              <div className="field"><label htmlFor="wh">Incoming webhook URL</label>
                <div className="row"><input id="wh" className="input mono" type="password" autoComplete="off" placeholder={draft.webhookHint ?? 'https://hooks.slack.com/services/...'} value={hook} onChange={e => setHook(e.target.value)} />
                  <button className="btn" disabled={test.isPending || !draft.slackConfigured} onClick={() => test.mutate()}>Send test</button></div>
                <span className="sub">Stored encrypted on the server. Never shown again after saving. Leave blank to keep the current one.</span></div>
              <div className="row"><label className="switch"><input type="checkbox" aria-label="Send alerts to Slack" checked={draft.slackEnabled} onChange={e => setDraft({ ...draft, slackEnabled: e.target.checked })} /><i /></label><span>Send alerts to Slack</span></div></div></div>
            <WebhooksCard />
            <div className="card"><div className="card-h"><h2>Alert types</h2></div><div className="sub" style={{ padding: '12px 14px 0' }}>These switches are the master list for every channel: Slack and each webhook only receives the types that are on here, whatever its own filter says.</div>
              {ALERT_TYPES.map(([k, label, desc]) => (
                <div key={k} className="setting"><div className="grow"><div className="name">{label}</div><div className="sub">{desc}</div></div>
                  <label className="switch"><input type="checkbox" aria-label={label} checked={draft.rules[k]} onChange={e => setDraft({ ...draft, rules: { ...draft.rules, [k]: e.target.checked } })} /><i /></label></div>))}</div>
            <div className="sec-col">
              <div className="card"><div className="card-h"><h2>Thresholds</h2></div><div className="card-b">
                <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>Restart loop after <input className="input num" aria-label="Restarts" inputMode="numeric" value={draft.loopN} onChange={num('loopN')} /> crashes within <input className="input num" aria-label="Minutes" inputMode="numeric" value={draft.loopMin} onChange={num('loopMin')} /> minutes</div>
                <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>Alert when a host disk is <input className="input num" aria-label="Disk percent" inputMode="numeric" value={draft.diskPct} onChange={num('diskPct')} /> % full or more (50-99)</div>
                <div className="row" style={{ flexWrap: 'wrap' }}>Remind about open incidents every <input className="input num" aria-label="Reminder minutes" inputMode="numeric" value={draft.remindMin} onChange={num('remindMin')} /> minutes (0 = never)</div></div></div>
              <div className="card"><div className="card-h"><h2>Image update digest</h2></div><div className="card-b">
                <div className="row" style={{ marginBottom: 10 }}><label className="switch"><input type="checkbox" aria-label="Daily update digest" checked={draft.digest.enabled} onChange={e => setDraft({ ...draft, digest: { ...draft.digest, enabled: e.target.checked } })} /><i /></label><span>Post a daily Slack summary of available image updates</span></div>
                <div className="row" style={{ flexWrap: 'wrap' }}>Send at <select className="input" style={{ width: 90 }} aria-label="Digest hour" value={draft.digest.hour} onChange={e => setDraft({ ...draft, digest: { ...draft.digest, hour: Number(e.target.value) } })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}</select> server time ({draft.timezone})
                  <div className="spacer" /><button className="btn" disabled={digestNow.isPending || !draft.slackConfigured} onClick={() => digestNow.mutate()}>Send now</button></div>
                <div className="sub" style={{ marginTop: 8 }}>Nothing is posted on days when no updates are available. Save changes to apply the schedule.</div></div></div>
            </div>
          </div>
          <div className="sticky-save"><button className="btn primary" disabled={save.isPending} onClick={() => save.mutate()}>Save changes</button></div>
        </Section>

        <Section id="access" title="Access" sub="The admin password and the tokens scripts use.">
          <div className="sec-grid">
            <PasswordCard />
            <ApiTokensCard />
          </div>
        </Section>

        <Section id="data" title="Data" sub="Copies of the database, and how to get one back.">
          <div className="sec-grid one"><BackupCard /></div>
        </Section>

        <Section id="registry" title="Private registry" sub="Credentials for private images. They are used by the update checks only - pulls on your hosts use each host's own docker login.">
          <div className="sec-grid one"><RegistryCard /></div>
        </Section>

        <Section id="about" title="About" sub="This build, the instance it runs on, and where the project lives.">
          <div className="sec-grid"><div className="sec-col"><AboutCard /></div></div>
        </Section>
      </div>
    </>
  );
}

const SECTIONS = [
  ['alerts', 'Alerts and notifications'],
  ['access', 'Access'],
  ['data', 'Data'],
  ['registry', 'Private registry'],
  ['about', 'About'],
] as const;

/** The section bar: anchors that scroll, and the section in view is marked. */
function SectionNav({ items }: { items: readonly (readonly [string, string])[] }) {
  const [active, setActive] = useState(items[0][0]);
  useEffect(() => {
    const scroller = document.querySelector('.content') as HTMLElement | null;
    if (!scroller) return;
    // Measure against the scroller rather than using an observer: a scroll can leave several sections behind
    // at once, and the observer only reports the ones that changed.
    const pick = () => {
      const top = scroller.getBoundingClientRect().top;
      // The line sits just under the bar, whose height changes when the pills wrap.
      const bar = scroller.querySelector('.sec-nav') as HTMLElement | null;
      const line = (bar?.getBoundingClientRect().height ?? 52) + 24;
      let current = items[0][0];
      for (const [id] of items) {
        const el = document.getElementById(`s-${id}`);
        if (el && el.getBoundingClientRect().top - top <= line) current = id;
      }
      setActive(current);
    };
    pick();
    scroller.addEventListener('scroll', pick, { passive: true });
    return () => scroller.removeEventListener('scroll', pick);
  }, [items]);
  return (
    <nav className="sec-nav" aria-label="Settings sections">
      {items.map(([id, label]) => (
        <a key={id} href={`#s-${id}`} className={active === id ? 'on' : undefined} aria-current={active === id ? 'true' : undefined}
          onClick={e => { e.preventDefault(); document.getElementById(`s-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }}>{label}</a>
      ))}
    </nav>
  );
}

function Section({ id, title, sub, children }: { id: string; title: string; sub: string; children: React.ReactNode }) {
  return (
    <section className="sec" id={`s-${id}`} aria-labelledby={`h-${id}`}>
      <div className="sec-head"><h2 id={`h-${id}`}>{title}</h2><p>{sub}</p></div>
      {children}
    </section>
  );
}
