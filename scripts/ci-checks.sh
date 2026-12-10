#!/usr/bin/env bash
# Shared CI checks. Keep this dependency-free so the same command runs on the
# laptop, in GitHub Actions, and in the staging checkout on the VPS.
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

if [ -n "${PYTHON:-}" ]; then
  : # caller supplied an interpreter
elif command -v python3.12 >/dev/null 2>&1; then
  # The staged host has Python 3.10 as python3; two existing scripts use
  # Python 3.12 f-string syntax. GitHub uses 3.12 as well.
  PYTHON=python3.12
elif command -v python3 >/dev/null 2>&1; then
  PYTHON=python3
elif command -v py >/dev/null 2>&1; then
  PYTHON=py # Windows Python launcher; resolves the default Python 3
elif command -v python >/dev/null 2>&1; then
  PYTHON=python
else
  echo "A Python 3 interpreter is required" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "node is required" >&2
  exit 1
fi

tmp=$(mktemp -d)
cleanup() {
  rm -rf "$tmp"
}
trap cleanup EXIT

echo "== Python compilation =="
mapfile -d '' PY_FILES < <(find . -path ./.git -prune -o -type f -name '*.py' -print0)
if [ "${#PY_FILES[@]}" -eq 0 ]; then
  echo "no Python files found"
else
  "$PYTHON" -m compileall -q "${PY_FILES[@]}"
  echo "compiled ${#PY_FILES[@]} Python file(s)"
fi

echo "== JavaScript syntax =="
js_count=0
while IFS= read -r -d '' f; do
  node --check "$f" >/dev/null
  js_count=$((js_count + 1))
done < <(find . -path ./.git -prune -o -type f \( -name '*.js' -o -name '*.mjs' \) -print0)
echo "checked ${js_count} JavaScript file(s)"

echo "== Inline HTML JavaScript syntax =="
"$PYTHON" - "$tmp" <<'PY'
import pathlib
import re
import sys

out = pathlib.Path(sys.argv[1])
index = 0
pattern = re.compile(r"<script\b(?P<attrs>[^>]*)>(?P<body>.*?)</script\s*>", re.I | re.S)
for page in pathlib.Path(".").rglob("*.html"):
    if ".git" in page.parts:
        continue
    text = page.read_text(encoding="utf-8", errors="replace")
    for match in pattern.finditer(text):
        attrs = match.group("attrs")
        if re.search(r"\bsrc\s*=", attrs, re.I):
            continue
        body = match.group("body").strip()
        if not body:
            continue
        if re.search(r"type\s*=\s*[\"'](?:application/(?:ld\+)?json|text/template)[\"']", attrs, re.I):
            continue
        # Do NOT html.unescape() script bodies. HTML parsers treat <script>
        # content as raw text: "&#39;" inside a script is the six characters,
        # not a quote. Decoding them here turned valid JS (vilEsc in
        # dashboard.html writes '&#39;') into a syntax error and failed CI on
        # a page that works in a browser.
        suffix = ".mjs" if re.search(r"type\s*=\s*[\"']module[\"']", attrs, re.I) else ".js"
        target = out / f"inline-{index}{suffix}"
        target.write_text(body, encoding="utf-8")
        print(f"{page}: inline script -> {target.name}")
        index += 1
print(f"extracted {index} inline script(s)")
PY
inline_count=0
while IFS= read -r -d '' f; do
  node --check "$f" >/dev/null
  inline_count=$((inline_count + 1))
done < <(find "$tmp" -type f -name 'inline-*' -print0)
echo "checked ${inline_count} inline script(s)"

echo "== Existing Node tests =="
node_test_count=0
for test_file in scripts/bitget-protection.test.mjs scripts/test-demo-execution.mjs; do
  if [ -f "$test_file" ]; then
    node "$test_file"
    node_test_count=$((node_test_count + 1))
  fi
done
if [ "$node_test_count" -eq 0 ]; then
  echo "no existing Node test files found" >&2
  exit 1
fi
echo "ran ${node_test_count} existing Node test file(s)"

echo "== Existing Python tests =="
python_tests=$(find . -path ./.git -prune -o -type f \( -name 'test_*.py' -o -name '*_test.py' \) -print)
if [ -n "$python_tests" ]; then
  echo "Found Python test files without a configured runner:"
  echo "$python_tests"
  echo "No dependency-free Python test runner is configured; syntax compilation above is the available check." >&2
else
  echo "no Python test files found"
fi

echo "== git whitespace =="
git diff --check

echo "== display currency (A$ only) =="
bash scripts/currency-guard.sh

echo "CI checks passed"
