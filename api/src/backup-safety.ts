/** Validation helpers for untrusted snapshot manifests and restored Compose files. */
import path from 'node:path';
import { isProtectedPath, isWithin } from './backup-plan.js';
import { normalizeHostPath } from './util.js';
export { normalizeHostPath };

const CONTROL_RE = /[\r\n\0\t]/;
const SOURCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/;

function safeArchiveFile(raw: unknown, prefix: string): boolean {
  if (typeof raw !== 'string' || !raw || raw.length > 200 || CONTROL_RE.test(raw) || raw.includes('\\')) return false;
  const parts = raw.split('/');
  if (parts.length !== 2 || parts[0] !== prefix) return false;
  const name = parts[1] ?? '';
  return name !== '.' && name !== '..' && FILE_NAME_RE.test(name);
}

function safeManifestPath(raw: unknown): boolean {
  if (raw === 'manifest.json' || raw === 'RESTORE.md') return true;
  for (const prefix of ['volumes', 'binds', 'stack', 'db', 'config']) if (safeArchiveFile(raw, prefix)) return true;
  return false;
}

/** Returns a problem sentence when a manifest is malformed or contains unsafe paths. */
export function validateSnapshotManifest(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'The snapshot manifest is not a valid object.';
  const m = input as Record<string, any>;
  if (m.schema !== 1) return 'Unsupported snapshot manifest schema.';
  const source = m.source;
  if (!source || typeof source !== 'object' || !['stack', 'container', 'volume'].includes(source.kind)) return 'The archive has no valid Container Manager manifest.';
  if (typeof source.name !== 'string' || !SOURCE_NAME_RE.test(source.name)) return 'The snapshot source name is invalid.';

  if (m.stackFolder !== undefined && m.stackFolder !== null) {
    if (typeof m.stackFolder !== 'object' || Array.isArray(m.stackFolder)) return 'The snapshot stack folder description is invalid.';
    if (m.stackFolder.path !== undefined && m.stackFolder.path !== null && normalizeHostPath(m.stackFolder.path) === null) return 'The snapshot contains an unsafe stack folder path.';
  }

  if (m.containers !== undefined) {
    if (!Array.isArray(m.containers)) return 'The snapshot container list is invalid.';
    for (const c of m.containers) {
      if (!c || typeof c !== 'object' || typeof c.name !== 'string' || c.name.length > 120 || CONTROL_RE.test(c.name)) return 'The snapshot contains an invalid container entry.';
    }
  }

  if (m.volumes !== undefined) {
    if (!Array.isArray(m.volumes)) return 'The snapshot volume list is invalid.';
    for (const v of m.volumes) {
      if (!v || typeof v !== 'object' || (v.type !== 'volume' && v.type !== 'bind')) return 'The snapshot contains an invalid volume entry.';
      if (typeof v.name !== 'string' || !v.name.trim() || v.name.length > 255) return 'The snapshot contains an invalid volume or bind name.';
      if (v.type === 'volume' && !VOLUME_NAME_RE.test(v.name)) return `The snapshot contains an invalid Docker volume name: ${v.name.slice(0, 60)}`;
      if (v.type === 'bind') {
        const sourcePath = v.source ?? v.name;
        if (normalizeHostPath(sourcePath) === null) return 'The snapshot contains an unsafe bind mount source.';
      }
      if (v.file !== undefined && v.file !== null && !safeArchiveFile(v.file, v.type === 'volume' ? 'volumes' : 'binds')) return 'The snapshot contains an unsafe volume archive path.';
    }
  }

  if (m.databases !== undefined) {
    if (!Array.isArray(m.databases)) return 'The snapshot database list is invalid.';
    for (const d of m.databases) {
      if (!d || typeof d !== 'object' || typeof d.service !== 'string' || !SERVICE_NAME_RE.test(d.service)) return 'The snapshot contains an invalid database service.';
      if (d.file !== undefined && d.file !== null && !safeArchiveFile(d.file, 'db')) return 'The snapshot contains an unsafe database dump path.';
    }
  }

  if (m.files !== undefined) {
    if (!m.files || typeof m.files !== 'object' || Array.isArray(m.files)) return 'The snapshot file map is invalid.';
    for (const list of Object.values(m.files)) {
      if (!Array.isArray(list) || list.some(x => !safeManifestPath(x))) return 'The snapshot contains an unsafe file path.';
    }
  }
  return null;
}

export interface ComposeRiskOptions {
  imported: boolean;
  allowedRoot?: string;
  finalRoot?: string;
  /** Raw Compose output that still carries `env_file` paths (`--no-normalize --no-path-resolution --no-interpolate --no-env-resolution`). */
  rawConfig?: unknown;
  /** Docker named volumes actually included in the snapshot manifest. */
  manifestVolumes?: string[];
  /** Named volumes that already exist on the destination host. */
  existingVolumes?: Iterable<string>;
}

function shortVolumeSource(raw: string): string | null {
  if (!raw.startsWith('/') && !raw.startsWith('.') && !raw.startsWith('~')) return null; // named volume
  const source = raw.split(':')[0] ?? '';
  if (!source) return null;
  return source;
}

function allowedRootsOf(opts: ComposeRiskOptions): string[] {
  return [opts.allowedRoot, opts.finalRoot]
    .map(root => root ? normalizeHostPath(root) ?? null : null)
    .filter((root): root is string => !!root);
}

/** Checks a Compose file/env_file/secret/config path against the restored stack roots and protected host paths. */
function composePathProblem(raw: unknown, roots: string[], imported: boolean, label: string): string | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 1000 || CONTROL_RE.test(raw) || raw.includes('\\')) {
    return `${label} has an unsafe path.`;
  }
  if (raw.startsWith('~/')) return `${label} must stay inside the restored stack folder, not use ~.`;
  if (raw.startsWith('/')) {
    const norm = normalizeHostPath(raw);
    if (!norm) return `${label} has an unsafe path: ${raw.slice(0, 80)}.`;
    if (isProtectedPath(norm)) return `${label} reads a protected host path: ${norm}.`;
    if (imported && roots.length > 0 && !roots.some(root => isWithin(norm, root))) {
      return `${label} reads a host path outside the restored stack folder: ${norm}.`;
    }
    return null;
  }
  // A relative path in a raw config is resolved against each possible project directory (probe and final restore folders).
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return `${label} escapes the restored stack folder: ${raw.slice(0, 80)}.`;
  }
  for (const root of roots) {
    const candidate = normalizeHostPath(`${root}/${normalized}`);
    if (!candidate || !isWithin(candidate, root)) return `${label} escapes the restored stack folder: ${raw.slice(0, 80)}.`;
    if (isProtectedPath(candidate)) return `${label} reads a protected host path: ${candidate}.`;
  }
  return null;
}

function envFilePaths(raw: unknown): { paths: string[]; problem?: string } {
  if (typeof raw === 'string') return { paths: [raw] };
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string') out.push(item);
      else if (item && typeof item === 'object' && typeof (item as any).path === 'string') out.push((item as any).path);
      else return { paths: [], problem: 'invalid entry' };
    }
    return { paths: out };
  }
  if (raw && typeof raw === 'object' && typeof (raw as any).path === 'string') return { paths: [(raw as any).path] };
  return { paths: [], problem: 'invalid entry' };
}

function checkEnvFiles(config: unknown, roots: string[], opts: ComposeRiskOptions): string | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const services = (config as Record<string, any>).services;
  if (!services || typeof services !== 'object' || Array.isArray(services)) return null;
  for (const [name, rawService] of Object.entries(services)) {
    if (!rawService || typeof rawService !== 'object') continue;
    const s = rawService as Record<string, any>;
    if (s.env_file === undefined) continue;
    const parsed = envFilePaths(s.env_file);
    if (parsed.problem) return `Service ${name} has an invalid env_file entry.`;
    for (const file of parsed.paths) {
      const bad = composePathProblem(file, roots, opts.imported, `Service ${name} env_file`);
      if (bad) return bad;
    }
  }
  return null;
}

function checkSecretConfigFiles(config: unknown, roots: string[], opts: ComposeRiskOptions): string | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const c = config as Record<string, any>;
  for (const [section, noun] of [['secrets', 'secret'], ['configs', 'config']] as const) {
    const entries = c[section];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    for (const [key, raw] of Object.entries(entries)) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, any>;
      if (entry.file !== undefined) {
        const bad = composePathProblem(entry.file, roots, opts.imported, `Top-level ${noun} ${key}`);
        if (bad) return bad;
      }
      if (opts.imported && entry.external === true) return `Top-level ${noun} ${key} is an external host resource, not part of this snapshot.`;
      if (opts.imported && entry.environment !== undefined) return `Top-level ${noun} ${key} reads an environment variable; imported restores must use files inside the stack folder.`;
    }
  }
  return null;
}

export interface NamedVolumeRef {
  service: string;
  sourceKey: string;
  /** Actual Docker volume name the Compose project would mount. */
  name: string;
  external: boolean;
  /** A fixed `name:` that differs from the project's default prefix, so it can point at another stack's volume. */
  customName: boolean;
}

/** The named Docker volumes a normalized Compose project mounts, including their actual Docker names. */
export function composeNamedVolumeRefs(config: unknown): NamedVolumeRef[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const root = config as Record<string, any>;
  const services = root.services;
  if (!services || typeof services !== 'object' || Array.isArray(services)) return [];
  const top = root.volumes && typeof root.volumes === 'object' && !Array.isArray(root.volumes) ? root.volumes as Record<string, any> : {};
  const project = typeof root.name === 'string' && root.name ? root.name : '';
  const out: NamedVolumeRef[] = [];
  for (const [service, rawService] of Object.entries(services)) {
    if (!rawService || typeof rawService !== 'object') continue;
    const volumes = Array.isArray((rawService as Record<string, any>).volumes) ? (rawService as Record<string, any>).volumes as unknown[] : [];
    for (const raw of volumes) {
      let type = '', source = '';
      if (typeof raw === 'string') {
        const first = raw.split(':')[0] ?? '';
        if (!first || first.startsWith('/') || first.startsWith('.') || first.startsWith('~')) continue;
        type = 'volume'; source = first;
      } else if (raw && typeof raw === 'object') {
        const v = raw as Record<string, any>;
        type = typeof v.type === 'string' ? v.type : '';
        source = typeof v.source === 'string' ? v.source : '';
      }
      if (type !== 'volume' || !source) continue;
      const entry = top[source] && typeof top[source] === 'object' ? top[source] as Record<string, any> : undefined;
      const explicit = typeof entry?.name === 'string' && entry.name ? entry.name : '';
      const defaultName = project ? `${project}_${source}` : source;
      const name = explicit || defaultName;
      out.push({ service, sourceKey: source, name, external: entry?.external === true, customName: !!explicit && (!project || explicit !== defaultName) });
    }
  }
  return out;
}

/** Checks only the file references that Compose would read while rendering config (`env_file`, secrets, configs). */
export function composeInputRisk(config: unknown, opts: ComposeRiskOptions): string | null {
  const roots = allowedRootsOf(opts);
  for (const candidate of [config, opts.rawConfig]) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const secretProblem = checkSecretConfigFiles(candidate, roots, opts);
    if (secretProblem) return secretProblem;
    const envProblem = checkEnvFiles(candidate, roots, opts);
    if (envProblem) return envProblem;
  }
  return null;
}

/** Refuses restored Compose projects that request host-level privileges or read outside safe paths. */
export function composeRestoreRisk(config: unknown, opts: ComposeRiskOptions): string | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return 'The Compose file did not produce a valid configuration.';
  const services = (config as Record<string, any>).services;
  if (!services || typeof services !== 'object' || Array.isArray(services) || Object.keys(services).length === 0) return 'The Compose file has no services.';
  const roots = allowedRootsOf(opts);
  const inputRisk = composeInputRisk(config, opts);
  if (inputRisk) return inputRisk;
  if (opts.imported) {
    const included = new Set(opts.manifestVolumes ?? []);
    const existing = opts.existingVolumes ? new Set(opts.existingVolumes) : null;
    for (const ref of composeNamedVolumeRefs(config)) {
      if (included.has(ref.name)) continue;
      if (ref.external) return `Service ${ref.service} mounts external volume ${ref.name}, which is not included in this snapshot.`;
      if (ref.customName) return `Service ${ref.service} mounts fixed named volume ${ref.name}, which is not included in this snapshot.`;
      if (existing?.has(ref.name)) return `Service ${ref.service} would mount existing volume ${ref.name}, which is not included in this snapshot.`;
    }
  }
  for (const [name, rawService] of Object.entries(services)) {
    if (!rawService || typeof rawService !== 'object') return `Service ${name} is invalid.`;
    const s = rawService as Record<string, any>;
    if (s.privileged === true) return `Service ${name} requests privileged mode.`;
    if (['host'].includes(s.network_mode) || ['host'].includes(s.pid) || ['host'].includes(s.ipc) || ['host'].includes(s.uts) || ['host'].includes(s.userns_mode)) return `Service ${name} shares a host namespace.`;
    if (Array.isArray(s.devices) && s.devices.length) return `Service ${name} maps host devices.`;
    if (Array.isArray(s.volumes_from) && s.volumes_from.length) return `Service ${name} uses volumes_from.`;
    if (Array.isArray(s.cap_add) && s.cap_add.length) return `Service ${name} adds Linux capabilities.`;
    if (Array.isArray(s.security_opt) && s.security_opt.some((x: unknown) => typeof x === 'string' && /(unconfined|label:disable)/i.test(x))) return `Service ${name} disables a security profile.`;
    if (opts.imported && s.build) return `Service ${name} builds an image during an imported restore.`;
    const volumes = Array.isArray(s.volumes) ? s.volumes : [];
    for (const v of volumes) {
      let type = '';
      let source: unknown = '';
      if (typeof v === 'string') {
        source = shortVolumeSource(v) ?? '';
        type = source ? 'bind' : 'volume';
      } else if (v && typeof v === 'object') {
        type = typeof v.type === 'string' ? v.type : '';
        source = v.source;
      }
      if (type !== 'bind' || typeof source !== 'string' || !source) continue;
      const target = source.startsWith('~/') ? null : normalizeHostPath(source);
      if (!target) return `Service ${name} binds an unsafe host path: ${source}.`;
      if (isProtectedPath(target)) return `Service ${name} binds a protected host path: ${target}.`;
      if (opts.imported && !roots.some(root => isWithin(target, root))) return `Service ${name} binds a host path outside the restored stack folder: ${target}.`;
    }
  }
  return null;
}
