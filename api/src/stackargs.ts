import { SAFE_NAME_RE, sq } from './util.js';

/**
 * Pure argument and decision helpers for `docker compose` stack updates.
 *
 * The stack update has to cope with two host realities:
 *  - a service with `build:` and a local image cannot be pulled from a registry, which makes a plain
 *    `compose pull` exit non-zero for the whole stack;
 *  - `compose up -d` does not recreate a container whose image tag moved (verified on Docker Compose v2),
 *    so a "recreate needed" stack needs `--force-recreate` for the stale services only.
 */

/** Label of the recreate step. routes.ts plans it and actions.ts reports it, so both must use this constant:
 *  a dynamic label would be treated as a new step and leave the planned one looking skipped. */
export const RECREATE_STEP = 'Recreating services';

/** The checklist the job window shows for a stack update, in order. */
export function stackUpdateSteps(recreate: boolean): string[] {
  return ['Checking compose files', ...(recreate ? ['Checking images'] : []), 'Pulling images', RECREATE_STEP, 'Refreshing host state', 'Refreshing update status'];
}

/** Pull attempts, most precise first. A host whose compose does not know a flag falls back to the next. */
export const PULL_ATTEMPTS = ['pull --ignore-buildable', 'pull --ignore-pull-failures', 'pull'] as const;

/** True when compose rejected an argument we passed, so the next attempt makes sense. */
export function unknownFlag(output: string): boolean {
  return /unknown flag|unknown option|invalid option|flag provided but not defined|is not a docker command/i.test(output);
}

export interface MemberImage {
  /** Compose service name (`com.docker.compose.service`); null when the label is missing. */
  service: string | null;
  /** Image reference the container runs, e.g. `caddy:2`. */
  ref: string;
  /** Image id the container was created from (`sha256:…`). */
  containerImageId: string | null;
}

/**
 * The services whose running image is not what their tag resolves to on the host any more: exactly the
 * ones `--force-recreate` has to touch. Anything unknown (no service label, no image id, no local image)
 * is left to compose's own decision rather than guessed. Sorted and de-duplicated.
 */
export function servicesToRecreate(members: MemberImage[], localIdByRef: Map<string, string | null>): string[] {
  const out: string[] = [];
  for (const m of members) {
    if (!m.service || !SAFE_NAME_RE.test(m.service)) continue;
    if (!m.containerImageId) continue;
    const local = localIdByRef.get(m.ref) ?? null;
    if (!local || local === m.containerImageId) continue;
    if (!out.includes(m.service)) out.push(m.service);
  }
  return out.sort();
}

/** `up -d --force-recreate caddy` for the given services, or a plain `up -d` when nothing is stale. */
export function upArgs(services: string[]): string {
  const safe = services.filter(s => SAFE_NAME_RE.test(s));
  return safe.length ? `up -d --force-recreate ${safe.map(sq).join(' ')}` : 'up -d';
}
