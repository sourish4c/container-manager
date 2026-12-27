import fastify from 'fastify';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import fstatic from '@fastify/static';
import websocket from '@fastify/websocket';
import fs from 'node:fs';
import path from 'node:path';
import { assertConfig, config, MAX_JSON_BODY_BYTES } from './config.js';
import { pruneLoginAttempts } from './auth.js';
import { applyPendingRestore, dailyBackup } from './backup.js';
import { openDb } from './db.js';
import { History } from './history.js';
import { Monitor } from './monitor.js';
import { Poller } from './poller.js';
import { Actions } from './actions.js';
import { Gc } from './gc.js';
import { KubeGc } from './kube-gc.js';
import { VolumeManager } from './volumes.js';
import { SshPool } from './ssh.js';
import { Updates } from './updates.js';
import { registerRoutes } from './routes.js';
import { SHUTDOWN_DRAIN_MS, drainWithin } from './shutdown.js';
import { pruneTempRoot } from './temp-dir.js';
import { bus } from './bus.js';
import { detectSelfGuard } from './self.js';

assertConfig();
if (applyPendingRestore(config.dataDir)) console.log('Restored database from the staged backup.');
const pruned = pruneTempRoot();
if (pruned) console.log(`Removed ${pruned} stale temporary staging folder${pruned === 1 ? '' : 's'}.`);
const db = openDb();
const pool = new SshPool(db);
const selfGuard = detectSelfGuard();
let actions: Actions;
const monitor = new Monitor(db, (h, n, k) => actions.fetchLogs(h, n, k));
const history = new History(db);
const poller = new Poller(db, pool, monitor, history);
actions = new Actions(db, pool, poller, monitor, selfGuard);
const gc = new Gc(db, pool, poller, monitor, selfGuard);
const kubeGc = new KubeGc(db, pool, poller, monitor);
const volumes = new VolumeManager(pool, selfGuard);

const app = fastify({
  logger: { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.cookie', 'req.headers.authorization'] },
  bodyLimit: MAX_JSON_BODY_BYTES, // a 256 KB compose plus 256 KB .env, worst-case JSON-escaped
  trustProxy: process.env.CM_TRUST_PROXY === 'true',
  forceCloseConnections: true, // SSE and terminal sockets must not hold up restore/restart
});
// Browsers send content-type: application/json even on bodyless POST/DELETE; accept an empty body instead of answering 400.
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  if (!body) return done(null, undefined);
  try { done(null, JSON.parse(body as string)); } catch (e) { (e as { statusCode?: number }).statusCode = 400; done(e as Error, undefined); }
});
// Database restore uploads arrive as raw bytes; the route sets its own size limit.
app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_JSON_BODY_BYTES }, (_req, body, done) => done(null, body));
if (selfGuard.warning) app.log.warn(selfGuard.warning);
app.log.info(selfGuard.active ? `Self-protection guard active (source: ${selfGuard.source})` : 'Self-protection guard inactive: own container not detected');
await app.register(compress, { threshold: 1024 }); // SSE routes hijack the raw response, so streams stay uncompressed
await app.register(cookie);
await app.register(websocket);
const updates = new Updates(db, pool);
registerRoutes(app, { db, pool, poller, monitor, actions, updates, history, gc, kubeGc, volumes, selfGuard });

const webRoot = path.resolve(config.webDir);
if (fs.existsSync(webRoot)) {
  await app.register(fstatic, {
    root: webRoot, wildcard: false, cacheControl: false,
    // Vite fingerprints everything under /assets, so it can be cached forever; index.html must always be revalidated.
    setHeaders: (res, filePath) => { res.header('cache-control', filePath.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'); },
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.header('cache-control', 'no-cache').sendFile('index.html');
    return reply.code(404).send({ error: 'not found' });
  });
} else {
  app.log.warn(`web build not found at ${webRoot}; serving API only`);
}

await app.listen({ port: config.port, host: config.host });
poller.start();
updates.start();
const monitorTick = setInterval(() => monitor.schedule(1000), 30000);
monitorTick.unref();
const loginPruneTick = setInterval(() => pruneLoginAttempts(), 10 * 60_000);
loginPruneTick.unref();
const backupTick = () => dailyBackup(db, config.dataDir).then(n => { if (n) app.log.info(`daily backup written: ${n}`); }).catch(e => app.log.warn(`daily backup failed: ${e.message}`));
const backupFirst = setTimeout(backupTick, 60_000);
backupFirst.unref();
const backupEvery = setInterval(backupTick, 3600_000);
backupEvery.unref();

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Stop scheduling new work first, then let in-flight requests/jobs/polls finish while SSH and the database are still open.
  poller.stop();
  updates.stop();
  monitor.stop();
  clearInterval(monitorTick);
  clearInterval(loginPruneTick);
  clearTimeout(backupFirst);
  clearInterval(backupEvery);
  // Restore waits for this exit; never let a stuck socket or job keep the old database alive.
  const hardExit = setTimeout(() => process.exit(0), SHUTDOWN_DRAIN_MS + 5000);
  hardExit.unref();
  await drainWithin(Promise.allSettled([
    app.close(),
    poller.drain(),
    updates.drain(),
    monitor.drain(),
  ]), SHUTDOWN_DRAIN_MS);
  bus.stop();
  pool.closeAll();
  try { db.close(); } catch { /* the process is exiting anyway */ }
  clearTimeout(hardExit);
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
