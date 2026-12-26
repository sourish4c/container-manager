import type { CatalogMount } from './types';

export const toMountText = (mounts: CatalogMount[]): string =>
  mounts.map(m => `${m.host}:${m.container}${m.ro ? ':ro' : ''}`).join('\n');

export function parseMounts(text: string): CatalogMount[] {
  const out: CatalogMount[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(':');
    if (parts.length < 2) continue;
    const ro = parts[parts.length - 1] === 'ro';
    const rest = ro ? parts.slice(0, -1) : parts;
    const host = rest[0]?.trim() ?? '';
    const container = rest.slice(1).join(':').trim();
    if (host && container) out.push({ host, container, ...(ro ? { ro: true } : {}) });
  }
  return out;
}
