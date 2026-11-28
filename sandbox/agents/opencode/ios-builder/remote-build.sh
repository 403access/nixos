#!/usr/bin/env bash
# Mac-side forced command for the OpenCode sandbox's `ios-build`.
#
# Install on the Mac (for example ~/bin/mailr-ios-build), make it executable,
# and put it in front of the sandbox key in ~/.ssh/authorized_keys:
#
#   command="/Users/you/bin/mailr-ios-build",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA...
#
# It receives a tar stream on stdin, extracts it into a disposable directory
# and runs Mailr's simulator build. The sandbox cannot run arbitrary commands
# through this key, but the build itself executes the repository's Makefile,
# so enable it only for a repository and Mac account/VM you trust.
set -euo pipefail

work="${MAILR_IOS_BUILD_DIR:-$HOME/.cache/mailr-ios-build}"
archive="$(mktemp "${TMPDIR:-/tmp}/mailr-ios-build.XXXXXX")"
trap 'rm -rf "$work" "$archive"' EXIT

cat >"$archive"
# Refuse archives that would escape the build directory or write through an
# absolute path. This does not make the build itself trusted.
if tar -tzf "$archive" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  printf 'mailr-ios-build: refusing an archive with absolute or parent paths\n' >&2
  exit 1
fi
rm -rf "$work"
mkdir -p "$work"
tar -C "$work" -xzf "$archive"
rm -f "$archive"
trap 'rm -rf "$work"' EXIT
cd "$work"
/usr/bin/make ios-build
