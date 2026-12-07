#!/usr/bin/env bash
# Install/refresh the CI/CD poller and demo watchdog on the Sentinel host.
# Run as root from a checkout of this repository.
set -Eeuo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
INFRA=/opt/sentinel-infra
install -d -m 0755 "$INFRA"
install -m 0755 "$ROOT/deploy.sh" "$INFRA/deploy.sh"
install -m 0755 "$ROOT/watchdog.sh" "$INFRA/watchdog.sh"
if [ ! -f "$INFRA/cicd.env" ]; then
  install -m 0600 "$ROOT/cicd.env.example" "$INFRA/cicd.env"
fi
install -m 0644 "$ROOT/sentinel-cicd-deploy.service" /etc/systemd/system/sentinel-cicd-deploy.service
install -m 0644 "$ROOT/sentinel-cicd-deploy.timer" /etc/systemd/system/sentinel-cicd-deploy.timer
install -m 0644 "$ROOT/sentinel-cicd-watchdog.service" /etc/systemd/system/sentinel-cicd-watchdog.service
install -m 0644 "$ROOT/sentinel-cicd-watchdog.timer" /etc/systemd/system/sentinel-cicd-watchdog.timer
install -m 0644 "$ROOT/sentinel-cicd.logrotate" /etc/logrotate.d/sentinel-cicd
systemctl daemon-reload
systemctl enable --now sentinel-cicd-deploy.timer sentinel-cicd-watchdog.timer
systemctl list-timers --all --no-pager | grep -E 'sentinel-cicd' || true
