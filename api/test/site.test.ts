import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The project page is published from a GitHub Pages subpath (/container-manager/), so a single absolute URL
// breaks it: "./style.css" resolves, "/style.css" does not. These are the only rules the static page has.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PAGES = ['index.html', 'api.html'].map(f => ({ file: f, html: readFileSync(join(root, 'site', f), 'utf8') }));
const html = PAGES.map(p => p.html).join('\n');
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

  it('documents every endpoint in docs/api.md on the API page', () => {
    // The page is hand-written HTML and the guide is markdown, so the endpoint table is the part that
    // silently drifts. One path missing from the page fails the build.
    const guide = readFileSync(join(root, 'docs/api.md'), 'utf8');
    const paths = new Set(
      [...guide.matchAll(/\`(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\/api\/[^ \`,]+)/g)].map(m => m[1]),
    );
    expect(paths.size).toBeGreaterThan(40);
    const page = PAGES.find(p => p.file === 'api.html')!.html;
    const missing = [...paths].filter(p => !page.includes(p));
    expect(missing).toEqual([]);
  });
});
