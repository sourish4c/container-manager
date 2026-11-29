import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The project page is published from a GitHub Pages subpath (/container-manager/), so a single absolute URL
// breaks it: "./style.css" resolves, "/style.css" does not. These are the only rules the static page has.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const html = readFileSync(join(root, 'site/index.html'), 'utf8');
const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(m => m[1]);

describe('project page', () => {
  it('uses only relative asset URLs, so it works under a subpath', () => {
    expect(refs.filter(r => r.startsWith('/'))).toEqual([]);
  });

  it('points every local reference at a file that exists in the tree', () => {
    const local = refs.filter(r => !/^(https?:|#|mailto:)/.test(r));
    expect(local.length).toBeGreaterThan(5);
    // site/ is the page itself; docs/ and demo/ are copied next to it when the artifact is assembled.
    const missing = local.filter(r => {
      const p = r.split(/[?#]/)[0];
      return !existsSync(join(root, 'site', p)) && !existsSync(join(root, p)) && !existsSync(join(root, p, 'index.html'));
    });
    expect(missing).toEqual([]);
  });

  it('carries none of the private host names the public tree must not contain', () => {
    expect(html).not.toMatch(/casaos|alexi|claw-vm|bedatos|192\.168\.1\.|188\.40\./i);
  });
});
