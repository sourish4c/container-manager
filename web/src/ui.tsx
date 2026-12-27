import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Container, Host, Stack } from './types';

/* ---- icons ---- */
const P: Record<string, string> = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/>',
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5V8Z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
  bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8Z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  play: '<path d="M7 4v16l13-8L7 4Z"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  restart: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  down: '<path d="M12 3v12m0 0 4-4m-4 4-4-4M4 21h16"/>',
  up: '<path d="M12 17V5m0 0 4 4m-4-4-4 4M4 21h16"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  cubes: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="8.5" y="14" width="7" height="7" rx="1.5"/>',
  kube: '<path d="M12.00 2.40L19.51 6.01L21.36 14.14L16.17 20.65L7.83 20.65L2.64 14.14L4.49 6.01Z"/><path d="M12 12L12.00 4.00M12 12L18.25 7.01M12 12L19.80 13.78M12 12L15.47 19.21M12 12L8.53 19.21M12 12L4.20 13.78M12 12L5.75 7.01"/><circle cx="12" cy="12" r="2.3"/>',
  hex: '<path d="M12 2.5 20.5 7.5v9L12 21.5 3.5 16.5v-9z"/><path d="m12 12 8.5-4.5M12 12v9.5M12 12 3.5 7.5"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  check: '<path d="m5 12 5 5 9-10"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
  chevrons: '<path d="m11 17-5-5 5-5M18 17l-5-5 5-5"/>',
  cli: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  network: '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3M12 12V8"/>',
  lan: '<circle cx="5" cy="6" r="2.2"/><circle cx="19" cy="6" r="2.2"/><circle cx="12" cy="18" r="2.2"/><path d="M7.2 6h9.6M6.3 8l4.4 7.7M17.7 8l-4.4 7.7"/>',
  external: '<path d="M14 4h6v6M20 4l-8.5 8.5"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  store: '<path d="M4 9h16l-1.2-4.2A2 2 0 0 0 16.9 3H7.1a2 2 0 0 0-1.9 1.8L4 9Z"/><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9"/><path d="M9 20v-6h6v6"/>',
  activity: '<path d="M3 12h4l3 8 4-16 3 8h4"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
  home: '<path d="m3 11 9-8 9 8"/><path d="M5 9v11h14V9"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  note: '<path d="M4 4h16v12l-4 4H4V4Z"/><path d="M16 20v-4h4M8 9h8M8 13h5"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4.2 1.8c-.8.6-1.7 1-1.7 2.2"/><path d="M12 17h.01"/>',
  tag: '<path d="M20.6 13.4 12 22 2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8Z"/><circle cx="7.5" cy="7.5" r="1.2"/>',
};
export const Icon = ({ n, s = 16 }: { n: string; s?: number }) => (
  <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: P[n] ?? '' }} />
);

/**
 * Copies text to the clipboard.
 *
 * The async clipboard needs a secure context, and this app is usually opened over plain http on a LAN address, where
 * `navigator.clipboard` is undefined. The hidden-textarea + execCommand path works there (and is what every copy in the
 * UI uses). Returns false when both are unavailable so the caller can tell the user to select the text by hand.
 */
export async function copyText(text: string): Promise<boolean> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* fall through to the textarea */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/** Shows a failed query inline with a retry action instead of an empty view. */
export function ErrorNotice({ message, onRetry }: { message?: string; onRetry?: () => void }) {
  return (
    <div className="card">
      <div className="empty" role="alert">
        <div style={{ color: 'var(--red)', fontWeight: 600, marginBottom: 4 }}>Could not load this view.</div>
        <div>{message || 'The request failed.'}</div>
        {onRetry && <button className="btn sm" style={{ marginTop: 12 }} onClick={onRetry}>Try again</button>}
      </div>
    </div>
  );
}

/**
 * A small copy button for a short value such as a host address.
 *
 * It sits inside rows and cards that are themselves clickable, so it stops the click from reaching them, and it is a
 * real button with a label so it works from the keyboard. A failed copy (clipboard blocked in a non-secure context)
 * says so instead of failing silently.
 */
export function CopyValue({ value, label }: { value: string; label: string }) {
  const toast = useToast();
  return (
    <button
      type="button" className="copy-btn" aria-label={label} title={label}
      onClick={e => {
        e.stopPropagation();
        void copyText(value).then(ok => toast(ok ? `Copied ${value}` : 'Copy failed, select the value manually'));
      }}
    >
      <Icon n="copy" s={12} />
    </button>
  );
}

/* ---- formatting ---- */
/** Docker hosts live under /hosts, Kubernetes clusters under /clusters. */
export const hostPath = (h: { id: string; orchestrator: string }): string => `${h.orchestrator === 'kubernetes' ? '/clusters' : '/hosts'}/${h.id}`;

export function fmtBytes(n: number | null | undefined): string {
  if (n == null) return '-';
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.round(n / 1e3)} kB`;
}

export function ago(ts: number | null | undefined): string {
  if (!ts) return 'never';
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
export const clock = (ts: number) => new Date(ts).toTimeString().slice(0, 8);
/** "Oct 28, 2024" from the ISO timestamp Docker reports, or "-" when it is missing or unparsable. */
export function isoDay(iso: string | null): string {
  if (!iso) return '-';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '-';
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
export const mb = (b: number) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.round(b / 1048576)} MB`);

/* ---- badges ---- */
export function StatusBadge({ c }: { c: Container }) {
  if (c.state === 'running') return c.health === 'unhealthy' ? <span className="badge amber">unhealthy</span> : <span className="badge green">running</span>;
  if (c.state === 'restarting') return <span className="badge amber pulse">restart loop</span>;
  if (c.state === 'exited' || c.state === 'dead') return c.exitCode && !c.manualStop ? <span className="badge red">exited {c.exitCode}</span> : <span className="badge gray">stopped</span>;
  return <span className="badge gray">{c.state}</span>;
}
export function UpdateBadge({ c }: { c: Container }) {
  const tip = c.updateError ?? undefined;
  switch (c.updateState) {
    case 'update-available': return <span className="badge accent" title={`registry ${c.remoteDigest ?? ''} (running ${c.localDigest ?? ''})`}>update available</span>;
    case 'recreate-needed': return <span className="badge accent" title="A newer image is already pulled on the host, but this container still runs the old one">recreate needed</span>;
    case 'up-to-date': return <span className="badge plain">up to date</span>;
    case 'pinned': return <span className="badge plain" title="Image is pinned by digest">pinned</span>;
    case 'local': return <span className="badge plain" title="Built locally, not from a registry">local image</span>;
    case 'unknown': return <span className="badge plain" title={tip}>unknown{tip ? ' ⓘ' : ''}</span>;
    default: return <span className="faint">not checked</span>;
  }
}
export const HostBadge = ({ h }: { h: Host }) =>
  h.status === 'online' ? <span className="badge green">online</span> : h.status === 'offline' ? <span className="badge red">offline</span>
    : h.status === 'error' ? <span className="badge amber">error</span> : <span className="badge gray">pending</span>;
export const StackBadge = ({ s }: { s: Stack }) =>
  s.status === 'healthy' ? <span className="badge green">healthy</span> : s.status === 'down' ? <span className="badge red">down</span> : <span className="badge amber">degraded</span>;
export const OrchBadge = ({ h }: { h: Host }) =>
  h.orchestrator === 'docker' ? <span className="badge plain">docker</span> : h.orchestrator === 'kubernetes' ? <span className="badge plain">kubernetes{h.connType === 'kubeconfig' ? ' (kubeconfig)' : ''}</span> : <span className="badge plain">{h.orchestrator} (skipped in v1)</span>;

/* ---- toasts ---- */
const ToastCtx = createContext<(m: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<{ id: number; m: string }[]>([]);
  const seq = useRef(0);
  const push = useCallback((m: string) => {
    const id = ++seq.current;
    setItems(x => [...x, { id, m }]);
    setTimeout(() => setItems(x => x.filter(i => i.id !== id)), 4200);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">{items.map(i => <div key={i.id} className="toast">{i.m}</div>)}</div>
    </ToastCtx.Provider>
  );
}

/* ---- modal + confirm ---- */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const modalStack: Array<{ close: () => void }> = [];
/** Panels use this to leave Escape to the top-most open dialog. */
export const isModalOpen = () => modalStack.length > 0;

export function Modal({ title, children, footer, onClose, wide, medium }: { title: string; children: ReactNode; footer?: ReactNode; onClose: () => void; wide?: boolean; medium?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const entry = { close: () => onCloseRef.current() };
    modalStack.push(entry);
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || modalStack[modalStack.length - 1] !== entry) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      entry.close();
    };
    window.addEventListener('keydown', k);
    return () => {
      const i = modalStack.indexOf(entry);
      if (i >= 0) modalStack.splice(i, 1);
      window.removeEventListener('keydown', k);
    };
  }, []);
  useEffect(() => {
    // Focus only when the dialog opens, not on every parent render: callers pass inline onClose
    // callbacks, so depending on it here pulled the cursor back to the first field while typing.
    const prev = document.activeElement as HTMLElement | null;
    if (box.current && !box.current.contains(document.activeElement)) {
      const first = box.current.querySelector<HTMLElement>(FOCUSABLE);
      (first ?? box.current)?.focus();
    }
    return () => {
      if (prev?.isConnected) prev.focus();
    };
  }, []);
  const trap = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !box.current) return;
    const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (!items.length) return;
    const first = items[0]!, last = items[items.length - 1]!;
    if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && (document.activeElement === first || document.activeElement === box.current)) { e.preventDefault(); last.focus(); }
  };
  return (
    <>
      <div className="overlay top open" onClick={onClose} />
      <div ref={box} tabIndex={-1} onKeyDown={trap} className={`modal open ${wide ? 'wide' : ''} ${medium ? 'medium' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-h">{title}</div>
        <div className="modal-b">{children}</div>
        {footer && <div className="modal-f">{footer}</div>}
      </div>
    </>
  );
}

interface ConfirmOpts { title: string; body: ReactNode; ok: string; danger?: boolean }
const ConfirmCtx = createContext<(o: ConfirmOpts) => Promise<boolean>>(async () => false);
export const useConfirm = () => useContext(ConfirmCtx);
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [st, setSt] = useState<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  const ask = useCallback((o: ConfirmOpts) => new Promise<boolean>(resolve => setSt({ ...o, resolve })), []);
  const done = (v: boolean) => { st?.resolve(v); setSt(null); };
  return (
    <ConfirmCtx.Provider value={ask}>
      {children}
      {st && (
        <Modal title={st.title} onClose={() => done(false)} footer={<>
          <button className="btn" onClick={() => done(false)}>Cancel</button>
          <button className={`btn ${st.danger ? 'danger' : 'primary'}`} onClick={() => done(true)} autoFocus>{st.ok}</button>
        </>}>{st.body}</Modal>
      )}
    </ConfirmCtx.Provider>
  );
}
