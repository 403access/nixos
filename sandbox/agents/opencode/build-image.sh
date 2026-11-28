#!/usr/bin/env bash
#
# build-image.sh - build the OpenCode agent image for agent-vm.
#
# Run through run.sh, or as root:
#   sudo ./build-image.sh [IMAGE]
#
# The image is tagged with the desktop user's UID/GID so OpenCode runs as that
# same numeric user inside the guest and keeps repository ownership stable.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  exec sudo -- "$0" "$@"
fi

user="${SUDO_USER:-${OPENCODE_AGENT_USER:-nixos}}"
if [ -z "$user" ] || [ "$user" = "root" ]; then
  printf 'build-image.sh: set OPENCODE_AGENT_USER to the desktop user\n' >&2
  exit 1
fi

uid="$(id -u "$user")"
gid="$(id -g "$user")"
image="${1:-localhost/nixos-opencode:uid-${uid}-gid-${gid}}"

command -v buildah >/dev/null 2>&1 || {
  printf 'buildah is not installed; enable mySandbox first\n' >&2
  exit 1
}

exec buildah build \
  --build-arg "AGENT_UID=$uid" \
  --build-arg "AGENT_GID=$gid" \
  --tag "$image" \
  --file "$here/Containerfile" \
  "$here"
