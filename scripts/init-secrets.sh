#!/usr/bin/env bash
# Generate the secrets Container Manager needs. Safe to re-run: existing files are kept.
# Usage: scripts/init-secrets.sh [dir]     (default: ./secrets)
# The container runs as the host user: ${CM_UID:-1000}:${CM_GID:-1000}. As root this targets 1000:1000;
# a non-root non-1000 user gets matching CM_UID/CM_GID written to .env for Compose.
set -euo pipefail
base=$(pwd)
dir=${1:-secrets}
if [ -z "${CM_UID:-}" ]; then
  if [ "$(id -u)" = "0" ]; then CM_UID=1000; else CM_UID=$(id -u); fi
fi
if [ -z "${CM_GID:-}" ]; then
  if [ "$(id -u)" = "0" ]; then CM_GID=1000; else CM_GID=$(id -g); fi
fi
mkdir -p "$dir" data
case "$dir" in /*) secret_dir=$dir;; *) secret_dir="$base/$dir";; esac
cd "$secret_dir"
[ -f encryption_key ] || openssl rand -base64 32 | tr -d '\n' > encryption_key
[ -f session_secret ] || openssl rand -base64 48 | tr -d '\n' > session_secret
[ -f admin_password ] || openssl rand -base64 18 | tr -d '/+=\n' > admin_password
[ -f id_ed25519 ]     || ssh-keygen -q -t ed25519 -N '' -C container-manager -f id_ed25519
chmod 700 "$secret_dir"
chmod 600 encryption_key session_secret admin_password id_ed25519
chmod 644 id_ed25519.pub
if [ "$(id -u)" = "0" ]; then
  chown -R "$CM_UID:$CM_GID" "$secret_dir" "$base/data"
fi
if [ "$dir" = "secrets" ] && [ "${CM_UID}:${CM_GID}" != "1000:1000" ] && { [ -f "$base/docker-compose.yml" ] || [ -f "$base/docker-compose.ghcr.yml" ]; }; then
  touch "$base/.env"
  chmod 600 "$base/.env"
  grep -q '^CM_UID=' "$base/.env" || printf 'CM_UID=%s\n' "$CM_UID" >> "$base/.env"
  grep -q '^CM_GID=' "$base/.env" || printf 'CM_GID=%s\n' "$CM_GID" >> "$base/.env"
  echo "Saved CM_UID=$CM_UID and CM_GID=$CM_GID in .env for Compose."
fi
echo "Secrets are in $(pwd). Admin password: $(pwd)/admin_password"
echo "Public key to authorize on each managed host:"
cat id_ed25519.pub
