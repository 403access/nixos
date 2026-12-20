#!/usr/bin/env bash
#
# Safe Docker image and BuildKit cache hygiene for the host daemon.
#
# Defaults to dry-run. Pass --apply to prune unused images older than
# IMAGE_UNTIL and unused BuildKit cache older than BUILD_CACHE_UNTIL while
# keeping at least BUILD_CACHE_KEEP of cache. Active container/volume images
# are never removed by `docker image prune`.
#
# Usage:
#   scripts/docker-cache-maintenance.sh [--apply]
#
# Environment:
#   IMAGE_UNTIL         Prune unused images older than this (default 168h / 7d)
#   BUILD_CACHE_UNTIL   Prune build cache older than this (default 168h)
#   BUILD_CACHE_KEEP    Keep at least this much build cache (default 10GB)
set -euo pipefail

APPLY=0
case "${1:-}" in
  --apply) APPLY=1 ;;
  --dry-run|"") APPLY=0 ;;
  *)
    echo "usage: $0 [--apply]" >&2
    exit 2
    ;;
esac

IMAGE_UNTIL="${IMAGE_UNTIL:-168h}"
BUILD_CACHE_UNTIL="${BUILD_CACHE_UNTIL:-168h}"
BUILD_CACHE_KEEP="${BUILD_CACHE_KEEP:-10GB}"

echo "Docker cache maintenance ($([ "${APPLY}" -eq 1 ] && echo apply || echo dry-run))"
echo "  images: unused older than ${IMAGE_UNTIL}"
echo "  build cache: unused older than ${BUILD_CACHE_UNTIL}, keep ${BUILD_CACHE_KEEP}"

run() {
  printf '+'
  printf ' %q' "$@"
  printf '\n'
  if [ "${APPLY}" -eq 1 ]; then
    "$@"
  fi
}

if [ "${APPLY}" -eq 1 ]; then
  docker system df || true
fi

run docker image prune --all --force --filter "until=${IMAGE_UNTIL}"
run docker builder prune --force --filter "until=${BUILD_CACHE_UNTIL}" --max-used-space="${BUILD_CACHE_KEEP}"

if [ "${APPLY}" -eq 1 ]; then
  docker system df || true
fi
