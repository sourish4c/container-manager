import { describe, expect, it, vi, afterEach } from 'vitest';
import { headDigest, parseRef, refKey } from '../src/registry.js';
import { decide, parseLocalImages, workloadUpdateState, type RefState } from '../src/updates.js';

describe('parseRef', () => {
  it('normalizes docker hub refs', () => {
    expect(parseRef('nginx')).toMatchObject({ registry: 'docker.io', repo: 'library/nginx', tag: 'latest' });
    expect(parseRef('postgres:16')).toMatchObject({ repo: 'library/postgres', tag: '16' });
    expect(parseRef('pihole/pihole:2025.08')).toMatchObject({ registry: 'docker.io', repo: 'pihole/pihole', tag: '2025.08' });
  });
  it('handles other registries, ports and digests', () => {
    expect(parseRef('ghcr.io/immich-app/immich-server:v1.119')).toMatchObject({ registry: 'ghcr.io', repo: 'immich-app/immich-server', tag: 'v1.119' });
    expect(parseRef('registry.local:5000/team/app:2')).toMatchObject({ registry: 'registry.local:5000', repo: 'team/app', tag: '2' });
    expect(parseRef('nginx@sha256:abc')).toMatchObject({ digest: 'sha256:abc', tag: null });
    expect(refKey(parseRef('docker.io/library/nginx'))).toBe('docker.io/library/nginx:latest');
  });
});

describe('decide', () => {
  const base = { ref: 'nginx:1', localDigests: ['sha256:a'], localId: 'sha256:img1', containerImageId: 'sha256:img1', remoteDigest: 'sha256:a', remoteError: null };
  it('up to date', () => expect(decide(base).state).toBe('up-to-date'));
  it('update available when the registry digest differs', () => expect(decide({ ...base, remoteDigest: 'sha256:b' }).state).toBe('update-available'));
  it('up to date when the registry digest is one of several the tag is listed with', () => {
    // a re-pull that kept the same platform image leaves the tag listed under the old and the new digest
    const localDigests = ['sha256:new', 'sha256:old'];
    expect(decide({ ...base, localDigests, remoteDigest: 'sha256:new' }).state).toBe('up-to-date');
    expect(decide({ ...base, localDigests, remoteDigest: 'sha256:newer' }).state).toBe('update-available');
  });
  it('recreate needed when a newer image is pulled but the container still runs the old one', () =>
    expect(decide({ ...base, containerImageId: 'sha256:old' }).state).toBe('recreate-needed'));
  it('pinned, local and unknown cases', () => {
    expect(decide({ ...base, ref: 'nginx@sha256:x' }).state).toBe('pinned');
    expect(decide({ ...base, ref: 'localhost/app:1' }).state).toBe('local');
    expect(decide({ ...base, localDigests: [] }).state).toBe('local');
    expect(decide({ ...base, remoteDigest: null, remoteError: 'private image (needs credentials)' })).toEqual({ state: 'unknown', error: 'private image (needs credentials)' });
    expect(decide({ ...base, localId: null }).state).toBe('unknown');
  });
});

describe('parseLocalImages', () => {
  const line = (o: Record<string, string>) => JSON.stringify({ Repository: 'nginx', Tag: 'alpine', Digest: '<none>', ID: 'sha256:img1', ...o });

  it('collects every digest a tag is listed with instead of keeping the last line', () => {
    const m = parseLocalImages([line({ Digest: 'sha256:new' }), line({ Digest: 'sha256:old' })].join('\n'));
    expect(m.get('docker.io/library/nginx:alpine')).toEqual({ id: 'sha256:img1', digests: ['sha256:new', 'sha256:old'] });
  });

  it('keeps a locally built image with no digest as an empty list', () => {
    expect(parseLocalImages(line({ Repository: 'myapp', Tag: 'local' })).get('docker.io/library/myapp:local')).toEqual({ id: 'sha256:img1', digests: [] });
  });

  it('ignores untagged rows, junk and a second image behind the same ref', () => {
    const out = parseLocalImages([line({ Repository: '<none>' }), line({ Tag: '<none>' }), 'not json', line({ Digest: 'sha256:a' }), line({ Digest: 'sha256:b', ID: 'sha256:other' })].join('\n'));
    expect(out.size).toBe(1);
    expect(out.get('docker.io/library/nginx:alpine')).toEqual({ id: 'sha256:img1', digests: ['sha256:a'] });
  });
});

describe('headDigest', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('follows the anonymous bearer token flow', async () => {
    const calls: string[] = [];
    const redirects: Array<RequestRedirect | undefined> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url); calls.push(`${init?.method ?? 'GET'} ${u.split('?')[0]}`); redirects.push(init?.redirect);
      if (u.startsWith('https://203.0.113.20/token')) return new Response(JSON.stringify({ token: 't1' }), { status: 200 });
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      if (!auth) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://203.0.113.20/token",service="reg",scope="repository:x/y:pull"' } });
      return new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:feed' } });
    }));
    expect(await headDigest(parseRef('203.0.113.10/x/y:1'))).toBe('sha256:feed');
    expect(calls).toEqual(['HEAD https://203.0.113.10/v2/x/y/manifests/1', 'GET https://203.0.113.20/token', 'HEAD https://203.0.113.10/v2/x/y/manifests/1']);
    expect(redirects).toEqual(['error', 'error', 'error']);
  });
  it('refuses a token realm that points at a metadata or insecure host', async () => {
    let tokenCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).startsWith('https://203.0.113.10/')) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="http://169.254.169.254/token",service="r"' } });
      tokenCalls++; return new Response('{}');
    }));
    await expect(headDigest(parseRef('203.0.113.10/a/b:1'), { username: 'u', password: 'p' })).rejects.toThrow(/token endpoint/);
    expect(tokenCalls).toBe(0);
  });
  it('refuses a token realm hostname whose DNS answer is a metadata address', async () => {
    let tokenCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).startsWith('https://203.0.113.10/')) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://auth.example/token",service="r"' } });
      tokenCalls++; return new Response('{}');
    }));
    const lookup = async () => [{ address: '169.254.169.254', family: 4 }];
    await expect(headDigest(parseRef('203.0.113.10/a/b:1'), undefined, 12000, lookup)).rejects.toThrow(/token endpoint/);
    expect(tokenCalls).toBe(0);
  });
  it('reports private, missing and rate-limited images', async () => {
    for (const [status, msg] of [[403, /private/], [404, /not found/], [429, /rate limit/]] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
      await expect(headDigest(parseRef('203.0.113.10/a/b:1'))).rejects.toThrow(msg);
    }
  });
});

describe('workloadUpdateState', () => {
  const st = (state: RefState['state'], checkedAt = 1, error: string | null = null): RefState => ({ state, checkedAt, error });
  const byRef = (m: Record<string, RefState>) => new Map(Object.entries(m));

  it('takes the worst state among the images in the pod template', () => {
    const images = ['nginx:1', 'redis:7'];
    expect(workloadUpdateState(images, byRef({ 'nginx:1': st('up-to-date'), 'redis:7': st('update-available', 2) }))).toEqual(st('update-available', 2));
    expect(workloadUpdateState(images, byRef({ 'nginx:1': st('pinned'), 'redis:7': st('local') }))).toEqual(st('pinned'));
  });
  it('reports unknown when nothing better is known, and null when no image was checked', () => {
    expect(workloadUpdateState(['nginx:1'], byRef({ 'nginx:1': st('unknown', 3, 'no registry answer') }))).toEqual(st('unknown', 3, 'no registry answer'));
    expect(workloadUpdateState(['nginx:1', 'sidecar:1'], byRef({ 'nginx:1': st('up-to-date') }))).toEqual(st('up-to-date'));
    expect(workloadUpdateState(['nginx:1'], byRef({}))).toBeNull();
    expect(workloadUpdateState([], byRef({ 'nginx:1': st('update-available') }))).toBeNull();
  });
  it('an update on any image outranks an unknown on another', () => {
    expect(workloadUpdateState(['a:1', 'b:1'], byRef({ 'a:1': st('unknown'), 'b:1': st('update-available', 9) }))).toEqual(st('update-available', 9));
  });
});

describe('cluster image decisions', () => {
  const pinned = (c: string) => 'sha256:' + c.repeat(64);
  const digest = (c: string) => 'sha256:' + c.repeat(64);
  it('compares the node digest with the registry digest without a container image id', () => {
    expect(decide({ ref: 'louislam/uptime-kuma:2.5.5', localDigests: [digest('a')], localId: 'pulled', containerImageId: null, remoteDigest: digest('a'), remoteError: null }).state).toBe('up-to-date');
    expect(decide({ ref: 'louislam/uptime-kuma:2.5.5', localDigests: [digest('a')], localId: 'pulled', containerImageId: null, remoteDigest: digest('b'), remoteError: null }).state).toBe('update-available');
    expect(decide({ ref: 'louislam/uptime-kuma:2.5.5', localDigests: [], localId: null, containerImageId: null, remoteDigest: digest('b'), remoteError: null }).state).toBe('unknown');
    // a cluster says "node" instead of "host"
    expect(decide({ ref: 'x:1', localDigests: [], localId: null, containerImageId: null, remoteDigest: null, remoteError: null, missing: 'image not found on any node' }).error).toBe('image not found on any node');
  });
});

describe('a tag with a pinned digest', () => {
  const digest = (c: string) => 'sha256:' + c.repeat(64);
  const d = (ref: string, remote: string | null) => decide({ ref, localDigests: [digest('a')], localId: 'pulled', containerImageId: null, remoteDigest: remote, remoteError: null });

  it('still follows its tag, because that is what an update leaves in a pod template', () => {
    expect(d('nginx:1.27@' + digest('b'), digest('b')).state).toBe('up-to-date');
    expect(d('nginx:1.27@' + digest('b'), digest('c')).state).toBe('update-available');
  });
  it('is pinned only when no tag is given', () => {
    expect(d('nginx@' + digest('b'), digest('c')).state).toBe('pinned');
  });
});
