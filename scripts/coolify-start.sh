#!/usr/bin/env bash
set -euo pipefail

data_dir="/data/coolify"
source_dir="$data_dir/source"

install -d -m 0700 -o 9999 -g root "$data_dir"
for sub in \
  applications databases backups services proxy proxy/dynamic sentinel \
  images images/avatars images/project-icons \
  ssh ssh/keys ssh/mux source
do
  install -d -m 0700 -o 9999 -g root "$data_dir/$sub"
done

# Seed the upstream Coolify files on first start. Later auto-updates may
# replace these files, so only install them when they are missing.
for file in \
  docker-compose.yml docker-compose.prod.yml .env.production \
  upgrade.sh upgrade-postgres.sh
do
  if [ ! -f "$source_dir/$file" ]; then
    install -m 0600 -o 9999 -g root \
      "$COOLIFY_SOURCE_TEMPLATE/$file" "$source_dir/$file"
  fi
done
chmod 0700 "$source_dir/upgrade.sh" "$source_dir/upgrade-postgres.sh" 2>/dev/null || true

# Upstream publishes its ports on 0.0.0.0. Override them to loopback only.
cat > "$source_dir/docker-compose.custom.yml" <<EOF
services:
  coolify:
    ports: !override
      - "${COOLIFY_BIND_ADDRESS}:${COOLIFY_PORT}:8080"
      - "${COOLIFY_BIND_ADDRESS}:${COOLIFY_REALTIME_PORT}:6001"
      - "${COOLIFY_BIND_ADDRESS}:${COOLIFY_TERMINAL_PORT}:6002"
EOF
chown 9999:root "$source_dir/docker-compose.custom.yml"
chmod 0600 "$source_dir/docker-compose.custom.yml"

if [ ! -s "$source_dir/.env" ]; then
  root_password="Aa1@$(openssl rand -hex 16)"
  cat > "$source_dir/.env" <<EOF
APP_ID=$(openssl rand -hex 16)
APP_NAME=Coolify
APP_KEY=base64:$(openssl rand -base64 32)
APP_ENV=production
APP_DEBUG=false
APP_URL=http://${COOLIFY_BIND_ADDRESS}:${COOLIFY_PORT}
APP_PORT=${COOLIFY_PORT}

DB_USERNAME=coolify
DB_PASSWORD=$(openssl rand -hex 32)
DB_DATABASE=coolify

REDIS_PASSWORD=$(openssl rand -hex 32)

PUSHER_APP_ID=$(openssl rand -hex 32)
PUSHER_APP_KEY=$(openssl rand -hex 32)
PUSHER_APP_SECRET=$(openssl rand -hex 32)
PUSHER_BACKEND_PORT=6001

ROOT_USERNAME=${COOLIFY_ROOT_USERNAME}
ROOT_USER_EMAIL=${COOLIFY_ROOT_EMAIL}
ROOT_USER_PASSWORD=${root_password}

REGISTRY_URL=docker.io
LATEST_IMAGE=${COOLIFY_VERSION}
AUTOUPDATE=false
EOF
  printf '%s\n' "$root_password" > "$data_dir/root-password"
  chown root:root "$data_dir/root-password"
  chmod 0600 "$data_dir/root-password"
fi
# Keep the dashboard port in sync with the NixOS module on upgrades.
sed -i \
  -e "s|^APP_PORT=.*|APP_PORT=${COOLIFY_PORT}|" \
  -e "s|^APP_URL=.*|APP_URL=http://${COOLIFY_BIND_ADDRESS}:${COOLIFY_PORT}|" \
  "$source_dir/.env"
chown 9999:root "$source_dir/.env" "$source_dir/.env.production"
chmod 0600 "$source_dir/.env" "$source_dir/.env.production"

# Coolify manages this host through SSH as root using this key. The seeder
# imports the initial id.root@host.docker.internal key from the keys directory
# into the database and stores it as ssh_key@<uuid>; remember its public key
# so restarts do not generate and authorize a new one.
key="$data_dir/ssh/keys/id.root@host.docker.internal"
pub_store="$data_dir/root-ssh-key.pub"
if [ ! -s "$pub_store" ]; then
  if [ -s "$key" ]; then
    ssh-keygen -y -f "$key" > "$pub_store"
    rm -f "$key.pub"
  else
    existing="$(find "$data_dir/ssh/keys" -maxdepth 1 -type f -name 'ssh_key@*' ! -name '*.pub' ! -name '*.lock' | sort | head -n1 || true)"
    if [ -n "$existing" ]; then
      ssh-keygen -y -f "$existing" > "$pub_store" || true
    fi
  fi
  if [ ! -s "$pub_store" ]; then
    rm -f "$key" "$key.pub"
    ssh-keygen -t ed25519 -a 100 -f "$key" -q -N "" -C coolify
    ssh-keygen -y -f "$key" > "$pub_store"
    rm -f "$key.pub"
  fi
  chown root:root "$pub_store"
  chmod 0600 "$pub_store"
fi
pub="$(cat "$pub_store")"

install -d -m 0700 -o root -g root /root/.ssh
touch /root/.ssh/authorized_keys
chown root:root /root/.ssh/authorized_keys
chmod 0600 /root/.ssh/authorized_keys
if ! grep -qxF "$pub" /root/.ssh/authorized_keys; then
  printf '%s\n' "$pub" >> /root/.ssh/authorized_keys
fi

if ! docker network inspect coolify >/dev/null 2>&1; then
  docker network create --attachable coolify >/dev/null
fi

exec docker compose --env-file "$source_dir/.env" \
  -f "$source_dir/docker-compose.yml" \
  -f "$source_dir/docker-compose.prod.yml" \
  -f "$source_dir/docker-compose.custom.yml" \
  up -d --remove-orphans
