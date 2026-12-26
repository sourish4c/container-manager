import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from './api';
import type { GcGroup, GcItem, GcScan, Host } from './types';
import { ago, fmtBytes, Icon, Modal, useToast } from './ui';
import { showJob } from './update-progress';

import type { JobStarted } from './types';
const GROUPS: { id: GcGroup; title: string; blurb: string; badge: string; tone: string }[] = [
  { id: 'dangling-image', title: 'Dangling images', blurb: 'Untagged layers that no container uses. Always safe.', badge: 'safe', tone: 'green' },
  { id: 'build-cache', title: 'Build cache', blurb: 'Cached layers from docker build. The next build is just slower.', badge: 'safe', tone: 'green' },
  { id: 'stopped-container', title: 'Stopped containers', blurb: 'Exited or never started. Only old ones outside a stack are ticked for you.', badge: 'check', tone: 'amber' },
  { id: 'unused-image', title: 'Unused images', blurb: 'Tagged images no container uses. Removing them means pulling again later.', badge: 'check', tone: 'amber' },
  { id: 'unused-volume', title: 'Unused volumes', blurb: 'Volumes no container refers to. A volume is data and cannot be restored.', badge: 'data', tone: 'red' },
];

const KUBE_GROUPS: typeof GROUPS = [
  { id: 'node-dangling-image', title: 'Untagged node images', blurb: 'Images on the node that no pod, workload, CronJob or container refers to. This is where the disk space is.', badge: 'safe', tone: 'green' },
  { id: 'node-unused-image', title: 'Unused node images', blurb: 'Tagged images nothing refers to. Images of workloads scaled to zero are protected. Pulled again if needed later.', badge: 'check', tone: 'amber' },
  { id: 'failed-pod', title: 'Failed pods', blurb: 'Failed, evicted or orphaned finished pods. They will not run again. Tidies the list, frees almost no disk.', badge: 'safe', tone: 'green' },
  { id: 'finished-job', title: 'Finished jobs', blurb: 'Completed or failed jobs with no TTL and no owner; their pods go with them. CronJob ones are unticked. Frees almost no disk.', badge: 'safe', tone: 'green' },
  { id: 'old-replicaset', title: 'Old ReplicaSets', blurb: 'Old Deployment revisions kept for rollback. Removing one means no rollback to it. Never the current one.', badge: 'check', tone: 'amber' },
];

const key = (i: GcItem) => `${i.kind}:${i.id}`;
const est = (items: GcItem[]) => items.reduce((a, i) => a + (i.size ?? 0), 0);

/** Trash button: shows how much Docker thinks is reclaimable and opens the clean-up window. */
export function GcButton({ host, compact }: { host: Host; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const kube = host.orchestrator === 'kubernetes';
  if (host.orchestrator !== 'docker' && !kube) return null;
  const df = kube ? null : host.dockerDf;
  const rec = df ? df.imagesReclaimable + df.buildCacheReclaimable : 0;
  const offline = host.status === 'offline';
  const tip = offline ? (kube ? 'Cluster is offline' : 'Host is offline') : kube ? 'Clean up junk: failed pods, finished jobs, old ReplicaSets and unused images on the node' : df ? `Clean up junk. Docker reports up to ${fmtBytes(rec)} of images and build cache reclaimable.` : 'Clean up junk';
  return (
    <>
      <button className={compact ? `btn sm gc-btn ${rec >= 100e6 ? '' : 'icon'}` : 'btn gc-btn'} disabled={offline} title={tip} aria-label={`Clean up ${host.name}`}
        onClick={e => { e.stopPropagation(); setOpen(true); }}>
        <Icon n="trash" s={14} />{!compact && 'Clean up'}
        {rec >= 100e6 && <em className="gc-badge">{fmtBytes(rec)}</em>}
      </button>
      {open && createPortal(<div onClick={e => e.stopPropagation()}><GcModal host={host} onClose={() => setOpen(false)} /></div>, document.body)}
    </>
  );
}

function GcModal({ host, onClose }: { host: Host; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const kube = host.orchestrator === 'kubernetes';
  const base = kube ? `/api/kube/${host.id}/gc` : `/api/hosts/${host.id}/gc`;
  const groups = kube ? KUBE_GROUPS : GROUPS;
  const q = useQuery({ queryKey: ['gc', host.id], queryFn: () => api<GcScan>(base), staleTime: 0, gcTime: 0, retry: false });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [seen, setSeen] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');
  const [starting, setStarting] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const scan = q.data;

  useEffect(() => { // (re)select the pre-ticked items whenever a new scan arrives
    if (scan && scan.scannedAt !== seen) { setSeen(scan.scannedAt); setPicked(new Set(scan.items.filter(i => i.preselected).map(key))); setConfirming(false); setTyped(''); }
  }, [scan, seen]);

  const items = scan?.items ?? [];
  const chosen = useMemo(() => items.filter(i => picked.has(key(i))), [items, picked]);
  const volumes = chosen.filter(i => i.kind === 'volume');
  const total = est(chosen);
  const rescan = async () => { const r = await api<GcScan>(`${base}?refresh=1`); qc.setQueryData(['gc', host.id], r); };
  const toggle = (k: string) => setPicked(p => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const toggleGroup = (g: GcItem[], on: boolean) => setPicked(p => { const n = new Set(p); g.forEach(i => (on ? n.add(key(i)) : n.delete(key(i)))); return n; });

  const go = async () => {
    setStarting(true);
    try {
      const r = await api<JobStarted>(base, { method: 'POST', body: { items: chosen.map(i => ({ kind: i.kind, id: i.id })) } });
      onClose();
      showJob(r.jobId);
    } catch (e) { toast(`Clean-up failed to start - ${(e as Error).message}`); setStarting(false); }
  };

  const footer = confirming
    ? <>
      <button className="btn" onClick={() => setConfirming(false)}>Back</button>
      <button className="btn danger" disabled={starting || (volumes.length > 0 && typed.trim().toLowerCase() !== 'delete')} onClick={go}><Icon n="trash" s={14} />{starting ? 'Starting...' : `Remove ${chosen.length} item${chosen.length === 1 ? '' : 's'}`}</button>
    </>
    : <>
      <span className="sub" style={{ marginRight: 'auto' }}>{chosen.length ? `${chosen.length} selected, up to ${fmtBytes(total)}` : 'Nothing selected'}</span>
      <button className="btn" onClick={onClose}>Close</button>
      <button className="btn danger" disabled={!chosen.length} onClick={() => setConfirming(true)}><Icon n="trash" s={14} />Review and remove</button>
    </>;

  return (
    <Modal title={`Clean up ${host.name}`} onClose={onClose} wide footer={footer}>
      {q.isLoading && <div className="gc-loading"><span className="spinner" /> Scanning {host.name} (read only)...</div>}
      {q.isError && <div className="notice" style={{ background: 'var(--red-soft)', color: 'var(--red)' }}>Scan failed: {(q.error as Error).message}</div>}
      {scan && !confirming && <>
        <div className="gc-head">
          {scan.disk && <div style={{ flex: 1, minWidth: 220 }}>
            <div className="row sub"><span>Disk {scan.disk.mount}</span><span className="spacer" /><span className="mono">{fmtBytes(scan.disk.used)} of {fmtBytes(scan.disk.total)} ({scan.disk.pct}%)</span></div>
            <span className={`bar ${scan.disk.pct > 85 ? 'warn' : ''}`} style={{ display: 'block', width: '100%', height: 8, marginTop: 6 }}><i style={{ width: `${scan.disk.pct}%` }} /></span>
          </div>}
          <div className="sub" style={{ textAlign: 'right' }}>Scanned {ago(scan.scannedAt)}<br /><button className="btn sm" onClick={() => void rescan().catch(e => toast((e as Error).message))}><Icon n="restart" s={12} />Rescan</button></div>
        </div>
        {scan.notes.map(n => <div key={n} className="notice" style={{ background: 'var(--amber-soft)', color: 'var(--amber)' }}>{n}</div>)}
        {!items.length && <div className="empty"><span style={{ color: 'var(--green)' }}><Icon n="check" s={18} /></span><div>Nothing to clean up. {kube ? `No failed pods, finished jobs, old ReplicaSets or unused node images on ${host.name}.` : `No dangling images, stopped containers or unused volumes on ${host.name}.`}</div></div>}
        {groups.map(g => {
          const list = items.filter(i => i.group === g.id);
          if (!list.length) return null;
          const on = list.filter(i => picked.has(key(i))).length;
          const isOpen = open[g.id] ?? list.length <= 6;
          return (
            <div key={g.id} className="gc-group">
              <div className="gc-gh">
                <input type="checkbox" aria-label={`Select all ${g.title}`} checked={on === list.length} ref={el => { if (el) el.indeterminate = on > 0 && on < list.length; }} onChange={e => toggleGroup(list, e.target.checked)} />
                <div className="grow" role="button" tabIndex={0} aria-expanded={isOpen} onClick={() => setOpen(o => ({ ...o, [g.id]: !isOpen }))} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setOpen(o => ({ ...o, [g.id]: !isOpen })); } }} style={{ cursor: 'pointer' }}>
                  <div className="name">{g.title} <span className={`badge ${g.tone}`}>{g.badge}</span></div>
                  <div className="sub">{g.id === 'build-cache' ? (list[0]?.reason ?? g.blurb) : g.blurb}</div>
                </div>
                <div className="r"><div className="mono">{list.length} item{list.length === 1 ? '' : 's'}</div><div className="sub mono">{est(list) ? `up to ${fmtBytes(est(list))}` : 'size unknown'}</div></div>
                {g.id !== 'build-cache' && <button className="btn sm icon" aria-label="Show items" onClick={() => setOpen(o => ({ ...o, [g.id]: !isOpen }))}><span style={{ transform: `rotate(${isOpen ? 90 : 0}deg)`, display: 'inline-flex' }}><Icon n="chev" s={14} /></span></button>}
              </div>
              {isOpen && g.id !== 'build-cache' && <div className={`gc-rows ${list.length > 12 ? 'scroll' : ''}`}>{list.map(i => (
                <label key={key(i)} className="gc-row">
                  <input type="checkbox" checked={picked.has(key(i))} onChange={() => toggle(key(i))} aria-label={i.name} />
                  <div className="grow"><div className="mono name">{i.name}</div><div className="sub">{i.reason}{i.detail && i.group !== 'stopped-container' ? ` ${i.detail}` : ''}</div></div>
                  <div className="r mono sub">{i.size ? fmtBytes(i.size) : ''}</div>
                  <div className="r sub" style={{ width: 70 }}>{i.createdAt ? ago(i.createdAt) : ''}</div>
                </label>))}</div>}
            </div>
          );
        })}
        {items.length > 0 && <div className="sub" style={{ marginTop: 10 }}>{kube ? 'Only the node you connect to over SSH is inspected. Nothing is forced, and anything that changed since the scan is skipped. Objects are deleted only if they still have the identity the scan saw.' : 'Sizes are what Docker reports. Images share layers, so the space actually freed can be lower: the result shows the real change in disk use. Nothing is forced, and anything that became busy since the scan is skipped.'}</div>}
      </>}
      {scan && confirming && <div>
        <p style={{ marginTop: 0 }}>You are about to permanently remove from <b>{host.name}</b>:</p>
        <ul className="gc-sum">{groups.map(g => { const l = chosen.filter(i => i.group === g.id); return l.length ? <li key={g.id}><b>{l.length}</b> {g.title.toLowerCase()}{est(l) ? <span className="sub"> (up to {fmtBytes(est(l))})</span> : null}</li> : null; })}</ul>
        <div className="sub">Total: up to {fmtBytes(total)}. {kube ? 'Nothing is forced; crictl and the API refuse anything still in use or changed.' : 'Docker refuses to remove anything still in use, and nothing is forced.'}</div>
        {volumes.length > 0 && <div className="notice" style={{ background: 'var(--red-soft)', color: 'var(--red)', marginTop: 12 }}>
          <b>{volumes.length} volume{volumes.length === 1 ? '' : 's'} selected.</b> Volumes hold data and this cannot be undone: {volumes.slice(0, 4).map(v => v.name).join(', ')}{volumes.length > 4 ? ` and ${volumes.length - 4} more` : ''}.
          <div className="field" style={{ marginTop: 10 }}><label htmlFor="gc-confirm">Type <b>delete</b> to confirm</label><input id="gc-confirm" className="input" autoComplete="off" value={typed} onChange={e => setTyped(e.target.value)} /></div>
        </div>}
      </div>}
    </Modal>
  );
}
