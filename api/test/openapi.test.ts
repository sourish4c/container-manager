import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const spec = readFileSync(join(root, 'openapi.yaml'), 'utf8');

/** `/api/stacks/:host/compose` and `/api/stacks/{host}/compose` are the same path. */
const template = (p: string) => p.replace(/:([A-Za-z]+)/g, '{$1}');

/** Every `METHOD /api/...` a reader of docs/api.md is promised, in one set. */
function documented(): Set<string> {
  const md = readFileSync(join(root, 'docs/api.md'), 'utf8');
  const out = new Set<string>();
  for (const m of md.matchAll(/\b(GET|POST|PUT|DELETE|PATCH)\s+(\/api\/[^\s`,"')]+)/g)) {
    out.add(`${m[1].toLowerCase()} ${template(m[2].split('?')[0])}`);   // ?range= is not part of the path
  }
  return out;
}

/** Every operation the description actually declares, read from its indentation. */
function described(): Set<string> {
  const out = new Set<string>();
  let path = '';
  for (const line of spec.split('\n')) {
    const p = line.match(/^ {2}(\/api\/\S+):$/);
    if (p) { path = p[1]; continue; }
    if (path && line === 'paths:') path = '';
    const op = line.match(/^ {4}(get|post|put|delete|patch):$/);
    if (op) out.add(`${op[1]} ${path}`);
  }
  return out;
}

describe('the OpenAPI description', () => {
  it('is current with api/src/routes.ts and the operation table', () => {
    const out = execFileSync('node', [join(root, 'scripts/openapi.mjs'), '--check'], { cwd: root, encoding: 'utf8' });
    expect(out).toMatch(/openapi\.yaml matches \d+ operations/);
  });

  it('describes every endpoint the API guide promises', () => {
    const have = described();
    const missing = [...documented()].filter((d) => !have.has(d)).sort();
    expect(missing).toEqual([]);
  });

  it('carries the version the package reports', () => {
    const version = JSON.parse(readFileSync(join(root, 'api/package.json'), 'utf8')).version;
    expect(spec).toContain(`  version: ${version}\n`);
  });

  it('says how to authenticate, and which routes need a session rather than a token', () => {
    expect(spec).toContain('cookieAuth');
    expect(spec).toContain('bearerAuth');
    expect(spec).toMatch(/session-only endpoints/);
  });
});
