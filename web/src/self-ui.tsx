import { copyText, Icon, Modal, useToast } from './ui';
import { SELF_CODE, SELF_MESSAGE, SELF_TITLE, SELF_UPGRADE_ALT, SELF_UPGRADE_COMMAND } from './self';

export function SelfBadge({ label = 'This instance', title = 'This is the Container Manager instance you are using' }: { label?: string; title?: string }) {
  return <span className="badge accent self-badge" title={title} aria-label={title}>{label}</span>;
}

export function SelfNotice({ id, compact = false }: { id?: string; compact?: boolean }) {
  const toast = useToast();
  const copy = async () => { const ok = await copyText(SELF_UPGRADE_COMMAND); toast(ok ? 'Upgrade command copied' : 'Copy failed — select the command manually'); };
  return (
    <div className="self-note" id={id} role="note" aria-label="Self-update blocked">
      <div className="self-note-head">
        <Icon n="shield" s={15} />
        <strong>{SELF_TITLE}</strong>
        <span className="badge plain mono">HTTP 409 · {SELF_CODE}</span>
      </div>
      <div className="self-note-body">
        <div><strong>This is Container Manager’s own container.</strong> {SELF_MESSAGE}</div>
        {!compact && <div className="sub">Stopping this container interrupts the update before the replacement starts. The update-available badge stays visible so you know an upgrade is waiting.</div>}
        <div className="self-command">
          <code className="mono">{SELF_UPGRADE_COMMAND}</code>
          <button type="button" className="btn sm" onClick={() => void copy()} aria-label="Copy the upgrade command"><Icon n="copy" s={12} />Copy</button>
        </div>
        <div className="sub">Source checkout? Run <span className="mono">{SELF_UPGRADE_ALT}</span> on the host instead.</div>
      </div>
    </div>
  );
}

export function SelfBlockedModal({ onClose, action = 'update' }: { onClose: () => void; action?: string }) {
  const toast = useToast();
  const copy = async () => { const ok = await copyText(SELF_UPGRADE_COMMAND); toast(ok ? 'Upgrade command copied' : 'Copy failed — select the command manually'); };
  const apiText = '{"error":"Container Manager cannot manage its own container from inside itself...","code":"' + SELF_CODE + '"}';
  return (
    <Modal title={SELF_TITLE} onClose={onClose} footer={<><button type="button" className="btn" onClick={onClose}>Close</button><button type="button" className="btn primary" onClick={() => void copy()}>Copy upgrade command</button></>}>
      <div className="self-note-head" style={{ marginBottom: 10 }}>
        <Icon n="shield" s={16} />
        <strong>This is Container Manager’s own container</strong>
        <span className="badge plain mono">HTTP 409 · {SELF_CODE}</span>
      </div>
      <p style={{ margin: '0 0 10px' }}>It cannot {action === 'update' ? 'update' : 'manage'} itself while it is the process performing the action. Stopping it now would stop this page and leave the old container stopped before the new one starts.</p>
      <p style={{ margin: '0 0 8px' }}>Upgrade it from the host outside Container Manager:</p>
      <div className="self-command" style={{ marginBottom: 8 }}>
        <code className="mono">{SELF_UPGRADE_COMMAND}</code>
        <button type="button" className="btn sm" onClick={() => void copy()}><Icon n="copy" s={12} />Copy</button>
      </div>
      <p className="sub" style={{ margin: '0 0 10px' }}>In a source checkout, run <span className="mono">{SELF_UPGRADE_ALT}</span> on the host instead.</p>
      <div className="self-api mono"><b>API response · 409 Conflict</b><br />{apiText}</div>
    </Modal>
  );
}
