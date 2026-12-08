#!/usr/bin/env bash
# Display-currency guard (operator order 2026-12-08: "A$ only always, for
# absolutely everything including everything on old and new dashboards").
#
# Fails the build when a USD token reappears in dashboard source or in a JSON
# feed the dashboards read. Underlying books stay USD; only the display layer
# is A$, converted at 1.5202.
#
# Allowed: "USDT" (the exchange quote asset, e.g. BTCUSDT) — \bUSD\b does not
# match it. Banned: "USD" as a standalone token and "US$".
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

FILES=(
  index.html
  dashboard.html
  profit-loop-panel.js
  api/wealth-live.json
  api/profit-loop.json
  state/status.json
)

PATTERN='\bUSD\b|US\$'
failed=0
checked=0

for f in "${FILES[@]}"; do
  [ -f "$f" ] || continue
  checked=$((checked + 1))
  if hits=$(grep -nEI "$PATTERN" "$f" 2>/dev/null); then
    while IFS= read -r hit; do
      [ -n "$hit" ] || continue
      echo "CURRENCY GUARD: $f:$hit" >&2
      failed=1
    done <<< "$hits"
  fi
done

if [ "$failed" -ne 0 ]; then
  echo "CURRENCY GUARD FAILED: dashboards must render A\$ only (1 USD = A\$1.5202 at display time)." >&2
  exit 1
fi

echo "currency guard: $checked file(s) clean — no USD/US\$ in dashboard source or served dashboard JSON"
