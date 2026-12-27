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

  it('marks exactly the public routes as needing no authentication', () => {
    for (const [method, path] of [['get', '/api/health'], ['post', '/api/login'], ['get', '/api/session'], ['post', '/api/onboard/{hostId}']] as const) {
      expect(operation(method, path), `${method} ${path}`).toContain('security: []');
    }
    expect(operation('get', '/api/state')).not.toContain('security: []');
    expect(operation('get', '/api/version')).not.toContain('security: []');
  });

  it('says how to authenticate, and which routes need a session rather than a token', () => {
    expect(spec).toContain('cookieAuth');
    expect(spec).toContain('bearerAuth');
    expect(spec).toMatch(/session-only endpoints/);
  });

  const operation = (method: string, path: string): string => {
    const start = spec.indexOf(`  ${path}:\n`);
    expect(start).toBeGreaterThanOrEqual(0);
    const afterPath = spec.slice(start + `  ${path}:\n`.length);
    const opStart = afterPath.indexOf(`    ${method}:\n`);
    expect(opStart).toBeGreaterThanOrEqual(0);
    const rest = afterPath.slice(opStart + `    ${method}:\n`.length);
    const nextOp = rest.search(/^    (get|post|put|delete|patch):$/m);
    const nextPath = rest.search(/^  \/api\//m);
    const ends = [nextOp, nextPath].filter(n => n >= 0);
    return ends.length ? rest.slice(0, Math.min(...ends)) : rest;
  };

  it('describes the onboarding callback token header', () => {
    const op = operation('post', '/api/onboard/{hostId}');
    expect(op).toContain('name: x-onboard-token');
    expect(op).toContain('in: header');
    expect(op).toContain('required: true');
  });

  it('describes backup-centre JSON routes as JSON, and only real downloads as files', () => {
    expect(operation('get', '/api/backups/targets')).toContain("$ref: '#/components/responses/Json'");
    expect(operation('get', '/api/backups/targets')).not.toContain('SQLite file');
    expect(operation('get', '/api/backups/overview')).not.toContain('application/octet-stream');
    expect(operation('get', '/api/backup')).toContain('SQLite file');
    expect(operation('get', '/api/backups/{name}')).toContain('application/octet-stream');
    expect(operation('get', '/api/backups/snapshots/{id}/download')).toContain('application/octet-stream');
  });

  it('marks only job-starting POSTs as async', () => {
    expect(operation('post', '/api/backups/run')).toContain('x-async');
    expect(operation('post', '/api/backups/plans/{id}/run')).toContain('x-async');
    expect(operation('post', '/api/backups/snapshots/{id}/restore')).toContain('x-async');
    expect(operation('post', '/api/automations/{id}/run')).toContain('x-async');
    expect(operation('post', '/api/automations')).not.toContain('x-async');
    expect(operation('post', '/api/automations/preview')).not.toContain('x-async');
    for (const path of ['/api/backups/plans', '/api/backups/targets', '/api/backups/keys', '/api/backups/targets/{id}/test']) {
      expect(operation('post', path)).not.toContain('x-async');
      expect(operation('post', path)).not.toContain('202');
    }
  });
});
