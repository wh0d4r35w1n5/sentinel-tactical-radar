#!/usr/bin/env bash
# dry-run-gate.sh — prove the DEPLOYED gate actually fires, without touching a
# seat and without root.
#
# The old version wrote a close request for ZZZUSDT and grepped the exec log
# for a "hands-off: ZZZUSDT" line. That proof could never fire: the gate
# classifies OPEN seats, and ZZZUSDT has no seat, so the adapter returned
# before the gate ran — `blocks` stayed 0 even with a correct gate.
#
# This version ships the adapter-boundary test to the box and runs it against
# the DEPLOYED modules: the test stubs the venue's position list (one open seat
# on ZZZUSDT, a fake contract) and declares that seat operator-held, so the
# deployed assertHandsOff must refuse every machine write. The test lives in
# /tmp with a symlink to /opt/sentinel/scripts, so nothing under /opt is
# written (no root), and nothing is sent to Bitget — global fetch is replaced.
set -u
KEY=${SSH_KEY:-$HOME/.ssh/sentinel_vm_key}
OPTS="-o BatchMode=yes -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=15 -o ServerAliveInterval=5 -o ServerAliveCountMax=4 -o StrictHostKeyChecking=accept-new -i $KEY"
HOST=${VPS_HOST:-ubuntu@52.65.5.228}
HERE=$(cd "$(dirname "$0")/.." && pwd)

W=$(mktemp -d)
TAR="$W/gate.tgz"
trap 'rm -rf "$W"' EXIT
mkdir -p "$W/pkg/tests" "$W/pkg/scripts/exchange"
cp "$HERE/tests/adapter-gate.test.mjs" "$HERE/tests/hands-off.test.mjs" "$HERE/tests/machine-seat-pin.test.mjs" "$W/pkg/tests/" || exit 1
cp "$HERE/tests/gate-wiring.test.mjs" "$W/pkg/tests/" || exit 1
cp "$HERE/scripts/hands-off.mjs" "$HERE/scripts/execution-risk.mjs" "$W/pkg/scripts/" || exit 1
cp "$HERE/scripts/exchange/bitget.mjs" "$HERE/scripts/exchange/bybit.mjs" "$HERE/scripts/exchange/index.mjs" "$W/pkg/scripts/exchange/" || exit 1
cat > "$W/pkg/remote.sh" <<'EOS'
set -u
R=/opt/sentinel
D=/tmp/sentinel-gate-proof
rm -rf "$D"
mkdir -p "$D"
cd "$(dirname "$0")" || exit 1
cp -r tests "$D/tests" || { echo FAIL:no-tests; exit 1; }
ln -s "$R/scripts" "$D/scripts" || { echo FAIL:no-deployed-scripts; exit 1; }
cd "$D" || exit 1
node --test --test-reporter=tap "$D/tests/" > "$D/out.txt" 2>&1
rc=$?
tail -18 "$D/out.txt"
# TAP is locale-proof (`ok 1 - name` / `not ok 2 - name`); the spec
# reporter's ✔ did not match grep on the box (C locale) — pass showed 0
# while 27/27 really passed.
pass=$(grep -c '^ok ' "$D/out.txt" 2>/dev/null); pass=${pass:-0}
fail=$(grep -c '^not ok ' "$D/out.txt" 2>/dev/null); fail=${fail:-0}
if [ "$rc" = 0 ] && [ "$pass" -ge 15 ] && [ "$fail" = 0 ]; then
  echo "GATE-FIRED: $pass adapter-boundary refusals held on the deployed gate"
else
  echo "GATE-BROKEN: rc=$rc pass=$pass fail=$fail — lines above name each failure"
fi
echo DRYRUN-DONE
EOS
tar czf "$TAR" -C "$W/pkg" . || exit 1

for i in $(seq 1 10); do
  out=$(cat "$TAR" | timeout 180 ssh $OPTS "$HOST" "rm -rf /tmp/sentinel-deploy && mkdir -p /tmp/sentinel-deploy && tar xzf - -C /tmp/sentinel-deploy && bash /tmp/sentinel-deploy/remote.sh" 2>&1)
  if echo "$out" | grep -qE 'GATE-FIRED|GATE-BROKEN'; then
    echo "$out" | tail -14
    echo "$out" | grep -q 'GATE-FIRED' && exit 0
    exit 1
  fi
  echo "[dry-run] attempt $i down"
  sleep 10
done
echo "[dry-run] SSH DOWN — the deployed gate was not exercised"
exit 1
