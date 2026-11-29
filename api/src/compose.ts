import crypto from 'node:crypto';
import * as dk from './docker.js';
import type { SshSession } from './ssh.js';
import { sq } from './util.js';

export const MAX_COMPOSE_BYTES = 256 * 1024;

export class ComposeError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export interface ComposeFile { path: string; content: string; hash: string; size: number; writable: boolean }
export interface StackFiles { workingDir: string; files: string[]; compose: string }

/** Compose paths come from the project's own labels. They are the only paths the editor may touch. */
export function parseStackFiles(rows: { working_dir: string | null; config_files: string | null }[], composeBinary: string | null): StackFiles {
  const wd = rows.find(r => r.working_dir)?.working_dir;
  const files = (rows.find(r => r.config_files)?.config_files ?? '').split(',').map(f => f.trim()).filter(Boolean);
  if (!wd || !files.length) throw new ComposeError('Compose working dir and config files are unknown for this stack (labels missing).', 409);
  if ([wd, ...files].some(p => /[\n\0]/.test(p) || !p.startsWith('/'))) throw new ComposeError('Unsupported compose path.', 409);
  if (!composeBinary) throw new ComposeError('docker compose is not installed on this host.', 409);
  return { workingDir: wd, files, compose: dk.composeCmd(composeBinary) };
}

export function checkContent(content: unknown): string {
  if (typeof content !== 'string') throw new ComposeError('Content must be text.');
  if (content.includes('\0')) throw new ComposeError('Content contains a NUL byte.');
  if (Buffer.byteLength(content) > MAX_COMPOSE_BYTES) throw new ComposeError(`File is larger than ${MAX_COMPOSE_BYTES / 1024} KB.`, 413);
  return content.endsWith('\n') || content === '' ? content : `${content}\n`;
}

export const sha256 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

export async function readFiles(s: SshSession, files: string[]): Promise<ComposeFile[]> {
  const out: ComposeFile[] = [];
  for (const path of files) {
    const r = await s.exec(`f=${sq(path)}; [ -r "$f" ] || { echo "unreadable"; exit 0; }; echo "size=$(wc -c < "$f")"; if [ -w "$f" ]; then echo writable=1; else echo writable=0; fi; echo ---; cat "$f"`, 20000);
    const [head, ...rest] = r.stdout.split('\n---\n');
    if (head?.trim() === 'unreadable') throw new ComposeError(`Compose file is not readable by the SSH user: ${path}`, 409);
    const size = Number(/size=(\d+)/.exec(head ?? '')?.[1] ?? 0);
    if (size > MAX_COMPOSE_BYTES) throw new ComposeError(`${path} is larger than ${MAX_COMPOSE_BYTES / 1024} KB, edit it on the host.`, 413);
    const content = rest.join('\n---\n');
    out.push({ path, content, hash: sha256(content), size, writable: /writable=1/.test(head ?? '') });
  }
  return out;
}

export type SaveMode = 'validate' | 'save' | 'redeploy';

export interface SaveResult { message: string; redeployed: boolean; backup?: string }

const rand = () => crypto.randomBytes(5).toString('hex');
const tail = (r: { stdout: string; stderr: string }, n = 900) => `${r.stdout}${r.stderr}`.trim().slice(-n);

/**
 * Safe edit of one compose file:
 *  1. refuse if the file changed on the host since it was loaded (hash check)
 *  2. write the candidate beside the original and validate with `compose config -q`
 *  3. keep one backup (<file>.cm-bak), replace the content in place (owner and mode stay)
 *  4. optionally `compose up -d`; if that fails, restore the backup and bring the old config back up
 */
export async function saveFile(s: SshSession, sf: StackFiles, stack: string, path: string, content: string, expectedHash: string, mode: SaveMode,
  hooks: { beforeRedeploy: () => void; redeploying?: () => void; log: (msg: string) => void }): Promise<SaveResult> {
  if (!sf.files.includes(path)) throw new ComposeError('That file does not belong to this stack.', 403);
  const text = checkContent(content);
  const tmp = `${path}.cm-tmp-${rand()}`;
  const bak = `${path}.cm-bak`;
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';

  const cur = await s.exec(`sha256sum < ${sq(path)} | cut -d' ' -f1; [ -w ${sq(path)} ] && echo w; [ -w ${sq(dir)} ] && echo d`, 20000);
  const [curHash, ...flags] = cur.stdout.trim().split('\n');
  if (curHash !== expectedHash) throw new ComposeError('The file changed on the host after you opened it. Reload it and apply your edit again.', 409);
  if (mode !== 'validate' && !flags.includes('w')) throw new ComposeError('The SSH user cannot write this file.', 409);
  if (!flags.includes('d')) throw new ComposeError('The SSH user cannot create files in the compose directory (needed to validate and keep a backup).', 409);

  const w = await s.exec(`cat > ${sq(tmp)} || exit 1; chmod --reference=${sq(path)} ${sq(tmp)} 2>/dev/null; exit 0`, 20000, text);
  if (w.code !== 0) throw new ComposeError(`Could not write a candidate file: ${tail(w, 300)}`, 500);
  const cleanup = () => s.exec(`rm -f ${sq(tmp)}`, 10000).catch(() => undefined);
  const withTmp = sf.files.map(f => (f === path ? tmp : f));
  const base = (files: string[]) => `${sf.compose} -p ${sq(stack)} ${files.map(f => `-f ${sq(f)}`).join(' ')}`;
  try {
    const v = await s.exec(`cd ${sq(sf.workingDir)} && ${base(withTmp)} config -q 2>&1`, 60000);
    if (v.code !== 0) throw new ComposeError(`Invalid compose file: ${tail(v)}`, 422);
    if (mode === 'validate') return { message: 'Valid: docker compose config accepted the file.', redeployed: false };

    const b = await s.exec(`cp -p ${sq(path)} ${sq(bak)}`, 20000);
    if (b.code !== 0) throw new ComposeError(`Could not create a backup: ${tail(b, 300)}`, 500);
    const rep = await s.exec(`cat ${sq(tmp)} > ${sq(path)} && sha256sum < ${sq(path)} | cut -d' ' -f1`, 20000);
    if (rep.code !== 0 || rep.stdout.trim() !== sha256(text)) {
      await s.exec(`cat ${sq(bak)} > ${sq(path)}`, 20000).catch(() => undefined);
      throw new ComposeError('Writing the file failed; the original was restored.', 500);
    }
  } finally { await cleanup(); }

  hooks.log(`compose file ${path} edited (backup ${bak})`);
  if (mode === 'save') return { message: `Saved. A backup of the previous version is at ${bak}. Services keep running the old config until you redeploy.`, redeployed: false, backup: bak };

  hooks.beforeRedeploy();
  hooks.redeploying?.();
  const up = await s.exec(`cd ${sq(sf.workingDir)} && ${base(sf.files)} up -d 2>&1`, 600000);
  if (up.code === 0) return { message: 'Saved and redeployed (docker compose up -d).', redeployed: true, backup: bak };

  // Redeploy failed: put the old file back and try to bring the previous config up again.
  await s.exec(`cat ${sq(bak)} > ${sq(path)}`, 20000).catch(() => undefined);
  const heal = await s.exec(`cd ${sq(sf.workingDir)} && ${base(sf.files)} up -d 2>&1`, 600000).catch(() => null);
  throw new ComposeError(`Redeploy failed, so the previous file was restored${heal?.code === 0 ? ' and the previous config was brought back up' : ' (bringing it back up also failed, check the stack)'}. Output: ${tail(up, 600)}`, 500);
}
