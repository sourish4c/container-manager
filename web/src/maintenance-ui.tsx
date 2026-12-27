import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, apiUpload, healthOk } from './api';
import { useSettings } from './hooks';
import { ago, CopyValue, copyText, ErrorNotice, fmtBytes, Icon, Modal, useConfirm, useToast } from './ui';

import type { AboutInfo, ApiTokenItem, BackupList, OkResult, PasswordChangeResult, SessionsResult, TokenCreated, VersionInfo } from './types';
/* ---------- version and updates ---------- */
/** Re-checked every 30 minutes and when the tab regains focus, so the footer never keeps a stale "Update available". */
export const useVersion = () => useQuery({
  queryKey: ['version'], queryFn: () => api<VersionInfo>('/api/version'),
  staleTime: 5 * 60_000, refetchInterval: 30 * 60_000, refetchOnWindowFocus: true,
});

/** Facts about this instance, for the About card. Separate from /api/version so the footer's poll stays small. */
const useAbout = () => useQuery({ queryKey: ['about'], queryFn: () => api<AboutInfo>('/api/about'), staleTime: 5 * 60_000 });

/** "3 d 4 h", "5 h 12 m", "4 m" - short enough for a definition list. */
function uptime(sec: number): string {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} m`;
  return `${m} m`;
}

export function AboutCard() {
  const q = useVersion(); const about = useAbout(); const qc = useQueryClient(); const toast = useToast();
  const check = useMutation({
    mutationFn: () => api<VersionInfo>('/api/version/check', { method: 'POST' }),
    onSuccess: v => { qc.setQueryData(['version'], v); toast(v.updateAvailable ? `Update available: ${v.latest}` : 'You are on the latest version'); },
    onError: (e: Error) => toast(e.message),
  });
  if (q.isError) return <ErrorNotice message={(q.error as Error | null)?.message} onRetry={() => void q.refetch()} />;
  const v = q.data; const a = about.data; const l = a?.links ?? null; const r = a?.runtime;
  const link = (label: string, href: string | null | undefined, value: string) => (href
    ? <div className="about-l"><span className="faint">{label}</span>
        <a href={href} target="_blank" rel="noreferrer" title={value}><span className="mono">{value}</span><Icon n="external" s={11} /></a>
      </div>
    : null);
  return (
    <div className="card"><div className="card-h"><div className="spacer" />
      {v?.updateAvailable ? <span className="badge amber">update available</span> : v?.enabled ? <span className="badge green">on the latest release</span> : null}
    </div><div className="card-b">
      {!v ? <span className="muted">Loading...</span> : <>
        <dl className="kv" style={{ margin: 0 }}>
          <dt>Version</dt><dd><span className="mono">v{v.build.version}</span><CopyValue value={`v${v.build.version}`} label="Copy the version" /></dd>
          <dt>Build</dt><dd><span className="mono">{v.build.commit}</span>{v.build.date ? <span className="sub"> {v.build.date}</span> : null}<CopyValue value={v.build.commit} label="Copy the commit" /></dd>
          <dt>Latest</dt><dd>{v.enabled
            ? <><span className="mono">{v.latest ?? 'unknown'}</span>{v.checkedAt ? <span className="sub"> checked {ago(v.checkedAt)}</span> : null}</>
            : <span className="sub">update check not configured</span>}</dd>
        </dl>
        <div className="row" style={{ marginTop: 12, flexWrap: 'wrap' }}>
          <button className="btn" disabled={!v.enabled || check.isPending} onClick={() => check.mutate()}><Icon n="restart" s={14} />{check.isPending ? 'Checking...' : 'Check now'}</button>
          {v.updateAvailable && v.releaseUrl && <a className="btn primary" href={v.releaseUrl} target="_blank" rel="noreferrer">View {v.latest}</a>}
          {v.changelogUrl && <a className="btn" href={v.changelogUrl} target="_blank" rel="noreferrer">What changed in {v.latest?.replace(/^v/, '') ?? 'the latest release'}</a>}
          {l && <a className="btn" href={l.releases} target="_blank" rel="noreferrer">All releases</a>}
        </div>
        {!v.enabled && <div className="sub" style={{ marginTop: 8 }}>Set CM_UPDATE_URL to a GitHub releases or Gitea tags API URL to enable the update dot in the footer.</div>}

        {l && <>
          <div className="about-sec">Project</div>
          <div className="about-links">
            {link('Repository', l.repo, 'GitHub')}
            {link('Website', l.site, 'Project site')}
            {link('Documentation', l.docs, 'Guides and runbook')}
            {link('Container image', l.image && /^ghcr\.io\//.test(l.image) ? `https://github.com/${l.repo.replace('https://github.com/', '')}/pkgs/container/${l.repo.split('/').pop()}` : null, l.image ?? '')}
            {link('Security policy', l.security, 'How to report')}
          </div>
        </>}

        {r && <>
          <div className="about-sec">This instance</div>
          <dl className="kv" style={{ margin: 0 }}>
            <dt>Node</dt><dd><span className="mono">{r.node}</span></dd>
            <dt>Running since</dt><dd>{uptime(r.uptimeSec)}</dd>
            <dt>Data</dt><dd><span className="mono">{r.dataDir}</span><span className="sub"> {fmtBytes(r.dbBytes)} database, {r.backups} daily {r.backups === 1 ? 'copy' : 'copies'}</span></dd>
            <dt>Public URL</dt><dd>{r.publicUrl ? <span className="mono">{r.publicUrl}</span> : <span className="sub">not set (CM_PUBLIC_URL)</span>}</dd>
            <dt>Polling</dt><dd>every {r.pollIntervalSec} s<span className="sub"> · {r.tz}</span></dd>
          </dl>
        </>}
      </>}
    </div></div>
  );
}

/* ---------- backup and restore ---------- */

async function waitForServer(): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 1500));
    if (await healthOk()) return true;
  }
  return false;
}

export function BackupCard() {
  const q = useQuery({ queryKey: ['db-backups'], queryFn: () => api<BackupList>('/api/backups'), staleTime: 60_000 });
  const toast = useToast(); const confirm = useConfirm();
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const restore = async (f: File) => {
    setErr('');
    const ok = await confirm({
      title: 'Restore database', danger: true, ok: 'Restore and restart',
      body: <>Replace <b>everything</b> (hosts, incidents, history, settings) with the contents of <b>{f.name}</b> ({fmtBytes(f.size)})? The app restarts for a few seconds. A safety copy of the current database is saved first. The backup must come from an installation that uses the same encryption key.</>,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await apiUpload<OkResult>('/api/restore', f, 'application/octet-stream');
      toast('Backup accepted. Restarting...');
      if (await waitForServer()) window.location.reload();
      else setErr('The app did not come back within a minute. If it runs outside Docker, start it again by hand.');
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); if (file.current) file.current.value = ''; }
  };

  return (
    <div className="card"><div className="card-h"><h2>Backup and restore</h2></div><div className="card-b">
      <div className="sub" style={{ marginBottom: 10 }}>One SQLite file holds hosts, incidents, history and settings. Secrets inside stay encrypted, so a backup is only useful together with <span className="mono">secrets/encryption_key</span>. Keep both safe.</div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <a className="btn primary" href="/api/backup" download><Icon n="down" s={14} />Download backup</a>
        <input ref={file} type="file" accept=".sqlite,.db,application/vnd.sqlite3,application/octet-stream" hidden aria-label="Backup file" onChange={e => { const f = e.target.files?.[0]; if (f) void restore(f); }} />
        <button className="btn" disabled={busy} onClick={() => file.current?.click()}><Icon n="up" s={14} />{busy ? 'Restoring...' : 'Restore from file'}</button>
      </div>
      {err && <div className="err" style={{ marginTop: 10 }}>{err}</div>}
      <div className="sub" style={{ marginTop: 14 }}>Automatic daily copies are kept on the server in the data folder under <span className="mono">backups/</span> (last {q.data?.keep ?? 7} days).</div>
      {!!q.data?.files.length && <table style={{ marginTop: 8 }}><tbody>{q.data.files.map(b => (
        <tr key={b.name}><td className="mono">{b.name}</td><td className="muted">{fmtBytes(b.size)}</td><td className="muted">{ago(b.mtime)}</td>
          <td style={{ textAlign: 'right' }}><a className="btn sm" href={`/api/backups/${encodeURIComponent(b.name)}`} download><Icon n="down" s={13} />Download</a></td></tr>))}</tbody></table>}
    </div></div>
  );
}

/* ---------- api tokens ---------- */
export function ApiTokensCard() {
  const q = useQuery({ queryKey: ['tokens'], queryFn: () => api<ApiTokenItem[]>('/api/tokens'), staleTime: 60_000 });
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();

  const [createOpen, setCreateOpen] = useState(false);
  const [createdToken, setCreatedToken] = useState<string | null>(null);

  // Form state
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'read' | 'write'>('read');
  const [expiresInDays, setExpiresInDays] = useState<string>('90');
  const [err, setErr] = useState('');

  const createMut = useMutation({
    mutationFn: () => api<TokenCreated>('/api/tokens', {
      method: 'POST',
      body: {
        name: name.trim(),
        scope,
        expiresInDays: expiresInDays === 'never' ? null : Number(expiresInDays),
      },
    }),
    onSuccess: data => {
      qc.invalidateQueries({ queryKey: ['tokens'] });
      setCreatedToken(data.token);
      setName('');
      setScope('read');
      setExpiresInDays('90');
      setErr('');
    },
    onError: (e: Error) => setErr(e.message),
  });

  const revokeMut = useMutation({
    mutationFn: (id: string) => api(`/api/tokens/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['tokens'] });
      toast('Token revoked');
    },
    onError: (e: Error) => toast(e.message),
  });

  const onRevoke = async (t: ApiTokenItem) => {
    const ok = await confirm({
      title: 'Revoke token',
      danger: true,
      ok: 'Revoke',
      body: <>Revoke API token <b>{t.name}</b>? Scripts or services using this token will stop working immediately. This cannot be undone.</>,
    });
    if (ok) revokeMut.mutate(t.id);
  };

  const tokens = q.data ?? [];
  const host = typeof window !== 'undefined' ? window.location.hostname : '<HOST>';
  const port = typeof window !== 'undefined' && window.location.port ? `:${window.location.port}` : '';

  return (
    <div className="card">
      <div className="card-h">
        <h2>API tokens</h2>
        <div className="spacer" />
        <button className="btn primary" onClick={() => { setCreatedToken(null); setErr(''); setCreateOpen(true); }}>
          <Icon n="plus" s={14} />Create token
        </button>
      </div>
      <div className="card-b">
        <div className="sub" style={{ marginBottom: 10 }}>
          Bearer tokens authenticate automation, CI/CD, and scripts without a browser session. Plain tokens are shown only once upon creation.
        </div>

        {q.isLoading ? <span className="muted">Loading tokens...</span> : tokens.length === 0 ? (
          <div className="empty">No API tokens configured.</div>
        ) : (
          <div className="tbl-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Scope</th>
                  <th>Prefix</th>
                  <th>Created</th>
                  <th>Last used</th>
                  <th>Expires</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {tokens.map(t => {
                  const isDim = t.status === 'revoked' || t.status === 'expired';
                  return (
                    <tr key={t.id} style={isDim ? { opacity: 0.55 } : undefined}>
                      <td><b>{t.name}</b></td>
                      <td>
                        <span className={`badge ${t.scope === 'write' ? 'amber' : 'blue'}`}>
                          {t.scope}
                        </span>
                      </td>
                      <td><span className="mono">{t.prefix}</span></td>
                      <td className="muted">{ago(t.createdAt)}</td>
                      <td className="muted">{t.lastUsedAt ? ago(t.lastUsedAt) : 'never'}</td>
                      <td className="muted">{t.expiresAt ? new Date(t.expiresAt).toLocaleDateString() : 'never'}</td>
                      <td>
                        <span className={`badge ${t.status === 'active' ? 'green' : t.status === 'revoked' ? 'red' : 'gray'}`}>
                          {t.status}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {t.status === 'active' && (
                          <button className="btn sm danger" disabled={revokeMut.isPending} onClick={() => onRevoke(t)}>
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {createOpen && (
        <Modal
          title={createdToken ? 'Token created' : 'Create API token'}
          onClose={() => { setCreateOpen(false); setCreatedToken(null); }}
          footer={
            createdToken ? (
              <button className="btn primary" onClick={() => { setCreateOpen(false); setCreatedToken(null); }}>
                Done
              </button>
            ) : (
              <>
                <button className="btn" onClick={() => setCreateOpen(false)}>Cancel</button>
                <button className="btn primary" disabled={createMut.isPending || !name.trim()} onClick={() => createMut.mutate()}>
                  {createMut.isPending ? 'Creating...' : 'Create'}
                </button>
              </>
            )
          }
        >
          {createdToken ? (
            <div>
              <div className="notice" style={{ marginBottom: 12 }}>
                <b>This is the only time the token is shown.</b> Copy and store it securely.
              </div>
              <div className="field" style={{ marginBottom: 12 }}>
                <div className="row" style={{ gap: 8 }}>
                  <input className="input mono" readOnly aria-label="Created API token" value={createdToken} style={{ flexGrow: 1 }} />
                  <button className="btn" onClick={() => { void copyText(createdToken).then(ok => toast(ok ? 'Token copied to clipboard' : 'Copy failed, select the token manually')); }}>
                    <Icon n="copy" s={14} />Copy
                  </button>
                </div>
              </div>
              <div className="sub" style={{ marginBottom: 6 }}>Ready-to-paste example:</div>
              <pre className="mono" aria-label="Example curl command using the token" style={{ padding: 10, background: 'var(--sunken)', borderRadius: 4, overflowX: 'auto', fontSize: '0.85rem' }}>
                {`curl -H "Authorization: Bearer ${createdToken}" http://${host}${port}/api/state`}
              </pre>
            </div>
          ) : (
            <div>
              {err && <div className="err" style={{ marginBottom: 10 }}>{err}</div>}
              <div className="field" style={{ marginBottom: 12 }}>
                <label className="sub" htmlFor="token-name" style={{ display: 'block', marginBottom: 4 }}>Token name</label>
                <input
                  id="token-name"
                  className="input"
                  style={{ width: '100%' }}
                  placeholder="e.g. gitea-ci, backup-script"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  autoFocus
                />
              </div>
              <div className="field" style={{ marginBottom: 12 }}>
                <label className="sub" htmlFor="token-scope" style={{ display: 'block', marginBottom: 4 }}>Scope</label>
                <select id="token-scope" className="input" style={{ width: '100%' }} value={scope} onChange={e => setScope(e.target.value as 'read' | 'write')}>
                  <option value="read">read (GET and HEAD requests only)</option>
                  <option value="write">write (create/restart/update containers and stacks; excludes session-only endpoints)</option>
                </select>
              </div>
              <div className="field">
                <label className="sub" htmlFor="token-expires" style={{ display: 'block', marginBottom: 4 }}>Expiration</label>
                <select id="token-expires" className="input" style={{ width: '100%' }} value={expiresInDays} onChange={e => setExpiresInDays(e.target.value)}>
                  <option value="30">30 days</option>
                  <option value="90">90 days (default)</option>
                  <option value="365">365 days</option>
                  <option value="never">Never expire</option>
                </select>
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

/* ---------- admin password ---------- */
export function PasswordCard() {
  const q = useSettings(); const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [err, setErr] = useState('');

  const save = useMutation({
    mutationFn: () => api<PasswordChangeResult>('/api/auth/password', {
      method: 'POST',
      body: { current, next },
    }),
    onSuccess: r => {
      setCurrent(''); setNext(''); setRepeat(''); setErr('');
      void qc.invalidateQueries({ queryKey: ['settings'] });
      toast(r.revoked ? `Password changed. ${r.revoked} other session${r.revoked === 1 ? '' : 's'} signed out.` : 'Password changed.');
    },
    onError: (e: Error) => setErr(e.message),
  });

  const signOut = useMutation({
    mutationFn: () => api<SessionsResult>('/api/auth/sessions', { method: 'DELETE' }),
    onSuccess: r => toast(r.revoked ? `Signed out ${r.revoked} other session${r.revoked === 1 ? '' : 's'}` : 'No other sessions were open'),
    onError: (e: Error) => toast(e.message),
  });

  const submit = () => {
    setErr('');
    if (!current) return setErr('Enter the current password.');
    if (!next) return setErr('Enter a new password.');
    if (next !== repeat) return setErr('The new passwords do not match.');
    save.mutate();
  };

  const src = q.data?.password;
  const onSignOut = async () => {
    const ok = await confirm({
      title: 'Sign out other sessions', danger: true, ok: 'Sign out',
      body: <>Every browser and device except this one has to log in again. Use it after changing the password on a shared machine, or if a device was lost.</>,
    });
    if (ok) signOut.mutate();
  };

  return (
    <div className="card"><div className="card-h"><h2>Password</h2><div className="spacer" />
      {src && (src.source === 'settings' ? <span className="badge green">changed {ago(src.changedAt)}</span> : <span className="badge gray">generated at first start</span>)}
    </div><div className="card-b">
      <div className="field"><label htmlFor="pw-current">Current password</label>
        <input id="pw-current" className="input" type="password" autoComplete="current-password" value={current} onChange={e => setCurrent(e.target.value)} /></div>
      <div className="field"><label htmlFor="pw-next">New password</label>
        <input id="pw-next" className="input" type="password" autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} />
        <span className="sub">At least 12 characters. Changing it signs out every other browser.</span></div>
      <div className="field"><label htmlFor="pw-repeat">Confirm new password</label>
        <input id="pw-repeat" className="input" type="password" autoComplete="new-password" value={repeat} onChange={e => setRepeat(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') submit(); }} /></div>
      {err && <div className="err" style={{ marginBottom: 10 }}>{err}</div>}
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <button className="btn primary" disabled={save.isPending} onClick={submit}>{save.isPending ? 'Updating...' : 'Update password'}</button>
        <button className="btn" disabled={signOut.isPending} onClick={() => void onSignOut()}>Sign out other sessions</button>
      </div>
      {src?.source === 'generated' && <div className="sub" style={{ marginTop: 10 }}>This password came from <span className="mono">secrets/admin_password</span> when the app first started. Set one here and the file is only used as a bootstrap for a fresh database.</div>}
    </div></div>
  );
}
