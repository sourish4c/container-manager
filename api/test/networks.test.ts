import { describe, expect, it, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { gatewayLabel, isDefaultNetwork, parseNetworks, subnetLabel } from '../src/networks.js';
import { Poller } from '../src/poller.js';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';

const inspect = (o: Record<string, unknown>) => ({ Id: 'abc123def456', Name: 'net', Driver: 'bridge', Scope: 'local', IPAM: { Config: [] }, Labels: {}, ...o });

describe('parseNetworks', () => {
  it('reads the fields the page shows', () => {
    const [n] = parseNetworks([inspect({
      Name: 'infisical_default', Driver: 'bridge', Scope: 'local', Created: '2026-01-02T03:04:05.000000000Z',
      IPAM: { Config: [{ Subnet: '172.18.0.0/16', Gateway: '172.18.0.1' }] },
      Labels: { 'com.docker.compose.project': 'infisical' }, Internal: false, Attachable: false, EnableIPv6: true,
    })]);
    expect(n).toMatchObject({
      name: 'infisical_default', driver: 'bridge', scope: 'local', created: '2026-01-02T03:04:05.000000000Z',
      subnets: [{ subnet: '172.18.0.0/16', gateway: '172.18.0.1' }],
      composeProject: 'infisical', internal: false, attachable: false, ipv6: true,
    });
  });

  it('keeps several address pools and tolerates a missing gateway', () => {
    const [n] = parseNetworks([inspect({ Name: 'dual', IPAM: { Config: [{ Subnet: '172.19.0.0/16', Gateway: '172.19.0.1' }, { Subnet: 'fd00::/64' }] } })]);
    expect(n!.subnets).toEqual([{ subnet: '172.19.0.0/16', gateway: '172.19.0.1' }, { subnet: 'fd00::/64', gateway: null }]);
  });

  it('flags internal, attachable and ingress', () => {
    const [n] = parseNetworks([inspect({ Name: 'svc', Driver: 'overlay', Scope: 'swarm', Internal: true, Attachable: true, Ingress: true })]);
    expect(n).toMatchObject({ internal: true, attachable: true, ingress: true });
  });

  it('sorts custom networks first, then the defaults, each by name', () => {
    const names = parseNetworks([inspect({ Name: 'host' }), inspect({ Name: 'zebra' }), inspect({ Name: 'bridge' }), inspect({ Name: 'alpha' }), inspect({ Name: 'none' })])
      .map(n => n.name);
    expect(names).toEqual(['alpha', 'zebra', 'bridge', 'host', 'none']);
  });

  it('skips entries without a name and survives junk input', () => {
    expect(parseNetworks([inspect({ Name: '' }), inspect({ Name: '   ' }), inspect({ Name: 'ok' })])).toHaveLength(1);
    expect(parseNetworks(null)).toEqual([]);
    expect(parseNetworks({})).toEqual([]);
    expect(parseNetworks(['nope', 42])).toEqual([]);
    expect(parseNetworks([inspect({ Name: 'anon', Id: undefined })])[0]!.id).toBe('anon');
  });

  it('ignores a Compose label that is not a string and a broken IPAM block', () => {
    const [n] = parseNetworks([inspect({ Name: 'x', Labels: { 'com.docker.compose.project': 7 }, IPAM: { Config: 'nope' } })]);
    expect(n).toMatchObject({ composeProject: null, subnets: [] });
  });
});

describe('network labels', () => {
  it('knows the networks Docker creates itself', () => {
    expect(['bridge', 'host', 'none', 'ingress'].every(isDefaultNetwork)).toBe(true);
    expect(isDefaultNetwork('app_default')).toBe(false);
  });
  it('joins subnets and picks the first gateway', () => {
    expect(subnetLabel([{ subnet: '172.18.0.0/16', gateway: '172.18.0.1' }])).toBe('172.18.0.0/16');
    expect(subnetLabel([{ subnet: 'a', gateway: null }, { subnet: 'b', gateway: null }])).toBe('a, b');
    expect(subnetLabel([])).toBe('-');
    expect(gatewayLabel([{ subnet: 'a', gateway: null }, { subnet: 'b', gateway: '10.0.0.1' }])).toBe('10.0.0.1');
    expect(gatewayLabel([])).toBe('-');
  });
});

describe('poller network snapshot', () => {
  it('replaces the stored snapshot and keeps the columns in step with the parser', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, status, created_at) VALUES('h1','alpha','10.0.0.1','root','docker','online',1)").run();
    const poller = new Poller(db, {} as never, { logEvent() {} } as never);
    const nets = parseNetworks([
      { Id: 'id-one', Name: 'app_default', Driver: 'bridge', Scope: 'local', Created: '2026-01-01T00:00:00Z', IPAM: { Config: [{ Subnet: '172.18.0.0/16', Gateway: '172.18.0.1' }] }, Labels: { 'com.docker.compose.project': 'app' }, Internal: true },
      { Id: 'id-two', Name: 'bridge', Driver: 'bridge', Scope: 'local', IPAM: { Config: [] } },
    ]);
    (poller as unknown as { applyNetworks(hostId: string, nets: typeof nets): void }).applyNetworks('h1', nets);
    const rows = db.prepare('SELECT * FROM networks WHERE host_id = ? ORDER BY name').all('h1') as any[];
    expect(rows.map(r => r.name)).toEqual(['app_default', 'bridge']);
    expect(rows[0]).toMatchObject({ driver: 'bridge', scope: 'local', internal: 1, compose_project: 'app', created: '2026-01-01T00:00:00Z' });
    expect(JSON.parse(rows[0].subnets)).toEqual([{ subnet: '172.18.0.0/16', gateway: '172.18.0.1' }]);
    expect(rows[0].id).toBe('h1/id-one');

    // a second scan replaces the snapshot instead of duplicating it
    (poller as unknown as { applyNetworks(hostId: string, nets: typeof nets): void }).applyNetworks('h1', parseNetworks([{ Id: 'id-one', Name: 'app_default', Driver: 'bridge', Scope: 'local' }]));
    expect((db.prepare('SELECT COUNT(*) n FROM networks WHERE host_id = ?').get('h1') as { n: number }).n).toBe(1);
  });
});

describe('GET /api/networks', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let session: string;

  const seed = () => {
    db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, status, tags, created_at) VALUES('h1','alpha-host','10.0.0.1','root','docker','online','[\"prod\"]',1)").run();
    db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, status, tags, created_at) VALUES('h2','beta-host','10.0.0.2','root','docker','online','[\"media\"]',1)").run();
    db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, status, tags, created_at) VALUES('h3','k3s','10.0.0.3','root','kubernetes','online','[]',1)").run();
    db.prepare(`INSERT INTO networks(id, host_id, network_id, name, driver, scope, created, subnets, internal, attachable, ingress, ipv6, compose_project, scanned_at)
      VALUES('h1/n1','h1','n1','app_default','bridge','local',NULL,'[{"subnet":"172.18.0.0/16","gateway":"172.18.0.1"}]',0,0,0,0,'app',1000)`).run();
    db.prepare(`INSERT INTO networks(id, host_id, network_id, name, driver, scope, created, subnets, internal, attachable, ingress, ipv6, compose_project, scanned_at)
      VALUES('h1/n2','h1','n2','bridge','bridge','local',NULL,'[]',0,0,0,0,NULL,1000)`).run();
    db.prepare(`INSERT INTO networks(id, host_id, network_id, name, driver, scope, created, subnets, internal, attachable, ingress, ipv6, compose_project, scanned_at)
      VALUES('h1/n3','h1','n3','orphan_net','bridge','local',NULL,'[]',0,0,0,0,NULL,1000)`).run();
    db.prepare(`INSERT INTO networks(id, host_id, network_id, name, driver, scope, created, subnets, internal, attachable, ingress, ipv6, compose_project, scanned_at)
      VALUES('h2/n1','h2','n1','media_default','bridge','local',NULL,'[]',0,0,0,0,'media',1000)`).run();
    db.prepare(`INSERT INTO networks(id, host_id, network_id, name, driver, scope, created, subnets, internal, attachable, ingress, ipv6, compose_project, scanned_at)
      VALUES('h1/n4','h1','n4','none','null','local',NULL,'[]',0,0,0,0,NULL,1000)`).run();
    db.prepare(`INSERT INTO containers(id, host_id, container_id, name, image, state, networks, updated_at)
      VALUES('h1/aaa111bbb222','h1','aaa111bbb222ccc','web','nginx','running','["app_default","bridge"]',1)`).run();
    db.prepare(`INSERT INTO containers(id, host_id, container_id, name, image, state, networks, updated_at)
      VALUES('h2/bbb222ccc333','h2','bbb222ccc333ddd','jellyfin','jellyfin','running','["media_default"]',1)`).run();
  };

  beforeEach(async () => {
    db = openDb(':memory:');
    seed();
    app = fastify();
    await app.register(cookie);
    registerRoutes(app, {
      db,
      pool: {} as never, poller: {} as never, monitor: { logEvent() {} } as never, actions: {} as never,
      updates: {} as never, history: {} as never, gc: {} as never, kubeGc: {} as never, volumes: {} as never,
    });
    session = createSession(db).token;
  });

  const get = (url: string) => app.inject({ method: 'GET', url, cookies: { cm_session: session } });

  it('lists Docker networks with their attachments and flags defaults and unused ones', async () => {
    const res = await get('/api/networks');
    expect(res.statusCode).toBe(200);
    const body = res.json() as any;
    expect(body.networkCount).toBe(5);
    expect(body.hosts.map((h: any) => h.hostName)).toEqual(['alpha-host', 'beta-host']); // the cluster is skipped
    const alpha = body.hosts[0];
    expect(alpha.networks.map((n: any) => n.name)).toEqual(['app_default', 'orphan_net', 'bridge', 'none']);
    const app_net = alpha.networks.find((n: any) => n.name === 'app_default');
    expect(app_net).toMatchObject({ driver: 'bridge', subnet: '172.18.0.0/16', gateway: '172.18.0.1', composeProject: 'app', unused: false, isDefault: false });
    expect(app_net.containers).toEqual([{ id: 'h1/aaa111bbb222', name: 'web', stack: null, state: 'running' }]);
    const bridge = alpha.networks.find((n: any) => n.name === 'bridge');
    expect(bridge).toMatchObject({ isDefault: true, unused: false });
    expect(bridge.containers.map((c: any) => c.name)).toEqual(['web']); // attached because its container lists it
    const orphan = alpha.networks.find((n: any) => n.name === 'orphan_net');
    expect(orphan).toMatchObject({ unused: true, containers: [] });
    // a default network with nothing attached is not an orphan: shown, not flagged, not counted
    const none = alpha.networks.find((n: any) => n.name === 'none');
    expect(none).toMatchObject({ isDefault: true, unused: false, containers: [] });
    expect(body.unusedCount).toBe(1);
  });

  it('filters by host and by tag', async () => {
    const byHost = (await get('/api/networks?hostId=h2')).json() as any;
    expect(byHost.hosts).toHaveLength(1);
    expect(byHost.hosts[0].networks.map((n: any) => n.name)).toEqual(['media_default']);
    const byTag = (await get('/api/networks?tag=prod')).json() as any;
    expect(byTag.hosts.map((h: any) => h.hostName)).toEqual(['alpha-host']);
    const none = (await get('/api/networks?tag=nope')).json() as any;
    expect(none).toEqual({ hosts: [], networkCount: 0, unusedCount: 0 });
  });

  it('requires a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/networks' });
    expect(res.statusCode).toBe(401);
  });
});
