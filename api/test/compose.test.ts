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
    for (const key of ['mem_limit', 'cap_drop', 'read_only', 'security_opt', 'restart', 'tmpfs', 'logging', 'ports', 'volumes', 'container_name', 'user']) {
      expect(pull[key], key).toEqual(build[key]);
    }
    expect(build.user).toBe('${CM_UID:-1000}:${CM_GID:-1000}');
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

  it('mounts the same five secrets in both', () => {
    const top = (file: string) => Object.keys(compose(file).secrets).sort();
    expect(top('docker-compose.ghcr.yml')).toEqual(top('docker-compose.yml'));
    expect(top('docker-compose.yml')).toEqual(['cm_admin_password', 'cm_encryption_key', 'cm_session_secret', 'cm_ssh_key', 'cm_ssh_key_pub']);
  });

  it('builds from source in one and pulls ghcr in the other', () => {
    expect(build.build).toBeTruthy();
    expect(build.image).toMatch(/^localhost\/container-manager:/);
    expect(pull.build).toBeUndefined();
    expect(pull.image).toMatch(/^ghcr\.io\/sourish4c\/container-manager:/);
    expect(pull.image).toContain('${CM_TAG:-latest}');
  });
});
