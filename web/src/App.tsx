import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { HashRouter, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useVersion } from './maintenance-ui';
import { UpdateJobHost } from './update-progress';
import { GlobalSearch } from './search-ui';
import { api } from './api';
import { AddHostModal, ContainerPanel } from './components';
import { PanelProvider, useAppState, useIncidents, useLiveUpdates } from './hooks';
import { Clusters, KubeWorkloads } from './kube-ui';
import { Alerts, Containers, Events, HostDetail, Hosts, Overview, SettingsPage, Stacks } from './pages';
import { GlobalNotesPage } from './notes-ui';
import { HelpApiPage } from './help-ui';
import { CatalogPage } from './catalog-ui';
import { BackupPage, BackupProvider } from './backup-ui';
import { AutomationsPage } from './automations-ui';
import { AuditPage } from './audit-ui';
import { PortsPage } from './ports-ui';
import { NetworksPage } from './networks-ui';
import { ConfirmProvider, Icon, ToastProvider } from './ui';

import type { SessionInfo } from './types';
function Footer() {
  const v = useVersion().data;
  const b = v?.build;
  const date = b?.date ? new Date(`${b.date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';
  const meta = b ? [b.commit, date].filter(Boolean).join(', ') : '';
  return (
    <footer className="foot">
      <span>&copy; {new Date().getFullYear()} Container Manager{b && <> &middot; <span className="mono">v{b.version}</span>{meta && <span className="mono"> ({meta})</span>}</>}</span>
      {v?.updateAvailable && (
        <a className="upd" href={v.releaseUrl || '#/settings'} target={v.releaseUrl ? '_blank' : undefined} rel="noreferrer" title={v.latest ? `${v.latest} is available` : undefined}><i className="dot" />Update available</a>
      )}
    </footer>
  );
}

function Login() {
  const qc = useQueryClient();
  const [pw, setPw] = useState('');
  const m = useMutation({ mutationFn: () => api('/api/login', { method: 'POST', body: { password: pw } }), onSuccess: () => qc.setQueryData(['session'], { authenticated: true }) });
  return (
    <div className="login-wrap">
      <form className="card login" onSubmit={e => { e.preventDefault(); m.mutate(); }}>
        <div className="brand-mark" style={{ width: 32, height: 32 }}><Icon n="box" s={18} /></div>
        <h1>Container Manager</h1>
        <p className="muted" style={{ margin: '0 0 16px' }}>Sign in to continue.</p>
        <div className="field"><label htmlFor="pw">Password</label><input id="pw" className="input" type="password" autoFocus autoComplete="current-password" value={pw} onChange={e => setPw(e.target.value)} /></div>
        <button className="btn primary" style={{ width: '100%', justifyContent: 'center' }} disabled={!pw || m.isPending}>{m.isPending ? 'Signing in...' : 'Sign in'}</button>
        {m.isError && <div className="err">{(m.error as Error).message}</div>}
      </form>
    </div>
  );
}

const TITLES: Record<string, string> = { overview: 'Overview', alerts: 'Alerts', events: 'Events', audit: 'Audit Log', hosts: 'Hosts', stacks: 'Stacks', containers: 'Containers', networks: 'Networks', ports: 'Ports', clusters: 'Clusters', workloads: 'Workloads', catalog: 'Catalog', notes: 'Notes', help: 'API & Help', backups: 'Backups', automations: 'Automations', settings: 'Settings' };

function Shell() {
  useLiveUpdates();
  const qc = useQueryClient();
  const loc = useLocation(); const nav = useNavigate();
  const [adding, setAdding] = useState(false);
  const [collapsed, setCollapsed] = useState(() => { try { return localStorage.getItem('cm-side') === '1'; } catch { return false; } });
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null);
  const toggleSide = () => setCollapsed(c => { const n = !c; try { localStorage.setItem('cm-side', n ? '1' : '0'); } catch { /* ignore */ } return n; });
  const [theme, setTheme] = useState(() => document.documentElement.getAttribute('data-theme') ?? 'dark');
  const open = useIncidents('open');
  const st = useAppState();
  const page = loc.pathname.split('/')[1] || 'overview';
  const sub = loc.pathname.split('/')[2];
  const toggle = () => { const n = theme === 'dark' ? 'light' : 'dark'; setTheme(n); document.documentElement.setAttribute('data-theme', n); try { localStorage.setItem('cm-theme', n); } catch { /* ignore */ } };
  const logout = async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => undefined);
    // Keep the session query alive: clearing the cache first detaches the observer App is subscribed to, so
    // setting ['session'] afterwards creates a new entry and the login screen never renders until a reload.
    qc.setQueryData(['session'], { authenticated: false });
    qc.removeQueries({ predicate: q => q.queryKey[0] !== 'session' });
  };
  useEffect(() => { setTip(null); }, [loc.pathname]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === '/' && !/INPUT|SELECT|TEXTAREA/.test((document.activeElement?.tagName ?? ''))) { e.preventDefault(); document.getElementById('q')?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  const n = open.data?.length ?? 0;
  // Labels are hidden in the icon-only rail (collapsed, or the compact layout under 900 px), so every link needs
  // a name for assistive tech and a hover/focus tooltip so an icon can be identified without guessing.
  const showTip = (el: HTMLElement, text: string) => {
    if (!collapsed && !window.matchMedia('(max-width: 900px)').matches) return;
    const r = el.getBoundingClientRect();
    setTip({ text, top: r.top + r.height / 2, left: r.right + 10 });
  };
  const link = (to: string, icon: string, label: string, count?: number) => {
    const tip = count ? `${label} · ${count} open` : label;
    return (
      <NavLink key={to} to={`/${to}`} className={({ isActive }) => `nav ${isActive ? 'active' : ''}`} aria-label={tip}
        onMouseEnter={e => showTip(e.currentTarget, tip)} onMouseLeave={() => setTip(null)}
        onFocus={e => showTip(e.currentTarget, tip)} onBlur={() => setTip(null)}>
        <Icon n={icon} /><span>{label}</span>{count ? <em className="count" style={{ fontStyle: 'normal' }}>{count}</em> : null}
      </NavLink>
    );
  };
  return (
    <div className={`app ${collapsed ? 'collapsed' : ''}`}>
      <aside className="side" onScroll={() => setTip(null)}>
        <div className="brand"><div className="brand-mark"><Icon n="box" s={14} /></div><span>Container Manager</span></div>
        {link('overview', 'grid', 'Overview')}
        <div className="nav-label">Docker</div>
        {link('hosts', 'server', 'Hosts')}{link('stacks', 'layers', 'Stacks')}{link('containers', 'box', 'Containers')}{link('networks', 'lan', 'Networks')}{link('ports', 'network', 'Ports')}
        <div className="nav-label">Clusters</div>
        {link('clusters', 'kube', 'Clusters')}{link('workloads', 'cubes', 'Workloads')}
        {/* Alerts, events and the audit trail answer "what happened", so they sit together at the bottom, next to the
            things an operator reads them from rather than above the hosts they describe. */}
        <div className="nav-label">Monitor</div>
        {link('alerts', 'bell', 'Alerts', n)}{link('events', 'list', 'Events')}{link('audit', 'shield', 'Audit')}
        {/* The catalog, the notes and the API page are things an operator consults while working, not host lists. */}
        <div className="nav-label">Operations</div>
        {link('catalog', 'store', 'Catalog')}{link('backups', 'archive', 'Backups')}{link('automations', 'clock', 'Automations')}{link('notes', 'note', 'Notes')}{link('help', 'help', 'API & Help')}
        <div className="side-foot">
          {link('settings', 'gear', 'Settings')}
          <button className="nav" onClick={toggleSide} aria-label={collapsed ? 'Expand menu' : 'Collapse menu'} title={collapsed ? 'Expand menu' : 'Collapse menu'}><Icon n="chevrons" /><span>Collapse menu</span></button>
        </div>
      </aside>
      <div className="main">
        <header className="top">
          {/* The page names itself in its own heading; the bar only carries a way back from a detail page. */}
          <div className="crumbs">{(page === 'hosts' || page === 'clusters') && sub ? <NavLink to={`/${page}`} className="crumb-back"><Icon n="chev" s={13} />{TITLES[page]}</NavLink> : null}</div>
          <div className="spacer" />
          <GlobalSearch />
          <button className="btn primary" onClick={() => setAdding(true)}><Icon n="plus" s={14} />Add host</button>
          <button className="btn icon" onClick={toggle} aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} title={theme === 'dark' ? 'Light theme' : 'Dark theme'}><Icon n={theme === 'dark' ? 'sun' : 'moon'} /></button>
          <button className="btn icon" onClick={logout} aria-label="Sign out" title="Sign out"><Icon n="logout" /></button>
        </header>
        <main className="content">
          <Routes>
            <Route path="/" element={<Navigate to="/overview" replace />} />
            <Route path="/overview" element={<Overview />} />
            <Route path="/alerts" element={<Alerts />} />
            <Route path="/events" element={<Events />} />
            <Route path="/audit" element={<AuditPage />} />
            <Route path="/hosts" element={<Hosts />} />
            <Route path="/hosts/:id" element={<HostDetail />} />
            <Route path="/clusters" element={<Clusters />} />
            <Route path="/clusters/:id" element={<HostDetail />} />
            <Route path="/stacks" element={<Stacks />} />
            <Route path="/workloads" element={<KubeWorkloads />} />
            <Route path="/containers" element={<Containers />} />
            <Route path="/networks" element={<NetworksPage />} />
            <Route path="/ports" element={<PortsPage />} />
            <Route path="/catalog" element={<CatalogPage />} />
            <Route path="/backups" element={<BackupPage />} />
            <Route path="/automations" element={<AutomationsPage />} />
            <Route path="/notes" element={<GlobalNotesPage />} />
            <Route path="/help" element={<HelpApiPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/overview" replace />} />
          </Routes>
        </main>
        <Footer />
      </div>
      <ContainerPanel />
      <UpdateJobHost />
      {adding && <AddHostModal onClose={() => setAdding(false)} />}
      {tip && <div className="nav-tip" role="tooltip" style={{ top: tip.top, left: tip.left }}>{tip.text}</div>}
    </div>
  );
}

export default function App() {
  const qc = useQueryClient();
  const s = useQuery({ queryKey: ['session'], queryFn: () => api<SessionInfo>('/api/session'), staleTime: Infinity, retry: false });
  useEffect(() => {
    const on = () => qc.setQueryData(['session'], { authenticated: false });
    window.addEventListener('cm-unauth', on);
    return () => window.removeEventListener('cm-unauth', on);
  }, [qc]);
  if (s.isLoading) return <div className="loading">Loading...</div>;
  if (!s.data?.authenticated) return <Login />;
  return <ToastProvider><ConfirmProvider><PanelProvider><HashRouter><BackupProvider><Shell /></BackupProvider></HashRouter></PanelProvider></ConfirmProvider></ToastProvider>;
}
