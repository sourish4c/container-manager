import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { encrypt } from '../src/crypto.js';
import { applyPendingRestore, BackupError, dailyBackup, listBackups, stageRestore, validateBackup, writeBackup } from '../src/backup.js';

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bk-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
beforeAll(() => { config.encryptionKey = 'test-key-one'; });

const seed = (dir: string, name = 'cm.sqlite') => {
  const db = openDb(path.join(dir, name));
  db.prepare("INSERT INTO hosts(id, name, address, ssh_user, secret_enc, created_at) VALUES('h1','alpha','1.2.3.4','root', ?, 1)").run(encrypt('pw'));
  return db;
};

describe('backup', () => {
  it('writes a consistent copy that validates and holds the data', async () => {
    const d = tmp(); const db = seed(d);
    const out = path.join(d, 'copy.sqlite');
    await writeBackup(db, out);
    expect(() => validateBackup(out)).not.toThrow();
    const copy = openDb(out);
    expect((copy.prepare('SELECT name FROM hosts').get() as { name: string }).name).toBe('alpha');
  });

  it('rejects junk, wrong databases and files made with another key', async () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'a.sqlite'), 'hello world, definitely not sqlite');
    expect(() => validateBackup(path.join(d, 'a.sqlite'))).toThrow(/Not a SQLite/);
    const Database = (await import('better-sqlite3')).default;
    const other = new Database(path.join(d, 'b.sqlite')); other.exec('CREATE TABLE t(x)'); other.close();
    expect(() => validateBackup(path.join(d, 'b.sqlite'))).toThrow(/missing tables/);
    // A secret that this installation's key cannot open (what a backup from another install looks like).
    const db = seed(d); db.prepare("UPDATE hosts SET secret_enc = 'v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA==.AAAA'").run();
    const f = path.join(d, 'c.sqlite'); await writeBackup(db, f);
    expect(() => validateBackup(f)).toThrow(/different encryption key/);
  });

  it('stages a restore, keeps a safety copy, and swaps it in on next start', async () => {
    const d = tmp(); const live = seed(d);
    const src = tmp(); const other = seed(src, 'x.sqlite');
    other.prepare("UPDATE hosts SET name = 'restored'").run();
    const f = path.join(src, 'up.sqlite'); await writeBackup(other, f);
    const r = await stageRestore(live, d, fs.readFileSync(f));
    expect(fs.existsSync(path.join(d, 'backups', r.safetyCopy))).toBe(true);
    expect(fs.readdirSync(d).filter(n => n.includes('probe'))).toEqual([]);
    live.close();
    expect(applyPendingRestore(d)).toBe(true);
    expect(applyPendingRestore(d)).toBe(false);
    const after = openDb(path.join(d, 'cm.sqlite'));
    expect((after.prepare('SELECT name FROM hosts').get() as { name: string }).name).toBe('restored');
  });

  it('refuses a bad upload without touching the live database', async () => {
    const d = tmp(); const live = seed(d);
    await expect(stageRestore(live, d, Buffer.from('nope'))).rejects.toBeInstanceOf(BackupError);
    await expect(stageRestore(live, d, Buffer.alloc(0))).rejects.toBeInstanceOf(BackupError);
    expect(fs.existsSync(path.join(d, 'restore.pending.sqlite'))).toBe(false);
    expect(applyPendingRestore(d)).toBe(false);
  });

  it('daily backup writes once per day and keeps seven', async () => {
    const d = tmp(); const db = seed(d);
    for (let i = 1; i <= 9; i++) await dailyBackup(db, d, new Date(2026, 0, i, 12));
    expect(await dailyBackup(db, d, new Date(2026, 0, 9, 18))).toBeNull();
    const names = listBackups(d).map(b => b.name).sort();
    expect(names).toHaveLength(7);
    expect(names[0]).toBe('cm-2026-01-03.sqlite');
  });
});
