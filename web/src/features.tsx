import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { api } from './api';
import { useAppState, useMutes, useRegistries } from './hooks';
import type { Container, Host, MuteRow, Point, RegistryRow } from './types';
import { ago, fmtBytes, Icon, Modal, mb, useConfirm, useToast } from './ui';
import { RANGES, STEPS, type Range } from './history-ranges';

/* ---------- history charts ---------- */

export function LineChart({ title, pts, max, fmt, range }: { title: string; pts: { t: number; v: number }[]; max: number; fmt: (v: number) => string; range: Range }) {
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const w = 440, h = 84;
  const t0 = pts[0]?.t ?? 0, t1 = pts[pts.length - 1]?.t ?? 0;
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * w;
  const y = (v: number) => h - 2 - (Math.min(v, max) / max) * (h - 6);
  // Built once per data set, not on every hover (up to ~10k points at 1-minute resolution over 7 days).
  const shape = useMemo(() => {
    if (pts.length < 2) return null;
    const parts: string[] = [];
    let lo = Infinity, hi = -Infinity, sum = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      parts.push(`${i ? 'L' : 'M'}${(((p.t - t0) / Math.max(1, t1 - t0)) * w).toFixed(1)},${(h - 2 - (Math.min(p.v, max) / max) * (h - 6)).toFixed(1)}`);
      if (p.v < lo) lo = p.v; if (p.v > hi) hi = p.v; sum += p.v;
    }
    return { line: parts.join(''), lo, hi, avg: sum / pts.length };
  }, [pts, max, t0, t1]);
  if (!shape) return <div><div className="sub" style={{ marginBottom: 4 }}>{title}</div><div className="chart-empty">Collecting history. One sample is stored per minute.</div></div>;
  const { line } = shape;
  const vals = { last: pts[pts.length - 1]!.v, max: shape.hi };
  const summary = `${title}: min ${fmt(shape.lo)}, average ${fmt(shape.avg)}, max ${fmt(shape.hi)}`;
  const tf = (t: number) => new Date(t).toLocaleString([], range === '7d' ? { weekday: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
  const onMove = (e: React.MouseEvent) => {
    const r = box.current!.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const target = t0 + f * (t1 - t0);
    let lo = 0, hi = pts.length - 1; // points are sorted by time: binary search for the nearest one
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid]!.t < target) lo = mid; else hi = mid; }
    setHover(Math.abs(pts[lo]!.t - target) <= Math.abs(pts[hi]!.t - target) ? lo : hi);
  };
  const hp = hover != null ? pts[hover]! : null;
  const left = hp ? (x(hp.t) / w) * 100 : 0;
  return (
    <div>
      <div className="row sub" style={{ marginBottom: 4 }}><span>{title}</span><span className="spacer" /><span className="mono">{hp ? `${fmt(hp.v)} at ${tf(hp.t)}` : `now ${fmt(vals.last)} · max ${fmt(vals.max)}`}</span></div>
      <div className="chart" ref={box} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label={summary}>
        <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} preserveAspectRatio="none" aria-hidden="true">
          <line x1="0" x2={w} y1={h - 1} y2={h - 1} className="chart-grid" vectorEffect="non-scaling-stroke" />
          <line x1="0" x2={w} y1={y(max / 2)} y2={y(max / 2)} className="chart-grid dash" vectorEffect="non-scaling-stroke" />
          <path d={`${line}L${w},${h}L0,${h}Z`} fill="var(--accent)" opacity=".1" />
          <path d={line} fill="none" stroke="var(--accent)" strokeWidth="1.75" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        <span className="chart-y ytop mono">{fmt(max)}</span><span className="chart-y ybot mono">0</span>
        {hp && <><div className="chart-cross" style={{ left: `${left}%` }} /><div className="chart-dot" style={{ left: `${left}%`, top: `${(y(hp.v) / h) * 100}%` }} /></>}
      </div>
      <div className="row sub mono" style={{ justifyContent: 'space-between', marginTop: 2 }}><span>{tf(t0)}</span><span>{tf(t1)}</span></div>
    </div>
  );
}

export function RangeTabs({ value, onChange, step, onStep }: { value: Range; onChange: (r: Range) => void; step?: string; onStep?: (s: string) => void }) {
  return (
    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
      <div className="chips" role="group" aria-label="Time range">{RANGES.map(r => <button key={r} className={`chip ${value === r ? 'on' : ''}`} onClick={() => onChange(r)}>{r}</button>)}</div>
      {onStep && <select className="input" style={{ width: 96, height: 26 }} aria-label="Resolution" title="Resolution (one raw sample is stored per minute)" value={step ?? 'auto'} onChange={e => onStep(e.target.value)}>
        {STEPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}
    </div>
  );
}

export function ContainerHistory({ c }: { c: Container }) {
  const [range, setRange] = useState<Range>('24h'); const [step, setStep] = useState('auto');
  const q = useQuery({ queryKey: ['history', c.id, range, step], queryFn: () => api<Point[]>(`/api/containers/${encodeURIComponent(c.id)}/history?range=${range}&step=${step}`), refetchInterval: 60000 });
  const data = q.data;
  const cpuPts = useMemo(() => (data ?? []).map(p => ({ t: p.t, v: p.cpu })), [data]);
  const memPts = useMemo(() => (data ?? []).map(p => ({ t: p.t, v: p.mem })), [data]);
  const cpuMax = Math.max(10, Math.ceil(cpuPts.reduce((m, p) => Math.max(m, p.v), 0) * 1.2));
  const memMax = c.memLimit || Math.max(1, memPts.reduce((m, p) => Math.max(m, p.v), 0) * 1.2);
  return (
    <div style={{ marginBottom: 18 }}>
      <div className="row" style={{ marginBottom: 8 }}><b>History</b><span className="spacer" /><RangeTabs value={range} onChange={setRange} step={step} onStep={setStep} /></div>
      <div className="grid" style={{ gap: 12 }}>
        <LineChart title="CPU" pts={cpuPts} max={cpuMax} fmt={v => `${v.toFixed(v < 10 ? 1 : 0)}%`} range={range} />
        <LineChart title="Memory" pts={memPts} max={memMax} fmt={mb} range={range} />
      </div>
    </div>
  );
}

export function HostHistory({ h }: { h: Host }) {
  const [range, setRange] = useState<Range>('24h'); const [step, setStep] = useState('auto');
  const q = useQuery({ queryKey: ['history-host', h.id, range, step], queryFn: () => api<Point[]>(`/api/hosts/${h.id}/history?range=${range}&step=${step}`), refetchInterval: 60000 });
  const data = q.data;
  const cpuPts = useMemo(() => (data ?? []).map(p => ({ t: p.t, v: p.cpu })), [data]);
  const memPts = useMemo(() => (data ?? []).map(p => ({ t: p.t, v: p.mem })), [data]);
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-h"><h2>History</h2><span className="sub">{h.orchestrator === 'kubernetes' ? 'Cluster CPU and memory use from metrics-server.' : 'Load is the 1-minute load average divided by cores.'}</span><div className="spacer" /><RangeTabs value={range} onChange={setRange} step={step} onStep={setStep} /></div>
      <div className="card-b two" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
        <LineChart title={h.orchestrator === 'kubernetes' ? 'Cluster CPU use' : 'Host load'} pts={cpuPts} max={100} fmt={v => `${Math.round(v)}%`} range={range} />
        <LineChart title={h.orchestrator === 'kubernetes' ? 'Cluster memory use' : 'Host memory used'} pts={memPts} max={100} fmt={v => `${Math.round(v)}%`} range={range} />
      </div>
    </div>
  );
}

export function DiskCard({ h }: { h: Host }) {
  const d = h.disk, df = h.dockerDf;
  if (!d && !df) return null;
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-h"><h2>Disk</h2>{d && <span className="sub">{d.mount}</span>}</div>
      <div className="card-b" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
        {d && <div>
          <div className="row sub"><span>Filesystem use</span><span className="spacer" /><span className="mono">{fmtBytes(d.used)} of {fmtBytes(d.total)} ({d.pct}%)</span></div>
          <span className={`bar ${d.pct > 85 ? 'warn' : ''}`} style={{ display: 'block', width: '100%', height: 8, marginTop: 6 }}><i style={{ width: `${d.pct}%` }} /></span>
          <div className="sub" style={{ marginTop: 6 }}>The fullest of / and the Docker data directory.</div>
        </div>}
        {df && <div>
          <table><thead><tr><th>Docker</th><th className="r">Size</th><th className="r">Reclaimable</th></tr></thead><tbody>
            <tr><td>Images</td><td className="r mono">{fmtBytes(df.images)}</td><td className="r mono">{fmtBytes(df.imagesReclaimable)}</td></tr>
            <tr><td>Containers</td><td className="r mono">{fmtBytes(df.containers)}</td><td className="r faint">-</td></tr>
            <tr><td>Volumes</td><td className="r mono">{fmtBytes(df.volumes)}</td><td className="r mono">{fmtBytes(df.volumesReclaimable)}</td></tr>
            <tr><td>Build cache</td><td className="r mono">{fmtBytes(df.buildCache)}</td><td className="r mono">{fmtBytes(df.buildCacheReclaimable)}</td></tr>
          </tbody></table>
          <div className="sub" style={{ marginTop: 6 }}>From <span className="mono">docker system df</span>, refreshed every 10 minutes. Nothing is cleaned up automatically.</div>
        </div>}
      </div>
    </div>
  );
}

/* ---------- mutes ---------- */
const DURATIONS: [string, number][] = [['30 minutes', 30], ['1 hour', 60], ['4 hours', 240], ['12 hours', 720], ['24 hours', 1440], ['3 days', 4320], ['7 days', 10080]];

export function MuteModal({ onClose, hostId, scope, target }: { onClose: () => void; hostId?: string; scope?: MuteRow['scope']; target?: string }) {
  const st = useAppState().data; const qc = useQueryClient(); const toast = useToast();
  const [f, setF] = useState({ scope: scope ?? 'host', hostId: hostId ?? st?.hosts[0]?.id ?? '', target: target ?? '', minutes: 60, reason: '' });
  const [err, setErr] = useState('');
  const stacks = (st?.stacks ?? []).filter(s => s.hostId === f.hostId);
  const conts = (st?.containers ?? []).filter(c => c.hostId === f.hostId);
  const opts = f.scope === 'stack' ? stacks.map(s => s.name) : conts.map(c => c.name);
  const m = useMutation({
    mutationFn: () => api('/api/mutes', { method: 'POST', body: { ...f, target: f.scope === 'host' ? undefined : f.target } }),
    onSuccess: () => { void qc.invalidateQueries(); toast('Alerts muted'); onClose(); },
    onError: (e: Error) => setErr(e.message),
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF(s => ({ ...s, [k]: v, ...(k === 'scope' || k === 'hostId' ? { target: '' } : {}) }));
  return (
    <Modal title="Mute alerts" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={m.isPending || !f.hostId || (f.scope !== 'host' && !f.target)} onClick={() => m.mutate()}>Mute</button></>}>
      <div className="sub" style={{ marginBottom: 12 }}>Incidents still open and show in the UI, but no alert is sent to any channel while a mute is active. If the problem is still there when the mute ends, you get the alert then.</div>
      <div className="row">
        <div className="field" style={{ flex: 1 }}><label htmlFor="m-scope">What to mute</label>
          <select id="m-scope" className="input" value={f.scope} onChange={e => set('scope', e.target.value as MuteRow['scope'])}><option value="host">A whole host</option><option value="stack">A stack</option><option value="container">A container</option></select></div>
        <div className="field" style={{ flex: 1 }}><label htmlFor="m-host">Host</label>
          <select id="m-host" className="input" value={f.hostId} onChange={e => set('hostId', e.target.value)}>{st?.hosts.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}</select></div>
      </div>
      {f.scope !== 'host' && <div className="field"><label htmlFor="m-target">{f.scope === 'stack' ? 'Stack' : 'Container'}</label>
        <select id="m-target" className="input" value={f.target} onChange={e => set('target', e.target.value)}><option value="">Select...</option>{[...new Set(opts)].sort().map(n => <option key={n} value={n}>{n}</option>)}</select></div>}
      <div className="row">
        <div className="field" style={{ flex: 1 }}><label htmlFor="m-dur">For</label>
          <select id="m-dur" className="input" value={f.minutes} onChange={e => set('minutes', Number(e.target.value))}>{DURATIONS.map(([l, v]) => <option key={v} value={v}>{l}</option>)}</select></div>
        <div className="field" style={{ flex: 2 }}><label htmlFor="m-why">Reason (optional)</label><input id="m-why" className="input" maxLength={200} placeholder="OS patching" value={f.reason} onChange={e => set('reason', e.target.value)} /></div>
      </div>
      {err && <div className="err">{err}</div>}
    </Modal>
  );
}

export function MutesCard() {
  const q = useMutes(); const qc = useQueryClient(); const toast = useToast();
  const [adding, setAdding] = useState(false);
  const del = useMutation({ mutationFn: (id: number) => api(`/api/mutes/${id}`, { method: 'DELETE' }), onSuccess: () => { void qc.invalidateQueries(); toast('Mute removed'); }, onError: (e: Error) => toast(e.message) });
  const now = Date.now();
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-h"><h2>Mutes and maintenance windows</h2><div className="spacer" /><button className="btn sm" onClick={() => setAdding(true)}><Icon n="plus" s={13} />Add mute</button></div>
      {q.data?.length ? q.data.map(m => (
        <div key={m.id} className="list-item">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="name">{m.scope === 'host' ? m.hostName : m.target}</span>
              <span className="badge plain">{m.scope === 'host' ? 'whole host' : `${m.scope} on ${m.hostName}`}</span>
              {m.startsAt > now ? <span className="badge gray">scheduled</span> : <span className="badge amber">muted</span>}
            </div>
            <div className="sub">{m.startsAt > now ? `starts ${new Date(m.startsAt).toLocaleString()}` : `ends ${new Date(m.endsAt).toLocaleString()}`}{m.reason ? ` · ${m.reason}` : ''}</div>
          </div>
          <button className="btn sm" onClick={() => del.mutate(m.id)}>Unmute</button>
        </div>
      )) : <div className="empty">No active mutes. Alerts go to configured channels as normal.</div>}
      {adding && <MuteModal onClose={() => setAdding(false)} />}
    </div>
  );
}

/* ---------- host key + edit helpers ---------- */
export function HostKeyRow({ h }: { h: Host }) {
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const reset = useMutation({ mutationFn: () => api(`/api/hosts/${h.id}/reset-key`, { method: 'POST' }), onSuccess: () => { void qc.invalidateQueries(); toast('Host key reset. The next connection pins the key the host presents.'); }, onError: (e: Error) => toast(e.message) });
  const changed = !!h.lastError?.includes('host key changed');
  const ask = async () => { if (await confirm({ title: 'Reset pinned host key', danger: true, ok: 'Reset key', body: <>Forget the SSH host key pinned for <b>{h.name}</b>? The next connection trusts whatever key the host presents. Only do this if you rebuilt the host or know why the key changed.</> })) reset.mutate(); };
  return (
    <>
      {changed && <div className="banner" style={{ background: 'var(--red-soft)', color: 'var(--red)' }}>The host presented a different SSH key than the one pinned. If you did not rebuild or reinstall this host, treat it as suspicious. <button className="btn sm" style={{ marginLeft: 8 }} onClick={ask}>Reset host key</button></div>}
      <div className="sub" style={{ marginBottom: 12 }}>Pinned SSH host key: {h.hostKey ? <span className="mono">{h.hostKey}</span> : 'not pinned yet'}{h.hostKey && !changed && <> · <a href="#" onClick={e => { e.preventDefault(); void ask(); }}>Reset</a></>}</div>
    </>
  );
}

/* ---------- registry credentials ---------- */
const regLabel = (r: { registry: string; scope: string }) => (r.scope ? `${r.registry}/${r.scope}` : r.registry);
const regQuery = (r: { registry: string; scope: string }) => `/api/registries/${encodeURIComponent(r.registry)}${r.scope ? `?scope=${encodeURIComponent(r.scope)}` : ''}`;
type RegistryTest = { ok: boolean; msg: string } | 'busy';
function RegistryModal({ existing, onClose }: { existing?: RegistryRow; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const [f, setF] = useState({ registry: existing?.registry ?? '', scope: existing?.scope ?? '', username: existing?.username ?? '', password: '' });
  const [err, setErr] = useState('');
  const save = useMutation({
    mutationFn: () => api('/api/registries', { method: 'PUT', body: f }),
    onSuccess: () => { void qc.invalidateQueries(); toast(f.password ? 'Credentials verified and saved. Re-run Check for updates.' : 'Credentials updated'); onClose(); },
    onError: (e: Error) => setErr(e.message),
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF(s => ({ ...s, [k]: e.target.value }));
  const ready = !!f.registry && !!f.username && (!!f.password || !!existing);
  return (
    <Modal title={existing ? `Update credentials for ${regLabel(existing)}` : 'Add a private registry'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={save.isPending || !ready} onClick={() => save.mutate()}>{save.isPending ? 'Verifying...' : 'Verify and save'}</button></>}>
      <div className="field"><label htmlFor="r-reg">Registry</label><input id="r-reg" className="input mono" placeholder="ghcr.io" value={f.registry} onChange={set('registry')} readOnly={!!existing} /></div>
      <div className="field"><label htmlFor="r-scope">Scope (optional)</label><input id="r-scope" className="input mono" placeholder="acme" value={f.scope} onChange={set('scope')} readOnly={!!existing} />
        <div className="sub">An organisation or path inside the registry, for example <span className="mono">acme</span> or <span className="mono">acme/team</span>. Leave empty for a login that covers the whole registry. Images use the most specific login that matches.</div></div>
      <div className="field"><label htmlFor="r-user">Username</label><input id="r-user" className="input" autoComplete="off" value={f.username} onChange={set('username')} /></div>
      <div className="field"><label htmlFor="r-pw">Password or token</label><input id="r-pw" className="input" type="password" autoComplete="off" placeholder={existing ? 'Leave blank to keep the saved one' : ''} value={f.password} onChange={set('password')} /></div>
      <div className="sub">Use a read-only token. It is checked against the registry before it is saved, and stored encrypted.</div>
      {err && <div className="err">{err}</div>}
    </Modal>
  );
}

export function RegistryCard() {
  const q = useRegistries(); const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const [modal, setModal] = useState<RegistryRow | 'new' | null>(null);
  const [tests, setTests] = useState<Record<string, RegistryTest>>({});
  const del = useMutation({ mutationFn: (r: RegistryRow) => api(regQuery(r), { method: 'DELETE' }), onSuccess: () => { void qc.invalidateQueries(); toast('Credentials removed'); }, onError: (e: Error) => toast(e.message) });
  const test = async (row: RegistryRow) => {
    const r = regLabel(row);
    setTests(t => ({ ...t, [r]: 'busy' }));
    try { const u = regQuery(row).split('?'); await api(`${u[0]}/test${u[1] ? `?${u[1]}` : ''}`, { method: 'POST' }); setTests(t => ({ ...t, [r]: { ok: true, msg: 'Verified just now' } })); }
    catch (e) { setTests(t => ({ ...t, [r]: { ok: false, msg: (e as Error).message } })); }
  };
  return (
    <div className="card"><div className="card-h"><h2>Registry credentials</h2><div className="spacer" /><button className="btn sm primary" onClick={() => setModal('new')}><Icon n="plus" s={13} />Add registry</button></div>
      <div className="card-b">
        <div className="sub" style={{ marginBottom: 10 }}>Used only for image update checks, so private images stop showing as unknown. Add a login per registry, or per organisation inside one. Docker pulls on your hosts use each host's own <span className="mono">docker login</span>. Use a read-only token. Stored encrypted.</div>
        {q.data && !q.data.length && <div className="empty">No private registries yet. Public images need no login. Add one to stop private images showing as unknown.</div>}
        {q.data?.map(r => { const t = tests[regLabel(r)]; return (
          <div key={regLabel(r)} className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
            <span className="mono">{regLabel(r)}</span><span className="sub">user {r.username} · saved {ago(r.updatedAt)}</span>
            {t && t !== 'busy' && <span className={`badge ${t.ok ? 'green' : 'red'}`} role="status" title={t.msg}>{t.ok ? 'verified' : t.msg}</span>}
            <span className="spacer" />
            <button className="btn sm" disabled={t === 'busy'} onClick={() => void test(r)}>{t === 'busy' ? 'Testing...' : 'Test'}</button>
            <button className="btn sm" onClick={() => setModal(r)}>Update</button>
            <button className="btn sm danger" onClick={async () => { if (await confirm({ title: 'Remove credentials', danger: true, ok: 'Remove', body: <>Remove the saved credentials for <b>{regLabel(r)}</b>?</> })) del.mutate(r); }}><Icon n="trash" s={13} />Remove</button>
          </div>); })}
      </div>
      {modal && <RegistryModal existing={modal === 'new' ? undefined : modal} onClose={() => setModal(null)} />}
    </div>
  );
}
