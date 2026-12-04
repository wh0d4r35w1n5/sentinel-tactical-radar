#!/usr/bin/env bash
# sentinel-git-cap.sh — keep /opt/sentinel/.git (and the disk) bounded.
# pushbot's own squash only ran after a successful push; after Nov 5 the push
# failed and .git reached 3.8G on a 16G disk (87%) — a full / kills the ✕
# intake and every lane. This runs hourly regardless of any push.
set -u
THRESH_MB=${GIT_CAP_MB:-800}
R=/opt/sentinel
[ -d "$R/.git" ] || exit 0
mb() { du -sm "$R/.git" | cut -f1; }
now=$(mb)
if [ "$now" -ge "$THRESH_MB" ]; then
  cd "$R" || exit 0
  git reflog expire --expire=now --all >/dev/null 2>&1 || true
  git gc --prune=now --quiet >/dev/null 2>&1 || true
  echo "$(date -u +%FT%TZ) git-cap: ${now}MB -> $(mb)MB"
fi
# old deploy archives: keep 14 days
find /opt/sentinel-archive -maxdepth 1 -type d -name 'deploy-*' -mtime +14 -exec rm -rf {} + 2>/dev/null || true
# package/journal housekeeping
apt-get clean >/dev/null 2>&1 || true
journalctl --vacuum-size=100M >/dev/null 2>&1 || true
# old deploy scratch
find /tmp -maxdepth 1 -name 'sentinel-*' -mtime +2 -exec rm -rf {} + 2>/dev/null || true
df -h / | tail -1
