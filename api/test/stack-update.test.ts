import { describe, expect, it } from 'vitest';
import { PULL_ATTEMPTS, RECREATE_STEP, servicesToRecreate, stackUpdateSteps, unknownFlag, upArgs, type MemberImage } from '../src/stackargs.js';

const m = (o: Partial<MemberImage>): MemberImage => ({ service: 'svc', ref: 'app:latest', containerImageId: 'sha256:old', ...o });

describe('servicesToRecreate', () => {
  const local = new Map<string, string | null>([
    ['caddy:2', 'sha256:new'],
    ['holographic-api:local', 'sha256:local'],
    ['up-to-date:1', 'sha256:same'],
    ['missing:1', null],
  ]);

  it('picks the services whose container still runs an older image than the tag points at', () => {
    const members = [
      m({ service: 'caddy', ref: 'caddy:2', containerImageId: 'sha256:old' }),
      m({ service: 'api', ref: 'holographic-api:local', containerImageId: 'sha256:local' }),
    ];
    expect(servicesToRecreate(members, local)).toEqual(['caddy']);
  });

  it('returns nothing when every service already runs the current image', () => {
    expect(servicesToRecreate([m({ service: 'web', ref: 'up-to-date:1', containerImageId: 'sha256:same' })], local)).toEqual([]);
  });

  it('leaves anything it cannot judge to compose instead of guessing', () => {
    const members = [
      m({ service: null, ref: 'caddy:2', containerImageId: 'sha256:old' }),          // no service label
      m({ service: 'bad name', ref: 'caddy:2', containerImageId: 'sha256:old' }),     // not a safe name
      m({ service: 'noimage', ref: 'caddy:2', containerImageId: null }),              // image id unknown
      m({ service: 'gone', ref: 'missing:1', containerImageId: 'sha256:old' }),       // image not on the host
    ];
    expect(servicesToRecreate(members, local)).toEqual([]);
  });

  it('de-duplicates a service that several containers share and sorts the result', () => {
    const members = [
      m({ service: 'web', ref: 'caddy:2', containerImageId: 'sha256:old' }),
      m({ service: 'alpha', ref: 'caddy:2', containerImageId: 'sha256:old' }),
      m({ service: 'web', ref: 'caddy:2', containerImageId: 'sha256:old' }),
    ];
    expect(servicesToRecreate(members, local)).toEqual(['alpha', 'web']);
  });
});

describe('upArgs', () => {
  it('force-recreates only the stale services', () => {
    // sq() single-quotes every value, like the rest of the compose commands
    expect(upArgs(['caddy'])).toBe("up -d --force-recreate 'caddy'");
    expect(upArgs(['caddy', 'worker'])).toBe("up -d --force-recreate 'caddy' 'worker'");
  });
  it('falls back to a plain up when nothing is stale', () => {
    expect(upArgs([])).toBe('up -d');
  });
  it('drops names that are not safe to put on a command line', () => {
    expect(upArgs(['caddy; rm -rf /', 'ok'])).toBe("up -d --force-recreate 'ok'");
    expect(upArgs(['bad name'])).toBe('up -d');
  });
});

describe('job checklist', () => {
  it('plans the recreate step under exactly the label the action reports', () => {
    for (const recreate of [false, true]) {
      const steps = stackUpdateSteps(recreate);
      expect(steps).toContain(RECREATE_STEP);
      // a label with a suffix would be appended as a new step and leave the planned one skipped
      expect(steps.filter(s => s.startsWith('Recreating')).length).toBe(1);
      expect(steps.indexOf(RECREATE_STEP)).toBeGreaterThan(steps.indexOf('Pulling images'));
    }
  });
  it('only plans the image check when recreating', () => {
    expect(stackUpdateSteps(false)).not.toContain('Checking images');
    expect(stackUpdateSteps(true)).toContain('Checking images');
    expect(stackUpdateSteps(false)[0]).toBe('Checking compose files');
    expect(stackUpdateSteps(true).at(-1)).toBe('Refreshing update status');
  });
});

describe('pull attempts', () => {
  it('skips locally built services first and degrades for older compose', () => {
    expect(PULL_ATTEMPTS[0]).toBe('pull --ignore-buildable');
    expect(PULL_ATTEMPTS).toHaveLength(3);
    expect(PULL_ATTEMPTS[PULL_ATTEMPTS.length - 1]).toBe('pull');
  });
  it('recognises a flag the host does not support', () => {
    expect(unknownFlag('unknown flag: --ignore-buildable')).toBe(true);
    expect(unknownFlag('Error: unknown option: --ignore-pull-failures')).toBe(true);
    expect(unknownFlag('flag provided but not defined: --ignore-buildable')).toBe(true);
    expect(unknownFlag('denied: requested access to the resource is denied')).toBe(false);
    expect(unknownFlag('')).toBe(false);
  });
});
