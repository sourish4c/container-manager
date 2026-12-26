/** Validation helpers for untrusted snapshot manifests and restored Compose files. */
import { isProtectedPath, isWithin } from './backup-plan.js';

const CONTROL_RE = /[\r\n\0\t]/;
const SOURCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/;

/** Collapse // and /./ and reject traversal segments or control characters. */
export function normalizeHostPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 400 || CONTROL_RE.test(raw) || !raw.startsWith('/')) return null;
  const out: string[] = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    out.push(part);
  }
  return `/${out.join('/')}`;
}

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

export interface ComposeRiskOptions { imported: boolean; allowedRoot?: string; finalRoot?: string }

function shortVolumeSource(raw: string): string | null {
  if (!raw.startsWith('/') && !raw.startsWith('.') && !raw.startsWith('~')) return null; // named volume
  const source = raw.split(':')[0] ?? '';
  if (!source) return null;
  return source;
}

/** Refuses restored Compose projects that request host-level privileges or write outside safe paths. */
export function composeRestoreRisk(config: unknown, opts: ComposeRiskOptions): string | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return 'The Compose file did not produce a valid configuration.';
  const services = (config as Record<string, any>).services;
  if (!services || typeof services !== 'object' || Array.isArray(services) || Object.keys(services).length === 0) return 'The Compose file has no services.';
  const allowedRoots = [opts.allowedRoot, opts.finalRoot].map(root => root ? normalizeHostPath(root) ?? null : null).filter((root): root is string => !!root);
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
      if (opts.imported && !allowedRoots.some(root => isWithin(target, root))) return `Service ${name} binds a host path outside the restored stack folder: ${target}.`;
    }
  }
  return null;
}
