#!/usr/bin/env bash
# Publish the dashboard surface from GitHub main into the nginx root.
#
# One-way, idempotent, no service restarts: the dashboards are static files, so
# a publish is an atomic file swap. The shared currency guard must pass on the
# checkout before anything is copied, so a USD label can never reach the served
# pages even if someone commits one.
set -Eeuo pipefail
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

ROOT=${ROOT:-/opt/sentinel}
WORK=${WORK:-/opt/sentinel-infra/dash-src}
REPO_URL=${REPO_URL:-https://github.com/wh0d4r35w1n5/sentinel-tactical-radar.git}
BRANCH=${BRANCH:-main}
STATE=${STATE:-/opt/sentinel-infra/dash-publish.state}
LOG=${LOG:-/var/log/sentinel-dashboard-publish.log}
LOCK=/run/sentinel-dashboard-publish.lock

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG"; }

exec 9>"$LOCK"
flock -n 9 || { log "another publish is running"; exit 0; }

if [ ! -d "$WORK/.git" ]; then
  rm -rf "$WORK"
  git clone --quiet --depth 1 --branch "$BRANCH" "$REPO_URL" "$WORK"
fi

git -C "$WORK" fetch --quiet --depth 1 origin "$BRANCH"
sha=$(git -C "$WORK" rev-parse FETCH_HEAD)
last=$(cat "$STATE" 2>/dev/null || true)
if [ "$sha" = "$last" ]; then
  exit 0
fi

git -C "$WORK" checkout --quiet -f "$sha"

if ! (cd "$WORK" && bash scripts/currency-guard.sh) >>"$LOG" 2>&1; then
  log "BLOCKED $sha: currency guard failed (served pages left untouched)"
  exit 1
fi

install_if_changed() {
  local src=$1 dst=$2
  [ -f "$src" ] || { log "missing $src in $sha"; return 0; }
  if cmp -s "$src" "$dst"; then return 0; fi
  install -o root -g root -m 644 "$src" "$dst.publish.$$"
  mv -f "$dst.publish.$$" "$dst"
  log "published $(basename "$dst") from ${sha:0:12}"
}

install_if_changed "$WORK/dashboard.html" "$ROOT/dashboard.html"
if grep -q "SENTINEL TACTICAL RADAR" "$WORK/index.html" 2>/dev/null; then
  install_if_changed "$WORK/index.html" "$ROOT/index-radar-archive.html"
else
  log "skip index-radar-archive.html: repo index.html is not the old radar design"
fi
install_if_changed "$WORK/profit-loop-panel.js" "$ROOT/profit-loop-panel.js"
install_if_changed "$WORK/proof.html" "$ROOT/proof.html"
install_if_changed "$WORK/business-plan.html" "$ROOT/business-plan.html"
install_if_changed "$WORK/api/storm.html" "$ROOT/api/storm.html"

printf '%s\n' "$sha" > "$STATE"
log "ok $sha"
