#!/usr/bin/env bash
# Generate the secrets Container Manager needs. Safe to re-run: existing files are kept.
# Usage: scripts/init-secrets.sh [dir]     (default: ./secrets)
# The container runs as uid 1000; chown the files if your user has a different uid.
set -euo pipefail
dir=${1:-secrets}
mkdir -p "$dir" data
cd "$dir"
[ -f encryption_key ] || openssl rand -base64 32 | tr -d '\n' > encryption_key
[ -f session_secret ] || openssl rand -base64 48 | tr -d '\n' > session_secret
[ -f admin_password ] || openssl rand -base64 18 | tr -d '/+=\n' > admin_password
[ -f id_ed25519 ]     || ssh-keygen -q -t ed25519 -N '' -C container-manager -f id_ed25519
chmod 600 encryption_key session_secret admin_password id_ed25519
chmod 644 id_ed25519.pub
echo "Secrets are in $(pwd). Admin password: $(pwd)/admin_password"
echo "Public key to authorize on each managed host:"
cat id_ed25519.pub
