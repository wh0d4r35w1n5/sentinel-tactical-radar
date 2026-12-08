#!/usr/bin/env bash
# Install (or repair) the zero-touch dashboard publisher on a SENTINEL host.
# Idempotent; touches no trading unit and restarts nothing.
set -Eeuo pipefail
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

SRC=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
INFRA=${INFRA:-/opt/sentinel-infra}

install -o root -g root -m 755 "$SRC/publish-dashboard.sh" "$INFRA/publish-dashboard.sh"
install -o root -g root -m 644 "$SRC/sentinel-dashboard-publish.service" /etc/systemd/system/sentinel-dashboard-publish.service
install -o root -g root -m 644 "$SRC/sentinel-dashboard-publish.timer" /etc/systemd/system/sentinel-dashboard-publish.timer

systemctl daemon-reload
systemctl enable --now sentinel-dashboard-publish.timer
systemctl start sentinel-dashboard-publish.service || true
systemctl is-active sentinel-dashboard-publish.timer
tail -3 /var/log/sentinel-dashboard-publish.log 2>/dev/null || true
