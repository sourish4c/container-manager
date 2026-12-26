import { describe, expect, it, beforeEach, vi } from 'vitest';
import { computeDesired, isFailed, DEFAULT_ALERTS, Monitor, type ContainerLite, type HostLite } from '../src/monitor.js';
import { buildCreateArgs, renderCreate, unsupportedReasons, UnsupportedConfig } from '../src/runargs.js';
import { redactEnv, redactLog, parseBytes, sq } from '../src/util.js';
import { normalize } from '../src/docker.js';
import { openDb } from '../src/db.js';
import { config } from '../src/config.js';

const host = (o: Partial<HostLite> = {}): HostLite => ({ id: 'h1', name: 'docker-01', status: 'online', orchestrator: 'docker', last_error: null, ...o });
const c = (o: Partial<ContainerLite>): ContainerLite => ({
  host_id: 'h1', name: 'x', state: 'running', exit_code: 0, oom_killed: 0, restart_policy: 'always', health: null, stack: null, last_running_at: 1, manual_stop: 0, ...o,
});

describe('computeDesired', () => {
  it('flags a stopped standalone container that was seen running', () => {
    const d = computeDesired([host()], [c({ name: 'a', state: 'exited', exit_code: 137 })], new Map(), DEFAULT_ALERTS);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ type: 'Container stopped', severity: 'critical', target: 'a' });
  });
  it('ignores containers never seen running, manual stops and finished one-shot jobs', () => {
    const list = [c({ name: 'never', state: 'exited', last_running_at: null }), c({ name: 'manual', state: 'exited', manual_stop: 1 }), c({ name: 'job', state: 'exited', restart_policy: 'no', exit_code: 0 })];
    expect(computeDesired([host()], list, new Map(), DEFAULT_ALERTS)).toEqual([]);
  });
  it('reports stack degraded and down, not per-container stopped', () => {
    const members = [c({ name: 'a', stack: 's', state: 'exited', exit_code: 1 }), c({ name: 'b', stack: 's' }), c({ name: 'c', stack: 's' })];
    const deg = computeDesired([host()], members, new Map(), DEFAULT_ALERTS);
    expect(deg.map(x => x.type)).toEqual(['Stack degraded']);
    const all = members.map(m => ({ ...m, state: 'exited', exit_code: 1 }));
    expect(computeDesired([host()], all, new Map(), DEFAULT_ALERTS).map(x => x.type)).toEqual(['Stack down']);
  });
  it('does not alert for a stack stopped from the UI', () => {
    const members = [c({ name: 'a', stack: 's', state: 'exited', manual_stop: 1 }), c({ name: 'b', stack: 's', state: 'exited', manual_stop: 1 })];
    expect(computeDesired([host()], members, new Map(), DEFAULT_ALERTS)).toEqual([]);
  });
  it('detects restart loops from die counts', () => {
    const counts = new Map([['h1|a', 3]]);
    const d = computeDesired([host()], [c({ name: 'a', state: 'restarting', exit_code: 137, oom_killed: 1 })], counts, DEFAULT_ALERTS);
    expect(d[0]).toMatchObject({ type: 'Restart loop', severity: 'critical' });
    expect(d[0]!.summary).toContain('OOM killed');
    expect(computeDesired([host()], [c({ name: 'a' })], new Map([['h1|a', 2]]), DEFAULT_ALERTS)).toEqual([]);
  });
  it('flags offline hosts and skips their containers', () => {
    const d = computeDesired([host({ status: 'offline', last_error: 'timeout' })], [c({ name: 'a', state: 'exited' })], new Map(), DEFAULT_ALERTS);
    expect(d.map(x => x.type)).toEqual(['Host unreachable']);
  });
  it('flags unhealthy running containers', () => {
    expect(computeDesired([host()], [c({ name: 'a', health: 'unhealthy' })], new Map(), DEFAULT_ALERTS)[0]).toMatchObject({ type: 'Unhealthy', severity: 'critical' });
  });
  it('isFailed rules', () => {
    expect(isFailed(c({ state: 'exited', exit_code: 0, restart_policy: 'unless-stopped' }))).toBe(true);
    expect(isFailed(c({ state: 'exited', exit_code: 0, restart_policy: '' }))).toBe(false);
    expect(isFailed(c({ state: 'exited', exit_code: 2, restart_policy: '' }))).toBe(true);
  });
});

describe('Monitor reconcile', () => {
  let db: ReturnType<typeof openDb>;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO hosts(id,name,address,ssh_user,status,created_at) VALUES('h1','docker-01','10.0.0.11','u','online',1)").run();
    config.slackWebhookDefault = 'https://hooks.slack.com/services/T/B/x';
    fetchMock = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  const addC = (o: Record<string, unknown>) => {
    const row = { id: 'h1/a', host_id: 'h1', container_id: 'a'.repeat(12), name: 'a', image: 'i', state: 'running', exit_code: 0, restart_policy: 'always', last_running_at: 1, manual_stop: 0, updated_at: 1, ...o };
    db.prepare(`INSERT OR REPLACE INTO containers(id,host_id,container_id,name,image,state,exit_code,restart_policy,last_running_at,manual_stop,updated_at) VALUES(@id,@host_id,@container_id,@name,@image,@state,@exit_code,@restart_policy,@last_running_at,@manual_stop,@updated_at)`).run(row);
  };
  it('opens one incident, notifies once, then resolves with a recovery message', async () => {
    const m = new Monitor(db, async () => 'line1\nPASSWORD=hunter2');
    addC({ state: 'exited', exit_code: 137 });
    await m.evaluate();
    await m.settle(); // notifications are delivered off the reconciliation path now
    await m.evaluate();
    await m.settle();
    expect(db.prepare("SELECT * FROM incidents WHERE state='open'").all()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(sent.attachments[0].title).toContain('Container stopped: a');
    expect(sent.attachments[0].text).not.toContain('hunter2');
    addC({ state: 'running' });
    await m.evaluate();
    await m.settle();
    expect(db.prepare("SELECT COUNT(*) n FROM incidents WHERE state='resolved'").get()).toEqual({ n: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse((fetchMock.mock.calls[1] as any)[1].body).attachments[0].title).toContain('Recovered');
  });
  it('does not retry or log Slack failures when no Slack webhook is configured', async () => {
    config.slackWebhookDefault = '';
    const m = new Monitor(db, async () => '');
    addC({ state: 'exited', exit_code: 1 });
    await m.evaluate();
    await m.settle();
    await m.evaluate();
    await m.settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect((db.prepare("SELECT COUNT(*) n FROM events WHERE type = 'alert-failed'").get() as { n: number }).n).toBe(0);
    expect(db.prepare("SELECT notified FROM incidents WHERE state = 'open'").get()).toEqual({ notified: 0 });
  });
  it('manual resolve silences until the condition clears', async () => {
    const m = new Monitor(db, async () => '');
    addC({ state: 'exited', exit_code: 1 });
    await m.evaluate();
    const id = (db.prepare("SELECT id FROM incidents WHERE state='open'").get() as { id: number }).id;
    expect(m.resolveManually(id)).toBe(true);
    await m.evaluate();
    expect(db.prepare("SELECT COUNT(*) n FROM incidents WHERE state='open'").get()).toEqual({ n: 0 });
    addC({ state: 'running' });
    await m.evaluate();
    addC({ state: 'exited', exit_code: 1 });
    await m.evaluate();
    expect(db.prepare("SELECT COUNT(*) n FROM incidents WHERE state='open'").get()).toEqual({ n: 1 });
  });
  it('records who resolved an incident manually', async () => {
    const m = new Monitor(db, async () => '');
    addC({ state: 'exited', exit_code: 1 });
    await m.evaluate();
    const id = (db.prepare("SELECT id FROM incidents WHERE state='open'").get() as { id: number }).id;
    expect(m.resolveManually(id, 'token:ci')).toBe(true);
    expect(db.prepare('SELECT resolved_by FROM incidents WHERE id = ?').get(id)).toEqual({ resolved_by: 'token:ci' });
    const ev = db.prepare("SELECT actor, category, message FROM events WHERE message LIKE '%resolved manually%' ORDER BY id DESC LIMIT 1").get() as { actor: string; category: string; message: string };
    expect(ev).toMatchObject({ actor: 'token:ci', category: 'edit' });
    expect(ev.message).toContain('by token:ci (API)');
  });
  it('restart events during a UI action are ignored', () => {
    const m = new Monitor(db, async () => '');
    m.expect('h1', 'a');
    m.onDockerEvent({ id: 'h1', name: 'docker-01' }, { time: 1, action: 'die', detail: '', id: 'x', name: 'a', exitCode: 0 });
    expect(db.prepare('SELECT COUNT(*) n FROM events').get()).toEqual({ n: 0 });
    m.onDockerEvent({ id: 'h1', name: 'docker-01' }, { time: 1, action: 'die', detail: '', id: 'x', name: 'b', exitCode: 1 });
    expect(db.prepare('SELECT COUNT(*) n FROM events').get()).toEqual({ n: 1 });
  });
});

describe('recreate args', () => {
  const img = { Config: { Env: ['PATH=/bin'], Labels: { 'org.x': '1' }, Entrypoint: ['/init'], Cmd: ['run'], WorkingDir: '/app', User: '' } };
  const base = () => ({
    Id: 'abcdef1234567890', Name: '/web',
    Config: { Hostname: 'abcdef123456', Env: ['PATH=/bin', 'TZ=UTC'], Labels: { 'org.x': '1', mine: 'yes' }, Entrypoint: ['/init'], Cmd: ['run'], WorkingDir: '/app', User: '' },
    HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '', HostPort: '8080' }] }, Binds: ['/data:/data:ro'], RestartPolicy: { Name: 'unless-stopped' }, NetworkMode: 'bridge', Memory: 536870912, CapAdd: ['NET_ADMIN'] },
    Mounts: [], NetworkSettings: { Networks: { bridge: {} } },
  });
  it('passes only non-default settings', () => {
    const a = buildCreateArgs(base(), img, 'web');
    expect(a).toContain('TZ=UTC');
    expect(a).not.toContain('PATH=/bin');
    expect(a).toEqual(expect.arrayContaining(['-l', 'mine=yes', '-p', '8080:80/tcp', '-v', '/data:/data:ro', '--restart', 'unless-stopped', '--memory', '536870912', '--cap-add', 'NET_ADMIN']));
    expect(a.indexOf('-l')).toBeGreaterThan(-1);
    expect(a.filter(x => x === '__IMAGE__')).toHaveLength(1);
    expect(a.at(-1)).toBe('__IMAGE__'); // entrypoint/cmd untouched, picked up from the new image
  });
  it('keeps custom command and entrypoint', () => {
    const b = base(); b.Config.Cmd = ['serve', '--x']; b.Config.Entrypoint = ['/custom', '-v'];
    const a = buildCreateArgs(b, img, 'web');
    const i = a.indexOf('__IMAGE__');
    expect(a).toEqual(expect.arrayContaining(['--entrypoint', '/custom']));
    expect(a.slice(i + 1)).toEqual(['-v', 'serve', '--x']);
  });
  it('refuses unsupported configs', () => {
    const b: any = base(); b.HostConfig.Links = ['db:db'];
    expect(unsupportedReasons(b)).toContain('legacy links');
    expect(() => buildCreateArgs(b, img, 'web')).toThrow(UnsupportedConfig);
    const v: any = base(); v.Mounts = [{ Type: 'volume', Name: 'a'.repeat(64), Destination: '/x' }];
    expect(() => buildCreateArgs(v, img, 'web')).toThrow(/anonymous/);
  });
  it('quotes every argument', () => {
    const b = base(); b.Config.Env = ['A=it\'s; rm -rf /'];
    const cmd = renderCreate(buildCreateArgs(b, img, 'web'), 'nginx:1');
    expect(cmd).toContain(`'A=it'\\''s; rm -rf /'`);
    expect(cmd.endsWith(`'nginx:1'`)).toBe(true);
  });
});

describe('helpers', () => {
  it('redacts env and logs', () => {
    expect(redactEnv(['DB_PASSWORD=x', 'TZ=UTC', 'API_KEY=y'])).toEqual(['DB_PASSWORD=redacted', 'TZ=UTC', 'API_KEY=redacted']);
    expect(redactEnv(['ENCRYPTION_KEY=enc', 'SIGNING_KEY=sig', 'AWS_ACCESS_KEY_ID=AKIA', 'TZ=UTC'])).toEqual(['ENCRYPTION_KEY=redacted', 'SIGNING_KEY=redacted', 'AWS_ACCESS_KEY_ID=redacted', 'TZ=UTC']);
    expect(redactLog('ENCRYPTION_KEY=enc SIGNING_KEY=sig login password=hunter2 ok')).not.toMatch(/enc|sig|hunter2/);
    expect(redactLog('Authorization: Bearer abcdef123456789')).not.toContain('abcdef123456789');
    expect(redactLog('postgres://u:pw@db/x')).not.toContain(':pw@');
  });
  it('parses byte units', () => {
    expect(parseBytes('12.5MiB')).toBe(13107200);
    expect(parseBytes('1GiB')).toBe(1073741824);
    expect(parseBytes('0B')).toBe(0);
  });
  it('shell-quotes', () => { expect(sq("a'b")).toBe(`'a'\\''b'`); });
  it('normalizes inspect output', () => {
    const s = normalize({ id: 'abc', name: '/pihole', image: 'p:1', imageId: 'sha256:1', state: { Status: 'running', StartedAt: new Date().toISOString(), ExitCode: 0, Health: { Status: 'healthy' } },
      restartCount: 2, policy: 'always', labels: { 'com.docker.compose.project': 'dns', 'com.docker.compose.service': 'pihole' }, ports: { '53/tcp': [{ HostIp: '0.0.0.0', HostPort: '53' }, { HostIp: '::', HostPort: '53' }], '443/tcp': null },
      mounts: [{ Type: 'bind', Source: '/opt/p', Destination: '/etc/pihole', RW: true }], networks: { dns_default: {} }, created: '' });
    expect(s).toMatchObject({ name: 'pihole', stack: 'dns', service: 'pihole', health: 'healthy', ports: ['53:53'], volumes: ['/opt/p:/etc/pihole'], networks: ['dns_default'] });
  });
});

describe('disk alert', () => {
  const a = { ...DEFAULT_ALERTS };
  const disk = (pct: number | null, o: Partial<HostLite> = {}) => host({ disk_pct: pct, disk_mount: '/var/lib/docker', ...o });
  it('fires at the threshold and not below', () => {
    expect(computeDesired([disk(84)], [], new Map(), a)).toEqual([]);
    const d = computeDesired([disk(85)], [], new Map(), a);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ key: 'disk|h1', type: 'Disk almost full', severity: 'warning', rule: 'disk', noLogs: true });
    expect(d[0]!.summary).toContain('85% used on /var/lib/docker');
  });
  it('is critical from 95%', () => {
    expect(computeDesired([disk(96)], [], new Map(), a)[0]!.severity).toBe('critical');
  });
  it('stays open until usage is more than 3 points below the threshold', () => {
    const open = new Set(['disk|h1']);
    expect(computeDesired([disk(82)], [], new Map(), a, open)).toHaveLength(1);
    expect(computeDesired([disk(81)], [], new Map(), a, open)).toEqual([]);
    expect(computeDesired([disk(83)], [], new Map(), a)).toEqual([]);
  });
  it('ignores offline hosts, unknown disk, and a custom threshold applies', () => {
    expect(computeDesired([disk(99, { status: 'offline' })], [], new Map(), a).map(x => x.type)).toEqual(['Host unreachable']);
    expect(computeDesired([disk(null)], [], new Map(), a)).toEqual([]);
    expect(computeDesired([disk(70)], [], new Map(), { ...a, diskPct: 70 })).toHaveLength(1);
  });
});
