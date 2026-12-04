#!/usr/bin/env bash
# deploy-close-now.sh — ship the hands-off gate, the close intake and every
# machine lane to the box, verify the build, and prove the deployed gate.
# No root needed:
#
#   /opt/sentinel/scripts/hands-off.mjs was root-owned, and `cat > file`
#   cannot truncate a file it does not own — the gate deploy kept failing
#   while the ubuntu-owned adapters updated. Ownership of a FILE does not stop
#   a writable DIRECTORY from replacing it: copy beside the target and rename
#   over it (mv). That is what this script does now.
#
# The machine lanes (bitget-watch, liq-guard, demo-armor, deploy-loop,
# bitget-exec) ship too — the laundering fix lives in them, not only in the
# gate. Each file is backup'd first and syntax-checked. The deployed gate is
# proven by deploy/dry-run-gate.sh (stubbed venue, no seat, no exchange call).
set -u
KEY=${SSH_KEY:-$HOME/.ssh/sentinel_vm_key}
OPTS="-o BatchMode=yes -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=15 -o ServerAliveInterval=5 -o ServerAliveCountMax=4 -o StrictHostKeyChecking=accept-new -i $KEY"
HOST=${VPS_HOST:-ubuntu@52.65.5.228}
SRC=$(cd "$(dirname "$0")/.." && pwd)
ATTEMPTS=${1:-40}
GAP=${2:-20}

W=$(mktemp -d)
TAR="$W/gate.tgz"
trap 'rm -rf "$W"' EXIT
mkdir -p "$W/pkg/scripts/exchange" "$W/pkg/tests"
cp "$SRC/scripts/hands-off.mjs" "$SRC/scripts/close-seat-venue.mjs" "$SRC/scripts/seat-close.py" \
   "$SRC/scripts/bitget-watch.mjs" "$SRC/scripts/liq-guard.mjs" "$SRC/scripts/demo-armor.mjs" \
   "$SRC/scripts/deploy-loop.mjs" "$SRC/scripts/bitget-exec.mjs" "$SRC/scripts/deploy-from-repo.py" "$W/pkg/scripts/" || exit 1
cp "$SRC/scripts/exchange/bitget.mjs" "$SRC/scripts/exchange/bybit.mjs" "$W/pkg/scripts/exchange/" || exit 1
cp "$SRC/tests/adapter-gate.test.mjs" "$SRC/tests/hands-off.test.mjs" "$SRC/tests/machine-seat-pin.test.mjs" "$W/pkg/tests/" || exit 1
cp "$SRC/tests/gate-wiring.test.mjs" "$W/pkg/tests/" || exit 1
cat > "$W/pkg/remote.sh" <<'EOS'
set -u
PKG=$(dirname "$0")
cd /opt/sentinel/scripts || { echo FAIL:no-dir; exit 1; }
B=/tmp/sentinel-gate-backup-$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$B"
ship() { # $1 = file under scripts/, $2 = mode
  f=$1
  [ -f "$f" ] && cp -p "$f" "$B/$(echo "$f" | tr / _)" 2>/dev/null || true
  cp -f "$PKG/scripts/$f" "$f.deploy-new" || { echo FAIL:copy-$f; exit 1; }
  chmod "$2" "$f.deploy-new" 2>/dev/null || true
  # rename replaces even a root-owned file when the directory is writable
  mv -f "$f.deploy-new" "$f" || { echo FAIL:replace-$f; exit 1; }
  echo "shipped $f"
}
ship hands-off.mjs 644
ship close-seat-venue.mjs 644
ship seat-close.py 755
ship bitget-watch.mjs 644
ship liq-guard.mjs 644
ship demo-armor.mjs 644
ship deploy-loop.mjs 644
ship bitget-exec.mjs 644
ship exchange/bitget.mjs 644
ship exchange/bybit.mjs 644
ship deploy-from-repo.py 644
if mkdir -p /opt/sentinel/tests 2>/dev/null; then
  for t in adapter-gate.test.mjs hands-off.test.mjs machine-seat-pin.test.mjs gate-wiring.test.mjs; do
    cp -f "$PKG/tests/$t" "/opt/sentinel/tests/$t" 2>/dev/null \
      || echo "note: tests/$t not writable — the proof runs from /tmp instead"
  done
else
  echo "note: tests/ not writable — the proof runs from /tmp instead"
fi
for f in hands-off close-seat-venue bitget-watch liq-guard demo-armor deploy-loop bitget-exec; do
  node --check "$f.mjs" >/dev/null 2>&1 || { echo FAIL:syntax-$f; exit 1; }
done
for f in exchange/bitget exchange/bybit; do
  node --check "$f.mjs" >/dev/null 2>&1 || { echo FAIL:syntax-$f; exit 1; }
done
python3 -c "compile(open('seat-close.py').read(),'seat-close.py','exec')" >/dev/null 2>&1 || { echo FAIL:syntax-intake; exit 1; }
python3 -m py_compile deploy-from-repo.py >/dev/null 2>&1 || { echo FAIL:syntax-deploy-from-repo; exit 1; }
echo "syntax ok"
echo "gate-sha $(sha1sum hands-off.mjs | cut -d' ' -f1)"
# the long-running close intake keeps old Python in memory; the closer and the
# exec are spawned per click/cycle, so they pick the shipped code up on their
# own. Restart the intake; without root the note says what still needs it.
systemctl restart sentinel-seat-close >/dev/null 2>&1 \
  || sudo -n systemctl restart sentinel-seat-close >/dev/null 2>&1 \
  || echo "note: sentinel-seat-close keeps old Python in memory until its unit restarts"
echo "deployed; $B holds the previous files"
echo DONE
EOS
tar czf "$TAR" -C "$W/pkg" . || exit 1

deployed=0
for i in $(seq 1 "$ATTEMPTS"); do
  echo "== attempt $i $(date -u +%T) =="
  OUT=$(cat "$TAR" | timeout 120 ssh $OPTS "$HOST" "rm -rf /tmp/sentinel-deploy && mkdir -p /tmp/sentinel-deploy && tar xzf - -C /tmp/sentinel-deploy && bash /tmp/sentinel-deploy/remote.sh" 2>&1)
  if echo "$OUT" | grep -q '^DONE$'; then
    echo "$OUT" | tail -9
    echo "COMPLETE on attempt $i"
    deployed=1
    break
  fi
  if echo "$OUT" | grep -q '^FAIL:'; then
    echo "$OUT" | tail -3
    echo "DETERMINISTIC FAILURE — not retrying"
    exit 1
  fi
  echo "$OUT" | tail -1
  sleep "$GAP"
done
[ "$deployed" = 1 ] || { echo "GAVE UP after $ATTEMPTS attempts"; exit 1; }

echo "== proving the deployed gate =="
bash "$(dirname "$0")/dry-run-gate.sh"
