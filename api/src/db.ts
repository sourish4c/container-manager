import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { migrateEvents } from './audit.js';
import { migrateNoteScopes } from './notes.js';

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL,
  ssh_port INTEGER NOT NULL DEFAULT 22,
  ssh_user TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'sharedKey',
  secret_enc TEXT,
  host_key TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  orchestrator TEXT NOT NULL DEFAULT 'docker',
  docker_version TEXT,
  compose_binary TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  next_poll_at INTEGER,
  last_polled_at INTEGER,
  last_error TEXT,
  host_cpu REAL,
  host_mem REAL,
  onboard_token_hash TEXT,
  onboard_cmd TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  conn_type TEXT NOT NULL DEFAULT 'ssh',
  kube_cmd TEXT,
  docker_root TEXT,
  disk_pct INTEGER,
  disk_used INTEGER,
  disk_total INTEGER,
  disk_mount TEXT,
  docker_df TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS containers (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  container_id TEXT NOT NULL,
  name TEXT NOT NULL,
  image TEXT NOT NULL,
  image_id TEXT,
  state TEXT NOT NULL,
  status_text TEXT,
  health TEXT,
  exit_code INTEGER NOT NULL DEFAULT 0,
  oom_killed INTEGER NOT NULL DEFAULT 0,
  restart_count INTEGER NOT NULL DEFAULT 0,
  restart_policy TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at_docker TEXT,
  ports TEXT NOT NULL DEFAULT '[]',
  port_map TEXT NOT NULL DEFAULT '[]',
  volumes TEXT NOT NULL DEFAULT '[]',
  networks TEXT NOT NULL DEFAULT '[]',
  stack TEXT,
  service TEXT,
  working_dir TEXT,
  config_files TEXT,
  cpu REAL NOT NULL DEFAULT 0,
  mem_bytes INTEGER NOT NULL DEFAULT 0,
  mem_limit INTEGER NOT NULL DEFAULT 0,
  last_running_at INTEGER,
  manual_stop INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE(host_id, container_id)
);
CREATE INDEX IF NOT EXISTS idx_containers_host ON containers(host_id);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  host_id TEXT,
  type TEXT NOT NULL,
  target TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_host_ts ON events(host_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_target ON events(host_id, target, type, ts);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  severity TEXT NOT NULL,
  type TEXT NOT NULL,
  target TEXT NOT NULL,
  host_id TEXT,
  host_name TEXT,
  stack TEXT,
  summary TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  opened_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT,
  last_notified_at INTEGER,
  notified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_incidents_state ON incidents(state, key);
CREATE TABLE IF NOT EXISTS networks (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  network_id TEXT NOT NULL,
  name TEXT NOT NULL,
  driver TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'local',
  created TEXT,
  subnets TEXT NOT NULL DEFAULT '[]',
  internal INTEGER NOT NULL DEFAULT 0,
  attachable INTEGER NOT NULL DEFAULT 0,
  ingress INTEGER NOT NULL DEFAULT 0,
  ipv6 INTEGER NOT NULL DEFAULT 0,
  compose_project TEXT,
  scanned_at INTEGER NOT NULL,
  UNIQUE(host_id, network_id)
);
CREATE INDEX IF NOT EXISTS idx_networks_host ON networks(host_id);
CREATE TABLE IF NOT EXISTS image_status (
  host_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  state TEXT NOT NULL,
  local_digest TEXT,
  remote_digest TEXT,
  error TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (host_id, ref)
);
CREATE TABLE IF NOT EXISTS registry_cache (
  key TEXT PRIMARY KEY,
  digest TEXT,
  error TEXT,
  checked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS registry_creds (
  registry TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (registry, scope)
);
CREATE TABLE IF NOT EXISTS mutes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  target TEXT,
  reason TEXT NOT NULL DEFAULT '',
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kube_nodes (
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  name TEXT NOT NULL, ready INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '', roles TEXT NOT NULL DEFAULT '[]',
  version TEXT NOT NULL DEFAULT '', pressure TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL DEFAULT 0, bad_since INTEGER,
  PRIMARY KEY (host_id, name)
);
CREATE TABLE IF NOT EXISTS kube_workloads (
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  ns TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
  desired INTEGER NOT NULL, ready INTEGER NOT NULL, updated INTEGER NOT NULL, available INTEGER NOT NULL,
  images TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, bad_since INTEGER,
  PRIMARY KEY (host_id, ns, kind, name)
);
/* The digest each repository is stored under on a cluster, from the nodes' status.images. Separate from image_status,
   which is the check result; this is the local side of the comparison and is rewritten on every poll. */
CREATE TABLE IF NOT EXISTS kube_images (
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  repo TEXT NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY (host_id, repo, digest)
);
CREATE TABLE IF NOT EXISTS kube_pods (
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  ns TEXT NOT NULL, name TEXT NOT NULL, owner_kind TEXT, owner TEXT, node TEXT NOT NULL DEFAULT '', phase TEXT NOT NULL DEFAULT '',
  ready_n INTEGER NOT NULL, total_n INTEGER NOT NULL, restarts INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '',
  containers TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL DEFAULT 0, bad_since INTEGER,
  cpu REAL NOT NULL DEFAULT 0, mem INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (host_id, ns, name)
);
CREATE TABLE IF NOT EXISTS series (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  UNIQUE(kind, ref)
);
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  target_id TEXT,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_scope_target ON notes(scope, target_id);
CREATE TABLE IF NOT EXISTS entity_tags (
  entity_kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (entity_kind, entity_id)
);
CREATE TABLE IF NOT EXISTS compose_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  stack TEXT NOT NULL,
  file_path TEXT NOT NULL,
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'admin',
  comment TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_compose_versions ON compose_versions(host_id, stack, file_path, created_at);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,                 -- crypto.randomUUID(), also the cookie's lookup key
  user TEXT NOT NULL DEFAULT 'admin',
  hash TEXT NOT NULL,                  -- sha256 hex of the cookie secret, never the cookie itself
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url_enc TEXT NOT NULL,
  headers_enc TEXT,
  format TEXT NOT NULL DEFAULT 'custom',
  template TEXT NOT NULL DEFAULT '',
  rules TEXT NOT NULL DEFAULT '[]',
  digest INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  last_status INTEGER,
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  paused_until INTEGER
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,                 -- crypto.randomUUID()
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,                -- first 8 characters of the token after 'cmt_', for display only
  hash TEXT NOT NULL UNIQUE,           -- sha256 hex of the full token
  scope TEXT NOT NULL,                 -- 'read' | 'write'
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS catalog_installs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id TEXT NOT NULL,               -- kept when the host is removed, like the audit trail
  stack TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL DEFAULT '',
  values_hash TEXT NOT NULL,           -- sha256 of the variable names and values; the values themselves are never stored
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_catalog_installs ON catalog_installs(host_id, stack);
CREATE TABLE IF NOT EXISTS catalog_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  category TEXT NOT NULL,
  template_json TEXT NOT NULL,         -- the whole template; only known fields are stored
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'admin'
);
CREATE TABLE IF NOT EXISTS catalog_hidden (
  template_id TEXT PRIMARY KEY,        -- built-in template ids removed from the catalog; they can be restored
  hidden_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  key_enc TEXT NOT NULL,               -- random data key encrypted with CM_ENCRYPTION_KEY
  fingerprint TEXT NOT NULL,           -- short SHA-256 of the key, for display
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_targets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,                  -- local | sftp | smb
  host_id TEXT,                        -- local folder targets belong to one SSH host
  config TEXT NOT NULL DEFAULT '{}',   -- non-secret target fields
  secret_enc TEXT,                     -- encrypted password, never returned
  is_default INTEGER NOT NULL DEFAULT 0,
  last_test_at INTEGER,
  last_test_ok INTEGER,
  last_test_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  target_id TEXT NOT NULL,
  key_id TEXT,
  items TEXT NOT NULL DEFAULT '[]',    -- list of {kind, hostId, name}
  options TEXT NOT NULL DEFAULT '{}',
  schedule_kind TEXT NOT NULL DEFAULT 'manual',
  schedule_cron TEXT,
  interval_hours INTEGER NOT NULL DEFAULT 6,
  schedule_hour INTEGER NOT NULL DEFAULT 2,
  schedule_minute INTEGER NOT NULL DEFAULT 0,
  schedule_weekday INTEGER NOT NULL DEFAULT 0,
  retention_latest INTEGER NOT NULL DEFAULT 3,
  retention_daily INTEGER NOT NULL DEFAULT 7,
  retention_weekly INTEGER NOT NULL DEFAULT 4,
  retention_monthly INTEGER NOT NULL DEFAULT 6,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_run_status TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_runs (
  id TEXT PRIMARY KEY,
  plan_id TEXT,
  trigger TEXT NOT NULL DEFAULT 'manual', -- manual | schedule
  target_id TEXT NOT NULL,
  contents TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,                -- running | succeeded | with_warnings | failed
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  snapshot_ids TEXT NOT NULL DEFAULT '[]',
  warnings TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  log TEXT NOT NULL DEFAULT '[]',
  actor TEXT
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_started ON backup_runs(started_at);
CREATE TABLE IF NOT EXISTS backup_snapshots (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  plan_id TEXT,
  key_id TEXT,
  origin TEXT NOT NULL DEFAULT 'backup', -- backup | import
  source_kind TEXT NOT NULL,           -- stack | container | volume
  host_id TEXT NOT NULL,
  host_name TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL,
  object_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,                -- succeeded | with_warnings
  size_bytes INTEGER NOT NULL DEFAULT 0,
  checksum TEXT,
  verified_at INTEGER,
  verify_error TEXT,
  manifest TEXT NOT NULL DEFAULT '{}',
  warnings TEXT NOT NULL DEFAULT '[]',
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_backup_snapshots_created ON backup_snapshots(created_at);
CREATE INDEX IF NOT EXISTS idx_backup_snapshots_source ON backup_snapshots(host_id, source_kind, source_name);
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  enabled INTEGER NOT NULL DEFAULT 1,
  trigger_kind TEXT NOT NULL DEFAULT 'schedule',
  host_id TEXT NOT NULL,
  targets TEXT NOT NULL DEFAULT '[]',
  action TEXT NOT NULL,
  update_recreate INTEGER NOT NULL DEFAULT 0,
  schedule_kind TEXT NOT NULL DEFAULT 'daily',
  schedule_cron TEXT,
  interval_hours INTEGER NOT NULL DEFAULT 6,
  schedule_hour INTEGER NOT NULL DEFAULT 2,
  schedule_minute INTEGER NOT NULL DEFAULT 0,
  schedule_weekday INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_run_status TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automations_due ON automations(enabled, next_run_at);
CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT,
  automation_name TEXT NOT NULL,
  trigger TEXT NOT NULL,
  host_id TEXT NOT NULL,
  host_name TEXT NOT NULL DEFAULT '',
  targets TEXT NOT NULL DEFAULT '[]',
  action TEXT NOT NULL,
  update_recreate INTEGER NOT NULL DEFAULT 0,
  results TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER,
  error TEXT,
  actor TEXT
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_started ON automation_runs(started_at, id);
CREATE INDEX IF NOT EXISTS idx_automation_runs_automation ON automation_runs(automation_id, started_at);
`;

export function openDb(file?: string): DB {
  const target = file ?? path.join(config.dataDir, 'cm.sqlite');
  if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new Database(target);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL'); // safe with WAL: a crash can lose the last commits, never corrupt the file
  db.pragma(`journal_size_limit = ${64 * 1024 * 1024}`);
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** One-time upgrades of older databases. Each step is idempotent. */
function migrate(db: DB): void {
  // Old metrics rows repeated kind/ref strings per sample; move them to series + a compact WITHOUT ROWID table.
  const cols = db.prepare("SELECT name FROM pragma_table_info('metrics')").all() as { name: string }[];
  if (cols.some(c => c.name === 'kind')) {
    db.transaction(() => {
      db.exec('ALTER TABLE metrics RENAME TO metrics_old');
      db.exec('DROP INDEX IF EXISTS idx_metrics');
    })();
  }
  db.exec(`CREATE TABLE IF NOT EXISTS metrics (
    sid INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    cpu REAL NOT NULL,
    mem REAL NOT NULL,
    PRIMARY KEY (sid, ts)
  ) WITHOUT ROWID`);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'metrics_old'").get()) {
    db.transaction(() => {
      db.exec('INSERT OR IGNORE INTO series(kind, ref) SELECT DISTINCT kind, ref FROM metrics_old');
      db.exec('INSERT OR IGNORE INTO metrics(sid, ts, cpu, mem) SELECT s.id, o.ts, o.cpu, o.mem FROM metrics_old o JOIN series s ON s.kind = o.kind AND s.ref = o.ref');
      db.exec('DROP TABLE metrics_old');
    })();
  }
  // A registry used to hold one login (registry was the primary key). A scope (a path prefix such as `acme`) lets one registry hold
  // several; SQLite cannot change a primary key in place, so the table is rebuilt once and every old row becomes the registry-wide login.
  const credCols = db.prepare("SELECT name FROM pragma_table_info('registry_creds')").all() as { name: string }[];
  if (credCols.length && !credCols.some(c => c.name === 'scope')) {
    db.transaction(() => {
      db.exec('ALTER TABLE registry_creds RENAME TO registry_creds_old');
      db.exec("CREATE TABLE registry_creds (registry TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', username TEXT NOT NULL, secret_enc TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (registry, scope))");
      db.exec("INSERT INTO registry_creds(registry, scope, username, secret_enc, updated_at) SELECT registry, '', username, secret_enc, updated_at FROM registry_creds_old");
      db.exec('DROP TABLE registry_creds_old');
    })();
  }
  const hostCols = (db.prepare("SELECT name FROM pragma_table_info('hosts')").all() as { name: string }[]).map(c => c.name);
  if (!hostCols.includes('onboard_token_hash')) db.exec('ALTER TABLE hosts ADD COLUMN onboard_token_hash TEXT');
  for (const [col, ddl] of [['docker_root', 'TEXT'], ['disk_pct', 'INTEGER'], ['disk_used', 'INTEGER'], ['disk_total', 'INTEGER'], ['disk_mount', 'TEXT'], ['docker_df', 'TEXT']] as const) {
    if (!hostCols.includes(col)) db.exec(`ALTER TABLE hosts ADD COLUMN ${col} ${ddl}`);
  }
  const podCols = (db.prepare("SELECT name FROM pragma_table_info('kube_pods')").all() as { name: string }[]).map(c => c.name);
  if (!podCols.includes('cpu')) db.exec('ALTER TABLE kube_pods ADD COLUMN cpu REAL NOT NULL DEFAULT 0');
  if (!podCols.includes('mem')) db.exec('ALTER TABLE kube_pods ADD COLUMN mem INTEGER NOT NULL DEFAULT 0');
  if (!hostCols.includes('conn_type')) db.exec("ALTER TABLE hosts ADD COLUMN conn_type TEXT NOT NULL DEFAULT 'ssh'");
  if (!hostCols.includes('kube_cmd')) db.exec('ALTER TABLE hosts ADD COLUMN kube_cmd TEXT');
  if (!hostCols.includes('tags')) db.exec("ALTER TABLE hosts ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  if (!hostCols.includes('onboard_cmd')) db.exec('ALTER TABLE hosts ADD COLUMN onboard_cmd TEXT');
  db.exec('DROP TABLE IF EXISTS poll_history');
  db.exec('DROP TABLE IF EXISTS image_digest_seen');
  migrateEvents(db);
  const webhookCols = (db.prepare("SELECT name FROM pragma_table_info('webhooks')").all() as { name: string }[]).map(c => c.name);
  if (!webhookCols.includes('fail_count')) db.exec('ALTER TABLE webhooks ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0');
  if (!webhookCols.includes('paused_until')) db.exec('ALTER TABLE webhooks ADD COLUMN paused_until INTEGER');
  const contCols = (db.prepare("SELECT name FROM pragma_table_info('containers')").all() as { name: string }[]).map(c => c.name);
  if (!contCols.includes('port_map')) db.exec("ALTER TABLE containers ADD COLUMN port_map TEXT NOT NULL DEFAULT '[]'");
  const planCols = (db.prepare("SELECT name FROM pragma_table_info('backup_plans')").all() as { name: string }[]).map(c => c.name);
  if (!planCols.includes('key_id')) db.exec('ALTER TABLE backup_plans ADD COLUMN key_id TEXT');
  if (!planCols.includes('schedule_cron')) db.exec('ALTER TABLE backup_plans ADD COLUMN schedule_cron TEXT');
  const snapCols = (db.prepare("SELECT name FROM pragma_table_info('backup_snapshots')").all() as { name: string }[]).map(c => c.name);
  if (!snapCols.includes('key_id')) db.exec('ALTER TABLE backup_snapshots ADD COLUMN key_id TEXT');
  if (!snapCols.includes('origin')) db.exec("ALTER TABLE backup_snapshots ADD COLUMN origin TEXT NOT NULL DEFAULT 'backup'");
  if (!snapCols.includes('verified_at')) db.exec('ALTER TABLE backup_snapshots ADD COLUMN verified_at INTEGER');
  if (!snapCols.includes('verify_error')) db.exec('ALTER TABLE backup_snapshots ADD COLUMN verify_error TEXT');
  // Notes used to hang off containers and pods; those are deleted and recreated. Move them to stacks
  // and workloads once, on the first start after the upgrade.
  migrateNoteScopes(db);
}

export function getSetting<T>(db: DB, key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try { return JSON.parse(row.value) as T; } catch { return fallback; }
}

export function setSetting(db: DB, key: string, value: unknown): void {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}
