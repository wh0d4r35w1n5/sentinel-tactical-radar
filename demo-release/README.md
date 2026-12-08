# Demo-only release overlay

This directory is applied over the checked-out default branch by the host's
demo deploy timer. It pins the tested demo runtime files (executor, armor,
harvest, ledger, replant, reset, Instant Enter, NAV and integrity helpers) so a
demo release never falls back to older `scripts/` files that are absent from
the default branch.

- Read by: `/opt/sentinel-demo-release/current` and the demo systemd units only.
- Never read by a live unit. Live units keep `/opt/sentinel` unchanged.
- CI gate: `scripts/ci-checks.sh` runs locally from the release checkout.
- `Refresh API snapshots` and `sentinel-watchdog` are out of scope for this
  deploy: they need repository secrets and live exchange/telemetry access.
  A red `Refresh API snapshots` run does not block the demo release.
- No new secrets and no self-hosted runner are required.
