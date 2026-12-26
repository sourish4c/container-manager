import { parseDocument, isMap, isScalar, isSeq } from 'yaml';
import { sq } from './util.js';
import { defaultLookup, resolvedHostProblem, urlHostProblem, type HostLookup } from './network-guard.js';

export const MAX_COMPOSE_BYTES = 256 * 1024;
export const STACKS_ROOT = 'container-manager-stacks';
export const STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export class DeployError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/* ---- names and paths ---- */

/** Returns a message when the name cannot be a compose project and directory name, otherwise null. */
export function checkStackName(name: unknown): string | null {
  if (typeof name !== 'string' || !name.trim()) return 'Stack name is required';
  if (!STACK_NAME_RE.test(name)) return 'Stack name must be lowercase letters, digits, dashes or underscores, up to 63 characters, starting with a letter or digit';
  return null;
}

/** Directory under the SSH user's home, relative so `$HOME` expands on the host. */
export const stackDir = (name: string): string => `${STACKS_ROOT}/${name}`;

export function checkComposeText(compose: unknown, env: unknown): string | null {
  if (typeof compose !== 'string' || !compose.trim()) return 'A compose file is required';
  if (compose.includes('\0') || (typeof env === 'string' && env.includes('\0'))) return 'Files must be text';
  if (Buffer.byteLength(compose) > MAX_COMPOSE_BYTES) return `The compose file is larger than ${MAX_COMPOSE_BYTES / 1024} KB`;
  if (typeof env === 'string' && Buffer.byteLength(env) > MAX_COMPOSE_BYTES) return `The .env file is larger than ${MAX_COMPOSE_BYTES / 1024} KB`;
  return null;
}

/* ---- ports ---- */

export type Proto = 'tcp' | 'udp' | 'sctp';

export interface DeclaredPort {
  service: string;
  /** First published (host) port. */
  port: number;
  /** Last port of a published range, equal to `port` for a single port. */
  endPort: number;
  proto: Proto;
  containerPort: number | null;
  /** Character range of the published port digits in the compose text, for an in-place replace. */
  start: number;
  end: number;
  /** A range: replacing one number would break the mapping, so the UI offers no replace. */
  range: boolean;
}

export interface PortState {
  port: number;
  endPort: number;
  proto: Proto;
  status: 'free' | 'latent' | 'conflict';
  heldBy: string | null;
  replaceable: boolean;
  /** Character range of the published port digits in the compose text, for the in-place replace. */
  start: number;
  end: number;
}

const PROTO = '(tcp|udp|sctp)';
const SHORT_ONE = new RegExp(`^(?:(\\[[^\\]]+\\]|[^:]+):)?(\\d+(?:-\\d+)?):(\\d+(?:-\\d+)?)(?:/${PROTO})?$`);
const SHORT_HOST_ONLY = new RegExp(`^(?:(\\[[^\\]]+\\]|[^:]+):)?(\\d+(?:-\\d+)?)(?:/${PROTO})?$`);

const num = (s: string): [number, number] => {
  const [a, b] = s.split('-');
  return [Number(a), Number(b ?? a)];
};
const protoOf = (v: unknown): Proto => (v === 'udp' ? 'udp' : v === 'sctp' ? 'sctp' : 'tcp');

/** Raw source slice of a scalar node, quotes included. */
function rawOf(text: string, range: [number, number, number] | null | undefined): string {
  return range ? text.slice(range[0], range[2]) : '';
}

/** Absolute start of `token` inside the node's raw source, falling back to the node start. */
function tokenAt(text: string, range: [number, number, number], token: string): number {
  const raw = text.slice(range[0], range[2]);
  const i = raw.indexOf(token);
  return i < 0 ? range[0] : range[0] + i;
}

/**
 * Host ports a compose file would publish, with the character offset of each published port so the
 * browser can rewrite exactly that number after a conflict without re-serialising the YAML.
 */
export function declaredPorts(text: string): { ports: DeclaredPort[]; error: string | null } {
  const doc = parseDocument(text);
  if (doc.errors.length) return { ports: [], error: doc.errors[0]!.message.split('\n')[0] ?? 'Invalid YAML' };
  const services = doc.get('services');
  if (!isMap(services)) return { ports: [], error: null };

  const out: DeclaredPort[] = [];
  for (const pair of services.items) {
    const service = isScalar(pair.key) ? String(pair.key.value) : '';
    const body = pair.value;
    if (!isMap(body)) continue;
    const list = body.get('ports');
    if (!isSeq(list)) continue;
    for (const item of list.items) {
      if (isScalar(item) && item.range) {
        const value = String(item.value ?? '').trim();
        const range = item.range as [number, number, number];
        const two = SHORT_ONE.exec(value);
        if (two) {
          const host = two[2]!;
          const hostToken = host.split('-')[0]!;
          const [port, endPort] = num(host);
          const start = tokenAt(text, range, hostToken);
          out.push({
            service, port, endPort, proto: protoOf(two[4]), containerPort: num(two[3]!)[0],
            start, end: start + hostToken.length, range: port !== endPort,
          });
          continue;
        }
        const one = SHORT_HOST_ONLY.exec(value);
        // A single number is the container port; Docker publishes it on a random host port.
        if (one) continue;
        continue;
      }
      if (isMap(item)) {
        const published = item.get('published', true);
        const target = item.get('target', true);
        if (!isScalar(published) || published.range == null) continue;
        const raw = String(published.value ?? '').trim();
        const [port, endPort] = num(raw);
        if (!Number.isFinite(port)) continue;
        const range = published.range as [number, number, number];
        const hostToken = raw.split('-')[0]!;
        const protocol = item.get('protocol', true);
        out.push({
          service, port, endPort, proto: protoOf(isScalar(protocol) ? protocol.value : 'tcp'),
          containerPort: isScalar(target) ? Number(target.value) || null : null,
          start: tokenAt(text, range, hostToken),
          end: tokenAt(text, range, hostToken) + hostToken.length,
          range: port !== endPort,
        });
      }
    }
  }
  return { ports: out, error: null };
}

export interface SnapshotEntry { port: number; proto: Proto; container: string; running: boolean }

/** Compares declared ports with the last polled port map of the host. */
export function classifyPorts(declared: DeclaredPort[], snapshot: SnapshotEntry[]): PortState[] {
  return declared.map(d => {
    const overlapping = snapshot.filter(s => s.proto === d.proto && s.port >= d.port && s.port <= d.endPort);
    const running = overlapping.find(s => s.running);
    const stopped = overlapping.find(s => !s.running);
    return {
      port: d.port, endPort: d.endPort, proto: d.proto,
      status: running ? 'conflict' : stopped ? 'latent' : 'free',
      heldBy: (running ?? stopped)?.container ?? null,
      replaceable: !d.range,
      start: d.start, end: d.end,
    };
  });
}

/* ---- uploading a compose file from a URL ---- */

/** Returns a message when the URL must not be fetched, otherwise null. http is allowed on purpose: a LAN file server is rarely https. */
export function checkFetchUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return 'A URL is required';
  if (raw.length > 2048) return 'The URL is too long';
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return 'That is not a valid URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http and https URLs can be fetched';
  if (u.username || u.password) return 'The URL must not contain credentials';
  const host = urlHostProblem(u.hostname, { allowLoopback: false });
  if (host) return `${host.replace(/^Link-local and metadata addresses are not allowed$/, 'Link-local and metadata addresses cannot be fetched').replace(/^Loopback addresses are not allowed$/, 'Loopback addresses cannot be fetched')}`;
  return null;
}

/** A GitHub blob URL rewritten to the raw file, so pasting a repository link works. */
export function githubRawUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.hostname !== 'github.com' && u.hostname !== 'www.github.com') return null;
  const m = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(u.pathname);
  if (!m) return null;
  return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
}

/** The URL to fetch, with a GitHub blob rewritten to its raw form. */
export const composeUrl = (raw: string): string => githubRawUrl(raw) ?? raw.trim();

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Fetches a compose file, following at most two redirects and re-checking every hop. */
export async function fetchCompose(
  raw: string,
  doFetch: typeof fetch = fetch,
  resolveHost?: HostLookup,
): Promise<{ text: string; resolvedUrl: string }> {
  let url = composeUrl(raw);
  const resolver = resolveHost ?? (doFetch === fetch ? defaultLookup : undefined);
  for (let hop = 0; hop <= 2; hop++) {
    const bad = checkFetchUrl(url);
    if (bad) throw new DeployError(bad);
    if (resolver) {
      const resolved = await resolvedHostProblem(new URL(url).hostname, { allowLoopback: false }, resolver);
      if (resolved) throw new DeployError(resolved);
    }
    let res: Response;
    try {
      res = await doFetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        headers: { accept: 'text/plain, text/yaml, application/x-yaml, application/yaml, */*' },
      });
    } catch (e) {
      throw new DeployError(`Could not fetch the file: ${(e as Error).message}`, 502);
    }
    if (REDIRECTS.has(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new DeployError('The server sent a redirect without a location', 502);
      url = new URL(loc, url).toString();
      continue;
    }
    if (!res.ok) throw new DeployError(`The server answered ${res.status}`, 502);
    const length = Number(res.headers.get('content-length') ?? 0);
    if (length > MAX_COMPOSE_BYTES) throw new DeployError(`The file is larger than ${MAX_COMPOSE_BYTES / 1024} KB`, 413);
    const chunks: Buffer[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_COMPOSE_BYTES) { try { await reader.cancel(); } catch { /* ignore */ } throw new DeployError(`The file is larger than ${MAX_COMPOSE_BYTES / 1024} KB`, 413); }
        chunks.push(Buffer.from(value));
      }
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.includes('\0')) throw new DeployError('The URL does not return a text file', 400);
    return { text, resolvedUrl: url };
  }
  throw new DeployError('Too many redirects', 400);
}

/* ---- shell ---- */

/** Path of one file in the stack directory, with `$HOME` left for the remote shell to expand. */
export const stackFile = (name: string, file: string): string => `$HOME/${stackDir(name)}/${file}`;

/** Commands that refuse an existing directory, create it and write both files. Content travels on stdin. */
export function prepareCommands(name: string, hasEnv: boolean): { check: string; mkdir: string; compose: string; env: string | null } {
  const dir = `$HOME/${stackDir(name)}`;
  return {
    check: `if [ -e ${dir} ]; then echo exists; else echo free; fi`,
    mkdir: `mkdir -p -m 700 ${dir}`,
    compose: `cat > ${dir}/docker-compose.yml`,
    env: hasEnv ? `cat > ${dir}/.env` : null,
  };
}

/** `docker compose` invocation for a stack, with its project name pinned so the directory name and the project agree. */
export const composeUp = (name: string): string => `cd $HOME/${stackDir(name)} && docker compose -p ${sq(name)} up -d`;

/** Validate a candidate in place, in the stack's own directory so relative paths in the file resolve. */
export const composeValidate = (name: string): string => `cd $HOME/${stackDir(name)} && docker compose -p ${sq(name)} config -q`;

/** Remove a directory this deploy created when validation or startup fails. */
export const rollbackCommand = (name: string): string => `rm -rf $HOME/${stackDir(name)}`;
