#!/usr/bin/env bash
#
# Update a Coolify image-based application to an immutable image tag and
# trigger a deployment.
#
# Usage:
#   COOLIFY_API_TOKEN=... scripts/coolify-deploy-image.sh <APPLICATION_UUID> <IMAGE_TAG>
#
# Environment:
#   COOLIFY_API_URL    Coolify API base (default https://coolify.intern.olimo.me/api/v1)
#   COOLIFY_API_TOKEN  Coolify API token with read/write/deploy abilities
#   IMAGE_NAME         Optional full image name to set (e.g. registry.intern.olimo.me/infrastructure/downlink)
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <APPLICATION_UUID> <IMAGE_TAG>" >&2
  exit 2
fi
APP_UUID="$1"
IMAGE_TAG="$2"
API_URL="${COOLIFY_API_URL:-https://coolify.intern.olimo.me/api/v1}"
if [ -z "${COOLIFY_API_TOKEN:-}" ]; then
  echo "Set COOLIFY_API_TOKEN" >&2
  exit 2
fi
TOKEN="${COOLIFY_API_TOKEN}"

json_payload=$(
  python3 - "$IMAGE_TAG" "${IMAGE_NAME:-}" <<'PY'
import json, sys
payload = {"docker_registry_image_tag": sys.argv[1]}
if sys.argv[2]:
    payload["docker_registry_image_name"] = sys.argv[2]
print(json.dumps(payload))
PY
)

echo "Updating Coolify application ${APP_UUID} to image tag ${IMAGE_TAG}"
curl -fsS -X PATCH \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d "${json_payload}" \
  "${API_URL}/applications/${APP_UUID}" >/dev/null

echo "Triggering deployment for ${APP_UUID}"
curl -fsS -X POST \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Accept: application/json" \
  "${API_URL}/deploy?uuid=${APP_UUID}"
echo
