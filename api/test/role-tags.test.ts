import { describe, expect, it } from 'vitest';
import { mergeTagInput, suggestedRoleTags } from '../../web/src/role-tags.ts';

describe('container role tag suggestions', () => {
  const role = (name: string, image = '', service = '') => suggestedRoleTags({ name, image, service })[0];

  it('classifies common database, cache, proxy and app containers', () => {
    expect(role('gitea-db', 'postgres:16')).toBe('db');
    expect(role('db', 'mariadb:11')).toBe('db');
    expect(role('mongo', 'mongo:7')).toBe('db');
    expect(role('redis', 'redis:7-alpine')).toBe('cache');
    expect(role('memcached', 'memcached:1')).toBe('cache');
    expect(role('nginx', 'nginx:alpine')).toBe('proxy');
    expect(role('edge', 'traefik:v3')).toBe('proxy');
    expect(role('blynk', 'hortio/blynk:latest')).toBe('app');
    expect(role('container-manager', 'localhost/container-manager:latest')).toBe('app');
  });

  it('classifies monitoring, media, auth, storage, network and workers', () => {
    expect(role('prometheus', 'prom/prometheus:2.54')).toBe('monitoring');
    expect(role('postgres-exporter', 'prometheuscommunity/postgres-exporter')).toBe('monitoring');
    expect(role('jellyfin', 'jellyfin/jellyfin:10.10')).toBe('media');
    expect(role('immich-server', 'ghcr.io/immich-app/immich-server:v1.119')).toBe('media');
    expect(role('vaultwarden', 'vaultwarden/server:1.32')).toBe('auth');
    expect(role('filebrowser', 'filebrowser/filebrowser:s6')).toBe('storage');
    expect(role('pihole', 'pihole/pihole:2025.08')).toBe('network');
    expect(role('act-runner', 'gitea/act_runner:0.2')).toBe('worker');
  });

  it('uses the compose service when the name is generic', () => {
    expect(role('media-redis-1', 'bitnami/redis:7', 'redis')).toBe('cache');
    expect(role('app-1', 'postgres:16', 'postgres')).toBe('db');
  });

  it('merges suggestions without duplicating or dropping existing tags', () => {
    expect(mergeTagInput('prod, db', ['db', 'app'])).toBe('prod, db, app');
    expect(mergeTagInput('', ['proxy'])).toBe('proxy');
    expect(mergeTagInput('Prod, media,', ['media'])).toBe('prod, media');
  });
});
