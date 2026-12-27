import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORIES } from '../src/audit.js';
import { RANGES } from '../src/history.js';
import { ALERT_RULE_KEYS, FORMATS } from '../src/webhooks.js';
import { DEFAULT_ALERTS } from '../src/monitor.js';
import { AUDIT_CATEGORIES } from '../../web/src/audit-categories.ts';
import { RANGES as WEB_RANGES } from '../../web/src/history-ranges.ts';
import { ALERT_TYPES } from '../../web/src/rules.ts';

/**
 * These lists live on both sides of the HTTP boundary: the server decides what is valid, the browser
 * renders the controls. Nothing links them at build time, so a one-sided change compiles and ships,
 * and the browser silently loses an option (or offers one the server rejects). These tests are the link.
 */

describe('server and web lists agree', () => {
  it('audit categories', () => {
    expect([...AUDIT_CATEGORIES]).toEqual([...CATEGORIES]);
  });

  it('history ranges and their order', () => {
    expect([...WEB_RANGES]).toEqual(Object.keys(RANGES));
  });

  it('alert rules: every setting has a label and a webhook filter entry, and nothing extra', () => {
    const settings = Object.keys(DEFAULT_ALERTS.rules).sort();
    expect(ALERT_TYPES.map(([key]) => key).sort()).toEqual(settings);
    expect([...ALERT_RULE_KEYS].sort()).toEqual(settings);
  });

  it('webhook formats', () => {
    expect(FORMATS).toEqual(['custom', 'slack', 'discord', 'ntfy', 'gotify']);
  });

  it('uses only icon names defined in the web icon sprite', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const ui = readFileSync(join(root, 'web/src/ui.tsx'), 'utf8');
    const keys = new Set([...ui.matchAll(/^  ([a-z-]+): '/gm)].map(m => m[1]));
    const names = new Set<string>();
    for (const file of readdirSync(join(root, 'web/src')).filter(f => f.endsWith('.tsx'))) {
      const src = readFileSync(join(root, 'web/src', file), 'utf8');
      for (const m of src.matchAll(/<Icon n="([a-z-]+)"/g)) names.add(m[1]);
    }
    expect([...names].filter(n => !keys.has(n))).toEqual([]);
  });

  it('keeps the stack expand button separate from its interactive actions', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const pages = readFileSync(join(root, 'web/src/pages.tsx'), 'utf8');
    const start = pages.indexOf('className="card-h stack-h"');
    const end = pages.indexOf('<StackActions stackKey={s.key} />', start);
    expect(start).toBeGreaterThanOrEqual(0);
    const header = pages.slice(start, end);
    expect(header).not.toContain('role="button"');
    expect(header).toContain('<button type="button" className="sh-toggle"');
    expect(header).toContain('aria-expanded={isOpen}');
    expect(header).toContain('aria-controls={bodyId}');
  });

  it('validates full semver tags before publishing images or releases', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    const release = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
    expect(ci).toContain('refusing to publish image for non-semver tag');
    expect(ci).toContain("steps.release.outputs.release == 'true'");
    expect(ci).toContain("needs.image.outputs.release == 'true'");
    expect(release).toContain("TAG_INPUT");
    expect(release).toContain('^v[0-9]+\\.[0-9]+\\.[0-9]+$');
  });

  it('pins release signature verification to the workflow and tag identity', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const release = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
    const security = readFileSync(join(root, 'SECURITY.md'), 'utf8');
    expect(release).not.toContain('certificate-identity-regexp');
    expect(release).toContain('release.yml@%s');
    expect(release).toContain('"$GITHUB_REF"');
    expect(release).not.toContain('release.yml@refs/tags/%s');
    expect(release).toContain("github.ref == 'refs/heads/main' || (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v'))");
    expect(security).not.toContain('certificate-identity-regexp');
    expect(security).toContain('release.yml@refs/tags/vX.Y.Z');
  });
});


describe('workflows and scripts', () => {
  const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  it('validates shell scripts and keeps release dispatch input out of shell interpolation', () => {
    for (const script of ['scripts/deploy-remote.sh', 'scripts/init-secrets.sh', 'scripts/release-checksums.sh']) {
      expect(() => execFileSync('bash', ['-n', join(rootDir, script)], { stdio: 'pipe' })).not.toThrow();
    }
    const release = readFileSync(join(rootDir, '.github/workflows/release.yml'), 'utf8');
    expect(release).toContain('TAG: ${{ steps.tag.outputs.tag }}');
    expect(release).toContain('scripts/release-checksums.sh "$TAG" dist/release');
    expect(release).not.toMatch(/scripts\/release-checksums\.sh '\$\{\{/);
  });
});
