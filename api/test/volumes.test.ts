import { describe, expect, it } from 'vitest';
import { mountLabel, parseMount, summarizeVolumes } from '../../web/src/volumes.ts';

describe('parseMount', () => {
  it('splits a named volume', () => {
    expect(parseMount('influxdb-data:/var/lib/influxdb2')).toEqual({ source: 'influxdb-data', dest: '/var/lib/influxdb2', ro: false });
  });
  it('splits a bind mount and a read-only mount', () => {
    expect(parseMount('/root/proxy/data:/data')).toEqual({ source: '/root/proxy/data', dest: '/data', ro: false });
    expect(parseMount('/etc/app/conf:/etc/app:ro')).toEqual({ source: '/etc/app/conf', dest: '/etc/app', ro: true });
  });
  it('keeps an entry without a destination rather than dropping it', () => {
    expect(parseMount('data')).toEqual({ source: 'data', dest: '', ro: false });
  });
});

describe('mountLabel', () => {
  it('shows a named volume by its name', () => {
    expect(mountLabel('jenkins_home:/var/jenkins_home')).toBe('jenkins_home');
    expect(mountLabel('pgdata:/var/lib/postgresql/data:ro')).toBe('pgdata');
  });
  it('shows the last folder of a bind source instead of the whole path', () => {
    expect(mountLabel('/root/influx/influxdb/config:/etc/influxdb2')).toBe('config');
    expect(mountLabel('/root/proxy/letsencrypt:/etc/letsencrypt:ro')).toBe('letsencrypt');
    expect(mountLabel('/srv/app/:/app')).toBe('app');
  });
  it('cuts an anonymous volume id down to 12 characters', () => {
    const id = 'a'.repeat(64);
    expect(mountLabel(`${id}:/data`)).toBe(`${'a'.repeat(12)}…`);
  });
  it('falls back to the destination when a bind source has no folder name', () => {
    expect(mountLabel('/:/data')).toBe('data');
  });
});

describe('summarizeVolumes', () => {
  it('labels two mounts and hides nothing when there are two', () => {
    expect(summarizeVolumes(['data:/var/lib/data', '/etc/app/conf:/etc/app:ro'])).toEqual({
      shown: ['data', 'conf'],
      more: 0,
      title: 'data:/var/lib/data\n/etc/app/conf:/etc/app:ro',
      empty: false,
    });
  });

  it('keeps the first two labels and counts the rest', () => {
    const s = summarizeVolumes(['a:/a', 'b:/b', 'c:/c', 'd:/d']);
    expect(s.shown).toEqual(['a', 'b']);
    expect(s.more).toBe(2);
    expect(s.title.split('\n')).toHaveLength(4);
    expect(s.empty).toBe(false);
  });

  it('reports a container without mounts as empty', () => {
    expect(summarizeVolumes([])).toEqual({ shown: [], more: 0, title: 'none', empty: true });
  });

  it('ignores blank entries so a stray empty string is not a mount', () => {
    const s = summarizeVolumes(['', '  ', 'a:/a']);
    expect(s.shown).toEqual(['a']);
    expect(s.empty).toBe(false);
  });

  it('honours max and clamps it to at least one label', () => {
    const v = ['a:/a', 'b:/b', 'c:/c'];
    expect(summarizeVolumes(v, 1)).toMatchObject({ shown: ['a'], more: 2 });
    expect(summarizeVolumes(v, 0)).toMatchObject({ shown: ['a'], more: 2 });
    expect(summarizeVolumes(v, -5)).toMatchObject({ shown: ['a'], more: 2 });
    expect(summarizeVolumes(v, 2.9)).toMatchObject({ shown: ['a', 'b'], more: 1 });
  });

  it('does not mutate the input', () => {
    const v = ['a:/a', 'b:/b', 'c:/c'];
    summarizeVolumes(v, 1);
    expect(v).toEqual(['a:/a', 'b:/b', 'c:/c']);
  });
});
