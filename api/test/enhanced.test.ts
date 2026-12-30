import { describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';
import { checkNote, createNote, deleteNotesForHost, listNotes, markOrphans, migrateNoteScopes, updateNote } from '../src/notes.js';
import { KEEP_VERSIONS, recordBaseline, recordVersion } from '../src/compose-history.js';
import { clampSize, hostShellCommand, parseResize, pickShell, sessionAudit, terminalCommand } from '../src/terminal.js';
import { archiveSpec, BACKUP_FILE_RE, mountBasename, mountTarget, parseMounts, resolveMount, safeContainerName, VolumeManager } from '../src/volumes.js';
import { lineDiff } from '../../web/src/diff.ts';
import { incidentPath, stackPath, updatesFooter, updatePath } from '../../web/src/links.ts';
import { parseMounts as parseCatalogMounts, toMountText } from '../../web/src/catalog-mounts.ts';

const freshDb = () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO hosts(id,name,address,ssh_user,status,created_at) VALUES('h1','a','10.0.0.1','u','online',1)").run();
  return db;
};

describe('catalog mount parsing', () => {
  it('round-trips read-only mounts without corrupting the host path', () => {
    const mounts = [{ host: './data', container: '/data' }, { host: './config', container: '/config', ro: true }, { host: './cache', container: '/cache' }];
    expect(parseCatalogMounts(toMountText(mounts))).toEqual(mounts);
    expect(parseCatalogMounts('./data:/data:ro')).toEqual([{ host: './data', container: '/data', ro: true }]);
    expect(parseCatalogMounts('./data:/data')).toEqual([{ host: './data', container: '/data' }]);
  });
});

describe('notes', () => {
  it('searches title, content and tags', () => {
    const db = freshDb();
    createNote(db, { scope: 'global', title: 'Redis runbook', content: 'flush with care', tags: ['prod', 'cache'] });
    createNote(db, { scope: 'global', title: 'Other', content: 'nothing' });
    expect(listNotes(db, { q: 'redis' })).toHaveLength(1);
    expect(listNotes(db, { q: 'flush' })).toHaveLength(1);
    expect(listNotes(db, { q: 'cache' })).toHaveLength(1);
    expect(listNotes(db, { q: 'absent' })).toHaveLength(0);
  });
  it('pins first and updates in place', () => {
    const db = freshDb();
    const a = createNote(db, { scope: 'global', title: 'a' });
    createNote(db, { scope: 'global', title: 'b', pinned: true });
    expect(listNotes(db)[0]!.title).toBe('b');
    expect(updateNote(db, a.id, { content: 'x' })!.content).toBe('x');
    expect(updateNote(db, 'missing', { content: 'x' })).toBeNull();
  });
  it('validates input', () => {
    expect(checkNote({ scope: 'global', title: 't' }, true)).toBeNull();
    expect(checkNote({ targetId: {} }, false)).toMatch(/targetId/);
    expect(checkNote({ title: 123 }, false)).toMatch(/Title/);
    expect(checkNote({ scope: 'container', targetId: 'h1/web', title: 't', tags: ['a'] }, true)).toBeNull();
    expect(checkNote({ scope: 'stack', targetId: 'h1/plex', title: 't' }, true)).toBeNull();
    expect(checkNote({ scope: 'bogus', title: 't' }, true)).toMatch(/scope/);
    // pods and containers were the v0.10 anchors; pods can no longer be targeted at all
    expect(checkNote({ scope: 'pod', targetId: 'h1/ns/p', title: 't' }, true)).toMatch(/scope/);
    expect(checkNote({ scope: 'stack', title: 't' }, true)).toMatch(/targetId/);
    expect(checkNote({ scope: 'global', title: '  ' }, true)).toMatch(/Title/);
    expect(checkNote({ scope: 'global', title: 't', content: 'x'.repeat(100_001) }, true)).toMatch(/content/);
    expect(checkNote({ scope: 'global', title: 't', tags: 'a' }, true)).toMatch(/tags/);
    expect(checkNote({ content: 'only this' }, false)).toBeNull();
    expect(checkNote({ title: '' }, false)).toMatch(/Title/);
  });

  it('logs create, edit and delete note changes with the actor and category', async () => {
    const db = freshDb();
    const logged: any[][] = [];
    const app = fastify();
    await app.register(cookie);
    registerRoutes(app, {
      db, pool: {} as never, poller: {} as never, monitor: { logEvent: (...args: any[]) => logged.push(args), schedule() {} } as never,
      actions: {} as never, updates: {} as never, history: {} as never, gc: {} as never, kubeGc: {} as never, volumes: {} as never,
    });
    const headers = { cookie: `cm_session=${createSession(db).token}`, 'x-cm-csrf': '1' };
    const created = await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { scope: 'global', title: 'Runbook', content: 'steps' } });
    expect(created.statusCode).toBe(200);
    const id = created.json().id as string;
    expect((await app.inject({ method: 'PUT', url: `/api/notes/${id}`, headers, payload: { title: 'Runbook 2' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: `/api/notes/${id}`, headers, payload: { targetId: {} } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `/api/notes/${id}`, headers })).statusCode).toBe(200);
    expect(logged.map(x => x[4])).toEqual([
      { actor: 'admin', category: 'edit' },
      { actor: 'admin', category: 'edit' },
      { actor: 'admin', category: 'edit' },
    ]);
    expect(logged.map(x => x[3])).toEqual(expect.arrayContaining([expect.stringMatching(/note created by admin/), expect.stringMatching(/note edited by admin/), expect.stringMatching(/note deleted by admin/)]));
  });
  it('flags a note whose stack, workload or container is gone and leaves global notes alone', () => {
    const db = freshDb();
    db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, stack, updated_at) VALUES('h1/web','h1','c1','web','nginx','running','plex',1)").run();
    db.prepare("INSERT INTO kube_workloads(host_id, ns, kind, name, desired, ready, updated, available, status) VALUES('h1','media','Deployment','jellyfin',1,1,1,1,'ok')").run();
    createNote(db, { scope: 'stack', targetId: 'h1/plex', title: 'stack note' });
    createNote(db, { scope: 'workload', targetId: 'h1/media/Deployment/jellyfin', title: 'workload note' });
    createNote(db, { scope: 'container', targetId: 'h1/web', title: 'container note' });
    createNote(db, { scope: 'host', targetId: 'h1', title: 'host note' });
    createNote(db, { scope: 'global', title: 'everywhere' });
    expect(markOrphans(db, listNotes(db)).map(n => n.orphaned)).toEqual([false, false, false, false, false]);
    db.prepare("DELETE FROM containers").run();
    db.prepare("DELETE FROM kube_workloads").run();
    const after = markOrphans(db, listNotes(db));
    expect(after.find(n => n.title === 'everywhere')!.orphaned).toBe(false);
    expect(after.find(n => n.title === 'host note')!.orphaned).toBe(false);
    expect(after.filter(n => n.orphaned).map(n => n.scope).sort()).toEqual(['container', 'stack', 'workload']);
  });

  it('moves old container notes to their stack and old pod notes to their workload', () => {
    const db = freshDb();
    db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, stack, updated_at) VALUES('h1/web','h1','c1','web','nginx','running','plex',1)").run();
    db.prepare("INSERT INTO containers(id, host_id, container_id, name, image, state, updated_at) VALUES('h1/ad-hoc','h1','c2','ad-hoc','alpine','running',1)").run();
    db.prepare("INSERT INTO kube_pods(host_id, ns, name, owner_kind, owner, ready_n, total_n) VALUES('h1','media','jellyfin-7d9-x2k4p','Deployment','jellyfin',1,1)").run();
    db.prepare("INSERT INTO kube_pods(host_id, ns, name, owner_kind, owner, ready_n, total_n) VALUES('h1','media','migrate-abc','Job','migrate',1,1)").run();
    createNote(db, { scope: 'container', targetId: 'h1/web', title: 'in a stack', content: 'keep this' });
    createNote(db, { scope: 'container', targetId: 'h1/ad-hoc', title: 'standalone' });
    createNote(db, { scope: 'pod', targetId: 'h1/media/jellyfin-7d9-x2k4p', title: 'pod note' });
    createNote(db, { scope: 'pod', targetId: 'h1/media/migrate-abc', title: 'job pod' });
    expect(migrateNoteScopes(db)).toBe(3);
    const byTitle = Object.fromEntries(listNotes(db).map(n => [n.title, n]));
    expect(byTitle['in a stack']!.scope).toBe('stack');
    expect(byTitle['in a stack']!.targetId).toBe('h1/plex');
    expect(byTitle['in a stack']!.content).toMatch(/^Moved from container h1\/web[\s\S]*keep this$/);
    expect(byTitle.standalone!.scope).toBe('container');
    expect(byTitle.standalone!.targetId).toBe('h1/ad-hoc');
    expect(byTitle['pod note']!.scope).toBe('workload');
    expect(byTitle['pod note']!.targetId).toBe('h1/media/Deployment/jellyfin');
    expect(byTitle['job pod']!.scope).toBe('host');
    expect(byTitle['job pod']!.targetId).toBe('h1');
    // running it again changes nothing
    expect(migrateNoteScopes(db)).toBe(0);
    expect(listNotes(db).find(n => n.title === 'in a stack')!.content.match(/Moved from/g)).toHaveLength(1);
  });

  it('drops a host\'s notes with the host but keeps global notes', () => {
    const db = freshDb();
    createNote(db, { scope: 'host', targetId: 'h1', title: 'host' });
    createNote(db, { scope: 'stack', targetId: 'h1/plex', title: 'stack' });
    createNote(db, { scope: 'workload', targetId: 'h1/media/Deployment/jellyfin', title: 'workload' });
    createNote(db, { scope: 'container', targetId: 'h1/web', title: 'container' });
    createNote(db, { scope: 'stack', targetId: 'h2/plex', title: 'other host' });
    createNote(db, { scope: 'global', title: 'global' });
    expect(deleteNotesForHost(db, 'h1')).toBe(4);
    expect(listNotes(db).map(n => n.title).sort()).toEqual(['global', 'other host']);
  });
});

describe('compose history', () => {
  it('records the replaced text once as a baseline, then each save', () => {
    const db = freshDb();
    recordBaseline(db, 'h1', 's', '/a.yml', 'v0');
    recordBaseline(db, 'h1', 's', '/a.yml', 'ignored');
    recordVersion(db, 'h1', 's', '/a.yml', 'v1', 'admin', 'Saved');
    const rows = db.prepare('SELECT content, comment FROM compose_versions ORDER BY id').all();
    expect(rows).toEqual([{ content: 'v0', comment: 'Before first edit' }, { content: 'v1', comment: 'Saved' }]);
  });
  it('keeps only the newest versions per file', () => {
    const db = freshDb();
    for (let i = 0; i < KEEP_VERSIONS + 5; i++) recordVersion(db, 'h1', 's', '/a.yml', `v${i}`, 'admin', 'Saved');
    recordVersion(db, 'h1', 's', '/b.yml', 'other', 'admin', 'Saved');
    const a = db.prepare("SELECT content FROM compose_versions WHERE file_path = '/a.yml' ORDER BY id").all() as { content: string }[];
    expect(a).toHaveLength(KEEP_VERSIONS);
    expect(a[0]!.content).toBe('v5');
    expect(db.prepare("SELECT COUNT(*) n FROM compose_versions WHERE file_path = '/b.yml'").get()).toEqual({ n: 1 });
  });
  it('lists every kept version, so the oldest of the 100 is still reachable from the editor', async () => {
    const db = freshDb();
    for (let i = 0; i < KEEP_VERSIONS; i++) recordVersion(db, 'h1', 's', '/a.yml', `v${i}`, 'admin', 'Saved');
    const app = fastify();
    await app.register(cookie);
    registerRoutes(app, {
      db, pool: {} as never, poller: {} as never, monitor: { logEvent() {}, schedule() {} } as never,
      actions: {} as never, updates: {} as never, history: {} as never, gc: {} as never, kubeGc: {} as never, volumes: {} as never,
    });
    const res = await app.inject({ url: '/api/stacks/h1/s/compose/history', headers: { cookie: `cm_session=${createSession(db).token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(KEEP_VERSIONS);
  });
  it('can run a redeploy as a background job while keeping the synchronous call', async () => {
    const db = freshDb();
    const calls: string[] = [];
    const actions = {
      composeSave: async (_h: string, _s: string, _p: string, _c: string, _hash: string, mode: string, _a: string, progress?: { step: (s: string) => void; log: (s: string) => void }) => {
        calls.push(mode);
        progress?.step('Redeploying the stack (docker compose up -d)');
        progress?.log('docker compose -p s up -d');
        return { message: 'Saved and redeployed (docker compose up -d).', redeployed: true };
      },
    };
    const app = fastify();
    await app.register(cookie);
    registerRoutes(app, {
      db, pool: {} as never, poller: {} as never, monitor: { logEvent() {}, schedule() {} } as never,
      actions: actions as never, updates: {} as never, history: {} as never, gc: {} as never, kubeGc: {} as never, volumes: {} as never,
    });
    const headers = { cookie: `cm_session=${createSession(db).token}`, 'x-cm-csrf': '1' };
    const body = { path: '/srv/docker-compose.yml', content: 'services: {}', hash: 'abc', mode: 'redeploy' };

    const sync = await app.inject({ method: 'PUT', url: '/api/stacks/h1/s/compose', headers, payload: body });
    expect(sync.statusCode).toBe(200);
    expect(sync.json()).toMatchObject({ redeployed: true });

    const started = await app.inject({ method: 'PUT', url: '/api/stacks/h1/s/compose', headers, payload: { ...body, async: true } });
    expect(started.statusCode).toBe(202);
    const jobId = started.json().jobId as string;
    expect(calls).toEqual(['redeploy', 'redeploy']);

    let job: any = null;
    await vi.waitFor(async () => {
      job = (await app.inject({ url: `/api/jobs/${jobId}`, headers })).json();
      expect(job.status).toBe('done');
    });
    expect(job.status).toBe('done');
    expect(job.message).toContain('Saved and redeployed');
    expect(job.lines.join('\n')).toContain('up -d');
    expect(job.steps.map((x: any) => x.label)).toEqual(['Saving the compose file', 'Redeploying the stack (docker compose up -d)']);
  });
});

describe('kubernetes workload update route', () => {
  it('supports synchronous and async updates', async () => {
    const db = freshDb();
    const calls: string[] = [];
    const actions = { kubeWorkloadUpdate: async () => { calls.push('update'); return 'updated workload'; } };
    const app = fastify();
    await app.register(cookie);
    registerRoutes(app, {
      db, pool: {} as never, poller: { pollHost: async () => undefined } as never, monitor: { logEvent() {}, schedule() {} } as never,
      actions: actions as never, updates: { checkAll: async () => undefined } as never, history: {} as never, gc: {} as never, kubeGc: {} as never, volumes: {} as never,
    });
    const headers = { cookie: `cm_session=${createSession(db).token}`, 'x-cm-csrf': '1' };
    const url = '/api/kube/h1/workloads/apps/Deployment/web/action';
    const sync = await app.inject({ method: 'POST', url, headers, payload: { action: 'update' } });
    expect(sync.statusCode, sync.body).toBe(200);
    expect(sync.json()).toMatchObject({ ok: true, message: 'updated workload' });
    const started = await app.inject({ method: 'POST', url, headers, payload: { action: 'update', async: true } });
    expect(started.statusCode, started.body).toBe(202);
    let job: any = null;
    await vi.waitFor(async () => {
      job = (await app.inject({ url: `/api/jobs/${started.json().jobId}`, headers })).json();
      expect(job.status).toBe('done');
    });
    expect(job.status).toBe('done');
    expect(calls).toEqual(['update', 'update']);
  });
});

describe('terminal helpers', () => {
  const id = 'a'.repeat(64);
  it('builds a quoted exec command and rejects bad ids', () => {
    expect(terminalCommand(id, '/bin/sh')).toBe(`docker exec -it '${id}' /bin/sh`);
    expect(() => terminalCommand('x; rm -rf /', '/bin/sh')).toThrow();
    expect(() => terminalCommand('', '/bin/sh')).toThrow();
  });
  it('opens the SSH user\'s login shell on a host, with nothing interpolated', () => {
    const cmd = hostShellCommand();
    expect(cmd).toBe("sh -lc 'command -v bash >/dev/null 2>&1 && exec bash -l || exec sh -l'");
    // one outer quoting level: no stray quote that would end the string early on the remote side
    expect(cmd).toMatch(/^sh -lc '[^']*'$/);
    expect(cmd).not.toMatch(/[$`]/); // the remote shell expands nothing we did not write
  });
  it('writes one opened and one closed line per session, whichever path ends it first', () => {
    const lines: string[] = [];
    const a = sessionAudit(t => lines.push(t), { opened: 'terminal (/bin/sh) opened by admin (UI)', aborted: 'terminal not opened' });
    a.onOpen();
    a.onOpen(); // a second open must not duplicate the entry
    a.onClose('exit 0');
    a.onClose('window closed'); // the socket closing after the shell exited
    expect(lines).toEqual(['terminal (/bin/sh) opened by admin (UI)', 'closed (exit 0)']);
  });
  it('reports a session that was closed before the shell existed instead of a bare close', () => {
    const lines: string[] = [];
    const a = sessionAudit(t => lines.push(t), { opened: 'host shell opened by admin (UI)', aborted: 'host shell not opened' });
    a.onClose('window closed'); // the dialog went before the channel was up
    a.onClose('exit 0');
    expect(lines).toEqual(['host shell not opened (window closed)']);
  });
  it('carries how the shell ended', () => {
    const lines: string[] = [];
    const a = sessionAudit(t => lines.push(t), { opened: 'opened', aborted: 'not opened' });
    a.onOpen();
    a.onClose('exit 137');
    expect(lines[1]).toBe('closed (exit 137)');
  });
  it('only allows the two shells', () => {
    expect(pickShell('/bin/bash')).toBe('/bin/bash');
    expect(pickShell('/bin/zsh; id')).toBe('/bin/sh');
    expect(pickShell(undefined)).toBe('/bin/sh');
  });
  it('clamps sizes', () => {
    expect(clampSize('120', 80)).toBe(120);
    expect(clampSize('999999', 80)).toBe(500);
    expect(clampSize('0', 80)).toBe(80);
    expect(clampSize('abc', 24)).toBe(24);
  });
  it('treats only a resize message as control', () => {
    expect(parseResize('{"type":"resize","cols":100,"rows":30}')).toEqual({ cols: 100, rows: 30 });
    expect(parseResize('{"type":"resize","cols":"9999","rows":-1}')).toEqual({ cols: 500, rows: 24 });
    expect(parseResize('{"type":"other"}')).toBeNull();
    expect(parseResize('{not json}')).toBeNull();
    expect(parseResize('ls -la\r')).toBeNull();
  });
});

describe('volume backup', () => {
  const mounts = parseMounts(JSON.stringify([
    { Type: 'volume', Name: 'data', Source: '/var/lib/docker/volumes/data/_data', Destination: '/data', RW: true },
    { Type: 'bind', Source: '/srv/app', Destination: '/app', RW: false },
  ]));
  it('parses mounts and picks the right docker -v source', () => {
    expect(mounts.map(mountTarget)).toEqual(['data', '/srv/app']);
    expect(mounts[1]).toMatchObject({ type: 'bind', rw: false });
    expect(parseMounts('garbage')).toEqual([]);
  });
  it('accepts only the container\'s own mounts', () => {
    expect(resolveMount(mounts, 'data').destination).toBe('/data');
    expect(resolveMount(mounts, '/srv/app').type).toBe('bind');
    for (const t of ['/', '/etc', '/srv/app/../..', 'other', '/:/x:rw', 'data:/x'] ) expect(() => resolveMount(mounts, t)).toThrow(/not a volume/);
  });
  it('validates archive names', () => {
    expect(BACKUP_FILE_RE.test('web-vol-2026-11-04T12-00-00-000Z.tar.gz')).toBe(true);
    for (const n of ['../x.tar.gz', 'web.tar.gz', 'web-vol-x.tar.gz', 'a/b-vol-2026-11-04T12-00-00-000Z.tar.gz', 'web-vol-2026-11-04T12-00-00-000Z.tar.gz;id']) expect(BACKUP_FILE_RE.test(n)).toBe(false);
    expect(safeContainerName('my app/1')).toBe('my_app_1');
  });
  it('assertMount reads the container mounts from the host and refuses others', async () => {
    const pool = { get: () => ({ exec: async () => ({ code: 0, stdout: JSON.stringify([{ Type: 'volume', Name: 'data', Source: '/x', Destination: '/data' }]), stderr: '' }) }) };
    const vm = new VolumeManager(pool as never);
    await expect(vm.assertMount({} as never, 'c1', 'data')).resolves.toMatchObject({ name: 'data' });
    await expect(vm.assertMount({} as never, 'c1', '/')).rejects.toThrow(/not a volume/);
  });
  it('archives a single-file bind mount by name instead of as a directory', () => {
    expect(archiveSpec('data', false)).toEqual({ mount: 'data:/source:ro', tarPath: '.' });
    expect(archiveSpec('/srv/app', false)).toEqual({ mount: '/srv/app:/source:ro', tarPath: '.' });
    expect(archiveSpec('/etc/app/config.yml', true)).toEqual({ mount: '/etc/app/config.yml:/source/config.yml:ro', tarPath: 'config.yml' });
    expect(mountBasename('/etc/app/config.yml/')).toBe('config.yml');
    expect(mountBasename('/')).toBe('source');
  });
  it('checks the host before archiving a bind mount, and leaves named volumes alone', async () => {
    const cmds: string[] = [];
    const exec = (c: string) => { cmds.push(c); return { code: 0, stdout: c.includes('$HOME') ? '/home/ubuntu' : c.includes('test -f') ? 'file\n' : '2048\n', stderr: '' }; };
    const vm = new VolumeManager({ get: () => ({ exec }) } as never);
    await vm.backupVolume({} as never, 'caddy', '/etc/caddy/Caddyfile', false, { step: () => undefined, log: () => undefined });
    expect(cmds.some(c => c.includes('test -f') && c.includes("'/etc/caddy/Caddyfile'"))).toBe(true);
    expect(cmds.some(c => c.includes("-v '/etc/caddy/Caddyfile:/source/Caddyfile:ro'") && c.includes("-C /source 'Caddyfile'"))).toBe(true);

    cmds.length = 0;
    await vm.backupVolume({} as never, 'caddy', 'data', false, { step: () => undefined, log: () => undefined });
    expect(cmds.some(c => c.includes('test -f'))).toBe(false);
    expect(cmds.some(c => c.includes("-v 'data:/source:ro'") && c.includes("-C /source '.'"))).toBe(true);
  });
  it('backup keeps the newest archives and removes older ones, and deleting checks the name', async () => {
    const cmds: string[] = [];
    const pool = { get: () => ({ exec: async (c: string) => { cmds.push(c); return { code: 0, stdout: c.includes('$HOME') ? '/home/ubuntu' : '1048576\n', stderr: '' }; } }) };
    const vm = new VolumeManager(pool as never);
    const steps: string[] = [];
    await vm.backupVolume({} as never, 'web app', 'data', false, { step: s => steps.push(s), log: () => undefined });
    expect(steps).toContain('Removing older archives');
    expect(cmds.some(c => c.includes('tail -n +6') && c.includes('web_app-vol-'))).toBe(true);
    expect(cmds.some(c => c.includes("-v 'data:/source:ro'") && c.includes("-v '/home/ubuntu/container-manager-backups:/dest'"))).toBe(true);
    await expect(vm.removeBackup({} as never, '../../etc/passwd')).rejects.toThrow(/Not a backup/);
    expect(await vm.backupDir({} as never)).toBe('/home/ubuntu/container-manager-backups');
  });
});

describe('lineDiff', () => {
  const show = (a: string, b: string) => lineDiff(a, b).map(l => l.t + l.s).join('|');
  it('shows removed, added and unchanged lines', () => {
    expect(show('a\nb\nc', 'a\nc')).toBe(' a|-b| c');
    expect(show('a\nb', 'a\nb\nc')).toBe(' a| b|+c');
    expect(show('a\nb', 'a\nx\nb')).toBe(' a|+x| b');
    expect(show('a', 'a')).toBe(' a');
  });
  it('handles repeated and moved lines', () => {
    expect(show('x\nx\ny', 'x\ny')).toBe(' x|-x| y');
    const d = lineDiff('a\nb\nc', 'c\nb\na');
    expect(d.filter(l => l.t === '-').length).toBe(2);
    expect(d.filter(l => l.t === '+').length).toBe(2);
  });
  it('degrades gracefully on huge inputs', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n'), b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n');
    const d = lineDiff(a, b);
    expect(d.filter(l => l.t === '-')).toHaveLength(3000);
    expect(d.filter(l => l.t === '+')).toHaveLength(3000);
  });
});

describe('update links on the overview', () => {
  it('sends a stack member to the Stacks page focused on that stack and host', () => {
    expect(updatePath({ hostId: 'h1', stack: 'my-wiki-mkdocs' })).toBe('/stacks?host=h1&stack=my-wiki-mkdocs');
  });
  it('sends a standalone container to the Containers page filtered to its host', () => {
    expect(updatePath({ hostId: 'h1', stack: null })).toBe('/containers?state=updates&host=h1');
  });
  it('escapes names that are not safe in a query string', () => {
    expect(updatePath({ hostId: 'h 1', stack: 'a/b c' })).toBe('/stacks?host=h%201&stack=a%2Fb%20c');
  });
  it('points the footer at the page that holds the whole list', () => {
    expect(updatesFooter([{ hostId: 'h1', stack: null }]).to).toBe('/containers?state=updates');
    expect(updatesFooter([{ hostId: 'h1', stack: 'x' }]).label(3)).toBe('Open in Stacks');
    expect(updatesFooter([{ hostId: 'h1', stack: 'x' }, { hostId: 'h1', stack: null }]).label(3)).toBe('Open in Containers');
    expect(updatesFooter([{ hostId: 'h1', stack: 'x' }]).label(9)).toBe('All 9 updates');
  });
});

describe('incident links', () => {
  const incident = (over: Partial<Parameters<typeof incidentPath>[0]> = {}) => ({ type: 'Stack degraded', target: 'woo-com-1', hostId: 'h1', stack: 'woo-com-1', ...over });

  it('opens a degraded stack focused on its host and stack', () => {
    expect(incidentPath(incident())).toBe('/stacks?host=h1&stack=woo-com-1');
    expect(incidentPath(incident({ target: 'a/b c', stack: null }))).toBe(stackPath('h1', 'a/b c'));
    expect(incidentPath(incident({ stack: null, target: '' }))).toBe('/stacks?host=h1&status=attention');
  });

  it('sends host, container and Kubernetes incidents to the matching page', () => {
    expect(incidentPath(incident({ type: 'Host unreachable', target: 'h1', stack: null }))).toBe('/hosts/h1');
    expect(incidentPath(incident({ type: 'Disk almost full', target: 'h1', stack: null }))).toBe('/hosts/h1');
    expect(incidentPath(incident({ type: 'Node not ready', target: 'n1', stack: null }))).toBe('/clusters/h1');
    expect(incidentPath(incident({ type: 'Workload degraded', target: 'default/web', stack: 'default' }))).toBe('/workloads?host=h1&problems=1&ns=default&q=web');
    expect(incidentPath(incident({ type: 'Pod failing', target: 'apps/api-1', stack: 'apps' }))).toBe('/workloads?host=h1&ns=apps&q=api-1');
    expect(incidentPath(incident({ type: 'Container stopped', target: 'caddy' }))).toBe('/containers?host=h1&q=caddy');
    expect(incidentPath(incident({ type: 'Unhealthy', target: 'a b' }))).toBe('/containers?host=h1&q=a+b');
  });

  it('leaves rows without a known target unlinked', () => {
    expect(incidentPath(incident({ hostId: null }))).toBeNull();
    expect(incidentPath(incident({ type: 'Unknown rule' }))).toBeNull();
  });
});
