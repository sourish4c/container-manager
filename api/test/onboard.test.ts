import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildScript, distroOf, makePlan, newToken, onboardAttempt, onboardBlocked, parseProbe, PROBE_SCRIPT, tokenMatches, type Probe } from '../src/onboard.js';
import { checkContent, parseStackFiles, sha256 } from '../src/compose.js';

const probe = (o: Partial<Probe> = {}): Probe => ({
  uid: 1000, user: 'ubuntu', home: '/home/ubuntu', priv: 'sudo', osId: 'ubuntu', osLike: 'debian', codename: 'noble', osName: 'Ubuntu 24.04 LTS', arch: 'amd64',
  docker: false, dockerOk: 'no', compose: 'no', hypervisor: null, apt: true, ...o,
});

describe('parseProbe', () => {
  it('parses key=value output', () => {
    const p = parseProbe('uid=1000\nuser=ubuntu\nhome=/home/ubuntu\npriv=sudo\nos_id=Ubuntu\nos_like=debian\ncodename=noble\nos_name=Ubuntu 24.04\narch=amd64\ndocker=yes\ndocker_ok=perm\ncompose=v2\napt=yes\nhypervisor=proxmox\n');
    expect(p).toMatchObject({ uid: 1000, user: 'ubuntu', priv: 'sudo', osId: 'ubuntu', docker: true, dockerOk: 'perm', compose: 'v2', apt: true, hypervisor: 'proxmox' });
  });
  it('defaults to the safest values on garbage', () => {
    expect(parseProbe('nonsense')).toMatchObject({ priv: 'none', docker: false, dockerOk: 'no', compose: 'no', apt: false, hypervisor: null });
  });
});

describe('makePlan', () => {
  it('installs everything on a bare Ubuntu with sudo', () => {
    const pl = makePlan(probe());
    expect(pl).toMatchObject({ action: 'install', distro: 'ubuntu', canAutoInstall: true, canPrepareScript: true, blocker: null });
    expect(pl.steps.join(' ')).toMatch(/docker-ce/);
    expect(pl.script).toContain("CODENAME='noble'");
  });
  it('without root or sudo it can only prepare the script', () => {
    expect(makePlan(probe({ priv: 'none' }))).toMatchObject({ canAutoInstall: false, canPrepareScript: true });
  });
  it('refuses to install Docker on a Proxmox hypervisor, but allows a group fix there', () => {
    expect(makePlan(probe({ hypervisor: 'proxmox', osId: 'debian', codename: 'bookworm' }))).toMatchObject({ canAutoInstall: false, canPrepareScript: false });
    expect(makePlan(probe({ hypervisor: 'proxmox', docker: true, dockerOk: 'perm', compose: 'v2' }))).toMatchObject({ action: 'group', canAutoInstall: true });
  });
  it('refuses unsupported systems and architectures', () => {
    expect(makePlan(probe({ apt: false, osId: 'fedora', osLike: 'rhel', osName: 'Fedora' })).blocker).toMatch(/Debian and Ubuntu/);
    expect(makePlan(probe({ arch: 's390x' })).blocker).toMatch(/architecture/);
    expect(makePlan(probe({ codename: '' })).blocker).toMatch(/codename/);
  });
  it('picks the smallest fix', () => {
    expect(makePlan(probe({ docker: true, dockerOk: 'perm', compose: 'v2' })).action).toBe('group');
    expect(makePlan(probe({ docker: true, dockerOk: 'no', compose: 'no' })).action).toBe('start');
    expect(makePlan(probe({ docker: true, dockerOk: 'yes', compose: 'no' })).action).toBe('compose');
    expect(makePlan(probe({ docker: true, dockerOk: 'yes', compose: 'v2' })).action).toBe('none');
  });
  it('maps derivatives to their base distro', () => {
    expect(distroOf(probe({ osId: 'linuxmint', osLike: 'ubuntu debian' }))).toBe('ubuntu');
    expect(distroOf(probe({ osId: 'raspbian', osLike: 'debian' }))).toBe('debian');
    expect(distroOf(probe({ apt: false }))).toBeNull();
  });
});

describe('generated scripts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-script-'));
  const check = (name: string, script: string) => { const f = path.join(dir, name); fs.writeFileSync(f, script); execFileSync('bash', ['-n', f]); return f; };

  it('is valid bash in both variants and the probe is valid too', () => {
    check('install.sh', buildScript({ distro: 'ubuntu', codename: 'noble', user: 'ubuntu' }));
    check('file.sh', buildScript({ distro: 'debian', codename: 'bookworm', user: 'pi', file: { appUrl: 'http://10.0.0.5:3100', hostId: 'abc', token: 'tok' } }));
    check('probe.sh', PROBE_SCRIPT);
  });
  it('dry run prints the real install steps and changes nothing', () => {
    const f = check('dry.sh', buildScript({ distro: 'ubuntu', codename: 'noble', user: os.userInfo().username }));
    const out = execFileSync('bash', [f], { env: { ...process.env, CM_DRY_RUN: '1', CM_DRY_FORCE: '1' }, encoding: 'utf8' });
    expect(out).toContain('+ apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin');
    expect(out).toContain('download.docker.com/linux/ubuntu noble stable');
    expect(out).toContain('usermod -aG docker');
    expect(out).toContain('dry run: nothing was changed');
  });
  it('file variant calls back with the one-time token and takes SUDO_USER', () => {
    const s = buildScript({ distro: 'ubuntu', codename: 'noble', user: 'ubuntu', file: { appUrl: 'http://app:3100', hostId: 'h1', token: 'secrettok' } });
    expect(s).toContain("TARGET_USER=${SUDO_USER:-'ubuntu'}");
    expect(s).toContain('/api/onboard/$HOST_ID');
    expect(s).toContain("ONBOARD_TOKEN='secrettok'");
  });
  it('rejects unsafe parameters instead of quoting them', () => {
    expect(() => buildScript({ distro: 'ubuntu', codename: 'noble; rm -rf /', user: 'u' })).toThrow();
    expect(() => buildScript({ distro: 'ubuntu', codename: 'noble', user: 'u; id' })).toThrow();
    expect(() => buildScript({ distro: 'u b', codename: 'noble', user: 'u' })).toThrow();
  });
});

describe('onboarding token', () => {
  it('matches only the issued token', () => {
    const { token, hash } = newToken();
    expect(tokenMatches(token, hash)).toBe(true);
    expect(tokenMatches(token + 'x', hash)).toBe(false);
    expect(tokenMatches('', hash)).toBe(false);
    expect(tokenMatches(token, null)).toBe(false);
  });
});

describe('onboarding callback limiter', () => {
  it('allows a bounded number of attempts per IP and resets after the window', () => {
    const ip = '198.51.100.77';
    const t = 1_000_000;
    expect(onboardBlocked(ip, t)).toBe(false);
    for (let i = 0; i < 60; i++) onboardAttempt(ip, t + i);
    expect(onboardBlocked(ip, t + 60)).toBe(true);
    expect(onboardBlocked(ip, t + 5 * 60_000 + 1)).toBe(false);
    onboardAttempt(ip, t + 5 * 60_000 + 2);
    expect(onboardBlocked(ip, t + 5 * 60_000 + 3)).toBe(false);
  });
});

describe('compose helpers', () => {
  it('takes paths only from the project labels', () => {
    const sf = parseStackFiles([{ working_dir: '/srv/app', config_files: '/srv/app/compose.yaml, /srv/app/override.yaml' }], 'v2-plugin');
    expect(sf.files).toEqual(['/srv/app/compose.yaml', '/srv/app/override.yaml']);
    expect(() => parseStackFiles([{ working_dir: null, config_files: null }], 'v2-plugin')).toThrow(/unknown/);
    expect(() => parseStackFiles([{ working_dir: '/srv/app', config_files: 'relative.yaml' }], 'v2-plugin')).toThrow(/Unsupported/);
    expect(() => parseStackFiles([{ working_dir: '/srv/app', config_files: '/srv/app/c.yaml' }], null)).toThrow(/not installed/);
  });
  it('validates content', () => {
    expect(checkContent('a: 1')).toBe('a: 1\n');
    expect(checkContent('a: 1\n')).toBe('a: 1\n');
    expect(() => checkContent('a\0b')).toThrow();
    expect(() => checkContent('x'.repeat(300 * 1024))).toThrow(/larger/);
    expect(() => checkContent(5)).toThrow();
    expect(sha256('a')).toHaveLength(64);
  });
});
