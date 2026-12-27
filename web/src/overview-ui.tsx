import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from './api';
import { AddHostModal, CheckUpdatesButton } from './components';
import { LineChart, RangeTabs } from './features';
import type { Range } from './history-ranges';
import { useMutes, usePanel } from './hooks';
import { updatesFooter, updatePath } from './links';
import { hasUpdate, type AppState, type BackupOverview, type ClusterData, type Container, type Host, type OverviewExtras, type Point } from './types';
import { ago, hostPath, Icon, mb, UpdateBadge, useToast } from './ui';
import { SelfBadge } from './self-ui';

const BAD_POD = /Back|Err|Error|OOM|Evicted|Failed|Invalid/;

/* ---------- needs attention ---------- */
export interface Attn { sev: 'red' | 'amber' | 'gray'; title: string; sub: string; to: string }

/** Everything that is not fine right now, worst first. Containers inside an unhealthy stack are folded into the stack. */
export function buildAttention(st: AppState, clusters: ClusterData[], backups?: BackupOverview): Attn[] {
  const out: Attn[] = [];
  for (const h of st.hosts) {
    if (h.onboarding && h.status !== 'online') out.push({ sev: 'amber', title: `${h.name} is waiting for setup`, sub: `Run ${h.onboarding.command} on the host`, to: hostPath(h) });
    else if (h.status === 'offline') out.push({ sev: 'red', title: `${h.name} is unreachable`, sub: h.lastError ?? 'No answer over SSH', to: hostPath(h) });
    else if (h.status === 'error') out.push({ sev: 'red', title: `${h.orchestrator === 'kubernetes' ? 'Cluster' : 'Docker'} is not usable on ${h.name}`, sub: h.lastError ?? '', to: hostPath(h) });
  }
  const badStacks = new Set(st.stacks.filter(s => s.status !== 'healthy').map(s => `${s.hostId}/${s.name}`));
  for (const s of st.stacks) {
    if (s.status === 'healthy') continue;
    out.push({ sev: s.status === 'down' ? 'red' : 'amber', title: `Stack ${s.name} is ${s.status}`, sub: `${s.hostName} · ${s.running} of ${s.total} services running`, to: `/stacks?status=attention&host=${s.hostId}` });
  }
  for (const c of st.containers) {
    const to = `/containers?state=problem&host=${c.hostId}`;
    if (c.state === 'running') {
      if (c.health === 'unhealthy') out.push({ sev: 'red', title: `${c.name} is unhealthy`, sub: `${c.hostName} · healthcheck is failing`, to: `/containers?host=${c.hostId}` });
      continue;
    }
    if (c.stack && badStacks.has(`${c.hostId}/${c.stack}`)) continue;
    if (c.state === 'restarting') out.push({ sev: 'red', title: `${c.name} keeps restarting`, sub: `${c.hostName} · ${c.statusText}`, to });
    else if (c.manualStop) out.push({ sev: 'gray', title: `${c.name} was stopped from the UI`, sub: c.hostName, to });
    else if (!c.trackedRunning) out.push({ sev: 'gray', title: `${c.name} is not running`, sub: `${c.hostName} · it was already stopped when the host was added`, to });
    else out.push({ sev: 'red', title: `${c.name} stopped`, sub: `${c.hostName} · ${c.statusText}`, to });
  }
  for (const cl of clusters) {
    const host = st.hosts.find(h => h.id === cl.hostId);
    if (!host) continue;
    const to = `/workloads?problems=1&host=${cl.hostId}`;
    for (const n of cl.nodes) {
      if (!n.ready) out.push({ sev: 'red', title: `Node ${n.name} is not ready`, sub: `${host.name}${n.reason ? ` · ${n.reason}` : ''}`, to: `/clusters/${cl.hostId}` });
      else if (n.pressure.length) out.push({ sev: 'amber', title: `Node ${n.name} under pressure`, sub: `${host.name} · ${n.pressure.join(', ')}`, to: `/clusters/${cl.hostId}` });
    }
    for (const w of cl.workloads) {
      if (w.status === 'down' || w.status === 'degraded') out.push({ sev: w.status === 'down' ? 'red' : 'amber', title: `${w.name} is ${w.status}`, sub: `${host.name} · ${w.ns} · ${w.ready} of ${w.desired} ready`, to });
    }
    const covered = new Set(cl.workloads.flatMap(w => cl.pods.filter(p => p.ns === w.ns && p.owner === w.name && p.ownerKind === w.kind).map(p => `${p.ns}/${p.name}`)));
    for (const p of cl.pods) if (!covered.has(`${p.ns}/${p.name}`) && BAD_POD.test(p.reason)) out.push({ sev: 'amber', title: `Pod ${p.name} is ${p.reason}`, sub: `${host.name} · ${p.ns}`, to });
  }
  for (const b of backups?.overview ?? []) {
    if (b.state !== 'failing') continue;
    const kind = b.kind === 'stack' ? 'Stack' : b.kind === 'volume' ? 'Volume' : 'Container';
    const plan = b.planNames[0];
    out.push({ sev: 'red', title: `Backup failed: ${b.name}`, sub: `${kind} on ${b.hostName}${plan ? ` · ${plan}` : ''}`, to: '/backups?tab=overview' });
  }
  const rank = { red: 0, amber: 1, gray: 2 } as const;
  return out.sort((a, b) => rank[a.sev] - rank[b.sev]);
}

export function AttentionCard({ items }: { items: Attn[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, 6);
  const real = items.filter(i => i.sev !== 'gray').length;
  return (
    <div className="card">
      <div className="card-h"><h2>Needs attention</h2>{real > 0 ? <span className="badge red">{real}</span> : <span className="badge green">all good</span>}</div>
      {items.length ? <>
        {shown.map((i, n) => (
          <Link key={n} to={i.to} className="list-item attn">
            <div className={`sev ${i.sev === 'red' ? 'critical' : i.sev === 'amber' ? 'warning' : 'info'}`} />
            <div style={{ flex: 1, minWidth: 0 }}><div className="name">{i.title}</div><div className="sub">{i.sub}</div></div>
            <Icon n="chev" s={14} />
          </Link>
        ))}
        {items.length > 6 && <div style={{ padding: '8px 14px' }}><button className="btn sm" onClick={() => setAll(a => !a)}>{all ? 'Show fewer' : `Show ${items.length - 6} more`}</button></div>}
      </> : <div className="empty">Nothing needs attention. Hosts, containers, stacks and workloads are all fine.</div>}
    </div>
  );
}

/* ---------- image updates ---------- */
/** Workloads whose images have something newer in the registry, with the cluster they run on. */
export function workloadUpdates(clusters: ClusterData[], hosts: Host[]) {
  const name = new Map(hosts.map(h => [h.id, h.name]));
  return clusters.flatMap(c => c.workloads
    .filter(w => w.updateState === 'update-available')
    .map(w => ({ hostId: c.hostId, hostName: name.get(c.hostId) ?? c.hostId, w })));
}

export function UpdatesCard({ containers, clusters, hosts }: { containers: Container[]; clusters: ClusterData[]; hosts: Host[] }) {
  const upd = containers.filter(hasUpdate).sort((a, b) => a.hostName.localeCompare(b.hostName) || a.name.localeCompare(b.name));
  const wl = workloadUpdates(clusters, hosts).sort((a, b) => a.hostName.localeCompare(b.hostName) || a.w.name.localeCompare(b.w.name));
  const total = upd.length + wl.length;
  // The footer points at the page that lists everything: containers when any container is behind, otherwise the
  // workloads page, which then holds every row above.
  const footer = upd.length ? updatesFooter(upd) : { to: '/workloads?updates=1', label: () => 'Open in Workloads' };
  const shown = upd.slice(0, 8);
  const wlShown = wl.slice(0, Math.max(0, 8 - shown.length));
  return (
    <div className="card">
      <div className="card-h"><h2>Image updates</h2>{total > 0 && <span className="badge accent">{total}</span>}<div className="spacer" /><CheckUpdatesButton /></div>
      {total ? <>
        {shown.map(c => (
          <Link key={c.id} to={updatePath(c)} className="list-item attn">
            <div style={{ flex: 1, minWidth: 0 }}><div className="name">{c.name} {c.self && <SelfBadge />} {c.stack && <span className="tag">{c.stack}</span>}</div><div className="sub mono" style={{ wordBreak: 'break-all' }}>{c.image} · {c.hostName}</div></div>
            <UpdateBadge c={c} />
          </Link>
        ))}
        {wlShown.map(({ hostId, hostName, w }) => (
          <Link key={`${hostId}/${w.ns}/${w.kind}/${w.name}`} to={`/workloads?host=${hostId}&q=${encodeURIComponent(w.name)}`} className="list-item attn">
            <div style={{ flex: 1, minWidth: 0 }}><div className="name">{w.name} <span className="badge plain">{w.kind}</span> <span className="tag">{hostName}</span></div><div className="sub mono" style={{ wordBreak: 'break-all' }}>{w.images.join(', ')} · {w.ns}</div></div>
            <span className="badge accent">update available</span>
          </Link>
        ))}
        <div style={{ padding: '8px 14px' }}><Link className="muted" to={footer.to} style={{ fontSize: 12 }}>{total > 8 ? `All ${total} updates` : footer.label(total)}</Link></div>
      </> : <div className="empty">Everything is on the latest image.</div>}
    </div>
  );
}

/* ---------- top resource users ---------- */
export function TopUsersCard({ containers, clusters, hosts }: { containers: Container[]; clusters: ClusterData[]; hosts: Host[] }) {
  const [by, setBy] = useState<'mem' | 'cpu'>('mem');
  const panel = usePanel();
  const rows = useMemo(() => {
    const list: { key: string; name: string; where: string; mem: number; cpu: number; open: () => void; to?: string }[] = [];
    for (const c of containers) if (c.state === 'running') list.push({ key: c.id, name: c.name, where: c.hostName, mem: c.memBytes, cpu: c.cpu, open: () => panel.open(c.id) });
    for (const cl of clusters) {
      const host = hosts.find(h => h.id === cl.hostId)?.name ?? '';
      for (const p of cl.pods) if (p.mem > 0 || p.cpu > 0) list.push({ key: `${cl.hostId}/${p.ns}/${p.name}`, name: p.name, where: `${host} · ${p.ns}`, mem: p.mem, cpu: p.cpu * 100, open: () => undefined, to: `/workloads?host=${cl.hostId}&ns=${p.ns}` });
    }
    return list.sort((a, b) => b[by] - a[by]).slice(0, 5);
  }, [containers, clusters, hosts, by, panel]);
  const top = Math.max(1, ...rows.map(r => r[by]));
  return (
    <div className="card">
      <div className="card-h"><h2>Top resource users</h2><div className="spacer" />
        <div className="chips"><button className={`chip ${by === 'mem' ? 'on' : ''}`} onClick={() => setBy('mem')}>Memory</button><button className={`chip ${by === 'cpu' ? 'on' : ''}`} onClick={() => setBy('cpu')}>CPU</button></div></div>
      {rows.length ? rows.map(r => {
        const inner = (<>
          <div style={{ flex: 1, minWidth: 0 }}><div className="name">{r.name}</div><div className="sub">{r.where}</div></div>
          <span className="bar" style={{ width: 90 }}><i style={{ width: `${Math.max(2, (r[by] / top) * 100)}%` }} /></span>
          <span className="mono" style={{ width: 74, textAlign: 'right' }}>{by === 'mem' ? mb(r.mem) : `${r.cpu.toFixed(1)}%`}</span>
        </>);
        return r.to ? <Link key={r.key} to={r.to} className="list-item attn">{inner}</Link>
          : <div key={r.key} className="list-item attn" style={{ cursor: 'pointer' }} role="button" tabIndex={0} onClick={r.open} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); r.open(); } }}>{inner}</div>;
      }) : <div className="empty">No usage data yet.</div>}
    </div>
  );
}

/* ---------- restart leaderboard ---------- */
export function CrashesCard({ extras, clusters, hosts }: { extras: OverviewExtras | undefined; clusters: ClusterData[]; hosts: Host[] }) {
  const docker = extras?.crashes ?? [];
  const pods = clusters.flatMap(cl => cl.pods.filter(p => p.restarts > 0).map(p => ({ ...p, host: hosts.find(h => h.id === cl.hostId)?.name ?? '', hostId: cl.hostId })))
    .sort((a, b) => b.restarts - a.restarts).slice(0, 5);
  return (
    <div className="card">
      <div className="card-h"><h2>Restarts</h2><span className="sub">containers that exited most often</span></div>
      {docker.length > 0 && <>
        <div className="sub" style={{ padding: '8px 14px 0' }}>Docker, last 24 hours</div>
        {docker.slice(0, 5).map(c => (
          <Link key={`${c.hostId}/${c.name}`} to={`/events?host=${c.hostId}`} className="list-item attn">
            <div style={{ flex: 1, minWidth: 0 }}><div className="name">{c.name}</div><div className="sub">{c.hostName} · last {ago(c.lastAt)}</div></div>
            <span className={`badge ${c.count >= 3 ? 'red' : 'amber'}`}>{c.count}x</span>
          </Link>))}
      </>}
      {pods.length > 0 && <>
        <div className="sub" style={{ padding: '8px 14px 0' }}>Kubernetes pods, since the pod started</div>
        {pods.map(p => (
          <Link key={`${p.ns}/${p.name}`} to={`/workloads?host=${p.hostId}&ns=${p.ns}`} className="list-item attn">
            <div style={{ flex: 1, minWidth: 0 }}><div className="name">{p.name}</div><div className="sub">{p.host} · {p.ns}</div></div>
            <span className={`badge ${p.restarts >= 10 ? 'red' : 'amber'}`}>{p.restarts}x</span>
          </Link>))}
      </>}
      {!docker.length && !pods.length && <div className="empty">No container exited unexpectedly in the last 24 hours, and no pod has restarted.</div>}
    </div>
  );
}

/* ---------- fleet trend ---------- */
export function TrendCard() {
  const [range, setRange] = useState<Range>('24h');
  const q = useQuery({ queryKey: ['history', 'fleet', range], queryFn: () => api<Point[]>(`/api/history/fleet?range=${range}`), refetchInterval: 60000 });
  const data = q.data;
  const cpu = useMemo(() => (data ?? []).map(p => ({ t: p.t, v: p.cpu })), [data]);
  const mem = useMemo(() => (data ?? []).map(p => ({ t: p.t, v: p.mem })), [data]);
  const pct = (v: number) => `${Math.round(v)}%`;
  return (
    <div className="card">
      <div className="card-h"><h2>Fleet trend</h2><span className="sub">average across all hosts and clusters</span><div className="spacer" /><RangeTabs value={range} onChange={setRange} /></div>
      <div className="card-b two" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
        <LineChart title="CPU load" pts={cpu} max={100} fmt={pct} range={range} />
        <LineChart title="Memory used" pts={mem} max={100} fmt={pct} range={range} />
      </div>
    </div>
  );
}

/* ---------- mutes strip ---------- */
export function MutesStrip() {
  const q = useMutes();
  const list = q.data ?? [];
  if (!list.length) return null;
  const now = Date.now();
  const label = (m: (typeof list)[number]) => `${m.scope === 'host' ? m.hostName : `${m.target} on ${m.hostName}`} ${m.startsAt > now ? `from ${new Date(m.startsAt).toLocaleString()}` : `until ${new Date(m.endsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`}`;
  return (
    <div className="banner">
      <b>Alerts muted:</b> {list.slice(0, 3).map(label).join(' · ')}{list.length > 3 ? ` · and ${list.length - 3} more` : ''}. Incidents still open, but nothing is sent to any notification channel. <Link to="/alerts">Manage mutes</Link>
    </div>
  );
}

/* ---------- quick actions ---------- */
export function QuickActions({ hosts }: { hosts: Host[] }) {
  const qc = useQueryClient(); const toast = useToast();
  const [modal, setModal] = useState<null | 'ssh' | 'kubeconfig'>(null);
  const pollAll = useMutation({
    mutationFn: () => Promise.all(hosts.map(h => api(`/api/hosts/${h.id}/refresh`, { method: 'POST' }))),
    onSuccess: () => { void qc.invalidateQueries(); toast(`Polled ${hosts.length} host${hosts.length === 1 ? '' : 's'}`); },
    onError: (e: Error) => toast(`Poll failed: ${e.message}`),
  });
  return (
    <>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button className="btn" onClick={() => setModal('ssh')}><Icon n="plus" s={14} />Add host</button>
        <button className="btn" onClick={() => setModal('kubeconfig')}><Icon n="plus" s={14} />Add cluster</button>
        <button className="btn" disabled={pollAll.isPending || !hosts.length} onClick={() => pollAll.mutate()}><Icon n="restart" s={14} />{pollAll.isPending ? 'Polling...' : 'Poll all'}</button>
      </div>
      {modal && <AddHostModal initialKind={modal} title={modal === 'kubeconfig' ? 'Add cluster' : undefined} onClose={() => setModal(null)} />}
    </>
  );
}
