#!/usr/bin/env bash
#
# Read-mostly smoke test for the internal Zot container registry/Caddy vhost,
# web UI and Pocket ID OIDC login start.
#
# Usage:
#   sudo ./scripts/registry-smoke-test.sh host   # on the NixOS host as root
#   ./scripts/registry-smoke-test.sh peer       # from a tailnet peer
#
# Optional:
#   PULL_TEST=1 host-mode pull of a tiny upstream image through the cache
set -uo pipefail

MODE="${1:-}"
case "$MODE" in
  host|peer) ;;
  *)
    printf 'usage: %s host|peer\n' "$0" >&2
    exit 2
    ;;
esac

REGISTRY_HOST="${REGISTRY_HOST:-zot.intern.olimo.me}"
REGISTRY_URL="https://${REGISTRY_HOST}"
RAW_URL="http://100.86.218.104:5000"
OIDC_ISSUER="${OIDC_ISSUER:-https://id.intern.olimo.me}"
CURL=(curl -sS --noproxy '*' --max-time 20)

failures=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*" >&2; failures=$((failures + 1)); }

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then pass "$label"; else fail "$label (expected '$expected', got '$actual')"; fi
}

http_code() {
  "${CURL[@]}" -o /dev/null -w '%{http_code}' "$1" 2>/dev/null || true
}

header_value() {
  "${CURL[@]}" -D - -o /dev/null "$1" 2>/dev/null | tr -d '\r' | awk -v h="$2" 'BEGIN{want=tolower(h) ":"} tolower($0) ~ ("^" want) {sub(/^[^:]*:[ \t]*/,""); print; exit}'
}

check_oidc_start() {
  local label="$1" url="$2" code location
  code="$(http_code "$url")"
  location="$(header_value "$url" location)"
  assert_eq "$label HTTP status" "302" "$code"
  case "$location" in
    "${OIDC_ISSUER}/authorize"*) pass "$label redirects to Pocket ID" ;;
    *) fail "$label expected Pocket ID authorize redirect, got '$location'" ;;
  esac
}

run_host() {
  if [ "$(id -u)" -ne 0 ]; then
    printf 'host mode must run as root (use sudo)\n' >&2
    exit 2
  fi

  for unit in zot docker caddy; do
    if systemctl is-active --quiet "$unit"; then pass "systemd unit active: $unit"; else fail "systemd unit not active: $unit"; fi
  done
  if docker ps --format '{{.Names}}' | grep -qx 'zot-zot-1'; then
    pass "Zot container running (zot-zot-1)"
  else
    fail "Zot container zot-zot-1 not running"
  fi

  if ss -Hltn 2>/dev/null | awk '{print $4}' | grep -q '100\.86\.218\.104:5000$'; then
    pass "Zot listens on 100.86.218.104:5000"
  else
    fail "Zot is not listening on 100.86.218.104:5000"
  fi

  admin_password="$(cat /var/lib/zot/secrets/admin_password 2>/dev/null || true)"
  if [ -z "$admin_password" ]; then
    fail "missing /var/lib/zot/secrets/admin_password"
    admin_password="invalid"
  else
    pass "admin password file present"
  fi

  assert_eq "raw /v2/ readable" "200" "$(http_code "${RAW_URL}/v2/")"
  assert_eq "raw /v2/ authenticated" "200" "$("${CURL[@]}" -u "admin:${admin_password}" -o /dev/null -w '%{http_code}' "${RAW_URL}/v2/" 2>/dev/null || true)"
  assert_eq "HTTPS /v2/ readable" "200" "$(http_code "${REGISTRY_URL}/v2/")"
  assert_eq "HTTPS /v2/ authenticated" "200" "$("${CURL[@]}" -u "admin:${admin_password}" -o /dev/null -w '%{http_code}' "${REGISTRY_URL}/v2/" 2>/dev/null || true)"
  assert_eq "HTTPS /v2/ registry header" "registry/2.0" "$(header_value "${REGISTRY_URL}/v2/" "Docker-Distribution-Api-Version")"
  assert_eq "HTTPS UI login page" "200" "$(http_code "${REGISTRY_URL}/login")"
  check_oidc_start "HTTPS OIDC login" "${REGISTRY_URL}/zot/auth/login?provider=oidc&callback_ui=/"

  assert_eq "Zot config present" "1" "$(test -s /var/lib/zot/conf/config.json && echo 1 || echo 0)"
  assert_eq "Zot htpasswd present" "1" "$(test -s /var/lib/zot/conf/htpasswd && echo 1 || echo 0)"
  assert_eq "Zot OIDC credentials present" "1" "$(test -s /var/lib/zot/conf/openid-credentials.json && echo 1 || echo 0)"
  assert_eq "Zot session keys present" "1" "$(test -s /var/lib/zot/conf/session-keys.json && echo 1 || echo 0)"

  if [ "${PULL_TEST:-0}" = "1" ]; then
    if docker pull "${REGISTRY_HOST}/docker.io/library/hello-world:latest" >/dev/null 2>&1; then
      pass "pull-through cache image pull"
    else
      fail "pull-through cache image pull"
    fi
  fi

  pass "host mode checks complete"
}

run_peer() {
  local code header
  code="$(http_code "${REGISTRY_URL}/v2/")"
  assert_eq "peer HTTPS /v2/ readable" "200" "$code"
  header="$(header_value "${REGISTRY_URL}/v2/" "Docker-Distribution-Api-Version")"
  assert_eq "peer HTTPS /v2/ registry header" "registry/2.0" "$header"
  assert_eq "peer HTTPS UI login page" "200" "$(http_code "${REGISTRY_URL}/login")"
  check_oidc_start "peer HTTPS OIDC login" "${REGISTRY_URL}/zot/auth/login?provider=oidc&callback_ui=/"
  pass "peer mode checks complete"
}

case "$MODE" in
  host) run_host ;;
  peer) run_peer ;;
esac

if [ "$failures" -eq 0 ]; then
  printf '\nAll registry checks passed (%s mode).\n' "$MODE"
  exit 0
fi
printf '\n%s registry check(s) failed (%s mode).\n' "$failures" "$MODE" >&2
exit 1
