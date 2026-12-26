import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Icon, Modal, useConfirm } from './ui';
import type { Host } from './types';

// Mirrors --terminal-bg/--terminal-fg in styles.css: xterm needs plain values, not CSS variables.
const TERM_BG = '#141416', TERM_FG = '#f3f4f6';

export function ContainerTerminal({ containerId, containerName }: { containerId: string; containerName: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [shell, setShell] = useState<'/bin/sh' | '/bin/bash'>('/bin/sh');
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!containerRef.current) return;
    let active = true;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 13,
      theme: {
        background: TERM_BG,
        foreground: TERM_FG,
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    fitAddon.fit();
    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const loc = window.location;
    const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${loc.host}/api/containers/${encodeURIComponent(containerId)}/terminal?cols=${term.cols}&rows=${term.rows}&shell=${shell}`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onopen = () => {
      if (!active) return;
      setStatus('connected');
      term.focus();
    };

    ws.onmessage = (ev) => {
      if (!active) return;
      if (typeof ev.data === 'string') {
        term.write(ev.data);
      } else {
        term.write(new Uint8Array(ev.data));
      }
    };

    ws.onclose = () => {
      if (!active) return;
      setStatus('disconnected');
      term.write('\r\n\x1b[33mSession disconnected.\x1b[0m\r\n');
    };

    ws.onerror = () => {
      if (!active) return;
      setStatus('disconnected');
    };

    term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    });

    const handleResize = () => {
      try {
        fitAddon.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch { /* ignore */ }
    };

    window.addEventListener('resize', handleResize);
    const ro = new ResizeObserver(() => handleResize());
    ro.observe(containerRef.current);

    return () => {
      active = false;
      window.removeEventListener('resize', handleResize);
      ro.disconnect();
      ws.close();
      term.dispose();
    };
  }, [containerId, shell, nonce]);

  const reconnect = () => {
    setStatus('connecting');
    setNonce(n => n + 1);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 400 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span className="sub">Shell:</span>
          <select
            className="input sm"
            aria-label="Shell"
            style={{ width: 110 }}
            value={shell}
            onChange={e => setShell(e.target.value as any)}
          >
            <option value="/bin/sh">/bin/sh</option>
            <option value="/bin/bash">/bin/bash</option>
          </select>
          <span className={`badge ${status === 'connected' ? 'green' : status === 'connecting' ? 'amber' : 'gray'}`}>
            {status}
          </span>
        </div>
        <button className="btn sm" onClick={reconnect} disabled={status === 'connecting'}>
          <Icon n="restart" s={13} /> Reconnect
        </button>
      </div>

      <div
        ref={containerRef}
        style={{
          flex: 1,
          minHeight: 380,
          background: TERM_BG,
          borderRadius: 6,
          padding: 8,
          overflow: 'hidden',
        }}
      />
    </div>
  );
}

/**
 * A shell on the host itself (Docker host or Kubernetes node reached over SSH). Separate from
 * ContainerTerminal so the existing container terminal stays exactly as it is; the protocol is the
 * same (raw frames in, `{type:'resize'}` control frames out).
 */
export function HostTerminal({ hostId, hostName, user }: { hostId: string; hostName: string; user: string }) {
  const box = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!box.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 13,
      theme: { background: TERM_BG, foreground: TERM_FG },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current);
    fit.fit();
    fitRef.current = fit;
    setStatus('connecting');

    const loc = window.location;
    const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${loc.host}/api/hosts/${encodeURIComponent(hostId)}/terminal?cols=${term.cols}&rows=${term.rows}`);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onopen = () => { setStatus('connected'); term.focus(); };
    ws.onmessage = ev => { term.write(typeof ev.data === 'string' ? ev.data : new Uint8Array(ev.data)); };
    ws.onerror = () => setStatus('disconnected');
    ws.onclose = () => {
      setStatus('disconnected');
      term.write('\r\n\x1b[33mSession disconnected.\x1b[0m\r\n');
    };
    const input = term.onData(data => { if (ws.readyState === WebSocket.OPEN) ws.send(data); });
    const resize = () => {
      try {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      } catch { /* the container may be gone */ }
    };
    window.addEventListener('resize', resize);
    const ro = new ResizeObserver(resize);
    ro.observe(box.current);

    return () => {
      window.removeEventListener('resize', resize);
      ro.disconnect();
      input.dispose();
      ws.close();
      term.dispose();
    };
  }, [hostId, nonce]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span className="sub">Shell on <b>{hostName}</b> as <span className="mono">{user}</span>. Commands run for real, with the same rights as Docker on that machine.</span>
        <div className="row" style={{ gap: 8 }}>
          <span className={`badge ${status === 'connected' ? 'green' : status === 'connecting' ? 'amber' : 'gray'}`}>{status}</span>
          <button className="btn sm" onClick={() => setNonce(n => n + 1)} disabled={status === 'connecting'}><Icon n="restart" s={13} />Reconnect</button>
        </div>
      </div>
      <div ref={box} style={{ height: '58vh', minHeight: 320, background: TERM_BG, borderRadius: 6, padding: 8, overflow: 'hidden' }} />
    </div>
  );
}

/** The "Cli" button on a host: confirm, then a modal shell. Disabled for kubeconfig-only clusters. */
export function HostCliButton({ host }: { host: Host }) {
  const [open, setOpen] = useState(false);
  const confirm = useConfirm();
  const ssh = host.connType === 'ssh';
  const tip = !ssh
    ? 'This cluster is reached through a kubeconfig, not SSH, so there is no host shell'
    : host.status === 'offline' ? `Open a shell on ${host.name} (the host is offline, so the connection may fail)` : `Open a shell on ${host.name} as ${host.sshUser}`;
  return (
    <>
      <button
        className="btn"
        disabled={!ssh}
        title={tip}
        aria-label={`Open a CLI on ${host.name}`}
        onClick={async () => {
          if (await confirm({
            title: 'Open a host shell',
            ok: 'Open shell',
            body: <>Run commands on <b>{host.name}</b> as <b>{host.sshUser}</b>? The shell has the same rights as Docker on that machine, so anything you type takes effect immediately.</>,
          })) setOpen(true);
        }}
      ><Icon n="cli" s={14} />Cli</button>
      {open && (
        <div onClick={e => e.stopPropagation()}>
          <Modal wide title={`Shell: ${host.name}`} onClose={() => setOpen(false)} footer={<button className="btn" onClick={() => setOpen(false)}>Close</button>}>
            <HostTerminal hostId={host.id} hostName={host.name} user={host.sshUser} />
          </Modal>
        </div>
      )}
    </>
  );
}
