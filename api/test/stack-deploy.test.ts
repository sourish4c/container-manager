import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { Actions } from '../src/actions.js';
import {
  checkComposeText, checkFetchUrl, checkStackName, classifyPorts, composeUp, composeUrl, declaredPorts,
  fetchCompose, githubRawUrl, MAX_COMPOSE_BYTES, prepareCommands, stackFile,
} from '../src/stack-deploy.js';

describe('stack deploy: names and files', () => {
  it('accepts the names docker compose accepts and refuses the rest', () => {
    expect(checkStackName('media')).toBeNull();
    expect(checkStackName('my-stack_2')).toBeNull();
    expect(checkStackName('a'.repeat(63))).toBeNull();
    expect(checkStackName('Media')).toMatch(/lowercase/);
    expect(checkStackName('-media')).toMatch(/lowercase|starting/);
    expect(checkStackName('')).toMatch(/required/);
    expect(checkStackName('a'.repeat(64))).toMatch(/63/);
    expect(checkStackName(undefined)).toMatch(/required/);
  });

  it('refuses empty, binary and oversized file content', () => {
    expect(checkComposeText('services: {}\n', '')).toBeNull();
    expect(checkComposeText('   ', '')).toMatch(/required/);
    expect(checkComposeText('services: {}\0', '')).toMatch(/text/);
    expect(checkComposeText('x'.repeat(MAX_COMPOSE_BYTES + 1), '')).toMatch(/256 KB/);
    expect(checkComposeText('services: {}\n', 'x'.repeat(MAX_COMPOSE_BYTES + 1))).toMatch(/256 KB/);
  });

  it('builds paths relative to the SSH user home so the remote shell expands $HOME', () => {
    expect(stackFile('media', 'docker-compose.yml')).toBe('$HOME/container-manager-stacks/media/docker-compose.yml');
    expect(prepareCommands('media', true).env).toBe('cat > $HOME/container-manager-stacks/media/.env');
    expect(prepareCommands('media', false).env).toBeNull();
    expect(composeUp('media')).toBe("cd $HOME/container-manager-stacks/media && docker compose -p 'media' up -d");
  });
});

describe('stack deploy: ports declared in a compose file', () => {
  const text = [
    'services:',
    '  web:',
    '    image: nginx',
    '    ports:',
    '      - "8080:80"',
    '      - 9000:9000',
    '      - "127.0.0.1:8081:81"',
    '      - "8090:9090/udp"',
    '      - "8082"',
    '  db:',
    '    image: postgres',
    '    ports:',
    '      - target: 5432',
    '        published: 5433',
    '        protocol: tcp',
    '      - "8095-8097:80-82"',
  ].join('\n') + '\n';

  it('reads every published port and knows where it sits in the text', () => {
    const { ports, error } = declaredPorts(text);
    expect(error).toBeNull();
    expect(ports.map(p => [p.service, p.port, p.endPort, p.proto, p.containerPort])).toEqual([
      ['web', 8080, 8080, 'tcp', 80],
      ['web', 9000, 9000, 'tcp', 9000],
      ['web', 8081, 8081, 'tcp', 81],
      ['web', 8090, 8090, 'udp', 9090],
      ['db', 5433, 5433, 'tcp', 5432],
      ['db', 8095, 8097, 'tcp', 80],
    ]);
    // every range points at exactly the digits of the published port
    for (const p of ports) expect(text.slice(p.start, p.end)).toBe(String(p.port));
  });

  it('skips a bare container port, because Docker publishes it on a random host port', () => {
    expect(declaredPorts('services:\n  a:\n    image: x\n    ports:\n      - "8082"\n').ports).toEqual([]);
  });

  it('marks a range so the UI does not offer a single-number replace', () => {
    const { ports } = declaredPorts('services:\n  a:\n    ports:\n      - "8095-8097:80-82"\n');
    expect(ports[0]).toMatchObject({ port: 8095, endPort: 8097, range: true });
  });

  it('reports invalid YAML instead of guessing', () => {
    const r = declaredPorts('services: [unclosed\n');
    expect(r.error).toBeTruthy();
    expect(r.ports).toEqual([]);
  });

  it('handles a file with no ports block', () => {
    expect(declaredPorts('services:\n  a:\n    image: x\n').ports).toEqual([]);
  });
});

describe('stack deploy: port conflicts', () => {
  const declared = declaredPorts('services:\n  a:\n    ports:\n      - "8080:80"\n      - "8081:81"\n      - "8082:82"\n').ports;

  it('separates free, latent (only a stopped container) and conflicting (running) ports', () => {
    const states = classifyPorts(declared, [
      { port: 8081, proto: 'tcp', container: 'old-web', running: false },
      { port: 8082, proto: 'tcp', container: 'blynk', running: true },
    ]);
    expect(states.map(s => [s.port, s.status, s.heldBy])).toEqual([
      [8080, 'free', null],
      [8081, 'latent', 'old-web'],
      [8082, 'conflict', 'blynk'],
    ]);
  });

  it('ignores the same port on another protocol', () => {
    const states = classifyPorts(declared.slice(0, 1), [{ port: 8080, proto: 'udp', container: 'x', running: true }]);
    expect(states[0]!.status).toBe('free');
  });
});

describe('stack deploy: fetching a compose file', () => {
  it('rewrites a GitHub blob URL to its raw file', () => {
    expect(githubRawUrl('https://github.com/sourish/container-manager/blob/main/docker-compose.yml'))
      .toBe('https://raw.githubusercontent.com/sourish/container-manager/main/docker-compose.yml');
    expect(githubRawUrl('https://raw.githubusercontent.com/o/r/main/a.yml')).toBeNull();
    expect(githubRawUrl('https://example.com/a.yml')).toBeNull();
    expect(composeUrl('https://raw.githubusercontent.com/o/r/main/a.yml')).toBe('https://raw.githubusercontent.com/o/r/main/a.yml');
  });

  it('allows http and https but refuses schemes, credentials and metadata addresses', () => {
    expect(checkFetchUrl('http://192.168.1.20:8080/compose.yml')).toBeNull();
    expect(checkFetchUrl('https://example.com/a.yml')).toBeNull();
    expect(checkFetchUrl('ftp://example.com/a.yml')).toMatch(/http/);
    expect(checkFetchUrl('file:///etc/passwd')).toMatch(/http/);
    expect(checkFetchUrl('https://user:pw@example.com/a.yml')).toMatch(/credentials/);
    expect(checkFetchUrl('http://169.254.169.254/latest/meta-data')).toMatch(/Link-local/);
    expect(checkFetchUrl('http://[::ffff:169.254.169.254]/x')).toMatch(/Link-local/);
    expect(checkFetchUrl('http://127.0.0.1/compose.yml')).toMatch(/Loopback/);
    expect(checkFetchUrl('http://[::1]/compose.yml')).toMatch(/Loopback/);
    expect(checkFetchUrl('not a url')).toMatch(/valid/);
  });

  it('returns the text and the resolved URL', async () => {
    const r = await fetchCompose('https://example.com/a.yml', (async () => new Response('services: {}\n', { status: 200 })) as typeof fetch);
    expect(r.text).toBe('services: {}\n');
    expect(r.resolvedUrl).toBe('https://example.com/a.yml');
  });

  it('follows one redirect, and refuses one that lands on a metadata address', async () => {
    const ok = (async (url: RequestInfo | URL) => {
      if (String(url) === 'https://example.com/a.yml') return new Response(null, { status: 302, headers: { location: 'https://example.com/b.yml' } });
      return new Response('services: {}\n');
    }) as typeof fetch;
    await expect(fetchCompose('https://example.com/a.yml', ok)).resolves.toMatchObject({ resolvedUrl: 'https://example.com/b.yml' });

    const bad = (async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/x' } })) as typeof fetch;
    await expect(fetchCompose('https://example.com/a.yml', bad)).rejects.toThrow(/Link-local/);
  });

  it('refuses a binary answer, an error status and too many redirects', async () => {
    await expect(fetchCompose('https://example.com/a.yml', (async () => new Response('a\0b')) as typeof fetch)).rejects.toThrow(/text/);
    await expect(fetchCompose('https://example.com/a.yml', (async () => new Response('services: {}\n')) as typeof fetch, async () => [{ address: '169.254.169.254', family: 4 }])).rejects.toThrow(/Link-local/);
    await expect(fetchCompose('https://example.com/a.yml', (async () => new Response('x'.repeat(300 * 1024))) as typeof fetch)).rejects.toThrow(/larger/);
    await expect(fetchCompose('https://example.com/a.yml', (async () => new Response('nope', { status: 404 })) as typeof fetch)).rejects.toThrow(/404/);
    const loop = (async () => new Response(null, { status: 302, headers: { location: 'https://example.com/a.yml' } })) as typeof fetch;
    await expect(fetchCompose('https://example.com/a.yml', loop)).rejects.toThrow(/redirects/);
  });
});

describe('stack deploy: the ports endpoint behind the dialog', () => {
  const actions = () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO hosts(id,name,address,ssh_user,status,created_at) VALUES('h1','nas-01','10.0.0.1','u','online',1)").run();
    db.prepare(`INSERT INTO containers(id, host_id, container_id, name, image, state, port_map, updated_at)
      VALUES('h1/blynk','h1','c1','blynk','img:1','running','[{"proto":"tcp","hostPort":8090,"hostIp":"0.0.0.0","containerPort":8080}]',1)`).run();
    return new Actions(db, {} as never, { pollHost: async () => undefined } as never, { logEvent: () => undefined } as never);
  };

  it('marks a port held by a running container and suggests free ones', () => {
    const a = actions();
    const r = a.stackPorts('h1', 'services:\n  web:\n    ports:\n      - "8090:80"\n      - "8091:81"\n');
    expect(r.ports.map(p => [p.port, p.status, p.heldBy])).toEqual([[8090, 'conflict', 'blynk'], [8091, 'free', null]]);
    expect(r.freePorts.length).toBeGreaterThan(0);
    expect(r.freePorts).not.toContain(8090);
    expect(r.error).toBeNull();
  });

  it('passes an invalid YAML error back instead of inventing ports', () => {
    const r = actions().stackPorts('h1', 'services: [oops\n');
    expect(r.error).toBeTruthy();
    expect(r.ports).toEqual([]);
  });

  it('refuses an unknown host', () => {
    expect(() => actions().stackPorts('nope', 'services: {}\n')).toThrow(/not found/i);
  });
});
