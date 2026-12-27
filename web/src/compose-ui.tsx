import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { showJob } from './update-progress';
import { lineDiff } from './diff';
import { useAppState } from './hooks';
import { SelfNotice } from './self-ui';
import type { OnboardPlan, TestResult } from './types';
import { copyText, Icon, Modal, useConfirm, useToast } from './ui';

import type { ComposeFile, ComposeRead, ComposeSaveResult, ComposeVersion, JobStarted, JobState, OnboardPrepared, OnboardStatus } from './types';
/* ---------- compose viewer and editor ---------- */
function lineDelta(a: string, b: string): { added: number; removed: number } {
  const x = a.split('\n'), y = b.split('\n');
  const count = (l: string[]) => { const m = new Map<string, number>(); l.forEach(v => m.set(v, (m.get(v) ?? 0) + 1)); return m; };
  const ca = count(x), cb = count(y);
  let added = 0, removed = 0;
  for (const [k, n] of cb) added += Math.max(0, n - (ca.get(k) ?? 0));
  for (const [k, n] of ca) removed += Math.max(0, n - (cb.get(k) ?? 0));
  return { added, removed };
}

export function ComposeModal({ hostId, stack, onClose }: { hostId: string; stack: string; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const selfStack = !!(useAppState().data?.stacks.find(s => s.hostId === hostId && s.name === stack)?.self);
  const url = `/api/stacks/${encodeURIComponent(hostId)}/${encodeURIComponent(stack)}/compose`;
  const q = useQuery({ queryKey: ['compose', hostId, stack], queryFn: () => api<ComposeRead>(url), retry: false, refetchOnWindowFocus: false, staleTime: Infinity });
  const [active, setActive] = useState(0);
  const [tab, setTab] = useState<'edit' | 'diff' | 'history'>('edit');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const files = q.data?.files ?? [];
  const f = files[active];
  const text = f ? drafts[f.path] ?? f.content : '';
  const dirty = !!f && text !== f.content;
  const delta = f && dirty ? lineDelta(f.content, text) : null;

  // History query
  const histQ = useQuery({
    queryKey: ['compose-history', hostId, stack],
    queryFn: () => api<Array<{ id: number; file_path: string; sha256: string; created_at: number; created_by: string; comment: string; size: number }>>(`${url}/history`),
    enabled: tab === 'history',
  });

  const loadVersion = async (vId: number) => {
    try {
      const v = await api<ComposeVersion>(`${url}/history/${vId}`);
      if (f && v.file_path === f.path) {
        setDrafts(d => ({ ...d, [f.path]: v.content }));
        setTab('edit');
        toast(`Loaded version #${vId} into editor`);
      } else {
        toast(`Version belongs to ${v.file_path}`);
      }
    } catch (e) {
      toast((e as Error).message);
    }
  };

  /** Validate and save stay synchronous: they are a `compose config` and a file write. */
  const afterWrite = async () => {
    const fresh = await api<ComposeRead>(url);
    qc.setQueryData(['compose', hostId, stack], fresh);
    setDrafts(d => { const n = { ...d }; delete n[f!.path]; return n; });
    void qc.invalidateQueries({ queryKey: ['state'] });
  };
  const run = useMutation({
    mutationFn: (mode: 'validate' | 'save') => api<ComposeSaveResult>(url, { method: 'PUT', body: { path: f!.path, content: text, hash: f!.hash, mode } }),
    onSuccess: async (r, mode) => {
      setMsg({ ok: true, text: mode === 'save' && selfStack ? `${r.message} (saved only; run docker compose up -d on the host to apply it)` : r.message });
      if (mode === 'save') await afterWrite();
    },
    onError: (e: Error) => setMsg({ ok: false, text: e.message }),
  });
  /** Redeploy runs as a background job: `docker compose up -d` can take minutes, longer than a request should live. */
  const redeployJob = useMutation({
    mutationFn: () => api<JobStarted>(url, { method: 'PUT', body: { path: f!.path, content: text, hash: f!.hash, mode: 'redeploy', async: true } }),
    onSuccess: r => { showJob(r.jobId); void afterWrite(); },
    onError: (e: Error) => setMsg({ ok: false, text: e.message }),
  });

  const redeploy = async () => {
    if (selfStack) return;
    if (!(await confirm({ title: 'Save and redeploy', ok: 'Save and redeploy', body: <>Save <span className="mono">{f!.path}</span> and run <span className="mono">docker compose up -d</span> for <b>{stack}</b>. Services whose configuration changed are recreated, so expect brief downtime. The file is validated first and a backup is kept at <span className="mono">{f!.path}.cm-bak</span>. If the redeploy fails, the previous file is restored.</> }))) return;
    redeployJob.mutate();
  };
  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const el = e.currentTarget; const s = el.selectionStart, en = el.selectionEnd;
      const v = el.value.slice(0, s) + '  ' + el.value.slice(en);
      setDrafts(d => ({ ...d, [f!.path]: v }));
      requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = s + 2; });
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); if (dirty && f?.writable && !run.isPending) run.mutate('save'); }
  };
  const close = async () => { if (dirty && !(await confirm({ title: 'Discard changes', danger: true, ok: 'Discard', body: <>You have unsaved edits to <span className="mono">{f?.path}</span>.</> }))) return; onClose(); };
  const busy = run.isPending;

  return (
    <Modal wide title={`Compose: ${stack}`} onClose={close} footer={<>
      <span className="sub" style={{ marginRight: 'auto' }}>{delta ? `${delta.added} line${delta.added === 1 ? '' : 's'} added, ${delta.removed} removed` : f && !f.writable ? 'Read-only: the SSH user cannot write this file' : ''}</span>
      <button className="btn" onClick={close}>Close</button>
      <button className="btn" disabled={busy || !f} onClick={() => run.mutate('validate')}>Validate</button>
      <button className="btn" disabled={busy || !dirty || !f?.writable} onClick={() => run.mutate('save')}>Save</button>
      <button className="btn primary" disabled={busy || !dirty || !f?.writable || redeployJob.isPending || selfStack} title={selfStack ? 'Container Manager cannot redeploy its own stack; save and redeploy from the host' : undefined} onClick={redeploy}>Save and redeploy</button>
    </>}>
      {q.isLoading && <div className="loading">Reading the compose file from the host...</div>}
      {q.error && <div className="notice bad">{(q.error as Error).message}</div>}
      {selfStack && <SelfNotice compact />}
      {f && <>
        <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
          {files.length > 1 && <div className="chips">{files.map((x, i) => <button key={x.path} className={`chip ${i === active ? 'on' : ''}`} onClick={() => { setActive(i); setMsg(null); }}>{x.path.split('/').pop()}</button>)}</div>}
          <div className="chips">
            <button className={`chip ${tab === 'edit' ? 'on' : ''}`} onClick={() => setTab('edit')}>Editor</button>
            <button className={`chip ${tab === 'diff' ? 'on' : ''}`} onClick={() => setTab('diff')}>Diff View {dirty && `(${delta?.added ?? 0}+, ${delta?.removed ?? 0}-)`}</button>
            <button className={`chip ${tab === 'history' ? 'on' : ''}`} onClick={() => setTab('history')}>Version History</button>
          </div>
          <span className="spacer" />
          <span className="mono sub" style={{ wordBreak: 'break-all' }}>{f.path}</span>
          {dirty && <span className="badge amber">unsaved</span>}
          <button className="btn sm" disabled={busy} onClick={async () => { if (dirty && !(await confirm({ title: 'Reload from host', danger: true, ok: 'Reload', body: <>Drop your unsaved edits and read the file from the host again?</> }))) return; setDrafts(d => { const n = { ...d }; delete n[f.path]; return n; }); setMsg(null); void q.refetch(); }}><Icon n="restart" s={13} />Reload</button>
        </div>

        {tab === 'edit' && (
          <textarea className="editor" spellCheck={false} aria-label={`Contents of ${f.path}`} readOnly={!f.writable} value={text} onKeyDown={onKey}
            onChange={e => { const v = e.target.value; setDrafts(d => ({ ...d, [f.path]: v })); setMsg(null); }} />
        )}

        {tab === 'diff' && (
          <div className="diff-view mono" style={{ background: 'var(--sunken)', border: '1px solid var(--border)', padding: 12, borderRadius: 6, maxHeight: '60vh', overflowY: 'auto', fontSize: 13, lineHeight: 1.5 }}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>Changes compared to saved file on host (<span style={{ color: 'var(--red)' }}>- removed</span>, <span style={{ color: 'var(--green)' }}>+ added</span>):</div>
            {f.content === text ? (
              <div className="muted">No unsaved changes in current editor.</div>
            ) : (
              lineDiff(f.content, text).map((l, i) => (
                <div key={i} style={{ background: l.t === '+' ? 'var(--green-soft)' : l.t === '-' ? 'var(--red-soft)' : 'transparent', color: l.t === '+' ? 'var(--green)' : l.t === '-' ? 'var(--red)' : 'inherit', whiteSpace: 'pre-wrap' }}>
                  <span style={{ userSelect: 'none', width: 24, display: 'inline-block', opacity: 0.5 }}>{l.t}</span>
                  {l.s || ' '}
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'history' && (
          <div style={{ maxHeight: '60vh', overflowY: 'auto' }}>
            {histQ.isLoading ? (
              <div className="muted">Loading version history...</div>
            ) : (histQ.data?.length ?? 0) === 0 ? (
              <div className="muted">No recorded versions yet for this stack. Versions are automatically recorded when saving or redeploying.</div>
            ) : (
              <table style={{ width: '100%', fontSize: 13 }}>
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Action</th>
                    <th>File</th>
                    <th>Date</th>
                    <th>Hash</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {histQ.data?.map(v => (
                    <tr key={v.id}>
                      <td>#{v.id}</td>
                      <td><span className="badge">{v.comment || 'Saved'}</span></td>
                      <td className="mono">{v.file_path.split('/').pop()}</td>
                      <td>{new Date(v.created_at).toLocaleString()}</td>
                      <td className="mono muted">{v.sha256.slice(0, 10)}</td>
                      <td className="r">
                        <button className="btn sm" onClick={() => loadVersion(v.id)}>Load into editor</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        <div className="sub" style={{ marginTop: 6 }}>Shown as stored on the host, secrets included. Edits are checked with <span className="mono">docker compose config</span> before anything is written. <span className="mono">.env</span> files are not shown.</div>
      </>}
      {msg && <div className={`notice ${msg.ok ? 'ok' : 'bad'}`}>{msg.text}</div>}
    </Modal>
  );
}

export function ComposeButton({ hostId, stack }: { hostId: string; stack: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn sm" onClick={() => setOpen(true)} title="View and edit the compose file"><Icon n="file" s={13} />Compose</button>
      {open && <ComposeModal hostId={hostId} stack={stack} onClose={() => setOpen(false)} />}
    </>
  );
}

/* ---------- onboarding: install Docker or prepare add-host.sh ---------- */

export function OnboardPanel({ plan, body, onDone }: { plan: OnboardPlan; body: () => Record<string, unknown>; onDone: () => void }) {
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const [job, setJob] = useState<{ id: string } & JobState | null>(null);
  const [prepared, setPrepared] = useState<{ path: string; command: string } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!job || job.status !== 'running') return;
    let since = job.lines.length; let dead = false;
    const t = setInterval(async () => {
      try {
        const r = await api<OnboardStatus>(`/api/hosts/onboard/${job.id}?since=${since}`);
        if (dead) return;
        since = r.next;
        setJob(j => (j ? { ...j, status: r.status, lines: [...j.lines, ...r.lines], error: r.error, hostId: r.hostId } : j));
        if (r.status !== 'running') { clearInterval(t); void qc.invalidateQueries(); if (r.status === 'done') toast('Docker installed and host added'); }
      } catch { /* keep polling, the server may be busy */ }
    }, 1000);
    return () => { dead = true; clearInterval(t); };
  }, [job?.id, job?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const b = log.current; if (b) b.scrollTop = b.scrollHeight; }, [job?.lines.length]);

  const what = plan.action === 'install' ? 'Install Docker and Compose' : plan.action === 'compose' ? 'Install the Compose plugin' : plan.action === 'group' ? 'Let the SSH user run docker' : 'Start Docker';
  const stepsBody = (
    <>
      <p style={{ marginTop: 0 }}>On <b>{plan.os || 'this host'}</b> this will, as <b>{plan.privilege === 'root' ? 'root' : 'root through passwordless sudo'}</b>:</p>
      <ul>{plan.steps.map(s => <li key={s}>{s}</li>)}</ul>
      <details><summary>Show the exact script</summary><pre className="mono">{plan.script}</pre></details>
    </>
  );

  const install = async () => {
    if (!(await confirm({ title: what, ok: 'Run on the host', body: <>{stepsBody}<p className="sub">The host is added once Docker works for <b>{plan.user}</b>.</p></> }))) return;
    setBusy(true); setErr('');
    try { const r = await api<JobStarted>('/api/hosts/onboard', { method: 'POST', body: { ...body(), mode: 'install' } }); setJob({ id: r.jobId, status: 'running', lines: [], error: null, hostId: null }); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const prepare = async () => {
    if (!(await confirm({ title: 'Prepare add-host.sh', ok: 'Write the script', body: <><p style={{ marginTop: 0 }}>Container Manager has no root or passwordless sudo on this host, so it cannot install anything itself. It will write <span className="mono">{plan.home}/add-host.sh</span> into the home folder of <b>{plan.user}</b> and add the host now. You run the script once with sudo, and the host comes online by itself.</p>{stepsBody}</> }))) return;
    setBusy(true); setErr('');
    try { const r = await api<OnboardPrepared>('/api/hosts/onboard', { method: 'POST', body: { ...body(), mode: 'script' } }); setPrepared(r); void qc.invalidateQueries(); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const copy = async (t: string) => { toast(await copyText(t) ? 'Copied' : 'Copy failed, select the text manually'); };

  if (job) return (
    <div className="onboard">
      <div className="row"><b>{job.status === 'running' ? 'Working on the host...' : job.status === 'done' ? 'Done' : 'Failed'}</b><span className="spacer" />
        {job.status !== 'running' && <button className="btn sm" onClick={job.status === 'done' ? onDone : () => setJob(null)}>{job.status === 'done' ? 'Close' : 'Back'}</button>}</div>
      <div className="log joblog mono" ref={log} style={{ marginTop: 8 }}>{job.lines.length ? job.lines.map((l, i) => <div key={i} className={/^ERROR/.test(l) ? 'e' : /^==>/.test(l) ? 'w' : ''}>{l}</div>) : 'Starting...'}</div>
      {job.error && <div className="notice bad">{job.error}</div>}
    </div>
  );
  if (prepared) return (
    <div className="onboard">
      <b>The host was added and is waiting for setup</b>
      <p className="sub" style={{ margin: '6px 0' }}>Log in to the host and run this once:</p>
      <div className="pubkey"><code>{prepared.command}</code><button className="btn" onClick={() => copy(prepared.command)}><Icon n="copy" s={14} />Copy</button></div>
      <p className="sub" style={{ margin: '8px 0 0' }}>It installs what is missing, starts Docker and tells Container Manager when it is done. The host turns online by itself, usually within a minute.</p>
      <div style={{ marginTop: 10, textAlign: 'right' }}><button className="btn" onClick={onDone}>Close</button></div>
    </div>
  );
  return (
    <div className="onboard">
      <b>{plan.action === 'install' ? 'Docker is not installed on this host' : plan.action === 'compose' ? 'Docker Compose is missing' : plan.action === 'group' ? 'The SSH user is not allowed to run docker' : 'The Docker service is not running'}</b>
      {plan.blocker ? <div className="notice bad">{plan.blocker}</div> : (
        <>
          <p className="sub" style={{ margin: '6px 0' }}>{plan.canAutoInstall ? `Container Manager has ${plan.privilege === 'root' ? 'root access' : 'passwordless sudo'} here and can set this up for you.` : 'Container Manager has neither root nor passwordless sudo here, so it cannot install anything itself.'}</p>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {plan.canAutoInstall && <button className="btn primary" disabled={busy} onClick={install}>{what} and add host</button>}
            {plan.canPrepareScript && <button className={`btn ${plan.canAutoInstall ? '' : 'primary'}`} disabled={busy} onClick={prepare}>{plan.canAutoInstall ? 'Or prepare add-host.sh instead' : 'Prepare add-host.sh and add host'}</button>}
          </div>
        </>
      )}
      {err && <div className="err">{err}</div>}
    </div>
  );
}

export type { TestResult };
