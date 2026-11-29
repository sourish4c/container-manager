import crypto from 'node:crypto';
import { config } from './config.js';

// AES-256-GCM. Key is derived from CM_ENCRYPTION_KEY with scrypt (fixed salt: the key itself is the secret).
let key: Buffer | null = null;
function getKey(): Buffer {
  if (!key) {
    if (!config.encryptionKey) throw new Error('CM_ENCRYPTION_KEY not set');
    key = crypto.scryptSync(config.encryptionKey, 'container-manager/v1', 32);
  }
  return key;
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}

export function decrypt(blob: string): string {
  const [v, iv, tag, data] = blob.split('.');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('bad ciphertext');
  const d = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}
