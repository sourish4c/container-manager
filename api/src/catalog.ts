import crypto from 'node:crypto';
import { parseDocument } from 'yaml';
import { checkForm, FormError, toCompose, type BuildForm, type ContainerForm } from './container-deploy.js';
import { MAX_COMPOSE_BYTES } from './stack-deploy.js';
import { maskRepoUrl, normalizeHostPath, repoUrlProblem } from './util.js';

/**
 * The app catalog: a curated list of Compose stacks, single containers and Dockerfile builds that can be
 * deployed in one dialog. Everything here is pure: the install route renders a template with the values the
 * user typed, then hands the result to the same deploy actions the New stack and New container dialogs use.
 */

export const CATALOG_SCHEMA = 1;
export const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The sprite icons a template may pick; an empty name falls back to the category icon. */
export const CATALOG_ICONS = ['box', 'grid', 'store', 'activity', 'database', 'home', 'play', 'gear', 'cli', 'lan', 'file', 'server', 'layers', 'shield'] as const;
const VAR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_VALUE = 4096;

export type CatalogKind = 'stack' | 'container' | 'build';
export type VariableType = 'text' | 'port' | 'path' | 'password';

export interface CatalogVariable {
  key: string;
  label: string;
  type: VariableType;
  /** Value the dialog starts with. A generated password leaves this empty. */
  default?: string;
  required?: boolean;
  generate?: boolean;
  help?: string;
}

export interface CatalogMount { host: string; container: string; ro?: boolean }

export interface CatalogTemplate {
  id: string;
  name: string;
  kind: CatalogKind;
  category: string;
  description: string;
  version: string;
  home?: string;
  notes?: string;
  icon?: string;
  variables?: CatalogVariable[];
  /** kind "stack": the compose file, with ${VAR} references filled from the .env file. */
  compose?: string;
  /** kind "container": the app image, its published ports, mounts and restart policy. */
  image?: string;
  /** kind "container" and "build": the container that runs. */
  ports?: string;
  env?: string;
  mounts?: CatalogMount[];
  restart?: string;
  /** Create the bind-mount folders on the host before starting; false for mounts like the Docker socket. */
  createDirs?: boolean;
  /** kind "build": the repository and Dockerfile that are built on the host first. */
  repo?: string;
  ref?: string;
  subdir?: string;
  dockerfile?: string;
  buildArgs?: Record<string, string>;
}

export class CatalogError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export interface Finding {
  kind: string;
  service: string | null;
  detail: string;
  label: string;
  /** Needs an explicit confirmation in the install dialog. */
  severe: boolean;
}

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/* ---- validation ---- */

/** Checks one template. Returns a message, or null when it is usable. */
export function templateProblem(t: unknown): string | null {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return 'A template must be an object';
  const x = t as Record<string, unknown>;
  if (typeof x.id !== 'string' || !TEMPLATE_ID_RE.test(x.id)) return 'A template needs an id of lowercase letters, digits and dashes';
  if (typeof x.name !== 'string' || !x.name.trim() || x.name.length > 80) return `${x.id}: name is required (up to 80 characters)`;
  if (x.kind !== 'stack' && x.kind !== 'container' && x.kind !== 'build') return `${x.id}: kind must be stack, container or build`;
  if (typeof x.category !== 'string' || !x.category.trim() || x.category.length > 40) return `${x.id}: category is required`;
  if (typeof x.description !== 'string' || !x.description.trim() || x.description.length > 300) return `${x.id}: description is required (up to 300 characters)`;
  if (typeof x.version !== 'string' || !/^\d+(\.\d+){0,2}$/.test(x.version)) return `${x.id}: version must look like 1 or 1.2.3`;
  if (x.home != null && (typeof x.home !== 'string' || !/^https?:\/\//.test(x.home))) return `${x.id}: home must be an http(s) URL`;
  if (x.icon != null && (typeof x.icon !== 'string' || !(CATALOG_ICONS as readonly string[]).includes(x.icon))) return `${x.id}: unknown icon`;
  if (x.notes != null && (typeof x.notes !== 'string' || x.notes.length > 600)) return `${x.id}: notes is too long`;

  const vars = x.variables ?? [];
  if (!Array.isArray(vars)) return `${x.id}: variables must be a list`;
  const keys = new Set<string>();
  for (const v of vars as Record<string, unknown>[]) {
    if (!v || typeof v !== 'object') return `${x.id}: a variable must be an object`;
    if (typeof v.key !== 'string' || !VAR_KEY_RE.test(v.key) || FORBIDDEN_KEYS.has(v.key)) return `${x.id}: "${String(v.key)}" is not a variable name`;
    if (keys.has(v.key)) return `${x.id}: variable ${v.key} is listed twice`;
    keys.add(v.key);
    if (typeof v.label !== 'string' || !v.label.trim()) return `${x.id}: variable ${v.key} needs a label`;
    if (v.type !== 'text' && v.type !== 'port' && v.type !== 'path' && v.type !== 'password') return `${x.id}: variable ${v.key} has an unknown type`;
    if (v.default != null && typeof v.default !== 'string' && typeof v.default !== 'number') return `${x.id}: variable ${v.key} has an invalid default`;
    if (v.generate === true && v.type !== 'password') return `${x.id}: only password variables can be generated`;
    if (v.help != null && (typeof v.help !== 'string' || v.help.length > 300)) return `${x.id}: variable ${v.key} help is too long`;
  }

  if (x.kind === 'stack') {
    if (typeof x.compose !== 'string' || !x.compose.trim()) return `${x.id}: a stack template needs a compose file`;
    const bytes = Buffer.byteLength(x.compose);
    if (bytes > MAX_COMPOSE_BYTES) return `${x.id}: the compose file is larger than ${MAX_COMPOSE_BYTES / 1024} KB`;
    if (x.compose.includes('\0')) return `${x.id}: the compose file must be text`;
    const problem = composeShapeProblem(x.compose);
    if (problem) return `${x.id}: ${problem}`;
  }
  if (x.kind === 'container') {
    if (typeof x.image !== 'string' || !x.image.trim()) return `${x.id}: a container template needs an image`;
  }
  if (x.kind === 'build') {
    const spec = buildSpecProblem({ repo: x.repo, ref: x.ref, subdir: x.subdir, dockerfile: x.dockerfile, buildArgs: x.buildArgs });
    if (spec) return `${x.id}: ${spec}`;
  }
  if (x.mounts != null) {
    if (!Array.isArray(x.mounts)) return `${x.id}: mounts must be a list`;
    for (const m of x.mounts as Record<string, unknown>[]) {
      if (!m || typeof m.host !== 'string' || typeof m.container !== 'string') return `${x.id}: every mount needs host and container paths`;
    }
  }
  return null;
}

/** A compose file must be YAML with a services map, so a template cannot install an empty stack. */
function composeShapeProblem(compose: string): string | null {
  const parsed = parseDocument(compose);
  if (parsed.errors.length) return `the compose file is not valid YAML: ${parsed.errors[0]!.message.split('\n')[0]}`;
  const doc = parsed.toJS() as unknown;
  if (!doc || typeof doc !== 'object') return 'the compose file has no services';
  const services = (doc as Record<string, unknown>).services;
  if (!services || typeof services !== 'object' || !Object.keys(services).length) return 'the compose file has no services';
  return null;
}

export function validateCatalog(list: unknown): string | null {
  if (!Array.isArray(list) || !list.length) return 'The catalog is empty';
  const ids = new Set<string>();
  for (const t of list) {
    const problem = templateProblem(t);
    if (problem) return problem;
    const id = (t as CatalogTemplate).id;
    if (ids.has(id)) return `Template ${id} is listed twice`;
    ids.add(id);
  }
  return null;
}

const BUILD_REF_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const BUILD_ARG_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The build half of validateBuild(), usable before a build directory exists on the host. */
export function buildSpecProblem(t: { repo?: unknown; ref?: unknown; subdir?: unknown; dockerfile?: unknown; buildArgs?: unknown }): string | null {
  const repo = typeof t.repo === 'string' ? t.repo.trim() : '';
  const repoProblem = repoUrlProblem(repo);
  if (repoProblem) return repoProblem.replace(/^The /, 'the ');
  if (t.ref != null && (typeof t.ref !== 'string' || (t.ref && !BUILD_REF_RE.test(t.ref)))) return 'the branch or tag may only contain letters, digits, dots, dashes and slashes';
  if (t.subdir != null) {
    const sub = typeof t.subdir === 'string' ? t.subdir : '';
    if (sub.startsWith('/') || sub.split('/').includes('..')) return 'the subfolder must be a relative path without ".."';
  }
  if (t.dockerfile != null && typeof t.dockerfile !== 'string') return 'the Dockerfile path must be text';
  const df = typeof t.dockerfile === 'string' ? t.dockerfile.trim() : '';
  if (df && (df.startsWith('/') || df.split('/').includes('..') || !/^[A-Za-z0-9._/-]+$/.test(df))) return 'the Dockerfile path must be a relative path without ".."';
  if (t.buildArgs != null) {
    if (typeof t.buildArgs !== 'object' || Array.isArray(t.buildArgs)) return 'build arguments must be an object';
    for (const [k, v] of Object.entries(t.buildArgs as Record<string, unknown>)) {
      if (!BUILD_ARG_RE.test(k) || FORBIDDEN_KEYS.has(k) || typeof v !== 'string' || v.length > MAX_VALUE || /[\r\n\0]/.test(v)) return `build argument ${k} is not usable`;
    }
  }
  return null;
}

/* ---- values ---- */

/** Defaults merged with what the user typed, with every value checked. Throws CatalogError. */
export function mergeValues(t: CatalogTemplate, raw: unknown): Record<string, string> {
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) throw new CatalogError('Invalid values');
  const input = (raw ?? {}) as Record<string, unknown>;
  const vars = t.variables ?? [];
  for (const key of Object.keys(input)) if (!vars.some(v => v.key === key)) throw new CatalogError(`Unknown variable ${key}`);
  const out: Record<string, string> = {};
  for (const v of vars) {
    const given = has(input, v.key) ? input[v.key] : undefined;
    if (given != null && typeof given !== 'string') throw new CatalogError(`${v.label} must be text`);
    let value = (given ?? '').trim();
    if (!value && v.default != null) value = String(v.default).trim();
    if (!value && v.generate) throw new CatalogError(`${v.label} must be generated or typed in`);
    if (!value && v.required) throw new CatalogError(`${v.label} is required`);
    if (value) {
      if (value.length > MAX_VALUE) throw new CatalogError(`${v.label} is too long`);
      if (/[\r\n\0]/.test(value)) throw new CatalogError(`${v.label} must be a single line`);
      if (v.type === 'port') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 65535) throw new CatalogError(`${v.label} must be a port between 1 and 65535`);
      }
      if (v.type === 'path') {
        if (!/^\/[A-Za-z0-9._/@+ -]*$/.test(value) || value.includes('..')) throw new CatalogError(`${v.label} must be an absolute path on the host`);
      }
    }
    out[v.key] = value;
  }
  return out;
}

/** The defaults only, for the catalog list and for risk scanning. Never throws. */
export function defaultValues(t: CatalogTemplate): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of t.variables ?? []) out[v.key] = v.generate ? '' : String(v.default ?? '');
  return out;
}

/** Fills ${KEY} and ${KEY:-fallback} in the template text that is not a compose file (ports, mounts, images). */
export function substitute(text: string, values: Record<string, string>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, key: string, fallback: string | undefined) => {
    const v = values[key];
    return v !== undefined && v !== '' ? v : fallback ?? '';
  });
}

const ENV_SAFE = /^[A-Za-z0-9_./:@%+,-]*$/;
const envValue = (v: string): string => (ENV_SAFE.test(v) ? v : JSON.stringify(v));

/** The .env file: the template's own defaults overridden by the values the user chose. */
export function renderEnv(t: CatalogTemplate, values: Record<string, string>): string {
  const out = new Map<string, string>();
  for (const raw of (t.env ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    out.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  for (const [k, v] of Object.entries(values)) out.set(k, v);
  return [...out].map(([k, v]) => `${k}=${envValue(v)}`).join('\n');
}

/* ---- rendering ---- */

export interface Rendered {
  kind: CatalogKind;
  name: string;
  /** The compose file that is written to the host (for a build: the one-service file of the container started after it). */
  compose: string;
  /** The .env file, rendered from the same values: this is what the stack interpolates. */
  env: string;
  findings: Finding[];
  notes: string | null;
  /** kind "container": the container that is created. */
  form: ContainerForm | null;
  /** kind "build": what is cloned and built; the directory is filled in once the host's home is known. */
  build: BuildForm | null;
  /** kind "build": the container started from the image the build produced. */
  run: Omit<ContainerForm, 'image'> | null;
  /** kind "build": a readable description of the build, for the dialog. */
  recipe: string | null;
}

function containerForm(t: CatalogTemplate, name: string, values: Record<string, string>): ContainerForm {
  const mounts = (t.mounts ?? []).map(m => `${substitute(m.host, values)}:${substitute(m.container, values)}${m.ro ? ':ro' : ''}`).join('\n');
  return {
    name,
    image: substitute(t.image ?? '', values),
    ports: substitute(t.ports ?? '', values),
    env: renderEnv(t, values),
    mounts,
    restart: t.restart ?? 'unless-stopped',
    network: '',
    command: '',
    pull: 'missing',
    createDirs: t.createDirs !== false,
  };
}

function runForm(t: CatalogTemplate, name: string, values: Record<string, string>): Omit<ContainerForm, 'image'> {
  return {
    name,
    ports: substitute(t.ports ?? '', values),
    env: renderEnv(t, values),
    mounts: (t.mounts ?? []).map(m => `${substitute(m.host, values)}:${substitute(m.container, values)}${m.ro ? ':ro' : ''}`).join('\n'),
    restart: t.restart ?? 'unless-stopped',
    network: '',
    command: '',
    pull: 'never',
    createDirs: t.createDirs !== false,
  };
}

function buildForm(t: CatalogTemplate, name: string): BuildForm {
  return {
    tag: `${name}:local`,
    dir: '',
    source: 'git',
    url: (t.repo ?? '').trim(),
    ref: (t.ref ?? 'main').trim(),
    subdir: (t.subdir ?? '').trim(),
    pull: false,
    dockerfileMode: 'inside',
    dockerfile: (t.dockerfile ?? 'Dockerfile').trim(),
    buildArgs: Object.entries(t.buildArgs ?? {}).map(([k, v]) => `${k}=${substitute(v, {})}`).join('\n'),
  };
}

/** Renders a template with the user's values. Throws CatalogError for anything that cannot be deployed. */
export function renderInstall(t: CatalogTemplate, name: string, rawValues: unknown): Rendered {
  const values = mergeValues(t, rawValues);
  const notes = t.notes ?? null;
  if (t.kind === 'stack') {
    const compose = t.compose ?? '';
    const shape = composeShapeProblem(compose);
    if (shape) throw new CatalogError(`${t.name}: ${shape}`);
    return { kind: 'stack', name, compose, env: renderEnv(t, values), findings: composeFindings(compose), notes, form: null, build: null, run: null, recipe: null };
  }
  if (t.kind === 'container') {
    const form = containerForm(t, name, values);
    try { checkForm(form); } catch (e) { if (e instanceof FormError) throw new CatalogError(`${t.name}: ${e.message}`); throw e; }
    const compose = toCompose(form);
    return { kind: 'container', name, compose, env: renderEnv(t, values), findings: composeFindings(compose), notes, form, build: null, run: null, recipe: null };
  }
  const spec = buildSpecProblem(t);
  if (spec) throw new CatalogError(`${t.name}: ${spec}`);
  const build = buildForm(t, name);
  const run = runForm(t, name, values);
  try { checkForm({ ...run, image: build.tag }); } catch (e) { if (e instanceof FormError) throw new CatalogError(`${t.name}: ${e.message}`); throw e; }
  const compose = toCompose({ ...run, image: build.tag });
  const args = build.buildArgs ? parseArgNames(build.buildArgs) : [];
  const file = build.dockerfile && build.dockerfile !== 'Dockerfile' ? ` -f ${build.dockerfile}` : '';
  const recipe = [
    `git clone --depth 1${build.ref ? ` --branch ${build.ref}` : ''} ${maskRepoUrl(build.url)}`,
    `docker build -t ${build.tag}${args.length ? ` ${args.map(a => `--build-arg ${a}=***`).join(' ')}` : ''}${file} ${build.subdir ? `${build.subdir}` : '.'}`,
    `docker compose -p ${name} up -d`,
  ].join('\n');
  return { kind: 'build', name, compose, env: renderEnv(t, values), findings: composeFindings(compose), notes, form: null, build, run, recipe };
}

function parseArgNames(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) out.push(line.slice(0, eq));
  }
  return out;
}

/* ---- safety ---- */

const RISK_LABEL: Record<string, string> = {
  privileged: 'privileged mode',
  'host-network': 'host networking',
  'host-pid': 'host PID namespace',
  'host-ipc': 'host IPC namespace',
  'host-userns': 'host user namespace',
  capabilities: 'extra capabilities',
  devices: 'host devices',
  'host-path': 'a host path with special access',
  'docker-socket': 'the Docker socket',
  build: 'builds an image from source',
};

/** Why a bind-mounted host path is sensitive, or null when it is an ordinary folder. */
function hostPathRisk(path: string): string | null {
  const clean = normalizeHostPath(path);
  if (!clean) return `${path} with an unsafe path`;
  if (clean === '/var/run/docker.sock' || clean === '/run/docker.sock') return 'the Docker socket';
  if (clean === '/') return 'the host root';
  if (/^\/(etc|proc|sys|dev|boot|root|var\/run)(\/|$)/.test(clean)) return `${clean} with special access`;
  return null;
}

/** Flags the compose constructs that give a container more power than an app normally needs. */
export function composeFindings(compose: string): Finding[] {
  let doc: Record<string, any>;
  try { doc = parseDocument(compose).toJS() as Record<string, any>; } catch { return []; }
  const services = doc?.services && typeof doc.services === 'object' ? doc.services as Record<string, any> : {};
  const out: Finding[] = [];
  const add = (kind: string, service: string, detail: string, severe = true) => out.push({ kind, service, detail, label: RISK_LABEL[kind] ?? kind, severe });
  for (const [svc, s] of Object.entries(services)) {
    if (!s || typeof s !== 'object') continue;
    if (s.privileged === true) add('privileged', svc, `${svc} runs privileged`);
    if (s.network_mode === 'host') add('host-network', svc, `${svc} uses the host network`);
    if (s.pid === 'host') add('host-pid', svc, `${svc} uses the host PID namespace`);
    if (s.ipc === 'host') add('host-ipc', svc, `${svc} uses the host IPC namespace`);
    if (s.userns_mode === 'host') add('host-userns', svc, `${svc} uses the host user namespace`);
    if (Array.isArray(s.cap_add) && s.cap_add.length) add('capabilities', svc, `${svc} adds capabilities ${s.cap_add.join(', ')}`);
    if (Array.isArray(s.devices) && s.devices.length) add('devices', svc, `${svc} passes host devices`);
    if (s.build) add('build', svc, `${svc} is built from source`, false);
    for (const vol of Array.isArray(s.volumes) ? s.volumes : []) {
      const host = typeof vol === 'string' ? vol.split(':')[0] : (vol && typeof vol === 'object' && vol.type === 'bind' ? vol.source : null);
      if (typeof host !== 'string' || !host.startsWith('/')) continue;
      const risk = hostPathRisk(host);
      if (!risk) continue;
      if (risk === 'the Docker socket') add('docker-socket', svc, `${svc} mounts the Docker socket`);
      else add('host-path', svc, `${svc} mounts ${host}`);
    }
  }
  const seen = new Set<string>();
  return out.filter(f => (seen.has(`${f.kind}|${f.service}|${f.detail}`) ? false : (seen.add(`${f.kind}|${f.service}|${f.detail}`), true)));
}

/* ---- the catalog view ---- */

export interface CatalogView {
  id: string; name: string; kind: CatalogKind; category: string; description: string; version: string;
  home: string | null; notes: string | null; variables: CatalogVariable[]; services: number | null;
  image: string | null; repo: string | null; findings: Finding[]; risky: boolean; icon: string;
  /** true for a template that ships with the image, false for one the user added. */
  builtin: boolean;
}

const CATEGORY_ICON: Record<string, string> = {
  Monitoring: 'activity', Media: 'play', Database: 'database', Development: 'cli', Tools: 'gear',
  Networking: 'lan', 'Home Automation': 'home', Web: 'external', Files: 'file',
};

export const categoryIcon = (category: string): string => CATEGORY_ICON[category] ?? 'box';

/** What the list endpoint returns: enough for the page and the install dialog, never the compose text. */
export function catalogView(t: CatalogTemplate, builtin = true): CatalogView {
  const vars = (t.variables ?? []).map(v => ({ ...v, default: v.generate ? '' : String(v.default ?? ''), required: !!v.required, generate: !!v.generate, help: v.help ?? '' }));
  let services: number | null = null;
  if (t.kind === 'stack') {
    try {
      const doc = parseDocument(t.compose ?? '').toJS() as Record<string, any>;
      services = doc?.services && typeof doc.services === 'object' ? Object.keys(doc.services).length : null;
    } catch { services = null; }
  }
  const findings = templateFindings(t);
  return {
    id: t.id, name: t.name, kind: t.kind, category: t.category, description: t.description, version: t.version,
    home: t.home ?? null, notes: t.notes ?? null, variables: vars, services,
    image: t.image ?? null, repo: t.repo ?? null, findings, risky: findings.some(f => f.severe), icon: t.icon ?? categoryIcon(t.category), builtin,
  };
}

/** Risk scan for the list, before any value is known. Never throws. */
export function templateFindings(t: CatalogTemplate): Finding[] {
  try {
    if (t.kind === 'stack') return composeFindings(t.compose ?? '');
    const values = defaultValues(t);
    if (t.kind === 'container') return composeFindings(toCompose(containerForm(t, t.id, values)));
    const build = buildForm(t, t.id);
    const run = runForm(t, t.id, values);
    return composeFindings(toCompose({ ...run, image: build.tag }));
  } catch { return []; }
}

/** Hash of the values a stack was installed with, so a later template change can be recognised without storing secrets. */
export function valuesHash(values: Record<string, string>): string {
  const sorted = Object.keys(values).sort().map(k => `${k}=${values[k]}`).join('\n');
  return crypto.createHash('sha256').update(sorted).digest('hex').slice(0, 32);
}


/* ---- user-added templates ---- */

/** A stable id for a template created from its display name. Scanned by hand, so no regex runs over the input. */
export function slugify(name: string): string {
  const cleaned = String(name ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const parts: string[] = [];
  let cur = '';
  for (const ch of cleaned) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) cur += ch;
    else if (cur) { parts.push(cur); cur = ''; }
  }
  if (cur) parts.push(cur);
  let out = parts.join('-').slice(0, 62);
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out && TEMPLATE_ID_RE.test(out) ? out : 'app';
}

/** "ADMIN_PASSWORD" -> "Admin password". */
export function humanLabel(key: string): string {
  const words = key.toLowerCase().split('_').filter(Boolean);
  if (!words.length) return key;
  return words.map((w, i) => (i === 0 ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');
}

function parseEnvText(env: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of env.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    if (!VAR_KEY_RE.test(key)) continue;
    let v = line.slice(i + 1).trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    out.set(key, v);
  }
  return out;
}

/**
 * Variables a template needs, guessed from the recipe: ${VAR} references in the compose file (or in the
 * ports and mounts of a container/build recipe) plus the keys of its .env text. Every suggestion is meant
 * to be edited in the Add app dialog; nothing here is mandatory.
 */
export function extractVariables(t: Pick<CatalogTemplate, 'kind' | 'compose' | 'env' | 'ports' | 'image' | 'mounts'>): CatalogVariable[] {
  const envMap = parseEnvText(t.env ?? '');
  const order: string[] = [];
  const seen = new Set<string>();
  const inline = new Map<string, string>();
  const add = (key: string, dflt?: string): void => {
    if (!VAR_KEY_RE.test(key)) return;
    if (!seen.has(key)) { seen.add(key); order.push(key); }
    if (dflt !== undefined && !inline.has(key)) inline.set(key, dflt);
  };
  const scan = (text: string): void => {
    // ${VAR} and ${VAR:-default}; $$ is compose's escape for a literal $, so it is skipped. $VAR works too.
    const re = /(?<!\$)\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|(?<!\$)\$([A-Za-z_][A-Za-z0-9_]*)/g;
    for (const m of text.matchAll(re)) add(m[1] ?? m[3]!, m[2]);
  };
  scan([t.compose ?? '', t.ports ?? '', t.image ?? '', ...(t.mounts ?? []).flatMap(m => [m.host, m.container])].join('\n'));
  const usesEnvFile = t.kind === 'stack' && /\benv_file\b/.test(t.compose ?? '');
  if (t.kind !== 'stack' || usesEnvFile) for (const key of envMap.keys()) add(key);

  return order.map(key => {
    const fromEnv = envMap.get(key);
    const value = fromEnv ?? inline.get(key) ?? '';
    const lower = key.toLowerCase();
    const n = Number(value);
    let type: VariableType = 'text';
    if ((lower === 'port' || lower.endsWith('_port')) && (value === '' || (Number.isInteger(n) && n >= 1 && n <= 65535))) type = 'port';
    else if (value.startsWith('/')) type = 'path';
    else if (/pass|secret|token|api_?key/.test(lower)) type = 'password';
    if (type === 'password') {
      return { key, label: humanLabel(key), type, default: '', required: true, generate: !!value, help: '' };
    }
    return { key, label: humanLabel(key), type, default: value, required: false, generate: false, help: '' };
  });
}

function asString(v: unknown, max = MAX_VALUE): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function normalizeVariable(v: unknown): CatalogVariable {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new CatalogError('A variable must be an object');
  const x = v as Record<string, unknown>;
  const key = asString(x.key, 100).trim();
  const type: VariableType = x.type === 'port' || x.type === 'path' || x.type === 'password' ? x.type : 'text';
  const out: CatalogVariable = {
    key,
    label: asString(x.label, 120).trim() || humanLabel(key),
    type,
    default: x.default == null ? '' : asString(x.default).trim(),
    required: !!x.required,
    generate: !!x.generate,
    help: asString(x.help, 300).trim(),
  };
  if (type === 'password') {
    if (out.default) throw new CatalogError(`Variable ${key || 'password'} is a password: a default value cannot be stored. Tick Generate or leave it empty and required.`);
    if (!out.required && !out.generate) throw new CatalogError(`Variable ${key || 'password'} is a password: tick Generate or mark it required so the install dialog asks for it.`);
  }
  if (out.generate && type !== 'password') throw new CatalogError(`Only password variables can be generated (${key || 'variable'})`);
  return out;
}

/** Turns the Add app request into a template: only known fields survive, and the result is validated. */
export function templateFromInput(input: unknown, id: string): CatalogTemplate {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CatalogError('Invalid template');
  const b = input as Record<string, any>;
  const kind: CatalogKind = b.kind === 'container' || b.kind === 'build' ? b.kind : 'stack';
  const t: CatalogTemplate = {
    id,
    name: asString(b.name, 80).trim(),
    kind,
    category: asString(b.category, 40).trim() || 'Other',
    description: asString(b.description, 300).trim(),
    version: asString(b.version, 12).trim() || '1',
  };
  const home = asString(b.home, 400).trim(); if (home) t.home = home;
  const notes = asString(b.notes, 600).trim(); if (notes) t.notes = notes;
  const icon = asString(b.icon, 40).trim(); if (icon) t.icon = icon;
  if (Array.isArray(b.variables)) t.variables = b.variables.map(normalizeVariable);

  if (kind === 'stack') {
    t.compose = asString(b.compose, 256 * 1024);
    const env = asString(b.env, 256 * 1024); if (env.trim()) t.env = env;
  } else {
    if (kind === 'container') t.image = asString(b.image, 400).trim();
    const ports = asString(b.ports, 4000).trim(); if (ports) t.ports = ports;
    const env = asString(b.env, 64 * 1024); if (env.trim()) t.env = env;
    if (Array.isArray(b.mounts)) {
      const mounts = b.mounts
        .filter((m: any) => m && typeof m.host === 'string' && typeof m.container === 'string')
        .map((m: any) => ({ host: String(m.host).trim(), container: String(m.container).trim(), ...(m.ro ? { ro: true } : {}) }));
      if (mounts.length) t.mounts = mounts;
    }
    const restart = asString(b.restart, 20).trim(); if (restart) t.restart = restart;
    if (b.createDirs === false) t.createDirs = false;
    if (kind === 'build') {
      t.repo = asString(b.repo, 400).trim();
      t.ref = asString(b.ref, 100).trim() || 'main';
      const sub = asString(b.subdir, 200).trim(); if (sub) t.subdir = sub;
      t.dockerfile = asString(b.dockerfile, 200).trim() || 'Dockerfile';
      if (b.buildArgs && typeof b.buildArgs === 'object' && !Array.isArray(b.buildArgs)) {
        const entries = Object.entries(b.buildArgs as Record<string, unknown>).filter(([, v]) => typeof v === 'string') as [string, string][];
        if (entries.length) t.buildArgs = Object.fromEntries(entries);
      }
    }
  }
  if (!t.variables) t.variables = extractVariables(t);
  const problem = templateProblem(t);
  if (problem) throw new CatalogError(problem);
  return t;
}
