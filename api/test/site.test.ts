import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The project page is published from a GitHub Pages subpath (/container-manager/), so a single absolute URL
// breaks it: "./style.css" resolves, "/style.css" does not. These are the only rules the static page has.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PAGES = ['index.html', 'api.html', '404.html', 'contact.html'].map(f => ({ file: f, html: readFileSync(join(root, 'site', f), 'utf8') }));
const SITE = join(root, 'site');
const SITE_URL = 'https://sourish4c.github.io/container-manager';
const staticFile = (name: string) => readFileSync(join(SITE, name), 'utf8');
const html = PAGES.map(p => p.html).join('\n');
const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(m => m[1]);

describe('documentation accuracy', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const docs = ['docs/hosts.md', 'docs/containers-and-stacks.md', 'docs/updates.md', 'docs/kubernetes.md',
    'docs/alerts.md', 'docs/access.md', 'docs/data.md', 'docs/map.md', 'docs/api.md', 'docs/security.md'].map(f => readFileSync(join(root, f), 'utf8')).join('\n');

  it('describes the note scopes the API actually accepts', async () => {
    // The single-file README said "container or a pod" for a year after pod stopped being a scope (v0.18.1).
    const { NOTE_SCOPES } = await import('../src/notes.js');
    expect(readme).toContain('a stack, a workload, a host or a standalone container');
    expect(readme).not.toMatch(/attached to a container or a pod/i);
    for (const scope of NOTE_SCOPES) expect(docs).toContain(scope);
  });

  it('does not call the host history chart CPU', () => {
    // The host page plots load average and memory; only the container and cluster charts are CPU.
    expect(readme).not.toMatch(/CPU and memory history per container and per host/);
    expect(readme).toMatch(/load and memory per host/i);
  });
});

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

  it('lists the published pages in the sitemap, including contact, under the Pages URL', () => {
    const locs = [...staticFile('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    expect(locs.length).toBe(4);          // the 404 page is deliberately absent
    expect(locs.filter(l => l.includes('404'))).toEqual([]);
    expect(locs.some(l => l === `${SITE_URL}/contact.html`)).toBe(true);
    expect(locs.filter(l => !l.startsWith(`${SITE_URL}/`))).toEqual([]);
    for (const loc of locs) {
      const path = loc.slice(SITE_URL.length + 1);
      const file = path === '' ? 'index.html' : path === 'demo/' ? '../demo/index.html' : path;
      expect(existsSync(join(SITE, file))).toBe(true);
    }
  });

  it('points robots.txt at the sitemap and lets the AI crawlers in', () => {
    const robots = staticFile('robots.txt');
    expect(robots).toContain(`Sitemap: ${SITE_URL}/sitemap.xml`);
    for (const bot of ['GPTBot', 'ClaudeBot', 'PerplexityBot']) expect(robots).toContain(`User-agent: ${bot}`);
  });

  it('ships an llms.txt that links the runbook, the demo and the API', () => {
    const llms = staticFile('llms.txt');
    expect(llms.startsWith('# Container Manager')).toBe(true);
    for (const link of ['DEPLOY.md', '/demo/', 'api.html', 'releases']) expect(llms).toContain(link);
    // A version number here would go stale at every release; the README and /api/version carry the truth.
    expect(llms).not.toMatch(/\bv?\d+\.\d+\.\d+\b/);
  });

  it('defers the screenshot images below the fold', () => {
    // GitHub renders raw <img> in markdown, so the eleven collapsed screenshots can carry loading="lazy";
    // the first one is the page's hero and must stay eager.
    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    const collapsed = readme.split('<details>')[1] ?? '';
    expect((collapsed.match(/loading="lazy"/g) ?? []).length).toBe(11);
    expect(readme.split('<details>')[0]).not.toContain('loading="lazy"');
  });

  it('carries a parseable SoftwareApplication record and a 1200x630 share card', () => {
    const jsonLd = PAGES.find(p => p.file === 'index.html')!.html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(jsonLd).not.toBeNull();
    const data = JSON.parse(jsonLd![1]);
    expect(data['@type']).toBe('SoftwareApplication');
    expect(data.license).toContain('MIT');
    expect(data.codeRepository).toBe('https://github.com/sourish4c/container-manager');
    // the 404 page is noindex and carries no share card on purpose
    for (const page of PAGES.filter(p => p.file !== '404.html')) {
      expect(page.html).toContain(`content="${SITE_URL}/og.png"`);
      expect(page.html).toContain('<meta property="og:image:width" content="1200">');
    }
  });

  it('serves a 404 page that keeps the reader on the site', () => {
    const page = PAGES.find(p => p.file === '404.html')!.html;
    expect(page).toContain('<meta name="robots" content="noindex">');
    expect(page).toContain('href="./"');
    expect(page).toContain('./demo/');
    expect(page).toContain('./api.html');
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

  it('lists every API operation with its method in the in-app Help reference', () => {
    const spec = readFileSync(join(root, 'openapi.yaml'), 'utf8');
    const help = readFileSync(join(root, 'web/src/help-ui.tsx'), 'utf8');
    const expected = new Set<string>();
    let path = '';
    for (const line of spec.split('\n')) {
      const p = line.match(/^ {2}(\/api\/\S+):$/);
      if (p) { path = p[1].replace(/\{/g, ':').replace(/\}/g, ''); continue; }
      const op = line.match(/^ {4}(get|post|put|delete|patch):$/);
      if (op && path) expected.add(`${op[1].toUpperCase()} ${path}`);
    }
    expect(expected.size).toBe(139);
    // Every row is a set of method badges and endpoint paths; WS rows are the GET WebSocket upgrades.
    const found = new Set<string>();
    for (const row of help.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
      const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => m[1]);
      if (cells.length < 3 || !cells[1]!.includes('/api/')) continue;
      const methods = [...cells[0]!.matchAll(/<span className="badge (?:green|blue|amber|red|plain)">(GET|POST|PUT|DELETE|PATCH|WS)<\/span>/g)]
        .map(m => m[1] === 'WS' ? 'GET' : m[1]!);
      const cell = cells[1]!;
      const paths = [...cell.matchAll(/\/api\/[A-Za-z0-9_:/.-]+/g)].map(m => m[0]);
      expect(cell, `Help row ${cell}`).not.toMatch(/[\[\]]/); // bracket shorthand would hide real endpoint paths
      expect(methods.length, `Help row ${cell}`).toBeGreaterThan(0);
      expect(paths.length, `Help row ${cell}`).toBeGreaterThan(0);
      for (const method of methods) for (const endpoint of paths) found.add(`${method} ${endpoint}`);
    }
    expect([...expected].filter(op => !found.has(op)).sort()).toEqual([]);
    expect([...found].filter(op => !expected.has(op)).sort()).toEqual([]);
  });
});


describe('demo and documentation sync', () => {
  it('keeps the demo About version and curated catalog in step with the release and data', async () => {
    const demo = readFileSync(join(root, 'demo/index.html'), 'utf8');
    const pkg = JSON.parse(readFileSync(join(root, 'api/package.json'), 'utf8')) as { version: string };
    expect(demo).toContain(`<span class="mono">v${pkg.version}</span>`);
    expect(demo).toContain(`What changed in ${pkg.version}`);
    const { CURATED } = await import('../src/catalog-data.js');
    for (const t of CURATED) expect(demo).toContain(`name: '${t.name}'`);
    expect(demo).not.toMatch(/lab-01/);
  });

  it('lists every guide in site/llms.txt with distinct labels', () => {
    const llms = staticFile('llms.txt');
    const guides = readdirSync(join(root, 'docs')).filter(f => f.endsWith('.md') && f !== 'README.md');
    for (const f of guides) expect(llms).toContain(`docs/${f}`);
    const labels = [...llms.matchAll(/^- \[([^\]]+)\]\([^)]*docs\/[a-z-]+\.md\)/gm)].map(m => m[1]);
    expect(new Set(labels).size).toBe(labels.length);
  });
});


describe('release and runtime documentation', () => {
  const rootDir = root;
  it('publishes the Pages site when openapi.yaml changes', () => {
    const pages = readFileSync(join(rootDir, '.github/workflows/pages.yml'), 'utf8');
    expect(pages).toMatch(/paths: \[[^\]]*'openapi\.yaml'/);
  });

  it('exports CM_COMMIT and CM_BUILD_DATE for source builds', () => {
    const deploy = readFileSync(join(rootDir, 'DEPLOY.md'), 'utf8');
    expect(deploy).toContain('CM_COMMIT=$(git rev-parse --short HEAD)');
    expect(deploy).toContain('CM_BUILD_DATE=$(git log -1 --format=%cs)');
  });

  it('documents the password bootstrap and does not name the removed deploy.sh', () => {
    const access = readFileSync(join(rootDir, 'docs/access.md'), 'utf8');
    expect(access).not.toMatch(/\bdeploy\.sh\b/);
    expect(access).toContain('scripts/init-secrets.sh');
    expect(access).toContain('scripts/deploy-remote.sh');
    expect(access).toContain('before the app starts');
  });

  it('states the API-token session-only policy consistently, including volume-backup creation', () => {
    const docs = {
      README: readFileSync(join(rootDir, 'README.md'), 'utf8'),
      SECURITY: readFileSync(join(rootDir, 'SECURITY.md'), 'utf8'),
      access: readFileSync(join(rootDir, 'docs/access.md'), 'utf8'),
      help: readFileSync(join(rootDir, 'web/src/help-ui.tsx'), 'utf8'),
      openapi: readFileSync(join(rootDir, 'openapi.yaml'), 'utf8'),
    };
    for (const [name, text] of Object.entries(docs)) {
      expect(text, name).toContain('volumes/backup');
      expect(text, name).toContain('automations');
      expect(text, name).toMatch(/write/);
      expect(text, name).toMatch(/session-only|session only/i);
    }
  });
});


describe('polish documentation wording', () => {
  it('keeps install headings, API page wording and version-neutral status accurate', () => {
    const siteIndex = readFileSync(join(root, 'site/index.html'), 'utf8');
    expect(siteIndex).toContain('Download the compose file and create secrets');
    expect(siteIndex).toContain('Start the published image');
    expect(readFileSync(join(root, 'site/api.html'), 'utf8')).toContain('kept in sync with the repository');
    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    expect(readme).not.toContain('Compose 5.x');
    expect(readme).toContain('Compose v2.x');
    expect(readme).not.toContain('v1 works end to end');
    const deploy = readFileSync(join(root, 'DEPLOY.md'), 'utf8');
    expect(deploy).toContain('the six verification rows in section 5');
    expect(deploy).not.toContain('the five verification rows');
    expect(deploy).toContain('CM_TAG=<version> docker compose -f docker-compose.ghcr.yml pull');
    expect(deploy).toContain('CM_TAG=<version> docker compose -f docker-compose.ghcr.yml up -d');
  });
});
