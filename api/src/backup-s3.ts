/** Minimal S3-compatible target client: hand-written SigV4 + fetch, no SDK. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolvedHostProblem } from './network-guard.js';

export interface S3Config {
  endpoint: string; region: string; bucket: string; prefix?: string; accessKeyId: string; secretAccessKey: string;
  sessionToken?: string; pathStyle?: boolean;
}

export const sha256Hex = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex');
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encKey = (key: string) => key.split('/').map(enc).join('/');

/** Canonical request and string-to-sign from the AWS SigV4 specification (tested against known vectors). */
export function canonicalRequest(method: string, canonicalUri: string, canonicalQuery: string, headers: Record<string, string>, signedHeaders: string[], payloadHash: string): string {
  return [method.toUpperCase(), canonicalUri, canonicalQuery, ...signedHeaders.map(h => `${h}:${headers[h]?.trim() ?? ''}`), '', signedHeaders.join(';'), payloadHash].join('\n');
}
export function stringToSign(amzDate: string, scope: string, canonicalReq: string): string {
  return ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n');
}
export function signingKey(secret: string, date: string, region: string, service = 's3'): Buffer {
  const kDate = crypto.createHmac('sha256', `AWS4${secret}`).update(date).digest();
  const kRegion = crypto.createHmac('sha256', kDate).update(region).digest();
  const kService = crypto.createHmac('sha256', kRegion).update(service).digest();
  return crypto.createHmac('sha256', kService).update('aws4_request').digest();
}
export function signature(secret: string, date: string, region: string, sts: string): string {
  return crypto.createHmac('sha256', signingKey(secret, date, region)).update(sts).digest('hex');
}

export function targetUrl(cfg: S3Config, key = '', query = ''): { url: URL; canonicalUri: string; query: string } {
  const endpoint = new URL(cfg.endpoint);
  const basePath = endpoint.pathname.replace(/\/+$/, '');
  const pathStyle = cfg.pathStyle !== false;
  const prefix = (cfg.prefix ?? '').replace(/^\/+|\/+$/g, '');
  const object = [prefix, key].filter(Boolean).join('/');
  let host = endpoint.host;
  let pathname: string;
  if (pathStyle) pathname = `${basePath}/${enc(cfg.bucket)}${object ? `/${encKey(object)}` : ''}` || '/';
  else { host = `${cfg.bucket}.${endpoint.host}`; pathname = `${basePath}/${encKey(object)}` || '/'; }
  const url = new URL(`${endpoint.protocol}//${host}${pathname}${query ? `?${query}` : ''}`);
  return { url, canonicalUri: pathname || '/', query };
}

export async function s3Request(cfg: S3Config, method: string, key: string, opts: { query?: string; body?: Buffer | Readable; payloadHash?: string; contentType?: string; expect?: number[] } = {}): Promise<Response> {
  const q = opts.query ?? '';
  const { url, canonicalUri, query } = targetUrl(cfg, key, q);
  const blocked = await resolvedHostProblem(url.hostname, { allowLoopback: false });
  if (blocked) throw new Error(`S3 endpoint refused: ${blocked}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const date = amzDate.slice(0, 8);
  const payloadHash = opts.payloadHash ?? sha256Hex(opts.body && Buffer.isBuffer(opts.body) ? opts.body : Buffer.alloc(0));
  const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (opts.contentType) headers['content-type'] = opts.contentType;
  if (cfg.sessionToken) headers['x-amz-security-token'] = cfg.sessionToken;
  if (opts.body && !Buffer.isBuffer(opts.body)) {
    const stat = (opts.body as any).path ? fs.statSync((opts.body as any).path) : null;
    if (stat) headers['content-length'] = String(stat.size);
  } else if (opts.body) headers['content-length'] = String((opts.body as Buffer).length);
  const signed = Object.keys(headers).sort();
  const scope = `${date}/${cfg.region}/s3/aws4_request`;
  const canonical = canonicalRequest(method, canonicalUri, query, headers, signed, payloadHash);
  const sts = stringToSign(amzDate, scope, canonical);
  const sig = signature(cfg.secretAccessKey, date, cfg.region, sts);
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${sig}`;
  const init: RequestInit & { duplex?: 'half' } = { method, headers, body: opts.body ? (Buffer.isBuffer(opts.body) ? opts.body : Readable.toWeb(opts.body) as any) : undefined };
  if (opts.body && !Buffer.isBuffer(opts.body)) init.duplex = 'half';
  init.redirect = 'error';
  const res = await fetch(url, init);
  if (opts.expect && !opts.expect.includes(res.status)) {
    const text = await res.text().catch(() => '');
    throw new Error(`S3 ${method} ${key || cfg.bucket} failed: HTTP ${res.status}${text ? ` — ${text.slice(0, 160)}` : ''}`);
  }
  return res;
}

export async function s3Test(cfg: S3Config): Promise<string> {
  const res = await s3Request(cfg, 'GET', '', { query: 'list-type=2&max-keys=1', expect: [200] });
  await res.text();
  return `Reachable bucket ${cfg.bucket} at ${new URL(cfg.endpoint).host}`;
}

export async function s3PutFile(cfg: S3Config, file: string, key: string): Promise<void> {
  const stat = fs.statSync(file);
  if (stat.size > 5 * 1024 * 1024 * 1024) throw new Error('S3 uploads over 5 GB are not supported yet; split the snapshot or use a different target.');
  const hash = await new Promise<string>((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
  await s3Request(cfg, 'PUT', key, { body: fs.createReadStream(file), payloadHash: hash, contentType: 'application/gzip', expect: [200, 201] }).then(r => r.arrayBuffer());
}

export async function s3GetFile(cfg: S3Config, key: string, dest: string): Promise<void> {
  const res = await s3Request(cfg, 'GET', key, { expect: [200] });
  if (!res.body) throw new Error('S3 response had no body');
  await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(dest, { mode: 0o600 }));
}
export async function s3Delete(cfg: S3Config, key: string): Promise<void> {
  await s3Request(cfg, 'DELETE', key, { expect: [200, 204, 404] }).then(r => r.text());
}
