import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { changePassword, COOKIE, createSession, deleteOtherSessions, deleteSession, loginBlocked, loginFailed, loginOk, passwordInfo, RATE_LIMIT_MSG, readSession, SESSION_TTL_MS, verifyPassword } from './auth.js';
import { passwordProblems } from './password.js';
import {
  createWebhook, DEFAULT_TEMPLATE, deleteWebhook, FORMATS, MAX_WEBHOOKS, sampleEvent, sendWebhook, serializeWebhook, updateWebhook,
  WebhookError, getWebhookRow, loadWebhooks, type WebhookInput,
} from './webhooks.js';
import { config } from './config.js';
import { decrypt, encrypt } from './crypto.js';
import { makePlan, newToken, OnboardJobs, onboardAttempt, onboardBlocked, parseProbe, PROBE_SCRIPT, buildScript, tokenMatches } from './onboard.js';
import { loadDigest, saveDigest, sendDigest } from './digest.js';
import { RANGES, STEPS, type History } from './history.js';
import { addMute, isMuted, listMutes, removeMute, type MuteScope } from './mutes.js';
import { checkNote, createNote, deleteNote, deleteNotesForHost, getNote, listNotes, markOrphans, updateNote } from './notes.js';
import { deleteEntityTag, deleteEntityTagsForHost, ENTITY_TAG_KINDS, entityTagTarget, setEntityTags, tagsByKind, validEntityTagId, type EntityTagKind } from './entity-tags.js';
import { normalizeRegistry, normalizeScope, RegistryError, testCreds } from './registry.js';
import type { DB } from './db.js';
import { bus } from './bus.js';
import * as dk from './docker.js';
import { loadAlerts, saveAlerts, type Monitor } from './monitor.js';
import { getHost, type Poller } from './poller.js';
import { ActionError, type Actions } from './actions.js';
import { getWebhook, sendSlack, setWebhook, validWebhook } from './slack.js';
import { publicKey, SshSession, type HostRow, type SshPool, type Target } from './ssh.js';
import { ApiKube, detectKubeCmd, MAX_KUBECONFIG_BYTES, parseKubeconfig, type KubeConn } from './kube.js';
import { availability, crashes } from './overview.js';
import { normalizeTags, parseTags } from './tags.js';
import { redactEnv, SAFE_NAME_RE, sq, viaOf } from './util.js';
import { type RefState, type UpdateState, type Updates, workloadUpdateState } from './updates.js';
import { buildInfo, projectLinks, UpdateCheck } from './version.js';
import { registerAuthGate } from './auth-gate.js';
import { createToken, listTokens, revokeToken } from './tokens.js';
import { toCsv, type Category } from './audit.js';
import { buildPortMap, findConflicts, suggestFreePorts, type ContainerDbRow } from './ports.js';
import { gatewayLabel, isDefaultNetwork, subnetLabel } from './networks.js';
import { stackUpdateSteps } from './stackargs.js';
import { KEEP_VERSIONS } from './compose-history.js';
import type { Gc } from './gc.js';
import type { KubeGc } from './kube-gc.js';
import { BACKUP_FILE_RE, type VolumeManager } from './volumes.js';
import { clampSize, hostShellCommand, parseResize, pickShell, sessionAudit, terminalCommand } from './terminal.js';
import { checkComposeText, checkStackName, DeployError, fetchCompose, MAX_COMPOSE_BYTES } from './stack-deploy.js';
import {
  CATALOG_SCHEMA, catalogView, CatalogError, extractVariables, mergeValues, renderInstall, slugify, templateFromInput,
  validateCatalog, valuesHash, type CatalogKind, type Finding, type Rendered,
} from './catalog.js';
import { CURATED } from './catalog-data.js';
import { deleteUserTemplate, getUserTemplate, hideTemplate, listHiddenTemplates, listUserTemplates, restoreTemplate, saveUserTemplate, userTemplateExists } from './catalog-store.js';
import { checkForm, FormError, runForBuild, validateBuild, type BuildForm, type ContainerForm } from './container-deploy.js';
import { JobStore, NO_PROGRESS, type Progress } from './jobs.js';
import { BackupError, backupDir, KEEP_DAILY, listBackups, MAX_RESTORE_BYTES, stageRestore, writeBackup } from './backup.js';
import { inspectSource } from './backup-engine.js';
import {
  backupSchedulerTick, backupOverview, annotateSnapshotRetention, createPlanRow, getPlanRow, listPlanRows, listRuns, listSnapshotRows, parsePlanInput, recoverInterruptedRuns,
  serializePlan, serializeRun, serializeSnapshot, startManualBackup, startPlanRun, updatePlanRow,
} from './backup-runs.js';
import {
  createTarget, deleteTargetRow, getDefaultTarget, getTargetRow, listTargetRows, parseTargetInput, serializeTarget, targetCompatibleWithHost, testTarget, updateTarget, downloadObjectToFile, removeObject,
} from './backup-targets.js';
import { OBJECT_KEY_RE, validateOptions, validateSource } from './backup-plan.js';
import { createKey, deleteKey, getKeyRow, keyInUse, keyMaterialById, listKeyRows, serializeKey } from './backup-keys.js';
import { decryptFile, sha256File } from './backup-crypto.js';
import { importArchive, ImportSessions, IMPORT_CHUNK_BYTES } from './backup-import.js';
import { executeRestore } from './backup-restore.js';
import { makeTempDir } from './temp-dir.js';
import { SECURITY_HEADERS, applySecurityHeaders } from './http-security.js';
import { drainWithin } from './shutdown.js';
import { AutomationEngine } from './automation-engine.js';
import { NOOP_SELF_GUARD, SELF_ACTION_MESSAGE, SELF_CREATE_MESSAGE, SELF_GUARD_CODE, SELF_PAUSE_MESSAGE, isSelfContainerRow, nameCollisionProblem, restoreSelfProblem, selfMetadata, type SelfGuard } from './self.js';
import {
  createAutomationRow, deleteAutomationRow, deleteAutomationsForHost, getAutomationRow, listAutomationRows, listAutomationRuns, parseAutomationInput,
  parseRunQuery, previewAutomationSchedule, pruneAutomationRuns, recoverInterruptedAutomationRuns, serializeAutomation,
  updateAutomationRow,
} from './automations.js';

interface Deps { db: DB; pool: SshPool; poller: Poller; monitor: Monitor; actions: Actions; updates: Updates; history: History; gc: Gc; kubeGc: KubeGc; volumes: VolumeManager; selfGuard?: SelfGuard }

const HOST_RE = /^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$|^[0-9a-fA-F:]+$/;
const USER_RE = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$/;

function bad(msg: string, code = 400): never { throw new ActionError(msg, code); }

function serializeHost(db: DB, h: HostRow) {
  const c = (h.orchestrator === 'kubernetes'
    ? db.prepare("SELECT COUNT(*) total, SUM(ready_n = total_n AND total_n > 0 AND phase = 'Running') running FROM kube_pods WHERE host_id = ?").get(h.id)
    : db.prepare("SELECT COUNT(*) total, SUM(state = 'running') running FROM containers WHERE host_id = ?").get(h.id)) as { total: number; running: number | null };
  return {
    id: h.id, name: h.name, address: h.address, sshPort: h.ssh_port, sshUser: h.ssh_user, authMethod: h.auth_method, status: h.status,
    orchestrator: h.orchestrator, dockerVersion: h.docker_version, compose: h.compose_binary, lastPolledAt: h.last_polled_at, lastError: h.last_error,
    hostKey: h.host_key ? `SHA256:${h.host_key}` : null, onboarding: h.onboard_cmd ? { command: h.onboard_cmd } : null, tags: parseTags(h.tags), connType: h.conn_type, createdAt: h.created_at,
    disk: h.disk_pct == null ? null : { pct: h.disk_pct, used: h.disk_used, total: h.disk_total, mount: h.disk_mount },
    dockerDf: (() => { try { return h.docker_df ? JSON.parse(h.docker_df) : null; } catch { return null; } })(),
    cpu: h.host_cpu, mem: h.host_mem, containerCount: c.total, runningCount: c.running ?? 0,
  };
}

function serializeContainer(r: any, hostName: string, tags: string[] = [], self = false) {
  return {
    id: r.id, hostId: r.host_id, hostName, name: r.name, image: r.image, state: r.state, statusText: r.status_text, health: r.health, exitCode: r.exit_code, tags,
    oomKilled: !!r.oom_killed, restartCount: r.restart_count, restartPolicy: r.restart_policy, ports: JSON.parse(r.ports), volumes: JSON.parse(r.volumes),
    networks: JSON.parse(r.networks), stack: r.stack, service: r.service, cpu: r.cpu, memBytes: r.mem_bytes, memLimit: r.mem_limit, startedAt: r.started_at,
    manualStop: !!r.manual_stop, trackedRunning: r.last_running_at != null, self,
    updateState: r.u_state ?? null, updateCheckedAt: r.u_checked ?? null, updateError: r.u_error ?? null,
    localDigest: r.u_local ? String(r.u_local).slice(7, 19) : null, remoteDigest: r.u_remote ? String(r.u_remote).slice(7, 19) : null,
  };
}

function serializeIncident(r: any, muted = false) {
  return { muted, id: r.id, severity: r.severity, type: r.type, target: r.target, hostId: r.host_id, hostName: r.host_name, stack: r.stack, summary: r.summary,
    state: r.state, openedAt: r.opened_at, resolvedAt: r.resolved_at, resolvedBy: r.resolved_by, notified: !!r.notified };
}

export function registerRoutes(app: FastifyInstance, d: Deps): void {
  const { db, pool, poller, monitor, actions, updates, history, gc, kubeGc, volumes } = d;
  const selfGuard = d.selfGuard ?? NOOP_SELF_GUARD;
  const build = buildInfo();
  const updateCheck = new UpdateCheck(config.updateUrl, build.version);
  let updateCheckTimer: NodeJS.Timeout | null = null;
  if (updateCheck.enabled) {
    void updateCheck.refresh();
    updateCheckTimer = setInterval(() => void updateCheck.refresh(), 6 * 3600_000);
    updateCheckTimer.unref();
  }
  const jobs = new JobStore();
  const automationEngine = new AutomationEngine({ db, actions, jobs, monitor, updates, selfGuard });
  const routeSelfBlock = (hostId: string, target: string, actor: string, action: string, category: 'power' | 'update' | 'edit' | 'backup' | 'cleanup', message = SELF_ACTION_MESSAGE): never => {
    monitor.logEvent(hostId, 'action-failed', target, `${action} by ${actor} (${viaOf(actor)}) blocked: ${message}`.slice(0, 300), { actor, category });
    throw new ActionError(message, 409, SELF_GUARD_CODE);
  };
  const routeAssertContainerMutable = (id: string, action: string, actor: string): any => {
    const r = db.prepare('SELECT * FROM containers WHERE id = ?').get(id) as any;
    if (!r) throw new ActionError('Container not found (it may have been recreated; refresh).', 404);
    if (isSelfContainerRow(selfGuard, r)) routeSelfBlock(r.host_id, r.name, actor, action, action === 'update' ? 'update' : 'power');
    return r;
  };
  const routeAssertStackMutable = (hostId: string, stack: string, action: string, actor: string, message = SELF_ACTION_MESSAGE): any[] => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(stack)) throw new ActionError('Invalid stack name');
    const rows = db.prepare('SELECT * FROM containers WHERE host_id = ? AND stack = ?').all(hostId, stack) as any[];
    if (rows.length && rows.some(r => isSelfContainerRow(selfGuard, r))) routeSelfBlock(hostId, stack, actor, action, action === 'redeploy' ? 'edit' : action === 'update' ? 'update' : 'power', message);
    return rows;
  };
  const routeAssertComposeRedeployable = (hostId: string, stack: string, actor: string): void => { routeAssertStackMutable(hostId, stack, 'compose redeploy', actor); };
  const routeAssertCreateName = (hostId: string, name: string, actor: string): void => {
    const problem = nameCollisionProblem(db, selfGuard, hostId, name);
    if (problem) routeSelfBlock(hostId, name, actor, 'create', 'edit', problem);
  };
  const backupImports = new ImportSessions();
  backupImports.sweep();
  const importSweepTimer = setInterval(() => backupImports.sweep(), 5 * 60_000);
  importSweepTimer.unref();
  let closing = false;
  const ip = (req: FastifyRequest) => req.ip;
  // Hijacked SSE/WebSocket responses are invisible to Fastify's normal close tracking. Close them before close().
  const liveClosers = new Set<() => void>();
  const trackLive = (close: () => void) => { liveClosers.add(close); return () => liveClosers.delete(close); };
  app.addHook('preClose', async () => {
    closing = true;
    automationEngine.stop();
    for (const close of [...liveClosers]) { try { close(); } catch { /* ignore */ } }
    liveClosers.clear();
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    applySecurityHeaders(reply);
    return payload;
  });

  /* ---- auth gate ---- */
  registerAuthGate(app, db);

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ActionError) return reply.code(err.status).send({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    if (err.statusCode === 413) return reply.code(413).send({ error: 'Request body is too large.' });
    if (err.statusCode === 415) return reply.code(415).send({ error: 'Unsupported media type.' });
    if (err.validation || err.statusCode === 400) return reply.code(400).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: 'internal error' });
  });

  app.get('/api/health', { logLevel: 'warn' }, async () => ({ ok: true }));

  /* ---- session ---- */
  app.get('/api/session', async req => {
    const authenticated = !!readSession(db, req.cookies[COOKIE]);
    return { authenticated };
  });
  app.get('/api/version', async () => ({ build, ...updateCheck.status() }));
  app.post('/api/version/check', async () => { await updateCheck.refresh(true); return { build, ...updateCheck.status() }; });

  // Everything the About card shows: the same build facts as /api/version, the project links derived from the
  // update feed, and a few facts about this instance that make a bug report useful. Read-only and authenticated
  // like the rest of the API.
  app.get('/api/about', async () => {
    const dbFile = path.join(config.dataDir, 'cm.sqlite');
    let dbBytes = 0;
    try { dbBytes = fs.statSync(dbFile).size; } catch { /* first start: the file does not exist yet */ }
    return {
      build,
      links: projectLinks(config.updateUrl ?? '', config.projectUrl),
      runtime: {
        node: process.version,
        uptimeSec: Math.round(process.uptime()),
        dataDir: config.dataDir,
        dbBytes,
        backups: listBackups(config.dataDir).length,
        publicUrl: config.publicUrl || null,
        pollIntervalSec: config.pollIntervalSec,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    };
  });
  app.post('/api/login', async (req, reply) => {
    if (loginBlocked(ip(req))) {
      // not logged: a blocked client could otherwise fill the event log
      return bad(RATE_LIMIT_MSG, 429);
    }
    const pw = (req.body as any)?.password;
    if (typeof pw !== 'string' || !pw || !(await verifyPassword(db, pw))) {
      loginFailed(ip(req));
      monitor.logEvent(null, 'action-failed', 'login', `login by ${ip(req)} failed: wrong password`, {
        actor: 'anonymous',
        category: 'auth',
      });
      return bad('Wrong password', 401);
    }
    loginOk(ip(req));
    monitor.logEvent(null, 'action', 'login', `login by ${ip(req)} succeeded`, {
      actor: 'admin',
      category: 'auth',
    });
    const session = createSession(db);
    reply.setCookie(COOKIE, session.token, { httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, path: '/', maxAge: SESSION_TTL_MS / 1000 });
    return { ok: true };
  });
  app.post('/api/logout', async (req, reply) => {
    deleteSession(db, req.cookies[COOKIE]); // the row goes, so the cookie cannot be replayed
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  /* ---- password ---- */
  // Session-only (see tokens.ts) and CSRF-guarded by the auth gate: an API token can never change the password.
  const sessionId = (req: FastifyRequest) => readSession(db, req.cookies[COOKIE])?.id ?? '';
  app.post('/api/auth/password', async (req, reply) => {
    const ipAddr = ip(req);
    if (loginBlocked(ipAddr)) return bad(RATE_LIMIT_MSG, 429);
    const b = (req.body ?? {}) as { current?: unknown; next?: unknown };
    const current = typeof b.current === 'string' ? b.current : '';
    const next = typeof b.next === 'string' ? b.next : '';
    if (!current) bad('Enter the current password.');
    if (!(await verifyPassword(db, current))) {
      loginFailed(ipAddr);
      monitor.logEvent(null, 'action-failed', 'password', `password change by ${req.actor} (${viaOf(req.actor)}) rejected: wrong current password`, {
        actor: req.actor,
        category: 'auth',
      });
      return bad('The current password is wrong.', 403);
    }
    const problems = passwordProblems(next, current);
    if (problems.length) return bad(problems[0]!);
    const changedAt = await changePassword(db, next);
    const revoked = deleteOtherSessions(db, sessionId(req));
    loginOk(ipAddr);
    monitor.logEvent(null, 'action', 'password', `admin password changed by ${req.actor} (${viaOf(req.actor)}), ${revoked} other session(s) signed out`, {
      actor: req.actor,
      category: 'auth',
    });
    return { ok: true, changedAt, revoked };
  });
  app.delete('/api/auth/sessions', async req => {
    const revoked = deleteOtherSessions(db, sessionId(req));
    monitor.logEvent(null, 'action', 'sessions', `${revoked} other session(s) signed out by ${req.actor} (${viaOf(req.actor)})`, {
      actor: req.actor,
      category: 'auth',
    });
    return { ok: true, revoked };
  });

  /* ---- api tokens ---- */
  app.get('/api/tokens', async () => listTokens(db));
  app.post('/api/tokens', async (req, reply) => {
    try {
      const res = createToken(db, req.body as any);
      monitor.logEvent(null, 'action', res.name, `token created: ${res.name} by ${req.actor} (${viaOf(req.actor)})`, {
        actor: req.actor,
        category: 'token',
      });
      return reply.code(201).send(res);
    } catch (e) {
      return bad((e as Error).message);
    }
  });
  app.delete('/api/tokens/:id', async (req, reply) => {
    const id = (req.params as any).id as string;
    const row = db.prepare('SELECT name FROM api_tokens WHERE id = ?').get(id) as { name: string } | undefined;
    if (!row) return bad('Token not found', 404);
    revokeToken(db, id);
    monitor.logEvent(null, 'action', row.name, `token revoked: ${row.name} by ${req.actor} (${viaOf(req.actor)})`, {
      actor: req.actor,
      category: 'token',
    });
    return { ok: true };
  });

  /* ---- state ---- */
  app.get('/api/state', async () => {
    const hosts = (db.prepare('SELECT * FROM hosts ORDER BY name').all() as HostRow[]);
    const names = new Map(hosts.map(h => [h.id, h.name]));
    const rows = db.prepare('SELECT c.*, s.state u_state, s.checked_at u_checked, s.error u_error, s.local_digest u_local, s.remote_digest u_remote FROM containers c LEFT JOIN image_status s ON s.host_id = c.host_id AND s.ref = c.image ORDER BY c.name').all() as any[];
    const containerTags = tagsByKind(db, 'container');
    const stackTags = tagsByKind(db, 'stack');
    const containers = rows.map(r => serializeContainer(r, names.get(r.host_id) ?? r.host_id, containerTags.get(`${r.host_id}/${r.name}`) ?? [], selfGuard.isSelf(r.container_id)));
    const stacks = new Map<string, any>();
    for (const c of containers) {
      if (!c.stack) continue;
      const k = `${c.hostId}/${c.stack}`;
      const s = stacks.get(k) ?? { key: k, hostId: c.hostId, hostName: c.hostName, name: c.stack, containerIds: [] as string[], running: 0, total: 0, tags: stackTags.get(k) ?? [], self: false };
      s.containerIds.push(c.id); s.total++; if (c.state === 'running') s.running++; if (c.self) s.self = true;
      stacks.set(k, s);
    }
    const stackList = [...stacks.values()].map(s => ({ ...s, status: s.running === s.total ? 'healthy' : s.running === 0 ? 'down' : 'degraded' }));
    const openIncidents = (db.prepare("SELECT COUNT(*) n FROM incidents WHERE state = 'open'").get() as { n: number }).n;
    const lastCheck = (db.prepare('SELECT MAX(checked_at) t FROM image_status').get() as { t: number | null }).t;
    return { hosts: hosts.map(h => serializeHost(db, h)), containers, stacks: stackList, openIncidents, intervalSec: config.pollIntervalSec, updatesCheckedAt: lastCheck, updatesChecking: updates.isRunning() };
  });

  /* ---- hosts ---- */
  const parseHostBody = (b: any): { target: Target; name: string; tags: string[] } => {
    const name = String(b?.name ?? '').trim();
    const address = String(b?.address ?? '').trim();
    const port = Number(b?.sshPort ?? 22);
    const user = String(b?.sshUser ?? '').trim();
    const method = b?.authMethod === 'password' ? 'password' : 'sharedKey';
    if (!SAFE_NAME_RE.test(name) || name.length > 40) bad('Name: letters, digits, dot, dash, underscore (max 40).');
    if (!HOST_RE.test(address)) bad('Invalid address.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) bad('Invalid SSH port.');
    if (!USER_RE.test(user)) bad('Invalid SSH user.');
    if (method === 'password' && !(typeof b?.password === 'string' && b.password)) bad('Password is required for password auth.');
    let tags: string[];
    try { tags = normalizeTags(b?.tags); } catch (e) { return bad((e as Error).message); }
    return { name, tags, target: { address, port, username: user, authMethod: method, password: method === 'password' ? b.password : undefined } };
  };

  const insertHost = (name: string, target: Target, extra: { hostKey?: string | null; tokenHash?: string; cmd?: string; tags?: string[] } = {}): string => {
    const id = crypto.randomUUID();
    db.prepare(`INSERT INTO hosts(id, name, address, ssh_port, ssh_user, auth_method, secret_enc, host_key, onboard_token_hash, onboard_cmd, tags, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, name, target.address, target.port, target.username, target.authMethod, target.password ? encrypt(target.password) : null, extra.hostKey ?? null, extra.tokenHash ?? null, extra.cmd ?? null, JSON.stringify(extra.tags ?? []), Date.now());
    bus.changed();
    return id;
  };

  const parseKubeBody = (b: any, needConfig = true): { name: string; tags: string[]; text: string | null; conn: KubeConn | null } => {
    const name = String(b?.name ?? '').trim();
    if (!SAFE_NAME_RE.test(name) || name.length > 40) bad('Name: letters, digits, dot, dash, underscore (max 40).');
    let tags: string[];
    try { tags = normalizeTags(b?.tags); } catch (e) { return bad((e as Error).message); }
    const text = typeof b?.kubeconfig === 'string' && b.kubeconfig.trim() ? b.kubeconfig : null;
    if (!text && needConfig) bad('Paste or upload a kubeconfig.');
    if (text && Buffer.byteLength(text) > MAX_KUBECONFIG_BYTES) bad('Kubeconfig is too large.');
    try { return { name, tags, text, conn: text ? parseKubeconfig(text) : null }; } catch (e) { return bad((e as Error).message); }
  };
  const insertKubeHost = (name: string, text: string, conn: KubeConn, tags: string[]): string => {
    const id = crypto.randomUUID();
    db.prepare(`INSERT INTO hosts(id, name, address, ssh_port, ssh_user, auth_method, secret_enc, orchestrator, conn_type, tags, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, name, conn.server.hostname, Number(conn.server.port) || (conn.server.protocol === 'https:' ? 443 : 80), 'kubeconfig', 'kubeconfig', encrypt(text), 'kubernetes', 'kubeconfig', JSON.stringify(tags), Date.now());
    bus.changed();
    return id;
  };

  app.post('/api/hosts/test', async req => {
    if ((req.body as any)?.type === 'kubeconfig') {
      const { conn } = parseKubeBody({ ...(req.body as any), name: (req.body as any)?.name || 'test' });
      const steps: { name: string; ok: boolean; detail?: string }[] = [{ name: 'Kubeconfig understood', ok: true, detail: `API server ${conn!.server.origin}` }];
      const api = new ApiKube(conn!, 15000);
      try {
        const v = await api.getJson('/version');
        steps.push({ name: 'Kubernetes API reachable', ok: true, detail: String(v.gitVersion ?? '') });
        for (const [label, path] of [['nodes', '/api/v1/nodes?limit=1'], ['pods', '/api/v1/pods?limit=1'], ['deployments', '/apis/apps/v1/deployments?limit=1']] as const) {
          try { await api.getJson(path); steps.push({ name: `Can list ${label}`, ok: true }); }
          catch (e) { steps.push({ name: `Can list ${label}`, ok: false, detail: (e as Error).message }); }
        }
      } catch (e) { steps.push({ name: 'Kubernetes API reachable', ok: false, detail: (e as Error).message }); }
      return { ok: steps.every(x => x.ok), steps, onboarding: null };
    }

    const { target } = parseHostBody({ ...(req.body as any), name: (req.body as any)?.name || 'test' });
    const steps: { name: string; ok: boolean; detail?: string }[] = [];
    let onboarding: ReturnType<typeof makePlan> | null = null;
    const s = new SshSession({ ...target });
    try {
      const r = await s.exec('echo ok', 15000);
      steps.push({ name: 'SSH reachable and authenticated', ok: r.stdout.trim() === 'ok' });
      const det = await dk.detect(s);
      if (det.orchestrator === 'kubernetes') {
        try { const k = await detectKubeCmd(s); steps.push({ name: 'Kubernetes via kubectl', ok: true, detail: `using "${k.cmd}", cluster ${k.version}` }); }
        catch (e) { steps.push({ name: 'Kubernetes via kubectl', ok: false, detail: (e as Error).message }); }
        return { ok: steps.every(x => x.ok), steps, onboarding: null };
      }
      steps.push({ name: 'Docker accessible (user can run docker)', ok: det.orchestrator === 'docker' && !!det.version, detail: det.error });
      steps.push({ name: 'Compose', ok: !!det.compose, detail: det.compose ? (det.compose === 'v2-plugin' ? 'docker compose (v2)' : 'docker-compose (v1)') : 'not found, stack updates unavailable' });
      steps.push({ name: 'Orchestrator', ok: det.orchestrator === 'docker', detail: det.orchestrator === 'docker' ? 'plain Docker' : `${det.orchestrator} (skipped in v1)` });
      if (det.orchestrator === 'docker' && (!det.ok || !det.compose)) {
        const plan = makePlan(parseProbe((await s.exec('bash -s', 30000, PROBE_SCRIPT)).stdout));
        if (plan.action !== 'none') onboarding = plan;
      }
    } catch (e) {
      steps.push({ name: 'SSH reachable and authenticated', ok: false, detail: (e as Error).message });
    } finally { s.close(); }
    return { ok: steps.slice(0, 2).every(x => x.ok), steps, onboarding };
  });

  app.post('/api/hosts', async (req, reply) => {
    const b = req.body as any;
    if (b?.type === 'kubeconfig') {
      const k = parseKubeBody(b);
      if (db.prepare('SELECT 1 FROM hosts WHERE name = ?').get(k.name)) bad('A host with this name already exists.', 409);
      const kid = insertKubeHost(k.name, k.text!, k.conn!, k.tags);
      monitor.logEvent(kid, 'action', k.name, `cluster added by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
      return reply.code(201).send({ id: kid });
    }
    const { name, target, tags } = parseHostBody(b);
    if (db.prepare('SELECT 1 FROM hosts WHERE name = ?').get(name)) bad('A host with this name already exists.', 409);
    const id = insertHost(name, target, { tags });
    monitor.logEvent(id, 'action', name, `host added by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    return reply.code(201).send({ id });
  });

  /* ---- onboarding: install Docker (in-app) or prepare ~/add-host.sh ---- */
  const onboardJobs = new OnboardJobs();
  const appUrl = (req: FastifyRequest) => config.publicUrl || `http://${req.headers.host ?? 'localhost'}`;

  app.post('/api/hosts/onboard', async (req, reply) => {
    const b = req.body as any;
    const { name, target, tags } = parseHostBody(b);
    if (!['install', 'script'].includes(b?.mode)) bad('mode must be install or script');
    if (db.prepare('SELECT 1 FROM hosts WHERE name = ?').get(name)) bad('A host with this name already exists.', 409);
    if (b.mode === 'install') {
      if (onboardJobs.running(`${target.address}:${target.port}`)) bad('An install is already running for this host.', 409);
      const actor = req.actor;
      const job = onboardJobs.start(target, hostKey => {
        const id = insertHost(name, target, { hostKey, tags });
        monitor.logEvent(id, 'action', name, `host added by ${actor} (${viaOf(actor)}) after Docker install`, { actor, category: 'edit' });
        return id;
      });
      return reply.code(202).send({ jobId: job.id });
    }
    let fp: string | null = null;
    const s2 = new SshSession({ ...target, onKeySeen: f => { fp = f; } });
    try {
      const probe = parseProbe((await s2.exec('bash -s', 30000, PROBE_SCRIPT)).stdout);
      const plan = makePlan(probe);
      if (plan.action === 'none') bad('Docker and Compose already work on this host, add it normally.');
      if (!plan.canPrepareScript) bad(plan.blocker ?? 'Cannot prepare a setup script for this host.');
      if (!probe.home || /[\n\0]/.test(probe.home)) bad('Could not determine the home folder of the SSH user.');
      const { token, hash } = newToken();
      const path = `${probe.home.replace(/\/$/, '')}/add-host.sh`;
      const command = `sudo ${path}`;
      const id = insertHost(name, target, { hostKey: fp, tokenHash: hash, cmd: command, tags });
      const script = buildScript({ distro: plan.distro!, codename: probe.codename, user: probe.user, file: { appUrl: appUrl(req), hostId: id, token } });
      const w = await s2.exec('cat > "$HOME/add-host.sh" && chmod 700 "$HOME/add-host.sh"', 20000, script);
      if (w.code !== 0) { db.prepare('DELETE FROM hosts WHERE id = ?').run(id); bad('Could not write add-host.sh into the home folder of the SSH user.', 500); }
      monitor.logEvent(id, 'action', name, `onboarding script written to ${path}; waiting for it to be run with sudo`, {
        actor: req.actor,
        category: 'edit',
      });
      return reply.code(201).send({ hostId: id, path, command });
    } finally { s2.close(); }
  });

  app.get('/api/hosts/onboard/:jobId', async req => {
    const j = onboardJobs.get((req.params as any).jobId);
    if (!j) bad('Job not found', 404);
    const since = Math.max(0, Number((req.query as any).since ?? 0) || 0);
    return { status: j!.status, lines: j!.lines.slice(since), next: j!.lines.length, error: j!.error ?? null, hostId: j!.hostId ?? null };
  });

  app.post('/api/onboard/:hostId', async (req, reply) => {
    const ipAddr = ip(req);
    if (onboardBlocked(ipAddr)) return reply.code(429).send({ error: 'Too many onboarding attempts. Try again later.' });
    onboardAttempt(ipAddr);
    const id = (req.params as any).hostId as string;
    const h = getHost(db, id);
    if (!h || !tokenMatches(String(req.headers['x-onboard-token'] ?? ''), h.onboard_token_hash)) return { ok: false }; // same answer for unknown host and bad token
    db.prepare('UPDATE hosts SET consecutive_failures = 0, next_poll_at = NULL WHERE id = ?').run(id);
    pool.drop(id); // reconnect so the new docker group membership applies
    void poller.pollHost(id);
    return { ok: true };
  });

  app.delete('/api/hosts/:id', async req => {
    const id = (req.params as any).id as string;
    const h = getHost(db, id);
    if (!h) bad('Host not found', 404);
    poller.forget(id);
    db.prepare("UPDATE incidents SET state = 'resolved', resolved_at = ?, resolved_by = 'host removed' WHERE host_id = ? AND state = 'open'").run(Date.now(), id);
    db.prepare('DELETE FROM hosts WHERE id = ?').run(id);
    // Docker events and alerts for a removed host are noise, but audit rows answer "who did what" and
    // are kept for 180 days, so they survive (their host_id no longer joins; the target carries the name).
    db.prepare('DELETE FROM events WHERE host_id = ? AND actor IS NULL').run(id);
    db.prepare('DELETE FROM image_status WHERE host_id = ?').run(id);
    // Notes and entity tags belong to the host they describe, so they go with it. Global notes are kept.
    deleteNotesForHost(db, id);
    deleteEntityTagsForHost(db, id);
    const removedAutomations = deleteAutomationsForHost(db, id);
    history.forgetHost(id);
    monitor.logEvent(id, 'action', h!.name, `host removed by ${req.actor} (${viaOf(req.actor)})${removedAutomations ? `; ${removedAutomations} automation rule${removedAutomations === 1 ? '' : 's'} removed` : ''}`, { actor: req.actor, category: 'edit' });
    bus.changed();
    return { ok: true };
  });

  app.put('/api/hosts/:id', async req => {
    const id = (req.params as any).id as string;
    const cur = getHost(db, id);
    if (!cur) bad('Host not found', 404);
    if (cur!.conn_type === 'kubeconfig') {
      const k = parseKubeBody(req.body, false);
      if (db.prepare('SELECT 1 FROM hosts WHERE name = ? AND id != ?').get(k.name, id)) bad('A host with this name already exists.', 409);
      const tags = (req.body as any)?.tags === undefined ? cur!.tags : JSON.stringify(k.tags);
      if (k.text && k.conn) {
        db.prepare('UPDATE hosts SET name = ?, address = ?, ssh_port = ?, secret_enc = ?, tags = ?, consecutive_failures = 0, next_poll_at = NULL, last_error = NULL WHERE id = ?')
          .run(k.name, k.conn.server.hostname, Number(k.conn.server.port) || 443, encrypt(k.text), tags, id);
      } else db.prepare('UPDATE hosts SET name = ?, tags = ? WHERE id = ?').run(k.name, tags, id);
      monitor.logEvent(id, 'action', k.name, `cluster settings changed${k.text ? ' (kubeconfig replaced)' : ''}`, {
        actor: req.actor,
        category: 'edit',
      });
      bus.changed(); void poller.pollHost(id);
      return serializeHost(db, getHost(db, id)!);
    }
    const b = { ...(req.body as any) };
    const keepPw = b.authMethod === 'password' && !b.password && cur!.auth_method === 'password' && !!cur!.secret_enc;
    if (keepPw) b.password = '__keep__';
    const { name, target, tags } = parseHostBody(b);
    if (db.prepare('SELECT 1 FROM hosts WHERE name = ? AND id != ?').get(name, id)) bad('A host with this name already exists.', 409);
    const secret = target.authMethod !== 'password' ? null : keepPw ? cur!.secret_enc : encrypt(target.password!);
    const moved = target.address !== cur!.address || target.port !== cur!.ssh_port;
    poller.forget(id);
    db.prepare('UPDATE hosts SET name = ?, address = ?, ssh_port = ?, ssh_user = ?, auth_method = ?, secret_enc = ?, host_key = ?, tags = ?, kube_cmd = NULL, consecutive_failures = 0, next_poll_at = NULL, last_error = NULL WHERE id = ?')
      .run(name, target.address, target.port, target.username, target.authMethod, secret, moved ? null : cur!.host_key, b?.tags === undefined ? cur!.tags : JSON.stringify(tags), id);
    monitor.logEvent(id, 'action', name, `host settings changed${moved ? ' (address or port changed, SSH host key will be pinned again)' : ''}`, {
      actor: req.actor,
      category: 'edit',
    });
    bus.changed();
    void poller.pollHost(id);
    return serializeHost(db, getHost(db, id)!);
  });

  app.post('/api/hosts/:id/reset-key', async req => {
    const id = (req.params as any).id as string;
    const h = getHost(db, id);
    if (!h) bad('Host not found', 404);
    poller.forget(id);
    db.prepare('UPDATE hosts SET host_key = NULL, consecutive_failures = 0, next_poll_at = NULL WHERE id = ?').run(id);
    monitor.logEvent(id, 'action', h!.name, 'pinned SSH host key reset; the next connection pins the key it presents', {
      actor: req.actor,
      category: 'edit',
    });
    bus.changed();
    void poller.pollHost(id);
    return { ok: true };
  });

  const stepOf = (req: FastifyRequest): number | undefined => {
    const v = (req.query as any).step;
    if (v === undefined || v === 'auto') return undefined;
    const n = Number(v);
    return STEPS.includes(n) ? n : bad('Step must be 1, 5, 15 or 60 minutes');
  };

  /* ---- overview extras ---- */
  app.get('/api/overview', async () => ({ crashes: crashes(db), availability: availability(db) }));
  app.get('/api/history/fleet', async req => {
    const range = String((req.query as any).range ?? '24h');
    if (!RANGES[range]) bad('Unknown range');
    return history.fleet(range);
  });

  app.get('/api/hosts/:id/history', async req => {
    const id = (req.params as any).id as string;
    if (!getHost(db, id)) bad('Host not found', 404);
    const range = String((req.query as any).range ?? '24h');
    if (!RANGES[range]) bad('Unknown range');
    return history.query('h', id, range, 240, Date.now(), stepOf(req));
  });

  app.post('/api/hosts/:id/refresh', async req => {
    const id = (req.params as any).id as string;
    if (!getHost(db, id)) bad('Host not found', 404);
    db.prepare('UPDATE hosts SET consecutive_failures = 0 WHERE id = ?').run(id);
    await poller.pollHost(id);
    return serializeHost(db, getHost(db, id)!);
  });

  app.get('/api/ssh/publickey', async () => ({ publicKey: publicKey() }));

  /* ---- containers ---- */
  const cont = (id: string) => {
    const r = db.prepare('SELECT * FROM containers WHERE id = ?').get(id) as any;
    if (!r) bad('Container not found', 404);
    const h = getHost(db, r.host_id);
    if (!h) bad('Host not found', 404);
    return { r, h: h! };
  };

  app.get('/api/containers/:id/inspect', async req => {
    const { r, h } = cont((req.params as any).id);
    const j = await dk.inspectRaw(pool.get(h), r.container_id);
    return { env: redactEnv(j.Config?.Env ?? []), cmd: j.Config?.Cmd ?? [], entrypoint: j.Config?.Entrypoint ?? [], workingDir: j.Config?.WorkingDir ?? '', created: j.Created, user: j.Config?.User ?? '' };
  });
  app.get('/api/containers/:id/volumes', async req => {
    const { r, h } = cont((req.params as any).id);
    return volumes.listVolumes(h, r.container_id);
  });
  app.post('/api/containers/:id/volumes/backup', async (req, reply) => {
    const { r, h } = cont((req.params as any).id);
    const b = req.body as any;
    const target = b?.volume;
    if (!target || typeof target !== 'string') bad('Volume target name or path is required');
    const pause = !!b?.pause;
    if (pause && selfGuard.isSelf(r.container_id)) {
      monitor.logEvent(h.id, 'action-failed', r.name, `volume backup by ${req.actor} (${viaOf(req.actor)}) blocked: ${SELF_PAUSE_MESSAGE}`.slice(0, 300), { actor: req.actor, category: 'backup' });
      throw new ActionError(SELF_PAUSE_MESSAGE, 409, SELF_GUARD_CODE);
    }
    await volumes.assertMount(h, r.container_id, target); // only this container's own mounts can be archived

    const job = jobs.start(
      `Backup volume ${target} on ${r.name}`,
      ['Preparing backup target on host', ...(pause ? [`Pausing container ${r.name}`] : []), `Archiving volume ${target}`, 'Removing older archives', ...(pause ? [`Unpausing container ${r.name}`] : [])],
      p => volumes.backupVolume(h, r.name, target, pause, p, r.container_id),
    );
    monitor.logEvent(h.id, 'action', r.name, `volume backup of ${target} started by ${req.actor} (${viaOf(req.actor)})`, {
      actor: req.actor,
      category: 'backup',
    });
    return reply.code(202).send({ ok: true, jobId: job.id });
  });
  app.get('/api/containers/:id/volumes/backups', async req => {
    const { h } = cont((req.params as any).id);
    return volumes.listBackups(h);
  });
  app.get('/api/containers/:id/volumes/backups/:file', async (req, reply) => {
    const { h } = cont((req.params as any).id);
    const file = String((req.params as any).file);
    if (!BACKUP_FILE_RE.test(file)) bad('Not a backup file name');
    const path = `${await volumes.backupDir(h)}/${file}`;
    const s = pool.get(h);
    const t = await s.exec(`test -f ${sq(path)} && stat -c %s ${sq(path)}`, 15000);
    if (t.code !== 0) bad('Backup not found on the host', 404);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/gzip', 'Content-Length': t.stdout.trim(), 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' });
    let handle: { close(): void } | null = null;
    let gone = false;
    const stop = () => { gone = true; handle?.close(); };
    const kill = () => { stop(); try { res.destroy(); } catch { /* ignore */ } };
    const untrack = trackLive(kill);
    res.on('close', () => { stop(); untrack(); });
    handle = await s.streamBinary(`cat -- ${sq(path)}`, chunk => { if (!gone) res.write(chunk); }, () => { if (!gone) res.end(); });
    if (gone) handle.close();
    monitor.logEvent(h.id, 'action', file, `volume backup downloaded by ${req.actor} (${viaOf(req.actor)})`, {
      actor: req.actor,
      category: 'backup',
    });
  });
  app.delete('/api/containers/:id/volumes/backups/:file', async (req) => {
    const { h } = cont((req.params as any).id);
    const file = String((req.params as any).file);
    await volumes.removeBackup(h, file);
    monitor.logEvent(h.id, 'action', file, `volume backup deleted by ${req.actor} (${viaOf(req.actor)})`, {
      actor: req.actor,
      category: 'backup',
    });
    return { ok: true };
  });
  app.get('/api/containers/:id/history', async req => {
    const { r } = cont((req.params as any).id);
    const range = String((req.query as any).range ?? '24h');
    if (!RANGES[range]) bad('Unknown range');
    return history.query('c', `${r.host_id}/${r.name}`, range, 240, Date.now(), stepOf(req));
  });
  app.get('/api/containers/:id/logs', async req => {
    const { r, h } = cont((req.params as any).id);
    const tail = Number((req.query as any).tail ?? 200);
    return { text: await dk.logs(pool.get(h), r.container_id, Number.isFinite(tail) ? tail : 200) };
  });
  app.get('/api/containers/:id/logs/stream', async (req, reply) => {
    const { r, h } = cont((req.params as any).id);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    let buf = '';
    let gone = false;
    let handle: { close(): void } | null = null;
    const stop = () => { gone = true; handle?.close(); };
    const kill = () => { stop(); try { res.destroy(); } catch { /* ignore */ } };
    const untrack = trackLive(kill);
    // Register before awaiting: a client that leaves while the stream is opening must still stop `docker logs -f`.
    req.raw.on('close', () => { stop(); untrack(); });
    handle = await dk.logStream(pool.get(h), r.container_id, 100, chunk => {
      if (gone) return;
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) { res.write(`data: ${JSON.stringify(buf.slice(0, i))}\n\n`); buf = buf.slice(i + 1); }
    }, () => { if (!gone) { res.write('event: end\ndata: {}\n\n'); res.end(); } });
    if (gone) handle.close();
  });

  app.get('/api/containers/:id/terminal', { websocket: true }, (socket, req) => {
    let closed = false;
    let channel: any = null;
    let closeSsh: (() => void) | null = null;
    let untrack = () => {};
    const fail = (msg: string) => { try { socket.send(`\r\n\x1b[31m${msg}\x1b[0m\r\n`); socket.close(); } catch { /* ignore */ } };

    try {
      const { r, h } = cont((req.params as any).id);
      if (r.state !== 'running') return fail('The container is not running.');
      const q = req.query as any;
      const shell = pickShell(q?.shell);
      const cmd = terminalCommand(r.container_id, shell);
      const terminalActor = req.actor;
      const audit = sessionAudit(msg => monitor.logEvent(h.id, 'action', r.name, msg, { actor: terminalActor, category: 'terminal' }), {
        opened: `terminal (${shell}) opened by ${terminalActor} (${viaOf(terminalActor)})`,
        aborted: 'terminal not opened',
      });
      untrack = trackLive(() => {
        closed = true;
        closeSsh?.();
        try { socket.terminate(); } catch { try { socket.close(); } catch { /* ignore */ } }
      });

      pool.get(h).execPty(
        cmd,
        { cols: clampSize(q?.cols, 80), rows: clampSize(q?.rows, 24) },
        data => { if (!closed && socket.readyState === 1) socket.send(data); },
        code => {
          audit.onClose(`exit ${code ?? '?'}`);
          if (closed) return;
          closed = true;
          try { socket.close(); } catch { /* ignore */ }
        },
      ).then(res => {
        channel = res.channel;
        closeSsh = res.close;
        if (closed) closeSsh();
        else audit.onOpen();
      }).catch(err => { if (!closed) fail(`Failed to start terminal: ${err.message}`); });

      socket.on('message', (raw: any) => {
        if (closed || !channel) return;
        const rs = parseResize(raw.toString());
        if (rs) { channel.setWindow(rs.rows, rs.cols, 0, 0); return; }
        channel.write(raw);
      });
      socket.on('close', () => { untrack(); closed = true; closeSsh?.(); audit.onClose('window closed'); });
    } catch (err: any) {
      untrack();
      fail(`Error: ${err.message}`);
    }
  });

  /**
   * A shell on the host itself, for a Docker host or a Kubernetes node reached over SSH. Same protocol
   * and audit trail as the container terminal, and session-only in tokens.ts: it is an SSH login.
   */
  app.get('/api/hosts/:id/terminal', { websocket: true }, (socket, req) => {
    let closed = false;
    let channel: any = null;
    let closeSsh: (() => void) | null = null;
    let untrack = () => {};
    const fail = (msg: string) => { try { socket.send(`\r\n\x1b[31m${msg}\x1b[0m\r\n`); socket.close(); } catch { /* ignore */ } };

    try {
      const h = db.prepare('SELECT * FROM hosts WHERE id = ?').get((req.params as any).id) as HostRow | undefined;
      if (!h) return fail('Host not found.');
      if (h.conn_type === 'kubeconfig') return fail('This cluster is reached through a kubeconfig, not SSH, so there is no host shell.');
      const q = req.query as any;
      const shellActor = req.actor;
      const audit = sessionAudit(msg => monitor.logEvent(h.id, 'action', h.name, msg, { actor: shellActor, category: 'terminal' }), {
        opened: `host shell opened by ${shellActor} (${viaOf(shellActor)})`,
        aborted: 'host shell not opened',
      });
      untrack = trackLive(() => {
        closed = true;
        closeSsh?.();
        try { socket.terminate(); } catch { try { socket.close(); } catch { /* ignore */ } }
      });

      pool.get(h).execPty(
        hostShellCommand(),
        { cols: clampSize(q?.cols, 80), rows: clampSize(q?.rows, 24) },
        data => { if (!closed && socket.readyState === 1) socket.send(data); },
        code => {
          audit.onClose(`exit ${code ?? '?'}`);
          if (closed) return;
          closed = true;
          try { socket.close(); } catch { /* ignore */ }
        },
      ).then(res => {
        channel = res.channel;
        closeSsh = res.close;
        if (closed) closeSsh();
        else audit.onOpen();
      }).catch(err => { if (!closed) fail(`Failed to open a shell: ${err.message}`); });

      socket.on('message', (raw: any) => {
        if (closed || !channel) return;
        const rs = parseResize(raw.toString());
        if (rs) { channel.setWindow(rs.rows, rs.cols, 0, 0); return; }
        channel.write(raw);
      });
      socket.on('close', () => { untrack(); closed = true; closeSsh?.(); audit.onClose('window closed'); });
    } catch (err: any) {
      untrack();
      fail(`Error: ${err.message}`);
    }
  });

  /** After an image update the "update available" badge must reflect the new image straight away. Uses the cached registry answer, so it is cheap. */
  const refreshUpdateStatus = async (hostId: string | undefined, p: Progress = NO_PROGRESS) => {
    if (!hostId) return;
    p.step('Refreshing update status');
    try { await updates.checkAll(hostId); } catch { /* best effort; the next scheduled check fixes it */ }
  };
  /* ---- docker host clean-up (garbage collector) ---- */
  app.get('/api/hosts/:id/gc', async req => gc.scan((req.params as any).id, (req.query as any).refresh === '1'));
  app.post('/api/hosts/:id/gc', async (req, reply) => {
    const id = (req.params as any).id as string;
    const items = (req.body as any)?.items;
    if (!Array.isArray(items) || !items.length || !items.every((i: any) => ['image', 'container', 'volume', 'cache'].includes(i?.kind) && typeof i?.id === 'string' && i.id.length > 0 && i.id.length <= 255)) bad('items must be a list of {kind, id}');
    const hostName = (db.prepare('SELECT name FROM hosts WHERE id = ?').get(id) as { name: string } | undefined)?.name;
    if (!hostName) return bad('Host not found', 404);
    if (typeof (gc as any).assertItemsAllowed === 'function') (gc as any).assertItemsAllowed(id, items, req.actor);
    else if (items.some((i: any) => i.kind === 'container' && selfGuard.isSelf(i.id))) {
      monitor.logEvent(id, 'action-failed', 'cleanup', `cleanup by ${req.actor} (${viaOf(req.actor)}) blocked: ${SELF_ACTION_MESSAGE}`.slice(0, 300), { actor: req.actor, category: 'cleanup' });
      throw new ActionError(SELF_ACTION_MESSAGE, 409, SELF_GUARD_CODE);
    }
    const job = jobs.start(`Cleaning up ${hostName}`, ['Re-checking what is safe to remove', 'Removing stopped containers', 'Removing images', 'Removing volumes', 'Clearing build cache', 'Measuring the result'],
      pr => gc.run(id, items, req.actor, pr));
    return reply.code(202).send({ ok: true, jobId: job.id });
  });
  app.get('/api/kube/:hostId/gc', async req => kubeGc.scan((req.params as any).hostId, (req.query as any).refresh === '1'));
  app.post('/api/kube/:hostId/gc', async (req, reply) => {
    const id = (req.params as any).hostId as string;
    const items = (req.body as any)?.items;
    if (!Array.isArray(items) || !items.length || !items.every((i: any) => ['image', 'pod', 'job', 'replicaset'].includes(i?.kind) && typeof i?.id === 'string' && i.id.length > 0 && i.id.length <= 300)) bad('items must be a list of {kind, id}');
    const hostName = (db.prepare("SELECT name FROM hosts WHERE id = ? AND orchestrator = 'kubernetes'").get(id) as { name: string } | undefined)?.name;
    if (!hostName) return bad('Cluster not found', 404);
    const job = jobs.start(`Cleaning up ${hostName}`, ['Re-checking what is safe to remove', 'Deleting finished jobs', 'Deleting failed pods', 'Deleting old ReplicaSets', 'Removing node images', 'Measuring the result'],
      pr => kubeGc.run(id, items, req.actor, pr));
    return reply.code(202).send({ ok: true, jobId: job.id });
  });
  app.get('/api/jobs/:id', async (req, reply) => {
    const j = jobs.get((req.params as { id: string }).id);
    if (!j) return bad('Job not found (it may have expired).', 404);
    return j;
  });

  app.post('/api/containers/:id/action', async (req, reply) => {
    const action = (req.body as any)?.action;
    if (!['start', 'stop', 'restart', 'update'].includes(action)) bad('Unknown action');
    const id = (req.params as any).id as string;
    if (action === 'update' && (req.body as any)?.async === true) {
      const hostId = (db.prepare('SELECT host_id FROM containers WHERE id = ?').get(id) as { host_id: string } | undefined)?.host_id;
      const name = (db.prepare('SELECT name FROM containers WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? 'container';
      if (!hostId) return bad('Container not found (it may have been recreated; refresh).', 404);
      routeAssertContainerMutable(id, 'update', req.actor);
      const job = jobs.start(`Updating ${name}`, ['Pulling the new image', 'Recreating the container', 'Verifying the new container', 'Refreshing host state', 'Refreshing update status'],
        p => actions.container(id, 'update', req.actor, p).then(m => refreshUpdateStatus(hostId, p).then(() => m)));
      return reply.code(202).send({ ok: true, jobId: job.id });
    }
    const hostBefore = (db.prepare('SELECT host_id FROM containers WHERE id = ?').get(id) as { host_id: string } | undefined)?.host_id;
    const message = await actions.container(id, action, req.actor);
    if (action === 'update') await refreshUpdateStatus(hostBefore);
    return { ok: true, message };
  });

  app.post('/api/stacks/:hostId/:name/action', async (req, reply) => {
    const p = req.params as any;
    const action = (req.body as any)?.action;
    if (!['start', 'stop', 'restart', 'update'].includes(action)) bad('Unknown action');
    // "Update + Recreate": the stack has a service whose newer image is already on the host, so the
    // update recreates just that service instead of waiting for a pull that cannot change anything.
    const recreate = action === 'update' && (req.body as any)?.recreate === true;
    if (action === 'update' && (req.body as any)?.async === true) {
      routeAssertStackMutable(p.hostId, String(p.name), 'update', req.actor);
      const job = jobs.start(`Updating stack ${p.name}${recreate ? ' (recreate)' : ''}`, stackUpdateSteps(recreate),
        pr => actions.stack(p.hostId, p.name, 'update', req.actor, pr, recreate).then(m => refreshUpdateStatus(p.hostId, pr).then(() => m)));
      return reply.code(202).send({ ok: true, jobId: job.id });
    }
    const message = await actions.stack(p.hostId, p.name, action, req.actor, undefined, recreate);
    if (action === 'update') await refreshUpdateStatus(p.hostId);
    return { ok: true, message };
  });

  app.get('/api/stacks/:hostId/:name/compose', async req => {
    const p = req.params as any;
    return actions.composeRead(p.hostId, p.name);
  });
  app.get('/api/stacks/:hostId/:name/compose/history', async req => {
    const p = req.params as any;
    const rows = db.prepare(`
      SELECT id, host_id, stack, file_path, sha256, created_at, created_by, comment, LENGTH(content) as size
      FROM compose_versions
      WHERE host_id = ? AND stack = ?
      ORDER BY created_at DESC
      LIMIT ${KEEP_VERSIONS}
    `).all(p.hostId, p.name);
    return rows;
  });
  app.get('/api/stacks/:hostId/:name/compose/history/:versionId', async (req, reply) => {
    const p = req.params as any;
    const row = db.prepare('SELECT * FROM compose_versions WHERE id = ? AND host_id = ? AND stack = ?').get(p.versionId, p.hostId, p.name);
    if (!row) return bad('Version not found', 404);
    return row;
  });
  app.put('/api/stacks/:hostId/:name/compose', async (req, reply) => {
    const p = req.params as any; const b = req.body as any;
    if (!['validate', 'save', 'redeploy'].includes(b?.mode)) bad('mode must be validate, save or redeploy');
    if (typeof b?.path !== 'string' || typeof b?.hash !== 'string') bad('path and hash are required');
    if (b.mode === 'redeploy' && b.async) {
      // `up -d` can outlive any sensible HTTP timeout; callers can ask for a job like the update routes.
      routeAssertComposeRedeployable(p.hostId, String(p.name), req.actor);
      const host = getHost(db, p.hostId);
      const job = jobs.start(`Redeploy ${p.name} on ${host?.name ?? p.hostId}`, ['Saving the compose file', 'Redeploying the stack (docker compose up -d)'], async p2 => {
        const r = await actions.composeSave(p.hostId, p.name, b.path, b.content, b.hash, 'redeploy', req.actor, { step: s2 => p2.step(s2), log: l => p2.log(l) });
        return r.message;
      });
      return reply.code(202).send({ jobId: job.id });
    }
    return actions.composeSave(p.hostId, p.name, b.path, b.content, b.hash, b.mode, req.actor);
  });

  /* ---- building an image from a Dockerfile on the host ---- */
  const buildForm = (b: any): BuildForm => ({
    tag: String(b?.tag ?? ''), dir: String(b?.dir ?? ''), source: b?.source === 'folder' ? 'folder' : 'git',
    url: String(b?.url ?? ''), ref: String(b?.ref ?? ''), subdir: String(b?.subdir ?? ''), pull: !!b?.pull,
    dockerfileMode: b?.dockerfileMode === 'paste' ? 'paste' : 'inside', dockerfile: String(b?.dockerfile ?? ''),
    buildArgs: String(b?.buildArgs ?? ''),
  });
  const runForm = (b: any): ContainerForm => ({
    name: String(b?.name ?? ''), image: String(b?.image ?? ''), ports: String(b?.ports ?? ''),
    env: String(b?.env ?? ''), mounts: String(b?.mounts ?? ''), restart: String(b?.restart ?? 'unless-stopped'),
    network: String(b?.network ?? ''), command: String(b?.command ?? ''), pull: 'never', createDirs: !!b?.createDirs,
  });

  app.post('/api/hosts/:hostId/images/check', async req => {
    const b = req.body as any; const f = buildForm(b?.build);
    try { validateBuild(f); } catch (e) { if (e instanceof FormError) return bad(e.message); throw e; }
    return actions.buildCheck((req.params as any).hostId, f, typeof b?.run?.mounts === 'string' ? b.run.mounts : '');
  });

  app.post('/api/hosts/:hostId/images', async (req, reply) => {
    const p = req.params as any; const b = req.body as any;
    const f = buildForm(b?.build);
    const run = b?.run ? runForBuild(f, runForm(b.run)) : null;
    try { validateBuild(f); if (run) checkForm(run); } catch (e) { if (e instanceof FormError) return bad(e.message); throw e; }
    const host = getHost(db, p.hostId);
    if (!host) return bad('Host not found', 404);
    if (run) routeAssertCreateName(p.hostId, run.name, req.actor);
    const job = jobs.start(`Build ${f.tag} on ${host.name}`, [
      'Checking the host', 'Preparing the build directory',
      ...(f.source === 'git' ? ['Cloning the repository'] : []),
      ...(f.source === 'git' && f.pull ? ['Pulling the latest commit'] : []),
      ...(f.dockerfileMode === 'paste' ? ['Writing the Dockerfile'] : []),
      'Building the image (docker build)',
      ...(run ? ['Starting the container from the new image', 'Creating the host folders', 'Writing the files', 'Validating the compose file', 'Starting the stack (docker compose up -d)', 'Polling the host'] : []),
    ], p2 => actions.buildImage(p.hostId, f, req.actor, run, { step: s2 => p2.step(s2), log: l => p2.log(l) }));
    return reply.code(202).send({ jobId: job.id });
  });

  /* ---- deploying a standalone container (one-service compose project) ---- */
  app.post('/api/hosts/:hostId/containers/check', async req => {
    const b = req.body as any;
    if (typeof b?.name !== 'string' || typeof b?.image !== 'string') return bad('name and image are required');
    return actions.containerCheck((req.params as any).hostId, {
      name: b.name, image: b.image, ports: typeof b.ports === 'string' ? b.ports : '',
      mounts: typeof b.mounts === 'string' ? b.mounts : '', inspectImage: !!b.inspectImage,
    });
  });

  app.post('/api/hosts/:hostId/containers', async (req, reply) => {
    const p = req.params as any; const b = req.body as any;
    const form: ContainerForm = {
      name: String(b?.name ?? ''), image: String(b?.image ?? ''), ports: String(b?.ports ?? ''),
      env: String(b?.env ?? ''), mounts: String(b?.mounts ?? ''), restart: String(b?.restart ?? 'unless-stopped'),
      network: String(b?.network ?? ''), command: String(b?.command ?? ''), pull: String(b?.pull ?? 'missing'),
      createDirs: !!b?.createDirs,
    };
    try { checkForm(form); } catch (e) { if (e instanceof FormError) return bad(e.message); throw e; }
    const host = getHost(db, p.hostId);
    if (!host) return bad('Host not found', 404);
    routeAssertCreateName(p.hostId, form.name, req.actor);
    const steps = [
      ...(form.createDirs ? ['Creating the host folders'] : []),
      'Checking the host', 'Writing the files', 'Validating the compose file',
      ...(form.pull === 'always' ? ['Pulling the image (docker compose pull)'] : []),
      'Starting the stack (docker compose up -d)', 'Polling the host',
    ];
    const job = jobs.start(`Create container ${form.name} on ${host.name}`, steps,
      p2 => actions.containerCreate(p.hostId, form, req.actor, { step: s2 => p2.step(s2), log: l => p2.log(l) }));
    return reply.code(202).send({ jobId: job.id });
  });

  /* ---- deploying a new compose stack on a Docker host ---- */
  app.post('/api/hosts/:hostId/stacks/ports', async req => {
    const b = req.body as any;
    if (typeof b?.compose !== 'string') bad('compose is required');
    if (Buffer.byteLength(b.compose) > MAX_COMPOSE_BYTES) bad(`The compose file is larger than ${MAX_COMPOSE_BYTES / 1024} KB`, 413);
    return actions.stackPorts((req.params as any).hostId, b.compose);
  });

  app.post('/api/hosts/:hostId/stacks/validate', async req => {
    const b = req.body as any;
    return actions.stackValidate((req.params as any).hostId, String(b?.name ?? ''), String(b?.compose ?? ''), String(b?.env ?? ''));
  });

  app.post('/api/hosts/:hostId/stacks', async (req, reply) => {
    const p = req.params as any; const b = req.body as any;
    const err = checkStackName(b?.name) ?? checkComposeText(b?.compose, b?.env ?? '');
    if (err) return bad(err);
    const host = getHost(db, p.hostId);
    if (!host) return bad('Host not found', 404);
    routeAssertCreateName(p.hostId, String(b.name), req.actor);
    const job = jobs.start(
      `Create stack ${b.name} on ${host.name}`,
      ['Checking the host', 'Writing the files', 'Validating the compose file', 'Starting the stack (docker compose up -d)', 'Polling the host'],
      p2 => actions.stackCreate(p.hostId, b.name, String(b.compose), String(b.env ?? ''), req.actor, { step: s2 => p2.step(s2), log: l => p2.log(l) }),
    );
    return reply.code(202).send({ jobId: job.id });
  });

  /** Fetches a compose file from a URL (a GitHub blob link is rewritten to its raw file). */
  app.post('/api/compose/fetch', async req => {
    const b = req.body as any;
    try { return await fetchCompose(String(b?.url ?? '')); }
    catch (e) { if (e instanceof DeployError) return bad(e.message, e.status); throw e; }
  });

  /* ---- app catalog (curated and custom stacks, containers and Dockerfile builds) ---- */
  const catalogProblem = validateCatalog(CURATED);
  if (catalogProblem) throw new Error(`The bundled app catalog is invalid: ${catalogProblem}`);
  const isBuiltin = (id: string) => CURATED.some(t => t.id === id);
  const findTemplate = (id: string) => {
    const curated = CURATED.find(t => t.id === id);
    // A built-in template removed from the catalog cannot be installed or previewed until it is restored.
    if (curated) return listHiddenTemplates(db).includes(id) ? null : curated;
    return getUserTemplate(db, id);
  };
  const maskedEnv = (t: (typeof CURATED)[number], env: string): string => {
    const secret = new Set((t.variables ?? []).filter(v => v.type === 'password' || v.generate).map(v => v.key));
    return env.split('\n').map(line => {
      const eq = line.indexOf('=');
      return eq > 0 && secret.has(line.slice(0, eq)) ? `${line.slice(0, eq)}=********` : line;
    }).join('\n');
  };

  app.get('/api/catalog', async () => {
    const hiddenIds = new Set(listHiddenTemplates(db));
    const visible = (id: string) => !hiddenIds.has(id);
    return {
      schema: CATALOG_SCHEMA,
      // Custom templates come first: the one just added stays in view instead of landing below the built-in list.
      templates: [...listUserTemplates(db).filter(t => visible(t.id)).map(t => catalogView(t, false)), ...CURATED.filter(t => visible(t.id)).map(t => catalogView(t, true))],
      // Removed built-in templates, shown under "Removed" so they can be restored.
      hidden: CURATED.filter(t => hiddenIds.has(t.id)).map(t => catalogView(t, true)),
    };
  });

  /** The full recipe of one template (built-in or custom), for editing or duplicating in the Add app dialog. */
  app.get('/api/catalog/:id', async req => {
    const id = (req.params as any).id as string;
    const curated = CURATED.find(t => t.id === id);
    if (curated) return { ...curated, builtin: true };
    const user = getUserTemplate(db, id);
    if (!user) return bad('Template not found', 404);
    return { ...user, builtin: false };
  });

  /** Suggests variables from a recipe while the Add app dialog is being filled in. */
  app.post('/api/catalog/extract', async req => {
    const b = (req.body ?? {}) as any;
    const kind: CatalogKind = b.kind === 'container' || b.kind === 'build' ? b.kind : 'stack';
    const mounts = Array.isArray(b.mounts)
      ? b.mounts.filter((m: any) => m && typeof m.host === 'string' && typeof m.container === 'string').map((m: any) => ({ host: m.host, container: m.container }))
      : [];
    return { variables: extractVariables({
      kind,
      compose: typeof b.compose === 'string' ? b.compose : '',
      env: typeof b.env === 'string' ? b.env : '',
      ports: typeof b.ports === 'string' ? b.ports : '',
      image: typeof b.image === 'string' ? b.image : '',
      mounts,
    }) };
  });

  /** Adds a user template to the catalog (a recipe only; nothing is deployed). */
  app.post('/api/catalog/templates', async (req, reply) => {
    const b = (req.body ?? {}) as any;
    try {
      let id = typeof b.id === 'string' ? b.id.trim() : '';
      if (id) {
        if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) return bad('The id must be lowercase letters, digits and dashes, up to 63 characters, starting with a letter or digit');
        if (isBuiltin(id)) return bad('That id is used by a built-in template', 409);
        if (userTemplateExists(db, id)) return bad('A template with that id already exists', 409);
      } else {
        const base = slugify(b.name);
        id = base;
        for (let i = 2; isBuiltin(id) || userTemplateExists(db, id); i++) id = `${base.slice(0, 58)}-${i}`;
      }
      const t = templateFromInput(b, id);
      saveUserTemplate(db, t, req.actor);
      monitor.logEvent(null, 'action', id, `catalog template "${t.name}" added by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
      bus.changed();
      return reply.code(201).send({ template: catalogView(t, false) });
    } catch (e) { if (e instanceof CatalogError) return bad(e.message, e.status); throw e; }
  });

  app.put('/api/catalog/templates/:id', async req => {
    const id = (req.params as any).id as string;
    if (isBuiltin(id)) return bad('Built-in templates cannot be edited; duplicate one to your catalog instead', 400);
    if (!userTemplateExists(db, id)) return bad('Template not found', 404);
    try {
      const t = templateFromInput(req.body, id);
      saveUserTemplate(db, t, req.actor);
      monitor.logEvent(null, 'action', id, `catalog template "${t.name}" edited by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
      bus.changed();
      return { template: catalogView(t, false) };
    } catch (e) { if (e instanceof CatalogError) return bad(e.message, e.status); throw e; }
  });

  /** Removes a template from the catalog: a custom one is deleted, a built-in one is hidden until restored. */
  app.delete('/api/catalog/templates/:id', async req => {
    const id = (req.params as any).id as string;
    const curated = CURATED.find(t => t.id === id);
    if (curated) {
      if (!hideTemplate(db, id)) return bad('Template not found', 404);
      monitor.logEvent(null, 'action', id, `catalog template "${curated.name}" removed by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
      bus.changed();
      return { ok: true, hidden: true };
    }
    const t = getUserTemplate(db, id);
    if (!t) return bad('Template not found', 404);
    deleteUserTemplate(db, id);
    monitor.logEvent(null, 'action', id, `catalog template "${t.name}" deleted by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    bus.changed();
    return { ok: true };
  });

  /** Brings a removed built-in template back to the catalog. */
  app.post('/api/catalog/templates/:id/restore', async req => {
    const id = (req.params as any).id as string;
    const curated = CURATED.find(t => t.id === id);
    if (!curated) return bad('Only built-in templates can be restored', 400);
    if (!restoreTemplate(db, id)) return bad('Template is not removed', 404);
    monitor.logEvent(null, 'action', id, `catalog template "${curated.name}" restored by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    bus.changed();
    return { ok: true };
  });

  /** Renders a template with the values the dialog holds, without touching a host. */
  app.post('/api/catalog/preview', async req => {
    const b = req.body as any;
    const t = findTemplate(String(b?.templateId ?? ''));
    if (!t) return bad('Unknown template', 404);
    const name = String(b?.name ?? '').trim() || t.id;
    const nameErr = checkStackName(name);
    if (nameErr) return bad(nameErr);
    try {
      const values = mergeValues(t, b?.values);
      const r = renderInstall(t, name, values);
      return { kind: r.kind, name: r.name, compose: r.compose, env: maskedEnv(t, r.env), findings: r.findings, notes: r.notes, recipe: r.recipe };
    } catch (e) { if (e instanceof CatalogError) return bad(e.message, e.status); throw e; }
  });

  /** Deploys one template through the same actions as the New stack and New container dialogs. */
  app.post('/api/hosts/:hostId/catalog/install', async (req, reply) => {
    const p = req.params as any; const b = req.body as any;
    const host = getHost(db, p.hostId);
    if (!host) return bad('Host not found', 404);
    if (host.orchestrator === 'kubernetes' || host.conn_type === 'kubeconfig') return bad('The app catalog creates Docker stacks; this endpoint is a Kubernetes cluster');
    const t = findTemplate(String(b?.templateId ?? ''));
    if (!t) return bad('Unknown template', 404);
    const name = String(b?.name ?? '').trim() || t.id;
    const nameErr = checkStackName(name);
    if (nameErr) return bad(nameErr);
    let values: Record<string, string>; let r: Rendered;
    try { values = mergeValues(t, b?.values); r = renderInstall(t, name, values); }
    catch (e) { if (e instanceof CatalogError) return bad(e.message, e.status); throw e; }
    const severe = r.findings.filter(f => f.severe);
    if (severe.length && b?.acceptRisky !== true) {
      return bad(`This template needs ${[...new Set(severe.map(f => f.label))].join(', ')}. Confirm it in the dialog to install.`, 409);
    }
    routeAssertCreateName(p.hostId, String((r as any).name ?? name), req.actor);
    if (r.kind === 'build' && r.run?.name) routeAssertCreateName(p.hostId, r.run.name, req.actor);
    const auditMessage = `stack ${name} installed from catalog template ${t.id} by ${req.actor} (${viaOf(req.actor)})`;
    const steps = r.kind === 'build'
      ? ['Checking the template', 'Checking the host', 'Preparing the build directory', 'Cloning the repository', 'Building the image (docker build)', 'Starting the container from the new image', 'Writing the files', 'Validating the compose file', 'Starting the stack (docker compose up -d)', 'Polling the host']
      : ['Checking the template', 'Checking the host', 'Writing the files', 'Validating the compose file', 'Starting the stack (docker compose up -d)', 'Polling the host'];
    const job = jobs.start(`${t.name} on ${host.name}`, steps, async p2 => {
      const progress = { step: (s: string) => p2.step(s), log: (l: string) => p2.log(l) };
      let message: string;
      if (r.kind === 'stack') message = await actions.stackCreate(p.hostId, name, r.compose, r.env, req.actor, progress, { auditMessage });
      else if (r.kind === 'container') message = await actions.containerCreate(p.hostId, r.form!, req.actor, progress, { auditMessage });
      else {
        progress.step('Preparing the build directory');
        const home = (await pool.get(host).exec('printf %s "$HOME"', 15000)).stdout.trim();
        if (!/^\/[A-Za-z0-9._/@+ -]+$/.test(home)) throw new ActionError('Could not resolve the home directory on the host', 502);
        const build: BuildForm = { ...r.build!, dir: `${home}/container-manager-builds/${name}` };
        try { validateBuild(build); } catch (e) { if (e instanceof FormError) throw new ActionError(e.message); throw e; }
        message = await actions.buildImage(p.hostId, build, req.actor, r.run ? runForBuild(build, r.run) : null, progress);
      }
      try {
        db.prepare('INSERT INTO catalog_installs(host_id, stack, template_id, template_version, values_hash, created_at) VALUES(?,?,?,?,?,?)')
          .run(p.hostId, name, t.id, t.version, valuesHash(values), Date.now());
      } catch { /* provenance is best effort: a failed insert must not report a good deploy as failed */ }
      return message;
    });
    return reply.code(202).send({ jobId: job.id });
  });

  /* ---- kubernetes ---- */
  const kubeSnapshot = (id: string) => {
    const j = (s: string) => { try { return JSON.parse(s); } catch { return []; } };
    // Image check results for this cluster, keyed by the exact ref stored on the workload.
    const imageStates = new Map((db.prepare('SELECT ref, state, error, checked_at FROM image_status WHERE host_id = ?').all(id) as { ref: string; state: UpdateState; error: string | null; checked_at: number }[])
      .map(r => [r.ref, { state: r.state, checkedAt: r.checked_at, error: r.error } as RefState]));
    const workloadTags = tagsByKind(db, 'workload');
    return {
      nodes: (db.prepare('SELECT * FROM kube_nodes WHERE host_id = ? ORDER BY name').all(id) as any[]).map(r => ({ name: r.name, ready: !!r.ready, reason: r.reason, roles: j(r.roles), version: r.version, pressure: j(r.pressure), badSince: r.bad_since })),
      workloads: (db.prepare('SELECT * FROM kube_workloads WHERE host_id = ? ORDER BY ns, name').all(id) as any[]).map(r => {
        const images = j(r.images) as string[];
        const u = workloadUpdateState(images, imageStates);
        return { ns: r.ns, kind: r.kind, name: r.name, desired: r.desired, ready: r.ready, updated: r.updated, available: r.available, images, created: r.created, status: r.status,
          tags: workloadTags.get(`${id}/${r.ns}/${r.kind}/${r.name}`) ?? [],
          updateState: u?.state ?? null, updateCheckedAt: u?.checkedAt ?? null, updateError: u?.error ?? null };
      }),
      pods: (db.prepare('SELECT * FROM kube_pods WHERE host_id = ? ORDER BY ns, name').all(id) as any[]).map(r => ({ ns: r.ns, name: r.name, ownerKind: r.owner_kind, owner: r.owner, node: r.node, phase: r.phase, ready: r.ready_n, total: r.total_n, restarts: r.restarts, reason: r.reason, containers: j(r.containers), created: r.created, cpu: r.cpu, mem: r.mem })),
    };
  };
  app.get('/api/kube', async () => ({
    clusters: (db.prepare("SELECT id FROM hosts WHERE orchestrator = 'kubernetes' ORDER BY name").all() as { id: string }[]).map(h => ({ hostId: h.id, ...kubeSnapshot(h.id) })),
  }));
  app.get('/api/kube/:hostId', async req => {
    const id = (req.params as any).hostId as string;
    const h = getHost(db, id);
    if (!h || h.orchestrator !== 'kubernetes') bad('Cluster not found', 404);
    return kubeSnapshot(id);
  });
  const runKubeUpdate = async (p: any, actor: string, pr: Progress) => {
    const message = await actions.kubeWorkloadUpdate(p.hostId, p.ns, p.kind, p.name, actor, pr);
    pr.step('Refreshing cluster state');
    await poller.pollHost(p.hostId).catch(() => undefined);
    pr.step('Refreshing update status');
    try { await updates.checkAll(p.hostId); } catch { /* best effort; the next scheduled check fixes it */ }
    // The rollout can finish while the controller keeps the old pods: a pod that cannot start (an unparseable image
    // name, a failed pull) never becomes ready. The image state is the honest answer, so it decides the outcome.
    const images = (() => { try { return JSON.parse((db.prepare('SELECT images FROM kube_workloads WHERE host_id = ? AND ns = ? AND kind = ? AND name = ?').get(p.hostId, p.ns, p.kind, p.name) as { images: string } | undefined)?.images ?? '[]') as string[]; } catch { return []; } })();
    const stale = images.filter(img => (db.prepare("SELECT 1 FROM image_status WHERE host_id = ? AND ref = ? AND state = 'update-available'").get(p.hostId, img)));
    if (stale.length) throw new ActionError(`The rollout finished but ${stale.join(', ')} is still the image the cluster serves. The new one could not be pulled; check the pod events (kubectl describe pod) and the image name.`, 502);
    return message;
  };
  app.post('/api/kube/:hostId/workloads/:ns/:kind/:name/action', async (req, reply) => {
    const p = req.params as any; const b = req.body as any;
    if (b?.action === 'update') {
      if (b?.async === true) {
        const job = jobs.start(`Update ${p.kind} ${p.ns}/${p.name}`,
          ['Reading the workload template', 'Checking the registry', 'Updating the pod template', 'Waiting for the rollout', 'Refreshing cluster state', 'Refreshing update status'],
          pr => runKubeUpdate(p, req.actor, pr));
        return reply.code(202).send({ ok: true, jobId: job.id });
      }
      return { ok: true, message: await runKubeUpdate(p, req.actor, NO_PROGRESS) };
    }
    if (!['restart', 'scale'].includes(b?.action)) bad('action must be restart, scale or update');
    return { ok: true, message: await actions.kubeWorkload(p.hostId, p.ns, p.kind, p.name, b.action, b.replicas === undefined ? undefined : Number(b.replicas), req.actor) };
  });
  app.delete('/api/kube/:hostId/pods/:ns/:pod', async req => {
    const p = req.params as any;
    return { ok: true, message: await actions.kubeDeletePod(p.hostId, p.ns, p.pod, req.actor) };
  });
  app.get('/api/kube/:hostId/pods/:ns/:pod/logs', async req => {
    const p = req.params as any; const q = req.query as any;
    return { text: await actions.kubePodLogs(p.hostId, p.ns, p.pod, String(q.container ?? ''), Number(q.tail ?? 200)) };
  });

  app.post('/api/updates/check', async req => {
    const hostId = (req.body as any)?.hostId;
    if (hostId !== undefined && typeof hostId !== 'string') bad('Invalid host');
    if (updates.isRunning()) bad('A check is already running', 409);
    return updates.checkAll(hostId, true);
  });

  /* ---- incidents / events ---- */
  app.get('/api/incidents', async req => {
    const st = (req.query as any).state;
    const rows = (st === 'open' || st === 'resolved'
      ? db.prepare('SELECT * FROM incidents WHERE state = ? ORDER BY opened_at DESC LIMIT 200').all(st)
      : db.prepare('SELECT * FROM incidents ORDER BY opened_at DESC LIMIT 200').all()) as any[];
    const mutes = listMutes(db);
    return rows.map(r => serializeIncident(r, r.state === 'open' && !!r.host_id && isMuted(mutes, { hostId: r.host_id, target: r.target, stack: r.stack, type: r.type })));
  });
  app.post('/api/incidents/:id/resolve', async req => {
    if (!monitor.resolveManually(Number((req.params as any).id), req.actor)) bad('Incident not open', 404);
    return { ok: true };
  });

  const buildEventsQuery = (req: any, forExport = false) => {
    const q = req.query as any;
    const hostId = q?.hostId ? String(q.hostId) : null;
    const tag = q?.tag ? String(q.tag).toLowerCase() : null;
    const auditOnly = q?.audit === '1' || q?.audit === 'true' || q?.audit === 1;
    const categoryRaw = q?.category ? String(q.category).trim() : null;
    const actorRaw = q?.actor ? String(q.actor).trim() : null;
    const from = q?.from ? Number(q.from) : null;
    const to = q?.to ? Number(q.to) : null;
    const search = q?.q ? String(q.q).trim() : null;
    const before = q?.before ? Number(q.before) : null;

    const base = 'SELECT e.*, h.name host_name FROM events e LEFT JOIN hosts h ON h.id = e.host_id';
    const where: string[] = [];
    const args: (string | number)[] = [];

    if (hostId) { where.push('e.host_id = ?'); args.push(hostId); }
    if (tag) { where.push('EXISTS (SELECT 1 FROM json_each(h.tags) j WHERE j.value = ?)'); args.push(tag); }
    if (auditOnly) { where.push('e.actor IS NOT NULL'); }
    if (categoryRaw) {
      const cats = categoryRaw.split(',').map(c => c.trim()).filter(Boolean);
      if (cats.length === 1) {
        where.push('e.category = ?');
        args.push(cats[0]);
      } else if (cats.length > 1) {
        where.push(`e.category IN (${cats.map(() => '?').join(', ')})`);
        args.push(...cats);
      }
    }
    if (actorRaw) {
      where.push('e.actor = ?');
      args.push(actorRaw);
    }
    if (from && Number.isFinite(from)) {
      where.push('e.ts >= ?');
      args.push(from);
    }
    if (to && Number.isFinite(to)) {
      where.push('e.ts <= ?');
      args.push(to);
    }
    if (search) {
      const escaped = search.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
      where.push(`(e.message LIKE ? ESCAPE '\\' OR e.target LIKE ? ESCAPE '\\' OR e.actor LIKE ? ESCAPE '\\')`);
      const term = `%${escaped}%`;
      args.push(term, term, term);
    }
    if (before && Number.isFinite(before)) {
      where.push('e.id < ?');
      args.push(before);
    }

    const limit = forExport ? 50000 : Math.min(Math.max(Number(q?.limit ?? 100), 1), 500);
    const sql = `${base}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY e.ts DESC, e.id DESC LIMIT ?`;
    return { sql, args: [...args, limit] };
  };

  app.get('/api/events', async req => {
    const { sql, args } = buildEventsQuery(req, false);
    const rows = db.prepare(sql).all(...args) as any[];
    return rows.map(r => ({
      id: r.id,
      ts: r.ts,
      hostId: r.host_id,
      hostName: r.host_name,
      type: r.type,
      target: r.target,
      message: r.message,
      actor: r.actor ?? null,
      category: r.category ?? null,
    }));
  });

  app.get('/api/audit/actors', async () => {
    const rows = db.prepare('SELECT DISTINCT actor FROM events WHERE actor IS NOT NULL ORDER BY actor ASC').all() as { actor: string }[];
    return rows.map(r => r.actor);
  });

  app.get('/api/events/export.csv', async (req, reply) => {
    const { sql, args } = buildEventsQuery(req, true);
    const rows = db.prepare(sql).all(...args) as any[];
    const csv = toCsv(rows.map(r => ({
      id: r.id,
      time_utc: new Date(r.ts).toISOString(),
      host: r.host_name ?? r.host_id ?? '',
      category: r.category ?? '',
      actor: r.actor ?? '',
      type: r.type ?? '',
      target: r.target ?? '',
      message: r.message ?? '',
    })));

    const now = new Date().toISOString().slice(0, 10);
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="audit-events-${now}.csv"`)
      .header('cache-control', 'no-store')
      .send(csv);
  });

  /* ---- ports in use ---- */
  app.get('/api/ports', async req => {
    const q = req.query as any;
    const hostId = q?.hostId ? String(q.hostId) : null;
    const tag = q?.tag ? String(q.tag).toLowerCase() : null;

    // Docker hosts only (clusters are skipped)
    let hostSql = "SELECT id, name FROM hosts WHERE orchestrator != 'kubernetes'";
    const hostArgs: (string | number)[] = [];
    if (hostId) {
      hostSql += ' AND id = ?';
      hostArgs.push(hostId);
    }
    if (tag) {
      hostSql += ' AND EXISTS (SELECT 1 FROM json_each(tags) j WHERE j.value = ?)';
      hostArgs.push(tag);
    }
    hostSql += ' ORDER BY name ASC';
    const hosts = db.prepare(hostSql).all(...hostArgs) as { id: string; name: string }[];
    const hostIds = hosts.map(h => h.id);

    if (hostIds.length === 0) {
      return { hosts: [], conflictCount: 0 };
    }

    const contSql = `
      SELECT c.id, c.host_id, h.name host_name, c.name, c.stack, c.state, c.port_map
      FROM containers c
      JOIN hosts h ON h.id = c.host_id
      WHERE c.host_id IN (${hostIds.map(() => '?').join(', ')})
    `;
    const contRows = db.prepare(contSql).all(...hostIds) as ContainerDbRow[];
    const portMapByHost = buildPortMap(contRows);

    let conflictCount = 0;
    const resultHosts = hosts.map(h => {
      const data = portMapByHost.get(h.id);
      const ports = data?.ports ?? [];
      const conflicts = findConflicts(h.id, ports);
      conflictCount += conflicts.length;
      return {
        hostId: h.id,
        hostName: h.name,
        ports,
        conflicts,
      };
    });

    return {
      hosts: resultHosts,
      conflictCount,
    };
  });

  /* ---- docker networks ---- */
  app.get('/api/networks', async req => {
    const q = req.query as any;
    const hostId = q?.hostId ? String(q.hostId) : null;
    const tag = q?.tag ? String(q.tag).toLowerCase() : null;

    // Docker hosts only (clusters are skipped, like the ports map)
    let hostSql = "SELECT id, name FROM hosts WHERE orchestrator != 'kubernetes'";
    const hostArgs: (string | number)[] = [];
    if (hostId) { hostSql += ' AND id = ?'; hostArgs.push(hostId); }
    if (tag) { hostSql += ' AND EXISTS (SELECT 1 FROM json_each(tags) j WHERE j.value = ?)'; hostArgs.push(tag); }
    hostSql += ' ORDER BY name ASC';
    const hosts = db.prepare(hostSql).all(...hostArgs) as { id: string; name: string }[];
    if (hosts.length === 0) return { hosts: [], networkCount: 0, unusedCount: 0 };

    const ids = hosts.map(h => h.id);
    const marks = ids.map(() => '?').join(', ');
    const netRows = db.prepare(`SELECT * FROM networks WHERE host_id IN (${marks})`).all(...ids) as any[];
    // Attachments come from the live container snapshot, not from the five-minute network scan, so a
    // stopped container shows up as detached straight away.
    const contRows = db.prepare(`SELECT id, host_id, name, stack, state, networks FROM containers WHERE host_id IN (${marks})`).all(...ids) as
      { id: string; host_id: string; name: string; stack: string | null; state: string; networks: string }[];

    const attached = new Map<string, { id: string; name: string; stack: string | null; state: string }[]>();
    for (const c of contRows) {
      let names: string[] = [];
      try { names = JSON.parse(c.networks) as string[]; } catch { names = []; }
      for (const n of names) {
        const key = `${c.host_id}/${n}`;
        const list = attached.get(key) ?? [];
        list.push({ id: c.id, name: c.name, stack: c.stack, state: c.state });
        attached.set(key, list);
      }
    }

    let networkCount = 0;
    let unusedCount = 0;
    const resultHosts = hosts.map(h => {
      const networks = netRows
        .filter(n => n.host_id === h.id)
        .map(n => {
          let subnets: { subnet: string; gateway: string | null }[] = [];
          try { subnets = JSON.parse(n.subnets) as typeof subnets; } catch { subnets = []; }
          const containers = (attached.get(`${h.id}/${n.name}`) ?? []).sort((a, b) => a.name.localeCompare(b.name));
          const isDefault = isDefaultNetwork(n.name);
          return {
            id: n.id, name: n.name, driver: n.driver, scope: n.scope, created: n.created,
            subnets, subnet: subnetLabel(subnets), gateway: gatewayLabel(subnets),
            internal: !!n.internal, attachable: !!n.attachable, ingress: !!n.ingress, ipv6: !!n.ipv6,
            composeProject: n.compose_project ?? null, isDefault,
            // host/none/bridge are Docker's own: they are shown, but never flagged as an orphan.
            unused: containers.length === 0 && !isDefault, containers, scannedAt: n.scanned_at,
          };
        })
        .sort((a, b) => Number(a.isDefault) - Number(b.isDefault) || a.name.localeCompare(b.name));
      networkCount += networks.length;
      unusedCount += networks.filter(n => n.unused).length;
      return { hostId: h.id, hostName: h.name, networks };
    });

    return { hosts: resultHosts, networkCount, unusedCount };
  });

  app.get('/api/ports/free', async req => {
    const q = req.query as any;
    if (!q?.hostId) bad('hostId is required');
    const host = getHost(db, String(q.hostId));
    if (!host || host.orchestrator === 'kubernetes') bad('Host not found', 404);

    const from = q?.from ? Number(q.from) : 8000;
    const proto = (q?.proto ? String(q.proto).toLowerCase() : 'tcp') as 'tcp' | 'udp' | 'sctp';
    const count = q?.count ? Number(q.count) : 5;

    const contRows = db.prepare(`
      SELECT c.id, c.host_id, h.name host_name, c.name, c.stack, c.state, c.port_map
      FROM containers c
      JOIN hosts h ON h.id = c.host_id
      WHERE c.host_id = ?
    `).all(host.id) as ContainerDbRow[];

    const map = buildPortMap(contRows);
    const ports = map.get(host.id)?.ports ?? [];

    try {
      const result = suggestFreePorts(ports, { from, proto, count });
      return result;
    } catch (e) {
      bad((e as Error).message);
    }
  });

  /* ---- settings ---- */
  const settingsView = () => {
    const a = loadAlerts(db);
    const w = getWebhook(db);
    return { slackConfigured: !!w, webhookHint: w ? `${w.slice(0, 27)}...${w.slice(-4)}` : null, digest: loadDigest(db), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, slackEnabled: a.slack, rules: a.rules, loopN: a.loopN, loopMin: a.loopMin, remindMin: a.remindMin, diskPct: a.diskPct, password: passwordInfo(db) };
  };
  app.get('/api/settings', async () => settingsView());

  /* ---- backup and restore ---- */
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');
  const sendFile = (reply: FastifyReply, file: string, name: string, cleanupDir?: string) => {
    const resolved = path.resolve(file);
    const roots = [config.dataDir, config.tmpDir].map(root => path.resolve(root));
    if (!roots.some(root => resolved === root || resolved.startsWith(`${root}${path.sep}`))) throw new ActionError('Invalid download path', 400);
    const stream = fs.createReadStream(resolved);
    if (cleanupDir) {
      const cleanup = () => fs.rmSync(cleanupDir, { recursive: true, force: true });
      stream.on('close', cleanup);
      stream.on('error', cleanup);
    }
    return reply.header('content-type', 'application/vnd.sqlite3').header('content-disposition', `attachment; filename="${name}"`).header('cache-control', 'no-store').send(stream);
  };
  app.get('/api/backup', async (req, reply) => {
    const dir = makeTempDir('cm-backup-');
    const tmp = path.join(dir, 'backup.sqlite');
    try { await writeBackup(db, tmp); }
    catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
    monitor.logEvent(null, 'action', 'database', `database backup downloaded by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    return sendFile(reply, tmp, `container-manager-${stamp()}.sqlite`, dir);
  });
  app.get('/api/backups', async () => ({ keep: KEEP_DAILY, files: listBackups(config.dataDir) }));
  app.get('/api/backups/:name', async (req, reply) => {
    const name = (req.params as { name: string }).name;
    if (!listBackups(config.dataDir).some(b => b.name === name)) return bad('not found', 404);
    monitor.logEvent(null, 'action', name, `daily backup downloaded by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    return sendFile(reply, path.join(backupDir(config.dataDir), name), name);
  });
  app.post('/api/restore', { bodyLimit: MAX_RESTORE_BYTES }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body)) return bad('Send the backup file as application/octet-stream.');
    // The restored database replaces this one, so this entry ends up in the pre-restore safety copy
    // rather than in the data the user gets back; the message says so instead of pretending otherwise.
    monitor.logEvent(null, 'action', 'database', `database restore requested by ${req.actor} (${viaOf(req.actor)}), ${req.body.length} bytes; entry kept in the safety copy`, { actor: req.actor, category: 'backup' });
    try {
      const r = await stageRestore(db, config.dataDir, req.body);
      app.log.warn(`database restore staged, restarting (safety copy ${r.safetyCopy})`);
      // Exit gracefully; the container's restart policy brings the app back on the restored database.
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 500).unref();
      return { ok: true, restarting: true, safetyCopy: r.safetyCopy };
    } catch (e) {
      if (e instanceof BackupError) return bad(e.message);
      throw e;
    }
  });
  app.put('/api/settings', async req => {
    const b = req.body as any;
    const a = loadAlerts(db);
    const num = (v: unknown, lo: number, hi: number, cur: number) => (v === undefined ? cur : Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : bad(`Value out of range (${lo}-${hi})`));
    a.loopN = num(b.loopN, 2, 50, a.loopN); a.loopMin = num(b.loopMin, 1, 120, a.loopMin); a.remindMin = num(b.remindMin, 0, 1440, a.remindMin); a.diskPct = num(b.diskPct, 50, 99, a.diskPct);
    if (typeof b.slackEnabled === 'boolean') a.slack = b.slackEnabled;
    if (b.rules && typeof b.rules === 'object') for (const k of Object.keys(a.rules) as (keyof typeof a.rules)[]) if (typeof b.rules[k] === 'boolean') a.rules[k] = b.rules[k];
    if (typeof b.slackWebhook === 'string' && b.slackWebhook.trim()) {
      if (!validWebhook(b.slackWebhook.trim())) bad('Webhook must be an https://hooks.slack.com URL.');
      setWebhook(db, b.slackWebhook.trim());
    }
    if (b.digest && typeof b.digest === 'object') {
      const dg = loadDigest(db);
      if (typeof b.digest.enabled === 'boolean') dg.enabled = b.digest.enabled;
      if (b.digest.hour !== undefined) dg.hour = Number.isInteger(b.digest.hour) && b.digest.hour >= 0 && b.digest.hour <= 23 ? b.digest.hour : bad('Digest hour must be 0-23');
      saveDigest(db, dg);
    }
    saveAlerts(db, a);
    monitor.schedule(500);
    monitor.logEvent(null, 'action', 'alerts', `alert settings changed by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    return settingsView();
  });
  app.post('/api/settings/slack-test', async () => {
    const r = await sendSlack(db, { color: 'good', title: 'Container Manager: test message', fields: [{ title: 'Status', value: 'Slack alerts are working', short: true }] });
    if (!r.ok) bad(r.error ?? 'Slack send failed', 502);
    return { ok: true };
  });

  app.post('/api/updates/digest', async () => {
    const r = await sendDigest(db);
    if (r.count && !r.sent) bad(r.error ?? 'Slack send failed', 502);
    return r;
  });

  /* ---- extra webhooks ---- */
  // defaultTemplate comes from the server so the browser shows the same starting point it will store.
  const webhookView = () => ({ max: MAX_WEBHOOKS, formats: FORMATS, defaultTemplate: DEFAULT_TEMPLATE, items: loadWebhooks(db).map(serializeWebhook) });
  app.get('/api/webhooks', async () => webhookView());
  const webhookInput = (b: any): WebhookInput => ({
    name: typeof b?.name === 'string' ? b.name : '',
    url: typeof b?.url === 'string' ? b.url : undefined,
    headers: typeof b?.headers === 'string' ? b.headers : undefined,
    format: FORMATS.includes(b?.format) ? b.format : 'custom',
    template: typeof b?.template === 'string' ? b.template : '',
    rules: Array.isArray(b?.rules) ? b.rules : [],
    digest: b?.digest === true,
    enabled: b?.enabled !== false,
  });
  app.post('/api/webhooks', async (req, reply) => {
    try {
      const row = createWebhook(db, webhookInput(req.body));
      monitor.logEvent(null, 'action', row.name, `webhook ${row.name} created by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'webhook' });
      return reply.code(201).send(serializeWebhook(row));
    } catch (e) {
      if (e instanceof WebhookError) return bad(e.message);
      throw e;
    }
  });
  app.put('/api/webhooks/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    try {
      const row = updateWebhook(db, id, webhookInput(req.body));
      monitor.logEvent(null, 'action', row.name, `webhook ${row.name} changed by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'webhook' });
      return serializeWebhook(row);
    } catch (e) {
      if (e instanceof WebhookError) return reply.code(e.message === 'Webhook not found' ? 404 : 400).send({ error: e.message });
      throw e;
    }
  });
  app.delete('/api/webhooks/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const row = getWebhookRow(db, id);
    if (!row) return bad('Webhook not found', 404);
    deleteWebhook(db, id);
    monitor.logEvent(null, 'action', row.name, `webhook ${row.name} removed by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'webhook' });
    return { ok: true };
  });
  app.post('/api/webhooks/:id/test', async (req, reply) => {
    const row = getWebhookRow(db, (req.params as { id: string }).id);
    if (!row) return bad('Webhook not found', 404);
    const r = await sendWebhook(db, row, sampleEvent());
    if (!r.ok) return reply.code(502).send({ error: r.error ?? `Webhook responded ${r.status}` });
    return { ok: true, status: r.status };
  });

  /* ---- registry credentials (used for update checks only) ---- */
  const scopeOf = (v: unknown): string => { try { return normalizeScope(v); } catch (e) { return bad((e as Error).message); } };
  const credKey = (registry: string, scope: string) => (scope ? `${registry}/${scope}` : registry);
  /** An answer cached for an image under this registry (and scope) may change once its login does. */
  const dropRegistryCache = (registry: string, scope: string) => {
    const prefix = credKey(registry, scope);
    db.prepare("DELETE FROM registry_cache WHERE substr(key, 1, ?) = ? AND substr(key, ?, 1) IN ('/', ':')").run(prefix.length, prefix, prefix.length + 1);
  };
  app.get('/api/registries', async () => (db.prepare('SELECT registry, scope, username, updated_at FROM registry_creds ORDER BY registry, scope').all() as any[])
    .map(r => ({ registry: r.registry, scope: r.scope, username: r.username, updatedAt: r.updated_at })));
  app.put('/api/registries', async req => {
    const b = req.body as any;
    const registry = normalizeRegistry(String(b?.registry ?? ''));
    const scope = scopeOf(b?.scope);
    const username = String(b?.username ?? '').trim();
    if (!/^[a-z0-9.-]+(:[0-9]{1,5})?$/.test(registry)) bad('Invalid registry host (for example ghcr.io or docker.io).');
    if (!username || username.length > 200) bad('Username is required.');
    const existing = db.prepare('SELECT secret_enc FROM registry_creds WHERE registry = ? AND scope = ?').get(registry, scope) as { secret_enc: string } | undefined;
    const password = typeof b?.password === 'string' ? b.password : '';
    if (!password && !existing) bad('Password or token is required.');
    if (password) {
      try { await testCreds(registry, { username, password }); }
      catch (e) { bad(`Credentials not saved: ${e instanceof RegistryError ? e.message : (e as Error).message.slice(0, 120)}`, 400); }
    }
    db.prepare('INSERT INTO registry_creds(registry, scope, username, secret_enc, updated_at) VALUES(?,?,?,?,?) ON CONFLICT(registry, scope) DO UPDATE SET username = excluded.username, secret_enc = excluded.secret_enc, updated_at = excluded.updated_at')
      .run(registry, scope, username, password ? encrypt(password) : existing!.secret_enc, Date.now());
    dropRegistryCache(registry, scope);
    monitor.logEvent(null, 'action', credKey(registry, scope), `registry credentials ${password ? 'set' : 'updated'} by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    bus.changed();
    return { ok: true, registry, scope };
  });
  /** Re-verify a saved credential against its registry without changing anything. `?scope=` picks one of several logins. */
  app.post('/api/registries/:registry/test', async req => {
    const registry = normalizeRegistry(decodeURIComponent((req.params as any).registry));
    if (!/^[a-z0-9.-]+(:[0-9]{1,5})?$/.test(registry)) bad('Invalid registry host.');
    const scope = scopeOf((req.query as any)?.scope);
    const row = db.prepare('SELECT registry, username, secret_enc FROM registry_creds WHERE registry = ? AND scope = ?').get(registry, scope) as { registry: string; username: string; secret_enc: string } | undefined;
    if (!row) bad('Registry not found', 404);
    let password: string;
    try { password = decrypt(row!.secret_enc); } catch { return bad('The stored credentials cannot be decrypted with this installation\'s key. Enter them again.', 400); }
    try { await testCreds(row!.registry, { username: row!.username, password }); }
    catch (e) { bad(`Credentials rejected: ${e instanceof RegistryError ? e.message : (e as Error).message.slice(0, 120)}`, 400); }
    return { ok: true, registry, scope };
  });
  app.delete('/api/registries/:registry', async req => {
    const registry = normalizeRegistry(decodeURIComponent((req.params as any).registry));
    const scope = scopeOf((req.query as any)?.scope);
    if (!db.prepare('DELETE FROM registry_creds WHERE registry = ? AND scope = ?').run(registry, scope).changes) bad('Registry not found', 404);
    dropRegistryCache(registry, scope);
    monitor.logEvent(null, 'action', credKey(registry, scope), `registry credentials removed by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    bus.changed();
    return { ok: true };
  });

  /* ---- mutes / maintenance windows ---- */
  app.get('/api/mutes', async () => listMutes(db));
  app.post('/api/mutes', async req => {
    const b = req.body as any;
    const scope = b?.scope as MuteScope;
    if (!['host', 'stack', 'container'].includes(scope)) bad('Scope must be host, stack or container.');
    const host = getHost(db, String(b?.hostId ?? ''));
    if (!host) bad('Host not found', 404);
    const target = scope === 'host' ? null : String(b?.target ?? '');
    if (scope !== 'host' && !SAFE_NAME_RE.test(target!)) bad('Invalid target name.');
    const minutes = Number(b?.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) bad('Duration must be 1 to 10080 minutes (7 days).');
    const startsAt = b?.startsAt === undefined ? Date.now() : Number(b.startsAt);
    if (!Number.isFinite(startsAt) || startsAt < Date.now() - 60000 || startsAt > Date.now() + 30 * 86400000) bad('Start time must be within the next 30 days.');
    const reason = String(b?.reason ?? '').trim().slice(0, 200);
    const id = addMute(db, { scope, hostId: host!.id, target, reason, startsAt, endsAt: startsAt + minutes * 60000 });
    monitor.logEvent(host!.id, 'mute', target ?? host!.name, `${scope} muted for ${minutes} min${reason ? `: ${reason}` : ''}`, {
      actor: req.actor,
      category: 'mute',
    });
    monitor.schedule(500); bus.changed('incidents');
    return { id };
  });
  app.delete('/api/mutes/:id', async req => {
    const m = removeMute(db, Number((req.params as any).id));
    if (!m) bad('Mute not found', 404);
    monitor.logEvent(m!.hostId, 'unmute', m!.target ?? m!.hostName ?? '', `${m!.scope} mute removed`, {
      actor: req.actor,
      category: 'mute',
    });
    monitor.schedule(500); bus.changed('incidents');
    return { ok: true };
  });

  /* ---- entity tags ---- */
  app.put('/api/tags', async req => {
    const b = req.body as any;
    const kind = String(b?.kind ?? '');
    if (!(ENTITY_TAG_KINDS as readonly string[]).includes(kind)) bad(`kind must be one of: ${ENTITY_TAG_KINDS.join(', ')}`);
    const id = typeof b?.id === 'string' ? b.id.trim() : '';
    if (!validEntityTagId(kind as EntityTagKind, id)) bad('Invalid tag target.');
    let tags: string[];
    try { tags = normalizeTags(b?.tags); } catch (e) { return bad((e as Error).message); }
    const saved = setEntityTags(db, kind as EntityTagKind, id, tags);
    const info = entityTagTarget(db, kind as EntityTagKind, id);
    monitor.logEvent(info.hostId, 'action', info.target, `tags updated for ${info.label} by ${req.actor} (${viaOf(req.actor)}): ${saved.length ? saved.join(', ') : 'none'}`, {
      actor: req.actor,
      category: 'edit',
    });
    bus.changed();
    return { kind, id, tags: saved };
  });

  /* ---- notes ---- */
  app.get('/api/notes', async req => {
    const q = req.query as any;
    return markOrphans(db, listNotes(db, { scope: q?.scope, targetId: q?.targetId, q: q?.q }));
  });
  const noteHostId = (scope: string, targetId: string | null | undefined): string | null => {
    if (!targetId) return null;
    const id = scope === 'host' ? targetId : targetId.split('/')[0];
    return id && db.prepare('SELECT 1 FROM hosts WHERE id = ?').get(id) ? id : null;
  };
  app.post('/api/notes', async (req, reply) => {
    const b = req.body as any;
    const err = checkNote({ ...b, scope: b?.scope ?? 'global' }, true);
    if (err) return bad(err);
    const note = createNote(db, {
      scope: b.scope || 'global',
      targetId: b.targetId,
      title: b.title,
      content: b.content,
      tags: b.tags,
      pinned: b.pinned,
    });
    monitor.logEvent(noteHostId(note.scope, note.targetId), 'action', note.title, `note created by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    bus.changed('notes');
    return note;
  });
  app.get('/api/notes/:id', async (req, reply) => {
    const note = getNote(db, (req.params as any).id);
    if (!note) return bad('Note not found', 404);
    return markOrphans(db, [note])[0];
  });
  app.put('/api/notes/:id', async (req, reply) => {
    const b = req.body as any;
    const err = checkNote(b ?? {}, false);
    if (err) return bad(err);
    const note = updateNote(db, (req.params as any).id, {
      title: b?.title,
      content: b?.content,
      tags: b?.tags,
      pinned: b?.pinned,
      scope: b?.scope,
      targetId: b?.targetId,
    });
    if (!note) return bad('Note not found', 404);
    monitor.logEvent(noteHostId(note.scope, note.targetId), 'action', note.title, `note edited by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    bus.changed('notes');
    return note;
  });
  app.delete('/api/notes/:id', async (req, reply) => {
    const existing = getNote(db, (req.params as any).id);
    const ok = deleteNote(db, (req.params as any).id);
    if (!ok) return bad('Note not found', 404);
    if (existing) monitor.logEvent(noteHostId(existing.scope, existing.targetId), 'action', existing.title, `note deleted by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'edit' });
    bus.changed('notes');
    return { ok: true };
  });

  recoverInterruptedRuns(db);
  recoverInterruptedAutomationRuns(db);
  pruneAutomationRuns(db);
  const backupTimer = setInterval(() => {
    if (closing) return;
    void backupSchedulerTick(db, pool, jobs, monitor, new Date(), selfGuard).catch(e => app.log.warn(`backup scheduler: ${(e as Error).message}`));
  }, 60_000);
  backupTimer.unref();
  const automationTimer = setInterval(() => {
    if (closing) return;
    try { automationEngine.tick(); } catch (e) { app.log.warn(`automation scheduler: ${(e as Error).message}`); }
  }, 60_000);
  automationTimer.unref();
  app.addHook('onClose', async () => {
    if (updateCheckTimer) clearInterval(updateCheckTimer);
    clearInterval(backupTimer);
    clearInterval(automationTimer);
    clearInterval(importSweepTimer);
    backupImports.clear();
    await drainWithin(Promise.all([jobs.drain(), onboardJobs.drain(), automationEngine.drain()]));
  });

  /* ---- backups (stack/container/volume snapshots, plans, runs, targets) ---- */
  const backupSourceExists = (src: { kind: string; hostId: string; name: string }): boolean => {
    if (src.kind === 'stack') return !!db.prepare('SELECT 1 FROM containers WHERE host_id = ? AND stack = ?').get(src.hostId, src.name);
    if (src.kind === 'container') return !!db.prepare('SELECT 1 FROM containers WHERE host_id = ? AND name = ?').get(src.hostId, src.name);
    const rows = db.prepare('SELECT volumes FROM containers WHERE host_id = ?').all(src.hostId) as { volumes: string }[];
    return rows.some(r => { try { return (JSON.parse(r.volumes) as string[]).some(v => v.split(':')[0] === src.name); } catch { return false; } });
  };
  app.get('/api/backups/overview', async () => backupOverview(db));
  app.get('/api/backups/inspect', async req => {
    const q = req.query as any;
    const v = validateSource({ kind: q.kind, hostId: q.hostId, name: q.name });
    if (!v.source) bad(v.problem ?? 'Invalid source');
    return inspectSource(db, pool, v.source!);
  });
  app.post('/api/backups/run', async (req, reply) => {
    const b = req.body as any;
    const v = validateSource({ kind: b?.kind, hostId: b?.hostId, name: b?.name });
    if (!v.source) bad(v.problem ?? 'Invalid source');
    const src = v.source!;
    const host = getHost(db, src.hostId);
    if (!host) bad('Host not found', 404);
    if (!backupSourceExists(src)) bad('That backup source was not found on the host.', 404);
    const opt = validateOptions(b?.options);
    if (opt.problem) bad(opt.problem);
    const targetId = b?.targetId ? String(b.targetId) : getDefaultTarget(db, host.id)?.id ?? '';
    const target = getTargetRow(db, targetId);
    if (!target) bad('Pick a backup target first.');
    if (!targetCompatibleWithHost(target!, host.id)) bad('This local folder target belongs to a different host. Pick another target.');
    const keyId = b?.keyId ? String(b.keyId) : null;
    if (keyId && !getKeyRow(db, keyId)) bad('Backup key not found', 404);
    let started: { jobId: string; runId: string };
    try {
      started = startManualBackup(db, pool, jobs, monitor, { source: src, options: opt.options, targetId: target!.id, keyId, actor: req.actor, hostName: host.name, selfGuard });
    } catch (e) {
      if (e instanceof ActionError) return reply.code(e.status).send({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      throw e;
    }
    monitor.logEvent(host.id, 'action', src.name, `backup of ${src.kind} "${src.name}" started by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return reply.code(202).send({ ok: true, ...started });
  });
  app.get('/api/backups/snapshots', async req => {
    const q = req.query as any;
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 500));
    const rows = listSnapshotRows(db, { hostId: q.hostId, kind: q.kind, name: q.name, targetId: q.targetId, planId: q.planId, q: q.q });
    const snapTags = tagsByKind(db, 'backup_snapshot');
    return annotateSnapshotRetention(db, rows.slice(0, limit)).map(r => serializeSnapshot(r, snapTags.get(r.id) ?? []));
  });
  async function fetchSnapshotPlain(id: string): Promise<{ row: any; file: string; dir: string; checksum: string }> {
    const row = db.prepare('SELECT * FROM backup_snapshots WHERE id = ?').get(id) as any;
    if (!row) bad('Backup snapshot not found', 404);
    if (!OBJECT_KEY_RE.test(String(row.object_key ?? ''))) bad('Invalid snapshot object key', 500);
    const target = getTargetRow(db, row.target_id);
    if (!target) bad('The target for this backup no longer exists.', 404);
    const dir = makeTempDir('cm-bk-dl-');
    const stored = path.join(dir, path.posix.basename(row.object_key));
    try {
      await downloadObjectToFile(db, pool, target, row.object_key, stored);
      let plain = stored;
      if (row.key_id) {
        const key = getKeyRow(db, row.key_id);
        if (!key) throw new Error('The backup key for this snapshot no longer exists.');
        plain = path.join(dir, 'archive.tar.gz');
        await decryptFile(stored, plain, keyMaterialById(db, key.id));
      }
      const checksum = await sha256File(plain);
      if (row.checksum && checksum !== row.checksum) throw new Error('The snapshot checksum does not match the recorded SHA-256.');
      return { row, file: plain, dir, checksum };
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      bad(`Could not read the snapshot: ${(e as Error).message.slice(0, 180)}`, 400);
    }
  }
  app.get('/api/backups/snapshots/:id/download', async (req, reply) => {
    const id = (req.params as any).id as string;
    const got = await fetchSnapshotPlain(id);
    const cleanup = () => { try { fs.rmSync(got.dir, { recursive: true, force: true }); } catch { /* ignore */ } };
    reply.raw.on('close', cleanup);
    reply.raw.on('finish', cleanup);
    monitor.logEvent(got.row.host_id, 'action', got.row.source_name, `backup snapshot ${got.row.source_name} downloaded by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    const name = path.posix.basename(got.row.object_key).replace(/\.cmenc$/, '');
    reply.header('Content-Type', 'application/gzip').header('Content-Length', fs.statSync(got.file).size).header('Content-Disposition', `attachment; filename="${name}"`).header('Cache-Control', 'no-store');
    return reply.send(fs.createReadStream(got.file));
  });
  app.post('/api/backups/snapshots/:id/verify', async (req, reply) => {
    const id = (req.params as any).id as string;
    const row = db.prepare('SELECT * FROM backup_snapshots WHERE id = ?').get(id) as any;
    if (!row) bad('Backup snapshot not found', 404);
    try {
      const got = await fetchSnapshotPlain(id);
      fs.rmSync(got.dir, { recursive: true, force: true });
      db.prepare('UPDATE backup_snapshots SET verified_at = ?, verify_error = NULL WHERE id = ?').run(Date.now(), id);
      monitor.logEvent(row.host_id, 'action', row.source_name, `backup snapshot ${row.source_name} verified by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
      bus.changed('backups');
      return { ok: true, checksum: got.checksum };
    } catch (e) {
      const msg = (e as Error).message.slice(0, 200);
      db.prepare('UPDATE backup_snapshots SET verified_at = NULL, verify_error = ? WHERE id = ?').run(msg, id);
      bus.changed('backups');
      return reply.code(400).send({ error: msg });
    }
  });
  app.post('/api/backups/snapshots/:id/restore', async (req, reply) => {
    const id = (req.params as any).id as string;
    const row = db.prepare('SELECT * FROM backup_snapshots WHERE id = ?').get(id) as any;
    if (!row) bad('Backup snapshot not found', 404);
    const b = req.body as any;
    const host = getHost(db, String(b?.hostId ?? ''));
    if (!host) bad('Destination Docker host not found.', 404);
    if (host.orchestrator === 'kubernetes' || host.conn_type === 'kubeconfig') bad('Restore needs a Docker host reached over SSH.');
    if (row.source_kind === 'container') bad('Automatic restore is available for stack and volume snapshots; restore a container snapshot manually from its archive.');
    const dir = typeof b?.dir === 'string' ? b.dir.trim() : undefined;
    if (dir && dir.length > 400) bad('Restore folder is too long.');
    const selfProblem = restoreSelfProblem(db, selfGuard, row, host.id, dir);
    if (selfProblem) {
      monitor.logEvent(host.id, 'action-failed', row.source_name, `restore by ${req.actor} (${viaOf(req.actor)}) blocked: ${selfProblem}`.slice(0, 300), { actor: req.actor, category: 'backup' });
      throw new ActionError(selfProblem, 409, SELF_GUARD_CODE);
    }
    const job = jobs.start(`Restore ${row.source_name} to ${host.name}`, ['Reading the snapshot manifest', 'Uploading the snapshot to the destination host', 'Restoring the stack folder', 'Restoring volumes and bind mounts', 'Starting the restored stack', 'Restoring databases', 'Refreshing host state'], p => executeRestore(db, pool, poller, monitor, { snapshotId: id, hostId: host.id, dir, replace: b?.replace === true, actor: req.actor, p, selfGuard }).then(r => {
      bus.changed('backups');
      return r.warnings.length ? `${r.message}. Warnings: ${r.warnings.join(' · ')}` : r.message;
    }));
    monitor.logEvent(host.id, 'action', row.source_name, `restore from snapshot ${row.source_name} started by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    return reply.code(202).send({ ok: true, jobId: job.id });
  });
  app.post('/api/backups/import', async (req, reply) => {
    const b = req.body as any;
    const target = getTargetRow(db, String(b?.targetId ?? ''));
    if (!target) bad('Backup target not found', 404);
    const originalName = String(b?.filename ?? 'snapshot.tar.gz');
    if (!/\.(tar\.gz|tgz)$/i.test(originalName)) bad('Upload a .tar.gz snapshot archive.');
    const session = backupImports.create(target.id, req.actor);
    return reply.code(201).send({ importId: session.id, chunkSize: IMPORT_CHUNK_BYTES });
  });
  app.put('/api/backups/import/:id', { bodyLimit: IMPORT_CHUNK_BYTES }, async (req, reply) => {
    const id = (req.params as any).id;
    const state = backupImports.get(id);
    if (!state) bad('Import not found or expired', 404);
    const offset = Number((req.query as any)?.offset);
    if (!Number.isInteger(offset) || offset !== state.offset) bad('Import offset mismatch', 400);
    const body = req.body;
    if (!Buffer.isBuffer(body) || !body.length) bad('Send the file chunk as application/octet-stream.');
    if (state.offset + body.length > 5 * 1024 * 1024 * 1024) bad('Snapshot is larger than 5 GB.');
    await fs.promises.appendFile(state.file, body);
    state.offset += body.length;
    state.updatedAt = Date.now();
    return { ok: true, received: state.offset };
  });
  app.post('/api/backups/import/:id/finish', async (req, reply) => {
    const id = (req.params as any).id;
    const state = backupImports.get(id);
    if (!state) bad('Import not found or expired', 404);
    if (!state.offset) { backupImports.remove(id); bad('No data was uploaded.'); }
    try {
      const r = await importArchive(db, pool, { file: state.file, targetId: state.targetId, originalName: 'snapshot.tar.gz', actor: state.actor });
      monitor.logEvent(null, 'action', 'snapshot', `snapshot imported by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
      bus.changed('backups');
      return reply.code(201).send({ ok: true, ...r });
    } finally {
      backupImports.remove(id);
    }
  });
  app.delete('/api/backups/snapshots/:id', async req => {
    const id = (req.params as any).id as string;
    const row = db.prepare('SELECT * FROM backup_snapshots WHERE id = ?').get(id) as any;
    if (!row) bad('Backup snapshot not found', 404);
    const target = getTargetRow(db, row.target_id);
    if (target) await removeObject(db, pool, target, row.object_key).catch(e => { throw new ActionError(`Could not delete the snapshot: ${(e as Error).message.slice(0, 160)}`, 400); });
    db.prepare('DELETE FROM backup_snapshots WHERE id = ?').run(id);
    deleteEntityTag(db, 'backup_snapshot', id);
    monitor.logEvent(row.host_id, 'action', row.source_name, `backup snapshot ${row.source_name} deleted by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return { ok: true };
  });
  app.get('/api/backups/plans', async () => listPlanRows(db).map(row => serializePlan(db, row)));
  app.post('/api/backups/plans', async (req, reply) => {
    const b = req.body as any;
    let tags: string[] | undefined;
    if (b && Object.prototype.hasOwnProperty.call(b, 'tags')) { try { tags = normalizeTags(b.tags); } catch (e) { return bad((e as Error).message); } }
    const parsed = parsePlanInput(db, b);
    if (parsed.problem) bad(parsed.problem);
    const row = createPlanRow(db, parsed.data!, req.actor);
    if (tags !== undefined) setEntityTags(db, 'backup_plan', row.id, tags);
    monitor.logEvent(null, 'action', row.name, `backup plan "${row.name}" created by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return reply.code(201).send(serializePlan(db, row));
  });
  app.put('/api/backups/plans/:id', async req => {
    const existing = getPlanRow(db, (req.params as any).id);
    if (!existing) bad('Backup plan not found', 404);
    const b = req.body as any;
    let tags: string[] | undefined;
    if (b && Object.prototype.hasOwnProperty.call(b, 'tags')) { try { tags = normalizeTags(b.tags); } catch (e) { return bad((e as Error).message); } }
    const parsed = parsePlanInput(db, b, existing);
    if (parsed.problem) bad(parsed.problem);
    const row = updatePlanRow(db, existing!, parsed.data!);
    if (tags !== undefined) setEntityTags(db, 'backup_plan', row.id, tags);
    monitor.logEvent(null, 'action', row.name, `backup plan "${row.name}" edited by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return serializePlan(db, row);
  });
  app.delete('/api/backups/plans/:id', async req => {
    const existing = getPlanRow(db, (req.params as any).id);
    if (!existing) bad('Backup plan not found', 404);
    db.prepare('DELETE FROM backup_plans WHERE id = ?').run(existing!.id);
    deleteEntityTag(db, 'backup_plan', existing!.id);
    monitor.logEvent(null, 'action', existing!.name, `backup plan "${existing!.name}" deleted by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return { ok: true };
  });
  app.post('/api/backups/plans/:id/run', async (req, reply) => {
    const existing = getPlanRow(db, (req.params as any).id);
    if (!existing) bad('Backup plan not found', 404);
    let started: { jobId: string; runId: string };
    try { started = startPlanRun(db, pool, jobs, monitor, existing!.id, 'manual', req.actor, selfGuard); }
    catch (e) { if (e instanceof ActionError) return reply.code(e.status).send({ error: e.message, ...(e.code ? { code: e.code } : {}) }); throw e; }
    monitor.logEvent(null, 'action', existing!.name, `backup plan "${existing!.name}" started by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return reply.code(202).send({ ok: true, ...started });
  });
  app.get('/api/backups/runs', async req => {
    const limit = Math.min(500, Math.max(1, Number((req.query as any).limit) || 100));
    return listRuns(db, limit);
  });
  app.get('/api/backups/runs/:id', async req => {
    const row = db.prepare(`SELECT r.*, p.name plan_name, t.name target_name FROM backup_runs r LEFT JOIN backup_plans p ON p.id = r.plan_id LEFT JOIN backup_targets t ON t.id = r.target_id WHERE r.id = ?`).get((req.params as any).id) as any;
    if (!row) bad('Backup run not found', 404);
    return serializeRun(row);
  });
  app.get('/api/backups/keys', async () => listKeyRows(db).map(row => serializeKey(db, row)));
  app.post('/api/backups/keys', async (req, reply) => {
    const b = req.body as any;
    try {
      const row = createKey(db, String(b?.name ?? ''));
      monitor.logEvent(null, 'action', row.name, `backup key "${row.name}" created by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
      bus.changed('backups');
      return reply.code(201).send(serializeKey(db, row));
    } catch (e) { bad((e as Error).message); }
  });
  app.delete('/api/backups/keys/:id', async req => {
    const row = getKeyRow(db, (req.params as any).id);
    if (!row) bad('Backup key not found', 404);
    const use = keyInUse(db, row.id);
    if (use.plans || use.snapshots) bad(`Key is still used by ${use.plans} plan(s) and ${use.snapshots} snapshot(s).`, 400);
    deleteKey(db, row.id);
    monitor.logEvent(null, 'action', row.name, `backup key "${row.name}" deleted by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return { ok: true };
  });
  app.get('/api/backups/targets', async () => listTargetRows(db).map(row => serializeTarget(row, db)));
  app.post('/api/backups/targets', async (req, reply) => {
    const b = req.body as any;
    let tags: string[] | undefined;
    if (b && Object.prototype.hasOwnProperty.call(b, 'tags')) { try { tags = normalizeTags(b.tags); } catch (e) { return bad((e as Error).message); } }
    const parsed = parseTargetInput(db, b);
    if (parsed.problem) bad(parsed.problem);
    const row = createTarget(db, parsed.data!);
    if (tags !== undefined) setEntityTags(db, 'backup_target', row.id, tags);
    monitor.logEvent(null, 'action', row.name, `backup target "${row.name}" added by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return reply.code(201).send(serializeTarget(row, db));
  });
  app.put('/api/backups/targets/:id', async req => {
    const existing = getTargetRow(db, (req.params as any).id);
    if (!existing) bad('Backup target not found', 404);
    // An edit form leaves secrets blank to keep the saved one.
    const body = { ...(req.body as any) };
    let tags: string[] | undefined;
    if (Object.prototype.hasOwnProperty.call(body, 'tags')) { try { tags = normalizeTags(body.tags); } catch (e) { return bad((e as Error).message); } }
    if (existing!.kind === 'sftp' && body.authMethod === undefined) body.authMethod = JSON.parse(existing!.config || '{}').authMethod;
    const parsed = parseTargetInput(db, body, existing);
    if (parsed.problem) bad(parsed.problem);
    const row = updateTarget(db, existing!.id, parsed.data!);
    if (tags !== undefined) setEntityTags(db, 'backup_target', row.id, tags);
    monitor.logEvent(null, 'action', row.name, `backup target "${row.name}" edited by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return serializeTarget(row, db);
  });
  app.delete('/api/backups/targets/:id', async req => {
    const existing = getTargetRow(db, (req.params as any).id);
    if (!existing) bad('Backup target not found', 404);
    const plan = db.prepare('SELECT name FROM backup_plans WHERE target_id = ? LIMIT 1').get(existing!.id) as { name: string } | undefined;
    if (plan) bad(`Target is used by plan "${plan.name}". Change or delete that plan first.`, 400);
    const snap = db.prepare('SELECT 1 FROM backup_snapshots WHERE target_id = ? LIMIT 1').get(existing!.id);
    if (snap) bad('Target still has backups. Delete those snapshots first.', 400);
    deleteTargetRow(db, existing!.id);
    deleteEntityTag(db, 'backup_target', existing!.id);
    if (existing!.is_default) {
      const next = db.prepare('SELECT id FROM backup_targets ORDER BY name LIMIT 1').get() as { id: string } | undefined;
      if (next) db.prepare('UPDATE backup_targets SET is_default = 1 WHERE id = ?').run(next.id);
    }
    monitor.logEvent(null, 'action', existing!.name, `backup target "${existing!.name}" deleted by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'backup' });
    bus.changed('backups');
    return { ok: true };
  });
  app.post('/api/backups/targets/:id/test', async req => {
    const existing = getTargetRow(db, (req.params as any).id);
    if (!existing) bad('Backup target not found', 404);
    try {
      const r = await testTarget(db, pool, existing!);
      bus.changed('backups');
      return r;
    } catch (e) {
      bus.changed('backups');
      bad(`Target test failed: ${(e as Error).message.slice(0, 220)}`, 400);
    }
  });

  /* ---- automations (schedule triggers) ---- */
  app.get('/api/automations', async () => listAutomationRows(db).map(row => serializeAutomation(db, row)));
  app.post('/api/automations/preview', async req => {
    const r = previewAutomationSchedule((req.body as any)?.schedule, new Date());
    if (!r.ok) bad(r.problem);
    return r;
  });
  app.post('/api/automations', async (req, reply) => {
    const parsed = parseAutomationInput(db, req.body, undefined, new Date(), selfGuard);
    if (parsed.problem) bad(parsed.problem);
    const row = createAutomationRow(db, parsed.data!, req.actor);
    monitor.logEvent(row.host_id, 'action', row.name, `automation "${row.name}" created by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'automation' });
    bus.changed('automations');
    return reply.code(201).send(serializeAutomation(db, row));
  });
  app.put('/api/automations/:id', async req => {
    const existing = getAutomationRow(db, (req.params as any).id);
    if (!existing) bad('Automation not found', 404);
    const parsed = parseAutomationInput(db, req.body, existing, new Date(), selfGuard);
    if (parsed.problem) bad(parsed.problem);
    const row = updateAutomationRow(db, existing.id, parsed.data!, Date.now());
    monitor.logEvent(row.host_id, 'action', row.name, `automation "${row.name}" edited by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'automation' });
    bus.changed('automations');
    return serializeAutomation(db, row);
  });
  app.delete('/api/automations/:id', async req => {
    const existing = getAutomationRow(db, (req.params as any).id);
    if (!existing) bad('Automation not found', 404);
    deleteAutomationRow(db, existing.id);
    monitor.logEvent(existing.host_id, 'action', existing.name, `automation "${existing.name}" deleted by ${req.actor} (${viaOf(req.actor)}); run history kept`, { actor: req.actor, category: 'automation' });
    bus.changed('automations');
    return { ok: true };
  });
  app.post('/api/automations/:id/run', async (req, reply) => {
    const existing = getAutomationRow(db, (req.params as any).id);
    if (!existing) bad('Automation not found', 404);
    let started: { jobId: string; runId: string };
    try { started = automationEngine.startManual(existing.id, req.actor); }
    catch (e) {
      if (e instanceof ActionError && e.code === SELF_GUARD_CODE) monitor.logEvent(existing.host_id, 'action-failed', existing.name, `automation "${existing.name}" run by ${req.actor} (${viaOf(req.actor)}) blocked: ${e.message}`.slice(0, 300), { actor: req.actor, category: 'automation' });
      throw e;
    }
    monitor.logEvent(existing.host_id, 'action', existing.name, `automation "${existing.name}" started by ${req.actor} (${viaOf(req.actor)})`, { actor: req.actor, category: 'automation' });
    bus.changed('automations');
    return reply.code(202).send({ ok: true, ...started });
  });
  app.get('/api/automations/runs', async req => {
    const q = parseRunQuery(req.query as any);
    if (q.problem) bad(q.problem);
    return listAutomationRuns(db, q);
  });

  /* ---- live updates ---- */
  app.get('/api/stream', async (req: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n\n');
    const on = (kind: string) => res.write(`event: changed\ndata: ${kind}\n\n`);
    bus.on('changed', on);
    const hb = setInterval(() => res.write(': hb\n\n'), 25000);
    const stop = () => { bus.off('changed', on); clearInterval(hb); };
    const untrack = trackLive(() => { stop(); try { res.end(); res.destroy(); } catch { /* ignore */ } });
    req.raw.on('close', () => { stop(); untrack(); });
  });
}
