import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useAppState } from './hooks';
import { showJob } from './update-progress';
import { copyText, Icon, Modal, useToast } from './ui';
import type { BuildCheck, ContainerCheckWithFolders } from './types';

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const TAG_RE = /^[^\s]+$/;

interface MountRow { host: string; container: string; ro: boolean }
const toText = (mounts: MountRow[]) => mounts.filter(m => m.host.trim() && m.container.trim())
  .map(m => `${m.host.trim()}:${m.container.trim()}${m.ro ? ':ro' : ''}`).join('\n');

const emptyMounts = (): MountRow[] => [{ host: '', container: '/data', ro: false }];

/** "New container" on the Containers page: from an image, or built from a Dockerfile. */
export function NewContainerButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn primary" onClick={() => setOpen(true)}><Icon n="plus" s={14} />New container</button>
      {open && <NewContainerModal onClose={() => setOpen(false)} />}
    </>
  );
}

function NewContainerModal({ onClose }: { onClose: () => void }) {
  const st = useAppState();
  const toast = useToast();
  const hosts = (st.data?.hosts ?? []).filter(h => h.orchestrator === 'docker');
  const [mode, setMode] = useState<'image' | 'build'>('image');
  const [hostId, setHostId] = useState(hosts[0]?.id ?? '');
  const [busy, setBusy] = useState<'check' | 'go' | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Fields shared by both tabs: the container that gets created.
  const [name, setName] = useState('');
  const [ports, setPorts] = useState('8088:80');
  const [env, setEnv] = useState('TZ=UTC');
  const [restart, setRestart] = useState('unless-stopped');
  const [network, setNetwork] = useState('');
  const [command, setCommand] = useState('');
  const [createDirs, setCreateDirs] = useState(true);
  const [mounts, setMounts] = useState<MountRow[]>(emptyMounts);

  // "From an image" only.
  const [image, setImage] = useState('nginx:alpine');
  const [pull, setPull] = useState<'missing' | 'always' | 'never'>('missing');
  const [check, setCheck] = useState<ContainerCheckWithFolders | null>(null);
  const [checked, setChecked] = useState(false);

  // "From a Dockerfile" only.
  const [tag, setTag] = useState('app:local');
  const [dir, setDir] = useState('');
  const [source, setSource] = useState<'git' | 'folder'>('git');
  const [url, setUrl] = useState('');
  const [ref, setRef] = useState('main');
  const [subdir, setSubdir] = useState('');
  const [gitPull, setGitPull] = useState(false);
  const [dockerfileMode, setDockerfileMode] = useState<'inside' | 'paste'>('inside');
  const [dockerfile, setDockerfile] = useState('');
  const [buildArgs, setBuildArgs] = useState('');
  const [runAfter, setRunAfter] = useState(true);
  const [buildCheck, setBuildCheck] = useState<BuildCheck | null>(null);

  const hostName = hosts.find(h => h.id === hostId)?.name ?? 'the host';
  const mountText = toText(mounts);
  const nameOk = NAME_RE.test(name);

  // Any change to the checked fields invalidates the previous Check result.
  useEffect(() => {
    setChecked(false);
    setCheck(prev => (prev ? { ...prev, imagePresent: null, folders: [] } : prev));
  }, [name, image, ports, mountText]);

  // Ports and name are checked while typing (no SSH); the rest on Check.
  useEffect(() => {
    if (mode !== 'image' || !hostId || !name) return;
    let dead = false;
    const t = setTimeout(() => {
      api<ContainerCheckWithFolders>(`/api/hosts/${encodeURIComponent(hostId)}/containers/check`, { method: 'POST', body: { name, image, ports } })
        .then(r => { if (!dead) setCheck(prev => ({ ...r, imagePresent: checked ? prev?.imagePresent ?? null : null, folders: checked ? (prev?.folders ?? []) : [] })); })
        .catch(() => undefined);
    }, 500);
    return () => { dead = true; clearTimeout(t); };
  }, [mode, hostId, name, image, ports, checked]);

  const runCheck = async () => {
    setBusy('check');
    try {
      if (mode === 'image') {
        const r = await api<ContainerCheckWithFolders>(`/api/hosts/${encodeURIComponent(hostId)}/containers/check`, {
          method: 'POST', body: { name, image, ports, mounts: mountText, inspectImage: true },
        });
        setCheck(r);
        setChecked(true);
      } else {
        const r = await api<BuildCheck>(`/api/hosts/${encodeURIComponent(hostId)}/images/check`, {
          method: 'POST',
          body: { build: { tag, dir, source, url, ref, subdir, pull: gitPull, dockerfileMode, dockerfile, buildArgs }, run: { mounts: mountText } },
        });
        setBuildCheck(r);
      }
    } catch (e) { toast((e as Error).message); } finally { setBusy(null); }
  };

  const create = async () => {
    setBusy('go');
    try {
      const r = await api<{ jobId: string }>(`/api/hosts/${encodeURIComponent(hostId)}/containers`, {
        method: 'POST',
        body: { name, image, ports, env, mounts: mountText, restart, network, command, pull, createDirs },
      });
      showJob(r.jobId);
      onClose();
    } catch (e) { toast((e as Error).message); setBusy(null); }
  };

  const buildAndRun = async () => {
    setBusy('go');
    try {
      const r = await api<{ jobId: string }>(`/api/hosts/${encodeURIComponent(hostId)}/images`, {
        method: 'POST',
        body: {
          build: { tag, dir, source, url, ref, subdir, pull: gitPull, dockerfileMode, dockerfile, buildArgs },
          run: runAfter ? { name, ports, env, mounts: mountText, restart, network, command, createDirs } : undefined,
        },
      });
      showJob(r.jobId);
      onClose();
    } catch (e) { toast((e as Error).message); setBusy(null); }
  };

  const copyPort = (port: number) => {
    void copyText(String(port)).then(ok => toast(ok ? `Port ${port} copied` : `Copy failed, port is ${port}`));
  };

  const replacePort = (from: number) => {
    const taken = new Set((check?.ports ?? []).flatMap(p => [p.port, p.endPort]));
    const next = (check?.freePorts ?? []).find(f => !taken.has(f));
    if (!next) { toast('No free port is suggested'); return; }
    setPorts(t => t.split(/\r?\n/).map(line => line.startsWith(`${from}:`) ? `${next}:${line.split(':')[1]}` : line).join('\n'));
    toast(`Port ${from} replaced with ${next}`);
  };

  const runPreviewText = () => {
    const envKeys = env.split(/\r?\n/).map(l => l.split('=')[0]?.trim()).filter(Boolean);
    return [
      'docker run -d', `--name ${name || 'app'}`,
      ...ports.split(/\r?\n/).filter(Boolean).map(p => `-p ${p.trim()}`),
      `--restart ${restart}`,
      network === 'host' ? '--network host' : network ? `--network ${network}` : '',
      ...mounts.filter(m => m.host && m.container).map(m => `-v ${m.host}:${m.container}${m.ro ? ':ro' : ''}`),
      ...envKeys.map(k => `-e ${k}=***`),
      mode === 'image' && pull === 'always' ? '--pull always' : '',
      command.trim(), mode === 'image' ? image.trim() : tag.trim(),
    ].filter(Boolean).join(' ');
  };

  const buildPreviewText = () => {
    const args = buildArgs.split(/\r?\n/).map(l => l.split('=')[0]?.trim()).filter(Boolean).map(k => `--build-arg ${k}=***`);
    const ctx = `${dir.replace(/\/+$/, '')}${subdir.trim() ? `/${subdir.trim().replace(/^\/+|\/+$/g, '')}` : ''}` || '<build directory>';
    return [
      source === 'git' && !buildCheck?.isRepo ? `git clone --depth 1${ref ? ` --branch ${ref}` : ''} ${url || '<repository>'} ${dir || '<directory>'}` : '',
      source === 'git' && gitPull && buildCheck?.isRepo ? `git -C ${dir} pull --ff-only` : '',
      'docker build', `-t ${tag || '<tag>'}`, ...args,
      dockerfileMode === 'paste' ? `-f ${dir}/Dockerfile.container-manager` : '', ctx,
    ].filter(Boolean).join(' ');
  };

  const conflicts = (check?.ports ?? []).filter(p => p.status !== 'free');
  const unwritable = (list: { path: string; writable: boolean }[] | undefined) => (list ?? []).filter(f => !f.writable);

  const uploadDockerfile = () => fileRef.current?.click();
  const readFile = (f: File | undefined) => {
    if (!f) return;
    if (f.size > 64 * 1024) { toast('Dockerfile is larger than 64 KB'); return; }
    f.text().then(t => { setDockerfile(t); setDockerfileMode('paste'); toast(`Loaded ${f.name}`); }).catch(() => toast('Could not read that file'));
  };

  return (
    <Modal
      medium
      title="New container"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={!!busy} onClick={() => void runCheck()}>
            {busy === 'check' ? 'Checking…' : 'Check'}
          </button>
          {mode === 'image'
            ? <button className="btn primary" disabled={!!busy || !nameOk || !!check?.nameTaken} onClick={() => void create()}>{busy === 'go' ? 'Starting…' : 'Create and start'}</button>
            : <button className="btn primary" disabled={!!busy || !TAG_RE.test(tag) || !dir.startsWith('/') || (runAfter && !nameOk)} onClick={() => void buildAndRun()}>{busy === 'go' ? 'Building…' : runAfter ? 'Build and run' : 'Build'}</button>}
        </>
      }
    >
      <div className="tabs" role="tablist" aria-label="Container source" style={{ marginBottom: 12 }}>
        <button type="button" role="tab" aria-selected={mode === 'image'} className={`tab ${mode === 'image' ? 'active' : ''}`} onClick={() => setMode('image')}>From an image</button>
        <button type="button" role="tab" aria-selected={mode === 'build'} className={`tab ${mode === 'build' ? 'active' : ''}`} onClick={() => setMode('build')}>From a Dockerfile</button>
      </div>

      <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div className="field" style={{ flex: '1 1 160px' }}>
          <label htmlFor="nc-host">Host</label>
          <select id="nc-host" className="input" value={hostId} onChange={e => setHostId(e.target.value)}>
            {hosts.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
          </select>
        </div>
        {mode === 'image' ? (
          <div className="field" style={{ flex: '1.4 1 220px' }}>
            <label htmlFor="nc-image">Image</label>
            <input id="nc-image" className="input mono" value={image} onChange={e => setImage(e.target.value)} />
          </div>
        ) : (
          <>
            <div className="field" style={{ flex: '1 1 170px' }}>
              <label htmlFor="nc-tag">Image tag</label>
              <input id="nc-tag" className="input mono" value={tag} onChange={e => setTag(e.target.value)} />
            </div>
            <div className="field" style={{ flex: '1.4 1 240px' }}>
              <label htmlFor="nc-dir">Build directory on the host</label>
              <input id="nc-dir" className="input mono" placeholder="/srv/builds/app" value={dir} onChange={e => setDir(e.target.value)} />
            </div>
          </>
        )}
        <div className="field" style={{ flex: '1 1 180px' }}>
          <label htmlFor="nc-name">Container name</label>
          <input id="nc-name" className="input" placeholder="media-app" value={name} onChange={e => setName(e.target.value)} aria-invalid={!!name && !nameOk} />
        </div>
      </div>
      {name && !nameOk && <div className="sub" style={{ marginTop: -4, marginBottom: 8 }}>Letters, digits, dots, dashes or underscores, up to 63 characters.</div>}

      {mode === 'build' && (
        <>
          <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div className="field" style={{ flex: '1.2 1 200px' }}>
              <label htmlFor="nc-src">Application code comes from</label>
              <select id="nc-src" className="input" value={source} onChange={e => setSource(e.target.value as 'git' | 'folder')}>
                <option value="git">Git repository (cloned into the build directory)</option>
                <option value="folder">Existing folder on the host</option>
              </select>
            </div>
            {source === 'git' ? (
              <>
                <div className="field" style={{ flex: '2 1 200px' }}>
                  <label htmlFor="nc-url">Repository URL</label>
                  <input id="nc-url" className="input mono" placeholder="https://github.com/owner/repo.git" value={url} onChange={e => setUrl(e.target.value)} />
                </div>
                <div className="field" style={{ flex: '0 1 115px' }}>
                  <label htmlFor="nc-ref">Branch/tag</label>
                  <input id="nc-ref" className="input mono" value={ref} onChange={e => setRef(e.target.value)} />
                </div>
                <div className="field" style={{ flex: '0 1 130px' }}>
                  <label htmlFor="nc-sub">Subfolder</label>
                  <input id="nc-sub" className="input mono" placeholder="optional" value={subdir} onChange={e => setSubdir(e.target.value)} />
                </div>
              </>
            ) : (
              <div className="field" style={{ flex: '3 1 300px' }}>
                <label>&nbsp;</label>
                <div className="sub" style={{ paddingTop: 8 }}>The build directory above must already contain the code and, unless you paste one, a <span className="mono">Dockerfile</span>.</div>
              </div>
            )}
          </div>
          {source === 'git' && (
            <label className="row" style={{ gap: 8, fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
              <input type="checkbox" checked={gitPull} onChange={e => setGitPull(e.target.checked)} />If the directory already contains a checkout, pull the latest commit instead of cloning
            </label>
          )}
          <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div className="field" style={{ flex: '1.4 1 240px' }}>
              <label htmlFor="nc-dfmode">Dockerfile</label>
              <select id="nc-dfmode" className="input" value={dockerfileMode} onChange={e => setDockerfileMode(e.target.value as 'inside' | 'paste')}>
                <option value="inside">Use the Dockerfile in the folder</option>
                <option value="paste">Paste or upload one (written next to the code)</option>
              </select>
            </div>
            <div className="field" style={{ flex: '1 1 180px' }}>
              <label htmlFor="nc-bargs">Build args <span className="faint">(KEY=VALUE per line)</span></label>
              <input id="nc-bargs" className="input mono" placeholder="TZ=Asia/Kolkata" value={buildArgs} onChange={e => setBuildArgs(e.target.value)} />
            </div>
          </div>
          {dockerfileMode === 'paste' && (
            <div className="field">
              <div className="row" style={{ gap: 8, marginBottom: 6 }}>
                <button className="btn sm" onClick={uploadDockerfile}><Icon n="up" s={13} />Upload Dockerfile</button>
                <input ref={fileRef} type="file" accept="Dockerfile,*.dockerfile,text/plain" style={{ display: 'none' }} onChange={e => { readFile(e.target.files?.[0]); e.target.value = ''; }} />
                <span className="sub">Saved as <span className="mono">Dockerfile.container-manager</span>, so the repository's own file is untouched.</span>
              </div>
              <textarea className="editor" style={{ minHeight: 140 }} spellCheck={false} aria-label="Dockerfile" value={dockerfile} onChange={e => setDockerfile(e.target.value)} placeholder={'FROM alpine:3.20\nRUN apk add --no-cache curl'} />
            </div>
          )}
        </>
      )}

      <div className="field">
        <label htmlFor="nc-ports">Ports <span className="faint">(host:container per line)</span></label>
        <textarea id="nc-ports" className="editor" style={{ minHeight: 62 }} spellCheck={false} value={ports} onChange={e => setPorts(e.target.value)} />
      </div>
      <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div className="field" style={{ flex: '1 1 140px' }}>
          <label htmlFor="nc-restart">Restart policy</label>
          <select id="nc-restart" className="input" value={restart} onChange={e => setRestart(e.target.value)}>
            {['unless-stopped', 'always', 'on-failure', 'no'].map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </div>
        {mode === 'image' && (
          <div className="field" style={{ flex: '1 1 140px' }}>
            <label htmlFor="nc-pull">Image pull</label>
            <select id="nc-pull" className="input" value={pull} onChange={e => setPull(e.target.value as typeof pull)}>
              <option value="missing">Only if missing</option>
              <option value="always">Always pull</option>
              <option value="never">Never</option>
            </select>
          </div>
        )}
        <div className="field" style={{ flex: '1.4 1 180px' }}>
          <label htmlFor="nc-net">Network <span className="faint">(optional)</span></label>
          <input id="nc-net" className="input mono" placeholder="existing name or host" value={network} onChange={e => setNetwork(e.target.value)} />
        </div>
      </div>

      <div className="field" style={{ marginBottom: 8 }}>
        <label>Host folders (mounts) <span className="faint">- data, config, logs</span></label>
        {mounts.map((m, i) => (
          <div key={i} className="row" style={{ gap: 8, marginBottom: 8 }}>
            <input className="input mono" style={{ flex: '1.4' }} placeholder="/srv/containers/app" aria-label={`Host folder ${i + 1}`} value={m.host}
              onChange={e => setMounts(ms => ms.map((x, j) => j === i ? { ...x, host: e.target.value } : x))} />
            <span className="faint">:</span>
            <input className="input mono" style={{ flex: '1' }} placeholder="/data" aria-label={`Container path ${i + 1}`} value={m.container}
              onChange={e => setMounts(ms => ms.map((x, j) => j === i ? { ...x, container: e.target.value } : x))} />
            <label className="row" style={{ gap: 6, fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={m.ro} onChange={e => setMounts(ms => ms.map((x, j) => j === i ? { ...x, ro: e.target.checked } : x))} />ro
            </label>
            <button type="button" className="btn sm icon" aria-label={`Remove mount ${i + 1}`} onClick={() => setMounts(ms => ms.length > 1 ? ms.filter((_, j) => j !== i) : ms)}><Icon n="x" s={12} /></button>
          </div>
        ))}
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn sm" onClick={() => setMounts(ms => [...ms, { host: '', container: '/config', ro: false }])}><Icon n="plus" s={12} />Add mount</button>
          <label className="row" style={{ gap: 8, fontSize: 12, color: 'var(--muted)' }}>
            <input type="checkbox" checked={createDirs} onChange={e => setCreateDirs(e.target.checked)} />Create the host folders if they do not exist (mode 700)
          </label>
        </div>
      </div>

      <div className="field">
        <label htmlFor="nc-env">Environment <span className="faint">(KEY=VALUE per line; values are masked in the job log)</span></label>
        <textarea id="nc-env" className="editor" style={{ minHeight: 62 }} spellCheck={false} value={env} onChange={e => setEnv(e.target.value)} />
      </div>

      <div className="field">
        <label htmlFor="nc-cmd">Command <span className="faint">(optional, overrides the image command)</span></label>
        <input id="nc-cmd" className="input mono" value={command} onChange={e => setCommand(e.target.value)} />
      </div>

      {mode === 'image' && (
        <div className="field" style={{ marginBottom: 6 }}>
          <label>Ports</label>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {(check?.ports ?? []).length === 0 && <span className="sub">Add a port mapping above to see its state.</span>}
            {(check?.ports ?? []).map(p => (
              <span key={p.port} className="row" style={{ gap: 6 }}>
                <span className={`badge ${p.status === 'free' ? 'green' : p.status === 'latent' ? 'amber' : 'red'}`}
                  title={p.status === 'conflict' ? `${p.heldBy} is running with this port` : p.status === 'latent' ? `${p.heldBy} is stopped but configured for this port` : 'Nothing on this host uses it'}>
                  {p.port} {p.status === 'free' ? 'free' : p.status === 'latent' ? `reserved by ${p.heldBy}` : `in use by ${p.heldBy}`}
                </span>
                {p.status !== 'free' && <button className="btn sm" onClick={() => replacePort(p.port)}>Use {(check?.freePorts ?? []).find(f => !(check?.ports ?? []).some(x => x.port === f)) ?? 'free'}</button>}
              </span>
            ))}
            <span className="spacer" />
            <span className="sub">Free on {hostName}:</span>
            {(check?.freePorts ?? []).map(f => <button key={f} type="button" className="chip" onClick={() => copyPort(f)} title={`Copy ${f}`}>{f}</button>)}
          </div>
        </div>
      )}

      <div className="field">
        <label>Command preview <span className="faint">(values masked)</span></label>
        <pre className="log mono" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{mode === 'image' ? runPreviewText() : buildPreviewText()}</pre>
      </div>

      {mode === 'build' && (
        <label className="row" style={{ gap: 8, fontSize: 13 }}>
          <input type="checkbox" checked={runAfter} onChange={e => setRunAfter(e.target.checked)} />Run the new image when the build finishes (with the fields above)
        </label>
      )}

      {mode === 'image' && check && (check.nameTaken
        ? <div className="notice" style={{ background: 'var(--red-soft)', color: 'var(--red)' }}>A container named <b>{name}</b> already exists on {hostName}.</div>
        : checked && (
          <div className="steps">
            <div className="step ok"><span className="d"><Icon n="check" s={14} /></span>Name <b>{name}</b> is free on {hostName}</div>
            <div className={`step ${check.imagePresent ? 'ok' : ''}`}><span className="d">{check.imagePresent ? <Icon n="check" s={14} /> : <span className="faint">&bull;</span>}</span>
              {check.imagePresent === null ? 'Image lookup not run yet' : check.imagePresent ? 'Image is already on the host' : 'Image is not on the host: it will be pulled before starting'}
            </div>
            {conflicts.length === 0 && <div className="step ok"><span className="d"><Icon n="check" s={14} /></span>No port conflicts</div>}
            {unwritable(check.folders).map(f => (
              <div key={f.path} className="step"><span className="d" style={{ color: 'var(--amber)' }}>!</span>
                The SSH user cannot create <span className="mono">{f.path}</span>; use a path it owns or create it first.</div>
            ))}
          </div>
        ))}

      {mode === 'build' && buildCheck && (
        <div className="steps">
          <div className={`step ${buildCheck.git ? 'ok' : ''}`}><span className="d">{buildCheck.git ? <Icon n="check" s={14} /> : <span style={{ color: 'var(--amber)' }}>!</span>}</span>
            {buildCheck.git ? 'git is available on the host' : 'git is not installed on the host: use an existing folder or install it'}
          </div>
          <div className={`step ${buildCheck.writable ? 'ok' : ''}`}><span className="d">{buildCheck.writable ? <Icon n="check" s={14} /> : <span style={{ color: 'var(--amber)' }}>!</span>}</span>
            {buildCheck.writable ? 'The build directory is writable' : 'The SSH user cannot create the build directory; use a path it owns or create it first'}
          </div>
          {source === 'git' && buildCheck.dirExists && (
            <div className="step"><span className="d">{buildCheck.isRepo ? <Icon n="check" s={14} /> : <span style={{ color: 'var(--amber)' }}>!</span>}</span>
              {buildCheck.isRepo ? (gitPull ? 'Existing checkout: it will be updated with git pull' : 'Existing checkout: enable the pull option or choose another directory') : 'The directory exists and is not a checkout: it must be empty or new'}
            </div>
          )}
          {source === 'folder' && buildCheck.dirExists && dockerfileMode === 'inside' && (
            <div className="step"><span className="d">{buildCheck.hasDockerfile ? <Icon n="check" s={14} /> : <span style={{ color: 'var(--amber)' }}>!</span>}</span>
              {buildCheck.hasDockerfile ? 'A Dockerfile is in the folder' : 'No Dockerfile in the folder: paste one or add it to the code'}
            </div>
          )}
          {unwritable(buildCheck.folders).filter(f => f.path !== dir).map(f => (
            <div key={f.path} className="step"><span className="d" style={{ color: 'var(--amber)' }}>!</span>
              The SSH user cannot create <span className="mono">{f.path}</span>; use a path it owns or create it first.</div>
          ))}
        </div>
      )}

      <div className="sub" style={{ marginTop: 6 }}>
        {mode === 'image'
          ? `Created as a one-service compose project named ${name || 'app'}, so it can be edited and updated from Stacks later.`
          : `The build runs on ${hostName} as the SSH user (arbitrary RUN steps execute there); the image is started as a one-service compose project when "run" is on.`}
      </div>
    </Modal>
  );
}
