#!/usr/bin/env node
// Generate openapi.yaml from the operation table below, and keep it honest.
//
//   node scripts/openapi.mjs           # write openapi.yaml
//   node scripts/openapi.mjs --check   # fail if the file is stale or an endpoint is missing
//
// The table is the only hand-written part of the paths: every route registered in api/src/routes.ts must appear
// here with a method and a one-line summary, and the generator refuses to run otherwise. `--check` is asserted by
// api/test/openapi.test.ts, so a new route cannot land without its entry. Run from the repository root.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/* ---- the operations, one line each: method, path, tag, summary ---- */
const OPS = [
  ['get', '/api/health', 'health', 'Liveness probe; needs no login'],
  ['get', '/api/session', 'session', 'Whether the caller is signed in'],
  ['post', '/api/login', 'session', 'Sign in with the admin password; sets the session cookie'],
  ['post', '/api/logout', 'session', 'Drop the current session'],
  ['get', '/api/state', 'state', 'Hosts, containers with update status, stacks and the open incident count'],
  ['get', '/api/overview', 'overview', 'Crash counts and uptime per host'],
  ['get', '/api/history/fleet', 'overview', 'Fleet CPU and memory trend (?range=)'],
  ['post', '/api/hosts/test', 'hosts', 'Try SSH credentials without saving a host'],
  ['post', '/api/hosts', 'hosts', 'Add a host'],
  ['put', '/api/hosts/:id', 'hosts', 'Edit a host'],
  ['delete', '/api/hosts/:id', 'hosts', 'Remove a host'],
  ['post', '/api/hosts/:id/refresh', 'hosts', 'Poll a host now'],
  ['post', '/api/hosts/:id/reset-key', 'hosts', 'Reset the pinned SSH host key'],
  ['get', '/api/hosts/:id/history', 'hosts', 'Host load and memory history'],
  ['get', '/api/hosts/:id/terminal', 'hosts', 'WebSocket shell on the host itself (?cols=&rows=)'],
  ['get', '/api/ssh/publickey', 'hosts', "The shared SSH public key, for the Add-host dialog"],
  ['post', '/api/hosts/onboard', 'hosts', 'Install Docker on a new host (job with live log)'],
  ['get', '/api/hosts/onboard/:jobId', 'hosts', 'Progress of the onboarding job (session-only)'],
  ['post', '/api/onboard/:hostId', 'hosts', 'Callback used by the generated setup script (x-onboard-token)'],
  ['post', '/api/hosts/:id/gc', 'hosts', 'Remove picked junk items as a job'],
  ['get', '/api/hosts/:id/gc', 'hosts', 'Scan a host for junk (?refresh=1 skips the cache)'],
  ['post', '/api/hosts/:hostId/stacks', 'stacks', 'Create a compose stack as a job'],
  ['post', '/api/hosts/:hostId/stacks/validate', 'stacks', 'Dry-run a compose file on the host'],
  ['post', '/api/hosts/:hostId/stacks/ports', 'stacks', 'Check a stack\'s ports without SSH'],
  ['post', '/api/compose/fetch', 'stacks', 'Fetch a compose file from an http(s) or GitHub blob URL'],
  ['get', '/api/catalog', 'catalog', 'The curated app catalog (templates without their compose text)'],
  ['post', '/api/catalog/preview', 'catalog', 'Render a template with the dialog values, without touching a host'],
  ['post', '/api/hosts/:hostId/catalog/install', 'catalog', 'Install a template as a stack, container or Dockerfile build (job)'],
  ['get', '/api/catalog/:id', 'catalog', 'One template with its full recipe (built-in or custom)'],
  ['post', '/api/catalog/extract', 'catalog', 'Suggest variables from a compose file, ports and .env text'],
  ['post', '/api/catalog/templates', 'catalog', 'Add a custom template to the catalog (session-only)'],
  ['put', '/api/catalog/templates/:id', 'catalog', 'Edit a custom template (session-only)'],
  ['delete', '/api/catalog/templates/:id', 'catalog', 'Remove a template: custom is deleted, built-in is hidden (session-only)'],
  ['post', '/api/catalog/templates/:id/restore', 'catalog', 'Bring a removed built-in template back to the catalog (session-only)'],
  ['get', '/api/stacks/:hostId/:name/compose', 'stacks', "Read a stack's compose files"],
  ['put', '/api/stacks/:hostId/:name/compose', 'stacks', 'Validate, save or redeploy a stack (async job on request)'],
  ['get', '/api/stacks/:hostId/:name/compose/history', 'stacks', 'Saved compose versions'],
  ['get', '/api/stacks/:hostId/:name/compose/history/:versionId', 'stacks', 'One saved compose version'],
  ['post', '/api/stacks/:hostId/:name/action', 'stacks', 'start, stop, restart or update a stack'],
  ['post', '/api/hosts/:hostId/containers', 'containers', 'Create a single container as a job'],
  ['post', '/api/hosts/:hostId/containers/check', 'containers', 'Check a name, image, ports and folder before creating'],
  ['post', '/api/hosts/:hostId/images', 'containers', 'Build an image from a Dockerfile as a job'],
  ['post', '/api/hosts/:hostId/images/check', 'containers', 'Check git, the directory and folder writability'],
  ['post', '/api/containers/:id/action', 'containers', 'start, stop, restart or update a container (async job on request)'],
  ['get', '/api/containers/:id/logs', 'containers', 'Recent logs'],
  ['get', '/api/containers/:id/logs/stream', 'containers', 'Live logs (Server-Sent Events)'],
  ['get', '/api/containers/:id/history', 'containers', '7-day CPU and memory (?range=&step=)'],
  ['get', '/api/containers/:id/inspect', 'containers', 'Config with secrets redacted'],
  ['get', '/api/containers/:id/terminal', 'containers', 'WebSocket shell (?cols=&rows=&shell=)'],
  ['get', '/api/containers/:id/volumes', 'containers', "The container's mounts"],
  ['get', '/api/containers/:id/volumes/backups', 'containers', 'Archives kept on the host'],
  ['post', '/api/containers/:id/volumes/backup', 'containers', 'Back up one mount as a job ({volume, pause})'],
  ['get', '/api/containers/:id/volumes/backups/:file', 'containers', 'Download an archive'],
  ['delete', '/api/containers/:id/volumes/backups/:file', 'containers', 'Delete an archive'],
  ['get', '/api/kube', 'kubernetes', 'Every cluster snapshot'],
  ['get', '/api/kube/:hostId', 'kubernetes', 'One cluster snapshot'],
  ['post', '/api/kube/:hostId/workloads/:ns/:kind/:name/action', 'kubernetes', 'Restart, scale or update a workload'],
  ['delete', '/api/kube/:hostId/pods/:ns/:pod', 'kubernetes', 'Delete a pod (session-only)'],
  ['get', '/api/kube/:hostId/pods/:ns/:pod/logs', 'kubernetes', 'Pod logs'],
  ['get', '/api/kube/:hostId/gc', 'kubernetes', 'Scan a cluster for junk'],
  ['post', '/api/kube/:hostId/gc', 'kubernetes', 'Remove picked junk items as a job (session-only)'],
  ['post', '/api/updates/check', 'updates', 'Run an update check ({hostId} optional)'],
  ['post', '/api/updates/digest', 'updates', 'Send the daily digest now (session-only)'],
  ['get', '/api/registries', 'registries', 'Registry credentials used by the update checks'],
  ['put', '/api/registries', 'registries', 'Save registry credentials'],
  ['delete', '/api/registries/:registry', 'registries', 'Remove registry credentials'],
  ['post', '/api/registries/:registry/test', 'registries', 'Re-verify saved registry credentials'],
  ['get', '/api/incidents', 'incidents', 'Open and recent incidents'],
  ['post', '/api/incidents/:id/resolve', 'incidents', 'Resolve an incident by hand'],
  ['get', '/api/events', 'events', 'Event log (?limit&hostId&tag&audit&category&actor&from&to&q&before)'],
  ['get', '/api/events/export.csv', 'events', 'CSV export with the same filters (up to 50,000 rows)'],
  ['get', '/api/audit/actors', 'audit', 'Distinct actors in the audit log'],
  ['get', '/api/jobs/:id', 'jobs', 'Progress of an async job (kept for one hour)'],
  ['get', '/api/networks', 'networks', 'Docker networks with flags, subnets and attachments (?hostId&tag)'],
  ['get', '/api/ports', 'ports', 'Port bindings and conflicts per host (?hostId&tag)'],
  ['get', '/api/ports/free', 'ports', 'Suggest free host ports (?hostId&from&proto&count)'],
  ['put', '/api/tags', 'tags', 'Set tags for a stack, container, workload, backup plan, target or snapshot (session-only)'],
  ['get', '/api/notes', 'notes', 'Notes (?scope&targetId&q)'],
  ['post', '/api/notes', 'notes', 'Add a note'],
  ['get', '/api/notes/:id', 'notes', 'One note'],
  ['put', '/api/notes/:id', 'notes', 'Edit a note'],
  ['delete', '/api/notes/:id', 'notes', 'Delete a note'],
  ['get', '/api/mutes', 'mutes', 'Mutes and maintenance windows'],
  ['post', '/api/mutes', 'mutes', 'Add a mute'],
  ['delete', '/api/mutes/:id', 'mutes', 'Remove a mute'],
  ['get', '/api/tokens', 'tokens', 'API tokens (session-only)'],
  ['post', '/api/tokens', 'tokens', 'Create a token; the secret is shown once (session-only)'],
  ['delete', '/api/tokens/:id', 'tokens', 'Revoke a token (session-only)'],
  ['get', '/api/webhooks', 'webhooks', 'Notification endpoints (session-only)'],
  ['post', '/api/webhooks', 'webhooks', 'Add a webhook, max 2 (session-only)'],
  ['put', '/api/webhooks/:id', 'webhooks', 'Edit a webhook (session-only)'],
  ['delete', '/api/webhooks/:id', 'webhooks', 'Remove a webhook (session-only)'],
  ['post', '/api/webhooks/:id/test', 'webhooks', 'Send a test payload (session-only)'],
  ['get', '/api/settings', 'settings', 'Alert settings and Slack webhook'],
  ['put', '/api/settings', 'settings', 'Save alert settings'],
  ['post', '/api/settings/slack-test', 'settings', 'Send a Slack test message'],
  ['post', '/api/auth/password', 'auth', 'Change the admin password; signs out other sessions'],
  ['delete', '/api/auth/sessions', 'auth', 'Sign out every other session'],
  ['get', '/api/version', 'version', 'Build information'],
  ['post', '/api/version/check', 'version', 'Ask the update feed for the latest release'],
  ['get', '/api/about', 'about', 'Build, project links and facts about this instance'],
  ['get', '/api/backup', 'backup', 'Download the database'],
  ['get', '/api/backups', 'backup', 'Daily copies kept on the server'],
  ['get', '/api/backups/overview', 'backups', 'Backup inventory: stacks, containers and named volumes with state'],
  ['get', '/api/backups/inspect', 'backups', 'Inspect a source for the backup dialog (?hostId=&kind=&name=)'],
  ['post', '/api/backups/run', 'backups', 'Start a stack, container or volume snapshot as a job (session-only)'],
  ['get', '/api/backups/snapshots', 'backups', 'List backup snapshots'],
  ['post', '/api/backups/snapshots/:id/verify', 'backups', 'Verify a snapshot checksum (session-only)'],
  ['post', '/api/backups/snapshots/:id/restore', 'backups', 'Restore a stack or volume snapshot to a Docker host (session-only)'],
  ['post', '/api/backups/import', 'backups', 'Start a chunked snapshot import (session-only)'],
  ['put', '/api/backups/import/:id', 'backups', 'Upload one import chunk (session-only)'],
  ['post', '/api/backups/import/:id/finish', 'backups', 'Validate and store an imported snapshot (session-only)'],
  ['get', '/api/backups/keys', 'backups', 'List backup encryption keys'],
  ['post', '/api/backups/keys', 'backups', 'Create a backup encryption key (session-only)'],
  ['delete', '/api/backups/keys/:id', 'backups', 'Delete an unused backup key (session-only)'],
  ['get', '/api/backups/snapshots/:id/download', 'backups', 'Download a snapshot archive (session-only)'],
  ['delete', '/api/backups/snapshots/:id', 'backups', 'Delete a snapshot from its target (session-only)'],
  ['get', '/api/backups/plans', 'backups', 'List backup plans'],
  ['post', '/api/backups/plans', 'backups', 'Create a backup plan (session-only)'],
  ['put', '/api/backups/plans/:id', 'backups', 'Edit a backup plan (session-only)'],
  ['delete', '/api/backups/plans/:id', 'backups', 'Delete a backup plan (session-only)'],
  ['post', '/api/backups/plans/:id/run', 'backups', 'Run a backup plan now (session-only)'],
  ['get', '/api/backups/runs', 'backups', 'Backup run history'],
  ['get', '/api/backups/runs/:id', 'backups', 'One backup run with log and warnings'],
  ['get', '/api/backups/targets', 'backups', 'List backup targets (secrets masked)'],
  ['post', '/api/backups/targets', 'backups', 'Add a local, SFTP or SMB backup target (session-only)'],
  ['put', '/api/backups/targets/:id', 'backups', 'Edit a backup target (session-only)'],
  ['delete', '/api/backups/targets/:id', 'backups', 'Delete a backup target (session-only)'],
  ['post', '/api/backups/targets/:id/test', 'backups', 'Test a backup target connection (session-only)'],
  ['get', '/api/backups/:name', 'backup', 'Download one daily copy'],
  ['post', '/api/restore', 'backup', 'Restore an uploaded database (raw bytes)'],
  ['get', '/api/automations', 'automations', 'List schedule automation rules (session-only)'],
  ['post', '/api/automations', 'automations', 'Create a schedule automation rule (session-only)'],
  ['post', '/api/automations/preview', 'automations', 'Validate a schedule and compute its next run (session-only)'],
  ['put', '/api/automations/:id', 'automations', 'Edit a schedule automation rule (session-only)'],
  ['delete', '/api/automations/:id', 'automations', 'Delete a schedule automation rule; run history is kept (session-only)'],
  ['post', '/api/automations/:id/run', 'automations', 'Run an automation now as a job (session-only)'],
  ['get', '/api/automations/runs', 'automations', 'Automation run history (?automationId&status&limit&before)'],
  ['get', '/api/stream', 'stream', 'Server-Sent Events that tell the UI to refresh'],
];

/* ---- tags, in the order the sidebar reads ---- */
const TAGS = [
  ['health', 'Liveness'],
  ['session', 'Sign in and out'],
  ['state', 'The whole picture'],
  ['overview', 'Dashboard'],
  ['hosts', 'Hosts'],
  ['stacks', 'Stacks and compose'],
  ['catalog', 'App catalog'],
  ['containers', 'Containers'],
  ['kubernetes', 'Kubernetes'],
  ['updates', 'Image updates'],
  ['registries', 'Registry credentials'],
  ['incidents', 'Incidents'],
  ['events', 'Events and audit'],
  ['audit', 'Events and audit'],
  ['jobs', 'Long actions'],
  ['networks', 'Networks and ports'],
  ['ports', 'Networks and ports'],
  ['notes', 'Notes'],
  ['tags', 'Tags'],
  ['mutes', 'Mutes'],
  ['tokens', 'Access'],
  ['webhooks', 'Webhooks'],
  ['settings', 'Settings'],
  ['auth', 'Access'],
  ['version', 'About this build'],
  ['about', 'About this build'],
  ['backup', 'Data'],
  ['backups', 'Backups'],
  ['automations', 'Schedule automations'],
  ['stream', 'Live updates'],
];

const INTRO = `The HTTP API behind the interface. The UI is a client of it, so anything the
interface does a script can do too.

Sign in with \`POST /api/login\` (\`{"password": "..."}\`) and send the session cookie
plus an \`x-cm-csrf: 1\` header on non-GET requests, or send an API token as
\`Authorization: Bearer cmt_...\`. A read-scoped token may only use GET and HEAD. A write-scoped
token can run normal mutations (container, stack and workload actions/updates, notes, mutes,
incident resolves, update checks and volume-backup creation via
\`POST /api/containers/:id/volumes/backup\`), but both scopes are refused on the session-only endpoints
(\`SESSION_ONLY_RULES\` in \`api/src/tokens.ts\`): token/auth changes, webhooks,
hosts/clusters/onboarding/deploys, catalog template writes and installs, image builds and checks,
compose fetch/read/edit/history, cleanup removals and pod deletion, registry writes/tests,
settings/tag writes, digest/slack-test sends, the backup centre (\`/api/backups/...\`),
automations (\`/api/automations/...\`), database backup download/restore, volume-archive
download/delete, and terminals.

Errors are \`{"error": "..."}\` with a 4xx or 5xx status; a 500 never carries internals.
The API is not versioned and may change between releases. This file is generated by
\`scripts/openapi.mjs\` and checked against \`api/src/routes.ts\` by a test.`;

const BINARY_DOWNLOADS = new Set([
  '/api/backup',
  '/api/backups/:name',
  '/api/backups/snapshots/:id/download',
  '/api/containers/:id/volumes/backups/:file',
]);
// Posts that actually start a background job (or can, with async/restore options).
// Everything else returns its JSON result synchronously.
const ASYNC_POSTS = new Set([
  '/api/hosts/onboard',
  '/api/hosts/:id/gc',
  '/api/hosts/:hostId/stacks',
  '/api/hosts/:hostId/catalog/install',
  '/api/stacks/:hostId/:name/action',
  '/api/hosts/:hostId/containers',
  '/api/hosts/:hostId/images',
  '/api/containers/:id/action',
  '/api/containers/:id/volumes/backup',
  '/api/kube/:hostId/workloads/:ns/:kind/:name/action',
  '/api/kube/:hostId/gc',
  '/api/backups/run',
  '/api/backups/snapshots/:id/restore',
  '/api/backups/plans/:id/run',
  '/api/automations/:id/run',
]);

// Routes auth-gate.ts leaves open: health, login, session status and the onboarding callback.
const PUBLIC_ROUTES = new Set(['/api/health', '/api/login', '/api/session', '/api/onboard/:hostId']);

const yamlString = (s) => `'${String(s).replace(/'/g, "''")}'`;
const operationId = (method, path) =>
  method +
  path
    .split('/')
    .filter((p) => p && p !== 'api')
    .map((p) => (p.startsWith(':') ? 'By' + p.slice(1)[0].toUpperCase() + p.slice(2) : p.split(/[-_.]/).map((w) => w[0].toUpperCase() + w.slice(1)).join('')))
    .join('')
    .replace(/By(\w+)$/, (m, w) => 'By' + w[0].toUpperCase() + w.slice(1));

function operationsFromRoutes() {
  const src = readFileSync(join(root, 'api/src/routes.ts'), 'utf8');
  const found = new Set();
  for (const m of src.matchAll(/app\.(get|post|put|delete|patch)\('([^']+)'/g)) found.add(`${m[1]} ${m[2]}`);
  return found;
}

function build() {
  const table = new Set(OPS.map(([m, p]) => `${m} ${p}`));
  const routes = operationsFromRoutes();
  const missing = [...routes].filter((r) => !table.has(r)).sort();
  const stale = [...table].filter((t) => !routes.has(t)).sort();
  if (missing.length || stale.length) {
    if (missing.length) console.error('routes.ts has no entry in the OPS table:\n  ' + missing.join('\n  '));
    if (stale.length) console.error('the OPS table has entries routes.ts does not register:\n  ' + stale.join('\n  '));
    process.exit(1);
  }

  const version = JSON.parse(readFileSync(join(root, 'api/package.json'), 'utf8')).version;
  const out = [];
  out.push('openapi: 3.1.0');
  out.push('info:');
  out.push('  title: Container Manager API');
  out.push(`  version: ${version}`);
  out.push('  license: { name: MIT, url: https://github.com/sourish4c/container-manager/blob/main/LICENSE }');
  out.push('  description: |');
  for (const line of INTRO.split('\n')) out.push(`    ${line}`.trimEnd());
  out.push('servers:');
  out.push('  - url: http://localhost:3100');
  out.push('    description: Your instance. Replace the host and port with your own.');
  out.push('security:');
  out.push('  - cookieAuth: []');
  out.push('  - bearerAuth: []');
  out.push('tags:');
  const seenTag = new Set();
  for (const [name, group] of TAGS) {
    if (seenTag.has(name)) continue;
    seenTag.add(name);
    out.push(`  - name: ${name}`);
    out.push(`    description: ${yamlString(group)}`);
  }
  out.push('paths:');
  const byPath = new Map();
  for (const [method, path, tag, summary] of OPS) {
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push([method, tag, summary]);
  }
  const template = (p) => p.replace(/:([A-Za-z]+)/g, '{$1}');
  for (const path of [...byPath.keys()].sort()) {
    out.push(`  ${template(path)}:`);
    const ops = byPath.get(path).sort((a, b) => 'get post put delete'.indexOf(a[0]) - 'get post put delete'.indexOf(b[0]));
    for (const [method, tag, summary] of ops) {
      const publicRoute = PUBLIC_ROUTES.has(path);
      const asyncPost = method === 'post' && ASYNC_POSTS.has(path);
      out.push(`    ${method}:`);
      out.push(`      tags: [${tag}]`);
      out.push(`      operationId: ${operationId(method, path)}`);
      out.push(`      summary: ${yamlString(summary)}`);
      if (publicRoute) out.push('      security: []');
      if (asyncPost) out.push('      x-async: "May return 202 {jobId}; follow GET /api/jobs/{id}"');
      const parameters = [];
      for (const p of path.match(/:([A-Za-z]+)/g) ?? []) {
        parameters.push(`        - { name: ${p.slice(1)}, in: path, required: true, schema: { type: string } }`);
      }
      if (method === 'post' && path === '/api/onboard/:hostId') {
        parameters.push("        - { name: x-onboard-token, in: header, required: true, schema: { type: string }, description: 'Per-host onboarding token from the generated setup script' }");
      }
      if (parameters.length) {
        out.push('      parameters:');
        out.push(...parameters);
      }
      out.push('      responses:');
      if (asyncPost) {
        out.push("        '200': { description: 'Result, or a job started' }");
        out.push("        '202': { description: 'Job accepted; poll GET /api/jobs/{id}' }");
      } else if (path === '/api/stream' || path.endsWith('/logs/stream')) {
        out.push("        '200': { description: 'Server-Sent Events', content: { text/event-stream: {} } }");
      } else if (path.endsWith('/terminal')) {
        out.push("        '101': { description: 'WebSocket upgrade' }");
      } else if (BINARY_DOWNLOADS.has(path)) {
        const description = path === '/api/backup' ? 'SQLite file' : 'Downloaded file';
        out.push(`        '200': { description: '${description}', content: { application/octet-stream: {} } }`);
      } else if (path === '/api/events/export.csv') {
        out.push("        '200': { description: 'CSV', content: { text/csv: {} } }");
      } else {
        out.push("        '200': { $ref: '#/components/responses/Json' }");
      }
      out.push("        '401': { $ref: '#/components/responses/Unauthorised' }");
      out.push("        '4XX': { $ref: '#/components/responses/Failed' }");
    }
  }
  out.push('components:');
  out.push('  securitySchemes:');
  out.push("    cookieAuth: { type: apiKey, in: cookie, name: cm_session, description: 'Browser session from POST /api/login' }");
  out.push("    bearerAuth: { type: http, scheme: bearer, description: 'An API token (cmt_...)' }");
  out.push('  responses:');
  out.push('    Json:');
  out.push('      description: JSON body');
  out.push('      content:');
  out.push('        application/json:');
  out.push('          schema: {}');
  out.push('    Unauthorised:');
  out.push("      description: No session, no token, or a token whose scope refuses this route");
  out.push('      content:');
  out.push('        application/json:');
  out.push("          schema: { type: object, properties: { error: { type: string } }, required: [error] }");
  out.push('    Failed:');
  out.push('      description: A refused action or a failed command on the host');
  out.push('      content:');
  out.push('        application/json:');
  out.push("          schema: { type: object, properties: { error: { type: string } }, required: [error] }");
  return out.join('\n') + '\n';
}

const file = join(root, 'openapi.yaml');
const text = build();
if (process.argv.includes('--check')) {
  let current = '';
  try { current = readFileSync(file, 'utf8'); } catch { current = ''; }
  if (current !== text) {
    console.error('openapi.yaml is stale: run `node scripts/openapi.mjs` from the repository root.');
    process.exit(1);
  }
  console.log(`openapi.yaml matches ${OPS.length} operations`);
} else {
  writeFileSync(file, text);
  console.log(`wrote openapi.yaml: ${OPS.length} operations, ${new Set(OPS.map((o) => o[1])).size} paths`);
}
