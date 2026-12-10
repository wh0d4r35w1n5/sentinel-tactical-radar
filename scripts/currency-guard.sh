#!/usr/bin/env bash
# Display-currency guard (operator order 2026-12-08: "A$ only always, for
# absolutely everything including everything on old and new dashboards").
#
# Fails the build when a USD *label* reappears in dashboard source or in a JSON
# feed the dashboards read. Underlying books stay dollar-denominated; only the
# display layer is A$, converted at 1.5202.
#
# Not flagged: "USDT" (the exchange quote asset), identifiers such as `.usd`
# or `equityUsd`, and the FRANKFURTER FX-provider query string.
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

FILES=(
  index.html
  dashboard.html
  profit-loop-panel.js
  proof.html
  api/storm.html
  business-plan.html
  api/wealth-live.json
  api/profit-loop.json
  api/dashboard-hot.json
  api/live-ledger.json
  state/status.json
)

# must exist, or the guard would pass vacuously after a rename
REQUIRED=(
  index.html
  dashboard.html
  profit-loop-panel.js
)

if command -v python3 >/dev/null 2>&1; then
  PY=python3
elif command -v py >/dev/null 2>&1; then
  PY=py
else
  echo "CURRENCY GUARD: python3 required for token-accurate scanning" >&2
  exit 1
fi

for f in "${REQUIRED[@]}"; do
  if [ ! -f "$f" ]; then
    echo "CURRENCY GUARD: required file missing: $f" >&2
    exit 1
  fi
done

"$PY" - "${FILES[@]}" <<'PY'
import io
import re
import sys

UPPER = re.compile(r'US\$|US\s+\$|(?<![A-Za-z0-9_$.])USD(?![A-Za-z0-9_$])')
LOWER = re.compile(r'''US\$|US\s+\$|(?<=["'`])usd(?=["'`])|(?<=[> ])usd(?=[ <])''')

failed = 0
checked = 0
for path in sys.argv[1:]:
    try:
        text = io.open(path, encoding='utf-8', errors='replace').read()
    except FileNotFoundError:
        continue
    checked += 1
    text = text.replace('from=USD&to=AUD', '')
    if path.endswith('.json'):
        text = re.sub(r'"usd"\s*:', '', text)
    for lineno, line in enumerate(text.split('\n'), 1):
        # operator order 2026-12-10: the VIRTUAL moomoo paper line shows the
        # simulator's own US$ figure beside the A$ one. Only a line that carries
        # this marker may name US$; every other line stays A$-only.
        if 'currency-guard:usd-ok' in line:
            continue
        for pat in (UPPER, LOWER):
            m = pat.search(line)
            if m:
                print('CURRENCY GUARD: %s:%d:%s' % (path, lineno, line.strip()[:160]), file=sys.stderr)
                failed = 1
                break

if failed:
    print('CURRENCY GUARD FAILED: dashboards must render A$ only (display conversion at 1 USD = A$1.5202).', file=sys.stderr)
    raise SystemExit(1)
print('currency guard: %d file(s) clean - no USD/US$ label in dashboard source or served dashboard JSON' % checked)
PY
