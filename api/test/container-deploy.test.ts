import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { Actions } from '../src/actions.js';
import { maskRepoUrl, stripTrailingSlashes } from '../src/util.js';
import { mountBasename } from '../src/volumes.js';
import {
  buildCommand, buildPreview, checkForm, cloneCommand, contextDir, dirProbe, hostDirs, parseBuildArgs,
  parseDirProbe, parseEnv, parseMounts, parsePorts, runForBuild, runPreview, toCompose, validateBuild,
  type BuildForm, type ContainerForm,
} from '../src/container-deploy.js';

const form = (o: Partial<ContainerForm> = {}): ContainerForm => ({
  name: 'media-app', image: 'ghcr.io/example/media-app:1.4.2', ports: '8080:80', env: 'TZ=Asia/Kolkata',
  mounts: '/srv/containers/media-app:/data', restart: 'unless-stopped', network: '', command: '',
  pull: 'missing', createDirs: true, ...o,
});

describe('container deploy: form fields', () => {
  it('reads ports, refusing a bad line, a duplicate and an out-of-range port', () => {
    expect(parsePorts('8080:80\n8443:443/udp')).toEqual([
      { host: 8080, container: 80, proto: 'tcp' },
      { host: 8443, container: 443, proto: 'udp' },
    ]);
    expect(() => parsePorts('8080')).toThrow(/8080:80/);
    expect(() => parsePorts('8080:80\n8080:81')).toThrow(/twice/);
    expect(() => parsePorts('70000:80')).toThrow(/out of range/);
  });

  it('reads KEY=VALUE, refusing a bare key and a bad name', () => {
    expect(parseEnv('TZ=Asia/Kolkata\n\n# comment\nEMPTY=')).toEqual({ TZ: 'Asia/Kolkata', EMPTY: '' });
    expect(() => parseEnv('NOEQUALS')).toThrow(/KEY=VALUE/);
    expect(() => parseEnv('1BAD=x')).toThrow(/valid/);
  });

  it('reads mounts and refuses the host itself', () => {
    expect(parseMounts('/srv/app:/data\n/srv/app/cfg:/config:ro\nmedia:/mnt')).toEqual([
      { host: '/srv/app', container: '/data', ro: false },
      { host: '/srv/app/cfg', container: '/config', ro: true },
      { host: 'media', container: '/mnt', ro: false },
    ]);
    expect(() => parseMounts('/:/data')).toThrow(/refused|absolute/);
    expect(() => parseMounts('/proc:/x')).toThrow(/refused/);
    expect(() => parseMounts('/var/run/docker.sock:/var/run/docker.sock')).toThrow(/refused/);
    expect(() => parseMounts('/srv/app:/data')).not.toThrow();
    expect(() => parseMounts('/srv/../etc:/data')).toThrow(/\.\./);
    expect(() => parseMounts('/./proc:/x')).toThrow(/refused/);
    expect(() => parseMounts('//var/run/docker.sock:/s')).toThrow(/refused/);
    expect(parseMounts('/srv//app:/data')).toEqual([{ host: '/srv/app', container: '/data', ro: false }]);
    expect(hostDirs(parseMounts('/srv/a:/a\n/srv/a/b:/b\nmedia:/c'))).toEqual(['/srv/a', '/srv/a/b']);
  });

  it('checks names, images, restart and pull policies', () => {
    expect(() => checkForm(form())).not.toThrow();
    expect(() => checkForm(form({ name: 'Media App' }))).toThrow(/name/);
    expect(() => checkForm(form({ image: '  ' }))).toThrow(/image/);
    expect(() => checkForm(form({ image: 'has space' }))).toThrow(/spaces/);
    expect(() => checkForm(form({ restart: 'sometimes' }))).toThrow(/Restart/);
    expect(() => checkForm(form({ pull: 'maybe' }))).toThrow(/Pull/);
    expect(() => checkForm(form({ network: 'bad net' }))).toThrow(/Network/);
  });
});

describe('container deploy: the generated compose file', () => {
  it('writes one service with ports, mounts, env, restart and pull policy', () => {
    const y = toCompose(form({ ports: '8080:80\n8443:443/udp', mounts: '/srv/a:/data\n/srv/b:/cfg:ro', env: 'TZ=UTC\nTOKEN=a$b', pull: 'always' }));
    expect(y).toContain('services:');
    expect(y).toContain('  media-app:');
    expect(y).toContain('container_name: media-app');
    expect(y).toContain('restart: unless-stopped');
    expect(y).toContain('pull_policy: always');
    expect(y).toContain('8080:80');
    expect(y).toContain('8443:443/udp');
    expect(y).toContain('/srv/a:/data');
    expect(y).toContain('/srv/b:/cfg:ro');
    expect(y).toContain('TZ: UTC');
    // $ is doubled so compose does not interpolate it away
    expect(y).toContain('a$$b');
  });

  it('marks an existing network as external and uses host mode when asked', () => {
    expect(toCompose(form({ network: 'media_default' }))).toContain('external: true');
    const host = toCompose(form({ network: 'host' }));
    expect(host).toContain('network_mode: host');
    expect(host).not.toContain('external: true');
  });

  it('previews the equivalent docker run with environment values masked', () => {
    const p = runPreview(form({ env: 'TZ=UTC\nSECRET=hunter2', mounts: '/srv/a:/data', pull: 'always' }));
    expect(p).toContain('-e TZ=***');
    expect(p).toContain('-e SECRET=***');
    expect(p).not.toContain('hunter2');
    expect(p).toContain('--pull always');
    expect(p).toContain('-v /srv/a:/data');
  });
});

describe('container deploy: the check behind the dialog', () => {
  const actions = () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO hosts(id,name,address,ssh_user,status,created_at) VALUES('h1','nas-01','10.0.0.1','u','online',1)").run();
    db.prepare(`INSERT INTO containers(id, host_id, container_id, name, image, state, port_map, updated_at)
      VALUES('h1/blynk','h1','c1','blynk','img:1','running','[{"proto":"tcp","hostPort":8080,"hostIp":"0.0.0.0","containerPort":80}]',1)`).run();
    const ssh = { exec: async (cmd: string) => ({ code: cmd.includes('image inspect') ? 0 : 1, stdout: cmd.includes('image inspect') ? '__exit=0\n' : '', stderr: '' }) };
    const pool = { get: () => ssh };
    return new Actions(db, pool as never, { pollHost: async () => undefined } as never, { logEvent: () => undefined } as never);
  };

  it('reports a taken name, an image already on the host, and the port state', async () => {
    const r = await actions().containerCheck('h1', { name: 'blynk', image: 'img:1', ports: '8080:80\n8081:81', inspectImage: true });
    expect(r.nameTaken).toBe(true);
    expect(r.imagePresent).toBe(true);
    expect(r.ports.map(p => [p.port, p.status])).toEqual([[8080, 'conflict'], [8081, 'free']]);
    expect(r.freePorts).not.toContain(8080);
  });

  it('reports a free name and, without an image lookup, leaves it unknown', async () => {
    const r = await actions().containerCheck('h1', { name: 'media-app', image: 'ghcr.io/example/app:1' });
    expect(r.nameTaken).toBe(false);
    expect(r.imagePresent).toBeNull();
    expect(r.ports).toEqual([]);
  });
});

const build = (o: Partial<BuildForm> = {}): BuildForm => ({
  tag: 'media-app:local', dir: '/srv/builds/media-app', source: 'git', url: 'https://github.com/example/media-app.git',
  ref: 'main', subdir: '', pull: false, dockerfileMode: 'inside', dockerfile: '', buildArgs: '', ...o,
});

describe('container deploy: the Dockerfile build form', () => {
  it('accepts an absolute build directory anywhere and refuses the host itself', () => {
    expect(() => validateBuild(build({ dir: '/srv/builds/app' }))).not.toThrow();
    expect(() => validateBuild(build({ dir: '/opt/app' }))).not.toThrow();
    expect(() => validateBuild(build({ dir: 'relative/path' }))).toThrow(/absolute/);
    expect(() => validateBuild(build({ dir: '/srv/../etc' }))).toThrow(/\.\./);
    expect(() => validateBuild(build({ dir: '/proc/self' }))).toThrow(/refused/);
    expect(() => validateBuild(build({ dir: '/./proc/self' }))).toThrow(/refused/);
  });

  it('checks the repository URL, ref and subfolder', () => {
    expect(() => validateBuild(build({ url: 'https://user:pw@example.com/r.git' }))).toThrow(/credentials/);
    expect(() => validateBuild(build({ url: 'file:///srv/repo' }))).toThrow(/https/);
    expect(() => validateBuild(build({ url: 'ssh://user:pass@example.com/repo.git' }))).toThrow(/credentials/);
    expect(() => validateBuild(build({ url: 'ssh://git@example.com/repo.git' }))).not.toThrow();
    expect(() => validateBuild(build({ ref: 'main; rm -rf /' }))).toThrow(/Branch or tag/);
    expect(() => validateBuild(build({ subdir: '/abs' }))).toThrow(/relative/);
    expect(() => validateBuild(build({ subdir: '../up' }))).toThrow(/relative|\.\./);
    expect(() => validateBuild(build({ subdir: 'site' }))).not.toThrow();
  });

  it('requires a Dockerfile only when one is pasted', () => {
    expect(() => validateBuild(build({ dockerfileMode: 'paste' }))).toThrow(/Paste a Dockerfile/);
    expect(() => validateBuild(build({ dockerfileMode: 'paste', dockerfile: 'FROM alpine' }))).not.toThrow();
    expect(() => validateBuild(build({ dockerfileMode: 'inside' }))).not.toThrow();
    expect(() => validateBuild(build({ dockerfileMode: 'inside', dockerfile: 'docker/Dockerfile.prod' }))).not.toThrow();
    expect(() => validateBuild(build({ dockerfileMode: 'inside', dockerfile: '../Dockerfile' }))).toThrow(/relative/);
    expect(buildCommand(build({ dockerfileMode: 'inside', dockerfile: 'docker/Dockerfile.prod' }))).toContain("-f '/srv/builds/media-app/docker/Dockerfile.prod'");
  });

  it('builds in the subfolder when one is given', () => {
    expect(contextDir(build())).toBe('/srv/builds/media-app');
    expect(contextDir(build({ subdir: 'site/' }))).toBe('/srv/builds/media-app/site');
  });

  it('handles long trailing slash runs without regex backtracking and masks URL passwords linearly', () => {
    const long = `/srv/builds/media-app${'/'.repeat(100_000)}`;
    expect(stripTrailingSlashes(long)).toBe('/srv/builds/media-app');
    expect(mountBasename(long)).toBe('media-app');
    expect(maskRepoUrl('https://user:secret@example.com/repo.git')).toBe('https://user:***@example.com/repo.git');
    expect(maskRepoUrl('ssh://git@example.com/repo.git')).toBe('ssh://git@example.com/repo.git');
  });

  it('does not allow prototype keys in generated compose documents', () => {
    expect(() => checkForm(form({ name: '__proto__' }))).toThrow();
    const y = toCompose(form({ name: 'web', network: 'media_default' }));
    expect(y).toContain('web:');
    expect(y).toContain('external: true');
    expect(({} as any).polluted).toBeUndefined();
  });

  it('quotes the clone and the build, and masks build arg values in the preview', () => {
    expect(cloneCommand(build({ url: "https://x/r.git", dir: "/srv/it's" }))).toContain("'https://x/r.git'");
    expect(cloneCommand(build({ ref: 'v1.2' }))).toContain('--branch');
    const args = 'TOKEN=secret\nPLAIN=1';
    expect(buildCommand(build({ buildArgs: args }))).toContain("--build-arg 'TOKEN=secret'");
    const preview = buildPreview(build({ buildArgs: args, dockerfileMode: 'paste', dockerfile: 'FROM x' }));
    expect(preview).toContain('--build-arg TOKEN=***');
    expect(preview).not.toContain('secret');
    expect(preview).toContain('-f /srv/builds/media-app/Dockerfile.container-manager');
    expect(buildPreview(build({ dockerfileMode: 'inside', dockerfile: 'docker/Dockerfile.prod' }))).toContain('-f /srv/builds/media-app/docker/Dockerfile.prod');
  });

  it('reads build args and refuses a bare key', () => {
    expect(parseBuildArgs('A=1\n# comment\nB=x=y')).toEqual({ A: '1', B: 'x=y' });
    expect(() => parseBuildArgs('NOEQUALS')).toThrow(/KEY=VALUE/);
  });

  it('runs the freshly built tag and never pulls it again', () => {
    const run = runForBuild(build(), { name: 'app', ports: '8000:80', env: '', mounts: '', restart: 'unless-stopped', network: '', command: '', pull: 'always', createDirs: true });
    expect(run.image).toBe('media-app:local');
    expect(run.pull).toBe('never');
  });

  it('probes folders and marks the ones the SSH user cannot create', () => {
    const cmd = dirProbe(['/srv/app', '/home/u/app'])!;
    expect(cmd).toContain('/srv/app');
    expect(cmd).toContain('/home/u/app');
    expect(parseDirProbe('w:/home/u/app\nx:/srv/app\n', ['/srv/app', '/home/u/app'])).toEqual([
      { path: '/srv/app', writable: false },
      { path: '/home/u/app', writable: true },
    ]);
    expect(dirProbe([])).toBeNull();
  });
});
