import { stringify } from 'yaml';
import { parseRef } from './registry.js';
import { normalizeHostPath, repoUrlProblem, stripTrailingSlashes } from './util.js';

export const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
export const MAX_FIELD_BYTES = 64 * 1024;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type Restart = 'unless-stopped' | 'always' | 'on-failure' | 'no';
export type Pull = 'missing' | 'always' | 'never';
export const RESTARTS: Restart[] = ['unless-stopped', 'always', 'on-failure', 'no'];

export interface ContainerForm {
  name: string;
  image: string;
  ports: string;
  env: string;
  mounts: string;
  restart: string;
  network: string;
  command: string;
  pull: string;
  createDirs: boolean;
}

export interface PortMapping { host: number; container: number; proto: 'tcp' | 'udp' }
export interface Mount { host: string; container: string; ro: boolean }

export class FormError extends Error {}

const value = (v: unknown): string => (typeof v === 'string' ? v : '');
const tooBig = (s: string): boolean => Buffer.byteLength(s) > MAX_FIELD_BYTES;

/** Checks the fields that do not need SSH. Throws FormError with the first problem. */
export function checkForm(f: ContainerForm): void {
  if (!CONTAINER_NAME_RE.test(value(f.name))) throw new FormError('Container name must be letters, digits, dots, dashes or underscores, up to 63 characters, starting with a letter or digit');
  const image = value(f.image).trim();
  if (!image) throw new FormError('An image is required');
  if (/\s/.test(image)) throw new FormError('The image reference must not contain spaces');
  const ref = parseRef(image);
  if (!ref.repo || ref.repo.length > 255) throw new FormError('That does not look like an image reference');
  for (const field of [f.ports, f.env, f.mounts, f.command]) if (tooBig(value(field))) throw new FormError('One of the fields is larger than 64 KB');
  if (!RESTARTS.includes(value(f.restart) as Restart)) throw new FormError(`Restart policy must be one of: ${RESTARTS.join(', ')}`);
  if (!['missing', 'always', 'never'].includes(value(f.pull))) throw new FormError('Pull policy must be missing, always or never');
  parsePorts(value(f.ports));
  parseEnv(value(f.env));
  parseMounts(value(f.mounts));
  const net = value(f.network).trim();
  if (net && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(net)) throw new FormError('Network must be a name (letters, digits, dots, dashes, underscores) or "host"');
}

/** `host:container[/proto]` per line. */
export function parsePorts(text: string): PortMapping[] {
  const out: PortMapping[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d{1,5}):(\d{1,5})(?:\/(tcp|udp))?$/.exec(line);
    if (!m) throw new FormError(`Port "${line}" must look like 8080:80 or 8080:80/udp`);
    const host = Number(m[1]), container = Number(m[2]);
    if (host < 1 || host > 65535 || container < 1 || container > 65535) throw new FormError(`Port "${line}" is out of range`);
    if (out.some(p => p.host === host && p.proto === (m[3] ?? 'tcp'))) throw new FormError(`Port ${host} is listed twice`);
    out.push({ host, container, proto: (m[3] as 'tcp' | 'udp') ?? 'tcp' });
  }
  return out;
}

/** `KEY=VALUE` per line; a bare KEY is refused rather than silently empty. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) throw new FormError(`Environment line "${line}" must be KEY=VALUE`);
    const key = line.slice(0, eq).trim();
    if (!ENV_KEY_RE.test(key)) throw new FormError(`"${key}" is not a valid environment variable name`);
    out[key] = line.slice(eq + 1);
  }
  return out;
}

const DENY = /^\/($|proc(\/|$)|sys(\/|$)|dev(\/|$)|run\/docker\.sock$|var\/run\/docker\.sock$|data(\/|$))/;

/** `host:container[:ro]` per line. The host side is an absolute path or a named volume. */
export function parseMounts(text: string): Mount[] {
  const out: Mount[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([^:]+):([^:]+)(?::(ro|rw))?$/.exec(line);
    if (!m) throw new FormError(`Mount "${line}" must look like /srv/app:/data or /srv/app:/data:ro`);
    let host = m[1]!.trim(), container = m[2]!.trim();
    if (host.startsWith('/')) {
      if (host.includes('..')) throw new FormError(`Mount "${line}" must not contain ".."`);
      const normalized = normalizeHostPath(host);
      if (!normalized) throw new FormError(`Mount "${line}" contains an unsafe host path`);
      host = normalized;
      if (DENY.test(host)) throw new FormError(`Mounting ${host} is refused: it would expose the host itself`);
    } else if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(host)) {
      throw new FormError(`Host side of "${line}" must be an absolute path or a volume name`);
    }
    if (!container.startsWith('/') || container === '/') throw new FormError(`Container path of "${line}" must be an absolute path other than /`);
    out.push({ host, container, ro: m[3] === 'ro' });
  }
  return out;
}

/** Host folders that must exist (or be created) for the bind mounts, in order, without duplicates. */
export const hostDirs = (mounts: Mount[]): string[] => [...new Set(mounts.map(m => m.host).filter(h => h.startsWith('/')))];

/** `$` is the compose variable marker: doubling it keeps the literal value the user typed. */
const esc = (s: string): string => s.replace(/\$/g, '$$$$');

/**
 * A one-service compose file for the form. Compose keeps the container editable and updatable later,
 * which a bare `docker run` would not.
 */
export function toCompose(f: ContainerForm): string {
  const ports = parsePorts(f.ports);
  const env = parseEnv(f.env);
  const mounts = parseMounts(f.mounts);
  const network = value(f.network).trim();
  const svc: Record<string, unknown> = {
    image: f.image.trim(),
    container_name: f.name,
    restart: f.restart,
  };
  if (f.pull === 'always') svc.pull_policy = 'always';
  if (f.pull === 'never') svc.pull_policy = 'never';
  if (ports.length) svc.ports = ports.map(p => `${p.host}:${p.container}${p.proto === 'udp' ? '/udp' : ''}`);
  if (mounts.length) svc.volumes = mounts.map(m => `${m.host}:${m.container}${m.ro ? ':ro' : ''}`);
  const envEntries = Object.entries(env).map(([k, v]) => [k, esc(v)] as [string, string]);
  if (envEntries.length) svc.environment = Object.fromEntries(envEntries);
  if (value(f.command).trim()) svc.command = value(f.command).trim();
  if (network === 'host') svc.network_mode = 'host';
  else if (network) { svc.networks = [network]; }
  if (!CONTAINER_NAME_RE.test(f.name)) throw new FormError('Container name is not valid.');
  const services = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(services, f.name, { value: svc, enumerable: true, configurable: true, writable: true });
  const doc = Object.create(null) as Record<string, unknown>;
  doc.services = services;
  if (network && network !== 'host') {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(network)) throw new FormError('Network is not valid.');
    const networks = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(networks, network, { value: { external: true }, enumerable: true, configurable: true, writable: true });
    doc.networks = networks;
  }
  return stringify(doc, { lineWidth: 0 });
}

/** The literal command the job previews and runs, with environment values masked. */
export function runPreview(f: ContainerForm): string {
  const ports = parsePorts(f.ports).map(p => `-p ${p.host}:${p.container}${p.proto === 'udp' ? '/udp' : ''}`);
  const mounts = parseMounts(f.mounts).map(m => `-v ${m.host}:${m.container}${m.ro ? ':ro' : ''}`);
  const env = Object.keys(parseEnv(f.env)).map(k => `-e ${k}=***`);
  const net = value(f.network).trim();
  const netFlag = net === 'host' ? '--network host' : net ? `--network ${net}` : '';
  return ['docker run -d', `--name ${f.name}`, ...ports, `--restart ${f.restart}`, netFlag, ...mounts, ...env,
    f.pull === 'always' ? '--pull always' : '', f.pull === 'never' ? '--pull never' : '', value(f.command).trim(), f.image.trim()]
    .filter(Boolean).join(' ');
}

/** Folders to create before the build, as one `mkdir -p -m 700` command. */
export const mkdirCommand = (dirs: string[]): string | null => (dirs.length ? `mkdir -p -m 700 ${dirs.map(d => `'${d.replace(/'/g, `'\\''`)}'`).join(' ')}` : null);

/* ---- building an image from a Dockerfile ---- */

export interface BuildForm {
  tag: string;
  dir: string;
  source: 'git' | 'folder';
  url: string;
  ref: string;
  subdir: string;
  pull: boolean;
  dockerfileMode: 'inside' | 'paste';
  dockerfile: string;
  buildArgs: string;
}

const GIT_REF_RE = /^[A-Za-z0-9._/-]{1,100}$/;

/** Any absolute path, minus the ones that would expose the host itself or break the app. */
export function checkDir(dir: unknown, what: string): string {
  const d = value(dir).trim();
  if (!d.startsWith('/')) throw new FormError(`${what} must be an absolute path on the host`);
  if (d.length > 4096) throw new FormError(`${what} is too long`);
  if (d.includes('..')) throw new FormError(`${what} must not contain ".."`);
  if (!/^\/[A-Za-z0-9._/@+ -]*$/.test(d)) throw new FormError(`${what} contains characters that are not allowed`);
  const normalized = normalizeHostPath(d);
  if (!normalized) throw new FormError(`${what} is not a safe host path`);
  if (DENY.test(normalized)) throw new FormError(`${what} ${normalized} is refused: it would expose the host itself`);
  return normalized;
}

export function validateBuild(f: BuildForm): void {
  const ref = parseRef(value(f.tag).trim());
  if (!value(f.tag).trim() || !ref.repo) throw new FormError('An image tag is required');
  if (/\s/.test(value(f.tag))) throw new FormError('The image tag must not contain spaces');
  checkDir(f.dir, 'Build directory');
  if (f.source === 'git') {
    const problem = repoUrlProblem(value(f.url));
    if (problem) throw new FormError(problem);
    if (value(f.ref).trim() && !GIT_REF_RE.test(value(f.ref).trim())) throw new FormError('Branch or tag may only contain letters, digits, dots, dashes and slashes');
    const sub = value(f.subdir).trim();
    if (sub && (sub.startsWith('/') || sub.split('/').includes('..'))) throw new FormError('Subfolder must be a relative path without ".."');
  }
  if (f.dockerfileMode === 'paste') {
    if (!value(f.dockerfile).trim()) throw new FormError('Paste a Dockerfile or choose the one in the folder');
    if (tooBig(value(f.dockerfile))) throw new FormError('The Dockerfile is larger than 64 KB');
  } else {
    const df = value(f.dockerfile).trim();
    if (df && (df.startsWith('/') || df.split('/').includes('..') || !/^[A-Za-z0-9._/-]+$/.test(df))) throw new FormError('Dockerfile path must be a relative path without ".."');
  }
  parseBuildArgs(value(f.buildArgs));
}

export function parseBuildArgs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) throw new FormError(`Build arg "${line}" must be KEY=VALUE`);
    const key = line.slice(0, eq).trim();
    if (!ENV_KEY_RE.test(key)) throw new FormError(`"${key}" is not a valid build arg name`);
    out[key] = line.slice(eq + 1);
  }
  return out;
}

/** Directory the build runs in: the build directory, or its subfolder. */
export const contextDir = (f: BuildForm): string => {
  const sub = stripTrailingSlashes(value(f.subdir).trim());
  const dir = stripTrailingSlashes(f.dir);
  return sub ? `${dir}/${sub}` : dir;
};

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export const cloneCommand = (f: BuildForm): string => {
  const ref = value(f.ref).trim();
  return `git clone --depth 1${ref ? ` --branch ${q(ref)}` : ''} ${q(value(f.url).trim())} ${q(f.dir)}`;
};

export const pullCommand = (dir: string): string => `git -C ${q(dir)} pull --ff-only`;

export const isRepoCommand = (dir: string): string => `git -C ${q(dir)} rev-parse --is-inside-work-tree >/dev/null 2>&1; echo "__exit=$?"`;

/** Path to the Dockerfile used for this build (pasted, or the configured relative path). */
export function dockerfilePath(f: BuildForm): string {
  if (f.dockerfileMode === 'paste') return `${stripTrailingSlashes(f.dir)}/Dockerfile.container-manager`;
  const name = value(f.dockerfile).trim() || 'Dockerfile';
  return `${contextDir(f)}/${name}`;
}

/** The real build command; build args travel on the command line, so the log uses `buildPreview` instead. */
export function buildCommand(f: BuildForm): string {
  const args = Object.entries(parseBuildArgs(value(f.buildArgs))).map(([k, v]) => `--build-arg ${q(`${k}=${v}`)}`);
  return ['docker build', `-t ${q(value(f.tag).trim())}`, '-f', q(dockerfilePath(f)), ...args, q(contextDir(f))].join(' ');
}

/** Same command with build arg values masked, for the dialog preview and the job log. */
export function buildPreview(f: BuildForm): string {
  const args = Object.keys(parseBuildArgs(value(f.buildArgs))).map(k => `--build-arg ${k}=***`);
  return ['docker build', `-t ${value(f.tag).trim()}`, '-f', dockerfilePath(f), ...args, contextDir(f)].join(' ');
}

/** The run form of a build: the image is the tag just built, so it is never pulled again. */
export function runForBuild(f: BuildForm, run: Omit<ContainerForm, 'image'> & { image?: string }): ContainerForm {
  return { ...run, image: f.tag.trim(), pull: 'never' };
}

/** Folders a form would write to, for the writability pre-check: mount folders and a build directory. */
export const formDirs = (mountText: string): string[] => hostDirs(parseMounts(mountText));

/** One shell round trip that reports whether each path exists and can be created by the SSH user. */
export function dirProbe(paths: string[]): string | null {
  if (!paths.length) return null;
  const parts = paths.map(p => `if [ -e ${q(p)} ]; then { [ -w ${q(p)} ] && echo "w:${p}" || echo "x:${p}"; }; else p=$(dirname ${q(p)}); { [ -d "$p" ] && [ -w "$p" ] && echo "w:${p}" || echo "x:${p}"; }; fi`);
  return parts.join('; ');
}

/** Parses the output of `dirProbe` into a path -> writable map. */
export function parseDirProbe(out: string, paths: string[]): { path: string; writable: boolean }[] {
  const ok = new Set(out.split(/\r?\n/).filter(l => l.startsWith('w:')).map(l => l.slice(2).trim()));
  return paths.map(p => ({ path: p, writable: ok.has(p) }));
}
