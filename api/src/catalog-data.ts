import type { CatalogTemplate } from './catalog.js';

/**
 * The curated app catalog that ships with the image. Every entry is a plain recipe, not code: the install
 * dialog renders it with the values the user typed and hands it to the normal deploy actions. Templates use
 * ${VAR} references, and the variables below end up in the stack's .env file (chmod 600 on the host).
 *
 * A template may replace its published port with a "${PORT}" variable so the dialog can offer a free port
 * when the default is taken. Passwords marked `generate` start empty and the dialog fills them from the
 * browser's crypto source.
 */
export const CURATED: CatalogTemplate[] = [
  {
    id: 'uptime-kuma',
    name: 'Uptime Kuma',
    kind: 'stack',
    category: 'Monitoring',
    description: 'Self-hosted uptime monitor with notification channels, status pages and history for every check.',
    version: '1',
    home: 'https://github.com/louislam/uptime-kuma',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '3001', help: 'Port the web interface is published on.' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC', help: 'IANA name, for example Europe/Berlin.' },
    ],
    compose: `services:
  uptime-kuma:
    image: louislam/uptime-kuma:1
    restart: unless-stopped
    ports:
      - "\${PORT}:3001"
    volumes:
      - ./data:/app/data
    environment:
      TZ: \${TZ}
`,
    notes: 'Open http://<host>:<port> after the job finishes and create the admin account there.',
  },
  {
    id: 'dozzle',
    name: 'Dozzle',
    kind: 'stack',
    category: 'Monitoring',
    description: 'Live log viewer for every container on the host. Needs read access to the Docker socket.',
    version: '1',
    home: 'https://github.com/amir20/dozzle',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '8888' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  dozzle:
    image: amir20/dozzle:latest
    restart: unless-stopped
    ports:
      - "\${PORT}:8080"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    environment:
      TZ: \${TZ}
`,
    notes: 'Dozzle mounts the Docker socket read-only, which still exposes every container log. The install dialog asks for confirmation.',
  },
  {
    id: 'gitea',
    name: 'Gitea',
    kind: 'stack',
    category: 'Development',
    description: 'Lightweight self-hosted Git service with issues, pull requests and Actions, backed by SQLite.',
    version: '1',
    home: 'https://about.gitea.com',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '3000' },
      { key: 'SSH_PORT', label: 'Git SSH port', type: 'port', default: '2222', help: 'Host port that answers git over SSH.' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  gitea:
    image: gitea/gitea:1
    restart: unless-stopped
    ports:
      - "\${PORT}:3000"
      - "\${SSH_PORT}:22"
    volumes:
      - ./data:/data
    environment:
      TZ: \${TZ}
      GITEA__server__SSH_PORT: \${SSH_PORT}
`,
    notes: 'Open http://<host>:<port> and finish the installation form there. The database and repositories live in ./data.',
  },
  {
    id: 'grafana',
    name: 'Grafana',
    kind: 'stack',
    category: 'Monitoring',
    description: 'Dashboards and alerting for metrics, logs and traces, with a built-in SQLite store.',
    version: '1',
    home: 'https://grafana.com/oss/grafana/',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '3002' },
      { key: 'ADMIN_PASSWORD', label: 'Admin password', type: 'password', generate: true, required: true, help: 'Used for the admin login on first start.' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  grafana:
    image: grafana/grafana-oss:11
    restart: unless-stopped
    ports:
      - "\${PORT}:3000"
    volumes:
      - ./data:/var/lib/grafana
    environment:
      TZ: \${TZ}
      GF_SECURITY_ADMIN_PASSWORD: \${ADMIN_PASSWORD}
`,
    notes: 'Sign in as admin with the generated password. It is stored in the stack .env file, so it stays editable there.',
  },
  {
    id: 'vaultwarden',
    name: 'Vaultwarden',
    kind: 'stack',
    category: 'Tools',
    description: 'Unofficial Bitwarden-compatible password server: small, fast and enough for a homelab.',
    version: '1',
    home: 'https://github.com/dani-garcia/vaultwarden',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '8080' },
      { key: 'ADMIN_TOKEN', label: 'Admin token', type: 'password', generate: true, required: true, help: 'Needed once to open the /admin page; signups are off.' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  vaultwarden:
    image: vaultwarden/server:latest
    restart: unless-stopped
    ports:
      - "\${PORT}:80"
    volumes:
      - ./data:/data
    environment:
      TZ: \${TZ}
      SIGNUPS_ALLOWED: "false"
      ADMIN_TOKEN: \${ADMIN_TOKEN}
`,
    notes: 'Signups are closed by default. Open /admin once with the token, create the first account, then keep the instance behind TLS.',
  },
  {
    id: 'jellyfin',
    name: 'Jellyfin',
    kind: 'stack',
    category: 'Media',
    description: 'Free media server for films, series and music with apps for every platform.',
    version: '1',
    home: 'https://jellyfin.org',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '8096' },
      { key: 'MEDIA_PATH', label: 'Media folder', type: 'path', default: '/srv/media', required: true, help: 'Folder on the host with your films and series. It is mounted read-only.' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  jellyfin:
    image: jellyfin/jellyfin:latest
    restart: unless-stopped
    ports:
      - "\${PORT}:8096"
    volumes:
      - ./config:/config
      - ./cache:/cache
      - "\${MEDIA_PATH}:/media:ro"
    environment:
      TZ: \${TZ}
`,
    notes: 'The media folder is mounted read-only; the server writes only to ./config and ./cache. Create the folder before installing if it does not exist.',
  },
  {
    id: 'adguard-home',
    name: 'AdGuard Home',
    kind: 'stack',
    category: 'Networking',
    description: 'Network-wide DNS ad blocker with per-client statistics and filtering lists.',
    version: '1',
    home: 'https://adguard.com/adguard-home/overview.html',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '3003' },
    ],
    compose: `services:
  adguardhome:
    image: adguard/adguardhome:latest
    restart: unless-stopped
    ports:
      - "\${PORT}:3000"
      - "53:53/tcp"
      - "53:53/udp"
    volumes:
      - ./work:/opt/adguardhome/work
      - ./conf:/opt/adguardhome/conf
`,
    notes: 'Port 53 must be free on the host (systemd-resolved often holds it). The setup wizard opens on the web port.',
  },
  {
    id: 'syncthing',
    name: 'Syncthing',
    kind: 'stack',
    category: 'Files',
    description: 'Continuous file synchronisation between devices, without a cloud account.',
    version: '1',
    home: 'https://syncthing.net',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '8384' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  syncthing:
    image: syncthing/syncthing:latest
    restart: unless-stopped
    ports:
      - "\${PORT}:8384"
      - "22000:22000/tcp"
      - "22000:22000/udp"
    volumes:
      - ./data:/var/syncthing
    environment:
      TZ: \${TZ}
`,
    notes: 'Add the shared folders inside the Syncthing UI; they are created below ./data on the host.',
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    kind: 'stack',
    category: 'Database',
    description: 'PostgreSQL 17 with a generated password, ready for another stack to connect to.',
    version: '1',
    home: 'https://www.postgresql.org',
    variables: [
      { key: 'PORT', label: 'Host port', type: 'port', default: '5433', help: 'Published on the host so other containers and tools can reach it.' },
      { key: 'DB_NAME', label: 'Database name', type: 'text', default: 'app' },
      { key: 'DB_USER', label: 'User', type: 'text', default: 'app' },
      { key: 'DB_PASSWORD', label: 'Password', type: 'password', generate: true, required: true },
    ],
    compose: `services:
  postgres:
    image: postgres:17
    restart: unless-stopped
    ports:
      - "\${PORT}:5432"
    volumes:
      - ./data:/var/lib/postgresql/data
    environment:
      POSTGRES_DB: \${DB_NAME}
      POSTGRES_USER: \${DB_USER}
      POSTGRES_PASSWORD: \${DB_PASSWORD}
`,
    notes: 'The generated password is in the stack .env file. Connect from another stack with the service name postgres on the shared network, or over the host port.',
  },
  {
    id: 'wordpress',
    name: 'WordPress',
    kind: 'stack',
    category: 'Web',
    description: 'Self-hosted WordPress publishing platform with MariaDB, persistent uploads and generated database passwords.',
    version: '1',
    home: 'https://wordpress.org',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '8080', help: 'Port the WordPress site is published on.' },
      { key: 'DB_NAME', label: 'Database name', type: 'text', default: 'wordpress' },
      { key: 'DB_USER', label: 'Database user', type: 'text', default: 'wordpress' },
      { key: 'DB_PASSWORD', label: 'Database password', type: 'password', generate: true, required: true, help: 'Used by WordPress to connect to the MariaDB service.' },
      { key: 'DB_ROOT_PASSWORD', label: 'Database root password', type: 'password', generate: true, required: true, help: 'MariaDB root password, kept in the stack .env file.' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  wordpress:
    image: wordpress:6
    restart: unless-stopped
    ports:
      - "\${PORT}:80"
    environment:
      WORDPRESS_DB_HOST: db
      WORDPRESS_DB_NAME: \${DB_NAME}
      WORDPRESS_DB_USER: \${DB_USER}
      WORDPRESS_DB_PASSWORD: \${DB_PASSWORD}
      TZ: \${TZ}
    volumes:
      - ./wordpress:/var/www/html
    depends_on:
      db:
        condition: service_healthy
  db:
    image: mariadb:11
    restart: unless-stopped
    environment:
      MARIADB_DATABASE: \${DB_NAME}
      MARIADB_USER: \${DB_USER}
      MARIADB_PASSWORD: \${DB_PASSWORD}
      MARIADB_ROOT_PASSWORD: \${DB_ROOT_PASSWORD}
      TZ: \${TZ}
    volumes:
      - ./db:/var/lib/mysql
    healthcheck:
      test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]
      interval: 10s
      timeout: 5s
      retries: 5
`,
    notes: 'Open http://<host>:<port> after the job finishes and complete the WordPress setup form. The site files live in ./wordpress and MariaDB data in ./db; both generated passwords are in the stack .env file.',
  },
  {
    id: 'nginx',
    name: 'nginx',
    kind: 'container',
    category: 'Web',
    description: 'A single nginx container serving its welcome page. A quick check that ports and pulling work.',
    version: '1',
    home: 'https://hub.docker.com/_/nginx',
    image: 'nginx:alpine',
    ports: '${PORT}:80',
    env: 'TZ=UTC',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '8080' },
    ],
    notes: 'Replace the content in ./data/html inside the stack folder, or edit the compose file afterwards.',
  },
  {
    id: 'homepage',
    name: 'Homepage',
    kind: 'stack',
    category: 'Tools',
    description: 'Customisable start page and service dashboard for your homelab, with service widgets and bookmarks.',
    version: '1',
    home: 'https://gethomepage.dev',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '3004' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  homepage:
    image: ghcr.io/gethomepage/homepage:latest
    restart: unless-stopped
    ports:
      - "\${PORT}:3000"
    volumes:
      - ./config:/app/config
      - ./public:/app/public
    environment:
      TZ: \${TZ}
      HOMEPAGE_ALLOWED_HOSTS: "*"
`,
    notes: 'Open http://<host>:<port> and edit ./config/services.yaml, settings.yaml and widgets.yaml to add your services. HOMEPAGE_ALLOWED_HOSTS is set to * for first start; restrict it to your host/port in the compose file if you expose it beyond your LAN.',
  },
  {
    id: 'mysql',
    name: 'MySQL',
    kind: 'stack',
    category: 'Database',
    description: 'MySQL 8.4 LTS with generated database and root passwords, ready for another stack to connect to.',
    version: '1',
    home: 'https://www.mysql.com',
    variables: [
      { key: 'PORT', label: 'Host port', type: 'port', default: '3307', help: 'Published on the host so other containers and tools can reach it.' },
      { key: 'DB_NAME', label: 'Database name', type: 'text', default: 'app' },
      { key: 'DB_USER', label: 'User', type: 'text', default: 'app' },
      { key: 'DB_PASSWORD', label: 'Password', type: 'password', generate: true, required: true },
      { key: 'DB_ROOT_PASSWORD', label: 'Root password', type: 'password', generate: true, required: true },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  mysql:
    image: mysql:8.4
    restart: unless-stopped
    ports:
      - "\${PORT}:3306"
    volumes:
      - ./data:/var/lib/mysql
    environment:
      TZ: \${TZ}
      MYSQL_DATABASE: \${DB_NAME}
      MYSQL_USER: \${DB_USER}
      MYSQL_PASSWORD: \${DB_PASSWORD}
      MYSQL_ROOT_PASSWORD: \${DB_ROOT_PASSWORD}
`,
    notes: 'The generated passwords are in the stack .env file. Connect from another stack with the service name mysql on the shared network, or over the host port.',
  },
  {
    id: 'home-assistant',
    name: 'Home Assistant',
    kind: 'stack',
    category: 'Home Automation',
    description: 'Open-source home automation hub for controlling smart-home devices, automations and dashboards.',
    version: '1',
    home: 'https://www.home-assistant.io',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '8123' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  homeassistant:
    image: ghcr.io/home-assistant/home-assistant:stable
    restart: unless-stopped
    ports:
      - "\${PORT}:8123"
    volumes:
      - ./config:/config
    environment:
      TZ: \${TZ}
`,
    notes: 'Open http://<host>:<port> and finish the onboarding wizard; configuration lives in ./config. Port mapping is used by default; add network_mode: host in the compose editor if you need mDNS or local device discovery.',
  },
  {
    id: 'memos',
    name: 'Memos',
    kind: 'stack',
    category: 'Tools',
    description: 'Lightweight self-hosted memo and note app with Markdown, tags and a clean timeline interface.',
    version: '1',
    home: 'https://www.usememos.com',
    variables: [
      { key: 'PORT', label: 'Web port', type: 'port', default: '5230' },
      { key: 'TZ', label: 'Time zone', type: 'text', default: 'UTC' },
    ],
    compose: `services:
  memos:
    image: neosmemo/memos:stable
    restart: unless-stopped
    ports:
      - "\${PORT}:5230"
    volumes:
      - ./data:/var/opt/memos
    environment:
      TZ: \${TZ}
`,
    notes: 'Open http://<host>:<port> and create the admin account. Memos data is stored in ./data.',
  },
];
