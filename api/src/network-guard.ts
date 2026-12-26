/** Shared host/IP checks for outbound URLs (webhooks, S3, compose fetch, registry auth realms). */
import net from 'node:net';
import dns from 'node:dns/promises';

export type HostBlock = 'link-local' | 'loopback' | 'unspecified' | 'metadata';
export interface HostPolicy { allowLoopback?: boolean }
export interface ResolvedAddress { address: string; family?: number }
export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>;

const METADATA_NAMES = new Set(['metadata', 'metadata.google.internal', 'metadata.google.internal.', 'metadata.azure.com', 'instance-data', 'instance-data.ec2.internal']);

function cleanHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function parseIPv4(host: string): number[] | null {
  if (net.isIP(host) !== 4) return null;
  const parts = host.split('.').map(Number);
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

function parseIPv6(host: string): number[] | null {
  let h = host.split('%')[0]!.toLowerCase();
  if (net.isIP(h) !== 6) return null;
  if (h.includes('.')) {
    const at = h.lastIndexOf(':');
    const v4 = parseIPv4(h.slice(at + 1));
    if (!v4) return null;
    h = `${h.slice(0, at + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if ([...left, ...right].some(p => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  return parts.flatMap(p => { const n = parseInt(p, 16); return [(n >> 8) & 255, n & 255]; });
}

function v4Block(bytes: number[], allowLoopback: boolean): HostBlock | null {
  if (bytes[0] === 169 && bytes[1] === 254) return 'link-local';
  if (bytes[0] === 127) return allowLoopback ? null : 'loopback';
  if (bytes[0] === 0) return 'unspecified';
  return null;
}

/** Classifies a literal IPv4/IPv6 or a reserved local hostname; returns null for ordinary/LAN hosts. */
export function hostAddressProblem(rawHost: string, policy: HostPolicy = {}): HostBlock | null {
  const host = cleanHost(rawHost);
  if (!host) return null;
  if (METADATA_NAMES.has(host)) return 'metadata';
  if (host === 'localhost' || host.endsWith('.localhost')) return policy.allowLoopback ? null : 'loopback';
  const v4 = parseIPv4(host);
  if (v4) return v4Block(v4, !!policy.allowLoopback);
  const v6 = parseIPv6(host);
  if (!v6) return null;
  const allZero = v6.every(b => b === 0);
  if (allZero) return 'unspecified';
  if (v6.slice(0, 15).every(b => b === 0) && v6[15] === 1) return policy.allowLoopback ? null : 'loopback';
  if (v6.slice(0, 10).every(b => b === 0) && v6[10] === 0xff && v6[11] === 0xff) return v4Block(v6.slice(12), !!policy.allowLoopback);
  if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0x80) return 'link-local';
  if (v6[0] === 0xfd && v6[1] === 0 && v6[2] === 0x0e && v6[3] === 0xc2 && v6.slice(4, 14).every(b => b === 0) && v6[14] === 0x02 && v6[15] === 0x54) return 'metadata';
  return null;
}

export function hostProblemMessage(block: HostBlock, subject = 'address'): string {
  if (block === 'link-local') return 'Link-local and metadata addresses are not allowed';
  if (block === 'metadata') return 'Link-local and metadata addresses are not allowed';
  if (block === 'loopback') return 'Loopback addresses are not allowed';
  return `${subject === 'address' ? 'Address' : subject} is not a usable host address`;
}

export function urlHostProblem(host: string, policy: HostPolicy = {}): string | null {
  const block = hostAddressProblem(host, policy);
  return block ? hostProblemMessage(block) : null;
}

export const defaultLookup: HostLookup = async hostname => (await dns.lookup(hostname, { all: true, verbatim: true })).map(r => ({ address: r.address, family: r.family }));

/** Resolves a hostname and rejects any answer that is link-local/metadata, loopback or unspecified. */
export async function resolvedHostProblem(host: string, policy: HostPolicy = {}, lookup: HostLookup = defaultLookup): Promise<string | null> {
  const literal = hostAddressProblem(host, policy);
  if (literal) return hostProblemMessage(literal);
  if (net.isIP(cleanHost(host)) !== 0) return null;
  let answers: ResolvedAddress[];
  try { answers = await lookup(cleanHost(host)); } catch { return null; } // let the real connection report DNS errors
  for (const answer of answers) {
    const block = hostAddressProblem(answer.address, policy);
    if (block) return `${hostProblemMessage(block)} (${host} resolved to ${answer.address})`;
  }
  return null;
}
