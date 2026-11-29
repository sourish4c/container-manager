import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DB } from './db.js';
import { COOKIE, loginBlocked, loginFailed, RATE_LIMIT_MSG, readSession } from './auth.js';
import { findActiveByToken, parseBearer, tokenAllowed, touchLastUsed } from './tokens.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor: string;
  }
}

export function registerAuthGate(app: FastifyInstance, db: DB): void {
  app.decorateRequest('actor', 'admin');

  const open = new Set(['/api/health', '/api/login', '/api/session']);
  const ip = (req: FastifyRequest) => req.ip;

  app.addHook('onRequest', async (req, reply) => {
    // Fastify decodes percent-encoding when it matches a route ("/%61pi/state" is "/api/state"), so the decision must
    // never rest on the raw URL. Use the decoded path and the matched route pattern.
    let path: string;
    try { path = decodeURIComponent(req.url.split('?')[0]!); } catch { return reply.code(400).send({ error: 'bad request' }); }
    const route = req.routeOptions?.url ?? '';
    const isApi = path === '/api' || path.startsWith('/api/') || route.startsWith('/api/');
    if (!isApi) return;
    if (open.has(route) || route.startsWith('/api/onboard/')) return; // open routes, or the onboarding token callback

    const authHeader = req.headers.authorization;
    if (authHeader) {
      // Bearer token path
      const bearer = parseBearer(authHeader);
      if (!bearer) {
        if (loginBlocked(ip(req))) {
          return reply.code(429).send({ error: RATE_LIMIT_MSG });
        }
        loginFailed(ip(req));
        return reply.code(401).send({ error: 'invalid token' });
      }

      if (loginBlocked(ip(req))) {
        return reply.code(429).send({ error: RATE_LIMIT_MSG });
      }

      const tokenRow = findActiveByToken(db, bearer);
      if (!tokenRow) {
        loginFailed(ip(req));
        return reply.code(401).send({ error: 'invalid token' });
      }

      // Token is valid
      const checks = [tokenAllowed(req.method, path, tokenRow.scope), ...(route ? [tokenAllowed(req.method, route, tokenRow.scope)] : [])];
      const check = checks.find(c => !c.allowed && c.reason === 'session-only') ?? checks.find(c => !c.allowed) ?? { allowed: true };
      if (!check.allowed) {
        if (check.reason === 'session-only') {
          return reply.code(403).send({ error: 'this endpoint needs a login session' });
        }
        return reply.code(403).send({ error: 'this token is read-only' });
      }

      touchLastUsed(db, tokenRow.id);
      req.actor = `token:${tokenRow.name}`;
      return;
    }

    // Cookie session path
    const s = readSession(db, req.cookies[COOKIE]);
    if (!s) return reply.code(401).send({ error: 'unauthenticated' });
    if (req.method !== 'GET' && req.headers['x-cm-csrf'] !== '1') {
      return reply.code(403).send({ error: 'missing csrf header' });
    }
    req.actor = s.user ?? 'admin';
  });
}
