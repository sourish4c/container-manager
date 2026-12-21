export interface RoleTagInput {
  name: string;
  image?: string | null;
  service?: string | null;
}

/** Role tag inferred from a container's name, image or compose service. One role per container. */
const RULES: Array<{ tag: string; pattern: RegExp }> = [
  { tag: 'monitoring', pattern: /\b(prometheus|grafana|loki|alloy|node-exporter|cadvisor|uptime-kuma|alertmanager|jaeger|tempo|telegraf|netdata|victoriametrics|fluent-bit|exporter)\b/ },
  { tag: 'media', pattern: /\b(jellyfin|plex|emby|sonarr|radarr|prowlarr|lidarr|readarr|bazarr|overseerr|tautulli|immich|navidrome|kiwix|photoprism|stash|calibre|paperless)\b/ },
  { tag: 'proxy', pattern: /\b(nginx|traefik|caddy|haproxy|envoy|httpd|apache2?|swag|cloudflared|reverse-proxy)\b/ },
  { tag: 'db', pattern: /\b(postgres|postgresql|mysql|mariadb|mongo|mongodb|cockroach|clickhouse|cassandra|influxdb|timescaledb|pgvecto|pgvector|oracle|mssql|sqlserver|database|db)\b/ },
  { tag: 'cache', pattern: /\b(redis|valkey|memcached|keydb|dragonfly)\b/ },
  { tag: 'auth', pattern: /\b(authelia|authentik|keycloak|vaultwarden|oauth2-proxy|openldap|ldap|casdoor)\b/ },
  { tag: 'storage', pattern: /\b(filebrowser|minio|nextcloud|owncloud|seafile|syncthing|samba|smb|nfs|backup|restic|borg|rclone|garage|ceph)\b/ },
  { tag: 'network', pattern: /\b(pihole|adguard|unbound|dnsmasq|wireguard|tailscale|openvpn|zerotier)\b/ },
  { tag: 'worker', pattern: /\b(worker|runner|celery|queue|consumer|scheduler|cron|job)\b/ },
];

const words = (value: string | null | undefined): string =>
  (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Suggest a role tag from the container name, image and compose service. Falls back to app. */
export function suggestedRoleTags(input: RoleTagInput): string[] {
  const text = [input.name, input.service, input.image].map(words).join(' ');
  for (const rule of RULES) if (rule.pattern.test(text)) return [rule.tag];
  return ['app'];
}

/** Merge a comma-separated tag input with suggested tags, keeping the first occurrence of each tag. */
export function mergeTagInput(value: string, extras: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of [...value.split(','), ...extras]) {
    const tag = part.trim().toLowerCase();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out.join(', ');
}
