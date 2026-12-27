import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api } from './api';
import { usePanel } from './hooks';
import { useUpdateJob } from './update-progress';
import { ago, clock, copyText, CopyValue, Icon, isModalOpen, Modal, mb, StatusBadge, UpdateBadge, useConfirm, useToast } from './ui';
import { hasUpdate, type Container, type EventRow, type Host, type TestResult } from './types';
import { OnboardPanel, ComposeButton } from './compose-ui';
import { TagChips } from './filters';
import { TagEditor } from './tags-ui';
import { suggestedRoleTags } from './role-tags';
import { ContainerHistory, MuteModal } from './features';
import { useEvents, useAppState } from './hooks';
import { summarizeVolumes } from './volumes';
import { useBackup } from './backup-ui';
import { SelfBadge, SelfBlockedModal, SelfNotice } from './self-ui';
import { SELF_NOTICE_ID } from './self';

/* ---------- container table ---------- */
/** Stacks page URL for one stack: the page filters to it and opens its card. Carries the host, because two hosts can run a stack with the same name. */
export const stackPath = (hostId: string, name: string): string => `/stacks?${new URLSearchParams({ host: hostId, stack: name }).toString()}`;

/** A stack tag that opens the stack on the Stacks page. Stops the click from also opening the container panel. */
export function StackTag({ hostId, name }: { hostId: string; name: string }) {
  return <Link className="badge plain vpill tag-link" to={stackPath(hostId, name)} onClick={e => e.stopPropagation()} title={`Show the ${name} stack`}>{name}</Link>;
}

/** Lets a long image or container name wrap at its separators (/, :, @) instead of mid-word. */
const wrapAt = (text: string) => text.split(/([/:@])/).map((part, i) => <span key={i}>{part}{/[/:@]/.test(part) && <wbr />}</span>);

export function ContainerRows({ list, showHost }: { list: Container[]; showHost: boolean }) {
  const panel = usePanel();
  const backup = useBackup();
  // The Host column carries the address in small type under the name: on these pages the host is a
  // reference (which box to SSH to), and the name alone does not say it.
  const addr = new Map((useAppState().data?.hosts ?? []).map(h => [h.id, h.address]));
  if (!list.length) return <tr><td colSpan={showHost ? 10 : 9} className="empty">No containers match.</td></tr>;
  return (
    <>
      {list.map(c => {
        const vols = summarizeVolumes(c.volumes);
        return (
          <tr key={c.id} className="click" tabIndex={0} onClick={() => panel.open(c.id)} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); panel.open(c.id); } }}>
            <td><div className="name">{wrapAt(c.name)}{c.self && <SelfBadge />}</div><div className="sub mono">{wrapAt(c.image)}</div>{c.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={c.tags} /></div>}</td>
            <td><StatusBadge c={c} /></td>
            <td><UpdateBadge c={c} /></td>
            {showHost && <td><div>{c.hostName}</div><div className="sub mono">{addr.get(c.hostId) ?? '-'}<CopyValue value={addr.get(c.hostId) ?? ''} label={`Copy the address of ${c.hostName}`} /></div></td>}
            <td>{c.stack ? <StackTag hostId={c.hostId} name={c.stack} /> : <span className="faint">standalone</span>}</td>
            <td className="mono">{c.ports.length ? c.ports.slice(0, 2).join(', ') + (c.ports.length > 2 ? ` +${c.ports.length - 2}` : '') : <span className="faint">none</span>}</td>
            <td className="vcell" title={vols.title}>{vols.empty ? <span className="faint">none</span> : (
              <span className="vbadges">
                {vols.shown.map((label, i) => <span key={`${i}-${label}`} className="badge plain vpill">{label}</span>)}
                {vols.more > 0 && <span className="badge plain vpill vmore">+{vols.more}</span>}
              </span>
            )}</td>
            <td className="r nowrap">
              <span className={`bar ${c.memLimit && c.memBytes / c.memLimit > 0.8 ? 'warn' : ''}`}><i style={{ width: `${c.memLimit ? Math.min(100, (c.memBytes / c.memLimit) * 100) : 0}%` }} /></span>{' '}
              <span className="mono muted">{mb(c.memBytes)}</span>
            </td>
            <td className="muted">{c.statusText}</td>
            <td className="r nowrap" onClick={e => e.stopPropagation()}>
              <div className="row-actions">
                <button className="btn sm" title={`Back up ${c.name}`} onClick={() => backup.open({ kind: 'container', hostId: c.hostId, name: c.name })}><Icon n="archive" s={13} />Back up</button>
              </div>
            </td>
          </tr>
        );
      })}
    </>
  );
}

export function ContainerTable({ list, showHost = true }: { list: Container[]; showHost?: boolean }) {
  return (
    <div className="card tbl-wrap">
      <table className="ctable">
        <thead><tr><th>Container</th><th className="c-status">Status</th><th className="c-update">Update</th>{showHost && <th className="c-host">Host</th>}<th>Stack</th><th>Ports</th><th>Volumes</th><th className="r">Memory</th><th>Uptime</th><th className="r">Actions</th></tr></thead>
        <tbody><ContainerRows list={list} showHost={showHost} /></tbody>
      </table>
    </div>
  );
}

export function EventItem({ e }: { e: EventRow }) {
  const col = ['die', 'oom', 'action-failed', 'alert-failed'].includes(e.type) ? 'red' : ['alert', 'incident'].includes(e.type) ? 'amber' : ['action', 'recovered', 'start'].includes(e.type) ? 'green' : 'gray';
  return (
    <div className="tl">
      <span className="mono muted">{clock(e.ts)}</span>
      <div>
        <span className={`badge ${col}`} style={{ height: 18 }}>{e.type}</span>
        {e.actor && <span className="badge gray" style={{ height: 18, marginLeft: 4 }}>{e.actor}</span>}
        {' '}<span className="name">{e.target}</span>{e.hostName && <span className="sub"> on {e.hostName}</span>}
        {e.message && <div className="sub">{e.message}</div>}
      </div>
    </div>
  );
}

import { ScopedNotesSection, useNotes } from './notes-ui';
import { ContainerTerminal } from './terminal-ui';
import { ContainerVolumesSection } from './volume-ui';

import type { ActionMessage, ContainerInspect, HostCreated, PublicKey, UpdateCheckSummary } from './types';
/* ---------- container detail panel ---------- */
export function ContainerPanel() {
  const { id, close } = usePanel();
  const state = useAppState().data;
  const c = state?.containers.find(x => x.id === id);
  const [tab, setTab] = useState<'overview' | 'logs' | 'terminal' | 'volumes' | 'events' | 'notes'>('overview');
  useEffect(() => { setTab('overview'); }, [id]);
  // The panel belongs to the page that opened it: navigating away closes it. Only the path is a
  // dependency, because `close` is a new function on every provider render.
  const { pathname } = useLocation();
  useEffect(() => { close(); }, [pathname]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !isModalOpen()) close(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [close]);
  if (!id) return null;
  return (
    <>
      <div className="overlay open" onClick={close} />
      <aside className="panel open" aria-label="Container detail">
        {!c ? <div className="panel-b"><div className="empty">This container no longer exists (it may have been recreated).<div style={{ marginTop: 12 }}><button className="btn" onClick={close}>Close</button></div></div></div> : (
          <>
            <PanelHead c={c} onClose={close} />
            <div className="panel-b">
              <div className="tabs">
                {(['overview', 'logs', 'terminal', 'volumes', 'events', 'notes'] as const).map(t => <button key={t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>)}
              </div>
              {tab === 'overview' && <PanelOverview c={c} />}
              {tab === 'logs' && <PanelLogs c={c} />}
              {tab === 'terminal' && <ContainerTerminal containerId={c.id} containerName={c.name} />}
              {tab === 'volumes' && <ContainerVolumesSection containerId={c.id} containerName={c.name} isSelf={!!c.self} />}
              {tab === 'events' && <PanelEvents c={c} />}
              {tab === 'notes' && (c.stack
                ? <ScopedNotesSection scope="stack" targetId={`${c.hostId}/${c.stack}`} hint={`Notes are kept on the stack ${c.stack}, so recreating or updating this container keeps them.`} />
                : <ScopedNotesSection scope="container" targetId={`${c.hostId}/${c.name}`} hint="This container is standalone (no compose stack), so its notes follow the container name." />)}
            </div>
          </>
        )}
      </aside>
    </>
  );
}

function useContainerAction(c: Container) {
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const m = useMutation({
    mutationFn: (action: string) => api<ActionMessage>(`/api/containers/${encodeURIComponent(c.id)}/action`, { method: 'POST', body: { action } }),
    onSuccess: (r, action) => { toast(`${c.name}: ${action} - ${r.message}`); void qc.invalidateQueries(); },
    onError: (e: Error, action) => toast(`${c.name}: ${action} failed - ${e.message}`),
  });
  const upd = useUpdateJob(`/api/containers/${encodeURIComponent(c.id)}/action`);
  const run = async (action: 'start' | 'stop' | 'restart' | 'update') => {
    if (c.self) return;
    if (action === 'stop' && !(await confirm({ title: 'Stop container', danger: true, ok: 'Stop', body: <>Stop <b>{c.name}</b> on {c.hostName}? No alert is sent because the stop comes from the UI.</> }))) return;
    if (action === 'update' && !(await confirm({ title: 'Update image', ok: 'Pull and recreate', body: <>Pull the latest image for <b>{c.name}</b>, then recreate it with the same ports, volumes, env and networks. If the new container fails to start, the old one is restored. Brief downtime expected.</> }))) return;
    if (action === 'update') void upd.start(); else m.mutate(action);
  };
  return { run, busy: m.isPending || upd.starting };
}

function PanelHead({ c, onClose }: { c: Container; onClose: () => void }) {
  const { run, busy } = useContainerAction(c);
  const backup = useBackup();
  const [muting, setMuting] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [selfWarn, setSelfWarn] = useState(false);
  const running = c.state === 'running';
  const self = !!c.self;
  const noticeId = SELF_NOTICE_ID(c.id);
  return (
    <div className="panel-h">
      <div className="row">
        <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontSize: 16, fontWeight: 600, display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center' }}>{c.name}{self && <SelfBadge />}</div><div className="sub mono" style={{ wordBreak: 'break-all' }}>{c.image}</div>{c.tags.length > 0 && <div className="tags" style={{ marginTop: 4 }}><TagChips tags={c.tags} /></div>}</div>
        <StatusBadge c={c} />
        <button className="btn sm icon" onClick={onClose} aria-label="Close"><Icon n="x" s={14} /></button>
      </div>
      <div className="row" role="group" aria-label="Container actions" aria-describedby={self ? noticeId : undefined} style={{ flexWrap: 'wrap' }}>
        {!running && c.state !== 'restarting' && <button className="btn sm" disabled={busy || self} title={self ? 'Container Manager cannot manage its own container' : undefined} onClick={() => run('start')}><Icon n="play" s={12} />Start</button>}
        {(running || c.state === 'restarting') && <>
          <button className="btn sm" disabled={busy || self} title={self ? 'Container Manager cannot manage its own container' : undefined} onClick={() => run('restart')}><Icon n="restart" s={13} />Restart</button>
          <button className="btn sm danger" disabled={busy || self} title={self ? 'Container Manager cannot manage its own container' : undefined} onClick={() => run('stop')}><Icon n="stop" s={12} />Stop</button>
        </>}
        <button className={`btn sm ${self || (hasUpdate(c) && !c.stack) ? 'primary' : ''}`} disabled={busy || (!self && !!c.stack)} title={self ? 'Self-update is blocked — click to see how to upgrade from the host' : c.stack ? 'Stack members update through their stack' : ''} onClick={() => self ? setSelfWarn(true) : run('update')}><Icon n="down" s={13} />Update image</button>
        <button className="btn sm" onClick={() => setMuting(true)} title="Stop alerts for this container for a while"><Icon n="bell" s={13} />Mute</button>
        <button className="btn sm" onClick={() => setTagsOpen(true)} title={`Edit tags for ${c.name}`} aria-label={`Edit tags for ${c.name}`}><Icon n="tag" s={13} />Tags</button>
        <button className="btn sm" onClick={() => backup.open({ kind: 'container', hostId: c.hostId, name: c.name })} title={`Back up ${c.name}`}><Icon n="archive" s={13} />Back up</button>
        {busy && <span className="sub">working...</span>}
      </div>
      {self && <SelfNotice id={noticeId} />}
      {muting && <MuteModal onClose={() => setMuting(false)} hostId={c.hostId} scope="container" target={c.name} />}
      {tagsOpen && <TagEditor kind="container" id={`${c.hostId}/${c.name}`} title={`Tags: ${c.name}`} tags={c.tags} roleSuggestions={suggestedRoleTags({ name: c.name, image: c.image, service: c.service })} onClose={() => setTagsOpen(false)} />}
      {selfWarn && <SelfBlockedModal onClose={() => setSelfWarn(false)} action="update" />}
      {c.stack && <div className="sub">Part of stack <b>{c.stack}</b>. Use the Stacks page to update it.{hasUpdate(c) ? ' A newer image is available for this service.' : ''}</div>}
    </div>
  );
}

function PanelOverview({ c }: { c: Container }) {
  const addr = (useAppState().data?.hosts ?? []).find(h => h.id === c.hostId)?.address ?? '';
  const insp = useQuery({ queryKey: ['inspect', c.id, c.state], queryFn: () => api<ContainerInspect>(`/api/containers/${encodeURIComponent(c.id)}/inspect`), retry: false });
  return (
    <>
      <ContainerHistory c={c} />
      <dl className="kv">
        <dt>Host</dt><dd>{c.hostName} <span className="sub mono">{addr}</span>{addr ? <CopyValue value={addr} label={`Copy the address of ${c.hostName}`} /> : null}</dd>
        <dt>State</dt><dd>{c.statusText}{c.oomKilled ? ' (OOM killed)' : ''}</dd>
        <dt>Health</dt><dd>{c.health ?? <span className="faint">no healthcheck</span>}</dd>
        <dt>Image update</dt><dd><UpdateBadge c={c} />{c.updateCheckedAt ? <span className="sub"> checked {ago(c.updateCheckedAt)}</span> : null}{c.updateError && <div className="sub">{c.updateError}</div>}{c.updateState === 'update-available' && <div className="sub mono">running {c.localDigest} → registry {c.remoteDigest}</div>}</dd>
        <dt>Restart count</dt><dd>{c.restartCount}</dd>
        <dt>Restart policy</dt><dd>{c.restartPolicy || <span className="faint">no</span>}</dd>
        <dt>Ports</dt><dd>{c.ports.length ? <div className="tags">{c.ports.map(p => <span key={p} className="tag mono">{p}</span>)}</div> : <span className="faint">none</span>}</dd>
        <dt>Volumes</dt><dd>{c.volumes.length ? c.volumes.map(v => <div key={v} className="mono">{v}</div>) : <span className="faint">none</span>}</dd>
        <dt>Networks</dt><dd><div className="tags">{c.networks.map(n => <span key={n} className="tag mono">{n}</span>)}</div></dd>
        <dt>Environment</dt>
        <dd className="mono">{insp.isLoading ? <span className="faint">loading...</span> : insp.data ? (insp.data.env.length ? insp.data.env.map(e => <div key={e}>{e}</div>) : <span className="faint">none</span>) : <span className="faint">unavailable</span>}</dd>
      </dl>
    </>
  );
}

function colorLine(l: string) {
  if (/\b(error|fatal|panic|exception|killed)\b/i.test(l)) return 'e';
  if (/\bwarn(ing)?\b/i.test(l)) return 'w';
  return '';
}

function PanelLogs({ c }: { c: Container }) {
  const [lines, setLines] = useState<string[]>([]);
  const [live, setLive] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { setLines([]); }, [c.id]);
  useEffect(() => {
    if (!live) return;
    const es = new EventSource(`/api/containers/${encodeURIComponent(c.id)}/logs/stream`);
    // Chatty containers can emit hundreds of lines a second: collect them and render at most once per frame.
    let pending: string[] = [];
    let raf = 0;
    const flush = () => { raf = 0; const batch = pending; pending = []; setLines(l => (l.length + batch.length > 1000 ? [...l, ...batch].slice(-1000) : [...l, ...batch])); };
    es.onmessage = ev => { try { pending.push(JSON.parse(ev.data) as string); if (!raf) raf = requestAnimationFrame(flush); } catch { /* ignore */ } };
    es.addEventListener('end', () => es.close());
    es.onerror = () => es.close();
    return () => { es.close(); if (raf) cancelAnimationFrame(raf); };
  }, [c.id, live]);
  useEffect(() => { const b = box.current; if (b) b.scrollTop = b.scrollHeight; }, [lines]);
  return (
    <>
      <div className="row sub" style={{ marginBottom: 8 }}>
        <span>Last 100 lines, then live</span><span className="spacer" />
        <button className="btn sm" onClick={() => setLive(v => !v)}>{live ? 'Pause' : 'Resume'}</button>
      </div>
      <div className="log mono" ref={box} style={{ maxHeight: 420 }}>
        {lines.length ? lines.map((l, i) => <div key={i} className={colorLine(l)}>{l}</div>) : <span className="faint">waiting for output...</span>}
      </div>
    </>
  );
}

function PanelEvents({ c }: { c: Container }) {
  const ev = useEvents(300);
  const list = (ev.data ?? []).filter(e => e.hostId === c.hostId && (e.target === c.name || (c.stack && e.target === c.stack)));
  return list.length ? <div className="timeline" style={{ padding: 0 }}>{list.map(e => <EventItem key={e.id} e={e} />)}</div> : <div className="empty">No events for this container.</div>;
}

/* ---------- add host ---------- */
export function AddHostModal({ onClose, host, initialKind, title }: { onClose: () => void; host?: Host; initialKind?: 'ssh' | 'kubeconfig'; title?: string }) {
  const qc = useQueryClient(); const toast = useToast();
  const known = [...new Set((useAppState().data?.hosts ?? []).flatMap(h => h.tags))].sort();
  const key = useQuery({ queryKey: ['pubkey'], queryFn: () => api<PublicKey>('/api/ssh/publickey') });
  const [f, setF] = useState({ name: host?.name ?? '', address: host?.address ?? '', sshPort: String(host?.sshPort ?? 22), sshUser: host?.sshUser ?? '', authMethod: host?.authMethod ?? 'sharedKey', password: '', tags: host?.tags.join(', ') ?? '' });
  const [res, setRes] = useState<TestResult | null>(null);
  const [err, setErr] = useState('');
  const [kind, setKind] = useState<'ssh' | 'kubeconfig'>(host?.connType === 'kubeconfig' ? 'kubeconfig' : initialKind ?? 'ssh');
  const [kubeconfig, setKubeconfig] = useState('');
  const body = () => (kind === 'kubeconfig' ? { type: 'kubeconfig', name: f.name, tags: f.tags, kubeconfig } : { ...f, sshPort: Number(f.sshPort), password: f.authMethod === 'password' ? f.password : undefined });
  const loadFile = async (file: File | undefined) => { if (!file) return; if (file.size > 200 * 1024) { setErr('That file is too large for a kubeconfig.'); return; } setKubeconfig(await file.text()); setRes(null); setErr(''); };
  const test = useMutation({ mutationFn: () => api<TestResult>('/api/hosts/test', { method: 'POST', body: body() }), onSuccess: r => { setRes(r); setErr(''); }, onError: (e: Error) => { setRes(null); setErr(e.message); } });
  const add = useMutation({
    mutationFn: () => host ? api<Host>(`/api/hosts/${host.id}`, { method: 'PUT', body: body() }) : api<HostCreated>('/api/hosts', { method: 'POST', body: body() }),
    onSuccess: () => { toast(host ? `Host ${f.name} updated. Reconnecting.` : `Host ${f.name} added. First poll running.`); void qc.invalidateQueries(); onClose(); },
    onError: (e: Error) => setErr(e.message),
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { setF(s => ({ ...s, [k]: e.target.value })); setRes(null); };
  const copy = async () => { toast(await copyText(key.data?.publicKey ?? '') ? 'Public key copied' : 'Copy failed, select the key manually'); };
  return (
    <Modal title={host ? `Edit ${host.name}` : title ?? (kind === 'kubeconfig' ? 'Add Kubernetes cluster' : 'Add host')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn" disabled={test.isPending || (kind === 'kubeconfig' ? !kubeconfig.trim() : !f.address || !f.sshUser)} onClick={() => test.mutate()}>{test.isPending ? 'Testing...' : 'Test connection'}</button>
      <button className="btn primary" disabled={(host ? false : !res?.ok) || add.isPending || !f.name || (kind === 'ssh' && (!f.address || !f.sshUser))} onClick={() => add.mutate()}>{host ? 'Save changes' : kind === 'kubeconfig' ? 'Add cluster' : 'Add host'}</button>
    </>}>
      {!host && <div className="field"><label htmlFor="h-kind">What are you adding?</label>
        <select id="h-kind" className="input" value={kind} onChange={e => { setKind(e.target.value as 'ssh' | 'kubeconfig'); setRes(null); setErr(''); }}>
          <option value="ssh">A host over SSH (Docker, or a k3s/Kubernetes node)</option><option value="kubeconfig">A Kubernetes cluster by kubeconfig (no SSH)</option></select>
        {kind === 'ssh' && <span className="sub">A Kubernetes node added over SSH is detected automatically and managed with kubectl.</span>}</div>}
      {kind === 'kubeconfig' && <div className="field"><label htmlFor="h-name2">Name</label><input id="h-name2" className="input" placeholder="home-k3s" value={f.name} onChange={set('name')} autoFocus={!host} /></div>}
      {kind === 'ssh' && <>
      <div className="row">
        <div className="field" style={{ flex: 1 }}><label htmlFor="h-name">Name</label><input id="h-name" className="input" placeholder="nas-vm" value={f.name} onChange={set('name')} autoFocus={!host} /></div>
        <div className="field" style={{ flex: 1 }}><label htmlFor="h-addr">Address</label><input id="h-addr" className="input" placeholder="10.0.0.20" value={f.address} onChange={set('address')} /></div>
      </div>
      <div className="row">
        <div className="field" style={{ flex: 1 }}><label htmlFor="h-user">SSH user</label><input id="h-user" className="input" placeholder="ubuntu" value={f.sshUser} onChange={set('sshUser')} /></div>
        <div className="field" style={{ width: 90 }}><label htmlFor="h-port">Port</label><input id="h-port" className="input" value={f.sshPort} onChange={set('sshPort')} inputMode="numeric" /></div>
      </div>
      </>}
      <div className="field"><label htmlFor="h-tags">Tags (optional, comma separated)</label>
        <input id="h-tags" className="input" placeholder="prod, media, basement" value={f.tags} onChange={set('tags')} />
        {known.length > 0 && <div className="tags" style={{ marginTop: 4 }}>{known.filter(t => !f.tags.split(',').map(x => x.trim().toLowerCase()).includes(t)).map(t => <button key={t} type="button" className="chip" onClick={() => setF(s => ({ ...s, tags: s.tags.trim() ? `${s.tags.trim().replace(/,$/, '')}, ${t}` : t }))}>+ {t}</button>)}</div>}
        <span className="sub">Use tags to group hosts and filter the Hosts, Containers, Stacks and Events pages.</span></div>
      {kind === 'kubeconfig' ? (
        <div className="field"><label htmlFor="h-kc">Kubeconfig{host ? ' (leave empty to keep the current one)' : ''}</label>
          <textarea id="h-kc" className="editor" style={{ minHeight: 150 }} spellCheck={false} placeholder="Paste the output of: kubectl config view --raw --minify --flatten" value={kubeconfig} onChange={e => { setKubeconfig(e.target.value); setRes(null); }} />
          <div className="row" style={{ marginTop: 6 }}><input type="file" aria-label="Load kubeconfig file" onChange={e => void loadFile(e.target.files?.[0])} /></div>
          <span className="sub">Stored encrypted. Certificates must be embedded (not file paths) and login plugins such as EKS or GKE are not supported. Use a read-only role plus patch rights on deployments if you want Restart and Scale to work. Over SSH is simpler when you can reach the node.</span></div>
      ) : <>
      <div className="field"><label htmlFor="h-auth">Authentication</label>
        <select id="h-auth" className="input" value={f.authMethod} onChange={set('authMethod')}><option value="sharedKey">Shared SSH key (recommended)</option><option value="password">Password</option></select></div>
      {f.authMethod === 'password'
        ? <div className="field"><label htmlFor="h-pw">Password</label><input id="h-pw" className="input" type="password" autoComplete="off" value={f.password} onChange={set('password')} /><span className="sub">{host && host.authMethod === 'password' ? 'Leave blank to keep the saved password. ' : ''}Stored encrypted (AES-256-GCM). Key auth is safer.</span></div>
        : <div className="field"><label>Add this public key to <span className="mono">~/.ssh/authorized_keys</span> on the host</label>
          <div className="pubkey"><code>{key.data?.publicKey ?? (key.isLoading ? 'loading...' : 'No key configured on the server')}</code><button className="btn" onClick={copy} disabled={!key.data?.publicKey}><Icon n="copy" s={14} />Copy</button></div></div>}
      </>}
      <div className="steps">
        {res?.steps.map(s => <div key={s.name} className={`step ${s.ok ? 'ok' : 'bad'}`}><span className="d">{s.ok ? <Icon n="check" s={14} /> : <Icon n="x" s={14} />}</span>{s.name}{s.detail && <span className="sub">: {s.detail}</span>}</div>)}
      </div>
      {!host && res?.onboarding && <OnboardPanel plan={res.onboarding} body={body} onDone={() => { void qc.invalidateQueries(); onClose(); }} />}
      {host && kind === 'ssh' && <div className="sub">Changing the address or port makes the next connection pin a new SSH host key. Testing a password host needs the password typed again.</div>}
      {err && <div className="err">{err}</div>}
    </Modal>
  );
}

export function StackActions({ stackKey }: { stackKey: string }) {
  const state = useAppState().data;
  const s = state?.stacks.find(x => x.key === stackKey);
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm(); const backup = useBackup();
  const m = useMutation({
    mutationFn: (action: string) => api<ActionMessage>(`/api/stacks/${encodeURIComponent(s!.hostId)}/${encodeURIComponent(s!.name)}/action`, { method: 'POST', body: { action } }),
    onSuccess: (r, a) => { toast(`Stack ${s!.name}: ${a} - ${r.message}`); void qc.invalidateQueries(); },
    onError: (e: Error, a) => toast(`Stack ${s!.name}: ${a} failed - ${e.message}`),
  });
  const upd = useUpdateJob(s ? `/api/stacks/${encodeURIComponent(s.hostId)}/${encodeURIComponent(s.name)}/action` : '');
  const [notesOpen, setNotesOpen] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [selfWarn, setSelfWarn] = useState(false);
  const notes = useNotes();
  if (!s) return null;
  const noteCount = (notes.data ?? []).filter(n => n.scope === 'stack' && n.targetId === s.key).length;
  const members = (state?.containers ?? []).filter(c => s.containerIds.includes(c.id));
  const pending = members.filter(hasUpdate).length;
  // A member whose newer image is already on the host: `up -d` alone would leave it running the old one.
  const stale = members.filter(c => c.updateState === 'recreate-needed');
  const label = stale.length ? 'Update & Recreate' : pending ? `Updates (${pending})` : 'Update';
  const self = !!s.self;
  const go = async (a: 'start' | 'restart' | 'update' | 'stop') => {
    if (self) { if (a === 'update') setSelfWarn(true); return; }
    if (a === 'stop' && !(await confirm({ title: 'Stop stack', danger: true, ok: 'Stop stack', body: <>Stop every service in <b>{s.name}</b> on {s.hostName}? No alert is sent for a stop from the UI.</> }))) return;
    if (a === 'update' && stale.length && !(await confirm({
      title: 'Update and recreate stack',
      ok: 'Update & Recreate',
      body: <>The image is already on <b>{s.hostName}</b> for <b>{stale.map(c => c.service ?? c.name).join(', ')}</b>. Runs <span className="mono">docker compose up -d --force-recreate</span> for {stale.length === 1 ? 'that service' : 'those services'} so {stale.length === 1 ? 'it picks' : 'they pick'} the new image. Services that are up to date keep running.</>,
    }))) return;
    if (a === 'update' && !stale.length && !(await confirm({ title: 'Update stack', ok: 'Update stack', body: <>Runs <span className="mono">docker compose pull &amp;&amp; docker compose up -d</span> in the stack's working directory on {s.hostName}. Services with new images are recreated.</> }))) return;
    if (a === 'update') void upd.start({ recreate: stale.length > 0 }); else m.mutate(a);
  };
  return (
    <>
    <div className="row-actions" onClick={e => e.stopPropagation()} role="group" aria-label={`Stack ${s.name} actions`} aria-describedby={self ? SELF_NOTICE_ID(s.key) : undefined}>
      {s.running === 0 && <button className="btn sm" disabled={m.isPending || self} title={self ? 'Container Manager cannot manage its own stack' : undefined} onClick={() => go('start')}><Icon n="play" s={12} />Start</button>}
      <button className="btn sm" disabled={m.isPending || self} title={self ? 'Container Manager cannot manage its own stack' : undefined} onClick={() => go('restart')}><Icon n="restart" s={13} />Restart</button>
      <ComposeButton hostId={s.hostId} stack={s.name} />
      <button
        className="btn sm"
        onClick={() => setNotesOpen(true)}
        title={`Notes for the ${s.name} stack (${noteCount})`}
        aria-label={`Notes for the ${s.name} stack`}
      ><Icon n="file" s={13} />Notes{noteCount > 0 && <span className="badge plain" style={{ marginLeft: 4, height: 16, padding: '0 5px', fontSize: 11 }}>{noteCount}</span>}</button>
      <button className="btn sm" onClick={() => setTagsOpen(true)} title={`Edit tags for ${s.name}`} aria-label={`Edit tags for ${s.name}`}><Icon n="tag" s={13} />Tags</button>
      <button className="btn sm" onClick={() => backup.open({ kind: 'stack', hostId: s.hostId, name: s.name })} title={`Back up stack ${s.name}`}><Icon n="archive" s={13} />Back up</button>
      <button
        className={`btn sm ${self || pending || stale.length ? 'primary' : ''}`}
        disabled={m.isPending || upd.starting}
        onClick={() => go('update')}
        title={self ? 'Self-update is blocked — click to see how to upgrade from the host' : stale.length ? 'A newer image is already on the host; recreate those services to pick it up' : undefined}
      ><Icon n="down" s={13} />{label}</button>
      <button className="btn sm danger" disabled={m.isPending || self} title={self ? 'Container Manager cannot manage its own stack' : undefined} onClick={() => go('stop')}><Icon n="stop" s={12} />Stop</button>
    </div>
    {selfWarn && <SelfBlockedModal onClose={() => setSelfWarn(false)} action="update" />}
    {tagsOpen && <div onClick={e => e.stopPropagation()}><TagEditor kind="stack" id={s.key} title={`Tags: ${s.name}`} tags={s.tags} onClose={() => setTagsOpen(false)} /></div>}
    {/* the card header toggles on click, so the dialog must not bubble into it */}
    {notesOpen && <div onClick={e => e.stopPropagation()}>
      <Modal wide title={`Notes: ${s.name}`} onClose={() => setNotesOpen(false)} footer={<button className="btn" onClick={() => setNotesOpen(false)}>Close</button>}>
        <ScopedNotesSection scope="stack" targetId={s.key} hint="Notes follow the stack, so recreating or updating a service keeps them." />
      </Modal>
    </div>}
    </>
  );
}

export function CheckUpdatesButton() {
  const qc = useQueryClient(); const toast = useToast();
  const st = useAppState().data;
  const m = useMutation({
    mutationFn: () => api<UpdateCheckSummary>('/api/updates/check', { method: 'POST', body: {} }),
    onSuccess: r => { void qc.invalidateQueries(); toast(`Checked ${r.checked} images: ${r.updates} update${r.updates === 1 ? '' : 's'} available${r.recreate ? `, ${r.recreate} need a recreate` : ''}${r.unknown ? `, ${r.unknown} unknown` : ''}.`); },
    onError: (e: Error) => toast(`Update check failed: ${e.message}`),
  });
  const busy = m.isPending || !!st?.updatesChecking;
  return (
    <div className="row" style={{ gap: 10 }}>
      <span className="sub">{st?.updatesCheckedAt ? `Last checked ${ago(st.updatesCheckedAt)}` : 'Not checked yet'}</span>
      <button className="btn" disabled={busy} onClick={() => m.mutate()}><Icon n="restart" s={14} />{busy ? 'Checking...' : 'Check for updates'}</button>
    </div>
  );
}
