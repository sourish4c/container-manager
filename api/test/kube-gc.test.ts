import { describe, expect, it } from 'vitest';
import { classifyKube, crictlFor, KubeGc, parseCrictlContainers, parseCrictlImages, type KubeRaw } from '../src/kube-gc.js';
import { SshKube } from '../src/kube.js';

const NOW = Date.parse('2026-11-04T12:00:00Z');
const ago = (h: number) => new Date(NOW - h * 3600000).toISOString();
const empty = (o: Partial<KubeRaw> = {}): KubeRaw => ({ pods: [], jobs: [], replicasets: [], deployments: [], statefulsets: [], daemonsets: [], cronjobs: [], node: null, notes: [], ...o });
const meta = (ns: string, name: string, extra: object = {}) => ({ namespace: ns, name, uid: `uid-${ns}-${name}-00000`, creationTimestamp: ago(100), ...extra });
const owner = (kind: string, name: string) => ({ ownerReferences: [{ kind, name }] });
const pod = (ns: string, name: string, phase: string, o: { owner?: [string, string]; hours?: number; reason?: string; image?: string } = {}) => ({
  metadata: meta(ns, name, o.owner ? owner(...o.owner) : {}), spec: { containers: [{ name: 'c', image: o.image ?? 'busybox:1.36' }] },
  status: { phase, reason: o.reason, startTime: ago(o.hours ?? 72) },
});
const job = (ns: string, name: string, o: { type?: string; active?: number; owner?: [string, string]; ttl?: number; hours?: number } = {}) => ({
  metadata: meta(ns, name, o.owner ? owner(...o.owner) : {}), spec: { ttlSecondsAfterFinished: o.ttl, template: { spec: { containers: [{ name: 'c', image: 'job-image:1' }] } } },
  status: { active: o.active ?? 0, completionTime: ago(o.hours ?? 72), conditions: [{ type: o.type ?? 'Complete', status: 'True', lastTransitionTime: ago(o.hours ?? 72) }] },
});
const rs = (ns: string, name: string, dep: string, revision: number, replicas: number) => ({
  metadata: meta(ns, name, { ...owner('Deployment', dep), annotations: { 'deployment.kubernetes.io/revision': String(revision) } }),
  spec: { replicas, template: { spec: { containers: [{ name: 'c', image: `app:${revision}` }] } } }, status: { replicas },
});
const names = (items: { name: string }[]) => items.map(i => i.name);

describe('classifyKube objects', () => {
  it('failed pods: old ones are ticked, young ones not; job pods, running pods and system namespaces are ignored', () => {
    const items = classifyKube(empty({ pods: [
      pod('apps', 'evicted-old', 'Failed', { owner: ['ReplicaSet', 'web-abc'], reason: 'Evicted' }),
      pod('apps', 'failed-young', 'Failed', { hours: 2 }),
      pod('apps', 'done-orphan', 'Succeeded'),
      pod('apps', 'job-pod', 'Failed', { owner: ['Job', 'j1'] }),
      pod('apps', 'running', 'Running'),
      pod('kube-system', 'sys-failed', 'Failed'),
    ] }), NOW);
    expect(items.map(i => [i.name, i.preselected])).toEqual([['apps/evicted-old', true], ['apps/failed-young', false], ['apps/done-orphan', true]]);
    expect(items[0]).toMatchObject({ kind: 'pod', group: 'failed-pod', risk: 'low', uid: 'uid-apps-evicted-old-00000' });
    expect(items[0]!.reason).toMatch(/Evicted/);
  });
  it('jobs: only finished ones nothing else cleans up; CronJob ones are listed unticked', () => {
    const items = classifyKube(empty({ jobs: [
      job('apps', 'migrate'), job('apps', 'failed-batch', { type: 'Failed' }), job('apps', 'running', { active: 1 }),
      job('apps', 'ttl', { ttl: 3600 }), job('apps', 'nightly-123', { owner: ['CronJob', 'nightly'] }),
      job('apps', 'keda-scaled', { owner: ['ScaledJob', 'x'] }), job('apps', 'recent', { hours: 1 }), job('kube-system', 'helm-install'),
    ] }), NOW);
    expect(items.map(i => [i.name, i.preselected, i.risk])).toEqual([
      ['apps/migrate', true, 'low'], ['apps/failed-batch', true, 'low'], ['apps/nightly-123', false, 'medium'], ['apps/recent', false, 'low'],
    ]);
  });
  it('old ReplicaSets: never the newest revision, even when the Deployment is scaled to zero; never ones with replicas', () => {
    const items = classifyKube(empty({ replicasets: [
      rs('apps', 'web-1', 'web', 1, 0), rs('apps', 'web-2', 'web', 2, 0), rs('apps', 'web-3', 'web', 3, 1),
      rs('apps', 'keda-1', 'keda', 1, 0), rs('apps', 'keda-2', 'keda', 2, 0),
      { metadata: meta('apps', 'other', owner('StatefulSet', 'x')), spec: { replicas: 0 }, status: { replicas: 0 } },
    ] }), NOW);
    expect(names(items)).toEqual(['apps/web-1', 'apps/web-2', 'apps/keda-1']);
    expect(items.every(i => !i.preselected && i.risk === 'medium')).toBe(true);
  });
});

describe('classifyKube node images', () => {
  const img = (id: string, tags: string[], digests: string[] = [], size = 1e6) => ({ id: `sha256:${id.repeat(64).slice(0, 64)}`, repoTags: tags, repoDigests: digests, size });
  const node = (images: ReturnType<typeof img>[], containerRefs: string[] = [], sandboxImage: string | null = null) => ({ images, containerRefs, sandboxImage });
  it('protects images used by a container, a pod, a scaled-to-zero workload, a CronJob, an old ReplicaSet, a digest pin, and the pause image', () => {
    const items = classifyKube(empty({
      deployments: [{ metadata: meta('apps', 'keda'), spec: { template: { spec: { containers: [{ name: 'c', image: 'ghcr.io/x/scaler:1.2' }] } } } }],
      cronjobs: [{ metadata: meta('apps', 'nightly'), spec: { jobTemplate: { spec: { template: { spec: { containers: [{ name: 'c', image: 'backup:3' }] } } } } } }],
      replicasets: [rs('apps', 'web-1', 'web', 1, 0)],
      pods: [pod('apps', 'p', 'Running', { image: 'nginx:1.25' }), { ...pod('apps', 'pinned', 'Running'), spec: { containers: [{ name: 'c', image: 'repo/pin@sha256:' + 'b'.repeat(64) }] } }],
      node: node([
        img('a', ['docker.io/library/nginx:1.25']), img('b', [], ['docker.io/repo/pin@sha256:' + 'b'.repeat(64)]), img('c', ['ghcr.io/x/scaler:1.2']),
        img('d', ['docker.io/library/backup:3']), img('e', ['docker.io/library/app:1']), img('f', ['docker.io/rancher/mirrored-pause:3.6']),
        img('1', []), img('2', ['docker.io/library/old-tool:9']), img('9', ['docker.io/library/running-by-id:1']),
      ], ['sha256:' + '9'.repeat(64)]),
    }), NOW);
    const imgs = items.filter(i => i.kind === 'image');
    expect(imgs.map(i => `${i.group}:${i.name}`)).toEqual(['node-dangling-image:111111111111', 'node-unused-image:docker.io/library/old-tool:9']);
    expect(imgs[0]).toMatchObject({ preselected: true, risk: 'low' });
    expect(imgs[1]).toMatchObject({ preselected: false, risk: 'medium', refs: ['docker.io/library/old-tool:9'] });
  });
  it('never offers a pinned image', () => {
    const items = classifyKube(empty({ node: { images: [{ id: 'sha256:' + '3'.repeat(64), repoTags: [], repoDigests: [], size: 1, pinned: true }], containerRefs: [], sandboxImage: null } }), NOW);
    expect(items).toEqual([]);
  });
  it('offers no images when the node cannot be inspected', () => {
    expect(classifyKube(empty(), NOW)).toEqual([]);
  });
});

describe('crictl parsing and commands', () => {
  it('matches crictl to the kubectl command in use', () => {
    expect(crictlFor('sudo -n k3s kubectl')).toBe('sudo -n k3s crictl');
    expect(crictlFor('k3s kubectl')).toBe('k3s crictl');
    expect(crictlFor('kubectl')).toBe('crictl');
    expect(crictlFor('sudo -n kubectl')).toBe('sudo -n crictl');
  });
  it('parses images and container image references', () => {
    expect(parseCrictlImages(JSON.stringify({ images: [{ id: 'sha256:a', repoTags: ['x:1'], repoDigests: [], size: '123' }, { nope: 1 }] }))).toEqual([{ id: 'sha256:a', repoTags: ['x:1'], repoDigests: [], size: 123, pinned: false }]);
    expect(parseCrictlImages('garbage')).toEqual([]);
    expect(parseCrictlContainers(JSON.stringify({ containers: [{ image: { image: 'sha256:a' }, imageRef: 'docker.io/x@sha256:b' }] }))).toEqual(['sha256:a', 'docker.io/x@sha256:b']);
  });
});

describe('SshKube.deleteObject', () => {
  const session = (liveUid: string) => {
    const cmds: string[] = [];
    const s: any = { exec: async (cmd: string) => { cmds.push(cmd); return cmd.includes('get --raw') ? { code: 0, stdout: JSON.stringify({ metadata: { uid: liveUid } }), stderr: '' } : { code: 0, stdout: '', stderr: '' }; } };
    return { s, cmds };
  };
  it('deletes only when the uid still matches', async () => {
    const ok = session('uid-12345678');
    await new SshKube(ok.s, 'sudo -n k3s kubectl').deleteObject('job', 'apps', 'migrate', 'uid-12345678');
    expect(ok.cmds[1]).toBe("sudo -n k3s kubectl delete job 'migrate' -n 'apps' --wait=false --cascade=background");
    const changed = session('other-uid-1234');
    await expect(new SshKube(changed.s, 'kubectl').deleteObject('pod', 'apps', 'p', 'uid-12345678')).rejects.toThrow(/replaced/);
    expect(changed.cmds.some(c => c.includes(' delete '))).toBe(false);
  });
  it('rejects bad names, kinds and uids before running anything', async () => {
    const x = session('u');
    const k = new SshKube(x.s, 'kubectl');
    await expect(k.deleteObject('pod', 'Bad Name', 'p', 'uid-12345678')).rejects.toThrow();
    await expect(k.deleteObject('secret' as any, 'apps', 'p', 'uid-12345678')).rejects.toThrow();
    await expect(k.deleteObject('pod', 'apps', 'p', "x'; rm -rf /")).rejects.toThrow();
    expect(x.cmds).toEqual([]);
  });
});

describe('KubeGc.run', () => {
  const setup = () => {
    const deleted: string[] = [];
    const cmds: string[] = [];
    const lists: Record<string, any> = {
      '/api/v1/pods': { items: [pod('apps', 'evicted', 'Failed', { reason: 'Evicted' })] },
      '/apis/batch/v1/jobs': { items: [job('apps', 'migrate')] },
      '/apis/apps/v1/replicasets': { items: [rs('apps', 'web-1', 'web', 1, 0), rs('apps', 'web-2', 'web', 2, 1)] },
    };
    const transport: any = {
      getJson: async (path: string) => lists[path] ?? { items: [] },
      deleteObject: async (kind: string, ns: string, name: string, uid: string) => { if (name === 'evicted') throw new Error('403: forbidden'); deleted.push(`${kind} ${ns}/${name} ${uid}`); },
    };
    const sshSession: any = { exec: async (cmd: string) => {
      cmds.push(cmd);
      if (cmd.startsWith('df -P')) return { code: 0, stdout: 'Filesystem 1-blocks Used Available Capacity Mounted\n/dev/x 1000 500 500 50% /\n', stderr: '' };
      if (cmd.includes('crictl images')) return { code: 0, stdout: JSON.stringify({ images: [{ id: 'sha256:' + '1'.repeat(64), repoTags: [], repoDigests: [], size: '5000000' }, { id: 'sha256:' + '2'.repeat(64), repoTags: ['docker.io/library/used:1'], repoDigests: [], size: '1' }] }), stderr: '' };
      if (cmd.includes('crictl ps')) return { code: 0, stdout: JSON.stringify({ containers: [{ image: { image: 'docker.io/library/used:1' } }] }), stderr: '' };
      if (cmd.includes('crictl info')) return { code: 0, stdout: '{}', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    } };
    const host = { id: 'k1', orchestrator: 'kubernetes', status: 'online', conn_type: 'ssh', kube_cmd: 'sudo -n k3s kubectl' };
    const db: any = { prepare: () => ({ get: () => host, run: () => undefined }) };
    const events: string[] = [];
    const gc = new KubeGc(db, { get: () => sshSession } as any, { kubeTransport: async () => transport, pollHost: async () => undefined } as any, { logEvent: (_h: string, _t: string, _n: string, m: string) => events.push(m) } as any);
    return { gc, deleted, cmds, events };
  };
  it('scans objects and node images together', async () => {
    const { gc } = setup();
    const scan = await gc.scan('k1', true);
    expect(scan.items.map(i => `${i.group}:${i.name}`).sort()).toEqual(['failed-pod:apps/evicted', 'finished-job:apps/migrate', 'node-dangling-image:111111111111', 'old-replicaset:apps/web-1']);
    expect(scan.totals['node-dangling-image'].size).toBe(5e6);
    expect(scan.disk?.pct).toBe(50);
  });
  it('deletes what was picked with the uid it saw, removes images through crictl, refuses what is not junk, reports a refused delete', async () => {
    const { gc, deleted, cmds, events } = setup();
    const msg = await gc.run('k1', [
      { kind: 'job', id: 'apps/migrate' }, { kind: 'pod', id: 'apps/evicted' }, { kind: 'replicaset', id: 'apps/web-2' }, // web-2 is the live one
      { kind: 'image', id: 'sha256:' + '1'.repeat(64) }, { kind: 'image', id: 'sha256:' + '2'.repeat(64) },                  // second image is in use
    ], 'admin');
    expect(deleted).toEqual(['job apps/migrate uid-apps-migrate-00000']);
    expect(cmds.filter(c => c.includes(' rmi '))).toEqual([`sudo -n k3s crictl rmi 'sha256:${'1'.repeat(64)}'`]);
    expect(msg).toMatch(/removed 2 of 5 items.*3 items could not be removed/s);
    expect(events[0]).toMatch(/cluster cleanup by admin/);
    expect(events[0]).toMatch(/apps\/evicted \(403: forbidden\)/);
  });
});
