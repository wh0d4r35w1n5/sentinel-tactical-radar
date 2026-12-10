#!/usr/bin/env python3
"""Add CORS for the Pages dashboard to the Sentinel nginx site, once.

Touches nginx config only - no app code, no services beyond reload.
- /api/          : Access-Control-Allow-Origin for the Pages origin
- /control       : allow the Pages origin, strip Origin before proxying so the
                   app's "cross-origin write refused" guard (which compares
                   Origin to Host) does not reject the operator's own page,
                   answer the preflight with our own single ACAO header
- /seat-close    : same
Idempotent: a line that already carries Access-Control-Allow-Origin is skipped.
"""
import pathlib
import shutil
import time

SITE = pathlib.Path("/etc/nginx/sites-enabled/sentinel-ip-ssl")
ORIGIN = "https://wh0d4r35w1n5.github.io"

text = SITE.read_text()
before = text

# 1) static artifacts: plain GET, no preflight needed
old_api = 'location /api/ { gzip_static on; add_header Cache-Control "no-cache, must-revalidate"; }'
new_api = (
    'location /api/ { gzip_static on; add_header Cache-Control "no-cache, must-revalidate"; '
    f'add_header Access-Control-Allow-Origin "{ORIGIN}" always; }}'
)
text = text.replace(old_api, new_api)

# 2) write endpoints: same-origin browsers (Origin = box host) and the operator
#    page are allowed; everything else gets 403 at the edge. Origin is cleared
#    before the proxy so the app sees a same-origin-equivalent request.
guard = (
    'if ($http_origin !~ "^(|https://(wh0d4r35w1n5\\.github\\.io|52-65-5-228\\.sslip\\.io|52\\.65\\.5\\.228))$") { return 403; } '
    'proxy_set_header Origin ""; '
    'proxy_hide_header Access-Control-Allow-Origin; '
    f'add_header Access-Control-Allow-Origin "{ORIGIN}" always; '
    'add_header Access-Control-Allow-Headers "Content-Type" always; '
    'add_header Access-Control-Allow-Methods "POST, GET, OPTIONS" always; '
    'add_header Access-Control-Max-Age 600 always; '
)
for path in ("/control", "/seat-close"):
    old = f"location = {path} {{ client_max_body_size 8k; proxy_pass http://127.0.0.1:8791; proxy_set_header Host $host; }}"
    new = f"location = {path} {{ client_max_body_size 8k; {guard}proxy_pass http://127.0.0.1:8791; proxy_set_header Host $host; }}"
    text = text.replace(old, new)

if text == before:
    print("unchanged - CORS already present or config shape moved")
    raise SystemExit(0)

# Never write the backup next to the site: sites-enabled/* is loaded by nginx
# and a second server block for :443 fails `nginx -t` (duplicate default server).
backup = pathlib.Path("/root/nginx-backups") / (SITE.name + ".bak-cors-" + time.strftime("%Y%m%dT%H%M%SZ"))
backup.parent.mkdir(parents=True, exist_ok=True)
shutil.copy2(SITE, backup)
SITE.write_text(text)
print("patched", SITE)
print("backup", backup)
print("api lines:", text.count("Access-Control-Allow-Origin"))
