import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { normalize, type PortBinding } from '../src/docker.js';
import {
  buildPortMap,
  findConflicts,
  ipOverlaps,
  suggestFreePorts,
  type ContainerDbRow,
  type PortEntry,
} from '../src/ports.js';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';

describe('ports logic & normalize', () => {
  it('normalizes docker inspect JSON with active and configured bindings', () => {
    const inspectJson = {
      id: 'c1234567890123456789',
      name: '/web-service',
      state: { Status: 'running', StartedAt: '2026-04-18T10:00:00Z' },
      labels: { 'com.docker.compose.project': 'my-stack' },
      // NetworkSettings.Ports: active bindings
      ports: {
        '80/tcp': [
          { HostIp: '0.0.0.0', HostPort: '8080' },
          { HostIp: '::', HostPort: '8080' },
        ],
        '443/tcp': [
          { HostIp: '127.0.0.1', HostPort: '8443' },
        ],
        '53/udp': [
          { HostIp: '0.0.0.0', HostPort: '5353' },
        ],
        '9000/tcp': null, // unmapped container port
      },
      // HostConfig.PortBindings: configured bindings
      bindings: {
        '80/tcp': [
          { HostIp: '0.0.0.0', HostPort: '8080' },
        ],
        '443/tcp': [
          { HostIp: '127.0.0.1', HostPort: '8443' },
        ],
        '53/udp': [
          { HostIp: '0.0.0.0', HostPort: '5353' },
        ],
        '8081/tcp': [
          { HostIp: '', HostPort: '0' }, // random port: should skip
        ],
        '8082/tcp': [
          { HostIp: '0.0.0.0', HostPort: '99999' }, // invalid port > 65535: should skip
        ],
      },
    };

    const snap = normalize(inspectJson);

    // Old ports array output must be unchanged
    expect(snap.ports).toEqual(expect.arrayContaining(['8080:80', '8443:443', '5353:53/udp']));

    // New portMap
    // 8080: 0.0.0.0 and :: merged into one entry with hostIp: ''
    const p80 = snap.portMap.find(p => p.containerPort === 80);
    expect(p80).toEqual({
      hostIp: '',
      hostPort: 8080,
      containerPort: 80,
      proto: 'tcp',
      active: true,
    });

    // 8443: 127.0.0.1 kept
    const p443 = snap.portMap.find(p => p.containerPort === 443);
    expect(p443).toEqual({
      hostIp: '127.0.0.1',
      hostPort: 8443,
      containerPort: 443,
      proto: 'tcp',
      active: true,
    });

    // 5353: udp
    const p53 = snap.portMap.find(p => p.containerPort === 53);
    expect(p53).toEqual({
      hostIp: '',
      hostPort: 5353,
      containerPort: 53,
      proto: 'udp',
      active: true,
    });

    // Configured binding matching active binding was not duplicated
    expect(snap.portMap.filter(p => p.hostPort === 8080)).toHaveLength(1);
    expect(snap.portMap.filter(p => p.hostPort === 8443)).toHaveLength(1);
    expect(snap.portMap.filter(p => p.hostPort === 5353)).toHaveLength(1);

    // Random port and invalid port were skipped
    expect(snap.portMap.some(p => p.containerPort === 8081)).toBe(false);
    expect(snap.portMap.some(p => p.containerPort === 8082)).toBe(false);
  });

  it('normalizes stopped container with configured bindings (active: false)', () => {
    const inspectJson = {
      id: 'c-stopped',
      name: '/db-stopped',
      state: { Status: 'exited', ExitCode: 0 },
      ports: {}, // NetworkSettings.Ports is empty when stopped
      bindings: {
        '5432/tcp': [
          { HostIp: '0.0.0.0', HostPort: '5432' },
          { HostIp: '::', HostPort: '5432' },
        ],
      },
    };

    const snap = normalize(inspectJson);
    expect(snap.ports).toEqual([]); // old ports column empty when stopped
    expect(snap.portMap).toEqual([
      {
        hostIp: '',
        hostPort: 5432,
        containerPort: 5432,
        proto: 'tcp',
        active: false,
      },
    ]);
  });

  it('handles missing bindings safely (older daemon output or cached inspect)', () => {
    const inspectJson = {
      id: 'c-legacy',
      name: '/legacy',
      state: { Status: 'running' },
      ports: {
        '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '3000' }],
      },
    };

    expect(() => normalize(inspectJson)).not.toThrow();
    const snap = normalize(inspectJson);
    expect(snap.portMap).toHaveLength(1);
    expect(snap.portMap[0].hostPort).toBe(3000);
  });

  describe('ipOverlaps helper', () => {
    it('checks wildcard and specific ip overlap correctly', () => {
      expect(ipOverlaps('', '127.0.0.1')).toBe(true);
      expect(ipOverlaps('0.0.0.0', '192.168.1.20')).toBe(true);
      expect(ipOverlaps('::', '192.168.1.20')).toBe(true);
      expect(ipOverlaps('127.0.0.1', '')).toBe(true);
      expect(ipOverlaps('127.0.0.1', '127.0.0.1')).toBe(true);
      expect(ipOverlaps('127.0.0.1', '192.168.1.20')).toBe(false);
    });
  });

  describe('findConflicts', () => {
    const makeEntry = (
      containerId: string,
      name: string,
      hostPort: number,
      proto: 'tcp' | 'udp',
      hostIp: string,
      active: boolean
    ): PortEntry => ({
      proto,
      hostPort,
      hostIp,
      container: { id: containerId, name, stack: null, state: active ? 'running' : 'exited' },
      containerPort: hostPort,
      active,
    });

    it('detects will-fail-to-start when one is active and one is inactive on overlapping IP', () => {
      const entries: PortEntry[] = [
        makeEntry('c1', 'web-running', 80, 'tcp', '', true),
        makeEntry('c2', 'web-backup', 80, 'tcp', '', false),
      ];

      const conflicts = findConflicts('h1', entries);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].kind).toBe('will-fail-to-start');
      expect(conflicts[0].explanation).toContain("held by running container 'web-running'");
      expect(conflicts[0].explanation).toContain("stopped container 'web-backup' will fail to start");
    });

    it('detects latent clash when both are inactive', () => {
      const entries: PortEntry[] = [
        makeEntry('c1', 'stopped-1', 8080, 'tcp', '', false),
        makeEntry('c2', 'stopped-2', 8080, 'tcp', '', false),
      ];

      const conflicts = findConflicts('h1', entries);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].kind).toBe('latent');
      expect(conflicts[0].explanation).toContain('whichever starts first will hold the port');
    });

    it('detects duplicate-active clash if two active entries exist on same port', () => {
      const entries: PortEntry[] = [
        makeEntry('c1', 'active-1', 9000, 'tcp', '', true),
        makeEntry('c2', 'active-2', 9000, 'tcp', '', true),
      ];

      const conflicts = findConflicts('h1', entries);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].kind).toBe('duplicate-active');
      expect(conflicts[0].explanation).toContain('stale inspection data');
    });

    it('does not clash for different protocols', () => {
      const entries: PortEntry[] = [
        makeEntry('c1', 'dns-tcp', 53, 'tcp', '', true),
        makeEntry('c2', 'dns-udp', 53, 'udp', '', true),
      ];

      const conflicts = findConflicts('h1', entries);
      expect(conflicts).toHaveLength(0);
    });

    it('does not clash for different specific IP addresses', () => {
      const entries: PortEntry[] = [
        makeEntry('c1', 'web-local', 80, 'tcp', '127.0.0.1', true),
        makeEntry('c2', 'web-lan', 80, 'tcp', '192.168.1.100', true),
      ];

      const conflicts = findConflicts('h1', entries);
      expect(conflicts).toHaveLength(0);
    });

    it('clashes for wildcard vs specific IP address', () => {
      const entries: PortEntry[] = [
        makeEntry('c1', 'web-all', 80, 'tcp', '', true),
        makeEntry('c2', 'web-lan', 80, 'tcp', '192.168.1.100', false),
      ];

      const conflicts = findConflicts('h1', entries);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].kind).toBe('will-fail-to-start');
    });

    it('does not clash within the same container', () => {
      const entries: PortEntry[] = [
        makeEntry('c1', 'multi-port', 80, 'tcp', '127.0.0.1', true),
        makeEntry('c1', 'multi-port', 80, 'tcp', '192.168.1.20', true),
      ];

      const conflicts = findConflicts('h1', entries);
      expect(conflicts).toHaveLength(0);
    });
  });

  describe('suggestFreePorts', () => {
    it('skips used ports and respects protocol and from boundaries', () => {
      const entries: PortEntry[] = [
        { proto: 'tcp', hostPort: 8000, hostIp: '', containerPort: 80, active: true, container: { id: '1', name: 'c1', stack: null, state: 'running' } },
        { proto: 'tcp', hostPort: 8001, hostIp: '', containerPort: 80, active: true, container: { id: '2', name: 'c2', stack: null, state: 'running' } },
        { proto: 'udp', hostPort: 8002, hostIp: '', containerPort: 80, active: true, container: { id: '3', name: 'c3', stack: null, state: 'running' } },
      ];

      const res = suggestFreePorts(entries, { from: 8000, proto: 'tcp', count: 3 });
      expect(res.ports).toEqual([8002, 8003, 8004]); // 8002 is free on tcp because it was only used on udp
      expect(res.note).toContain('Other host services (systemd, ssh, etc.) are not checked');
    });

    it('validates from and count ranges', () => {
      expect(() => suggestFreePorts([], { from: 0 })).toThrow('integer between 1 and 65535');
      expect(() => suggestFreePorts([], { from: 70000 })).toThrow('integer between 1 and 65535');
      expect(() => suggestFreePorts([], { count: 0 })).toThrow('integer between 1 and 20');
      expect(() => suggestFreePorts([], { count: 25 })).toThrow('integer between 1 and 20');
      expect(() => suggestFreePorts([], { proto: 'icmp' as any })).toThrow('must be tcp, udp, or sctp');
    });

    it('stops at max port 65535', () => {
      const res = suggestFreePorts([], { from: 65534, count: 5 });
      expect(res.ports).toEqual([65534, 65535]);
    });
  });

  describe('buildPortMap and schema migration', () => {
    it('orders entries by port, then proto, then name', () => {
      const rows: ContainerDbRow[] = [
        {
          id: 'c1',
          host_id: 'h1',
          host_name: 'host-1',
          name: 'zebra',
          stack: null,
          state: 'running',
          port_map: JSON.stringify([
            { proto: 'tcp', hostPort: 8080, hostIp: '', containerPort: 80, active: true },
          ]),
        },
        {
          id: 'c2',
          host_id: 'h1',
          host_name: 'host-1',
          name: 'alpha',
          stack: null,
          state: 'running',
          port_map: JSON.stringify([
            { proto: 'tcp', hostPort: 8080, hostIp: '', containerPort: 80, active: true },
            { proto: 'tcp', hostPort: 3000, hostIp: '', containerPort: 3000, active: true },
          ]),
        },
      ];

      const map = buildPortMap(rows);
      const h1Ports = map.get('h1')!.ports;
      expect(h1Ports.map(p => `${p.hostPort}:${p.container.name}`)).toEqual([
        '3000:alpha',
        '8080:alpha',
        '8080:zebra',
      ]);
    });

    it('migrates existing containers table without port_map column without losing data', () => {
      const db = new Database(':memory:');
      db.exec(`
        CREATE TABLE hosts (id TEXT PRIMARY KEY, name TEXT);
        INSERT INTO hosts VALUES ('h1', 'test-host');
        CREATE TABLE containers (
          id TEXT PRIMARY KEY,
          host_id TEXT NOT NULL,
          container_id TEXT NOT NULL,
          name TEXT NOT NULL,
          image TEXT NOT NULL,
          state TEXT NOT NULL,
          ports TEXT NOT NULL DEFAULT '[]',
          updated_at INTEGER NOT NULL
        );
        INSERT INTO containers (id, host_id, container_id, name, image, state, ports, updated_at) VALUES
          ('h1/c1', 'h1', 'c1', 'web', 'nginx:latest', 'running', '["8080:80"]', 1000);
      `);

      // Migration simulation as in db.ts
      const contCols = (db.prepare("SELECT name FROM pragma_table_info('containers')").all() as { name: string }[]).map(c => c.name);
      if (!contCols.includes('port_map')) db.exec("ALTER TABLE containers ADD COLUMN port_map TEXT NOT NULL DEFAULT '[]'");

      const row = db.prepare('SELECT * FROM containers WHERE id = ?').get('h1/c1') as any;
      expect(row.name).toBe('web');
      expect(row.port_map).toBe('[]');
    });
  });
});

describe('ports HTTP endpoints', () => {
  let app: FastifyInstance;
  let db: Database.Database;

  let authHeaders: { cookie: string };

  beforeEach(async () => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user TEXT NOT NULL DEFAULT 'admin',
        hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE hosts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        ip TEXT NOT NULL,
        user TEXT NOT NULL,
        port INTEGER NOT NULL,
        auth_type TEXT NOT NULL,
        key_name TEXT NOT NULL,
        orchestrator TEXT NOT NULL DEFAULT 'docker',
        tags TEXT NOT NULL DEFAULT '[]',
        docker_version TEXT,
        compose_version TEXT,
        status TEXT NOT NULL DEFAULT 'online',
        last_seen INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE containers (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        container_id TEXT NOT NULL,
        name TEXT NOT NULL,
        image TEXT NOT NULL,
        image_id TEXT,
        state TEXT NOT NULL,
        status_text TEXT,
        health TEXT,
        exit_code INTEGER NOT NULL DEFAULT 0,
        oom_killed INTEGER NOT NULL DEFAULT 0,
        restart_count INTEGER NOT NULL DEFAULT 0,
        restart_policy TEXT,
        started_at TEXT,
        finished_at TEXT,
        created_at_docker TEXT,
        ports TEXT NOT NULL DEFAULT '[]',
        port_map TEXT NOT NULL DEFAULT '[]',
        volumes TEXT NOT NULL DEFAULT '[]',
        networks TEXT NOT NULL DEFAULT '[]',
        stack TEXT,
        service TEXT,
        working_dir TEXT,
        config_files TEXT,
        cpu REAL NOT NULL DEFAULT 0,
        mem_bytes INTEGER NOT NULL DEFAULT 0,
        mem_limit INTEGER NOT NULL DEFAULT 0,
        last_running_at INTEGER,
        manual_stop INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        host_id TEXT,
        type TEXT NOT NULL,
        target TEXT,
        message TEXT NOT NULL,
        actor TEXT,
        category TEXT
      );
      CREATE TABLE api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        last_used_at INTEGER,
        revoked_at INTEGER
      );
      CREATE TABLE incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fingerprint TEXT NOT NULL,
        host_id TEXT,
        host_name TEXT,
        target TEXT,
        stack TEXT,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open',
        opened_at INTEGER NOT NULL,
        resolved_at INTEGER,
        last_seen INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        notified_at INTEGER
      );
      CREATE TABLE notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        body TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        author TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE mutes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        host_id TEXT NOT NULL,
        target TEXT,
        reason TEXT,
        starts_at INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    // Insert 1 docker host and 1 kubernetes cluster
    db.prepare('INSERT INTO hosts (id, name, ip, user, port, auth_type, key_name, orchestrator, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'h1', 'docker-host-1', '1.1.1.1', 'root', 22, 'key', 'k1', 'docker', JSON.stringify(['prod']), Date.now()
    );
    db.prepare('INSERT INTO hosts (id, name, ip, user, port, auth_type, key_name, orchestrator, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'k1', 'k8s-cluster', '1.1.1.2', 'root', 22, 'key', 'k2', 'kubernetes', JSON.stringify(['prod']), Date.now()
    );

    // Containers on h1
    const pmapRunning = JSON.stringify([
      { hostIp: '', hostPort: 80, containerPort: 80, proto: 'tcp', active: true },
      { hostIp: '127.0.0.1', hostPort: 3306, containerPort: 3306, proto: 'tcp', active: true },
    ]);
    const pmapStopped = JSON.stringify([
      { hostIp: '', hostPort: 80, containerPort: 80, proto: 'tcp', active: false },
    ]);

    db.prepare(`
      INSERT INTO containers (id, host_id, container_id, name, image, state, port_map, updated_at) VALUES
        ('h1/web', 'h1', 'web', 'web-prod', 'nginx', 'running', ?, ?),
        ('h1/web2', 'h1', 'web2', 'web-standby', 'nginx', 'exited', ?, ?)
    `).run(pmapRunning, Date.now(), pmapStopped, Date.now());

    // Mock minimal dependencies
    const pool = { get: () => ({}) } as any;
    const poller = { getHost: (id: string) => db.prepare('SELECT * FROM hosts WHERE id = ?').get(id) } as any;
    const monitor = { logEvent: () => {}, schedule: () => {} } as any;
    const actions = {} as any;
    const updates = {} as any;
    const history = {} as any;
    const gc = {} as any;
    const kubeGc = {} as any;
    const volumes = {} as any;

    app = fastify();
    await app.register(cookie);
    registerRoutes(app, { db, pool, poller, monitor, actions, updates, history, gc, kubeGc, volumes });
    authHeaders = { cookie: `cm_session=${createSession(db).token}` };
  });

  it('GET /api/ports returns docker hosts only with ports and conflict detection', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/ports',
      headers: authHeaders,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.hosts).toHaveLength(1); // k8s-cluster skipped
    expect(body.hosts[0].hostId).toBe('h1');
    expect(body.conflictCount).toBe(1);
    expect(body.hosts[0].conflicts).toHaveLength(1);
    expect(body.hosts[0].conflicts[0].kind).toBe('will-fail-to-start');
    expect(body.hosts[0].conflicts[0].hostPort).toBe(80);
  });

  it('GET /api/ports respects hostId and tag filters', async () => {
    // Unknown hostId
    const res1 = await app.inject({
      method: 'GET',
      url: '/api/ports?hostId=unknown',
      headers: authHeaders,
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.json().hosts).toHaveLength(0);

    // Matching tag
    const res2 = await app.inject({
      method: 'GET',
      url: '/api/ports?tag=prod',
      headers: authHeaders,
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.json().hosts).toHaveLength(1);
  });

  it('GET /api/ports/free returns suggested free ports and explanatory note', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/ports/free?hostId=h1&from=80&proto=tcp&count=2',
      headers: authHeaders,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ports).toEqual([81, 82]); // 80 is used
    expect(body.note).toContain('Other host services (systemd, ssh, etc.) are not checked');
  });

  it('GET /api/ports/free validates parameters', async () => {
    // Missing hostId
    const res1 = await app.inject({
      method: 'GET',
      url: '/api/ports/free',
      headers: authHeaders,
    });
    expect(res1.statusCode).toBe(400);

    // Unknown hostId
    const res2 = await app.inject({
      method: 'GET',
      url: '/api/ports/free?hostId=nosuchhost',
      headers: authHeaders,
    });
    expect(res2.statusCode).toBe(404);

    // Bad from
    const res3 = await app.inject({
      method: 'GET',
      url: '/api/ports/free?hostId=h1&from=99999',
      headers: authHeaders,
    });
    expect(res3.statusCode).toBe(400);
  });
});
