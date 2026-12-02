#!/usr/bin/env bash
#
# Watchdog for the tank-index AI stack.
#
# Runs as a systemd timer (default every 2 minutes).  It does not try to be a
# full monitoring system: Prometheus/Grafana and blackbox already do that.  Its
# job is to act on the two classes of failure that a restart policy cannot
# cover:
#
#   * a container is running but unhealthy, or has disappeared;
#   * a worker is alive but its queue is not moving.
#
# Every action and every skipped restart (cooldown) is appended to
# /var/log/tank-index-watchdog/watchdog.log and therefore also to the journal.
#
# Environment (set by tank-index.nix):
#   TANK_PROJECT_DIR    runtime compose directory
#   TANK_COMPOSE_BIN    docker-compose binary
#   TANK_PROFILES       compose profile flags
#   TANK_SERVICES       services to inspect
#   EXPLORER_PORT       published explorer port
#   WATCHDOG_*          cooldown, thresholds, dry-run
set -euo pipefail

PROJECT="${TANK_PROJECT_DIR:-/var/lib/projects/tank-index}"
COMPOSE_BIN="${TANK_COMPOSE_BIN:-docker-compose}"
COOLDOWN="${WATCHDOG_COOLDOWN:-600}"
FAIL_THRESHOLD="${WATCHDOG_FAIL_THRESHOLD:-3}"
STUCK_EXTRACT_THRESHOLD="${WATCHDOG_STUCK_EXTRACT_THRESHOLD:-3}"
STUCK_EMBED_THRESHOLD="${WATCHDOG_STUCK_EMBED_THRESHOLD:-6}"
BUILD_MAX_SECONDS="${WATCHDOG_BUILD_MAX_SECONDS:-2700}"
DRY_RUN="${WATCHDOG_DRY_RUN:-0}"
STATE="${STATE_DIRECTORY:-/var/lib/tank-index-watchdog}"
LOG_DIR="${LOGS_DIRECTORY:-/var/log/tank-index-watchdog}"
LOG="$LOG_DIR/watchdog.log"
FAILED=0

mkdir -p "$STATE" "$LOG_DIR"
if [ -f "$LOG" ] && [ "$(stat -c %s "$LOG")" -gt 5242880 ]; then
  mv "$LOG" "$LOG.1"
fi

log() {
  printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$LOG" >&2
}

read -r -a PROFILES <<< "${TANK_PROFILES:-}"
read -r -a SERVICES <<< "${TANK_SERVICES:-indexer mcp mcp-proxy prometheus grafana blackbox}"

compose() {
  "$COMPOSE_BIN" --project-directory "$PROJECT" -f "$PROJECT/compose.yaml" \
    "${PROFILES[@]}" "$@"
}

cooldown_ok() {
  local key="$1" last now
  last="$(cat "$STATE/cooldown-$key" 2>/dev/null || echo 0)"
  now="$(date +%s)"
  [ $((now - last)) -ge "$COOLDOWN" ]
}

mark_cooldown() {
  date +%s > "$STATE/cooldown-$1"
}

counter_bump() {
  local key="$1" file="$STATE/count-$1" n=0
  if [ -f "$file" ]; then
    n="$(cat "$file" 2>/dev/null || echo 0)"
  fi
  n=$((n + 1))
  printf '%s\n' "$n" > "$file"
  printf '%s' "$n"
}

reset_counter() {
  rm -f "$STATE/count-$1"
}

restart_service() {
  local service="$1" reason="$2"
  if ! cooldown_ok "$service"; then
    log "SKIP restart $service ($reason): cooldown active"
    return 0
  fi
  log "ACTION restart $service: $reason"
  if [ "$DRY_RUN" = "1" ]; then
    log "DRY-RUN: would restart $service"
    mark_cooldown "$service"
    return 0
  fi
  if ! compose restart "$service" >>"$LOG" 2>&1; then
    log "restart failed for $service; trying up -d --no-deps"
    if ! compose up -d --no-deps "$service" >>"$LOG" 2>&1; then
      log "ERROR: could not start $service"
      return 1
    fi
  fi
  mark_cooldown "$service"
  reset_counter "health-$service"
  reset_counter "stuck-extract"
  reset_counter "stuck-embed"
  return 0
}

check_container() {
  local service="$1" cid state health n
  cid="$(compose ps -q "$service" 2>/dev/null || true)"
  if [ -z "$cid" ]; then
    log "MISSING container for $service"
    restart_service "$service" "no container" || FAILED=1
    return 0
  fi
  state="$(docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null || echo missing)"
  if [ "$state" != "running" ]; then
    log "container $service is $state"
    restart_service "$service" "state=$state" || FAILED=1
    return 0
  fi
  health="$(docker inspect \
    -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' \
    "$cid" 2>/dev/null || echo none)"
  case "$health" in
    unhealthy)
      n="$(counter_bump "health-$service")"
      log "container $service unhealthy ($n/$FAIL_THRESHOLD)"
      if [ "$n" -ge "$FAIL_THRESHOLD" ]; then
        restart_service "$service" "unhealthy for $n checks" || FAILED=1
      fi
      ;;
    starting)
      reset_counter "health-$service"
      ;;
    none|healthy)
      reset_counter "health-$service"
      ;;
    *)
      log "unexpected health state for $service: $health"
      ;;
  esac
}

check_indexer() {
  local cid payload parsed pending chunks_pending extract embed n
  cid="$(compose ps -q indexer 2>/dev/null || true)"
  [ -n "$cid" ] || return 0
  payload="$(timeout 25 docker exec -i "$cid" python3 - <<'PY' 2>/dev/null
import json
import urllib.request

status = json.load(
    urllib.request.urlopen("http://127.0.0.1:9108/api/ai/status", timeout=15)
)
keys = (
    "documents_pending",
    "chunks_pending_embedding",
    "ai_extract_running",
    "ai_embed_running",
)
print(json.dumps({key: status.get(key) for key in keys}))
PY
)" || {
    log "indexer status probe failed; leaving the container to its healthcheck"
    return 0
  }
  if ! parsed="$(printf '%s' "$payload" | python3 -c '
import json
import sys

d = json.load(sys.stdin)
print(
    int(d.get("documents_pending") or 0),
    int(d.get("chunks_pending_embedding") or 0),
    int(bool(d.get("ai_extract_running"))),
    int(bool(d.get("ai_embed_running"))),
)
')"; then
    log "indexer status JSON could not be parsed"
    return 0
  fi
  read -r pending chunks_pending extract embed <<< "$parsed"

  if [ "$pending" -gt 0 ] && [ "$extract" -eq 0 ]; then
    n="$(counter_bump stuck-extract)"
    log "indexer queue: $pending pending documents, extractor idle ($n/$STUCK_EXTRACT_THRESHOLD)"
    if [ "$n" -ge "$STUCK_EXTRACT_THRESHOLD" ]; then
      restart_service indexer "pending queue with idle extractor" || FAILED=1
    fi
  else
    reset_counter stuck-extract
  fi

  if [ "$chunks_pending" -gt 0 ] && [ "$embed" -eq 0 ]; then
    n="$(counter_bump stuck-embed)"
    log "indexer queue: $chunks_pending chunks pending, embedder idle ($n/$STUCK_EMBED_THRESHOLD)"
    if [ "$n" -ge "$STUCK_EMBED_THRESHOLD" ]; then
      restart_service indexer "embed queue with idle embedder" || FAILED=1
    fi
  else
    reset_counter stuck-embed
  fi
}

check_explorer() {
  local port body parsed running started available status now
  port="${EXPLORER_PORT:-3010}"
  body="$(curl -fsS -m 15 "http://127.0.0.1:$port/api/status" 2>/dev/null || true)"
  if [ -z "$body" ]; then
    log "explorer /api/status is unavailable; container health handles restarts"
    return 0
  fi
  if ! parsed="$(printf '%s' "$body" | python3 -c '
import json
import sys

d = json.load(sys.stdin)
build = d.get("build") or {}
atlas = d.get("atlas") or {}
print(
    int(bool(build.get("running"))),
    int(float(build.get("started_at") or 0)),
    int(bool(atlas.get("available"))),
    build.get("status") or "",
)
')"; then
    log "explorer status JSON could not be parsed"
    return 0
  fi
  read -r running started available status <<< "$parsed"
  now="$(date +%s)"

  if [ "$running" -eq 1 ] && [ "$started" -gt 0 ] &&
     [ $((now - started)) -gt "$BUILD_MAX_SECONDS" ]; then
    restart_service explorer "atlas build running for $((now - started))s" || FAILED=1
    return 0
  fi

  if [ "$running" -eq 0 ] && [ "$available" -eq 0 ]; then
    if cooldown_ok "atlas-trigger"; then
      log "ACTION request atlas rebuild: atlas missing and no build running"
      if [ "$DRY_RUN" = "1" ]; then
        log "DRY-RUN: would POST /api/rebuild"
      elif ! curl -fsS -m 15 -X POST "http://127.0.0.1:$port/api/rebuild" \
        >/dev/null 2>&1; then
        log "ERROR: could not request atlas rebuild"
      fi
      mark_cooldown "atlas-trigger"
    fi
  fi

  if [ "$status" = "error" ] && cooldown_ok "build-error-log"; then
    log "explorer reports a failed atlas build; see /api/status"
    mark_cooldown "build-error-log"
  fi
}

for service in "${SERVICES[@]}"; do
  [ -n "$service" ] || continue
  check_container "$service"
done

check_indexer
check_explorer
log "check complete: services=${SERVICES[*]}"
exit "$FAILED"
