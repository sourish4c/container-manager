import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

/** Creates the app temp root on the data volume (not the container /tmp tmpfs) with private permissions. */
export function tempRoot(): string {
  fs.mkdirSync(config.tmpDir, { recursive: true, mode: 0o700 });
  return config.tmpDir;
}

/** Create a private temporary directory under the data volume. */
export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(tempRoot(), prefix));
}

/** Remove leftover temp directories older than maxAgeMs (for example after a hard crash). */
export function pruneTempRoot(maxAgeMs = 24 * 3600_000, now = Date.now()): number {
  const root = config.tmpDir;
  if (!fs.existsSync(root)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const p = path.join(root, entry.name);
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (now - st.mtimeMs <= maxAgeMs) continue;
      fs.rmSync(p, { recursive: true, force: true });
      removed++;
    } catch { /* another worker may have removed it */ }
  }
  return removed;
}
