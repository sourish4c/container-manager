import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { Icon, Modal, useToast } from './ui';
import type { CatalogKind, CatalogMount, CatalogTemplate, CatalogVariable, ComposeFetch } from './types';

const ICONS = ['box', 'grid', 'store', 'activity', 'database', 'home', 'play', 'gear', 'cli', 'lan', 'file', 'server', 'layers', 'shield'];
const RESTARTS = ['unless-stopped', 'always', 'on-failure', 'no'];
const VAR_TYPES = ['text', 'port', 'path', 'password'] as const;

const SAMPLE = `services:
  app:
    image: nginx:alpine
    restart: unless-stopped
    ports:
      - "\${PORT}:80"
`;

const normalizeVars = (list: CatalogVariable[]): CatalogVariable[] => list.map(v => ({
  key: v.key, label: v.label || v.key, type: v.type,
  default: v.type === 'password' ? '' : (v.default ?? ''),
  required: !!v.required, generate: v.type === 'password' && !!v.generate, help: v.help ?? '',
}));

const toMountText = (mounts: CatalogMount[]): string =>
  mounts.map(m => `${m.host}:${m.container}${m.ro ? ':ro' : ''}`).join('\n');

function parseMounts(text: string): CatalogMount[] {
  const out: CatalogMount[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(':');
    if (parts.length < 2) continue;
    const ro = parts[parts.length - 1] === 'ro';
    const host = parts.slice(0, -1).join(':').trim();
    const container = ro ? parts[parts.length - 2]?.trim() : parts.slice(1).join(':').trim();
    if (host && container) out.push({ host, container, ...(ro ? { ro: true } : {}) });
  }
  return out;
}

function parseArgs(text: string): { args: Record<string, string>; bad: string | null } {
  const args: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) return { args, bad: line };
    args[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return { args, bad: null };
}

/**
 * Rows the author has not touched follow the recipe; rows they edited keep their values so a later edit
 * of the compose text does not overwrite a label, default or help text they typed.
 */
function mergeExtracted(prev: CatalogVariable[], suggested: CatalogVariable[], edited: Set<string>): CatalogVariable[] {
  const byKey = new Map(prev.map(v => [v.key, v]));
  return suggested.map(s => {
    const cur = byKey.get(s.key);
    if (!cur || !edited.has(s.key)) return s;
    return { ...cur, label: cur.label || s.label, default: cur.type === 'password' ? '' : cur.default };
  });
}

/**
 * Add app: creates a catalog template from a recipe, or edits / duplicates one that already exists.
 * Nothing is deployed here: saving writes the recipe to the catalog, and Install uses it later.
 */
export function TemplateDialog({ initial, duplicate, categories, onClose, onSaved }: {
  initial: CatalogTemplate | null;
  duplicate?: boolean;
  categories: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const editingId = initial && !duplicate ? initial.id : '';
  const [kind, setKind] = useState<CatalogKind>(initial?.kind ?? 'stack');
  const [name, setName] = useState(initial ? (duplicate ? `${initial.name} copy` : initial.name) : '');
  const [id, setId] = useState(editingId);
  const [category, setCategory] = useState(initial?.category ?? '');
  const [icon, setIcon] = useState(initial?.icon ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [home, setHome] = useState(initial?.home ?? '');
  const [notes, setNotes] = useState(initial?.notes ?? '');

  const [compose, setCompose] = useState(initial?.compose ?? (initial ? '' : SAMPLE));
  const [env, setEnv] = useState(initial?.env ?? '');

  const [image, setImage] = useState(initial?.kind === 'container' ? (initial.image ?? '') : '');
  const [ports, setPorts] = useState(initial?.ports ?? '');
  const [mounts, setMounts] = useState(toMountText(initial?.mounts ?? []));
  const [restart, setRestart] = useState(initial?.restart ?? 'unless-stopped');

  const [repo, setRepo] = useState(initial?.repo ?? '');
  const [ref, setRef] = useState(initial?.ref ?? 'main');
  const [subdir, setSubdir] = useState(initial?.subdir ?? '');
  const [dockerfile, setDockerfile] = useState(initial?.dockerfile ?? 'Dockerfile');
  const [buildArgs, setBuildArgs] = useState(() => Object.entries(initial?.buildArgs ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'));

  const [variables, setVariables] = useState<CatalogVariable[]>(() => normalizeVars(initial?.variables ?? []));
  const edited = useRef<Set<string>>(new Set(initial?.variables?.map(v => v.key) ?? []));
  const [busy, setBusy] = useState<'fetch' | 'save' | null>(null);
  const [url, setUrl] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const mountList = useMemo(() => parseMounts(mounts), [mounts]);
  const recipe = useMemo(() => ({
    kind,
    compose: kind === 'stack' ? compose : '',
    env,
    ports: kind === 'stack' ? '' : ports,
    image: kind === 'container' ? image : '',
    mounts: kind === 'stack' ? [] : mountList,
  }), [kind, compose, env, ports, image, mountList]);

  // Live suggestions from the server: ${VAR} in the compose file (or ports/mounts) plus the .env keys.
  useEffect(() => {
    let dead = false;
    const timer = setTimeout(() => {
      api<{ variables: CatalogVariable[] }>('/api/catalog/extract', { method: 'POST', body: recipe })
        .then(r => { if (!dead) setVariables(prev => mergeExtracted(prev, r.variables, edited.current)); })
        .catch(() => undefined);
    }, 450);
    return () => { dead = true; clearTimeout(timer); };
  }, [recipe]);

  const patchVar = (key: string, patch: Partial<CatalogVariable>) => { edited.current.add(key); setVariables(vs => vs.map(v => {
    if (v.key !== key) return v;
    const next = { ...v, ...patch };
    if (next.type === 'password') {
      next.default = '';
      if (!next.required && !next.generate) next.required = true;
      next.generate = !!next.generate;
    } else {
      next.generate = false;
    }
    return next;
  })); };

  const readFile = (f: File | undefined) => {
    if (!f) return;
    if (f.size > 256 * 1024) { toast('File is larger than 256 KB'); return; }
    f.text().then(t => { setCompose(t); toast(`Loaded ${f.name}`); }).catch(() => toast('Could not read that file'));
  };

  const fetchUrl = async () => {
    if (!url.trim()) { toast('Paste a URL first'); return; }
    setBusy('fetch');
    try {
      const r = await api<ComposeFetch>('/api/compose/fetch', { method: 'POST', body: { url } });
      setCompose(r.text);
      toast(`Loaded ${r.resolvedUrl.replace(/^https?:\/\//, '')}`);
    } catch (e) { toast((e as Error).message); } finally { setBusy(null); }
  };

  const makePortVar = () => {
    const m = /^(\d+):(.+)$/.exec(ports.trim());
    if (!m) return;
    setPorts(`${'${PORT}'}:${m[2]}`);
    toast('The host port is now ${PORT}. Set its default in the variables below.');
  };

  const canSave = name.trim().length > 0 && description.trim().length > 0
    && (kind === 'stack' ? compose.trim().length > 0 : kind === 'container' ? image.trim().length > 0 : repo.trim().length > 0);

  const save = async () => {
    const { args, bad } = parseArgs(buildArgs);
    if (bad) { toast(`Build argument "${bad}" must look like KEY=VALUE`); return; }
    setBusy('save');
    try {
      const payload: Record<string, unknown> = {
        ...(editingId ? { id: editingId } : {}),
        name: name.trim(), kind, category: category.trim() || 'Other', icon: icon || undefined,
        description: description.trim(), home: home.trim() || undefined, notes: notes.trim() || undefined,
        variables: variables.map(v => ({ ...v, default: v.type === 'password' ? '' : v.default })),
      };
      if (kind === 'stack') {
        payload.compose = compose;
        if (env.trim()) payload.env = env;
      } else {
        if (kind === 'container') payload.image = image.trim();
        if (ports.trim()) payload.ports = ports.trim();
        if (env.trim()) payload.env = env;
        if (mountList.length) payload.mounts = mountList;
        payload.restart = restart;
        if (kind === 'build') {
          payload.repo = repo.trim();
          payload.ref = ref.trim() || 'main';
          if (subdir.trim()) payload.subdir = subdir.trim();
          payload.dockerfile = dockerfile.trim() || 'Dockerfile';
          if (Object.keys(args).length) payload.buildArgs = args;
        }
      }
      if (editingId) await api(`/api/catalog/templates/${encodeURIComponent(editingId)}`, { method: 'PUT', body: payload });
      else await api('/api/catalog/templates', { method: 'POST', body: payload });
      toast(editingId ? `Template "${name.trim()}" updated` : `Template "${name.trim()}" added to the catalog`);
      onSaved();
      onClose();
    } catch (e) { toast((e as Error).message); setBusy(null); }
  };

  const idHint = editingId ? `Template id: ${editingId}` : 'The id is made from the name (lowercase letters, digits and dashes).';

  return (
    <Modal
      wide
      title={editingId ? `Edit ${initial?.name ?? 'template'}` : 'Add app to catalog'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!canSave || !!busy} onClick={() => void save()}>{busy === 'save' ? 'Saving...' : editingId ? 'Save changes' : 'Save to catalog'}</button>
        </>
      }
    >
      <div className="sub" style={{ marginBottom: 10 }}>Saves a recipe to the catalog only; nothing is deployed and no host is touched. <strong>Duplicate</strong> a built-in card and edit it here if you only need small changes.</div>

      <div className="chips" role="tablist" aria-label="Recipe kind" style={{ marginBottom: 12 }}>
        {(['stack', 'container', 'build'] as const).map(k => (
          <button key={k} role="tab" aria-selected={kind === k} className={`chip ${kind === k ? 'on' : ''}`} onClick={() => setKind(k)}>
            {k === 'stack' ? 'Compose stack' : k === 'container' ? 'Single container' : 'Dockerfile build'}
          </button>
        ))}
      </div>

      {kind === 'stack' && (
        <>
          <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
            <button className="btn sm" onClick={() => fileRef.current?.click()}><Icon n="up" s={13} />Upload file</button>
            <input ref={fileRef} type="file" accept=".yml,.yaml" style={{ display: 'none' }} onChange={e => { readFile(e.target.files?.[0]); e.target.value = ''; }} />
            <input className="input mono" style={{ flex: '1 1 240px', minWidth: 180 }} placeholder="https://github.com/owner/repo/blob/main/docker-compose.yml" aria-label="Compose file URL" value={url} onChange={e => setUrl(e.target.value)} />
            <button className="btn sm" disabled={busy === 'fetch'} onClick={() => void fetchUrl()}>{busy === 'fetch' ? 'Loading...' : <><Icon n="down" s={13} />Load from URL</>}</button>
          </div>
          <div className="field">
            <label htmlFor="tpl-compose">docker-compose.yml</label>
            <textarea id="tpl-compose" className="editor" spellCheck={false} value={compose} onChange={e => setCompose(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="tpl-env">.env file <span className="faint">(optional; its keys become variables)</span></label>
            <textarea id="tpl-env" className="editor" style={{ minHeight: 92 }} spellCheck={false} placeholder="PORT=8088&#10;TZ=UTC" value={env} onChange={e => setEnv(e.target.value)} />
          </div>
        </>
      )}

      {kind !== 'stack' && (
        <>
          {kind === 'build' && (
            <>
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <div className="field" style={{ flex: '2 1 280px' }}>
                  <label htmlFor="tpl-repo">Repository</label>
                  <input id="tpl-repo" className="input mono" placeholder="https://github.com/owner/repo" value={repo} onChange={e => setRepo(e.target.value)} spellCheck={false} />
                </div>
                <div className="field" style={{ flex: '1 1 120px' }}>
                  <label htmlFor="tpl-ref">Branch or tag</label>
                  <input id="tpl-ref" className="input mono" value={ref} onChange={e => setRef(e.target.value)} spellCheck={false} />
                </div>
              </div>
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <div className="field" style={{ flex: '1 1 160px' }}>
                  <label htmlFor="tpl-subdir">Subfolder <span className="faint">(optional)</span></label>
                  <input id="tpl-subdir" className="input mono" value={subdir} onChange={e => setSubdir(e.target.value)} spellCheck={false} />
                </div>
                <div className="field" style={{ flex: '1 1 160px' }}>
                  <label htmlFor="tpl-dockerfile">Dockerfile</label>
                  <input id="tpl-dockerfile" className="input mono" value={dockerfile} onChange={e => setDockerfile(e.target.value)} spellCheck={false} />
                </div>
              </div>
              <div className="field">
                <label htmlFor="tpl-args">Build arguments <span className="faint">(KEY=VALUE per line, optional)</span></label>
                <textarea id="tpl-args" className="editor" style={{ minHeight: 70 }} spellCheck={false} placeholder="NODE_ENV=production" value={buildArgs} onChange={e => setBuildArgs(e.target.value)} />
              </div>
            </>
          )}
          {kind === 'container' && (
            <div className="field">
              <label htmlFor="tpl-image">Image</label>
              <input id="tpl-image" className="input mono" placeholder="nginx:alpine" value={image} onChange={e => setImage(e.target.value)} spellCheck={false} />
            </div>
          )}
          <div className="field">
            <label htmlFor="tpl-ports">Published ports <span className="faint">(host:container per line)</span></label>
            <textarea id="tpl-ports" className="editor" style={{ minHeight: 62 }} spellCheck={false} placeholder="8080:80" value={ports} onChange={e => setPorts(e.target.value)} />
            {!/\$\{PORT\}/.test(ports) && /^\d+:.+$/m.test(ports) && (
              <div className="row" style={{ marginTop: 4 }}><button className="btn sm" onClick={makePortVar}>Ask for the port when installing</button><span className="sub">Turns the host port into a PORT variable.</span></div>
            )}
          </div>
          <div className="field">
            <label htmlFor="tpl-mounts">Mounts <span className="faint">(host:container[:ro] per line, optional)</span></label>
            <textarea id="tpl-mounts" className="editor" style={{ minHeight: 62 }} spellCheck={false} placeholder="./data:/data" value={mounts} onChange={e => setMounts(e.target.value)} />
          </div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <div className="field" style={{ flex: '1 1 160px' }}>
              <label htmlFor="tpl-restart">Restart policy</label>
              <select id="tpl-restart" className="input" value={restart} onChange={e => setRestart(e.target.value)}>{RESTARTS.map(r => <option key={r} value={r}>{r}</option>)}</select>
            </div>
            <div className="field" style={{ flex: '2 1 240px' }}>
              <label htmlFor="tpl-env-c">Environment <span className="faint">(KEY=VALUE per line, optional)</span></label>
              <textarea id="tpl-env-c" className="editor" style={{ minHeight: 62 }} spellCheck={false} value={env} onChange={e => setEnv(e.target.value)} />
            </div>
          </div>
        </>
      )}

      <div className="sec-head" style={{ marginTop: 6 }}><h2>Details</h2></div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <div className="field" style={{ flex: '2 1 240px' }}>
          <label htmlFor="tpl-name">Display name</label>
          <input id="tpl-name" className="input" placeholder="My media app" value={name} onChange={e => setName(e.target.value)} />
        </div>
        <div className="field" style={{ flex: '1 1 160px' }}>
          <label htmlFor="tpl-cat">Category</label>
          <input id="tpl-cat" className="input" list="tpl-cats" placeholder="Tools" value={category} onChange={e => setCategory(e.target.value)} />
          <datalist id="tpl-cats">{categories.map(c => <option key={c} value={c} />)}</datalist>
        </div>
      </div>
      <div className="field">
        <label htmlFor="tpl-desc">Description <span className="faint">(one line, shown on the card)</span></label>
        <input id="tpl-desc" className="input" maxLength={300} value={description} onChange={e => setDescription(e.target.value)} />
      </div>
      <div className="field">
        <label>Icon</label>
        <div className="cat-icon-pick" role="group" aria-label="Card icon">
          {ICONS.map(n => (
            <button key={n} type="button" className={`cat-ic ${icon === n ? 'on' : ''}`} aria-label={`Icon ${n}`} aria-pressed={icon === n} title={n} onClick={() => setIcon(icon === n ? '' : n)}><Icon n={n} s={16} /></button>
          ))}
        </div>
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <div className="field" style={{ flex: '1 1 240px' }}>
          <label htmlFor="tpl-home">Project page <span className="faint">(optional)</span></label>
          <input id="tpl-home" className="input mono" placeholder="https://example.com" value={home} onChange={e => setHome(e.target.value)} spellCheck={false} />
        </div>
      </div>
      <div className="field">
        <label htmlFor="tpl-notes">Notes for whoever installs it <span className="faint">(optional)</span></label>
        <input id="tpl-notes" className="input" maxLength={600} value={notes} onChange={e => setNotes(e.target.value)} />
      </div>
      <div className="sub" style={{ marginTop: -6, marginBottom: 10 }}>{idHint}</div>

      <div className="sec-head" style={{ marginTop: 6, flexWrap: 'wrap' }}>
        <h2>Variables</h2>
        <p>Detected from {'${VAR}'} in the recipe and from the .env keys; edit them as you like.</p>
      </div>
      {variables.length === 0 && <div className="sub" style={{ marginBottom: 10 }}>No variable is referenced yet. Use <span className="mono">{'${NAME}'}</span> in the recipe, or add a key to the .env text, and it appears here.</div>}
      {variables.map(v => (
        <div key={v.key} className="cat-var cat-var-edit">
          <div className="cat-var-label"><span className="mono">{v.key}</span>{v.type === 'password' && <span className="sub">no default is stored: generated or asked at install</span>}</div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <input className="input" style={{ flex: '1 1 150px' }} aria-label={`Label for ${v.key}`} placeholder="Label" value={v.label} onChange={e => patchVar(v.key, { label: e.target.value })} />
            <select className="input" style={{ width: 105, flex: 'none' }} aria-label={`Type for ${v.key}`} value={v.type} onChange={e => patchVar(v.key, { type: e.target.value as CatalogVariable['type'] })}>
              {VAR_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
            <input className={`input ${v.type === 'password' ? 'mono' : ''}`} style={{ flex: '1 1 140px' }} aria-label={`Default for ${v.key}`} placeholder={v.type === 'password' ? 'set at install' : 'default (optional)'} disabled={v.type === 'password'} value={v.type === 'password' ? '' : v.default} onChange={e => patchVar(v.key, { default: e.target.value })} />
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 14 }}>
            <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={v.required} onChange={e => patchVar(v.key, { required: e.target.checked })} /><span className="sub">Required</span></label>
            {v.type === 'password' && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={v.generate} onChange={e => patchVar(v.key, { generate: e.target.checked, required: e.target.checked ? v.required : true })} /><span className="sub">Generate a random value</span></label>}
            <input className="input" style={{ flex: '1 1 180px' }} aria-label={`Help for ${v.key}`} placeholder="Help text (optional)" value={v.help} onChange={e => patchVar(v.key, { help: e.target.value })} />
          </div>
        </div>
      ))}
    </Modal>
  );
}
