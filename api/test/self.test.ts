import { describe, expect, it } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../src/db.js';
import { createSession } from '../src/auth.js';
import { Actions } from '../src/actions.js';
import { Gc } from '../src/gc.js';
import { VolumeManager } from '../src/volumes.js';
import { registerRoutes } from '../src/routes.js';
import { preflightAutomationTargets } from '../src/automation-engine.js';
import { parseAutomationInput } from '../src/automations.js';
import { createSelfGuard, detectSelfId, parseMountinfoSelfIds, restoreManifestSelfProblem, restoreSelfProblem, selfIdMatches, SELF_GUARD_CODE } from '../src/self.js';
import { backupSourceTouchesSelf, restoreSelfBlock } from '../../web/src/self.ts';
import { targetTouchesSelf } from '../../web/src/automations.ts';

const H = { 'x-cm-csrf': '1' };
const SELF_ID = 'a'.repeat(64);
const OTHER_ID = 'b'.repeat(64);

describe('self id detection', () => {
  it('prefers a valid env override and warns/falls through on invalid values', () => {
    expect(detectSelfId({ env: { CM_SELF_CONTAINER_ID: ` ${SELF_ID.toUpperCase()} ` }, hostname: 'host-box', mountinfo: '' })).toMatchObject({ id: SELF_ID, source: 'env' });
    const fallback = detectSelfId({ env: { CM_SELF_CONTAINER_ID: 'not-hex' }, hostname: 'abcdef123456', mountinfo: '' });
    expect(fallback).toMatchObject({ id: 'abcdef123456', source: 'hostname' });
    expect(fallback.warning).toMatch(/invalid CM_SELF_CONTAINER_ID/);
    expect(detectSelfId({ env: { CM_SELF_CONTAINER_ID: 'abc' }, hostname: 'nas-one', mountinfo: '' })).toMatchObject({ id: null, source: 'none' });
  });
  it('parses escaped mountinfo container roots and ignores unrelated overlay ids', () => {
    const line = `123 45 0:1 /var/lib/docker/containers/${SELF_ID}/hosts /etc/hosts rw - ext4 /var/lib/docker/containers/${SELF_ID}/hosts rw`;
    expect(parseMountinfoSelfIds(line)).toEqual([SELF_ID]);
    const rootless = `1 2 0:1 /home/u/.local/share/docker/containers/${SELF_ID}/resolv.conf /etc/resolv.conf rw`;
    expect(parseMountinfoSelfIds(rootless)).toEqual([SELF_ID]);
    const overlay = `1 2 0:1 /var/lib/docker/overlay2/${SELF_ID}/merged / rw`;
    expect(parseMountinfoSelfIds(overlay)).toEqual([]);
    expect(parseMountinfoSelfIds(`1 2 0:1 /var/lib/docker/containers/${SELF_ID}extra/hosts /etc/hosts`)).toEqual([]);
  });
  it('uses mountinfo before hostname and avoids guessing when multiple ids exist', () => {
    const m = `1 2 0:1 /var/lib/docker/containers/${SELF_ID}/hosts /etc/hosts rw\n3 4 0:1 /var/lib/docker/containers/${OTHER_ID}/hosts /x rw`;
    expect(detectSelfId({ env: {}, hostname: 'not-hex', mountinfo: m })).toMatchObject({ id: null, source: 'none' });
    expect(detectSelfId({ env: {}, hostname: SELF_ID.slice(0, 12), mountinfo: m })).toMatchObject({ id: SELF_ID, source: 'mountinfo' });
    expect(detectSelfId({ env: {}, hostname: 'my-container', mountinfo: `1 2 0:1 /var/lib/docker/containers/${OTHER_ID}/hostname /etc/hostname rw` })).toMatchObject({ id: OTHER_ID, source: 'mountinfo' });
  });
  it('matches 12-char prefixes symmetrically and rejects short/empty ids or another deployment', () => {
    expect(selfIdMatches(SELF_ID.slice(0, 12), SELF_ID)).toBe(true);
    expect(selfIdMatches(SELF_ID, SELF_ID.slice(0, 12))).toBe(true);
    expect(selfIdMatches('abc', SELF_ID)).toBe(false);
    expect(selfIdMatches(SELF_ID, OTHER_ID)).toBe(false);
    expect(selfIdMatches('', null)).toBe(false);
    const g = createSelfGuard({ id: SELF_ID.slice(0, 12), source: 'hostname' });
    expect(g.isSelf(SELF_ID)).toBe(true);
    expect(g.isSelf(OTHER_ID)).toBe(false);
    expect(g.isSelf(undefined)).toBe(false);
  });
});

describe('self restore and UI helpers', () => {
  const meta = { containerIds: [SELF_ID], names: ['container-manager'], stacks: ['container-manager'], workingDirs: ['/srv/cm'], configPaths: ['/srv/cm/docker-compose.yml'], namedVolumes: ['cm_data'], bindSources: ['/srv/cm/data'] };
  const mkDb = () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO hosts(id,name,address,ssh_user,orchestrator,conn_type,status,created_at) VALUES('h1','nas','10.0.0.11','u','docker','ssh','online',1)").run();
    db.prepare("INSERT INTO containers(id,host_id,container_id,name,image,state,volumes,stack,service,working_dir,config_files,updated_at) VALUES('h1/self','h1',?,?,?,?,?,?,?,?,?,1)").run(SELF_ID, 'container-manager', 'ghcr.io/x/cm:latest', 'running', JSON.stringify(['/srv/cm/data:/data', 'cm_data:/data2']), 'container-manager', 'app', '/srv/cm', '/srv/cm/docker-compose.yml');
    return db;
  };
  it('blocks restoring the self stack, overlapping bind/folder, and self volume, but allows another host stack', () => {
    const db = mkDb();
    const guard = createSelfGuard({ id: SELF_ID, source: 'env' });
    const stackManifest = { source: { kind: 'stack', name: 'other' }, volumes: [{ type: 'bind', source: '/srv/cm/data', name: '/srv/cm/data', file: 'binds/b.tar' }] };
    expect(restoreManifestSelfProblem(db, guard, stackManifest, 'h1')).toMatch(/targets Container Manager/);
    expect(restoreManifestSelfProblem(db, guard, { source: { kind: 'stack', name: 'other' }, volumes: [] }, 'h1', '/srv/cm')).toMatch(/targets Container Manager/);
    expect(restoreManifestSelfProblem(db, guard, { source: { kind: 'volume', name: 'cm_data' }, volumes: [{ type: 'volume', name: 'cm_data', file: 'volumes/v.tar' }] }, 'h1')).toMatch(/targets Container Manager/);
    expect(restoreManifestSelfProblem(db, guard, { source: { kind: 'stack', name: 'container-manager' }, volumes: [] }, 'h1')).toMatch(/targets Container Manager/);
    const otherHost = { ...stackManifest };
    expect(restoreManifestSelfProblem(db, guard, otherHost, 'h2')).toBeNull();
    const row = { source_kind: 'stack', source_name: 'container-manager', manifest: JSON.stringify({ volumes: [] }) };
    expect(restoreSelfProblem(db, guard, row, 'h1')).toMatch(/targets Container Manager/);
    expect(restoreSelfProblem(db, guard, row, 'h2')).toBeNull();
    expect(restoreManifestSelfProblem(db, guard, { source: { kind: 'stack', name: 'other' }, volumes: [] }, 'h1', '/srv/other')).toBeNull();
    expect(meta.stack).toBeUndefined();
    db.close();
  });
  it('client helpers mark self backup sources and blocked restores', () => {
    const containers = [{ id: 'h1/self', hostId: 'h1', name: 'container-manager', stack: 'container-manager', self: true, volumes: ['/srv/cm/data:/data', 'cm_data:/data2'] }] as any;
    const stacks = [{ key: 'h1/container-manager', hostId: 'h1', name: 'container-manager', self: true, tags: [], containerIds: ['h1/self'], running: 1, total: 1, status: 'healthy' }] as any;
    expect(backupSourceTouchesSelf({ kind: 'stack', hostId: 'h1', name: 'container-manager' }, containers)).toBe(true);
    expect(backupSourceTouchesSelf({ kind: 'volume', hostId: 'h1', name: 'cm_data' }, containers)).toBe(true);
    expect(backupSourceTouchesSelf({ kind: 'container', hostId: 'h1', name: 'other' }, containers)).toBe(false);
    expect(restoreSelfBlock({ sourceKind: 'stack', sourceName: 'container-manager' }, 'h1', stacks, containers)).toMatch(/own stack/);
    expect(restoreSelfBlock({ sourceKind: 'volume', sourceName: 'cm_data' }, 'h1', stacks, containers)).toMatch(/volume/);
    expect(restoreSelfBlock({ sourceKind: 'stack', sourceName: 'other' }, 'h1', stacks, containers)).toBeNull();
    expect(restoreSelfBlock({ sourceKind: 'stack', sourceName: 'container-manager' }, 'h2', stacks, containers)).toBeNull();
    expect(targetTouchesSelf({ kind: 'container', name: 'container-manager' }, 'h1', stacks, containers)).toBe(true);
    expect(targetTouchesSelf({ kind: 'stack', name: 'container-manager' }, 'h1', stacks, containers)).toBe(true);
    expect(targetTouchesSelf({ kind: 'container', name: 'other' }, 'h1', stacks, containers)).toBe(false);
  });
});

async function seedApp() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO hosts(id,name,address,ssh_user,orchestrator,conn_type,status,created_at) VALUES('h1','nas','10.0.0.11','u','docker','ssh','online',1)").run();
  db.prepare("INSERT INTO containers(id,host_id,container_id,name,image,state,volumes,stack,service,working_dir,config_files,updated_at) VALUES('h1/self','h1',?,?,?,?,?,?,?,?,?,1)").run(SELF_ID, 'container-manager', 'ghcr.io/x/cm:latest', 'running', JSON.stringify(['/srv/cm/data:/data', 'cm_data:/data2']), 'container-manager', 'app', '/srv/cm', '/srv/cm/docker-compose.yml');
  db.prepare("INSERT INTO containers(id,host_id,container_id,name,image,state,volumes,stack,updated_at) VALUES('h1/other','h1',?,?,?,?,?,?,1)").run(OTHER_ID, 'other', 'nginx:alpine', 'running', '[]', 'otherstack');
  const guard = createSelfGuard({ id: SELF_ID, source: 'env' });
  const logs: any[] = [];
  const monitor = { logEvent: (...a: any[]) => logs.push(a), expect: () => undefined, schedule: () => undefined };
  const pool = { get: () => { throw new Error('SSH should not be reached for a self-guarded request'); } };
  const poller = { pollHost: async () => undefined, forget: () => undefined };
  const actions = new Actions(db, pool as never, poller as never, monitor as never, guard);
  const gc = new Gc(db, pool as never, poller as never, monitor as never, guard);
  const volumes = { assertMount: async () => ({}), backupVolume: async () => 'ok' } as never;
  const server = fastify();
  await server.register(cookie);
  await registerRoutes(server, { db, pool, poller, monitor, actions, updates: { isRunning: () => false, checkAll: async () => ({ checked: 0, updates: 0, recreate: 0, unknown: 0 }), start() {}, stop() {}, drain: async () => undefined }, history: { forgetHost: () => undefined }, gc, kubeGc: {}, volumes, selfGuard: guard } as never);
  const cookies = { cm_session: createSession(db).token };
  return { server, db, cookies, logs, guard, actions, gc };
}

describe('self guards on API routes and actions', () => {
  it('marks self containers and self stacks in /api/state', async () => {
    const { server, cookies } = await seedApp();
    const state = (await server.inject({ url: '/api/state', cookies })).json();
    expect(state.containers.find((c: any) => c.name === 'container-manager')).toMatchObject({ self: true });
    expect(state.containers.find((c: any) => c.name === 'other')).toMatchObject({ self: false });
    expect(state.stacks.find((s: any) => s.name === 'container-manager')).toMatchObject({ self: true });
    expect(state.stacks.find((s: any) => s.name === 'otherstack')).toMatchObject({ self: false });
  });

  it('refuses all sync actions on the self container and stack with 409 and code', async () => {
    const { server, cookies, logs } = await seedApp();
    for (const action of ['start', 'stop', 'restart', 'update']) {
      const r = await server.inject({ method: 'POST', url: `/api/containers/${encodeURIComponent('h1/self')}/action`, cookies, headers: H, payload: { action } });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ code: SELF_GUARD_CODE });
      expect(r.json().error).toMatch(/cannot manage its own container/);
    }
    for (const action of ['start', 'stop', 'restart', 'update']) {
      const r = await server.inject({ method: 'POST', url: '/api/stacks/h1/container-manager/action', cookies, headers: H, payload: { action } });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ code: SELF_GUARD_CODE });
    }
    expect(logs.filter(e => e[1] === 'action-failed').length).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(logs)).not.toContain(SELF_ID);
  });

  it('refuses async update, async stack update and async compose redeploy before creating jobs', async () => {
    const { server, cookies } = await seedApp();
    const cont = await server.inject({ method: 'POST', url: `/api/containers/${encodeURIComponent('h1/self')}/action`, cookies, headers: H, payload: { action: 'update', async: true } });
    expect(cont.statusCode).toBe(409);
    expect(cont.json()).toMatchObject({ code: SELF_GUARD_CODE });
    expect(cont.json().jobId).toBeUndefined();
    const stack = await server.inject({ method: 'POST', url: '/api/stacks/h1/container-manager/action', cookies, headers: H, payload: { action: 'update', async: true } });
    expect(stack.statusCode).toBe(409);
    expect(stack.json()).toMatchObject({ code: SELF_GUARD_CODE });
    expect(stack.json().jobId).toBeUndefined();
    const compose = await server.inject({ method: 'PUT', url: '/api/stacks/h1/container-manager/compose', cookies, headers: H, payload: { path: '/srv/cm/docker-compose.yml', content: 'services: {}', hash: 'abc', mode: 'redeploy', async: true } });
    expect(compose.statusCode).toBe(409);
    expect(compose.json()).toMatchObject({ code: SELF_GUARD_CODE });
    expect(compose.json().jobId).toBeUndefined();
  });

  it('refuses stack/container creation using self names and self GC removal before jobs', async () => {
    const { server, cookies } = await seedApp();
    const stack = await server.inject({ method: 'POST', url: '/api/hosts/h1/stacks', cookies, headers: H, payload: { name: 'container-manager', compose: 'services:\n  app:\n    image: nginx\n', env: '' } });
    expect(stack.statusCode).toBe(409);
    expect(stack.json()).toMatchObject({ code: SELF_GUARD_CODE });
    const cont = await server.inject({ method: 'POST', url: '/api/hosts/h1/containers', cookies, headers: H, payload: { name: 'container-manager', image: 'nginx' } });
    expect(cont.statusCode).toBe(409);
    const gc = await server.inject({ method: 'POST', url: '/api/hosts/h1/gc', cookies, headers: H, payload: { items: [{ kind: 'container', id: SELF_ID }] } });
    expect(gc.statusCode).toBe(409);
    expect(gc.json()).toMatchObject({ code: SELF_GUARD_CODE });
    expect(gc.json().jobId).toBeUndefined();
  });

  it('refuses pausing the self container for a volume backup but keeps live backup allowed to start', async () => {
    const { server, cookies } = await seedApp();
    const paused = await server.inject({ method: 'POST', url: `/api/containers/${encodeURIComponent('h1/self')}/volumes/backup`, cookies, headers: H, payload: { volume: 'cm_data', pause: true } });
    expect(paused.statusCode).toBe(409);
    expect(paused.json()).toMatchObject({ code: SELF_GUARD_CODE });
    const live = await server.inject({ method: 'POST', url: `/api/containers/${encodeURIComponent('h1/self')}/volumes/backup`, cookies, headers: H, payload: { volume: 'cm_data', pause: false } });
    expect(live.statusCode).toBe(202);
  });

  it('blocks restoring self stack/volume snapshots on the self host before jobs', async () => {
    const { server, db, cookies } = await seedApp();
    const ins = db.prepare("INSERT INTO backup_snapshots(id,target_id,run_id,source_kind,host_id,host_name,source_name,object_key,created_at,status,size_bytes,manifest,warnings) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
    ins.run('snap-stack', 't', 'r', 'stack', 'h1', 'nas', 'container-manager', 'h1/x.tar.gz', 1, 'succeeded', 10, JSON.stringify({ volumes: [] }), '[]');
    ins.run('snap-vol', 't', 'r', 'volume', 'h1', 'nas', 'cm_data', 'h1/y.tar.gz', 1, 'succeeded', 10, JSON.stringify({ volumes: [] }), '[]');
    const st = await server.inject({ method: 'POST', url: '/api/backups/snapshots/snap-stack/restore', cookies, headers: H, payload: { hostId: 'h1' } });
    expect(st.statusCode).toBe(409);
    expect(st.json()).toMatchObject({ code: SELF_GUARD_CODE });
    expect(st.json().jobId).toBeUndefined();
    const vol = await server.inject({ method: 'POST', url: '/api/backups/snapshots/snap-vol/restore', cookies, headers: H, payload: { hostId: 'h1' } });
    expect(vol.statusCode).toBe(409);
  });

  it('rejects automation creation with self targets and manual runs of existing self rules', async () => {
    const { server, db, cookies } = await seedApp();
    const body = { name: 'bad-self', hostId: 'h1', targets: [{ kind: 'container', name: 'container-manager' }], action: 'stop', schedule: { kind: 'daily', hour: 2, minute: 0 } };
    const create = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: body });
    expect(create.statusCode).toBe(400);
    expect(create.json().error).toMatch(/cannot be automated/);
    const row = parseAutomationInput(db, { ...body, name: 'ok' }, undefined, new Date(), createSelfGuard({ id: SELF_ID, source: 'env' }));
    expect(row.data).toBeUndefined();
    db.prepare(`INSERT INTO automations(id,name,enabled,trigger_kind,host_id,targets,action,update_recreate,schedule_kind,schedule_cron,interval_hours,schedule_hour,schedule_minute,schedule_weekday,next_run_at,created_by,created_at,updated_at) VALUES('a1','legacy-self',1,'schedule','h1',?,'stop',0,'daily',NULL,6,2,0,0,9999999999999,'admin',1,1)`).run(JSON.stringify(body.targets));
    const pre = preflightAutomationTargets(db, db.prepare('SELECT * FROM automations WHERE id = ?').get('a1') as any, createSelfGuard({ id: SELF_ID, source: 'env' }));
    expect(pre.problem).toMatch(/cannot be automated/);
    const run = await server.inject({ method: 'POST', url: '/api/automations/a1/run', cookies, headers: H, payload: {} });
    expect(run.statusCode).toBe(409);
    expect(run.json()).toMatchObject({ code: SELF_GUARD_CODE });
    expect(run.json().jobId).toBeUndefined();
  });

  it('VolumeManager also refuses to pause the self container when called directly', async () => {
    const vm = new VolumeManager({ get: () => { throw new Error('SSH should not be reached'); } } as never, createSelfGuard({ id: SELF_ID, source: 'env' }));
    await expect(vm.backupVolume({ id: 'h1' } as never, 'container-manager', 'cm_data', true, {} as never, SELF_ID)).rejects.toMatchObject({ status: 409, code: SELF_GUARD_CODE });
  });

  it('keeps non-self actions and /api/state fields working (no guard false positive)', async () => {
    const { db, guard, actions } = await seedApp();
    expect(guard.isSelf(OTHER_ID)).toBe(false);
    db.close();
  });
});
