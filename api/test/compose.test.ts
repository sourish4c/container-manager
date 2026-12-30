import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// Two compose files ship: docker-compose.yml builds from source, docker-compose.ghcr.yml pulls the published
// image. They differ only in that, so this test compares the parts that must not drift - the hardening, the
// secrets, the ports and the environment. A weaker setting in one of them is a security bug that no CI run
// would otherwise catch, because neither file is exercised by the suite.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const compose = (name: string) => parse(readFileSync(resolve(root, name), 'utf8'));
const build = compose('docker-compose.yml').services['container-manager'];
const pull = compose('docker-compose.ghcr.yml').services['container-manager'];

describe('compose files', () => {
  it('hardens the container identically whether it is built or pulled', () => {
    for (const key of ['mem_limit', 'cap_drop', 'read_only', 'security_opt', 'restart', 'stop_grace_period', 'tmpfs', 'logging', 'ports', 'volumes', 'container_name', 'user']) {
      expect(pull[key], key).toEqual(build[key]);
    }
    expect(build.user).toBe('${CM_UID:-1000}:${CM_GID:-1000}');
    expect(build.stop_grace_period).toBe('30s');
    expect(pull.environment).toEqual(build.environment);
    expect(pull.secrets).toEqual(build.secrets);
  });

  it('initialises secrets for the same UID/GID the compose files run as', () => {
    const init = readFileSync(resolve(root, 'scripts/init-secrets.sh'), 'utf8');
    const deploy = readFileSync(resolve(root, 'scripts/deploy-remote.sh'), 'utf8');
    for (const text of [init, deploy]) {
      expect(text).toContain('CM_UID');
      expect(text).toContain('CM_GID');
      expect(text).toContain('chown');
    }
  });

  it('mounts the same four secrets in both', () => {
    const top = (file: string) => Object.keys(compose(file).secrets).sort();
    expect(top('docker-compose.ghcr.yml')).toEqual(top('docker-compose.yml'));
    expect(top('docker-compose.yml')).toEqual(['cm_admin_password', 'cm_encryption_key', 'cm_ssh_key', 'cm_ssh_key_pub']);
  });

  it('passes runtime, proxy and logging settings through identically', () => {
    expect(build.environment.CM_POLL_INTERVAL_SEC).toBe('${CM_POLL_INTERVAL_SEC:-20}');
    expect(build.environment.CM_COOKIE_SECURE).toBe('${CM_COOKIE_SECURE:-false}');
    expect(build.environment.CM_TRUST_PROXY).toBe('${CM_TRUST_PROXY:-false}');
    expect(build.environment.LOG_LEVEL).toBe('${LOG_LEVEL:-info}');
    expect(build.environment.CM_BACKUP_ALLOW_ROOT).toBe('${CM_BACKUP_ALLOW_ROOT:-false}');
    expect(build.environment.CM_SELF_CONTAINER_ID).toBe('${CM_SELF_CONTAINER_ID:-}');
    expect(pull.environment.CM_SELF_CONTAINER_ID).toBe('${CM_SELF_CONTAINER_ID:-}');
    expect(build.environment.CM_PUBLIC_URL).toBe('${CM_PUBLIC_URL:-}');
    expect(build.environment.CM_PROJECT_URL).toBe('${CM_PROJECT_URL:-}');
    expect(build.environment.CM_UPDATE_URL).toBe('${CM_UPDATE_URL:-}');
    expect(build.environment.CM_POLL_INTERVAL_SEC).not.toBe('20');
  });

  it('keeps private local notes out of the image and includes LICENSE', () => {
    const ignore = readFileSync(resolve(root, '.dockerignore'), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    for (const name of ['.deploy.env', 'PLAN.md', 'AGENTS.md', 'PUBLISHING.md', 'gaps.md', 'secrets', 'data', '.github', 'docs', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'openapi.yaml']) expect(ignore).toContain(name);
    expect(ignore).not.toContain('LICENSE');
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/COPY LICENSE \.\/LICENSE/);
    const deploy = readFileSync(resolve(root, 'scripts/deploy-remote.sh'), 'utf8');
    expect(deploy).not.toContain('--exclude LICENSE');
    expect(deploy).toContain('--exclude .deploy.env');
    expect(deploy).toContain('--exclude PUBLISHING.md');
    expect(deploy).toContain('--exclude gaps.md');
    for (const name of ['.github', 'docs', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'openapi.yaml']) expect(deploy).toContain(`--exclude ${name}`);
    expect(deploy).toContain('git status --porcelain');
    expect(deploy).not.toContain('git diff --quiet HEAD');
    expect(deploy).toContain("printf '%q'");
    expect(deploy).not.toContain('session_secret');
    expect(readFileSync(resolve(root, 'scripts/init-secrets.sh'), 'utf8')).not.toContain('session_secret');
    expect(readFileSync(resolve(root, 'docker-compose.yml'), 'utf8')).not.toContain('deploy.sh');
    expect(dockerfile).toMatch(/python3=3\.11\.2-1\+b1/);
    expect(dockerfile).toMatch(/smbclient=2:4\.17\.12\+dfsg-0\+deb12u5/);
    expect(dockerfile).toContain("process.env.CM_PORT||3100");
    expect(dockerfile).not.toContain("127.0.0.1:3100/api/health");
  });

  it('builds from source in one and pulls ghcr in the other', () => {
    expect(build.build).toBeTruthy();
    expect(build.image).toMatch(/^localhost\/container-manager:/);
    expect(pull.build).toBeUndefined();
    expect(pull.image).toMatch(/^ghcr\.io\/sourish4c\/container-manager:/);
    expect(pull.image).toContain('${CM_TAG:-latest}');
  });
});
