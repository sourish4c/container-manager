import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api } from './api';
import { useAppState, useAutomations, useAutomationRuns, useSettings } from './hooks';
import { showJob } from './update-progress';
import { ErrorNotice, HostBadge, Icon, Modal, useConfirm, useToast } from './ui';
import {
  ACTIONS, AUTOMATION_MAX_TARGETS, WEEKDAYS, actionLabel, defaultSchedule, formProblem, formatServerTime, isDockerSshHost,
  readableStatus, relativeFuture, scheduleProblem, scheduleText, statusBadgeClass, targetKey, targetKindLabel, targetOptions, targetTouchesSelf,
} from './automations';
import type { AutomationPreview, AutomationRunView, AutomationRunsResponse, AutomationScheduleView, AutomationTarget, AutomationView, Container, Host, Stack } from './types';

type Editing = AutomationView | 'new' | null;

const actionLabelLong = (r: Pick<AutomationView, 'action' | 'updateRecreate'>) => `${actionLabel(r.action)}${r.action === 'update' && r.updateRecreate ? ' (recreate)' : ''}`;
const hostLabel = (r: AutomationView) => r.hostName ?? r.hostId;

function targetsSummary(targets: AutomationTarget[]): string {
  if (!targets.length) return 'No targets';
  const names = targets.slice(0, 2).map(t => `${t.name} (${targetKindLabel(t.kind).toLowerCase()})`).join(', ');
  return targets.length > 2 ? `${names} +${targets.length - 2} more` : names;
}

export function AutomationsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const rulesQ = useAutomations();
  const settingsQ = useSettings();
  const stateQ = useAppState();
  const [sp, setSp] = useSearchParams();
  const runAutomation = sp.get('runAutomation') ?? '';
  const runStatus = sp.get('runStatus') ?? '';
  const runsQ = useAutomationRuns(runAutomation, runStatus);
  const [editing, setEditing] = useState<Editing>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [extraRuns, setExtraRuns] = useState<AutomationRunView[]>([]);
  const [more, setMore] = useState<{ hasMore: boolean; nextBefore: string | null }>({ hasMore: false, nextBefore: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);

  const rules = rulesQ.data ?? [];
  const stacks = stateQ.data?.stacks ?? [];
  const containers = stateQ.data?.containers ?? [];
  const timezone = settingsQ.data?.timezone ?? undefined;
  const baseRuns = runsQ.data?.runs ?? [];
  const allRuns = useMemo(() => {
    const seen = new Set<string>();
    return [...baseRuns, ...extraRuns].filter(r => { if (seen.has(r.id)) return false; seen.add(r.id); return true; });
  }, [baseRuns, extraRuns]);

  useEffect(() => {
    setExtraRuns([]);
    setRunsError(null);
    setMore({ hasMore: runsQ.data?.hasMore ?? false, nextBefore: runsQ.data?.nextBefore ?? null });
  }, [runsQ.data]);

  const patchParams = (changes: Record<string, string | undefined>) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(changes)) { if (v) n.set(k, v); else n.delete(k); }
    setSp(n, { replace: true });
    setOpenRun(null);
  };

  const loadMore = async () => {
    if (!more.hasMore || !more.nextBefore) return;
    setLoadingMore(true);
    setRunsError(null);
    try {
      const p = new URLSearchParams({ limit: '50', before: more.nextBefore });
      if (runAutomation) p.set('automationId', runAutomation);
      if (runStatus) p.set('status', runStatus);
      const res = await api<AutomationRunsResponse>(`/api/automations/runs?${p.toString()}`);
      setExtraRuns(prev => [...prev, ...res.runs]);
      setMore({ hasMore: res.hasMore, nextBefore: res.nextBefore });
    } catch (e) { setRunsError((e as Error).message); }
    finally { setLoadingMore(false); }
  };

  const toggleEnabled = async (r: AutomationView) => {
    setBusy(`toggle:${r.id}`);
    try {
      await api(`/api/automations/${encodeURIComponent(r.id)}`, { method: 'PUT', body: { enabled: !r.enabled } });
      void qc.invalidateQueries({ queryKey: ['automations'] });
    } catch (e) { toast((e as Error).message); }
    finally { setBusy(null); }
  };

  const runNow = async (r: AutomationView) => {
    setBusy(`run:${r.id}`);
    try {
      const res = await api<{ ok: boolean; jobId: string; runId: string }>(`/api/automations/${encodeURIComponent(r.id)}/run`, { method: 'POST', body: {} });
      toast(`Automation "${r.name}" started`);
      showJob(res.jobId);
      void qc.invalidateQueries({ queryKey: ['automations'] });
    } catch (e) { toast((e as Error).message); }
    finally { setBusy(null); }
  };

  const del = async (r: AutomationView) => {
    if (!(await confirm({
      title: 'Delete automation', danger: true, ok: 'Delete',
      body: <>Delete automation <b>{r.name}</b>? Its run history is kept for reference.</>,
    }))) return;
    setBusy(`del:${r.id}`);
    try {
      await api(`/api/automations/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
      toast('Automation deleted');
      void qc.invalidateQueries({ queryKey: ['automations'] });
    } catch (e) { toast((e as Error).message); }
    finally { setBusy(null); }
  };

  const runAutomationOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rules) map.set(r.id, r.name);
    for (const r of allRuns) if (r.automationId && !map.has(r.automationId)) map.set(r.automationId, `${r.automationName} (deleted)`);
    return [...map.entries()];
  }, [rules, allRuns]);

  return (
    <>
      <div className="page-head" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h1>Automations</h1>
          <p>Schedule start, stop, restart or update actions for one or more stacks and containers on a Docker host.</p>
        </div>
        <div className="spacer" />
        <button className="btn primary" onClick={() => setEditing('new')}><Icon n="plus" s={14} />New automation</button>
      </div>

      {rulesQ.isError && !rulesQ.data ? <ErrorNotice message={(rulesQ.error as Error).message} onRetry={() => void rulesQ.refetch()} /> : (
        <div className="card tbl-wrap">
          <table className="backup-table">
            <colgroup><col style={{ width: '19%' }} /><col style={{ width: '20%' }} /><col style={{ width: '17%' }} /><col style={{ width: '16%' }} /><col style={{ width: '10%' }} /><col style={{ width: '18%' }} /></colgroup>
            <thead><tr><th>Name</th><th>Targets / action</th><th>Schedule</th><th>Last run</th><th>Enabled</th><th /></tr></thead>
            <tbody>
              {rulesQ.isLoading && <tr><td colSpan={6} className="empty">Loading automations...</td></tr>}
              {!rulesQ.isLoading && rules.length === 0 && <tr><td colSpan={6} className="empty">No automations yet. Create one to schedule stack and container actions.</td></tr>}
              {rules.map(r => {
                const selfBlocked = r.targets.some(t => targetTouchesSelf(t, r.hostId, stacks, containers));
                return (
                <tr key={r.id}>
                  <td>
                    <div className="name"><Icon n="clock" s={14} /> {r.name}{selfBlocked && <span className="badge amber" title="This rule targets the Container Manager instance and cannot run">Self target blocked</span>}</div>
                    <div className="sub">{r.hostMissing ? <span style={{ color: 'var(--red)' }}>Host missing</span> : <>{hostLabel(r)} {r.hostStatus && <span className="badge plain" style={{ marginLeft: 4 }}>{r.hostStatus}</span>}</>}</div>
                  </td>
                  <td>
                    <div>{actionLabelLong(r)}</div>
                    <div className="sub" title={r.targets.map(t => `${t.kind}: ${t.name}`).join('\n')}>{targetsSummary(r.targets)} <span className="badge plain">{r.targets.length}</span></div>
                  </td>
                  <td>
                    <div>{scheduleText(r.schedule)}</div>
                    <div className="sub">{r.enabled ? (r.nextRunAt ? <>next {formatServerTime(r.nextRunAt, timezone)} <span className="faint">({relativeFuture(r.nextRunAt)}{timezone ? `, ${timezone}` : ''})</span></> : 'Next run not computed') : 'Paused'}</div>
                  </td>
                  <td>
                    {r.lastRunStatus ? <><div><span className={`badge ${statusBadgeClass(r.lastRunStatus)}`}>{readableStatus(r.lastRunStatus)}</span></div><div className="sub">{r.lastRunAt ? formatServerTime(r.lastRunAt, timezone) : ''}</div></> : <span className="faint">Never</span>}
                  </td>
                  <td>
                    <label className="switch" title={r.enabled ? 'Disable automation' : 'Enable automation'}>
                      <input type="checkbox" checked={r.enabled} disabled={busy === `toggle:${r.id}`} aria-label={`${r.enabled ? 'Disable' : 'Enable'} automation ${r.name}`} onChange={() => void toggleEnabled(r)} />
                      <i />
                    </label>
                    <div className="sub">{r.enabled ? 'enabled' : 'paused'}</div>
                  </td>
                  <td className="r">
                    <div className="row-actions">
                      <button className="btn sm primary" disabled={busy === `run:${r.id}` || selfBlocked} title={selfBlocked ? 'Container Manager cannot run an automation targeting itself' : undefined} onClick={() => void runNow(r)} aria-label={`Run automation ${r.name} now`}><Icon n="play" s={12} />Run now</button>
                      <button className="btn sm" onClick={() => setEditing(r)} aria-label={`Edit automation ${r.name}`}><Icon n="edit" s={12} />Edit</button>
                      <button className="btn sm danger icon" disabled={busy === `del:${r.id}`} onClick={() => void del(r)} aria-label={`Delete automation ${r.name}`}><Icon n="trash" s={13} /></button>
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-h"><h2>Run history</h2><div className="spacer" /><span className="sub">Newest first</span></div>
        <div className="backup-toolbar" style={{ padding: '10px 14px', flexWrap: 'wrap' }}>
          <select className="input" style={{ width: 'auto', minWidth: 160 }} aria-label="Filter runs by automation" value={runAutomation} onChange={e => patchParams({ runAutomation: e.target.value })}>
            <option value="">All automations</option>
            {runAutomationOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <select className="input" style={{ width: 'auto', minWidth: 140 }} aria-label="Filter runs by status" value={runStatus} onChange={e => patchParams({ runStatus: e.target.value })}>
            <option value="">All statuses</option>
            {['running', 'succeeded', 'partial', 'failed', 'skipped'].map(s => <option key={s} value={s}>{readableStatus(s)}</option>)}
          </select>
          <div className="spacer" />
          <button className="btn sm" onClick={() => { void runsQ.refetch(); void rulesQ.refetch(); }} aria-label="Refresh automations and runs"><Icon n="restart" s={13} />Refresh</button>
        </div>
        {runsQ.isError && !runsQ.data ? <ErrorNotice message={(runsQ.error as Error).message} onRetry={() => void runsQ.refetch()} /> : (
          <div className="tbl-wrap">
            <table className="backup-table">
              <colgroup><col style={{ width: '14%' }} /><col style={{ width: '22%' }} /><col style={{ width: '18%' }} /><col style={{ width: '13%' }} /><col style={{ width: '15%' }} /><col style={{ width: '18%' }} /></colgroup>
              <thead><tr><th>Status</th><th>Automation / trigger</th><th>Action / targets</th><th>Host</th><th>Started</th><th /></tr></thead>
              <tbody>
                {runsQ.isLoading && <tr><td colSpan={6} className="empty">Loading runs...</td></tr>}
                {!runsQ.isLoading && allRuns.length === 0 && <tr><td colSpan={6} className="empty">{runAutomation || runStatus ? 'No runs match these filters.' : 'No automation runs yet.'}</td></tr>}
                {allRuns.map(r => {
                  const open = openRun === r.id;
                  return (
                    <RunRows key={r.id} r={r} timezone={timezone} open={open} onToggle={() => setOpenRun(open ? null : r.id)} />
                  );
                })}
              </tbody>
            </table>
            {(more.hasMore || loadingMore) && <div style={{ padding: 12, textAlign: 'center' }}><button className="btn sm" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading...' : 'Load more runs'}</button></div>}
            {runsError && <div className="err" style={{ margin: 12 }} role="alert">{runsError}</div>}
          </div>
        )}
      </div>

      {editing && (
        <AutomationModal
          rule={editing === 'new' ? null : editing}
          hosts={stateQ.data?.hosts ?? []}
          stacks={stateQ.data?.stacks ?? []}
          containers={stateQ.data?.containers ?? []}
          timezone={timezone}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function RunRows({ r, timezone, open, onToggle }: { r: AutomationRunView; timezone?: string; open: boolean; onToggle: () => void }) {
  const dur = r.durationMs ?? (r.finishedAt ? Math.max(0, r.finishedAt - r.startedAt) : null);
  const detailId = `run-details-${r.id}`;
  return (
    <>
      <tr>
        <td>
          <span className={`badge ${statusBadgeClass(r.status)}`}>{readableStatus(r.status)}</span>
          {r.error && <div className="sub" title={r.error} style={{ color: 'var(--red)', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.error}</div>}
        </td>
        <td>
          <div>{r.automationName}</div>
          <div className="sub">{r.trigger}{r.actor ? ` · ${r.actor}` : ''}</div>
        </td>
        <td>
          <div>{actionLabel(r.action)}{r.action === 'update' && r.updateRecreate ? ' (recreate)' : ''}</div>
          <div className="sub" title={r.targets.map(t => `${t.kind}: ${t.name}`).join('\n')}>{targetsSummary(r.targets)}</div>
        </td>
        <td>{r.hostName || r.hostId}</td>
        <td>
          <div>{formatServerTime(r.startedAt, timezone)}</div>
          <div className="sub">{dur != null ? `${dur < 1000 ? `${dur} ms` : `${Math.round(dur / 1000)} s`}` : 'running'}</div>
        </td>
        <td className="r">
          <button className="btn sm" aria-expanded={open} aria-controls={detailId} onClick={onToggle}>{open ? 'Hide details' : 'Details'}</button>
        </td>
      </tr>
      {open && (
        <tr className="sub-row" id={detailId}>
          <td colSpan={6}>
            {r.error && <div className="err" style={{ marginBottom: 8 }}>{r.error}</div>}
            {r.results.length === 0 ? <div className="sub">No per-target results recorded.</div> : (
              <table className="backup-table" style={{ minWidth: 0 }}>
                <thead><tr><th>Target</th><th>Status</th><th>Message</th></tr></thead>
                <tbody>
                  {r.results.map((x, i) => (
                    <tr key={`${targetKey(x)}:${i}`}>
                      <td>{targetKindLabel(x.kind)} · {x.name}</td>
                      <td><span className={`badge ${statusBadgeClass(x.status)}`}>{readableStatus(x.status)}</span></td>
                      <td>{x.message || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function AutomationModal({ rule, hosts, stacks, containers, timezone, onClose }: {
  rule: AutomationView | null; hosts: Host[]; stacks: Stack[]; containers: Container[]; timezone?: string; onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const dockerHosts = useMemo(() => hosts.filter(isDockerSshHost), [hosts]);
  const initialHost = rule?.hostId ?? dockerHosts[0]?.id ?? '';
  const [name, setName] = useState(rule?.name ?? '');
  const [hostId, setHostId] = useState(initialHost);
  const [selected, setSelected] = useState<AutomationTarget[]>(rule?.targets ?? []);
  const [action, setAction] = useState<AutomationView['action']>(rule?.action ?? 'stop');
  const [updateRecreate, setUpdateRecreate] = useState(rule?.updateRecreate ?? false);
  const [schedule, setSchedule] = useState<AutomationScheduleView>(rule?.schedule ?? defaultSchedule());
  const [enabled, setEnabled] = useState(rule?.enabled !== false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [hostNote, setHostNote] = useState<string | null>(null);
  const [preview, setPreview] = useState<AutomationPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const host = hosts.find(h => h.id === hostId);
  const options = useMemo(() => targetOptions(hostId, stacks, containers, action), [hostId, stacks, containers, action]);
  const selectedKeys = useMemo(() => new Set(selected.map(targetKey)), [selected]);
  const showRecreate = action === 'update' && selected.some(t => t.kind === 'stack');
  const staleSelected = selected.filter(t => !options.some(o => o.key === targetKey(t)));
  const selfSelected = selected.filter(t => targetTouchesSelf(t, hostId, stacks, containers));
  const clientProblem = !enabled && rule && !rule.enabled && selfSelected.length > 0 ? null : formProblem({ name, hostId, selected, options, action, updateRecreate: action === 'update' && showRecreate ? updateRecreate : false, schedule });

  useEffect(() => {
    if (scheduleProblem(schedule)) { setPreview(null); setPreviewError(null); return; }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const r = await api<AutomationPreview>('/api/automations/preview', { method: 'POST', body: { schedule } });
        if (!cancelled) { setPreview(r); setPreviewError(null); }
      } catch (e) {
        if (!cancelled) { setPreview(null); setPreviewError((e as Error).message); }
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [schedule.kind, schedule.hour, schedule.minute, schedule.weekday, schedule.intervalHours, schedule.cron]);

  const changeHost = (next: string) => {
    if (next === hostId) return;
    setHostId(next);
    setSelected([]);
    setHostNote('Host changed: select the targets for this host again.');
    setFormError(null);
  };

  const toggleTarget = (key: string) => {
    const opt = options.find(o => o.key === key);
    const existing = selected.some(t => targetKey(t) === key);
    if (existing) {
      setSelected(prev => prev.filter(t => targetKey(t) !== key));
      return;
    }
    if (!opt || !opt.eligible) return;
    if (selected.length >= AUTOMATION_MAX_TARGETS) return;
    setSelected(prev => [...prev, { kind: opt.kind, name: opt.name }]);
  };

  const save = async () => {
    const problem = clientProblem;
    if (problem) { setFormError(problem); return; }
    setBusy(true);
    setFormError(null);
    const body = {
      name: name.trim(), enabled, hostId, targets: selected, action,
      updateRecreate: action === 'update' && showRecreate ? updateRecreate : false,
      schedule,
    };
    try {
      if (rule) await api(`/api/automations/${encodeURIComponent(rule.id)}`, { method: 'PUT', body });
      else await api('/api/automations', { method: 'POST', body });
      toast(rule ? 'Automation saved' : 'Automation created');
      void qc.invalidateQueries({ queryKey: ['automations'] });
      onClose();
    } catch (e) { setFormError((e as Error).message); }
    finally { setBusy(false); }
  };

  const scheduleInvalid = scheduleProblem(schedule);
  const hostMissing = !!hostId && !host;
  const hostOffline = host && host.status !== 'online';

  return (
    <Modal medium title={rule ? `Edit automation: ${rule.name}` : 'New automation'} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || !!scheduleInvalid} onClick={() => void save()}>{busy ? 'Saving...' : rule ? 'Save changes' : 'Create automation'}</button>
    </>}>
      {formError && <div className="err" role="alert" style={{ marginBottom: 10 }}>{formError}</div>}
      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: '2 1 240px' }}>
          <label htmlFor="auto-name">Automation name</label>
          <input id="auto-name" className="input" placeholder="Nightly-stop" value={name} onChange={e => { setName(e.target.value); setFormError(null); }} aria-invalid={!!formError && !name.trim()} />
          <span className="sub">Letters, digits, dot, dash or underscore; no spaces (max 60).</span>
        </div>
        <div className="field" style={{ flex: '1 1 200px' }}>
          <label htmlFor="auto-host">Docker host</label>
          <select id="auto-host" className="input" value={hostId} onChange={e => changeHost(e.target.value)}>
            {!dockerHosts.length && <option value="">No Docker SSH hosts</option>}
            {hostMissing && <option value={hostId}>{hostId} (missing)</option>}
            {dockerHosts.map(h => <option key={h.id} value={h.id}>{h.name} ({h.status})</option>)}
          </select>
          {hostMissing && <span className="sub" role="alert" style={{ color: 'var(--red)' }}>The saved host no longer exists; choose another host and re-select targets.</span>}
          {host && <div className="sub" style={{ marginTop: 4 }}><HostBadge h={host} />{hostOffline ? ' Saved schedules will fail preflight while this host is not online.' : ''}</div>}
        </div>
      </div>
      {hostNote && <div className="notice" role="status" style={{ marginBottom: 10 }}>{hostNote}</div>}

      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: '1 1 170px' }}>
          <label htmlFor="auto-action">Action</label>
          <select id="auto-action" className="input" value={action} onChange={e => { setAction(e.target.value as AutomationView['action']); setFormError(null); }}>
            {ACTIONS.map(a => <option key={a} value={a}>{actionLabel(a)}</option>)}
          </select>
          <span className="sub">One action applies to every selected target.</span>
        </div>
        <div className="field" style={{ flex: '2 1 260px' }}>
          <label>Targets <span className="faint">({selected.length} / {AUTOMATION_MAX_TARGETS})</span></label>
          {hostMissing ? <span className="sub">Select an existing host first.</span> : !host ? <span className="sub">Loading hosts...</span> : options.length === 0 ? <span className="sub">No stacks or containers have been discovered on this host yet.</span> : (
            <div className="backup-pick-list" role="group" aria-label="Targets on this host" style={{ maxHeight: 200 }}>
              {(['stack', 'container'] as const).map(kind => {
                const group = options.filter(o => o.kind === kind);
                if (!group.length) return null;
                return (
                  <div key={kind} role="group" aria-label={kind === 'stack' ? 'Stacks' : 'Containers'}>
                    <div className="sub" style={{ margin: '4px 0' }}>{kind === 'stack' ? 'Stacks' : 'Containers'}</div>
                    {group.map(o => {
                      const checked = selectedKeys.has(o.key);
                      const atCap = selected.length >= AUTOMATION_MAX_TARGETS && !checked;
                      const disabled = (!o.eligible && !checked) || atCap;
                      return (
                        <label key={o.key} className="backup-pick" style={{ opacity: disabled && !checked ? 0.6 : 1 }}>
                          <input type="checkbox" checked={checked} disabled={disabled} onChange={() => toggleTarget(o.key)} />
                          <Icon n={kind === 'stack' ? 'layers' : 'box'} s={13} />
                          <span>{o.name}</span>
                          <span className="faint">{targetKindLabel(kind)}{o.reason ? ` · ${o.reason}` : ''}</span>
                        </label>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
          {selfSelected.length > 0 && (
            <div className="self-note" role="alert" style={{ marginTop: 6 }}>
              <div className="self-note-body">
                <strong>This rule targets this Container Manager instance.</strong>
                <div className="sub">Self-targeting steps cannot run. Remove the self target before saving, or keep an existing rule disabled and delete it.</div>
                <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                  {selfSelected.map(t => (
                    <button key={targetKey(t)} type="button" className="btn sm" onClick={() => toggleTarget(targetKey(t))} aria-label={`Remove self target ${t.kind} ${t.name}`}>
                      Remove {targetKindLabel(t.kind).toLowerCase()} {t.name}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
          {staleSelected.length > 0 && (
            <div className="notice" role="alert" style={{ marginTop: 6 }}>
              Some saved targets are no longer valid: {staleSelected.map(t => `${t.kind} ${t.name}`).join(', ')}.
              <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                {staleSelected.map(t => (
                  <button key={targetKey(t)} type="button" className="btn sm" onClick={() => toggleTarget(targetKey(t))} aria-label={`Remove target ${t.kind} ${t.name}`}>
                    Remove {targetKindLabel(t.kind).toLowerCase()} {t.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          {action === 'update' && selected.some(t => t.kind === 'container' && !selfSelected.some(st => targetKey(st) === targetKey(t)) && options.find(o => o.key === targetKey(t) && !o.eligible && !containers.find(c => c.hostId === hostId && c.name === t.name)?.self)) && (
            <div className="err" role="alert" style={{ marginTop: 6 }}>Update targets must be standalone containers. Remove stack-member containers and select their stack instead, or switch the action.</div>
          )}
        </div>
      </div>

      {showRecreate && (
        <div className="field">
          <label className="row" style={{ gap: 8 }}>
            <input type="checkbox" checked={updateRecreate} onChange={e => setUpdateRecreate(e.target.checked)} />
            <span>Recreate stack services even when their image is unchanged</span>
          </label>
          <span className="sub">Applies to selected stack targets only; standalone containers do a normal update.</span>
        </div>
      )}

      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: '1 1 160px' }}>
          <label htmlFor="auto-sched">Schedule</label>
          <select id="auto-sched" className="input" value={schedule.kind} onChange={e => { setSchedule({ ...schedule, kind: e.target.value as AutomationScheduleView['kind'] }); setFormError(null); }}>
            <option value="hourly">Every N hours</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="cron">Cron expression</option>
          </select>
        </div>
        {schedule.kind === 'hourly' && (
          <div className="field" style={{ flex: '1 1 130px' }}>
            <label htmlFor="auto-int">Every (hours)</label>
            <input id="auto-int" className="input num" type="number" min={1} max={168} value={schedule.intervalHours ?? 6} onChange={e => setSchedule({ ...schedule, intervalHours: e.target.value === '' ? undefined : Number(e.target.value) })} />
          </div>
        )}
        {schedule.kind === 'cron' && (
          <div className="field" style={{ flex: '2 1 260px' }}>
            <label htmlFor="auto-cron">Cron expression <span className="faint">(minute hour day month weekday)</span></label>
            <input id="auto-cron" className="input mono" value={schedule.cron ?? ''} onChange={e => setSchedule({ ...schedule, cron: e.target.value })} placeholder="0 2 * * *" aria-invalid={!!scheduleInvalid} />
            <span className="sub">Five fields; lists, ranges and steps are supported.</span>
          </div>
        )}
        {(schedule.kind === 'daily' || schedule.kind === 'weekly') && <>
          {schedule.kind === 'weekly' && (
            <div className="field" style={{ flex: '1 1 150px' }}>
              <label htmlFor="auto-day">Weekday</label>
              <select id="auto-day" className="input" value={schedule.weekday ?? 1} onChange={e => setSchedule({ ...schedule, weekday: Number(e.target.value) })}>{WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select>
            </div>
          )}
          <div className="field" style={{ flex: '0 1 100px' }}>
            <label htmlFor="auto-hour">Hour</label>
            <input id="auto-hour" className="input num" type="number" min={0} max={23} value={schedule.hour ?? 2} onChange={e => setSchedule({ ...schedule, hour: e.target.value === '' ? undefined : Number(e.target.value) })} />
          </div>
          <div className="field" style={{ flex: '0 1 100px' }}>
            <label htmlFor="auto-min">Minute</label>
            <input id="auto-min" className="input num" type="number" min={0} max={59} value={schedule.minute ?? 0} onChange={e => setSchedule({ ...schedule, minute: e.target.value === '' ? undefined : Number(e.target.value) })} />
          </div>
        </>}
        {(schedule.kind === 'hourly') && (
          <div className="field" style={{ flex: '0 1 100px' }}>
            <label htmlFor="auto-min-only">Minute</label>
            <input id="auto-min-only" className="input num" type="number" min={0} max={59} value={schedule.minute ?? 0} onChange={e => setSchedule({ ...schedule, minute: e.target.value === '' ? undefined : Number(e.target.value) })} />
          </div>
        )}
      </div>
      <div className="sub" style={{ marginBottom: 10 }}>
        {schedule.kind === 'hourly' ? 'Runs at the chosen minute every N hours, anchored at local midnight. ' : ''}
        Times use the server timezone{timezone ? ` (${timezone})` : ''}.{' '}
        {scheduleInvalid ? <span role="alert" style={{ color: 'var(--red)' }}>{scheduleInvalid}</span>
          : previewError ? <span role="alert" style={{ color: 'var(--red)' }}>{previewError}</span>
          : preview?.nextRunAt ? <>Next run: <b>{formatServerTime(preview.nextRunAt, preview.timezone ?? timezone)}</b> ({relativeFuture(preview.nextRunAt)})</>
          : 'Checking next run...'}
      </div>
      {clientProblem && <div className="err" role="alert" style={{ marginBottom: 10 }}>{clientProblem}</div>}
      <div className="field">
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          <span>Automation is enabled</span>
        </label>
        <span className="sub">Disabled rules stay in the list and can still be tested with Run now.</span>
      </div>
    </Modal>
  );
}
