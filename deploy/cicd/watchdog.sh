#!/usr/bin/env bash
# Demo-lane watchdog. It deliberately excludes every live unit, the trading
# deploy loops, and statusd (already covered by statusd-watch.timer). It only
# restarts failed or stale demo services, and it respects Close All/reset.
set -uo pipefail
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

LOG=${LOG:-/var/log/sentinel-cicd-watchdog.log}
CLOSE_ALL_FILE=${CLOSE_ALL_FILE:-/opt/sentinel/state/close-all.json}
RESET_LOCK=${RESET_LOCK:-/opt/sentinel/state/reset.lock}
UNITS=${UNITS:-"sentinel-demo-bybit sentinel-demo-ledger sentinel-demo-armor sentinel-seat-close"}
STALE_UNITS=${STALE_UNITS:-"sentinel-demo-bybit sentinel-demo-ledger sentinel-demo-armor"}
STALE_SECONDS=${STALE_SECONDS:-1800}
GRACE_SECONDS=${GRACE_SECONDS:-300}
COOLDOWN_SECONDS=${COOLDOWN_SECONDS:-300}
COOLDOWN_DIR=${COOLDOWN_DIR:-/run/sentinel-cicd-watchdog}

mkdir -p "$(dirname "$LOG")" "$COOLDOWN_DIR"
exec 9>/run/sentinel-cicd-watchdog.lock
flock -n 9 || exit 0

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
    raise SystemExit(1)
raise SystemExit(0 if data.get("active") is True else 1)
PY
}

if freeze_active; then
  log "watchdog skipped: Close All/reset freeze is active"
  exit 0
fi

now=$(date +%s)
for unit in $UNITS; do
  case "$unit" in
    sentinel-demo-*|sentinel-seat-close) ;;
    *) log "refusing non-demo unit in watchdog allowlist: $unit"; continue ;;
  esac

  cooldown_file="$COOLDOWN_DIR/$unit.last"
  last_restart=0
  [ -f "$cooldown_file" ] && last_restart=$(cat "$cooldown_file" 2>/dev/null || echo 0)
  cooldown_left=$((COOLDOWN_SECONDS - (now - last_restart)))
  [ "$cooldown_left" -lt 0 ] && cooldown_left=0

  active=$(systemctl is-active "$unit" 2>/dev/null || true)
  uptime=999999
  entered=$(systemctl show -p ActiveEnterTimestamp --value "$unit" 2>/dev/null || true)
  if [ -n "$entered" ] && [ "$entered" != "n/a" ]; then
    entered_epoch=$(date -d "$entered" +%s 2>/dev/null || echo 0)
    [ "$entered_epoch" -gt 0 ] && uptime=$((now - entered_epoch))
  fi

  reason=""
  if [ "$active" != "active" ]; then
    reason="not active (state=$active)"
  elif [ "$uptime" -ge "$GRACE_SECONDS" ] && [[ " $STALE_UNITS " == *" $unit "* ]]; then
    # A heartbeat-emitting unit that has been up past its startup grace but
    # has produced no journal line for 30 minutes is wedged even if systemd
    # calls it active. seat-close is action-only and is judged by state alone.
    last_log=$(journalctl -u "$unit" -n 1 --no-pager -o json 2>/dev/null | python3 -c '
import json, sys
try:
    row = json.load(sys.stdin)
    print(int(row.get("__REALTIME_TIMESTAMP", 0)) // 1_000_000)
except Exception:
    print(0)
' 2>/dev/null || echo 0)
    if [ "${last_log:-0}" -gt 0 ]; then
      age=$((now - last_log))
    else
      age=$uptime
    fi
    if [ "$age" -gt "$STALE_SECONDS" ]; then
      reason="stale heartbeat/journal (${age}s since last line)"
    fi
  fi

  if [ -z "$reason" ]; then
    continue
  fi
  if [ "$cooldown_left" -gt 0 ]; then
    log "cooldown: $unit $reason; next allowed in ${cooldown_left}s"
    continue
  fi

  log "restart: $unit — $reason"
  if systemctl restart "$unit" >>"$LOG" 2>&1; then
    date +%s >"$cooldown_file"
    log "recovered: $unit now $(systemctl is-active "$unit" 2>/dev/null || true)"
  else
    log "restart failed: $unit"
  fi
done
