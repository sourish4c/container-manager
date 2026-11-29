/**
 * Mount summary for the container tables.
 *
 * A container's mounts arrive from the API as `name:/dest` for a named volume,
 * `/host/path:/dest` for a bind mount, with a trailing `:ro` when it is read-only.
 * The tables show a short label per mount (the volume name, or the folder name of a
 * bind source) and the full `source:dest` list as the cell's tooltip, because the
 * full form does not fit in a table cell.
 */
export interface Mount {
  /** The volume name, or the host path of a bind mount. */
  source: string;
  /** Where it is mounted inside the container. */
  dest: string;
  /** Mounted read-only. */
  ro: boolean;
}

export interface VolumeSummary {
  /** The labels shown in the cell, at most `max`. */
  shown: string[];
  /** How many further mounts are hidden behind "+N". */
  more: number;
  /** Tooltip text: every mount as `source:dest`, one per line, or "none". */
  title: string;
  /** True when the container has no mounts at all. */
  empty: boolean;
}

/** Splits one API mount string (`source:dest` or `source:dest:ro`) into its parts. */
export function parseMount(entry: string): Mount {
  const ro = entry.endsWith(':ro');
  const rest = ro ? entry.slice(0, -3) : entry;
  const i = rest.indexOf(':');
  if (i < 0) return { source: rest, dest: '', ro };
  return { source: rest.slice(0, i), dest: rest.slice(i + 1), ro };
}

const ANON_RE = /^[0-9a-f]{64}$/;

/**
 * The short label for one mount: a named volume keeps its name, a bind mount shows the
 * last segment of its host path, and an anonymous volume (a 64-character hex id) is cut
 * to 12 characters so it does not blow up the column.
 */
export function mountLabel(entry: string): string {
  const { source, dest } = parseMount(entry);
  if (source.startsWith('/')) {
    const seg = source.replace(/\/+$/, '').split('/').pop() ?? '';
    if (seg) return seg;
    const last = dest.replace(/\/+$/, '').split('/').pop() ?? '';
    return last || dest || source;
  }
  return ANON_RE.test(source) ? `${source.slice(0, 12)}…` : source;
}

/** Summarizes a container's mounts for a table cell. `max` is clamped to at least 1. */
export function summarizeVolumes(volumes: string[], max = 2): VolumeSummary {
  const list = volumes.filter(v => typeof v === 'string' && v.trim() !== '');
  const shown = list.slice(0, Math.max(1, Math.floor(max))).map(mountLabel);
  return {
    shown,
    more: Math.max(0, list.length - shown.length),
    title: list.length ? list.join('\n') : 'none',
    empty: list.length === 0,
  };
}
