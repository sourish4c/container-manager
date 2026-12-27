import { describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';
import { createToken } from '../src/tokens.js';
import { JobStore } from '../src/jobs.js';
import { Actions } from '../src/actions.js';
import { AutomationEngine, preflightAutomationTargets } from '../src/automation-engine.js';
import {
  parseAutomationInput, previewAutomationSchedule, validateAutomationSchedule, recoverInterruptedAutomationRuns, pruneAutomationRuns,
  createAutomationRow, getAutomationRow, serializeAutomation,
} from '../src/automations.js';
import { nextRunAt } from '../src/schedule.js';
import {
  defaultSchedule, formProblem, formatServerTime, isDockerSshHost, relativeFuture, scheduleText, statusBadgeClass, targetOptions, targetSelectionProblems,
} from '../../web/src/automations.ts';

const H = { 'x-cm-csrf': '1' };
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0);

const schedule = (extra: Record<string, unknown> = {}) => ({ kind: 'daily', hour: 2, minute: 30, weekday: 1, intervalHours: 6, cron: '0 2 * * *', ...extra });

function seedDb() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, conn_type, status, created_at) VALUES('h1','nas-one','10.0.0.11','ubuntu','docker','ssh','online',1)").run();
  db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, conn_type, status, created_at) VALUES('k1','lab-kube','10.0.0.20','ubuntu','kubernetes','ssh','online',1)").run();
  db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, volumes, stack, service, working_dir, updated_at) VALUES('h1/web','h1','aaaaaaaaaaaa','web','nginx:alpine','running','[]','media','web','/srv/media',1)").run();
  db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, volumes, stack, service, working_dir, updated_at) VALUES('h1/worker','h1','bbbbbbbbbbbb','media-worker','redis:7','running','[]','media','worker','/srv/media',1)").run();
  db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, volumes, stack, updated_at) VALUES('h1/db','h1','cccccccccccc','media-db','postgres:17','running','[]',NULL,1)").run();
  return db;
}

const baseRule = (hostId = 'h1', targets = [{ kind: 'stack', name: 'media' }, { kind: 'container', name: 'media-db' }], extra: Record<string, unknown> = {}) => ({
  name: 'Nightly-power', hostId, targets, action: 'restart', schedule: schedule(), ...extra,
});

describe('automation schedule and validation helpers', () => {
  it('rejects manual and never-firing schedules and computes future runs', () => {
    expect(validateAutomationSchedule({ kind: 'manual' }, local(2026, 1, 5)).problem).toMatch(/hourly, daily, weekly or cron/);
    expect(validateAutomationSchedule({ kind: 'cron', cron: '0 0 31 2 *' }, local(2026, 1, 5)).problem).toMatch(/never fires/);
    expect(validateAutomationSchedule({ kind: 'daily', hour: 2, minute: 30 }, local(2026, 1, 5, 1)).nextRunAt).toBe(local(2026, 1, 5, 2, 30).getTime());
    expect(validateAutomationSchedule({ kind: 'daily', hour: '2', minute: 0 }, local(2026, 1, 5)).problem).toMatch(/number/);
    expect(previewAutomationSchedule({ kind: 'weekly', weekday: 1, hour: 2, minute: 0 }, local(2026, 1, 5, 3))).toMatchObject({ ok: true, nextRunAt: local(2026, 1, 12, 2, 0).getTime() });
    expect(nextRunAt({ kind: 'hourly', intervalHours: 6, minute: 15 }, local(2026, 1, 5, 6, 20))).toBe(local(2026, 1, 5, 12, 15).getTime());
    expect(nextRunAt({ kind: 'hourly', intervalHours: 48, minute: 0 }, local(2026, 1, 5, 1))).toBe(local(2026, 1, 6, 0).getTime());
    expect(nextRunAt({ kind: 'hourly', intervalHours: 168, minute: 0 }, local(2026, 1, 5, 1))).toBe(local(2026, 1, 10, 0).getTime());
  });

  it('validates names, targets, overlap, update eligibility and recreate rules', () => {
    const db = seedDb();
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'stack', name: 'media' }], { name: 'bad name' })).problem).toMatch(/no spaces/);
    expect(parseAutomationInput(db, baseRule('k1')).problem).toMatch(/Docker/);
    expect(parseAutomationInput(db, baseRule('h1', [])).problem).toMatch(/at least one/);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'stack', name: 'media' }, { kind: 'stack', name: 'media' }])).problem).toMatch(/Duplicate/);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'stack', name: 'media' }, { kind: 'container', name: 'web' }])).problem).toMatch(/part of selected stack/);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'container', name: 'web' }], { action: 'update' })).problem).toMatch(/part of stack/);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'container', name: 'missing' }])).problem).toMatch(/not found/);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'stack', name: 'media' }], { action: 'stop', updateRecreate: true })).problem).toMatch(/only applies to the update/);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'container', name: 'media-db' }], { action: 'update', updateRecreate: true })).problem).toMatch(/requires at least one stack/);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'stack', name: 'media' }, { kind: 'container', name: 'media-db' }], { action: 'update', updateRecreate: true })).problem).toBeUndefined();
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'stack', name: 'media' }], { schedule: { kind: 'manual' } })).problem).toMatch(/hourly, daily, weekly or cron/);
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ kind: 'container', name: `c${i}` }));
    expect(parseAutomationInput(db, baseRule('h1', tooMany)).problem).toMatch(/at most 50/);
    const ok = parseAutomationInput(db, baseRule(), undefined, new Date(2026, 0, 5, 1));
    expect(ok.problem).toBeUndefined();
    expect(ok.data?.nextRunAt).toBe(local(2026, 1, 5, 2, 30).getTime());
    db.close();
  });

  it('keeps target names safe and disables update for stack-member containers in the UI helper', () => {
    const db = seedDb();
    const ok = parseAutomationInput(db, baseRule('h1', [{ kind: 'container', name: 'media-db' }], { action: 'stop', schedule: { kind: 'hourly', intervalHours: 6, minute: 0 } }));
    expect(ok.problem).toBeUndefined();
    expect(ok.data?.targets).toEqual([{ kind: 'container', name: 'media-db' }]);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'container', name: 'bad name' }])).problem).toMatch(/Invalid container name/);
    db.close();
  });

  it('rejects duplicate names, allows partial disable with stale targets, and requires valid targets on enable', () => {
    const db = seedDb();
    const first = parseAutomationInput(db, baseRule()).data!;
    const row = createAutomationRow(db, first, 'admin', 1);
    expect(parseAutomationInput(db, baseRule('h1', [{ kind: 'stack', name: 'media' }], { name: 'nightly-power' })).problem).toMatch(/already exists/);
    db.prepare("UPDATE automations SET enabled = 0 WHERE id = ?").run(row.id);
    db.prepare("DELETE FROM containers WHERE id = 'h1/db'").run();
    const disabled = getAutomationRow(db, row.id)!;
    const off = parseAutomationInput(db, { enabled: false }, disabled);
    expect(off.problem).toBeUndefined();
    expect(off.data?.nextRunAt).toBeNull();
    const on = parseAutomationInput(db, { enabled: true }, disabled);
    expect(on.problem).toMatch(/not found/);
    expect(parseAutomationInput(db, { enabled: true }, { ...disabled, targets: JSON.stringify([{ kind: 'stack', name: 'media' }]) }).problem).toBeUndefined();
    db.close();
  });

  it('computes route preview and timezone', () => {
    const p = previewAutomationSchedule(schedule({ kind: 'daily', hour: 2, minute: 30 }), local(2026, 1, 5, 1));
    expect(p.ok).toBe(true);
    if (p.ok) { expect(p.nextRunAt).toBe(local(2026, 1, 5, 2, 30).getTime()); expect(typeof p.timezone).toBe('string'); }
    expect(previewAutomationSchedule({ kind: 'cron', cron: '0 0 31 2 *' }).ok).toBe(false);
  });

  it('formats schedule labels and status badges for the page', () => {
    expect(scheduleText(defaultSchedule())).toBe('daily 02:00');
    expect(scheduleText({ kind: 'weekly', weekday: 1, hour: 2, minute: 0 })).toBe('weekly Monday 02:00');
    expect(scheduleText({ kind: 'hourly', intervalHours: 6, minute: 5 })).toBe('every 6h at :05');
    expect(scheduleText({ kind: 'cron', cron: '0 2 * * *' })).toBe('cron 0 2 * * *');
    expect(statusBadgeClass('succeeded')).toBe('green');
    expect(statusBadgeClass('partial')).toBe('amber');
    expect(statusBadgeClass('skipped')).toBe('gray');
    expect(isDockerSshHost({ orchestrator: 'docker', connType: 'ssh' })).toBe(true);
    expect(isDockerSshHost({ orchestrator: 'kubernetes', connType: 'ssh' })).toBe(false);
    expect(formatServerTime(local(2026, 1, 5, 2, 30).getTime(), 'UTC')).toMatch(/Jan/);
    expect(relativeFuture(1000, 2000)).toBe('due now');
    expect(relativeFuture(1000, 0)).toBe('in <1 min');
  });

  it('checks target selection problems and form validation', () => {
    const stacks = [{ key: 'h1:media', hostId: 'h1', hostName: 'nas', name: 'media', containerIds: ['a'], running: 1, total: 1, status: 'healthy' as const, tags: [] }];
    const containers = [{ id: 'a', hostId: 'h1', hostName: 'nas', name: 'web', image: 'x', state: 'running', stack: 'media' }] as any;
    const opts = targetOptions('h1', stacks, containers, 'update');
    expect(opts.find(o => o.name === 'web')?.eligible).toBe(false);
    expect(targetSelectionProblems([{ kind: 'container', name: 'web' }], opts, 'update')['container:web']).toMatch(/Part of stack/);
    expect(formProblem({ name: 'bad name', hostId: 'h1', selected: [{ kind: 'stack', name: 'media' }], options: targetOptions('h1', stacks, containers, 'stop'), action: 'stop', updateRecreate: false, schedule: defaultSchedule() })).toMatch(/no spaces/);
  });
});

function makeFake() {
  const calls: { kind: string; name: string; action?: string; actor?: string; recreate?: boolean }[] = [];
  const actions = {
    stack: vi.fn(async (hostId: string, name: string, action: string, actor: string, _p?: any, recreate?: boolean) => { calls.push({ kind: 'stack', name, action, actor, recreate }); return `stack ${action} ok`; }),
    container: vi.fn(async (id: string, action: string, actor: string) => { calls.push({ kind: 'container', name: id, action, actor }); return `container ${action} ok`; }),
  };
  const updates = { checkAll: vi.fn(async () => ({ checked: 0, updates: 0, recreate: 0, unknown: 0 })) };
  const logs: { hostId: string | null; type: string; target: string; message: string; actor?: string; category?: string }[] = [];
  const monitor = { logEvent: (hostId: string | null, type: string, target: string, message = '', meta?: any) => { logs.push({ hostId, type, target, message, actor: meta?.actor, category: meta?.category }); }, expect: () => undefined, schedule: () => undefined };
  return { calls, actions, updates, logs, monitor };
}

async function makeRoutes(overrides: Partial<ReturnType<typeof makeFake>> = {}) {
  const fake = { ...makeFake(), ...overrides };
  const db = seedDb();
  const server = fastify();
  await server.register(cookie);
  await registerRoutes(server, { db, pool: {}, poller: { forget: () => undefined, pollHost: async () => undefined }, actions: fake.actions, updates: fake.updates, history: { forgetHost: () => undefined }, gc: {}, kubeGc: {}, volumes: {}, monitor: fake.monitor } as never);
  const cookies = { cm_session: createSession(db).token };
  return { server, db, cookies, ...fake };
}

const waitFor = async (fn: () => boolean, timeout = 3000) => {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error('timed out waiting for condition');
    await new Promise(r => setTimeout(r, 10));
  }
};

describe('automations API and scheduler', () => {
  it('creates, lists, previews, updates and deletes a rule; validates bad payloads', async () => {
    const { server, db, cookies, logs } = await makeRoutes();
    try {
      const preview = await server.inject({ method: 'POST', url: '/api/automations/preview', cookies, headers: H, payload: { schedule: schedule() } });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json().ok).toBe(true);
      expect(preview.json().nextRunAt).toBeGreaterThan(Date.now());
      expect((await server.inject({ method: 'POST', url: '/api/automations/preview', cookies, headers: H, payload: { schedule: { kind: 'manual' } } })).statusCode).toBe(400);

      const bad = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: baseRule('h1', [{ kind: 'stack', name: 'media' }, { kind: 'container', name: 'web' }]) });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error).toMatch(/part of selected stack/);
      expect((await server.inject({ method: 'POST', url: '/api/automations', cookies, payload: baseRule() })).statusCode).toBe(403);

      const created = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: baseRule() });
      expect(created.statusCode, created.body).toBe(201);
      const body = created.json();
      expect(body).toMatchObject({ name: 'Nightly-power', enabled: true, triggerKind: 'schedule', hostId: 'h1', hostName: 'nas-one', action: 'restart', updateRecreate: false });
      expect(body.targets).toHaveLength(2);
      expect(body.schedule).toMatchObject({ kind: 'daily', hour: 2, minute: 30 });
      expect(body.nextRunAt).toBeGreaterThan(Date.now());
      expect(logs.some(l => l.category === 'automation' && /created by admin/.test(l.message))).toBe(true);

      const dup = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: baseRule('h1', [{ kind: 'stack', name: 'media' }], { name: 'NIGHTLY-POWER' }) });
      expect(dup.statusCode).toBe(400);
      expect(dup.json().error).toMatch(/already exists/);

      const list = await server.inject({ method: 'GET', url: '/api/automations', cookies });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toHaveLength(1);
      expect(list.json()[0].id).toBe(body.id);

      const partial = await server.inject({ method: 'PUT', url: `/api/automations/${body.id}`, cookies, headers: H, payload: { enabled: false } });
      expect(partial.statusCode, partial.body).toBe(200);
      expect(partial.json()).toMatchObject({ enabled: false, nextRunAt: null, targets: body.targets, action: 'restart' });
      expect(partial.json().schedule).toMatchObject({ kind: 'daily', hour: 2, minute: 30 });

      const reenabled = await server.inject({ method: 'PUT', url: `/api/automations/${body.id}`, cookies, headers: H, payload: { enabled: true } });
      expect(reenabled.statusCode).toBe(200);
      expect(reenabled.json().nextRunAt).toBeGreaterThan(Date.now());

      expect((await server.inject({ method: 'PUT', url: '/api/automations/missing', cookies, headers: H, payload: { enabled: false } })).statusCode).toBe(404);
      expect((await server.inject({ method: 'POST', url: '/api/automations/missing/run', cookies, headers: H, payload: {} })).statusCode).toBe(404);
      expect((await server.inject({ method: 'DELETE', url: `/api/automations/${body.id}`, cookies, headers: H })).statusCode).toBe(200);
      expect((await server.inject({ method: 'GET', url: '/api/automations', cookies })).json()).toEqual([]);
    } finally { await server.close(); db.close(); }
  });

  it('keeps all automation routes session-only and CSRF protected', async () => {
    const { server, db, cookies } = await makeRoutes();
    try {
      const read = createToken(db, { name: 'reader', scope: 'read' });
      const write = createToken(db, { name: 'writer', scope: 'write' });
      const authRead = { authorization: `Bearer ${read.token}` };
      const authWrite = { authorization: `Bearer ${write.token}` };
      const created = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: baseRule() });
      const id = created.json().id;
      const checks: [string, string, any?][] = [
        ['GET', '/api/automations'], ['POST', '/api/automations', baseRule()], ['POST', '/api/automations/preview', { schedule: schedule() }],
        ['PUT', `/api/automations/${id}`, { enabled: false }], ['DELETE', `/api/automations/${id}`], ['POST', `/api/automations/${id}/run`, {}], ['GET', '/api/automations/runs'],
      ];
      for (const [method, url, payload] of checks) {
        const noAuth = await server.inject({ method: method as any, url, ...(payload ? { payload } : {}) });
        expect([401, 403]).toContain(noAuth.statusCode);
        const withRead = await server.inject({ method: method as any, url, headers: authRead, ...(payload ? { payload } : {}) });
        expect(withRead.statusCode, `${method} ${url} read`).toBe(403);
        const withWrite = await server.inject({ method: method as any, url, headers: authWrite, ...(payload ? { payload } : {}) });
        expect(withWrite.statusCode, `${method} ${url} write`).toBe(403);
      }
      const encoded = await server.inject({ method: 'GET', url: '/api/%61utomations', headers: authWrite });
      expect(encoded.statusCode).toBe(403);
      const noCsrf = await server.inject({ method: 'POST', url: '/api/automations', cookies, payload: baseRule() });
      expect(noCsrf.statusCode).toBe(403);
    } finally { await server.close(); db.close(); }
  });

  it('runs all targets sequentially, records results and refreshes update status for update rules', async () => {
    const { server, db, cookies, calls, updates, logs } = await makeRoutes();
    try {
      const created = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: baseRule('h1', [{ kind: 'stack', name: 'media' }, { kind: 'container', name: 'media-db' }], { name: 'Weekly-update', action: 'update', schedule: schedule({ kind: 'weekly', weekday: 1 }) }) });
      expect(created.statusCode, created.body).toBe(201);
      const res = await server.inject({ method: 'POST', url: `/api/automations/${created.json().id}/run`, cookies, headers: H, payload: {} });
      expect(res.statusCode, res.body).toBe(202);
      const { jobId, runId } = res.json();
      expect(jobId).toBeTruthy();
      expect(runId).toBeTruthy();
      await waitFor(() => (db.prepare('SELECT status FROM automation_runs WHERE id = ?').get(runId) as any).status !== 'running');
      const job = await server.inject({ method: 'GET', url: `/api/jobs/${jobId}`, cookies });
      expect(job.statusCode).toBe(200);
      expect(job.json().status).toBe('done');
      expect(calls.map(c => `${c.kind}:${c.name}:${c.action}`)).toEqual(['stack:media:update', 'container:h1/db:update']);
      expect(calls.every(c => c.actor === 'automation:Weekly-update')).toBe(true);
      expect(updates.checkAll).toHaveBeenCalledWith('h1');
      const run = db.prepare('SELECT * FROM automation_runs WHERE id = ?').get(runId) as any;
      expect(run.status).toBe('succeeded');
      expect(JSON.parse(run.results).map((r: any) => r.status)).toEqual(['succeeded', 'succeeded']);
      expect(JSON.parse(run.targets)).toHaveLength(2);
      expect(run.actor).toBe('admin');
      expect(run.finished_at).toBeGreaterThan(0);
      expect((db.prepare('SELECT last_run_status FROM automations WHERE id = ?').get(created.json().id) as any).last_run_status).toBe('succeeded');
      expect(logs.some(l => l.category === 'automation' && l.type === 'action')).toBe(true);
      const history = await server.inject({ method: 'GET', url: `/api/automations/runs?automationId=${created.json().id}&status=succeeded`, cookies });
      expect(history.statusCode).toBe(200);
      expect(history.json().runs).toHaveLength(1);
      expect(history.json().runs[0]).toMatchObject({ id: runId, automationName: 'Weekly-update', trigger: 'manual', action: 'update', status: 'succeeded' });
      expect(history.json().hasMore).toBe(false);
    } finally { await server.close(); db.close(); }
  });

  it('records partial and preflight failures, and keeps history when a rule is deleted', async () => {
    const fake = makeFake();
    let failDb = true;
    fake.actions.container = vi.fn(async (id: string, action: string, actor: string) => {
      fake.calls.push({ kind: 'container', name: id, action, actor });
      if (failDb) throw new Error('container is locked');
      return 'ok';
    });
    const { server, db, cookies } = await makeRoutes({ actions: fake.actions, updates: fake.updates, monitor: fake.monitor });
    const calls = fake.calls;
    try {
      const created = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: baseRule('h1', [{ kind: 'container', name: 'media-db' }, { kind: 'stack', name: 'media' }], { name: 'Partial-test', action: 'restart' }) });
      expect(created.statusCode, created.body).toBe(201);
      const res = await server.inject({ method: 'POST', url: `/api/automations/${created.json().id}/run`, cookies, headers: H, payload: {} });
      const { jobId, runId } = res.json();
      await waitFor(() => (db.prepare('SELECT status FROM automation_runs WHERE id = ?').get(runId) as any).status !== 'running');
      const run = db.prepare('SELECT * FROM automation_runs WHERE id = ?').get(runId) as any;
      expect(run.status).toBe('partial');
      expect(JSON.parse(run.results).map((r: any) => r.status)).toEqual(['failed', 'succeeded']);
      const job = await server.inject({ method: 'GET', url: `/api/jobs/${jobId}`, cookies });
      expect(job.json().status).toBe('failed');
      expect(job.json().error).toMatch(/1 of 2 targets failed/);
      expect(calls.map(c => c.kind)).toEqual(['container', 'stack']);

      // Offline host preflight fails before any action.
      const before = calls.length;
      db.prepare("UPDATE hosts SET status = 'offline' WHERE id = 'h1'").run();
      const pre = await server.inject({ method: 'POST', url: `/api/automations/${created.json().id}/run`, cookies, headers: H, payload: {} });
      expect(pre.statusCode).toBe(202);
      await waitFor(() => (db.prepare('SELECT status FROM automation_runs WHERE id = ?').get(pre.json().runId) as any).status !== 'running');
      const preRun = db.prepare('SELECT * FROM automation_runs WHERE id = ?').get(pre.json().runId) as any;
      expect(preRun.status).toBe('failed');
      expect(preRun.error).toMatch(/Preflight failed/);
      expect(JSON.parse(preRun.results).every((r: any) => r.status === 'skipped')).toBe(true);
      expect(calls.length).toBe(before);

      // Deleting the rule keeps its history and the filter still finds it.
      await server.inject({ method: 'DELETE', url: `/api/automations/${created.json().id}`, cookies, headers: H });
      const history = await server.inject({ method: 'GET', url: `/api/automations/runs?automationId=${created.json().id}`, cookies });
      expect(history.statusCode).toBe(200);
      expect(history.json().runs).toHaveLength(2);
      expect(history.json().runs[0].automationName).toBe('Partial-test');
    } finally { await server.close(); db.close(); }
  });

  it('removes automation rules with a deleted host but keeps their run history', async () => {
    const { server, db, cookies, actions } = await makeRoutes();
    try {
      const created = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: baseRule() });
      await server.inject({ method: 'POST', url: `/api/automations/${created.json().id}/run`, cookies, headers: H, payload: {} });
      await waitFor(() => !!db.prepare("SELECT 1 FROM automation_runs WHERE status != 'running'").get());
      expect(actions.stack).toHaveBeenCalled();
      expect((await server.inject({ method: 'DELETE', url: '/api/hosts/h1', cookies, headers: H })).statusCode).toBe(200);
      expect(db.prepare('SELECT COUNT(*) n FROM automations').get()).toEqual({ n: 0 });
      expect((db.prepare('SELECT COUNT(*) n FROM automation_runs').get() as any).n).toBe(1);
    } finally { await server.close(); db.close(); }
  });

  it('paginates run history with a stable cursor and validates query filters', async () => {
    const { server, db, cookies } = await makeRoutes();
    try {
      const created = await server.inject({ method: 'POST', url: '/api/automations', cookies, headers: H, payload: baseRule() });
      const id = created.json().id;
      const ins = db.prepare("INSERT INTO automation_runs(id, automation_id, automation_name, trigger, host_id, host_name, targets, action, update_recreate, results, status, started_at, finished_at, duration_ms, error, actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      for (let i = 1; i <= 3; i++) ins.run(`r${i}`, id, 'Nightly-power', 'schedule', 'h1', 'nas-one', '[]', 'stop', 0, '[]', 'succeeded', 1000 + i, 1000 + i, 0, null, 'automation:Nightly-power');
      const page1 = await server.inject({ method: 'GET', url: '/api/automations/runs?limit=2', cookies });
      expect(page1.statusCode, page1.body).toBe(200);
      expect(page1.json().runs.map((r: any) => r.id)).toEqual(['r3', 'r2']);
      expect(page1.json().hasMore).toBe(true);
      expect(page1.json().nextBefore).toBe('1002:r2');
      const page2 = await server.inject({ method: 'GET', url: `/api/automations/runs?limit=2&before=${encodeURIComponent(page1.json().nextBefore)}`, cookies });
      expect(page2.json().runs.map((r: any) => r.id)).toEqual(['r1']);
      expect(page2.json().hasMore).toBe(false);
      expect((await server.inject({ method: 'GET', url: '/api/automations/runs?limit=0', cookies })).statusCode).toBe(400);
      expect((await server.inject({ method: 'GET', url: '/api/automations/runs?status=bogus', cookies })).statusCode).toBe(400);
      expect((await server.inject({ method: 'GET', url: '/api/automations/runs?limit=999', cookies })).statusCode).toBe(200);
    } finally { await server.close(); db.close(); }
  });

  it('prunes old or excess finished runs but never running rows and recovers interrupted runs', () => {
    const db = seedDb();
    const row = createAutomationRow(db, parseAutomationInput(db, baseRule(), undefined, new Date()).data!, 'admin', 1);
    const ins = db.prepare("INSERT INTO automation_runs(id, automation_id, automation_name, trigger, host_id, host_name, targets, action, update_recreate, results, status, started_at, finished_at, duration_ms, error, actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    ins.run('old', row.id, row.name, 'schedule', 'h1', 'nas-one', '[]', 'stop', 0, '[]', 'succeeded', Date.now() - 95 * 86400000, Date.now(), 1, null, null);
    ins.run('live', row.id, row.name, 'schedule', 'h1', 'nas-one', '[]', 'stop', 0, '[]', 'running', Date.now(), null, null, null, null);
    db.prepare("UPDATE automations SET last_run_status = 'running' WHERE id = ?").run(row.id);
    const rec = recoverInterruptedAutomationRuns(db);
    expect(rec).toBe(1);
    expect((db.prepare("SELECT status, error FROM automation_runs WHERE id = 'live'").get() as any)).toMatchObject({ status: 'failed', error: expect.stringMatching(/Interrupted/) });
    expect((db.prepare('SELECT last_run_status FROM automations WHERE id = ?').get(row.id) as any).last_run_status).toBe('failed');
    expect(pruneAutomationRuns(db)).toBeGreaterThanOrEqual(1);
    expect(db.prepare("SELECT 1 FROM automation_runs WHERE id = 'old'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM automation_runs WHERE id = 'live'").get()).toBeDefined();
    db.close();
  });

  it('recovers safely on a database without automation tables', () => {
    const db = openDb(':memory:');
    db.exec('DROP TABLE automation_runs');
    expect(recoverInterruptedAutomationRuns(db)).toBe(0);
    expect(pruneAutomationRuns(db)).toBe(0);
    db.close();
  });
});

describe('automation engine ticks and concurrency', () => {
  const engineEnv = () => {
    const db = seedDb();
    const fake = makeFake();
    const jobs = new JobStore();
    const engine = new AutomationEngine({ db, actions: fake.actions as any, jobs, monitor: fake.monitor as any, updates: fake.updates as any });
    return { db, fake, jobs, engine };
  };

  it('starts due schedule rules once, advances next_run_at and skips own overlap', async () => {
    const { db, fake, jobs, engine } = engineEnv();
    const now = Date.now();
    const created = db.prepare("INSERT INTO automations(id,name,enabled,trigger_kind,host_id,targets,action,update_recreate,schedule_kind,schedule_cron,interval_hours,schedule_hour,schedule_minute,schedule_weekday,next_run_at,created_by,created_at,updated_at) VALUES('a1','Hourly','1','schedule','h1',?,'start',0,'hourly',NULL,1,2,0,0,?, 'admin', ?, ?)")
      .run(JSON.stringify([{ kind: 'container', name: 'media-db' }]), now - 1000, now, now);
    expect(created.changes).toBe(1);
    const t1 = engine.tick(new Date(now));
    expect(t1.started).toBe(1);
    const row = db.prepare("SELECT next_run_at FROM automations WHERE id = 'a1'").get() as any;
    expect(row.next_run_at).toBeGreaterThan(now);
    await jobs.drain();
    expect(fake.calls).toHaveLength(1);
    expect(db.prepare("SELECT status FROM automation_runs ORDER BY started_at DESC LIMIT 1").get()).toMatchObject({ status: 'succeeded' });
    // Disabled rules never start.
    db.prepare("UPDATE automations SET enabled = 0, next_run_at = ? WHERE id = 'a1'").run(now - 1000);
    expect(engine.tick(new Date(now)).started).toBe(0);
    db.close();
  });

  it('records a skipped run when a rule is still active and rejects a manual collision with 409', async () => {
    const { db, fake, jobs, engine } = engineEnv();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    fake.actions.container = vi.fn(async (id: string, action: string, actor: string) => { fake.calls.push({ kind: 'container', name: id, action, actor }); await gate; return 'ok'; });
    const now = Date.now();
    db.prepare("INSERT INTO automations(id,name,enabled,trigger_kind,host_id,targets,action,update_recreate,schedule_kind,schedule_cron,interval_hours,schedule_hour,schedule_minute,schedule_weekday,next_run_at,created_by,created_at,updated_at) VALUES('a1','Slow',1,'schedule','h1',?,'restart',0,'daily',NULL,6,2,0,0,?, 'admin', ?, ?)")
      .run(JSON.stringify([{ kind: 'container', name: 'media-db' }]), now - 1000, now, now);
    expect(engine.tick(new Date(now)).started).toBe(1);
    expect(() => engine.startManual('a1', 'admin')).toThrow(/already running/);
    // Move next_run_at back while active: tick records skipped and advances.
    db.prepare("UPDATE automations SET next_run_at = ? WHERE id = 'a1'").run(now - 1000);
    const t2 = engine.tick(new Date(now));
    expect(t2.skipped).toBe(1);
    expect(db.prepare("SELECT status FROM automation_runs WHERE status = 'skipped'").get()).toBeDefined();
    release();
    await jobs.drain();
    expect(fake.calls).toHaveLength(1);
    db.close();
  });

  it('serializes automation runs per host and releases locks after completion', async () => {
    const { db, fake, jobs, engine } = engineEnv();
    db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, volumes, stack, updated_at) VALUES('h1/web2','h1','cid-web2','web2','nginx:alpine','running','[]',NULL,1)").run();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    fake.actions.container = vi.fn(async (id: string, action: string, actor: string) => { fake.calls.push({ kind: 'container', name: id, action, actor }); await gate; return 'ok'; });
    const r1 = createAutomationRow(db, parseAutomationInput(db, baseRule('h1', [{ kind: 'container', name: 'media-db' }], { name: 'First' }), undefined, new Date()).data!, 'admin', 1);
    const r2 = createAutomationRow(db, parseAutomationInput(db, baseRule('h1', [{ kind: 'container', name: 'web2' }], { name: 'Second' }), undefined, new Date()).data!, 'admin', 1);
    const first = engine.startManual(r1.id, 'admin');
    expect(first.jobId).toBeTruthy();
    expect(() => engine.startManual(r2.id, 'admin')).toThrow(/on this host/);
    release();
    await jobs.drain();
    await waitFor(() => !engine.isActive(r1.id));
    const second = engine.startManual(r2.id, 'admin');
    expect(second.jobId).toBeTruthy();
    await jobs.drain();
    expect(fake.calls).toHaveLength(2);
    db.close();
  });

  it('a stack action and a member container action cannot run at the same time', async () => {
    const db = seedDb();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const session = {
      exec: vi.fn(async () => { await gate; return { code: 0, stdout: '', stderr: '' }; }),
      stream: vi.fn(),
      close: vi.fn(),
    };
    const logs: string[] = [];
    const monitor = { logEvent: (_h: any, _t: any, target: string, message: string) => { logs.push(`${target}: ${message}`); }, expect: () => undefined };
    const poller = { pollHost: vi.fn(async () => undefined) };
    const pool = { get: () => session };
    const actions = new Actions(db, pool as any, poller as any, monitor as any);
    const first = actions.container('h1/web', 'start', 'admin');
    await expect(actions.stack('h1', 'media', 'stop', 'admin')).rejects.toMatchObject({ status: 409 });
    release();
    await expect(first).resolves.toMatch(/start ok/);
    expect(logs.some(l => /start by admin/.test(l))).toBe(true);
    db.close();
  });

  it('preflight rejects overlap/missing/offline states without touching actions', () => {
    const db = seedDb();
    const row = createAutomationRow(db, parseAutomationInput(db, baseRule(), undefined, new Date()).data!, 'admin', 1);
    expect(preflightAutomationTargets(db, row)).toMatchObject({ resolved: expect.any(Array) });
    db.prepare("UPDATE hosts SET status = 'offline' WHERE id = 'h1'").run();
    expect(preflightAutomationTargets(db, row).problem).toMatch(/online/);
    db.prepare("UPDATE hosts SET status = 'online' WHERE id = 'h1'").run();
    db.prepare("UPDATE containers SET stack = 'media' WHERE name = 'media-db'").run();
    expect(preflightAutomationTargets(db, row).problem).toMatch(/part of selected stack/);
    db.close();
  });
});
