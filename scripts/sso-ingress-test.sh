#!/usr/bin/env bash
#
# sso-ingress-test.sh - integration checks for the clean :443 Pocket ID ingress
# and its host-local / Docker hairpin NAT rules.
#
# Usage:
#   sudo ./scripts/sso-ingress-test.sh host   # run on the NixOS host as root
#   ./scripts/sso-ingress-test.sh peer        # run from a tailnet peer (e.g. Mac)
#
# Host mode checks:
#   * pocket-id, pocket-id-secrets, caddy, tailscaled, docker, gitea and
#     tank-index units are active
#   * iptables nat OUTPUT/PREROUTING hairpin rules redirect public :443 for the
#     id.intern.olimo.me tailnet IP to Caddy :8443, and nixos-fw allows
#     Docker bridge subnets to TCP 8443
#   * Caddy listens on 0.0.0.0:8443 (not just loopback)
#   * discovery works via loopback, host hairpin and public URL, with issuer
#     https://id.intern.olimo.me and all endpoints under that issuer
#   * Gitea auth source, Coolify oauth_settings and Grafana env point at the new
#     issuer; Gitea's Pocket ID external identity is linked to the existing
#     admin account (`nixos`) rather than a duplicate user; active Pocket ID
#     users have verified emails so OIDC clients receive email_verified=true;
#     OIDC login starts
#     from Gitea, Coolify, Grafana, Verdaccio and Zot redirect to the new
#     issuer (no :8443) and Pocket ID accepts each /authorize request (valid
#     client configuration, landing in the /interaction flow)
#   * the Grafana and Coolify containers can fetch discovery over HTTPS on :443
#   * Verdaccio's Pocket ID OIDC authorize start redirects to Pocket ID and is
#     accepted into the interaction flow
#
# Peer mode checks:
#   * id.intern.olimo.me resolves to the tailnet IP
#   * discovery over Tailscale Serve :443 works and uses the new issuer
#   * Gitea, Coolify, Grafana, Verdaccio and Zot OIDC login starts redirect to
#     the new issuer (no :8443) and Pocket ID accepts each /authorize request
#     (interaction flow)
#
# Read-only except for starting unauthenticated /authorize attempts (no login
# is completed and no settings are changed).
set -uo pipefail

MODE="${1:-}"
case "$MODE" in
  host|peer) ;;
  *)
    printf 'usage: %s host|peer\n' "$0" >&2
    exit 2
    ;;
esac

DOMAIN="${SSO_DOMAIN:-id.intern.olimo.me}"
ISSUER="${SSO_ISSUER:-https://$DOMAIN}"
TAILNET_IP="${SSO_TAILNET_IP:-100.86.218.104}"
GITEA_PUBLIC="${GITEA_PUBLIC:-https://gitea.intern.olimo.me}"
COOLIFY_PUBLIC="${COOLIFY_PUBLIC:-https://coolify.intern.olimo.me}"
GRAFANA_PUBLIC="${GRAFANA_PUBLIC:-https://grafana.intern.olimo.me}"
VERDACCIO_PUBLIC="${VERDACCIO_PUBLIC:-https://verdaccio.intern.olimo.me}"
ZOT_PUBLIC="${ZOT_PUBLIC:-https://zot.intern.olimo.me}"
CURL=(curl -sS --noproxy '*' --max-time 12)

failures=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*" >&2; failures=$((failures + 1)); }

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    pass "$label"
  else
    fail "$label (expected '$expected', got '$actual')"
  fi
}

assert_prefix() {
  local label="$1" prefix="$2" value="$3"
  case "$value" in
    "$prefix"*) pass "$label" ;;
    *) fail "$label (expected prefix '$prefix', got '$value')" ;;
  esac
}

assert_no_8443() {
  local label="$1" value="$2"
  case "$value" in
    *:8443*) fail "$label still contains :8443 ($value)" ;;
    *) pass "$label has no :8443" ;;
  esac
}

json_field() {
  python3 -c 'import json, sys
try:
    data = json.load(sys.stdin)
    value = data.get(sys.argv[1], "")
    print(value if isinstance(value, str) else "")
except Exception:
    pass' "$1"
}

check_discovery() {
  local label="$1" body="$2" expected_issuer="$3"
  local issuer ep field
  if [ -z "$body" ]; then
    fail "$label: empty discovery response"
    return
  fi
  issuer=$(printf '%s' "$body" | json_field issuer)
  assert_eq "$label issuer" "$expected_issuer" "$issuer"
  for field in authorization_endpoint token_endpoint userinfo_endpoint jwks_uri; do
    ep=$(printf '%s' "$body" | json_field "$field")
    case "$ep" in
      "$expected_issuer"/*) pass "$label $field under issuer" ;;
      *) fail "$label $field unexpected '$ep'" ;;
    esac
  done
}

http_headers() {
  "${CURL[@]}" -D - -o /dev/null "$1" 2>/dev/null || true
}

status_code() {
  printf '%s\n' "$1" | awk '/^HTTP\// { code = $2 } END { print code }'
}

header_value() {
  printf '%s\n' "$1" | tr -d '\r' | awk -v header="$2" '
    BEGIN { want = tolower(header) ":" }
    tolower($0) ~ ("^" want) {
      sub(/^[^:]*:[ \t]*/, "")
      print
      exit
    }'
}

check_redirect() {
  local label="$1" url="$2" headers code location
  headers=$(http_headers "$url")
  code=$(status_code "$headers")
  location=$(header_value "$headers" location)
  case "$code" in
    302|303|307|308) pass "$label: HTTP $code" ;;
    *) fail "$label: expected redirect, got HTTP '${code:-none}'" ;;
  esac
  assert_prefix "$label Location" "$ISSUER/authorize" "$location"
  assert_no_8443 "$label Location" "$location"
  case "$location" in
    *client_id=*) pass "$label Location has client_id" ;;
    *) fail "$label Location missing client_id ($location)" ;;
  esac
  if [ -z "$location" ]; then
    return
  fi
  # Follow the app's redirect to Pocket ID /authorize. A request rejected for
  # missing PKCE or bad client config redirects back with error=... instead of
  # continuing to the /interaction flow.
  local auth_headers auth_code auth_location
  auth_headers=$(http_headers "$location")
  auth_code=$(status_code "$auth_headers")
  auth_location=$(header_value "$auth_headers" location)
  case "$auth_code" in
    302|303) pass "$label authorize endpoint: HTTP $auth_code" ;;
    *) fail "$label authorize endpoint unexpected HTTP '${auth_code:-none}'" ;;
  esac
  case "$auth_location" in
    /interaction*) pass "$label authorize request accepted (interaction flow)" ;;
    *error=*) fail "$label authorize request rejected: $auth_location" ;;
    *) fail "$label authorize request unexpected redirect: '$auth_location'" ;;
  esac
}

check_dns() {
  local ips
  ips=$(python3 -c 'import socket, sys
try:
    name = sys.argv[1]
    addrs = sorted({a[4][0] for a in socket.getaddrinfo(name, 443, socket.AF_INET, socket.SOCK_STREAM)})
    print(" ".join(addrs))
except Exception as exc:
    print("ERROR: " + str(exc))' "$DOMAIN")
  case " $ips " in
    *" $TAILNET_IP "*) pass "DNS $DOMAIN resolves to $TAILNET_IP ($ips)" ;;
    *) fail "DNS $DOMAIN does not resolve to $TAILNET_IP (got '$ips')" ;;
  esac
}

check_peer_paths() {
  local body
  check_dns
  body=$("${CURL[@]}" -f "$ISSUER/.well-known/openid-configuration" 2>/dev/null || true)
  check_discovery "tailnet discovery" "$body" "$ISSUER"
  check_redirect "Gitea OIDC start" "$GITEA_PUBLIC/user/oauth2/pocket-id"
  check_redirect "Coolify OIDC start" "$COOLIFY_PUBLIC/auth/oidc/redirect"
  check_redirect "Grafana OIDC start" "$GRAFANA_PUBLIC/login/generic_oauth"
  check_redirect "Verdaccio OIDC start" "$VERDACCIO_PUBLIC/-/oauth/authorize"
  check_redirect "Zot OIDC start" "$ZOT_PUBLIC/zot/auth/login?provider=oidc&callback_ui=/"
}

run_host() {
  if [ "$(id -u)" -ne 0 ]; then
    printf 'host mode must run as root (use sudo)\n' >&2
    exit 2
  fi

  local unit line nat_output prereq_body body headers gitea_discovery_url grafana coolify_url
  for unit in pocket-id pocket-id-secrets caddy tailscaled docker gitea tank-index; do
    if systemctl is-active --quiet "$unit"; then
      pass "systemd unit active: $unit"
    else
      fail "systemd unit not active: $unit"
    fi
  done

  line=$(iptables -w -t nat -S SSO_OUTPUT 2>/dev/null | grep -- '--dport 443' || true)
  if printf '%s\n' "$line" | grep -q -- '100.86.218.104/32' \
      && printf '%s\n' "$line" | grep -q -- 'REDIRECT --to-ports 8443'; then
    pass "nat SSO_OUTPUT redirects $TAILNET_IP:443 to Caddy :8443"
  else
    fail "nat SSO_OUTPUT rule missing or wrong: '$line'"
  fi
  if iptables -w -t nat -C OUTPUT -j SSO_OUTPUT 2>/dev/null; then
    pass "nat OUTPUT jumps to SSO_OUTPUT"
  else
    fail "nat OUTPUT jump to SSO_OUTPUT missing"
  fi

  line=$(iptables -w -t nat -S SSO_PREROUTING 2>/dev/null | grep -- '--dport 443' || true)
  if printf '%s\n' "$line" | grep -q -- '172.16.0.0/12' \
      && printf '%s\n' "$line" | grep -q -- '100.86.218.104/32' \
      && printf '%s\n' "$line" | grep -q -- 'REDIRECT --to-ports 8443'; then
    pass "nat SSO_PREROUTING redirects Docker $TAILNET_IP:443 to Caddy :8443"
  else
    fail "nat SSO_PREROUTING rule missing or wrong: '$line'"
  fi
  if iptables -w -t nat -C PREROUTING -j SSO_PREROUTING 2>/dev/null; then
    pass "nat PREROUTING jumps to SSO_PREROUTING"
  else
    fail "nat PREROUTING jump to SSO_PREROUTING missing"
  fi

  if iptables -w -S nixos-fw 2>/dev/null \
      | grep -- '172.16.0.0/12' | grep -q -- '--dport 8443'; then
    pass "nixos-fw allows Docker subnets to Caddy :8443"
  else
    fail "nixos-fw rule for Docker subnets -> 8443 missing"
  fi

  if ss -Hltn 2>/dev/null | awk '{print $4}' | grep -Eq '^(0\.0\.0\.0|\*):8443$'; then
    pass "Caddy listens on wildcard :8443"
  else
    fail "Caddy is not listening on 0.0.0.0/*:8443"
  fi

  prereq_body=$(curl -fsS --noproxy '*' --max-time 12 "http://127.0.0.1:1411/.well-known/openid-configuration" 2>/dev/null || true)
  check_discovery "loopback discovery" "$prereq_body" "$ISSUER"

  body=$(curl -fsS --noproxy '*' --max-time 12 "$ISSUER/.well-known/openid-configuration" 2>/dev/null || true)
  check_discovery "host hairpin discovery" "$body" "$ISSUER"

  check_redirect "Gitea loopback OIDC start" "http://127.0.0.1:3002/user/oauth2/pocket-id"
  check_redirect "Coolify loopback OIDC start" "http://127.0.0.1:8001/auth/oidc/redirect"
  check_redirect "Grafana loopback OIDC start" "http://127.0.0.1:3000/login/generic_oauth"
  check_redirect "Verdaccio OIDC start" "$VERDACCIO_PUBLIC/-/oauth/authorize"
  check_redirect "Zot OIDC start" "$ZOT_PUBLIC/zot/auth/login?provider=oidc&callback_ui=/"

  gitea_discovery_url=$(python3 -c 'import json, sqlite3
db = sqlite3.connect("/var/lib/gitea/data/gitea.db")
row = db.execute("select cfg from login_source where name = ?", ("pocket-id",)).fetchone()
print(json.loads(row[0]).get("OpenIDConnectAutoDiscoveryURL", "") if row else "")' 2>/dev/null || true)
  assert_eq "Gitea auth-source discovery URL" "$ISSUER/.well-known/openid-configuration" "$gitea_discovery_url"

  local gitea_link
  gitea_link=$(python3 -c 'import sqlite3
db = sqlite3.connect("/var/lib/gitea/data/gitea.db")
q = "select u.name, u.is_admin from external_login_user e join login_source s on s.id = e.login_source_id join user u on u.id = e.user_id where s.name = ? and e.provider = ?"
row = db.execute(q, ("pocket-id", "pocket-id")).fetchone()
print(f"{row[0]}:{row[1]}" if row else "")' 2>/dev/null || true)
  assert_eq "Gitea Pocket ID identity linked to admin account" "nixos:1" "$gitea_link"

  local pocket_id_unverified
  pocket_id_unverified=$(python3 -c 'import sqlite3
db = sqlite3.connect("file:/var/lib/pocket-id/data/pocket-id.db?mode=ro", uri=True)
row = db.execute("select group_concat(username, \",\") from users where disabled = 0 and email is not null and length(email) > 0 and email_verified = 0").fetchone()
print(row[0] or "")' 2>/dev/null || true)
  assert_eq "Pocket ID active users have verified emails" "" "$pocket_id_unverified"

  coolify_url=$(docker exec coolify-db psql -U coolify -d coolify -tAc \
    "select base_url from oauth_settings where provider = 'oidc';" 2>/dev/null | tr -d '[:space:]' || true)
  assert_eq "Coolify oauth_settings base_url" "$ISSUER" "$coolify_url"

  grafana=$(docker ps --format '{{.Names}}' 2>/dev/null | grep -i grafana | head -1)
  if [ -z "$grafana" ]; then
    fail "Grafana container not found"
  else
    pass "Grafana container found: $grafana"
    body=$(docker exec "$grafana" sh -c "wget -qO- --timeout=8 '$ISSUER/.well-known/openid-configuration'" 2>/dev/null || true)
    check_discovery "Grafana container discovery" "$body" "$ISSUER"
    assert_eq "Grafana GF_AUTH_GENERIC_OAUTH_AUTH_URL" "$ISSUER/authorize" \
      "$(docker exec "$grafana" printenv GF_AUTH_GENERIC_OAUTH_AUTH_URL 2>/dev/null || true)"
    assert_eq "Grafana GF_AUTH_GENERIC_OAUTH_TOKEN_URL" "$ISSUER/api/oidc/token" \
      "$(docker exec "$grafana" printenv GF_AUTH_GENERIC_OAUTH_TOKEN_URL 2>/dev/null || true)"
    assert_eq "Grafana GF_AUTH_GENERIC_OAUTH_API_URL" "$ISSUER/api/oidc/userinfo" \
      "$(docker exec "$grafana" printenv GF_AUTH_GENERIC_OAUTH_API_URL 2>/dev/null || true)"
    assert_eq "Grafana GF_AUTH_GENERIC_OAUTH_JWK_SET_URL" "$ISSUER/.well-known/jwks.json" \
      "$(docker exec "$grafana" printenv GF_AUTH_GENERIC_OAUTH_JWK_SET_URL 2>/dev/null || true)"
  fi

  body=$(docker exec coolify sh -c "curl -fsS --max-time 8 '$ISSUER/.well-known/openid-configuration'" 2>/dev/null || true)
  check_discovery "Coolify container discovery" "$body" "$ISSUER"

  local zot_external_url zot_issuer
  zot_external_url=$(python3 -c 'import json
print(json.load(open("/var/lib/zot/conf/config.json"))["http"].get("externalUrl", ""))' 2>/dev/null || true)
  assert_eq "Zot externalUrl" "$ZOT_PUBLIC" "$zot_external_url"
  zot_issuer=$(python3 -c 'import json
print(json.load(open("/var/lib/zot/conf/config.json"))["http"]["auth"]["openid"]["providers"]["oidc"].get("issuer", ""))' 2>/dev/null || true)
  assert_eq "Zot OIDC issuer" "$ISSUER" "$zot_issuer"

  pass "host mode checks complete"
}

case "$MODE" in
  host) run_host ;;
  peer) check_peer_paths; pass "peer mode checks complete" ;;
esac

if [ "$failures" -eq 0 ]; then
  printf '\nAll SSO ingress checks passed (%s mode).\n' "$MODE"
  exit 0
fi
printf '\n%s SSO ingress check(s) failed (%s mode).\n' "$failures" "$MODE" >&2
exit 1
