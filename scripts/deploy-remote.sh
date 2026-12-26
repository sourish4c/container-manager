#!/usr/bin/env bash
# Maintainer helper, not part of the product: sync source to a remote Docker host, create secrets on first run,
# build the image there and (re)start the stack.
# Normal installs do not use this: clone the repository and run "docker compose up -d --build" (see README).
# Set CM_DEPLOY_HOST (ssh alias) and CM_DEPLOY_DIR (absolute install dir on that host), via env or a git-ignored .deploy.env.
# Usage: scripts/deploy-remote.sh       deploy
#        scripts/deploy-remote.sh logs  tail logs
set -euo pipefail
cd "$(dirname "$0")/.."
# Optional local settings (git-ignored): CM_DEPLOY_HOST=... and CM_DEPLOY_DIR=...
[ -f .deploy.env ] && . ./.deploy.env
COMMIT=$(git rev-parse --short HEAD 2>/dev/null || echo dev); git diff --quiet HEAD 2>/dev/null || COMMIT="$COMMIT-dirty"
BUILD_DATE=$(git log -1 --format=%cs 2>/dev/null || date +%F)
HOST=${CM_DEPLOY_HOST:?set CM_DEPLOY_HOST to an ssh host alias (or put it in .deploy.env)}
# No default on purpose: a wrong directory silently creates a second, empty install.
DIR=${CM_DEPLOY_DIR:?set CM_DEPLOY_DIR to the install directory on the host (or put it in .deploy.env)}
REMOTE_IDS=$(ssh "$HOST" 'if [ "$(id -u)" = "0" ]; then echo "1000 1000"; else echo "$(id -u) $(id -g)"; fi')
REMOTE_UID=${REMOTE_IDS%% *}
REMOTE_GID=${REMOTE_IDS##* }

if [ "${1:-}" = "logs" ]; then exec ssh "$HOST" "cd $DIR && docker compose logs -f --tail 100"; fi

ssh "$HOST" "mkdir -p $DIR/src $DIR/data $DIR/secrets && chmod 700 $DIR/secrets"

rsync -az --delete \
  --exclude node_modules --exclude dist --exclude demo --exclude .git --exclude 'api/test' --exclude PLAN.md \
  --exclude docker-compose.yml --exclude secrets --exclude data --exclude .env --exclude README.md --exclude scripts \
  --exclude site \
  --exclude AGENTS.md --exclude .gitignore --exclude .deploy.env --exclude PUBLISHING.md --exclude gaps.md \
  ./ "$HOST:$DIR/src/"
sed 's#context: \.$#context: ./src#' docker-compose.yml | ssh "$HOST" "cat > $DIR/compose.yaml"

# First run only: generate secrets on the host. Nothing secret is printed or stored locally.
ssh "$HOST" "bash -s" <<REMOTE
set -euo pipefail
cd $DIR/secrets
[ -f encryption_key ]  || { openssl rand -base64 32 | tr -d '\n' > encryption_key; }
[ -f session_secret ]  || { openssl rand -base64 48 | tr -d '\n' > session_secret; }
[ -f admin_password ]  || { openssl rand -base64 18 | tr -d '/+=\n' > admin_password; }
[ -f id_ed25519 ]      || { ssh-keygen -q -t ed25519 -N '' -C container-manager -f id_ed25519; }
chmod 700 $DIR/secrets
chmod 600 encryption_key session_secret admin_password id_ed25519; chmod 644 id_ed25519.pub
if [ "\$(id -u)" = "0" ]; then
  chown -R $REMOTE_UID:$REMOTE_GID $DIR/data $DIR/secrets
fi
if [ "$REMOTE_UID:$REMOTE_GID" != "1000:1000" ]; then
  touch $DIR/.env
  chmod 600 $DIR/.env
  grep -q '^CM_UID=' $DIR/.env 2>/dev/null || printf 'CM_UID=%s\n' $REMOTE_UID >> $DIR/.env
  grep -q '^CM_GID=' $DIR/.env 2>/dev/null || printf 'CM_GID=%s\n' $REMOTE_GID >> $DIR/.env
fi
REMOTE

ssh "$HOST" "cd $DIR && CM_COMMIT=$COMMIT CM_BUILD_DATE=$BUILD_DATE CM_UID=$REMOTE_UID CM_GID=$REMOTE_GID docker compose build && CM_UID=$REMOTE_UID CM_GID=$REMOTE_GID docker compose up -d && sleep 6 && docker compose ps"
echo
echo "Public key (add to ~/.ssh/authorized_keys on every host you want to manage):"
ssh "$HOST" "cat $DIR/secrets/id_ed25519.pub"
echo
echo "Admin password file on $HOST: $DIR/secrets/admin_password"
