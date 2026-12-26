import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from './api';
import { ALERT_TYPES } from './rules';
import { ago, Icon, Modal, useConfirm, useToast } from './ui';

import type { WebhookFormat, WebhookItem, WebhooksResponse } from './types';
const FORMAT_LABELS: Record<WebhookFormat, { label: string; hint: string; needsTemplate: boolean }> = {
  custom: { label: 'Custom JSON', hint: 'Any URL that accepts a JSON POST. The payload is your template.', needsTemplate: true },
  slack: { label: 'Slack compatible', hint: 'Slack attachments format, also accepted by Mattermost and Rocket.Chat incoming webhooks.', needsTemplate: false },
  discord: { label: 'Discord', hint: 'Discord channel webhook URL (Channel settings > Integrations > Webhooks).', needsTemplate: false },
  ntfy: { label: 'ntfy', hint: 'Topic URL, for example https://ntfy.sh/my-alerts or http://ntfy.lan/alerts.', needsTemplate: false },
  gotify: { label: 'Gotify', hint: 'Message URL including the token, for example https://gotify.lan/message?token=xxx.', needsTemplate: false },
};

interface Draft {
  id: string | null;
  name: string;
  url: string;
  format: WebhookFormat;
  template: string;
  rules: string[];
  digest: boolean;
  enabled: boolean;
  headers: string;
  clearHeaders: boolean;
}

const emptyDraft = (template: string): Draft => ({
  id: null, name: '', url: '', format: 'custom', template,
  rules: ALERT_TYPES.filter(([k]) => k !== 'recovered').map(([k]) => k), digest: false, enabled: true, headers: '', clearHeaders: false,
});

const draftOf = (w: WebhookItem, template: string): Draft => ({
  id: w.id, name: w.name, url: '', format: w.format, template: w.template || template,
  rules: w.rules, digest: w.digest, enabled: w.enabled, headers: '', clearHeaders: false,
});

export function WebhooksCard() {
  const q = useQuery({ queryKey: ['webhooks'], queryFn: () => api<WebhooksResponse>('/api/webhooks'), staleTime: 30_000 });
  const qc = useQueryClient(); const toast = useToast(); const confirm = useConfirm();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [err, setErr] = useState('');

  const invalidate = () => void qc.invalidateQueries({ queryKey: ['webhooks'] });
  const save = useMutation({
    mutationFn: (d: Draft) => {
      const body = {
        name: d.name, url: d.url || undefined, format: d.format, template: d.format === 'custom' ? d.template : '',
        rules: d.rules, digest: d.digest, enabled: d.enabled,
        headers: d.clearHeaders ? '' : d.headers || undefined,
      };
      return d.id ? api<WebhookItem>(`/api/webhooks/${d.id}`, { method: 'PUT', body }) : api<WebhookItem>('/api/webhooks', { method: 'POST', body });
    },
    onSuccess: w => { invalidate(); setDraft(null); setErr(''); toast(draft?.id ? `${w.name} saved` : `${w.name} added`); },
    onError: (e: Error) => setErr(e.message),
  });
  const test = useMutation({
    mutationFn: (w: WebhookItem) => api(`/api/webhooks/${w.id}/test`, { method: 'POST' }),
    onSuccess: (_r, w) => { invalidate(); toast(`Test sent to ${w.name}`); },
    onError: (e: Error) => { invalidate(); toast(`Test failed: ${e.message}`); },
  });
  const remove = useMutation({
    mutationFn: (w: WebhookItem) => api(`/api/webhooks/${w.id}`, { method: 'DELETE' }),
    onSuccess: (_r, w) => { invalidate(); toast(`${w.name} removed`); },
    onError: (e: Error) => toast(e.message),
  });

  const onDelete = async (w: WebhookItem) => {
    const ok = await confirm({
      title: 'Remove webhook', danger: true, ok: 'Remove',
      body: <>Stop sending notifications to <b>{w.name}</b>? The stored URL and headers are deleted.</>,
    });
    if (ok) remove.mutate(w);
  };

  const list = q.data?.items ?? [];
  const max = q.data?.max ?? 2;
  const toggleRule = (d: Draft, key: string) =>
    setDraft({ ...d, rules: d.rules.includes(key) ? d.rules.filter(r => r !== key) : [...d.rules, key] });
  const fmt = draft ? FORMAT_LABELS[draft.format] : null;

  return (
    <div className="card">
      <div className="card-h"><h2>Webhooks</h2><div className="spacer" />
        {!q.isError && <span className="badge plain">{list.length} of {max}</span>}
        <button className="btn sm" disabled={list.length >= max} onClick={() => { setErr(''); setDraft(emptyDraft(q.data?.defaultTemplate ?? '')); }}><Icon n="plus" s={13} />Add webhook</button>
      </div>
      {q.isError ? <div className="card-b"><div className="err" role="alert">Could not load webhooks: {(q.error as Error | null)?.message ?? 'request failed'} <button className="btn sm" style={{ marginLeft: 8 }} onClick={() => void q.refetch()}>Try again</button></div></div>
        : !list.length ? <div className="card-b"><div className="sub">Send the same alerts to another endpoint, besides Slack: a monitoring platform, a chat channel or your own service. Each webhook can choose the alert types it receives and, with a custom payload, the exact JSON it gets.</div></div> : (
        <div className="wh-list">
          {list.map(w => {
            const receives = ALERT_TYPES.filter(([k]) => w.rules.includes(k)).map(([, label]) => label);
            const paused = w.pausedUntil !== null && w.pausedUntil > Date.now();
            const status = paused
              ? <span className="badge amber" title={`${w.lastError ?? 'repeated failures'} — paused until ${new Date(w.pausedUntil!).toTimeString().slice(0, 5)}`}>paused</span>
              : w.lastError ? <span className="badge red" title={w.lastError}>failed{w.failCount > 1 ? ` (${w.failCount})` : ''}</span>
                : w.lastSentAt ? <span className="sub">sent {ago(w.lastSentAt)}</span> : <span className="sub">never sent</span>;
            return (
              <div key={w.id} className="wh-row">
                <div className="wh-main">
                  <div className="wh-title">{w.name}{!w.enabled && <span className="badge gray">off</span>}{status}</div>
                  <div className="sub mono wh-hint" title={w.urlHint}>{w.urlHint}</div>
                  <div className="sub">{FORMAT_LABELS[w.format]?.label ?? w.format} · receives {receives.length ? receives.join(', ') : 'nothing'}{w.digest ? `${receives.length ? ', ' : ''}the daily digest` : ''}</div>
                </div>
                <div className="wh-actions">
                  <button className="btn sm" disabled={test.isPending} onClick={() => test.mutate(w)}>Test</button>
                  <button className="btn sm" onClick={() => { setErr(''); setDraft(draftOf(w, q.data?.defaultTemplate ?? '')); }}>Edit</button>
                  <button className="btn sm" onClick={() => void onDelete(w)}>Remove</button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {draft && (
        <Modal title={draft.id ? `Edit ${draft.name}` : 'Add webhook'} onClose={() => setDraft(null)}>
          <div className="field"><label htmlFor="wh-name">Name</label>
            <input id="wh-name" className="input" value={draft.name} placeholder="Grafana" onChange={e => setDraft({ ...draft, name: e.target.value })} /></div>
          <div className="field"><label htmlFor="wh-url">URL</label>
            <input id="wh-url" className="input mono" value={draft.url} placeholder={draft.id ? 'Leave blank to keep the stored URL' : 'https://example.com/hook'} onChange={e => setDraft({ ...draft, url: e.target.value })} />
            <span className="sub">{fmt?.hint}</span></div>
          <div className="field"><label htmlFor="wh-format">Format</label>
            <select id="wh-format" className="input" value={draft.format} onChange={e => setDraft({ ...draft, format: e.target.value as WebhookFormat })}>
              {(q.data?.formats ?? (Object.keys(FORMAT_LABELS) as WebhookFormat[])).map(f => <option key={f} value={f}>{FORMAT_LABELS[f].label}</option>)}
            </select></div>
          <div className="field"><label>Alert types to send</label>
            <div className="check-list">
              {ALERT_TYPES.map(([k, label]) => (
                <label key={k}><input type="checkbox" checked={draft.rules.includes(k)} onChange={() => toggleRule(draft, k)} />{label}</label>
              ))}
              <label><input type="checkbox" checked={draft.digest} onChange={() => setDraft({ ...draft, digest: !draft.digest })} />Daily update digest</label>
            </div></div>
          <div className="field"><label htmlFor="wh-headers">Extra headers <span className="muted">(one "Name: value" per line, optional)</span></label>
            <textarea id="wh-headers" className="input mono" rows={2} disabled={draft.clearHeaders} value={draft.headers} placeholder={draft.id && !draft.clearHeaders ? 'Leave blank to keep the stored headers' : 'Authorization: Bearer ...'} onChange={e => setDraft({ ...draft, headers: e.target.value })} />
            {draft.id && <label className="row" style={{ gap: 6, marginTop: 4 }}><input type="checkbox" checked={draft.clearHeaders} onChange={e => setDraft({ ...draft, clearHeaders: e.target.checked, headers: '' })} />Remove the stored headers</label>}</div>
          {fmt?.needsTemplate && <div className="field"><label htmlFor="wh-template">Payload template (JSON)</label>
            <textarea id="wh-template" className="input mono" rows={10} value={draft.template} onChange={e => setDraft({ ...draft, template: e.target.value })} />
            <span className="sub">Placeholders are filled in as escaped JSON string values: {'{{title}}'}, {'{{summary}}'}, {'{{severity}}'}, {'{{event}}'}, {'{{host}}'}, {'{{stack}}'}, {'{{target}}'}, {'{{type}}'}, {'{{logs}}'}, {'{{incident}}'}, {'{{incidentNumeric}}'}, {'{{timestamp}}'}, {'{{epoch}}'}, {'{{url}}'}.</span></div>}
          <div className="row" style={{ marginTop: 4 }}><label className="switch"><input type="checkbox" aria-label="Enable webhook" checked={draft.enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} /><i /></label><span>Enabled</span></div>
          {err && <div className="err" style={{ marginTop: 10 }}>{err}</div>}
          <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
            <button className="btn" onClick={() => setDraft(null)}>Cancel</button>
            <button className="btn primary" disabled={save.isPending} onClick={() => { setErr(''); save.mutate(draft); }}>{save.isPending ? 'Saving...' : draft.id ? 'Save' : 'Add webhook'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
