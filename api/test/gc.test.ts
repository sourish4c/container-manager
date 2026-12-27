import { describe, expect, it } from 'vitest';
import { classify, collectRaw, Gc, parseDfVerbose, parseImageLines, parseInspectLines, totalsOf, type RawScan } from '../src/gc.js';

const DANG = `sha256:${'d'.repeat(64)}`;
const MM = `sha256:${'e'.repeat(64)}`;
const NOW = Date.parse('2026-11-04T12:00:00Z');
const d = (days: number) => new Date(NOW - days * 86400000).toISOString();
const img = (ID: string, Repository: string, Tag: string, Size = '100MB') => ({ ID, Repository, Tag, Size, CreatedAt: '2026-10-01 08:00:00 +0000 UTC' });
const ctr = (o: Partial<RawScan['containers'][number]> = {}) => ({ id: 'c'.repeat(64), name: 'job', image: 'sha256:used', state: 'exited', finished: d(10), created: d(20), restart: 'no', project: '', mounts: [], ...o });
const raw = (o: Partial<RawScan> = {}): RawScan => ({ containers: [], images: [], volumes: [], cache: null, notes: [], ...o });

describe('classify', () => {
  it('offers dangling images, protects images any container uses (even stopped ones)', () => {
    const items = classify(raw({
      images: [img('sha256:aaa', '<none>', '<none>'), img('sha256:used', 'nginx', 'latest'), img('sha256:bbb', 'old/app', '1.0')],
      containers: [ctr({ image: 'sha256:used', state: 'exited' })],
    }), NOW);
    const imgs = items.filter(i => i.kind === 'image');
    expect(imgs.map(i => `${i.group}:${i.name}`)).toEqual(['dangling-image:aaa', 'unused-image:old/app:1.0']);
    expect(imgs[0]).toMatchObject({ preselected: true, risk: 'low', size: 100e6 });
    expect(imgs[1]).toMatchObject({ preselected: false, risk: 'medium', refs: ['old/app:1.0'] });
  });
  it('keeps every tag of a multi-tag image together', () => {
    const items = classify(raw({ images: [img('sha256:x', 'a/b', '1'), img('sha256:x', 'a/b', '2')] }), NOW);
    expect(items).toHaveLength(1);
    expect(items[0]!.refs).toEqual(['a/b:1', 'a/b:2']);
  });
  it('pre-ticks only old, unmanaged, no-restart-policy stopped containers', () => {
    const c = (o: object) => classify(raw({ containers: [ctr(o)] }), NOW)[0]!;
    expect(c({})).toMatchObject({ preselected: true, risk: 'low' });
    expect(c({ finished: d(1) })).toMatchObject({ preselected: false });
    expect(c({ project: 'media' })).toMatchObject({ preselected: false, risk: 'medium', detail: 'stack media' });
    expect(c({ restart: 'unless-stopped' })).toMatchObject({ preselected: false, risk: 'medium' });
    expect(c({ finished: '0001-01-01T00:00:00Z', created: d(30), state: 'created' })).toMatchObject({ preselected: true });
    expect(classify(raw({ containers: [ctr({ state: 'running' }), ctr({ state: 'paused' })] }), NOW)).toEqual([]);
  });
  it('lists only volumes nothing refers to, never pre-ticked, and flags the risk', () => {
    const anon = 'f'.repeat(64);
    const items = classify(raw({
      containers: [ctr({ state: 'exited', mounts: [{ Type: 'volume', Name: 'db-data' }] })],
      volumes: [
        { name: 'db-data', links: 0, size: 5e9 },        // used by a stopped container: protected
        { name: 'busy', links: 2, size: 1 },             // docker says it is linked
        { name: 'forgotten', links: 0, size: 3e6 },
        { name: anon, links: 0, size: 0 },
        { name: 'nosize', links: null, size: null },
      ],
    }), NOW).filter(i => i.kind === 'volume');
    expect(items.map(i => i.id)).toEqual(['forgotten', anon, 'nosize']);
    expect(items.every(i => !i.preselected)).toBe(true);
    expect(items.map(i => i.risk)).toEqual(['high', 'medium', 'high']);
    expect(items[1]).toMatchObject({ anonymous: true });
  });
  it('offers build cache only when something is reclaimable', () => {
    expect(classify(raw({ cache: [{ size: 5, inUse: true }] }), NOW)).toEqual([]);
    const c = classify(raw({ cache: [{ size: 5e6, inUse: false }, { size: 1e6, inUse: false }, { size: 9e9, inUse: true }] }), NOW);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ kind: 'cache', size: 6e6, preselected: true });
  });
  it('totals per group', () => {
    const t = totalsOf(classify(raw({ images: [img('sha256:a', '<none>', '<none>', '1MB'), img('sha256:b', '<none>', '<none>', '2MB')] }), NOW));
    expect(t['dangling-image']).toEqual({ count: 2, size: 3e6 });
    expect(t['unused-volume']).toEqual({ count: 0, size: 0 });
  });
});

describe('parsers', () => {
  it('reads docker inspect lines and skips noise', () => {
    const line = JSON.stringify({ id: 'abc', name: '/web', image: 'sha256:1', state: 'exited', finished: 'x', created: 'y', restart: 'no', project: '', mounts: [{ Type: 'volume', Name: 'v' }] });
    const r = parseInspectLines(`warning\n${line}\n\n{broken`);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ name: 'web', mounts: [{ Type: 'volume', Name: 'v' }] });
  });
  it('reads image lines', () => {
    expect(parseImageLines('{"ID":"sha256:1","Repository":"a","Tag":"b","Size":"1MB","CreatedAt":"x"}\nnope')).toHaveLength(1);
  });
  it('reads docker system df -v output, with sizes, links and cache', () => {
    const out = JSON.stringify({ Volumes: [{ Name: 'v1', Links: '0', Size: '12.5MB' }, { Name: 'v2', Links: '1', Size: '1GB' }], BuildCache: [{ Size: '2MB', InUse: false }, { Size: '1MB', InUse: 'true' }] });
    const r = parseDfVerbose(out)!;
    expect(r.volumes).toEqual([{ name: 'v1', links: 0, size: 12.5e6 }, { name: 'v2', links: 1, size: 1e9 }]);
    expect(r.cache).toEqual([{ size: 2e6, inUse: false }, { size: 1e6, inUse: true }]);
    expect(parseDfVerbose('not json')).toBeNull();
    expect(parseDfVerbose('{"Images":[]}')).toBeNull();
  });
});

/* A scripted host: answers docker commands and records every removal command. */
function fakeHost(state: { containers: unknown[]; images: unknown[]; df: unknown; fail?: (cmd: string) => string | null }) {
  const cmds: string[] = [];
  const s: any = {
    exec: async (cmd: string) => {
      cmds.push(cmd);
      if (cmd.includes('docker inspect')) return { code: 0, stdout: state.containers.map(c => JSON.stringify(c)).join('\n'), stderr: '' };
      if (cmd.startsWith('docker image ls')) return { code: 0, stdout: state.images.map(i => JSON.stringify(i)).join('\n'), stderr: '' };
      if (cmd.startsWith('docker system df -v')) return { code: 0, stdout: JSON.stringify(state.df), stderr: '' };
      if (cmd.startsWith('df -P')) return { code: 0, stdout: 'Filesystem 1-blocks Used Available Capacity Mounted\n/dev/x 1000 500 500 50% /\n', stderr: '' };
      if (cmd.startsWith('docker system df --format')) return { code: 0, stdout: '', stderr: '' };
      const err = state.fail?.(cmd);
      if (err) return { code: 1, stdout: '', stderr: `Error response from daemon: ${err}` };
      return { code: 0, stdout: cmd.includes('builder prune') ? 'Total:\t6MB' : '', stderr: '' };
    },
  };
  return { s, cmds };
}

describe('Gc.run', () => {
  const mkGc = (host: ReturnType<typeof fakeHost>) => {
    const db: any = { prepare: () => ({ get: () => ({ id: 'h1', orchestrator: 'docker', status: 'online', docker_root: null }), run: () => undefined }) };
    const events: string[] = [];
    const gc = new Gc(db, { get: () => host.s } as any, { pollHost: async () => undefined } as any, { logEvent: (_h: string, _t: string, _n: string, m: string) => events.push(m) } as any);
    return { gc, events };
  };
  const base = () => ({
    containers: [{ id: 'a'.repeat(64), name: 'old-job', image: 'sha256:used', state: 'exited', finished: d(30), created: d(40), restart: 'no', project: '', mounts: [] }],
    images: [img(DANG, '<none>', '<none>'), img('sha256:used', 'x/y', '1')],
    df: { Volumes: [{ Name: 'orphan', Links: '0', Size: '1MB' }], BuildCache: [{ Size: '6MB', InUse: false }] },
  });

  it('removes exactly the picked items without force flags, and reports', async () => {
    const host = fakeHost(base());
    const { gc, events } = mkGc(host);
    const msg = await gc.run('h1', [{ kind: 'container', id: 'a'.repeat(64) }, { kind: 'image', id: DANG }, { kind: 'volume', id: 'orphan' }, { kind: 'cache', id: 'build-cache' }], 'admin');
    const removals = host.cmds.filter(c => /^docker (rm|rmi|volume rm|builder prune)/.test(c));
    expect(removals).toEqual([`docker rm '${'a'.repeat(64)}'`, `docker rmi '${DANG}'`, "docker volume rm 'orphan'", 'docker builder prune -f']);
    expect(removals.join(' ')).not.toMatch(/ -f\b(?!$)| --force| -v /);
    expect(msg).toMatch(/removed 4 of 4 items/);
    expect(events[0]).toMatch(/cleanup by admin/);
  });
  it('skips items that are not junk on the fresh scan (in use, invented ids)', async () => {
    const host = fakeHost(base());
    const { gc } = mkGc(host);
    await expect(gc.run('h1', [{ kind: 'image', id: 'sha256:used' }, { kind: 'volume', id: 'nope' }], 'admin')).rejects.toThrow(/Nothing was removed/);
    expect(host.cmds.some(c => /^docker (rm|rmi|volume rm)/.test(c))).toBe(false);
    const ok = await gc.run('h1', [{ kind: 'image', id: DANG }, { kind: 'image', id: 'sha256:used' }], 'admin');
    expect(ok).toMatch(/removed 1 of 2 items.*could not be removed/s);
  });
  it('reports a refusal from docker per item and keeps going', async () => {
    const host = fakeHost({ ...base(), fail: c => (c.startsWith('docker volume rm') ? 'volume is in use' : null) });
    const { gc } = mkGc(host);
    const msg = await gc.run('h1', [{ kind: 'volume', id: 'orphan' }, { kind: 'image', id: DANG }], 'admin');
    expect(msg).toMatch(/removed 1 of 2/);
  });
  it('removes every tag of a multi-tag unused image, and refuses concurrent runs', async () => {
    const host = fakeHost({ ...base(), images: [img(MM, 'a/b', '1'), img(MM, 'a/b', '2')] });
    const { gc } = mkGc(host);
    await gc.run('h1', [{ kind: 'image', id: MM }], 'admin');
    expect(host.cmds.filter(c => c.startsWith('docker rmi'))).toEqual(["docker rmi 'a/b:1'", "docker rmi 'a/b:2'"]);
    const slow = fakeHost(base());
    const orig = slow.s.exec;
    let release: () => void = () => {};
    let started!: () => void;
    const reachedRm = new Promise<void>(resolve => { started = resolve; });
    slow.s.exec = (cmd: string) => (cmd.startsWith('docker rm ') ? new Promise(r => { started(); release = () => r(orig(cmd)); }) : orig(cmd));
    const { gc: gc2 } = mkGc(slow);
    const first = gc2.run('h1', [{ kind: 'container', id: 'a'.repeat(64) }], 'admin');
    await reachedRm;
    await expect(gc2.run('h1', [{ kind: 'image', id: DANG }], 'admin')).rejects.toThrow(/already running/);
    release(); await first;
  });
});

describe('collectRaw', () => {
  it('falls back when docker system df -v is unavailable', async () => {
    const s: any = { exec: async (cmd: string) => {
      if (cmd.includes('docker inspect')) return { code: 0, stdout: '', stderr: '' };
      if (cmd.startsWith('docker image ls')) return { code: 0, stdout: '', stderr: '' };
      if (cmd.startsWith('docker system df -v')) return { code: 1, stdout: '', stderr: 'unknown flag' };
      return { code: 0, stdout: '{"Name":"vol1"}\n', stderr: '' };
    } };
    const r = await collectRaw(s);
    expect(r.volumes).toEqual([{ name: 'vol1', links: null, size: null }]);
    expect(r.cache).toBeNull();
    expect(r.notes[0]).toMatch(/cannot report volume sizes/);
  });
});
