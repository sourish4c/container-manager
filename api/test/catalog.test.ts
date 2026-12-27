import { beforeAll, describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';
import { CURATED } from '../src/catalog-data.js';
import {
  buildSpecProblem, catalogView, composeFindings, extractVariables, mergeValues, renderInstall, slugify,
  templateFindings, templateFromInput, templateProblem, validateCatalog, valuesHash, type CatalogTemplate,
} from '../src/catalog.js';
import { createToken } from '../src/tokens.js';

beforeAll(() => { config.encryptionKey = 'test-key-catalog'; });

const t = (o: Partial<CatalogTemplate>): CatalogTemplate => ({
  id: 'demo', name: 'Demo', kind: 'stack', category: 'Tools', description: 'A demo', version: '1', ...o,
});

const generated = (template: CatalogTemplate): Record<string, string> =>
  Object.fromEntries((template.variables ?? []).map(v => [v.key, v.generate ? 'generated-secret-value' : String(v.default ?? '')]));

describe('the curated catalog', () => {
  it('is valid, has unique ids and renders every template', () => {
    expect(validateCatalog(CURATED)).toBeNull();
    for (const template of CURATED) {
      expect(templateProblem(template)).toBeNull();
      const r = renderInstall(template, template.id, generated(template));
      expect(r.compose.trim()).not.toBe('');
      expect(r.name).toBe(template.id);
    }
  });

  it('ships WordPress with MariaDB and generated database passwords', () => {
    const w = CURATED.find(t => t.id === 'wordpress');
    expect(w).toBeTruthy();
    expect(w).toMatchObject({ name: 'WordPress', kind: 'stack', category: 'Web' });
    expect(w!.variables?.find(v => v.key === 'DB_PASSWORD')?.generate).toBe(true);
    expect(w!.variables?.find(v => v.key === 'DB_ROOT_PASSWORD')?.generate).toBe(true);
    const rendered = renderInstall(w!, 'wordpress', generated(w!));
    expect(rendered.compose).toContain('image: wordpress:6');
    expect(rendered.compose).toContain('image: mariadb:11');
    expect(rendered.compose).toContain('WORDPRESS_DB_PASSWORD');
    expect(rendered.compose).toContain('MARIADB_ROOT_PASSWORD');
    expect(rendered.findings).toEqual([]);
  });

  it('ships Homepage, MySQL, Home Assistant and Memos and no longer ships Welcome to Docker', () => {
    const ids = CURATED.map(t => t.id);
    expect(ids).not.toContain('welcome-to-docker');
    for (const id of ['homepage', 'mysql', 'home-assistant', 'memos']) expect(ids).toContain(id);
    for (const id of ['homepage', 'mysql', 'home-assistant', 'memos']) {
      const t = CURATED.find(x => x.id === id)!;
      expect(t.kind).toBe('stack');
      expect(templateProblem(t)).toBeNull();
      expect(renderInstall(t, id, generated(t)).findings).toEqual([]);
    }
    const mysql = CURATED.find(t => t.id === 'mysql')!;
    expect(mysql.variables?.filter(v => v.generate).map(v => v.key)).toEqual(['DB_PASSWORD', 'DB_ROOT_PASSWORD']);
  });

  it('has no template that needs no values but shows a finding it cannot confirm', () => {
    for (const template of CURATED) {
      const r = renderInstall(template, template.id, generated(template));
      for (const f of r.findings) expect(f.label.length).toBeGreaterThan(0);
    }
  });
});

describe('template validation', () => {
  it('refuses the shapes that cannot be installed', () => {
    expect(templateProblem(t({ id: 'Bad Id' }))).toMatch(/id/);
    expect(templateProblem(t({ kind: 'stack', compose: '' }))).toMatch(/compose/);
    expect(templateProblem(t({ kind: 'stack', compose: 'not: [valid' }))).toMatch(/not valid YAML/);
    expect(templateProblem(t({ kind: 'stack', compose: 'version: "3"' }))).toMatch(/no services/);
    expect(templateProblem(t({ kind: 'container', image: '', compose: undefined }))).toMatch(/image/);
    expect(templateProblem(t({ kind: 'build', repo: 'https://user:pass@example.com/repo', compose: undefined }))).toMatch(/credentials/);
    expect(templateProblem(t({ kind: 'build', repo: 'example.com/repo', compose: undefined }))).toMatch(/repository URL/);
    expect(templateProblem(t({ variables: [{ key: 'A', label: 'A', type: 'text' }, { key: 'A', label: 'B', type: 'text' }] }))).toMatch(/twice/);
    expect(templateProblem(t({ variables: [{ key: 'A', label: 'A', type: 'text', generate: true }] }))).toMatch(/generated/);
  });

  it('accepts the three kinds', () => {
    expect(templateProblem(t({ kind: 'stack', compose: 'services:\n  a:\n    image: nginx\n' }))).toBeNull();
    expect(templateProblem(t({ kind: 'container', image: 'nginx:alpine', compose: undefined }))).toBeNull();
    expect(templateProblem(t({ kind: 'build', repo: 'https://github.com/docker/welcome-to-docker', ref: 'main', compose: undefined }))).toBeNull();
  });
});

describe('values', () => {
  const vars = [
    { key: 'PORT', label: 'Port', type: 'port' as const, default: '8080' },
    { key: 'PATH', label: 'Path', type: 'path' as const, required: true },
    { key: 'PASS', label: 'Password', type: 'password' as const, generate: true, required: true },
  ];
  const template = t({ variables: vars });

  it('merges defaults and generated values', () => {
    expect(mergeValues(template, { PATH: '/srv/data', PASS: 'x' })).toEqual({ PORT: '8080', PATH: '/srv/data', PASS: 'x' });
  });

  it('refuses missing, malformed and unknown values', () => {
    expect(() => mergeValues(template, { PASS: 'x' })).toThrow(/Path is required/);
    expect(() => mergeValues(template, { PATH: '/srv', PASS: '' })).toThrow(/must be generated or typed in/);
    expect(() => mergeValues(template, { PATH: 'srv', PASS: 'x' })).toThrow(/absolute path/);
    expect(() => mergeValues(template, { PATH: '/srv', PASS: 'x', PORT: '70000' })).toThrow(/port/);
    expect(() => mergeValues(template, { PATH: '/srv', PASS: 'x', PORT: '80\n81' })).toThrow(/single line/);
    expect(() => mergeValues(template, { PATH: '/srv', PASS: 'x', EXTRA: '1' })).toThrow(/Unknown variable/);
  });
});

describe('rendering', () => {
  it('writes the values into the .env file of a stack', () => {
    const stack = t({ compose: 'services:\n  app:\n    image: nginx\n    ports:\n      - "${PORT}:80"\n', variables: [{ key: 'PORT', label: 'Port', type: 'port', default: '8080' }] });
    const r = renderInstall(stack, 'demo', { PORT: '9090' });
    expect(r.kind).toBe('stack');
    expect(r.compose).toContain('${PORT}:80');
    expect(r.env).toBe('PORT=9090');
  });

  it('renders a container form that the normal deploy path accepts', () => {
    const c = t({ kind: 'container', compose: undefined, image: 'nginx:${TAG}', ports: '${PORT}:80', env: 'TZ=UTC', variables: [
      { key: 'TAG', label: 'Tag', type: 'text', default: 'alpine' },
      { key: 'PORT', label: 'Port', type: 'port', default: '8080' },
    ] });
    const r = renderInstall(c, 'web', {});
    expect(r.form?.image).toBe('nginx:alpine');
    expect(r.form?.ports).toBe('8080:80');
    expect(r.form?.env).toContain('TZ=UTC');
    expect(r.compose).toContain('nginx:alpine');
  });

  it('renders a build with a run form and a readable recipe', () => {
    const b = t({ kind: 'build', compose: undefined, repo: 'https://github.com/docker/welcome-to-docker', ref: 'main', ports: '${PORT}:3000', buildArgs: { NODE_ENV: 'production' }, variables: [{ key: 'PORT', label: 'Port', type: 'port', default: '8080' }] });
    const r = renderInstall(b, 'hello', {});
    expect(r.build?.url).toBe('https://github.com/docker/welcome-to-docker');
    expect(r.build?.tag).toBe('hello:local');
    expect(r.run?.ports).toBe('8080:3000');
    expect(r.recipe).toContain('docker build');
    expect(r.recipe).toContain('NODE_ENV=***');
    expect(r.recipe).not.toContain('production');
  });

  it('refuses a build template with a bad repository before touching a host', () => {
    expect(buildSpecProblem({ repo: 'file:///etc/passwd' })).toMatch(/repository URL/);
    expect(buildSpecProblem({ repo: 'ssh://user:pass@example.com/repo.git' })).toMatch(/credentials/);
    expect(buildSpecProblem({ repo: 'ssh://git@example.com/repo.git' })).toBeNull();
    expect(buildSpecProblem({ repo: 'https://github.com/a/b', dockerfile: '../Dockerfile' })).toMatch(/Dockerfile path/);
    expect(buildSpecProblem({ repo: 'https://github.com/a/b', ref: 'main;rm -rf /' })).toMatch(/branch or tag/);
    expect(buildSpecProblem({ repo: 'https://github.com/a/b', subdir: '../etc' })).toMatch(/subfolder/);
  });
});

describe('compose safety', () => {
  it('flags the constructs that give a container more power', () => {
    const findings = composeFindings(`services:
  app:
    image: nginx
    privileged: true
    network_mode: host
    cap_add: [SYS_ADMIN]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /etc:/host-etc:ro
      - ./data:/data
`);
    const kinds = findings.map(f => f.kind);
    expect(kinds).toContain('privileged');
    expect(kinds).toContain('host-network');
    expect(kinds).toContain('capabilities');
    expect(kinds).toContain('docker-socket');
    expect(kinds).toContain('host-path');
    expect(findings.every(f => f.severe)).toBe(true);
    expect(composeFindings('services:\n  app:\n    image: nginx\n    volumes:\n      - /./etc:/host-etc:ro\n').map(f => f.kind)).toContain('host-path');
    expect(composeFindings('services:\n  app:\n    image: nginx\n    volumes:\n      - //var/run/docker.sock:/s\n').map(f => f.kind)).toContain('docker-socket');
  });

  it('leaves an ordinary stack alone and reports a build only as information', () => {
    expect(composeFindings('services:\n  app:\n    image: nginx\n    volumes:\n      - ./data:/data\n')).toEqual([]);
    const build = composeFindings('services:\n  app:\n    build: .\n');
    expect(build).toHaveLength(1);
    expect(build[0]!.severe).toBe(false);
  });

  it('refuses a container template that mounts the Docker socket, before any host is touched', () => {
    const c = t({ kind: 'container', compose: undefined, image: 'amir20/dozzle', mounts: [{ host: '/var/run/docker.sock', container: '/var/run/docker.sock', ro: true }], createDirs: false });
    // The single-container deploy path refuses the socket outright (DENY in container-deploy.ts): a template that
    // needs it has to be a compose stack, where the safety scan asks for confirmation instead.
    expect(() => renderInstall(c, 'dozzle', {})).toThrow(/refused/);
  });

  it('reports a sensitive host path of a container template in the list', () => {
    const c = t({ kind: 'container', compose: undefined, image: 'nginx', mounts: [{ host: '/etc/nginx', container: '/etc/nginx', ro: true }], createDirs: false });
    expect(templateFindings(c).map(f => f.kind)).toContain('host-path');
    expect(catalogView(c).risky).toBe(true);
  });

  it('shows nothing for a plain template in the catalog view', () => {
    const v = catalogView(t({ kind: 'container', compose: undefined, image: 'nginx:alpine', ports: '8080:80' }));
    expect(v.findings).toEqual([]);
    expect(v.risky).toBe(false);
    expect(v.icon).toBe('gear');
  });
});

describe('valuesHash', () => {
  it('is stable across key order and differs when a value changes', () => {
    expect(valuesHash({ A: '1', B: '2' })).toBe(valuesHash({ B: '2', A: '1' }));
    expect(valuesHash({ A: '1' })).not.toBe(valuesHash({ A: '2' }));
  });
});

/* ---- routes ---- */

const app = async () => {
  const db = openDb(':memory:');
  const calls: { action: string; args: unknown[] }[] = [];
  const server = fastify();
  await server.register(cookie);
  await registerRoutes(server, {
    db, dataDir: '/tmp', monitor: { logEvent: () => undefined },
    actions: {
      stackCreate: async (...args: unknown[]) => { calls.push({ action: 'stackCreate', args }); return 'ok'; },
      containerCreate: async (...args: unknown[]) => { calls.push({ action: 'containerCreate', args }); return 'ok'; },
      buildImage: async (...args: unknown[]) => { calls.push({ action: 'buildImage', args }); return 'ok'; },
    },
    pool: { get: () => ({ exec: async () => ({ code: 0, stdout: '/home/tester\n', stderr: '' }) }) },
  } as never);
  db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, conn_type, created_at) VALUES('h1','nas-01','10.0.0.5','ubuntu','docker','ssh',1)").run();
  return { server, db, cookies: { cm_session: createSession(db).token }, calls };
};

describe('catalog routes', () => {
  it('lists the templates without the compose text', async () => {
    const { server, cookies } = await app();
    const res = await server.inject({ method: 'GET', url: '/api/catalog', cookies });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.schema).toBe(1);
    expect(body.templates.length).toBe(CURATED.length);
    expect(body.templates[0].compose).toBeUndefined();
    expect(body.templates[0].variables).toBeDefined();
    await server.close();
  });

  it('renders a preview and masks passwords, without a host', async () => {
    const { server, cookies } = await app();
    const res = await server.inject({ method: 'POST', url: '/api/catalog/preview', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: 'grafana', name: 'grafana', values: { PORT: '3002', ADMIN_PASSWORD: 'sup3r-secret', TZ: 'UTC' } } });
    expect(res.statusCode).toBe(200);
    expect(res.json().compose).toContain('GF_SECURITY_ADMIN_PASSWORD: ${ADMIN_PASSWORD}');
    expect(res.json().env).toContain('ADMIN_PASSWORD=********');
    expect(res.body).not.toContain('sup3r-secret');
    await server.close();
  });

  it('answers 404 for an unknown template and 400 for bad values', async () => {
    const { server, cookies } = await app();
    expect((await server.inject({ method: 'POST', url: '/api/catalog/preview', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: 'nope' } })).statusCode).toBe(404);
    const bad = await server.inject({ method: 'POST', url: '/api/catalog/preview', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: 'grafana', values: { PORT: 'x', ADMIN_PASSWORD: 'p' } } });
    expect(bad.statusCode).toBe(400);
    await server.close();
  });

  it('requires a session for the preview', async () => {
    const { server } = await app();
    expect((await server.inject({ method: 'POST', url: '/api/catalog/preview', payload: { templateId: 'uptime-kuma' } })).statusCode).toBe(401);
    await server.close();
  });

  it('refuses a risky template until it is confirmed, then deploys it', async () => {
    const { server, cookies, calls, db } = await app();
    const payload = { templateId: 'dozzle', name: 'dozzle', values: { PORT: '8888', TZ: 'UTC' } };
    const refused = await server.inject({ method: 'POST', url: '/api/hosts/h1/catalog/install', cookies, headers: { 'x-cm-csrf': '1' }, payload });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(/Docker socket/);
    expect(calls).toHaveLength(0);

    const ok = await server.inject({ method: 'POST', url: '/api/hosts/h1/catalog/install', cookies, headers: { 'x-cm-csrf': '1' }, payload: { ...payload, acceptRisky: true } });
    expect(ok.statusCode).toBe(202);
    expect(ok.json().jobId).toBeTruthy();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.action).toBe('stackCreate');
    const [, name, compose, env] = calls[0]!.args as [string, string, string, string];
    expect(name).toBe('dozzle');
    expect(compose).toContain('amir20/dozzle');
    expect(env).toBe('PORT=8888\nTZ=UTC');
    await vi.waitFor(() => expect(db.prepare('SELECT template_id FROM catalog_installs WHERE stack = ?').get('dozzle')).toBeTruthy());
    expect((db.prepare('SELECT template_id, template_version FROM catalog_installs').get() as { template_id: string; template_version: string })).toMatchObject({ template_id: 'dozzle', template_version: '1' });
    await server.close();
  });

  it('installs a container template through containerCreate', async () => {
    const { server, cookies, calls } = await app();
    const res = await server.inject({ method: 'POST', url: '/api/hosts/h1/catalog/install', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: 'nginx', name: 'web', values: { PORT: '8080' } } });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.action).toBe('containerCreate');
    const [, form] = calls[0]!.args as [string, { name: string; image: string; ports: string }];
    expect(form).toMatchObject({ name: 'web', image: 'nginx:alpine', ports: '8080:80' });
    await server.close();
  });

  it('resolves the home directory before building a custom Dockerfile template', async () => {
    const { server, cookies, calls } = await app();
    const created = await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: {
      name: 'My Build', kind: 'build', category: 'Development', description: 'A build I made',
      repo: 'https://github.com/docker/welcome-to-docker', ref: 'main', dockerfile: 'Dockerfile', ports: '${PORT}:3000', env: 'TZ=UTC',
    } });
    expect(created.statusCode).toBe(201);
    const id = created.json().template.id;
    const res = await server.inject({ method: 'POST', url: '/api/hosts/h1/catalog/install', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: id, name: 'hello', values: { PORT: '8080' } } });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.action).toBe('buildImage');
    const [, build] = calls[0]!.args as [string, { dir: string; tag: string; url: string }];
    expect(build.dir).toBe('/home/tester/container-manager-builds/hello');
    expect(build.tag).toBe('hello:local');
    await server.close();
  });

  it('refuses a Kubernetes cluster and an unknown host', async () => {
    const { server, cookies, db } = await app();
    db.prepare("INSERT INTO hosts(id, name, address, ssh_user, orchestrator, created_at) VALUES('k1','k3s','10.0.0.9','ubuntu','kubernetes',1)").run();
    const payload = { templateId: 'nginx', name: 'web', values: { PORT: '8080' } };
    expect((await server.inject({ method: 'POST', url: '/api/hosts/k1/catalog/install', cookies, headers: { 'x-cm-csrf': '1' }, payload })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/api/hosts/nope/catalog/install', cookies, headers: { 'x-cm-csrf': '1' }, payload })).statusCode).toBe(404);
    await server.close();
  });
});


/* ---- user-added templates ---- */

describe('variable extraction for Add app', () => {
  it('reads ${VAR}, ${VAR:-default} and $VAR from compose, with defaults from .env', () => {
    const vars = extractVariables({
      kind: 'stack',
      compose: 'services:\n  app:\n    image: app\n    ports:\n      - "${PORT}:80"\n    environment:\n      TZ: ${TZ:-UTC}\n      ADMIN_PASSWORD: ${ADMIN_PASSWORD}\n      STAMP: $$NOT_A_VAR\n      PLAIN: $PLAIN\n',
      env: 'PORT=8088\nTZ=Europe/Berlin\nADMIN_PASSWORD=real-secret\nUNUSED=1\n',
    });
    expect(vars.map(v => v.key)).toEqual(['PORT', 'TZ', 'ADMIN_PASSWORD', 'PLAIN']);
    expect(vars[0]).toMatchObject({ key: 'PORT', type: 'port', default: '8088', label: 'Port' });
    expect(vars[1]).toMatchObject({ key: 'TZ', type: 'text', default: 'Europe/Berlin' });
    // a password that had a value keeps no default; the dialog is told to generate one instead
    expect(vars[2]).toMatchObject({ key: 'ADMIN_PASSWORD', type: 'password', default: '', required: true, generate: true });
    expect(vars[3]).toMatchObject({ key: 'PLAIN', default: '' });
  });

  it('reads the env keys of a container recipe and ${VAR} in its ports and mounts', () => {
    const vars = extractVariables({ kind: 'container', image: 'nginx', ports: '${PORT}:80', env: 'TZ=UTC\nMEDIA=/srv/media\n', mounts: [{ host: '${DATA}', container: '/data' }] });
    expect(vars.map(v => v.key)).toEqual(['PORT', 'DATA', 'TZ', 'MEDIA']);
    expect(vars[0]).toMatchObject({ type: 'port', default: '' });
    expect(vars[3]).toMatchObject({ type: 'path', default: '/srv/media' });
  });

  it('ignores commented and malformed env lines', () => {
    const vars = extractVariables({ kind: 'container', image: 'x', ports: '${PORT}:1', env: '# PORT=9999\nbroken\n=1\nOK="quoted"\n' });
    expect(vars.map(v => v.key)).toEqual(['PORT', 'OK']);
    expect(vars[1]!.default).toBe('quoted');
  });
});

describe('building a template from Add app input', () => {
  const base = {
    name: 'My App', kind: 'stack', category: 'Tools', description: 'Does a thing',
    compose: 'services:\n  app:\n    image: nginx\n    ports:\n      - "${PORT}:80"\n', env: 'PORT=8088\n',
  };

  it('extracts variables when the request does not send any', () => {
    const t = templateFromInput(base, 'my-app');
    expect(t.id).toBe('my-app');
    expect(t.variables).toEqual([{ key: 'PORT', label: 'Port', type: 'port', default: '8088', required: false, generate: false, help: '' }]);
  });

  it('never stores a password default, and refuses a password that is neither generated nor required', () => {
    const withDefault = { ...base, variables: [{ key: 'DB_PASSWORD', label: 'DB password', type: 'password', default: 'hunter2' }] };
    expect(() => templateFromInput(withDefault, 'x')).toThrow(/default value cannot be stored/);
    const optional = { ...base, variables: [{ key: 'DB_PASSWORD', label: 'DB password', type: 'password' }] };
    expect(() => templateFromInput(optional, 'x')).toThrow(/tick Generate or mark it required/);
    const ok = templateFromInput({ ...base, variables: [{ key: 'DB_PASSWORD', label: 'DB password', type: 'password', generate: true, required: true }] }, 'x');
    expect(ok.variables?.[0]?.default).toBe('');
  });

  it('drops unknown fields and validates id, icon and recipe', () => {
    expect(() => templateFromInput({ ...base, name: '' }, 'x')).toThrow(/name is required/);
    expect(() => templateFromInput({ ...base, icon: '<svg>' }, 'x')).toThrow(/unknown icon/);
    expect(() => templateFromInput({ ...base, compose: 'services: {}' }, 'x')).toThrow(/no services/);
    const t = templateFromInput({ ...base, icon: 'database', evil: 'dropped' }, 'x');
    expect(t.icon).toBe('database');
    expect((t as Record<string, unknown>).evil).toBeUndefined();
    expect(() => templateFromInput({ ...base, variables: [{ key: '__proto__', label: 'x', type: 'text' }] }, 'x')).toThrow(/not a variable name/);
    const protoArgs = JSON.parse('{"__proto__":"x"}');
    expect(() => templateFromInput({ kind: 'build', name: 'b', category: 'Tools', description: 'd', repo: 'https://github.com/a/b', buildArgs: protoArgs }, 'x')).toThrow(/not usable/);
  });

  it('makes slugs from display names', () => {
    expect(slugify('Uptime Kuma (Copy)')).toBe('uptime-kuma-copy');
    expect(slugify('  -- ')).toBe('app');
    expect(slugify('ümlaut app')).toBe('umlaut-app');
  });
});

describe('user template routes', () => {
  const newTemplate = {
    name: 'My Stack', kind: 'stack', category: 'Tools', description: 'A stack I made',
    compose: 'services:\n  web:\n    image: nginx:alpine\n    ports:\n      - "${PORT}:80"\n', env: 'PORT=8099\n',
  };

  it('creates a custom template, lists it with the built-ins and serves its full recipe', async () => {
    const { server, cookies } = await app();
    const res = await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: newTemplate });
    expect(res.statusCode).toBe(201);
    const view = res.json().template;
    expect(view).toMatchObject({ id: 'my-stack', name: 'My Stack', builtin: false, risky: false });
    expect(view.variables).toHaveLength(1);

    const list = (await server.inject({ method: 'GET', url: '/api/catalog', cookies })).json();
    expect(list.templates).toHaveLength(CURATED.length + 1);
    expect(list.templates.find((x: any) => x.id === 'my-stack')).toMatchObject({ builtin: false });
    expect(list.templates.find((x: any) => x.id === 'uptime-kuma')).toMatchObject({ builtin: true });

    const detail = await server.inject({ method: 'GET', url: '/api/catalog/my-stack', cookies });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().compose).toContain('nginx:alpine');
    expect(detail.json().builtin).toBe(false);
    await server.close();
  });

  it('suffixes the id when the name is taken, and refuses a built-in id', async () => {
    const { server, cookies } = await app();
    const first = await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: newTemplate });
    expect(first.json().template.id).toBe('my-stack');
    const second = await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: { ...newTemplate, id: undefined } });
    expect(second.json().template.id).toBe('my-stack-2');
    const clash = await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: { ...newTemplate, id: 'uptime-kuma' } });
    expect(clash.statusCode).toBe(409);
    await server.close();
  });

  it('refuses a password default at the route as well', async () => {
    const { server, cookies } = await app();
    const res = await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: { ...newTemplate, variables: [{ key: 'A_PASS', label: 'Password', type: 'password', default: 'secret' }] } });
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatch(/default value cannot be stored/);
    await server.close();
  });

  it('edits and deletes custom templates, and leaves built-ins alone on edit', async () => {
    const { server, cookies } = await app();
    await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: newTemplate });
    const put = await server.inject({ method: 'PUT', url: '/api/catalog/templates/my-stack', cookies, headers: { 'x-cm-csrf': '1' }, payload: { ...newTemplate, name: 'Renamed', description: 'Edited' } });
    expect(put.statusCode).toBe(200);
    expect(put.json().template).toMatchObject({ id: 'my-stack', name: 'Renamed', description: 'Edited' });
    expect((await server.inject({ method: 'PUT', url: '/api/catalog/templates/uptime-kuma', cookies, headers: { 'x-cm-csrf': '1' }, payload: newTemplate })).statusCode).toBe(400);
    expect((await server.inject({ method: 'PUT', url: '/api/catalog/templates/nope', cookies, headers: { 'x-cm-csrf': '1' }, payload: newTemplate })).statusCode).toBe(404);
    expect((await server.inject({ method: 'DELETE', url: '/api/catalog/templates/my-stack', cookies, headers: { 'x-cm-csrf': '1' } })).statusCode).toBe(200);
    expect((await server.inject({ method: 'DELETE', url: '/api/catalog/templates/my-stack', cookies, headers: { 'x-cm-csrf': '1' } })).statusCode).toBe(404);
    expect((await server.inject({ method: 'POST', url: '/api/catalog/preview', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: 'my-stack' } })).statusCode).toBe(404);
    await server.close();
  });

  it('removes a built-in template, keeps it out of the list and preview, and restores it', async () => {
    const { server, cookies } = await app();
    const del = await server.inject({ method: 'DELETE', url: '/api/catalog/templates/dozzle', cookies, headers: { 'x-cm-csrf': '1' } });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ ok: true, hidden: true });

    const list = (await server.inject({ method: 'GET', url: '/api/catalog', cookies })).json();
    expect(list.templates.find((x: any) => x.id === 'dozzle')).toBeUndefined();
    expect(list.hidden.map((x: any) => x.id)).toEqual(['dozzle']);

    // A removed template cannot be installed or previewed by id until it comes back.
    expect((await server.inject({ method: 'POST', url: '/api/catalog/preview', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: 'dozzle', values: { PORT: '8888', TZ: 'UTC' } } })).statusCode).toBe(404);
    expect((await server.inject({ method: 'POST', url: '/api/hosts/h1/catalog/install', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: 'dozzle', name: 'dozzle', values: { PORT: '8888', TZ: 'UTC' }, acceptRisky: true } })).statusCode).toBe(404);
    // Removing it twice is a 404; it is not in the list to remove again.
    expect((await server.inject({ method: 'DELETE', url: '/api/catalog/templates/dozzle', cookies, headers: { 'x-cm-csrf': '1' } })).statusCode).toBe(404);

    const back = await server.inject({ method: 'POST', url: '/api/catalog/templates/dozzle/restore', cookies, headers: { 'x-cm-csrf': '1' } });
    expect(back.statusCode).toBe(200);
    const after = (await server.inject({ method: 'GET', url: '/api/catalog', cookies })).json();
    expect(after.templates.find((x: any) => x.id === 'dozzle')).toMatchObject({ builtin: true });
    expect(after.hidden).toHaveLength(0);
    expect((await server.inject({ method: 'POST', url: '/api/catalog/templates/dozzle/restore', cookies, headers: { 'x-cm-csrf': '1' } })).statusCode).toBe(404);
    expect((await server.inject({ method: 'POST', url: '/api/catalog/templates/uptime-kuma/restore', cookies, headers: { 'x-cm-csrf': '1' } })).statusCode).toBe(404);
    await server.close();
  });

  it('refuses to restore a custom template and to change or restore templates without a session', async () => {
    const { server, cookies } = await app();
    await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: newTemplate });
    expect((await server.inject({ method: 'POST', url: '/api/catalog/templates/my-stack/restore', cookies, headers: { 'x-cm-csrf': '1' } })).statusCode).toBe(400);
    // Removing a built-in and restoring it are session-only, like the rest of the template writes.
    expect((await server.inject({ method: 'POST', url: '/api/catalog/templates/dozzle/restore', payload: {} })).statusCode).toBe(401);
    expect((await server.inject({ method: 'DELETE', url: '/api/catalog/templates/dozzle', payload: {} })).statusCode).toBe(401);
    await server.close();
  });

  it('installs a custom template through the same path as a built-in one', async () => {
    const { server, cookies, calls } = await app();
    await server.inject({ method: 'POST', url: '/api/catalog/templates', cookies, headers: { 'x-cm-csrf': '1' }, payload: newTemplate });
    const res = await server.inject({ method: 'POST', url: '/api/hosts/h1/catalog/install', cookies, headers: { 'x-cm-csrf': '1' }, payload: { templateId: 'my-stack', name: 'mine', values: { PORT: '8099' } } });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const [, name, , env] = calls[0]!.args as [string, string, string, string];
    expect(name).toBe('mine');
    expect(env).toBe('PORT=8099');
    await server.close();
  });

  it('refuses API tokens for template changes while a read token can still list the catalog', async () => {
    const { server, db } = await app();
    const writer = createToken(db, { name: 'ci', scope: 'write' }).token;
    const reader = createToken(db, { name: 'dash', scope: 'read' }).token;
    const denied = await server.inject({ method: 'POST', url: '/api/catalog/templates', headers: { authorization: `Bearer ${writer}` }, payload: newTemplate });
    expect(denied.statusCode).toBe(403);
    expect((await server.inject({ method: 'DELETE', url: '/api/catalog/templates/x', headers: { authorization: `Bearer ${writer}` } })).statusCode).toBe(403);
    expect((await server.inject({ method: 'GET', url: '/api/catalog', headers: { authorization: `Bearer ${reader}` } })).statusCode).toBe(200);
    await server.close();
  });
});
