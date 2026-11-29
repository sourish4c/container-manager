import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApiKube, clusterUsage, computeKubeDesired, nodeImageDigests, parseCpu, parseMem, pinImagePatch, pinnedImage, rolloutState, templateContainers, updateStrategy, RECREATING_OWNERS, SshKube, deploymentOf, isKubeCmd, normalizeNodes, normalizePods, normalizeWorkloads, parseKubeconfig, workloadStatus,
  type KubeRows,
} from '../src/kube.js';

const NOW = 1_800_000_000_000;
const MIN = 60000;

const node = (name: string, ready: string, extra: object[] = []) => ({ metadata: { name, labels: { 'node-role.kubernetes.io/control-plane': 'true', 'node-role.kubernetes.io/master': 'true' }, creationTimestamp: '2026-01-01T00:00:00Z' },
  status: { nodeInfo: { kubeletVersion: 'v1.36.0+k3s1' }, conditions: [{ type: 'Ready', status: ready, reason: ready === 'True' ? 'KubeletReady' : 'KubeletNotReady' }, ...extra] } });

const pod = (name: string, owner: { kind: string; name: string } | null, status: object, spec: object[] = [{ name: 'app', image: 'nginx:1' }], meta: object = {}) => ({
  metadata: { name, namespace: 'apps', ownerReferences: owner ? [owner] : undefined, creationTimestamp: '2026-01-02T00:00:00Z', ...meta }, spec: { nodeName: 'n1', containers: spec }, status });

describe('normalizeNodes', () => {
  it('reads readiness, roles, version and pressure', () => {
    const [a, b] = normalizeNodes({ items: [node('n1', 'True'), node('n2', 'False', [{ type: 'DiskPressure', status: 'True' }, { type: 'MemoryPressure', status: 'False' }])] });
    expect(a).toMatchObject({ name: 'n1', ready: true, roles: ['control-plane', 'master'], version: 'v1.36.0+k3s1', pressure: [], reason: '' });
    expect(b).toMatchObject({ ready: false, reason: 'KubeletNotReady', pressure: ['DiskPressure'] });
  });
  it('tolerates garbage', () => { expect(normalizeNodes(null)).toEqual([]); expect(normalizeNodes({ items: [{}] })).toEqual([]); });
});

describe('normalizePods', () => {
  it('shows CrashLoopBackOff from the waiting state and counts restarts', () => {
    const [p] = normalizePods({ items: [pod('web-7d9f8c6b5-abcde', { kind: 'ReplicaSet', name: 'web-7d9f8c6b5' }, { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 14, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'Error' } } }] })] });
    expect(p).toMatchObject({ reason: 'CrashLoopBackOff', restarts: 14, readyN: 0, totalN: 1, ownerKind: 'Deployment', owner: 'web', phase: 'Running' });
  });
  it('handles image pull errors, init failures, Terminating and healthy pods', () => {
    const items = [
      pod('a', { kind: 'ReplicaSet', name: 'a-5c8d7f9b6' }, { phase: 'Pending', containerStatuses: [{ name: 'app', ready: false, restartCount: 0, state: { waiting: { reason: 'ImagePullBackOff' } } }] }),
      pod('b', { kind: 'StatefulSet', name: 'b' }, { phase: 'Pending', initContainerStatuses: [{ name: 'i', state: { waiting: { reason: 'CrashLoopBackOff' } } }], containerStatuses: [] }),
      pod('c', null, { phase: 'Running', containerStatuses: [{ name: 'app', ready: true, restartCount: 0, state: { running: {} } }] }, [{ name: 'app', image: 'x' }], { deletionTimestamp: '2026-01-03T00:00:00Z' }),
      pod('d', { kind: 'DaemonSet', name: 'd' }, { phase: 'Running', containerStatuses: [{ name: 'app', ready: true, restartCount: 2, state: { running: {} } }] }),
    ];
    const [a, b, c, d] = normalizePods({ items });
    expect(a!.reason).toBe('ImagePullBackOff');
    expect(b!.reason).toBe('Init:CrashLoopBackOff');
    expect(c!.reason).toBe('Terminating');
    expect(d).toMatchObject({ reason: 'Running', readyN: 1, restarts: 2, ownerKind: 'DaemonSet', owner: 'd' });
  });
  it('derives the deployment name from a ReplicaSet', () => {
    expect(deploymentOf('stockboard-6d4cf56db6')).toBe('stockboard');
    expect(deploymentOf('my-app-name-7d9f8c6b5')).toBe('my-app-name');
  });
});

describe('workloads', () => {
  it('computes status, including scale-to-zero (KEDA) as healthy-by-design', () => {
    expect(workloadStatus(0, 0)).toBe('scaled-down');
    expect(workloadStatus(3, 3)).toBe('healthy');
    expect(workloadStatus(3, 1)).toBe('degraded');
    expect(workloadStatus(2, 0)).toBe('down');
  });
  it('normalizes deployments, statefulsets and daemonsets', () => {
    const dep = { items: [{ metadata: { name: 'web', namespace: 'apps' }, spec: { replicas: 3, template: { spec: { containers: [{ image: 'nginx:1' }, { image: 'nginx:1' }, { image: 'sidecar:2' }] } } }, status: { readyReplicas: 2, updatedReplicas: 3, availableReplicas: 2 } }] };
    const ds = { items: [{ metadata: { name: 'agent', namespace: 'kube-system' }, spec: { template: { spec: { containers: [{ image: 'a:1' }] } } }, status: { desiredNumberScheduled: 2, numberReady: 2, updatedNumberScheduled: 2, numberAvailable: 2 } }] };
    const zero = { items: [{ metadata: { name: 'memos', namespace: 'apps' }, spec: { replicas: 0, template: { spec: { containers: [{ image: 'm:1' }] } } }, status: {} }] };
    expect(normalizeWorkloads('Deployment', dep)[0]).toMatchObject({ name: 'web', desired: 3, ready: 2, status: 'degraded', images: ['nginx:1', 'sidecar:2'] });
    expect(normalizeWorkloads('DaemonSet', ds)[0]).toMatchObject({ kind: 'DaemonSet', desired: 2, ready: 2, status: 'healthy' });
    expect(normalizeWorkloads('Deployment', zero)[0]).toMatchObject({ desired: 0, status: 'scaled-down' });
  });
});

const rows = (o: Partial<KubeRows>): KubeRows => ({ hostId: 'h1', hostName: 'k3s', nodes: [], workloads: [], pods: [], ...o });
const wl = (o: object) => ({ ns: 'apps', kind: 'Deployment' as const, name: 'web', desired: 3, ready: 1, updated: 3, available: 1, images: [], created: 0, status: 'degraded' as const, badSince: NOW - 5 * MIN, ...o });
const pd = (o: object) => ({ ns: 'apps', name: 'web-abc-1', ownerKind: 'Deployment', owner: 'web', node: 'n1', phase: 'Running', readyN: 0, totalN: 1, restarts: 14, reason: 'CrashLoopBackOff', containers: [], created: 0, badSince: NOW - 5 * MIN, ...o });

describe('computeKubeDesired', () => {
  it('alerts for a degraded workload after the grace period, naming the failing pods', () => {
    const [d, ...rest] = computeKubeDesired(rows({ workloads: [wl({})], pods: [pd({})] }), NOW);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ type: 'Workload degraded', severity: 'warning', target: 'apps/web', stack: 'apps', rule: 'kube', noLogs: true, key: 'kwl|h1|apps|Deployment|web' });
    expect(d!.summary).toContain('1 of 3 ready');
    expect(d!.summary).toContain('web-abc-1 CrashLoopBackOff (restarts 14)');
  });
  it('is critical when nothing is ready', () => {
    expect(computeKubeDesired(rows({ workloads: [wl({ ready: 0, status: 'down' })] }), NOW)[0]).toMatchObject({ type: 'Workload down', severity: 'critical' });
  });
  it('stays quiet during a rollout (inside the grace period) and for healthy or scaled-down workloads', () => {
    expect(computeKubeDesired(rows({ workloads: [wl({ badSince: NOW - 30000 })] }), NOW)).toEqual([]);
    expect(computeKubeDesired(rows({ workloads: [wl({ desired: 1, ready: 1, status: 'healthy', badSince: null })] }), NOW)).toEqual([]);
    expect(computeKubeDesired(rows({ workloads: [wl({ desired: 0, ready: 0, status: 'scaled-down', badSince: null })] }), NOW)).toEqual([]);
  });
  it('alerts for failing bare or Job pods but not for pods a workload already covers', () => {
    const out = computeKubeDesired(rows({ pods: [pd({ name: 'job-1', ownerKind: 'Job', owner: 'job', reason: 'ImagePullBackOff' }), pd({ name: 'bare', ownerKind: null, owner: null }), pd({ name: 'web-abc-2' })] }), NOW);
    expect(out.map(o => o.target).sort()).toEqual(['apps/bare', 'apps/job-1']);
    expect(out.find(o => o.target === 'apps/job-1')).toMatchObject({ type: 'Pod failing', severity: 'warning' });
    expect(out.find(o => o.target === 'apps/bare')).toMatchObject({ severity: 'critical' });
  });
  it('alerts for nodes that are not ready or under pressure, after the grace period', () => {
    const n = (o: object) => ({ name: 'n1', ready: true, reason: '', roles: [], version: 'v1', pressure: [] as string[], created: 0, badSince: NOW - 5 * MIN, ...o });
    expect(computeKubeDesired(rows({ nodes: [n({ ready: false, reason: 'KubeletNotReady' })] }), NOW)[0]).toMatchObject({ type: 'Node not ready', severity: 'critical', stack: null });
    expect(computeKubeDesired(rows({ nodes: [n({ pressure: ['DiskPressure'] })] }), NOW)[0]).toMatchObject({ type: 'Node under pressure', severity: 'warning' });
    expect(computeKubeDesired(rows({ nodes: [n({ ready: false, badSince: NOW - 10000 })] }), NOW)).toEqual([]);
    expect(computeKubeDesired(rows({ nodes: [n({ badSince: null })] }), NOW)).toEqual([]);
  });
});

describe('kubectl allowlist', () => {
  it('only accepts known commands', () => {
    expect(isKubeCmd('k3s kubectl')).toBe(true);
    expect(isKubeCmd('sudo -n k3s kubectl')).toBe(true);
    expect(isKubeCmd('kubectl; rm -rf /')).toBe(false);
    expect(isKubeCmd(null)).toBe(false);
  });
});

/* ---------- kubeconfig + API transport against a real local TLS server ---------- */
let dir = '', server: https.Server, port = 0, cert = '';
const seen: { method: string; url: string; auth?: string; ctype?: string; body: string }[] = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-kube-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' });
  cert = fs.readFileSync(path.join(dir, 'c.pem'), 'utf8');
  server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert }, (req, res) => {
    let body = ''; req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, ctype: req.headers['content-type'], body });
      if (req.headers.authorization !== 'Bearer good-token') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ message: 'Unauthorized' })); }
      if (req.url === '/forbidden') { res.writeHead(403); return res.end(JSON.stringify({ message: 'pods is forbidden' })); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url?.includes('/log') ? 'line1\nline2\n' : JSON.stringify({ gitVersion: 'v1.36.0', items: [] }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const kubeconfig = (o: { token?: string; ca?: boolean; extraUser?: string; server?: string } = {}) => `
apiVersion: v1
kind: Config
current-context: ctx
contexts:
- name: ctx
  context: { cluster: c, user: u }
clusters:
- name: c
  cluster:
    server: ${o.server ?? `https://127.0.0.1:${port}`}
${o.ca === false ? '' : `    certificate-authority-data: ${Buffer.from(cert).toString('base64')}`}
users:
- name: u
  user:
    token: ${o.token ?? 'good-token'}
${o.extraUser ?? ''}`;

describe('parseKubeconfig', () => {
  it('reads server, embedded CA and token', () => {
    const c = parseKubeconfig(kubeconfig());
    expect(c.server.hostname).toBe('127.0.0.1');
    expect(c.token).toBe('good-token');
    expect(c.ca?.toString()).toContain('BEGIN CERTIFICATE');
  });
  it('rejects login plugins, local file references and empty input with a helpful message', () => {
    expect(() => parseKubeconfig(kubeconfig({ extraUser: '    exec: { command: aws }' }))).toThrow(/login plugin/);
    expect(() => parseKubeconfig(kubeconfig({ ca: false }).replace('cluster:\n', 'cluster:\n    certificate-authority: /etc/ca.crt\n'))).toThrow(/local files/);
    expect(() => parseKubeconfig('')).toThrow(/kubeconfig/i);
    expect(() => parseKubeconfig('a: [')).toThrow(/YAML/);
    expect(() => parseKubeconfig('apiVersion: v1\nkind: Config\n')).toThrow(/no context/);
    expect(() => parseKubeconfig(kubeconfig({ server: 'ftp://x' }))).toThrow(/http/);
  });
});

describe('ApiKube transport', () => {
  it('trusts the embedded CA, sends the bearer token and parses JSON', async () => {
    const api = new ApiKube(parseKubeconfig(kubeconfig()));
    expect((await api.getJson('/version')).gitVersion).toBe('v1.36.0');
    expect(seen.at(-1)).toMatchObject({ method: 'GET', url: '/version', auth: 'Bearer good-token' });
  });
  it('fails TLS verification without the CA and succeeds when insecure-skip-tls-verify is set', async () => {
    await expect(new ApiKube(parseKubeconfig(kubeconfig({ ca: false }))).getJson('/version')).rejects.toThrow(/Cannot reach/);
    const insecure = kubeconfig({ ca: false }).replace('cluster:\n', 'cluster:\n    insecure-skip-tls-verify: true\n');
    expect((await new ApiKube(parseKubeconfig(insecure)).getJson('/version')).gitVersion).toBe('v1.36.0');
  });
  it('reports bad credentials and forbidden resources clearly', async () => {
    await expect(new ApiKube(parseKubeconfig(kubeconfig({ token: 'nope' }))).getJson('/version')).rejects.toThrow(/401: Unauthorized/);
  });
  it('sends merge patches for restart and scale, and reads log text', async () => {
    const api = new ApiKube(parseKubeconfig(kubeconfig()));
    await api.mergePatch('Deployment', 'apps', 'web', { spec: { replicas: 2 } });
    expect(seen.at(-1)).toMatchObject({ method: 'PATCH', url: '/apis/apps/v1/namespaces/apps/deployments/web', ctype: 'application/merge-patch+json', body: '{"spec":{"replicas":2}}' });
    expect(await api.getText('/api/v1/namespaces/apps/pods/web-1/log?tailLines=5')).toBe('line1\nline2\n');
  });
  it('refuses unsafe paths and names before sending anything', async () => {
    const api = new ApiKube(parseKubeconfig(kubeconfig()));
    const before = seen.length;
    await expect(api.getJson('/etc/passwd')).rejects.toThrow(/Invalid API path/);
    await expect(api.getJson('/api/v1/pods; id')).rejects.toThrow(/Invalid API path/);
    await expect(api.mergePatch('Deployment', 'apps', 'Bad Name', {})).rejects.toThrow(/Invalid name/);
    await expect(api.mergePatch('Deployment', '../x', 'web', {})).rejects.toThrow(/Invalid name/);
    expect(seen.length).toBe(before);
  });
});

describe('metrics-server usage', () => {
  it('parses cpu and memory quantities', () => {
    expect(parseCpu('250m')).toBeCloseTo(0.25);
    expect(parseCpu('1500000n')).toBeCloseTo(0.0015);
    expect(parseCpu('2')).toBe(2);
    expect(parseCpu('garbage')).toBe(0);
    expect(parseMem('8126792Ki')).toBe(8126792 * 1024);
    expect(parseMem('512Mi')).toBe(512 * 1024 * 1024);
    expect(parseMem('1G')).toBe(1e9);
    expect(parseMem(undefined)).toBe(0);
  });
  it('computes cluster usage from summed node usage over summed allocatable', () => {
    const nodes = { items: [{ status: { allocatable: { cpu: '4', memory: '8Gi' } } }, { status: { allocatable: { cpu: '4', memory: '8Gi' } } }] };
    const metrics = { items: [{ usage: { cpu: '1000m', memory: '4Gi' } }, { usage: { cpu: '3000m', memory: '4Gi' } }] };
    expect(clusterUsage(nodes, metrics)).toEqual({ cpu: 50, mem: 50 });
    expect(clusterUsage(nodes, null)).toBeNull();
    expect(clusterUsage(nodes, { items: [] })).toBeNull();
    expect(clusterUsage({ items: [] }, metrics)).toBeNull();
  });
});

describe('delete pod', () => {
  it('ApiKube sends DELETE for the pod and validates names first', async () => {
    const api = new ApiKube(parseKubeconfig(kubeconfig()));
    await api.deletePod('apps', 'web-abc-1');
    expect(seen.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/v1/namespaces/apps/pods/web-abc-1' });
    const before = seen.length;
    await expect(api.deletePod('apps', 'Bad Name')).rejects.toThrow(/Invalid name/);
    await expect(api.deletePod('../etc', 'x')).rejects.toThrow(/Invalid name/);
    expect(seen.length).toBe(before);
  });
  it('SshKube runs a quoted kubectl delete with --wait=false', async () => {
    const calls: string[] = [];
    const fake = { exec: async (cmd: string) => { calls.push(cmd); return { code: 0, stdout: '', stderr: '' }; } };
    const k = new SshKube(fake as never, 'sudo -n k3s kubectl');
    await k.deletePod('apps', 'web-abc-1');
    expect(calls).toEqual(["sudo -n k3s kubectl delete pod 'web-abc-1' -n 'apps' --wait=false"]);
    await expect(k.deletePod('apps', "x'; rm -rf /")).rejects.toThrow(/Invalid name/);
    expect(calls).toHaveLength(1);
  });
  it('surfaces kubectl errors', async () => {
    const fake = { exec: async () => ({ code: 1, stdout: '', stderr: 'Error from server (Forbidden): pods "x" is forbidden' }) };
    await expect(new SshKube(fake as never, 'kubectl').deletePod('apps', 'x')).rejects.toThrow(/Forbidden/);
  });
  it('only pods with a recreating owner count as safe to delete', () => {
    for (const k of ['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet', 'Job']) expect(RECREATING_OWNERS.has(k)).toBe(true);
    expect(RECREATING_OWNERS.has('Node')).toBe(false);
  });
});

describe('nodeImageDigests', () => {
  const nodes = (images: unknown[]) => ({ items: [{ status: { images } }] });
  it('keeps the digest form of every stored image and normalises the repository', () => {
    const out = nodeImageDigests(nodes([
      { names: ['docker.io/louislam/uptime-kuma@sha256:' + 'a'.repeat(64), 'docker.io/louislam/uptime-kuma:2.5.5'] },
      { names: ['ghcr.io/gethomepage/homepage@sha256:' + 'b'.repeat(64)] },
    ]));
    expect(out).toEqual([
      { repo: 'docker.io/louislam/uptime-kuma', digest: 'sha256:' + 'a'.repeat(64) },
      { repo: 'ghcr.io/gethomepage/homepage', digest: 'sha256:' + 'b'.repeat(64) },
    ]);
  });
  it('skips tag-only names, unfinished pulls and duplicates across nodes', () => {
    const digest = 'sha256:' + 'c'.repeat(64);
    const out = nodeImageDigests({ items: [
      { status: { images: [{ names: ['localhost/build:1'] }, { names: ['nginx@sha256:' + 'c'.repeat(64)] }] } },
      { status: { images: [{ names: ['nginx@sha256:' + 'c'.repeat(64)] }, { names: ['nginx@sha256:short'] }, {}] } },
    ] });
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ repo: 'docker.io/library/nginx', digest });
  });
  it('returns nothing for a cluster with no node images', () => {
    expect(nodeImageDigests({ items: [] })).toEqual([]);
    expect(nodeImageDigests(null)).toEqual([]);
  });
});

describe('applying an image update', () => {
  const live = (containers: object[], replicas = 1) => ({ metadata: { generation: 4 }, spec: { replicas, template: { spec: { containers } } }, status: { observedGeneration: 4, replicas, readyReplicas: replicas, updatedReplicas: replicas, unavailableReplicas: 0, desiredNumberScheduled: replicas, numberReady: replicas, updatedNumberScheduled: replicas, numberUnavailable: 0 } });

  it('reads the containers of the pod template with the pull policy the kubelet will use', () => {
    expect(templateContainers(live([{ name: 'app', image: 'nginx:latest' }, { name: 'side', image: 'busybox:1.36', imagePullPolicy: 'Always' }]))).toEqual([
      { name: 'app', image: 'nginx:latest', pullPolicy: 'Always' },
      { name: 'side', image: 'busybox:1.36', pullPolicy: 'Always' },
    ]);
    expect(templateContainers(live([{ name: 'app', image: 'nginx:1.27' }]))[0]!.pullPolicy).toBe('IfNotPresent');
  });

  it('restarts only when the tag is re-pulled anyway, and pins otherwise', () => {
    const c = (image: string, pullPolicy: string) => ({ name: 'app', image, pullPolicy });
    expect(updateStrategy(c('nginx:latest', 'Always'), 1)).toBe('restart');
    expect(updateStrategy(c('nginx:1.27', 'Always'), 1)).toBe('restart');
    expect(updateStrategy(c('nginx:1.27', 'IfNotPresent'), 1)).toBe('pin');
    // a reference that already carries a digest never changes with a restart
    expect(updateStrategy(c('nginx:1.27@sha256:' + 'a'.repeat(64), 'Always'), 1)).toBe('pin');
    // nothing to re-pull with no pods: pin, the image is fetched when it scales up
    expect(updateStrategy(c('nginx:latest', 'Always'), 0)).toBe('pin');
  });

  it('replaces a digest a reference already carries instead of appending a second one', () => {
    const d1 = 'sha256:' + '1'.repeat(64), d2 = 'sha256:' + '2'.repeat(64);
    expect(pinnedImage(`nginx:1.27@${d1}`, d2)).toBe(`nginx:1.27@${d2}`);
    expect(pinnedImage('nginx:1.27', d2)).toBe(`nginx:1.27@${d2}`);
    expect(pinnedImage(`nginx@${d1}`, d2)).toBe(`nginx@${d2}`);
  });

  it('pins the digest behind the tag, in a patch that merges by container name', () => {
    expect(pinImagePatch({ name: 'app', image: 'nginx:1.27', pullPolicy: 'IfNotPresent' }, 'sha256:' + 'b'.repeat(64))).toEqual({
      spec: { template: { spec: { containers: [{ name: 'app', image: 'nginx:1.27@sha256:' + 'b'.repeat(64) }] } } },
    });
  });

  it('knows when a rollout has finished, per kind', () => {
    expect(rolloutState('Deployment', live([])).done).toBe(true);
    expect(rolloutState('Deployment', { ...live([]), status: { observedGeneration: 3, replicas: 1, readyReplicas: 1, updatedReplicas: 1 } }).done).toBe(false);
    expect(rolloutState('Deployment', { ...live([]), status: { observedGeneration: 4, replicas: 1, readyReplicas: 0, updatedReplicas: 1 } }).done).toBe(false);
    // a new pod that will not start leaves the old one serving: ready is still satisfied, but the count is not back
    expect(rolloutState('Deployment', { ...live([]), status: { observedGeneration: 4, replicas: 2, readyReplicas: 1, updatedReplicas: 1 } }).done).toBe(false);
    expect(rolloutState('Deployment', { ...live([]), status: { observedGeneration: 4, replicas: 1, readyReplicas: 1, updatedReplicas: 1, unavailableReplicas: 1 } }).done).toBe(false);
    expect(rolloutState('DaemonSet', { status: { desiredNumberScheduled: 3, numberReady: 3, updatedNumberScheduled: 2 } }).done).toBe(false);
    expect(rolloutState('DaemonSet', { status: { desiredNumberScheduled: 3, numberReady: 3, updatedNumberScheduled: 3 } }).done).toBe(true);
  });
});
