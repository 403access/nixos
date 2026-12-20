#!/usr/bin/env bash
#
# Build and push an application image to the internal Zot registry with a
# remote BuildKit registry cache.
#
# Usage:
#   REGISTRY=registry.intern.olimo.me \
#   IMAGE_PATH=infrastructure/downlink \
#   IMAGE_TAG=$(git rev-parse --short HEAD) \
#   scripts/registry-publish-image.sh [CONTEXT] [-- extra docker build args...]
#
# Environment:
#   REGISTRY             Registry host (default registry.intern.olimo.me)
#   IMAGE_PATH           Repository path in the registry, e.g. infrastructure/downlink
#   IMAGE_TAG            Immutable tag, usually git commit SHA (default: git HEAD SHA)
#   IMAGE_EXTRA_TAG      Optional convenience tag pushed alongside IMAGE_TAG (e.g. main)
#   CACHE_PATH           BuildKit cache repository (default: buildcache/<path-slug>)
#   CACHE_TAG            BuildKit cache tag (default: main)
#   BUILDER              buildx builder name (default: zot-builder)
#   PLATFORM             Build platform (default: linux/amd64)
#   DOCKERFILE           Optional Dockerfile path relative to context
#   BUILD_CONTEXT_ARGS   Optional extra env read by caller, not used here
#   DOCKER_CONFIG        Standard Docker config directory; configure login with
#                        `docker login "$REGISTRY"` before running.
#
# Requirements:
#   A Docker daemon with the buildx plugin. The script creates a docker-container
#   builder if needed because the default docker-driver builder cannot export
#   registry cache.
set -euo pipefail

REGISTRY="${REGISTRY:-registry.intern.olimo.me}"
if [ -z "${IMAGE_PATH:-}" ]; then
  echo "Set IMAGE_PATH, for example infrastructure/downlink" >&2
  exit 2
fi
IMAGE_TAG="${IMAGE_TAG:-$(git rev-parse --short=12 HEAD 2>/dev/null || true)}"
if [ -z "${IMAGE_TAG}" ]; then
  echo "Set IMAGE_TAG or run inside a git checkout." >&2
  exit 2
fi
CONTEXT="${1:-.}"
if [ "$#" -gt 0 ]; then
  shift
fi
if [ "${1:-}" = "--" ]; then
  shift
fi

PATH_SLUG="${IMAGE_PATH//\//-}"
CACHE_PATH="${CACHE_PATH:-buildcache/${PATH_SLUG}}"
CACHE_TAG="${CACHE_TAG:-main}"
BUILDER="${BUILDER:-zot-builder}"
PLATFORM="${PLATFORM:-linux/amd64}"
CACHE_REF="${REGISTRY}/${CACHE_PATH}:${CACHE_TAG}"
IMAGE_REF="${REGISTRY}/${IMAGE_PATH}"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required." >&2
  exit 127
fi
if ! docker buildx version >/dev/null 2>&1; then
  echo "docker buildx is required." >&2
  exit 127
fi

if ! docker buildx inspect "${BUILDER}" >/dev/null 2>&1; then
  echo "Creating buildx docker-container builder: ${BUILDER}"
  docker buildx create \
    --name "${BUILDER}" \
    --driver docker-container \
    --driver-opt network=host \
    >/dev/null
fi
docker buildx inspect "${BUILDER}" --bootstrap >/dev/null

tag_args=(--tag "${IMAGE_REF}:${IMAGE_TAG}")
if [ -n "${IMAGE_EXTRA_TAG:-}" ] && [ "${IMAGE_EXTRA_TAG}" != "${IMAGE_TAG}" ]; then
  tag_args+=(--tag "${IMAGE_REF}:${IMAGE_EXTRA_TAG}")
fi
file_args=()
if [ -n "${DOCKERFILE:-}" ]; then
  file_args=(--file "${DOCKERFILE}")
fi

echo "Building ${IMAGE_REF}:${IMAGE_TAG} from ${CONTEXT}"
echo "  cache: ${CACHE_REF}"
docker buildx build \
  --builder "${BUILDER}" \
  --platform "${PLATFORM}" \
  "${file_args[@]}" \
  --cache-from "type=registry,ref=${CACHE_REF}" \
  --cache-to "type=registry,ref=${CACHE_REF},mode=max" \
  "${tag_args[@]}" \
  --push \
  "$@" \
  "${CONTEXT}"

echo "Pushed ${IMAGE_REF}:${IMAGE_TAG}"
if [ -n "${IMAGE_EXTRA_TAG:-}" ] && [ "${IMAGE_EXTRA_TAG}" != "${IMAGE_TAG}" ]; then
  echo "Pushed ${IMAGE_REF}:${IMAGE_EXTRA_TAG}"
fi
