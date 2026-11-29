import { describe, expect, it } from 'vitest';
import { isNewer, latestFrom, parseSemver, UpdateCheck } from '../src/version.js';

describe('version', () => {
  it('parses and compares semver', () => {
    expect(parseSemver('v0.4.0')).toEqual([0, 4, 0]);
    expect(parseSemver('nightly')).toBeNull();
    expect(isNewer('v0.4.1', '0.4.0')).toBe(true);
    expect(isNewer('v0.10.0', '0.9.9')).toBe(true);
    expect(isNewer('v0.4.0', '0.4.0')).toBe(false);
    expect(isNewer('v0.3.9', '0.4.0')).toBe(false);
    expect(isNewer('junk', '0.4.0')).toBe(false);
  });
  it('reads GitHub release objects and Gitea/GitHub tag lists', () => {
    expect(latestFrom({ tag_name: 'v1.2.0', html_url: 'http://x/r' })).toEqual({ tag: 'v1.2.0', url: 'http://x/r' });
    expect(latestFrom([{ name: 'v0.9.0' }, { name: 'v0.10.0' }, { name: 'latest' }])?.tag).toBe('v0.10.0');
    expect(latestFrom([])).toBeNull();
    expect(latestFrom('x')).toBeNull();
  });
  it('reports an update only when the feed is newer, and survives failures', async () => {
    const feed = (body: unknown) => (async () => ({ ok: true, json: async () => body })) as unknown as typeof fetch;
    const a = new UpdateCheck('http://u', '0.4.0', feed([{ name: 'v0.5.0' }]));
    await a.refresh();
    expect(a.status()).toMatchObject({ updateAvailable: true, latest: 'v0.5.0' });
    const b = new UpdateCheck('http://u', '0.4.0', feed([{ name: 'v0.4.0' }]));
    await b.refresh();
    expect(b.status()).toMatchObject({ updateAvailable: false });
    const c = new UpdateCheck('http://u', '0.4.0', (async () => { throw new Error('down'); }) as unknown as typeof fetch);
    await c.refresh();
    expect(c.status()).toMatchObject({ updateAvailable: false });
    expect(new UpdateCheck('', '0.4.0').enabled).toBe(false);
  });
});

describe('repoLinks', () => {
  it('derives links for GitHub and Gitea feeds', async () => {
    const { repoLinks } = await import('../src/version.js');
    const gh = repoLinks('https://api.github.com/repos/o/r/releases/latest')!;
    expect(gh.tagUrl('v1.0.0')).toBe('https://github.com/o/r/releases/tag/v1.0.0');
    expect(gh.changelog).toBe('https://github.com/o/r/blob/main/CHANGELOG.md');
    const gt = repoLinks('http://h:3000/api/v1/repos/o/r/tags')!;
    expect(gt.tagUrl('v1.0.0')).toBe('http://h:3000/o/r/src/tag/v1.0.0');
    expect(gt.changelog).toBe('http://h:3000/o/r/src/branch/main/CHANGELOG.md');
    expect(repoLinks('https://example.com/feed.json')).toBeNull();
    expect(repoLinks('nope')).toBeNull();
  });
  it('attaches a release link and limits manual checks to one per 30 s', async () => {
    let calls = 0;
    const f = (async () => { calls++; return { ok: true, json: async () => [{ name: 'v0.5.0' }] }; }) as unknown as typeof fetch;
    const u = new UpdateCheck('http://h:3000/api/v1/repos/o/r/tags', '0.4.0', f);
    await u.refresh();
    await u.refresh(true);
    expect(calls).toBe(1);
    expect(u.status()).toMatchObject({ updateAvailable: true, releaseUrl: 'http://h:3000/o/r/src/tag/v0.5.0' });
  });
});
