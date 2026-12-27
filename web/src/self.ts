import type { BackupSnapshotView, Container, Stack } from './types';

export const SELF_UPGRADE_COMMAND = 'docker compose pull && docker compose up -d';
export const SELF_UPGRADE_ALT = 'scripts/deploy-remote.sh';
export const SELF_CODE = 'self_update_blocked';
export const SELF_TITLE = 'Self-update blocked';
export const SELF_MESSAGE = "Container Manager cannot manage its own container from inside itself. Run the upgrade on the host instead.";

export const SELF_NOTICE_ID = (key: string) => `self-note-${key.replace(/[^A-Za-z0-9_-]/g, '-')}`;

export function selfTargetReason(kind: 'stack' | 'container', name: string): string {
  return kind === 'stack'
    ? `Stack "${name}" contains this Container Manager instance; it cannot be automated.`
    : `"${name}" is this Container Manager instance; it cannot be automated.`;
}

/** Does a backup source (stack/container/volume) touch the self container on its host? */
export function backupSourceTouchesSelf(
  source: { kind: 'stack' | 'container' | 'volume'; hostId: string; name: string },
  containers: Container[],
): boolean {
  const selfs = containers.filter(c => c.hostId === source.hostId && c.self);
  if (!selfs.length) return false;
  if (source.kind === 'stack') return selfs.some(c => c.stack === source.name);
  if (source.kind === 'container') return selfs.some(c => c.name === source.name);
  return selfs.some(c => c.volumes.some(v => (v.split(':')[0] ?? '') === source.name));
}

/** A restore is blocked when its destination host's self stack or named volume is targeted. */
export function restoreSelfBlock(snapshot: Pick<BackupSnapshotView, 'sourceKind' | 'sourceName'>, hostId: string, stacks: Stack[], containers: Container[]): string | null {
  const selfStacks = stacks.filter(s => s.hostId === hostId && s.self);
  const selfContainers = containers.filter(c => c.hostId === hostId && c.self);
  if (!selfStacks.length && !selfContainers.length) return null;
  if (snapshot.sourceKind === 'stack' && selfStacks.some(s => s.name === snapshot.sourceName)) {
    return "Restore targets this Container Manager instance's own stack. Restore it from the host outside Container Manager.";
  }
  if (snapshot.sourceKind === 'volume' && selfContainers.some(c => c.volumes.some(v => (v.split(':')[0] ?? '') === snapshot.sourceName))) {
    return "Restore targets a volume used by this Container Manager instance. Restore it from the host outside Container Manager.";
  }
  return null;
}

export function stackContainsSelf(s: Pick<Stack, 'self'> | undefined | null): boolean {
  return !!s?.self;
}
