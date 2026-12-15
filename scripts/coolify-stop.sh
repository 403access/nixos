#!/usr/bin/env bash
set -euo pipefail

source_dir="/data/coolify/source"
if [ -f "$source_dir/docker-compose.yml" ] && [ -f "$source_dir/.env" ]; then
  docker compose --env-file "$source_dir/.env" \
    -f "$source_dir/docker-compose.yml" \
    -f "$source_dir/docker-compose.prod.yml" \
    -f "$source_dir/docker-compose.custom.yml" \
    down --remove-orphans || true
fi
