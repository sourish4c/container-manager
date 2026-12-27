import type { DB } from './db.js';
import { recordBaseline, recordVersion } from './compose-history.js';
import * as dk from './docker.js';
import type { Monitor } from './monitor.js';
import type { Poller } from './poller.js';
import { getHost } from './poller.js';
import { buildPortMap, suggestFreePorts, type ContainerDbRow, type PortEntry } from './ports.js';
import {
  checkComposeText, checkStackName, classifyPorts, composeUp, composeValidate, declaredPorts,
  prepareCommands, rollbackCommand, STACKS_ROOT, stackFile, type PortState, type SnapshotEntry,
} from './stack-deploy.js';
import {
  buildCommand, buildPreview, checkForm, cloneCommand, contextDir, dirProbe, dockerfilePath, formDirs, hostDirs,
  isRepoCommand, mkdirCommand, parseDirProbe, parseMounts, parsePorts, pullCommand,
  runPreview, toCompose, validateBuild, type BuildForm, type ContainerForm,
} from './container-deploy.js';
import { ComposeError, parseStackFiles, readFiles, saveFile, type ComposeFile, type SaveMode, type SaveResult } from './compose.js';
import { DNS_RE, isKind, KINDS, KubeError, pinImagePatch, pinnedImage, RECREATING_OWNERS, rolloutState, templateContainers, updateStrategy } from './kube.js';
import { NO_PROGRESS, type Progress } from './jobs.js';
import { buildCreateArgs, extraNetworks, renderCreate, UnsupportedConfig } from './runargs.js';
import type { HostRow, SshPool, SshSession } from './ssh.js';
import { maskRepoUrl, redactLog, SAFE_NAME_RE, sleep, sq, stripTrailingSlashes, viaOf } from './util.js';
import {
  NOOP_SELF_GUARD, SELF_ACTION_MESSAGE, SELF_GUARD_CODE, isSelfContainerRow, nameCollisionProblem, type SelfGuard,
} from './self.js';
import { PULL_ATTEMPTS, RECREATE_STEP, servicesToRecreate, unknownFlag, upArgs, type MemberImage } from './stackargs.js';

export class ActionError extends Error {
  constructor(message: string, public status = 400, public code?: string) { super(message); }
}

interface CRow { id: string; host_id: string; container_id: string; name: string; image: string; image_id: string | null; service: string | null; stack: string | null; working_dir: string | null; config_files: string | null }

export class Actions {
  private busy = new Set<string>();
  constructor(private db: DB, private pool: SshPool, private poller: Poller, private monitor: Monitor, private selfGuard: SelfGuard = NOOP_SELF_GUARD) {}

  /** Refuse a mutation of this instance's own container/stack with one shared 409 code and audit event. */
  private selfBlocked(hostId: string, target: string, actor: string, action: string, category: 'power' | 'update' | 'edit' | 'backup' | 'cleanup', message = SELF_ACTION_MESSAGE): never {
    this.monitor.logEvent(hostId, 'action-failed', target, `${action} by ${actor} (${viaOf(actor)}) blocked: ${message}`.slice(0, 300), { actor, category });
    throw new ActionError(message, 409, SELF_GUARD_CODE);
  }

  private guardSelfContainer(c: CRow, action: string, actor: string, category: 'power' | 'update' | 'edit' | 'backup' | 'cleanup' = action === 'update' ? 'update' : action === 'edit' ? 'edit' : 'power'): void {
    if (isSelfContainerRow(this.selfGuard, c)) this.selfBlocked(c.host_id, c.name, actor, action, category);
  }

  private guardSelfStack(hostId: string, stack: string, members: CRow[], action: string, actor: string, category: 'power' | 'update' | 'edit' | 'backup' | 'cleanup' = action === 'update' || action === 'redeploy' ? (action === 'redeploy' ? 'edit' : 'update') : 'power'): void {
    if (members.some(m => isSelfContainerRow(this.selfGuard, m))) this.selfBlocked(hostId, stack, actor, action, category);
  }

  /** Route preflight helpers: async endpoints call these before starting a job so the caller receives 409, not 202. */
  assertContainerMutable(id: string, action: string, actor: string): CRow {
    const c = this.row(id);
    this.guardSelfContainer(c, action, actor);
    return c;
  }

  assertStackMutable(hostId: string, stack: string, action: string, actor: string): CRow[] {
    if (!SAFE_NAME_RE.test(stack)) throw new ActionError('Invalid stack name');
    const members = this.db.prepare('SELECT * FROM containers WHERE host_id = ? AND stack = ?').all(hostId, stack) as CRow[];
    if (!members.length) throw new ActionError('Stack not found', 404);
    this.guardSelfStack(hostId, stack, members, action, actor);
    return members;
  }

  assertComposeRedeployable(hostId: string, stack: string, actor: string): void {
    const members = this.assertStackMutable(hostId, stack, 'redeploy', actor);
    this.guardSelfStack(hostId, stack, members, 'redeploy', actor, 'edit');
  }

  assertCreateName(hostId: string, name: string, actor: string): void {
    const problem = nameCollisionProblem(this.db, this.selfGuard, hostId, name);
    if (!problem) return;
    this.selfBlocked(hostId, name, actor, 'create', 'edit', problem);
  }

  private row(id: string): CRow {
    const r = this.db.prepare('SELECT * FROM containers WHERE id = ?').get(id) as CRow | undefined;
    if (!r) throw new ActionError('Container not found (it may have been recreated; refresh).', 404);
    return r;
  }

  private session(hostId: string): { h: HostRow; s: SshSession } {
    const h = getHost(this.db, hostId);
    if (!h) throw new ActionError('Host not found', 404);
    if (h.status === 'offline') throw new ActionError('Host is offline', 409);
    if (h.orchestrator !== 'docker') throw new ActionError(`Host runs ${h.orchestrator}; management is not supported in v1`, 409);
    return { h, s: this.pool.get(h) };
  }

  private async exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.exclusiveMany([key], fn);
  }

  /** Reserve every lock a target touches before the first await, in a stable order so stack/member actions cannot deadlock or overlap. */
  private async exclusiveMany<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)].sort();
    if (unique.some(k => this.busy.has(k))) throw new ActionError('Another action is already running for this target', 409);
    unique.forEach(k => this.busy.add(k));
    try { return await fn(); } finally { for (const k of unique) this.busy.delete(k); }
  }

  /** A container action and a stack action on a member share both keys, so a stack action cannot race its own member. */
  private containerLocks(c: Pick<CRow, 'id' | 'host_id' | 'stack'>): string[] {
    return c.stack ? [`c:${c.id}`, `s:${c.host_id}:${c.stack}`] : [`c:${c.id}`];
  }

  private setManual(hostId: string, name: string, v: 0 | 1): void {
    this.db.prepare('UPDATE containers SET manual_stop = ? WHERE host_id = ? AND name = ?').run(v, hostId, name);
  }

  async container(id: string, action: 'start' | 'stop' | 'restart' | 'update', actor: string, p: Progress = NO_PROGRESS): Promise<string> {
    const c = this.row(id);
    this.guardSelfContainer(c, action, actor);
    const { h, s } = this.session(c.host_id);
    return this.exclusiveMany(this.containerLocks(c), async () => {
      this.monitor.expect(c.host_id, c.name, action === 'update' ? 300000 : 120000);
      let msg: string;
      try {
        if (action === 'update') {
          if (c.stack) throw new ActionError('Stack members are updated through their stack (compose pull + up).', 409);
          msg = await this.recreate(s, c, p);
        } else {
          await dk.containerAction(s, c.container_id, action);
          this.setManual(c.host_id, c.name, action === 'stop' ? 1 : 0);
          msg = `${action} ok`;
        }
      } catch (e) {
        this.monitor.logEvent(c.host_id, 'action-failed', c.name, `${action} by ${actor} failed: ${(e as Error).message}`.slice(0, 300), {
          actor,
          category: action === 'update' ? 'update' : 'power',
        });
        if (e instanceof ActionError) throw e;
        throw new ActionError((e as Error).message, e instanceof UnsupportedConfig ? 409 : 500);
      }
      this.monitor.logEvent(c.host_id, 'action', c.name, `${action} by ${actor} (${viaOf(actor)}): ${msg}`, {
        actor,
        category: action === 'update' ? 'update' : 'power',
      });
      p.step('Refreshing host state');
      await this.poller.pollHost(h.id);
      return msg;
    });
  }

  /** Runs a remote command and feeds its output to the progress log line by line. */
  private async runLogged(s: SshSession, cmd: string, p: Progress): Promise<{ code: number; tail: string }> {
    let tail = '';
    const code = await new Promise<number>(resolve => {
      let handle: { close(): void } | undefined;
      const timer = setTimeout(() => { p.log('Timed out after 15 minutes, stopping.'); tail += '\ntimed out after 15 minutes'; handle?.close(); }, 900_000);
      void s.stream(cmd, chunk => { tail = (tail + chunk).slice(-2000); p.log(chunk); },
        (c, err) => { clearTimeout(timer); if (err) { tail += `\n${err.message}`; p.log(err.message); } resolve(c ?? 1); }).then(h => { handle = h; });
    });
    return { code, tail };
  }

  private async recreate(s: SshSession, c: CRow, p: Progress = NO_PROGRESS): Promise<string> {
    const old = await dk.inspectRaw(s, c.container_id);
    const oldImage = await dk.inspectRaw(s, old.Image);
    const ref: string = old.Config.Image;
    if (/^sha256:/.test(ref) || /^[a-f0-9]{64}$/.test(ref)) throw new ActionError('Container uses a pinned image id; nothing to pull.', 409);
    const args = buildCreateArgs(old, oldImage, c.name); // throws UnsupportedConfig before anything is touched
    p.step('Pulling the new image');
    p.log(`Image ${ref}`);
    const pull = await this.runLogged(s, `docker pull ${sq(ref)} 2>&1`, p);
    if (pull.code !== 0) throw new ActionError(`docker pull failed: ${pull.tail.trim().slice(-300)}`, 502);
    const fresh = await dk.inspectRaw(s, ref);
    if (fresh.Id === old.Image) return 'already up to date, nothing recreated';
    p.step('Recreating the container');
    p.log(`New image ${String(fresh.Id).slice(7, 19)} replaces ${String(old.Image).slice(7, 19)}`);

    const tmp = `${c.name}-cm-old-${Date.now()}`;
    const run = async (cmd: string, t = 60000) => {
      const r = await s.exec(cmd, t);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(-300));
      return r.stdout.trim();
    };
    await run(`docker stop -t 30 ${sq(c.container_id)}`, 90000);
    await run(`docker rename ${sq(c.container_id)} ${sq(tmp)}`);
    let newId = '';
    const rollback = async (why: string): Promise<never> => {
      if (newId) await s.exec(`docker rm -f ${sq(newId)}`, 30000).catch(() => undefined);
      await s.exec(`docker rm -f ${sq(c.name)} 2>/dev/null; docker rename ${sq(tmp)} ${sq(c.name)} && docker start ${sq(c.name)}`, 60000).catch(() => undefined);
      throw new ActionError(`Update failed and was rolled back: ${why}`, 500);
    };
    try {
      newId = await run(renderCreate(args, ref));
      for (const n of extraNetworks(old)) {
        const alias = n.aliases.map(a => `--alias ${sq(a)}`).join(' ');
        await run(`docker network connect ${alias} ${sq(n.name)} ${newId}`);
      }
      await run(`docker start ${newId}`);
    } catch (e) { return rollback((e as Error).message); }
    p.step('Verifying the new container');
    await sleep(5000);
    const check = await dk.inspectRaw(s, newId).catch(() => null);
    if (!check?.State?.Running) return rollback('new container did not stay running');
    await s.exec(`docker rm ${sq(tmp)}`, 30000).catch(() => undefined);
    return `recreated from ${fresh.Id.slice(7, 19)} (was ${String(old.Image).slice(7, 19)})`;
  }

  async stack(hostId: string, stack: string, action: 'start' | 'stop' | 'restart' | 'update', actor: string, p: Progress = NO_PROGRESS, recreate = false): Promise<string> {
    if (!SAFE_NAME_RE.test(stack)) throw new ActionError('Invalid stack name');
    const members = this.db.prepare('SELECT * FROM containers WHERE host_id = ? AND stack = ?').all(hostId, stack) as CRow[];
    if (!members.length) throw new ActionError('Stack not found', 404);
    this.guardSelfStack(hostId, stack, members, action, actor);
    const { h, s } = this.session(hostId);
    return this.exclusiveMany([`s:${hostId}:${stack}`, ...members.map(m => `c:${m.id}`)], async () => {
      members.forEach(m => this.monitor.expect(hostId, m.name, action === 'update' ? 600000 : 180000));
      let msg = '';
      try {
        if (action === 'update') msg = await this.stackUpdate(s, h, stack, members, p, recreate);
        else {
          const errs: string[] = [];
          for (const m of members) {
            try { await dk.containerAction(s, m.container_id, action); this.setManual(hostId, m.name, action === 'stop' ? 1 : 0); }
            catch (e) { errs.push(`${m.name}: ${(e as Error).message}`); }
          }
          if (errs.length) throw new ActionError(errs.join('; ').slice(0, 400), 500);
          msg = `${action} ok (${members.length} services)`;
        }
      } catch (e) {
        this.monitor.logEvent(hostId, 'action-failed', stack, `stack ${action} by ${actor} failed: ${(e as Error).message}`.slice(0, 300), {
          actor,
          category: action === 'update' ? 'update' : 'power',
        });
        throw e instanceof ActionError ? e : new ActionError((e as Error).message, 500);
      }
      this.monitor.logEvent(hostId, 'action', stack, `stack ${action} by ${actor} (${viaOf(actor)}): ${msg}`, {
        actor,
        category: action === 'update' ? 'update' : 'power',
      });
      p.step('Refreshing host state');
      await this.poller.pollHost(hostId);
      return msg;
    });
  }

  private async stackUpdate(s: SshSession, h: HostRow, stack: string, members: CRow[], p: Progress = NO_PROGRESS, recreate = false): Promise<string> {
    p.step('Checking compose files');
    const wd = members.find(m => m.working_dir)?.working_dir;
    const files = (members.find(m => m.config_files)?.config_files ?? '').split(',').map(f => f.trim()).filter(Boolean);
    if (!wd || !files.length) throw new ActionError('Compose working dir / config files are unknown for this stack (labels missing).', 409);
    if ([wd, ...files].some(p => /[\n\0]/.test(p))) throw new ActionError('Invalid compose path');
    if (!h.compose_binary) throw new ActionError('docker compose is not installed on this host', 409);
    for (const f of files) {
      const t = await s.exec(`test -r ${sq(f)} && echo ok`, 15000);
      if (t.stdout.trim() !== 'ok') throw new ActionError(`Compose file not readable by the SSH user: ${f}`, 409);
    }
    const compose = dk.composeCmd(h.compose_binary);
    const base = `${compose} -p ${sq(stack)} ${files.map(f => `-f ${sq(f)}`).join(' ')}`;

    // "Update + Recreate": find the services whose container image is not what their tag points at any
    // more. Only those get --force-recreate; a service that is already on the right image is left alone.
    let stale: string[] = [];
    if (recreate) {
      p.step('Checking images');
      const localIdByRef = new Map<string, string | null>();
      for (const ref of [...new Set(members.map(m => m.image))]) {
        const r = await s.exec(`docker image inspect ${sq(ref)} --format '{{.Id}}'`, 20000);
        localIdByRef.set(ref, r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null);
      }
      const imgs: MemberImage[] = members.map(m => ({ service: m.service ?? null, ref: m.image, containerImageId: m.image_id ?? null }));
      stale = servicesToRecreate(imgs, localIdByRef);
      p.log(stale.length
        ? `image changed for: ${stale.join(', ')} - they will be recreated`
        : 'every service already runs the image its tag points at');
    }

    p.step('Pulling images');
    let pulled = false;
    let pullErr = '';
    for (const [i, attempt] of PULL_ATTEMPTS.entries()) {
      const pull = await this.runLogged(s, `cd ${sq(wd)} && ${base} ${attempt} 2>&1`, p);
      if (pull.code === 0) { pulled = true; break; }
      pullErr = pull.tail.trim().slice(-400);
      if (i < PULL_ATTEMPTS.length - 1 && unknownFlag(pullErr)) continue; // this compose does not know the flag
      break;
    }
    // A stack with a locally built service cannot be pulled from a registry. When the caller asked to
    // recreate, that is not a reason to stop: the image is already on the host.
    if (!pulled) {
      if (!recreate) throw new ActionError(`compose pull failed: ${pullErr}`, 500);
      p.log(`compose pull failed, continuing with the images already on the host: ${pullErr}`);
    }

    p.step(RECREATE_STEP);
    if (stale.length) p.log(`force-recreating ${stale.join(', ')} (image changed)`);
    const up = await this.runLogged(s, `cd ${sq(wd)} && ${base} ${upArgs(stale)} 2>&1`, p);
    if (up.code !== 0) throw new ActionError(`compose up failed: ${up.tail.trim().slice(-400)}`, 500);
    members.forEach(m => this.setManual(h.id, m.name, 0));
    if (stale.length) return `recreated ${stale.join(', ')} on the image already on the host`;
    return pulled ? 'compose pull + up -d completed' : 'compose up -d completed';
  }

  private stackFiles(hostId: string, stack: string) {
    if (!SAFE_NAME_RE.test(stack)) throw new ActionError('Invalid stack name');
    const members = this.db.prepare('SELECT * FROM containers WHERE host_id = ? AND stack = ?').all(hostId, stack) as CRow[];
    if (!members.length) throw new ActionError('Stack not found', 404);
    const { h, s } = this.session(hostId);
    try { return { members, h, s, sf: parseStackFiles(members, h.compose_binary) }; }
    catch (e) { throw e instanceof ComposeError ? new ActionError(e.message, e.status) : e; }
  }

  async composeRead(hostId: string, stack: string): Promise<{ files: ComposeFile[]; workingDir: string }> {
    const { s, sf } = this.stackFiles(hostId, stack);
    try { return { files: await readFiles(s, sf.files), workingDir: sf.workingDir }; }
    catch (e) { throw e instanceof ComposeError ? new ActionError(e.message, e.status) : e; }
  }

  async composeSave(hostId: string, stack: string, path: string, content: string, hash: string, mode: SaveMode, actor: string, progress?: { step: (s: string) => void; log: (s: string) => void }): Promise<SaveResult> {
    if (mode === 'redeploy') {
      if (!SAFE_NAME_RE.test(stack)) throw new ActionError('Invalid stack name');
      const check = this.db.prepare('SELECT * FROM containers WHERE host_id = ? AND stack = ?').all(hostId, stack) as CRow[];
      if (!check.length) throw new ActionError('Stack not found', 404);
      if (check.some(m => isSelfContainerRow(this.selfGuard, m))) this.selfBlocked(hostId, stack, actor, 'compose redeploy', 'edit');
    }
    const { members, s, sf } = this.stackFiles(hostId, stack);
    return this.exclusive(`s:${hostId}:${stack}`, async () => {
      try {
        if (mode !== 'validate') {
          // Keep the text being replaced as the first history entry, so the first edit can be undone too.
          try {
            const cur = (await readFiles(s, sf.files)).find(f => f.path === path);
            if (cur) recordBaseline(this.db, hostId, stack, path, cur.content);
          } catch (e) { this.monitor.logEvent(hostId, 'action-failed', stack, `compose baseline not recorded: ${(e as Error).message}`.slice(0, 300), { actor, category: 'edit' }); }
        }
        const r = await saveFile(s, sf, stack, path, content, hash, mode, {
          beforeRedeploy: () => members.forEach(m => this.monitor.expect(hostId, m.name, 600000)),
          redeploying: () => { progress?.step('Redeploying the stack (docker compose up -d)'); progress?.log(`docker compose -p ${stack} up -d`); },
          log: msg => {
            this.monitor.logEvent(hostId, 'action', stack, `${msg} by ${actor} (${viaOf(actor)})`, { actor, category: 'edit' });
            progress?.log(msg);
          },
        });
        if (mode !== 'validate') {
          try { recordVersion(this.db, hostId, stack, path, content, actor, mode === 'redeploy' ? 'Redeployed' : 'Saved'); }
          catch (e) { this.monitor.logEvent(hostId, 'action-failed', stack, `compose version not recorded: ${(e as Error).message}`.slice(0, 300), { actor, category: 'edit' }); }
        }
        if (r.redeployed) { this.monitor.logEvent(hostId, 'action', stack, `stack redeployed by ${actor} (${viaOf(actor)}) after compose edit`, { actor, category: 'edit' }); members.forEach(m => this.setManual(hostId, m.name, 0)); await this.poller.pollHost(hostId); }
        return r;
      } catch (e) {
        if (e instanceof ComposeError) {
          if (e.status >= 500) this.monitor.logEvent(hostId, 'action-failed', stack, `compose edit by ${actor} failed: ${e.message}`.slice(0, 300), { actor, category: 'edit' });
          throw new ActionError(e.message, e.status);
        }
        throw e;
      }
    });
  }

  /* ---- deploying a new compose stack ---- */

  /** The host's port map from the last poll: entries for conflict checks and the raw ports for free-port suggestions. */
  private portSnapshot(hostId: string): { entries: SnapshotEntry[]; ports: PortEntry[] } {
    const rows = this.db.prepare(`
      SELECT c.id, c.host_id, h.name host_name, c.name, c.stack, c.state, c.port_map
      FROM containers c JOIN hosts h ON h.id = c.host_id WHERE c.host_id = ?
    `).all(hostId) as ContainerDbRow[];
    const ports = buildPortMap(rows).get(hostId)?.ports ?? [];
    return {
      ports,
      entries: ports.map(p => ({ port: p.hostPort, proto: p.proto, container: p.container.name, running: p.container.state === 'running' })),
    };
  }

  /** Declared ports and their state, plus free ports to offer. No SSH: cheap enough for the dialog to call while typing. */
  stackPorts(hostId: string, compose: string): { ports: PortState[]; freePorts: number[]; error: string | null } {
    const h = getHost(this.db, hostId);
    if (!h) throw new ActionError('Host not found', 404);
    const declared = declaredPorts(compose);
    const snapshot = this.portSnapshot(hostId);
    let freePorts: number[] = [];
    try { freePorts = suggestFreePorts(snapshot.ports, { from: 8000, proto: 'tcp', count: 6 }).ports; } catch { freePorts = []; }
    return { ports: classifyPorts(declared.ports, snapshot.entries), freePorts, error: declared.error };
  }

  /** Validates a candidate with `docker compose config -q` in a throwaway directory on the host. Creates nothing in the stack folder. */
  async stackValidate(hostId: string, name: string, compose: string, env: string): Promise<{ ok: boolean; output: string; ports: PortState[]; freePorts: number[] }> {
    const nameErr = checkStackName(name);
    if (nameErr) throw new ActionError(nameErr);
    const textErr = checkComposeText(compose, env);
    if (textErr) throw new ActionError(textErr);
    const { s } = this.session(hostId);
    const dir = await s.exec('mktemp -d', 15000);
    const path = dir.stdout.trim();
    if (!/^\/tmp\/[A-Za-z0-9._-]+$/.test(path)) throw new ActionError('Could not create a temporary directory on the host', 502);
    try {
      const file = `${path}/docker-compose.yml`;
      await s.exec(`cat > ${sq(file)}`, 20000, compose);
      if (env) await s.exec(`cat > ${sq(`${path}/.env`)}`, 20000, env);
      const r = await s.exec(`cd ${sq(path)} && docker compose -p ${sq(name)} config -q 2>&1; echo "__exit=$?"`, 60000);
      const exit = Number(/__exit=(\d+)/.exec(r.stdout)?.[1] ?? r.code);
      const output = r.stdout.replace(/__exit=\d+\s*$/, '').trim().slice(-2000);
      const ports = this.stackPorts(hostId, compose);
      return { ok: exit === 0, output: output || (exit === 0 ? 'Compose file is valid' : 'docker compose config failed'), ports: ports.ports, freePorts: ports.freePorts };
    } finally {
      await s.exec(`rm -rf ${sq(path)}`, 15000).catch(() => undefined);
    }
  }

  /** Writes a new stack under $HOME and starts it. The directory is removed again only if the file never validated. */
  async stackCreate(hostId: string, name: string, compose: string, env: string, actor: string, progress: { step: (s: string) => void; log: (s: string) => void } = NO_PROGRESS, opts: { pull?: boolean; auditMessage?: string } = {}): Promise<string> {
    const nameErr = checkStackName(name);
    if (nameErr) throw new ActionError(nameErr);
    const textErr = checkComposeText(compose, env);
    if (textErr) throw new ActionError(textErr);
    const collision = nameCollisionProblem(this.db, this.selfGuard, hostId, name);
    if (collision) this.selfBlocked(hostId, name, actor, 'stack create', 'edit', collision);
    const { h, s } = this.session(hostId);
    const cmd = prepareCommands(name, !!env.trim());
    try {
      progress.step('Checking the host');
      const exists = await s.exec(cmd.check, 15000);
      if (exists.stdout.includes('exists')) throw new ActionError(`A stack directory named ${name} already exists on ${h.name}`, 409);

      progress.step('Writing the files');
      await s.exec(cmd.mkdir, 15000);
      await s.exec(cmd.compose, 30000, compose);
      if (cmd.env) {
        await s.exec(cmd.env, 30000, env);
        await s.exec(`chmod 600 ${sq(stackFile(name, '.env'))}`, 15000).catch(() => undefined);
      }

      progress.step('Validating the compose file');
      progress.log(`docker compose -p ${name} config -q`);
      const valid = await s.exec(`${composeValidate(name)} 2>&1; echo "__exit=$?"`, 60000);
      const exit = Number(/__exit=(\d+)/.exec(valid.stdout)?.[1] ?? valid.code);
      if (exit !== 0) {
        // Nothing usable was created: take the directory away again so a retry starts clean.
        await s.exec(rollbackCommand(name), 20000).catch(() => undefined);
        const out = valid.stdout.replace(/__exit=\d+\s*$/, '').trim().slice(-900);
        throw new ActionError(`Compose file is not valid: ${out || 'docker compose config failed'}`);
      }

      if (opts.pull) {
        progress.step('Pulling the image (docker compose pull)');
        progress.log(`docker compose -p ${name} pull`);
        const pull = await s.exec(`cd $HOME/${STACKS_ROOT}/${sq(name)} && docker compose -p ${sq(name)} pull 2>&1; echo "__exit=$?"`, 600000);
        const pullExit = Number(/__exit=(\d+)/.exec(pull.stdout)?.[1] ?? pull.code);
        for (const line of pull.stdout.replace(/__exit=\d+\s*$/, '').trim().split(/\r?\n/)) if (line.trim()) progress.log(line);
        if (pullExit !== 0) throw new ActionError(`Could not pull the image: ${pull.stdout.slice(-400)}`, 502);
      }

      progress.step('Starting the stack (docker compose up -d)');
      progress.log(`docker compose -p ${name} up -d`);
      const up = await s.exec(`${composeUp(name)} 2>&1; echo "__exit=$?"`, 600000);
      const upExit = Number(/__exit=(\d+)/.exec(up.stdout)?.[1] ?? up.code);
      const output = up.stdout.replace(/__exit=\d+\s*$/, '').trim();
      for (const line of output.split(/\r?\n/)) if (line.trim()) progress.log(line);
      if (upExit !== 0) {
        this.monitor.logEvent(h.id, 'action-failed', name, `stack create by ${actor} (${viaOf(actor)}) failed to start: ${output.slice(-300)}`, { actor, category: 'edit' });
        throw new ActionError(`The stack was written but did not start: ${output.slice(-600) || `docker compose exited ${upExit}`}`, 502);
      }

      try { recordVersion(this.db, hostId, name, `$HOME/container-manager-stacks/${name}/docker-compose.yml`, compose, actor, 'Created'); } catch { /* history is best effort */ }
      this.monitor.logEvent(h.id, 'action', name, opts.auditMessage ?? `stack created by ${actor} (${viaOf(actor)})`, { actor, category: 'edit' });
      progress.step('Polling the host');
      await this.poller.pollHost(hostId);
      return `Stack ${name} is up`;
    } catch (e) {
      if (e instanceof ActionError) throw e;
      throw new ActionError((e as Error).message, 502);
    }
  }

  /* ---- deploying a standalone container (one-service compose project) ---- */

  /** Creates a container from the dialog form: a one-service compose file, so it stays editable and updatable. */
  async containerCreate(hostId: string, f: ContainerForm, actor: string, progress: { step: (s: string) => void; log: (s: string) => void } = NO_PROGRESS, opts: { auditMessage?: string } = {}): Promise<string> {
    checkForm(f);
    const { s } = this.session(hostId);
    const compose = toCompose(f);
    const mounts = parseMounts(f.mounts);
    if (f.createDirs) {
      const dirs = hostDirs(mounts);
      const cmd = mkdirCommand(dirs);
      if (cmd) {
        progress.step('Creating the host folders');
        const r = await s.exec(`${cmd} 2>&1; echo "__exit=$?"`, 30000);
        const exit = Number(/__exit=(\d+)/.exec(r.stdout)?.[1] ?? r.code);
        if (exit !== 0) throw new ActionError(`Could not create the host folders: ${r.stdout.replace(/__exit=\d+\s*$/, '').trim().slice(-400)}`, 502);
      }
    }
    const detail = [`image ${f.image.trim()}`, mounts.length ? `mounts ${mounts.map(m => `${m.host}:${m.container}${m.ro ? ':ro' : ''}`).join(', ')}` : ''].filter(Boolean).join(', ');
    progress.log(runPreview(f));
    return this.stackCreate(hostId, f.name, compose, '', actor, progress, {
      pull: f.pull === 'always',
      auditMessage: opts.auditMessage ?? `container ${f.name} deployed by ${actor} (${viaOf(actor)}): ${detail}`,
    });
  }

  /**
   * Pre-flight for the dialog, without writing anything: is the name free, is the image on the host,
   * and how do the declared ports compare with the last poll. The image check is the only SSH call.
   */
  async containerCheck(hostId: string, f: Partial<ContainerForm> & { name: string; image: string; ports?: string; mounts?: string; inspectImage?: boolean }): Promise<{
    nameTaken: boolean; imagePresent: boolean | null; ports: PortState[]; freePorts: number[]; folders: { path: string; writable: boolean }[]; output: string;
  }> {
    const { h, s } = this.session(hostId);
    const nameTaken = !!this.db.prepare('SELECT 1 FROM containers WHERE host_id = ? AND name = ?').get(h.id, f.name);
    // The image lookup is the only part that needs SSH; the dialog polls the rest while typing.
    let imagePresent: boolean | null = null;
    let output = '';
    let folders: { path: string; writable: boolean }[] = [];
    if (f.inspectImage) {
      try {
        const r = await s.exec(`docker image inspect ${sq(f.image)} >/dev/null 2>&1; echo "__exit=$?"`, 20000);
        imagePresent = Number(/__exit=(\d+)/.exec(r.stdout)?.[1] ?? r.code) === 0;
      } catch (e) { output = (e as Error).message; imagePresent = false; }
      const dirs = f.mounts ? formDirs(f.mounts) : [];
      const probe = dirProbe(dirs);
      if (probe) {
        try { folders = parseDirProbe((await s.exec(probe, 20000)).stdout, dirs); } catch { folders = dirs.map(p => ({ path: p, writable: true })); }
      }
    }
    const declared = parsePorts(f.ports ?? '').map(p => ({
      service: f.name, port: p.host, endPort: p.host, proto: p.proto, containerPort: p.container,
      start: 0, end: 0, range: false,
    }));
    const snapshot = this.portSnapshot(hostId);
    let freePorts: number[] = [];
    try { freePorts = suggestFreePorts(snapshot.ports, { from: 8000, proto: 'tcp', count: 6 }).ports; } catch { freePorts = []; }
    return { nameTaken, imagePresent, ports: classifyPorts(declared, snapshot.entries), freePorts, folders, output };
  }

  /* ---- building an image from a Dockerfile ---- */

  /** Read-only pre-flight for the build tab: git present, the directory state, and whether we can write there. */
  async buildCheck(hostId: string, f: BuildForm, runMounts = ''): Promise<{
    git: boolean; dirExists: boolean; isRepo: boolean; writable: boolean; hasDockerfile: boolean;
    folders: { path: string; writable: boolean }[];
  }> {
    validateBuild(f);
    const { s } = this.session(hostId);
    const git = (await s.exec('git --version >/dev/null 2>&1; echo "__exit=$?"', 15000)).stdout.includes('__exit=0');
    const dir = stripTrailingSlashes(f.dir);
    const exists = (await s.exec(`[ -d ${sq(dir)} ] && echo yes || echo no`, 15000)).stdout.trim() === 'yes';
    const isRepo = exists ? (await s.exec(isRepoCommand(dir), 15000)).stdout.includes('__exit=0') : false;
    const dirs = [...new Set([...formDirs(runMounts), dir])];
    const probe = dirProbe(dirs);
    const folders = probe ? parseDirProbe((await s.exec(probe, 20000)).stdout, dirs) : [];
    const writable = folders.find(x => x.path === dir)?.writable ?? true;
    const hasDockerfile = exists ? (await s.exec(`[ -f ${sq(dockerfilePath(f))} ] && echo yes || echo no`, 15000)).stdout.trim() === 'yes' : false;
    return { git, dirExists: exists, isRepo, writable, hasDockerfile, folders };
  }

  /**
   * Clones or pulls the code into the build directory, writes the Dockerfile when it was pasted, builds the
   * image, and optionally starts it with the same code path as "from an image".
   */
  async buildImage(hostId: string, f: BuildForm, actor: string, run: ContainerForm | null, progress: { step: (s: string) => void; log: (s: string) => void } = NO_PROGRESS): Promise<string> {
    validateBuild(f);
    const { h, s } = this.session(hostId);
    const dir = stripTrailingSlashes(f.dir);
    const out = (r: { stdout: string; stderr: string; code: number }) => `${r.stdout}${r.stderr}`.trim().slice(-900);

    progress.step('Checking the host');
    const gitOk = (await s.exec('git --version >/dev/null 2>&1; echo "__exit=$?"', 15000)).stdout.includes('__exit=0');
    if (f.source === 'git' && !gitOk) throw new ActionError(`git is not installed on ${h.name}; install it or choose an existing folder`, 409);

    progress.step('Preparing the build directory');
    if (f.source === 'folder') {
      const exists = (await s.exec(`[ -d ${sq(dir)} ] && echo yes || echo no`, 15000)).stdout.trim() === 'yes';
      if (!exists) throw new ActionError(`${dir} does not exist on ${h.name}`, 409);
      if (f.dockerfileMode === 'inside') {
        const has = (await s.exec(`[ -f ${sq(dockerfilePath(f))} ] && echo yes || echo no`, 15000)).stdout.trim() === 'yes';
        if (!has) throw new ActionError(`No Dockerfile at ${dockerfilePath(f)}; paste one or add it to the folder`, 409);
      }
    } else {
      const exists = (await s.exec(`[ -d ${sq(dir)} ] && echo yes || echo no`, 15000)).stdout.trim() === 'yes';
      const repo = exists ? (await s.exec(isRepoCommand(dir), 15000)).stdout.includes('__exit=0') : false;
      if (!exists) {
        progress.step('Cloning the repository');
        progress.log(`git clone --depth 1 ${f.ref ? `--branch ${f.ref} ` : ''}${maskRepoUrl(f.url)} ${dir}`);
        const r = await s.exec(`${cloneCommand(f)} 2>&1; echo "__exit=$?"`, 600000);
        if (!/__exit=0\s*$/.test(r.stdout)) throw new ActionError(`git clone failed: ${out(r)}`, 502);
      } else if (!repo) {
        throw new ActionError(`${dir} already exists and is not a git checkout; choose another directory or an existing folder`, 409);
      } else if (f.pull) {
        progress.step('Pulling the latest commit');
        progress.log(`git -C ${dir} pull --ff-only`);
        const r = await s.exec(`${pullCommand(dir)} 2>&1; echo "__exit=$?"`, 300000);
        if (!/__exit=0\s*$/.test(r.stdout)) throw new ActionError(`git pull failed: ${out(r)}`, 502);
      } else {
        throw new ActionError(`${dir} already contains a checkout; enable "pull the latest commit" or choose another directory`, 409);
      }
    }

    if (f.dockerfileMode === 'paste') {
      progress.step('Writing the Dockerfile');
      await s.exec(`cat > ${sq(`${dir}/Dockerfile.container-manager`)}`, 30000, f.dockerfile);
    }

    progress.step('Building the image (docker build)');
    progress.log(buildPreview(f));
    let tail = '';
    const code = await new Promise<number | null>(resolve => {
      void s.stream(`${buildCommand(f)} 2>&1`, chunk => {
        tail = `${tail}${chunk}`.slice(-2000);
        for (const line of chunk.split(/\r?\n/)) if (line.trim()) progress.log(line);
      }, c => resolve(c));
    });
    if (code !== 0) {
      this.monitor.logEvent(h.id, 'action-failed', f.tag, `image build by ${actor} (${viaOf(actor)}) failed: ${tail.slice(-300)}`, { actor, category: 'edit' });
      throw new ActionError(`docker build failed (exit ${code ?? '?'}): ${tail.slice(-600)}`, 502);
    }

    this.monitor.logEvent(h.id, 'action', f.tag, `image ${f.tag} built by ${actor} (${viaOf(actor)}) from ${contextDir(f)}`, { actor, category: 'edit' });
    if (run) {
      progress.step('Starting the container from the new image');
      return this.containerCreate(hostId, { ...run, image: f.tag, pull: 'never' }, actor, progress);
    }
    return `Image ${f.tag} built`;
  }

  /* ---- kubernetes (safe actions only: rollout restart and scale) ---- */
  private kubeHost(hostId: string): HostRow {
    const h = getHost(this.db, hostId);
    if (!h) throw new ActionError('Host not found', 404);
    if (h.orchestrator !== 'kubernetes') throw new ActionError('This host is not a Kubernetes cluster', 409);
    if (h.status === 'offline') throw new ActionError('Cluster is offline', 409);
    return h;
  }

  async kubeWorkload(hostId: string, ns: string, kind: string, name: string, action: 'restart' | 'scale', replicas: number | undefined, actor: string): Promise<string> {
    if (!isKind(kind) || !DNS_RE.test(ns) || !DNS_RE.test(name)) throw new ActionError('Invalid workload');
    const h = this.kubeHost(hostId);
    if (!this.db.prepare('SELECT 1 FROM kube_workloads WHERE host_id = ? AND ns = ? AND kind = ? AND name = ?').get(hostId, ns, kind, name)) throw new ActionError('Workload not found (refresh).', 404);
    if (action === 'scale' && !KINDS[kind].scalable) throw new ActionError(`${kind} cannot be scaled`, 409);
    if (action === 'scale' && !(Number.isInteger(replicas) && replicas! >= 0 && replicas! <= 100)) throw new ActionError('Replicas must be a whole number from 0 to 100');
    return this.exclusive(`k:${hostId}:${ns}:${kind}:${name}`, async () => {
      try {
        const t = await this.poller.kubeTransport(h);
        if (action === 'restart') await t.mergePatch(kind, ns, name, { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } } } } });
        else await t.mergePatch(kind, ns, name, { spec: { replicas } });
      } catch (e) {
        const msg = (e as Error).message;
        this.monitor.logEvent(hostId, 'action-failed', `${ns}/${name}`, `${kind} ${action} by ${actor} failed: ${msg}`.slice(0, 300), {
          actor,
          category: 'power',
        });
        throw e instanceof KubeError ? new ActionError(msg, e.status === 403 ? 403 : 502) : e;
      }
      const msg = action === 'restart' ? 'rollout restart requested' : `scaled to ${replicas}`;
      this.monitor.logEvent(hostId, 'action', `${ns}/${name}`, `${kind} ${action} by ${actor} (${viaOf(actor)}): ${msg}`, {
        actor,
        category: 'power',
      });
      setTimeout(() => void this.poller.pollHost(hostId), 2500);
      return msg;
    });
  }

  /**
   * Put the newest image on a workload and wait for the pods to come up with it.
   *
   * The work is a rollout either way: with `:latest` (or an explicit Always policy) a restart annotation makes the kubelet
   * pull, and otherwise the new digest is pinned in the pod template, because a restart would keep the node's cached tag.
   * The caller re-polls the cluster and re-checks the image afterwards; this method only reports the rollout.
   */
  async kubeWorkloadUpdate(hostId: string, ns: string, kind: string, name: string, actor: string, progress: Progress = NO_PROGRESS): Promise<string> {
    if (!isKind(kind) || !DNS_RE.test(ns) || !DNS_RE.test(name)) throw new ActionError('Invalid workload');
    const h = this.kubeHost(hostId);
    if (!this.db.prepare('SELECT 1 FROM kube_workloads WHERE host_id = ? AND ns = ? AND kind = ? AND name = ?').get(hostId, ns, kind, name)) throw new ActionError('Workload not found (refresh).', 404);
    return this.exclusive(`k:${hostId}:${ns}:${kind}:${name}`, async () => {
      let message = '';
      try {
        const t = await this.poller.kubeTransport(h);
        progress.step('Reading the workload template');
        const live = await t.getWorkload(kind, ns, name);
        const containers = templateContainers(live);
        if (!containers.length) throw new ActionError('This workload has no containers in its pod template.');
        progress.step('Checking the registry');
        const digests = new Map((this.db.prepare("SELECT ref, remote_digest FROM image_status WHERE host_id = ? AND state = 'update-available'").all(hostId) as { ref: string; remote_digest: string | null }[]).map(r => [r.ref, r.remote_digest]));
        const stale = containers.filter(c => digests.has(c.image));
        if (!stale.length) throw new ActionError('Nothing to update: the registry has no newer image for this workload. Run Check for updates if it has been a while.', 409);
        const replicas = Number(kind === 'DaemonSet' ? live?.status?.desiredNumberScheduled ?? 0 : live?.spec?.replicas ?? 0);
        const plans = stale.map(c => ({ c, how: updateStrategy(c, replicas), digest: digests.get(c.image) ?? '' })).map(x => ({ ...x, target: pinnedImage(x.c.image, x.digest) }));
        progress.step('Updating the pod template');
        for (const p of plans.filter(x => x.how === 'pin')) {
          if (!p.digest) throw new ActionError(`The registry digest for ${p.c.image} is unknown; run Check for updates again.`, 409);
          await t.strategicPatch(kind, ns, name, pinImagePatch(p.c, p.digest));
        }
        if (plans.every(x => x.how === 'restart')) {
          await t.mergePatch(kind, ns, name, { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } } } } });
        }
        progress.log(`${kind} ${ns}/${name}: ${plans.map(x => `${x.c.name} ${x.how === 'pin' ? x.target : x.c.image} (${x.how === 'pin' ? 'pinned' : 'restart'})`).join(', ')}`);
        progress.step('Waiting for the rollout');
        const deadline = Date.now() + (kind === 'StatefulSet' ? 420000 : 240000);
        let last: { done: boolean; ready: number; desired: number } = { done: false, ready: 0, desired: replicas };
        while (Date.now() < deadline) {
          last = rolloutState(kind, await t.getWorkload(kind, ns, name));
          progress.log(`${kind} ${ns}/${name}: ${last.ready}/${last.desired} ready`);
          if (last.done) break;
          await new Promise(r => setTimeout(r, 3000));
        }
        if (!last.done) throw new ActionError(`The rollout did not finish in time (${last.ready}/${last.desired} ready). The old pods are still serving; check the workload's events.`, 504);
        const how = plans.every(x => x.how === 'restart') ? 'the restart re-pulled the tag' : 'the new digest was pinned in the template';
        message = `${plans.map(x => (x.how === 'pin' ? x.target : x.c.image)).join(', ')} (${how})`;
      } catch (e) {
        const msg = e instanceof ActionError ? e.message : (e as Error).message;
        this.monitor.logEvent(hostId, 'action-failed', `${ns}/${name}`, `${kind} update by ${actor} failed: ${msg}`.slice(0, 300), { actor, category: 'update' });
        throw e instanceof ActionError ? e : (e instanceof KubeError ? new ActionError(msg, e.status === 403 ? 403 : 502) : e);
      }
      this.monitor.logEvent(hostId, 'action', `${ns}/${name}`, `${kind} update by ${actor} (${viaOf(actor)}): ${message}`, { actor, category: 'update' });
      return message;
    });
  }

  /** Delete a pod so its controller recreates it. A fresh pod starts with a restart count of 0. */
  async kubeDeletePod(hostId: string, ns: string, pod: string, actor: string): Promise<string> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(pod)) throw new ActionError('Invalid pod');
    const h = this.kubeHost(hostId);
    const row = this.db.prepare('SELECT owner_kind, owner, restarts FROM kube_pods WHERE host_id = ? AND ns = ? AND name = ?').get(hostId, ns, pod) as { owner_kind: string | null; owner: string | null; restarts: number } | undefined;
    if (!row) throw new ActionError('Pod not found (it may have been replaced).', 404);
    if (!row.owner_kind || !RECREATING_OWNERS.has(row.owner_kind)) throw new ActionError('This pod has no controller, so nothing would recreate it. Deleting it would remove it for good. Use kubectl if you really mean that.', 409);
    return this.exclusive(`kp:${hostId}:${ns}:${pod}`, async () => {
      try { await (await this.poller.kubeTransport(h)).deletePod(ns, pod); }
      catch (e) {
        const msg = (e as Error).message;
        this.monitor.logEvent(hostId, 'action-failed', `${ns}/${pod}`, `pod delete by ${actor} failed: ${msg}`.slice(0, 300), {
          actor,
          category: 'power',
        });
        throw e instanceof KubeError ? new ActionError(msg, e.status === 403 ? 403 : 502) : e;
      }
      this.monitor.logEvent(hostId, 'action', `${ns}/${pod}`, `pod deleted by ${actor} (${viaOf(actor)}), ${row.owner_kind} ${row.owner} recreates it (restart count was ${row.restarts})`, {
        actor,
        category: 'power',
      });
      setTimeout(() => void this.poller.pollHost(hostId), 2500);
      setTimeout(() => void this.poller.pollHost(hostId), 10000); // the replacement usually needs a few seconds to appear
      return `deleted, ${row.owner_kind} ${row.owner} will recreate it`;
    });
  }

  async kubePodLogs(hostId: string, ns: string, pod: string, container: string, tail: number): Promise<string> {
    if (!DNS_RE.test(ns) || !DNS_RE.test(pod)) throw new ActionError('Invalid pod');
    const h = this.kubeHost(hostId);
    const row = this.db.prepare('SELECT containers FROM kube_pods WHERE host_id = ? AND ns = ? AND name = ?').get(hostId, ns, pod) as { containers: string } | undefined;
    if (!row) throw new ActionError('Pod not found (it may have been replaced).', 404);
    const names = (JSON.parse(row.containers) as { name: string }[]).map(c => c.name);
    const c = container && names.includes(container) ? container : names[0];
    if (!c) throw new ActionError('Pod has no containers', 409);
    const n = Math.min(Math.max(Math.trunc(tail) || 200, 1), 2000);
    try {
      const t = await this.poller.kubeTransport(h);
      const text = await t.getText(`/api/v1/namespaces/${ns}/pods/${pod}/log?container=${encodeURIComponent(c)}&tailLines=${n}&timestamps=true`);
      return text.split('\n').slice(-n).map(l => redactLog(l.slice(0, 600))).join('\n');
    } catch (e) { throw e instanceof KubeError ? new ActionError(e.message, 502) : e; }
  }

  async fetchLogs(hostId: string, name: string, n: number): Promise<string> {
    const c = this.db.prepare('SELECT container_id FROM containers WHERE host_id = ? AND name = ?').get(hostId, name) as { container_id: string } | undefined;
    const h = getHost(this.db, hostId);
    if (!c || !h) return '';
    return dk.logs(this.pool.get(h), c.container_id, n);
  }
}
