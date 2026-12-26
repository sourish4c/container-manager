import fs from 'node:fs';
import path from 'node:path';

function readSecret(envFile: string, envValue: string): string | undefined {
  const file = process.env[envFile];
  if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  return process.env[envValue]?.trim() || undefined;
}

const dataDir = process.env.CM_DATA_DIR ?? './data';

export const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;

export const config = {
  port: Number(process.env.CM_PORT ?? 3100),
  host: process.env.CM_BIND ?? '0.0.0.0',
  dataDir,
  tmpDir: path.join(dataDir, 'tmp'),
  webDir: process.env.CM_WEB_DIR ?? '../web/dist',
  sshKeyFile: process.env.CM_SSH_KEY_FILE ?? '/run/secrets/cm_ssh_key',
  sshPubFile: process.env.CM_SSH_PUB_FILE ?? '/run/secrets/cm_ssh_key.pub',
  encryptionKey: readSecret('CM_ENCRYPTION_KEY_FILE', 'CM_ENCRYPTION_KEY'),
  sessionSecret: readSecret('CM_SESSION_SECRET_FILE', 'CM_SESSION_SECRET'),
  adminPassword: readSecret('CM_ADMIN_PASSWORD_FILE', 'CM_ADMIN_PASSWORD'),
  slackWebhookDefault: readSecret('CM_SLACK_WEBHOOK_FILE', 'CM_SLACK_WEBHOOK'),
  cookieSecure: process.env.CM_COOKIE_SECURE === 'true',
  backupAllowRoot: process.env.CM_BACKUP_ALLOW_ROOT === 'true',
  pollIntervalSec: Number(process.env.CM_POLL_INTERVAL_SEC ?? 20),
  publicUrl: process.env.CM_PUBLIC_URL ?? '',
  projectUrl: process.env.CM_PROJECT_URL ?? '',
  updateUrl: process.env.CM_UPDATE_URL ?? '',
};

export function assertConfig(): void {
  const missing: string[] = [];
  if (!config.encryptionKey) missing.push('CM_ENCRYPTION_KEY');
  if (!config.sessionSecret) missing.push('CM_SESSION_SECRET');
  if (!config.adminPassword) missing.push('CM_ADMIN_PASSWORD');
  if (missing.length) throw new Error(`Missing required config: ${missing.join(', ')}`);
}
