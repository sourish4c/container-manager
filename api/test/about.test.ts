import { describe, expect, it } from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { registerRoutes } from '../src/routes.js';
import { createSession } from '../src/auth.js';
import { projectLinks } from '../src/version.js';

const GH = 'https://api.github.com/repos/sourish4c/container-manager/releases/latest';
const GITEA = 'http://gitea.example/api/v1/repos/sourish/container-manager/tags';

describe('project links', () => {
  it('derives the GitHub set from the update feed, without configuration', () => {
    const l = projectLinks(GH)!;
    expect(l.repo).toBe('https://github.com/sourish4c/container-manager');
    expect(l.image).toBe('ghcr.io/sourish4c/container-manager');
    expect(l.releases).toBe('https://github.com/sourish4c/container-manager/releases');
    expect(l.discussions).toBe('https://github.com/sourish4c/container-manager/discussions');
    expect(l.docs.endsWith('/tree/main/docs')).toBe(true);
    expect(l.api).toBeNull();          // needs CM_PROJECT_URL: the feed does not know the site
    expect(l.site).toBeNull();
  });

  it('uses CM_PROJECT_URL for the site and the API page, and rejects a non-https value', () => {
    expect(projectLinks(GH, 'https://sourish4c.github.io/container-manager/')!.api)
      .toBe('https://sourish4c.github.io/container-manager/api.html');
    expect(projectLinks(GH, 'javascript:alert(1)')!.site).toBeNull();
    expect(projectLinks(GH, 'http://insecure.example')!.site).toBeNull();
  });

  it('gives the subset a Gitea feed can support', () => {
    const l = projectLinks(GITEA)!;
    expect(l.repo).toBe('http://gitea.example/sourish/container-manager');
    expect(l.image).toBeNull();
    expect(l.discussions).toBeNull();
    expect(l.changelog.endsWith('/src/branch/main/CHANGELOG.md')).toBe(true);
  });

  it('returns null for a feed it cannot read, rather than building half a link set', () => {
    expect(projectLinks('')).toBeNull();
    expect(projectLinks('https://example.com/something')).toBeNull();
    expect(projectLinks('not a url')).toBeNull();
  });
});

describe('GET /api/about', () => {
  const app = async () => {
    const db = openDb(':memory:');
    const server = fastify();
    await server.register(cookie);
    const dataDir = mkdtempSync(join(tmpdir(), 'cm-about-'));
    writeFileSync(join(dataDir, 'cm.sqlite'), 'x'.repeat(2048));
    await registerRoutes(server, { db, dataDir } as never);
    return { server, db, token: createSession(db).token };
  };

  it('reports the build, the links and a few facts about the instance', async () => {
    const { server, token } = await app();
    const res = await server.inject({ method: 'GET', url: '/api/about', cookies: { cm_session: token } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.build.version).toBe('string');
    expect(body.runtime).toMatchObject({ node: expect.stringMatching(/^v\d+\./), pollIntervalSec: expect.any(Number) });
    expect(typeof body.runtime.uptimeSec).toBe('number');
    expect(typeof body.runtime.dbBytes).toBe('number');
    expect(typeof body.runtime.backups).toBe('number');
    // the links depend on CM_UPDATE_URL in the environment; with none set there are none, and that is not an error
    expect(body.links === null || typeof body.links.repo === 'string').toBe(true);
    await server.close();
  });

  it('is closed without a session', async () => {
    const { server } = await app();
    expect((await server.inject({ method: 'GET', url: '/api/about' })).statusCode).toBe(401);
    await server.close();
  });
});
