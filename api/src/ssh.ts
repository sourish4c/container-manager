import { Client, type ConnectConfig, type ClientChannel } from 'ssh2';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import { decrypt } from './crypto.js';
import type { DB } from './db.js';

export interface HostRow {
  id: string; name: string; address: string; ssh_port: number; ssh_user: string;
  auth_method: string; secret_enc: string | null; host_key: string | null;
  status: string; orchestrator: string; docker_version: string | null; compose_binary: string | null;
  consecutive_failures: number; next_poll_at: number | null; last_polled_at: number | null;
  last_error: string | null; host_cpu: number | null; host_mem: number | null; onboard_token_hash: string | null; onboard_cmd: string | null; tags: string; conn_type: string; kube_cmd: string | null; docker_root: string | null; disk_pct: number | null; disk_used: number | null; disk_total: number | null; disk_mount: string | null; docker_df: string | null; created_at: number;
}

export interface ExecResult { code: number; stdout: string; stderr: string }
export interface StreamHandle { close(): void }

let sharedKey: Buffer | null = null;
export function loadSharedKey(): Buffer {
  if (!sharedKey) {
    if (!fs.existsSync(config.sshKeyFile)) throw new Error(`SSH key not found at ${config.sshKeyFile}`);
    sharedKey = fs.readFileSync(config.sshKeyFile);
  }
  return sharedKey;
}

export function publicKey(): string | null {
  try { return fs.readFileSync(config.sshPubFile, 'utf8').trim(); } catch { return null; }
}

export interface Target {
  address: string; port: number; username: string;
  authMethod: 'sharedKey' | 'password'; password?: string;
  pinnedKey?: string | null; onKeySeen?: (fp: string) => void;
}

export function targetFromHost(h: HostRow): Target {
  return {
    address: h.address, port: h.ssh_port, username: h.ssh_user,
    authMethod: h.auth_method === 'password' ? 'password' : 'sharedKey',
    password: h.auth_method === 'password' && h.secret_enc ? decrypt(h.secret_enc) : undefined,
    pinnedKey: h.host_key,
  };
}

export class SshSession {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  constructor(private target: Target) {}

  private connect(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<Client>((resolve, reject) => {
      const c = new Client();
      const t = this.target;
      let mismatch = false;
      const cfg: ConnectConfig = {
        host: t.address, port: t.port, username: t.username,
        readyTimeout: 10000, keepaliveInterval: 15000, keepaliveCountMax: 3,
        hostHash: 'sha256',
        hostVerifier: (fp: string) => {
          if (t.pinnedKey && t.pinnedKey !== fp) { mismatch = true; return false; }
          if (!t.pinnedKey) { t.pinnedKey = fp; t.onKeySeen?.(fp); }
          return true;
        },
      };
      if (t.authMethod === 'password') cfg.password = t.password;
      else cfg.privateKey = loadSharedKey();
      const fail = (e: Error) => { this.connecting = null; c.destroy(); reject(mismatch ? new Error('SSH host key changed: it does not match the pinned key. If the host was rebuilt, reset its host key on the host page.') : e); };
      c.once('ready', () => { this.client = c; this.connecting = null; resolve(c); });
      c.once('error', fail);
      c.on('close', () => { if (this.client === c) this.client = null; });
      c.on('error', () => { /* handled via close */ });
      try { c.connect(cfg); } catch (e) { fail(e as Error); }
    });
    return this.connecting;
  }

  async exec(cmd: string, timeoutMs = 30000, input?: string): Promise<ExecResult> {
    const c = await this.connect();
    return new Promise<ExecResult>((resolve, reject) => {
      c.exec(cmd, (err, ch) => {
        if (err) return reject(err);
        let stdout = '', stderr = '';
        const timer = setTimeout(() => { ch.close(); reject(new Error(`command timed out after ${timeoutMs}ms`)); }, timeoutMs);
        ch.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
        ch.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
        ch.on('close', (code: number | null) => { clearTimeout(timer); resolve({ code: code ?? 0, stdout, stderr }); });
        if (input !== undefined) ch.end(input); // stdin: file content and scripts never travel on the command line
      });
    });
  }

  async stream(cmd: string, onData: (chunk: string) => void, onClose: (code: number | null, err?: Error) => void, input?: string): Promise<StreamHandle> {
    let c: Client;
    try { c = await this.connect(); } catch (e) { onClose(null, e as Error); return { close() {} }; }
    return new Promise<StreamHandle>((resolve) => {
      c.exec(cmd, (err, ch: ClientChannel) => {
        if (err) { onClose(null, err); return resolve({ close() {} }); }
        ch.on('data', (d: Buffer) => onData(d.toString('utf8')));
        ch.stderr.on('data', (d: Buffer) => onData(d.toString('utf8')));
        ch.on('close', (code: number | null) => onClose(code));
        if (input !== undefined) ch.end(input);
        resolve({ close: () => { try { ch.close(); } catch { /* ignore */ } } });
      });
    });
  }

  /** Like stream(), but hands over raw bytes (for downloads). */
  async streamBinary(cmd: string, onData: (chunk: Buffer) => void, onClose: (code: number | null, err?: Error) => void): Promise<StreamHandle> {
    let c: Client;
    try { c = await this.connect(); } catch (e) { onClose(null, e as Error); return { close() {} }; }
    return new Promise<StreamHandle>((resolve) => {
      c.exec(cmd, (err, ch: ClientChannel) => {
        if (err) { onClose(null, err); return resolve({ close() {} }); }
        ch.on('data', (d: Buffer) => onData(d));
        ch.stderr.on('data', () => undefined);
        ch.on('close', (code: number | null) => onClose(code));
        resolve({ close: () => { try { ch.close(); } catch { /* ignore */ } } });
      });
    });
  }

  /** Upload a local file to the host over SFTP, creating parent directories first. Used by restore/import. */
  async putFile(localPath: string, remotePath: string): Promise<void> {
    const c = await this.connect();
    const sftp = await new Promise<any>((resolve, reject) => c.sftp((err, s) => err ? reject(err) : resolve(s)));
    const stat = (p: string) => new Promise<any>((resolve, reject) => sftp.stat(p, (err: Error | null, st: any) => err ? reject(err) : resolve(st)));
    const mkdir = (p: string) => new Promise<void>((resolve, reject) => sftp.mkdir(p, (err: Error | null) => err ? reject(err) : resolve()));
    const dir = path.posix.dirname(remotePath);
    const parts = dir.replace(/^\/+/, '').split('/').filter(Boolean);
    let cur = dir.startsWith('/') ? '' : '';
    for (const part of parts) {
      cur += `/${part}`;
      try { await stat(cur); }
      catch { try { await mkdir(cur); } catch (e) { try { await stat(cur); } catch { throw e; } } }
    }
    try { await stat(remotePath); } catch { /* target does not exist yet */ }
    const ws = sftp.createWriteStream(remotePath, { mode: 0o600 });
    await pipeline(fs.createReadStream(localPath), ws);
  }

  async execPty(
    cmd: string,
    opts: { rows?: number; cols?: number },
    onData: (data: Buffer | string) => void,
    onClose: (code: number | null) => void,
  ): Promise<{ channel: ClientChannel; close: () => void }> {
    const c = await this.connect();
    return new Promise((resolve, reject) => {
      c.exec(
        cmd,
        {
          pty: {
            rows: opts.rows ?? 24,
            cols: opts.cols ?? 80,
            term: 'xterm-256color',
          },
        },
        (err, ch: ClientChannel) => {
          if (err) return reject(err);
          ch.on('data', (d: Buffer) => onData(d));
          ch.stderr?.on('data', (d: Buffer) => onData(d));
          ch.on('close', (code: number | null) => onClose(code));
          resolve({
            channel: ch,
            close: () => {
              try { ch.close(); } catch { /* ignore */ }
            },
          });
        },
      );
    });
  }

  close(): void {
    this.client?.end();
    this.client = null;
  }
}

export class SshPool {
  private sessions = new Map<string, SshSession>();
  constructor(private db: DB) {}

  get(h: HostRow): SshSession {
    let s = this.sessions.get(h.id);
    if (!s) {
      const t = targetFromHost(h);
      t.onKeySeen = fp => this.db.prepare('UPDATE hosts SET host_key = ? WHERE id = ?').run(fp, h.id);
      s = new SshSession(t);
      this.sessions.set(h.id, s);
    }
    return s;
  }

  drop(id: string): void {
    this.sessions.get(id)?.close();
    this.sessions.delete(id);
  }

  closeAll(): void { for (const id of [...this.sessions.keys()]) this.drop(id); }
}
