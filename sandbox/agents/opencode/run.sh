#!/usr/bin/env bash
#
# run.sh - spawn OpenCode inside an agent-vm sandbox.
#
# Usage:
#   sudo ./run.sh [options] [-- OPENCODE_ARGS...]
#
# The default profile clones https://github.com/403access/mailr.git into
# /var/lib/agent-workspaces/mailr and runs OpenCode there.  OpenCode's config,
# auth, sessions and database live in a persistent host directory below
# /var/lib/agent-shares, mounted into the sandbox.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() {
  printf 'run.sh: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: sudo ./run.sh [options] [-- OPENCODE_ARGS...]

Options:
  --profile FILE   Sandbox profile to source (default: profiles/mailr.env)
  --pull           Fast-forward the workspace clone before starting
  --rebuild        Rebuild the OpenCode image first
  --recreate       Delete the VM definition but keep the workspace and data
  -h, --help       Show this help

Profiles are shell files with REPO_URL, WORKSPACE_NAME, SANDBOX_NAME, CPUS,
MEMORY and ONLINE.  The default profile clones the Mailr project.

OpenCode keeps auth, config, sessions and its database in
/var/lib/agent-shares/opencode-<profile>; that directory survives VM
recreation.  On the first run use /connect in OpenCode, or copy a host
auth.json to <data>/opencode/auth.json.
USAGE
}

if [ "$(id -u)" -ne 0 ]; then
  exec sudo -- "$0" "$@"
fi

profile="$here/profiles/mailr.env"
pull=0
rebuild=0
recreate=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --profile)
      profile="${2:?--profile needs a file}"
      shift 2
      ;;
    --pull)
      pull=1
      shift
      ;;
    --rebuild)
      rebuild=1
      shift
      ;;
    --recreate)
      recreate=1
      shift
      ;;
    --)
      shift
      break
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      break
      ;;
  esac
done

case "$profile" in
  /*) ;;
  *) profile="$PWD/$profile" ;;
esac
[ -f "$profile" ] || die "profile not found: $profile"

# shellcheck disable=SC1090
. "$profile"

: "${PROFILE_NAME:?profile is missing PROFILE_NAME}"
: "${REPO_URL:?profile is missing REPO_URL}"
WORKSPACE_NAME="${WORKSPACE_NAME:-$PROFILE_NAME}"
SANDBOX_NAME="${SANDBOX_NAME:-opencode-$PROFILE_NAME}"
CPUS="${CPUS:-4}"
MEMORY="${MEMORY:-4096}"
ONLINE="${ONLINE:-1}"

user="${SUDO_USER:-${OPENCODE_AGENT_USER:-nixos}}"
if [ -z "$user" ] || [ "$user" = "root" ]; then
  die "run this through sudo from your desktop user, or set OPENCODE_AGENT_USER"
fi
user_home="$(getent passwd "$user" | cut -d: -f6)"
[ -n "$user_home" ] || die "cannot find the home directory for $user"
uid="$(id -u "$user")"
gid="$(id -g "$user")"

workspaces_root="${MY_SANDBOX_WORKSPACES:-/var/lib/agent-workspaces}"
shares_root="${MY_SANDBOX_SHARES:-/var/lib/agent-shares}"
state_root="${MY_SANDBOX_STATE:-/var/lib/agent-vm}"
workspace="$workspaces_root/$WORKSPACE_NAME"
share="$shares_root/opencode-$PROFILE_NAME"
config_dir="$share/config"
data_dir="$share/data"
image="localhost/nixos-opencode:uid-${uid}-gid-${gid}"

# The mySandbox module creates these roots, but keep the launcher usable on a
# host where it was enabled by hand.
for directory in "$workspaces_root" "$shares_root" "$state_root"; do
  if [ ! -d "$directory" ]; then
    install -d -m 0750 -o "$user" -g "$gid" "$directory"
  fi
done
sudo -u "$user" mkdir -p "$config_dir/opencode" "$data_dir/opencode"
chmod 755 "$config_dir" "$config_dir/opencode"
chmod 700 "$share" "$data_dir" "$data_dir/opencode"

# Seed and preserve the OpenCode config.  Existing edits are left alone.
for file in opencode.jsonc AGENTS.md; do
  if [ ! -f "$config_dir/opencode/$file" ]; then
    sudo -u "$user" cp "$here/$file" "$config_dir/opencode/$file"
  fi
done
if [ ! -f "$share/ios-builder.env.example" ]; then
  sudo -u "$user" cp "$here/ios-builder.env.example" "$share/ios-builder.env.example"
fi

# Optional remote iOS build service.  The env file and key directory live
# outside the sandbox-writable config directory so a guest cannot influence
# the root launcher or replace the key.
IOS_BUILDER=""
if [ -f "$share/ios-builder.env" ]; then
  # shellcheck disable=SC1091
  . "$share/ios-builder.env"
fi
ios_share_args=()
ios_env_args=()
ios_lan_args=()
if [ -n "${IOS_BUILDER:-}" ]; then
  ios_key_dir="$share/ios-builder"
  if [ ! -f "$ios_key_dir/id_ed25519" ] || [ ! -f "$ios_key_dir/known_hosts" ]; then
    die "iOS builder is configured but $ios_key_dir needs id_ed25519 and known_hosts"
  fi
  chmod 700 "$ios_key_dir"
  chmod 600 "$ios_key_dir/id_ed25519"
  chmod 644 "$ios_key_dir/known_hosts"
  ios_share_args=(--share "ios-builder=$ios_key_dir:ro")
  ios_lan_args=(--lan)
  ios_env_args=(
    --env "IOS_BUILDER=$IOS_BUILDER"
    --env "IOS_BUILDER_KEY=/share-ios-builder/id_ed25519"
    --env "IOS_BUILDER_KNOWN_HOSTS=/share-ios-builder/known_hosts"
  )
  ONLINE=1
  printf 'run.sh: iOS builder %s (LAN access enabled, host still blocked)\n' "$IOS_BUILDER"
fi

# Optional read-only iOS SDK source (Xcode.xip, Xcode.app or a prebuilt
# darwin.xtoolsdk) for `ios-setup` inside the guest.  Only mounted when the
# host directory exists; the in-sandbox xtool build does not need the Mac.
ios_sdk_dir="$share/ios-sdk"
ios_sdk_args=()
ios_sdk_env=()
if [ -d "$ios_sdk_dir" ]; then
  ios_sdk_args=(--share "ios-sdk=$ios_sdk_dir:ro")
  ios_sdk_env=(--env "IOS_SDK_DIR=/share-ios-sdk")
  printf 'run.sh: iOS SDK source %s\n' "$ios_sdk_dir"
fi

# Seed authentication from the host when OpenCode is installed there.  The
# sandbox copy is writable so /connect or `opencode auth login` can persist a
# new login across VM recreations.
host_auth="${OPENCODE_HOST_AUTH:-$user_home/.local/share/opencode/auth.json}"
if [ -f "$host_auth" ] && [ ! -f "$data_dir/opencode/auth.json" ]; then
  install -m 0600 -o "$user" -g "$gid" "$host_auth" "$data_dir/opencode/auth.json"
  printf 'run.sh: copied OpenCode auth from %s\n' "$host_auth"
fi

if [ ! -d "$workspace/.git" ]; then
  if [ -e "$workspace" ] && [ -n "$(ls -A "$workspace" 2>/dev/null)" ]; then
    die "$workspace exists but is not a git clone; move it away or choose another profile"
  fi
  printf 'run.sh: cloning %s into %s\n' "$REPO_URL" "$workspace"
  if [ -n "${REPO_REF:-}" ]; then
    sudo -u "$user" git clone --branch "$REPO_REF" "$REPO_URL" "$workspace"
  else
    sudo -u "$user" git clone "$REPO_URL" "$workspace"
  fi
elif [ "$pull" = "1" ]; then
  sudo -u "$user" git -C "$workspace" pull --ff-only
fi

git_name="${GIT_AUTHOR_NAME:-$(sudo -u "$user" git config --global user.name 2>/dev/null || true)}"
git_email="${GIT_AUTHOR_EMAIL:-$(sudo -u "$user" git config --global user.email 2>/dev/null || true)}"
if [ -z "$git_name" ] || [ -z "$git_email" ]; then
  die "set git config --global user.name and user.email, or export GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL"
fi

if [ "$rebuild" = "1" ] \
  || ! buildah images --format '{{.Name}}:{{.Tag}}' 2>/dev/null | grep -qx -- "$image"; then
  "$here/build-image.sh" "$image"
fi

state_file="$state_root/state/$SANDBOX_NAME.conf"
if [ -f "$state_file" ]; then
  if [ "$recreate" != "1" ] && [ -n "${IOS_BUILDER:-}" ] && ! grep -q '^ios-builder' "$state_root/state/$SANDBOX_NAME.shares" 2>/dev/null; then
    die "iOS builder was enabled after this VM was created; rerun with --recreate once"
  fi
  if [ "$recreate" != "1" ] && [ -d "$ios_sdk_dir" ] && ! grep -q '^ios-sdk' "$state_root/state/$SANDBOX_NAME.shares" 2>/dev/null; then
    die "an iOS SDK source was added after this VM was created; rerun with --recreate once"
  fi
  status="$(sed -n 's/^status=//p' "$state_file" | tail -n 1)"
  if [ "$recreate" = "1" ]; then
    agent-vm stop "$SANDBOX_NAME" >/dev/null 2>&1 || true
    agent-vm rm "$SANDBOX_NAME" >/dev/null 2>&1 || true
  elif [ "$status" = "running" ]; then
    die "$SANDBOX_NAME is already running; use: sudo agent-vm stop $SANDBOX_NAME"
  elif [ "$#" -gt 0 ]; then
    die "$SANDBOX_NAME already exists; use --recreate to change its OpenCode arguments"
  else
    printf 'run.sh: starting existing sandbox %s\n' "$SANDBOX_NAME"
    exec agent-vm start "$SANDBOX_NAME"
  fi
fi

online_args=()
if [ "$ONLINE" = "1" ]; then
  online_args=(--online)
fi

printf 'run.sh: workspace %s\n' "$workspace"
printf 'run.sh: OpenCode data %s\n' "$data_dir"
if [ ! -f "$data_dir/opencode/auth.json" ]; then
  printf 'run.sh: no OpenCode auth yet; run /connect in the TUI or opencode auth login\n'
fi

exec agent-vm run \
  --name "$SANDBOX_NAME" \
  --workspace "$workspace" \
  --image "$image" \
  --cpus "$CPUS" \
  --mem "$MEMORY" \
  "${online_args[@]}" \
  "${ios_lan_args[@]}" \
  --share "opencode-config=$config_dir" \
  --share "opencode-data=$data_dir" \
  "${ios_share_args[@]}" \
  "${ios_sdk_args[@]}" \
  --env "XDG_CONFIG_HOME=/share-opencode-config" \
  --env "XDG_DATA_HOME=/share-opencode-data" \
  --env "GIT_AUTHOR_NAME=$git_name" \
  --env "GIT_AUTHOR_EMAIL=$git_email" \
  --env "GIT_COMMITTER_NAME=$git_name" \
  --env "GIT_COMMITTER_EMAIL=$git_email" \
  "${ios_env_args[@]}" \
  "${ios_sdk_env[@]}" \
  --env "TERM=${TERM:-xterm-256color}" \
  --env "LANG=C.UTF-8" \
  -- /usr/local/bin/opencode-sandbox "$@"
