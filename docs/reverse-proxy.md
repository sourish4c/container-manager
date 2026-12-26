# Running Container Manager behind a reverse proxy

The app has no TLS of its own. On a trusted network that is fine; for anything else, terminate TLS in Caddy,
Traefik or nginx in front of it. This page is what the proxy has to get right, with a working example for
each.

The short version:

| Setting | Do this |
|---|---|
| Bind the app to localhost | `ports: ["127.0.0.1:3100:3100"]` in `docker-compose.yml` (or `docker-compose.ghcr.yml`), so the port is not reachable from the LAN |
| `CM_COOKIE_SECURE` | `true` when the browser reaches the app over HTTPS |
| `CM_TRUST_PROXY` | `true` behind a proxy, so the client IP and scheme come from `X-Forwarded-*` |
| `CM_PUBLIC_URL` | The URL you actually type, `https://cm.example.com`, if links in Slack messages should be absolute |
| Websockets | Forward the `Upgrade`/`Connection` headers for the two terminal endpoints, or the shells fail to connect |
| Server-Sent Events | Do not buffer `/api/stream`, or the UI stops updating live |
| Timeouts | Allow at least 5 minutes for `/api/*` requests that run a job (updates, redeploys, backups) |

## What the app expects from the proxy

- **`X-Forwarded-For` and `X-Forwarded-Proto`.** With `CM_TRUST_PROXY=true` the app believes them, and uses
  the first address for the login rate limiter. Leave it unset and every login appears to come from the
  proxy: one brute-force attempt from anyone would then lock out everyone.
- **The `Upgrade` header on `/api/containers/:id/terminal` and `/api/hosts/:id/terminal`.** Both are
  websockets. A proxy that strips `Upgrade` gives a terminal that opens a connection and immediately closes.
- **No buffering on `/api/stream`.** It is Server-Sent Events with `x-accel-buffering: no`, but nginx ignores
  that header unless `proxy_buffering off` is set for the location, and Traefik needs no change.
- **Long requests.** Actions that run as a job answer immediately, but `POST /api/restore`, image builds and
  compose redeploys can take minutes. The defaults of most proxies (60 s) cut them off mid-action, which is
  worse than a clean failure.
- **Body size.** A database restore uploads up to 64 MB, and JSON requests are capped at 4 MB (a 256 KB
  compose file plus `.env`, worst-case JSON-escaped). The nginx default of 1 MB is too small for a restore;
  allow at least 64 MB, or rely on Caddy/Traefik which have no limit by default.

## Caddy

Caddy gets a certificate on its own and forwards websockets without extra configuration.

```caddyfile
cm.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3100
}
```

Then in `docker-compose.yml`:

```yaml
    ports:
      - "127.0.0.1:3100:3100"
    environment:
      CM_COOKIE_SECURE: "true"
      CM_TRUST_PROXY: "true"
      CM_PUBLIC_URL: https://cm.example.com
```

## nginx

Two things are easy to miss here: `map` for the websocket upgrade, and `proxy_buffering off` for the event
stream. `proxy_read_timeout` covers the long actions.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name cm.example.com;

    ssl_certificate     /etc/letsencrypt/live/cm.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/cm.example.com/privkey.pem;

    client_max_body_size 64m;          # database restore

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-For   $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade           $http_upgrade;
        proxy_set_header Connection        $connection_upgrade;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }

    # Server-Sent Events: no buffering, no compression, no timeout
    location = /api/stream {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        gzip off;
        proxy_read_timeout 24h;
    }
}
```

## Traefik

With the Docker provider, the labels do the work. The middleware that makes SSE reliable is `buffering`.

```yaml
services:
  container-manager:
    labels:
      - traefik.enable=true
      - traefik.http.routers.cm.rule=Host(`cm.example.com`)
      - traefik.http.routers.cm.entrypoints=websecure
      - traefik.http.routers.cm.tls.certresolver=letsencrypt
      - traefik.http.services.cm.loadbalancer.server.port=3100
      # no response buffering, so /api/stream and the terminals stay live
      - traefik.http.middlewares.cm-nobuffer.buffering.memRequestBodyBytes=0
      - traefik.http.middlewares.cm-nobuffer.buffering.maxResponseBodyBytes=0
      - traefik.http.routers.cm.middlewares=cm-nobuffer
```

## A proxy on another machine

The app only sees what reaches it, so a proxy elsewhere works the same way, as long as the port is reachable
from that machine. Two consequences:

- Binding `127.0.0.1:3100` no longer works; bind the LAN address and firewall it to the proxy host only.
- `CM_TRUST_PROXY=true` is now load-bearing, not optional: without it every request looks like it came from
  the proxy, and one attacker can exhaust the login rate limit for everyone.

## After the change, check these

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://cm.example.com/api/health    # 200
curl -s -o /dev/null -w '%{http_code}\n' https://cm.example.com/api/state     # 401 without a session
```

Then in the browser, over HTTPS:

1. Sign in. If it bounces back to the login page, `CM_COOKIE_SECURE` is on but the connection is not HTTPS.
2. Open **Overview** and leave it for a minute. If the counters and the events list do not move, `/api/stream`
   is being buffered.
3. Open a container's terminal. If it connects and immediately closes, the `Upgrade` headers are missing.
4. Watch the event log while you sign in from another machine: the address shown should be yours, not the
   proxy's. If it is the proxy's, `CM_TRUST_PROXY` is not set.
5. Run one long action (an image update on a test container). If it dies at exactly 60 seconds, the proxy's
   read timeout is the cause.

## Related

- [Security model](security.md): what the app can reach and what it stores.
- [Configuration](../README.md#configuration): every environment variable.
- [DEPLOY.md](../DEPLOY.md): the install runbook, including the proxy section.
