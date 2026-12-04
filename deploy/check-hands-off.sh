#!/usr/bin/env bash
# check-hands-off.sh — read-only proof that the automation cannot touch a
# manual/boosted seat on the live book. No writes, no restarts.
set -u
KEY=${SSH_KEY:-$HOME/.ssh/sentinel_vm_key}
OPTS="-o BatchMode=yes -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new -i $KEY"
HOST=${VPS_HOST:-ubuntu@52.65.5.228}

REMOTE='echo "== deployed hashes =="
sha1sum /opt/sentinel/scripts/hands-off.mjs /opt/sentinel/scripts/exchange/bitget.mjs /opt/sentinel/scripts/seat-close.py /opt/sentinel/scripts/close-seat-venue.mjs 2>&1
echo "== where the marker lives on the box (should be the closer + adapter only) =="
grep -rl "SENTINEL_OPERATOR_CLOSE" /opt/sentinel/scripts /etc/systemd/system 2>/dev/null | head -6
echo "== exec env (names only) =="
P=$(pgrep -f "[b]itget-exec.mjs" | head -1)
echo "exec-pid=$P"
if [ -n "$P" ]; then tr "\0" "\n" < /proc/$P/environ 2>/dev/null | grep -E "^SENTINEL_EXEC=|^SENTINEL_EXCHANGE=|^SENTINEL_OPERATOR" | head -4; fi
echo "== which lane each service runs =="
systemctl show sentinel-seat-close.service sentinel-bitget-watch.service -p LogsDirectory -p Environment 2>/dev/null | head -4
echo "== the gate fired in the exec log (behavioural proof) =="
echo "hands-off-blocks=$(grep -c "hands-off" /var/log/sentinel-live-exec.log 2>/dev/null)"
grep -o "hands-off: [A-Z0-9]*USDT [a-z]* — [a-z]* seat.*" /var/log/sentinel-live-exec.log 2>/dev/null | tail -4
echo "== seats open right now (wealth = the live bitget book) =="
python3 -c "import json;d=json.load(open(\"/opt/sentinel/api/wealth-live.json\"));f=d.get(\"futures\") or {};print(\"wealth:\",[(p.get(\"k\"),p.get(\"size\")) for p in (f.get(\"positions\") or [])][:10])" 2>&1
python3 -c "import json;d=json.load(open(\"/opt/sentinel/api/live-ledger.json\"));print(\"ledger:\",[(p.get(\"symbol\"),p.get(\"side\")) for p in (d.get(\"positions\") or [])][:10])" 2>&1
echo "== machine-proof seat file =="
python3 -c "import json;d=json.load(open(\"/opt/sentinel/state/machine-seats.json\"));print(\"machine seats:\",list(d)[:10])" 2>&1
echo DONE'

for i in $(seq 1 12); do
  out=$(timeout 70 ssh $OPTS "$HOST" "$REMOTE" 2>&1)
  if echo "$out" | grep -q DONE; then echo "$out" | head -40; exit 0; fi
  echo "[check] attempt $i down"
  sleep 10
done
echo "[check] SSH DOWN AFTER 12 ATTEMPTS"
exit 1
