import { CONTAINER_ID_RE, sq } from './util.js';

export const SHELLS = ['/bin/sh', '/bin/bash'] as const;
export type Shell = typeof SHELLS[number];

export const pickShell = (v: unknown): Shell => (v === '/bin/bash' ? '/bin/bash' : '/bin/sh');

/** Terminal size from the query string or a resize message: whole numbers from 1 to 500, otherwise the fallback. */
export function clampSize(v: unknown, fallback: number): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 500) : fallback;
}

/** The command that opens a shell in a container. Throws on an id that is not a Docker container id. */
export function terminalCommand(containerId: string, shell: Shell): string {
  if (!CONTAINER_ID_RE.test(containerId)) throw new Error('Invalid container id');
  return `docker exec -it ${sq(containerId)} ${shell}`;
}

/**
 * The command that opens the SSH user's login shell on a host itself (not in a container). A login
 * shell so PATH and the profile match what the user gets when they SSH in; bash when installed, sh
 * otherwise. Fixed text, no interpolation, so nothing user-supplied reaches the remote shell.
 */
export function hostShellCommand(): string {
  return "sh -lc 'command -v bash >/dev/null 2>&1 && exec bash -l || exec sh -l'";
}

export interface SessionAudit {
  /** Call once the shell really exists, never before the channel is up. */
  onOpen(): void;
  /** Call when the session ends, with how it ended: `exit 0`, `window closed`. */
  onClose(how: string): void;
}

/**
 * Audit lines for an interactive session, a container terminal or a host shell: an `opened` line once
 * the shell exists, then exactly one close. A session closed before the shell was ready writes a single
 * `not opened` line instead, so an `opened` entry always has a matching close and a close never
 * appears on its own. Both paths can call `onClose`; only the first one counts.
 */
export function sessionAudit(log: (text: string) => void, labels: { opened: string; aborted: string }): SessionAudit {
  let opened = false;
  let done = false;
  return {
    onOpen() {
      if (opened || done) return;
      opened = true;
      log(labels.opened);
    },
    onClose(how: string) {
      if (done) return;
      done = true;
      log(opened ? `closed (${how})` : `${labels.aborted} (${how})`);
    },
  };
}

/** A resize control message from the browser, or null when the frame is ordinary keyboard input. */
export function parseResize(raw: string): { cols: number; rows: number } | null {
  if (!raw.startsWith('{') || !raw.endsWith('}')) return null;
  try {
    const m = JSON.parse(raw) as { type?: unknown; cols?: unknown; rows?: unknown };
    if (m.type !== 'resize') return null;
    return { cols: clampSize(m.cols, 80), rows: clampSize(m.rows, 24) };
  } catch { return null; }
}
