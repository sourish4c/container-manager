import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useAppState } from './hooks';
import { showJob } from './update-progress';
import { copyText, Icon, Modal, useToast } from './ui';
import type { ComposeFetch, StackPorts, StackValidate } from './types';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

const SAMPLE = `services:
  app:
    image: nginx:alpine
    restart: unless-stopped
    ports:
      - "8088:80"
    environment:
      TZ: \${TZ:-UTC}
    volumes:
      - ./data:/data
`;

/** "New stack" on the Stacks page: write a compose file, check its ports, create it as a job. */
export function NewStackButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn primary" onClick={() => setOpen(true)}><Icon n="plus" s={14} />New stack</button>
      {open && <NewStackModal onClose={() => setOpen(false)} />}
    </>
  );
}

function NewStackModal({ onClose }: { onClose: () => void }) {
  const st = useAppState();
  const toast = useToast();
  const hosts = (st.data?.hosts ?? []).filter(h => h.orchestrator === 'docker');
  const [hostId, setHostId] = useState(hosts[0]?.id ?? '');
  const [name, setName] = useState('');
  const [compose, setCompose] = useState(SAMPLE);
  const [env, setEnv] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<'fetch' | 'validate' | 'create' | null>(null);
  const [checked, setChecked] = useState<{ ok: boolean; output: string } | null>(null);
  const [ports, setPorts] = useState<StackPorts | null>(null);
  const [yamlError, setYamlError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const hostName = hosts.find(h => h.id === hostId)?.name ?? 'the host';
  const selfName = (st.data?.stacks ?? []).some(s => s.hostId === hostId && s.self && s.name === name) || (st.data?.containers ?? []).some(c => c.hostId === hostId && c.self && c.name === name);

  // Cheap check while typing: YAML only, no SSH, so the dialog can call it on every pause.
  useEffect(() => {
    if (!hostId) return;
    let dead = false;
    const t = setTimeout(() => {
      api<StackPorts>(`/api/hosts/${encodeURIComponent(hostId)}/stacks/ports`, { method: 'POST', body: { compose } })
        .then(r => { if (!dead) { setPorts(r); setYamlError(r.error); } })
        .catch(e => { if (!dead) { setPorts(null); setYamlError((e as Error).message); } });
    }, 400);
    return () => { dead = true; clearTimeout(t); };
  }, [hostId, compose]);

  const readFile = (f: File | undefined) => {
    if (!f) return;
    if (f.size > 256 * 1024) { toast('File is larger than 256 KB'); return; }
    f.text().then(t => { setCompose(t); setChecked(null); toast(`Loaded ${f.name}`); }).catch(() => toast('Could not read that file'));
  };

  const fetchUrl = async () => {
    if (!url.trim()) { toast('Paste a URL first'); return; }
    setBusy('fetch');
    try {
      const r = await api<ComposeFetch>('/api/compose/fetch', { method: 'POST', body: { url } });
      setCompose(r.text);
      setChecked(null);
      toast(`Loaded ${r.resolvedUrl.replace(/^https?:\/\//, '')}`);
    } catch (e) { toast((e as Error).message); } finally { setBusy(null); }
  };

  const validate = async () => {
    setBusy('validate');
    try {
      const r = await api<StackValidate>(`/api/hosts/${encodeURIComponent(hostId)}/stacks/validate`, { method: 'POST', body: { name, compose, env } });
      setChecked({ ok: r.ok, output: r.output });
      setPorts({ ports: r.ports, freePorts: r.freePorts, error: null });
    } catch (e) { toast((e as Error).message); } finally { setBusy(null); }
  };

  const create = async () => {
    setBusy('create');
    try {
      const r = await api<{ jobId: string }>(`/api/hosts/${encodeURIComponent(hostId)}/stacks`, { method: 'POST', body: { name, compose, env } });
      showJob(r.jobId);
      onClose();
    } catch (e) { toast((e as Error).message); setBusy(null); }
  };

  const copyPort = (port: number) => {
    void copyText(String(port)).then(ok => toast(ok ? `Port ${port} copied` : `Copy failed, port is ${port}`));
  };

  const nextFreeFor = (p: StackPorts['ports'][number]) => {
    const taken = new Set((ports?.ports ?? []).flatMap(x => [x.port, x.endPort]));
    return (ports?.freePorts ?? []).find(f => !taken.has(f));
  };

  /** Replaces the published port digits with a free one; everything else in the file is left as it is. */
  const useFree = (p: StackPorts['ports'][number]) => {
    const next = nextFreeFor(p);
    if (!next) { toast('No free port is suggested; check the Ports page'); return; }
    setCompose(c => c.slice(0, p.start) + String(next) + c.slice(p.end));
    toast(`Port ${p.port} replaced with ${next}`);
  };

  const nameOk = NAME_RE.test(name) && !selfName;
  const conflicts = (ports?.ports ?? []).filter(p => p.status !== 'free');

  return (
    <Modal
      medium
      title="New compose stack"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={!!busy || !nameOk} onClick={() => void validate()}>{busy === 'validate' ? 'Validating…' : 'Validate'}</button>
          <button className="btn primary" disabled={!!busy || !nameOk} onClick={() => void create()}>{busy === 'create' ? 'Starting…' : 'Create and start'}</button>
        </>
      }
    >
      <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div className="field" style={{ flex: '1 1 180px', marginBottom: 8 }}>
          <label htmlFor="ns-host">Host</label>
          <select id="ns-host" className="input" value={hostId} onChange={e => setHostId(e.target.value)}>
            {hosts.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
          </select>
        </div>
        <div className="field" style={{ flex: '1 1 160px', marginBottom: 8 }}>
          <label htmlFor="ns-name">Stack name</label>
          <input id="ns-name" className="input" placeholder="media" value={name} onChange={e => setName(e.target.value)} aria-invalid={!!name && !nameOk} />
        </div>
        <div className="field" style={{ flex: '1.4 1 220px', marginBottom: 8 }}>
          <label htmlFor="ns-dir">Directory on the host</label>
          <input id="ns-dir" className="input mono" value={`~/container-manager-stacks/${name || '<name>'}`} readOnly />
        </div>
      </div>
      {name && selfName && <div className="sub" role="alert" style={{ marginTop: -4, marginBottom: 8, color: 'var(--red)' }}>That name belongs to this Container Manager instance; choose another stack name.</div>}
      {name && !nameOk && !selfName && <div className="sub" style={{ marginTop: -4, marginBottom: 8 }}>Lowercase letters, digits, dashes and underscores, up to 63 characters.</div>}

      <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
        <button className="btn sm" onClick={() => fileRef.current?.click()}><Icon n="up" s={13} />Upload file</button>
        <input ref={fileRef} type="file" accept=".yml,.yaml" style={{ display: 'none' }} onChange={e => { readFile(e.target.files?.[0]); e.target.value = ''; }} />
        <input className="input mono" style={{ flex: '1 1 260px', minWidth: 200 }} placeholder="https://github.com/owner/repo/blob/main/docker-compose.yml" aria-label="Compose file URL" value={url} onChange={e => setUrl(e.target.value)} />
        <button className="btn sm" disabled={busy === 'fetch'} onClick={() => void fetchUrl()}>{busy === 'fetch' ? 'Loading…' : <><Icon n="down" s={13} />Load from URL</>}</button>
      </div>

      <div className="field">
        <label htmlFor="ns-compose">docker-compose.yml</label>
        <textarea id="ns-compose" className="editor" spellCheck={false} value={compose} onChange={e => { setCompose(e.target.value); setChecked(null); }} />
      </div>
      <div className="field">
        <label htmlFor="ns-env">.env file <span className="faint">(optional, written next to the compose file)</span></label>
        <textarea id="ns-env" className="editor" style={{ minHeight: 92 }} spellCheck={false} placeholder="TZ=Asia/Kolkata" value={env} onChange={e => setEnv(e.target.value)} />
      </div>

      <div className="field" style={{ marginBottom: 6 }}>
        <label>Ports</label>
        {yamlError ? <div className="sub" style={{ color: 'var(--red)' }}>{yamlError}</div> : (
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {(ports?.ports ?? []).length === 0 && <span className="sub">No published ports in this file yet.</span>}
            {(ports?.ports ?? []).map(p => (
              <span key={`${p.start}-${p.port}`} className="row" style={{ gap: 6 }}>
                <span
                  className={`badge ${p.status === 'free' ? 'green' : p.status === 'latent' ? 'amber' : 'red'}`}
                  title={p.status === 'conflict' ? `${p.heldBy} is running with this port` : p.status === 'latent' ? `${p.heldBy} is stopped but configured for this port` : 'Nothing on this host uses it'}
                >
                  {p.port}{p.endPort !== p.port ? `-${p.endPort}` : ''}{p.proto === 'tcp' ? '' : `/${p.proto}`} {p.status === 'free' ? 'free' : p.status === 'latent' ? `reserved by ${p.heldBy}` : `in use by ${p.heldBy}`}
                </span>
                {p.status !== 'free' && p.replaceable && <button className="btn sm" onClick={() => useFree(p)}>Use {nextFreeFor(p) ?? 'a free port'}</button>}
              </span>
            ))}
            <span className="spacer" />
            <span className="sub">Free on {hostName}:</span>
            {(ports?.freePorts ?? []).map(f => (
              <button key={f} type="button" className="chip" onClick={() => copyPort(f)} title={`Copy ${f}`}>{f}</button>
            ))}
          </div>
        )}
        <div className="sub" style={{ marginTop: 6 }}>Checked against every container on the host, running or stopped. A conflict is a warning, not a block: Docker decides when the stack starts.</div>
      </div>

      {checked && (checked.ok
        ? <div className="steps"><div className="step ok"><span className="d"><Icon n="check" s={14} /></span>Compose file is valid <span className="sub">(docker compose config -q)</span></div>
            {conflicts.length === 0 && <div className="step ok"><span className="d"><Icon n="check" s={14} /></span>No port conflicts on {hostName}</div>}</div>
        : <div className="notice" style={{ background: 'var(--red-soft)', color: 'var(--red)', whiteSpace: 'pre-wrap' }}>{checked.output || 'docker compose config failed'}</div>)}
    </Modal>
  );
}
