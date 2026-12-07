#!/usr/bin/env bash
# Poll the default branch, wait for the CI workflow to pass, validate the
# commit in a separate staging checkout, and publish a release manifest.
#
# Production code is deliberately NOT copied by this script. /opt/sentinel is
# a dirty, diverged checkout and is shared by the live lane; copying the repo
# there would change live code. The release marker + canary restart gives us a
# real, reversible deployment path while code application remains blocked.
set -Eeuo pipefail
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

ENV_FILE=${CICD_ENV_FILE:-/opt/sentinel-infra/cicd.env}
# shellcheck disable=SC1090
[ -r "$ENV_FILE" ] && . "$ENV_FILE"

REPO_URL=${REPO_URL:-https://github.com/wh0d4r35w1n5/sentinel-tactical-radar.git}
OWNER=${OWNER:-wh0d4r35w1n5}
REPO=${REPO:-sentinel-tactical-radar}
BRANCH=${BRANCH:-main}
STATE=${STATE:-/opt/sentinel-cicd/state}
STAGING=${STAGING:-/opt/sentinel-cicd/repo}
LOG=${LOG:-/var/log/sentinel-cicd-deploy.log}
STATUS_FILE=${STATUS_FILE:-/opt/sentinel/state/status.json}
CLOSE_ALL_FILE=${CLOSE_ALL_FILE:-/opt/sentinel/state/close-all.json}
RESET_LOCK=${RESET_LOCK:-/opt/sentinel/state/reset.lock}
DEMO_UNITS=${DEMO_UNITS:-"sentinel-demo-bybit sentinel-demo-ledger sentinel-demo-armor sentinel-seat-close"}
CANARY_UNIT=${CANARY_UNIT:-sentinel-demo-ledger}
HEALTH_MAX_AGE=${HEALTH_MAX_AGE:-300}

mkdir -p "$STATE" "$(dirname "$LOG")"
exec 9>/run/sentinel-cicd-deploy.lock
if ! flock -n 9; then
  echo "$(date -Is) another deployment check is running" >>"$LOG"
  exit 0
fi

log() { printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$LOG"; }

freeze_active() {
  [ -e "$RESET_LOCK" ] && return 0
  [ -f "$CLOSE_ALL_FILE" ] || return 1
  python3 - "$CLOSE_ALL_FILE" <<'PY'
import json
import sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    raise SystemExit(0)  # malformed lock is handled fail-safe by the caller
raise SystemExit(0 if data.get("active") is True else 1)
PY
}

if freeze_active; then
  log "deploy skipped: Close All/reset freeze is active"
  exit 0
fi

remote_sha=$(git ls-remote "$REPO_URL" "refs/heads/$BRANCH" 2>/dev/null | awk 'NR==1 {print $1}')
if [[ ! "$remote_sha" =~ ^[0-9a-f]{40}$ ]]; then
  log "deploy skipped: cannot resolve $BRANCH from $REPO_URL"
  exit 0
fi

last_deployed=""
if [ -f "$STATE/release.json" ]; then
  last_deployed=$(python3 - "$STATE/release.json" <<'PY'
import json
import sys
try:
    print(json.load(open(sys.argv[1], encoding="utf-8")).get("commit", ""))
except Exception:
    print("")
PY
)
fi
if [ "$remote_sha" = "$last_deployed" ]; then
  exit 0
fi

api_tmp=$(mktemp)
trap 'rm -f "$api_tmp"' EXIT
http_code=$(curl -fsS -m 20 \
  -H 'Accept: application/vnd.github+json' \
  -o "$api_tmp" -w '%{http_code}' \
  "https://api.github.com/repos/$OWNER/$REPO/actions/runs?head_sha=$remote_sha&per_page=50" 2>/dev/null || true)
if [ "$http_code" != 200 ]; then
  log "deploy pending: GitHub CI status unavailable for ${remote_sha:0:12} (HTTP ${http_code:-none})"
  exit 0
fi

ci_state=$(python3 - "$api_tmp" <<'PY'
import json
import sys
try:
    runs = json.load(open(sys.argv[1], encoding="utf-8")).get("workflow_runs", [])
except Exception:
    print("unavailable")
    raise SystemExit(0)
for run in runs:
    if run.get("path") == ".github/workflows/ci.yml" or run.get("name") == "CI":
        if run.get("status") != "completed":
            print("pending")
        elif run.get("conclusion") == "success":
            print("success")
        else:
            print("failure")
        raise SystemExit(0)
print("pending")
PY
)
case "$ci_state" in
  success) ;;
  pending) log "deploy pending: CI has not passed for ${remote_sha:0:12}"; exit 0 ;;
  *) log "deploy blocked: CI failed for ${remote_sha:0:12}"; exit 0 ;;
esac

if [ "${CICD_CODE_DEPLOY:-0}" = "1" ]; then
  log "deploy blocked: code application is disabled until /opt/sentinel is reconciled with the repo"
  exit 0
fi

if [ -d "$STAGING/.git" ]; then
  if ! git -C "$STAGING" fetch --depth=1 origin "$BRANCH" >/dev/null 2>&1; then
    log "deploy skipped: staging fetch failed"
    exit 0
  fi
  git -C "$STAGING" reset --hard FETCH_HEAD >/dev/null
else
  rm -rf "$STAGING"
  mkdir -p "$(dirname "$STAGING")"
  if ! git clone --depth=1 --branch "$BRANCH" "$REPO_URL" "$STAGING" >/dev/null 2>&1; then
    log "deploy skipped: staging clone failed"
    exit 0
  fi
fi
staged_sha=$(git -C "$STAGING" rev-parse HEAD)
if [ "$staged_sha" != "$remote_sha" ]; then
  log "deploy blocked: staging HEAD $staged_sha does not match $remote_sha"
  exit 0
fi
if ! (cd "$STAGING" && bash scripts/ci-checks.sh) >>"$LOG" 2>&1; then
  log "deploy blocked: CI checks failed in staging checkout"
  exit 0
fi

# VPS snapshot commits change api/state only and arrive every few minutes.
# They must not restart the demo canary. Only a code/infra path change is a
# deployable change.
deployable=1
changed_paths=""
if [ -n "$last_deployed" ] && [ "$last_deployed" != "$remote_sha" ]; then
  if git -C "$STAGING" fetch --depth=1 origin "$last_deployed" >/dev/null 2>&1 \
     && git -C "$STAGING" cat-file -e "$last_deployed^{commit}" 2>/dev/null; then
    changed_paths=$(git -C "$STAGING" diff --name-only "$last_deployed" "$remote_sha" 2>/dev/null || true)
    deployable=0
    while IFS= read -r changed; do
      [ -n "$changed" ] || continue
      case "$changed" in
        api/*|state/*|data/*|*.json|*.log|*.tmp) ;;
        *) deployable=1 ;;
      esac
    done <<< "$changed_paths"
  fi
fi
if [ "$deployable" -eq 1 ]; then
  release_mode="release-marker+canary"
else
  release_mode="snapshot-marker"
  log "snapshot-only change ${remote_sha:0:12}; canary restart skipped"
fi

if freeze_active; then
  log "deploy skipped after validation: Close All/reset freeze became active"
  exit 0
fi

previous_commit=""
if [ -f "$STATE/release.json" ]; then
  previous_commit="$last_deployed"
  cp "$STATE/release.json" "$STATE/release.previous.json"
else
  rm -f "$STATE/release.previous.json"
fi

apply_release() {
  local commit=$1 previous=$2 health=$3 mode=$4
  python3 - "$STATE/release.json" "$commit" "$previous" "$health" "$mode" <<'PY'
import json
import sys
from datetime import datetime, timezone

path, commit, previous, health, mode = sys.argv[1:6]
json.dump({
    "commit": commit,
    "previous": previous or None,
    "deployed_at": datetime.now(timezone.utc).isoformat(),
    "mode": mode,
    "code_applied": False,
    "demo_health": health,
}, open(path, "w", encoding="utf-8"), indent=2)
PY
}

apply_release "$remote_sha" "$previous_commit" "pending" "$release_mode"

if [ -n "$CANARY_UNIT" ] && [ "$deployable" -eq 1 ]; then
  case "$CANARY_UNIT" in
    sentinel-demo-*|sentinel-seat-close) ;;
    *) log "refusing canary outside demo allowlist: $CANARY_UNIT"; exit 1 ;;
  esac
  if freeze_active; then
    log "canary restart skipped: freeze became active"
  else
    systemctl restart "$CANARY_UNIT" >>"$LOG" 2>&1 || log "canary restart failed: $CANARY_UNIT"
    log "canary restarted: $CANARY_UNIT"
  fi
fi

health=0
for unit in $DEMO_UNITS; do
  if ! systemctl is-active --quiet "$unit"; then
    log "health failed: $unit is not active"
    health=1
  fi
done
if ! python3 - "$STATUS_FILE" "$HEALTH_MAX_AGE" >"$STATE/health.json" <<'PY'
import json
import os
import sys
import time

path = sys.argv[1]
max_age = int(sys.argv[2])
try:
    data = json.load(open(path, encoding="utf-8"))
    ts = int(data.get("ts") or 0)
    demo = data.get("demo") or {}
    equity = float(demo.get("equityUsd") or 0)
    positions = demo.get("positions") or []
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)}))
    raise SystemExit(1)
age = int(time.time()) - ts
ok = (
    age <= max_age
    and 0 < equity < 100000
    and isinstance(positions, list)
    and len(positions) <= 20
)
print(json.dumps({
    "ok": ok,
    "status_age_s": age,
    "demo_equity_usd": equity,
    "demo_positions": len(positions),
    "checked_at": int(time.time()),
}))
raise SystemExit(0 if ok else 1)
PY
then
  log "health failed: demo status is stale, empty, or has invalid equity"
  health=1
fi
if [ "${CICD_FORCE_HEALTH_FAIL:-0}" = "1" ]; then
  log "health forced to fail for rollback test"
  health=1
fi

if [ "$health" -eq 0 ]; then
  apply_release "$remote_sha" "$previous_commit" "ok" "$release_mode"
  log "deployed release marker ${remote_sha:0:12}; demo health ok: $(tr -d '\n' < "$STATE/health.json")"
  exit 0
fi

if [ -f "$STATE/release.previous.json" ]; then
  cp "$STATE/release.previous.json" "$STATE/release.json"
else
  rm -f "$STATE/release.json"
fi
if [ -n "$CANARY_UNIT" ] && [ "$deployable" -eq 1 ] && ! freeze_active; then
  systemctl restart "$CANARY_UNIT" >>"$LOG" 2>&1 || true
fi
log "ROLLBACK to ${previous_commit:-none}: demo health check failed for ${remote_sha:0:12}"
exit 1
