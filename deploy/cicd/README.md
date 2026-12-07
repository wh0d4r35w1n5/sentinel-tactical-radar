# Sentinel CI/CD and demo watchdog

## CI

`.github/workflows/ci.yml` runs on every branch push and pull request. It invokes
`scripts/ci-checks.sh`, which:

- compiles every tracked `.py` file with Python 3.12 (the host has both 3.10
  and 3.12; two existing scripts require 3.12 f-string syntax);
- `node --check`s every `.js`/`.mjs` file;
- extracts and checks inline `<script>` blocks in every HTML page;
- runs the existing Node regression tests that are dependency-free:
  `scripts/bitget-protection.test.mjs` and `scripts/test-demo-execution.mjs`.

Python test files are absent. `scripts/test-execution-risk.mjs` needs a
production-shaped `state/execution-risk.json` and currently has two assertions
that disagree with the deployed risk policy; `test-pimpcity.mjs` is currently
red. Those are not wired into CI, but their syntax is checked.

## Deploy trigger

`sentinel-cicd-deploy.timer` runs every minute on the Sentinel host (the laptop
is Windows and has no systemd). It calls `/opt/sentinel-infra/deploy.sh`:

1. refuses to proceed while `state/reset.lock` exists or
   `state/close-all.json` has `active: true`;
2. resolves the current `main` SHA from GitHub;
3. waits for the `CI` workflow run for that SHA to be `completed/success`;
4. fetches that SHA into `/opt/sentinel-cicd/repo` and reruns
   `scripts/ci-checks.sh` there;
5. writes a release marker, restarts the demo canary
   `sentinel-demo-ledger` **only when the commit changed a non-snapshot path**,
   and health-checks demo units plus `state/status.json`;
6. on health failure, restores the previous release marker and restarts the
   canary again.

`api/**`, `state/**`, `data/**`, and JSON/log/tmp-only commits are treated as
VPS snapshots: they advance the marker but do not restart any unit.

**Code application is deliberately disabled** (`CICD_CODE_DEPLOY=0`) because
`/opt/sentinel` is a dirty, diverged checkout shared with the live lane. There
is no safe automatic path from GitHub HEAD to that checkout yet. Live units are
never in the allowlist. Setting `CICD_CODE_DEPLOY=1` still refuses rather than
overwriting live-adjacent code; reconciling the checkout is a manual
prerequisite. A real production rollout therefore requires Beau to choose and
authorize a clean demo-only release directory/reconciliation.

## Demo watchdog

`sentinel-cicd-watchdog.timer` runs every two minutes. It only handles:

- `sentinel-demo-bybit`
- `sentinel-demo-ledger`
- `sentinel-demo-armor`
- `sentinel-seat-close`

It restarts a unit that is not active or has produced no journal line for 30
minutes. `sentinel-seat-close` is action-only; it is checked for active state
but not journal freshness. It uses a 5-minute per-unit cooldown, logs every
action to `/var/log/sentinel-cicd-watchdog.log`, and skips entirely while the
Close All/reset freeze is active. The disabled `sentinel-demo-*-bitget` units
are intentionally not started by the watchdog.

`sentinel-statusd` is not included because the pre-existing
`sentinel-statusd-watch.timer` already handles its feed age. The pre-existing
`sentinel-watchdog.timer` and `sentinel-exec-watchdog.timer` are inactive and
cover live/trading loops; they are left untouched. `sentinel-deploy-loop*` and
`sentinel-deploy-manager` are trading capital deploy loops, not code deployers.

## Install

```bash
ssh -i ~/.ssh/sentinel_vm_key root@52.65.5.228 \
  'cd /opt/sentinel-infra/repo && bash deploy/cicd/install.sh'
```

Initial install copies the files first:

```bash
scp -i ~/.ssh/sentinel_vm_key -r deploy/cicd root@52.65.5.228:/opt/sentinel-infra/
ssh -i ~/.ssh/sentinel_vm_key root@52.65.5.228 \
  'bash /opt/sentinel-infra/cicd/install.sh'
```

## Manual deploy/check

```bash
ssh -i ~/.ssh/sentinel_vm_key root@52.65.5.228 \
  'systemctl start sentinel-cicd-deploy.service; \
   journalctl -u sentinel-cicd-deploy.service -n 40 --no-pager; \
   cat /var/log/sentinel-cicd-deploy.log'
```

Logs are rotated weekly (8 compressed generations) by
`/etc/logrotate.d/sentinel-cicd`.

Force a rollback test against a validated release (no code is applied):

```bash
ssh -i ~/.ssh/sentinel_vm_key root@52.65.5.228 \
  'CICD_FORCE_HEALTH_FAIL=1 /opt/sentinel-infra/deploy.sh'
```
