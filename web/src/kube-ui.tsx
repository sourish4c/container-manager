import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { HostFilter, ItemTagFilter, TagChips, useHostFilter, useItemTag } from './filters';
import { AddHostModal } from './components';
import { TagEditor } from './tags-ui';
import { GcButton } from './gc-ui';
import { useAppState } from './hooks';
import type { ActionMessage, ClusterData, ClusterList, Host, KubeData, KubeLogs, KubePod, KubeWorkload } from './types';
import { ago, CopyValue, ErrorNotice, hostPath, HostBadge, Icon, Modal, useConfirm, useToast } from './ui';

const STATUS: Record<KubeWorkload['status'], [string, string]> = {
  healthy: ['green', 'healthy'], degraded: ['amber', 'degraded'], down: ['red', 'down'], 'scaled-down': ['gray', 'scaled to 0'],
};
import { ScopedNotesSection, useNotes } from './notes-ui';
import { useUpdateJob } from './update-progress';
const podColor = (p: KubePod) => (p.reason === 'Completed' || p.reason === 'Succeeded' ? 'gray' : p.reason === 'Running' ? (p.ready < p.total ? 'amber' : 'green') : /Back|Err|Error|OOM|Evicted|Failed|Invalid/.test(p.reason) ? 'red' : 'amber');
const key = (w: { ns: string; kind: string; name: string }) => `${w.ns}/${w.kind}/${w.name}`;
const BAD_POD = /Back|Err|Error|OOM|Evicted|Failed|Invalid/;

function PodLogs({ host, pod, onClose }: { host: Host; pod: KubePod; onClose: () => void }) {
  const [container, setContainer] = useState(pod.containers[0]?.name ?? '');
  const [tail, setTail] = useState(200);
  const box = useRef<HTMLDivElement>(null);
  const q = useQuery({
    queryKey: ['kube-logs', host.id, pod.ns, pod.name, container, tail], retry: false, refetchOnWindowFocus: false, staleTime: 0,
    queryFn: () => api<KubeLogs>(`/api/kube/${host.id}/pods/${encodeURIComponent(pod.ns)}/${encodeURIComponent(pod.name)}/logs?container=${encodeURIComponent(container)}&tail=${tail}`),
  });
  useEffect(() => { const b = box.current; if (b) b.scrollTop = b.scrollHeight; }, [q.data]);
  return (
    <Modal wide title={`Logs: ${pod.ns}/${pod.name}`} onClose={onClose} footer={<button className="btn" onClick={onClose}>Close</button>}>
      <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
        {pod.containers.length > 1 && <select className="input" style={{ width: 200 }} aria-label="Container" value={container} onChange={e => setContainer(e.target.value)}>{pod.containers.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}</select>}
        <select className="input" style={{ width: 130 }} aria-label="Lines" value={tail} onChange={e => setTail(Number(e.target.value))}>{[100, 200, 500, 1000, 2000].map(n => <option key={n} value={n}>last {n}</option>)}</select>
        <button className="btn sm" disabled={q.isFetching} onClick={() => void q.refetch()}><Icon n="restart" s={13} />Refresh</button>
        {q.isFetching && <span className="sub">loading...</span>}
      </div>
      {q.error ? <div className="notice bad">{(q.error as Error).message}</div>
        : <div className="log mono" ref={box} style={{ maxHeight: '55vh' }}>{q.data?.text ? q.data.text.split('\n').map((l, i) => <div key={i} className={/\b(error|fatal|panic|exception|killed)\b/i.test(l) ? 'e' : /\bwarn(ing)?\b/i.test(l) ? 'w' : ''}>{l}</div>) : (q.isFetching ? '' : 'No log output.')}</div>}
      <div style={{ marginTop: 16, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
        {pod.owner && pod.ownerKind && ['Deployment', 'StatefulSet', 'DaemonSet'].includes(pod.ownerKind)
          ? <ScopedNotesSection scope="workload" targetId={`${host.id}/${pod.ns}/${pod.ownerKind}/${pod.owner}`} hint={`Notes are kept on the ${pod.ownerKind} ${pod.owner}, so they survive this pod being replaced.`} />
          : <ScopedNotesSection scope="host" targetId={host.id} hint="This pod has no Deployment, StatefulSet or DaemonSet behind it, so notes are kept on the cluster." />}
      </div>
    </Modal>
  );
}

function ScaleModal({ host, w, onClose }: { host: Host; w: KubeWorkload; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const [n, setN] = useState(String(w.desired));
  const [err, setErr] = useState('');
  const m = useMutation({
    mutationFn: () => api<ActionMessage>(`/api/kube/${host.id}/workloads/${w.ns}/${w.kind}/${w.name}/action`, { method: 'POST', body: { action: 'scale', replicas: Number(n) } }),
    onSuccess: r => { toast(`${w.name}: ${r.message}`); void qc.invalidateQueries(); onClose(); },
    onError: (e: Error) => setErr(e.message),
  });
  const ok = /^\d+$/.test(n) && Number(n) <= 100;
  return (
    <Modal title={`Scale ${w.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!ok || m.isPending || Number(n) === w.desired} onClick={() => m.mutate()}>Scale</button></>}>
      <div className="field"><label htmlFor="k-rep">Replicas for {w.kind} {w.ns}/{w.name} (now {w.desired})</label><input id="k-rep" className="input" style={{ width: 100 }} inputMode="numeric" value={n} onChange={e => { setN(e.target.value); setErr(''); }} autoFocus /></div>
      <div className="sub">If this workload is managed by KEDA or a HorizontalPodAutoscaler, the autoscaler will set the count again on its own schedule. Scaling to 0 stops the workload (no alert is raised for a workload scaled to 0).</div>
      {err && <div className="err">{err}</div>}
    </Modal>
  );
}

/**
 * Update one workload to the image the registry now serves.
 *
 * The server decides how it lands: a restart if the tag is re-pulled anyway, otherwise the new digest is pinned in the pod
 * template. Either way the pods are replaced by the controller, so the dialog says so before anything happens.
 */
function WorkloadUpdateButton({ host, w }: { host: Host; w: KubeWorkload }) {
  const confirm = useConfirm();
  const { start, starting } = useUpdateJob(`/api/kube/${host.id}/workloads/${encodeURIComponent(w.ns)}/${w.kind}/${w.name}/action`);
  const ask = async () => {
    if (!(await confirm({
      title: 'Update workload', ok: 'Update',
      body: <>Update <b>{w.kind} {w.ns}/{w.name}</b> on {host.name} to the newest image?<div className="sub" style={{ marginTop: 8 }}>The images are <span className="mono">{w.images.join(', ')}</span>. The controller replaces the pods one by one; if the node caches this tag, Container Manager pins the new digest in the pod template (<span className="mono">repo:tag@sha256:…</span>) so it is actually pulled. Nothing is rolled back automatically.</div></>,
    }))) return;
    void start();
  };
  return <button className="btn sm" disabled={starting} onClick={() => void ask()} title="Pull the newest image and roll the pods"><Icon n="down" s={13} />Update</button>;
}

/** Workloads of one cluster with expandable pods, logs, restart and scale. Shared by the cluster page and the Workloads page. */
function WorkloadTable({ host, workloads, pods, loose, showNs }: { host: Host; workloads: KubeWorkload[]; pods: KubePod[]; loose: KubePod[]; showNs: boolean }) {
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [logs, setLogs] = useState<KubePod | null>(null);
  const [scaling, setScaling] = useState<KubeWorkload | null>(null);
  const [notesFor, setNotesFor] = useState<KubeWorkload | null>(null);
  const [tagsFor, setTagsFor] = useState<KubeWorkload | null>(null);
  const notes = useNotes();
  const noteCount = (w: KubeWorkload) => (notes.data ?? []).filter(n => n.scope === 'workload' && n.targetId === `${host.id}/${w.ns}/${w.kind}/${w.name}`).length;
  const restart = useMutation({
    mutationFn: (w: KubeWorkload) => api<ActionMessage>(`/api/kube/${host.id}/workloads/${w.ns}/${w.kind}/${w.name}/action`, { method: 'POST', body: { action: 'restart' } }),
    onSuccess: (r, w) => { toast(`${w.name}: ${r.message}`); void qc.invalidateQueries(); },
    onError: (e: Error, w) => toast(`${w.name}: restart failed - ${e.message}`),
  });
  const delPod = useMutation({
    mutationFn: (p: KubePod) => api<ActionMessage>(`/api/kube/${host.id}/pods/${encodeURIComponent(p.ns)}/${encodeURIComponent(p.name)}`, { method: 'DELETE' }),
    onSuccess: (r, p) => { toast(`${p.name}: ${r.message}`); void qc.invalidateQueries(); },
    onError: (e: Error, p) => toast(`${p.name}: delete failed - ${e.message}`),
  });
  const online = host.status === 'online';
  const canDelete = (p: KubePod) => online && p.ownerKind !== null && ['Deployment', 'StatefulSet', 'DaemonSet', 'Job'].includes(p.ownerKind);
  const askDelete = async (p: KubePod) => {
    const w = workloads.find(x => x.ns === p.ns && x.name === p.owner && x.kind === p.ownerKind);
    const lonely = w && w.desired <= 1 && p.ownerKind !== 'DaemonSet';
    if (await confirm({ title: 'Delete pod', danger: true, ok: 'Delete pod', body: <>Delete pod <b>{p.ns}/{p.name}</b> on {host.name}? {p.ownerKind === 'Job' ? 'The Job' : <>Its {p.ownerKind} <b>{p.owner}</b></>} creates a fresh pod, which starts with a restart count of 0 (this one has {p.restarts}).{lonely ? <> This is the only replica, so expect a short interruption while the new pod starts.</> : null}{p.ownerKind === 'StatefulSet' ? <> The new pod keeps the same name and volumes.</> : null}</> })) delPod.mutate(p);
  };
  const owned = (w: KubeWorkload) => pods.filter(p => p.ns === w.ns && p.owner === w.name && p.ownerKind === w.kind);
  const askRestart = async (w: KubeWorkload) => { if (await confirm({ title: 'Rollout restart', ok: 'Restart', body: <>Restart <b>{w.kind} {w.ns}/{w.name}</b> on {host.name}? Pods are replaced one by one, the same as <span className="mono">kubectl rollout restart</span>.</> })) restart.mutate(w); };
  const podRows = (list: KubePod[]) => list.map(p => (
    <tr key={`${p.ns}/${p.name}`} className="sub-row">
      <td style={{ paddingLeft: 38 }}><span className="mono">{p.name}</span><div className="sub">{p.node || 'unscheduled'}{p.ownerKind && p.ownerKind !== 'Deployment' && p.ownerKind !== 'StatefulSet' && p.ownerKind !== 'DaemonSet' ? ` · ${p.ownerKind} ${p.owner}` : ''}</div></td>
      <td><span className={`badge ${podColor(p)}`}>{p.reason || p.phase}</span></td>
      <td className="mono">{p.ready}/{p.total}</td>
      <td className="mono">{p.restarts}</td>
      <td className="muted">{ago(p.created)}</td>
      <td className="r nowrap"><div className="row-actions">
        <button className="btn sm" onClick={() => setLogs(p)}><Icon n="file" s={13} />Logs</button>
        <button className="btn sm danger" disabled={!canDelete(p) || delPod.isPending} title={p.ownerKind === null ? 'No controller would recreate this pod' : 'Delete the pod; its controller recreates it with a restart count of 0'} onClick={() => void askDelete(p)}><Icon n="trash" s={13} />Delete</button>
      </div></td>
    </tr>
  ));
  return (
    <>
      <table>
        <thead><tr><th>Workload</th><th>Status</th><th>Ready</th><th>Restarts</th><th>Age</th><th /></tr></thead>
        <tbody>
          {workloads.map(w => {
            const ps = owned(w); const isOpen = open[key(w)] ?? false;
            return (
              <Fragment key={key(w)}>
                <tr className="click" tabIndex={0} onClick={() => setOpen(o => ({ ...o, [key(w)]: !isOpen }))} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setOpen(o => ({ ...o, [key(w)]: !isOpen })); } }}>
                  <td><div className="row" style={{ gap: 8 }}><span style={{ transform: `rotate(${isOpen ? 90 : 0}deg)`, display: 'inline-flex', transition: '.12s' }}><Icon n="chev" s={13} /></span>
                    <div><div className="name">{w.name} <span className="badge plain">{w.kind}</span>{showNs && <> <span className="tag">{w.ns}</span></>}{w.updateState === 'update-available' && <span className="badge accent" title={`The registry has a newer image than the one this ${w.kind} runs; a rollout picks it up`} style={{ marginLeft: 6 }}>update available</span>}</div><div className="sub mono" style={{ wordBreak: 'break-all' }}>{w.images.join(', ')}</div>{w.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={w.tags} /></div>}</div></div></td>
                  <td><span className={`badge ${STATUS[w.status][0]}`}>{STATUS[w.status][1]}</span></td>
                  <td className="mono">{w.ready}/{w.desired}</td>
                  <td className="mono">{ps.reduce((a, p) => a + p.restarts, 0)}</td>
                  <td className="muted">{ago(w.created)}</td>
                  <td className="r nowrap" onClick={e => e.stopPropagation()}>
                    <div className="row-actions">
                      {online && <>
                        {w.updateState === 'update-available' && <WorkloadUpdateButton host={host} w={w} />}
                        <button className="btn sm" disabled={restart.isPending} onClick={() => void askRestart(w)}><Icon n="restart" s={13} />Restart</button>
                        {w.kind !== 'DaemonSet' && <button className="btn sm" onClick={() => setScaling(w)}>Scale</button>}
                      </>}
                      <button className="btn sm" onClick={() => setTagsFor(w)} title={`Edit tags for ${w.kind} ${w.name}`} aria-label={`Edit tags for ${w.kind} ${w.name}`}><Icon n="tag" s={13} />Tags</button>
                      {online && <button className="btn sm" onClick={() => setNotesFor(w)} title={`Notes for the ${w.kind} ${w.name}`} aria-label={`Notes for the ${w.kind} ${w.name}`}><Icon n="file" s={13} />Notes{noteCount(w) > 0 && <span className="badge plain" style={{ marginLeft: 4, height: 16, padding: '0 5px', fontSize: 11 }}>{noteCount(w)}</span>}</button>}
                    </div>
                  </td>
                </tr>
                {isOpen && (ps.length ? podRows(ps) : <tr className="sub-row"><td colSpan={6} className="empty" style={{ padding: '8px 38px' }}>{w.status === 'scaled-down' ? 'Scaled to 0, no pods (normal for scale-to-zero setups).' : 'No pods.'}</td></tr>)}
              </Fragment>
            );
          })}
          {loose.length > 0 && <>
            <tr className="group-row"><td colSpan={6}>Pods without a Deployment, StatefulSet or DaemonSet <span className="faint">({loose.length})</span></td></tr>
            {podRows(loose)}
          </>}
          {!workloads.length && !loose.length && <tr><td colSpan={6} className="empty">Nothing to show.</td></tr>}
        </tbody>
      </table>
      {logs && <PodLogs host={host} pod={logs} onClose={() => setLogs(null)} />}
      {scaling && <ScaleModal host={host} w={scaling} onClose={() => setScaling(null)} />}
      {notesFor && <Modal wide title={`Notes: ${notesFor.ns}/${notesFor.name}`} onClose={() => setNotesFor(null)} footer={<button className="btn" onClick={() => setNotesFor(null)}>Close</button>}>
        <ScopedNotesSection scope="workload" targetId={`${host.id}/${notesFor.ns}/${notesFor.kind}/${notesFor.name}`} hint={`Notes are kept on this ${notesFor.kind}, so they survive a rollout, a restart or a pod being replaced.`} />
      </Modal>}
      {tagsFor && <TagEditor kind="workload" id={`${host.id}/${tagsFor.ns}/${tagsFor.kind}/${tagsFor.name}`} title={`Tags: ${tagsFor.kind} ${tagsFor.ns}/${tagsFor.name}`} tags={tagsFor.tags} suggestions={workloads.flatMap(w => w.tags)} onClose={() => setTagsFor(null)} />}
    </>
  );
}

const isProblem = (w: KubeWorkload) => w.status === 'down' || w.status === 'degraded';
const nsPods = (pods: KubePod[], ws: KubeWorkload[]) => {
  const known = new Set(ws.flatMap(w => pods.filter(p => p.ns === w.ns && p.owner === w.name && p.ownerKind === w.kind).map(p => `${p.ns}/${p.name}`)));
  return pods.filter(p => !known.has(`${p.ns}/${p.name}`));
};

/** Single-cluster view used on the host page. */
export function KubeView({ host }: { host: Host }) {
  const q = useQuery({ queryKey: ['kube', host.id], queryFn: () => api<KubeData>(`/api/kube/${host.id}`), refetchInterval: 120000 });
  const [ns, setNs] = useState('');
  const [problems, setProblems] = useState(false);
  const [itemTag, setItemTag] = useItemTag();
  if (q.isLoading) return <div className="loading">Loading...</div>;
  if (q.isError || !q.data) return <ErrorNotice message={(q.error as Error | null)?.message ?? 'No data yet.'} onRetry={() => void q.refetch()} />;
  const { nodes, workloads, pods } = q.data;
  const namespaces = [...new Set([...workloads.map(w => w.ns), ...pods.map(p => p.ns)])].sort();
  const tagOptions = [...new Set(workloads.flatMap(w => w.tags))].sort();
  const shown = workloads.filter(w => (!ns || w.ns === ns) && (!problems || isProblem(w)) && (!itemTag || w.tags.includes(itemTag)));
  const loose = nsPods(pods, workloads).filter(p => !itemTag && (!ns || p.ns === ns) && (!problems || BAD_POD.test(p.reason)));
  return (
    <>
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-h"><h2>Nodes</h2><span className="sub">{nodes.filter(n => n.ready).length} of {nodes.length} ready</span></div>
        <div className="tbl-wrap"><table>
          <thead><tr><th>Node</th><th>Status</th><th>Roles</th><th>Version</th></tr></thead>
          <tbody>{nodes.map(n => (
            <tr key={n.name}><td className="name">{n.name}</td>
              <td>{n.ready ? <span className="badge green">ready</span> : <span className="badge red">{n.reason || 'not ready'}</span>}{n.pressure.map(p => <span key={p} className="badge amber" style={{ marginLeft: 4 }}>{p}</span>)}</td>
              <td>{n.roles.length ? n.roles.join(', ') : <span className="faint">worker</span>}</td><td className="mono">{n.version}</td></tr>))}
            {!nodes.length && <tr><td colSpan={4} className="empty">No nodes reported.</td></tr>}</tbody></table></div>
      </div>
      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
        <select className="input" style={{ width: 200 }} aria-label="Namespace" value={ns} onChange={e => setNs(e.target.value)}><option value="">All namespaces</option>{namespaces.map(n => <option key={n} value={n}>{n}</option>)}</select>
        <ItemTagFilter tags={tagOptions} value={itemTag} onChange={setItemTag} label="workload tags" />
        <div className="chips"><button className={`chip ${!problems ? 'on' : ''}`} onClick={() => setProblems(false)}>All</button><button className={`chip ${problems ? 'on' : ''}`} onClick={() => setProblems(true)}>Problems</button></div>
        <span className="spacer" /><span className="sub">{workloads.length} workloads, {pods.length} pods</span>
      </div>
      <div className="card tbl-wrap"><WorkloadTable host={host} workloads={shown} pods={pods} loose={loose} showNs /></div>
    </>
  );
}


/** The Workloads page: every cluster's namespaces as cards, like the Stacks page does for compose projects. */
export function KubeWorkloads() {
  const st = useAppState();
  const hf = useHostFilter('kubernetes');
  const q = useQuery({ queryKey: ['kube', 'all'], queryFn: () => api<ClusterList>('/api/kube'), refetchInterval: 120000 });
  const [itemTag, setItemTag] = useItemTag();
  const [sp, setSp] = useSearchParams();
  const ns = sp.get('ns') ?? '';
  const problems = sp.get('problems') === '1';
  const updates = sp.get('updates') === '1';
  const search = (sp.get('q') ?? '').trim().toLowerCase();
  const setParam = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const setNs = (v: string) => setParam('ns', v);
  const setProblems = (v: boolean) => setParam('problems', v ? '1' : '');
  const setUpdates = (v: boolean) => setParam('updates', v ? '1' : '');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (!st.data) return st.isError ? <ErrorNotice message={(st.error as Error | null)?.message} onRetry={() => void st.refetch()} /> : <div className="loading">Loading...</div>;
  if (q.isLoading) return <div className="loading">Loading...</div>;
  const hosts = new Map(st.data.hosts.map(h => [h.id, h]));
  const clusters = (q.data?.clusters ?? []).filter(c => hosts.has(c.hostId) && (!hf.allowed || hf.allowed.has(c.hostId)));
  const hit = (...s: string[]) => !search || s.some(x => x.toLowerCase().includes(search));
  const allNs = [...new Set(clusters.flatMap(c => [...c.workloads.map(w => w.ns), ...c.pods.map(p => p.ns)]))].sort();
  const tagOptions = [...new Set(clusters.flatMap(c => c.workloads.flatMap(w => w.tags)))].sort();
  const cards = clusters.flatMap(c => {
    const host = hosts.get(c.hostId)!;
    const names = [...new Set([...c.workloads.map(w => w.ns), ...c.pods.map(p => p.ns)])].sort().filter(n => !ns || n === ns);
    return names.map(name => {
      const allWs = c.workloads.filter(w => w.ns === name && (!itemTag || w.tags.includes(itemTag)));
      const allPs = c.pods.filter(p => p.ns === name);
      // A search keeps a workload when it matches itself or one of its pods, and loose pods when they match.
      const podHit = (p: KubePod) => hit(p.name, p.ns, p.owner ?? '');
      const ws = allWs.filter(w => hit(w.name, w.ns, ...w.images, ...w.tags) || allPs.some(p => p.owner === w.name && p.ownerKind === w.kind && podHit(p)))
        .filter(w => !updates || w.updateState === 'update-available');
      const ps = search ? allPs.filter(p => podHit(p) || ws.some(w => w.name === p.owner && w.kind === p.ownerKind)) : allPs;
      // The Updates filter is about workloads with a newer image; a loose pod is not one of them.
      const loose = updates || itemTag ? [] : nsPods(ps, ws).filter(p => podHit(p));
      const down = ws.filter(w => w.status === 'down').length, degraded = ws.filter(w => w.status === 'degraded').length;
      const zero = ws.filter(w => w.status === 'scaled-down').length;
      const bad = down + degraded > 0 || loose.some(p => BAD_POD.test(p.reason));
      return { id: `${c.hostId}/${name}`, host, name, ws, ps, loose, down, degraded, zero, bad };
    });
  }).filter(c => (!itemTag || c.ws.length > 0) && (!problems || c.bad) && (!updates || c.ws.some(w => w.updateState === 'update-available')) && (!search || c.ws.length > 0 || c.loose.length > 0));
  const unreachable = clusters.map(c => hosts.get(c.hostId)!).filter(h => h.status !== 'online');
  const isOpen = (c: { id: string; bad: boolean }) => open[c.id] ?? (c.bad || !!search || updates);
  const allOpen = cards.length > 0 && cards.every(isOpen);
  const noClusters = !(q.data?.clusters.length);
  return (
    <>
      <div className="page-head"><div><h1>Workloads</h1><p>Kubernetes deployments, statefulsets and daemonsets, grouped by namespace across your clusters. Restart or scale a workload, open pods and read their logs.</p></div></div>
      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
        <HostFilter f={hf} />
        <ItemTagFilter tags={tagOptions} value={itemTag} onChange={setItemTag} label="workload tags" />
        <select className="input" style={{ width: 180 }} aria-label="Namespace" value={ns} onChange={e => setNs(e.target.value)}><option value="">All namespaces</option>{allNs.map(n => <option key={n} value={n}>{n}</option>)}</select>
        <div className="chips"><button className={`chip ${!problems && !updates ? 'on' : ''}`} onClick={() => { setProblems(false); setUpdates(false); }}>All</button><button className={`chip ${problems ? 'on' : ''}`} onClick={() => { setUpdates(false); setProblems(!problems); }}>Problems</button><button className={`chip ${updates ? 'on' : ''}`} onClick={() => { setProblems(false); setUpdates(!updates); }} title="Workloads whose images have a newer version in the registry">Updates</button></div>
        {search && <button className="chip on" onClick={() => setParam('q', '')} title="Clear search">Search: {sp.get('q')} &times;</button>}
        <span className="spacer" />
        {cards.length > 0 && <button className="btn sm" onClick={() => setOpen(Object.fromEntries(cards.map(c => [c.id, !allOpen])))}>{allOpen ? 'Collapse all' : 'Expand all'}</button>}
      </div>
      {unreachable.map(h => <div key={h.id} className="banner" style={{ background: 'var(--red-soft)', color: 'var(--red)' }}>Cluster <b>{h.name}</b> is {h.status === 'unknown' ? 'waiting for its first poll' : 'unreachable'}, so the data below may be stale. {h.lastError}</div>)}
      {q.isError ? <ErrorNotice message={(q.error as Error | null)?.message} onRetry={() => void q.refetch()} />
        : noClusters ? <div className="card"><div className="empty">No Kubernetes clusters yet. Use <b>Add host</b> to add a k3s or Kubernetes node over SSH, or a cluster by kubeconfig.</div></div>
        : !cards.length ? <div className="card"><div className="empty">{problems ? 'No problems found.' : hf.active || ns || search || itemTag ? 'No workloads match this filter.' : 'No workloads yet.'}</div></div>
        : (
          <div className="grid">{cards.map(c => {
            const o = isOpen(c);
            return (
              <div key={c.id} className="card">
                <div className="card-h" style={{ cursor: 'pointer', flexWrap: 'wrap' }} tabIndex={0} role="button" aria-expanded={o} onClick={() => setOpen(x => ({ ...x, [c.id]: !o }))} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setOpen(x => ({ ...x, [c.id]: !o })); } }}>
                  <span style={{ transform: `rotate(${o ? 90 : 0}deg)`, display: 'inline-flex', transition: '.12s' }}><Icon n="chev" s={14} /></span>
                  <div><div className="name">{c.name}</div><div className="sub">{c.host.name} · {c.ws.length} workload{c.ws.length === 1 ? '' : 's'} · {c.ps.length} pod{c.ps.length === 1 ? '' : 's'}</div></div>
                  {c.down > 0 && <span className="badge red">{c.down} down</span>}
                  {c.degraded > 0 && <span className="badge amber">{c.degraded} degraded</span>}
                  {!c.bad && c.ws.length > 0 && (c.zero === c.ws.length ? <span className="badge gray">all scaled to 0</span> : <span className="badge green">healthy</span>)}
                  {c.zero > 0 && c.zero < c.ws.length && <span className="badge gray">{c.zero} scaled to 0</span>}
                  <div className="spacer" /><div className="tags" onClick={e => e.stopPropagation()}><TagChips tags={c.host.tags} /></div>
                </div>
                {o && <div className="tbl-wrap"><WorkloadTable host={c.host} workloads={c.ws} pods={c.ps} loose={c.loose} showNs={false} /></div>}
              </div>
            );
          })}</div>
        )}
    </>
  );
}

const Pct = ({ v }: { v: number | null }) => (v == null ? <span className="faint">-</span> : <><span className={`bar ${v > 75 ? 'warn' : ''}`}><i style={{ width: `${v}%` }} /></span> <span className="mono muted">{v}%</span></>);

/** The Clusters page: every Kubernetes cluster at a glance. A cluster's own page is /clusters/:id. */
export function Clusters() {
  const st = useAppState();
  const nav = useNavigate();
  const hf = useHostFilter('kubernetes');
  const q = useQuery({ queryKey: ['kube', 'all'], queryFn: () => api<ClusterList>('/api/kube'), refetchInterval: 120000 });
  const [adding, setAdding] = useState(false);
  if (!st.data) return st.isError ? <ErrorNotice message={(st.error as Error | null)?.message} onRetry={() => void st.refetch()} /> : <div className="loading">Loading...</div>;
  const data = new Map((q.data?.clusters ?? []).map(c => [c.hostId, c]));
  const hosts = st.data.hosts.filter(h => h.orchestrator === 'kubernetes' && (!hf.tag || h.tags.includes(hf.tag)));
  return (
    <>
      <div className="page-head"><div><h1>Clusters</h1><p>Kubernetes clusters, reached by kubectl over SSH or by kubeconfig. Open one for its nodes, workloads and disk.</p></div><div className="spacer" />
        <HostFilter f={hf} hideHost /><button className="btn primary" onClick={() => setAdding(true)}><Icon n="plus" s={14} />Add cluster</button></div>
      {q.isError ? <ErrorNotice message={(q.error as Error | null)?.message} onRetry={() => void q.refetch()} /> : <div className="card tbl-wrap"><table>
        <thead><tr><th>Cluster</th><th>Status</th><th>Version</th><th>Nodes</th><th>Workloads</th><th>Pods</th><th>CPU</th><th>Memory</th><th>Last poll</th><th /></tr></thead>
        <tbody>{hosts.length ? hosts.map(h => {
          const c = data.get(h.id);
          const active = c?.workloads.filter(w => w.status !== 'scaled-down') ?? [];
          const ok = active.filter(w => w.status === 'healthy').length;
          const nodesReady = c?.nodes.filter(n => n.ready).length ?? 0;
          return (
            <tr key={h.id} className="click" tabIndex={0} onClick={() => nav(hostPath(h))} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); nav(hostPath(h)); } }}>
              <td><div className="name">{h.name}</div><div className="sub mono">{h.connType === 'kubeconfig' ? `kubeconfig · ${h.address}:${h.sshPort}` : `${h.sshUser}@${h.address}:${h.sshPort} (kubectl over SSH)`}<CopyValue value={h.address} label={`Copy the address of ${h.name}`} /></div>{h.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={h.tags} /></div>}</td>
              <td><HostBadge h={h} />{h.lastError && h.status !== 'online' && <div className="sub" style={{ color: 'var(--red)' }}>{h.lastError}</div>}</td>
              <td className="mono">{h.dockerVersion ?? '-'}</td>
              <td>{c ? <span className={nodesReady < c.nodes.length ? 'badge red' : ''}>{nodesReady} / {c.nodes.length}</span> : <span className="faint">-</span>}</td>
              <td>{c ? <>{ok} / {active.length} healthy{c.workloads.length > active.length && <div className="sub">{c.workloads.length - active.length} scaled to 0</div>}</> : <span className="faint">-</span>}</td>
              <td>{h.status === 'online' ? `${h.runningCount} / ${h.containerCount} ready` : <span className="faint">-</span>}</td>
              <td><Pct v={h.status === 'online' ? h.cpu : null} /></td><td><Pct v={h.status === 'online' ? h.mem : null} /></td>
              <td className="muted">{ago(h.lastPolledAt)}</td><td className="r" style={{ whiteSpace: 'nowrap' }}><GcButton host={h} compact /> <Icon n="chev" s={14} /></td>
            </tr>);
        }) : <tr><td colSpan={10} className="empty">No Kubernetes clusters yet. Add a k3s or Kubernetes node over SSH, or a cluster by kubeconfig.</td></tr>}</tbody></table></div>}
      {adding && <AddHostModal initialKind="ssh" title="Add cluster" onClose={() => setAdding(false)} />}
    </>
  );
}
