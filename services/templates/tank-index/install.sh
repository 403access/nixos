#!/usr/bin/env bash
#
# Install this stack as the /var/lib/projects/tank-index project and start it.
# Run as root from the repository checkout:
#
#   sudo services/templates/tank-index/install.sh
#
# The NixOS module (tank-index.nix) does the same thing automatically; this
# script is for using the template without the module.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || {
  printf 'run with sudo: sudo %s\n' "$0" >&2
  exit 1
}

src="$(cd "$(dirname "$0")" && pwd)"
dst="${TANK_INDEX_DIR:-/var/lib/projects/tank-index}"

install -d -m 0750 -o root -g root "$dst"
if [ "$src" != "$dst" ]; then
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete --exclude '/secrets/' --chmod=D755,F644 \
      "$src/" "$dst/"
  else
    cp -a --no-preserve=mode,ownership "$src/." "$dst/"
  fi
fi
chown -R root:root "$dst"

install -d -m 0700 -o root -g root "$dst/secrets"
if [ ! -s "$dst/secrets/grafana_admin_password" ]; then
  umask 077
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 32 >"$dst/secrets/grafana_admin_password"
  else
    head -c 32 /dev/urandom | base64 >"$dst/secrets/grafana_admin_password"
  fi
  printf 'Grafana admin password written to %s\n' \
    "$dst/secrets/grafana_admin_password"
fi
# Compose keeps the host mode for file secrets; Grafana runs as UID 472.
# The directory is 0700 root, so host users still cannot read the file.
chmod 0644 "$dst/secrets/grafana_admin_password"

printf 'Starting tank-index (Grafana: http://127.0.0.1:%s/)\n' \
  "${GRAFANA_PORT:-3000}"
if [ "${EXPLORER:-0}" = "1" ] || [ "${DATASETTE:-0}" = "1" ]; then
  # project-up does not take compose profiles, so call compose directly.
  profile_args=(--profile explorer)
  if [ "${DATASETTE:-0}" = "1" ]; then
    profile_args+=(--profile datasette)
  fi
  printf 'Including profiles: %s\n' "${profile_args[*]}"
  docker compose --project-directory "$dst" -f "$dst/compose.yaml" \
    "${profile_args[@]}" up -d --build --remove-orphans
elif command -v project-up >/dev/null 2>&1; then
  project-up tank-index
else
  docker compose --project-directory "$dst" -f "$dst/compose.yaml" \
    up -d --build --remove-orphans
fi
