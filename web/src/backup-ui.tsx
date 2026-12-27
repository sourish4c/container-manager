import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, apiUpload } from './api';
import { useAppState } from './hooks';
import { ItemTagFilter, TagChips, useItemTag } from './filters';
import { TagEditor } from './tags-ui';
import { PageToolbar, Pager, useListSize, useUrlPage } from './paging-ui';
import { showJob } from './update-progress';
import { ago, copyText, fmtBytes, Icon, Modal, useConfirm, useToast } from './ui';
import { backupSourceTouchesSelf, restoreSelfBlock } from './self';
import type {
  BackupInspection, BackupOverview, BackupOverviewItem, BackupPlanView, BackupRetentionView, BackupRunView, BackupScheduleView,
  BackupKeyView, BackupSnapshotView, BackupSourceKind, BackupSourceRef, BackupTargetView, BackupVolumeEntry, Host,
} from './types';

type Tab = 'overview' | 'backups' | 'plans' | 'runs' | 'targets';
const TABS: Array<[Tab, string]> = [['overview', 'Overview'], ['backups', 'Backups'], ['plans', 'Plans'], ['runs', 'Runs'], ['targets', 'Targets']];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const srcIcon = (kind: BackupSourceKind | string): string => kind === 'stack' ? 'layers' : kind === 'volume' ? 'database' : 'box';
const srcLabel = (kind: BackupSourceKind | string): string => kind === 'stack' ? 'Stack' : kind === 'volume' ? 'Volume' : 'Container';
const srcKey = (s: BackupSourceRef): string => `${s.hostId}:${s.kind}:${s.name}`;
const badgeClass = (status: string | null | undefined): string =>
  status === 'succeeded' || status === 'protected' ? 'green' : status === 'with_warnings' || status === 'stale' ? 'amber' : status === 'failed' || status === 'failing' ? 'red' : status === 'running' ? 'accent' : 'gray';
const readableStatus = (s: string | null | undefined): string => !s ? '—' : s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
const scheduleText = (s: BackupScheduleView): string => {
  if (s.kind === 'manual') return 'Manual';
  const t = `${String(s.hour ?? 2).padStart(2, '0')}:${String(s.minute ?? 0).padStart(2, '0')}`;
  if (s.kind === 'daily') return `daily ${t}`;
  if (s.kind === 'weekly') return `weekly ${WEEKDAYS[s.weekday ?? 0]} ${t}`;
  if (s.kind === 'cron') return `cron ${s.cron ?? ''}`;
  return `every ${s.intervalHours ?? 6}h at :${String(s.minute ?? 0).padStart(2, '0')}`;
};
const when = (ts: number | null | undefined): string => !ts ? 'Never' : `${ago(ts)}`;
const stamp = (ts: number): string => new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/* ---- page dialog context: any table/dialog can open "Back up …" ---- */
const BackupCtx = createContext<{ open: (s: BackupSourceRef) => void }>({ open: () => {} });
export const useBackup = () => useContext(BackupCtx);
export function BackupProvider({ children }: { children: ReactNode }) {
  const [source, setSource] = useState<BackupSourceRef | null>(null);
  useEffect(() => {
    const onOpen = (e: Event) => { const d = (e as CustomEvent).detail as BackupSourceRef | undefined; if (d) setSource(d); };
    window.addEventListener('cm-open-backup', onOpen);
    return () => window.removeEventListener('cm-open-backup', onOpen);
  }, []);
  return (
    <BackupCtx.Provider value={{ open: setSource }}>
      {children}
      {source && <BackupDialog source={source} onClose={() => setSource(null)} />}
    </BackupCtx.Provider>
  );
}

/** Overview-page widget: the latest 5 snapshots, mirroring the Backups table without its destructive actions. */
export function BackupWidget() {
  const q = useQuery({ queryKey: ['backups', 'snapshots', 'widget'], queryFn: () => api<BackupSnapshotView[]>('/api/backups/snapshots?limit=5'), refetchInterval: 120000 });
  const rows = (q.data ?? []).slice(0, 5);
  return (
    <div className="card">
      <div className="card-h"><h2>Backups</h2><div className="spacer" /><Link className="muted" to="/backups?tab=backups" style={{ fontSize: 12 }}>All backups</Link></div>
      {rows.length > 0 ? rows.map(r => (
        <Link key={r.id} to={`/backups?tab=backups&q=${encodeURIComponent(r.sourceName)}`} className="list-item attn">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="name"><Icon n={srcIcon(r.sourceKind)} s={14} /> {r.sourceName}</div>
            <div className="sub">{srcLabel(r.sourceKind)} · {r.hostName}{r.planName ? ` · ${r.planName}` : ' · Manual'}</div>
            <div className="sub">{r.targetName ?? '—'} · {fmtBytes(r.sizeBytes)}</div>
          </div>
          <div style={{ textAlign: 'right', flex: 'none' }}>
            <span className={`badge ${badgeClass(r.status)}`}>{readableStatus(r.status)}</span>
            <div className="sub" style={{ marginTop: 3 }}>{when(r.createdAt)}</div>
          </div>
        </Link>
      )) : <div className="empty">{q.isLoading ? 'Loading backups...' : <>No backups yet. <Link to="/backups">Open Backups</Link> to add a target and back up a stack or container.</>}</div>}
    </div>
  );
}

export function BackupPage() {
  const [sp, setSp] = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const tab = (TABS.some(([k]) => k === sp.get('tab')) ? sp.get('tab') : 'overview') as Tab;
  const setTab = (t: Tab) => {
    const n = new URLSearchParams(sp);
    if (t === 'overview') n.delete('tab'); else n.set('tab', t);
    n.delete('page'); n.delete('q');
    setSp(n, { replace: true });
  };
  const ovQ = useQuery({ queryKey: ['backups', 'overview'], queryFn: () => api<BackupOverview>('/api/backups/overview'), refetchInterval: 60000 });
  const snapQ = useQuery({ queryKey: ['backups', 'snapshots'], queryFn: () => api<BackupSnapshotView[]>('/api/backups/snapshots'), refetchInterval: 60000 });
  const plansQ = useQuery({ queryKey: ['backups', 'plans'], queryFn: () => api<BackupPlanView[]>('/api/backups/plans'), refetchInterval: 60000 });
  const runsQ = useQuery({ queryKey: ['backups', 'runs'], queryFn: () => api<BackupRunView[]>('/api/backups/runs'), refetchInterval: 30000 });
  const targetsQ = useQuery({ queryKey: ['backups', 'targets'], queryFn: () => api<BackupTargetView[]>('/api/backups/targets'), refetchInterval: 60000 });
  const keysQ = useQuery({ queryKey: ['backups', 'keys'], queryFn: () => api<BackupKeyView[]>('/api/backups/keys'), refetchInterval: 60000 });
  const counts = ovQ.data?.counts;
  const tabCount: Record<Tab, number | undefined> = {
    overview: counts?.all, backups: counts?.snapshots, plans: counts?.plans, runs: counts?.runs, targets: counts?.targets,
  };
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['backups'] }); toast('Refreshing backups...'); };
  const openBackupsFor = (src: BackupSourceRef) => {
    const n = new URLSearchParams(sp);
    n.set('tab', 'backups'); n.set('q', src.name); n.delete('page');
    setSp(n, { replace: true });
  };
  const retryRun = async (r: BackupRunView) => {
    if (r.planId) {
      try {
        const res = await api<{ jobId: string }>(`/api/backups/plans/${encodeURIComponent(r.planId)}/run`, { method: 'POST' });
        toast('Backup plan started'); showJob(res.jobId); void qc.invalidateQueries({ queryKey: ['backups'] });
      } catch (e) { toast((e as Error).message); }
    } else if (r.contents[0]) {
      const first = r.contents[0]!;
      // A manual run can be retried by opening the same source in the dialog via the provider.
      window.dispatchEvent(new CustomEvent('cm-open-backup', { detail: { kind: first.kind, hostId: first.hostId, name: first.name } }));
    }
  };
  return (
    <>
      <div className="page-head">
        <div><h1>Backups</h1><p>Back up the data of stacks, containers and volumes. Snapshots are portable and keep compose files, volumes, configuration and database dumps.</p></div>
        <div className="spacer" />
        <button className="btn icon" onClick={refresh} aria-label="Refresh backups" title="Refresh"><Icon n="restart" s={14} /></button>
      </div>
      <div className="backup-tabs" role="tablist" aria-label="Backup sections">
        {TABS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`chip ${tab === k ? 'on' : ''}`} onClick={() => setTab(k)}>
            {label}{tabCount[k] !== undefined && <span className="tab-count">{tabCount[k]}</span>}
          </button>
        ))}
      </div>
      {tab === 'overview' && <OverviewTab data={ovQ.data} loading={ovQ.isLoading} onSnapshots={openBackupsFor} />}
      {tab === 'backups' && <BackupsTab rows={snapQ.data} loading={snapQ.isLoading} initialQ={sp.get('q') ?? ''} targets={targetsQ.data ?? []} />}
      {tab === 'plans' && <PlansTab plans={plansQ.data ?? []} targets={targetsQ.data ?? []} keys={keysQ.data ?? []} items={ovQ.data?.overview ?? []} loading={plansQ.isLoading} />}
      {tab === 'runs' && <RunsTab runs={runsQ.data ?? []} loading={runsQ.isLoading} onRetry={retryRun} />}
      {tab === 'targets' && <TargetsTab targets={targetsQ.data ?? []} keys={keysQ.data ?? []} loading={targetsQ.isLoading} />}
    </>
  );
}

/* ---- Overview ---- */
function OverviewTab({ data, loading, onSnapshots }: { data?: BackupOverview; loading: boolean; onSnapshots: (s: BackupSourceRef) => void }) {
  const backup = useBackup();
  const [filter, setFilter] = useState<'all' | 'with' | 'unprotected' | 'failing' | 'stale'>('all');
  const [q, setQ] = useState('');
  const [size, setSize] = useListSize();
  const all = data?.overview ?? [];
  const filtered = all.filter(it => {
    if (filter === 'with' && it.backupCount === 0) return false;
    if (filter === 'unprotected' && it.backupCount !== 0) return false;
    if (filter === 'failing' && it.state !== 'failing') return false;
    if (filter === 'stale' && it.state !== 'stale') return false;
    if (q && !`${it.name} ${it.hostName} ${it.planNames.join(' ')} ${it.targetName ?? ''}`.toLowerCase().includes(q.toLowerCase())) return false;
    return true;
  });
  const resetKey = `${filter}:${q}`;
  const [page, setPage] = useUrlPage(filtered.length, size, resetKey, !loading);
  const totalPages = Math.max(1, Math.ceil(filtered.length / size));
  const shown = filtered.slice((page - 1) * size, page * size);
  const counts = data?.counts;
  const chip = (k: typeof filter, label: string, n?: number) => (
    <button className={`chip ${filter === k ? 'on' : ''}`} onClick={() => setFilter(k)}>{label}{n !== undefined && <span className="tab-count">{n}</span>}</button>
  );
  return (
    <>
      <div className="backup-toolbar">
        <div className="search" style={{ width: 280, maxWidth: '100%' }}><Icon n="search" s={14} /><input className="with-icon" placeholder="Search by name, plan, target..." aria-label="Search backup sources" value={q} onChange={e => setQ(e.target.value)} /></div>
        <div className="chips">
          {chip('all', 'All', counts?.all)}{chip('with', 'With backups', counts?.withBackups)}{chip('unprotected', 'Unprotected', counts?.unprotected)}{chip('failing', 'Failing', counts?.failing)}{chip('stale', 'Stale', counts?.stale)}
        </div>
        <div className="spacer" />
        <span className="sub">{filtered.length} item{filtered.length === 1 ? '' : 's'}</span>
      </div>
      <PageToolbar total={filtered.length} page={page} size={size} onPage={setPage} onSize={setSize} />
      <div className="card tbl-wrap">
        <table className="backup-table">
          <colgroup><col style={{ width: '16%' }} /><col style={{ width: '10.5%' }} /><col style={{ width: '15%' }} /><col style={{ width: '14%' }} /><col style={{ width: '12%' }} /><col style={{ width: '7%' }} /><col style={{ width: '9%' }} /><col style={{ width: '16.5%' }} /></colgroup>
          <thead><tr><th>Name</th><th>Kind</th><th>Last backup</th><th>Plan</th><th>Target</th><th className="r">Size</th><th className="r">Backups</th><th /></tr></thead>
          <tbody>
            {loading && <tr><td colSpan={8} className="empty">Loading backup sources...</td></tr>}
            {!loading && shown.length === 0 && <tr><td colSpan={8} className="empty">{all.length === 0 ? 'No Docker hosts or containers yet.' : 'No backup source matches these filters.'}</td></tr>}
            {shown.map(it => (
              <tr key={it.key}>
                <td><div className="name"><Icon n={srcIcon(it.kind)} s={14} /> {it.name}</div><div className="sub">{it.hostName}{it.kind === 'volume' && it.usedBy.length ? ` · used by ${it.usedBy.slice(0, 3).join(', ')}${it.usedBy.length > 3 ? '…' : ''}` : ''}</div></td>
                <td><span className="badge plain">{srcLabel(it.kind)}</span></td>
                <td><div>{when(it.lastBackupAt)}</div>{it.lastStatus && <div style={{ marginTop: 4 }}><span className={`badge ${badgeClass(it.lastStatus)}`}>{readableStatus(it.lastStatus)}</span></div>}{it.state === 'failing' && <div className="sub" style={{ color: 'var(--red)' }}>Last run failed</div>}</td>
                <td>{it.planNames.length ? it.planNames.join(', ') : <span className="faint">No plan</span>}</td>
                <td>{it.targetName ?? <span className="faint">—</span>}</td>
                <td className="r mono">{it.lastSize == null ? '—' : fmtBytes(it.lastSize)}</td>
                <td className="r mono">{it.backupCount}</td>
                <td className="r">
                  <div className="row-actions">
                    {it.backupCount > 0 && <button className="btn sm" onClick={() => onSnapshots({ kind: it.kind, hostId: it.hostId, name: it.name })}>Snapshots</button>}
                    <button className="btn sm primary" onClick={() => backup.open({ kind: it.kind, hostId: it.hostId, name: it.name })}><Icon n="archive" s={12} />Back up</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {totalPages > 1 && <div className="pager-bottom"><Pager page={page} pages={totalPages} onPage={setPage} /></div>}
    </>
  );
}
/* ---- Backups (snapshots) ---- */
function BackupsTab({ rows, loading, initialQ, targets }: { rows?: BackupSnapshotView[]; loading: boolean; initialQ: string; targets: BackupTargetView[] }) {
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const [kind, setKind] = useState<'all' | 'stack' | 'container' | 'volume'>('all');
  const [q, setQ] = useState(initialQ);
  const [sort, setSort] = useState<'created' | 'contents' | 'size'>('created');
  const [size, setSize] = useListSize();
  const [busy, setBusy] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [restoring, setRestoring] = useState<BackupSnapshotView | null>(null);
  const [tagsFor, setTagsFor] = useState<BackupSnapshotView | null>(null);
  const [itemTag, setItemTag] = useItemTag();
  useEffect(() => { setQ(initialQ); }, [initialQ]);
  const tagOptions = [...new Set((rows ?? []).flatMap(r => r.tags))].sort();
  const list = (rows ?? []).filter(r => {
    if (kind !== 'all' && r.sourceKind !== kind) return false;
    if (itemTag && !r.tags.includes(itemTag)) return false;
    if (q && !`${r.sourceName} ${r.hostName} ${r.targetName ?? ''} ${r.planName ?? ''} ${r.tags.join(' ')}`.toLowerCase().includes(q.toLowerCase())) return false;
    return true;
  }).sort((a, b) => sort === 'size' ? b.sizeBytes - a.sizeBytes : sort === 'contents' ? a.sourceName.localeCompare(b.sourceName) : b.createdAt - a.createdAt);
  const [page, setPage] = useUrlPage(list.length, size, `${kind}:${itemTag}:${q}:${sort}`, !loading);
  const totalPages = Math.max(1, Math.ceil(list.length / size));
  const shown = list.slice((page - 1) * size, page * size);
  const verify = async (r: BackupSnapshotView) => {
    setBusy(r.id);
    try { await api<{ ok: boolean; checksum: string }>(`/api/backups/snapshots/${encodeURIComponent(r.id)}/verify`, { method: 'POST' }); toast('Backup checksum verified'); }
    catch (e) { toast((e as Error).message); } finally { setBusy(null); void qc.invalidateQueries({ queryKey: ['backups'] }); }
  };
  const del = async (r: BackupSnapshotView) => {
    if (!(await confirm({ title: 'Delete backup', danger: true, ok: 'Delete', body: <>Delete the snapshot <b>{r.sourceName}</b> from <b>{r.targetName ?? 'its target'}</b> ({fmtBytes(r.sizeBytes)})? This cannot be undone.</> }))) return;
    setBusy(r.id);
    try { await api(`/api/backups/snapshots/${encodeURIComponent(r.id)}`, { method: 'DELETE' }); toast('Backup deleted'); void qc.invalidateQueries({ queryKey: ['backups'] }); }
    catch (e) { toast((e as Error).message); } finally { setBusy(null); }
  };
  return (
    <>
      <div className="backup-toolbar">
        <div className="search" style={{ width: 280, maxWidth: '100%' }}><Icon n="search" s={14} /><input className="with-icon" placeholder="Search snapshots, targets, plans..." aria-label="Search backups" value={q} onChange={e => setQ(e.target.value)} /></div>
        <div className="chips">
          {(['all', 'stack', 'container', 'volume'] as const).map(k => <button key={k} className={`chip ${kind === k ? 'on' : ''}`} onClick={() => setKind(k)}>{k === 'all' ? 'All' : `${srcLabel(k)}s`}</button>)}
        </div>
        <ItemTagFilter tags={tagOptions} value={itemTag} onChange={setItemTag} label="snapshot tags" />
        <div className="spacer" />
        <select className="input" style={{ width: 'auto' }} value={sort} onChange={e => setSort(e.target.value as typeof sort)} aria-label="Sort backups">
          <option value="created">Sort: Created</option><option value="contents">Sort: Contents</option><option value="size">Sort: Size</option>
        </select>
        <button className="btn primary" onClick={() => setImporting(true)} disabled={targets.length === 0}><Icon n="up" s={14} />Import</button>
      </div>
      <PageToolbar total={list.length} page={page} size={size} onPage={setPage} onSize={setSize} />
      <div className="card tbl-wrap">
        <table className="backup-table">
          <colgroup><col style={{ width: '22%' }} /><col style={{ width: '14%' }} /><col style={{ width: '12%' }} /><col style={{ width: '8%' }} /><col style={{ width: '18%' }} /><col style={{ width: '26%' }} /></colgroup>
          <thead><tr><th>Contents</th><th>Created</th><th>Target</th><th className="r">Size</th><th>Status</th><th /></tr></thead>
          <tbody>
            {loading && <tr><td colSpan={6} className="empty">Loading backups...</td></tr>}
            {!loading && !shown.length && <tr><td colSpan={6} className="empty">{rows?.length ? 'No backup matches these filters.' : 'No backups yet. Back up a stack or container from its table, or run a plan.'}</td></tr>}
            {shown.map(r => (
              <tr key={r.id}>
                <td><div className="name"><Icon n={srcIcon(r.sourceKind)} s={14} /> {r.sourceName}</div><div className="sub">{srcLabel(r.sourceKind)} · {r.hostName}{r.planName ? ` · ${r.planName}` : ' · manual'}</div>{r.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={r.tags} /></div>}</td>
                <td><div>{when(r.createdAt)}</div><div className="sub mono">{stamp(r.createdAt)}</div></td>
                <td>{r.targetName ?? '—'} <span className="badge plain" style={{ marginLeft: 4 }}>{r.targetKind ?? 'target'}</span></td>
                <td className="r mono" title={r.checksum ? `SHA-256 ${r.checksum}` : undefined}>{fmtBytes(r.sizeBytes)}</td>
                <td>
                  <div><span className={`badge ${badgeClass(r.status)}`}>{readableStatus(r.status)}</span></div>
                  <div className="row" style={{ gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
                    {r.origin === 'import' && <span className="badge gray">imported</span>}
                    {r.keyName && <span className="badge plain" title={`Encrypted with ${r.keyName}`}><Icon n="lock" s={10} /></span>}
                    {r.verifiedAt ? <span className="badge green" title="Checksum verified">Verified</span> : r.verifyError ? <span className="badge red" title={r.verifyError}>Verify failed</span> : null}
                    {(r.retention ?? []).length > 0 && <span className="badge plain ret-badge" title="Retention buckets: Latest, Daily, Weekly, Monthly">{(r.retention ?? []).join(' ')}</span>}
                  </div>
                  {r.warnings.length > 0 && <div className="sub" title={r.warnings.join('\n')}>{r.warnings.length} warning{r.warnings.length === 1 ? '' : 's'}</div>}
                </td>
                <td className="r">
                  <div className="row-actions">
                    <button className="btn sm" onClick={() => setTagsFor(r)} title={`Edit tags for ${r.sourceName}`} aria-label={`Edit tags for ${r.sourceName}`}><Icon n="tag" s={13} />Tags</button>
                    <a className="btn sm" href={`/api/backups/snapshots/${encodeURIComponent(r.id)}/download`} download title="Download backup archive"><Icon n="down" s={13} />Download</a>
                    {(r.sourceKind === 'stack' || r.sourceKind === 'volume') && <button className="btn sm icon" onClick={() => setRestoring(r)} title="Restore this snapshot" aria-label={`Restore ${r.sourceName}`}><Icon n="up" s={13} /></button>}
                    <button className="btn sm icon" disabled={busy === r.id} onClick={() => void verify(r)} aria-label={`Verify backup ${r.sourceName}`} title="Verify checksum"><Icon n="shield" s={13} /></button>
                    <button className="btn sm danger icon" disabled={busy === r.id} onClick={() => void del(r)} aria-label={`Delete backup ${r.sourceName}`}><Icon n="trash" s={13} /></button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {importing && <ImportModal targets={targets} onClose={() => setImporting(false)} />}
      {restoring && <RestoreModal snapshot={restoring} onClose={() => setRestoring(null)} />}
      {tagsFor && <TagEditor kind="backup_snapshot" id={tagsFor.id} title={`Tags: ${tagsFor.sourceName}`} tags={tagsFor.tags} suggestions={(rows ?? []).flatMap(r => r.tags)} onClose={() => setTagsFor(null)} />}
      {totalPages > 1 && <div className="pager-bottom"><Pager page={page} pages={totalPages} onPage={setPage} /></div>}
    </>
  );
}

/* ---- Plans ---- */
function PlansTab({ plans, targets, keys, items, loading }: { plans: BackupPlanView[]; targets: BackupTargetView[]; keys: BackupKeyView[]; items: BackupOverviewItem[]; loading: boolean }) {
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const [editing, setEditing] = useState<BackupPlanView | 'new' | null>(null);
  const [tagsFor, setTagsFor] = useState<BackupPlanView | null>(null);
  const [itemTag, setItemTag] = useItemTag();
  const [busy, setBusy] = useState<string | null>(null);
  const tagOptions = [...new Set(plans.flatMap(p => p.tags))].sort();
  const visiblePlans = plans.filter(p => !itemTag || p.tags.includes(itemTag));
  const run = async (p: BackupPlanView) => {
    setBusy(p.id);
    try { const r = await api<{ jobId: string }>(`/api/backups/plans/${encodeURIComponent(p.id)}/run`, { method: 'POST' }); toast(`Plan "${p.name}" started`); showJob(r.jobId); void qc.invalidateQueries({ queryKey: ['backups'] }); }
    catch (e) { toast((e as Error).message); } finally { setBusy(null); }
  };
  const del = async (p: BackupPlanView) => {
    if (!(await confirm({ title: 'Delete plan', danger: true, ok: 'Delete', body: <>Delete the plan <b>{p.name}</b>? Existing snapshots are kept.</> }))) return;
    try { await api(`/api/backups/plans/${encodeURIComponent(p.id)}`, { method: 'DELETE' }); toast('Plan deleted'); void qc.invalidateQueries({ queryKey: ['backups'] }); }
    catch (e) { toast((e as Error).message); }
  };
  return (
    <>
      <div className="backup-toolbar">
        <span className="sub">Scheduled and manual backup plans. Retention keeps latest, daily, weekly and monthly snapshots.</span>
        <ItemTagFilter tags={tagOptions} value={itemTag} onChange={setItemTag} label="plan tags" />
        <div className="spacer" />
        <button className="btn primary" onClick={() => setEditing('new')}><Icon n="plus" s={14} />New plan</button>
      </div>
      <div className="card tbl-wrap">
        <table className="backup-table">
          <colgroup><col style={{ width: '18%' }} /><col style={{ width: '19%' }} /><col style={{ width: '18%' }} /><col style={{ width: '12%' }} /><col style={{ width: '15%' }} /><col style={{ width: '18%' }} /></colgroup>
          <thead><tr><th>Name</th><th>Contents</th><th>Schedule</th><th>Retention</th><th>Last run</th><th /></tr></thead>
          <tbody>
            {loading && <tr><td colSpan={6} className="empty">Loading plans...</td></tr>}
            {!loading && visiblePlans.length === 0 && <tr><td colSpan={6} className="empty">{plans.length ? 'No backup plans match this filter.' : 'No backup plans yet. Create one to schedule backups.'}</td></tr>}
            {visiblePlans.map(p => (
              <tr key={p.id}>
                <td><div className="name"><Icon n="clock" s={14} /> {p.name}</div><div className="sub">{p.targetName ?? 'target'}{p.keyName ? ` · key ${p.keyName}` : ''} · {p.enabled ? 'enabled' : 'paused'}</div>{p.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={p.tags} /></div>}</td>
                <td>{p.items.length === 0 ? <span className="faint">none</span> : p.items.map(i => i.name).join(', ')}<div className="sub">{p.items.length} item{p.items.length === 1 ? '' : 's'}</div></td>
                <td>{scheduleText(p.schedule)}{p.nextRunAt && p.schedule.kind !== 'manual' && <div className="sub">next {new Date(p.nextRunAt).toLocaleString()}</div>}</td>
                <td className="mono">{p.retentionLabel}</td>
                <td>{p.lastRunStatus ? <><div><span className={`badge ${badgeClass(p.lastRunStatus)}`}>{readableStatus(p.lastRunStatus)}</span></div><div className="sub">{when(p.lastRunAt)}</div></> : <span className="faint">Never</span>}</td>
                <td className="r">
                  <div className="row-actions">
                    <button className="btn sm primary" disabled={busy === p.id} onClick={() => void run(p)}><Icon n="play" s={12} />Run now</button>
                    <button className="btn sm" onClick={() => setTagsFor(p)} title={`Edit tags for ${p.name}`} aria-label={`Edit tags for ${p.name}`}><Icon n="tag" s={13} />Tags</button>
                    <button className="btn sm" onClick={() => setEditing(p)}>Edit</button>
                    <button className="btn sm danger icon" onClick={() => void del(p)} aria-label={`Delete plan ${p.name}`}><Icon n="trash" s={13} /></button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && <PlanModal plan={editing === 'new' ? null : editing} targets={targets} keys={keys} items={items} onClose={() => setEditing(null)} />}
      {tagsFor && <TagEditor kind="backup_plan" id={tagsFor.id} title={`Tags: ${tagsFor.name}`} tags={tagsFor.tags} suggestions={plans.flatMap(p => p.tags)} onClose={() => setTagsFor(null)} />}
    </>
  );
}

function PlanModal({ plan, targets, keys, items, onClose }: { plan: BackupPlanView | null; targets: BackupTargetView[]; keys: BackupKeyView[]; items: BackupOverviewItem[]; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const containers = useAppState().data?.containers ?? [];
  const [name, setName] = useState(plan?.name ?? '');
  const [targetId, setTargetId] = useState(plan?.targetId ?? targets.find(t => t.isDefault)?.id ?? targets[0]?.id ?? '');
  const [keyId, setKeyId] = useState(plan?.keyId ?? '');
  const [selected, setSelected] = useState<Set<string>>(() => new Set((plan?.items ?? []).map(srcKey)));
  const [schedule, setSchedule] = useState<BackupScheduleView>(plan?.schedule ?? { kind: 'manual', hour: 2, minute: 0, weekday: 1, intervalHours: 6, cron: '0 2 * * *' });
  const [retention, setRetention] = useState<BackupRetentionView>(plan?.retention ?? { latest: 3, daily: 7, weekly: 4, monthly: 6 });
  const opts = plan?.options;
  const [opt, setOpt] = useState({
    volumes: opts?.volumes !== false, anonymous: opts?.anonymous !== false, stackFolder: opts?.stackFolder !== false,
    config: opts?.config !== false, dbDumps: opts?.dbDumps !== false, dbRaw: opts?.dbRaw !== false,
    pause: opts?.pause !== false, pauseOthers: opts?.pauseOthers === true,
  });
  const [enabled, setEnabled] = useState(plan?.enabled !== false);
  const [tags, setTags] = useState(plan?.tags.join(', ') ?? '');
  const [busy, setBusy] = useState(false);
  const selfTouches = items.some(i => selected.has(i.key) && backupSourceTouchesSelf({ kind: i.kind, hostId: i.hostId, name: i.name }, containers));
  const target = targets.find(t => t.id === targetId);
  const toggle = (key: string) => setSelected(prev => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const save = async () => {
    if (!name.trim()) { toast('Name is required'); return; }
    if (!targetId) { toast('Pick a backup target'); return; }
    if (selected.size === 0) { toast('Pick at least one stack, container or volume'); return; }
    if (target?.kind === 'local') {
      const bad = items.filter(i => selected.has(i.key) && i.hostId !== target.hostId);
      if (bad.length) { toast(`Local target "${target.name}" only works for host ${target.hostName ?? target.hostId}`); return; }
    }
    const preserved = plan ? {
      binds: plan.options.binds,
      ...(plan.options.dbs !== undefined ? { dbs: plan.options.dbs } : {}),
      ...(plan.options.volumeKeys !== undefined ? { volumeKeys: plan.options.volumeKeys } : {}),
    } : {};
    const body = {
      name: name.trim(), targetId, keyId: keyId || null, enabled, tags,
      items: items.filter(i => selected.has(i.key)).map(i => ({ kind: i.kind, hostId: i.hostId, name: i.name })),
      schedule, retention, options: { ...opt, ...preserved, pause: selfTouches ? false : opt.pause, pauseOthers: selfTouches ? false : opt.pauseOthers },
    };
    setBusy(true);
    try {
      if (plan) await api(`/api/backups/plans/${encodeURIComponent(plan.id)}`, { method: 'PUT', body });
      else await api('/api/backups/plans', { method: 'POST', body });
      toast(plan ? 'Plan saved' : 'Plan created');
      void qc.invalidateQueries({ queryKey: ['backups'] });
      onClose();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Modal medium title={plan ? `Edit plan: ${plan.name}` : 'New backup plan'} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={() => void save()}>{busy ? 'Saving...' : plan ? 'Save changes' : 'Create plan'}</button></>}>
      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: '2 1 220px' }}><label htmlFor="bp-name">Plan name</label><input id="bp-name" className="input" placeholder="Nightly stacks" value={name} onChange={e => setName(e.target.value)} /></div>
        <div className="field" style={{ flex: '1 1 180px' }}><label htmlFor="bp-target">Target</label><select id="bp-target" className="input" value={targetId} onChange={e => setTargetId(e.target.value)}>{targets.length === 0 && <option value="">No targets yet</option>}{targets.map(t => <option key={t.id} value={t.id}>{t.name} ({t.kind})</option>)}</select></div>
        <div className="field" style={{ flex: '1 1 160px' }}><label htmlFor="bp-key">Encryption</label><select id="bp-key" className="input" value={keyId} onChange={e => setKeyId(e.target.value)}><option value="">No encryption</option>{keys.map(k => <option key={k.id} value={k.id}>{k.name} · {k.fingerprint}</option>)}</select></div>
      </div>
      <div className="field">
        <label htmlFor="bp-tags">Tags (optional, comma separated)</label>
        <input id="bp-tags" className="input" placeholder="nightly, prod" value={tags} onChange={e => setTags(e.target.value)} />
        <span className="sub">Lowercase letters, digits, dot, dash, underscore or colon; up to 8 tags, 24 characters each.</span>
      </div>
      <div className="field">
        <label>Contents</label>
        <div className="backup-pick-list">
          {items.length === 0 && <span className="sub">No stacks, containers or volumes are known yet.</span>}
          {items.map(it => (
            <label key={it.key} className="backup-pick">
              <input type="checkbox" checked={selected.has(it.key)} onChange={() => toggle(it.key)} />
              <Icon n={srcIcon(it.kind)} s={13} /><span>{it.name}</span><span className="faint">{srcLabel(it.kind)} · {it.hostName}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: '1 1 160px' }}>
          <label htmlFor="bp-sched">Schedule</label>
          <select id="bp-sched" className="input" value={schedule.kind} onChange={e => setSchedule({ ...schedule, kind: e.target.value as BackupScheduleView['kind'] })}>
            <option value="manual">Manual</option><option value="hourly">Every N hours</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="cron">Cron expression</option>
          </select>
        </div>
        {schedule.kind === 'hourly' && <div className="field" style={{ flex: '1 1 130px' }}><label htmlFor="bp-int">Every (hours)</label><input id="bp-int" className="input num" type="number" min={1} max={168} value={schedule.intervalHours ?? 6} onChange={e => setSchedule({ ...schedule, intervalHours: Number(e.target.value) })} /></div>}
        {schedule.kind === 'cron' && <div className="field" style={{ flex: '2 1 260px' }}><label htmlFor="bp-cron">Cron expression <span className="faint">(minute hour day month weekday)</span></label><input id="bp-cron" className="input mono" value={schedule.cron ?? ''} onChange={e => setSchedule({ ...schedule, cron: e.target.value })} placeholder="0 2 * * *" /><span className="sub">Five fields; lists, ranges and steps are supported.</span></div>}
        {schedule.kind !== 'manual' && schedule.kind !== 'hourly' && schedule.kind !== 'cron' && <>
          {schedule.kind === 'weekly' && <div className="field" style={{ flex: '1 1 150px' }}><label htmlFor="bp-day">Day</label><select id="bp-day" className="input" value={schedule.weekday ?? 1} onChange={e => setSchedule({ ...schedule, weekday: Number(e.target.value) })}>{WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select></div>}
          <div className="field" style={{ flex: '0 1 100px' }}><label htmlFor="bp-hour">Hour</label><input id="bp-hour" className="input num" type="number" min={0} max={23} value={schedule.hour ?? 2} onChange={e => setSchedule({ ...schedule, hour: Number(e.target.value) })} /></div>
          <div className="field" style={{ flex: '0 1 100px' }}><label htmlFor="bp-min">Minute</label><input id="bp-min" className="input num" type="number" min={0} max={59} value={schedule.minute ?? 0} onChange={e => setSchedule({ ...schedule, minute: Number(e.target.value) })} /></div>
        </>}
      </div>
      <div className="field">
        <label>Retention</label>
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 80px', marginBottom: 0 }}><label htmlFor="bp-rl">Latest</label><input id="bp-rl" className="input num" type="number" min={0} max={100} value={retention.latest} onChange={e => setRetention({ ...retention, latest: Number(e.target.value) })} /></div>
          <div className="field" style={{ flex: '1 1 80px', marginBottom: 0 }}><label htmlFor="bp-rd">Daily</label><input id="bp-rd" className="input num" type="number" min={0} max={100} value={retention.daily} onChange={e => setRetention({ ...retention, daily: Number(e.target.value) })} /></div>
          <div className="field" style={{ flex: '1 1 80px', marginBottom: 0 }}><label htmlFor="bp-rw">Weekly</label><input id="bp-rw" className="input num" type="number" min={0} max={100} value={retention.weekly} onChange={e => setRetention({ ...retention, weekly: Number(e.target.value) })} /></div>
          <div className="field" style={{ flex: '1 1 80px', marginBottom: 0 }}><label htmlFor="bp-rm">Monthly</label><input id="bp-rm" className="input num" type="number" min={0} max={100} value={retention.monthly} onChange={e => setRetention({ ...retention, monthly: Number(e.target.value) })} /></div>
        </div>
        <span className="sub" style={{ marginTop: 6 }}>Retention: {retention.latest}L {retention.daily}D {retention.weekly}W {retention.monthly}M — newest N snapshots, then one per day/week/month up to each count.</span>
      </div>
      <div className="field">
        <label>What plans include</label>
        <div className="backup-options">
          {([['volumes', 'Named volumes'], ['anonymous', 'Anonymous volumes'], ['stackFolder', 'Stack folder (compose files, .env, local data)'], ['config', 'Container configuration'], ['dbDumps', 'Database dumps'], ['dbRaw', 'Also copy raw database data'], ['pause', 'Pause containers while archiving'], ['pauseOthers', 'Pause other services during database dumps']] as const).map(([k, label]) => (
            <label key={k} className="row" style={{ gap: 7 }}><input type="checkbox" disabled={selfTouches && (k === 'pause' || k === 'pauseOthers')} checked={selfTouches && (k === 'pause' || k === 'pauseOthers') ? false : opt[k]} onChange={e => setOpt({ ...opt, [k]: e.target.checked })} /><span>{label}</span></label>
          ))}
          {selfTouches && <div className="sub" style={{ color: 'var(--amber)' }}>Container Manager cannot pause its own container; plans touching this instance run live (no pause).</div>}
        </div>
      </div>
      <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} /><span>Plan is enabled</span></label>
    </Modal>
  );
}

/* ---- Runs ---- */
function RunsTab({ runs, loading, onRetry }: { runs: BackupRunView[]; loading: boolean; onRetry: (r: BackupRunView) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      <div className="backup-toolbar"><span className="sub">Every manual and scheduled backup attempt, newest first.</span></div>
      <div className="card tbl-wrap">
        <table className="backup-table">
          <colgroup><col style={{ width: '14%' }} /><col style={{ width: '18%' }} /><col style={{ width: '18%' }} /><col style={{ width: '14%' }} /><col style={{ width: '7%' }} /><col style={{ width: '13%' }} /><col style={{ width: '16%' }} /></colgroup>
          <thead><tr><th>Status</th><th>Plan / trigger</th><th>Contents</th><th>Target</th><th className="r">Size</th><th>Started</th><th /></tr></thead>
          <tbody>
            {loading && <tr><td colSpan={7} className="empty">Loading runs...</td></tr>}
            {!loading && runs.length === 0 && <tr><td colSpan={7} className="empty">No backup runs yet.</td></tr>}
            {runs.map(r => (
              <FragmentRow key={r.id} r={r} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} onRetry={() => onRetry(r)} />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
function FragmentRow({ r, open, onToggle, onRetry }: { r: BackupRunView; open: boolean; onToggle: () => void; onRetry: () => void }) {
  const dur = r.finishedAt ? Math.max(0, r.finishedAt - r.startedAt) : null;
  return (
    <>
      <tr>
        <td><div><span className={`badge ${badgeClass(r.status)}`}>{readableStatus(r.status)}</span></div>{r.warnings.length > 0 && <div className="sub">{r.warnings.length} warning{r.warnings.length === 1 ? '' : 's'}</div>}</td>
        <td>{r.planName ?? 'Manual'}<div className="sub">{r.trigger}{r.actor ? ` · ${r.actor}` : ''}</div></td>
        <td>{r.contents.map(c => c.name).join(', ') || <span className="faint">none</span>}</td>
        <td>{r.targetName ?? '—'}</td>
        <td className="r mono">{fmtBytes(r.sizeBytes)}</td>
        <td>{when(r.startedAt)}{dur != null && <div className="sub">{dur < 1000 ? `${dur} ms` : `${Math.round(dur / 1000)} s`}</div>}</td>
        <td className="r">
          <div className="row-actions">
            <button className="btn sm" onClick={onToggle}>{open ? 'Hide' : 'Details'}</button>
            {(r.status === 'failed' || r.status === 'with_warnings') && <button className="btn sm" onClick={onRetry}>Retry</button>}
          </div>
        </td>
      </tr>
      {open && (
        <tr className="sub-row"><td colSpan={7}>
          {r.error && <div className="err" style={{ marginBottom: 8 }}>{r.error}</div>}
          {r.warnings.length > 0 && <div style={{ marginBottom: 8 }}><b>Warnings</b><ul style={{ margin: '4px 0 0 18px' }}>{r.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></div>}
          <pre className="log mono" style={{ margin: 0 }}>{r.log.length ? r.log.join('\n') : 'No log lines recorded.'}</pre>
        </td></tr>
      )}
    </>
  );
}

/* ---- Targets ---- */
function TargetsTab({ targets, keys, loading }: { targets: BackupTargetView[]; keys: BackupKeyView[]; loading: boolean }) {
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const [editing, setEditing] = useState<BackupTargetView | 'new' | null>(null);
  const [tagsFor, setTagsFor] = useState<BackupTargetView | null>(null);
  const [itemTag, setItemTag] = useItemTag();
  const [busy, setBusy] = useState<string | null>(null);
  const [keyName, setKeyName] = useState('');
  const tagOptions = [...new Set(targets.flatMap(t => t.tags))].sort();
  const visibleTargets = targets.filter(t => !itemTag || t.tags.includes(itemTag));
  const test = async (t: BackupTargetView) => {
    setBusy(t.id);
    try { const r = await api<{ ok: boolean; detail: string }>(`/api/backups/targets/${encodeURIComponent(t.id)}/test`, { method: 'POST' }); toast(`Reachable: ${r.detail}`); }
    catch (e) { toast((e as Error).message); } finally { setBusy(null); void qc.invalidateQueries({ queryKey: ['backups'] }); }
  };
  const del = async (t: BackupTargetView) => {
    if (!(await confirm({ title: 'Delete target', danger: true, ok: 'Delete', body: <>Delete the target <b>{t.name}</b>? Plans using it must be changed first, and any backups stored there must be deleted first.</> }))) return;
    try { await api(`/api/backups/targets/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); toast('Target deleted'); void qc.invalidateQueries({ queryKey: ['backups'] }); }
    catch (e) { toast((e as Error).message); }
  };
  const createKey = async () => {
    if (!keyName.trim()) { toast('Key name is required'); return; }
    try { await api('/api/backups/keys', { method: 'POST', body: { name: keyName } }); toast('Backup key created'); setKeyName(''); void qc.invalidateQueries({ queryKey: ['backups'] }); }
    catch (e) { toast((e as Error).message); }
  };
  const removeKey = async (k: BackupKeyView) => {
    if (!(await confirm({ title: 'Delete backup key', danger: true, ok: 'Delete', body: <>Delete <b>{k.name}</b>? It cannot be deleted while plans or snapshots use it.</> }))) return;
    try { await api(`/api/backups/keys/${encodeURIComponent(k.id)}`, { method: 'DELETE' }); toast('Backup key deleted'); void qc.invalidateQueries({ queryKey: ['backups'] }); }
    catch (e) { toast((e as Error).message); }
  };
  return (
    <>
      <div className="backup-toolbar">
        <span className="sub">Where snapshots are stored. Local folders live on an SSH host; SFTP uses SSH key or password; SMB/NAS uses the app image's smbclient; S3-compatible storage uses SigV4.</span>
        <ItemTagFilter tags={tagOptions} value={itemTag} onChange={setItemTag} label="target tags" />
        <div className="spacer" />
        <button className="btn primary" onClick={() => setEditing('new')}><Icon n="plus" s={14} />Add target</button>
      </div>
      <div className="card tbl-wrap">
        <table className="backup-table">
          <colgroup><col style={{ width: '24%' }} /><col style={{ width: '9%' }} /><col style={{ width: '30%' }} /><col style={{ width: '15%' }} /><col style={{ width: '22%' }} /></colgroup>
          <thead><tr><th>Name</th><th>Type</th><th>Location</th><th>Last test</th><th /></tr></thead>
          <tbody>
            {loading && <tr><td colSpan={5} className="empty">Loading targets...</td></tr>}
            {!loading && visibleTargets.length === 0 && <tr><td colSpan={5} className="empty">{targets.length ? 'No backup targets match this filter.' : 'No backup targets yet. Add a local folder, an SFTP server or an SMB share.'}</td></tr>}
            {visibleTargets.map(t => (
              <tr key={t.id}>
                <td><div className="name">{t.name} {t.isDefault && <span className="badge plain">default</span>}</div><div className="sub">{t.kind === 'local' ? 'Local folder' : t.kind === 'sftp' ? 'SFTP over SSH' : t.kind === 's3' ? 'S3-compatible' : 'SMB / NAS'}</div>{t.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={t.tags} /></div>}</td>
                <td><span className="badge plain">{t.kind.toUpperCase()}</span></td>
                <td className="mono" style={{ overflowWrap: 'anywhere' }}>{t.location}</td>
                <td>{t.lastTestOk == null ? <span className="badge gray">Not tested</span> : t.lastTestOk ? <span className="badge green">Reachable</span> : <span className="badge red" title={t.lastTestError ?? undefined}>Failed</span>}<div className="sub">{t.lastTestAt ? when(t.lastTestAt) : ''}</div>{t.lastTestError && <div className="sub">{t.lastTestError}</div>}</td>
                <td className="r">
                  <div className="row-actions">
                    <button className="btn sm" disabled={busy === t.id} onClick={() => void test(t)}>{busy === t.id ? 'Testing...' : 'Test'}</button>
                    <button className="btn sm" onClick={() => setTagsFor(t)} title={`Edit tags for ${t.name}`} aria-label={`Edit tags for ${t.name}`}><Icon n="tag" s={13} />Tags</button>
                    <button className="btn sm" onClick={() => setEditing(t)}>Edit</button>
                    <button className="btn sm danger icon" onClick={() => void del(t)} aria-label={`Delete target ${t.name}`}><Icon n="trash" s={13} /></button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-h"><h2>Backup keys</h2><span className="sub">Optional AES-256-GCM encryption at rest; fingerprints are shown, key material is never returned.</span></div>
        <div className="card-b">
          <div className="row" style={{ flexWrap: 'wrap', marginBottom: 10 }}>
            <input className="input" style={{ flex: '1 1 220px' }} placeholder="New key name" aria-label="New backup key name" value={keyName} onChange={e => setKeyName(e.target.value)} />
            <button className="btn primary" onClick={() => void createKey()}><Icon n="plus" s={13} />New key</button>
          </div>
          {keys.length === 0 ? <div className="sub">No encryption keys yet. Backups are stored unencrypted.</div> : keys.map(k => (
            <div key={k.id} className="row" style={{ gap: 10, padding: '7px 0', borderTop: '1px solid var(--border)' }}>
              <Icon n="lock" s={14} />
              <span className="mono">{k.name}</span>
              <span className="sub mono">{k.fingerprint}</span>
              <span className="spacer" />
              <span className="sub">{k.plans} plan{k.plans === 1 ? '' : 's'} · {k.snapshots} snapshot{k.snapshots === 1 ? '' : 's'}</span>
              <button className="btn sm danger icon" onClick={() => void removeKey(k)} aria-label={`Delete key ${k.name}`}><Icon n="trash" s={13} /></button>
            </div>
          ))}
        </div>
      </div>
      {editing && <TargetModal target={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {tagsFor && <TagEditor kind="backup_target" id={tagsFor.id} title={`Tags: ${tagsFor.name}`} tags={tagsFor.tags} suggestions={targets.flatMap(t => t.tags)} onClose={() => setTagsFor(null)} />}
    </>
  );
}

function TargetModal({ target, onClose }: { target: BackupTargetView | null; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const st = useAppState();
  const hosts = (st.data?.hosts ?? []).filter((h: Host) => h.connType !== 'kubeconfig' && h.orchestrator === 'docker');
  const pubQ = useQuery({ queryKey: ['ssh-pubkey'], queryFn: () => api<{ publicKey: string | null }>('/api/ssh/publickey') });
  const [kind, setKind] = useState<'local' | 'sftp' | 'smb' | 's3'>(target?.kind ?? 'local');
  const [name, setName] = useState(target?.name ?? '');
  const [isDefault, setIsDefault] = useState(target?.isDefault ?? false);
  const [hostId, setHostId] = useState(target?.hostId ?? hosts[0]?.id ?? '');
  const [pathValue, setPathValue] = useState(target?.path ?? '~/container-manager-backups');
  const [host, setHost] = useState(target?.host ?? '');
  const [port, setPort] = useState(String(target?.port ?? 22));
  const [username, setUsername] = useState(target?.username ?? '');
  const [authMethod, setAuthMethod] = useState<'sharedKey' | 'password'>(target?.authMethod ?? 'sharedKey');
  const [password, setPassword] = useState('');
  const [server, setServer] = useState(target?.server ?? '');
  const [share, setShare] = useState(target?.share ?? '');
  const [subfolder, setSubfolder] = useState(target?.subfolder ?? '');
  const [domain, setDomain] = useState(target?.domain ?? '');
  const [endpoint, setEndpoint] = useState(target?.endpoint ?? '');
  const [region, setRegion] = useState(target?.region ?? 'us-east-1');
  const [bucket, setBucket] = useState(target?.bucket ?? '');
  const [prefix, setPrefix] = useState(target?.prefix ?? '');
  const [accessKeyId, setAccessKeyId] = useState(target?.accessKeyId ?? '');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [sessionToken, setSessionToken] = useState('');
  const [pathStyle, setPathStyle] = useState(target?.pathStyle !== false);
  const [tags, setTags] = useState(target?.tags.join(', ') ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!hostId && hosts[0]) setHostId(hosts[0].id); }, [hosts, hostId]);
  const save = async () => {
    if (!name.trim()) { toast('Name is required'); return; }
    const body: Record<string, unknown> = { name: name.trim(), kind, isDefault, tags };
    if (kind === 'local') { body.hostId = hostId; body.path = pathValue; }
    else if (kind === 'sftp') { body.host = host.trim(); body.port = Number(port); body.username = username.trim(); body.authMethod = authMethod; body.path = pathValue; body.password = password; }
    else if (kind === 's3') { body.endpoint = endpoint.trim(); body.region = region.trim(); body.bucket = bucket.trim(); body.prefix = prefix.trim(); body.accessKeyId = accessKeyId.trim(); body.secretAccessKey = secretAccessKey; body.sessionToken = sessionToken; body.pathStyle = pathStyle; }
    else { body.server = server.trim(); body.share = share.trim(); body.subfolder = subfolder.trim(); body.username = username.trim(); body.domain = domain.trim(); body.password = password; }
    setBusy(true);
    try {
      if (target) await api(`/api/backups/targets/${encodeURIComponent(target.id)}`, { method: 'PUT', body });
      else await api('/api/backups/targets', { method: 'POST', body });
      toast(target ? 'Target saved' : 'Target added');
      void qc.invalidateQueries({ queryKey: ['backups'] });
      onClose();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  const copyKey = () => { if (pubQ.data?.publicKey) void copyText(pubQ.data.publicKey).then(ok => toast(ok ? 'Public key copied' : 'Copy failed')); };
  return (
    <Modal medium title={target ? `Edit target: ${target.name}` : 'Add backup target'} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={() => void save()}>{busy ? 'Saving...' : target ? 'Save changes' : 'Add target'}</button></>}>
      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: '2 1 200px' }}><label htmlFor="bt-name">Target name</label><input id="bt-name" className="input" placeholder="NAS backups" value={name} onChange={e => setName(e.target.value)} /></div>
        <div className="field" style={{ flex: '1 1 160px' }}><label htmlFor="bt-kind">Type</label><select id="bt-kind" className="input" disabled={!!target} value={kind} onChange={e => setKind(e.target.value as typeof kind)}><option value="local">Local folder</option><option value="sftp">SFTP over SSH</option><option value="smb">SMB / NAS</option><option value="s3">S3-compatible</option></select></div>
      </div>
      <div className="field"><label htmlFor="bt-tags">Tags (optional, comma separated)</label><input id="bt-tags" className="input" placeholder="nas, offsite" value={tags} onChange={e => setTags(e.target.value)} /><span className="sub">Lowercase letters, digits, dot, dash, underscore or colon; up to 8 tags, 24 characters each.</span></div>
      {kind === 'local' && <>
        <div className="field"><label htmlFor="bt-host">SSH host</label><select id="bt-host" className="input" value={hostId} onChange={e => setHostId(e.target.value)}>{hosts.length === 0 && <option value="">No Docker hosts yet</option>}{hosts.map(h => <option key={h.id} value={h.id}>{h.name} ({h.address})</option>)}</select><span className="sub">The folder is on this host, like the directory selected when you add a stack.</span></div>
        <div className="field"><label htmlFor="bt-path">Folder on the host</label><input id="bt-path" className="input mono" placeholder="~/container-manager-backups" value={pathValue} onChange={e => setPathValue(e.target.value)} /><span className="sub">Absolute path or ~/…; created with mode 700 on the first backup and checked by Test.</span></div>
      </>}
      {kind === 'sftp' && <>
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '2 1 200px' }}><label htmlFor="bt-sftp-host">Host</label><input id="bt-sftp-host" className="input mono" placeholder="nas.example.com" value={host} onChange={e => setHost(e.target.value)} /></div>
          <div className="field" style={{ flex: '0 1 90px' }}><label htmlFor="bt-sftp-port">Port</label><input id="bt-sftp-port" className="input num" value={port} onChange={e => setPort(e.target.value)} /></div>
          <div className="field" style={{ flex: '1 1 140px' }}><label htmlFor="bt-sftp-user">User</label><input id="bt-sftp-user" className="input" placeholder="backup" value={username} onChange={e => setUsername(e.target.value)} /></div>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 160px' }}><label htmlFor="bt-sftp-auth">Authentication</label><select id="bt-sftp-auth" className="input" value={authMethod} onChange={e => setAuthMethod(e.target.value as typeof authMethod)}><option value="sharedKey">Shared SSH key (like Add host)</option><option value="password">Password</option></select></div>
          {authMethod === 'password' && <div className="field" style={{ flex: '1 1 180px' }}><label htmlFor="bt-sftp-pw">Password {target?.hasSecret && <span className="faint">(blank keeps saved)</span>}</label><input id="bt-sftp-pw" className="input" type="password" autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} /></div>}
        </div>
        {authMethod === 'sharedKey' && <div className="field"><label>Public key to authorize on the SFTP server</label><div className="pubkey"><code id="bt-pubkey">{pubQ.data?.publicKey ?? 'Loading key...'}</code><button className="btn sm" onClick={copyKey}><Icon n="copy" s={13} />Copy</button></div><span className="sub">Append this to ~/.ssh/authorized_keys on the SFTP account, like adding a managed host.</span></div>}
        <div className="field"><label htmlFor="bt-sftp-path">Remote folder</label><input id="bt-sftp-path" className="input mono" placeholder="/backups/container-manager" value={pathValue} onChange={e => setPathValue(e.target.value)} /><span className="sub">Absolute path or ~/… on the SFTP server. Host key fingerprint is pinned on first successful connection.</span></div>
      </>}
      {kind === 'smb' && <>
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 180px' }}><label htmlFor="bt-smb-server">SMB server</label><input id="bt-smb-server" className="input mono" placeholder="nas.example.com" value={server} onChange={e => setServer(e.target.value)} /></div>
          <div className="field" style={{ flex: '1 1 160px' }}><label htmlFor="bt-smb-share">Share</label><input id="bt-smb-share" className="input mono" placeholder="backups" value={share} onChange={e => setShare(e.target.value)} /></div>
        </div>
        <div className="field"><label htmlFor="bt-smb-sub">Subfolder <span className="faint">(optional)</span></label><input id="bt-smb-sub" className="input mono" placeholder="container-manager" value={subfolder} onChange={e => setSubfolder(e.target.value)} /></div>
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 150px' }}><label htmlFor="bt-smb-user">Username</label><input id="bt-smb-user" className="input" value={username} onChange={e => setUsername(e.target.value)} /></div>
          <div className="field" style={{ flex: '1 1 130px' }}><label htmlFor="bt-smb-domain">Domain <span className="faint">(optional)</span></label><input id="bt-smb-domain" className="input" value={domain} onChange={e => setDomain(e.target.value)} /></div>
          <div className="field" style={{ flex: '1 1 160px' }}><label htmlFor="bt-smb-pw">Password {target?.hasSecret && <span className="faint">(blank keeps saved)</span>}</label><input id="bt-smb-pw" className="input" type="password" autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} /></div>
        </div>
        <div className="sub" style={{ marginTop: -4, marginBottom: 10 }}>Credentials are encrypted in the app database. Uploads use the smbclient package in the Container Manager image and a mode-600 temporary auth file; the password is never logged.</div>
      </>}
      {kind === 's3' && <>
        <div className="field"><label htmlFor="bt-s3-endpoint">Endpoint URL</label><input id="bt-s3-endpoint" className="input mono" placeholder="https://s3.us-east-1.amazonaws.com" value={endpoint} onChange={e => setEndpoint(e.target.value)} /><span className="sub">S3-compatible endpoint. Link-local and loopback addresses are refused.</span></div>
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 140px' }}><label htmlFor="bt-s3-region">Region</label><input id="bt-s3-region" className="input mono" value={region} onChange={e => setRegion(e.target.value)} /></div>
          <div className="field" style={{ flex: '1 1 180px' }}><label htmlFor="bt-s3-bucket">Bucket</label><input id="bt-s3-bucket" className="input mono" value={bucket} onChange={e => setBucket(e.target.value)} /></div>
          <div className="field" style={{ flex: '1 1 160px' }}><label htmlFor="bt-s3-prefix">Prefix <span className="faint">(optional)</span></label><input id="bt-s3-prefix" className="input mono" value={prefix} onChange={e => setPrefix(e.target.value)} /></div>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 160px' }}><label htmlFor="bt-s3-ak">Access key id</label><input id="bt-s3-ak" className="input mono" value={accessKeyId} onChange={e => setAccessKeyId(e.target.value)} /></div>
          <div className="field" style={{ flex: '1 1 200px' }}><label htmlFor="bt-s3-sk">Secret access key {target?.hasSecret && <span className="faint">(blank keeps saved)</span>}</label><input id="bt-s3-sk" className="input" type="password" autoComplete="off" value={secretAccessKey} onChange={e => setSecretAccessKey(e.target.value)} /></div>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 200px' }}><label htmlFor="bt-s3-token">Session token <span className="faint">(optional)</span></label><input id="bt-s3-token" className="input" type="password" autoComplete="off" value={sessionToken} onChange={e => setSessionToken(e.target.value)} /></div>
          <label className="row" style={{ gap: 8, alignSelf: 'center', marginTop: 8 }}><input type="checkbox" checked={pathStyle} onChange={e => setPathStyle(e.target.checked)} /><span>Path-style addressing (default for most S3-compatible servers)</span></label>
        </div>
      </>}
      <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={isDefault} onChange={e => setIsDefault(e.target.checked)} /><span>Default target for new backups</span></label>
    </Modal>
  );
}

/* ---- Import / restore ---- */
function ImportModal({ targets, onClose }: { targets: BackupTargetView[]; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const [targetId, setTargetId] = useState(targets.find(t => t.isDefault)?.id ?? targets[0]?.id ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const start = async () => {
    if (!file || !targetId) { toast('Pick a target and a snapshot archive'); return; }
    setBusy(true); setProgress(0);
    try {
      const begin = await api<{ importId: string; chunkSize: number }>('/api/backups/import', { method: 'POST', body: { filename: file.name, targetId } });
      const chunkSize = Math.min(begin.chunkSize || 4 * 1024 * 1024, 4 * 1024 * 1024);
      let offset = 0;
      while (offset < file.size) {
        const blob = file.slice(offset, offset + chunkSize);
        await apiUpload(`/api/backups/import/${encodeURIComponent(begin.importId)}?offset=${offset}`, blob, 'application/octet-stream', 'PUT');
        offset += blob.size;
        setProgress(Math.round((offset / file.size) * 100));
      }
      await api(`/api/backups/import/${encodeURIComponent(begin.importId)}/finish`, { method: 'POST', body: {} });
      toast('Snapshot imported');
      void qc.invalidateQueries({ queryKey: ['backups'] });
      onClose();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Modal medium title="Import a snapshot" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !file || !targetId} onClick={() => void start()}>{busy ? `Uploading ${progress}%...` : 'Import'}</button></>}>
      <div className="sub" style={{ marginBottom: 10 }}>Import a Container Manager <span className="mono">.tar.gz</span> snapshot archive. Its manifest is validated, the archive is uploaded to the selected target and a snapshot record is created.</div>
      <div className="field"><label>Snapshot archive</label><input className="input" type="file" accept=".tar.gz,.tgz,application/gzip" onChange={e => setFile(e.target.files?.[0] ?? null)} /><span className="sub">{file ? `${file.name} · ${fmtBytes(file.size)}` : 'Choose the archive downloaded from a target or another installation.'}</span></div>
      <div className="field"><label htmlFor="bi-target">Destination target</label><select id="bi-target" className="input" value={targetId} onChange={e => setTargetId(e.target.value)}>{targets.map(t => <option key={t.id} value={t.id}>{t.name} ({t.kind})</option>)}</select></div>
      {busy && <div className="sub">Uploading chunk {progress}% — keep this dialog open.</div>}
    </Modal>
  );
}

function RestoreModal({ snapshot, onClose }: { snapshot: BackupSnapshotView; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const st = useAppState();
  const stacks = st.data?.stacks ?? [];
  const containers = st.data?.containers ?? [];
  const hosts = (st.data?.hosts ?? []).filter(h => h.orchestrator === 'docker' && h.connType === 'ssh');
  const [hostId, setHostId] = useState(hosts.find(h => h.id === snapshot.hostId)?.id ?? hosts[0]?.id ?? '');
  const [dir, setDir] = useState(snapshot.sourceKind === 'stack' ? (snapshot.manifest.stackFolder ?? `~/container-manager-stacks/${snapshot.sourceName}`) : '');
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const selfBlock = restoreSelfBlock(snapshot, hostId, stacks, containers);
  const start = async () => {
    if (!hostId) { toast('Pick a destination Docker host'); return; }
    if (selfBlock) { setErr(selfBlock); return; }
    setBusy(true); setErr(null);
    try {
      const r = await api<{ jobId: string }>(`/api/backups/snapshots/${encodeURIComponent(snapshot.id)}/restore`, { method: 'POST', body: { hostId, dir: snapshot.sourceKind === 'stack' ? dir : undefined, replace } });
      toast('Restore started'); showJob(r.jobId); void qc.invalidateQueries({ queryKey: ['backups'] });
      onClose();
    } catch (e) { const msg = (e as Error).message; const code = (e as { code?: string }).code; const full = code ? `${msg} (HTTP ${(e as { status?: number }).status ?? 409} · ${code})` : msg; setErr(full); toast(full); } finally { setBusy(false); }
  };
  return (
    <Modal medium title={`Restore ${snapshot.sourceName}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !hostId || !!selfBlock} title={selfBlock ?? undefined} onClick={() => void start()}>{busy ? 'Starting...' : <><Icon n="up" s={13} />Start restore</>}</button></>}>
      <div className="backup-source-head"><div><Icon n={srcIcon(snapshot.sourceKind)} s={16} /> <b>{snapshot.sourceName}</b> <span className="sub">{srcLabel(snapshot.sourceKind)} · from {snapshot.hostName}</span></div><span className="sub">{fmtBytes(snapshot.sizeBytes)} · {when(snapshot.createdAt)}</span></div>
      <div className="banner"><strong>Restore writes to the destination host.</strong> {snapshot.sourceKind === 'stack' ? 'The stack folder, selected volumes/binds and database dumps are restored, then the stack is started.' : 'The named volume archive is restored; database dumps in the snapshot are not applied automatically for a volume-only restore.'} Back up the destination first if it contains data you care about.</div>
      <div className="field"><label htmlFor="br-host">Destination Docker host</label><select id="br-host" className="input" value={hostId} onChange={e => { setHostId(e.target.value); setErr(null); }}>{hosts.length === 0 && <option value="">No Docker SSH hosts available</option>}{hosts.map(h => <option key={h.id} value={h.id}>{h.name} ({h.address})</option>)}</select></div>
      {selfBlock && <div className="self-note" role="alert"><div className="self-note-body"><div className="self-note-head"><strong>Restore blocked</strong><span className="badge plain mono">HTTP 409 · self_update_blocked</span></div><div>{selfBlock}</div></div></div>}
      {err && <div className="err" role="alert" style={{ marginBottom: 10 }}>{err}</div>}
      {snapshot.sourceKind === 'stack' && <div className="field"><label htmlFor="br-dir">Stack folder on the destination</label><input id="br-dir" className="input mono" value={dir} onChange={e => setDir(e.target.value)} /><span className="sub">Absolute or ~/… path. Defaults to the original folder on the same host, otherwise <span className="mono">~/container-manager-stacks/{snapshot.sourceName}</span>.</span></div>}
      <label className="row" style={{ gap: 8, alignItems: 'flex-start' }}><input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} style={{ marginTop: 3 }} /><span><b>Replace existing files, volumes and bind mounts.</b><div className="sub">Without this, an existing stack folder or named volume makes the restore stop before writing anything.</div></span></label>
      <div className="sub" style={{ marginTop: 8 }}>Container snapshots cannot be restored automatically (they have no Compose file); download and restore their archive manually.</div>
    </Modal>
  );
}

/* ---- Backup dialog (from tables / overview) ---- */
function BackupDialog({ source, onClose }: { source: BackupSourceRef; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const containers = useAppState().data?.containers ?? [];
  const selfTouches = backupSourceTouchesSelf(source, containers);
  const key = srcKey(source);
  const q = useQuery({ queryKey: ['backups', 'inspect', key], queryFn: () => api<BackupInspection>(`/api/backups/inspect?hostId=${encodeURIComponent(source.hostId)}&kind=${encodeURIComponent(source.kind)}&name=${encodeURIComponent(source.name)}`) });
  const keysQ = useQuery({ queryKey: ['backups', 'keys'], queryFn: () => api<BackupKeyView[]>('/api/backups/keys') });
  const data = q.data;
  const initKey = useRef<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [stackFolder, setStackFolder] = useState(true);
  const [config, setConfig] = useState(true);
  const [dbServices, setDbServices] = useState<Set<string>>(new Set());
  const [dbRaw, setDbRaw] = useState(true);
  const [pause, setPause] = useState(true);
  const [pauseOthers, setPauseOthers] = useState(false);
  const [targetId, setTargetId] = useState('');
  const [keyId, setKeyId] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!data || initKey.current === key) return;
    initKey.current = key;
    setSelected(new Set(data.volumes.filter(v => v.selectable && v.defaultSelected).map(v => v.key)));
    setStackFolder(!!data.stackFolder?.usable);
    setConfig(true);
    setDbServices(new Set(data.databases.filter(d => d.supported).map(d => d.service)));
    setDbRaw(true); setPause(!selfTouches); setPauseOthers(false);
    setTargetId(data.defaultTargetId ?? data.targets[0]?.id ?? '');
    setKeyId('');
  }, [data, key, selfTouches]);
  const volumeToggle = (k: string) => setSelected(prev => { const n = new Set(prev); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const dbToggle = (service: string) => setDbServices(prev => { const n = new Set(prev); if (n.has(service)) n.delete(service); else n.add(service); return n; });
  const target = data?.targets.find(t => t.id === targetId);
  const hasSomething = selected.size > 0 || (stackFolder && !!data?.stackFolder?.usable) || config || dbServices.size > 0;
  const start = async () => {
    if (!data || !targetId) { toast('Pick a backup target'); return; }
    if (!hasSomething) { toast('Select at least one item to back up'); return; }
    const volumeKeys = [...selected];
    const body = {
      kind: source.kind, hostId: source.hostId, name: source.name, targetId, keyId: keyId || null,
      options: {
        volumes: true, anonymous: true, volumeKeys, binds: [], stackFolder: stackFolder && !!data.stackFolder?.usable,
        config, dbDumps: dbServices.size > 0, dbRaw, dbs: [...dbServices], pause: selfTouches ? false : pause, pauseOthers: selfTouches ? false : pauseOthers,
      },
    };
    setBusy(true);
    try {
      const r = await api<{ jobId: string; runId: string }>('/api/backups/run', { method: 'POST', body });
      toast(`Backup of ${source.name} started`);
      showJob(r.jobId);
      void qc.invalidateQueries({ queryKey: ['backups'] });
      onClose();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  const entriesBy = (pred: (v: BackupVolumeEntry) => boolean) => (data?.volumes ?? []).filter(pred);
  const named = entriesBy(v => v.type === 'volume' && !v.anonymous);
  const anon = entriesBy(v => v.type === 'volume' && v.anonymous);
  const binds = entriesBy(v => v.type === 'bind');
  const row = (v: BackupVolumeEntry) => (
    <label key={v.key} className={`backup-item ${!v.selectable ? 'off' : ''}`}>
      <input type="checkbox" disabled={!v.selectable} checked={v.selectable && selected.has(v.key)} onChange={() => volumeToggle(v.key)} />
      <span className="backup-item-main">
        <span className="mono">{v.type === 'volume' ? v.name : v.source}</span>
        {v.anonymous && <span className="badge plain">anonymous</span>}
        {v.type === 'bind' && <span className="badge gray">bind</span>}
        {!v.selectable && v.excludedReason && <span className="sub">{v.excludedReason}</span>}
        <span className="sub">{v.type === 'volume' ? `→ ${v.destination}` : `→ ${v.destination}`} · used by {v.usedBy.join(', ')}</span>
      </span>
    </label>
  );
  return (
    <Modal medium title={q.isError ? `Back up ${source.name}` : `Back up ${source.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !data || !targetId || !hasSomething} onClick={() => void start()}>{busy ? 'Starting...' : <><Icon n="archive" s={13} />Start backup</>}</button></>}>
      {q.isLoading && <div className="loading">Inspecting {source.kind} {source.name}...</div>}
      {q.isError && <div className="err">{(q.error as Error).message}</div>}
      {data && (
        <>
          <div className="backup-source-head"><div><Icon n={srcIcon(source.kind)} s={16} /> <b>{source.name}</b> <span className="sub">{srcLabel(source.kind)} · {data.hostName}</span></div><span className="sub">{data.containers.length} container{data.containers.length === 1 ? '' : 's'}{data.stackFolder ? ` · ${data.stackFolder.path}` : ''}</span></div>
          <div className="field" style={{ marginBottom: 10 }}><label>What to include</label>
            {named.length > 0 && <div className="backup-item-group"><div className="sub">Named volumes</div>{named.map(row)}</div>}
            {anon.length > 0 && <div className="backup-item-group"><div className="sub">Anonymous volumes</div>{anon.map(row)}</div>}
            {binds.length > 0 && <div className="backup-item-group"><div className="sub">Bind mounts <span className="faint">(outside the stack folder; unchecked by default)</span></div>{binds.map(row)}</div>}
            {named.length + anon.length + binds.length === 0 && <div className="sub">No volumes or bind mounts found for this source.</div>}
            {data.stackFolder && <label className={`backup-item ${!data.stackFolder.usable ? 'off' : ''}`}><input type="checkbox" disabled={!data.stackFolder.usable} checked={stackFolder && data.stackFolder.usable} onChange={e => setStackFolder(e.target.checked)} /><span className="backup-item-main"><span className="mono">Stack folder</span><span className="sub">{data.stackFolder.path}{!data.stackFolder.usable ? ` · ${data.stackFolder.reason ?? 'not available'}` : ' · compose file, .env and local data'}</span></span></label>}
            <label className="backup-item"><input type="checkbox" checked={config} onChange={e => setConfig(e.target.checked)} /><span className="backup-item-main"><span>Container configuration</span><span className="sub">{data.containers.length} container{data.containers.length === 1 ? '' : 's'}, with image digests, ports, networks and env</span></span></label>
          </div>
          {data.databases.length > 0 && (
            <div className="field" style={{ marginBottom: 10 }}>
              <label>Database dumps</label>
              {data.databases.map(d => (
                <label key={d.service} className={`backup-item ${!d.supported ? 'off' : ''}`}>
                  <input type="checkbox" disabled={!d.supported} checked={d.supported && dbServices.has(d.service)} onChange={() => dbToggle(d.service)} />
                  <span className="backup-item-main"><span><span className="mono">{d.service}</span> <span className="badge plain">{d.engine}</span></span><span className="sub">{d.image}{d.reason ? ` · ${d.reason}` : ''}</span></span>
                </label>
              ))}
              {dbServices.size > 0 && <label className="row" style={{ gap: 8, marginTop: 6 }}><input type="checkbox" checked={dbRaw} onChange={e => setDbRaw(e.target.checked)} /><span>Also copy the raw database volume data</span></label>}
            </div>
          )}
          <div className="field"><label>Consistency</label>
            <div className="chips" style={{ marginBottom: 6 }}>
              <button type="button" disabled={selfTouches} className={`chip ${(selfTouches ? false : pause) ? 'on' : ''}`} onClick={() => setPause(true)}>Pause containers while archiving</button>
              <button type="button" disabled={selfTouches} className={`chip ${(selfTouches || !pause) ? 'on' : ''}`} onClick={() => setPause(false)}>Live (no pause)</button>
            </div>
            {selfTouches && <div className="sub" style={{ color: 'var(--amber)', marginBottom: 6 }}>This source includes Container Manager itself; it cannot be paused, so this backup runs live.</div>}
            {source.kind === 'stack' && data.databases.length > 0 && <label className="row" style={{ gap: 8 }}><input type="checkbox" disabled={selfTouches} checked={selfTouches ? false : pauseOthers} onChange={e => setPauseOthers(e.target.checked)} /><span>Pause other services while dumping databases</span></label>}
          </div>
          <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div className="field" style={{ flex: '1 1 240px' }}>
              <label htmlFor="bd-target">Target</label>
              <select id="bd-target" className="input" value={targetId} onChange={e => setTargetId(e.target.value)}>
                {data.targets.length === 0 && <option value="">No targets yet — add one in the Targets tab</option>}
                {data.targets.map(t => <option key={t.id} value={t.id}>{t.name} ({t.kind})</option>)}
              </select>
              <span className="sub">{target ? target.location : 'A backup needs a destination target.'}</span>
            </div>
            <div className="field" style={{ flex: '1 1 160px' }}><label htmlFor="bd-key">Encryption</label><select id="bd-key" className="input" value={keyId} onChange={e => setKeyId(e.target.value)}><option value="">No encryption</option>{(keysQ.data ?? []).map(k => <option key={k.id} value={k.id}>{k.name} · {k.fingerprint}</option>)}</select><span className="sub">Encrypted archives are downloaded decrypted through the app.</span></div>
            <div className="field" style={{ flex: '1 1 200px' }}><label>Retention</label><span className="sub">Manual snapshots keep the last 5 per source. A complete snapshot includes the compose files, volumes, config and dumps.</span></div>
          </div>
          {data.targets.length === 0 && <div className="banner">Add a backup target first (Local folder, SFTP or SMB/NAS) in the Backups &gt; Targets tab.</div>}
        </>
      )}
    </Modal>
  );
}
