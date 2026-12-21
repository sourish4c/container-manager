import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';
import { createToken } from '../src/tokens.js';
import { deleteEntityTag, deleteEntityTagsForHost, ENTITY_TAG_KINDS, entityTagTarget, getEntityTags, setEntityTags, tagsByKind, validEntityTagId } from '../src/entity-tags.js';
import { normalizeTags } from '../src/tags.js';

const H = { 'x-cm-csrf': '1' };

describe('entity tag helpers', () => {
  it('accepts only stable entity ids', () => {
    expect(ENTITY_TAG_KINDS).toEqual(['stack', 'container', 'workload', 'backup_plan', 'backup_target', 'backup_snapshot']);
    expect(validEntityTagId('stack', 'h1/media')).toBe(true);
    expect(validEntityTagId('container', 'h1/web-1')).toBe(true);
    expect(validEntityTagId('workload', 'k1/default/Deployment/web')).toBe(true);
    expect(validEntityTagId('workload', 'k1/default/StatefulSet/db')).toBe(true);
    expect(validEntityTagId('workload', 'k1/default/DaemonSet/agent')).toBe(true);
    expect(validEntityTagId('stack', 'h1/media/extra')).toBe(false);
    expect(validEntityTagId('container', 'h1/')).toBe(false);
    expect(validEntityTagId('workload', 'k1/default/Job/web')).toBe(false);
    expect(validEntityTagId('workload', 'k1/default/Deployment')).toBe(false);
    expect(validEntityTagId('stack', '')).toBe(false);
    const uuid = crypto.randomUUID();
    for (const kind of ['backup_plan', 'backup_target', 'backup_snapshot'] as const) {
      expect(validEntityTagId(kind, uuid)).toBe(true);
      expect(validEntityTagId(kind, 'not-a-uuid')).toBe(false);
    }
  });

  it('stores, updates and clears tags per entity kind', () => {
    const db = openDb(':memory:');
    expect(getEntityTags(db, 'stack', 'h1/media')).toEqual([]);
    setEntityTags(db, 'stack', 'h1/media', ['prod', 'media']);
    setEntityTags(db, 'container', 'h1/media', ['prod', 'media']);
    setEntityTags(db, 'workload', 'k1/default/Deployment/web', ['edge']);
    const planId = crypto.randomUUID();
    setEntityTags(db, 'backup_plan', planId, ['nightly']);
    expect(getEntityTags(db, 'stack', 'h1/media')).toEqual(['prod', 'media']);
    expect(tagsByKind(db, 'stack').get('h1/media')).toEqual(['prod', 'media']);
    expect(tagsByKind(db, 'container').get('h1/media')).toEqual(['prod', 'media']);
    expect(tagsByKind(db, 'workload').get('k1/default/Deployment/web')).toEqual(['edge']);
    expect(tagsByKind(db, 'backup_plan').get(planId)).toEqual(['nightly']);
    expect(deleteEntityTag(db, 'backup_plan', planId)).toBe(1);
    expect(getEntityTags(db, 'backup_plan', planId)).toEqual([]);
    setEntityTags(db, 'stack', 'h1/media', []);
    expect(getEntityTags(db, 'stack', 'h1/media')).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) n FROM entity_tags').get() as { n: number }).n).toBe(2);
    db.close();
  });

  it('uses the existing tag normalisation rules', () => {
    expect(normalizeTags('Prod, media ,PROD,,basement')).toEqual(['prod', 'media', 'basement']);
    expect(() => normalizeTags('has space')).toThrow(/Invalid tag/);
    expect(() => normalizeTags('a,b,c,d,e,f,g,h,i')).toThrow(/At most 8 tags per item/);
  });

  it('cleans only the deleted host tags and reports audit context', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO hosts(id,name,address,ssh_user,created_at) VALUES('h1','one','10.0.0.1','u',1),('h2','two','10.0.0.2','u',1)").run();
    setEntityTags(db, 'stack', 'h1/media', ['prod']);
    setEntityTags(db, 'container', 'h1/web', ['prod']);
    setEntityTags(db, 'workload', 'h1/default/Deployment/web', ['edge']);
    setEntityTags(db, 'stack', 'h10/media', ['keep']);
    expect(deleteEntityTagsForHost(db, 'h1')).toBe(3);
    expect((db.prepare('SELECT entity_id FROM entity_tags').all() as { entity_id: string }[]).map(r => r.entity_id)).toEqual(['h10/media']);
    expect(entityTagTarget(db, 'stack', 'h1/media')).toEqual({ hostId: 'h1', target: 'media', label: 'stack media' });
    expect(entityTagTarget(db, 'workload', 'h1/default/Deployment/web')).toEqual({ hostId: 'h1', target: 'web', label: 'Deployment default/web' });
    db.close();
  });
});

const seedApp = async () => {
  const db = openDb(':memory:');
  const server = fastify();
  await server.register(cookie);
  const events: any[] = [];
  await registerRoutes(server, {
    db, dataDir: '/tmp',
    monitor: { logEvent: (...args: any[]) => events.push(args) },
    actions: {}, updates: { isRunning: () => false }, history: { forgetHost: () => undefined }, gc: {}, kubeGc: {},
    poller: { forget: () => undefined, pollHost: async () => undefined },
    pool: { get: () => ({ exec: async () => ({ code: 0, stdout: '', stderr: '' }) }) },
  } as never);
  db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, conn_type, created_at) VALUES('h1','nas-one','10.0.0.11','ubuntu','docker','ssh',1)").run();
  db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, conn_type, created_at) VALUES('k1','kube-one','10.0.0.12','ubuntu','kubernetes','ssh',1)").run();
  db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, volumes, stack, service, updated_at) VALUES('h1/web','h1','cid-web','web','nginx:alpine','running','[]','media','web',1)").run();
  db.prepare("INSERT INTO kube_workloads(host_id, ns, kind, name, desired, ready, updated, available, images, created, status) VALUES('k1','default','Deployment','web',1,1,1,1,'[\"nginx:latest\"]',1,'healthy')").run();
  const cookies = { cm_session: createSession(db).token };
  const readToken = createToken(db, { name: 'reader', scope: 'read' }).token;
  const writeToken = createToken(db, { name: 'writer', scope: 'write' }).token;
  return { server, db, cookies, events, readToken, writeToken };
};

describe('PUT /api/tags', () => {
  it('sets tags for stacks, containers and workloads and returns them in snapshots', async () => {
    const { server, db, cookies, events } = await seedApp();
    const stack = await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'stack', id: 'h1/media', tags: 'Prod, web' } });
    expect(stack.statusCode).toBe(200);
    expect(stack.json()).toEqual({ kind: 'stack', id: 'h1/media', tags: ['prod', 'web'] });
    const container = await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'container', id: 'h1/web', tags: ['critical'] } });
    expect(container.json()).toEqual({ kind: 'container', id: 'h1/web', tags: ['critical'] });
    const workload = await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'workload', id: 'k1/default/Deployment/web', tags: ['edge'] } });
    expect(workload.json()).toEqual({ kind: 'workload', id: 'k1/default/Deployment/web', tags: ['edge'] });

    const state = (await server.inject({ method: 'GET', url: '/api/state', cookies })).json();
    expect(state.stacks.find((s: any) => s.key === 'h1/media').tags).toEqual(['prod', 'web']);
    expect(state.containers.find((c: any) => c.id === 'h1/web').tags).toEqual(['critical']);
    const kube = (await server.inject({ method: 'GET', url: '/api/kube/k1', cookies })).json();
    expect(kube.workloads[0].tags).toEqual(['edge']);

    // Audit rows carry the host, actor and edit category; clearing removes the stored row.
    expect(events.at(-1)[0]).toBe('k1');
    expect(events.at(-1)[4]).toMatchObject({ actor: 'admin', category: 'edit' });
    expect(events.at(-1)[3]).toMatch(/tags updated for Deployment default\/web/);
    const cleared = await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'stack', id: 'h1/media', tags: [] } });
    expect(cleared.json().tags).toEqual([]);
    expect(db.prepare("SELECT 1 FROM entity_tags WHERE entity_kind = 'stack' AND entity_id = 'h1/media'").get()).toBeUndefined();
    await server.close();
    db.close();
  });

  it('returns empty tag arrays by default', async () => {
    const { server, db, cookies } = await seedApp();
    const state = (await server.inject({ method: 'GET', url: '/api/state', cookies })).json();
    expect(state.stacks[0].tags).toEqual([]);
    expect(state.containers[0].tags).toEqual([]);
    const kube = (await server.inject({ method: 'GET', url: '/api/kube/k1', cookies })).json();
    expect(kube.workloads[0].tags).toEqual([]);
    await server.close();
    db.close();
  });

  it('tags backup plans, targets and snapshots through create/edit and PUT /api/tags', async () => {
    const { server, db, cookies } = await seedApp();
    const target = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Local backups', kind: 'local', hostId: 'h1', path: '/srv/cm-backups', tags: 'offsite, nas' } });
    expect(target.statusCode).toBe(201);
    expect(target.json().tags).toEqual(['offsite', 'nas']);
    const targetId = target.json().id;
    const targetEdited = await server.inject({ method: 'PUT', url: `/api/backups/targets/${targetId}`, cookies, headers: H, payload: { name: 'Local backups', kind: 'local', hostId: 'h1', path: '/srv/cm-backups', tags: ['nas'] } });
    expect(targetEdited.json().tags).toEqual(['nas']);

    const plan = await server.inject({ method: 'POST', url: '/api/backups/plans', cookies, headers: H, payload: { name: 'Nightly', targetId, items: [{ kind: 'container', hostId: 'h1', name: 'web' }], schedule: { kind: 'manual' }, tags: 'nightly, prod' } });
    expect(plan.statusCode).toBe(201);
    expect(plan.json().tags).toEqual(['nightly', 'prod']);
    const planId = plan.json().id;
    const planEdited = await server.inject({ method: 'PUT', url: `/api/backups/plans/${planId}`, cookies, headers: H, payload: { name: 'Nightly', targetId, items: [{ kind: 'container', hostId: 'h1', name: 'web' }], schedule: { kind: 'manual' }, tags: [] } });
    expect(planEdited.json().tags).toEqual([]);

    const snapId = crypto.randomUUID();
    db.prepare(`INSERT INTO backup_snapshots(id, target_id, run_id, plan_id, origin, source_kind, host_id, host_name, source_name, object_key, created_at, status, size_bytes, manifest, warnings)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(snapId, targetId, crypto.randomUUID(), planId, 'backup', 'container', 'h1', 'nas-one', 'web', 'web/snap.tar.gz', Date.now(), 'succeeded', 10, '{}', '[]');
    const snapTag = await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'backup_snapshot', id: snapId, tags: ['keep', 'weekly'] } });
    expect(snapTag.statusCode).toBe(200);
    expect(snapTag.json().tags).toEqual(['keep', 'weekly']);
    const snaps = (await server.inject({ method: 'GET', url: '/api/backups/snapshots', cookies })).json();
    expect(snaps.find((x: any) => x.id === snapId).tags).toEqual(['keep', 'weekly']);
    const plans = (await server.inject({ method: 'GET', url: '/api/backups/plans', cookies })).json();
    expect(plans.find((x: any) => x.id === planId).tags).toEqual([]);

    // Invalid backup tags are rejected before creating anything.
    const badTarget = await server.inject({ method: 'POST', url: '/api/backups/targets', cookies, headers: H, payload: { name: 'Bad tags', kind: 'local', hostId: 'h1', path: '/srv/cm-backups', tags: 'has space' } });
    expect(badTarget.statusCode).toBe(400);
    expect(db.prepare("SELECT 1 FROM backup_targets WHERE name = 'Bad tags'").get()).toBeUndefined();

    // Deleting plan/target/snapshot removes their tag rows; snapshot deletion uses the local remove stub.
    expect((await server.inject({ method: 'DELETE', url: `/api/backups/plans/${planId}`, cookies, headers: H })).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM entity_tags WHERE entity_kind = 'backup_plan' AND entity_id = ?").get(planId)).toBeUndefined();
    expect((await server.inject({ method: 'DELETE', url: `/api/backups/snapshots/${snapId}`, cookies, headers: H })).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM entity_tags WHERE entity_kind = 'backup_snapshot' AND entity_id = ?").get(snapId)).toBeUndefined();
    expect((await server.inject({ method: 'DELETE', url: `/api/backups/targets/${targetId}`, cookies, headers: H })).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM entity_tags WHERE entity_kind = 'backup_target' AND entity_id = ?").get(targetId)).toBeUndefined();
    await server.close();
    db.close();
  });

  it('validates kind, id and tags', async () => {
    const { server, db, cookies } = await seedApp();
    const cases: any[] = [
      { kind: 'host', id: 'h1', tags: ['prod'] },
      { kind: 'stack', id: 'bad', tags: ['prod'] },
      { kind: 'workload', id: 'k1/default/Job/web', tags: ['prod'] },
      { kind: 'stack', id: 'h1/media', tags: ['has space'] },
      { kind: 'stack', id: 'h1/media', tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] },
    ];
    for (const payload of cases) {
      const res = await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    await server.close();
    db.close();
  });

  it('requires a session, CSRF and refuses API tokens', async () => {
    const { server, db, cookies, readToken, writeToken } = await seedApp();
    expect((await server.inject({ method: 'PUT', url: '/api/tags', payload: { kind: 'stack', id: 'h1/media', tags: ['prod'] } })).statusCode).toBe(401);
    expect((await server.inject({ method: 'PUT', url: '/api/tags', cookies, payload: { kind: 'stack', id: 'h1/media', tags: ['prod'] } })).statusCode).toBe(403);
    for (const token of [readToken, writeToken]) {
      const res = await server.inject({ method: 'PUT', url: '/api/tags', headers: { authorization: `Bearer ${token}` }, payload: { kind: 'stack', id: 'h1/media', tags: ['prod'] } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatch(/login session/);
    }
    expect((await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'stack', id: 'h1/media', tags: ['prod'] } })).statusCode).toBe(200);
    await server.close();
    db.close();
  });

  it('removes a host tags when the host is deleted but keeps other hosts tags', async () => {
    const { server, db, cookies } = await seedApp();
    await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'stack', id: 'h1/media', tags: ['prod'] } });
    await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'container', id: 'h1/web', tags: ['prod'] } });
    await server.inject({ method: 'PUT', url: '/api/tags', cookies, headers: H, payload: { kind: 'workload', id: 'k1/default/Deployment/web', tags: ['edge'] } });
    const del = await server.inject({ method: 'DELETE', url: '/api/hosts/h1', cookies, headers: H });
    expect(del.statusCode).toBe(200);
    const rows = db.prepare('SELECT entity_kind, entity_id FROM entity_tags ORDER BY entity_kind').all() as any[];
    expect(rows).toEqual([{ entity_kind: 'workload', entity_id: 'k1/default/Deployment/web' }]);
    await server.close();
    db.close();
  });
});
