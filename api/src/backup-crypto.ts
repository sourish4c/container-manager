/** Streaming AES-256-GCM encryption for snapshot archives. Format: magic(5) + iv(12) + ciphertext + tag(16). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createHash } from 'node:crypto';

export const MAGIC = Buffer.from('CMBK1', 'ascii');
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER = MAGIC.length + IV_LEN;

class GcmEncrypt extends Transform {
  private cipher: crypto.CipherGCM;
  constructor(key: Buffer, iv: Buffer) { super(); this.cipher = crypto.createCipheriv('aes-256-gcm', key, iv); }
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null, data?: Buffer) => void) {
    try { cb(null, this.cipher.update(chunk)); } catch (e) { cb(e as Error); }
  }
  _flush(cb: (err?: Error | null, data?: Buffer) => void) {
    try { this.push(this.cipher.final()); this.push(this.cipher.getAuthTag()); cb(); } catch (e) { cb(e as Error); }
  }
}

export async function encryptFile(src: string, dest: string, key: Buffer): Promise<void> {
  if (key.length !== 32) throw new Error('Backup key must be 32 bytes.');
  const iv = crypto.randomBytes(IV_LEN);
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  out.write(Buffer.concat([MAGIC, iv]));
  try { await pipeline(fs.createReadStream(src), new GcmEncrypt(key, iv), out); }
  catch (e) { try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ } throw e; }
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

export async function isEncryptedFile(file: string): Promise<boolean> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const b = Buffer.alloc(MAGIC.length);
    const r = await fh.read(b, 0, b.length, 0);
    return r.bytesRead === b.length && b.equals(MAGIC);
  } finally { await fh.close(); }
}

export async function decryptFile(src: string, dest: string, key: Buffer): Promise<void> {
  if (key.length !== 32) throw new Error('Backup key must be 32 bytes.');
  const fh = await fs.promises.open(src, 'r');
  try {
    const st = await fh.stat();
    if (st.size < HEADER + TAG_LEN) throw new Error('Encrypted backup is truncated.');
    const header = Buffer.alloc(HEADER);
    const hr = await fh.read(header, 0, HEADER, 0);
    if (hr.bytesRead !== HEADER || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a Container Manager encrypted backup.');
    const iv = header.subarray(MAGIC.length);
    const tag = Buffer.alloc(TAG_LEN);
    await fh.read(tag, 0, TAG_LEN, st.size - TAG_LEN);
    if (st.size - HEADER - TAG_LEN < 0) throw new Error('Encrypted backup is truncated.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    try {
      await pipeline(fs.createReadStream(src, { start: HEADER, end: st.size - TAG_LEN - 1 }), decipher, fs.createWriteStream(dest, { mode: 0o600 }));
    } catch (e) {
      try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
      throw new Error('Backup decryption failed: the key is wrong or the archive was changed.');
    }
  } finally { await fh.close(); }
}
