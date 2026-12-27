import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from './api';
import { TemplateDialog } from './catalog-template-ui';
import { useAppState } from './hooks';
import { showJob } from './update-progress';
import { copyText, ErrorNotice, Icon, Modal, useConfirm, useToast } from './ui';
import type { CatalogList, CatalogPreview, CatalogTemplate, CatalogVariable, StackPorts } from './types';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A random value for a `generate` variable, from the browser's crypto source. */
function genSecret(len = 24): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += SECRET_ALPHABET[b % SECRET_ALPHABET.length];
  return out;
}

const kindLabel = (t: CatalogTemplate): string =>
  t.kind === 'stack' ? `${t.services ?? 1} service${(t.services ?? 1) === 1 ? '' : 's'}` : t.kind === 'container' ? (t.image ?? 'container') : (t.repo ?? 'build from source');

/** The app catalog page: curated stacks, single containers and Dockerfile builds, installed as normal stacks. */
export function CatalogPage() {
  const q = useQuery({ queryKey: ['catalog'], queryFn: () => api<CatalogList>('/api/catalog'), staleTime: 300000 });
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [sp, setSp] = useSearchParams();
  const text = sp.get('q') ?? '';
  const cat = sp.get('cat') ?? 'all';
  const removedView = sp.get('removed') === '1';
  const patchParams = (changes: Record<string, string | undefined>) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(changes)) { if (v) n.set(k, v); else n.delete(k); }
    setSp(n, { replace: true });
  };
  const setText = (value: string) => patchParams({ q: value });
  const [installing, setInstalling] = useState<CatalogTemplate | null>(null);
  const [form, setForm] = useState<{ detail: CatalogTemplate | null; duplicate: boolean } | null>(null);
  const list = q.data?.templates ?? [];
  const hidden = q.data?.hidden ?? [];
  const removedMode = removedView && hidden.length > 0;
  const source = removedMode ? hidden : list;
  const cats = [...new Set(list.map(t => t.category))].sort();
  const needle = text.trim().toLowerCase();
  const shown = source.filter(t => (cat === 'all' || t.category === cat)
    && (!needle || [t.name, t.description, t.category, t.image ?? '', t.repo ?? ''].join(' ').toLowerCase().includes(needle)));
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['catalog'] }); };

  const openDetail = async (t: CatalogTemplate, duplicate: boolean) => {
    try {
      const detail = await api<CatalogTemplate>(`/api/catalog/${encodeURIComponent(t.id)}`);
      setForm({ detail, duplicate });
    } catch (e) { toast((e as Error).message); }
  };

  const remove = async (t: CatalogTemplate) => {
    const builtin = t.builtin !== false;
    const ok = await confirm({
      title: builtin ? `Remove "${t.name}" from the catalog?` : `Delete template "${t.name}"?`,
      body: builtin
        ? 'This built-in template is hidden from the catalog; it can be brought back from the Removed chip at any time. Stacks already installed from it are not touched.'
        : 'The recipe is removed from the catalog. Stacks already installed from it are not touched.',
      ok: builtin ? 'Remove' : 'Delete', danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/catalog/templates/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
      toast(builtin ? `Template "${t.name}" removed` : `Template "${t.name}" deleted`);
      refresh();
    } catch (e) { toast((e as Error).message); }
  };

  const restore = async (t: CatalogTemplate) => {
    try {
      await api(`/api/catalog/templates/${encodeURIComponent(t.id)}/restore`, { method: 'POST' });
      toast(`Template "${t.name}" restored`);
      refresh();
    } catch (e) { toast((e as Error).message); }
  };

  return (
    <>
      <div className="page-head">
        <div><h1>Catalog</h1><p>Curated stacks, containers and Dockerfile builds, plus recipes you add yourself. Everything installs as a normal stack you can edit afterwards.</p></div>
        <div className="spacer" />
        <span className="badge plain">{list.length} templates{hidden.length > 0 ? ` · ${hidden.length} removed` : ''}</span>
        <button className="btn primary" onClick={() => setForm({ detail: null, duplicate: false })}><Icon n="plus" s={14} />Add app</button>
      </div>
      <div className="cat-toolbar">
        <input className="input" style={{ maxWidth: 280 }} placeholder="Search templates" aria-label="Search templates" value={text} onChange={e => setText(e.target.value)} />
        <div className="chips">
          <button className={`chip ${!removedMode && cat === 'all' ? 'on' : ''}`} onClick={() => patchParams({ cat: '', removed: '' })}>All</button>
          {cats.map(c => <button key={c} className={`chip ${!removedMode && cat === c ? 'on' : ''}`} onClick={() => patchParams({ cat: c, removed: '' })}>{c}</button>)}
          {hidden.length > 0 && <button className={`chip ${removedMode ? 'on' : ''}`} onClick={() => patchParams({ removed: removedMode ? '' : '1' })}>Removed ({hidden.length})</button>}
        </div>
      </div>
      {q.isLoading && <div className="loading">Loading the catalog...</div>}
      {q.isError && <ErrorNotice message={(q.error as Error | null)?.message} onRetry={() => void q.refetch()} />}
      {!q.isLoading && !q.isError && shown.length > 0 && (
        <div className="cat-grid">
          {shown.map(t => removedMode
            ? <CatalogCard key={t.id} t={t} removed onInstall={() => undefined} onDuplicate={() => undefined} onRestore={() => void restore(t)} />
            : (
              <CatalogCard key={t.id} t={t} onInstall={() => setInstalling(t)}
                onDuplicate={() => void openDetail(t, true)}
                onEdit={t.builtin === false ? () => void openDetail(t, false) : undefined}
                onDelete={() => void remove(t)}
              />
            ))}
        </div>
      )}
      {!q.isLoading && !q.isError && !shown.length && <div className="card"><div className="empty">{removedMode ? 'No removed template matches this search.' : 'No template matches this search.'}</div></div>}
      {installing && <InstallDialog t={installing} onClose={() => setInstalling(null)} />}
      {form && (
        <TemplateDialog
          key={form.detail ? `${form.detail.id}-${form.duplicate ? 'copy' : 'edit'}` : 'new'}
          initial={form.detail} duplicate={form.duplicate} categories={cats}
          onClose={() => setForm(null)} onSaved={refresh}
        />
      )}
    </>
  );
}

function CatalogCard({ t, onInstall, onDuplicate, onEdit, onDelete, removed, onRestore }: {
  t: CatalogTemplate; onInstall: () => void; onDuplicate: () => void; onEdit?: () => void; onDelete?: () => void;
  removed?: boolean; onRestore?: () => void;
}) {
  const severe = t.findings.filter(f => f.severe);
  const custom = t.builtin === false;
  return (
    <article className="card cat-card">
      <div className="cat-top">
        <span className="cat-icon"><Icon n={t.icon ?? 'box'} s={18} /></span>
        <div className="cat-title">
          <h3>{t.name}</h3>
          <div className="sub mono cat-sub">{kindLabel(t)}</div>
        </div>
        <div className="spacer" />
        {t.home && <a className="cat-link" href={t.home} target="_blank" rel="noreferrer" aria-label={`Open the ${t.name} project page`} title="Project page"><Icon n="external" s={13} /></a>}
      </div>
      <p className="cat-desc">{t.description}</p>
      <div className="cat-meta">
        <span className="tag">{t.category}</span>
        {custom && <span className="badge blue">custom</span>}
        {removed && <span className="badge amber">removed</span>}
        {severe.length > 0 && <span className="badge amber" title={severe.map(f => f.label).join(', ')}>needs confirm</span>}
        {t.kind === 'build' && <span className="badge plain">build on host</span>}
        <div className="spacer" />
        {removed
          ? <button className="btn sm primary" onClick={onRestore}><Icon n="restart" s={12} />Restore</button>
          : (
            <>
              <button className="btn sm icon" onClick={onDuplicate} aria-label={`Duplicate ${t.name} to my catalog`} title="Duplicate to my catalog"><Icon n="copy" s={13} /></button>
              {onEdit && <button className="btn sm icon" onClick={onEdit} aria-label={`Edit template ${t.name}`} title="Edit template"><Icon n="edit" s={13} /></button>}
              {onDelete && <button className="btn sm icon" onClick={onDelete} aria-label={custom ? `Delete template ${t.name}` : `Remove template ${t.name} from the catalog`} title={custom ? 'Delete template' : 'Remove from the catalog'}><Icon n="trash" s={13} /></button>}
              <button className="btn sm primary" onClick={onInstall}><Icon n="plus" s={12} />Install</button>
            </>
          )}
      </div>
    </article>
  );
}

function InstallDialog({ t, onClose }: { t: CatalogTemplate; onClose: () => void }) {
  const st = useAppState();
  const toast = useToast();
  const hosts = (st.data?.hosts ?? []).filter(h => h.orchestrator === 'docker' && h.connType !== 'kubeconfig');
  const [hostId, setHostId] = useState(hosts[0]?.id ?? '');
  const [name, setName] = useState(t.id);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(t.variables.map(v => [v.key, v.generate ? genSecret() : v.default])));
  const [reveal, setReveal] = useState<Record<string, boolean>>({});
  const [acceptRisky, setAcceptRisky] = useState(false);
  const [preview, setPreview] = useState<CatalogPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [ports, setPorts] = useState<StackPorts | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let dead = false;
    const timer = setTimeout(() => {
      api<CatalogPreview>('/api/catalog/preview', { method: 'POST', body: { templateId: t.id, name, values } })
        .then(r => {
          if (dead) return;
          setPreview(r); setPreviewError(null);
          if (!hostId) return;
          return api<StackPorts>(`/api/hosts/${encodeURIComponent(hostId)}/stacks/ports`, { method: 'POST', body: { compose: r.compose } })
            .then(p => { if (!dead) setPorts(p); })
            .catch(() => { if (!dead) setPorts(null); });
        })
        .catch((e: Error) => { if (!dead) { setPreview(null); setPreviewError(e.message); setPorts(null); } });
    }, 350);
    return () => { dead = true; clearTimeout(timer); };
  }, [t.id, name, values, hostId]);

  const conflicts = (ports?.ports ?? []).filter(p => p.status !== 'free');
  const portVars = t.variables.filter(v => v.type === 'port');
  const free = ports?.freePorts ?? [];
  const conflictOf = (v: CatalogVariable) => conflicts.find(c => Number(values[v.key]) === c.port || Number(values[v.key]) === c.endPort);
  const used = new Set(Object.values(values));
  const useFree = (v: CatalogVariable) => {
    const next = free.find(f => !used.has(String(f)));
    if (!next) { toast('No free port is suggested; check the Ports page'); return; }
    setValues({ ...values, [v.key]: String(next) });
    toast(`${v.label} set to ${next}`);
  };
  const severe = preview?.findings.filter(f => f.severe) ?? [];
  const set = (key: string, value: string) => setValues({ ...values, [key]: value });
  const selfName = (st.data?.stacks ?? []).some(s => s.hostId === hostId && s.self && s.name === name) || (st.data?.containers ?? []).some(c => c.hostId === hostId && c.self && c.name === name);
  const nameOk = NAME_RE.test(name) && !selfName;

  const install = async () => {
    if (!hostId) { toast('Add a Docker host first'); return; }
    setBusy(true);
    try {
      const r = await api<{ jobId: string }>(`/api/hosts/${encodeURIComponent(hostId)}/catalog/install`, { method: 'POST', body: { templateId: t.id, name, values, acceptRisky } });
      showJob(r.jobId);
      onClose();
    } catch (e) { toast((e as Error).message); setBusy(false); }
  };

  return (
    <Modal
      wide
      title={`Install ${t.name}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!hostId || !nameOk || !!previewError || busy || (severe.length > 0 && !acceptRisky)} onClick={() => void install()}>{busy ? 'Starting...' : 'Install as job'}</button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="cat-host">Host</label>
        {hosts.length
          ? <select id="cat-host" className="input" value={hostId} onChange={e => setHostId(e.target.value)}>{hosts.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}</select>
          : <div className="banner">No Docker host is known yet. Add one from the Hosts page first.</div>}
      </div>
      <div className="field">
        <label htmlFor="cat-name">Stack name</label>
        <input id="cat-name" className="input mono" value={name} onChange={e => setName(e.target.value)} spellCheck={false} />
        <span className="sub">{nameOk ? `Creates ${name}/docker-compose.yml in the SSH user's home, exactly like New stack.` : selfName ? 'That name belongs to this Container Manager instance; choose another name.' : 'Lowercase letters, digits, dashes or underscores, starting with a letter or digit.'}</span>
      </div>

      {t.variables.length > 0 && (
        <div className="field" style={{ marginBottom: 0 }}>
          <label>Variables</label>
          <span className="sub" style={{ marginBottom: 6 }}>Saved in the stack's .env file on the host. Passwords are not written to the job log or the audit trail.</span>
          {t.variables.map(v => (
            <div key={v.key} className="cat-var">
              <div className="cat-var-label"><label htmlFor={`cat-${v.key}`}>{v.label}</label><span className="faint mono">{v.key}{v.required ? ' *' : ''}</span></div>
              <div className="row">
                <input
                  id={`cat-${v.key}`}
                  className={`input ${v.type === 'port' ? 'num' : ''} ${v.type === 'password' ? 'mono' : ''}`}
                  type={v.type === 'password' && !reveal[v.key] ? 'password' : 'text'}
                  inputMode={v.type === 'port' ? 'numeric' : undefined}
                  autoComplete="off" spellCheck={false}
                  value={values[v.key] ?? ''} onChange={e => set(v.key, e.target.value)}
                />
                {v.type === 'password' && <button className="btn sm" onClick={() => setReveal({ ...reveal, [v.key]: !reveal[v.key] })}>{reveal[v.key] ? 'Hide' : 'Show'}</button>}
                {v.generate && <button className="btn sm" onClick={() => set(v.key, genSecret())}><Icon n="restart" s={12} />New</button>}
              </div>
              {v.help && <span className="sub">{v.help}</span>}
            </div>
          ))}
        </div>
      )}

      {conflicts.length > 0 && (
        <div className="banner" role="status">
          <div><strong>{conflicts.length === 1 ? 'A published port is taken on this host' : 'Published ports are taken on this host'}:</strong> {conflicts.map(c => `${c.port}${c.endPort !== c.port ? `-${c.endPort}` : ''}/${c.proto}${c.heldBy ? ` (${c.heldBy})` : ''}`).join(', ')}.</div>
          <div className="row" style={{ marginTop: 6, flexWrap: 'wrap' }}>
            {portVars.filter(v => conflictOf(v)).map(v => (
              <button key={v.key} className="btn sm" onClick={() => useFree(v)}>Use a free port for {v.key}</button>
            ))}
            <span className="sub">{free.length ? `Free: ${free.slice(0, 8).join(', ')}` : 'No free ports suggested.'}</span>
          </div>
        </div>
      )}

      {severe.length > 0 && (
        <div className="banner" role="alert">
          <div><strong>This template needs {[...new Set(severe.map(f => f.label))].join(', ')}.</strong></div>
          <div className="sub" style={{ marginTop: 4 }}>{severe.map(f => f.detail).join('. ')}.</div>
          <label className="row" style={{ marginTop: 8 }}>
            <input type="checkbox" checked={acceptRisky} onChange={e => setAcceptRisky(e.target.checked)} />
            <span>I understand what this grants and want to install it.</span>
          </label>
        </div>
      )}

      {previewError && <div className="err" role="alert">{previewError}</div>}

      {preview && (
        <div className="cat-preview-box">
          {preview.recipe && (
            <div className="field">
              <div className="row"><label>Build recipe</label><div className="spacer" /><button className="btn sm" onClick={() => { void copyText(preview.recipe!).then(ok => toast(ok ? 'Recipe copied' : 'Copy failed, select the recipe manually')); }}><Icon n="copy" s={12} />Copy</button></div>
              <pre className="cat-pre mono">{preview.recipe}</pre>
            </div>
          )}
          <div className="field">
            <div className="row"><label>{preview.kind === 'build' ? 'Compose file of the container it starts' : 'Compose file'}</label><div className="spacer" /><button className="btn sm" onClick={() => { void copyText(preview.compose).then(ok => toast(ok ? 'Compose file copied' : 'Copy failed, select the compose file manually')); }}><Icon n="copy" s={12} />Copy</button></div>
            <pre className="cat-pre mono">{preview.compose}</pre>
          </div>
          {preview.env && (
            <details className="cat-env">
              <summary>.env file ({preview.env.split('\n').filter(Boolean).length} entries)</summary>
              <pre className="cat-pre mono">{preview.env}</pre>
            </details>
          )}
          {preview.notes && <p className="sub" style={{ marginBottom: 0 }}>{preview.notes}</p>}
        </div>
      )}
    </Modal>
  );
}
